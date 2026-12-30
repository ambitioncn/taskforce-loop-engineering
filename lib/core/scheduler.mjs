// When a queue runs next.
import { createHash } from 'node:crypto';
import { rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { withFileMutex } from '../file-mutex.mjs';
import {
  canonicalJson, clamp, exists, listJson, normalizeLanguage, normalizeLoopId, readJson, runCommand,
  safeRelativePath, shellQuote, writeJson
} from './base.mjs';
import {
  ensureQueueDirs, findTaskFile, lastTaskTransition, orderedInboxEntries, queueDirFor, queueSubdirFor,
  taskRuntimeDirFor
} from './queue-files.mjs';
import { acquireQueueLock, releaseQueueLock } from './queue-lock.mjs';
import { normalizeProgressReportPolicy, normalizeSchedulerPolicy } from './config.mjs';
import {
  itemFileName, itemTier, listChangeRecords, normalizeProjectId, projectAcceptanceRecord,
  projectRuntimeDirFor, projectSpecs, readItemReview, recordedPath, RELAY_TASK_SUBDIRS
} from './project-store.mjs';
import { withGateLock } from './gate-store.mjs';
import { queueSchedulerStatePath, queueStatus, readProviderHold, readQueueSchedulerState } from './queue-status.mjs';
import { runtimeRetryIndexPath, updateRuntimeRetryIndex } from './queue-ops.mjs';
import { projectItemContext } from './project.mjs';
import { applyConfirmedProjectChanges, RELAY_COMPLETE_STATUSES, relayTaskSnapshot } from './project-change.mjs';
import { projectRelayReconcile, projectRelayResume } from './relay.mjs';
import { progressSummaryIntervalMs } from './progress.mjs';
import { runQueueOnce } from './runner.mjs';

// Applies confirmed changes of the projects on this queue (scheduler tick).
async function applyConfirmedChangesForQueue(root, queue) {
  const out = [];
  for (const spec of await projectSpecs(root)) {
    if (!spec.queues?.some((entry) => entry?.queue === queue)) continue;
    let project;
    try { project = normalizeProjectId(spec.project); } catch { continue; }
    if (!(await listChangeRecords(root, project)).some((record) => ['confirmed', 'applying'].includes(record.status))) continue;
    out.push({ project, ...(await applyConfirmedProjectChanges(root, project).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }))) });
  }
  return out;
}

function queueProgressStatePath(root, queue) {
  return path.join(queueDirFor(root, queue), 'progress', 'latest.json');
}

async function readQueueProgressState(root, queue) {
  try {
    return await readJson(queueProgressStatePath(root, queue));
  } catch {
    return null;
  }
}

function runDurationMs(run) {
  if (!run) return null;
  if (Number.isFinite(run.durationMs) && run.durationMs >= 0) return run.durationMs;
  const duration = Date.parse(run.finishedAt ?? '') - Date.parse(run.startedAt ?? '');
  return Number.isFinite(duration) && duration >= 0 ? duration : null;
}

function queueSchedulerOutcomeGroup(status) {
  if (status === 'completed') return 'success';
  if (status === 'empty') return 'idle';
  if (status === 'locked') return 'locked';
  if (['needs_human_input', 'ready_for_human_review', 'blocked', 'blocked_preflight'].includes(status)) return 'human_gate';
  if (['needs_revision', 'failed', 'verify_failed', 'worktree_failed', 'runtime_error', 'runtime_blocked', 'orphan_recovery_exhausted', 'progress_unobservable'].includes(status)) return 'failure';
  return 'unknown';
}

function updateSchedulerCounters(previous, group) {
  const counters = previous?.counters ?? {};
  return {
    consecutiveSuccesses: group === 'success' || group === 'continuation' ? (counters.consecutiveSuccesses ?? 0) + 1 : 0,
    consecutiveFailures: group === 'failure' ? (counters.consecutiveFailures ?? 0) + 1 : 0,
    consecutiveIdle: group === 'idle' ? (counters.consecutiveIdle ?? 0) + 1 : 0,
    consecutiveHumanGates: group === 'human_gate' ? (counters.consecutiveHumanGates ?? 0) + 1 : 0,
    consecutiveLocked: group === 'locked' ? (counters.consecutiveLocked ?? 0) + 1 : 0
  };
}

function applyJitter(intervalMs, jitterMs) {
  if (!jitterMs) return intervalMs;
  const offset = Math.round((Math.random() * 2 - 1) * jitterMs);
  return intervalMs + offset;
}

