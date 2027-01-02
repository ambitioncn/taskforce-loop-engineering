// Reading project specs, backlogs, item reviews and change records.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { digest as reviewHash, isReviewDigest } from '../review-host.mjs';
import {
  canonicalJson, exists, listJson, normalizeLanguage, normalizeLoopId, readJson, safeRelativePath
} from './base.mjs';
import { queueSubdirFor, safeTaskId, taskRuntimeDirFor } from './queue-files.mjs';

// A progress number: 0-100 (as workers are asked to write it), as a number or
// a numeric string such as "60" or "60%". Anything else is no number.
export function progressNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*%?$/);
  return match ? Number(match[1]) : null;
}

export function normalizeProjectId(id) {
  return normalizeLoopId(id);
}

export function projectRuntimeDirFor(root, project) {
  return path.join(root, 'runtime', 'loops', 'projects', normalizeProjectId(project));
}

export function projectConfigPathFor(root, project) {
  return path.join(root, 'configs', 'loops', 'projects', `${normalizeProjectId(project)}.json`);
}

export function projectContractVersion(spec) {
  return spec.contractVersion ?? spec.contract_version ?? spec.schemaVersion ?? null;
}

export function projectContractHash(spec) {
  return createHash('sha256').update(JSON.stringify(spec)).digest('hex');
}

export async function projectSpecs(root) {
  const dir = path.join(root, 'configs', 'loops', 'projects');
  const specs = [];
  for (const file of await listJson(dir)) {
    try {
      const spec = await readJson(path.join(dir, file));
      if (spec?.project) specs.push(spec);
    } catch { /* doctor reports malformed project files through its normal config checks */ }
  }
  return specs;
}

export function acceptedTerminalRecord(record) {
  if (!record || typeof record !== 'object') return false;
  const accepted = record.status === 'accepted' || record.terminalState?.accepted === true || record.terminalAccepted === true;
  const unmet = Array.isArray(record.unmet) ? record.unmet : [];
  const blockers = Array.isArray(record.blockers) ? record.blockers : [];
  return accepted && unmet.length === 0 && blockers.length === 0;
}

export async function projectAcceptanceRecord(root, spec) {
  const configuredAcceptanceLedger = spec?.acceptanceLedger ?? spec?.ledger;
  const configuredTerminalContract = spec?.terminalContract;
  const configured = configuredAcceptanceLedger ?? configuredTerminalContract;
  if (!configured) return null;
  try {
    const kind = configuredAcceptanceLedger ? 'project acceptance ledger' : 'project terminal contract';
    const file = path.resolve(root, safeRelativePath(configured, kind));
    const record = await readJson(file);
    return { file, record, source: configuredAcceptanceLedger ? 'acceptance_ledger' : 'terminal_contract' };
  } catch {
    return null;
  }
}

export async function projectTerminalAccepted(root, spec) {
  const acceptance = await projectAcceptanceRecord(root, spec);
  return acceptedTerminalRecord(acceptance?.record);
}

const backlogIdPattern = (id) => new RegExp(`(^|[^A-Za-z0-9_-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_-]|$)`);
const embeddedBacklogIds = (specs) => new Set(specs.flatMap((spec) => (spec.backlog ?? []).map((item) => String(item?.id ?? '')).filter(Boolean)));
const matchBacklogIds = (ids, text) => [...ids].filter((id) => backlogIdPattern(id).test(text));

// Items a checkpoint mentions anywhere, next action included, among the
// embedded backlogs: only to tell which project it is about.
function requirementIdsFromCheckpoint(checkpoint, specs) {
  const explicit = checkpoint?.requirement_ids ?? checkpoint?.requirementIds;
  if (Array.isArray(explicit)) return [...new Set(explicit.map(String))];
  const text = JSON.stringify({
    milestone_id: checkpoint?.milestone_id,
    blockers: checkpoint?.blockers,
    next_action: checkpoint?.next_action
  });
  return matchBacklogIds(embeddedBacklogIds(specs), text);
}

