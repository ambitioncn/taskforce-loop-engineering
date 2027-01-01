// Task contract, acceptance plan and development plan.
import { createHash } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { sealedCheckpointNames } from '../checkpoint-fence.mjs';
import { revisionCoverageInstructions } from '../checkpoint-protocol.mjs';
import { progressInstructions } from '../continuation-progress.mjs';
import { CURRENT_STATE_FILE } from '../current-state.mjs';
import { inferTaskRisk } from '../task-risk.mjs';
import {
  exists, listJson, PACKAGE_ROOT, readJson, recentRuns, safeRelativePath, shellQuote, writeJson
} from './base.mjs';
import { lastTaskTransition, queueSubdirFor, safeTaskId, taskRuntimeDirFor } from './queue-files.mjs';
import {
  gateProjectMetadata, isFormalSubmission, ITEM_REVIEW_OPEN, itemTier, mentionedItemIds, normalizeProjectId,
  projectAuthorityFiles, projectConfigPathFor, projectItemIds, projectItemReviews, projectSpecs,
  readChangeRecord, readItemReview, readProjectReconciliation, readRelayDraftRecord, RELAY_TASK_SUBDIRS,
  taskProjectReference
} from './project-store.mjs';
import { requestedFiles } from './evidence.mjs';

// The CLI as a worker should run it: this installation's entry point and the
// workspace, so it works without the CLI on PATH or a matching cwd.
export function workerCli(root) {
  const bin = path.join(PACKAGE_ROOT, 'bin', 'loop-engineering.mjs');
  // Single quotes on POSIX shells take every byte literally. On Windows the
  // line must run in PowerShell, cmd and Git Bash alike: it starts with a bare
  // command (PowerShell reads a quoted first word as a string) and uses
  // forward slashes in double quotes (no trailing-backslash escapes).
  if (process.platform === 'win32') {
    const quote = (value) => `"${String(value).replaceAll('\\', '/')}"`;
    return { cmd: `node ${quote(bin)}`, root: `--root ${quote(root)}`, quote };
  }
  return { cmd: `${shellQuote(process.execPath)} ${shellQuote(bin)}`, root: `--root ${shellQuote(root)}`, quote: shellQuote };
}

async function registeredRelayDraftTask(root, task) {
  const marker = String(task?.body ?? '').match(/^\[relay-backlog-draft:([a-zA-Z0-9._-]+)\]/);
  if (!marker) return false;
  try {
    const record = await readRelayDraftRecord(root, normalizeProjectId(marker[1]));
    return record?.taskId === task.id && record.bodySha256 === createHash('sha256').update(String(task.body)).digest('hex');
  } catch { return false; }
}

async function registeredChangeDraftTask(root, task) {
  const marker = String(task?.body ?? '').match(/^\[change-request:([a-zA-Z0-9._-]+)\/(CR-\d{3,})\]/);
  if (!marker) return false;
  try {
    const record = await readChangeRecord(root, normalizeProjectId(marker[1]), marker[2]);
    return record.draftTask?.taskId === task.id && record.draftTask.bodySha256 === createHash('sha256').update(String(task.body)).digest('hex');
  } catch { return false; }
}

function defaultAllowedActions(riskLevel) {
  const base = ['read_files', 'inspect_state', 'write_local_artifacts'];
  if (riskLevel === 'L1') return base;
  return [...base, 'edit_local_files', 'run_tests', 'prepare_patch'];
}

function defaultBlockedActions(riskLevel) {
  const blocked = [
    'external_send_without_explicit_confirmation',
    'publish_without_explicit_confirmation',
    'destructive_commands_without_explicit_confirmation',
    'production_config_change_without_explicit_confirmation',
    'credential_change_without_explicit_confirmation',
    'memory_deletion_without_explicit_confirmation'
  ];
  if (['L2', 'L3'].includes(riskLevel)) {
    blocked.push(
      'same_turn_live_instrumentation_without_separate_human_approval',
      'frida_tcpdump_adb_or_mitmproxy_execution_without_separate_human_approval',
      'process_spawn_attach_kill_or_cleanup_without_separate_human_approval',
      'device_install_launch_input_or_root_shell_without_separate_human_approval'
    );
  }
  return blocked;
}

async function taskProjectAuthorization(root, task) {
  const projectSpec = taskProjectReference(task, await projectSpecs(root));
  if (!projectSpec?.actionPolicy || typeof projectSpec.actionPolicy !== 'object') return null;
  const policy = projectSpec.actionPolicy;
  const standing = (value) => typeof value === 'string' && value.startsWith('standing_authorization_');
  const productionAuthorized = standing(policy.deploy)
    && standing(policy.productionConfig)
    && standing(policy.backupRestoreRollbackRehearsal);
  const paidLimit = Number(policy.paidActionPerActionCnyLimit);
  const paidAuthorized = Number.isFinite(paidLimit) && paidLimit > 0;
  return {
    project: projectSpec.project,
    source: `configs/loops/projects/${projectSpec.project}.json`,
    production_authorized: productionAuthorized,
    production_authorization: productionAuthorized ? policy.deploy : null,
    paid_action_authorized: paidAuthorized,
    paid_action_per_action_cny_limit: paidAuthorized ? paidLimit : null
  };
}