function computeQueueSchedulerInterval(previous, policy, observed) {
  const previousInterval = Number.isFinite(previous?.currentIntervalMs)
    ? previous.currentIntervalMs
    : policy.initialIntervalMs;
  const group = observed.continuation ? 'continuation' : queueSchedulerOutcomeGroup(observed.status);
  let next = previousInterval;
  const reasons = [];

  // A task that just made accepted progress (a project milestone, or a
  // validated context handoff) is waiting to continue. Run it again as soon
  // as the minimum interval after this run ends: the long-run headroom below
  // would otherwise idle for a quarter of every long turn, and the queue lock
  // already prevents overlap.
  if (group === 'continuation') {
    return {
      intervalMs: clamp(policy.minIntervalMs, policy.minIntervalMs, policy.maxIntervalMs),
      group,
      reasons: ['continuation_after_progress'],
      fromRunEnd: true
    };
  }

  // More work is queued and nothing went wrong: take it as soon as the
  // minimum interval after this run ends (it would otherwise wait half the
  // previous interval, per task).
  if (group === 'success' && observed.statusAfter.queued > 0 && !observed.statusAfter.locked) {
    return {
      intervalMs: clamp(policy.minIntervalMs, policy.minIntervalMs, policy.maxIntervalMs),
      group,
      reasons: ['queued_work_after_success'],
      fromRunEnd: true
    };
  }
  // A failed task or one waiting for a person leaves the queue (failed/,
  // waiting/): other queued work does not wait out its backoff. A second
  // failure (or human gate) in a row still backs off: something may be
  // broken for every task, such as an expired credential.
  const priorFailures = previous?.counters?.consecutiveFailures ?? 0;
  if (observed.statusAfter.queued > 0 && !observed.statusAfter.locked && observed.statusAfter.active === 0
    && ((group === 'human_gate' && (previous?.counters?.consecutiveHumanGates ?? 0) === 0) || (group === 'failure' && priorFailures === 0))) {
    return {
      intervalMs: clamp(policy.minIntervalMs, policy.minIntervalMs, policy.maxIntervalMs),
      group,
      reasons: [group === 'failure' ? 'queued_work_after_first_failure' : 'queued_work_after_human_gate'],
      fromRunEnd: true
    };
  }

  if (group === 'success' && observed.statusAfter.queued > 0) {
    next = previousInterval * policy.speedupFactor;
    reasons.push('queued_work_after_success_speedup');
  } else if (group === 'idle') {
    next = previousInterval * policy.idleBackoffFactor;
    reasons.push('empty_queue_idle_backoff');
  } else if (group === 'human_gate') {
    next = previousInterval * policy.humanGateBackoffFactor;
    reasons.push('human_gate_backoff');
  } else if (group === 'failure') {
    next = previousInterval * policy.backoffFactor;
    reasons.push('failure_backoff');
  } else if (group === 'locked') {
    next = Math.max(previousInterval, policy.minIntervalMs);
    reasons.push('queue_locked_hold_interval');
  } else if (observed.statusAfter.queued > 0) {
    next = Math.min(previousInterval, policy.initialIntervalMs);
    reasons.push('queued_work_keep_warm');
  } else {
    next = previousInterval;
    reasons.push('steady_interval');
  }

  if (observed.statusAfter.active > 0 || observed.statusAfter.locked) {
    next = Math.max(next, policy.initialIntervalMs);
    reasons.push('active_or_locked_queue_guard');
  }

  if (observed.durationMs !== null) {
    const durationFloor = observed.durationMs * policy.longRunHeadroomFactor;
    if (durationFloor > next) {
      next = durationFloor;
      reasons.push('long_run_headroom');
    }
  }

  const bounded = clamp(applyJitter(next, policy.jitterMs), policy.minIntervalMs, policy.maxIntervalMs);
  return {
    intervalMs: bounded,
    group,
    reasons
  };
}

function summarizeQueueCounts(status, language = 'en') {
  return language === 'zh'
    ? `排队=${status.queued}，执行中=${status.active}，失败=${status.failed}，完成=${status.done}`
    : `queued=${status.queued}, active=${status.active}, failed=${status.failed}, done=${status.done}`;
}

function buildQueueProgressMessage(report) {
  const language = normalizeLanguage(report.language);
  const lines = [];
  const run = report.observed.runPath ? ` run=${report.observed.runPath}` : '';
  const task = report.observed.taskId ? ` task=${report.observed.taskId}` : '';
  if (language === 'zh') {
    lines.push(`Loop 进度：${report.queue} ${report.status}${task}${run}`);
    lines.push(`结果：${report.outcomeGroup}；下次运行 ${report.nextRunAt}；间隔 ${report.currentIntervalMs}ms`);
    lines.push(`之前：${summarizeQueueCounts(report.statusBefore, language)}`);
    lines.push(`之后：${summarizeQueueCounts(report.statusAfter, language)}`);
    if (report.reasonSummary) lines.push(`原因：${report.reasonSummary}`);
    if (report.attention.length > 0) lines.push(`需要关注：${report.attention.join(', ')}`);
  } else {
    lines.push(`Loop progress: ${report.queue} ${report.status}${task}${run}`);
    lines.push(`Outcome: ${report.outcomeGroup}; next run ${report.nextRunAt}; interval ${report.currentIntervalMs}ms`);
    lines.push(`Before: ${summarizeQueueCounts(report.statusBefore)}`);
    lines.push(`After: ${summarizeQueueCounts(report.statusAfter)}`);
    if (report.reasonSummary) lines.push(`Reason: ${report.reasonSummary}`);
    if (report.attention.length > 0) lines.push(`Needs attention: ${report.attention.join(', ')}`);
  }
  return lines.join('\n');
}

