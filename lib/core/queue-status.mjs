// Queue counts, pauses, holds and run summaries.
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { runtimeQueueDir } from '../runtime-layout.mjs';
import { listJson, normalizeLoopId, readJson, recentRuns } from './base.mjs';
import { ensureQueueDirs, quarantineQueueFile, queueDirFor, queueSubdirFor } from './queue-files.mjs';
import { queueLockOwnerAlive, readQueueLock } from './queue-lock.mjs';
import { reconcileProjectGates } from './gate-store.mjs';

export async function summarizeLoopRuns(root, options = {}) {
  await reconcileProjectGates(root, options.queue ? { queue: options.queue } : {});
  const ids = await targetRuntimeIds(root, options);
  const summaries = [];
  for (const id of ids) {
    const entries = await recentRuns(root, id, { limit: options.limit ?? 20 });
    const readable = entries.filter((entry) => entry.run && runMatchesTarget(entry.run, id, options));
    const counts = {};
    const durations = [];
    const failures = [];
    for (const entry of readable) {
      const run = entry.run;
      const status = run.status ?? run.outcome ?? 'unknown';
      counts[status] = (counts[status] ?? 0) + 1;
      const duration = Number.isFinite(run.durationMs)
        ? run.durationMs
        : Date.parse(run.finishedAt ?? '') - Date.parse(run.startedAt ?? '');
      if (Number.isFinite(duration) && duration >= 0) durations.push(duration);
      if (isFailureRun(run)) failures.push(failureSummary(entry.file, run));
    }
    summaries.push({
      id,
      inspectedRuns: entries.length,
      readableRuns: readable.length,
      unreadableRuns: entries.filter((entry) => entry.readError).length,
      skippedRuns: entries.filter((entry) => entry.run && !runMatchesTarget(entry.run, id, options)).length,
      counts,
      successRate: readable.length ? Number(((successCount(readable) / readable.length) * 100).toFixed(1)) : null,
      averageDurationMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
      latestRun: readable[readable.length - 1]?.file ?? null,
      latestStatus: readable[readable.length - 1]?.run?.status ?? readable[readable.length - 1]?.run?.outcome ?? null,
      recentFailures: failures.slice(-5).reverse()
    });
  }
  return summaries;
}

function runMatchesTarget(run, id, options) {
  if (options.queue) return run.queue === id || (!run.outcome && run.status && run.loopId === id);
  if (options.id) return run.loopId === id && Boolean(run.outcome);
  return true;
}

export async function targetRuntimeIds(root, options) {
  if (options.id) return [normalizeLoopId(options.id)];
  if (options.queue) return [normalizeLoopId(options.queue)];
  const dir = path.join(root, 'runtime', 'loops');
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() && runtimeQueueDir(entry.name, dir)).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
}

export function isFailureRun(run) {
  if (run.outcome) return run.outcome !== 'success' || run.breaker?.escalated;
  if (run.status) return !['completed', 'empty'].includes(run.status);
  return false;
}

function successCount(entries) {
  return entries.filter((entry) => {
    const run = entry.run;
    if (run.outcome) return run.outcome === 'success' && !run.breaker?.escalated;
    if (run.status) return ['completed', 'empty'].includes(run.status);
    return false;
  }).length;
}

export function failureSummary(file, run) {
  const failedChecks = Array.isArray(run.checks)
    ? run.checks.filter((check) => !check.ok).map((check) => ({
      id: check.id,
      exitCode: check.exitCode ?? null,
      missing: check.missing ?? null
    }))
    : [];
  return {
    file,
    runId: run.runId ?? null,
    status: run.status ?? run.outcome ?? 'unknown',
    reason: run.failureSignature
      ?? run.runtimeError
      ?? run.breaker?.reason
      ?? run.verification?.find?.((item) => item.result?.exitCode !== 0)?.result?.stderr?.split('\n').find(Boolean)
      ?? run.dispatch?.stderr?.split('\n').find(Boolean)
      ?? null,
    failedChecks
  };
}

// A verified recovery can still be awaiting an independent gate reply.
export function activePark(task) {
  return task?.parked?.execution_boundary?.resumed_at ? null : task?.parked;
}

export function parkedDisplayState(parked, now = Date.now()) {
  if (!parked) return 'waiting';
  const timedOut = now >= Date.parse(parked.parked_at) + Number(parked.policy?.timeoutMs ?? Infinity);
  if (timedOut || Number(parked.escalation_count ?? 0) > 0) return 'timed_out_or_escalated';
  return parked.state ?? (parked.kind === 'human_input' ? 'waiting_for_human' : 'external_condition_wait');
}

// A paused queue takes no task: requests still queue, and the runner (a
// scheduler tick, a route wrapper, run-queue) returns 'paused' before it
// locks the queue, and again once it holds the lock. A task already running
// is left to finish; queue-pause --wait waits for its runner. Meant for
// upgrades and maintenance.
export function queuePauseFile(root, queue) {
  return path.join(queueDirFor(root, queue), 'paused.json');
}

export async function readQueuePause(root, queue) {
  const pause = await readJson(queuePauseFile(root, normalizeLoopId(queue))).catch((error) => error?.code === 'ENOENT' ? null : { pausedAt: null, reason: 'unreadable pause file' });
  return pause && typeof pause === 'object' ? pause : null;
}

async function queuePauseFields(root, queue) {
  const pause = await readQueuePause(root, queue);
  return pause ? { paused: true, pausedAt: pause.pausedAt ?? null, pauseReason: pause.reason ?? null } : { paused: false };
}