// An id read from a backlog file is matched in prose only when it looks like
// an identifier (a letter and a digit, or a separator: "PAY-01", "CW-06.3");
// "2", "tests" or "deploy" appear in ordinary sentences.
const identifierLike = (id) => /[A-Za-z]/.test(id) && /[0-9._-]/.test(id) && id.length >= 3;

// The backlog items a checkpoint's gate is about, within the gate's own
// project: the ids it lists, else the items its blockers, deferred gates and
// milestone name. Its next action is where the work goes next, not what is
// blocked: an item named only there stays available as safe work (counting
// it stopped projects for a future authorization while that very item was the
// safe next step). Items come from the embedded backlog and the backlog files
// (the checkpoint's own included); an unreadable file adds none.
export async function gateRequirementIds(root, checkpoint, spec) {
  const explicit = checkpoint?.requirement_ids ?? checkpoint?.requirementIds;
  if (Array.isArray(explicit)) return [...new Set(explicit.map(String))];
  if (!spec || !checkpoint) return [];
  const sources = { milestone_id: checkpoint.milestone_id, blockers: checkpoint.blockers, deferred_gates: checkpoint.deferred_gates };
  if (!Object.values(sources).some((value) => value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0))) return [];
  const text = JSON.stringify(sources);
  const ids = new Set((spec.backlog ?? []).map((item) => String(item?.id ?? '')).filter(Boolean));
  for (const item of await projectBacklogItems(root, spec, checkpoint).catch(() => [])) {
    const id = String(item?.id ?? '');
    if (identifierLike(id)) ids.add(id);
  }
  return matchBacklogIds(ids, text);
}