function decideQueueProgressNotification(previousProgress, policy, observed, schedulerDecision, nowMs) {
  const lastReportedAtMs = Date.parse(previousProgress?.lastReportedAt ?? '');
  const elapsedMs = Number.isFinite(lastReportedAtMs) ? nowMs - lastReportedAtMs : Number.POSITIVE_INFINITY;
  const attention = [];
  const reasons = [];
  const statusChanged = previousProgress?.lastStatus && previousProgress.lastStatus !== observed.status;

  if (schedulerDecision.group === 'failure') attention.push('failure');
  if (schedulerDecision.group === 'human_gate') attention.push('human_gate');
  if (observed.statusAfter.failed > (observed.statusBefore.failed ?? 0)) attention.push('failed_count_increased');
  if (observed.statusAfter.queued === 0 && observed.statusBefore.queued > 0 && observed.statusAfter.active === 0) attention.push('queue_drained');

  if (!policy.enabled) reasons.push('progress_report_disabled');
  if (!observed.executed && !policy.notifyWhenNotDue) reasons.push('not_executed');
  if (schedulerDecision.group === 'failure' && policy.notifyOnFailure) reasons.push('failure_immediate');
  if (schedulerDecision.group === 'human_gate' && policy.notifyOnHumanGate) reasons.push('human_gate_immediate');
  if (statusChanged && policy.notifyOnStatusChange) reasons.push('status_changed');
  if (observed.statusAfter.queued === 0 && observed.statusBefore.queued > 0 && policy.notifyOnCompletion) reasons.push('queue_drained');
  if (elapsedMs >= policy.minIntervalMs && observed.executed) reasons.push('periodic_interval_elapsed');
  if (schedulerDecision.group === 'idle' && elapsedMs >= policy.idleIntervalMs && policy.notifyWhenNotDue) reasons.push('idle_interval_elapsed');

  const shouldNotify = policy.enabled && reasons.some((reason) => !['progress_report_disabled', 'not_executed'].includes(reason));
  return {
    shouldNotify,
    reasons,
    attention,
    elapsedMs: Number.isFinite(elapsedMs) ? elapsedMs : null
  };
}

function relayMaintenanceStatePath(root, queue) {
  return path.join(queueDirFor(root, queue), 'scheduler', 'relay-maintenance.json');
}

// Cheap change detector for relay maintenance: task file names per state
// directory (a task changing state is a rename), each project spec, and the
// size and mtime of its backlog and acceptance files. In-place task edits are
// intentionally left to the periodic full pass.
async function relayMaintenanceFingerprint(root, queue, specs) {
  const hash = createHash('sha256');
  for (const subdir of RELAY_TASK_SUBDIRS) {
    hash.update(`${subdir}\0${(await listJson(queueSubdirFor(root, queue, subdir))).join('\0')}\n`);
  }
  for (const spec of specs) {
    hash.update(`${JSON.stringify(spec)}\n`);
    for (const configured of [spec.backlogSource, spec.authoritativeBacklog, spec.acceptanceLedger, spec.ledger, spec.terminalContract]) {
      if (typeof configured !== 'string') continue;
      let info = null;
      try { info = await stat(path.resolve(root, safeRelativePath(configured, 'project relay file'))); } catch {}
      hash.update(`${configured}\0${info ? `${info.mtimeMs}:${info.size}` : 'missing'}\n`);
    }
    // A review verdict (possibly recorded from another queue) can send an
    // item back for rework or let relay go on.
    const reviewsDir = path.join(projectRuntimeDirFor(root, spec.project), 'item-reviews');
    for (const file of await listJson(reviewsDir).catch(() => [])) {
      let info = null;
      try { info = await stat(path.join(reviewsDir, file)); } catch {}
      hash.update(`review\0${file}\0${info ? `${info.mtimeMs}:${info.size}` : 'missing'}\n`);
    }
  }
  return hash.digest('hex');
}