export async function queueStatus(root, queue, options = {}) {
  normalizeLoopId(queue);
  await ensureQueueDirs(root, queue);
  await reconcileProjectGates(root, { queue });
  const activeFiles = await listJson(queueSubdirFor(root, queue, 'active'));
  const lock = await readQueueLock(root, queue);
  const lockOwnerAlive = queueLockOwnerAlive(lock);
  const waitingTasks = [];
  const quarantinedWaiting = [];
  for (const file of await listJson(queueSubdirFor(root, queue, 'waiting'))) {
    const waitingFile = path.join(queueSubdirFor(root, queue, 'waiting'), file);
    let task;
    try {
      task = await readJson(waitingFile);
      if (!task || typeof task !== 'object' || Array.isArray(task)) throw new Error('waiting task is not a JSON object');
    } catch (error) {
      // Resolved or moved since the listing.
      if (error?.code === 'ENOENT') continue;
      // Writes are atomic, so an unparsable waiting file is corrupt: move it
      // aside like an unreadable inbox/active file instead of failing every
      // scheduler tick and drain on it.
      const quarantined = await quarantineQueueFile(root, queue, waitingFile, `unreadable waiting task: ${error instanceof Error ? error.message : String(error)}`);
      if (quarantined) quarantinedWaiting.push({ file: path.relative(root, waitingFile), quarantined });
      continue;
    }
    const parked = activePark(task);
    waitingTasks.push({
      taskId: task.id,
      status: task.status,
      waitId: parked?.wait_id ?? task.waitingGateId ?? null,
      waitKind: parked?.kind ?? task.waitKind ?? (task.status === 'waiting_for_human' ? 'human_input' : null),
      displayState: parked ? parkedDisplayState(parked) : task.status,
      parkedAt: parked?.parked_at ?? task.waitingSince ?? null,
      reminderCount: Number(parked?.reminder_count ?? 0),
      escalationCount: Number(parked?.escalation_count ?? 0),
      authorizationState: parked?.authorization?.state ?? null,
      actionExecuted: Boolean(parked?.execution_boundary?.action_executed)
    });
  }
  const failedFiles = await listJson(queueSubdirFor(root, queue, 'failed'));
  // Reading every stopped task is for people (queue-status), not for every
  // scheduler tick.
  const failedStates = {};
  const retryScheduled = [];
  for (const file of options.details ? failedFiles : []) {
    const stopped = await readJson(path.join(queueSubdirFor(root, queue, 'failed'), file)).catch(() => null);
    const status = stopped?.status ?? 'unknown';
    failedStates[status] = (failedStates[status] ?? 0) + 1;
    // Stopped by runtime interruptions, but retried by the scheduler later.
    if (stopped?.runtimeBlockedRetryAt) retryScheduled.push({ taskId: stopped.id, title: stopped.title ?? null, retryAt: stopped.runtimeBlockedRetryAt, retry: stopped.runtimeBlockedRetries ?? null });
  }
  return {
    queue,
    queued: (await listJson(queueSubdirFor(root, queue, 'inbox'))).length,
    active: activeFiles.length,
    waiting: waitingTasks.length,
    waitingStates: waitingTasks.reduce((counts, task) => ({ ...counts, [task.displayState]: (counts[task.displayState] ?? 0) + 1 }), {}),
    waitingTasks,
    ...(quarantinedWaiting.length ? { quarantinedWaiting } : {}),
    done: (await listJson(queueSubdirFor(root, queue, 'done'))).length,
    failed: failedFiles.length,
    // What the stopped tasks wait for: a review, an answer, or a fix.
    ...(options.details ? { failedStates, ...(retryScheduled.length ? { retryScheduled } : {}) } : {}),
    canceled: (await listJson(queueSubdirFor(root, queue, 'canceled'))).length,
    runs: (await listJson(queueSubdirFor(root, queue, 'runs'))).length,
    ...(await queuePauseFields(root, queue)),
    // Waiting for the worker's provider limit to reset (all tasks).
    ...(await readProviderHold(root, queue).then((hold) => hold ? { providerHoldUntil: hold.until } : {}, () => ({}))),
    locked: Boolean(lock && Date.parse(lock.expiresAt) > Date.now() && lockOwnerAlive),
    lockExpiresAt: lock?.expiresAt ?? null,
    lockPid: lock?.pid ?? null,
    lockOwnerAlive
  };
}

export function queueSchedulerStatePath(root, queue) {
  return path.join(queueDirFor(root, queue), 'scheduler', 'state.json');
}

export async function readQueueSchedulerState(root, queue) {
  try {
    return await readJson(queueSchedulerStatePath(root, queue));
  } catch {
    return null;
  }
}

// A provider usage limit holds the whole queue until it resets: every task
// would hit the same limit. { until, reason, taskId }.
export function providerHoldPath(root, queue) {
  return path.join(queueDirFor(root, normalizeLoopId(queue)), 'scheduler', 'provider-hold.json');
}
export async function readProviderHold(root, queue, nowMs = Date.now()) {
  const hold = await readJson(providerHoldPath(root, queue)).catch(() => null);
  // Bounded: a usage limit resets within a day; a later time (a forged or
  // broken file) is not honoured beyond that.
  const until = Date.parse(hold?.until ?? '');
  if (!Number.isFinite(until) || until <= nowMs) return null;
  const at = Date.parse(hold.at ?? '');
  const cap = Math.min(Number.isFinite(at) ? at : nowMs, nowMs) + 24 * 60 * 60 * 1000;
  return until > cap ? (cap > nowMs ? { ...hold, until: new Date(cap).toISOString() } : null) : hold;
}
