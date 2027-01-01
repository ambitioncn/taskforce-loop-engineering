// Revision plans, their guards and task lineage.
import { createHash } from 'node:crypto';
import { mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { reviewFindings, revisionSource } from '../acceptance-state.mjs';
import { inferTaskRisk } from '../task-risk.mjs';
import {
  canonicalJson, exists, goalSummary, goalTextForDiff, listJson, normalizeLoopId, readJson, safeRelativePath,
  writeJson
} from './base.mjs';
import {
  ensureQueueDirs, findTaskFile, listQueueTasks, queueSubdirFor, sanitizeFileSegment, taskRuntimeDirFor
} from './queue-files.mjs';
import { requestRisk, RISK_LEVELS, taskTextDigest, tokenizePatternText } from './contract.mjs';
import { loadQueueConfig } from './config.mjs';
import { withGateLock } from './gate-store.mjs';
import { enqueueTask, revisionMetadata, taskSourceOptions } from './queue-store.mjs';
import { latestHumanDecision, refreshTaskAcceptanceLocked } from './refresh.mjs';

function assertRevisionRoutingSource(task) {
  const explicitlyRouted = String(task?.body ?? '').startsWith('This task was explicitly routed to Loop Engineering from a source conversation.');
  if (!task?.source && !explicitlyRouted) return;
  if (!task?.source?.channel || !task?.source?.target) {
    throw new Error(`Routed revision source task ${task?.id ?? 'unknown'} is missing source.channel/source.target; refusing to create an unroutable revision.`);
  }
}

// A blocker as a person reads it: its text, or the fields of a structured
// blocker (never "[object Object]").
export function describeBlocker(item) {
  if (item == null) return '';
  if (typeof item !== 'object') return String(item);
  const what = item.action ?? item.description ?? item.reason ?? item.message ?? item.human_action_required ?? item.user_action ?? item.kind;
  const needs = item.required_authority ?? item.human_action_required;
  const when = item.needed_when && !['now', 'current', 'immediate'].includes(String(item.needed_when)) ? ` (needed ${item.needed_when})` : '';
  if (what && needs && needs !== what) return `${what}: ${needs}${when}`;
  if (what || needs) return `${what ?? needs}${when}`;
  return JSON.stringify(item);
}

function renderRevisionTaskBody(task, run, revisionRequest, amendments = []) {
  const lines = [];
  lines.push('Revision round for a loop-managed task.');
  lines.push('');
  lines.push(`Original task id: ${task.id}`);
  lines.push(`Original title: ${task.title}`);
  lines.push(`Source run: ${task.runPath ?? run.runPath ?? 'unknown'}`);
  lines.push(`Revision request: ${run.revisionRequest?.path ?? 'unknown'}`);
  lines.push(`Final judgement: ${run.finalJudgement?.outcome ?? 'unknown'}`);
  lines.push('');
  lines.push('Original task body:');
  lines.push(task.body ?? '');
  lines.push('');
  // A revision is a new task with its own (empty) amendments: carry the
  // previous round's amendments into its body so they are not lost.
  if (amendments.length) {
    lines.push('Amendments to the original task (part of the task):');
    for (const item of amendments) lines.push(`- ${item}`);
    lines.push('');
  }
  lines.push('Revision goals:');
  for (const goal of revisionRequest.revision_goals ?? []) {
    lines.push(`- checkpoint=${goal.checkpoint_id ?? 'none'} check=${goal.check ?? 'unknown'}`);
    if (goal.critic) lines.push(`  critic: ${goal.critic}`);
    if (goal.critic_focus) lines.push(`  focus: ${goal.critic_focus}`);
    if (Array.isArray(goal.missing_evidence) && goal.missing_evidence.length > 0) {
      lines.push(`  missing_evidence: ${goal.missing_evidence.join(', ')}`);
    }
    if (goal.evidence) lines.push(`  evidence: ${goal.evidence}`);
    if (goal.suggested_fix) lines.push(`  suggested_fix: ${goal.suggested_fix}`);
    if (Array.isArray(goal.next_development_goals) && goal.next_development_goals.length > 0) {
      lines.push('  next_development_goals:');
      for (const nextGoal of goal.next_development_goals) lines.push(`  - ${nextGoal}`);
    }
  }
  lines.push('');
  lines.push('Next checkpoint requirements:');
  lines.push(`- suggested_id: ${revisionRequest.next_checkpoint?.suggested_id ?? 'cp_next'}`);
  lines.push(`- required_status: ${revisionRequest.next_checkpoint?.required_status ?? 'ready_for_acceptance'}`);
  lines.push(`- required_fields: ${(revisionRequest.next_checkpoint?.required_fields ?? []).join(', ')}`);
  lines.push('');
  lines.push('Carry forward the task contract, acceptance plan, blocked actions, and human gate constraints from the previous round.');
  lines.push('');
  lines.push('Anti-loop requirements:');
  lines.push('- Do not repeat the same failed approach unchanged.');
  lines.push('- State what new evidence, diagnosis, implementation tactic, or verification step makes this round different.');
  lines.push('- If no meaningful strategy change is available, stop and mark the task blocked for human judgement.');
  return lines.join('\n').trim();
}

// What a change request says when the reviewer left no comment.
export const UNCOMMENTED_CHANGE_REQUEST = {
  evidence: 'Human reviewer requested changes.',
  suggested_fix: 'Revise the output according to the human review decision.'
};

// A revision is the same work, so it keeps the risk of the round before it,
// raised by what people added. The generated body is not evidence of risk: it
// says "fix" and "change" for every task. A strategy says how to redo the work,
// so only high-risk words count there. The earlier contract can raise the level
// but never lower it: a worker can write to that file.
function assessRevisionRisk(text, task, previous, { asked, strategy }) {
  const found = [
    requestRisk(task),
    ...(RISK_LEVELS.includes(previous?.risk_level) ? [{ level: previous.risk_level, reasons: (previous.risk_reasons ?? []).map(String) }] : []),
    inferTaskRisk({ body: asked.filter(Boolean).join('\n.\n') }),
    ...[inferTaskRisk({ body: String(strategy ?? '') })].filter((risk) => risk.level === 'L3')
  ];
  const level = RISK_LEVELS[Math.max(...found.map((risk) => RISK_LEVELS.indexOf(risk.level)))];
  return { level, reasons: [...new Set(found.filter((risk) => risk.level === level).flatMap((risk) => risk.reasons))], text_sha256: taskTextDigest(text) };
}

function appendRevisionStrategy(body, strategy) {
  if (strategy === undefined || strategy === null) return String(body ?? '').trim();
  const text = String(strategy).trim();
  if (!text) throw new Error('Revision strategy must be a non-empty string.');
  const strategyLines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return [
    String(body ?? '').trim(),
    '',
    'Changed strategy:',
    ...strategyLines.map((line) => `strategy: ${line}`)
  ].join('\n').trim();
}

const DEFAULT_REVISION_POLICY = {
  enabled: true,
  maxRevisionRounds: 3,
  sameFailureThreshold: 2,
  requireStrategyChange: true,
  strategyChangeFailureThreshold: 2
};

function resolveRevisionPolicy(options = {}) {
  return {
    ...DEFAULT_REVISION_POLICY,
    ...(options.revisionPolicy ?? {})
  };
}

function compactRevisionText(value) {
  return String(value ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function revisionRequestSignature(request) {
  const goals = request?.revision_goals ?? [];
  if (!Array.isArray(goals) || goals.length === 0) return null;
  return goals.map((goal) => [
    compactRevisionText(goal.source),
    compactRevisionText(goal.check),
    compactRevisionText(goal.evidence),
    compactRevisionText(goal.suggested_fix)
  ].join('|')).sort().join('\n');
}

const STRATEGY_DIFF_STOPWORDS = new Set([
  'this',
  'that',
  'with',
  'from',
  'into',
  'until',
  'before',
  'after',
  'next',
  'task',
  'body',
  'round',
  'revision',
  'checkpoint',
  'required',
  'evidence',
  'suggested',
  'unknown',
  'development',
  'acceptance',
  'review',
  'status',
  'ready',
  'none'
]);

const STRATEGY_SIGNAL_PATTERNS = [
  /\bchanged?\s+strategy\b/i,
  /\bnew\s+(?:evidence|diagnosis|implementation|tactic|verification|approach|artifact)\b/i,
  /\bstrategy\s*:/i,
  /\bapproach\s*:/i,
  /\bdiagnosis\s*:/i,
  /\btactic\s*:/i,
  /\bverification\s*:/i,
  /\bdifferent\b/i,
  /\binstead of\b/i,
  /策略/,
  /差异/,
  /新的/,
  /不同/
];

const GENERATED_REVISION_BODY_LINES = new Set([
  'Revision round for a loop-managed task.',
  'Original task body:',
  'Revision goals:',
  'Next checkpoint requirements:',
  'Carry forward the task contract, acceptance plan, blocked actions, and human gate constraints from the previous round.',
  'Anti-loop requirements:',
  '- Do not repeat the same failed approach unchanged.',
  '- State what new evidence, diagnosis, implementation tactic, or verification step makes this round different.',
  '- If no meaningful strategy change is available, stop and mark the task blocked for human judgement.'
]);

function uniqueStrings(values, limit = 20) {
  const seen = new Set();
  const result = [];
  for (const value of values ?? []) {
    const text = String(value ?? '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
    if (result.length >= limit) break;
  }
  return result;
}

function strategyKeywords(value, limit = 12) {
  return uniqueStrings(tokenizePatternText(value)
    .filter((token) => token.length >= 3 && !STRATEGY_DIFF_STOPWORDS.has(token)), limit);
}

function lineHasStrategySignal(line) {
  return STRATEGY_SIGNAL_PATTERNS.some((pattern) => pattern.test(line));
}

function extractStrategySignalLines(body) {
  const lines = String(body ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !GENERATED_REVISION_BODY_LINES.has(line));
  return uniqueStrings(lines.filter(lineHasStrategySignal), 12);
}

function buildRevisionStrategyDiff(task, run, revisionRequest, body) {
  const bodyText = String(body ?? '');
  const bodyTokens = new Set(tokenizePatternText(bodyText));
  const strategySignalLines = extractStrategySignalLines(bodyText);
  const explicitStrategy = strategySignalLines.length > 0;
  const previousTargets = (revisionRequest.revision_goals ?? []).map((goal, index) => {
    const keywords = strategyKeywords(goalTextForDiff(goal));
    return {
      index,
      checkpoint_id: goal.checkpoint_id ?? null,
      check: goal.check ?? null,
      critic: goal.critic ?? null,
      missing_evidence: goal.missing_evidence ?? [],
      keywords,
      summary: goalSummary(goal)
    };
  });
  const targetDeltas = previousTargets.map((target) => {
    const matchedKeywords = target.keywords.filter((keyword) => bodyTokens.has(keyword));
    const hasTargetCoverage = target.keywords.length === 0 || matchedKeywords.length > 0;
    const hasGoalSpecificStrategy = strategySignalLines.some((line) => {
      const lineTokens = new Set(tokenizePatternText(line));
      return target.keywords.some((keyword) => lineTokens.has(keyword));
    });
    return {
      target_index: target.index,
      checkpoint_id: target.checkpoint_id,
      check: target.check,
      critic: target.critic,
      carried_forward: hasTargetCoverage,
      matched_keywords: matchedKeywords,
      changed_strategy_detected: hasGoalSpecificStrategy,
      assessment: hasGoalSpecificStrategy
        ? 'strategy_changed'
        : hasTargetCoverage
          ? 'target_carried_forward_strategy_needed'
          : 'target_not_visible_in_next_body'
    };
  });
  const uncoveredTargets = targetDeltas.filter((item) => !item.carried_forward);
  const needsStrategy = targetDeltas.filter((item) => !item.changed_strategy_detected);
  const recommendations = [
    ...(uncoveredTargets.length > 0 ? ['Bring every failed revision target into the next task body before dispatch.'] : []),
    ...(needsStrategy.length > 0 ? ['Add a concrete changed strategy line for each carried-forward target: new diagnosis, tactic, evidence source, or verification step.'] : [])
  ];
  return {
    generated_by: 'revision_strategy_diff_v1',
    source_task_id: task.id,
    source_run: task.runPath ?? run.runPath ?? null,
    revision_request: run.revisionRequest?.path ?? null,
    next_task_body_mode: body === (task.body ?? '') ? 'source_body' : 'generated_or_override',
    previous_failure_targets: previousTargets,
    next_task_body: {
      line_count: bodyText.split(/\r?\n/).filter((line) => line.trim()).length,
      explicit_strategy_lines: strategySignalLines,
      has_explicit_strategy_signal: explicitStrategy
    },
    target_deltas: targetDeltas,
    summary: {
      total_targets: previousTargets.length,
      carried_forward_targets: targetDeltas.filter((item) => item.carried_forward).length,
      targets_with_changed_strategy: targetDeltas.filter((item) => item.changed_strategy_detected).length,
      targets_needing_strategy_detail: needsStrategy.length,
      uncovered_targets: uncoveredTargets.length
    },
    recommendations
  };
}

async function revisionSignatureForAttempt(root, attempt) {
  const rel = attempt?.run?.revisionRequest?.path;
  if (!rel) return null;
  try {
    return revisionRequestSignature(await readJson(path.join(root, safeRelativePath(rel, 'lineage revision request path'))));
  } catch {
    return null;
  }
}

function revisionStrategyNeedsDetail(diff) {
  return (diff?.summary?.targets_needing_strategy_detail ?? 0) > 0
    || (diff?.summary?.uncovered_targets ?? 0) > 0;
}

async function assessRevisionPolicy(root, queue, task, revisionRequest, revisionStrategyDiff, policy, options = {}) {
  const nextRound = (task.revisionRound ?? 0) + 1;
  const guard = {
    enabled: policy.enabled !== false,
    maxRevisionRounds: policy.maxRevisionRounds ?? null,
    sameFailureThreshold: policy.sameFailureThreshold ?? null,
    requireStrategyChange: policy.requireStrategyChange !== false,
    strategyChangeFailureThreshold: policy.strategyChangeFailureThreshold ?? null,
    nextRound,
    allowed: true,
    bypassed: Boolean(options.force),
    repeatedFailureSignatureCount: 0,
    repeatedMissingStrategyCount: 0,
    reasons: [],
    strategyChangeRequired: policy.requireStrategyChange !== false,
    strategyChangeSummary: revisionStrategyDiff?.summary ?? null
  };

  if (!guard.enabled) return guard;

  let lineage = null;
  const getLineage = async () => {
    lineage ??= await queueLineage(root, queue, task.id);
    return lineage;
  };

  if (policy.maxRevisionRounds && nextRound > policy.maxRevisionRounds) {
    guard.allowed = false;
    guard.reasons.push(`revision round ${nextRound} exceeds maxRevisionRounds ${policy.maxRevisionRounds}`);
  }

  const currentSignature = revisionRequestSignature(revisionRequest);
  if (currentSignature && policy.sameFailureThreshold) {
    const lineageForSignature = await getLineage();
    let contiguous = 1;
    const previousAttempts = lineageForSignature.attempts
      .filter((attempt) => attempt.taskId !== task.id)
      .sort((a, b) => (b.revisionRound ?? 0) - (a.revisionRound ?? 0));
    for (const attempt of previousAttempts) {
      const signature = await revisionSignatureForAttempt(root, attempt);
      if (signature !== currentSignature) break;
      contiguous += 1;
    }
    guard.repeatedFailureSignatureCount = contiguous;
    if (contiguous >= policy.sameFailureThreshold) {
      guard.allowed = false;
      guard.reasons.push(`same revision failure signature repeated ${contiguous} time(s)`);
    }
  }

  const strategyThreshold = policy.strategyChangeFailureThreshold ?? policy.sameFailureThreshold ?? 2;
  if (policy.requireStrategyChange !== false && revisionStrategyNeedsDetail(revisionStrategyDiff) && strategyThreshold) {
    let contiguous = 1;
    if ((task.revisionRound ?? 0) > 0 && revisionStrategyNeedsDetail(task.revisionStrategyDiff)) {
      contiguous += 1;
    }
    const lineageForStrategy = await getLineage();
    const olderAttempts = lineageForStrategy.attempts
      .filter((attempt) => attempt.taskId !== task.id && (attempt.revisionRound ?? 0) < (task.revisionRound ?? 0))
      .sort((a, b) => (b.revisionRound ?? 0) - (a.revisionRound ?? 0));
    for (const attempt of olderAttempts) {
      if (!revisionStrategyNeedsDetail(attempt.revisionStrategyDiff)) break;
      contiguous += 1;
    }
    guard.repeatedMissingStrategyCount = contiguous;
    if (contiguous >= strategyThreshold) {
      guard.allowed = false;
      guard.reasons.push(`changed strategy missing for ${contiguous} consecutive revision task(s)`);
    }
  } else if (policy.requireStrategyChange !== false) {
    guard.repeatedMissingStrategyCount = 0;
  }

  if (!guard.allowed && options.force) {
    guard.allowed = true;
    guard.reasons.push('guard bypassed by --force');
  }
  return guard;
}

// Planning is read-only. Use the last published judgement (including a
// refresh) and never change the original run to make it look current.
async function currentRevision(root, normalized, taskId) {
  const found = await findTaskFile(root, normalized, taskId, ['failed', 'done']);
  if (!found) throw new Error(`Task not found for revision: ${taskId}`);
  const task = await readJson(found.file);
  assertRevisionRoutingSource(task);
  if (!task.runPath) throw new Error(`Task has no runPath for revision: ${task.id}`);
  const run = await readJson(path.join(root, safeRelativePath(task.runPath, 'task runPath')));
  const dir = taskRuntimeDirFor(root, normalized, task.id);
  const live = await readJson(path.join(dir, 'final_judgement.json')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if ((run.taskId && run.taskId !== task.id) || (live?.task_id && live.task_id !== task.id)) {
    throw new Error('Revision evidence belongs to a different task.');
  }
  const decision = (await latestHumanDecision(root, normalized, task.id))?.decision;
  // A missing modern judgement must not resurrect a superseded failure.
  // Only old runs without a persisted judgement path use the summary.
  const outcome = live?.outcome ?? (run.finalJudgement?.path ? null : run.finalJudgement?.outcome);
  const source = revisionSource(found.subdir, outcome, decision?.decision);
  if (!source) {
    throw new Error(`Task final judgement is not needs_revision and no human request_changes revision exists: ${outcome ?? 'missing'}`);
  }
  const revisionRequestPath = source === 'human' ? path.relative(root, path.join(dir, 'human_revision_request.json'))
    : live?.refreshed_revision ? path.relative(root, path.join(dir, 'refreshed_revision_request.json'))
    : run.revisionRequest?.path;
  if (!revisionRequestPath) throw new Error(`Task has no revision request: ${task.id}`);
  const revisionRequest = await readJson(path.join(root, safeRelativePath(revisionRequestPath, 'revision request path')));
  if (revisionRequest.task_id && revisionRequest.task_id !== taskId) throw new Error('Revision request belongs to another task.');
  // A pre-upgrade refresh could overwrite the judgement without replacing
  // the run's original goals. Never attach those goals to a different digest.
  const legacyRefresh = !live?.acceptance_policy_version && task.acceptanceRefreshedAt >= task.finishedAt;
  const originalDigest = live?.refreshed_revision || legacyRefresh ? null : run.finalJudgement?.evidenceDigest;
  const requestDigest = revisionRequest.evidence_digest ?? originalDigest;
  if (source === 'acceptance' && live && (live.refreshed_revision || live.evidence_digest || legacyRefresh) &&
      (!requestDigest || requestDigest !== live.evidence_digest)) {
    throw new Error('Refresh the stale revision request before planning.');
  }
  if (source === 'human' && revisionRequest.created_at !== decision.created_at) {
    throw new Error('Human revision request is not current.');
  }
  const { created_at, ...goals } = revisionRequest;
  const revisionDigest = createHash('sha256').update(canonicalJson({
    source, taskId, run: task.runPath, outcome, evidence: live?.evidence_digest,
    decision: decision?.created_at, goals
  })).digest('hex');
  const effectiveRun = { ...run, finalJudgement: { ...run.finalJudgement, outcome },
    revisionRequest: { ...run.revisionRequest, path: revisionRequestPath } };
  const requestPaths = [...new Set([revisionRequestPath, run.revisionRequest?.path].filter(Boolean))];
  return { found, task, run: effectiveRun, source, requestPaths, revisionRequestPath, revisionRequest, revisionDigest, evidenceDigest: live?.evidence_digest };
}

export async function queueRevisionPlan(root, queue, taskId, options = {}) {
  const normalized = normalizeLoopId(queue);
  return withGateLock(root, normalized, () => planRevisionLocked(root, normalized, taskId, options));
}

// The text of a revision and its risk.
async function draftRevision(root, normalized, { task, run, source, revisionRequest }, options) {
  const title = options.title ?? `${task.title} revision ${revisionRequest.next_checkpoint?.suggested_id ?? 'next'}`;
  const previousContract = await readJson(path.join(taskRuntimeDirFor(root, normalized, task.id), 'task_contract.json')).catch(() => null);
  const amendments = Array.isArray(previousContract?.supplemental_requirements) ? previousContract.supplemental_requirements.map(String) : [];
  const body = appendRevisionStrategy(options.task ?? renderRevisionTaskBody(task, run, revisionRequest, amendments), options.strategy);
  const revisionRisk = assessRevisionRisk({ title, body }, task, previousContract, {
    // What people wrote for this round. The rest of the body is a template.
    asked: [options.title, options.task, ...amendments, ...(source === 'human' ? (revisionRequest.revision_goals ?? []).flatMap((goal) => [goal.evidence, goal.suggested_fix]).filter((text) => !Object.values(UNCOMMENTED_CHANGE_REQUEST).includes(text)) : [])],
    strategy: options.strategy
  });
  return { title, body, revisionRisk, previousContract };
}

// A saved plan is a file anyone can edit, so its risk fields are not used: the
// risk is worked out again from the source task (see savedRevision for the rest). A text that is not the one
// generated for this plan was written or edited by someone and counts in full.
// Without a source task the text alone decides, when the contract is written.
async function savedRevisionRisk(root, normalized, current, plannedTask) {
  if (!current) return {};
  if (current.task.riskAssessment) return { riskAssessment: current.task.riskAssessment };
  const { title, body } = plannedTask;
  const { draft, matches } = await regeneratedRevision(root, normalized, current, plannedTask);
  if (matches) return { revisionRisk: draft.revisionRisk };
  return { revisionRisk: assessRevisionRisk({ title, body }, current.task, draft.previousContract, { asked: [title, body] }) };
}

// The revision generated again from its source, and whether its text is the
// given one. A refresh in between keeps the request but moves its file, which
// the text names.
async function regeneratedRevision(root, normalized, current, { title, body, revisionStrategy }) {
  let draft;
  for (const requestPath of current.requestPaths) {
    const run = { ...current.run, revisionRequest: { ...current.run.revisionRequest, path: requestPath } };
    draft = await draftRevision(root, normalized, { ...current, run }, { strategy: revisionStrategy ?? undefined });
    if (taskTextDigest(draft) === taskTextDigest({ title, body })) return { draft, matches: true };
  }
  return { draft, matches: false };
}

async function planRevisionLocked(root, normalized, taskId, options) {
  const current = await currentRevision(root, normalized, taskId);
  const { found, task, run, source, revisionRequestPath, revisionRequest, revisionDigest } = current;
  const revisionPolicy = resolveRevisionPolicy(options);
  const { title, body, revisionRisk } = await draftRevision(root, normalized, current, options);
  const revisionStrategyDiff = buildRevisionStrategyDiff(task, run, revisionRequest, body);
  const revisionGuard = await assessRevisionPolicy(root, normalized, task, revisionRequest, revisionStrategyDiff, revisionPolicy, options);
  const plannedTask = {
    title,
    body,
    source: task.source ?? null,
    // A revision keeps how its task's risk was judged: a routed request was
    // assessed by the chat model, and its revision is the same work.
    riskAssessment: task.riskAssessment ?? null,
    ...(task.riskAssessment ? {} : { revisionRisk }),
    projectId: task.projectId ?? task.project_id ?? null,
    backlogItemId: task.backlogItemId ?? null,
    revisionOf: task.id,
    revisionSourceRun: task.runPath,
    revisionRequestPath,
    revisionNextCheckpoint: revisionRequest.next_checkpoint?.suggested_id ?? null,
    revisionGoals: (revisionRequest.revision_goals ?? []).length,
    revisionRound: (task.revisionRound ?? 0) + 1,
    revisionStrategy: options.strategy ? String(options.strategy).trim() : null,
    revisionStrategyDiff,
    revisionPolicyGuard: revisionGuard
  };
  return {
    queue: normalized,
    generatedAt: new Date().toISOString(),
    sourceTaskId: task.id,
    sourceTaskFile: path.relative(root, found.file),
    sourceRun: task.runPath,
    revisionRequest: revisionRequestPath,
    revisionSource: source,
    revisionDigest,
    canEnqueue: revisionGuard.allowed,
    revisionPolicyGuard: revisionGuard,
    revisionStrategyDiff,
    plannedTask
  };
}

// A source task gets one live revision child. Re-running next/apply-plan
// (for example after a timeout) must not enqueue the same revision twice;
// a canceled child does not count.
async function assertNoRevisionChild(root, queue, sourceTaskId, options = {}) {
  if (!sourceTaskId || options.force) return;
  for (const subdir of ['inbox', 'active', 'waiting', 'done', 'failed']) {
    for (const file of await listJson(queueSubdirFor(root, queue, subdir))) {
      const task = await readJson(path.join(queueSubdirFor(root, queue, subdir), file)).catch(() => null);
      if (task?.revisionOf === sourceTaskId) {
        throw new Error(`Revision of ${sourceTaskId} is already enqueued as ${task.id} (${subdir}). Use --force to enqueue another.`);
      }
    }
  }
}

export async function queueRevisionNext(root, queue, taskId, options = {}) {
  const normalized = normalizeLoopId(queue);
  return withGateLock(root, normalized, async () => {
    const plan = await planRevisionLocked(root, normalized, taskId, options);
    if (!plan.revisionPolicyGuard.allowed) {
      throw new Error(`Revision guard blocked next round for ${taskId}: ${plan.revisionPolicyGuard.reasons.join('; ')}`);
    }
    return enqueueRevisionLocked(root, normalized, plan, options);
  });
}

// The current source of a saved plan, or null for a hand-written plan without one.
async function validateSavedRevision(root, queue, plan, { applying = false } = {}) {
  const id = plan.sourceTaskId ?? plan.plannedTask?.revisionOf;
  const run = plan.sourceRun ?? plan.plannedTask?.revisionSourceRun;
  // Standalone hand-written plans may not have a local source run.
  if (!run && !plan.revisionDigest && (!id || !await findTaskFile(root, queue, id))) return null;
  if (!id || (plan.plannedTask?.revisionOf && plan.plannedTask.revisionOf !== id) ||
      (plan.plannedTask?.revisionSourceRun && plan.plannedTask.revisionSourceRun !== run)) {
    throw new Error('Inconsistent revision plan source.');
  }
  const verify = async () => {
    const current = await currentRevision(root, queue, id);
    if (!current.evidenceDigest || run !== current.task.runPath || plan.revisionSource !== current.source ||
        plan.revisionDigest !== current.revisionDigest) {
      throw new Error('The source run, request or acceptance evidence changed or is missing.');
    }
    return current;
  };
  try {
    // First reject missing or replaced records. Refresh must not silently
    // recreate the source of a saved plan. Preview and review stay read-only.
    const current = await verify();
    if (applying) {
      const check = await refreshTaskAcceptanceLocked(root, queue, id, { revalidate: true });
      if (!['refreshed', 'already_current'].includes(check.outcome)) {
        throw new Error('Cannot revalidate acceptance (' + check.outcome + ').');
      }
      return await verify();
    }
    return current;
  } catch (error) {
    const stale = new Error('Revision plan is stale or unverifiable. ' + error.message.replace(/\.?$/, '.') +
      ' Refresh acceptance and regenerate the plan if revision is still needed.', { cause: error });
    stale.code = 'STALE_REVISION_PLAN';
    throw stale;
  }
}

export async function queueRevisionApplyPlan(root, planPath, options = {}) {
  const planFile = path.resolve(root, safeRelativePath(planPath, 'revision plan'));
  const plan = await readJson(planFile);
  if (!plan || typeof plan !== 'object') throw new Error('Revision plan must be a JSON object.');
  if (typeof plan.queue !== 'string' || !plan.queue.trim()) throw new Error('Revision plan is missing queue.');
  if (!plan.plannedTask || typeof plan.plannedTask !== 'object') throw new Error('Revision plan is missing plannedTask.');
  if (typeof plan.plannedTask.title !== 'string' || !plan.plannedTask.title.trim()) throw new Error('Revision plan plannedTask is missing title.');
  if (typeof plan.plannedTask.body !== 'string' || !plan.plannedTask.body.trim()) throw new Error('Revision plan plannedTask is missing body.');

  const normalized = normalizeLoopId(plan.queue);
  if (options.queue !== undefined && normalizeLoopId(options.queue) !== normalized) {
    throw new Error(`Revision plan queue ${normalized} does not match requested queue ${normalizeLoopId(options.queue)}.`);
  }

  return withGateLock(root, normalized, async () => {
    const current = await validateSavedRevision(root, normalized, plan, { applying: true });
    return enqueueRevisionLocked(root, normalized, await savedRevision(root, normalized, current, plan, options), options, path.relative(root, planFile));
  });
}

// The plan to enqueue for a saved one. Only the title and body are taken from
// the file, and a plan that was blocked stays blocked. Everything else (guard,
// round, project, risk) comes from the source task as it is now.
async function savedRevision(root, queue, current, plan, options) {
  const { title, body, revisionStrategy, revisionOf } = plan.plannedTask;
  if (!current) {
    // Hand-written, without a source task: an ordinary new task.
    const { riskAssessment: _assessment, revisionRisk: _risk, backlogItemId: _item, ...plannedTask } = plan.plannedTask;
    return { ...plan, plannedTask };
  }
  const revisionPolicy = options.revisionPolicy ?? await configuredRevisionPolicy(root, queue);
  const fresh = await planRevisionLocked(root, queue, plan.sourceTaskId ?? revisionOf, {
    revisionPolicy, force: options.force, title, task: body
  });
  if (!fresh.canEnqueue) throw blockedPlan(fresh);
  const { riskAssessment: _assessment, revisionRisk: _risk, ...plannedTask } = fresh.plannedTask;
  return {
    ...fresh,
    // Its own verdict still counts: it can only be stricter.
    canEnqueue: plan.canEnqueue !== false && plan.revisionPolicyGuard?.allowed !== false,
    plannedTask: {
      ...plannedTask, title, body, revisionStrategy: revisionStrategy ?? null,
      ...await savedRevisionRisk(root, queue, current, plan.plannedTask)
    }
  };
}

async function configuredRevisionPolicy(root, queue) {
  const file = path.join('configs', 'loops', 'queues', `${queue}.json`);
  return await exists(path.join(root, file)) ? (await loadQueueConfig(root, file)).revisionPolicy : undefined;
}

function blockedPlan(plan) {
  const reasons = plan.revisionPolicyGuard?.reasons?.join('; ') || 'plan canEnqueue=false';
  return Object.assign(new Error(`Revision plan is blocked for ${plan.sourceTaskId ?? 'unknown source task'}: ${reasons}. Use --force to override.`), { code: 'REVISION_PLAN_BLOCKED' });
}

// Check and publish a complete child once. A dispatcher must never see a
// revision in the inbox before its parent link and policy are attached.
async function enqueueRevisionLocked(root, normalized, plan, options, revisionPlan = null) {
  const allowedByPlan = plan.canEnqueue !== false && plan.revisionPolicyGuard?.allowed !== false;
  if (!allowedByPlan && !options.force) {
    throw blockedPlan(plan);
  }
  await assertNoRevisionChild(root, normalized, plan.plannedTask.revisionOf ?? plan.sourceTaskId, options);

  const guard = plan.revisionPolicyGuard ?? plan.plannedTask.revisionPolicyGuard ?? null;
  const metadata = {
    revisionOf: plan.plannedTask.revisionOf ?? plan.sourceTaskId ?? null,
    revisionSourceRun: plan.plannedTask.revisionSourceRun ?? plan.sourceRun ?? null,
    revisionRequestPath: plan.plannedTask.revisionRequestPath ?? plan.revisionRequest ?? null,
    revisionNextCheckpoint: plan.plannedTask.revisionNextCheckpoint ?? null,
    revisionGoals: plan.plannedTask.revisionGoals ?? 0,
    revisionRound: plan.plannedTask.revisionRound ?? null,
    ...(plan.plannedTask.revisionRisk ? { revisionRisk: plan.plannedTask.revisionRisk } : {}),
    revisionStrategy: plan.plannedTask.revisionStrategy ?? null,
    revisionStrategyDiff: plan.revisionStrategyDiff ?? plan.plannedTask.revisionStrategyDiff ?? null,
    revisionPolicyGuard: allowedByPlan
      ? guard
      : {
        ...(guard ?? {}),
        bypassed: true,
        allowed: true,
        reasons: [...(guard?.reasons ?? []), 'guard bypassed by --force while applying saved plan']
      },
    ...(revisionPlan ? { revisionPlanPath: revisionPlan } : {})
  };
  const enqueued = await enqueueTask(root, {
    queue: normalized,
    [revisionMetadata]: metadata,
    title: plan.plannedTask.title,
    task: plan.plannedTask.body,
    projectId: plan.plannedTask.projectId ?? undefined,
    backlogItemId: plan.plannedTask.backlogItemId ?? undefined,
    ...(plan.plannedTask.riskAssessment ? { riskAssessment: plan.plannedTask.riskAssessment } : {}),
    ...taskSourceOptions(plan.plannedTask.source)
  });
  const nextTask = enqueued.task;
  return {
    queue: normalized,
    sourceTaskId: plan.sourceTaskId ?? nextTask.revisionOf,
    sourceTaskFile: plan.sourceTaskFile ?? null,
    sourceRun: plan.sourceRun ?? nextTask.revisionSourceRun,
    revisionRequest: plan.revisionRequest ?? nextTask.revisionRequestPath,
    revisionSource: plan.revisionSource ?? null,
    revisionPolicyGuard: nextTask.revisionPolicyGuard,
    revisionStrategyDiff: nextTask.revisionStrategyDiff,
    ...(revisionPlan ? { revisionPlan } : {}),
    nextTask,
    file: enqueued.file
  };
}

function classifyRevisionPlanAction(plan) {
  if (!plan.readable) {
    return {
      recommendedAction: 'review_unreadable',
      needsAction: true,
      actionReason: 'plan JSON could not be read'
    };
  }
  if (plan.applied) {
    return {
      recommendedAction: 'ignore_applied',
      needsAction: false,
      actionReason: 'plan has already been applied'
    };
  }
  if (!plan.queueMatches) {
    return {
      recommendedAction: 'review_queue_mismatch',
      needsAction: true,
      actionReason: 'plan queue does not match the reviewed queue'
    };
  }
  if (!plan.canEnqueue || !plan.guardAllowed) {
    return {
      recommendedAction: 'review_blocked',
      needsAction: true,
      actionReason: 'revision guard blocks automatic enqueue'
    };
  }
  if (plan.stale) {
    return {
      recommendedAction: 'apply_or_refresh_stale',
      needsAction: true,
      actionReason: 'plan is enqueueable but older than the stale threshold'
    };
  }
  return {
    recommendedAction: 'apply_ready',
    needsAction: true,
    actionReason: 'plan is enqueueable and has not been applied'
  };
}

async function loadRevisionApplyReportIndex(root, reportPath, expectedQueue) {
  if (!reportPath) return null;
  const reportFile = path.resolve(root, safeRelativePath(reportPath, 'revision apply report'));
  const report = await readJson(reportFile);
  if (!report || typeof report !== 'object') throw new Error('Revision apply report must be a JSON object.');
  if (typeof report.queue !== 'string' || !report.queue.trim()) throw new Error('Revision apply report is missing queue.');
  if (report.queue !== expectedQueue) {
    throw new Error(`Revision apply report queue ${report.queue} does not match reviewed queue ${expectedQueue}.`);
  }
  if (!Array.isArray(report.applied)) throw new Error('Revision apply report is missing applied array.');
  if (!Array.isArray(report.skipped)) throw new Error('Revision apply report is missing skipped array.');

  const rel = path.relative(root, reportFile);
  const byPlan = new Map();
  const add = (plan, entry) => {
    if (!plan) return;
    if (!byPlan.has(plan)) byPlan.set(plan, []);
    byPlan.get(plan).push(entry);
  };
  for (const item of report.applied) {
    add(item.plan, {
      report: rel,
      generatedAt: report.generatedAt ?? null,
      status: 'applied',
      action: item.action ?? null,
      sourceTaskId: item.sourceTaskId ?? null,
      nextTaskId: item.nextTaskId ?? null,
      file: item.file ?? null,
      reason: null
    });
  }
  for (const item of report.skipped) {
    add(item.plan, {
      report: rel,
      generatedAt: report.generatedAt ?? null,
      status: 'skipped',
      action: item.action ?? null,
      sourceTaskId: null,
      nextTaskId: null,
      file: null,
      reason: item.reason ?? null
    });
  }
  return {
    file: rel,
    generatedAt: report.generatedAt ?? null,
    queue: report.queue,
    actions: Array.isArray(report.actions) ? report.actions : [],
    reviewedPlans: report.reviewedPlans ?? null,
    appliedCount: report.appliedCount ?? report.applied.length,
    skippedCount: report.skippedCount ?? report.skipped.length,
    byPlan
  };
}

export async function queueRevisionReview(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const defaultDir = path.join('runtime', 'loops', normalized, 'revision-plans');
  const plansDirRel = safeRelativePath(options.dir ?? defaultDir, 'revision plans dir');
  const plansDir = path.resolve(root, plansDirRel);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const staleAfterMs = Number.isFinite(options.staleAfterMs) && options.staleAfterMs >= 0
    ? options.staleAfterMs
    : null;
  const applyReportIndex = await loadRevisionApplyReportIndex(root, options.appliedReport, normalized);
  const appliedByPlan = new Map();
  for (const entry of await listQueueTasks(root, normalized)) {
    const rel = entry.task.revisionPlanPath;
    if (!rel) continue;
    if (!appliedByPlan.has(rel)) appliedByPlan.set(rel, []);
    appliedByPlan.get(rel).push({
      taskId: entry.task.id,
      title: entry.task.title,
      status: entry.task.status,
      subdir: entry.subdir,
      file: entry.file,
      enqueuedAt: entry.task.enqueuedAt ?? null
    });
  }

  const files = [];
  for (const file of await listJson(plansDir)) {
    const full = path.join(plansDir, file);
    let mtimeMs = 0;
    try {
      mtimeMs = (await stat(full)).mtimeMs;
    } catch {
      mtimeMs = 0;
    }
    files.push({ file, full, rel: path.relative(root, full), mtimeMs });
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));

  const plans = [];
  for (const item of files) {
    let plan;
    try {
      plan = await readJson(item.full);
    } catch (error) {
      const planAgeMs = item.mtimeMs > 0 ? Math.max(0, nowMs - item.mtimeMs) : null;
      const reviewPlan = {
        file: item.rel,
        readable: false,
        error: error.message,
        generatedAt: null,
        fileModifiedAt: item.mtimeMs > 0 ? new Date(item.mtimeMs).toISOString() : null,
        planAgeMs,
        stale: Boolean(staleAfterMs !== null && planAgeMs !== null && planAgeMs >= staleAfterMs),
        applied: false,
        appliedCount: 0,
        appliedTasks: [],
        applyReportEntries: applyReportIndex?.byPlan.get(item.rel) ?? []
      };
      plans.push({
        ...reviewPlan,
        ...classifyRevisionPlanAction(reviewPlan)
      });
      continue;
    }
    const appliedTasks = appliedByPlan.get(item.rel) ?? [];
    const summary = plan.revisionStrategyDiff?.summary ?? plan.plannedTask?.revisionStrategyDiff?.summary ?? null;
    const generatedAt = typeof plan.generatedAt === 'string' ? plan.generatedAt : null;
    const generatedAtMs = generatedAt ? Date.parse(generatedAt) : NaN;
    const planTimeMs = Number.isFinite(generatedAtMs) ? generatedAtMs : item.mtimeMs;
    const planAgeMs = Number.isFinite(planTimeMs) && planTimeMs > 0 ? Math.max(0, nowMs - planTimeMs) : null;
    const reviewPlan = {
      file: item.rel,
      readable: true,
      queue: plan.queue ?? null,
      queueMatches: plan.queue === normalized,
      generatedAt,
      fileModifiedAt: item.mtimeMs > 0 ? new Date(item.mtimeMs).toISOString() : null,
      planAgeMs,
      sourceTaskId: plan.sourceTaskId ?? plan.plannedTask?.revisionOf ?? null,
      title: plan.plannedTask?.title ?? null,
      canEnqueue: plan.canEnqueue !== false,
      guardAllowed: plan.revisionPolicyGuard?.allowed !== false,
      guardReasons: plan.revisionPolicyGuard?.reasons ?? [],
      revisionRound: plan.plannedTask?.revisionRound ?? null,
      revisionRequest: plan.revisionRequest ?? plan.plannedTask?.revisionRequestPath ?? null,
      strategyDiffSummary: summary,
      applied: appliedTasks.length > 0,
      appliedCount: appliedTasks.length,
      appliedTasks,
      applyReportEntries: applyReportIndex?.byPlan.get(item.rel) ?? []
    };
    if (!reviewPlan.applied && reviewPlan.queueMatches && reviewPlan.canEnqueue) {
      try {
        await validateSavedRevision(root, normalized, plan);
      } catch (error) {
        reviewPlan.canEnqueue = false;
        if (error.code === 'STALE_REVISION_PLAN') reviewPlan.staleReason = error.message;
        reviewPlan.guardReasons = [...reviewPlan.guardReasons, error.message];
      }
    }
    reviewPlan.stale = Boolean(!reviewPlan.applied && staleAfterMs !== null && planAgeMs !== null && planAgeMs >= staleAfterMs);
    plans.push({
      ...reviewPlan,
      ...classifyRevisionPlanAction(reviewPlan)
    });
  }

  const filteredPlans = options.needsAction
    ? plans.filter((plan) => plan.needsAction)
    : plans;
  const limit = options.limit && Number.isInteger(options.limit) && options.limit > 0 ? options.limit : null;
  const visiblePlans = limit ? filteredPlans.slice(0, limit) : filteredPlans;
  return {
    queue: normalized,
    generatedAt: new Date(nowMs).toISOString(),
    plansDir: path.relative(root, plansDir),
    filters: {
      needsAction: Boolean(options.needsAction),
      staleAfterMs,
      appliedReport: applyReportIndex ? applyReportIndex.file : null
    },
    appliedReport: applyReportIndex ? {
      file: applyReportIndex.file,
      generatedAt: applyReportIndex.generatedAt,
      queue: applyReportIndex.queue,
      actions: applyReportIndex.actions,
      reviewedPlans: applyReportIndex.reviewedPlans,
      appliedCount: applyReportIndex.appliedCount,
      skippedCount: applyReportIndex.skippedCount
    } : null,
    totalPlanFiles: plans.length,
    matchedPlans: filteredPlans.length,
    shownPlans: visiblePlans.length,
    appliedPlans: plans.filter((plan) => plan.applied).length,
    unappliedPlans: plans.filter((plan) => !plan.applied).length,
    blockedPlans: plans.filter((plan) => plan.readable && (!plan.canEnqueue || !plan.guardAllowed)).length,
    stalePlans: plans.filter((plan) => plan.stale).length,
    needsActionPlans: plans.filter((plan) => plan.needsAction).length,
    unreadablePlans: plans.filter((plan) => !plan.readable).length,
    applyReportMatchedPlans: plans.filter((plan) => plan.applyReportEntries.length > 0).length,
    applyReportAppliedPlans: plans.filter((plan) => plan.applyReportEntries.some((entry) => entry.status === 'applied')).length,
    applyReportSkippedPlans: plans.filter((plan) => plan.applyReportEntries.some((entry) => entry.status === 'skipped')).length,
    plans: visiblePlans
  };
}

function sortLineageTasks(a, b) {
  const roundA = a.task.revisionRound ?? 0;
  const roundB = b.task.revisionRound ?? 0;
  if (roundA !== roundB) return roundA - roundB;
  const timeA = Date.parse(a.task.enqueuedAt ?? a.task.startedAt ?? a.task.finishedAt ?? '') || 0;
  const timeB = Date.parse(b.task.enqueuedAt ?? b.task.startedAt ?? b.task.finishedAt ?? '') || 0;
  if (timeA !== timeB) return timeA - timeB;
  return String(a.task.id).localeCompare(String(b.task.id));
}

async function summarizeLineageRun(root, task, currentRun = null) {
  const rel = task.runPath;
  if (!rel) return null;
  let run = currentRun;
  if (!run) {
    try {
      run = await readJson(path.join(root, safeRelativePath(rel, 'lineage run path')));
    } catch {
      return {
        path: rel,
        readable: false
      };
    }
  }
  return {
    path: rel,
    readable: true,
    runId: run.runId ?? null,
    status: run.status ?? null,
    startedAt: run.startedAt ?? null,
    finishedAt: run.finishedAt ?? null,
    checkpoints: run.checkpoints ? {
      count: run.checkpoints.count ?? 0,
      files: run.checkpoints.files ?? []
    } : null,
    acceptanceReviews: run.acceptanceReviews ? {
      count: run.acceptanceReviews.count ?? 0,
      accepted: run.acceptanceReviews.accepted ?? 0,
      revise: run.acceptanceReviews.revise ?? 0,
      blocked: run.acceptanceReviews.blocked ?? 0,
      files: run.acceptanceReviews.files ?? []
    } : null,
    finalJudgement: run.finalJudgement ? {
      outcome: run.finalJudgement.outcome ?? null,
      requiresHumanGate: run.finalJudgement.requiresHumanGate ?? null,
      reasons: run.finalJudgement.reasons ?? [],
      nextActions: run.finalJudgement.nextActions ?? []
    } : null,
    revisionRequest: run.revisionRequest ? {
      path: run.revisionRequest.path ?? null,
      status: run.revisionRequest.status ?? null,
      goals: run.revisionRequest.goals ?? 0,
      nextCheckpoint: run.revisionRequest.nextCheckpoint ?? null
    } : null
  };
}

async function summarizeLineageTask(root, entry, currentRun = null) {
  const task = entry.task;
  return {
    taskId: task.id,
    title: task.title ?? null,
    status: task.status ?? null,
    location: entry.subdir,
    file: entry.file,
    revisionOf: task.revisionOf ?? null,
    revisionRound: task.revisionRound ?? 0,
    revisionSourceRun: task.revisionSourceRun ?? null,
    revisionRequestPath: task.revisionRequestPath ?? null,
    revisionNextCheckpoint: task.revisionNextCheckpoint ?? null,
    revisionGoals: task.revisionGoals ?? 0,
    revisionStrategyDiff: task.revisionStrategyDiff ?? null,
    enqueuedAt: task.enqueuedAt ?? null,
    startedAt: task.startedAt ?? null,
    finishedAt: task.finishedAt ?? null,
    attempts: task.attempts ?? 0,
    run: await summarizeLineageRun(root, task, currentRun)
  };
}

function lineageRootFor(taskById, taskId) {
  let current = taskById.get(taskId);
  if (!current) return null;
  const seen = new Set();
  while (current?.task?.revisionOf && taskById.has(current.task.revisionOf) && !seen.has(current.task.id)) {
    seen.add(current.task.id);
    current = taskById.get(current.task.revisionOf);
  }
  return current;
}

function lineagePathToTask(taskById, taskId) {
  const pathEntries = [];
  let current = taskById.get(taskId);
  const seen = new Set();
  while (current && !seen.has(current.task.id)) {
    pathEntries.push(current);
    seen.add(current.task.id);
    current = current.task.revisionOf ? taskById.get(current.task.revisionOf) : null;
  }
  return pathEntries.reverse();
}

function lineageDescendants(rootEntry, childrenByParent) {
  const result = [];
  const stack = [rootEntry];
  const seen = new Set();
  while (stack.length > 0) {
    const entry = stack.shift();
    if (!entry || seen.has(entry.task.id)) continue;
    seen.add(entry.task.id);
    result.push(entry);
    const children = [...(childrenByParent.get(entry.task.id) ?? [])].sort(sortLineageTasks);
    stack.push(...children);
  }
  return result;
}

export async function queueLineage(root, queue, taskId, options = {}) {
  const normalized = normalizeLoopId(queue);
  await ensureQueueDirs(root, normalized);
  const tasks = await listQueueTasks(root, normalized);
  const taskById = new Map(tasks.map((entry) => [entry.task.id, entry]));
  const requested = taskById.get(taskId);
  if (!requested) throw new Error(`Task not found for lineage: ${taskId}`);

  const rootEntry = lineageRootFor(taskById, requested.task.id);
  const childrenByParent = new Map();
  for (const entry of tasks) {
    const parent = entry.task.revisionOf;
    if (!parent) continue;
    if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
    childrenByParent.get(parent).push(entry);
  }

  const lineageEntries = lineageDescendants(rootEntry, childrenByParent).sort(sortLineageTasks);
  const currentRun = options.currentRun ?? null;
  const attempts = [];
  for (const entry of lineageEntries) {
    attempts.push(await summarizeLineageTask(
      root,
      entry,
      currentRun && entry.task.id === currentRun.taskId ? currentRun : null
    ));
  }
  const currentPath = lineagePathToTask(taskById, requested.task.id);
  return {
    queue: normalized,
    requestedTaskId: requested.task.id,
    rootTaskId: rootEntry?.task?.id ?? requested.task.id,
    revisionRound: requested.task.revisionRound ?? 0,
    totalKnownAttempts: attempts.length,
    currentPath: currentPath.map((entry) => entry.task.id),
    edges: lineageEntries
      .filter((entry) => entry.task.revisionOf)
      .map((entry) => ({
        from: entry.task.revisionOf,
        to: entry.task.id,
        revisionRound: entry.task.revisionRound ?? 0,
        nextCheckpoint: entry.task.revisionNextCheckpoint ?? null
      })),
    attempts
  };
}

async function readRelativeJson(root, rel, label) {
  if (!rel) return null;
  try {
    return await readJson(path.join(root, safeRelativePath(rel, label)));
  } catch {
    return null;
  }
}

async function hydrateLineageAttempt(root, attempt) {
  const checkpoints = [];
  for (const file of attempt.run?.checkpoints?.files ?? []) {
    const checkpoint = await readRelativeJson(root, file, 'lineage checkpoint path');
    checkpoints.push({
      file,
      checkpointId: checkpoint?.checkpoint_id ?? checkpoint?.id ?? null,
      status: checkpoint?.status ?? null,
      summary: checkpoint?.summary ?? null,
      filesChanged: checkpoint?.files_changed ?? checkpoint?.filesChanged ?? [],
      verification: checkpoint?.verification ?? [],
      blockers: checkpoint?.blockers ?? [],
      risks: checkpoint?.risks ?? [],
      nextAction: checkpoint?.next_action ?? checkpoint?.nextAction ?? null
    });
  }

  const reviews = [];
  for (const file of attempt.run?.acceptanceReviews?.files ?? []) {
    const review = await readRelativeJson(root, file, 'lineage review path');
    const { failed, passed } = reviewFindings(review);
    reviews.push({
      file,
      checkpointId: review?.checkpoint_id ?? review?.checkpointId ?? null,
      status: review?.status ?? null,
      summary: review?.summary ?? (failed.length ? `${failed.length} check(s) not passed` : passed.length ? `${passed.length} check(s) passed` : null),
      failedChecks: failed,
      evidence: review?.evidence ?? [],
      suggestedFix: review?.suggested_fix ?? review?.suggestedFix ?? null,
      nextAction: review?.next_action ?? review?.nextAction ?? null
    });
  }

  const revisionRequest = await readRelativeJson(root, attempt.run?.revisionRequest?.path, 'lineage revision request path');
  return {
    ...attempt,
    details: {
      checkpoints,
      reviews,
      revisionRequest: revisionRequest ? {
        path: attempt.run?.revisionRequest?.path ?? null,
        status: revisionRequest.status ?? null,
        goals: (revisionRequest.revision_goals ?? []).map((goal) => ({
          checkpointId: goal.checkpoint_id ?? null,
          check: goal.check ?? null,
          critic: goal.critic ?? null,
          criticFocus: goal.critic_focus ?? null,
          missingEvidence: goal.missing_evidence ?? [],
          nextDevelopmentGoals: goal.next_development_goals ?? [],
          evidence: goal.evidence ?? null,
          suggestedFix: goal.suggested_fix ?? null
        })),
        nextCheckpoint: revisionRequest.next_checkpoint ?? null
      } : null
    }
  };
}

function formatList(values, fallback = 'none') {
  const list = Array.isArray(values) ? values.filter((v) => v !== null && v !== undefined && String(v).trim()) : [];
  if (list.length === 0) return fallback;
  return list.map((v) => `\`${String(v)}\``).join(', ');
}

function formatPlainList(values, fallback = 'none') {
  const list = Array.isArray(values) ? values.filter((v) => v !== null && v !== undefined && String(v).trim()) : [];
  return list.length === 0 ? fallback : list.map((value) => typeof value === 'object' ? describeBlocker(value) : String(value)).join('; ');
}

function lineageBundleVerdict(lineage) {
  const latest = lineage.attempts[lineage.attempts.length - 1];
  const outcome = latest?.run?.finalJudgement?.outcome ?? null;
  if (outcome === 'ready_for_human_review') return 'Ready for human review.';
  if (outcome === 'ready_to_apply') return 'Ready to apply.';
  if (outcome === 'needs_revision') return 'Needs another revision round.';
  if (outcome === 'blocked') return 'Blocked before acceptance.';
  return 'No final acceptance verdict yet.';
}

function renderLineageBundleMarkdown(bundle) {
  const lines = [];
  lines.push(`# Loop Lineage Review: ${bundle.rootTaskId}`);
  lines.push('');
  lines.push(`- Queue: \`${bundle.queue}\``);
  lines.push(`- Requested task: \`${bundle.requestedTaskId}\``);
  lines.push(`- Root task: \`${bundle.rootTaskId}\``);
  lines.push(`- Attempts: ${bundle.totalKnownAttempts}`);
  lines.push(`- Current path: ${bundle.currentPath.map((id) => `\`${id}\``).join(' -> ')}`);
  lines.push(`- Verdict: ${bundle.verdict}`);
  lines.push(`- Generated: ${bundle.generatedAt}`);
  lines.push('');

  if (bundle.edges.length > 0) {
    lines.push('## Revision Edges');
    lines.push('');
    for (const edge of bundle.edges) {
      lines.push(`- \`${edge.from}\` -> \`${edge.to}\` (round ${edge.revisionRound}, next checkpoint: \`${edge.nextCheckpoint ?? 'none'}\`)`);
    }
    lines.push('');
  }

  lines.push('## Attempts');
  lines.push('');
  for (const attempt of bundle.attempts) {
    const outcome = attempt.run?.finalJudgement?.outcome ?? 'no final judgement';
    lines.push(`### Round ${attempt.revisionRound}: ${attempt.title ?? attempt.taskId}`);
    lines.push('');
    lines.push(`- Task: \`${attempt.taskId}\``);
    lines.push(`- State: \`${attempt.location}/${attempt.status ?? 'unknown'}\``);
    lines.push(`- Run: ${attempt.run?.path ? `\`${attempt.run.path}\`` : 'none'}`);
    lines.push(`- Final judgement: \`${outcome}\``);
    if (attempt.revisionStrategyDiff) {
      const diff = attempt.revisionStrategyDiff;
      lines.push(`- Strategy diff: carried ${diff.summary?.carried_forward_targets ?? 0}/${diff.summary?.total_targets ?? 0}, changed ${diff.summary?.targets_with_changed_strategy ?? 0}/${diff.summary?.total_targets ?? 0}, needs detail ${diff.summary?.targets_needing_strategy_detail ?? 0}`);
      if (diff.next_task_body?.explicit_strategy_lines?.length) {
        lines.push(`- Strategy signals: ${formatPlainList(diff.next_task_body.explicit_strategy_lines)}`);
      }
      if (diff.recommendations?.length) {
        lines.push(`- Strategy recommendations: ${formatPlainList(diff.recommendations)}`);
      }
    }
    if (attempt.run?.finalJudgement?.reasons?.length) {
      lines.push(`- Why: ${formatPlainList(attempt.run.finalJudgement.reasons)}`);
    }
    if (attempt.run?.finalJudgement?.nextActions?.length) {
      lines.push(`- Next action: ${formatPlainList(attempt.run.finalJudgement.nextActions)}`);
    }
    lines.push('');

    lines.push('Checkpoint output:');
    if (attempt.details.checkpoints.length === 0) {
      lines.push('- none');
    } else {
      for (const cp of attempt.details.checkpoints) {
        lines.push(`- \`${cp.checkpointId ?? 'checkpoint'}\` ${cp.status ?? 'unknown'}: ${cp.summary ?? 'no summary'}`);
        lines.push(`  - Files changed: ${formatList(cp.filesChanged)}`);
        lines.push(`  - Verification: ${formatPlainList(cp.verification)}`);
        if (cp.blockers.length > 0) lines.push(`  - Blockers: ${formatPlainList(cp.blockers)}`);
        if (cp.risks.length > 0) lines.push(`  - Risks: ${formatPlainList(cp.risks)}`);
      }
    }
    lines.push('');

    lines.push('Acceptance review:');
    if (attempt.details.reviews.length === 0) {
      lines.push('- none');
    } else {
      for (const review of attempt.details.reviews) {
        lines.push(`- \`${review.checkpointId ?? 'checkpoint'}\` -> \`${review.status ?? 'unknown'}\`: ${review.summary ?? 'no summary'}`);
        if (review.failedChecks.length > 0) lines.push(`  - Failed checks: ${formatPlainList(review.failedChecks)}`);
        if (review.evidence.length > 0) lines.push(`  - Evidence: ${formatPlainList(review.evidence)}`);
        if (review.suggestedFix) lines.push(`  - Suggested fix: ${review.suggestedFix}`);
        if (review.nextAction) lines.push(`  - Next action: ${review.nextAction}`);
      }
    }
    lines.push('');

    if (attempt.details.revisionRequest) {
      lines.push('Revision request:');
      lines.push(`- File: \`${attempt.details.revisionRequest.path}\``);
      lines.push(`- Next checkpoint: \`${attempt.details.revisionRequest.nextCheckpoint?.suggested_id ?? 'none'}\``);
      for (const goal of attempt.details.revisionRequest.goals) {
        lines.push(`- Goal: ${goal.check ?? 'unknown'} for \`${goal.checkpointId ?? 'unknown'}\``);
        if (goal.critic) lines.push(`  - Critic: \`${goal.critic}\``);
        if (goal.criticFocus) lines.push(`  - Focus: ${goal.criticFocus}`);
        if (goal.missingEvidence.length > 0) lines.push(`  - Missing evidence: ${formatPlainList(goal.missingEvidence)}`);
        if (goal.evidence) lines.push(`  - Evidence: ${goal.evidence}`);
        if (goal.suggestedFix) lines.push(`  - Suggested fix: ${goal.suggestedFix}`);
        if (goal.nextDevelopmentGoals.length > 0) {
          lines.push('  - Next development goals:');
          for (const nextGoal of goal.nextDevelopmentGoals) lines.push(`    - ${nextGoal}`);
        }
      }
      lines.push('');
    }
  }

  lines.push('## Human Review Checklist');
  lines.push('');
  lines.push('- Confirm the latest final judgement matches the checkpoint evidence.');
  lines.push('- Inspect files changed in the latest accepted checkpoint.');
  lines.push('- If the verdict is `needs_revision`, enqueue the next round with `queue-revision-next`.');
  lines.push('- If the verdict is `ready_for_human_review`, decide whether to approve, apply, or request another round.');
  lines.push('');
  return lines.join('\n');
}

