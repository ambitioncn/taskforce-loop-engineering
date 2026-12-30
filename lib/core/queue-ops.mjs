// Pausing, resuming, canceling and requeueing.
import { randomUUID } from 'node:crypto';
import { rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { clearReviewState } from '../acceptance-state.mjs';
import { withFileMutex } from '../file-mutex.mjs';
import { stopRecordedWorker } from '../worker-record.mjs';
import { listJson, normalizeLoopId, readJson, writeJson } from './base.mjs';
import {
  ensureQueueDirs, findTaskFile, orderedInboxEntries, queueDirFor, queueSubdirFor, taskRuntimeDirFor
} from './queue-files.mjs';
import { queueLockState } from './queue-lock.mjs';
import { listChangeRecords, normalizeProjectId } from './project-store.mjs';
import { closeWaitingGatesForTask, withGateLock } from './gate-store.mjs';
import { providerHoldPath, queuePauseFile, queueStatus, readProviderHold, readQueuePause } from './queue-status.mjs';
import { routeTransaction } from './queue-store.mjs';
import { archiveHumanReviewDecision } from './refresh.mjs';

// Compare under the same gate lock as requeue. Legacy tasks and intents
// both lack a generation until the next explicit requeue.
export function sameRouteGeneration(tx, task) {
  return (tx.targetGeneration ?? null) === (task.requeueGeneration ?? null);
}

export async function queuePause(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  await ensureQueueDirs(root, normalized);
  const existing = await readQueuePause(root, normalized);
  const pause = existing ?? { version: 1, pausedAt: new Date().toISOString(), reason: options.reason ? String(options.reason) : null };
  if (!existing) await writeJson(queuePauseFile(root, normalized), pause);
  let status = await queueStatus(root, normalized);
  // A task runs only while a live runner holds the queue lock (a runner that
  // took the lock before the pause file landed, or is between tasks, also
  // holds it). A task left in active/ by a runner that died is not running:
  // it is recovered when the queue resumes, so --wait does not wait for it.
  let runnerLive = (await queueLockState(root, normalized, Date.now())).held;
  let timedOut = false;
  if (options.wait) {
    const deadline = Date.now() + (options.timeoutMs ?? 60 * 60 * 1000);
    const pollMs = options.pollMs ?? 2000;
    while (runnerLive) {
      if (Date.now() >= deadline) { timedOut = true; break; }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      status = await queueStatus(root, normalized);
      runnerLive = (await queueLockState(root, normalized, Date.now())).held;
    }
  }
  const active = runnerLive ? status.active : 0;
  const orphaned = runnerLive ? 0 : status.active;
  return { queue: normalized, paused: true, alreadyPaused: Boolean(existing), pausedAt: pause.pausedAt, reason: pause.reason ?? null, active, ...(orphaned ? { orphaned } : {}), runnerLive, queued: status.queued, waited: Boolean(options.wait), timedOut };
}

export async function queueResume(root, queue) {
  const normalized = normalizeLoopId(queue);
  const existing = await readQueuePause(root, normalized);
  await rm(queuePauseFile(root, normalized), { force: true });
  // The operator's resume also ends a wait for the worker's usage limit.
  const hold = await readProviderHold(root, normalized).catch(() => null);
  await rm(providerHoldPath(root, normalized), { force: true });
  // The task that hit the limit runs again from the next tick too, instead of
  // waiting for the reset it was parked for.
  let limitedTaskRetry = null;
  if (hold?.taskId) await withGateLock(root, normalized, async () => {
    const found = await findTaskFile(root, normalized, String(hold.taskId), ['failed']);
    if (!found) return;
    const task = await readJson(found.file);
    if (task.status !== 'runtime_blocked' || task.runtimeInterruption?.category !== 'provider_usage_limit' || !(Date.parse(task.runtimeBlockedRetryAt ?? '') > Date.now())) return;
    const at = new Date().toISOString();
    await writeJson(found.file, { ...task, runtimeBlockedRetryAt: at });
    await updateRuntimeRetryIndex(root, normalized, (tasks) => { tasks[task.id] = at; });
    limitedTaskRetry = 'next_tick';
  }).catch((error) => { limitedTaskRetry = `failed: ${error.message}`; });
  const status = await queueStatus(root, normalized);
  return { queue: normalized, paused: false, wasPaused: Boolean(existing), pausedAt: existing?.pausedAt ?? null, ...(hold ? { providerHoldCleared: hold.until } : {}), ...(limitedTaskRetry ? { limitedTaskRetry } : {}), queued: status.queued };
}

// The tasks with a cooldown retry scheduled, so a tick need not read every
// stopped task: { tasks: { <taskId>: <retryAt> } }.
export function runtimeRetryIndexPath(root, queue) {
  return path.join(queueDirFor(root, normalizeLoopId(queue)), 'scheduler', 'runtime-retries.json');
}
export async function updateRuntimeRetryIndex(root, queue, change) {
  const file = runtimeRetryIndexPath(root, queue);
  await withFileMutex(`${file}.lock`, { label: 'runtime retry index', timeoutMs: 30_000 }, async () => {
    const index = await readJson(file).catch(() => null);
    const tasks = index?.tasks && typeof index.tasks === 'object' ? { ...index.tasks } : {};
    change(tasks);
    await writeJson(file, { version: 1, tasks });
  });
}

export async function queuePeek(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  await ensureQueueDirs(root, normalized);
  const limit = options.limit ?? 5;
  const entries = await orderedInboxEntries(root, normalized);
  const tasks = [];
  for (const entry of entries.slice(0, limit)) {
    const task = entry.task ?? {};
    tasks.push({
      id: task.id ?? entry.file.replace(/\.json$/, ''),
      title: task.title,
      status: task.status,
      attempts: task.attempts ?? 0,
      enqueuedAt: task.enqueuedAt,
      ...(task.queueOrderAt ? { queueOrderAt: task.queueOrderAt } : {}),
      ...(task.verificationWait ? { verification_wait: task.verificationWait } : {}),
      ...(entry.task ? {} : { unreadable: true }),
      file: path.relative(root, entry.full)
    });
  }
  return { queue: normalized, tasks };
}

// Ask a running dispatcher to stop: runCommand polls this marker and kills the
// process group. Used when an operator takes a task out of active/.
export async function requestTaskStop(root, queue, taskId, reason, replacementTaskId = null) {
  await writeJson(path.join(taskRuntimeDirFor(root, queue, taskId), 'supersede_request.json'), {
    version: 1,
    requestedAt: new Date().toISOString(),
    activeTaskId: taskId,
    reason,
    // A stop with a replacement (a project item took over) is a supersede.
    kind: replacementTaskId ? 'replaced' : 'operator_stop',
    ...(replacementTaskId ? { replacementTaskId } : {}),
    status: 'requested'
  });
}

// One file for each worker started: a suspended runner that resumes after it
// was replaced must not remove the record of its successor's worker.
export const workerRecordsDir = (root, queue, taskId) => path.join(taskRuntimeDirFor(root, queue, taskId), 'workers');

// Stops the workers that a runner which is gone left running for a task:
// 'none', 'stopped', or 'running' when one could not be stopped. A live runner
// stops its own worker. The records are listed before the owner is checked, so
// one that a new runner writes meanwhile is never among them.
export async function stopLeftoverWorkers(root, queue, taskId, { runnerGone } = {}) {
  const dir = workerRecordsDir(root, queue, taskId);
  const records = await listJson(dir);
  if (!records.length || !(runnerGone ?? !(await queueLockState(root, queue, Date.now())).ownerAlive)) return 'none';
  const states = [];
  for (const record of records) states.push(await stopRecordedWorker(path.join(dir, record)));
  return ['running', 'stopped'].find((state) => states.includes(state)) ?? 'none';
}

export async function queueCancel(root, queue, taskId, options = {}) {
  const normalized = normalizeLoopId(queue);
  await ensureQueueDirs(root, normalized);
  return withGateLock(root, normalized, async () => {
    // Queued, waiting (on a person) and failed tasks can be canceled; a
    // running one only with includeActive. done/ and canceled/ are final.
    const found = await findTaskFile(root, normalized, taskId, ['inbox', 'waiting', 'failed', ...(options.includeActive ? ['active'] : [])]);
    if (options.protectWaiting && found?.subdir === 'waiting') return { status: 'waiting_for_human' };
    if (!found) {
      const running = !options.includeActive && await findTaskFile(root, normalized, taskId, ['active']);
      throw new Error(running
        ? `Task ${taskId} is running; pass --include-active to stop and cancel it.`
        : `Task not found in cancelable state: ${taskId} (only queued, waiting and stopped tasks can be canceled; done and canceled tasks are final).`);
    }
    const task = await readJson(found.file);
    const canceledFile = path.join(queueSubdirFor(root, normalized, 'canceled'), path.basename(found.file));
    const tx = options[routeTransaction];
    if (tx && !sameRouteGeneration(tx, task)) return { status: 'requeued' };
    // Keep the active target discoverable until the stop is durable. A
    // failed marker write must leave the relay intent retryable.
    if (found.subdir === 'active') await requestTaskStop(root, normalized, task.id, options.stopReason ?? 'operator_cancel', options.replacedBy?.taskId ?? null);
    // Nobody reads that request when the runner was killed.
    const leftoverWorker = found.subdir === 'active' ? await stopLeftoverWorkers(root, normalized, task.id) : 'none';
    // Move, then rewrite: the runner treats a missing active file as taken
    // over by an operator and will not write its own copy.
    await rename(found.file, canceledFile);
    const canceled = {
      ...task,
      status: 'canceled',
      canceledAt: new Date().toISOString(),
      canceledFrom: found.subdir,
      cancelReason: options.reason ?? null,
      ...(options.replacedBy ? { replacedBy: options.replacedBy } : {})
    };
    delete canceled.waitingGateId;
    delete canceled.waitKind;
    delete canceled.waitingSince;
    delete canceled.runtimeBlockedRetryAt;
    delete canceled.runtimeBlockedResumePending;
    await writeJson(canceledFile, canceled);
    // A late reply to a canceled task's gate must not revive the task.
    const closedGates = await closeWaitingGatesForTask(root, normalized, task.id, 'canceled', 'operator');
    return { queue: normalized, taskId: task.id, from: found.subdir, file: path.relative(root, canceledFile), ...(closedGates.length ? { closedGates } : {}), ...(leftoverWorker === 'none' ? {} : { leftoverWorker }) };
  });
}

export async function queueRequeue(root, queue, taskId, options = {}) {
  const normalized = normalizeLoopId(queue);
  await ensureQueueDirs(root, normalized);
  // done/ only when asked for by name (an amended finished task runs again).
  const allowedSources = ['failed', 'active', 'waiting', 'canceled', ...(options.from === 'done' ? ['done'] : [])];
  if (options.from && !allowedSources.includes(options.from)) throw new Error(`Unsupported requeue source: ${options.from}`);
  return withGateLock(root, normalized, async () => {
    const found = await findTaskFile(root, normalized, taskId, options.from ? [options.from] : allowedSources);
    if (!found) throw new Error(`Task not found in requeueable state: ${taskId}`);
    const task = await readJson(found.file);
    // Stopped because a confirmed change drops its item: it would run on an
    // item about to be dropped. Cancel the change first (that requeues it).
    if (found.subdir === 'canceled' && !options.changeUndo && task.projectId && String(task.cancelReason ?? '').startsWith('dropped_by_change_')) {
      const project = normalizeProjectId(task.projectId);
      const pending = (await listChangeRecords(root, project).catch(() => [])).filter((change) => ['confirmed', 'applying'].includes(change.status));
      let holder = pending.find((change) => (change.stoppedTasks ?? []).some((entry) => entry.taskId === task.id));
      // Or a pending change drops the task's item (it holds no stopped task).
      for (const change of holder ? [] : pending) {
        const proposal = change.proposalFile ? await readJson(path.join(root, ...String(change.proposalFile).split('/'))).catch(() => null) : null;
        if ((Array.isArray(proposal?.cancel) ? proposal.cancel : []).some((entry) => String(entry?.id) === String(task.backlogItemId))) { holder = change; break; }
      }
      const holds = holder && (holder.stoppedTasks ?? []).some((entry) => entry.taskId === task.id);
      if (holder) throw new Error(`Task ${task.id} was stopped because change ${holder.id} drops its item ${task.backlogItemId}; that change is ${holder.status}. ${holds ? `Cancel the change (LOOP CR ${task.projectId}:${holder.id} cancel) to run it again.` : `Cancel the change (LOOP CR ${task.projectId}:${holder.id} cancel), then requeue it.`}`);
    }
    const inboxFile = path.join(queueSubdirFor(root, normalized, 'inbox'), path.basename(found.file));
    if (found.subdir === 'active') await requestTaskStop(root, normalized, task.id, 'operator_requeue');
    await rename(found.file, inboxFile);
    const requeuedAt = new Date().toISOString();
    const requeued = {
      ...clearReviewState(task),
      status: 'queued',
      requeuedAt,
      requeuedFrom: found.subdir,
      supersedeClearedAt: requeuedAt,
      requeueGeneration: randomUUID(),
      // An operator's requeue (or an amendment) starts with fresh recovery
      // and continuation budgets.
      runtimeRecoveryCount: 0,
      runtimeBlockedRetries: 0,
      idleContinuationCount: 0,
      continuationsSinceReview: 0,
      batchContinuationCount: 0,
      usageLimitWaits: 0
    };
    // Stopped because a change dropped its item, and now run again (by hand,
    // or because the change was undone): ordinary work, not a stopped task.
    if (found.subdir === 'canceled' && String(task.cancelReason ?? '').startsWith('dropped_by_change_')) {
      delete requeued.cancelReason;
      delete requeued.canceledAt;
      delete requeued.canceledFrom;
    }
    delete requeued.runtimeBlockedRetryAt;
    delete requeued.usageLimitResetAt;
    delete requeued.usageLimitResetReported;
    delete requeued.usageLimitReportedResetAt;
    delete requeued.usageLimitCappedChecks;
    delete requeued.workerUnavailable;
    // The operator chose to run it now: a queue hold this task's limit
    // started ends too (queue-resume ends any hold).
    const hold = await readProviderHold(root, normalized).catch(() => null);
    const providerHoldCleared = hold?.taskId === task.id ? hold.until : null;
    if (providerHoldCleared) await rm(providerHoldPath(root, normalized), { force: true });
    // The operator chose to run the task again instead of waiting: close its
    // gates (a gate can be open while the task is in failed/ or active/ too)
    // so the next notify pass does not park it again and a late reply is
    // refused (gate_not_waiting).
    const closedGates = await closeWaitingGatesForTask(root, normalized, task.id, 'superseded', 'operator_requeue');
    // A decision on the previous result is history, not a decision on the
    // run this requeue starts.
    await archiveHumanReviewDecision(root, normalized, task.id, requeuedAt);
    await writeJson(inboxFile, requeued);
    return { queue: normalized, taskId: task.id, from: found.subdir, file: path.relative(root, inboxFile), ...(closedGates.length ? { closedGates } : {}), ...(providerHoldCleared ? { providerHoldCleared } : {}) };
  });
}