// A project is mentioned only as a whole token: "ui" must not match "build".
// Project ids are [A-Za-z0-9._-], so neighbouring id characters (or a
// trailing dot followed by one) mean the name is part of another word.
function projectNameMentioned(text, project) {
  const name = String(project ?? '').toLowerCase();
  if (!name) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9_-])${escaped}(?![a-z0-9_-]|\\.[a-z0-9])`, 'i').test(text);
}

export function inferProjectSpec(task, checkpoint, specs, requirementIds = []) {
  const explicit = checkpoint?.project_id
    ?? checkpoint?.projectId
    ?? checkpoint?.project_completion?.project
    ?? checkpoint?.projectCompletion?.project
    ?? task?.project_id
    ?? task?.projectId;
  if (explicit) return specs.find((spec) => spec.project === explicit) ?? null;
  const text = `${task?.title ?? ''}\n${task?.body ?? ''}`.toLowerCase();
  const candidates = specs.map((spec) => ({
    spec,
    requirementMatches: requirementIds.filter((id) => (spec.backlog ?? []).some((item) => item.id === id)).length,
    nameMatch: projectNameMentioned(text, spec.project) ? 1 : 0
  })).filter((item) => item.requirementMatches > 0 || item.nameMatch > 0)
    .sort((a, b) => b.requirementMatches - a.requirementMatches || b.nameMatch - a.nameMatch || b.spec.project.length - a.spec.project.length);
  return candidates[0]?.spec ?? null;
}

export async function gateProjectMetadata(root, task, checkpoint) {
  const specs = await projectSpecs(root);
  // The project is told as before; the gated items are then looked up in
  // that project's backlogs only.
  const spec = inferProjectSpec(task, checkpoint, specs, requirementIdsFromCheckpoint(checkpoint, specs));
  return {
    project_id: spec?.project ?? null,
    contract_version: spec ? projectContractVersion(spec) : null,
    contract_hash: spec ? projectContractHash(spec) : null,
    milestone_id: checkpoint?.milestone_id ?? checkpoint?.checkpoint_id ?? null,
    requirement_ids: await gateRequirementIds(root, checkpoint, spec)
  };
}

export function projectAcceptanceLedgerPath(root, project) {
  return path.join(projectRuntimeDirFor(root, project), 'acceptance-ledger.json');
}

export function validateReviewPolicy(spec) {
  if (spec && Object.hasOwn(spec, 'reviewIdentity') &&
      (spec.reviewIdentity !== 'host-v1' || spec.itemReview !== 'required'))
    throw new Error('reviewIdentity requires host-v1 and required itemReview');
}

// Project reconciliation: an amendment of a project task may change what the
// project's authoritative files (backlog, terminal contract, acceptance
// ledger) should say. The task's plans are updated automatically; those files
// are not (an instruction in prose is never turned into item states). Instead
// the amendment is recorded as pending reconciliation for the project until
// someone updates the files and runs project-reconcile, which checks they
// changed (or is told nothing needed to) and writes a receipt.
export function projectReconciliationPath(root, project) {
  return path.join(projectRuntimeDirFor(root, project), 'reconciliation.json');
}

// Paths recorded in receipts and messages use "/" on every platform.
export const recordedPath = (file) => file.split(path.sep).join('/');

export function projectAuthorityFiles(root, spec) {
  const files = [spec.backlogSource ?? spec.authoritativeBacklog, spec.acceptanceLedger ?? spec.ledger, spec.terminalContract]
    .filter((file) => typeof file === 'string' && file.trim());
  return [...new Set(files.map((file) => recordedPath(path.relative(root, path.resolve(root, safeRelativePath(file, 'project authority file'))))))];
}

export async function projectItemIds(root, spec) {
  const ids = new Set((spec.backlog ?? []).map((item) => String(item?.id ?? '')).filter(Boolean));
  const source = spec.backlogSource ?? spec.authoritativeBacklog;
  if (source) {
    const loaded = await readJson(path.resolve(root, safeRelativePath(source, 'project backlog source'))).catch(() => null);
    for (const item of loaded?.items ?? loaded?.tasks ?? []) if (item?.id) ids.add(String(item.id));
  }
  return [...ids];
}

export function mentionedItemIds(text, ids) {
  const escape = (id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return ids.filter((id) => /^\d{1,3}$/.test(id)
    // A short number ("2") names an item only as "item 2", "条目 2" or "#2".
    ? new RegExp(`(?:item|条目|#)\\s*${escape(id)}([^A-Za-z0-9_-]|$)`, 'i').test(text)
    : new RegExp(`(^|[^A-Za-z0-9_-])${escape(id)}([^A-Za-z0-9_-]|$)`).test(text));
}

// Missing means nothing pending; unreadable is refused (never read as empty,
// which would drop pending amendments and receipts).
export async function readStateFile(file, empty) {
  let raw;
  try { raw = await readFile(file, 'utf8'); } catch (error) { if (error?.code === 'ENOENT') return empty(); throw error; }
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  const error = new Error(`${file} is not valid JSON; fix or restore it (nothing was changed).`);
  error.code = 'state_file_corrupt';
  throw error;
}

export async function readProjectReconciliation(root, project) {
  const state = await readStateFile(projectReconciliationPath(root, project), () => ({}));
  return { version: 1, pending: [], receipts: [], ...state };
}

// ---- Per-item evidence submission, independent review, tiered decision ----
//
// An item of a project's authoritative backlog becomes accepted only through
// a decision recorded here, never because a worker says so:
//
//   project-item-submit   evidence files (hashed) for one item; the item is
//                         pending_review and a separate review task is queued
//   project-item-review   that review task's verdict (accept/reject, with the
//                         clause and what is missing); never the submitter's
//   project-item-decide   the owner's decision (the submitting conversation
//                         or the local CLI; also "LOOP ITEM p:item accept")
//
// Tier, from the backlog flags the owner maintains: an item that is
// local_only, externalActionsAllowed:false and humanGateRequired:false is
// "auto" (the reviewer's accept applies); anything else is "owner" (the
// reviewer recommends, the owner decides). An accept is applied with a check
// that the item did not change since it was submitted and that the evidence
// is unchanged, and writes a receipt.
export const ITEM_REVIEW_OPEN = new Set(['pending_review', 'awaiting_owner_decision']);