function resolveLineageBundleOutputPath(root, queue, lineage, output) {
  if (output) {
    return path.resolve(root, safeRelativePath(output, 'lineage bundle output'));
  }
  const fileBase = `${sanitizeFileSegment(lineage.rootTaskId ?? lineage.requestedTaskId ?? 'lineage')}.md`;
  return path.join(queueSubdirFor(root, queue, 'lineage-bundles'), fileBase);
}

export async function queueLineageBundle(root, queue, taskId, options = {}) {
  const normalized = normalizeLoopId(queue);
  const lineage = await queueLineage(root, normalized, taskId);
  const attempts = [];
  for (const attempt of lineage.attempts) {
    attempts.push(await hydrateLineageAttempt(root, attempt));
  }
  const bundle = {
    version: 1,
    generatedAt: new Date().toISOString(),
    ...lineage,
    attempts,
    verdict: lineageBundleVerdict({ ...lineage, attempts })
  };
  const markdown = renderLineageBundleMarkdown(bundle);
  const outputFile = resolveLineageBundleOutputPath(root, normalized, lineage, options.output);
  if ((await exists(outputFile)) && !options.force) {
    throw new Error(`Lineage bundle already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  await writeFile(outputFile, markdown);
  const jsonFile = `${outputFile}.json`;
  await writeJson(jsonFile, bundle);
  return {
    ...bundle,
    bundleFile: path.relative(root, outputFile),
    jsonFile: path.relative(root, jsonFile),
    markdown
  };
}

// Whether a task is the first revision of a local project item that needed no
// review, and asks for nothing beyond the item. Worked out from the failed task
// it revises, never from what the revision claims.
export async function unchangedLocalRevision(root, queue, task, item) {
  if (task.revisionRound !== 1 || task.revisionStrategy || task.revisionPolicyGuard?.bypassed || task.riskAssessment
    || task.revisionRisk?.level !== 'L2' || !item.task || !item.title) return false;
  const current = await currentRevision(root, queue, task.revisionOf);
  const parent = current.task;
  if (current.source === 'human' || current.found.subdir !== 'failed' || parent.revisionOf
    || parent.projectId !== task.projectId || parent.backlogItemId !== task.backlogItemId
    || parent.runPath !== task.revisionSourceRun || !current.requestPaths.includes(task.revisionRequestPath)
    || canonicalJson(parent.source) !== canonicalJson(task.source) || parent.title !== item.title
    || !parent.body.startsWith(`[project-relay:${task.projectId}/${item.id}]\n${item.task}\n`)) return false;
  const { draft, matches } = await regeneratedRevision(root, queue, current, task);
  const contract = draft.previousContract;
  return matches && contract?.requires_human_gate === false && contract.risk_level === 'L2'
    && !contract.supplemental_requirements?.length && !contract.amendments?.length
    && draft.revisionRisk.level === 'L2' && canonicalJson(draft.revisionRisk) === canonicalJson(task.revisionRisk);
}
