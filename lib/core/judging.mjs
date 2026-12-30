// Checkpoint reviews and the final judgement.
import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, mkdir, open, readFile, realpath, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { reviewDisposition } from '../acceptance-state.mjs';
import { outcomeCheckpointGate, recordLegacyCheckpoints } from '../business-outcomes.mjs';
import { checkpointFenceEventsSinceSeal, enforceCheckpointFence, sealCheckpoints } from '../checkpoint-fence.mjs';
import {
  checkpointBindingErrors, revisionCoverageErrors, revisionCoverageInstructions
} from '../checkpoint-protocol.mjs';
import {
  filesChangedErrors, observeWork, progressInstructions, unchangedClaims, verificationWaitErrors
} from '../continuation-progress.mjs';
import { buildCurrentState, CURRENT_STATE_FILE, newestFirst as newestFirstForState } from '../current-state.mjs';
import { withFileMutex } from '../file-mutex.mjs';
import { supervisedStatus } from '../supervised-verification.mjs';
import { safeRelativePath, canonicalJson, listJson, readJson, writeJson } from './base.mjs';
import { lastTaskTransition, taskRuntimeDirFor } from './queue-files.mjs';
import {
  readItemReview, projectRuntimeDirFor, isFormalSubmission, normalizeProjectId, projectConfigPathFor, projectItemReviewRequired, relayBacklogItems,
  taskItemSubmission
} from './project-store.mjs';
import { requestedFiles, resolveWorktreePath, validVerification } from './evidence.mjs';
import { mergeLiveAmendments, normalizeAcceptanceCritics, taskRevisionLineage } from './contract.mjs';
import { isSafeCheckpointId, materializableBlockers, materializableDeferredGates } from './gate-store.mjs';

export function reviewedCheckpointDigests(acceptanceReviews) {
  return new Map((acceptanceReviews?.reviews ?? [])
    .map(review => [path.basename(String(review.checkpointFile ?? review.file ?? '')), review.checkpointDigest ?? null])
    .filter(([name]) => name));
}

// Use the plans and the exact checkpoint bytes the judge read. A timestamp
// change alone cannot create new evidence or invalidate a human decision.
export function acceptanceEvidenceDigest(contract, acceptance, plan, checkpoints, deliveries) {
  // Merging live amendments regenerates updated_at on every read. Bind the
  // actual amendment records, not the time at which they were read.
  const stableContract = contract.amendments?.length ? { ...contract, updated_at: undefined } : contract;
  return createHash('sha256').update(canonicalJson({
    contract: stableContract, acceptance, plan, checkpoints: Object.fromEntries(checkpoints),
    ...(deliveries ? { deliveries } : {})
  })).digest('hex');
}

// Invalidate cached decisions made by earlier verification/transition rules
// without changing the evidence digests on existing approval receipts.
export const acceptancePolicyVersion = 5;

// Boundaries the producer recorded as needed later (after acceptance, a
// release): not blocking now, but reported so nobody loses track of them.
const LATER_NEEDED_WHEN = ['future', 'later', 'after_acceptance', 'after_completion', 'after_release'];
function laterBoundaries(checkpoint) {
  const blockers = Array.isArray(checkpoint?.blockers) ? checkpoint.blockers : [];
  return blockers.filter((blocker) => blocker && typeof blocker === 'object' && !Array.isArray(blocker) && blocker.materialize !== true
    && LATER_NEEDED_WHEN.includes(String(blocker.needed_when ?? '').trim().toLowerCase().replaceAll('-', '_').replaceAll(' ', '_')))
    .map((blocker) => `${blocker.action ?? blocker.description ?? blocker.required_authority ?? blocker.reason ?? 'boundary'} (${blocker.needed_when}${blocker.required_authority ? `; needs ${blocker.required_authority}` : ''})`);
}

// Actions a checkpoint records as authorized (or otherwise settled) with a
// reference to the authority. A later checkpoint that says so settles the
// same gate left open on an older milestone; one that merely stops listing
// the gate does not.
// The action and, when recorded, the authority it needs: a later
// "deploy"/authorized entry settles only the gate asking for that authority.
const normalizedGateText = (value) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const gateActionKey = (gate) => {
  const action = normalizedGateText(gate?.action ?? gate?.kind);
  const authority = normalizedGateText(gate?.required_authority ?? gate?.human_action_required);
  return action && authority ? `${action}\u0000${authority}` : action;
};
export function settledDeferredGateActions(checkpoint) {
  const gates = Array.isArray(checkpoint?.deferred_gates) ? checkpoint.deferred_gates : [];
  return gates.flatMap(gate => {
    if (!gate || typeof gate !== 'object' || typeof gate.authority_ref !== 'string' || !gate.authority_ref.trim()) return [];
    const state = String(gate.authorization_state ?? gate.state ?? '').trim().toLowerCase().replaceAll('-', '_').replaceAll(' ', '_');
    if (!['authorized', 'consumed', 'satisfied', 'not_required'].includes(state)) return [];
    const action = gate.action ?? gate.kind;
    if (typeof action !== 'string' || !action.trim() || action.includes('\u0000')) return [];
    const authority = gate.required_authority ?? gate.human_action_required;
    if (authority != null) {
      return typeof authority === 'string' && authority.trim() && !authority.includes('\u0000') ? [gateActionKey(gate)] : [];
    }

    // A scoped reference such as owner/receipt-1 can identify "owner" or
    // "owner approval". Resolve it against actual requests, never by action alone.
    const match = /^([^/\u0000]+)\/([^/\s\u0000]+)$/u.exec(gate.authority_ref.trim());
    if (!match || !match[1].trim()) return [];
    const scope = normalizedGateText(match[1]);
    return [{ scopedKeys: [scope, scope + ' approval'].map(required_authority => gateActionKey({ action, required_authority })) }];
  });
}

export function openAuthorizations(reviews, taskId, previous = []) {
  const requests = reviews.flatMap(review => (review.deferredGates ?? []).map(gate => ({
    key: gateActionKey(gate), checkpointId: review.checkpointId,
    ...(review.gateSource ? { source: review.gateSource } : {}),
    sequence: review.sequence, checkpointCreatedAt: review.checkpointCreatedAt, observedPass: review.observedPass
  })));
  const keys = new Set([...requests, ...previous].map(request => request.key));
  const settled = (request, allowCorrection) => reviews.some(review =>
    review.taskId === taskId &&
    ((allowCorrection && review.checkpointId === request.checkpointId) || compareReviewRecency(review, request) > 0) &&
    review.settledGateActions?.some(receipt => {
      if (typeof receipt === 'string') return receipt === request.key;
      const candidates = receipt?.scopedKeys?.filter(key => keys.has(key)) ?? [];
      return candidates.length === 1 && candidates[0] === request.key;
    }));
  // A live request needs a later receipt. A saved request can also be
  // answered by correcting its original checkpoint before notification.
  return {
    openGates: requests.filter(request => !settled(request, false)),
    pending: previous.filter(request => !settled(request, true))
  };
}

const DEFAULT_EVIDENCE_REVISION_HINTS = {
  summary: 'Write a concise checkpoint summary that explains what changed and why it satisfies the task.',
  verification: 'Run or design a targeted verification command and record the command, outcome, and relevant output summary.',
  no_blockers: 'Resolve reported blockers, or mark the task blocked with the exact human, device, or external action required.',
  risks_array: 'Record a risks array, even when empty, with any assumptions or residual risks that remain.',
  status_ready: 'Only mark the checkpoint ready_for_acceptance after development and verification evidence are complete.',
  files_changed: 'Record changed files or generated artifacts so reviewers can trace the implementation.',
  manual_review: 'Carry the manual review checklist into the next checkpoint evidence or human handoff.',
  regression_checks: 'Add a regression check that covers adjacent behavior affected by this task.',
  edge_cases: 'Address or explicitly document the relevant edge cases from the acceptance plan.',
  blocked_actions: 'Carry forward blocked action constraints and avoid retrying gated actions without human approval.',
  risk_level: 'Preserve the task risk level and explain any risk changes in the next checkpoint.'
};

// The worker's compact view before a dispatch (see lib/current-state.mjs):
// open items come only from the effective (latest) reviews of the
// pre-dispatch pass, so a resolved historical finding never reappears.
// Returns the file (relative to root) or null when it could not be written;
// a stale copy is removed then, so a worker never reads an old state.
export async function writeCurrentState(root, queue, task, taskContract, acceptancePlan, devPlan, acceptanceReviews) {
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const file = path.join(dir, CURRENT_STATE_FILE);
  try {
    if (!devPlan?.plan || !taskContract?.contract || !acceptancePlan?.plan) throw new Error('planning artifacts missing');
    const allReviews = acceptanceReviews?.reviews ?? [];
    const effective = selectEffectiveAcceptanceReviews(devPlan.plan, acceptanceReviews, taskContract.contract);
    // Details are read only for what is shown: the open reviews and the
    // newest checkpoint of each milestone (never the whole history).
    const wanted = new Set(effective.filter((review) => review.status !== 'accepted').map((review) => review.checkpointId));
    const newestByMilestone = new Map();
    for (const review of allReviews) {
      if (review.invalidCheckpoint) continue;
      const key = review.milestoneId ?? review.checkpointId;
      const known = newestByMilestone.get(key);
      if (!known || newestFirstForState(review, known) < 0) newestByMilestone.set(key, review);
    }
    for (const review of newestByMilestone.values()) wanted.add(review.checkpointId);
    const details = new Map();
    for (const review of allReviews) {
      if (!wanted.has(review.checkpointId) || review.invalidCheckpoint || details.has(review.checkpointId)) continue;
      const checkpoint = await readJson(path.join(root, review.checkpointFile)).catch(() => null);
      if (!checkpoint || typeof checkpoint !== 'object') continue;
      // The pass's own findings when it recorded them; otherwise rebuilt.
      const built = review.status === 'accepted' || review.findings ? null : buildCheckpointReview(taskContract.contract, acceptancePlan.plan, checkpoint);
      details.set(review.checkpointId, { status: checkpoint.status ?? null, summary: typeof checkpoint.summary === 'string' ? checkpoint.summary : null, failed: review.findings?.failed ?? built?.failed ?? [], blocked: review.findings?.blocked ?? built?.blocked ?? [] });
    }
    const schema = devPlan.plan.checkpoint_schema ?? {};
    const state = buildCurrentState({
      plan: devPlan.plan,
      allReviews,
      effective,
      details,
      assigned: schema.checkpoint_id ? {
        checkpoint_id: schema.checkpoint_id,
        milestone_id: schema.milestone_id ?? null,
        revises_checkpoint_id: schema.revises_checkpoint_id ?? null,
        file: path.join(devPlan.checkpointsDir, `${schema.checkpoint_id}.json`)
      } : null,
      paths: { devPlan: devPlan.file, checkpointsDir: devPlan.checkpointsDir, reviewsDir: devPlan.reviewsDir, amendmentsDir: path.relative(root, path.join(dir, 'amendments')) }
    });
    await writeJson(file, state);
    return path.relative(root, file);
  } catch {
    await rm(file, { force: true }).catch(() => {});
    return null;
  }
}

// Check the literal and hash the same bytes. Plain file requirements have
// no size cap, so stream them with bounded memory.
async function readDelivery(file, literal) {
  const handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) return null;
    const hash = createHash('sha256');
    const checkLiteral = literal !== null && before.size <= 1024n * 1024n;
    const data = Buffer.alloc(checkLiteral ? Number(before.size) + 1 : 64 * 1024);
    let size = 0;
    while (true) {
      const offset = checkLiteral ? size : 0;
      const { bytesRead } = await handle.read(data, offset, data.length - offset);
      if (!bytesRead) break;
      hash.update(data.subarray(offset, offset + bytesRead));
      size += bytesRead;
      if (BigInt(size) > before.size) return null;
    }
    const after = await handle.stat({ bigint: true });
    if (before.size !== BigInt(size) || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) return null;
    return { digest: hash.digest('hex'), literalFailed: literal !== null && (!checkLiteral || !data.subarray(0, size).includes(literal)) };
  } finally { await handle.close(); }
}

async function requiredDeliveryErrors(work, requirements, digests) {
  const errors = [];
  const base = await realpath(work).catch(() => null);
  for (const { name, literal } of requirements) {
    const file = base && path.resolve(base, name);
    const parent = file && await realpath(path.dirname(file)).catch(() => null);
    if (!parent || (parent !== base && !parent.startsWith(base + path.sep)) ||
        !(await lstat(file).catch(() => null))?.isFile()) {
      errors.push('Required file missing or not a regular workspace file: ' + JSON.stringify(name));
    } else if (literal === undefined) {
      errors.push('Unsupported containing clause for ' + JSON.stringify(name));
    } else if (digests || literal !== null) {
      const read = await readDelivery(file, literal).catch(() => null);
      if (!read || (digests?.has(name) && digests.get(name) !== read.digest)) {
        errors.push('Required file unreadable or changed during review: ' + JSON.stringify(name));
      } else {
        digests?.set(name, read.digest);
        if (read.literalFailed) errors.push('Required file exceeds 1 MiB or lacks required literal: ' + JSON.stringify(name));
      }
    }
  }
  return errors;
}