// Item ids come from the owner's backlog and need not be file-name safe.
export function itemFileName(item) {
  const id = String(item);
  // Lowercase safe ids are used as they are; anything else (including
  // uppercase, which collides on case-insensitive file systems) gets a digest.
  return /^[a-z0-9][a-z0-9._-]*$/.test(id) ? id : `${id.replace(/[^A-Za-z0-9._-]/g, '_').toLowerCase()}-${createHash('sha256').update(id).digest('hex').slice(0, 8)}`;
}

export function itemReviewFile(root, project, item) {
  return path.join(projectRuntimeDirFor(root, project), 'item-reviews', `${itemFileName(item)}.json`);
}

export function itemTier(item) {
  return item?.scope === 'local_only' && item?.externalActionsAllowed === false && item?.humanGateRequired === false ? 'auto' : 'owner';
}

export async function readItemReview(root, project, item) {
  const state = await readStateFile(itemReviewFile(root, project, item), () => ({ version: 1, project, item: String(item), state: null, submissions: [], receipts: [] }));
  // Two ids that differ only by case share a file on case-insensitive
  // systems: never mix their records.
  if (state.item != null && String(state.item) !== String(item)) throw new Error(`${itemReviewFile(root, project, item)} belongs to item ${state.item}, not ${item}.`);
  return { submissions: [], receipts: [], ...state };
}

// What the item asks for. Its progress (ready → in_progress → completed, as
// relay reconciliation or the task records it) is not a change to what the
// review judges; any other status (cancelled, deferred, …) is, and so is any
// change to its acceptance criteria. The loop's own acceptance receipt is
// kept under loopAcceptance.
const PROGRESS_STATUSES = new Set(['', 'ready', 'todo', 'pending', 'in_progress', 'running', 'completed', 'complete', 'done', 'phase_complete', 'accepted']);
export const itemSnapshotDigest = (item) => {
  const { status, loopAcceptance, updatedAt, ...content } = item ?? {};
  void loopAcceptance; void updatedAt;
  // A module's progress number is progress too; the same key holding text
  // or an object (a definition of done) still counts.
  for (const key of ['progress', 'percent', 'completion', 'percentComplete']) if (key in content && progressNumber(content[key]) !== null) delete content[key];
  const normalized = String(status ?? '').toLowerCase();
  return createHash('sha256').update(canonicalJson({ ...content, status: PROGRESS_STATUSES.has(normalized) ? 'progress' : normalized })).digest('hex');
};

// Relay reads the committed acceptance. It must never consume another grant
// or infer a host verdict from a legacy status or a completed queue task.
export function hasHostAcceptance(project, specSha256, item, state) {
  const submission = state?.submissions?.at(-1);
  const assignment = submission?.hostAssignment;
  const review = submission?.reviews?.at(-1);
  const decision = submission?.decisions?.at(-1);
  const applied = item.loopAcceptance;
  if (submission?.purpose || state?.state !== 'accepted' || state.project !== project || state.item !== String(item.id) ||
      item.status !== 'accepted' || !assignment?.receipt || !isReviewDigest(assignment.bindingSha256) ||
      !assignment.developer || !assignment.reviewer || assignment.developer === assignment.reviewer ||
      assignment.specSha256 !== specSha256 || submission.itemSnapshot?.digest !== itemSnapshotDigest(item) ||
      submission.tier !== itemTier(item) || review?.verdict !== 'accept' ||
      review.reviewerTaskId !== submission.reviewTask?.taskId || decision?.decision !== 'accept' ||
      !Number.isSafeInteger(submission.sequence) || applied?.submission !== submission.sequence || applied.decidedAt !== decision.at ||
      !state.receipts?.some(r => r.submission === submission.sequence && r.decision === 'accept' && r.appliedAt === decision.at))
    return false;
  const matches = proof => proof?.result === 'PASS' && proof.receipt && proof.bindingSha256 === assignment.bindingSha256 &&
    proof.developer === assignment.developer && proof.reviewer === assignment.reviewer &&
    isReviewDigest(proof.verificationSha256);
  if (!matches(review.hostProof)) return false;
  if (submission.tier === 'auto') return decision.by?.reviewerTaskId === review.reviewerTaskId &&
    applied.decidedBy?.reviewerTaskId === review.reviewerTaskId;
  const owner = decision.by?.hostProof;
  return matches(owner) && owner.verificationSha256 === review.hostProof.verificationSha256 &&
    applied.decidedBy?.hostProof?.receipt === owner.receipt;
}