// Tasks stopped by runtime interruptions whose cooldown has passed go back to
// the inbox (see runtimeBlockedRetryAt), with their quick recoveries reset.
async function resumeRuntimeBlockedTasks(root, queue, nowMs = Date.now()) {
  const normalized = normalizeLoopId(queue);
  // Only the indexed tasks whose time has come are read (each is checked
  // again under the gate lock below).
  const index = await readJson(runtimeRetryIndexPath(root, normalized)).catch(() => null);
  const due = Object.entries(index?.tasks ?? {}).filter(([, at]) => Number.isFinite(Date.parse(at)) && Date.parse(at) <= nowMs).map(([taskId]) => taskId);
  if (!due.length) return Object.assign([], { failures: [] });
  const settledIds = [];
  const resumed = [];
  const resumeFailures = [];
  for (const taskId of due) {
    try {
      await withGateLock(root, normalized, async () => {
        const found = await findTaskFile(root, normalized, taskId, ['failed']);
        if (!found) { settledIds.push(taskId); return; }
        const task = await readJson(found.file);
        if ((task.status !== 'runtime_blocked' && !(task.runtimeBlockedResumePending && task.status === 'queued')) || !task.runtimeBlockedRetryAt) { settledIds.push(taskId); return; }
        if (Date.parse(task.runtimeBlockedRetryAt) > nowMs) return;
        // A person already decided (a decision file, or a revision task
        // queued for it): their decision stands, the retry does not run.
        const decided = await exists(path.join(taskRuntimeDirFor(root, normalized, task.id), 'human_review_decision.json'));
        let revised = false;
        for (const subdir of ['inbox', 'active', 'waiting']) {
          for (const file of await listJson(queueSubdirFor(root, normalized, subdir)).catch(() => [])) {
            if ((await readJson(path.join(queueSubdirFor(root, normalized, subdir), file)).catch(() => null))?.revisionOf === task.id) { revised = true; break; }
          }
          if (revised) break;
        }
        if (decided || revised) {
          const settled = { ...task, status: 'runtime_blocked', runtimeBlockedRetryCanceled: decided ? 'human_decision' : 'revision_queued' };
          delete settled.runtimeBlockedRetryAt; delete settled.runtimeBlockedResumePending;
          await writeJson(found.file, settled);
          settledIds.push(taskId);
          return;
        }
        const at = new Date(nowMs).toISOString();
        // A fresh start after the outage: the blocked run was judged.
        // A fresh worker session: an interrupted session is never retried.
        // Recorded in place first (still marked for resume, with its retry
        // time), then moved whole: a crash in between is finished by the next
        // tick, and a runner never claims a half-written task or a copy.
        const next = task.runtimeBlockedResumePending ? task : { ...task, status: 'queued', runtimeBlockedResumePending: true, runtimeRecoveryCount: 0, runtimeBlockedRetriedAt: at, requeuedAt: at, requeuedFrom: 'failed',
          runtimeSessionGeneration: Number(task.runtimeSessionGeneration ?? 0) + 1, sessionTickCount: 0 };
        if (!task.runtimeBlockedResumePending) await writeJson(found.file, next);
        await rename(found.file, path.join(queueSubdirFor(root, normalized, 'inbox'), path.basename(found.file)));
        resumed.push(taskId);
        settledIds.push(taskId);
      });
    } catch (error) { resumeFailures.push({ taskId, error: error instanceof Error ? error.message : String(error) }); }
  }
  if (settledIds.length) await updateRuntimeRetryIndex(root, normalized, (tasks) => { for (const id of settledIds) delete tasks[id]; }).catch(() => {});
  return Object.assign(resumed, { failures: resumeFailures });
}

// A manually run tick can accept progress and requeue without the scheduler
// observing its outcome. Recover its absolute continuation deadline from the
// native saved run, not from mutable heartbeat time or arbitrary task prose.
async function queuedContinuationDeadline(root, queue, policy) {
  const task = (await orderedInboxEntries(root, queue))[0]?.task;
  if (!task || task.status !== 'queued') return null;
  // The early wakeups below only shorten a wait; records they cannot
  // read (an item removed from the backlog, an edited config, a missing
  // judgement) leave the cadence as it was instead of stopping the queue.
  const reviewDeadline = await localItemReviewDeadline(root, queue, task, policy).catch(() => null);
  if (reviewDeadline) return reviewDeadline;
  const closeoutDeadline = await submissionCloseoutDeadline(root, queue, task, policy).catch(() => null);
  if (closeoutDeadline) return closeoutDeadline;
  const relayDeadline = await localRelayDeadline(root, queue, task, policy).catch(() => null);
  if (relayDeadline) return relayDeadline;
  if (!task.runPath) return null;
  return previousContinuationDeadline(root, queue, task, policy);
}

// A native review is safe read-only work, but must not inherit a prior
// human/idle backoff. Only the current auto-local submission's exact queued
// reviewer and original owner routing qualify. This grants no verdict/token.
async function localItemReviewDeadline(root, queue, task, policy) {
  const ref = task.itemReview;
  if (!ref || task.runPath || task.revisionOf) return null;
  const state = await readItemReview(root, normalizeProjectId(ref.project), ref.item);
  const submission = state.submissions.at(-1);
  if (state.state !== 'pending_review' || submission?.tier !== 'auto'
    || submission.sequence !== ref.sequence || submission.reviewTask?.taskId !== task.id
    || submission.reviewTask?.queue !== queue) return null;
  const { item } = await projectItemContext(root, ref.project, ref.item);
  if (itemTier(item) !== 'auto') return null;
  for (const key of ['channel', 'target', 'account']) {
    if (!task.source?.[key] || task.source[key] !== submission.ownerBinding?.[key]) return null;
  }
  const expectedRequest = recordedPath(path.relative(root, path.join(projectRuntimeDirFor(root, ref.project), 'item-reviews', 'requests', `${itemFileName(ref.item)}.${submission.sequence}.json`)));
  if (ref.request !== expectedRequest) return null;
  const at = Date.parse(task.enqueuedAt);
  return Number.isFinite(at) ? { taskId: task.id, nextRunAt: new Date(at + policy.minIntervalMs).toISOString() } : null;
}

