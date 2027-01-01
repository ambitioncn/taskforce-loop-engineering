// Running one queued task from claim to its next state.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { queueStatus as judgedQueueStatus } from '../acceptance-state.mjs';
import {
  loadOutcomeConfig, outcomeInstructions, selectOutcomeBatch, validateCommittedBusinessPlan,
  verifyOutcomeBoundary
} from '../business-outcomes.mjs';
import { reserveCheckpointId } from '../checkpoint-fence.mjs';
import {
  contextPolicy, contextRotation, handoffCheckpoint, handoffErrors, readBoundedJson,
  unboundProjectHandoffLimit, validHandoff
} from '../context-budget.mjs';
import {
  claimedChanges, observeWork, snapshotWork, verificationWaitErrors, verifiedWait
} from '../continuation-progress.mjs';
import { dispatchFailureClassification } from '../dispatch-classification.mjs';
import { renameSynced, writeFileSynced } from '../durable-file.mjs';
import { stopSignal } from '../process-tree.mjs';
import { recordWorker } from '../worker-record.mjs';
import { beginSourceImpact, finishSourceImpact, observeSourceImpact } from '../source-impact.mjs';
import { loadSupervisedConfig, supervisedStatus } from '../supervised-verification.mjs';
import {
  compactCommandResult, exists, isoStamp, listJson, MAX_TIMER_MS, normalizeLoopId, PACKAGE_ROOT, readJson,
  runCommand, shellQuote, trimTail, writeJson, writeJsonExclusive
} from './base.mjs';
import {
  ensureQueueDirs, findTaskFile, lastTaskTransition, orderedInboxEntries, quarantineQueueFile, queueSubdirFor,
  safeTaskId, taskRuntimeDirFor
} from './queue-files.mjs';
import {
  acquireQueueLock, leaseRenewalIntervalMs, MIN_QUEUE_LEASE_MS, readQueueLock, releaseQueueLock,
  renewQueueLock, sameQueueLock
} from './queue-lock.mjs';
import { worktreeEnabled } from './config.mjs';
import { gateProjectMetadata, projectConfigPathFor, taskItemSubmission } from './project-store.mjs';
import { requestedFiles } from './evidence.mjs';
import { writeAcceptancePlan, writeDevPlan, writeTaskContract } from './contract.mjs';
import { closeWaitingGatesForTask, reconcileProjectGates, withGateLock } from './gate-store.mjs';
import { providerHoldPath, queuePauseFile, queueStatus, readProviderHold, readQueuePause } from './queue-status.mjs';
import {
  acceptedMilestoneIds, selectEffectiveAcceptanceReviews, writeAcceptanceReviews, writeCurrentState,
  writeFinalJudgement, writeRevisionRequest
} from './judging.mjs';
import { checkpointSummary, missingItemVerdict, recordAuthorizationWait } from './refresh.mjs';
import { queueLineage, unchangedLocalRevision } from './revision.mjs';
import { stopLeftoverWorkers, updateRuntimeRetryIndex, workerRecordsDir } from './queue-ops.mjs';
import {
  destroyConsumedHumanInputSecrets, prepareHumanInputContext, reconcileHumanInputGates
} from './human-input.mjs';
import {
  issueItemReviewToken, projectIntegrityIssuesAll, projectIntegritySnapshots, queueSettingsDigests
} from './project.mjs';
import { projectRelayNext, projectRelayRuns } from './relay.mjs';
import { currentSupersedeRequest, withRouteLock } from './routing.mjs';
import {
  createProgressRecorder, maybeSendProgressSummary, notifyLiveQueueProgress, progressSummaryIntervalMs
} from './progress.mjs';
import { inspectWorktree, prepareWorktree, runVerifyCommands } from './code-worktree.mjs';

// The runner takes the gate lock for its final move and orphan recovery. It
// waits longer than the mutex's stale bound (30 s without a heartbeat) plus a
// heartbeat interval, so a holder that died in another container or host is
// reclaimed instead of failing the run; a 30 s timeout used to throw out of
// runQueueOnce and leave the task in active/ to be dispatched again.
const RUNNER_GATE_LOCK_TIMEOUT_MS = 75_000;
function isGateLockTimeout(error) {
  return /^Timed out acquiring human gate lock/.test(String(error?.message ?? ''));
}

// The Claude worker's own summary: the last stdout line that parses as a
// JSON object from runtime claude-code (another dispatcher's or the model's
// text is not one, even when it mentions the same field names).
function claudeWorkerSummary(stdout) {
  const lines = String(stdout ?? '').split('\n');
  for (let index = lines.length - 1; index >= 0 && index >= lines.length - 20; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith('{')) continue;
    try {
      const value = JSON.parse(line);
      if (value?.runtime === 'claude-code') return value;
    } catch {}
  }
  return null;
}

async function nextQueuedTaskFile(root, queue) {
  const entries = await orderedInboxEntries(root, queue);
  for (const entry of entries) {
    if (entry.task?.verificationWait && await registeredVerificationWait(root, entry.task, { receipt: entry.task.verificationWait.receipt })) continue;
    return entry.full;
  }
  return null;
}

const DEFAULT_ORPHAN_RECOVERY_MAX_ATTEMPTS = 3;

// Orphan recovery moves tasks between directories, so it runs under the gate
// lock like every other task move: a reply or notify that looks the task up
// meanwhile (inbox, then active) could otherwise miss it in both places and
// close its gate as task_missing while the task is alive in inbox/.
async function recoverOrphanActive(root, queue, recoveryReason = 'queue_lock_reacquired_with_active_task', options = {}) {
  const activeFiles = await listJson(queueSubdirFor(root, queue, 'active'));
  if (activeFiles.length === 0) return [];
  // The runner is gone, but a worker it started may not be. Two workers must
  // not do the same task at once.
  const stillRunning = new Set();
  for (const file of activeFiles) {
    const taskId = path.basename(file, '.json');
    // This runner holds the queue lock, so the one before it is gone.
    const state = await stopLeftoverWorkers(root, queue, taskId, { runnerGone: true });
    if (state === 'running') stillRunning.add(file);
    if (state !== 'none') options.onLeftoverWorker?.(taskId, state);
  }
  return withGateLock(root, queue, () => recoverOrphanActiveLocked(root, queue, recoveryReason, options, stillRunning), { timeoutMs: RUNNER_GATE_LOCK_TIMEOUT_MS });
}

async function recoverOrphanActiveLocked(root, queue, recoveryReason, options, stillRunning) {
  const activeDir = queueSubdirFor(root, queue, 'active');
  const inboxDir = queueSubdirFor(root, queue, 'inbox');
  const files = (await listJson(activeDir)).filter((file) => !stillRunning.has(file));
  const recovered = [];
  // A malformed limit (NaN never compares >=) would recover forever; fall
  // back to the default rather than lift the bound.
  const configuredMax = Number(options.retry?.orphanRecoveryMaxAttempts ?? DEFAULT_ORPHAN_RECOVERY_MAX_ATTEMPTS);
  const maxAttempts = Number.isSafeInteger(configuredMax) && configuredMax >= 0 ? configuredMax : DEFAULT_ORPHAN_RECOVERY_MAX_ATTEMPTS;
  for (const file of files) {
    const activeFile = path.join(activeDir, file);
    let task;
    try {
      task = await readJson(activeFile);
    } catch (error) {
      const quarantined = await quarantineQueueFile(root, queue, activeFile, `unreadable active task: ${error instanceof Error ? error.message : String(error)}`);
      recovered.push({ taskId: null, from: path.relative(root, activeFile), quarantined, outcome: 'quarantined_unreadable' });
      continue;
    }
    // A copy that already reached a terminal or waiting state was re-created
    // by a late writer; running it again would repeat finished work.
    let settledElsewhere = null;
    for (const subdir of ['done', 'failed', 'canceled', 'waiting']) {
      if (await exists(path.join(queueSubdirFor(root, queue, subdir), file))) { settledElsewhere = subdir; break; }
    }
    if (settledElsewhere) {
      const quarantined = await quarantineQueueFile(root, queue, activeFile, `stale active copy; task already in ${settledElsewhere}/`);
      recovered.push({ taskId: task.id, from: path.relative(root, activeFile), quarantined, outcome: 'quarantined_duplicate', settledIn: settledElsewhere });
      continue;
    }
    const recoveredAt = new Date().toISOString();
    // A runner that was stopped on purpose (an unloaded job, Ctrl+C) marked
    // its task: that is not a task taking its runner down, so it does not
    // count toward the limit.
    const stoppedOnPurpose = typeof task.stoppedAt === 'string';
    // A task that keeps taking its runner down must not be replayed forever.
    if (!stoppedOnPurpose && Number(task.orphanRecoveryCount ?? 0) >= maxAttempts) {
      const failedFile = path.join(queueSubdirFor(root, queue, 'failed'), file);
      await rename(activeFile, failedFile);
      const exhausted = { ...task, status: 'orphan_recovery_exhausted', orphanRecoveryExhaustedAt: recoveredAt, recoveryReason };
      // Not a runtime cooldown: nothing retries it on its own.
      delete exhausted.runtimeBlockedRetryAt; delete exhausted.runtimeBlockedResumePending;
      await writeJson(failedFile, exhausted);
      recovered.push({ taskId: task.id, from: path.relative(root, activeFile), file: path.relative(root, failedFile), recoveredAt, outcome: 'orphan_recovery_exhausted' });
      continue;
    }
    const inboxFile = path.join(inboxDir, file);
    // Move first so a crash cannot leave duplicate active/inbox copies.
    await rename(activeFile, inboxFile);
    const { stoppedAt: _stoppedAt, ...unmarked } = task;
    await writeJson(inboxFile, {
      ...unmarked,
      status: 'queued',
      orphanRecoveredAt: recoveredAt,
      orphanRecoveryCount: Number(task.orphanRecoveryCount ?? 0) + (stoppedOnPurpose ? 0 : 1),
      requeuedAt: recoveredAt,
      requeuedFrom: 'active',
      recoveryReason
    });
    recovered.push({
      taskId: task.id,
      from: path.relative(root, activeFile),
      file: path.relative(root, inboxFile),
      recoveredAt
    });
  }
  return recovered;
}

// Linux limits the size of a single argv/env string (commonly 128 KiB). Revision
// tasks can legitimately exceed that after many checkpoints, so keep the
// legacy inline body only for bounded tasks. The authoritative task body is
// always available through LOOP_TASK_FILE.
const MAX_INLINE_TASK_BODY_BYTES = 32 * 1024;

function buildQueueEnv(root, queue, task, taskFile, runId, extra = {}) {
  const taskBody = String(task.body ?? '');
  const inlineTaskBody = Buffer.byteLength(taskBody, 'utf8') <= MAX_INLINE_TASK_BODY_BYTES;
  return {
    ...process.env,
    LOOP_QUEUE_ID: queue,
    LOOP_TASK_ID: task.id,
    LOOP_TASK_TITLE: task.title,
    ...(inlineTaskBody ? { LOOP_TASK_BODY: taskBody } : {}),
    LOOP_TASK_BODY_MODE: inlineTaskBody ? 'inline' : 'task_file',
    LOOP_TASK_FILE: taskFile,
    LOOP_TASK_FILE_REL: path.relative(root, taskFile),
    LOOP_RUN_ID: runId,
    ...extra
  };
}

function shouldRetryDispatch(result, retry, attempt) {
  const maxAttempts = retry?.maxAttempts ?? 1;
  if (attempt >= maxAttempts) return false;
  if (!result || result.exitCode === 0) return false;
  if (result.canceled) return false;
  const classification = dispatchFailureClassification(result, retry);
  if (classification.requiresHumanAction || classification.recoverableRuntime) return false;
  const retryExitCodes = retry?.retryExitCodes;
  return !retryExitCodes || retryExitCodes.includes(result.exitCode);
}