// Item review states for a project (project-status, dev plans, notices).
// Whether a bound item's task must submit the item for independent review
// before it can finish. A project that uses item review requires it: the
// project config says itemReview "required", or (unset) the project already
// has item review records. With itemReview "optional", only an item that has
// its own review record must be submitted again. A project that never used
// item review finishes items as before: the accepted task completes the item
// and relay goes on.
export async function projectItemReviewRequired(root, project, item) {
  const spec = await readJson(projectConfigPathFor(root, project)).catch(() => null);
  const reviews = await projectItemReviews(root, project).catch(() => []);
  if (spec?.itemReview === 'required') return true;
  if (spec?.itemReview === 'optional') return reviews.some((entry) => entry.item === String(item));
  return reviews.length > 0;
}

// Scope reservations share the review queue and its locks, but never
// satisfy the developer's obligation to submit the finished item.
export function isFormalSubmission(entry) {
  return Boolean(entry && !entry.purpose);
}

// The frozen evidence files of a submission that are not as they were.
export async function changedEvidence(root, submission) {
  const changed = [];
  for (const entry of submission.evidence ?? []) {
    const bytes = await readFile(path.join(root, ...String(entry.path).split('/'))).catch(() => null);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== entry.sha256) changed.push(entry.path);
  }
  return changed;
}

// The task whose later submission got a task's item accepted, or null. A task
// whose own submission was sent back is not unfinished once another task's
// corrected submission of the same, unchanged item passed: the item is done.
// `lineage` is the task and its earlier rounds. The acceptance is checked
// against the records and the frozen evidence, not taken from the state alone.
export async function laterAcceptedSubmitter(root, task, lineage) {
  const project = normalizeProjectId(task.projectId);
  const state = await readItemReview(root, project, task.backlogItemId);
  const latest = state.submissions.at(-1);
  const submitter = latest?.submittedBy?.taskId;
  const own = state.submissions.findLast((entry) => lineage.includes(entry.submittedBy?.taskId) && isFormalSubmission(entry));
  if (state.state !== 'accepted' || !isFormalSubmission(latest) || latest.invalidatedAt || !submitter || lineage.includes(submitter)
    || !own || !latest.evidence?.length || (await changedEvidence(root, latest)).length) return null;
  const spec = await readJson(projectConfigPathFor(root, project));
  const rows = (await relayBacklogItems(root, spec) ?? []).filter((row) => String(row.id) === String(task.backlogItemId));
  const digest = rows.length === 1 ? itemSnapshotDigest(rows[0]) : null;
  if (!digest || latest.itemSnapshot?.digest !== digest || own.itemSnapshot?.digest !== digest) return null;
  const decision = latest.decisions?.at(-1);
  const review = latest.reviews?.at(-1);
  if (decision?.decision !== 'accept' || !state.receipts?.some((receipt) => receipt.submission === latest.sequence && receipt.decision === 'accept')) return null;
  if (spec.reviewIdentity) return hasHostAcceptance(project, reviewHash(spec), rows[0], state) ? submitter : null;
  // Without an owner's decision it takes the review task's own verdict.
  const reviewed = review?.verdict === 'accept' && review.reviewerTaskId === latest.reviewTask?.taskId && decision.by?.reviewerTaskId === review.reviewerTaskId;
  return latest.tier === 'auto' && !reviewed ? null : submitter;
}