async function submissionCloseoutDeadline(root, queue, task, policy) {
  if (task.itemSubmissionRecovery?.attempts === 1 && task.runPath === task.itemSubmissionRecovery.sourceRun) {
    const at = Date.parse(task.itemSubmissionRecovery.at);
    const judgement = await readJson(path.join(taskRuntimeDirFor(root, queue, task.id), 'final_judgement.json'));
    if (judgement.outcome === 'needs_revision' && judgement.requires_human_gate === false
      && canonicalJson(judgement.reasons) === canonicalJson([`Bound item ${task.backlogItemId} has no current independent review submission from this task.`])
      && Number.isFinite(at)) return { taskId: task.id, nextRunAt: new Date(at + policy.minIntervalMs).toISOString() };
  }
  return null;
}

async function localRelayDeadline(root, queue, task, policy) {
  // The next native local relay item also starts on the minimum interval,
  // not on an inherited idle deadline. Exact authoritative task text, flags,
  // dependencies and a live project are required; this only affects cadence.
  if (!task.revisionOf && !task.runPath && task.projectId && task.backlogItemId
    && task.source?.channel && task.source?.target && task.source?.account && task.source?.message_id) {
    const { spec, item, backlog } = await projectItemContext(root, task.projectId, task.backlogItemId);
    const expected = `[project-relay:${task.projectId}/${item.id}]\n${item.task}\nLocal-only project continuation: it authorizes no writes outside this workspace and does not satisfy project terminal acceptance.`;
    const byId = new Map((backlog.items ?? backlog.tasks ?? []).map((entry) => [String(entry.id), entry]));
    const dependencies = item.dependsOn ?? item.depends_on ?? [];
    const acceptance = await projectAcceptanceRecord(root, spec);
    const at = Date.parse(task.enqueuedAt);
    if (task.body === expected && task.title === item.title && itemTier(item) === 'auto' && item.autoRun === true
      && item.blocked !== true && item.requires_human_input !== true && ['ready', 'in_progress'].includes(item.status)
      && spec.queues?.some((entry) => entry.queue === queue && entry.autostart === true)
      && Array.isArray(dependencies) && dependencies.every((id) => RELAY_COMPLETE_STATUSES.has(byId.get(String(id))?.status))
      && ['in_progress', 'ongoing'].includes(acceptance?.record?.status) && acceptance.record.terminalState?.accepted !== true
      && acceptance.record.terminalAccepted !== true && Number.isFinite(at)) {
      return { taskId: task.id, nextRunAt: new Date(at + policy.minIntervalMs).toISOString() };
    }
  }
  return null;
}

async function previousContinuationDeadline(root, queue, task, policy) {
  const transition = lastTaskTransition(task);
  if (!((transition === 'project_continued' && task.projectContinuedAt === task.finishedAt)
    || (transition === 'recovered' && task.runtimeInterruptedAt === task.finishedAt))) return null;
  try {
    const rel = safeRelativePath(task.runPath, 'continuation run path');
    const prefix = path.relative(root, path.join(queueDirFor(root, queue), 'runs')) + path.sep;
    if (!rel.startsWith(prefix)) return null;
    const run = await readJson(path.join(root, rel));
    const finished = Date.parse(run.finishedAt);
    if (run.taskId !== task.id || run.finishedAt !== task.finishedAt || !Number.isFinite(finished)) return null;
    const progress = run.status === 'project_in_progress' && run.finalJudgement?.outcome === 'project_in_progress';
    const handoff = run.status === 'runtime_interrupted' && run.dispatchFailureClassification?.category === 'context_handoff' && run.contextBudget?.handoff;
    if (!progress && !handoff) return null;
    return { taskId: task.id, runPath: rel, nextRunAt: new Date(finished + policy.minIntervalMs).toISOString() };
  } catch { return null; } // Missing/invalid proof cannot accelerate work.
}