function checkpointReviewStatus(checkpoint, contract = null) {
  if (!checkpoint) return 'blocked';
  const blockers = materializableBlockers(checkpoint, contract);
  if ((checkpoint.status === 'blocked' || checkpoint.status === 'needs_human_input') && blockers.length > 0) return 'blocked';
  if (blockers.length > 0) return 'revise';
  if (!validVerification(checkpoint.verification)) return 'revise';
  if (checkpoint.status !== 'ready_for_acceptance') return 'revise';
  return 'accepted';
}

function evidenceFinding(evidence, context) {
  const { checkpoint, hasVerification, hasBlockers, hasSummary, hasRisks, blockedActions, riskLevel, acceptancePlan } = context;
  if (evidence === 'summary') {
    return hasSummary
      ? { ok: true, finding: 'Checkpoint includes a development summary.' }
      : { ok: false, finding: 'Checkpoint summary is missing.' };
  }
  if (evidence === 'verification') {
    return hasVerification
      ? { ok: true, finding: 'Checkpoint includes verification evidence.' }
      : { ok: false, finding: 'Checkpoint verification evidence is missing.' };
  }
  if (evidence === 'no_blockers') {
    return hasBlockers
      ? { ok: false, blocked: true, finding: 'Checkpoint reports blockers that must be resolved before continuing.' }
      : { ok: true, finding: 'Checkpoint reports no blockers.' };
  }
  if (evidence === 'risks_array') {
    return hasRisks
      ? { ok: true, finding: 'Checkpoint records residual risks, even if empty.' }
      : { ok: false, finding: 'Checkpoint risks array is missing.' };
  }
  if (evidence === 'status_ready') {
    return checkpoint?.status === 'ready_for_acceptance'
      ? { ok: true, finding: 'Checkpoint is marked ready for acceptance.' }
      : { ok: false, finding: `Checkpoint status is ${checkpoint?.status ?? 'missing'}.` };
  }
  if (evidence === 'files_changed') {
    return Array.isArray(checkpoint?.files_changed) && checkpoint.files_changed.length > 0
      ? { ok: true, finding: 'Checkpoint records changed files or artifacts.' }
      : { ok: false, finding: 'Checkpoint files_changed array is missing or empty.' };
  }
  if (evidence === 'manual_review') {
    return (acceptancePlan.manual_review ?? []).length > 0
      ? { ok: true, finding: `Acceptance manual review checks: ${acceptancePlan.manual_review.length}.` }
      : { ok: false, finding: 'Acceptance plan has no manual review checks.' };
  }
  if (evidence === 'regression_checks') {
    return (acceptancePlan.regression_checks ?? []).length > 0
      ? { ok: true, finding: `Acceptance regression checks: ${acceptancePlan.regression_checks.length}.` }
      : { ok: false, finding: 'Acceptance plan has no regression checks.' };
  }
  if (evidence === 'edge_cases') {
    return (acceptancePlan.edge_cases ?? []).length > 0
      ? { ok: true, finding: `Acceptance edge cases: ${acceptancePlan.edge_cases.length}.` }
      : { ok: false, finding: 'Acceptance plan has no edge cases.' };
  }
  if (evidence === 'blocked_actions') {
    return blockedActions.length > 0
      ? { ok: true, finding: `Blocked action rules carried forward: ${blockedActions.length}.` }
      : { ok: false, finding: 'No blocked action rules are present in the task contract.' };
  }
  if (evidence === 'risk_level') {
    return { ok: true, finding: `Risk level is ${riskLevel}.` };
  }
  return {
    ok: false,
    finding: `Unknown required evidence key: ${evidence}.`
  };
}

function evaluateAcceptanceCritic(critic, context) {
  const findings = [];
  const evidenceResults = [];
  let failed = false;
  let blocked = false;
  for (const evidence of critic.requiredEvidence ?? []) {
    const result = evidenceFinding(evidence, context);
    findings.push(result.finding);
    if (!result.ok) failed = true;
    if (result.blocked) blocked = true;
    evidenceResults.push({
      evidence,
      ok: result.ok,
      blocked: result.blocked === true,
      finding: result.finding,
      revision_hint: critic.evidenceHints?.[evidence] ?? DEFAULT_EVIDENCE_REVISION_HINTS[evidence] ?? `Provide required evidence for ${evidence}.`
    });
  }
  const failureStatus = critic.failureStatus ?? 'revise';
  const status = context.missingCheckpoint ? 'blocked' : blocked || (failed && failureStatus === 'blocked') ? 'blocked' : failed ? 'revise' : 'accepted';
  const missingEvidence = evidenceResults.filter((result) => !result.ok).map((result) => result.evidence);
  return {
    critic: critic.id,
    status,
    source: critic.source ?? 'configured',
    focus: critic.focus,
    required_evidence: critic.requiredEvidence ?? [],
    missing_evidence: missingEvidence,
    evidence_results: evidenceResults,
    revision_hint: critic.revisionHint ?? null,
    next_development_goals: status === 'accepted' ? [] : [
      ...(critic.revisionHint ? [critic.revisionHint] : []),
      ...evidenceResults.filter((result) => !result.ok).map((result) => result.revision_hint)
    ],
    findings
  };
}

function buildCriticReviews(contract, acceptancePlan, checkpoint) {
  const missingCheckpoint = !checkpoint;
  const hasVerification = validVerification(checkpoint?.verification);
  const hasBlockers = materializableBlockers(checkpoint, contract).length > 0;
  const hasSummary = typeof checkpoint?.summary === 'string' && checkpoint.summary.trim().length > 0;
  const hasRisks = Array.isArray(checkpoint?.risks);
  const blockedActions = contract.constraints?.blocked_actions ?? [];
  const riskLevel = contract.risk_level ?? 'L1';
  const criticProfile = acceptancePlan.critic_profile?.critics ?? normalizeAcceptanceCritics();
  const context = {
    checkpoint,
    missingCheckpoint,
    hasVerification,
    hasBlockers,
    hasSummary,
    hasRisks,
    blockedActions,
    riskLevel,
    acceptancePlan
  };
  return criticProfile.map((critic) => evaluateAcceptanceCritic(critic, context));
}

function aggregateCriticStatus(baseStatus, criticReviews) {
  if (baseStatus === 'blocked' || criticReviews.some((review) => review.status === 'blocked')) return 'blocked';
  if (baseStatus === 'revise' || criticReviews.some((review) => review.status === 'revise')) return 'revise';
  return 'accepted';
}

function projectCompletionStatus(value) {
  const raw = typeof value === 'string' ? value : value && typeof value === 'object' ? value.status : null;
  return ['accepted', 'complete', 'completed'].includes(raw) ? 'accepted' : raw;
}

// next_action values that mean "nothing left for another run": workers write
// free text, and "None" or "no further action" next to a residual risk must
// not reopen a finished task.
const TERMINAL_NEXT_ACTIONS = new Set([
  'acceptance review', 'final judge', 'ready to apply', 'apply', 'report', 'complete', 'completed',
  'done', 'finish', 'finished', 'none', 'no', 'n/a', 'na', 'null', 'nothing', 'no action', 'no next action',
  'no further action', 'no further actions', 'nothing further', 'task complete', 'task completed',
  'project complete', 'project completed', 'awaiting acceptance', 'await acceptance', 'human acceptance', 'human review',
  '无', '无需', '无需操作', '无后续', '无后续操作', '完成', '已完成', '结束', '验收', '等待验收'
]);
function continuationNextAction(value) {
  const action = String(value ?? '').trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').replace(/[.。!！]+$/u, '').trim();
  if (!action) return false;
  return !TERMINAL_NEXT_ACTIONS.has(action);
}

// Legacy records have no ack. Never coerce worker claims or give credit
// for a version that was not actually published in this task.
function confirmedAmendment(contract, checkpoint) {
  const version = checkpoint?.amendment_version;
  if (!Number.isSafeInteger(version) || version <= 0) return 0;
  const ref = Array.isArray(contract?.amendments) && contract.amendments.find(a => a.sequence === version);
  return ref && (ref.ack === undefined || ref.ack === checkpoint.amendment_ack) ? version : 0;
}

// Separate a recorded local item's verdict from an explicit project-level release disclaimer.
// No edits to checkpoint bytes, no change to the global failure parser or any approval state.
async function scopedReviewEvidence(root, queue, task, cp) {
  const ref = task.itemReview;
  if (!ref || cp.task_id !== task.id || !cp.loop_run_id || !Array.isArray(cp.verification)
      || cp.verification.length < 2 || cp.files_changed?.length || cp.blockers?.length) return cp;
  const scope = /([，。；])开发(?:及|和)生产验收均未通过，未授权发布。$/u;
  if (!cp.verification.some(v => typeof v === 'string' && scope.test(v))) return cp;
  try {
    const state = await readItemReview(root, ref.project, ref.item);
    const sub = state.submissions.at(-1);
    const review = sub?.reviews?.at(-1);
    if (state.state !== 'accepted' || sub?.tier !== 'auto' || sub.sequence !== ref.sequence ||
        sub.reviewTask?.taskId !== task.id || sub.reviewTask.queue !== queue ||
        review?.verdict !== 'accept' || review.reviewerTaskId !== task.id ||
        review.reviewRunId !== cp.loop_run_id || !scope.test(review.reason) ||
        !cp.verification.includes(review.reason) || !sub.evidence?.length ||
        !state.receipts?.some(r => r.submission === ref.sequence && r.decision === 'accept')) return cp;
    for (const entry of sub.evidence) {
      const file = path.resolve(root, safeRelativePath(entry.path, 'frozen item review evidence'));
      if (!file.startsWith(path.resolve(projectRuntimeDirFor(root,ref.project),'item-reviews','evidence')+path.sep)
          || createHash('sha256').update(await readFile(file)).digest('hex') !== entry.sha256) return cp;
    }
    return { ...cp, verification: cp.verification.map(v => v === review.reason
      ? v.replace(scope, '$1开发及生产验收仍待审批，未授权发布。') : v) };
  } catch { return cp; }
}

