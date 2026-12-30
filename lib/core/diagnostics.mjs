// Doctor, workflow metrics and repair advice.
import { readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { listSteps } from '../execution-ledger.mjs';
import { readAndVerifyEvidence } from '../production-evidence.mjs';
import {
  configFilesFromArgs, exists, listJson, loadSpec, loadState, normalizeLoopId, PACKAGE_ROOT, readJson,
  recentRuns
} from './base.mjs';
import { queueDirFor } from './queue-files.mjs';
import { loadQueueConfig, mergeQueueOptions, parseScheduleDurationMs, queueConfigFiles } from './config.mjs';
import { projectSpecs } from './project-store.mjs';
import { gateBacklog, gateInvalidity } from './gate-store.mjs';
import {
  failureSummary, isFailureRun, queueSchedulerStatePath, queueStatus, readQueueSchedulerState,
  summarizeLoopRuns
} from './queue-status.mjs';
import { projectRelayAdvice } from './relay.mjs';
import { codeWorktreeCleanupPlan } from './code-cleanup.mjs';

export function loopRepairPlan(run) {
  const findings = (run?.checks ?? []).filter((check) => !check.ok).map((check) => {
    if (check.type === 'json-value') {
      return {
        checkId: check.id,
        kind: check.drift?.kind ?? 'configuration_drift',
        file: check.file,
        pointer: check.pointer,
        expected: check.expected,
        actual: check.actual,
        confidence: check.drift?.readError ? 'high' : 'medium',
        requiresHumanReview: true,
        suggestedNext: check.drift?.reviewHint
      };
    }
    return {
      checkId: check.id,
      kind: check.type === 'files' ? 'missing_files' : 'command_failure',
      requiresHumanReview: true,
      suggestedNext: 'Inspect the failed check evidence and update the system or check only after confirming the intended state.'
    };
  });
  return {
    version: 1,
    mode: 'loop_repair_plan',
    generatedAt: new Date().toISOString(),
    loopId: run?.loopId ?? null,
    sourceRun: run?.runPath ?? null,
    sourceOutcome: run?.outcome ?? null,
    status: findings.length === 0 ? 'no_repairs_needed' : 'review_required',
    readOnly: true,
    autoApply: false,
    findings
  };
}

export async function doctorReport(root, options = {}) {
  const checks = [];
  const add = (id, level, ok, detail = null) => checks.push({ id, level, ok, detail });
  add('root-exists', 'fail', await exists(root), root);
  const configsDir = path.join(root, 'configs', 'loops');
  add('configs-dir', 'warn', await exists(configsDir), path.relative(root, configsDir));
  const runtimeDir = path.join(root, 'runtime', 'loops');
  add('runtime-dir', 'warn', await exists(runtimeDir), path.relative(root, runtimeDir));
  const gateSpecs = new Map((await projectSpecs(root)).map((spec) => [spec.project, spec]));
  const gateQueues = [...new Set([...gateSpecs.values()].flatMap((spec) => (spec.queues ?? []).map((item) => item.queue)))];
  for (const queue of gateQueues) {
    const gatesDir = path.join(queueDirFor(root, queue), 'human-input', 'gates');
    for (const file of await listJson(gatesDir)) {
      const gate = await readJson(path.join(gatesDir, file));
      if (gate.status !== 'waiting_for_human') continue;
      const invalid = !gate.project_id || !gate.contract_hash || !Array.isArray(gate.requirement_ids)
        ? { code: 'missing_structured_project_context' }
        : gateInvalidity(gate, gateSpecs.get(gate.project_id), await gateBacklog(root, gateSpecs.get(gate.project_id)));
      add(`human-gate:${gate.gate_id}`, 'fail', !invalid, invalid ?? {
        project_id: gate.project_id,
        contract_version: gate.contract_version,
        milestone_id: gate.milestone_id,
        requirement_ids: gate.requirement_ids
      });
    }
  }
  try {
    const steps = await listSteps(root);
    const invalid = steps.filter((step) => step.version !== 2 || !step.step_id || !step.input_fingerprint || !['llm', 'tool', 'effect'].includes(step.kind));
    const reconciliation = steps.filter((step) => step.status === 'unknown' || step.reconciliation?.required);
    add('execution-ledger', 'fail', invalid.length === 0, { schema_version: 2, steps: steps.length, invalid: invalid.map((step) => step.step_id), reconciliation_required: reconciliation.map((step) => step.step_id) });
    if (reconciliation.length) add('execution-ledger:reconciliation', 'warn', false, `${reconciliation.length} step(s) require evidence-backed reconciliation`);
  } catch (error) {
    add('execution-ledger', 'fail', false, error instanceof Error ? error.message : String(error));
  }
  const evidenceFile = path.join(root, '.production-evidence', 'evidence.json');
  if (await exists(evidenceFile)) {
    try { const evidence = await readAndVerifyEvidence(evidenceFile); add('production-evidence', 'fail', evidence.verification.valid && evidence.report.passed, { schema_version: evidence.report.schema_version, integrity: evidence.verification.valid, passed: evidence.report.passed, digest: evidence.report.integrity?.digest }); }
    catch (error) { add('production-evidence', 'fail', false, error instanceof Error ? error.message : String(error)); }
  } else add('production-evidence', 'warn', false, '.production-evidence/evidence.json not generated');

  const loopConfigs = await configFilesFromArgs(root, []);
  add('loop-configs-found', 'warn', loopConfigs.length > 0, `${loopConfigs.length} loop config(s)`);
  for (const file of loopConfigs) {
    try {
      const { spec } = await loadSpec(root, file);
      const state = await loadState(root, spec);
      const latest = await latestMatchingRun(root, spec.id, (run) => run.loopId === spec.id);
      add(`loop:${spec.id}`, 'fail', state.version === 1 && state.loopId === spec.id, {
        config: file,
        level: spec.level,
        mode: spec.mode,
        checks: spec.checks.length,
        latestRun: latest?.file ?? null,
        latestOutcome: latest?.run?.outcome ?? null,
        consecutiveFailures: state.consecutiveFailures ?? 0,
        paused: Boolean(state.paused)
      });
      if (latest?.run && isFailureRun(latest.run)) {
        add(`loop:${spec.id}:latest`, 'warn', false, failureSummary(latest.file, latest.run));
      }
    } catch (err) {
      add(`loop-config:${file}`, 'fail', false, err instanceof Error ? err.message : String(err));
    }
  }

  const queueConfigs = await queueConfigFiles(root);
  add('queue-configs-found', 'warn', queueConfigs.length > 0, `${queueConfigs.length} queue config(s)`);
  for (const file of queueConfigs) {
    try {
      const config = await loadQueueConfig(root, file);
      const optionsForQueue = mergeQueueOptions(config, {});
      const status = await queueStatus(root, optionsForQueue.queue);
      add(`queue:${optionsForQueue.queue}`, 'fail', true, {
        config: file,
        dispatcher: optionsForQueue.dispatcher ?? null,
        preflightConfig: optionsForQueue.preflightConfig ?? null,
        status
      });
      if (config.scheduler?.required === true && status.queued > 0) {
        const schedulerState = await readQueueSchedulerState(root, optionsForQueue.queue);
        const heartbeatMaxAgeMs = parseScheduleDurationMs(
          config.scheduler.heartbeatMaxAge ?? '5m',
          'scheduler.heartbeatMaxAge'
        );
        const generatedAtMs = Date.parse(schedulerState?.generatedAt ?? '');
        const ageMs = Number.isFinite(generatedAtMs) ? Math.max(0, Date.now() - generatedAtMs) : null;
        const healthy = ageMs !== null && ageMs <= heartbeatMaxAgeMs;
        add(`queue:${optionsForQueue.queue}:scheduler-heartbeat`, 'fail', healthy, {
          code: healthy ? 'scheduler_healthy' : 'scheduler_missing',
          queued: status.queued,
          state: path.relative(root, queueSchedulerStatePath(root, optionsForQueue.queue)),
          generatedAt: schedulerState?.generatedAt ?? null,
          ageMs,
          heartbeatMaxAgeMs
        });
      }
      if (status.locked) add(`queue:${optionsForQueue.queue}:lock`, 'warn', false, status.lockExpiresAt);
      if (status.active > 0) add(`queue:${optionsForQueue.queue}:active`, 'warn', false, `${status.active} active task(s)`);
      if (status.failed > 0) add(`queue:${optionsForQueue.queue}:failed`, 'warn', false, `${status.failed} failed task(s)`);
      if (optionsForQueue.worktree?.enabled) {
        const cleanup = await codeWorktreeCleanupPlan(root, optionsForQueue.queue, {
          config: optionsForQueue,
          limit: options.limit ?? 10
        });
        if (cleanup.missingWorktrees.length > 0) {
          add(`queue:${optionsForQueue.queue}:worktree-missing`, 'warn', false, cleanup.missingWorktrees);
        }
        if (cleanup.orphanWorktrees.length > 0) {
          add(`queue:${optionsForQueue.queue}:worktree-orphans`, 'warn', false, cleanup.orphanWorktrees);
        }
        if (cleanup.unexportedDirty.length > 0) {
          add(`queue:${optionsForQueue.queue}:worktree-unexported`, 'warn', false, cleanup.unexportedDirty);
        }
        if (cleanup.rejectedPatches.length > 0) {
          add(`queue:${optionsForQueue.queue}:patch-rejected`, 'warn', false, cleanup.rejectedPatches);
        }
      }
    } catch (err) {
      add(`queue-config:${file}`, 'fail', false, err instanceof Error ? err.message : String(err));
    }
  }

  // Projects not advancing item by item (a warning: the project still runs).
  try {
    for (const entry of await projectRelayAdvice(root)) add(`project:${entry.project}:${entry.code}`, 'warn', false, entry);
  } catch (err) {
    add('project-relay-advice', 'warn', false, err instanceof Error ? err.message : String(err));
  }

  const summaries = await summarizeLoopRuns(root, { limit: options.limit ?? 10 });
  return {
    version: 1,
    root,
    generatedAt: new Date().toISOString(),
    ok: checks.every((check) => check.ok || check.level === 'warn'),
    failCount: checks.filter((check) => !check.ok && check.level === 'fail').length,
    warnCount: checks.filter((check) => !check.ok && check.level === 'warn').length,
    checks,
    summaries
  };
}

async function latestMatchingRun(root, id, predicate) {
  const entries = await recentRuns(root, id, { limit: 50 });
  for (const entry of entries.slice().reverse()) {
    if (entry.run && predicate(entry.run)) return entry;
  }
  return null;
}

export async function packageFileSizeSummary() {
  const files = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        const s = await stat(full);
        files.push({ file: path.relative(PACKAGE_ROOT, full), bytes: s.size });
      }
    }
  }
  await walk(PACKAGE_ROOT);
  return files.sort((a, b) => a.file.localeCompare(b.file));
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function countBy(items, fn) {
  const counts = {};
  for (const item of items) {
    const key = fn(item) ?? 'unknown';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function metricsRecommendation(metrics) {
  const recommendations = [];
  const failureRate = metrics.inspected_runs > 0 ? metrics.failed_runs / metrics.inspected_runs : 0;
  if (failureRate >= 0.25) {
    recommendations.push('Failure rate is high; inspect common failure signatures and add preflight or acceptance checks before dispatch.');
  }
  if ((metrics.final_judgement_counts.needs_revision ?? 0) > 0) {
    recommendations.push('Revision demand is present; consider stronger task-specific rubrics or multi-critic acceptance before final judgement.');
  }
  if ((metrics.final_judgement_counts.blocked ?? 0) > 0 || metrics.human_gate.blocked_or_required > 0) {
    recommendations.push('Human gates or blockers are recurring; make blocker patterns explicit in retry.requiresHumanActionPatterns.');
  }
  if (metrics.duration_ms.p95 !== null && metrics.duration_ms.p95 > 10 * 60 * 1000) {
    recommendations.push('P95 duration is high; consider splitting the task, parallelizing independent checks, or narrowing verification commands.');
  }
  if (recommendations.length === 0) {
    recommendations.push('No obvious workflow optimization pressure found in the inspected window.');
  }
  return recommendations;
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function hasRetryHumanPatterns(config) {
  return Array.isArray(config.retry?.requiresHumanActionPatterns) && config.retry.requiresHumanActionPatterns.length > 0;
}

function hasConfiguredAcceptanceCritics(config) {
  return Array.isArray(config.acceptanceCritics) && config.acceptanceCritics.length > 0;
}

function stripQueueConfigRuntimeFields(config) {
  const copy = cloneJson(config) ?? {};
  delete copy.configPath;
  return copy;
}

function defaultHumanActionPatternsFromMetrics(metrics) {
  const signatures = metrics.common_failure_signatures.map((item) => item.signature).join('\n').toLowerCase();
  const patterns = [];
  if (/permission|authorize|approval|confirm|user restricted|install_failed_user_restricted/.test(signatures)) {
    patterns.push('permission denied', 'authorization required', 'INSTALL_FAILED_USER_RESTRICTED');
  }
  if (/credential|token|login|oauth|secret/.test(signatures)) {
    patterns.push('credential required', 'login required', 'token expired', 'oauth required');
  }
  if (/production|deploy|publish|external/.test(signatures)) {
    patterns.push('production change requires approval', 'external write requires confirmation');
  }
  if (patterns.length === 0) {
    patterns.push('requires human action', 'manual approval required', 'permission prompt');
  }
  return Array.from(new Set(patterns));
}

function buildWorkflowTuningActions(metrics, config) {
  const actions = [];
  const overlay = {};
  const failureRate = metrics.inspected_runs > 0 ? metrics.failed_runs / metrics.inspected_runs : 0;
  const revisionCount = metrics.final_judgement_counts.needs_revision ?? 0;
  const blockedCount = metrics.final_judgement_counts.blocked ?? 0;

  if (config.revisionPolicy === undefined) {
    overlay.revisionPolicy = {
      enabled: true,
      maxRevisionRounds: 3,
      sameFailureThreshold: 2,
      requireStrategyChange: true,
      strategyChangeFailureThreshold: 2
    };
    actions.push({
      id: 'add_revision_policy',
      priority: 'high',
      category: 'planning_loop',
      reason: 'Queue has no explicit revisionPolicy; repeated revision rounds need a stop rule.',
      recommendation: 'Add a conservative revisionPolicy with max rounds, same-failure threshold, and required strategy change.',
      config_overlay: { revisionPolicy: overlay.revisionPolicy },
      requires_human_review: true
    });
  }

  if ((blockedCount > 0 || metrics.human_gate.blocked_or_required > 0) && !hasRetryHumanPatterns(config)) {
    overlay.retry = {
      ...(cloneJson(config.retry) ?? {}),
      requiresHumanActionPatterns: defaultHumanActionPatternsFromMetrics(metrics)
    };
    actions.push({
      id: 'add_human_action_blocker_patterns',
      priority: 'high',
      category: 'safety_loop',
      reason: 'Recent runs reached blocked or human-review outcomes, but retry.requiresHumanActionPatterns is not explicit.',
      recommendation: 'Add blocker patterns so permission prompts and approval waits stop instead of retrying.',
      config_overlay: { retry: overlay.retry },
      requires_human_review: true
    });
  }

  if (failureRate >= 0.25) {
    actions.push({
      id: 'harden_preflight_or_acceptance',
      priority: 'medium',
      category: 'quality_loop',
      reason: `Failure rate is ${Math.round(failureRate * 100)}% in the inspected window.`,
      recommendation: 'Inspect common failure signatures and add task-specific preflight checks or acceptance rubric items before dispatch.',
      evidence: metrics.common_failure_signatures.slice(0, 5),
      requires_human_review: true
    });
  }

  if (revisionCount > 0) {
    if (!hasConfiguredAcceptanceCritics(config)) {
      overlay.acceptanceCritics = [
        {
          id: 'artifact_traceability',
          focus: 'Tasks that need revision must leave enough evidence for review, replay, and handoff.',
          requiredEvidence: ['summary', 'verification', 'files_changed'],
          failureStatus: 'revise'
        }
      ];
    }
    actions.push({
      id: 'strengthen_critics_for_revision_pressure',
      priority: 'medium',
      category: 'quality_loop',
      reason: `${revisionCount} recent final judgement(s) requested revision.`,
      recommendation: 'Add domain-specific rubric language or model/tool-backed critics for tasks that pass generic checks but miss intent.',
      config_overlay: overlay.acceptanceCritics ? { acceptanceCritics: overlay.acceptanceCritics } : undefined,
      requires_human_review: true
    });
  }

  if (metrics.duration_ms.p95 !== null && metrics.duration_ms.p95 > 10 * 60 * 1000) {
    actions.push({
      id: 'reduce_or_parallelize_slow_steps',
      priority: 'medium',
      category: 'system_optimization_loop',
      reason: `P95 run duration is ${metrics.duration_ms.p95}ms.`,
      recommendation: 'Split broad tasks, parallelize independent verification commands, or narrow slow checks into targeted acceptance gates.',
      requires_human_review: true
    });
  }

  if (actions.length === 0) {
    actions.push({
      id: 'keep_current_workflow',
      priority: 'low',
      category: 'system_optimization_loop',
      reason: 'No strong optimization pressure was found in the inspected window.',
      recommendation: 'Keep the current queue configuration and rerun metrics after more tasks complete.',
      requires_human_review: false
    });
  }

  return { actions, overlay };
}

export async function workflowMetrics(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const limit = options.limit ?? 100;
  const entries = (await recentRuns(root, normalized, { limit }))
    .filter((entry) => entry.run?.queue === normalized || entry.run?.loopId === normalized);
  const runs = entries.map((entry) => entry.run);
  const durations = runs
    .map((run) => Number.isFinite(run.durationMs)
      ? run.durationMs
      : Date.parse(run.finishedAt ?? '') - Date.parse(run.startedAt ?? ''))
    .filter((value) => Number.isFinite(value) && value >= 0);
  const failedRuns = runs.filter((run) => isFailureRun(run));
  const finalJudgements = runs.map((run) => run.finalJudgement?.outcome).filter(Boolean);
  const revisionRequests = runs.filter((run) => run.revisionRequest).length;
  const verificationCommands = runs.flatMap((run) => run.verification ?? []);
  const verificationFailures = verificationCommands.filter((item) => item.result?.exitCode !== 0).length;
  const progressPhaseCounts = {};
  for (const run of runs) {
    for (const event of run.progress ?? []) {
      progressPhaseCounts[event.phase] = (progressPhaseCounts[event.phase] ?? 0) + 1;
    }
  }
  const metrics = {
    version: 1,
    queue: normalized,
    generatedAt: new Date().toISOString(),
    inspected_runs: runs.length,
    failed_runs: failedRuns.length,
    status_counts: countBy(runs, (run) => run.status ?? run.outcome),
    final_judgement_counts: countBy(finalJudgements, (item) => item),
    duration_ms: {
      average: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
      p50: percentile(durations, 50),
      p95: percentile(durations, 95),
      max: durations.length ? Math.max(...durations) : null
    },
    verification: {
      commands: verificationCommands.length,
      failures: verificationFailures
    },
    revision: {
      requests: revisionRequests,
      runs_with_revision_round: runs.filter((run) => Number.isInteger(run.revisionRound) && run.revisionRound > 0).length
    },
    human_gate: {
      required: runs.filter((run) => run.finalJudgement?.requiresHumanGate === true || run.taskContract?.requiresHumanGate === true).length,
      blocked_or_required: runs.filter((run) => ['ready_for_human_review', 'blocked'].includes(run.finalJudgement?.outcome)).length
    },
    common_failure_signatures: Object.entries(countBy(failedRuns, (run) => run.failureSignature ?? run.dispatchFailureClassification?.reason ?? run.finalJudgement?.reasons?.[0] ?? run.status ?? run.outcome))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([signature, count]) => ({ signature, count })),
    progress_phase_counts: progressPhaseCounts,
    recommendations: []
  };
  metrics.recommendations = metricsRecommendation(metrics);
  return metrics;
}

export async function workflowTuningPlan(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const loadedConfig = options.config ? cloneJson(options.config) : {};
  const config = stripQueueConfigRuntimeFields(loadedConfig);
  const metrics = await workflowMetrics(root, normalized, { limit: options.limit ?? 100 });
  const { actions, overlay } = buildWorkflowTuningActions(metrics, config);
  const proposedConfig = {
    ...cloneJson(config),
    ...overlay
  };
  if (overlay.retry && config.retry) {
    proposedConfig.retry = {
      ...cloneJson(config.retry),
      ...overlay.retry
    };
  }
  return {
    version: 1,
    queue: normalized,
    generatedAt: new Date().toISOString(),
    mode: 'read_only_plan',
    config_path: loadedConfig.configPath ?? null,
    inspected_runs: metrics.inspected_runs,
    metrics,
    actions,
    config_overlay: overlay,
    proposed_config: proposedConfig,
    apply_instructions: [
      'Review this plan and the cited run artifacts before editing queue configuration.',
      'Apply only the config_overlay fields that match the operator decision.',
      'Run loop-engineering doctor and workflow-metrics again after changing configuration.'
    ]
  };
}