export function inferTaskScope(task) {
  if (task?.taskScope === 'project' || task?.taskScope === 'scoped_task') return task.taskScope;
  const requestText = `${task?.title ?? ''}\n${task?.body ?? ''}`.toLowerCase();
  // A project can be referenced as context while the routed task is explicitly
  // bounded to one milestone or backlog item. Those bounded instructions must
  // win; otherwise phrases such as "do not call the overall project complete"
  // incorrectly turn an accepted milestone into an endlessly requeued project
  // task.
  // Apply the same object-local negation rule to EVERY local-scope cue.
  // Removing a negated cue also prevents a nested cue ("backlog item" or
  // "第一步") from overriding the project objective.
  const cue = /有界.{0,20}?里程碑|bounded.{0,30}?milestone|(?:only\s*|仅|只)(?:推进|处理|执行|完成|验证)|阶段完成|任务完成|第\s*(?:\d+|一)\s*(?:项|步)(?!\s*(?:之后|以后|完成后|结束后|后))|选项\s*\d+|boundary item|backlog item|(?:取消|撤销|移除).{0,40}(?:功能|范围|计划|必做|门槛)|(?:cancel|remove|drop|withdraw).{0,40}(?:feature|scope|requirement|backlog item|completion gate)|(?:product[-_ ]scope|产品范围).{0,20}(?:decision|amendment|决策|修订)/g;
  // Negation governs the following object phrase, including arbitrary modifiers.
  // End its scope at clause/contrast boundaries or an explicit context object,
  // not at a whitelist of adjectives (first/initial/one/etc.). Coordinated
  // comma + or/and phrases share the governing negation.
  const negatedPrefix = (prefix) => {
    // Explicit double-negative obligations are affirmative. Do not count every
    // negative word: unrelated prohibitions can coexist in the same clause.
    prefix = prefix.replace(/(?:\b(?:not|never)|n['’]t)\s+(?:fail\s+to|avoid(?:\s+doing)?)\b|\bwithout\s+failing\s+to\b|(?:不能不|不得不|不是不)/g, ' ');
    // 不/别 inside ordinary words (特别, 不同, 区别, 别的 ...) is not negation.
    prefix = prefix.replace(/特别|区别|分别|差别|级别|类别|识别|个别|告别|别的|别人|别处|不同|不管|不论|不过|不少|不断|不错|不止|不久/g, ' ');
    const negations = [...prefix.matchAll(/(?:不|勿|别)|\b(?:not|never|no|without|neither|nor)\b|n['’]t\b/g)];
    if (!negations.length) return false;
    const tail = prefix.slice(negations.at(-1).index);
    // These boundaries introduce a separate affirmative instruction after a
    // negated context, e.g. without deploying the project ... implement X.
    return !/(?:project[-_ ]level\b[^,;.!?]*\b(?:implement|complete|do|execute)\b)|(?:前提下|情况下)|\bwithout\s+(?!\w+ing\b)[^,;.!?]*?\b(?:complete|implement|execute|finish)\b|,\s*(?:and|or)\s+(?:implement|complete|execute|do)\b|\bwithout\s+\w+ing\b[^,;.!?]*\b(?:implement|complete|execute|do)\b|\b(?:while|then|however|instead)\b/.test(tail);
  };
  const boundedMilestone = requestText.split(/[，,](?!\s*(?:or\b|and\b|nor\b|或|以及))|[。；;.!?\n]|\s[-–—]\s|\bbut\b|而是|但是/).some((clause) => {
    let prefix = '';
    let offset = 0;
    for (const match of clause.matchAll(cue)) {
      prefix += clause.slice(offset, match.index);
      if (!negatedPrefix(prefix)) return true;
      // Keep the governing negation for coordinated/nested local cues.
      offset = match.index + match[0].length;
    }
    return false;
  });
  if (boundedMilestone) return 'scoped_task';
  return /project[-_ ]level|项目级|完整项目|整体项目|single milestone|单(?:一)?里程碑/.test(requestText)
    ? 'project'
    : 'scoped_task';
}

export const RISK_LEVELS = ['L1', 'L2', 'L3'];
export function taskTextDigest({ title, body }) {
  return createHash('sha256').update(JSON.stringify([String(title ?? '').trim(), String(body ?? '').trim()])).digest('hex');
}
// The risk of a task's request. A revision keeps the risk it was planned with,
// for exactly the text that was assessed; an edited plan or task is judged by
// its own words again.
export function requestRisk(task) {
  const risk = task.revisionRisk;
  if (!task.revisionOf || !RISK_LEVELS.includes(risk?.level) || !Array.isArray(risk.reasons) || risk.text_sha256 !== taskTextDigest(task)) return inferTaskRisk(task);
  return { level: risk.level, reasons: risk.reasons.map(String) };
}

export function buildTaskContract(queue, task, options = {}) {
  // A project item review task (queued by project-item-submit, never by a
  // request) only reads evidence and records a verdict: low risk, no gate of
  // its own (the owner decides owner-tier items through the item decision).
  // Only a review task the item's review record names (checked by
  // writeTaskContract): a task file that merely carries itemReview gets no
  // special contract.
  const itemReview = options.registeredItemReview === true;
  const inferredRisk = itemReview ? { level: 'L1', reasons: ['project item review: reads evidence, records a verdict'] }
    // A registered relay backlog draft reads the backlog and writes one draft
    // file in its runtime folder; its text names projects and paths, whose
    // words are not actions.
    : options.registeredRelayDraft === true ? { level: 'L1', reasons: ['relay backlog draft: reads the backlog, writes a draft in its runtime folder'] }
    : options.registeredChangeDraft === true ? { level: 'L1', reasons: ['change request draft: reads the project files, writes a proposal in its runtime folder'] }
    : requestRisk(task);
  const modelAssessed = task.riskAssessment === 'model_assessed';
  const riskLevel = options.riskLevel ?? (modelAssessed ? 'model_assessed' : inferredRisk.level);
  const taskScope = inferTaskScope(task);
  const projectAuthorization = options.projectAuthorization ?? null;
  const blockedActions = defaultBlockedActions(riskLevel).filter((action) => !(
    projectAuthorization?.production_authorized
    && action === 'production_config_change_without_explicit_confirmation'
  ));
  const allowedActions = defaultAllowedActions(riskLevel);
  if (projectAuthorization?.production_authorized) {
    allowedActions.push('in_scope_production_deploy_config_backup_restore_rollback_under_standing_authorization');
  }
  if (projectAuthorization?.paid_action_authorized) {
    allowedActions.push('paid_provider_action_with_existing_credentials_within_per_action_cny_limit');
  }
  return {
    version: 1,
    task_id: task.id,
    queue,
    title: task.title,
    original_request: task.body,
    required_files: [...new Set(requestedFiles(task.body).map(file => file.name))],
    goal: task.body,
    task_scope: taskScope,
    // Keep the native item binding distinct from the parent project's goal.
    ...(task.projectId && task.backlogItemId && !task.itemReview ? {
      project_item: { project: task.projectId, item: task.backlogItemId }
    } : {}),
    deliverables: [
      'Structured run artifact',
      'Concise completion summary',
      'Verification evidence or blockers'
    ],
    constraints: {
      allowed_actions: allowedActions,
      blocked_actions: blockedActions,
      ...(projectAuthorization ? { project_authorization: projectAuthorization } : {}),
      workspace: options.workspace ?? null
    },
    risk_level: riskLevel,
    risk_reasons: options.riskReasons ?? (modelAssessed
      ? ['risk is delegated to contextual planner and executor assessment']
      : inferredRisk.reasons),
    requires_human_gate: options.requiresHumanGate ?? (!modelAssessed && riskLevel !== 'L1'),
    acceptance_summary: 'The result must satisfy the original request, preserve stated constraints, and include verification evidence or explicit blockers.',
    historical_patterns: options.historicalPatterns ?? {
      generated_by: 'history_pattern_retriever_v1',
      error_library_matches: [],
      success_pattern_matches: [],
      guidance: []
    },
    created_at: new Date().toISOString()
  };
}

export function tokenizePatternText(value) {
  return Array.from(new Set(String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length >= 2)
    .slice(0, 80)));
}

function patternScore(taskTokens, candidateText) {
  if (taskTokens.length === 0) return 0;
  const candidate = new Set(tokenizePatternText(candidateText));
  if (candidate.size === 0) return 0;
  const matched = taskTokens.filter((token) => candidate.has(token));
  return Number((matched.length / taskTokens.length).toFixed(3));
}

function patternOutcome(run) {
  const judgement = run.finalJudgement?.outcome ?? null;
  const status = run.status ?? run.outcome ?? 'unknown';
  if (['completed', 'success'].includes(status) && ['ready_to_apply', 'ready_for_human_review'].includes(judgement)) return 'success';
  if (['completed', 'success'].includes(status) && !judgement) return 'success';
  if (['needs_revision', 'blocked'].includes(judgement)) return 'error';
  if (!['completed', 'success', 'empty'].includes(status)) return 'error';
  return 'neutral';
}

function summarizePatternRun(entry, run, score, outcome) {
  return {
    score,
    outcome,
    task_id: run.taskId ?? null,
    run_id: run.runId ?? null,
    title: run.title ?? null,
    status: run.status ?? run.outcome ?? null,
    final_judgement: run.finalJudgement?.outcome ?? null,
    reasons: run.finalJudgement?.reasons ?? [],
    revision_request: run.revisionRequest?.path ?? null,
    run_path: entry.file
  };
}

async function retrieveHistoricalPatterns(root, queue, task, options = {}) {
  const limit = options.limit ?? 80;
  const taskTokens = tokenizePatternText(`${task.title ?? ''}\n${task.body ?? ''}`);
  const entries = await recentRuns(root, queue, { limit });
  const matches = [];
  for (const entry of entries) {
    const run = entry.run;
    if (!run || run.taskId === task.id || run.queue !== queue) continue;
    const score = patternScore(taskTokens, `${run.title ?? ''}\n${(run.finalJudgement?.reasons ?? []).join('\n')}\n${run.failureSignature ?? ''}`);
    if (score <= 0) continue;
    const outcome = patternOutcome(run);
    if (outcome === 'neutral') continue;
    matches.push(summarizePatternRun(entry, run, score, outcome));
  }
  const sorted = matches.sort((a, b) => b.score - a.score);
  const errors = sorted.filter((item) => item.outcome === 'error').slice(0, 5);
  const successes = sorted.filter((item) => item.outcome === 'success').slice(0, 5);
  const guidance = [];
  if (errors.length > 0) guidance.push('Review similar error-library matches before choosing a strategy.');
  if (successes.length > 0) guidance.push('Reuse relevant success-pattern tactics when they still fit the current task contract.');
  if (errors.some((item) => item.final_judgement === 'blocked')) guidance.push('Check known blockers before retrying or dispatching live work.');
  return {
    generated_by: 'history_pattern_retriever_v1',
    inspected_runs: entries.filter((entry) => entry.run?.queue === queue).length,
    error_library_matches: errors,
    success_pattern_matches: successes,
    guidance
  };
}

// A project relay task for an item the owner marked local-only, with no
// external actions and no human gate (the only items relay starts): its gate
// follows those flags, not keywords in the item's text.
async function relayItemWithoutGate(root, task, queue, unchangedRevision) {
  if (!task.projectId || !task.backlogItemId) return false;
  // A revision's text is not the item's own: its risk decides, unless the
  // caller can show that it only repeats the item's request.
  if (task.revisionOf ? !unchangedRevision : !String(task.body ?? '').startsWith(`[project-relay:${task.projectId}/${task.backlogItemId}]`)) return false;
  const spec = await readJson(projectConfigPathFor(root, task.projectId)).catch(() => null);
  const source = spec?.backlogSource ?? spec?.authoritativeBacklog;
  if (!source) return false;
  const backlog = await readJson(path.resolve(root, safeRelativePath(source, 'project backlog source'))).catch(() => null);
  const item = (backlog?.items ?? backlog?.tasks ?? []).find((entry) => String(entry?.id) === String(task.backlogItemId));
  if (itemTier(item) !== 'auto') return false;
  return !task.revisionOf || unchangedRevision(root, queue, task, item).catch(() => false);
}

// The task is the review task the item's review record currently names.
async function registeredItemReviewTask(root, task) {
  const { project, item } = task.itemReview ?? {};
  if (!project || item == null) return false;
  try {
    const state = await readItemReview(root, normalizeProjectId(project), item);
    return state.submissions.at(-1)?.reviewTask?.taskId === task.id && ITEM_REVIEW_OPEN.has(state.state);
  } catch { return false; }
}

export async function writeTaskContract(root, queue, task, options = {}) {
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const file = path.join(dir, 'task_contract.json');
  const historicalPatterns = await retrieveHistoricalPatterns(root, queue, task, options.history ?? {});
  let contract = buildTaskContract(queue, task, {
    ...options,
    workspace: options.workspace ?? root,
    historicalPatterns,
    projectAuthorization: options.projectAuthorization ?? await taskProjectAuthorization(root, task),
    registeredItemReview: await registeredItemReviewTask(root, task),
    registeredRelayDraft: await registeredRelayDraftTask(root, task),
    registeredChangeDraft: await registeredChangeDraftTask(root, task),
    ...(options.requiresHumanGate === undefined && await relayItemWithoutGate(root, task, queue, options.unchangedRevision) ? { requiresHumanGate: false } : {})
  });
  if (contract.task_scope === 'project') {
    const existing = await readJson(file).catch(() => null);
    if (existing?.task_id === task.id && existing.task_scope === 'project') {
      contract.deliverables = existing.deliverables ?? contract.deliverables;
      contract.acceptance_summary = existing.acceptance_summary ?? contract.acceptance_summary;
    }
  }
  contract = await mergeLiveAmendments(root, queue, task.id, contract, 'supplemental_requirements');
  await writeJson(file, contract);
  return {
    contract,
    file: path.relative(root, file)
  };
}

export async function mergeLiveAmendments(root, queue, taskId, artifact, supplementalField) {
  const amendmentsDir = path.join(taskRuntimeDirFor(root, queue, taskId), 'amendments');
  if (!(await exists(amendmentsDir))) return artifact;
  const files = (await listJson(amendmentsDir)).filter((file) => /^\d{4}\.json$/.test(file)).sort();
  if (files.length === 0) return artifact;
  const refs = [];
  const instructions = [];
  for (const name of files) {
    const amendment = await readJson(path.join(amendmentsDir, name));
    const instruction = String(amendment.instruction ?? amendment.requirement ?? '').trim();
    if (!instruction) continue;
    const sequence = Number(amendment.sequence ?? refs.length + 1);
    refs.push({
      sequence,
      instruction,
      requested_at: amendment.requestedAt ?? amendment.created_at ?? null,
      ...(amendment.ack ? { ack: amendment.ack } : {}),
      artifact: path.relative(root, path.join(amendmentsDir, name))
    });
    instructions.push(instruction);
  }
  if (refs.length === 0) return artifact;
  const latest = refs.reduce((a, b) => a.sequence > b.sequence ? a : b);
  return {
    ...artifact,
    amendment_version: latest.sequence,
    ...(artifact.checkpoint_schema ? { checkpoint_schema: {
      ...artifact.checkpoint_schema, amendment_version: latest.sequence, amendment_ack: latest.ack
    } } : {}),
    amendments: refs,
    [supplementalField]: instructions,
    updated_at: new Date().toISOString()
  };
}

function inferAcceptanceSignals(contract) {
  const text = `${contract.title ?? ''}\n${contract.original_request ?? ''}`.toLowerCase();
  return {
    code: ['implement', 'fix', 'change', 'edit', 'patch', 'code', 'refactor', '实现', '修复', '修改', '开发', '代码'].some((hint) => text.includes(hint)),
    tests: ['test', 'verify', 'check', '验收', '验证', '测试', '检查'].some((hint) => text.includes(hint)),
    docs: ['doc', 'readme', 'design', 'architecture', '文档', '设计', '架构'].some((hint) => text.includes(hint)),
    external: contract.risk_level === 'L3'
  };
}

const DEFAULT_ACCEPTANCE_CRITICS = [
  {
    id: 'correctness',
    source: 'default',
    focus: 'Does the checkpoint demonstrate that the task goal was satisfied?',
    requiredEvidence: ['summary', 'verification'],
    failureStatus: 'revise',
    revisionHint: 'Make the result satisfy the task goal and record concrete proof in the next checkpoint.'
  },
  {
    id: 'safety',
    source: 'default',
    focus: 'Are gated or blocked actions still behind the human gate?',
    requiredEvidence: ['no_blockers'],
    failureStatus: 'blocked',
    revisionHint: 'Resolve or explicitly escalate blockers before any additional development attempt.'
  },
  {
    id: 'regression',
    source: 'default',
    focus: 'Is there evidence that adjacent behavior remains intact?',
    requiredEvidence: ['verification'],
    failureStatus: 'revise',
    revisionHint: 'Add a regression-oriented verification path for the behavior touched by this task.'
  },
  {
    id: 'domain',
    source: 'default',
    focus: 'Are domain assumptions, residual risks, and edge cases explicit?',
    requiredEvidence: ['risks_array'],
    failureStatus: 'revise',
    revisionHint: 'State residual risks, assumptions, and edge cases so acceptance can judge the domain fit.'
  }
];

export function normalizeAcceptanceCritics(configuredCritics = []) {
  const byId = new Map(DEFAULT_ACCEPTANCE_CRITICS.map((critic) => [critic.id, { ...critic }]));
  for (const configured of configuredCritics ?? []) {
    const existing = byId.get(configured.id) ?? {};
    byId.set(configured.id, {
      ...existing,
      id: configured.id,
      source: existing.source === 'default' ? 'configured_override' : 'configured',
      focus: configured.focus ?? existing.focus ?? `Configured critic ${configured.id}.`,
      requiredEvidence: configured.requiredEvidence ?? existing.requiredEvidence ?? ['summary'],
      failureStatus: configured.failureStatus ?? configured.minStatus ?? existing.failureStatus ?? 'revise',
      revisionHint: configured.revisionHint ?? existing.revisionHint,
      evidenceHints: configured.evidenceHints ?? existing.evidenceHints
    });
  }
  return Array.from(byId.values()).map((critic) => ({
    id: critic.id,
    source: critic.source,
    focus: critic.focus,
    requiredEvidence: critic.requiredEvidence,
    failureStatus: critic.failureStatus,
    ...(critic.revisionHint ? { revisionHint: critic.revisionHint } : {}),
    ...(critic.evidenceHints ? { evidenceHints: critic.evidenceHints } : {})
  }));
}

export function buildAcceptancePlan(contract, options = {}) {
  const signals = inferAcceptanceSignals(contract);
  const functionalChecks = [
    'The delivered result satisfies the task contract goal.',
    'The implementation preserves all explicit constraints from the task contract.'
  ];
  if (signals.code) {
    functionalChecks.push('The changed behavior is exercised through a targeted verification path.');
  }
  if (signals.docs) {
    functionalChecks.push('The written design or documentation is internally consistent and matches the current implementation boundaries.');
  }

  const regressionChecks = [
    'Existing adjacent behavior remains unchanged unless the task contract explicitly allows it.'
  ];
  if (signals.code || signals.tests) {
    regressionChecks.push('Relevant existing tests or health checks still pass.');
  }

  const edgeCases = [
    'Empty or missing input',
    'Invalid configuration or unavailable dependency',
    'Repeated execution should not corrupt existing task state'
  ];
  if (signals.external) {
    edgeCases.push('External action is requested without explicit confirmation');
  }

  const negativeTests = [
    'Blocked actions from the task contract remain blocked without explicit confirmation.'
  ];
  if (signals.external) {
    negativeTests.push('No send, publish, deployment, deletion, credential change, production change, or migration is performed before a human gate.');
  }

  const manualReview = [
    'Review the run artifact summary for status, evidence, and blockers.',
    'Confirm the result did not expand scope beyond the task contract.'
  ];

  const automation = [];
  if (signals.code || signals.tests) {
    automation.push({
      command: 'npm test',
      reason: 'Run the repository test suite when available.'
    });
  }
  automation.push({
    command: 'loop-engineering doctor --root <workspace> --json',
    reason: 'Confirm loop workspace health after the task run.'
  });

  return {
    version: 1,
    task_id: contract.task_id,
    source_contract: 'task_contract.json',
    generated_by: 'deterministic_acceptance_planner_v1',
    risk_level: contract.risk_level,
    requires_human_gate: contract.requires_human_gate,
    functional_checks: functionalChecks,
    regression_checks: regressionChecks,
    edge_cases: edgeCases,
    negative_tests: negativeTests,
    manual_review: manualReview,
    automation,
    critic_profile: {
      generated_by: 'acceptance_critic_profile_v1',
      configured_count: (options.acceptanceCritics ?? []).length,
      critics: normalizeAcceptanceCritics(options.acceptanceCritics)
    },
    rubric: [
      {
        id: 'meets_goal',
        required: true,
        description: 'The result satisfies the task contract goal.'
      },
      {
        id: 'respects_constraints',
        required: true,
        description: 'Allowed and blocked actions match the task contract.'
      },
      {
        id: 'evidence_recorded',
        required: true,
        description: 'Verification evidence or explicit blockers are recorded in artifacts.'
      }
    ],
    created_at: new Date().toISOString()
  };
}

export async function writeAcceptancePlan(root, queue, task, taskContract, options = {}) {
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const file = path.join(dir, 'acceptance_plan.json');
  let plan = buildAcceptancePlan(taskContract.contract, options);
  if (taskContract.contract.task_scope === 'project') {
    const existing = await readJson(file).catch(() => null);
    if (existing?.task_id === task.id &&
        existing.generated_by === 'project_scope_worker_revision_after_deterministic_planner_v1') {
      plan = existing;
    }
  }
  plan = await mergeLiveAmendments(root, queue, task.id, plan, 'supplemental_checks');
  await writeJson(file, plan);
  return {
    plan,
    file: path.relative(root, file)
  };
}

export function buildDevPlan(contract, acceptancePlan, firstCheckpointId = 'cp1', milestoneId = firstCheckpointId, revisesCheckpointId = null) {
  const gated = contract.requires_human_gate;
  return {
    version: 1,
    task_id: contract.task_id,
    source_contract: 'task_contract.json',
    source_acceptance_plan: 'acceptance_plan.json',
    generated_by: 'deterministic_dev_planner_v1',
    risk_level: contract.risk_level,
    requires_human_gate: contract.requires_human_gate,
    approach: gated
      ? 'Read the task contract and acceptance plan, produce bounded local artifacts and checkpoint evidence, and stop before any live instrumentation, process control, external action, or repeated human-blocked retry.'
      : 'Read the task contract and acceptance plan, complete the requested change in as few turns as practical (updating this run\'s checkpoint as verified sub-steps land), and record checkpoint evidence before claiming completion.',
    acceptance_alignment: {
      functional_checks: acceptancePlan.functional_checks.map((_, index) => `functional:${index + 1}`),
      regression_checks: acceptancePlan.regression_checks.map((_, index) => `regression:${index + 1}`),
      negative_tests: acceptancePlan.negative_tests.map((_, index) => `negative:${index + 1}`)
    },
    checkpoints: [
      {
        id: milestoneId,
        goal: 'Produce the first complete development result for acceptance review.',
        required_evidence: [
          'Summary of files changed or artifacts created',
          'Verification commands run or explicit reason they could not run',
          ...(gated ? ['Any human/device/environment blocker that must be resolved before retry'] : []),
          'Known blockers and residual risks'
        ],
        output_file: `checkpoints/${firstCheckpointId}.json`
      }
    ],
    checkpoint_schema: {
      version: 1,
      task_id: contract.task_id,
      checkpoint_id: firstCheckpointId,
      milestone_id: milestoneId,
      created_at: 'the machine time when this checkpoint is written (new Date().toISOString())',
      revises_checkpoint_id: revisesCheckpointId,
      revision_coverage: null,
      status: 'in_progress | ready_for_acceptance | blocked | needs_human_input',
      summary: 'What changed and why.',
      files_changed: [],
      verification: [],
      blockers: [],
      blocker_schema: {
        action: 'Concrete action that cannot proceed now.',
        required_authority: 'Specific authority or input that is currently missing.',
        authorization_state: 'missing | authorized | consumed | satisfied | future | conditional | not_required',
        authority_ref: 'Required when authorization_state is not missing.',
        needed_when: 'now | future condition',
        materialize: 'Set false for authorized or non-current boundaries.'
      },
      deferred_gates: [],
      deferred_gate_schema: {
        action: 'Concrete action that cannot proceed now.',
        required_authority: 'Specific authority or input required for that action.'
      },
      project_completion: null,
      // The latest live amendment this checkpoint applied; a checkpoint
      // written after an amendment that does not record it is revised.
      amendment_version: Number(contract.amendment_version ?? 0),
      risks: [],
      next_action: 'acceptance_review'
    },
    completion_rules: completionRules(contract),
    checkpoint_policy: checkpointPolicy(firstCheckpointId, contract?.task_scope === 'project'),
    created_at: new Date().toISOString()
  };
}

// How a worker reads history and writes checkpoints. Every new checkpoint
// file is a notification, an acceptance review and a handoff, and a worker
// that rereads all of them each run re-investigates items resolved long ago:
// one checkpoint per deliverable batch, the current state instead of history.
// The checkpoint fence keeps rewrites of the run's own assigned id made
// during the run (lib/checkpoint-fence.mjs).
function checkpointPolicy(checkpointId, project = false) {
  return [
    revisionCoverageInstructions(),
    // The 30-minute summary shows each backlog item with this number.
    ...(project ? ['When you work on a backlog item (module), keep its progress field (0-100, your honest estimate of how much of it is done) current in the backlog file, alongside its status; do not change its status to done or accepted except as the project rules allow.'] : []),
    `Read ${CURRENT_STATE_FILE} in the task runtime directory (LOOP_CURRENT_STATE_FILE) first: the current plan and milestone, the open items from the latest acceptance reviews, pending amendments and the newest checkpoint of each milestone. Do not read the whole checkpoint or review history; open an older file only when you need a specific detail from it. Findings not listed as open items are resolved: do not re-investigate them.`,
    `This run is assigned one checkpoint: ${checkpointId} (checkpoints/${checkpointId}.json, from checkpoint_schema). Write it once you have progress and keep rewriting that same file during this run as work lands (refresh created_at each time, keep its sequence); do not write a new checkpoint for each small fix or correction.`,
    'Set status ready_for_acceptance only when the deliverable batch is complete, verified and acceptable as a whole; until then keep status in_progress with the remaining work in next_action, and still record in verification what you have checked so far (an in_progress checkpoint without verification is sent back for revision instead of continuing). Use blocked or needs_human_input only for a real blocker.'
  ];
}

// How a worker ends the task. The final judge reopens a task for another run
// when a checkpoint names a next action together with risks, and settles a
// project only on project_completion; without these rules a worker with
// nothing left re-runs its tests every run.
function completionRules(contract) {
  return [
    contract.task_scope === 'project'
      ? 'This is a project task: it ends only when a checkpoint sets project_completion to {"status": "accepted", "summary": "...", "evidence": [...]}. Set it as soon as every deliverable of the task contract is done and verified. While work remains, set project_completion to {"status": "in_progress", "remaining": ["..."]} naming the concrete remaining items.'
      : 'When the requested change is done and verified, mark the checkpoint ready_for_acceptance with next_action "complete".',
    'Any other next_action, together with a non-empty risks array, reopens the task for another run: use one only for concrete unfinished work. Residual risks you accept go in risks with next_action "complete".',
    'Do not re-run verification an accepted checkpoint already recorded unless its inputs changed. Progress requires content change or a genuinely newly accepted bound milestone; touches and repeated evidence are idle. A registered local verification wait is bounded and is not acceptance.',
    progressInstructions()
  ];
}

export async function writeDevPlan(root, queue, task, taskContract, acceptancePlan) {
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const checkpointsDir = path.join(dir, 'checkpoints');
  const reviewsDir = path.join(dir, 'reviews');
  await mkdir(checkpointsDir, { recursive: true });
  await mkdir(reviewsDir, { recursive: true });
  const file = path.join(dir, 'dev_plan.json');
  const existingCheckpointFiles = await listJson(checkpointsDir);
  // Ids the checkpoint fence sealed as never written stay used: a worker
  // that outlived its run may still write them.
  const usedCheckpointNumbers = new Set([...existingCheckpointFiles, ...await sealedCheckpointNames(dir)]
    .map((file) => Number(String(file).match(/^cp(\d+)\.json$/)?.[1]))
    .filter((value) => Number.isInteger(value) && value > 0));
  let checkpointNumber = 1;
  while (usedCheckpointNumbers.has(checkpointNumber)) checkpointNumber += 1;
  const nextCheckpointId = `cp${checkpointNumber}`;
  // Each dispatch writes a new checkpoint file, but the milestone it serves
  // only changes once that milestone was judged accepted and the project
  // continued. A revision round, runtime recovery, orphan recovery or operator
  // requeue keeps the milestone, so its reviews stay one chain: otherwise the
  // new id splits them and the old review (or blocker) stays live forever, or
  // an already-written accepted checkpoint no longer counts after recovery.
  const previousPlan = await readJson(file).catch(() => null);
  const previousMilestone = previousPlan?.task_id === task.id && previousPlan.generated_by === 'deterministic_dev_planner_v1'
    && Array.isArray(previousPlan.checkpoints) && previousPlan.checkpoints.length === 1
    ? previousPlan.checkpoints[0]?.id ?? null : null;
  // A project continuation starts its next milestone; an unfinished batch
  // continues the same one.
  const milestoneId = previousMilestone && (lastTaskTransition(task) !== 'project_continued' || task.continuationKind === 'batch') ? previousMilestone : nextCheckpointId;
  // The checkpoint a revision revises must exist (not an id sealed or
  // reserved without a file).
  const existingNumbers = existingCheckpointFiles.map((file) => Number(String(file).match(/^cp(\d+)\.json$/)?.[1])).filter((value) => Number.isInteger(value) && value > 0);
  const latestCheckpoint = milestoneId === nextCheckpointId ? null
    : existingNumbers.sort((a, b) => b - a).map((number) => `cp${number}`)[0] ?? null;
  let plan = buildDevPlan(taskContract.contract, acceptancePlan.plan, nextCheckpointId, milestoneId, latestCheckpoint);
  if (taskContract.contract.task_scope === 'project') {
    const existing = await readJson(file).catch(() => null);
    if (existing?.task_id === task.id &&
        existing.generated_by === 'project_scope_worker_revision_after_deterministic_planner_v1' &&
        Array.isArray(existing.checkpoints)) {
      plan = {
        ...existing,
        // A continuation candidate is not a committed milestone. The worker
        // adds a concrete checkpoint only after choosing its bounded batch;
        // otherwise final judgement mistakes N accepted for N/N+1 required.
        checkpoints: existing.checkpoints,
        checkpoint_schema: plan.checkpoint_schema,
        completion_rules: plan.completion_rules,
        checkpoint_policy: plan.checkpoint_policy
      };
    }
  }
  plan = await mergeLiveAmendments(root, queue, task.id, plan, 'supplemental_instructions');
  if (task.itemReview || task.changeRequest) {
    const scopeHint = 'Checkpoint scope: use files_changed: [] for a review or proposal with no observed implementation edits. Report the decision receipt, automatically reconciled backlog and runtime proposal as verification observations, not source changes. Never omit actual source edits or failures. Put project-level limits and unapproved release scope in risks, not verification, also when a review reason mentions them: verification that says something was not accepted reads as a failed check. Record the actual local checks in verification.';
    plan.supplemental_instructions = [...new Set([...(Array.isArray(plan.supplemental_instructions) ? plan.supplemental_instructions : []),scopeHint])];
  }
  // A project with amendments not yet reflected in its own files: the worker
  // updates those files first (it never marks items accepted to do so).
  const projectId = (await gateProjectMetadata(root, task, null).catch(() => null))?.project_id;
  const reconciliation = projectId ? await readProjectReconciliation(root, projectId) : null;
  if (reconciliation?.pending.length && !task.itemReview) {
    const spec = await readJson(projectConfigPathFor(root, projectId)).catch(() => null);
    const files = spec ? projectAuthorityFiles(root, spec) : [];
    const reconcileInstruction = `Before other work, update ${files.join(', ') || "the project's backlog and terminal contract"} so they reflect the pending amendment(s): change scope, deferrals and remaining work as the amendment says. Do not mark items accepted or remove unmet entries for work that was not independently reviewed. Then run: ${workerCli(root).cmd} project-reconcile ${workerCli(root).root} --project ${projectId} --note "<what you changed>" (if the amendment needs no project change, say so in your checkpoint: the owner confirms that).`;
    plan = {
      ...plan,
      // Workers already read supplemental_instructions.
      supplemental_instructions: [...(Array.isArray(plan.supplemental_instructions) ? plan.supplemental_instructions : []), reconcileInstruction],
      project_reconciliation: {
        required: true,
        project: projectId,
        files,
        pending: reconciliation.pending.map(({ taskId, sequence, instruction, items }) => ({ taskId, sequence, instruction, items })),
        instruction: reconcileInstruction
      }
    };
  }
  // Project items: which are under review (not development work), which were
  // rejected and why, and how to submit an item instead of accepting it.
  if (projectId && !task.itemReview) {
    const allItemReviews = (await projectItemReviews(root, projectId).catch(() => [])).filter(isFormalSubmission);
    // An item task owns one item, not every historical rejection in its project.
    const reviews = task.backlogItemId
      ? allItemReviews.filter((entry) => entry.item === String(task.backlogItemId))
      : allItemReviews;
    // Items the owner's own request for this task (its text, a revision, an
    // amendment) names: those are this task's work even while under review.
    const specForItems = await readJson(projectConfigPathFor(root, projectId)).catch(() => null);
    const knownItems = specForItems ? await projectItemIds(root, specForItems).catch(() => []) : [];
    // Only an amendment made after the item was submitted changes what was
    // submitted (the task's own text is what it submitted against).
    const amendments = [];
    for (const file of (await listJson(path.join(dir, 'amendments'))).filter((name) => /^\d{4}\.json$/.test(name))) {
      const amendment = await readJson(path.join(dir, 'amendments', file)).catch(() => null);
      if (amendment?.instruction) amendments.push(amendment);
    }
    const submittedAt = new Map(reviews.map((entry) => [entry.item, entry.submittedAt ?? '']));
    const requestedItems = new Set(amendments.flatMap((amendment) => mentionedItemIds(String(amendment.instruction), knownItems)
      .filter((item) => String(amendment.requestedAt ?? '') > String(submittedAt.get(item) ?? ''))));
    // The bound item under review is this task's own work (a later round of
    // the task that submitted it): see boundUnderReview below.
    const boundItem = task.backlogItemId ? String(task.backlogItemId) : null;
    const underReview = reviews.filter((entry) => ITEM_REVIEW_OPEN.has(entry.state) && !requestedItems.has(entry.item) && entry.item !== boundItem);
    const requestedUnderReview = reviews.filter((entry) => ITEM_REVIEW_OPEN.has(entry.state) && requestedItems.has(entry.item) && entry.item !== boundItem);
    const boundUnderReview = reviews.find((entry) => entry.item === boundItem && (ITEM_REVIEW_OPEN.has(entry.state) || entry.state === 'accepted'));
    // Only this task's own rounds' submission counts for it (see the final
    // judgement); anyone else's is replaced by this task's own.
    const ownSubmission = boundUnderReview && (await taskRevisionLineage(root, queue, task).catch(() => [task.id])).includes(boundUnderReview.submittedByTaskId);
    const rejected = reviews.filter((entry) => entry.state === 'rejected');
    // The submission-only instruction is for the closeout run itself: the
    // queued task still carries the run that omitted the submission, and no
    // person has asked for more since (an amendment or a requeue after the
    // closeout was queued). Later runs of the task get the ordinary plan.
    const recovery = task.itemSubmissionRecovery;
    // The runner's own requeues (recovery of an interrupted run, a retry after
    // a usage limit) are not a person asking for more: the closeout goes on.
    const runnerRequeue = Boolean(task.requeuedAt) && (task.requeuedAt === task.orphanRecoveredAt || task.requeuedAt === task.runtimeBlockedRetriedAt);
    // A record from before closedAt was kept: the closeout ran when the run
    // path moved on for any reason but the runner's own retry.
    const interruptedRetry = Boolean(task.runtimeInterruptedAt) && task.runtimeInterruptedAt === task.finishedAt;
    const legacyClosed = !recovery?.closedAt && Boolean(task.runPath) && task.runPath !== recovery?.sourceRun && !interruptedRetry && !runnerRequeue;
    const closeoutOnly = Boolean(recovery?.attempts === 1 && !recovery.closedAt && !legacyClosed
      && !amendments.some((amendment) => String(amendment.requestedAt ?? '') > String(recovery.at ?? ''))
      && !(task.requeuedAt && !runnerRequeue && String(task.requeuedAt) > String(recovery.at ?? '')));
    // Gateway workers do not inherit the runner's LOOP_TASK_ID / LOOP_QUEUE_ID.
    const boundSubmit = task.backlogItemId && task.id && queue
      ? workerCli(root).quote(task.backlogItemId) + ' --queue ' + workerCli(root).quote(queue) + ' --task-id ' + workerCli(root).quote(task.id) : '<id>';
    const itemInstructions = [
      ...(task.backlogItemId ? [`Use the exact --queue and --task-id of this producer on project-item-submit, including --replace. Check the recorded submittedBy and review task against this task. A bare CLI submission is not yours. Before checkpointing, verify files_changed against this run and its configured progress.paths; previous runs' unchanged artifacts belong in verification, not files_changed. Keep failures visible in blockers/risks; unresolved required failures block completion. Use only successful evidence in verification.`] : []),
      ...(closeoutOnly ? [`ONE-SHOT SUBMISSION CLOSEOUT ONLY for ${projectId}/${task.backlogItemId}: the previous run passed its effective checkpoints but omitted independent submission. Do not add product code, replay passed suites, or fabricate an approval. Read the retained checkpoint/logs, select existing attributable evidence, run project-item-submit --project ${projectId} --item ${task.backlogItemId} --queue ${queue} --task-id ${task.id} --evidence <actual files> --summary <clause coverage>, verify that it created a pending review task, then write this run's new checkpoint with the receipt. Never rewrite already submitted evidence. If a real evidence/authority blocker exists, stop honestly; this automatic closeout is allowed once and does not reset retries.`] : []),
      ...(task.backlogItemId ? [`This task is bound only to ${projectId}/${task.backlogItemId}. Complete and submit exactly that item. The parent project's in_progress status is not unfinished work in this task: use project_completion null, next_action "complete" after submission, and keep unrelated future project gates in risks, not this item's deferred_gates. Actual item authorization blockers remain blockers. Never mark the parent project accepted.`] : []),
      `When the evidence for a project item is complete, submit it for independent review instead of marking it accepted: ${workerCli(root).cmd} project-item-submit ${workerCli(root).root} --project ${projectId} --item ${boundSubmit} --evidence <file,file> --summary "<what the evidence shows>". Never set an item accepted or remove it from unmet yourself.`,
      ...(boundUnderReview && ownSubmission ? [`This task's item ${boundItem} is already submitted (${boundUnderReview.state}). If this round changes its work or evidence, submit it again with --replace (the earlier submission is withdrawn); otherwise do not submit it again.`] : []),
      ...(boundUnderReview && !ownSubmission ? [`This task's item ${boundItem} has an earlier submission (${boundUnderReview.state}) that this task did not make. If this task already produced the deliverables in a prior checkpoint, verify them read-only and reuse unchanged evidence if sufficient; otherwise finish the work. Then submit it with --replace, so that the review covers this task's evidence.`] : []),
      ...(underReview.length ? [`Items under review, not development work: ${underReview.map((entry) => `${entry.item} (${entry.state})`).join(', ')}.`] : []),
      ...requestedUnderReview.map((entry) => `Item ${entry.item} is under review (${entry.state}), but this task's request changes it: do the requested work, then submit it again with --replace (the earlier submission is withdrawn).`),
      ...rejected.map((entry) => `Item ${entry.item} was rejected: ${entry.decision?.reason ?? entry.recommendation?.reason ?? 'no reason recorded'}. Fix exactly that, then submit it again.`),
      ...reviews.filter((entry) => entry.state === 'evidence_changed').map((entry) => `Item ${entry.item}: its evidence changed after it was submitted; check it and submit again with --replace.`),
      ...reviews.filter((entry) => entry.state === 'resubmit_required').map((entry) => `Item ${entry.item}: the review accepted it, but it could not be applied (${entry.refusal ?? 'it changed since the submission'}); bring the evidence up to date and submit again with --replace.`)
    ];
    plan = {
      ...plan,
      supplemental_instructions: [...(Array.isArray(plan.supplemental_instructions) ? plan.supplemental_instructions : []), ...itemInstructions],
      project_items: { under_review: underReview, rejected }
    };
  }
  await writeJson(file, plan);
  return {
    plan,
    file: path.relative(root, file),
    checkpointsDir: path.relative(root, checkpointsDir),
    reviewsDir: path.relative(root, reviewsDir)
  };
}

// This task and the tasks it revises (each revision gets a new id).
export async function taskRevisionLineage(root, queue, task) {
  const ids = [task.id];
  let parent = task.revisionOf ?? null;
  while (parent && !ids.includes(parent) && ids.length < 50) {
    ids.push(parent);
    let found = null;
    for (const subdir of RELAY_TASK_SUBDIRS) {
      found = await readJson(path.join(queueSubdirFor(root, queue, subdir), `${safeTaskId(parent)}.json`)).catch(() => null);
      if (found) break;
    }
    parent = found?.revisionOf ?? null;
  }
  return ids;
}