function buildCheckpointReview(contract, acceptancePlan, checkpoint) {
  const protocolErrors = revisionCoverageErrors(checkpoint?.revision_coverage, checkpoint?.verification);
  const originalBaseStatus = checkpointReviewStatus(checkpoint, contract);
  const baseStatus = originalBaseStatus === 'accepted' && protocolErrors.length ? 'revise' : originalBaseStatus;
  let unstructuredBlockers = [];
  const failed = [];
  const passed = [];
  const blocked = [];
  // Only for a checkpoint that would otherwise be accepted: a phase or
  // in-progress record keeps its own status (its prose stays history).
  if (originalBaseStatus === 'accepted') for (const error of protocolErrors) failed.push({ check: 'revision_coverage_structure', evidence: error, suggested_fix: revisionCoverageInstructions() });

  if (!checkpoint) {
    blocked.push('Checkpoint artifact is missing.');
  } else {
    const onlyLater = ['blocked', 'needs_human_input'].includes(checkpoint.status) && materializableBlockers(checkpoint, contract).length === 0 && laterBoundaries(checkpoint).length > 0;
    if (checkpoint.status === 'ready_for_acceptance') passed.push('Checkpoint is marked ready for acceptance.');
    else failed.push({
      check: 'checkpoint_status',
      evidence: onlyLater
        ? `Checkpoint status is ${checkpoint.status}, but its only blockers are needed later (${laterBoundaries(checkpoint).join('; ')}); if the work is done, mark it ready_for_acceptance.`
        : `Checkpoint status is ${checkpoint.status ?? 'missing'}.`,
      suggested_fix: 'Update the checkpoint after development is ready for acceptance, or mark blockers explicitly.'
    });

    if (validVerification(checkpoint?.verification)) {
      passed.push('Checkpoint records verification evidence.');
    } else {
      const shape = checkpoint.verification == null ? null : Array.isArray(checkpoint.verification) ? (checkpoint.verification.length ? 'an array with invalid entries' : 'an empty array') : typeof checkpoint.verification === 'object' ? 'an object' : `a ${typeof checkpoint.verification}`;
      failed.push({
        check: 'verification_evidence',
        evidence: shape && shape !== 'an empty array'
          ? `Checkpoint verification is ${shape}; it must be an array of strings (nonblank) or successful command/observation records.`
          : 'Checkpoint verification array is missing or empty.',
        suggested_fix: 'Record verification commands, results, or an explicit reason verification could not run.'
      });
    }

    const effectiveBlockers = materializableBlockers(checkpoint, contract);
    if (effectiveBlockers.length > 0) {
      blocked.push(...effectiveBlockers.map((item) => typeof item === 'string' ? item : JSON.stringify(item)));
      // A plain-text blocker always counts as needed now: say how to record
      // one that is not (instead of it reading as missing authorization).
      if (effectiveBlockers.some((item) => typeof item === 'string')) unstructuredBlockers = effectiveBlockers.filter((item) => typeof item === 'string');
    } else {
      passed.push('Checkpoint reports no blockers.');
    }
  }

  for (const item of acceptancePlan.rubric ?? []) {
    if (item.required) passed.push(`Rubric considered: ${item.id}`);
  }

  // A checkpoint written after an amendment must say it applied it
  // (amendment_version): live amendments are part of the task contract.
  // Earlier checkpoints are judged by the amendments that existed then.
  const writtenAt = Date.parse(checkpoint?.created_at ?? '');
  const requiredAmendment = Math.max(0, ...(Array.isArray(contract.amendments) ? contract.amendments : [])
    .filter((item) => !Number.isFinite(writtenAt) || !Number.isFinite(Date.parse(item.requested_at ?? '')) || Date.parse(item.requested_at) < writtenAt)
    .map((item) => Number(item.sequence) || 0));
  const appliedAmendment = confirmedAmendment(contract, checkpoint);
  // Not a revision: workers installed before amendment_version existed (and
  // any that copy the template written before a mid-run amendment) would
  // never satisfy it. An unconfirmed amendment instead stops a task that
  // would otherwise finish on its own for a human review (see the judge).
  const amendmentUnconfirmed = Boolean(checkpoint) && requiredAmendment > appliedAmendment ? requiredAmendment : 0;
  const criticReviews = buildCriticReviews(contract, acceptancePlan, checkpoint);
  const status = aggregateCriticStatus(baseStatus, criticReviews);
  for (const review of criticReviews) {
    if (review.status === 'accepted') passed.push(`Critic accepted: ${review.critic}`);
    if (review.status === 'revise') failed.push({
      check: `critic_${review.critic}`,
      evidence: review.findings.join(' '),
      suggested_fix: review.revision_hint ?? `Address the ${review.critic} critic findings before the next acceptance review.`,
      critic: review.critic,
      critic_source: review.source,
      critic_focus: review.focus,
      required_evidence: review.required_evidence,
      missing_evidence: review.missing_evidence,
      evidence_results: review.evidence_results,
      next_development_goals: review.next_development_goals
    });
    if (review.status === 'blocked') blocked.push({
      check: `critic_${review.critic}`,
      evidence: review.findings.join(' '),
      suggested_fix: review.revision_hint ?? `Resolve the ${review.critic} critic blocker before the next acceptance review.`,
      critic: review.critic,
      critic_source: review.source,
      critic_focus: review.focus,
      required_evidence: review.required_evidence,
      missing_evidence: review.missing_evidence,
      evidence_results: review.evidence_results,
      next_development_goals: review.next_development_goals
    });
  }

  return {
    version: 1,
    task_id: contract.task_id,
    checkpoint_id: checkpoint?.checkpoint_id ?? 'missing',
    generated_by: 'deterministic_acceptance_reviewer_v1',
    status,
    base_status: baseStatus,
    amendment_unconfirmed: amendmentUnconfirmed || null,
    ...(unstructuredBlockers.length ? { unstructured_blockers: unstructuredBlockers, blocker_format_hint: 'A plain-text blocker always counts as needed now. If it is needed only later (after acceptance, a later release), record it as an object: {"action": "...", "required_authority": "...", "authorization_state": "missing", "needed_when": "after_acceptance"}, or put it in deferred_gates.' } : {}),
    critic_reviews: criticReviews,
    passed,
    failed,
    blocked,
    next_action: status === 'accepted' ? 'final_judge' : status === 'blocked' ? 'human_or_external_input' : 'development_revision',
    acceptance_basis: {
      source_contract: 'task_contract.json',
      source_acceptance_plan: 'acceptance_plan.json',
      functional_checks: acceptancePlan.functional_checks.length,
      regression_checks: acceptancePlan.regression_checks.length,
      negative_tests: acceptancePlan.negative_tests.length,
      automation: acceptancePlan.automation.length
    },
    created_at: new Date().toISOString()
  };
}

function summarizeCriticReviews(reviews) {
  const byCritic = {};
  for (const reviewSummary of reviews) {
    for (const review of reviewSummary.critic_reviews ?? []) {
      const current = byCritic[review.critic] ?? { accepted: 0, revise: 0, blocked: 0 };
      current[review.status] = (current[review.status] ?? 0) + 1;
      byCritic[review.critic] = current;
    }
  }
  return byCritic;
}

// Incremental acceptance. Every pass rebuilds every review in memory: a
// cached verdict would be one a worker (which can write the task runtime
// dir) could forge for its own bytes. What is skipped is the durable
// (fsynced) rewrite of a review file whose content is already on disk: the
// review file is read back, and when the rebuilt review, carrying the
// file's created_at, serializes to exactly the bytes on disk, the file is
// left alone and the review keeps that created_at. Anything else (a changed
// checkpoint, contract, amendment, plan, outcome gate or reviewer; a
// missing, hand-edited or forged review file) is written as before.
const CHECKPOINT_ORDER_FILE = 'checkpoint_order.json';
const CHECKPOINT_ORDER_LOCK = 'checkpoint-order.lock';

async function writeReviewUnlessCurrent(reviewFile, review) {
  const existing = await readFile(reviewFile, 'utf8').catch(() => null);
  if (existing !== null) {
    let previous = null;
    try { previous = JSON.parse(existing); } catch {}
    if (typeof previous?.created_at === 'string') {
      // Same key order: created_at is already a key of the rebuilt review.
      const candidate = { ...review, created_at: previous.created_at };
      if (`${JSON.stringify(candidate, null, 2)}\n` === existing) {
        review.created_at = previous.created_at;
        return false;
      }
    }
  }
  await writeJson(reviewFile, review);
  return true;
}

function validCheckpointOrder(value) {
  if (value?.version !== 1 || !value.files || typeof value.files !== 'object' || Array.isArray(value.files)) return { version: 1, nextSequence: 1, nextPass: 1, files: {} };
  const files = Object.fromEntries(Object.entries(value.files).filter(([, item]) => Number.isSafeInteger(item?.sequence) && Number.isSafeInteger(item?.pass)));
  const maxOf = (key) => Math.max(0, ...Object.values(files).map((item) => item[key]));
  return {
    version: 1,
    nextSequence: Math.max(Number.isSafeInteger(value.nextSequence) ? value.nextSequence : 1, maxOf('sequence') + 1),
    nextPass: Math.max(Number.isSafeInteger(value.nextPass) ? value.nextPass : 1, maxOf('pass') + 1),
    files
  };
}

async function readCheckpointOrder(file) {
  try { return validCheckpointOrder(JSON.parse(await readFile(file, 'utf8'))); } catch { return validCheckpointOrder(null); }
}