function delay(ms, signal) {
  if (!ms || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

function taskPlanningEnv(root, taskContract, acceptancePlan, devPlan) {
  const env = {};
  if (taskContract?.file) {
    env.LOOP_TASK_CONTRACT_FILE = path.join(root, taskContract.file);
    env.LOOP_TASK_CONTRACT_FILE_REL = taskContract.file;
    const runtimeDir = taskRuntimeDirFor(root, taskContract.contract.queue, taskContract.contract.task_id);
    const runtimeDirRel = path.relative(root, runtimeDir);
    env.LOOP_TASK_RUNTIME_DIR = runtimeDir;
    env.LOOP_TASK_RUNTIME_DIR_REL = runtimeDirRel;
    env.LOOP_HUMAN_REVIEW_DECISION_FILE = path.join(runtimeDir, 'human_review_decision.json');
    env.LOOP_HUMAN_REVIEW_DECISION_FILE_REL = path.join(runtimeDirRel, 'human_review_decision.json');
    env.LOOP_HUMAN_REVISION_REQUEST_FILE = path.join(runtimeDir, 'human_revision_request.json');
    env.LOOP_HUMAN_REVISION_REQUEST_FILE_REL = path.join(runtimeDirRel, 'human_revision_request.json');
    env.LOOP_AMENDMENTS_DIR = path.join(runtimeDir, 'amendments');
    env.LOOP_AMENDMENTS_DIR_REL = path.join(runtimeDirRel, 'amendments');
    env.LOOP_LATEST_AMENDMENT_FILE = path.join(runtimeDir, 'amendments', 'latest.json');
    env.LOOP_LATEST_AMENDMENT_FILE_REL = path.join(runtimeDirRel, 'amendments', 'latest.json');
  }
  if (acceptancePlan?.file) {
    env.LOOP_ACCEPTANCE_PLAN_FILE = path.join(root, acceptancePlan.file);
    env.LOOP_ACCEPTANCE_PLAN_FILE_REL = acceptancePlan.file;
  }
  if (devPlan?.file) {
    env.LOOP_DEV_PLAN_FILE = path.join(root, devPlan.file);
    env.LOOP_DEV_PLAN_FILE_REL = devPlan.file;
  }
  if (devPlan?.checkpointsDir) {
    env.LOOP_CHECKPOINTS_DIR = path.join(root, devPlan.checkpointsDir);
    env.LOOP_CHECKPOINTS_DIR_REL = devPlan.checkpointsDir;
  }
  if (devPlan?.reviewsDir) {
    env.LOOP_REVIEWS_DIR = path.join(root, devPlan.reviewsDir);
    env.LOOP_REVIEWS_DIR_REL = devPlan.reviewsDir;
  }
  return env;
}

async function runDispatchWithRetry(root, options, queue, task, activeFile, runId, timeoutMs, runContext = {}) {
  const attempts = [];
  const retry = options.retry ?? {};
  const maxAttempts = retry.maxAttempts ?? 1;
  const retryDelayMs = retry.retryDelayMs ?? 0;
  // runContext.leaseHeld() proves the queue lease before anything that starts
  // a worker or writes task state; a paused runner whose lease expired used to
  // start its next attempt while another runner was taking the task over.
  const leaseHeld = async () => !runContext.leaseHeld || await runContext.leaseHeld();
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (!await leaseHeld()) break;
    runContext.progress?.emit('dispatch', 'running', `Running dispatcher attempt ${attempt}/${maxAttempts}`, {
      attempt,
      maxAttempts,
      dispatcher: options.dispatcher
    });
    const startedAt = new Date().toISOString();
    // Clamped as well as validated: library callers bypass loadQueueConfig.
    const heartbeatMs = Math.min(options.progressHeartbeatMs ?? 5 * 60 * 1000, MAX_TIMER_MS);
    const checkpointPollMs = Math.min(options.checkpointPollMs ?? 2000, MAX_TIMER_MS);
    let heartbeat = 0;
    let checkpointPollRunning = false;
    // Checkpoints already on disk when this attempt starts are history, not
    // progress: announcing them sent every earlier checkpoint again on each
    // run. A file is announced when it appears, or when its status changes
    // (a worker updating its own checkpoint until the batch is ready).
    const checkpointsDirForPoll = runContext.env?.LOOP_CHECKPOINTS_DIR;
    const knownCheckpoints = new Map();
    if (checkpointsDirForPoll) {
      for (const file of await listJson(checkpointsDirForPoll).catch(() => [])) {
        const info = await stat(path.join(checkpointsDirForPoll, file)).catch(() => null);
        knownCheckpoints.set(file, { mtimeMs: info?.mtimeMs ?? null, size: info?.size ?? null, status: undefined, preexisting: true });
      }
    }
    const heartbeatTimer = heartbeatMs > 0 ? setInterval(() => {
      heartbeat += 1;
      runContext.progress?.emit('dispatch', 'heartbeat', `Worker is still running (attempt ${attempt})`, {
        attempt,
        heartbeat,
        elapsedMs: Date.now() - Date.parse(startedAt)
      });
    }, heartbeatMs) : null;
    const checkpointsDir = runContext.env?.LOOP_CHECKPOINTS_DIR;
    const checkpointTimer = checkpointsDir && checkpointPollMs > 0 ? setInterval(async () => {
      if (checkpointPollRunning) return;
      checkpointPollRunning = true;
      try {
        for (const checkpointFile of await listJson(checkpointsDir)) {
          const info = await stat(path.join(checkpointsDir, checkpointFile)).catch(() => null);
          if (!info) continue;
          const known = knownCheckpoints.get(checkpointFile);
          if (known && known.mtimeMs === info.mtimeMs && known.size === info.size) continue;
          let checkpoint = null;
          try { checkpoint = await readJson(path.join(checkpointsDir, checkpointFile)); } catch { /* wait for the next valid checkpoint */ }
          if (!checkpoint) continue;
          const status = checkpoint?.status ?? null;
          knownCheckpoints.set(checkpointFile, { mtimeMs: info.mtimeMs, size: info.size, status, preexisting: known?.preexisting ?? false });
          // History touched during the attempt (the fence restores late
          // rewrites) is not progress; an unchanged status is not news.
          if (known?.preexisting || (known && known.status === status)) continue;
          runContext.progress?.emit('acceptance', 'checkpoint_update', checkpoint?.summary || `Worker wrote checkpoint ${checkpointFile}`, {
            attempt,
            checkpointFile,
            checkpointId: checkpoint?.checkpoint_id ?? null,
            checkpointStatus: checkpoint?.status ?? null,
            amendmentVersion: checkpoint?.amendment_version ?? null
          });
        }
      } finally {
        checkpointPollRunning = false;
      }
    }, checkpointPollMs) : null;
    const workerRecord = path.join(workerRecordsDir(root, queue, task.id), `${randomUUID()}.json`);
    await mkdir(path.dirname(workerRecord), { recursive: true });
    let result;
    try {
      result = await runCommand(options.dispatcher, {
        // Best effort: a task still runs when its worker cannot be recorded.
        onStart: (pid) => { try { recordWorker(workerRecord, pid, runId); } catch { /* e.g. a full disk */ } },
        cwd: runContext.cwd ?? root,
        env: {
          ...buildQueueEnv(root, queue, task, activeFile, runId, runContext.env ?? {}),
          ...(runContext.env?.LOOP_WORKER_OUTPUT_PREFIX ? { LOOP_WORKER_OUTPUT_PREFIX: runContext.env.LOOP_WORKER_OUTPUT_PREFIX + '.attempt' + attempt } : {}),
          LOOP_DISPATCH_RETRY_JSON: JSON.stringify(retry),
          LOOP_ATTEMPT: String(attempt),
          LOOP_MAX_ATTEMPTS: String(maxAttempts)
        },
        timeoutMs,
        signal: runContext.signal,
        cancelFile: path.join(taskRuntimeDirFor(root, queue, task.id), 'supersede_request.json')
      });
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (checkpointTimer) clearInterval(checkpointTimer);
      await rm(workerRecord, { force: true });
    }
    const failureClassification = dispatchFailureClassification(result, retry);
    attempts.push({
      attempt,
      startedAt,
      finishedAt: new Date().toISOString(),
      result,
      failureClassification
    });
    // After the lease is lost nothing else may be written for this task.
    if (runContext.signal?.aborted || !await leaseHeld()) break;
    // Observers run before any retry can change the workspace again.
    await runContext.afterAttempt?.(attempt, result);
    const dispatchStatus = failureClassification.recoverableRuntime
      ? 'interrupted'
      : result.exitCode === 0
        ? 'passed'
        : failureClassification.requiresHumanAction ? 'needs_human_action' : 'failed';
    runContext.progress?.emit('dispatch', dispatchStatus, `Dispatcher attempt ${attempt} exited ${result.exitCode}`, {
      attempt,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      failureCategory: failureClassification.category,
      matchedPattern: failureClassification.matchedPattern
    });
    if (runContext.signal?.aborted) break;
    // A handoff must be adjudicated before any retry, including nonzero exits.
    if (await exists(runContext.env?.LOOP_CONTEXT_HANDOFF_FILE ?? '') || !shouldRetryDispatch(result, retry, attempt)) break;
    // A checkpoint may precede its handoff. Reuse final judgement's effective
    // review selection so resolved historical blockers do not veto retries.
    if (!await leaseHeld() || await runContext.hasBlockingCheckpoints?.()) break;
    runContext.progress?.emit('dispatch', 'retry_wait', `Waiting ${retryDelayMs}ms before retry`, {
      attempt,
      retryDelayMs
    });
    await delay(retryDelayMs, runContext.signal);
    if (runContext.signal?.aborted) break;
  }
  return attempts;
}

async function runPreflight(root, config, timeoutMs) {
  if (!config) return null;
  const cli = path.join(PACKAGE_ROOT, 'bin', 'loop-engineering.mjs');
  return runCommand(`${shellQuote(process.execPath)} ${shellQuote(cli)} run --config ${shellQuote(config)} --root ${shellQuote(root)} --json`, {
    cwd: root,
    timeoutMs
  });
}

// Content/mode identity for Git-managed source paths (never mtimes). Bounded
// observation returns unknown when it cannot complete, not a fabricated diff.
async function registeredVerificationWait(root, task, ticket) {
  if (!ticket || verificationWaitErrors(ticket).length) return null;
  try { return verifiedWait(ticket, await supervisedStatus(root, task.id)); } catch { return null; }
}

// Continuation progress requires observed content changes, exact-path changes
// against a runner baseline, newly accepted bound milestones, or a finite
// verified native local-job wait. Worker prose and mtimes are not proof.
// A run that only re-checked finished work changes nothing. After
// maxIdleContinuations such runs in a row the task stops for a human review
// instead of running (and paying for) another round of the same tests. An
// optional maxProjectContinuations (off by default) also stops a task after
// that many continuations since its last review.
async function judgeContinuationProgress(root, task, devPlan, priorFiles, retry = {}, workChanged = null, runStartedMs = 0, proofs = {}) {
  const limit = (value, fallback) => Number.isSafeInteger(value) && value >= 0 ? value : fallback;
  const maxIdle = limit(retry?.maxIdleContinuations, 3);
  const maxContinuations = limit(retry?.maxProjectContinuations, 0);
  let written = [];
  const filesChanged = new Set();
  let waitingVerification = null;
  if (priorFiles && devPlan?.checkpointsDir) {
    written = (await checkpointSummary(root, devPlan)).files.filter(file => !priorFiles.has(file));
    for (const file of written) {
      const checkpoint = await readJson(path.join(root, file)).catch(() => null);
      for (const name of await claimedChanges(proofs.workRoot ?? root, Array.isArray(checkpoint?.files_changed) ? checkpoint.files_changed : [],
        proofs.before, proofs.after, { runStartedMs: proofs.observedFromMs ?? runStartedMs, runtimeDir: path.join(root, 'runtime'), workRoot: proofs.workRoot ?? root })) filesChanged.add(name);
      if (checkpoint?.status === 'in_progress' && proofs.allowWait !== false) waitingVerification = await registeredVerificationWait(root, task, checkpoint.verification_wait);
    }
  }
  const acceptedMilestones = proofs.acceptedMilestones ?? [];
  const observedSourceChange = proofs.observeAll === true && proofs.before?.complete && proofs.after?.complete && proofs.before.digest !== proofs.after.digest;
  // A run without a checkpoint of its own is judged by the no-progress rule.
  // It made progress if the workspace measurably changed (git) or a file it
  // claims was modified during the run.
  const idle = written.length > 0 && workChanged !== true && !observedSourceChange && filesChanged.size === 0 && acceptedMilestones.length === 0 && !waitingVerification;
  const idleContinuations = idle ? Number(task.idleContinuationCount ?? 0) + 1 : written.length > 0 ? 0 : Number(task.idleContinuationCount ?? 0);
  const continuations = Number(task.continuationsSinceReview ?? 0) + 1;
  let stopReason = null;
  if (proofs.configured === true && (!proofs.before?.complete || !proofs.after?.complete) && workChanged === null && !waitingVerification && !acceptedMilestones.length) {
    stopReason = 'Content observation is incomplete; do not infer no changes. Register narrower progress.paths or resolve the observation error before continuing.';
  } else if (maxIdle > 0 && idleContinuations >= maxIdle) {
    stopReason = `The last ${idleContinuations} runs changed no files (their checkpoints only re-checked the work), but none marked the task complete: it looks finished, or stuck on something the worker cannot do.`;
  } else if (maxContinuations > 0 && continuations >= maxContinuations) {
    stopReason = `The task continued ${continuations} times since its last review without being marked complete.`;
  }
  return { checkpoints: written, filesChanged: [...filesChanged], workChanged, observedSourceChange, acceptedMilestones, waitingVerification, observationComplete: Boolean(proofs.before?.complete && proofs.after?.complete), idle, idleContinuations, continuations, stopReason };
}

export async function runQueueOnce(root, options) {
  const queue = normalizeLoopId(options.queue);
  const budgetPolicy = contextPolicy(options.retry);
  await ensureQueueDirs(root, queue);
  await reconcileProjectGates(root, { queue });
  let progressTask = null;
  let progressRunId = null;
  let stopSummaryTimer = null;
  const liveProgressNotifications = [];
  let liveProgressChain = Promise.resolve();
  // Time spent sending live progress notifications (they run in order, and
  // the run waits for them before it ends).
  const liveProgressStats = { count: 0, sent: 0, ms: 0 };
  const progress = createProgressRecorder((event) => {
    if (typeof options.onProgress === 'function') options.onProgress(event);
    if (progressTask && options.progressNotifyCommand) {
      liveProgressChain = liveProgressChain.then(async () => {
        const started = Date.now();
        const result = await notifyLiveQueueProgress(root, queue, progressTask, event, options, progressRunId).catch((err) => ({
          outcome: 'error',
          error: err instanceof Error ? err.message : String(err)
        }));
        if (result?.outcome !== 'not_a_milestone' && result?.outcome !== 'not_configured') {
          liveProgressStats.count += 1;
          if (result?.outcome === 'sent') liveProgressStats.sent += 1;
          liveProgressStats.ms += Date.now() - started;
        }
        return result;
      });
      liveProgressNotifications.push(liveProgressChain);
    }
  });
  if (!options.dispatcher || typeof options.dispatcher !== 'string') {
    throw new Error('run-queue requires --dispatcher.');
  }
  // A dispatcher script that does not exist would fail the task it takes;
  // say so before taking one (queue-init's default names a script to write).
  // The first word after node (and its flags) is the script.
  const dispatcherScript = options.dispatcher.match(/^\s*node(?:\s+(?:-[^\s]+|'-[^']*'|"-[^"]*"))*\s+(?:'([^-'][^']*)'|"([^-"][^"]*)"|([^\s'"-][^\s'"]*\.(?:mjs|cjs|js)))(?:\s|$)/);
  // A flag that takes a separate value (-e code, -r module, --import x) makes
  // the script ambiguous: leave such a dispatcher to run as written.
  const ambiguousFlags = /\s(?:-[epr]|--(?:eval|print|require|import|loader|experimental-loader|input-type))(?:\s|$)/.test(options.dispatcher);
  const scriptPath = dispatcherScript && !ambiguousFlags ? (dispatcherScript[1] ?? dispatcherScript[2] ?? dispatcherScript[3]) : null;
  // Only a plain path, checked where it runs: a path built by the shell ($VAR,
  // ~) or run inside a task worktree is left to the dispatcher itself.
  if (scriptPath && !/[$~%`]/.test(scriptPath) && !worktreeEnabled(options) && !(await exists(path.resolve(root, scriptPath)))) {
    throw new Error(`Dispatcher script ${scriptPath} does not exist: write it (it runs one task with the LOOP_TASK_FILE and related environment described in README "Queue Runner") or set "dispatcher" in the queue config. No task was taken.`);
  }
  // Library callers bypass loadQueueConfig and the CLI checks, and a lease
  // derived from a short timeoutMs used to slip under the minimum.
  const leaseMs = Math.min(Math.max(options.leaseMs ?? options.timeoutMs ?? 30 * 60 * 1000, MIN_QUEUE_LEASE_MS), MAX_TIMER_MS);
  const pause = await readQueuePause(root, queue);
  if (pause) {
    progress.emit('queue', 'paused', `Queue ${queue} is paused${pause.pausedAt ? ` since ${pause.pausedAt}` : ''}; no task was taken (queue-resume continues it)`, { queue });
    return { processed: false, queue, status: 'paused', exitCode: 0, pausedAt: pause.pausedAt ?? null, progress: progress.events };
  }
  const providerHold = await readProviderHold(root, queue);
  if (providerHold) {
    progress.emit('queue', 'provider_hold', `Queue ${queue} waits for the worker's usage limit until ${providerHold.until}; no task was taken`, { queue, until: providerHold.until });
    return { processed: false, queue, status: 'provider_hold', exitCode: 0, holdUntil: providerHold.until, progress: progress.events };
  }
  progress.emit('queue', 'locking', `Acquiring queue lock for ${queue}`, {
    queue,
    leaseMs
  });
  const lockResult = await acquireQueueLock(root, queue, leaseMs);
  if (!lockResult.acquired) {
    progress.emit('queue', 'locked', `Queue ${queue} is already locked`, {
      queue,
      expiresAt: lockResult.lock?.expiresAt ?? null
    });
    return {
      processed: false,
      queue,
      status: 'locked',
      exitCode: 2,
      lock: lockResult.lock ?? null,
      progress: progress.events
    };
  }
  // queue-pause may have landed between the check above and the lock:
  // check again now that no other runner can start, and take nothing.
  const pausedSinceCheck = await readQueuePause(root, queue);
  if (pausedSinceCheck) {
    await releaseQueueLock(root, queue, lockResult.lock);
    progress.emit('queue', 'paused', `Queue ${queue} is paused${pausedSinceCheck.pausedAt ? ` since ${pausedSinceCheck.pausedAt}` : ''}; no task was taken (queue-resume continues it)`, { queue });
    return { processed: false, queue, status: 'paused', exitCode: 0, pausedAt: pausedSinceCheck.pausedAt ?? null, progress: progress.events };
  }
  // So may a hold from the run that held the lock before.
  const heldSinceCheck = await readProviderHold(root, queue);
  if (heldSinceCheck) {
    await releaseQueueLock(root, queue, lockResult.lock);
    progress.emit('queue', 'provider_hold', `Queue ${queue} waits for the worker's usage limit until ${heldSinceCheck.until}; no task was taken`, { queue, until: heldSinceCheck.until });
    return { processed: false, queue, status: 'provider_hold', exitCode: 0, holdUntil: heldSinceCheck.until, progress: progress.events };
  }
  // Operator-configured progress paths that cannot be observed would fail
  // every task taken: take none until the configuration is fixed.
  // (With worktrees the task runs in a fresh checkout, observed at dispatch.)
  if (options.progress && !worktreeEnabled(options)) {
    const probe = await snapshotWork(root, options.progress);
    if (!probe.complete) {
      await releaseQueueLock(root, queue, lockResult.lock);
      const reason = `progress.paths cannot be observed (${probe.error}); narrow them or raise maxFiles/maxBytes in the queue config`;
      progress.emit('queue', 'progress_unobservable', `Queue ${queue}: ${reason}; no task was taken`, { queue });
      return { processed: false, queue, status: 'progress_unobservable', exitCode: 2, reason, progress: progress.events };
    }
  }

  // Renew the lease while this runner works, so preflight, retries and
  // verification that outlast leaseMs are not reclaimed and re-executed.
  // If another runner has taken the lock (our lease expired or was reclaimed),
  // stop the worker: the other runner now owns this queue and will recover
  // the task, so continuing would run the same task twice at once.
  // Only one renewal runs at a time, and the lock is released only after the
  // in-flight one has finished, so a renewal can never write the lock back
  // after it was released.
  const leaseAbort = new AbortController();
  const loseLease = () => {
    if (leaseAbort.signal.aborted) return;
    leaseAbort.abort();
    progress.emit('queue', 'lease_lost', stopSignal.aborted
      ? `Queue ${queue} runner is stopping; the task stays active for the next run to recover`
      : `Queue ${queue} lock was taken by another runner; stopping this run`, { queue });
  };
  // A stop signal (an unloaded scheduled job, Ctrl+C) ends this run like a
  // lost lease: no retry, no judgement, the task stays in active/ and the
  // next runner recovers it, instead of judging the killed worker as failed.
  const onStop = () => loseLease();
  if (stopSignal.aborted) loseLease();
  else stopSignal.addEventListener('abort', onStop, { once: true });
  let renewalInFlight = null;
  // The lease this runner can prove: the expiry it wrote last. A renewal that
  // could not run (the reclaim mutex is busy: another runner is judging this
  // lease, or a filesystem error) proves nothing, so once validUntil has
  // passed the lease counts as lost even though the lock file still names
  // this runner; another runner may be removing it right now.
  let validUntil = Date.parse(lockResult.lock.expiresAt);
  const renewLease = () => {
    const startedAt = Date.now();
    renewalInFlight = renewQueueLock(root, queue, lockResult.lock, leaseMs).then((held) => {
      if (held === false) loseLease();
      else if (held === true) validUntil = startedAt + leaseMs;
      // A renewal that could not run proves nothing: once the last proven
      // expiry has passed, stop the worker instead of waiting for a later
      // tick that might find the lock taken over.
      else if (Date.now() >= validUntil) loseLease();
      return held;
    }).catch(() => {
      if (Date.now() >= validUntil) loseLease();
      return null;
    }).finally(() => { renewalInFlight = null; });
    return renewalInFlight;
  };
  const leaseRenewal = setInterval(() => {
    if (!renewalInFlight) renewLease();
  }, leaseRenewalIntervalMs(leaseMs));
  leaseRenewal.unref();
  // Every write to the task's shared state after dispatch (secrets, source
  // impact, reviews, judgement, revision request, the final move) first
  // checks that this runner still owns the queue. assertLease is a read-only
  // check; confirmLease renews the lease under the reclaim mutex, so the
  // irreversible move that follows it happens inside a fresh lease.
  const leaseLostError = () => Object.assign(new Error(`Queue ${queue} lock was lost to another runner`), { code: 'queue_lease_lost' });
  const assertLease = async () => {
    if (!leaseAbort.signal.aborted && (Date.now() >= validUntil || !sameQueueLock(await readQueueLock(root, queue), lockResult.lock))) loseLease();
    if (leaseAbort.signal.aborted) throw leaseLostError();
  };
  const confirmLease = async () => {
    while (renewalInFlight) await renewalInFlight;
    if (!leaseAbort.signal.aborted && await renewLease() === null) await assertLease();
    if (leaseAbort.signal.aborted) throw leaseLostError();
  };

  try {
    // Holding this newly acquired lock proves no previous runner owns a valid
    // queue lease. Any task left in active/ is therefore an orphan from an
    // interrupted parent runner. Requeue it immediately so existing
    // checkpoints can be reviewed and execution can resume in this tick.
    const recoveryReason = lockResult.reclaimedLock?.reason === 'dead_owner_pid'
      ? 'dead_queue_lock_owner_pid'
      : 'queue_lock_reacquired_with_active_task';
    const orphanRecovered = await withRouteLock(root, queue, () => recoverOrphanActive(root, queue, recoveryReason, {
      ...options,
      onLeftoverWorker: (taskId, state) => progress.emit('queue', `leftover_worker_${state}`, state === 'stopped'
        ? `Stopped the worker a previous runner left running for ${taskId}`
        : `The worker a previous runner left for ${taskId} could not be stopped; the task waits`, { queue, taskId })
    }));
    if (orphanRecovered.length > 0) {
      progress.emit('queue', 'orphan_recovered', `Recovered ${orphanRecovered.length} orphan active task(s)`, {
        queue,
        count: orphanRecovered.length,
        tasks: orphanRecovered.map((entry) => entry.taskId)
      });
    }
    // `staleActiveMs` is accepted for compatibility but no longer acts: the
    // orphan recovery above already moved every active/ task (requeued with
    // a bounded orphanRecoveryCount, or failed as orphan_recovery_exhausted),
    // so an age-based pass would never find anything. Kept in results as [].
    const staleRecovered = [];
    let inboxFile = await nextQueuedTaskFile(root, queue);
    let task = null;
    const quarantined = [];
    while (inboxFile) {
      try {
        task = await readJson(inboxFile);
        // A readable file that is not a task would throw after it is moved to
        // active/ and be recovered as an orphan again and again.
        if (!task || typeof task !== 'object' || Array.isArray(task)) throw new Error('queued task is not a JSON object');
        safeTaskId(task.id);
        break;
      } catch (error) {
        task = null;
        quarantined.push(await quarantineQueueFile(root, queue, inboxFile, `unreadable queued task: ${error instanceof Error ? error.message : String(error)}`));
        inboxFile = await nextQueuedTaskFile(root, queue);
      }
    }
    if (quarantined.length) {
      progress.emit('queue', 'quarantined', `Quarantined ${quarantined.length} unreadable queued task file(s)`, { queue, files: quarantined });
    }
    if (!inboxFile) {
      const localWait = (await orderedInboxEntries(root, queue)).some(entry => entry.task?.verificationWait);
      progress.emit('queue', localWait ? 'verification_wait' : 'empty', localWait ? `Queue ${queue} waits for registered local verification; no worker dispatched` : `Queue ${queue} has no queued tasks`, {
        queue
      });
      return {
        processed: false,
        queue,
        status: localWait ? 'verification_wait' : 'empty',
        exitCode: 0,
        staleRecovered,
        orphanRecovered,
        progress: progress.events
      };
    }

    const runId = `${isoStamp()}_${task.id}`;
    // Continuing work, not a new start: a continuation, a recovery from an
    // interruption, or a cooldown retry.
    const taskIsContinuation = ['project_continued', 'recovered'].includes(lastTaskTransition(task))
      || (lastTaskTransition(task) === 'requeued' && Boolean(task.runtimeBlockedRetriedAt) && task.runtimeBlockedRetriedAt === task.requeuedAt);
    progressTask = task;
    progressRunId = runId;
    const activeFile = path.join(queueSubdirFor(root, queue, 'active'), path.basename(inboxFile));
    const claimed = await withRouteLock(root, queue, async () => {
      if (!(await exists(inboxFile))) return false;
      await rename(inboxFile, activeFile);
      return true;
    });
    if (!claimed) return { processed: false, queue, status: 'empty', exitCode: 0, progress: progress.events };
    progress.emit('queue', 'activated', `Activated task ${task.id}: ${task.title}`, {
      queue,
      taskId: task.id,
      title: task.title,
      continuation: taskIsContinuation,
      taskPath: path.relative(root, activeFile)
    });

    // Progress summaries while the task runs (checked every minute, sent per
    // progressSummaryIntervalMs; the window survives continuation runs).
    let summaryChecking = null;
    const checkSummary = (flags = {}) => {
      if (summaryChecking) return summaryChecking;
      summaryChecking = maybeSendProgressSummary(root, queue, task, options, flags).catch(() => null).finally(() => { summaryChecking = null; });
      return summaryChecking;
    };
    const summaryIntervalMs = progressSummaryIntervalMs(options);
    const summaryTimer = summaryIntervalMs && options.progressNotifyCommand ? setInterval(() => checkSummary({ inRun: true }), Math.min(60_000, summaryIntervalMs)) : null;
    summaryTimer?.unref?.();
    // A task that starts again (not a continuation) starts a new window.
    void checkSummary({ reset: !taskIsContinuation });
    // Called after the queue lock is released: a run shorter than the check
    // timer still counts, but only for a task that goes on (a finished or
    // waiting task is reported by its terminal notification).
    stopSummaryTimer = async () => {
      if (summaryTimer) clearInterval(summaryTimer);
      // Not awaited: a slow notify command must not hold up the end of the
      // run (or the next one); the summary lock keeps sends one at a time.
      if (!summaryChecking && await findTaskFile(root, queue, task.id, ['inbox']).catch(() => null)) void checkSummary();
    };

    const startedAt = new Date().toISOString();
    const runPath = path.join(queueSubdirFor(root, queue, 'runs'), `${runId}.json`);
    const timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
    let finalStatus = 'unknown';
    let destination = queueSubdirFor(root, queue, 'failed');
    let exitCode = 1;
    let preflight = null;
    let dispatch = null;
    let dispatchAttempts = [];
    let businessReplanFailure = null;
    let worktree = null;
    let worktreeInspection = null;
    let verification = [];
    let taskContract = null;
    let acceptancePlan = null;
    let devPlan = null;
    let integrityProject = null;
    let integrityBefore = null;
    let launchCheckpointId = null;
    let launchPlan = null;
    let queueSettingsBefore = null;
    let recoveryExhausted = false;
    let providerResetAt = null;
    let providerResetReported = false;
    let providerResetCapped = null;
    let providerResetFar = null;
    let workerUnavailable = null;
    // Where the run's time goes (milliseconds per phase, summed over repeats).
    const runStartedMs = Date.now();
    const phaseMs = {};
    const timed = async (name, work) => {
      const started = Date.now();
      try { return await work(); } finally { phaseMs[name] = (phaseMs[name] ?? 0) + (Date.now() - started); }
    };
    const runTimings = () => ({
      totalMs: Date.now() - runStartedMs,
      phases: { ...phaseMs },
      checkpoints: checkpoints?.count ?? null,
      reviewedCheckpoints: acceptanceReviews?.count ?? null,
      progressNotifications: { ...liveProgressStats }
    });
    // What the judgement needs to know about the project after the run.
    const projectRunContext = async () => {
      const after = integrityBefore ? await projectIntegritySnapshots(root, integrityProject).catch(() => null) : null;
      const reviewVerdictMissing = await missingItemVerdict(root, task);
      const projectItemSubmission = await taskItemSubmission(root, task);
      // The queue's own settings (limits, retries, time per run) are the
      // operator's: a change during the run is reported like project records.
      const settingsAfter = queueSettingsBefore ? await queueSettingsDigests(root, queue) : null;
      const settingsIssues = queueSettingsBefore ? Object.keys({ ...queueSettingsBefore, ...settingsAfter }).filter((file) => queueSettingsBefore[file] !== settingsAfter[file]).map((file) => `the retry or continuation limits in ${file} were changed (if you changed them yourself, approve)`) : [];
      return { integrityIssues: [...settingsIssues, ...await projectIntegrityIssuesAll(root, integrityBefore, after, task).catch((error) => [`the project records could not be compared (${error instanceof Error ? error.message : String(error)})`])], pendingReconciliation: (integrityProject ? after?.projects?.[integrityProject]?.reconciliation?.pending : 0) ?? 0, reviewVerdictMissing, projectItemSubmission };
    };
    let checkpoints = null;
    let acceptanceReviews = null;
    let finalJudgement = null;
    let revisionRequest = null;
    let contextUsage = null;
    let priorAcceptedMilestoneIds = null;
    let priorKnownMilestoneIds = [];
    let invalidCheckpointBaseline = false;
    let priorCheckpointCount = null;
    let priorCheckpointFiles = null;
    let continuationProgress = null;
    let workBefore = null;
    let sourceBefore = null;
    let sourceSnapshot = null;
    let sourceSnapshotFile = null;
    let observedFromMs = null;
    let progressPauseReason = null;
    let priorPlannedCheckpointCount = null;
    let businessPolicy = null;
    let businessSelection = null;
    let businessImpact = null;
    let sourceImpactRecorded = false;
    let sourceImpactObserveError = null;
    let verificationPolicy = null;
    let contextHandoff = null;
    let handoffProgressFingerprint = null;
    const contextPrefix = path.join(taskRuntimeDirFor(root, queue, task.id), runId);

    try {
      const planningStarted = Date.now();
      taskContract = await writeTaskContract(root, queue, task, {
        unchangedRevision: unchangedLocalRevision,
        riskLevel: options.riskLevel,
        riskReasons: options.riskReasons,
        requiresHumanGate: options.requiresHumanGate
      });
      progress.emit('planning', 'task_contract', `Wrote task contract (${taskContract.contract.risk_level})`, {
        taskId: task.id,
        artifact: taskContract.file,
        riskLevel: taskContract.contract.risk_level,
        requiresHumanGate: taskContract.contract.requires_human_gate
      });
      acceptancePlan = await writeAcceptancePlan(root, queue, task, taskContract, {
        acceptanceCritics: options.acceptanceCritics
      });
      progress.emit('planning', 'acceptance_plan', 'Wrote acceptance plan', {
        taskId: task.id,
        artifact: acceptancePlan.file,
        critics: acceptancePlan.plan.critic_profile?.critics?.length ?? 0,
        automationChecks: acceptancePlan.plan.automation.length,
        manualChecks: acceptancePlan.plan.manual_review.length
      });
      devPlan = await writeDevPlan(root, queue, task, taskContract, acceptancePlan);
      // The id this run is dispatched with is never handed out again, even if
      // the run ends without a judgement (see lib/checkpoint-fence.mjs).
      phaseMs.planning = Date.now() - planningStarted;
      launchPlan = devPlan.plan;
      launchCheckpointId = launchPlan.checkpoint_schema?.checkpoint_id ?? null;
      if (devPlan.plan.checkpoint_schema?.checkpoint_id) await reserveCheckpointId(taskRuntimeDirFor(root, queue, task.id), `${devPlan.plan.checkpoint_schema.checkpoint_id}.json`, { runId });
      integrityProject = task.itemReview?.project ?? (await gateProjectMetadata(root, task, null).catch(() => null))?.project_id ?? null;
      // A run bound to a project is checked against it; any other run
      // against every configured project (its worker can reach them all).
      integrityBefore = await projectIntegritySnapshots(root, integrityProject).catch(() => null);
      queueSettingsBefore = await queueSettingsDigests(root, queue);
      // Load the outcome policy once, before the pre-dispatch review, and act
      // on that copy: the review opens or closes the grandfathering epoch
      // from it, and the post-dispatch check below compares its digest.
      businessPolicy = await loadOutcomeConfig(root, task.id);
      const priorReviews = await timed('preDispatchReview', () => writeAcceptanceReviews(root, queue, task, taskContract, acceptancePlan, devPlan,
        { persist: false, beforeDispatch: true, outcomePolicy: businessPolicy, fence: { runStartedAt: startedAt, runId } }));
      invalidCheckpointBaseline = priorReviews.reviews.some(review => review.invalidCheckpoint === true);
      // What the worker reads first instead of the checkpoint history.
      const currentStateFile = await writeCurrentState(root, queue, task, taskContract, acceptancePlan, devPlan, priorReviews);
      if (businessPolicy?.config.mode === 'enforce') {
        // Outcome verification, input digests and source impact read the main
        // workspace; a worktree worker's edits would never be verified.
        if (worktreeEnabled(options)) {
          const error = new Error('business_outcome_unsupported: business outcome enforcement does not support worktree queues; disable the worktree or set the outcome mode to shadow');
          error.code = 'business_outcome_unsupported';
          error.reason = 'worktree_queue';
          throw error;
        }
        validateCommittedBusinessPlan(devPlan.plan);
        verificationPolicy = await loadSupervisedConfig(root, task.id);
        const effective = selectEffectiveAcceptanceReviews(devPlan.plan, priorReviews, taskContract.contract);
        const accepted = [];
        for (const r of effective.filter(r => r.status === 'accepted')) {
          accepted.push(await readJson(path.join(root, r.checkpointFile)));
        }
        businessSelection = selectOutcomeBatch(businessPolicy.config, accepted);
        businessImpact = await beginSourceImpact(root, task.id, businessSelection.batch.id, runId, businessPolicy.config.verification_scopes);
      }

      // A recovered run resumes work whose checkpoints were never judged: what
      // the interrupted run wrote is this run's progress, not its baseline.
      // Recovery is bounded by retry.runtimeRecoveryMaxAttempts.
      const resumingUnjudgedRun = lastTaskTransition(task) === 'recovered';
      priorKnownMilestoneIds = (priorReviews?.reviews ?? []).filter(r => !r.invalidCheckpoint).map(r => r.milestoneId ?? r.checkpointId).filter(Boolean);
      priorAcceptedMilestoneIds = invalidCheckpointBaseline || resumingUnjudgedRun ? null
        : acceptedMilestoneIds(devPlan.plan, priorReviews, taskContract.contract);
      priorCheckpointCount = resumingUnjudgedRun ? null : (await checkpointSummary(root, devPlan)).count;
      priorCheckpointFiles = new Map(priorReviews.reviews.map(review =>
        [review.checkpointFile ?? review.file, review.checkpointDigest]));
      priorPlannedCheckpointCount = devPlan.plan.checkpoints?.length ?? null;
      progress.emit('planning', 'dev_plan', 'Wrote development plan', {
        taskId: task.id,
        artifact: devPlan.file,
        checkpointsDir: devPlan.checkpointsDir,
        plannedCheckpoints: devPlan.plan.checkpoints.length
      });
      if (options.preflightConfig) {
        progress.emit('preflight', 'running', `Running preflight ${options.preflightConfig}`, {
          config: options.preflightConfig
        });
      }
      preflight = await runPreflight(root, options.preflightConfig, Math.min(timeoutMs, 3 * 60 * 1000));
      if (preflight) {
        progress.emit('preflight', preflight.exitCode === 0 ? 'passed' : 'failed', `Preflight exited ${preflight.exitCode}`, {
          exitCode: preflight.exitCode,
          timedOut: preflight.timedOut
        });
      } else {
        progress.emit('preflight', 'skipped', 'No preflight configured');
      }
      const supersede = await currentSupersedeRequest(root, queue, task);
      const supersedeFile = path.join(taskRuntimeDirFor(root, queue, task.id), 'supersede_request.json');
      if (supersede) {
        finalStatus = 'superseded';
        progress.emit('queue', 'superseded', 'A newer loop request replaced this task at a safe checkpoint', {
          taskId: task.id,
          artifact: path.relative(root, supersedeFile)
        });
      } else if (preflight && preflight.exitCode !== 0) {
        finalStatus = 'blocked_preflight';
        exitCode = 2;
      } else {
        const humanInputContextFile = await prepareHumanInputContext(root, queue, task.id);
        const resumeFile = contextPrefix + '.resume.json';
        await writeJson(resumeFile, { version: 1, workspaceRoot: root, taskId: task.id, generation: task.runtimeSessionGeneration ?? 0, previousRun: task.runPath ?? null, previousHandoff: task.contextHandoffFile ?? null, contract: taskContract.file, devPlan: devPlan.file, acceptancePlan: acceptancePlan.file, checkpointsDir: devPlan.checkpointsDir, currentState: currentStateFile, instruction: currentStateFile ? 'Read currentState first (current plan, open items, pending amendments, latest evidence index), then the handoff; open older checkpoints only for a specific detail. Verify pending external action outcomes before replay; preserve authority and amendments.' : 'Read only the latest relevant checkpoint and handoff. Verify pending external action outcomes before replay; preserve authority and amendments.' });
        const runContext = {
          env: {
            ...taskPlanningEnv(root, taskContract, acceptancePlan, devPlan),
            // The workspace root, in every mode (not one inherited from an
            // outer run): the handoff writer resolves paths from it, as the runner does.
            LOOP_ROOT: root,
            ...(currentStateFile ? { LOOP_CURRENT_STATE_FILE: path.join(root, currentStateFile), LOOP_CURRENT_STATE_FILE_REL: currentStateFile } : {}),
            // A project item review run proves itself with a one-time token.
            ...(task.itemReview ? { LOOP_ITEM_REVIEW_TOKEN: (await issueItemReviewToken(root, task, runId, queue)) ?? '' } : {}),
            LOOP_BUSINESS_OUTCOME_INSTRUCTIONS: businessSelection ? outcomeInstructions(businessPolicy, { ...businessSelection.batch, kind: 'business' }) : '',
            LOOP_BUSINESS_BATCH_JSON: businessSelection ? JSON.stringify(businessSelection.batch) : '',
            LOOP_SOURCE_IMPACT_JSON: businessImpact ? JSON.stringify({scopes: businessImpact.state.scopes, required: businessImpact.state.required}) : '',
            LOOP_SESSION_GENERATION: String(task.runtimeSessionGeneration ?? 0),
            LOOP_CONTEXT_POLICY: JSON.stringify(budgetPolicy),
            LOOP_TURN_TIMEOUT_MS: String(timeoutMs),
            LOOP_RESUME_FILE: resumeFile,
            LOOP_CONTEXT_HANDOFF_FILE: contextPrefix + '.handoff.json',
            LOOP_CONTEXT_USAGE_FILE: contextPrefix + '.usage.json',
            LOOP_WORKER_OUTPUT_PREFIX: contextPrefix,
            LOOP_EXECUTION_TARGET_JSON: options.executionTarget
              ? JSON.stringify(options.executionTarget)
              : '',
            LOOP_HUMAN_INPUT_CONTEXT_FILE: humanInputContextFile,
            LOOP_HUMAN_INPUT_CONTEXT_FILE_REL: path.relative(root, humanInputContextFile)
          },
          progress
        };
        // Preflight can take minutes; prove the lease before creating the
        // worktree or starting a worker.
        await assertLease();
        if (finalStatus === 'unknown' && worktreeEnabled(options)) {
          progress.emit('worktree', 'creating', 'Creating task worktree', {
            taskId: task.id
          });
          worktree = await prepareWorktree(root, queue, task, runId, options.worktree);
          if (worktree.setup.exitCode !== 0) {
            finalStatus = 'worktree_failed';
            exitCode = 1;
            progress.emit('worktree', 'failed', 'Worktree setup failed', {
              taskId: task.id,
              exitCode: worktree.setup.exitCode
            });
          } else {
            progress.emit('worktree', 'ready', `Prepared worktree ${worktree.pathRel}`, {
              taskId: task.id,
              path: worktree.pathRel,
              branch: worktree.branch
            });
            runContext.cwd = worktree.path;
            runContext.env = {
              ...runContext.env,
              LOOP_ROOT: root,
              LOOP_WORKTREE_PATH: worktree.path,
              LOOP_WORKTREE_PATH_REL: worktree.pathRel,
              LOOP_WORKTREE_BRANCH: worktree.branch
            };
          }
        }
        if (finalStatus === 'unknown' && await exists(supersedeFile)) {
          finalStatus = 'superseded';
        }
        if (finalStatus === 'unknown') {
          const workRoot = worktree?.path ?? root;
          // Operator-configured paths must be observable (a config error stops
          // before a paid run); otherwise an unobservable workspace is unknown.
          // Files modified before this point (a fresh worktree's checkout) are
          // not the worker's changes.
          observedFromMs = Date.now();
          const outputs = [task.body, ...(taskContract.contract.amendments ?? []).map(item => item.instruction)]
            .flatMap(instruction => requestedFiles(instruction).map(file => file.name));
          sourceBefore = await observeWork(workRoot, options.progress ?? null, null, outputs);
          if (options.progress && !sourceBefore.complete) {
            // A configuration fault every task would hit (limits, invalid
            // paths): pause the queue (an operator's own pause stands) so the
            // other tasks wait. A passing glitch fails only this task.
            if (/limit exceeded|invalid bounded|progress\.paths must/.test(String(sourceBefore.error))) {
              progressPauseReason = `progress.paths cannot be observed (${sourceBefore.error}); narrow them or raise maxFiles/maxBytes, then queue-resume`;
              await writeJsonExclusive(queuePauseFile(root, queue), { version: 1, pausedAt: new Date().toISOString(), reason: progressPauseReason }).catch(() => {});
            }
            throw new Error('Progress observation incomplete; register narrower operator-owned progress.paths before dispatch' + (progressPauseReason ? ' (the queue is paused)' : '') + ': ' + sourceBefore.error);
          }
          // Whole-work change is measured in git (HEAD plus changed files);
          // elsewhere the snapshot only checks the files a checkpoint claims.
          workBefore = sourceBefore.complete && sourceBefore.git ? sourceBefore.digest : null;
          sourceSnapshotFile = path.join(taskRuntimeDirFor(root, queue, task.id), runId + '.work-before.json');
          await writeJson(sourceSnapshotFile, sourceBefore);
          sourceSnapshot = { file: sourceSnapshotFile, sha256: createHash('sha256').update(await readFile(sourceSnapshotFile)).digest('hex') };
          // LOOP_ROOT stays the workspace root (handoff paths resolve from it);
          // the observed work folder (a worktree) is LOOP_WORK_ROOT.
          runContext.env = { ...runContext.env, LOOP_WORK_ROOT: workRoot, LOOP_WORK_SNAPSHOT_FILE: sourceSnapshotFile,
            // Lets the worker's preflight check its claims the way acceptance
            // will. Business outcomes are proven by their flow, not by claims.
            LOOP_WORK_PROGRESS_JSON: businessPolicy?.config.mode === 'enforce' ? '' : JSON.stringify(options.progress ?? null) };
          const dispatchStarted = Date.now();
          const retryReviewBefore = phaseMs.retryReview ?? 0;
          dispatchAttempts = await runDispatchWithRetry(root, options, queue, task, activeFile, runId, timeoutMs, {
            ...runContext,
            signal: leaseAbort.signal,
            leaseHeld: async () => {
              try { await assertLease(); return true; } catch (error) { if (error?.code === 'queue_lease_lost') return false; throw error; }
            },
            afterAttempt: async (attempt) => {
              if (!businessImpact) return;
              try {
                await observeSourceImpact(root, businessImpact, attempt);
              } catch (error) {
                sourceImpactObserveError ??= error;
                progress.emit('verification', 'source_impact_failed', error.message, { taskId: task.id, attempt });
              }
            },
            hasBlockingCheckpoints: async () => {
              const reviews = await timed('retryReview', () => writeAcceptanceReviews(root, queue, task, taskContract, acceptancePlan, devPlan, { fence: { runStartedAt: startedAt, runId, workRoot: worktree?.path ?? root, sourceBefore, sourceSnapshot, progress: options.progress, priorFiles: priorCheckpointFiles } }));
              return selectEffectiveAcceptanceReviews(devPlan.plan, reviews, taskContract.contract)
                .some((review) => review.status === 'blocked');
            }
          });
          // The worker's own time, without the reviews between retries.
          phaseMs.dispatch = (phaseMs.dispatch ?? 0) + (Date.now() - dispatchStarted) - ((phaseMs.retryReview ?? 0) - retryReviewBefore);
          dispatch = dispatchAttempts[dispatchAttempts.length - 1]?.result ?? null;
          await assertLease();
          await destroyConsumedHumanInputSecrets(root, queue, task.id);
          let dispatchClassification = dispatchAttempts[dispatchAttempts.length - 1]?.failureClassification ?? null;
          const usageReport = await readBoundedJson(contextPrefix + '.usage.json');
          if (usageReport?.taskId === task.id && usageReport.runId === runId && usageReport.generation === (task.runtimeSessionGeneration ?? 0) && usageReport.attempt === dispatchAttempts.at(-1)?.attempt) contextUsage = usageReport.usage;
          const handoff = await readBoundedJson(contextPrefix + '.handoff.json');
          if (!dispatch?.canceled && await exists(contextPrefix + '.handoff.json')) {
            const handoffValid = validHandoff(handoff, { taskId: task.id, runId, generation: task.runtimeSessionGeneration ?? 0, attempt: dispatchAttempts.at(-1)?.attempt });
            const proof = handoffValid ? await handoffCheckpoint(handoff, { root, checkpointsDir: path.join(root, devPlan.checkpointsDir), taskId: task.id, runId }) : { valid: false };
            if (!handoffValid || !proof.valid) {
              const errors = handoffValid ? ['checkpoint is missing, outside the checkpoint directory, or not bound to this task/run']
                : handoffErrors(handoff, { taskId: task.id, runId, generation: task.runtimeSessionGeneration ?? 0, attempt: dispatchAttempts.at(-1)?.attempt });
              dispatchClassification = { category: 'handoff_invalid', recoverableRuntime: false, requiresHumanAction: false, errors,
                message: 'Handoff validation failed: ' + errors.join('; ') };
              dispatchAttempts[dispatchAttempts.length - 1].failureClassification = dispatchClassification;
              progress.emit('worker', 'handoff_invalid', dispatchClassification.message, { taskId: task.id });
              finalStatus = 'runtime_blocked';
            } else {
              contextHandoff = handoff;
              if (proof.blocked || handoff.blockers.length || handoff.pendingActions.length) finalStatus = 'needs_human_input';
              else if (dispatch?.exitCode === 0 && !dispatchClassification?.requiresHumanAction) {
                handoffProgressFingerprint = proof.progressFingerprint;
                // The fingerprint only catches exact repeats; a worker that
                // varies a log path or timestamp each turn would otherwise
                // start a new paid session every tick forever.
                const maxHandoffs = Number(options.retry?.maxContextHandoffs ?? 10);
                const projectSpec = task.projectId && !task.backlogItemId && !task.itemReview
                  ? await readJson(projectConfigPathFor(root, task.projectId)).catch(() => null) : null;
                // Only where relay can carry the project on (an in-progress
                // acceptance ledger): elsewhere no bound task could advance it either.
                // ...and only for a task from a full conversation source: one
                // from elsewhere (CLI, a source without a message id) could
                // not be given a bound item from its conversation either.
                const fullSource = Boolean(task.source?.channel && task.source?.target && task.source?.account && task.source?.message_id);
                const relayRuns = projectSpec && fullSource ? await projectRelayRuns(root, projectSpec, queue) : false;
                const unboundLimit = relayRuns ? unboundProjectHandoffLimit(task, projectSpec, queue, options.retry) : null;
                if (!handoffProgressFingerprint || (task.contextHandoffProgress ?? []).includes(handoffProgressFingerprint)
                  || unboundLimit !== null || Number(task.contextHandoffCount ?? 0) >= maxHandoffs) {
                  finalStatus = 'runtime_blocked';
                  const limitReached = Number(task.contextHandoffCount ?? 0) >= maxHandoffs;
                  dispatchClassification = { category: limitReached ? 'handoff_limit_reached' : unboundLimit !== null ? 'handoff_scope_required' : 'handoff_progress_invalid', recoverableRuntime: false, requiresHumanAction: false,
                    message: limitReached ? 'Context handoff limit reached (' + maxHandoffs + '); review progress before continuing.'
                      : unboundLimit !== null ? `Project task has handed off ${unboundLimit} times without a backlog item binding; split it into a bounded item with independent acceptance before continuing.`
                      : 'Context handoff has empty or already-used verification; no new progress was proven.' };
                } else dispatchClassification = { category: 'context_handoff', recoverableRuntime: true, requiresHumanAction: false };
                dispatchAttempts[dispatchAttempts.length - 1].failureClassification = dispatchClassification;
              }
            }
          }
          if (dispatch?.canceled) {
            finalStatus = 'superseded';
          } else if (finalStatus !== 'unknown') {
            // Invalid handoffs or unresolved authority/actions fail closed.
          } else if (dispatchClassification?.requiresHumanAction) {
            finalStatus = 'needs_human_input';
            // The worker program cannot start: every queued task would stop
            // the same way, so the queue pauses until a person fixes it.
            const unavailable = ['ENOENT', 'EACCES'].includes(claudeWorkerSummary(dispatch?.stdout)?.loopWorkerUnavailable) ? claudeWorkerSummary(dispatch?.stdout).loopWorkerUnavailable : null;
            if (unavailable) {
              workerUnavailable = unavailable;
              // Only when not already paused: an operator's pause and reason stand.
              await writeJsonExclusive(queuePauseFile(root, queue), { version: 1, pausedAt: new Date().toISOString(), reason: `Claude Code cannot start (${unavailable}); fix it, then queue-resume` }).catch(() => {});
            }
          } else if (dispatchClassification?.recoverableRuntime) {
            const recoveryCount = Number(task.runtimeRecoveryCount ?? 0);
            const recoveryMax = Number(options.retry?.runtimeRecoveryMaxAttempts ?? 2);
            finalStatus = dispatchClassification.category === 'context_handoff' || recoveryCount < recoveryMax ? 'runtime_interrupted' : 'runtime_blocked';
            recoveryExhausted = finalStatus === 'runtime_blocked';
            // A usage limit does not lift with a quick retry: wait for its
            // reset (from the worker's report, else an hour), and hold the
            // queue so other tasks do not hit it in turn.
            // Only the Claude worker's structured report counts (plain text
            // such as a test printing "usage limit reached" does not hold a
            // queue); the reset is bounded to a day.
            const workerSummary = claudeWorkerSummary(dispatch?.stdout);
            if (dispatchClassification.category === 'provider_usage_limit' && workerSummary?.loopProviderInterruption === 'usage_limit') {
              const reported = Date.parse(String(workerSummary.loopProviderResetAt ?? ''));
              const latest = Date.now() + 24 * 60 * 60 * 1000;
              providerResetReported = Number.isFinite(reported) && reported > Date.now();
              // A reset beyond a day (a weekly limit) is checked again after a
              // day; those checks do not use up the 6 waits.
              // (Within a week: a later time counts as a normal wait.)
              providerResetFar = providerResetReported && reported > latest ? new Date(reported).toISOString() : null;
              // At most 8 such checks in a row (a reset that keeps moving away,
              // such as a rolling window, then counts as a normal wait).
              providerResetCapped = providerResetFar && reported <= Date.now() + 8 * 24 * 60 * 60 * 1000 && Number(task.usageLimitCappedChecks ?? 0) < 8 ? providerResetFar : null;
              providerResetAt = new Date(Number.isFinite(reported) && reported > Date.now() ? Math.min(reported, latest) : Date.now() + 60 * 60 * 1000).toISOString();
              finalStatus = 'runtime_blocked';
              recoveryExhausted = true;
              await writeJson(providerHoldPath(root, queue), { version: 1, until: providerResetAt, reason: 'provider_usage_limit', taskId: task.id, at: new Date().toISOString() }).catch(() => {});
            }
          } else if (dispatch?.exitCode === 0 && worktreeEnabled(options)) {
            verification = await timed('verification', () => runVerifyCommands(options.worktree?.verifyCommands ?? [], worktree.path, timeoutMs, progress,
              'verification', options.worktree?.isolatedVerification ? {
                ...options.worktree.isolatedVerification,
                evidenceBase: path.join(taskRuntimeDirFor(root, queue, task.id), 'verification-evidence')
              } : null));
            const verifyOk = verification.every((entry) => entry.result.exitCode === 0);
            finalStatus = verifyOk ? 'completed' : 'verify_failed';
          } else {
            if (dispatch?.exitCode === 0) {
              finalStatus = 'completed';
            } else if (dispatchClassification?.requiresHumanAction) {
              finalStatus = 'needs_human_input';
            } else {
              finalStatus = 'failed';
            }
          }
        }
        worktreeInspection = await inspectWorktree(worktree);
        if (worktreeInspection) {
          progress.emit('worktree', worktreeInspection.dirty ? 'dirty' : 'clean', `Inspected worktree (${worktreeInspection.dirty ? 'changes present' : 'no changes'})`, {
            taskId: task.id,
            dirty: worktreeInspection.dirty
          });
        }
      }
      // Record source-impact obligations for every dispatched turn, including
      // failed, interrupted and timed-out ones, so a later revert cannot drop them.
      let sourceImpactError = null;
      await assertLease();
      if (businessImpact && dispatchAttempts.length > 0) {
        try {
          sourceImpactRecorded = true;
          // Record the final state even if a per-attempt observation failed.
          await finishSourceImpact(root, businessImpact).catch((error) => { sourceImpactObserveError ??= error; });
          if (sourceImpactObserveError) throw sourceImpactObserveError;
        } catch (error) {
          sourceImpactError = error;
          if (finalStatus !== 'completed') {
            verification.push({ result: { exitCode: 1 }, businessOutcomeError: error.message });
            progress.emit('verification', 'source_impact_failed', error.message, { taskId: task.id });
          }
        }
      }
      if (finalStatus === 'completed') {
        // The run was planned, instructed and (not) grandfathered under the
        // outcome policy loaded before dispatch. If the policy changed during
        // the turn (including none or shadow -> enforce), this run's evidence
        // was produced under different rules: fail it closed and let the next
        // run start from the new policy.
        let policyAfter;
        try {
          policyAfter = (await loadOutcomeConfig(root, task.id))?.sha256 ?? null;
        } catch (error) {
          policyAfter = `invalid (${error.message})`;
        }
        const policyBefore = businessPolicy?.sha256 ?? null;
        if (policyAfter !== policyBefore) {
          const message = `business_outcome_policy_changed: the outcome policy changed during the worker turn (before dispatch: ${policyBefore ?? 'none'}, after: ${policyAfter ?? 'none'}); the next run uses the new policy`;
          finalStatus = 'verify_failed';
          verification.push({ result: { exitCode: 1 }, businessOutcomeError: message });
          progress.emit('verification', 'business_outcome_failed', message, { taskId: task.id });
        }
      }
      if (businessSelection && finalStatus === 'completed') {
        try {
          if (sourceImpactError) throw sourceImpactError;
          await verifyOutcomeBoundary(root, taskRuntimeDirFor(root, queue, task.id), task.id, runId,
            businessSelection.batch, businessPolicy.sha256, verificationPolicy?.sha256 ?? null);
        } catch (error) {
          finalStatus = 'verify_failed';
          verification.push({ result: { exitCode: 1 }, businessOutcomeError: error.message });
          progress.emit('verification', 'business_outcome_failed', error.message, { taskId: task.id });
        }
      }
      // Judge durable post-dispatch plans, not cached launch-time objects.
      await assertLease();
      taskContract = { ...taskContract, contract: await readJson(path.join(root, taskContract.file)) };
      acceptancePlan = { ...acceptancePlan, plan: await readJson(path.join(root, acceptancePlan.file)) };
      devPlan = { ...devPlan, plan: await readJson(path.join(root, devPlan.file)) };
      checkpoints = await checkpointSummary(root, devPlan);
      await reconcileHumanInputGates(root, queue, task.id);
      progress.emit('acceptance', 'checkpoint_summary', `Collected ${checkpoints.count} checkpoint(s)`, {
        taskId: task.id,
        count: checkpoints.count,
        files: checkpoints.files
      });
      if (finalStatus === 'superseded') {
        const requestFile = path.join(taskRuntimeDirFor(root, queue, task.id), 'supersede_request.json');
        const request = await readJson(requestFile).catch(() => ({}));
        acceptanceReviews = { count: 0, accepted: 0, revise: 0, blocked: 0, reviews: [] };
        const judgementFile = path.join(taskRuntimeDirFor(root, queue, task.id), 'final_judgement.json');
        const judgement = {
          version: 1,
          task_id: task.id,
          outcome: 'superseded',
          requires_human_gate: false,
          // An operator cancel stops the task without a replacement.
          reasons: [String(request.reason ?? '').startsWith('dropped_by_change_') ? `Change ${String(request.reason).slice('dropped_by_change_'.length)} dropped this task's item; the client no longer wants it.`
            : request.kind === 'operator_stop' ? `An operator stopped this task${request.reason ? ` (${request.reason})` : ''}.`
            : request.reason === 'replaced_by_project_item' ? 'A project backlog item took over this task\'s work.' : 'A newer loop request replaced this active task.'],
          next_actions: String(request.reason ?? '').startsWith('dropped_by_change_')
            ? ['Nothing to continue: the item was dropped by the change request.']
            : request.kind === 'operator_stop'
            ? ['Nothing to continue: requeue the task to run it again.']
            : [`Continue with replacement task ${request.replacementTaskId ?? 'recorded in supersede_request.json'}.`],
          supersede_request: path.relative(root, requestFile),
          replacement_task_id: request.replacementTaskId ?? null
        };
        // What the stopped worker changed in project records still gets
        // reported (the replacement would take it as its baseline).
        const { integrityIssues } = await projectRunContext().catch(() => ({ integrityIssues: [] }));
        if (integrityIssues.length) {
          judgement.integrity_issues = integrityIssues;
          judgement.reasons.push(...integrityIssues.map((issue) => `During this run ${issue}, outside the review and decision path.`));
          judgement.next_actions.unshift('Check these project record changes; undo any that were not legitimate.');
        }
        await writeJson(judgementFile, judgement);
        finalJudgement = { judgement, file: path.relative(root, judgementFile) };
      } else {
        acceptanceReviews = await timed('acceptanceReview', () => writeAcceptanceReviews(root, queue, task, taskContract, acceptancePlan, devPlan, { fence: { runStartedAt: startedAt, runId, workRoot: worktree?.path ?? root, sourceBefore, sourceSnapshot, progress: options.progress, priorFiles: priorCheckpointFiles } }));
      }
      progress.emit('acceptance', 'reviewed', `Acceptance reviewed ${acceptanceReviews.count} checkpoint(s)`, {
        taskId: task.id,
        count: acceptanceReviews.count,
        accepted: acceptanceReviews.accepted,
        revise: acceptanceReviews.revise,
        blocked: acceptanceReviews.blocked
      });
      await assertLease();
      const judgementStarted = Date.now();
      if (!finalJudgement) finalJudgement = await writeFinalJudgement(root, queue, task, taskContract, acceptancePlan, devPlan, checkpoints, acceptanceReviews, {
          fence: true,
          runId,
          assignedCheckpointId: launchCheckpointId,
          launchPlan,
          priorCheckpointFiles,
          itemReview: Boolean(task.itemReview),
          ...(await projectRunContext()),
        dispatchStatus: finalStatus,
        priorAcceptedMilestoneIds,
        invalidCheckpointBaseline,
        priorCheckpointCount,
        priorPlannedCheckpointCount,
        dispatchFailureClassification: dispatchAttempts[dispatchAttempts.length - 1]?.failureClassification ?? businessReplanFailure,
        verificationFailed: verification.some((entry) => entry.result.exitCode !== 0)
      });
      phaseMs.finalJudgement = (phaseMs.finalJudgement ?? 0) + (Date.now() - judgementStarted);
      if (finalJudgement.judgement.checkpoint_protocol_error) progress.emit('final-judge', 'checkpoint_protocol_error',
        finalJudgement.judgement.reasons[0], { taskId: task.id, ...finalJudgement.judgement.checkpoint_protocol_error });
      progress.emit('final-judge', finalJudgement.judgement.outcome, `Final judgement: ${finalJudgement.judgement.outcome}`, {
        taskId: task.id,
        artifact: finalJudgement.file,
        requiresHumanGate: finalJudgement.judgement.requires_human_gate
      });
      await assertLease();
      revisionRequest = finalStatus === 'superseded' ? null : await writeRevisionRequest(root, queue, task, taskContract, acceptancePlan, devPlan, finalJudgement, acceptanceReviews);
      if (revisionRequest) {
        progress.emit('revision', 'requested', `Revision request created with ${revisionRequest.request.revision_goals.length} goal(s)`, {
          taskId: task.id,
          artifact: revisionRequest.file,
          goals: revisionRequest.request.revision_goals.length,
          nextCheckpoint: revisionRequest.request.next_checkpoint?.suggested_id ?? null
        });
      }
      if (finalStatus !== 'superseded') finalStatus = judgedQueueStatus(finalStatus, finalJudgement?.judgement);
      if (finalStatus === 'project_in_progress') {
        const sourceAfter = sourceBefore ? await observeWork(worktree?.path ?? root, options.progress ?? null, sourceBefore) : null;
        const workAfter = sourceAfter?.complete && sourceAfter.git ? sourceAfter.digest : null;
        continuationProgress = await judgeContinuationProgress(root, task, devPlan, priorCheckpointFiles, options.retry,
          workBefore === null || workAfter === null ? null : workAfter !== workBefore, Date.parse(startedAt), {
            workRoot: worktree?.path ?? root, before: sourceBefore, after: sourceAfter, observedFromMs, observeAll: Boolean(options.progress), configured: Boolean(options.progress), allowWait: finalJudgement.judgement.coverage?.deferred_gates === 0,
            acceptedMilestones: finalJudgement.judgement.coverage?.deferred_gates === 0 && Array.isArray(priorAcceptedMilestoneIds) ? acceptedMilestoneIds(devPlan.plan, acceptanceReviews, taskContract.contract).filter(id => !priorAcceptedMilestoneIds.includes(id) && priorKnownMilestoneIds.includes(id)) : []
          });
        // An unfinished batch continues a bounded number of times
        // (retry.maxBatchContinuations, 12 by default) before a person looks.
        if (finalJudgement.judgement.batch_in_progress && !continuationProgress.stopReason) {
          const maxBatch = Number.isSafeInteger(options.retry?.maxBatchContinuations) && options.retry.maxBatchContinuations >= 0 ? options.retry.maxBatchContinuations : 12;
          const batchRuns = Number(task.batchContinuationCount ?? 0) + 1;
          continuationProgress.batchContinuations = batchRuns;
          if (maxBatch > 0 && batchRuns > maxBatch) continuationProgress.stopReason = `The batch stayed in_progress for ${batchRuns} runs without being marked ready_for_acceptance.`;
        }
        if (continuationProgress.stopReason) {
          const judgement = finalJudgement.judgement;
          // Waiting on an authorization needed now is not finished work: an
          // approval must not settle it. Stop as blocked so the gate pass asks
          // for the authorization instead of the task idling on.
          const waitingOnAuthorization = Number(judgement.coverage?.deferred_gates ?? 0) > 0;
          finalStatus = waitingOnAuthorization ? 'needs_human_input' : 'ready_for_human_review';
          judgement.outcome = waitingOnAuthorization ? 'blocked' : 'ready_for_human_review';
          if (waitingOnAuthorization) judgement.waiting_on_authorization = true;
          judgement.stopped_continuation = continuationProgress;
          if (judgement.batch_in_progress) {
            // Do not tell the operator to continue a batch the guard just stopped.
            judgement.next_actions = [];
            judgement.stopped_batch = judgement.batch_in_progress;
            delete judgement.batch_in_progress;
          }
          judgement.reasons = [...(judgement.reasons ?? []), continuationProgress.stopReason];
          judgement.next_actions = [waitingOnAuthorization
            ? 'Grant or refuse the authorization the latest checkpoint is waiting for; the task resumes once it is answered.'
            : 'Review the latest checkpoint: approve the task if it is done, or requeue it with the work that remains.', ...(judgement.next_actions ?? [])];
          await assertLease();
          await writeJson(path.join(root, finalJudgement.file), judgement);
          progress.emit('final-judge', 'continuation_stopped', continuationProgress.stopReason, { taskId: task.id, artifact: finalJudgement.file });
        }
      }
    } catch (err) {
      exitCode = 1;
      // A runner failure after dispatch must not lose the worker's source edits.
      // After a lost lease the task belongs to another runner: write nothing.
      if (err?.code === 'queue_lease_lost') {
        // Handled below.
      } else if (businessImpact && !sourceImpactRecorded) {
        sourceImpactRecorded = true;
        await finishSourceImpact(root, businessImpact).catch((error) => {
          progress.emit('verification', 'source_impact_failed', error.message, { taskId: task.id });
        });
      }
      if (err?.code === 'review_infrastructure') {
        finalStatus = 'runtime_error';
        businessReplanFailure = { category: err.code, reason: err.reason, requiresHumanAction: false, recoverableRuntime: false };
        progress.emit('runtime', 'review_infrastructure', err.message, { taskId: task.id, projectCompleted: false });
        dispatch = { exitCode: 1, timedOut: false, stdout: '', stderr: err.message };
      } else if (err?.code === 'business_replan_required' || err?.code === 'business_outcome_unsupported' || err?.code === 'source_impact_record_missing') {
        // No child was dispatched: do not invent a failed attempt or consume a retry.
        finalStatus = 'needs_human_input';
        businessReplanFailure = { category: err.code, reason: err.reason, message: err.message, requiresHumanAction: true, recoverableRuntime: false };
        progress.emit('planning', 'waiting_operator_selection', err.message, { taskId: task.id, projectCompleted: false });
      } else {
        finalStatus = 'runtime_error';
        progress.emit('runtime', 'failed', err instanceof Error ? err.message : String(err), { taskId: task.id });
        dispatch = { exitCode: 1, timedOut: false, stdout: '', stderr: err instanceof Error ? err.stack || err.message : String(err) };
      }
    }

    // Another runner owns the queue now and has recovered (or will recover)
    // this task. Do not write reviews or judgements, and do not move its
    // files: record only this run and stop.
    const leaseLostResult = async () => {
      const run = {
        version: 2, runId, queue, taskId: task.id, title: task.title, startedAt,
        finishedAt: new Date().toISOString(), status: stopSignal.aborted ? 'stopped' : 'lease_lost', leaseLost: true,
        dispatchAttempts: dispatchAttempts.map((attempt) => ({ attempt: attempt.attempt, startedAt: attempt.startedAt, finishedAt: attempt.finishedAt, result: compactCommandResult(attempt.result), failureClassification: attempt.failureClassification ?? null }))
      };
      await writeJson(runPath, run);
      if (stopSignal.aborted) {
        // This runner still owns the task: mark it, so recovering it does not
        // count as a crash (see recoverOrphanActive).
        const current = await readJson(activeFile).catch(() => null);
        if (current?.id === task.id) await writeJson(activeFile, { ...current, stoppedAt: run.finishedAt });
        progress.emit('queue', 'stopped', `Stopped task ${task.id}: the runner is stopping; the next run recovers it`, { queue, taskId: task.id });
        return { processed: true, queue, status: 'stopped', exitCode: 1, run, runPath: path.relative(root, runPath), progress: progress.events };
      }
      progress.emit('queue', 'lease_lost', `Stopped task ${task.id}: queue lock lost to another runner`, { queue, taskId: task.id });
      return { processed: true, queue, status: 'lease_lost', exitCode: 1, run, runPath: path.relative(root, runPath), progress: progress.events };
    };
    if (leaseAbort.signal.aborted) return await leaseLostResult();
    // Evidence written after dispatch must not escape runQueueOnce: that would
    // strand the task in active/, write no run record, and let orphan recovery
    // dispatch the worker again. Fail the task with its run recorded instead.
    let evidenceError = null;
    try {
      await assertLease();
      if (!checkpoints) checkpoints = await checkpointSummary(root, devPlan);
      if (!acceptanceReviews) acceptanceReviews = await timed('acceptanceReview', () => writeAcceptanceReviews(root, queue, task, taskContract, acceptancePlan, devPlan, { fence: { runStartedAt: startedAt, runId, workRoot: worktree?.path ?? root, sourceBefore, sourceSnapshot, progress: options.progress, priorFiles: priorCheckpointFiles } }));
      if (!finalJudgement) {
        finalJudgement = await writeFinalJudgement(root, queue, task, taskContract, acceptancePlan, devPlan, checkpoints, acceptanceReviews, {
          fence: true,
          runId,
          assignedCheckpointId: launchCheckpointId,
          launchPlan,
          priorCheckpointFiles,
          itemReview: Boolean(task.itemReview),
          ...(await projectRunContext()),
          dispatchStatus: finalStatus,
          priorAcceptedMilestoneIds,
          invalidCheckpointBaseline,
          priorCheckpointCount,
          priorPlannedCheckpointCount,
          dispatchFailureClassification: dispatchAttempts[dispatchAttempts.length - 1]?.failureClassification ?? businessReplanFailure,
          verificationFailed: verification.some((entry) => entry.result.exitCode !== 0)
        });
        finalStatus = judgedQueueStatus(finalStatus, finalJudgement?.judgement);
      }
      // Blockers and uncertain external actions reported only in a handoff
      // must reach the person who has to resolve them.
      if (finalJudgement?.judgement && contextHandoff && (contextHandoff.blockers?.length || contextHandoff.pendingActions?.length)) {
        const judgement = finalJudgement.judgement;
        judgement.handoff_blockers = contextHandoff.blockers;
        judgement.handoff_pending_actions = contextHandoff.pendingActions;
        judgement.reasons = [...(judgement.reasons ?? []),
          ...contextHandoff.blockers.map((item) => `Context handoff blocker: ${item}`),
          ...contextHandoff.pendingActions.map((item) => `External action with unknown outcome: ${item}`)];
        judgement.next_actions = [
          ...(contextHandoff.pendingActions.length ? [`Verify the outcome of ${contextHandoff.pendingActions.join('; ')} before any retry; never replay it blindly.`] : []),
          ...(contextHandoff.blockers.length ? [`Resolve: ${contextHandoff.blockers.join('; ')}.`] : []),
          ...(judgement.next_actions ?? [])];
        await writeJson(path.join(root, finalJudgement.file), judgement);
      }
      if (!revisionRequest) {
        await assertLease();
        revisionRequest = await writeRevisionRequest(root, queue, task, taskContract, acceptancePlan, devPlan, finalJudgement, acceptanceReviews);
      }
    } catch (error) {
      if (error?.code === 'queue_lease_lost') return await leaseLostResult();
      evidenceError = error instanceof Error ? error.message : String(error);
      finalStatus = 'runtime_error';
      progress.emit('runtime', 'failed', `Post-dispatch evidence failed: ${evidenceError}`, { taskId: task.id });
    }

    destination = ['project_in_progress', 'runtime_interrupted'].includes(finalStatus)
      ? queueSubdirFor(root, queue, 'inbox')
      : finalStatus === 'completed'
      ? queueSubdirFor(root, queue, 'done')
      : finalStatus === 'superseded' ? queueSubdirFor(root, queue, 'canceled')
      : queueSubdirFor(root, queue, 'failed');
    exitCode = ['completed', 'superseded', 'project_in_progress', 'runtime_interrupted'].includes(finalStatus) ? 0 : 1;

    const finishedAt = new Date().toISOString();
    const completedTask = {
      ...task,
      status: ['project_in_progress', 'runtime_interrupted'].includes(finalStatus) ? 'queued' : finalStatus,
      startedAt,
      finishedAt,
      attempts: (task.attempts ?? 0) + Math.max(dispatchAttempts.length, dispatch ? 1 : 0),
      runPath: path.relative(root, runPath)
    };
    // Requeue and authorization replies change the task transition. Keep the
    // assignment requirement across both until a new dispatch satisfies it.
    const judged = finalJudgement?.judgement;
    if (judged?.checkpoint_protocol_error) completedTask.batchCheckpointRequired = true;
    else if (judged?.dispatch_status === 'completed' && judged.outcome !== 'blocked') delete completedTask.batchCheckpointRequired;
    const delivered = judged?.checkpoint_protocol_error ? [] : acceptanceReviews?.reviews?.flatMap(review => review.deliveries ?? []) ?? [];
    if (delivered.length) completedTask.deliveredFileKeys = [...new Set([...(task.deliveredFileKeys ?? []), ...delivered])];
    // The submission closeout is used up once its run really ends: not when
    // the run was only interrupted or held by a usage limit (the runner tries
    // the same closeout again).
    if (task.itemSubmissionRecovery && !task.itemSubmissionRecovery.closedAt && !['runtime_interrupted', 'runtime_blocked'].includes(finalStatus)) {
      completedTask.itemSubmissionRecovery = { ...task.itemSubmissionRecovery, closedAt: finishedAt, closedByRun: path.relative(root, runPath) };
    }
    // A continuation goes behind tasks already waiting instead of running
    // again ahead of them on every tick (see nextQueuedTaskFile).
    if (['project_in_progress', 'runtime_interrupted'].includes(finalStatus)) completedTask.queueOrderAt = finishedAt;
    recordAuthorizationWait(completedTask, finalStatus === 'needs_human_input' &&
      finalJudgement?.judgement.waiting_on_authorization, finalJudgement?.judgement);
    // The before-snapshot served this run's preflight and judgement only.
    if (sourceSnapshotFile) await rm(sourceSnapshotFile, { force: true }).catch(() => {});
    if (continuationProgress?.waitingVerification && !continuationProgress.stopReason) completedTask.verificationWait = continuationProgress.waitingVerification;
    else delete completedTask.verificationWait;
    if (continuationProgress && !continuationProgress.stopReason) {
      completedTask.idleContinuationCount = continuationProgress.idleContinuations;
      completedTask.continuationsSinceReview = continuationProgress.continuations;
    } else if (finalStatus !== 'runtime_interrupted' && !(finalStatus === 'runtime_blocked' && recoveryExhausted)) {
      // Any other outcome (a stop, a question, a revision, completion) ends the
      // run of continuations: whatever resumes the task starts counting afresh.
      // A runtime interruption, or a block the scheduler retries after a
      // cooldown, resumes the same continuation and keeps them (otherwise a
      // worker that stalls and crashes in turn would never stop for a person).
      completedTask.idleContinuationCount = 0;
      completedTask.continuationsSinceReview = 0;
      completedTask.batchContinuationCount = 0;
    }
    if (finalStatus === 'project_in_progress') {
      completedTask.projectContinuedAt = finishedAt;
      // A batch continuation keeps its milestone (see writeDevPlan) and
      // counts toward retry.maxBatchContinuations.
      const batch = Boolean(finalJudgement?.judgement?.batch_in_progress);
      completedTask.continuationKind = batch ? 'batch' : 'project';
      completedTask.batchContinuationCount = batch ? Number(task.batchContinuationCount ?? 0) + 1 : 0;
      completedTask.projectContinuationCount = (task.projectContinuationCount ?? 0) + 1;
      completedTask.runtimeRecoveryCount = 0;
      completedTask.orphanRecoveryCount = 0;
      completedTask.contextHandoffCount = 0;
      completedTask.contextHandoffProgress = [];
      completedTask.sessionTickCount = Number(task.sessionTickCount ?? 0) + 1;
      const rotation = contextRotation(contextUsage, completedTask.sessionTickCount, budgetPolicy);
      completedTask.contextBudget = rotation;
      if (rotation.rotate) {
        completedTask.runtimeSessionGeneration = Number(task.runtimeSessionGeneration ?? 0) + 1;
        completedTask.sessionTickCount = 0;
        completedTask.sessionRotatedAt = finishedAt;
        completedTask.sessionRotationReason = rotation.reason;
      }
    }
    // The cause and the usage-limit streak describe this stop only: any other
    // outcome clears them, so a later stop is not labelled with an old cause.
    if (finalStatus !== 'runtime_interrupted' && !(finalStatus === 'runtime_blocked' && recoveryExhausted)) delete completedTask.runtimeInterruption;
    if (progressPauseReason) completedTask.queuePausedReason = progressPauseReason;
    else delete completedTask.queuePausedReason;
    if (workerUnavailable) completedTask.workerUnavailable = workerUnavailable;
    else delete completedTask.workerUnavailable;
    if (!providerResetAt || finalStatus !== 'runtime_blocked') { delete completedTask.usageLimitWaits; delete completedTask.usageLimitResetAt; delete completedTask.usageLimitResetReported; delete completedTask.usageLimitReportedResetAt; delete completedTask.usageLimitCappedChecks; }
    if (finalStatus === 'runtime_interrupted') {
      const normalHandoff = dispatchAttempts.at(-1)?.failureClassification?.category === 'context_handoff';
      completedTask.runtimeRecoveryCount = Number(task.runtimeRecoveryCount ?? 0) + (normalHandoff ? 0 : 1);
      if (normalHandoff) {
        completedTask.contextHandoffCount = Number(task.contextHandoffCount ?? 0) + 1;
        completedTask.contextHandoffProgress = [...(task.contextHandoffProgress ?? []), handoffProgressFingerprint];
      }
      completedTask.runtimeSessionGeneration = Number(task.runtimeSessionGeneration ?? 0) + 1;
      completedTask.sessionTickCount = 0;
      completedTask.runtimeInterruptedAt = finishedAt;
      completedTask.runtimeInterruption = dispatchAttempts[dispatchAttempts.length - 1]?.failureClassification ?? null;
    }
    // Interruptions that outlast their quick recoveries (an outage, a rate
    // limit) are tried again after a cooldown (retry.runtimeBlockedRetryDelaysMs,
    // 30 minutes then 2 hours by default) before the task waits for a person.
    if (finalStatus === 'runtime_blocked' && recoveryExhausted) {
      const delays = Array.isArray(options.retry?.runtimeBlockedRetryDelaysMs)
        ? options.retry.runtimeBlockedRetryDelaysMs.filter((value) => Number.isSafeInteger(value) && value > 0 && value <= 30 * 24 * 60 * 60 * 1000)
        : [30 * 60 * 1000, 2 * 60 * 60 * 1000];
      const retries = Number(task.runtimeBlockedRetries ?? 0);
      delete completedTask.runtimeBlockedResumePending;
      completedTask.runtimeBlockedReason = 'recovery_exhausted';
      completedTask.runtimeInterruption = dispatchAttempts[dispatchAttempts.length - 1]?.failureClassification ?? completedTask.runtimeInterruption ?? null;
      // A usage limit waits for its reset without using the outage budget
      // (up to 6 waits in a row, then a person looks).
      const usageWaits = providerResetAt ? Number(task.usageLimitWaits ?? 0) + (providerResetCapped ? 0 : 1) : 0;
      if (providerResetAt) completedTask.usageLimitWaits = usageWaits;
      if (providerResetAt && usageWaits <= 6) {
        completedTask.usageLimitResetAt = providerResetAt;
        completedTask.usageLimitResetReported = providerResetReported;
        if (providerResetFar) completedTask.usageLimitReportedResetAt = providerResetFar;
        else delete completedTask.usageLimitReportedResetAt;
        completedTask.usageLimitCappedChecks = Number(task.usageLimitCappedChecks ?? 0) + (providerResetCapped ? 1 : 0);
        completedTask.runtimeBlockedRetryAt = new Date(Date.parse(providerResetAt) + 60 * 1000).toISOString();
        await updateRuntimeRetryIndex(root, queue, (tasks) => { tasks[task.id] = completedTask.runtimeBlockedRetryAt; }).catch(() => {});
      } else if (!providerResetAt && retries < delays.length) {
        completedTask.runtimeBlockedRetries = retries + 1;
        completedTask.runtimeBlockedRetryAt = new Date(Date.parse(finishedAt) + delays[retries]).toISOString();
        await updateRuntimeRetryIndex(root, queue, (tasks) => { tasks[task.id] = completedTask.runtimeBlockedRetryAt; }).catch(() => {});
      } else {
        // No retry left: a stop like any other, so whatever resumes the task
        // (a person) starts counting afresh.
        delete completedTask.runtimeBlockedRetryAt;
        completedTask.idleContinuationCount = 0;
        completedTask.continuationsSinceReview = 0;
        completedTask.batchContinuationCount = 0;
      }
    } else {
      delete completedTask.runtimeBlockedRetryAt;
      delete completedTask.runtimeBlockedResumePending;
      delete completedTask.runtimeBlockedReason;
      // Progress resets the cooldown schedule.
      if (finalStatus === 'completed' || (finalStatus === 'project_in_progress' && continuationProgress && continuationProgress.idle === false)) { completedTask.runtimeBlockedRetries = 0; completedTask.usageLimitWaits = 0; }
    }
    // A handoff only describes the run that wrote it. Clear it otherwise, so
    // a later session is never pointed at an out-of-date nextAction.
    if (contextHandoff) completedTask.contextHandoffFile = path.relative(root, contextPrefix + '.handoff.json');
    else delete completedTask.contextHandoffFile;
    let completedFile = path.join(destination, path.basename(activeFile));
    // Claim the active file by moving it. If an operator canceled or parked
    // the task meanwhile, the file is gone and their copy stays authoritative
    // instead of a second copy being written to done/ or failed/.
    try {
      await confirmLease();
    } catch (error) {
      if (error?.code === 'queue_lease_lost') return await leaseLostResult();
      throw error;
    }
    // The move runs under the gate lock (queue lock -> gate lock), like every
    // operator move (cancel, requeue, park, resume, reply): none can land
    // between the claim and the final content. The content is staged first and
    // renamed over the claimed file, so nothing is written after the claim.
    // A task the run settled (done/) or continues (inbox/) no longer needs a
    // person: close its open gates, as queue-requeue and refresh do.
    // Only a settled task (done/) closes its gates. A task that continues
    // (inbox/) may still need the person: a gate raised during the run for
    // an authorization needed now must stay open so the next notify pass
    // parks the task and the reply is accepted; reconciliation supersedes
    // gates that are no longer valid.
    let closesGates = finalStatus === 'completed';
    if (closesGates) {
      delete completedTask.waitingGateId;
      delete completedTask.waitKind;
      delete completedTask.waitingSince;
    }
    let movedByOperator = false;
    let leaseLostAtMove = false;
    const finalMove = async () => {
      // Waiting for the gate lock can take a while; prove the lease again
      // right before the irreversible rename.
      try {
        await assertLease();
      } catch (error) {
        if (error?.code !== 'queue_lease_lost') throw error;
        leaseLostAtMove = true;
        return;
      }
      const staged = `${completedFile}.${process.pid}.${randomUUID()}.tmp`;
      await writeFileSynced(staged, `${JSON.stringify(completedTask, null, 2)}\n`);
      try {
        await rename(activeFile, completedFile);
      } catch (error) {
        await rm(staged, { force: true });
        if (error?.code !== 'ENOENT') throw error;
        movedByOperator = true;
        return;
      }
      await renameSynced(staged, completedFile);
      if (closesGates) {
        await closeWaitingGatesForTask(root, queue, task.id, 'superseded', 'task_completed');
      }
    };
    let gateLockUnavailable = false;
    // Keep the completion decision and move on the same side of every
    // delivery. Recover an interrupted append before reading its version.
    await withRouteLock(root, queue, async () => {
      if (await exists(activeFile)) {
        const live = await readJson(activeFile);
        const required = Number(live.amendmentCount ?? 0);
        if (required > Number(task.amendmentCount ?? 0)) {
          const checkpoint = acceptanceReviews?.reviews?.find(r => r.checkpointId === launchCheckpointId);
          const applied = checkpoint?.amendmentVersion ?? 0;
          completedTask.amendmentCount = required;
          completedTask.lastAmendmentAt = live.lastAmendmentAt;
          completedTask.lastAmendmentFile = live.lastAmendmentFile;
          const pending = finalJudgement?.judgement?.pending_amendment;
          const amendmentReview = finalStatus === 'ready_for_human_review' &&
            pending > Number(task.amendmentCount ?? 0) && applied >= Number(task.amendmentCount ?? 0);
          if ((finalStatus === 'completed' || amendmentReview) && applied !== required) {
            exitCode = 0;
            // Exactly one continuation per newly arrived version. A worker
            // still not confirming it next turn follows normal review rules.
            finalStatus = 'project_in_progress';
            if (finalJudgement?.judgement) {
              Object.assign(finalJudgement.judgement, {
                outcome: finalStatus,
                reasons: [`Checkpoint confirms version ${applied}; amendment ${required} still needs execution.`],
                next_actions: [`Apply amendment ${required} and confirm its version in the next checkpoint.`]
              });
              await assertLease();
              await writeJson(path.join(root, finalJudgement.file), finalJudgement.judgement);
            }
            closesGates = false;
            completedFile = path.join(queueSubdirFor(root, queue, 'inbox'), path.basename(activeFile));
            Object.assign(completedTask, { status: 'queued', continuationKind: 'project',
              projectContinuedAt: finishedAt, queueOrderAt: finishedAt });
            progress.emit('queue', 'amendment_pending', 'Continue with unconfirmed amendment ' + required,
              { queue, taskId: task.id, required, applied });
          }
        }
      }
      try {
        await withGateLock(root, queue, finalMove, { timeoutMs: RUNNER_GATE_LOCK_TIMEOUT_MS });
      } catch (error) {
        if (!isGateLockTimeout(error)) throw error;
        // A gate lock held by a live process for longer than the wait: move
        // anyway (the staged rename is still atomic) rather than throw and
        // leave the task in active/ to be dispatched a second time.
        gateLockUnavailable = true;
        progress.emit('queue', 'gate_lock_unavailable', `Gate lock still held after ${RUNNER_GATE_LOCK_TIMEOUT_MS} ms; finishing task ${task.id} without it`, { queue, taskId: task.id });
        await finalMove();
      }
    });
    progress.emit('queue', finalStatus === 'completed' ? 'completed' : finalStatus === 'project_in_progress' ? 'continued' : 'needs_attention', `Task finished with status ${finalStatus}`, {
      queue,
      taskId: task.id,
      status: finalStatus
    });
    if (leaseLostAtMove) return await leaseLostResult();

    const run = {
      version: 2,
      runId,
      queue,
      taskId: task.id,
      title: task.title,
      startedAt,
      finishedAt,
      status: finalStatus,
      ...(movedByOperator ? { movedByOperator: true } : {}),
      ...(gateLockUnavailable ? { gateLockUnavailable: true } : {}),
      ...(evidenceError ? { evidenceError } : {}),
      retry: options.retry ?? null,
      contextBudget: { policy: budgetPolicy, usage: contextUsage, handoff: contextHandoff ? path.relative(root, contextPrefix + '.handoff.json') : null },
      taskContract: taskContract ? {
        path: taskContract.file,
        riskLevel: taskContract.contract.risk_level,
        requiresHumanGate: taskContract.contract.requires_human_gate
      } : null,
      acceptancePlan: acceptancePlan ? {
        path: acceptancePlan.file,
        generatedBy: acceptancePlan.plan.generated_by,
        checks: {
          functional: acceptancePlan.plan.functional_checks.length,
          regression: acceptancePlan.plan.regression_checks.length,
          edgeCases: acceptancePlan.plan.edge_cases.length,
          negative: acceptancePlan.plan.negative_tests.length,
          manual: acceptancePlan.plan.manual_review.length,
          automation: acceptancePlan.plan.automation.length
        }
      } : null,
      devPlan: devPlan ? {
        path: devPlan.file,
        generatedBy: devPlan.plan.generated_by,
        checkpointsDir: devPlan.checkpointsDir,
        reviewsDir: devPlan.reviewsDir,
        plannedCheckpoints: devPlan.plan.checkpoints.length
      } : null,
      checkpoints,
      acceptanceReviews,
      finalJudgement: finalJudgement ? {
        path: finalJudgement.file,
        generatedBy: finalJudgement.judgement.generated_by,
        outcome: finalJudgement.judgement.outcome,
        dispatchStatus: finalJudgement.judgement.dispatch_status,
        evidenceDigest: finalJudgement.judgement.evidence_digest,
        integrityIssues: finalJudgement.judgement.integrity_issues,
        stoppedContinuation: finalJudgement.judgement.stopped_continuation,
        stoppedBatch: finalJudgement.judgement.stopped_batch,
        checkpointProtocolError: finalJudgement.judgement.checkpoint_protocol_error,
        invalidCheckpointBaseline: finalJudgement.judgement.invalid_checkpoint_baseline,
        requiresHumanGate: finalJudgement.judgement.requires_human_gate,
        reasons: finalJudgement.judgement.reasons,
        nextActions: finalJudgement.judgement.next_actions
      } : null,
      revisionRequest: revisionRequest ? {
        path: revisionRequest.file,
        generatedBy: revisionRequest.request.generated_by,
        status: revisionRequest.request.status,
        goals: revisionRequest.request.revision_goals.length,
        nextCheckpoint: revisionRequest.request.next_checkpoint?.suggested_id ?? null
      } : null,
      dispatchAttempts: dispatchAttempts.map((attempt) => ({
        attempt: attempt.attempt,
        failureClassification: attempt.failureClassification ?? null,
        result: compactCommandResult(attempt.result)
      })),
      dispatchFailureClassification: dispatchAttempts[dispatchAttempts.length - 1]?.failureClassification ?? businessReplanFailure,
      preflight: preflight ? compactCommandResult(preflight) : null,
      dispatch: dispatch ? compactCommandResult(dispatch) : null,
      worktree: worktree ? {
        enabled: true,
        path: worktree.pathRel,
        branch: worktree.branch,
        head: worktree.head,
        baseHead: worktree.baseHead ?? null,
        setup: worktree.setup,
        reused: Boolean(worktree.reused),
        inspection: worktreeInspection
      } : null,
      verification,
      staleRecovered,
      orphanRecovered,
      progress: progress.events,
      timings: runTimings(),
      taskPath: path.relative(root, completedFile),
      runPath: path.relative(root, runPath)
    };
    await writeJson(runPath, run);
    try {
      run.lineage = await queueLineage(root, queue, task.id, { currentRun: run });
    } catch (err) {
      run.lineage = {
        error: err instanceof Error ? err.message : String(err)
      };
    }
    await writeJson(runPath, run);

    if (options.notifyCommand && !movedByOperator) {
      const detail = run.finalJudgement?.checkpointProtocolError
        ? [...run.finalJudgement.reasons, ...run.finalJudgement.nextActions].join('\n')
        : dispatch?.stdout || dispatch?.stderr || preflight?.stdout || preflight?.stderr || '';
      // NUL cannot travel in a command line; drop it rather than lose the
      // notification and everything after it.
      const message = [
        `Loop queue task ${finalStatus}: ${task.title}`,
        `queue: ${queue}`,
        `run: ${run.runPath}`,
        trimTail(detail, 1200)
      ].filter(Boolean).join('\n').replace(/\0/g, '');
      run.notification = compactCommandResult(await runCommand(`${options.notifyCommand} ${shellQuote(message)}`, {
        cwd: root,
        timeoutMs: 60 * 1000
      }));
      await writeJson(runPath, run);
    }

    if (finalStatus === 'completed' && !movedByOperator) {
      try {
        run.projectRelay = await projectRelayNext(root, { queue, task, finalJudgement: finalJudgement?.judgement });
      } catch (error) {
        run.projectRelay = { error: error instanceof Error ? error.message : String(error) };
      }
      await writeJson(runPath, run);
    }

    const progressNotifications = await Promise.all(liveProgressNotifications);
    // The notifications finish last: record the run's full timings.
    run.timings = runTimings();
    // Merge into the file as it is now: queue-terminal-notify may have added
    // its record since this run wrote it.
    await (async () => {
      const current = await readJson(runPath).catch(() => null);
      await writeJson(runPath, current && typeof current === 'object' ? { ...current, timings: run.timings } : run);
    })().catch(() => {});
    return {
      processed: true,
      queue,
      status: finalStatus,
      exitCode,
      taskPath: path.relative(root, completedFile),
      runPath: path.relative(root, runPath),
      run,
      progress: progress.events,
      progressNotifications
    };
  } finally {
    stopSignal.removeEventListener('abort', onStop);
    clearInterval(leaseRenewal);
    await renewalInFlight;
    await releaseQueueLock(root, queue, lockResult.lock);
    if (stopSummaryTimer) await stopSummaryTimer().catch(() => {});
  }
}