export async function taskItemSubmission(root, task) {
  if (!task.projectId || !task.backlogItemId || task.itemReview) return null;
  const entry = (await projectItemReviews(root, task.projectId).catch(() => []))
    .find((item) => item.item === String(task.backlogItemId) && isFormalSubmission(item));
  return entry ? { project: task.projectId, item: entry.item, state: entry.state,
    submittedByTaskId: entry.submittedByTaskId, submittedAt: entry.submittedAt ?? null } : null;
}

export async function projectItemReviews(root, project) {
  const dir = path.join(projectRuntimeDirFor(root, normalizeProjectId(project)), 'item-reviews');
  const out = [];
  for (const file of await listJson(dir)) {
    const state = await readJson(path.join(dir, file)).catch(() => null);
    const last = state?.submissions?.at(-1);
    if (!state?.item || !last) continue;
    out.push({
      ...(last.purpose ? { purpose: last.purpose } : {}), item: state.item, state: state.state, tier: last.tier, submission: last.sequence, reviewTaskId: last.reviewTask?.taskId ?? null,
      recommendation: last.reviews?.at(-1) ?? null, decision: last.decisions?.at(-1) ?? null, submittedByTaskId: last.submittedBy?.taskId ?? null, submittedAt: last.submittedAt ?? null, refusal: last.refusal ?? null
    });
  }
  return out;
}

export async function installedQueueLanguage(root, queue, fallback = 'en') {
  const file = path.join(root, 'configs', 'loops', 'queues', `${queue}.json`);
  if (!await exists(file)) return normalizeLanguage(fallback);
  try { const language = (await readJson(file)).language; return normalizeLanguage(language ?? fallback); } catch { return normalizeLanguage(fallback); }
}

export async function projectBacklogItems(root, spec, checkpoint = null) {
  if (!spec) return [];
  const checkpointSource = checkpoint?.backlog_source ?? checkpoint?.authoritative_backlog;
  const configuredSources = [
    checkpointSource,
    ...(Array.isArray(spec.checkpointBacklogSources) ? spec.checkpointBacklogSources : []),
    spec.backlogSource,
    spec.authoritativeBacklog
  ].filter(Boolean);
  const items = [];
  for (const configured of configuredSources) {
    let loaded;
    try {
      loaded = await readJson(path.resolve(root, safeRelativePath(configured, 'project backlog source')));
    } catch {
      continue;
    }
    const loadedItems = Array.isArray(loaded.items) ? loaded.items : Array.isArray(loaded.tasks) ? loaded.tasks : [];
    items.push(...loadedItems);
  }
  return [...new Map(items.filter((item) => item?.id).map((item) => [item.id, item])).values()];
}

export const RELAY_TASK_SUBDIRS = ['inbox', 'active', 'waiting', 'done', 'failed', 'canceled'];

// The backlog's items, without reading any queue task (detection only).
export async function relayBacklogItems(root, spec) {
  const backlogSource = spec?.backlogSource ?? spec?.authoritativeBacklog;
  if (typeof backlogSource !== 'string' || !backlogSource.trim()) return null;
  const backlog = await readJson(path.resolve(root, safeRelativePath(backlogSource, 'project backlog source'))).catch(() => null);
  const rows = Array.isArray(backlog?.items) ? backlog.items : Array.isArray(backlog?.tasks) ? backlog.tasks : null;
  return rows ? rows.filter((item) => item && typeof item === 'object' && !Array.isArray(item)) : null;
}

// The project's draft task is registered: only the task this record names
// (by id and body) gets the draft task's low-risk contract, runs one at a
// time per project, and is switched to once.
export function relayDraftRecordPath(root, project) {
  return path.join(projectRuntimeDirFor(root, project), 'relay-draft.json');
}