export async function queueSchedulerTick(root, options) {
  const queue = normalizeLoopId(options.queue);
  await ensureQueueDirs(root, queue);
  const schedulerConfig = {
    ...(options.scheduler ?? {}),
    ...(options.initialIntervalMs !== undefined ? { initialIntervalMs: options.initialIntervalMs } : {}),
    ...(options.minIntervalMs !== undefined ? { minIntervalMs: options.minIntervalMs } : {}),
    ...(options.maxIntervalMs !== undefined ? { maxIntervalMs: options.maxIntervalMs } : {}),
    ...(options.jitterMs !== undefined ? { jitterMs: options.jitterMs } : {})
  };
  const policy = normalizeSchedulerPolicy(schedulerConfig);
  const progressPolicy = normalizeProgressReportPolicy({
    ...(options.scheduler?.progressReport ?? {}),
    ...(options.progressReportEnabled !== undefined ? { enabled: options.progressReportEnabled } : {}),
    ...(options.progressReportIntervalMs !== undefined ? { minIntervalMs: options.progressReportIntervalMs } : {}),
    ...(options.progressReportIdleIntervalMs !== undefined ? { idleIntervalMs: options.progressReportIdleIntervalMs } : {}),
    ...(options.progressReportNotifyWhenNotDue !== undefined ? { notifyWhenNotDue: options.progressReportNotifyWhenNotDue } : {})
  });
  const nowMs = options.nowMs ?? Date.now();
  const now = new Date(nowMs).toISOString();
  const previous = await readQueueSchedulerState(root, queue);
  const statusBefore = await queueStatus(root, queue);
  // A paused queue runs nothing and keeps its schedule as it was (no backoff
  // builds up), so the first tick after queue-resume runs as it would have.
  // A paused or held queue still ticks: the heartbeat moves (doctor checks
  // it), the rest of the state stays as it was.
  // Under the state lock, from the latest state: a run's own state write is not undone.
  const touchHeartbeat = (extra) => withFileMutex(path.join(queueDirFor(root, queue), 'scheduler', 'state.lock'), { timeoutMs: 30_000, label: 'queue scheduler state lock' }, async () => {
    const latest = await readQueueSchedulerState(root, queue);
    if (latest) await writeJson(queueSchedulerStatePath(root, queue), { ...latest, generatedAt: new Date().toISOString(), ...extra });
  }).catch(() => {});
  if (statusBefore.paused) {
    await touchHeartbeat({});
    return {
      queue, due: false, executed: false, status: 'paused', nextRunAt: previous?.nextRunAt ?? null,
      currentIntervalMs: previous?.currentIntervalMs ?? null, outcomeGroup: 'paused', reasons: [`queue paused${statusBefore.pausedAt ? ` since ${statusBefore.pausedAt}` : ''}${statusBefore.pauseReason ? `: ${statusBefore.pauseReason}` : ''}`],
      statePath: path.relative(root, queueSchedulerStatePath(root, queue)), progressReport: null, progressReportPath: path.relative(root, queueProgressStatePath(root, queue)),
      statusBefore, statusAfter: statusBefore, relayReconciliation: [], relayMaintenance: 'paused', projectRelay: [], run: null
    };
  }
  // A kick (--force-due) waits too: the run would only find the hold.
  const providerHold = await readProviderHold(root, queue, nowMs);
  if (providerHold) {
    await touchHeartbeat({ providerHoldUntil: providerHold.until });
    return {
      queue, due: false, executed: false, status: 'provider_hold', nextRunAt: providerHold.until,
      currentIntervalMs: previous?.currentIntervalMs ?? null, outcomeGroup: 'provider_hold', reasons: [`provider usage limit until ${providerHold.until}`],
      statePath: path.relative(root, queueSchedulerStatePath(root, queue)), progressReport: null, progressReportPath: path.relative(root, queueProgressStatePath(root, queue)),
      statusBefore, statusAfter: statusBefore, relayReconciliation: [], relayMaintenance: 'provider_hold', projectRelay: [], run: null
    };
  }
  // An active task without a live lock owner is an orphan. Do not let a
  // previously scheduled backoff postpone recovery until nextRunAt.
  const orphanedActive = statusBefore.active > 0 && !statusBefore.locked;
  const resumedBlocked = options.planOnly ? [] : await resumeRuntimeBlockedTasks(root, queue, nowMs).catch(() => []);
  const pendingContinuation = statusBefore.queued > 0 && statusBefore.active === 0 && !statusBefore.locked
    ? await queuedContinuationDeadline(root, queue, policy).catch(() => null) : null;
  // Wake ordinary work only from a positively identified idle deadline.
  const wakeIdle = previous?.idleDeadline === true && statusBefore.queued > 0
    && !statusBefore.paused && !statusBefore.locked && statusBefore.active === 0 && !pendingContinuation;
  const due = wakeIdle || orphanedActive || resumedBlocked.length > 0
    || (pendingContinuation && Date.parse(pendingContinuation.nextRunAt) <= nowMs)
    || !previous?.nextRunAt
    || Date.parse(previous.nextRunAt) <= nowMs
    || Boolean(options.forceDue);
  let runResult = null;
  let executed = false;
  let status = due ? 'due' : 'not_due';

  if (due && !options.planOnly) {
    runResult = await runQueueOnce(root, options);
    executed = true;
    status = runResult.status;
  } else if (due && options.planOnly) {
    status = statusBefore.queued > 0 ? 'planned_due' : 'empty';
  }

  // Confirmed change requests are applied once the project's queues are idle.
  const changeRequests = options.planOnly ? [] : await applyConfirmedChangesForQueue(root, queue).catch(() => []);
  const relayReconciliation = [];
  const projectRelay = [];
  let relayMaintenance = 'not_configured';
  const relaySpecs = options.planOnly ? [] : (await projectSpecs(root))
    .filter((spec) => spec.queues?.some((entry) => entry.queue === queue && entry.autostart === true));
  if (relaySpecs.length) {
    // Agents edit project backlogs while they hold this queue's lock. Only
    // reconcile or relay when this tick owns the lock and nothing is active.
    const lockResult = await acquireQueueLock(root, queue, 5 * 60 * 1000);
    relayMaintenance = lockResult.acquired ? 'queue_active' : 'queue_locked';
    if (lockResult.acquired) {
      try {
        if ((await queueStatus(root, queue)).active === 0) {
          // Most ticks change nothing relay-relevant. Skip the full scan when
          // the cheap fingerprint is unchanged; a periodic full pass covers
          // in-place edits the fingerprint cannot see. Skipping only delays a
          // relay: every decision is still recomputed from the task files.
          const fingerprint = await relayMaintenanceFingerprint(root, queue, relaySpecs);
          const statePath = relayMaintenanceStatePath(root, queue);
          const previousPass = await exists(statePath) ? await readJson(statePath).catch(() => null) : null;
          const fullIntervalMs = options.relayMaintenanceFullIntervalMs ?? 60 * 60 * 1000;
          const sinceFullPassMs = nowMs - Date.parse(previousPass?.fullPassAt ?? '');
          if (previousPass?.fingerprint === fingerprint && sinceFullPassMs >= 0 && sinceFullPassMs < fullIntervalMs) {
            relayMaintenance = 'unchanged';
          } else {
            relayMaintenance = 'completed';
            let tasks = null;
            let clean = true;
            try {
              tasks = await relayTaskSnapshot(root, queue);
            } catch (error) {
              clean = false;
              relayMaintenance = 'error';
              projectRelay.push({ error: error instanceof Error ? error.message : String(error) });
            }
            for (const spec of tasks ? relaySpecs : []) {
              if (spec.relayStatusReconciliation === true) {
                try {
                  const reconciled = await projectRelayReconcile(root, { queue, project: spec.project, tasks });
                  if (reconciled.conflict) clean = false;
                  relayReconciliation.push({ project: spec.project, ...reconciled });
                } catch (error) {
                  clean = false;
                  relayReconciliation.push({ project: spec.project, error: error instanceof Error ? error.message : String(error) });
                }
              }
              try {
                const relayed = await projectRelayResume(root, { queue, project: spec.project, tasks });
                if (relayed) {
                  projectRelay.push(relayed);
                  tasks = await relayTaskSnapshot(root, queue);
                }
              } catch (error) {
                clean = false;
                projectRelay.push({ project: spec.project, error: error instanceof Error ? error.message : String(error) });
              }
            }
            // Record the fingerprint read before this pass, so anything that
            // changed during it triggers another full pass. Failed passes are
            // not recorded and retry on the next tick.
            if (clean) await writeJson(statePath, { version: 1, fingerprint, fullPassAt: now });
          }
        }
      } finally {
        await releaseQueueLock(root, queue, lockResult.lock);
      }
    }
  }

  const statusAfter = await queueStatus(root, queue);
  const run = runResult?.run ?? null;
  const observed = {
    status,
    executed,
    due,
    durationMs: runDurationMs(run),
    statusBefore,
    statusAfter,
    continuation: status === 'verification_wait' || status === 'project_in_progress'
      || (status === 'runtime_interrupted' && run?.dispatchFailureClassification?.category === 'context_handoff'),
    runPath: runResult?.runPath ?? null,
    taskId: runResult?.run?.taskId ?? null,
    // Why no task was taken (a configuration a person must fix).
    ...(runResult?.reason && !runResult.processed ? { reason: runResult.reason } : {})
  };
  // Concurrent ticks (cron overlapping a daemon, or two hosts sharing the
  // workspace) would otherwise overwrite each other's counters. Re-read the
  // scheduler and progress state inside a short mutex and derive the update
  // from that; the task run above stays outside the lock.
  const { decision, nextRunAt, progressReport } = await withFileMutex(path.join(queueDirFor(root, queue), 'scheduler', 'state.lock'), { timeoutMs: 30_000, label: 'queue scheduler state lock' }, async () => {
    const latest = await readQueueSchedulerState(root, queue);
    const latestProgress = await readQueueProgressState(root, queue);
    const decision = computeQueueSchedulerInterval(latest, policy, observed);
    if (pendingContinuation && !executed) decision.reasons.push('queued_continuation_from_recorded_run');
    const counters = updateSchedulerCounters(latest, decision.group);
    // Continuations count from the end of this run, not from the tick start.
    const scheduledFromMs = decision.fromRunEnd
      ? (options.nowMs !== undefined ? nowMs + (observed.durationMs ?? 0) : Date.now())
      : nowMs;
    // A tick that was not due keeps the due time it found: recomputing it from
    // now would push the run further out on every early tick, so a timer
    // that fires more often than the interval would never reach it.
    const scheduledNextRunAt = !due && latest?.nextRunAt && Number.isFinite(Date.parse(latest.nextRunAt))
      ? latest.nextRunAt
      : new Date(scheduledFromMs + decision.intervalMs).toISOString();
    // Only shorten a stale idle deadline, never push an earlier wakeup out.
    const nextRunAt = !due && pendingContinuation
      ? new Date(Math.min(Date.parse(scheduledNextRunAt), Date.parse(pendingContinuation.nextRunAt))).toISOString()
      : scheduledNextRunAt;
    const progressNotification = decideQueueProgressNotification(latestProgress, progressPolicy, observed, decision, nowMs);
    const progressReport = {
      version: 1,
      queue,
      language: normalizeLanguage(options.language),
      generatedAt: now,
      status,
      outcomeGroup: decision.group,
      currentIntervalMs: decision.intervalMs,
      nextRunAt,
      statusBefore,
      statusAfter,
      observed,
      reasons: progressNotification.reasons,
      reasonSummary: [observed.reason, ...decision.reasons].filter(Boolean).join(', ') || 'steady_interval',
      attention: progressNotification.attention,
      shouldNotify: progressNotification.shouldNotify,
      lastReportedAt: progressNotification.shouldNotify ? now : latestProgress?.lastReportedAt ?? null,
      previousStatus: latestProgress?.lastStatus ?? null,
      lastStatus: status
    };
    progressReport.message = buildQueueProgressMessage(progressReport);
    const state = {
      version: 1,
      queue,
      generatedAt: now,
      policy,
      currentIntervalMs: decision.intervalMs,
      nextRunAt,
      idleDeadline: status === 'not_due'
        ? latest?.idleDeadline === true && latest.nextRunAt === nextRunAt
        : status === 'empty' && decision.group === 'idle' && !pendingContinuation,
      previousNextRunAt: latest?.nextRunAt ?? null,
      due,
      executed,
      lastStatus: status,
      lastOutcomeGroup: decision.group,
      counters,
      observed,
      decision: {
        intervalMs: decision.intervalMs,
        reasons: decision.reasons
      },
      progressReport: {
        enabled: progressPolicy.enabled,
        shouldNotify: progressReport.shouldNotify,
        lastReportedAt: progressReport.lastReportedAt,
        path: path.relative(root, queueProgressStatePath(root, queue))
      },
      lastRun: runResult ? {
        status: runResult.status,
        exitCode: runResult.exitCode,
        runPath: runResult.runPath ?? null,
        taskPath: runResult.taskPath ?? null,
        ...(runResult.reason ? { reason: runResult.reason } : {})
      } : null
    };
    await writeJson(queueSchedulerStatePath(root, queue), state);
    await writeJson(queueProgressStatePath(root, queue), progressReport);
    return { decision, nextRunAt, progressReport };
  });
  // With per-task progress summaries on, a routine report (the interval
  // elapsed, a status change) is kept in its file but not sent: tasks report
  // their own progress. Failures, human gates and a drained queue still are.
  const routineOnly = progressReport.reasons.every((reason) => ['periodic_interval_elapsed', 'status_changed', 'idle_interval_elapsed', 'progress_report_disabled', 'not_executed'].includes(reason));
  // Summaries reach only tasks with a source conversation; a queue whose task
  // has none (queued from the CLI) keeps its routine reports.
  const reportedTask = observed.taskId ? await findTaskFile(root, queue, observed.taskId).then((found) => found ? readJson(found.file) : null).catch(() => null) : null;
  const summariesReachTask = Boolean(reportedTask?.source?.channel && reportedTask?.source?.target);
  // A block the scheduler retries after a cooldown is told by its own
  // notification; the queue report would only add a conflicting "failure".
  const cooldownBlock = observed.status === 'runtime_blocked' && Boolean(reportedTask?.runtimeBlockedRetryAt);
  if (progressReport.shouldNotify && options.progressNotifyCommand && !cooldownBlock && !(progressSummaryIntervalMs(options) && routineOnly && summariesReachTask)) {
    await runCommand(`${options.progressNotifyCommand} ${shellQuote(progressReport.message)}`, {
      cwd: root,
      timeoutMs: 60 * 1000
    });
  }
  return {
    queue,
    due,
    executed,
    status,
    nextRunAt,
    currentIntervalMs: decision.intervalMs,
    outcomeGroup: decision.group,
    reasons: decision.reasons,
    statePath: path.relative(root, queueSchedulerStatePath(root, queue)),
    progressReport,
    progressReportPath: path.relative(root, queueProgressStatePath(root, queue)),
    statusBefore,
    statusAfter,
    relayReconciliation,
    relayMaintenance,
    projectRelay,
    ...(changeRequests.some((entry) => entry.applied?.length || entry.error) ? { changeRequests } : {}),
    ...(pendingContinuation ? { pendingContinuation } : {}),
    // Runtime-blocked tasks this tick put back after their cooldown.
    ...(resumedBlocked.length || resumedBlocked.failures?.length ? { resumedRuntimeBlocked: { tasks: [...resumedBlocked], failures: resumedBlocked.failures ?? [] } } : {}),
    run: runResult
  };
}