export async function runQueueDrain(root, options) {
  const queue = normalizeLoopId(options.queue);
  const maxTasks = options.maxTasks ?? 100;
  if (!Number.isInteger(maxTasks) || maxTasks <= 0) {
    throw new Error('run-queue-drain maxTasks must be a positive integer.');
  }

  const runs = [];
  let stopReason = 'max_tasks';
  for (let index = 0; index < maxTasks && !stopSignal.aborted; index += 1) {
    const result = await runQueueOnce(root, options);
    if (result.status === 'locked') {
      stopReason = 'locked';
      return {
        queue,
        processed: runs.length,
        status: runs.length > 0 ? 'partial' : 'locked',
        stopReason,
        maxTasks,
        remaining: (await queueStatus(root, queue)).queued,
        exitCode: runs.some((run) => run.exitCode !== 0) ? 1 : 0,
        lock: result.lock ?? null,
        runs
      };
    }
    if (!result.processed) {
      stopReason = ['paused', 'provider_hold', 'verification_wait', 'progress_unobservable'].includes(result.status) ? result.status : 'empty';
      break;
    }
    runs.push(result);
  }

  const status = await queueStatus(root, queue);
  if (status.queued === 0 && !['paused', 'provider_hold', 'progress_unobservable'].includes(stopReason)) stopReason = 'empty';
  return {
    queue,
    processed: runs.length,
    status: stopReason === 'empty' ? 'drained' : ['paused', 'provider_hold', 'verification_wait', 'progress_unobservable'].includes(stopReason) ? stopReason : 'partial',
    stopReason,
    maxTasks,
    remaining: status.queued,
    exitCode: runs.some((run) => run.exitCode !== 0) || stopReason === 'progress_unobservable' ? 1 : 0,
    runs
  };
}