export async function readRelayDraftRecord(root, project) {
  const record = await readJson(relayDraftRecordPath(root, project)).catch(() => null);
  return record && typeof record.taskId === 'string' && typeof record.queue === 'string' ? record : null;
}

// ---- Project change requests ----
//
// A client asks for something new or different. Instead of a person editing
// the PRD, the backlog and the acceptance record by hand (and possibly
// replacing a running item from the same conversation), the change goes
// through one flow:
//
//   request   "走 loop：需求变更 <project>：<text>" (or project-change
//             --request): a change record CR-NNN and one registered,
//             read-only drafting task that writes a proposal file;
//   proposal  the drafting task's final summary shows it in the conversation
//             (project-change --show prints it from the file);
//   decision  "LOOP CR <project>:CR-NNN confirm | revise <what> | cancel"
//             from the requesting conversation (or the CLI at a terminal);
//   apply     the runner, not a worker, applies a confirmed proposal when
//             the project's queues are idle: PRD, backlog, unmet lists, with
//             backups; items a task is working on get the change as an
//             amendment at confirmation.
const CHANGE_ID = /^CR-\d{3,}$/;
export const CHANGE_PROPOSAL_FILE = 'change-proposal.json';

export const changeDir = (root, project) => path.join(projectRuntimeDirFor(root, project), 'changes');
export const changeFilePath = (root, project, id) => path.join(changeDir(root, project), `${id}.json`);

export async function readChangeRecord(root, project, id) {
  if (!CHANGE_ID.test(String(id ?? ''))) throw new Error(`${id} is not a change id (CR-001, CR-002, ...).`);
  const record = await readJson(changeFilePath(root, project, id)).catch(() => null);
  if (!record || record.id !== id || record.project !== project) throw new Error(`Project ${project} has no change ${id}.`);
  return record;
}

export async function listChangeRecords(root, project) {
  const out = [];
  for (const file of (await listJson(changeDir(root, project)).catch(() => [])).filter((name) => /^CR-\d{3,}\.json$/.test(name)).sort()) {
    const record = await readJson(path.join(changeDir(root, project), file)).catch(() => null);
    if (record?.id && record.project === project) out.push(record);
  }
  return out;
}

// Where the drafting task of a change is, and its proposal once written.
export async function changeView(root, record) {
  const draft = record.draftTask;
  let subdir = null;
  if (draft?.taskId && draft.queue) {
    for (const candidate of RELAY_TASK_SUBDIRS) {
      if (await exists(path.join(queueSubdirFor(root, draft.queue, candidate), `${safeTaskId(draft.taskId)}.json`))) { subdir = candidate; break; }
    }
  }
  const proposalRel = draft?.taskId ? recordedPath(path.relative(root, path.join(taskRuntimeDirFor(root, draft.queue, draft.taskId), CHANGE_PROPOSAL_FILE))) : null;
  let proposal = null;
  let proposalError = null;
  if (proposalRel && await exists(path.join(root, proposalRel))) {
    try { proposal = JSON.parse(await readFile(path.join(root, proposalRel), 'utf8')); } catch (error) { proposalError = `${proposalRel} is not valid JSON`; }
  }
  const running = ['inbox', 'active', 'waiting'].includes(subdir);
  const phase = record.status !== 'drafting' ? record.status
    : running ? 'drafting'
    : proposal ? 'proposed'
    : 'draft_failed';
  return { ...record, phase, draftSubdir: subdir, proposalFile: proposalRel, proposal, proposalError };
}

export function taskProjectReference(task, specs) {
  const explicit = String(task?.projectId ?? task?.project_id ?? '').trim();
  if (explicit) return specs.find((spec) => spec.project === explicit) ?? null;
  const text = `${task?.title ?? ''}\n${task?.body ?? ''}`;
  return specs
    .filter((spec) => typeof spec?.project === 'string' && text.includes(spec.project))
    .sort((a, b) => b.project.length - a.project.length)[0] ?? null;
}