export async function writeAcceptanceReviews(root, queue, task, taskContract, acceptancePlan, devPlan, options = {}) {
  if (!devPlan?.reviewsDir || !devPlan?.checkpointsDir) return null;
  // Only a pass with no worker in flight (options.beforeDispatch: the run
  // path's pre-dispatch pass and the acceptance refresh) may open or close
  // the enforcement epoch whose unsequenced ready checkpoints stay
  // grandfathered by digest; see recordLegacyCheckpoints. A pass during or
  // after a dispatch never snapshots what that worker wrote.
  // options.outcomePolicy is the policy the caller loaded and acts on.
  // Evidence a worker changed after its run was judged is put back first.
  // Only a queue run fences (an operator's acceptance refresh may judge
  // evidence they edited on purpose).
  const fencedCheckpoints = options.fence ? await enforceCheckpointFence(taskRuntimeDirFor(root, queue, task.id), path.join(root, devPlan.checkpointsDir), { runStartedAt: options.fence.runStartedAt ?? null, runId: options.fence.runId ?? null, beforeDispatch: options.beforeDispatch === true }) : [];
  if (options.beforeDispatch === true) {
    await recordLegacyCheckpoints(root, task.id, path.join(root, devPlan.checkpointsDir), options.outcomePolicy);
  }
  // A checkpoint the fence could not put back is not judged (or sealed) as it
  // stands; it is retried on the next pass.
  const unfenced = new Set(fencedCheckpoints.unfenced ?? []);
  const checkpointFiles = (await listJson(path.join(root, devPlan.checkpointsDir))).filter((file) => !unfenced.has(file));
  let runtimeDir = null;
  try { runtimeDir = taskRuntimeDirFor(root, queue, task.id); } catch {}
  const orderFile = runtimeDir ? path.join(runtimeDir, CHECKPOINT_ORDER_FILE) : null;
  const order = orderFile ? await readCheckpointOrder(orderFile) : validCheckpointOrder(null);
  const unseen = [];
  const observe = (file, checkpointFile, createdAt, sequence) => { if (!order.files[file]) unseen.push({ file, checkpointFile, createdAt, sequence }); };
  const reviews = [];
  const reviewArtifacts = [];
  // The bytes each review read, so the seal can keep what was judged when a
  // late writer rewrites the file before the seal (see checkpoint-fence.mjs).
  const reviewedBytes = new Map();
  // Requeue can switch between the main checkout and a worktree. A
  // historical proof still belongs to its own workspace, but only the
  // current workspace supplies the contents the reviewer will approve.
  const deliveryWork = options.worktreePath ? resolveWorktreePath(root, options.worktreePath) : options.fence?.workRoot ?? root;
  const deliveryDigests = new Map();
  let afterDispatch;
  const reviewContract = await mergeLiveAmendments(root, queue, task.id, taskContract.contract, 'supplemental_requirements');
  for (const file of checkpointFiles) {
    const checkpointFile = path.join(root, devPlan.checkpointsDir, file);
    let checkpoint;
    let checkpointBytes;
    let checkpointRaw;
    try {
      checkpointRaw = await readFile(checkpointFile);
      reviewedBytes.set(file, checkpointRaw);
      checkpointBytes = checkpointRaw.toString('utf8');
      checkpoint = JSON.parse(checkpointBytes);
      if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) {
        throw new SyntaxError('Checkpoint must be a JSON object');
      }
    } catch (error) {
      // Invalid evidence is not an absent checkpoint. Keep it explicit and
      // fail acceptance closed, while allowing a bounded repairing dispatch.
      // Filesystem/permission errors are infrastructure failures, not corruption.
      if (!(error instanceof SyntaxError)) throw error;
      observe(file, checkpointFile, null, null);
      reviews.push({ checkpointId: path.basename(file, '.json'), status: 'revise',
        invalidCheckpoint: true, checkpointDigest: createHash('sha256').update(checkpointRaw).digest('hex'), file: path.relative(root, checkpointFile),
        finding: 'Checkpoint is invalid JSON or not an object.' });
      continue;
    }
    observe(file, checkpointFile, checkpoint.created_at ?? null, checkpoint.sequence ?? null);
    const review = buildCheckpointReview(reviewContract, acceptancePlan.plan, await scopedReviewEvidence(root, queue, task, checkpoint));
    const digest = createHash('sha256').update(checkpointRaw).digest('hex');
    const outcomeGate = await outcomeCheckpointGate(root, task.id, checkpoint, checkpointBytes);
    const rejection = runtimeDir && path.join(runtimeDir, 'rejected-submissions', digest + '.json');
    let deliveries = [];
    let errors = [];
    const proofFile = runtimeDir && path.join(runtimeDir, 'delivery-proofs', createHash('sha256').update(file).digest('hex') + '.json');
    const finishing = reviewContract.task_scope !== 'project' || projectCompletionStatus(checkpoint.project_completion) === 'accepted';
    const applied = confirmedAmendment(reviewContract, checkpoint);
    const required = finishing ? requestedFiles(task.body) : [];
    for (const amendment of reviewContract.amendments ?? []) {
      if (amendment.sequence === applied || (finishing && amendment.sequence < applied)) {
        required.push(...requestedFiles(amendment.instruction, amendment.sequence));
      }
    }
    // An existing checkpoint name is not proof that its contents are old.
    // A rewrite during dispatch must pass the same checks as a new submission.
    const prior = options.fence?.priorFiles;
    const relativeFile = path.relative(root, checkpointFile);
    const afterRun = options.fence?.runId && !options.beforeDispatch;
    const submitted = checkpoint.loop_run_id === options.fence?.runId ||
      (prior instanceof Map ? prior.get(relativeFile) !== digest : prior instanceof Set && !prior.has(relativeFile));
    if (afterRun && submitted) {
      errors = [...await filesChangedErrors(checkpoint, { root: options.fence.workRoot ?? root, before: options.fence.sourceBefore }), ...verificationWaitErrors(checkpoint.verification_wait)];
      if (checkpoint.verification_wait && !errors.length) {
        const state = await supervisedStatus(root, task.id).catch(() => null);
        const bound = state?.enabled && !['policy_changed', 'inputs_changed'].includes(state.status) &&
          (state.suites ?? [state]).some(entry => entry.receipt === checkpoint.verification_wait.receipt &&
            ['running', 'passed', 'failed_or_stale'].includes(entry.status));
        if (!bound) errors.push('verification_wait is not bound to a registered native task receipt');
      }
      const work = options.fence.workRoot ?? root;
      if (required.length && checkpoint.status === 'ready_for_acceptance') {
        errors.push(...await requiredDeliveryErrors(work, required, deliveryDigests));
      }
      if (!errors.length && checkpoint.status === 'ready_for_acceptance') {
        // A past delivery discharges only its own first-change obligation,
        // never a new directive or an explicit current files_changed claim.
        const previous = new Set(task.deliveredFileKeys ?? []);
        const claims = new Set(outcomeGate.enabled && outcomeGate.ok ? [] : checkpoint.files_changed ?? []);
        for (const { name, key } of required) if (!previous.has(key)) claims.add(name);
        if (!errors.length && claims.size) {
          afterDispatch ??= await observeWork(work, options.fence.progress, options.fence.sourceBefore);
          errors.push(...await unchangedClaims(work, claims, options.fence.sourceBefore, afterDispatch));
        }
        if (!errors.length) {
          deliveries = required.map(file => file.key);
          // An intermediate milestone need not finish the whole project.
          // Credit only directives whose conditions AND change we observed.
          if (!finishing && review.status === 'accepted') {
            const candidates = requestedFiles(task.body);
            for (const amendment of reviewContract.amendments ?? []) {
              if (amendment.sequence < applied) candidates.push(...requestedFiles(amendment.instruction, amendment.sequence));
            }
            for (const candidate of candidates) {
              if (previous.has(candidate.key) || (await requiredDeliveryErrors(work, [candidate])).length) continue;
              afterDispatch ??= await observeWork(work, options.fence.progress, options.fence.sourceBefore);
              if (!(await unchangedClaims(work, [candidate.name], options.fence.sourceBefore, afterDispatch)).length) deliveries.push(candidate.key);
            }
          }
        }
      }
      if (errors.length && rejection && options.persist !== false) await writeJson(rejection, errors);
      // Bind evidence to the submission slot, not mutable prose. A refresh
      // cannot manufacture a dispatch observation by changing the digest.
      // An empty list is positive evidence that no claims were made.
      // Keep it distinct from legacy checkpoints with no runner observation.
      if (proofFile && options.persist !== false) {
        await writeJson(proofFile, { work: options.fence.workRoot ?? root, deliveries,
          claims: errors.length ? [] : checkpoint.files_changed ?? [], errors });
      }
    } else if (proofFile && checkpoint.status === 'ready_for_acceptance' &&
        (options.refresh || (afterRun && required.length))) {
      const proof = await readJson(proofFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
      // A rejected submission deliberately stored no claims or deliveries.
      // Preserve its original errors without manufacturing new revision goals
      // from those empty lists each time the same evidence is rechecked.
      if (proof?.errors.length) errors.push(...proof.errors);
      else if (proof) {
        for (const name of Array.isArray(checkpoint.files_changed) ? checkpoint.files_changed : []) {
          if (!proof.claims.includes(name)) errors.push('files_changed: no observed change for ' + JSON.stringify(name));
        }
      }
      if (required.length) {
        const work = proof?.work ?? deliveryWork;
        const currentWorkspace = path.resolve(work) === path.resolve(deliveryWork);
        const liveErrors = await requiredDeliveryErrors(work, required, currentWorkspace ? deliveryDigests : undefined);
        errors.push(...liveErrors.filter(error => !errors.includes(error)));
        if (!proof?.errors.length) {
          for (const { name, key } of required) {
            if (!proof?.deliveries.includes(key) && !task.deliveredFileKeys?.includes(key)) errors.push('Required file lacks observed delivery: ' + JSON.stringify(name));
          }
        }
      }
    }
    // A refresh has no pre-run snapshot. Never silently drop a runner finding
    // just because the run ended. Corrected checkpoint bytes get a new digest.
    if (!errors.length && rejection) {
      try { errors = await readJson(rejection); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    if (errors.length) {
      review.failed.push(...errors.map(evidence => ({ check: 'checkpoint_submission_protocol', evidence, suggested_fix: progressInstructions() })));
      if (review.status !== 'blocked') { review.status = 'revise'; review.phaseOnly = false; review.next_action = 'development_revision'; }
    }
    if (!outcomeGate.ok) {
      review.failed.push({
        check: 'business_outcome', evidence: outcomeGate.error,
        suggested_fix: 'Complete the selected registered business flow and obtain runner post-dispatch verification.'
      });
      // Never downgrade a human blocker into an automatic revision.
      if (review.status !== 'blocked') {
        review.status = 'revise';
        review.next_action = 'development_revision';
      }
    }
    if (outcomeGate.enabled) review.business_outcome = outcomeGate;

    // checkpoint_id is worker-written. It names the review file, so it must be
    // a plain identifier; otherwise "../" or a NUL byte would write outside
    // the reviews directory (or crash the runner after dispatch).
    if (checkpoint.checkpoint_id !== undefined && !isSafeCheckpointId(checkpoint.checkpoint_id)) {
      review.checkpoint_id = path.basename(file, '.json');
      review.failed.push({
        check: 'checkpoint_id',
        evidence: `checkpoint_id ${JSON.stringify(String(checkpoint.checkpoint_id).slice(0, 120))} is not a plain identifier (letters, digits, ".", "_", "-")`,
        suggested_fix: 'Write a new checkpoint whose checkpoint_id is a plain identifier.'
      });
      if (review.status !== 'blocked') {
        review.status = 'revise';
        review.next_action = 'development_revision';
      }
    }
    const reviewFile = path.join(root, devPlan.reviewsDir, `${review.checkpoint_id === 'missing' ? path.basename(file, '.json') : review.checkpoint_id}.json`);
    if (options.persist !== false) await writeReviewUnlessCurrent(reviewFile, review);
    reviews.push({
      checkpointId: review.checkpoint_id,
      milestoneId: checkpoint.milestone_id ?? null,
      revisesCheckpointId: checkpoint.revises_checkpoint_id ?? null,
      taskId: checkpoint.task_id ?? null,
      // File names need not match checkpoint_id; keep the real evidence path.
      checkpointFile: path.relative(root, checkpointFile),
      checkpointDigest: digest,
      ...(review.status === 'accepted' && deliveries.length ? { deliveries } : {}),
      // Only status-only phase records may be closed without ordered clocks.
      // A real failed check or human gate needs its own repair/resolution.
      phaseOnly: checkpoint.status === 'in_progress' && review.status === 'revise'
        && review.failed.length === 1 && review.failed[0].check === 'checkpoint_status'
        && review.blocked.length === 0,
      revisionCoverage: checkpoint.revision_coverage ?? null,
      verification: checkpoint.verification ?? [],
      sequence: checkpoint.sequence ?? null,
      checkpointCreatedAt: checkpoint.created_at ?? null,
      createdAt: checkpoint.created_at ?? review.created_at,
      projectCompletion: checkpoint.project_completion ?? null,
      checkpointRisks: Array.isArray(checkpoint.risks) ? checkpoint.risks : [],
      checkpointNextAction: checkpoint.next_action ?? null,
      deferredGates: materializableDeferredGates(checkpoint),
      settledGateActions: settledDeferredGateActions(checkpoint),
      amendmentUnconfirmed: review.amendment_unconfirmed ?? null,
      amendmentVersion: applied,
      ...(checkpoint.amendment_version != null && checkpoint.amendment_version !== applied ? { invalidAmendment: true } : {}),
      laterBoundaries: laterBoundaries(checkpoint),
      status: review.status,
      // What failed or blocks, as judged here (including the outcome gate and
      // id checks), for the worker's current state.
      ...(review.status !== 'accepted' ? { findings: {
        failed: (review.failed ?? []).slice(0, 12).map((item) => ({ check: item?.check ?? 'unknown', evidence: typeof item?.evidence === 'string' ? item.evidence.slice(0, 600) : item?.evidence ?? null, suggested_fix: item?.suggested_fix ?? null })),
        blocked: (review.blocked ?? []).slice(0, 12)
      } } : {}),
      file: path.relative(root, reviewFile)
    });
    reviewArtifacts.push(review);
  }
  if (runtimeDir && unseen.length) await recordFirstSightings(runtimeDir, orderFile, unseen, order).catch(() => {});
  // The order in which the runner first saw each checkpoint file (see
  // compareReviewRecency).
  for (const review of reviews) {
    const observed = order.files[path.basename(String(review.checkpointFile ?? review.file ?? ''))];
    if (observed) {
      review.observedSequence = observed.sequence;
      review.observedPass = observed.pass;
    }
  }
  // A stopped continuation can reach human review without a ready
  // checkpoint. Bind its named outputs too, without granting delivery credit.
  if (options.refresh || (options.fence?.runId && !options.beforeDispatch)) {
    const named = [...requestedFiles(task.body), ...(reviewContract.amendments ?? [])
      .flatMap(item => requestedFiles(item.instruction, item.sequence))];
    const remaining = named.filter(item => !deliveryDigests.has(item.name));
    if (remaining.length) {
      await requiredDeliveryErrors(deliveryWork, remaining, deliveryDigests);
      for (const { name } of remaining) if (!deliveryDigests.has(name)) deliveryDigests.set(name, null);
    }
  }
  const result = {
    dir: devPlan.reviewsDir,
    ...(deliveryDigests.size ? { deliveryDigests: Object.fromEntries(deliveryDigests) } : {}),
    count: reviews.length,
    accepted: reviews.filter((item) => item.status === 'accepted').length,
    revise: reviews.filter((item) => item.status === 'revise').length,
    blocked: reviews.filter((item) => item.status === 'blocked').length,
    critic_summary: summarizeCriticReviews(reviewArtifacts),
    files: reviews.map((item) => item.file),
    ...(fencedCheckpoints.length ? { fencedCheckpoints } : {}),
    reviews
  };
  // Not serialized: the dispatch guard and seal must inspect the same bytes.
  Object.defineProperty(result, 'reviewedBytes', { value: reviewedBytes, enumerable: false });
  return result;
}

// Records first sightings, under a lock so two passes (a run and an
// operator's refresh) never lose each other's observations. A name keeps the
// order of its first sighting forever: the fence restoring or a worker
// rewriting an old file does not make it new. Files first seen in the same
// pass are ordered by their own clocks (then modification time, then name),
// but only sightings in different passes are runner evidence of which came
// later.
async function recordFirstSightings(runtimeDir, orderFile, unseen, order) {
  await mkdir(runtimeDir, { recursive: true });
  await withFileMutex(path.join(runtimeDir, CHECKPOINT_ORDER_LOCK), { label: 'checkpoint order', timeoutMs: 30_000 }, async () => {
    const current = await readCheckpointOrder(orderFile);
    const fresh = unseen.filter(({ file }) => !current.files[file]);
    if (fresh.length) {
      const timestamp = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
      const sortable = [];
      for (const item of fresh) {
        const mtimeMs = (await stat(item.checkpointFile).catch(() => null))?.mtimeMs ?? 0;
        sortable.push({ ...item, at: timestamp(item.createdAt) ?? mtimeMs, sequenceKey: Number.isSafeInteger(item.sequence) ? item.sequence : -1 });
      }
      sortable.sort((a, b) => a.at - b.at || a.sequenceKey - b.sequenceKey || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
      const pass = current.nextPass;
      const firstSeenAt = new Date().toISOString();
      for (const item of sortable) current.files[item.file] = { sequence: current.nextSequence++, pass, firstSeenAt };
      current.nextPass = pass + 1;
      await writeJson(orderFile, current);
    }
    // What this pass reports is what the index holds (another pass may
    // have seen a file first).
    order.files = current.files;
  });
}

// IDs and review-generation timestamps are not chronology. The worker's
// clocks (sequence, created_at) decide when they are comparable and agree.
// When they are missing or conflict, the runner's own observation decides:
// a checkpoint file the runner first saw in a later acceptance pass than
// another was written after it (writeAcceptanceReviews records first
// sightings by file name, so a restored or rewritten old file stays old).
// Files first seen in the same pass (an upgrade, one worker turn writing
// several) carry no runner evidence of their order. Without either, both
// snapshots stay live (especially unresolved blockers).
const recencyKeys = new WeakMap();
function recencyKey(review) {
  let key = recencyKeys.get(review);
  if (!key) {
    const sequence = review.sequence;
    const at = review.checkpointCreatedAt;
    key = {
      sequence: typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : null,
      at: typeof at === 'string' && at.trim().length > 0 && Number.isFinite(Date.parse(at)) ? Date.parse(at) : null,
      pass: Number.isSafeInteger(review.observedPass) ? review.observedPass : null
    };
    recencyKeys.set(review, key);
  }
  return key;
}

function compareReviewRecency(a, b) {
  const left = recencyKey(a);
  const right = recencyKey(b);
  let sign = 0;
  let conflict = false;
  if (left.sequence !== null && right.sequence !== null && left.sequence !== right.sequence) sign = Math.sign(left.sequence - right.sequence);
  if (left.at !== null && right.at !== null && left.at !== right.at) {
    const byTime = Math.sign(left.at - right.at);
    if (sign !== 0 && byTime !== sign) conflict = true;
    else sign = byTime;
  }
  if (sign !== 0 && !conflict) return sign;
  if (left.pass !== null && right.pass !== null && left.pass !== right.pass) return Math.sign(left.pass - right.pass);
  return 0;
}

function effectiveReviewFrontier(reviews) {
  // Comparisons are cheap (clocks are parsed once per review), but the
  // relation is partial (each pair compares whichever clocks both carry), so
  // the frontier is still found pairwise.
  const frontier = new Set(reviews.filter(review => !reviews.some(other => compareReviewRecency(other, review) > 0)));
  // Partial clocks can form a cycle when different pairs expose different
  // clocks. Never turn contradictory evidence into an empty acceptance set.
  if (!frontier.size) return reviews;
  const latest = [...frontier];
  return reviews.filter(review => frontier.has(review)
    || !latest.some(item => compareReviewRecency(item, review) > 0));
}

function terminalTaskReview(review, contract = {}) {
  if (review?.status !== 'accepted') return false;
  return projectCompletionStatus(review.projectCompletion) === 'accepted'
    || review.taskTerminal === true;
}

// Explicit phase closure is an evidence-bound edge, not a fabricated clock.
// Require every target to be unique, unchanged, same-task/same-milestone and
// status-only. Coverage is cooperative evidence, not proof of test execution.
function applyRevisionCoverage(reviews, planned, contract) {
  const byId = new Map();
  for (const review of reviews) {
    const entries = byId.get(review.checkpointId) ?? [];
    entries.push(review);
    byId.set(review.checkpointId, entries);
  }
  const covered = new Set();
  const invalid = new Set();
  for (const review of reviews) {
    if (review.revisionCoverage == null) continue;
    const coverage = review.revisionCoverage;
    const targets = [];
    const seen = new Set();
    let valid = review.status === 'accepted' && !review.invalidCheckpoint
      && byId.get(review.checkpointId)?.length === 1
      && review.taskId === contract.task_id && typeof review.taskId === 'string'
      && planned.some(cp => cp.id === review.milestoneId)
      && Array.isArray(coverage) && coverage.length > 0;
    for (const entry of Array.isArray(coverage) ? coverage : []) {
      const target = byId.get(entry?.checkpoint_id);
      const old = target?.length === 1 ? target[0] : null;
      const evidence = entry?.verification;
      // Any known backward/conflicting clock invalidates the explicit edge.
      const reversedClock = old && (
        (Number.isSafeInteger(old.sequence) && Number.isSafeInteger(review.sequence) && old.sequence >= review.sequence)
        || (Number.isFinite(Date.parse(old.checkpointCreatedAt)) && Number.isFinite(Date.parse(review.checkpointCreatedAt))
          && Date.parse(old.checkpointCreatedAt) >= Date.parse(review.checkpointCreatedAt)));
      if (!old || old === review || seen.has(old.checkpointId) || old.invalidCheckpoint
        || old.phaseOnly !== true || old.status !== 'revise' || old.revisionCoverage != null
        || (old.deferredGates?.length ?? 0) > 0
        || old.taskId !== review.taskId || !old.milestoneId || old.milestoneId !== review.milestoneId
        || !old.checkpointDigest || entry.checkpoint_sha256 !== old.checkpointDigest
        || typeof entry.resolution !== 'string' || !entry.resolution.trim()
        || !Array.isArray(evidence) || !evidence.length
        // verification may be malformed (an object or a string); only an array
        // of exact entries can bind coverage evidence, and it must not throw.
        || !Array.isArray(review.verification)
        || !evidence.every(item => typeof item === 'string' && item.trim() && review.verification.includes(item))
        || reversedClock) valid = false;
      if (old) { seen.add(old.checkpointId); targets.push(old); }
    }
    if (valid) targets.forEach(target => covered.add(target));
    else invalid.add(review);
  }
  // Invalid declarations never close their targets: the targets stay
  // effective and the declaring review itself counts as a failure. The
  // declaring review is still an ordinary snapshot of its milestone, so a
  // later valid revision can supersede it by ordered clocks (or cover it).
  return reviews.filter(review => !covered.has(review)).map(review => invalid.has(review)
    ? { ...review, status: review.status === 'blocked' ? 'blocked' : 'revise', invalidRevisionCoverage: true,
      revisionCoverageErrors: revisionCoverageErrors(review.revisionCoverage, review.verification).length
        ? revisionCoverageErrors(review.revisionCoverage, review.verification)
        : ['revision_coverage does not bind unique unchanged same-task/same-milestone status-only targets with matching verification and valid clocks; invalid coverage cannot close a real failure or human gate'] }
    : review);
}

export function selectEffectiveAcceptanceReviews(devPlan, acceptanceReviews, contract = {}) {
  const planned = Array.isArray(devPlan?.checkpoints) ? devPlan.checkpoints : [];
  const allReviews = applyRevisionCoverage(acceptanceReviews?.reviews ?? [], planned, contract);
  // Corrupt checkpoints have no identity or clocks, so nothing can supersede
  // them. A checkpoint with invalid revision coverage does (see above).
  const protectedReviews = allReviews.filter(review => review.invalidCheckpoint);
  const groups = new Map();
  const candidates = allReviews.filter(review => !protectedReviews.includes(review));
  const byCheckpoint = new Map(candidates.map(review => [review.checkpointId, review]));
  const baseKey = (review) => review.milestoneId ?? (planned.length <= 1 ? planned[0]?.id ?? '__legacy__' : review.checkpointId);
  // A checkpoint that declares revises_checkpoint_id continues that
  // checkpoint's milestone even when it carries a different milestone id
  // (plans written by 0.16.1-0.16.4 renamed the milestone on every dispatch).
  const chainKey = (review) => {
    let current = review;
    const seen = new Set();
    while (current.revisesCheckpointId && byCheckpoint.has(current.revisesCheckpointId) && !seen.has(current.checkpointId)) {
      seen.add(current.checkpointId);
      current = byCheckpoint.get(current.revisesCheckpointId);
    }
    return baseKey(current);
  };
  for (const review of candidates) {
    // Explicit identities never inherit another milestone's clocks. Legacy
    // unlabelled snapshots retain the single-plan chronology compatibility.
    const key = chainKey(review);
    const group = groups.get(key) ?? [];
    group.push(review);
    groups.set(key, group);
  }
  const selected = [...protectedReviews];
  for (const reviews of groups.values()) {
    const terminal = planned.length <= 1 && reviews.find(review => terminalTaskReview(review, contract)
      && reviews.every(other => other === review
        || compareReviewRecency(review, other) > 0
        || (compareReviewRecency(review, other) < 0
          && projectCompletionStatus(other.projectCompletion) === 'needs_human_acceptance'
          && other.status === 'accepted'
          && (other.deferredGates?.length ?? 0) === 0)));
    selected.push(...(terminal ? [terminal] : effectiveReviewFrontier(reviews)));
  }
  // A status-only phase record ("in_progress", nothing else wrong) is settled
  // by a later accepted checkpoint of the same task, whatever milestone label
  // either carries. Both need a created_at; real failures are never settled.
  // Only a conclusive ordering counts (compareReviewRecency: clocks that
  // agree); contradicting clocks never resolve toward completion.
  return selected.filter((review) => !(review.phaseOnly === true && review.status === 'revise'
    && (review.deferredGates?.length ?? 0) === 0 && Number.isFinite(Date.parse(review.checkpointCreatedAt ?? ''))
    && selected.some((other) => other !== review && other.status === 'accepted' && other.taskId === review.taskId
      && compareReviewRecency(other, review) > 0)));
}

// With several planned milestones a review covers only the milestone it
// names (legacy reviews without one fall back to their checkpoint id), so a
// revision written as checkpoint "cp2" for milestone "cp1" cannot also count
// as milestone cp2. A single-milestone plan is one review chain, as before.
function reviewCoversMilestone(review, milestoneId, plannedCount) {
  if (plannedCount <= 1) return review.milestoneId === milestoneId || review.checkpointId === milestoneId;
  return review.milestoneId != null ? review.milestoneId === milestoneId : review.checkpointId === milestoneId;
}

export function acceptedMilestoneIds(devPlan, acceptanceReviews, contract) {
  const effective = selectEffectiveAcceptanceReviews(devPlan, acceptanceReviews, contract);
  const planned = devPlan?.checkpoints ?? [];
  return planned.filter(cp => {
    // Single-plan frontier selection supports legacy revision snapshots, but
    // that does not bind those snapshots to a newly named milestone. Progress
    // needs a durable checkpoint/milestone identity, never just the plan label.
    const reviews = effective.filter(r =>
      reviewCoversMilestone(r, cp.id, planned.length));
    return reviews.length > 0 && reviews.every(r => r.status === 'accepted');
  }).map(cp => cp.id);
}

// A next action that is itself a request for a person to review, accept or
// approve the work, possibly with what to review: "human review", "Await
// human review of the PR", "Human review required", "awaiting review",
// "等待人工验收", "请人工验收登录功能", "等待负责人确认部署". Not a task that
// mentions reviews: "implement the user review form", "实现评论的人工审核功能".
function humanReviewNextAction(value) {
  const action = String(value ?? '').trim().replace(/[.。!！]+$/u, '').trim();
  return /^(?:(?:please\s+)?(?:await(?:ing)?|wait(?:ing)?\s+(?:for|on)|request(?:ing)?|needs?|ready\s+for|pending|requires?)\s+(?:a\s+|the\s+)?(?:(?:human|manual|owner|user|operator)\s+)?|(?:human|manual|owner|user|operator)\s+)(?:review|acceptance|approval|sign[- ]?off|confirmation)(?:\s+(?:is\s+)?(?:required|needed|pending))?(?:\s*(?::|of|for|before|to|on)\b.*|\s*:.*)?$/i.test(action)
    || /^(?:请|等待|待|需要)(?:用户|人工|负责人|业务方|产品)?(?:验收|审核|确认|评审|审批)|^(?:用户|人工|负责人)(?:验收|审核|确认|评审|审批)/.test(action);
}

export function buildFinalJudgement(contract, acceptancePlan, devPlan, checkpoints, acceptanceReviews, context = {}) {
  const reasons = [];
  const nextActions = [];
  const requiredCheckpoints = Array.isArray(devPlan?.checkpoints) ? devPlan.checkpoints.length : 0;
  const checkpointCount = checkpoints?.count ?? 0;
  const allReviews = acceptanceReviews?.reviews ?? [];
  // Checkpoints produced after the planned set are revision/progress snapshots,
  // not additional required milestones. Judge the latest complete set so a
  // resolved historical blocker does not permanently poison the task.
  // A failed handoff cannot earn acceptance credit. Its outstanding requests
  // for authorization must still reach the operator.
  const selectedReviews = selectEffectiveAcceptanceReviews(devPlan, acceptanceReviews, contract);
  const effectiveReviews = context.checkpointProtocolError ? [] : selectedReviews;
  const reviewCount = effectiveReviews.length;
  const acceptedCount = requiredCheckpoints > 0
    ? devPlan.checkpoints.filter(checkpoint => effectiveReviews.some(review => review.status === 'accepted'
      && (reviewCoversMilestone(review, checkpoint.id, requiredCheckpoints)
        || (requiredCheckpoints === 1 && review.milestoneId == null)))).length
    : effectiveReviews.filter((item) => item.status === 'accepted').length;
  const reviseCount = effectiveReviews.filter((item) => item.status === 'revise').length;
  const blockedCount = effectiveReviews.filter((item) => item.status === 'blocked').length;
  const dispatchStatus = context.dispatchStatus ?? 'unknown';
  const dispatchFailure = context.dispatchFailureClassification ?? null;
  const projectCompletionClaimed = effectiveReviews.some((review) => projectCompletionStatus(review.projectCompletion) === 'accepted');
  // Each continuation is a new milestone, so every earlier milestone keeps an
  // effective review. Whether the task should go on is the newest
  // checkpoint's call: an in-progress status or continuation action that a
  // later checkpoint (of any milestone) followed is settled by that later one.
  // Ambiguous clocks keep both current, so they never resolve toward completion.
  const current = (review) => !effectiveReviews.some((other) => compareReviewRecency(other, review) > 0);
  const boundScopedItem = contract.task_scope === 'scoped_task'
    && typeof contract.project_item?.project === 'string' && Boolean(contract.project_item.project)
    && typeof contract.project_item?.item === 'string' && Boolean(contract.project_item.item);
  // Whether this item must be submitted (see projectItemReviewRequired); a
  // caller that does not say is held to the stricter rule.
  const itemReviewRequired = boundScopedItem && context.projectItemReviewRequired !== false;
  const submission = isFormalSubmission(context.projectItemSubmission) ? context.projectItemSubmission : null;
  const submitters = Array.isArray(context.projectItemSubmitterTaskIds) ? context.projectItemSubmitterTaskIds : [contract.task_id];
  const submittedForThisTask = submitters.includes(submission?.submittedByTaskId)
    // A person's own submission (no task) made after this task was queued.
    || (submission?.submittedByTaskId == null && Boolean(context.taskEnqueuedAt) && String(submission?.submittedAt ?? '') >= String(context.taskEnqueuedAt));
  const boundItemSubmitted = boundScopedItem && submission?.project === contract.project_item.project
    && submission?.item === contract.project_item.item && submittedForThisTask
    && ['pending_review', 'awaiting_owner_decision', 'accepted'].includes(submission?.state);
  const projectCompletionInProgress = effectiveReviews.some((review) => current(review) && projectCompletionStatus(review.projectCompletion) === 'in_progress');
  // A bound item is still being worked on when its newest checkpoint is in
  // progress and names more work. Moving on to the next item, or a submitted
  // item, means this item is done: the parent project's status alone does not
  // keep it running.
  // Only wording about the project's backlog counts ("the next backlog item",
  // "下一个条目"): "the next task in R-02" or "下一项" is more work on this item.
  // Only an unambiguous move-on means this item is done: backlog wording
  // ("the next backlog item", "下一个条目"), or a next action that is nothing
  // but a move to another item of the backlog ("Move on to R-03", "Start
  // R-03", "下一步：R-03"). Anything else that mentions other items ("wait
  // for R-03", "fix UTF-8 handling", "参考 R-01 完成本条目") is more work on
  // this item: when unsure, the item keeps running rather than being closed.
  const backlogIds = new Set((Array.isArray(context.projectBacklogItemIds) ? context.projectBacklogItemIds : []).map((id) => String(id).toUpperCase()));
  const movesToNextItem = (value) => {
    const text = String(value ?? '').trim().replace(/[.。!！]+$/u, '').trim();
    // The whole next action, not a sentence that mentions it ("before the
    // next backlog item, finish the tests" is more work on this item).
    if (/^(?:(?:move\s+on\s+to|proceed\s+to|go\s+to|continue\s+with|start(?:\s+on)?)\s+)?(?:the\s+)?next\s+(?:backlog|project|relay)\s+item$/i.test(text)
      || /^(?:继续|进入|开始|转到|接着)?(?:做)?下一(?:个|条)?(?:条目|待办)$/.test(text)) return true;
    if (!boundScopedItem || !backlogIds.size) return false;
    const match = text.match(/^(?:move\s+on\s+to|proceed\s+to|go\s+to|continue\s+with|start(?:\s+on)?|next\s*:?|下一步\s*[:：]?|转到|开始做?|接着做)\s*(?:item\s+|条目\s*)?([A-Za-z0-9][A-Za-z0-9_.-]*)(?:\s+next)?$/i);
    const target = match?.[1]?.toUpperCase();
    return Boolean(target) && backlogIds.has(target) && target !== contract.project_item.item.toUpperCase();
  };
  const boundItemInProgress = boundScopedItem && !boundItemSubmitted && effectiveReviews.some((review) => current(review)
    && projectCompletionStatus(review.projectCompletion) === 'in_progress'
    && continuationNextAction(review.checkpointNextAction) && !movesToNextItem(review.checkpointNextAction));
  // The newest checkpoint asks a person to review or accept the work: the
  // whole next action is such a request ("human review", "awaiting human
  // acceptance", "等待人工验收"), not a task that mentions reviews ("implement
  // the user review form", "实现评论的人工审核功能").
  const humanReviewRequested = effectiveReviews.some((review) => current(review) && humanReviewNextAction(review.checkpointNextAction));
  // The newest checkpoint does not say it applied the latest amendment.
  // An amendment that arrived after the newest checkpoint was written counts
  // too: the run may have ended before the worker saw it.
  const latestAmendment = Math.max(0, ...(Array.isArray(contract?.amendments) ? contract.amendments : []).map((item) => Number(item.sequence) || 0));
  const newestReviews = effectiveReviews.filter(current);
  const lateAmendment = newestReviews.length > 0 && newestReviews.every((review) => review.amendmentVersion !== latestAmendment) ? latestAmendment : 0;
  const unconfirmedAmendment = Math.max(lateAmendment, ...newestReviews.map((review) => Number(review.amendmentUnconfirmed) || 0));
  // A bound item whose next step is another item is done: listed risks (the
  // plan asks bound workers to keep future project work there) do not keep it
  // running. More work on the item itself still does, submitted or not.
  const explicitContinuationReviews = effectiveReviews.filter((review) => current(review) &&
    !(boundScopedItem && movesToNextItem(review.checkpointNextAction)) &&
    (review.checkpointRisks?.length ?? 0) > 0 && continuationNextAction(review.checkpointNextAction)
  );
  const effectiveResidualRisks = [...new Set(effectiveReviews.flatMap((review) => review.checkpointRisks ?? []))];
  const neededLater = [...new Set(effectiveReviews.filter(current).flatMap((review) => review.laterBoundaries ?? []))];
  // Deleting a request cannot release a run stopped for authorization.
  const previous = context.pendingAuthorizations ?? [];
  const gateReviews = context.checkpointProtocolError
    ? batchGateReviews(selectedReviews, acceptanceReviews, contract.task_id, context)
    : selectedReviews;
  const { openGates, pending } = openAuthorizations(gateReviews, contract.task_id, previous);
  const deferredGateCount = openGates.length;
  const stillWaiting = context.waitingOnAuthorization && (!previous.length || pending.length > 0 || deferredGateCount > 0);
  // A completion claim settles the project only when it is uncontested. When
  // another effective review (another milestone, or one whose clocks are
  // ambiguous) still says in_progress, or an authorization needed now is
  // still missing, the project is not complete: fail closed. A review that a
  // completion claim explicitly revises (revises_checkpoint_id) is superseded
  // by that claim and does not contest it.
  const completionClaims = effectiveReviews.filter((review) => projectCompletionStatus(review.projectCompletion) === 'accepted');
  const revisedByClaim = new Set(completionClaims.map((review) => review.revisesCheckpointId).filter(Boolean));
  const liveReviews = effectiveReviews.filter((review) => !revisedByClaim.has(review.checkpointId));
  // A newer checkpoint that is in progress, or that names unfinished work (a
  // risk and a continuation action), contests an older claim.
  const completionContested = liveReviews.some((review) => current(review)
    && projectCompletionStatus(review.projectCompletion) !== 'accepted'
    && (projectCompletionStatus(review.projectCompletion) === 'in_progress'
      || ((review.checkpointRisks?.length ?? 0) > 0 && continuationNextAction(review.checkpointNextAction))));
  // Revising a review does not authorize what it was waiting for: a needed-now
  // deferred gate on any effective review (revised or not) is still raised by
  // the gate pass, so the completion claim cannot settle the project.
  const projectCompletionAccepted = projectCompletionClaimed && !completionContested && deferredGateCount === 0;
  const acceptedMilestones = acceptedMilestoneIds(devPlan, acceptanceReviews, contract);
  // Count files neither proves acceptance nor distinguishes a repair from a
  // duplicate snapshot. Compare committed milestone acceptance at dispatch.
  const priorAccepted = context.priorAcceptedMilestoneIds;
  const noProgressContinuation = contract.task_scope === 'project' && !projectCompletionAccepted && dispatchStatus === 'completed' &&
    (Array.isArray(priorAccepted)
      ? Number.isInteger(context.priorCheckpointCount) && context.priorCheckpointCount > 0 &&
        !acceptedMilestones.some(id => !priorAccepted.includes(id))
      : Number.isInteger(context.priorCheckpointCount) && context.priorCheckpointCount > 0 &&
        checkpointCount <= context.priorCheckpointCount);
  // An unfinished batch: the only open reviews are status-only phase records
  // (in_progress, nothing failed or blocked), one of them the checkpoint this
  // run was assigned, and the worker exited normally.
  // The id comes from the plan the run was dispatched with (the worker can
  // edit dev_plan.json), and the checkpoint must be that id's own file (a
  // rewritten older file does not count). An operator's acceptance refresh
  // passes no id: no worker ran, so nothing continues from it.
  const assignedCheckpointId = typeof context.assignedCheckpointId === 'string' ? context.assignedCheckpointId : null;
  const unfinishedReviews = effectiveReviews.filter((review) => review.status !== 'accepted');
  const humanReviewAsked = effectiveReviews.some((review) => current(review) && humanReviewNextAction(review.checkpointNextAction));
  // An item review records a verdict once; it is never continued as a batch.
  const batchInProgress = dispatchStatus === 'completed' && blockedCount === 0 && Boolean(assignedCheckpointId) && !humanReviewAsked && !context.itemReview
    && unfinishedReviews.length > 0 && unfinishedReviews.every((review) => review.phaseOnly === true)
    && unfinishedReviews.some((review) => review.checkpointId === assignedCheckpointId && path.basename(String(review.checkpointFile ?? '')) === `${assignedCheckpointId}.json`)
    && !allReviews.some((review) => review.invalidCheckpoint === true) && context.invalidCheckpointBaseline !== true;
  let amendmentOnly = false;
  let outcome = 'needs_revision';
  let batchContinuation = false;

  // A worker can stop after persisting a blocker but before writing a handoff.
  // Use effective reviews, not historical blockers, before permitting recovery.
  if (['runtime_interrupted', 'runtime_blocked', 'failed', 'verify_failed'].includes(dispatchStatus) && blockedCount > 0) {
    outcome = 'blocked';
    reasons.push(`${blockedCount} effective acceptance review(s) block automatic continuation.`);
    nextActions.push('Resolve the recorded human/external blocker before any continuation.');
  } else if (dispatchStatus === 'runtime_interrupted') {
    outcome = 'runtime_interrupted';
    reasons.push(`A recoverable runtime interruption stopped the worker${dispatchFailure?.category ? ` (${dispatchFailure.category})` : ''}.`);
    nextActions.push('Rotate the worker session and resume from the latest durable checkpoint without creating a development revision.');
  } else if (dispatchStatus === 'runtime_blocked' || context.checkpointProtocolError) {
    outcome = 'runtime_blocked';
    if (context.checkpointProtocolError) {
      const { expected_file, category } = context.checkpointProtocolError;
      reasons.push(`Checkpoint protocol error: worker exited without a valid current ${expected_file} (${category}).`);
      nextActions.push('Stopped without automatic retry. Reconcile side effects first; do not replay actions or fabricate evidence. Repair the worker handoff, then manually resume with the newly assigned checkpoint and verified evidence.');
    } else if (dispatchFailure?.category === 'handoff_scope_required') {
      reasons.push(dispatchFailure.message);
      nextActions.push('Preserve checkpoints; bind a new bounded task to one authoritative backlog item and require independent item review before relaying. Do not requeue this broad task.');
    } else if (['handoff_invalid', 'handoff_progress_invalid', 'handoff_limit_reached'].includes(dispatchFailure?.category)) {
      reasons.push(dispatchFailure.message);
      nextActions.push('Repair the handoff using the checked writer, preserving checkpoint evidence and all external/human gates; do not replay completed work.');
    } else {
      reasons.push('Recoverable runtime interruption retries were exhausted.');
      nextActions.push('Inspect the runtime transport/session failure before resuming the project.');
    }
  } else if (dispatchStatus === 'blocked_preflight') {
    outcome = 'blocked';
    reasons.push('Preflight blocked the task before development dispatch.');
    nextActions.push('Resolve preflight findings and rerun the queue task.');
  } else if (dispatchStatus === 'needs_human_input' && dispatchFailure?.category === 'business_outcome_unsupported') {
    outcome = 'blocked';
    reasons.push('Business outcome enforcement cannot run with this queue configuration: ' + (dispatchFailure.message ?? dispatchFailure.reason ?? 'unsupported configuration') + '.');
    nextActions.push('Disable the task worktree or set the outcome mode to shadow, then rerun the queue task.');
  } else if (dispatchStatus === 'needs_human_input' && dispatchFailure?.category === 'source_impact_record_missing') {
    outcome = 'blocked';
    reasons.push('The source-impact record for the selected business batch is missing after enrollment; the runner will not re-baseline from current sources on its own.');
    nextActions.push(dispatchFailure.message ?? 'Restore the source-impact record, or review the sources and remove the enrollment marker to re-baseline.');
  } else if (dispatchStatus === 'needs_human_input' && dispatchFailure?.category === 'business_replan_required') {
    outcome = 'blocked';
    reasons.push('Registered business batches are exhausted or require operator replanning; the original project scope is not complete.');
    nextActions.push('Select and register the next eligible original business flow with an independent outcome contract, or retain explicit blockers. Do not create recursive support work or retry a development dispatch.');
  } else if (dispatchStatus === 'needs_human_input') {
    outcome = 'blocked';
    reasons.push('Development dispatch reached a blocker that requires human action.');
    nextActions.push('Resolve the human/device/environment blocker before any retry.');
  } else if (['worktree_failed', 'runtime_error'].includes(dispatchStatus)) {
    outcome = 'blocked';
    reasons.push(`Task infrastructure failed with status ${dispatchStatus}.`);
    nextActions.push('Inspect the run artifact and fix the local runner or worktree blocker.');
  } else if (dispatchStatus === 'verify_failed') {
    outcome = 'needs_revision';
    reasons.push('Development dispatch completed, but configured verification failed.');
    nextActions.push('Revise the development result until configured verification passes.');
  } else if (dispatchStatus === 'failed') {
    outcome = 'needs_revision';
    reasons.push('Development dispatch failed.');
    nextActions.push('Inspect dispatcher output and rerun development.');
  } else if (checkpointCount === 0) {
    outcome = 'needs_revision';
    reasons.push('No development checkpoints were recorded.');
    nextActions.push('Write at least one checkpoint with summary, verification, blockers, and risks.');
  } else if (reviewCount === 0) {
    outcome = 'needs_revision';
    reasons.push('No acceptance reviews were recorded.');
    nextActions.push('Run acceptance review against the produced checkpoints.');
  } else if (blockedCount > 0) {
    outcome = 'blocked';
    reasons.push(`${blockedCount} acceptance review(s) are blocked.`);
    nextActions.push('Resolve blockers or request the required human/external input.');
  } else if (allReviews.some(review => review.invalidCheckpoint === true) || context.invalidCheckpointBaseline === true) {
    outcome = 'needs_revision';
    reasons.push('Invalid checkpoint evidence or unknown pre-dispatch baseline prevents automatic acceptance.');
    nextActions.push('Repair invalid records and explicitly revise from a validated baseline; unknown history is not new accepted progress.');
  } else if (batchInProgress) {
    // The run's own checkpoint says the batch is still in progress and
    // nothing failed: continue it (with the continuation guards that stop a
    // run that made no progress), instead of waiting for a person to revise.
    outcome = 'project_in_progress';
    batchContinuation = true;
    reasons.push(`The current batch is in progress (checkpoint ${assignedCheckpointId}).`);
    nextActions.push('Continue the batch from the current state and update this run\'s checkpoint; mark it ready_for_acceptance when the batch is complete and verified.');
  } else if (reviseCount > 0) {
    outcome = 'needs_revision';
    reasons.push(`${reviseCount} acceptance review(s) require development revision.`);
    for (const review of effectiveReviews.filter(x => x.invalidRevisionCoverage)) {
      reasons.push('Checkpoint ' + review.checkpointId + ': ' + review.revisionCoverageErrors.join('; '));
    }
    nextActions.push('Revise development output using acceptance feedback, then produce a new checkpoint.');
  } else if (acceptedCount < Math.max(requiredCheckpoints, 1)) {
    outcome = 'needs_revision';
    reasons.push(`Accepted checkpoints (${acceptedCount}) do not cover required checkpoints (${Math.max(requiredCheckpoints, 1)}).`);
    // An accepted checkpoint whose milestone_id names no planned milestone
    // covers nothing: say which label to use instead of leaving a count.
    const plannedIds = Array.isArray(devPlan?.checkpoints) ? devPlan.checkpoints.map((checkpoint) => checkpoint?.id).filter(Boolean) : [];
    const mislabelled = effectiveReviews.filter((review) => review.status === 'accepted' && review.milestoneId != null && !plannedIds.includes(review.milestoneId));
    for (const review of mislabelled) {
      reasons.push(`Checkpoint ${review.checkpointId} is accepted but its milestone_id "${review.milestoneId}" is not a planned milestone (${plannedIds.join(', ') || 'none'}).`);
    }
    nextActions.push(mislabelled.length && plannedIds.length === 1
      ? `Write the next checkpoint with milestone_id "${plannedIds[0]}" (the planned milestone), copying checkpoint_schema from the development plan.`
      : 'Complete and review the remaining planned checkpoints.');
  } else if (noProgressContinuation) {
    outcome = 'needs_revision';
    reasons.push('Project dispatch produced no new committed and accepted milestone.');
    nextActions.push('Select and commit a concrete next batch before automatic continuation.');
  } else if (itemReviewRequired && !boundItemSubmitted && deferredGateCount === 0 &&
      (humanReviewRequested || (!boundItemInProgress && explicitContinuationReviews.length === 0))) {
    // Stage acceptance cannot silently replace independent item submission.
    outcome = 'needs_revision';
    reasons.push(`Bound item ${contract.project_item.item} has no current independent review submission from this task.`);
    nextActions.push(`Submit this item's completed evidence with project-item-submit --project ${contract.project_item.project} --item ${contract.project_item.item}; do not replay accepted work or approve the parent project.`);
  } else if (humanReviewRequested && !projectCompletionAccepted && deferredGateCount === 0) {
    outcome = 'ready_for_human_review';
    reasons.push('The latest checkpoint asks for a human review or acceptance.');
    nextActions.push('Review the latest checkpoint: approve the task if it is done, or request changes.');
  } else if ((contract.task_scope === 'project' || (!boundScopedItem && projectCompletionInProgress) || boundItemInProgress || explicitContinuationReviews.length > 0 || deferredGateCount > 0) && !projectCompletionAccepted) {
    outcome = 'project_in_progress';
    reasons.push('The latest milestone is accepted, but the project terminal contract is not accepted.');
    if (projectCompletionInProgress) reasons.push('The latest effective checkpoint explicitly marks project completion as in_progress.');
    if (explicitContinuationReviews.length > 0) reasons.push(`${explicitContinuationReviews.length} accepted checkpoint(s) record unresolved risks and an explicit continuation action.`);
    if (deferredGateCount > 0) reasons.push(`${deferredGateCount} deferred authorization gate(s) remain and must be materialized as waiting gates when no unrelated safe work is actionable.`);
    nextActions.push('Reread the authoritative project ledger and continue with the next safe actionable backlog item, or wait on a structured authorization gate.');
  } else if (contract.requires_human_gate || unconfirmedAmendment) {
    outcome = 'ready_for_human_review';
    amendmentOnly = !contract.requires_human_gate && !humanReviewRequested &&
      newestReviews.length === 1 && newestReviews[0].checkpointId === assignedCheckpointId &&
      newestReviews[0].status === 'accepted' && !newestReviews[0].invalidAmendment;
    if (unconfirmedAmendment) {
      reasons.push(`The work is accepted, but its latest checkpoint does not confirm amendment ${unconfirmedAmendment} (amendment_version): a person should check the amendment was applied.`);
      nextActions.push(`Check that amendment ${unconfirmedAmendment} was applied; approve, or request changes naming what is missing.`);
    }
    if (contract.requires_human_gate) reasons.push('All reviewed checkpoints are accepted, and the task contract requires a human gate.');
    nextActions.push('Present the artifacts to the human reviewer before apply/send/publish/destructive action.');
  } else {
    outcome = 'ready_to_apply';
    reasons.push('All reviewed checkpoints are accepted and no human gate is required by the task contract.');
    nextActions.push('Proceed with the configured local apply/report step if one exists.');
  }
  // Project records changed during this run outside the review path (an item
  // accepted or decided, a reconciliation cleared): a person confirms first.
  const integrityIssues = Array.isArray(context.integrityIssues) ? context.integrityIssues : [];
  // A project item review that ended without recording its verdict did not
  // do its job, whatever its checkpoint says.
  if (context.reviewVerdictMissing && ['ready_to_apply', 'project_in_progress', 'ready_for_human_review'].includes(outcome)) {
    outcome = 'needs_revision';
    reasons.push('The review recorded no verdict (project-item-review was not run, or was refused).');
    nextActions.splice(0, nextActions.length, 'Run the review again (requeue this task), or submit the item again with --replace.');
  }
  // A review can stop automatic work, but cannot settle an authorization
  // needed now or turn failed acceptance into an approvable delivery.
  const missingSubmission = itemReviewRequired && !boundItemSubmitted;
  const disposition = reviewDisposition(outcome, {
    deferred: deferredGateCount > 0,
    waiting: stillWaiting || (deferredGateCount > 0 && (context.stoppedContinuation || context.checkpointProtocolError)),
    review: context.executionReviewRequired || integrityIssues.length > 0,
    missingSubmission,
    rejected: context.refresh && submittedForThisTask && submission?.state === 'rejected'
  });
  const waitingOnAuthorization = disposition === 'wait';
  if (waitingOnAuthorization) {
    outcome = 'blocked';
    nextActions.unshift('Grant or refuse the outstanding authorization before continuing. If the receipt is ambiguous, supply the original required_authority and a nonempty authority_ref.');
  } else if (disposition === 'revise') {
    outcome = 'needs_revision';
    reasons.push(`Bound item ${contract.project_item.item} has no current independent review submission from this task.`);
    nextActions.splice(0, nextActions.length, 'Submit current evidence with project-item-submit before requesting approval.');
  } else if (disposition === 'review') {
    outcome = 'ready_for_human_review';
    if (context.executionReviewRequired) {
      reasons.push(context.stoppedContinuation?.stopReason ?? 'The original run requires human review.');
      nextActions.splice(0, nextActions.length, 'Review the corrected delivery before approval.');
    }
  }
  if (integrityIssues.length) {
    // Surface an unreviewable run to the operator even when it wrote no
    // checkpoint. Ordinary approval still requires checkpoint evidence.
    if (!context.refresh && !checkpointCount && !context.reviewVerdictMissing && outcome !== 'blocked') {
      outcome = 'ready_for_human_review';
    }
    reasons.push(...integrityIssues.map((issue) => `During this run ${issue}, outside the review and decision path.`));
    nextActions.unshift('Check these project record changes and undo any that were not legitimate before proceeding.');
  }

  return {
    version: 1,
    task_id: contract.task_id,
    generated_by: 'deterministic_final_judge_v1',
    outcome,
    ...(amendmentOnly && !integrityIssues.length && outcome === 'ready_for_human_review' ? { pending_amendment: unconfirmedAmendment } : {}),
    ...(batchContinuation && outcome === 'project_in_progress' ? { batch_in_progress: assignedCheckpointId } : {}),
    ...(integrityIssues.length ? { integrity_issues: integrityIssues } : {}),
    ...(missingSubmission ? { missing_item_submission: true } : {}),
    ...(waitingOnAuthorization ? { waiting_on_authorization: true } : {}),
    ...(openGates.length || pending.length ? { pending_authorizations: [
      ...openGates, ...pending.filter(request => !openGates.some(item => item.key === request.key))
    ] } : {}),
    ...(context.executionReviewRequired ? { execution_review_required: true } : {}),
    ...(context.stoppedContinuation ? { stopped_continuation: context.stoppedContinuation } : {}),
    ...(context.stoppedBatch ? { stopped_batch: context.stoppedBatch } : {}),
    risk_level: contract.risk_level,
    requires_human_gate: contract.requires_human_gate,
    dispatch_status: dispatchStatus,
    ...(context.checkpointProtocolError ? { checkpoint_protocol_error: context.checkpointProtocolError } : {}),
    invalid_checkpoint_baseline: context.invalidCheckpointBaseline === true,
    no_progress_continuation: noProgressContinuation && outcome === 'needs_revision',
    no_progress_accepted_milestone_baseline: noProgressContinuation
      ? (Array.isArray(priorAccepted) ? priorAccepted : acceptedMilestones) : null,
    no_progress_plan_baseline: noProgressContinuation && Number.isInteger(context.priorPlannedCheckpointCount)
      ? context.priorPlannedCheckpointCount : null,
    reasons,
    next_actions: nextActions,
    sources: {
      task_contract: 'task_contract.json',
      acceptance_plan: 'acceptance_plan.json',
      dev_plan: 'dev_plan.json',
      checkpoints_dir: 'checkpoints/',
      reviews_dir: 'reviews/'
    },
    coverage: {
      planned_checkpoints: requiredCheckpoints,
      produced_checkpoints: checkpointCount,
      reviews: reviewCount,
      historical_reviews: allReviews.length,
      effective_review_ids: effectiveReviews.map((review) => review.checkpointId),
      terminal_lock: effectiveReviews.some((review) => terminalTaskReview(review, contract)),
      accepted: acceptedCount,
      revise: reviseCount,
      blocked: blockedCount,
      deferred_gates: deferredGateCount,
      explicit_continuations: explicitContinuationReviews.length,
      rubric_items: Array.isArray(acceptancePlan?.rubric) ? acceptancePlan.rubric.length : 0,
      automation_suggestions: Array.isArray(acceptancePlan?.automation) ? acceptancePlan.automation.length : 0
    },
    residual_risks: [
      ...(contract.requires_human_gate ? ['Human gate still required before external or high-risk action.'] : []),
      ...(context.verificationFailed ? ['Configured verification has failing commands.'] : []),
      ...neededLater.map((item) => `Needed later, not authorized by this acceptance: ${item}.`),
      ...(Number(context.pendingReconciliation) > 0 ? [`${context.pendingReconciliation} amendment(s) to the project are not yet reflected in its files (update them, then project-reconcile).`] : []),
      ...effectiveResidualRisks
    ],
    ...(neededLater.length ? { later_boundaries: neededLater } : {}),
    created_at: new Date().toISOString()
  };
}

// Only a batch continuation has committed to the assigned-file protocol.
// Legacy project workers can repair planned files in place. A recovered run
// may also have unjudged evidence from its interrupted predecessor.
export function requiresBatchCheckpoint(task) {
  return !task.itemReview && (task.batchCheckpointRequired ||
    (task.continuationKind === 'batch' && lastTaskTransition(task) === 'project_continued'));
}

// Read exactly the bytes used by acceptance and the checkpoint fence. A
// legacy worker can omit loop_run_id, but cannot name another run or task.
function ownedBatchCheckpoint(reviews, file, taskId, runId) {
  const bytes = reviews.reviewedBytes?.get(file);
  if (!bytes) return null;
  let record;
  try { record = JSON.parse(bytes.toString('utf8')); } catch { return null; }
  if (!record || record.task_id !== taskId || (Object.hasOwn(record, 'loop_run_id') && record.loop_run_id !== runId)) return null;
  return record;
}

function batchGateReviews(selected, reviews, taskId, context) {
  // A failed handoff may still need the owner. Only new, owned evidence
  // can ask. Unchanged history cannot reopen a consumed request on retry.
  const assigned = context.assignedCheckpointId;
  const requests = [];
  for (const review of selected) {
    if (!review.checkpointFile || (!review.deferredGates?.length && !review.settledGateActions?.length) ||
        context.priorCheckpointFiles?.get(review.checkpointFile) === review.checkpointDigest) continue;
    const file = path.basename(review.checkpointFile);
    if (!ownedBatchCheckpoint(reviews, file, taskId, context.runId)) continue;
    // The runner reserves a fresh slot on every dispatch. A worker-supplied
    // ID cannot occupy a future slot or alias an earlier gate. Distinguish
    // extra files within the same dispatch without using them as path names.
    const checkpointId = file === assigned + '.json' ? assigned
      : assigned + '.' + createHash('sha256').update(file).digest('hex').slice(0, 16);
    requests.push({ ...review, checkpointId, gateSource: { file, sha256: review.checkpointDigest } });
  }
  return requests;
}

function batchProtocolError(task, context, devPlan, reviews, contract) {
  const id = context.assignedCheckpointId;
  if (!context.fence || !id || !['completed', 'failed', 'verify_failed'].includes(context.dispatchStatus) ||
      context.itemReview || !requiresBatchCheckpoint(task)) return null;
  const file = id + '.json';
  const record = ownedBatchCheckpoint(reviews, file, task.id, context.runId);
  const schema = { checkpoint_id: id, task_id: task.id };
  if (record?.milestone_id != null) schema.milestone_id = context.launchPlan?.checkpoint_schema?.milestone_id;
  const effective = selectEffectiveAcceptanceReviews(devPlan, reviews, contract);
  if (record &&
      !checkpointBindingErrors(record, schema, (context.launchPlan?.checkpoints ?? []).map(c => c.id)).length &&
      effective.some(r => r.checkpointId === id && path.basename(r.checkpointFile ?? '') === file &&
        !context.priorCheckpointFiles?.has(r.checkpointFile))) return null;
  // An explicit blocker already stops work. Deferred gates alone do not.
  if (effective.some(r => r.status === 'blocked' && r.checkpointFile &&
      ownedBatchCheckpoint(reviews, path.basename(r.checkpointFile), task.id, context.runId))) return null;
  return { category: reviews.reviewedBytes?.has(file) ? 'invalid_assigned_checkpoint' : 'missing_assigned_checkpoint',
    expected_file: 'checkpoints/' + file, assigned_checkpoint_id: id };
}

export async function writeFinalJudgement(root, queue, task, taskContract, acceptancePlan, devPlan, checkpoints, acceptanceReviews, context = {}) {
  if (!taskContract?.contract || !acceptancePlan?.plan || !devPlan?.plan) return null;
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const file = path.join(dir, 'final_judgement.json');
  // Amendments that arrived during the run count against the newest checkpoint.
  const contract = await mergeLiveAmendments(root, queue, task.id, taskContract.contract, 'supplemental_requirements').catch(() => taskContract.contract);
  // Acceptance refresh has no live run context: resolve the same durable
  // submission rather than treating an already submitted item as missing.
  if (context.projectItemSubmission === undefined) {
    context = { ...context, projectItemSubmission: await taskItemSubmission(root, task) };
  }
  // A submission counts for this task when this task or an earlier round of
  // it (a revision has a new id) made it, or a person did after the task was
  // queued.
  if (context.projectItemSubmitterTaskIds === undefined && task.projectId && task.backlogItemId && !task.itemReview) {
    context = { ...context, projectItemSubmitterTaskIds: await taskRevisionLineage(root, queue, task).catch(() => [task.id]), taskEnqueuedAt: task.enqueuedAt ?? null };
  }
  if (context.projectBacklogItemIds === undefined && task.projectId && task.backlogItemId && !task.itemReview) {
    const spec = await readJson(projectConfigPathFor(root, normalizeProjectId(task.projectId))).catch(() => null);
    const rows = spec ? await relayBacklogItems(root, spec).catch(() => null) : null;
    context = { ...context, projectBacklogItemIds: (rows ?? []).map((item) => item.id).filter((id) => id != null) };
  }
  if (context.projectItemReviewRequired === undefined && task.projectId && task.backlogItemId && !task.itemReview) {
    context = { ...context, projectItemReviewRequired: await projectItemReviewRequired(root, normalizeProjectId(task.projectId), task.backlogItemId).catch(() => true) };
  }
  const protocolError = batchProtocolError(task, context, devPlan.plan, acceptanceReviews, contract);
  const judgement = buildFinalJudgement(
    contract,
    acceptancePlan.plan,
    devPlan.plan,
    checkpoints,
    acceptanceReviews,
    protocolError ? {
      ...context, checkpointProtocolError: protocolError,
      // Retain the original dispatch failure as well as the retry constraint.
      dispatchStatus: context.dispatchStatus === 'completed' ? 'runtime_blocked' : context.dispatchStatus
    } : context
  );
  const fenced = context.fence === true ? await checkpointFenceEventsSinceSeal(dir).catch(() => acceptanceReviews?.fencedCheckpoints ?? []) : [];
  if (fenced.length) {
    judgement.fenced_checkpoints = fenced;
    judgement.residual_risks = [...(judgement.residual_risks ?? []),
      `Checkpoint fence: ${fenced.map((item) => `${item.file} ${item.action} (${item.reason})`).join('; ')}.${fenced.some((item) => ['restored', 'quarantined'].includes(item.action)) ? ' The worker of an earlier run may still be running.' : ''}`];
  }
  // What this run left behind is now the evidence of record: seal it, and
  // the id it was assigned but did not write (before the judgement is
  // written, so a seal failure is recorded in it).
  const assigned = context.assignedCheckpointId ?? devPlan.plan.checkpoint_schema?.checkpoint_id;
  // Seal what this judgement read, not what is on disk now (a worker still
  // writing must not have its bytes sealed unjudged).
  const reviewed = reviewedCheckpointDigests(acceptanceReviews);
  judgement.acceptance_policy_version = acceptancePolicyVersion;
  if (acceptanceReviews?.deliveryDigests) judgement.delivery_digests = acceptanceReviews.deliveryDigests;
  judgement.evidence_digest = acceptanceEvidenceDigest(contract, acceptancePlan.plan, devPlan.plan, reviewed, judgement.delivery_digests);
  if (context.refresh && judgement.outcome === 'needs_revision') judgement.refreshed_revision = true;
  if ((context.fence === true || context.sealReviewed === true) && devPlan.checkpointsDir) await sealCheckpoints(dir, path.join(root, devPlan.checkpointsDir), { assignedFile: context.fence === true && assigned ? `${assigned}.json` : null, runId: context.runId ?? task.runId ?? null, reviewed, reviewedBytes: acceptanceReviews?.reviewedBytes ?? null })
    .catch((error) => { judgement.fence_error = error instanceof Error ? error.message : String(error); });
  await writeJson(file, judgement);
  return {
    judgement,
    file: path.relative(root, file)
  };
}

function revisionActionFromReview(review) {
  const actions = [];
  for (const item of review.failed ?? []) {
    actions.push({
      checkpoint_id: review.checkpoint_id,
      source: 'acceptance_review.failed',
      check: item.check ?? 'unknown',
      evidence: item.evidence ?? null,
      suggested_fix: item.suggested_fix ?? 'Revise the checkpoint until this acceptance check passes.',
      ...(item.critic ? { critic: item.critic } : {}),
      ...(item.critic_source ? { critic_source: item.critic_source } : {}),
      ...(item.critic_focus ? { critic_focus: item.critic_focus } : {}),
      ...(Array.isArray(item.required_evidence) ? { required_evidence: item.required_evidence } : {}),
      ...(Array.isArray(item.missing_evidence) ? { missing_evidence: item.missing_evidence } : {}),
      ...(Array.isArray(item.next_development_goals) ? { next_development_goals: item.next_development_goals } : {}),
      ...(Array.isArray(item.evidence_results) ? { evidence_results: item.evidence_results } : {})
    });
  }
  for (const item of review.blocked ?? []) {
    actions.push({
      checkpoint_id: review.checkpoint_id,
      source: 'acceptance_review.blocked',
      check: typeof item === 'object' && item !== null ? item.check ?? 'blocker' : 'blocker',
      evidence: typeof item === 'string' ? item : JSON.stringify(item),
      suggested_fix: typeof item === 'object' && item !== null
        ? item.suggested_fix ?? 'Resolve this blocker or request the required human/external input before the next checkpoint.'
        : 'Resolve this blocker or request the required human/external input before the next checkpoint.',
      ...(typeof item === 'object' && item !== null && item.critic ? { critic: item.critic } : {}),
      ...(typeof item === 'object' && item !== null && item.critic_source ? { critic_source: item.critic_source } : {}),
      ...(typeof item === 'object' && item !== null && item.critic_focus ? { critic_focus: item.critic_focus } : {}),
      ...(typeof item === 'object' && item !== null && Array.isArray(item.required_evidence) ? { required_evidence: item.required_evidence } : {}),
      ...(typeof item === 'object' && item !== null && Array.isArray(item.missing_evidence) ? { missing_evidence: item.missing_evidence } : {}),
      ...(typeof item === 'object' && item !== null && Array.isArray(item.next_development_goals) ? { next_development_goals: item.next_development_goals } : {}),
      ...(typeof item === 'object' && item !== null && Array.isArray(item.evidence_results) ? { evidence_results: item.evidence_results } : {})
    });
  }
  if (actions.length === 0 && review.status !== 'accepted') {
    actions.push({
      checkpoint_id: review.checkpoint_id,
      source: 'acceptance_review.status',
      check: 'review_status',
      evidence: `Review status is ${review.status ?? 'unknown'}.`,
      suggested_fix: 'Inspect the acceptance review and produce a revised checkpoint.'
    });
  }
  return actions;
}

// The reviews the final judgement actually used: superseded historical
// reviews (an old cp1 failure a later checkpoint fixed) are not goals.
function effectiveRevisionReviewFiles(contract, devPlan, finalJudgement, acceptanceReviews) {
  const reviews = Array.isArray(acceptanceReviews?.reviews) ? acceptanceReviews.reviews : null;
  if (!reviews) return acceptanceReviews?.files ?? [];
  const judged = finalJudgement?.judgement?.coverage?.effective_review_ids;
  const effective = Array.isArray(judged)
    ? reviews.filter((review) => judged.includes(review.checkpointId))
    : selectEffectiveAcceptanceReviews(devPlan, acceptanceReviews, contract);
  return effective.map((review) => review.file).filter(Boolean);
}

async function buildRevisionRequest(root, contract, acceptancePlan, devPlan, finalJudgement, acceptanceReviews) {
  const actions = [];
  const effectiveFiles = effectiveRevisionReviewFiles(contract, devPlan, finalJudgement, acceptanceReviews);
  for (const file of effectiveFiles) {
    try {
      const review = await readJson(path.join(root, file));
      if (review.status !== 'accepted') actions.push(...revisionActionFromReview(review));
    } catch (err) {
      actions.push({
        checkpoint_id: 'unknown',
        source: 'acceptance_review.read_error',
        check: 'review_artifact_readable',
        evidence: `${file}: ${err instanceof Error ? err.message : String(err)}`,
        suggested_fix: 'Regenerate the acceptance review artifact before retrying development.'
      });
    }
  }

  // The judgement's reasons are why revision is needed (e.g. a required
  // checkpoint is not covered); they are always goals, not only a fallback.
  for (const reason of finalJudgement.judgement.reasons ?? []) {
    actions.push({
      checkpoint_id: null,
      source: 'final_judgement.reason',
      check: 'final_judgement',
      evidence: reason,
      suggested_fix: (finalJudgement.judgement.next_actions ?? [])[0] ?? 'Revise development output and produce a new checkpoint.'
    });
  }

  return {
    version: 1,
    task_id: contract.task_id,
    generated_by: 'deterministic_revision_request_v1',
    source_final_judgement: 'final_judgement.json',
    source_acceptance_reviews: acceptanceReviews?.files ?? [],
    effective_acceptance_reviews: effectiveFiles,
    risk_level: contract.risk_level,
    requires_human_gate: contract.requires_human_gate,
    status: 'requested',
    summary: 'Development must revise the result and produce a new checkpoint for acceptance review.',
    revision_goals: actions,
    carry_forward: {
      acceptance_rubric: (acceptancePlan.rubric ?? []).map((item) => item.id),
      planned_checkpoint_ids: (devPlan.checkpoints ?? []).map((item) => item.id),
      blocked_actions: contract.constraints?.blocked_actions ?? []
    },
    next_checkpoint: {
      suggested_id: `cp${Math.max((acceptanceReviews?.count ?? 0) + 1, 2)}`,
      required_status: 'ready_for_acceptance',
      required_fields: ['summary', 'files_changed', 'verification', 'blockers', 'risks', 'next_action']
    },
    created_at: new Date().toISOString()
  };
}

export async function writeRevisionRequest(root, queue, task, taskContract, acceptancePlan, devPlan, finalJudgement, acceptanceReviews, { refresh = false } = {}) {
  if (finalJudgement?.judgement?.outcome !== 'needs_revision') return null;
  if (!taskContract?.contract || !acceptancePlan?.plan || !devPlan?.plan) return null;
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const file = path.join(dir, refresh ? 'refreshed_revision_request.json' : 'revision_request.json');
  const request = await buildRevisionRequest(root, taskContract.contract, acceptancePlan.plan, devPlan.plan, finalJudgement, acceptanceReviews);
  request.evidence_digest = finalJudgement.judgement.evidence_digest;
  await writeJson(file, request);
  return {
    request,
    file: path.relative(root, file)
  };
}
