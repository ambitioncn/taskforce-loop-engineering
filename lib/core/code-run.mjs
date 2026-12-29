// A code task from request to landed change.
import path from 'node:path';
import { normalizeLoopId } from './base.mjs';
import { enqueueTask } from './queue-store.mjs';
import { createProgressRecorder } from './progress.mjs';
import { runVerifyCommands } from './code-worktree.mjs';
import { codeTaskAutoflow, codeTaskFinish, stepError } from './code-task.mjs';
import { runQueueOnce } from './runner.mjs';

export async function codeTaskRun(root, queue, options = {}) {
  if (!options.confirmApply) {
    throw new Error('code-task-run requires --confirm-apply.');
  }
  if (!options.confirmCleanup) {
    throw new Error('code-task-run requires --confirm-cleanup.');
  }
  const normalized = normalizeLoopId(queue);
  const startedAt = new Date().toISOString();
  const errors = [];
  const steps = [];
  const progress = createProgressRecorder(options.onProgress);
  progress.emit('code-task-run', 'starting', `Starting code task run for queue ${normalized}`, {
    queue: normalized,
    title: options.title ?? null
  });

  const enqueued = await enqueueTask(root, {
    queue: normalized,
    title: options.title,
    task: options.task,
    file: options.file
  });
  const taskId = enqueued.task.id;
  progress.emit('enqueue', 'queued', `Queued task ${taskId}`, {
    taskId,
    artifact: enqueued.file
  });
  steps.push({
    name: 'enqueue',
    status: 'queued',
    ok: true,
    artifact: enqueued.file
  });

  let queueRun = null;
  try {
    queueRun = await runQueueOnce(root, {
      ...options.config,
      queue: normalized,
      timeoutMs: options.timeoutMs ?? options.config?.timeoutMs,
      leaseMs: options.config?.leaseMs,
      staleActiveMs: options.config?.staleActiveMs,
      retry: options.config?.retry,
      dispatcher: options.config?.dispatcher,
      preflightConfig: options.config?.preflightConfig,
      notifyCommand: options.config?.notifyCommand,
      worktree: options.config?.worktree,
      onProgress: (event) => progress.emit(event.phase, event.status, event.message, {
        ...event,
        source: 'run-queue'
      })
    });
    steps.push({
      name: 'run-queue',
      status: queueRun.status,
      ok: queueRun.processed && queueRun.status === 'completed',
      artifact: queueRun.runPath ?? null
    });
    if (!queueRun.processed || queueRun.status !== 'completed') {
      errors.push({
        step: 'run-queue',
        message: `Queue run did not complete successfully: ${queueRun.status}`
      });
    }
  } catch (err) {
    errors.push(stepError('run-queue', err));
    steps.push({ name: 'run-queue', status: 'error', ok: false });
  }

  let autoflow = null;
  if (errors.length === 0) {
    try {
      progress.emit('autoflow', 'running', `Preparing review artifacts for task ${taskId}`, {
        taskId,
        until: 'closeout'
      });
      autoflow = await codeTaskAutoflow(root, normalized, {
        config: options.config,
        taskId,
        until: 'closeout',
        force: options.force,
        timeoutMs: options.timeoutMs,
        allowDirty: options.allowDirty
      });
      steps.push({
        name: 'autoflow',
        status: autoflow.status,
        ok: autoflow.ok,
        artifacts: autoflow.artifacts
      });
      if (!autoflow.ok) {
        errors.push({ step: 'autoflow', message: `Autoflow did not complete successfully: ${autoflow.status}` });
      }
      progress.emit('autoflow', autoflow.ok ? 'passed' : 'failed', `Autoflow finished ${autoflow.status}`, {
        taskId,
        status: autoflow.status,
        artifacts: autoflow.artifacts
      });
    } catch (err) {
      errors.push(stepError('autoflow', err));
      steps.push({ name: 'autoflow', status: 'error', ok: false });
      progress.emit('autoflow', 'failed', err instanceof Error ? err.message : String(err), {
        taskId
      });
    }
  }

  let finish = null;
  if (errors.length === 0) {
    try {
      progress.emit('finish', 'running', `Applying reviewed patch and cleaning task ${taskId}`, {
        taskId
      });
      finish = await codeTaskFinish(root, normalized, {
        config: options.config,
        taskId,
        force: options.force,
        timeoutMs: options.timeoutMs,
        allowDirty: options.allowDirty,
        confirmApply: true,
        confirmCleanup: true
      });
      steps.push({
        name: 'finish',
        status: finish.status,
        ok: finish.ok,
        artifact: finish.finishFile
      });
      if (!finish.ok) {
        errors.push({ step: 'finish', message: `Finish did not complete successfully: ${finish.status}` });
      }
      progress.emit('finish', finish.ok ? 'passed' : 'failed', `Finish completed ${finish.status}`, {
        taskId,
        status: finish.status,
        artifact: finish.finishFile
      });
    } catch (err) {
      errors.push(stepError('finish', err));
      steps.push({ name: 'finish', status: 'error', ok: false });
      progress.emit('finish', 'failed', err instanceof Error ? err.message : String(err), {
        taskId
      });
    }
  }

  const verifyCommands = options.config?.worktree?.verifyCommands ?? [];
  const finalVerification = {
    status: 'skipped',
    ok: true,
    cwd: root,
    commands: []
  };
  if (errors.length === 0 && verifyCommands.length > 0) {
    finalVerification.status = 'running';
    finalVerification.commands = await runVerifyCommands(
      verifyCommands,
      root,
      options.timeoutMs ?? options.config?.timeoutMs,
      progress,
      'final-verification',
      options.config?.worktree?.isolatedVerification ? {
        ...options.config.worktree.isolatedVerification,
        evidenceBase: path.join(path.dirname(root), '.loop-isolation-evidence', taskId)
      } : null
    );
    finalVerification.ok = finalVerification.commands.every((entry) => entry.result.exitCode === 0);
    finalVerification.status = finalVerification.ok ? 'passed' : 'failed';
    steps.push({
      name: 'final-verification',
      status: finalVerification.status,
      ok: finalVerification.ok
    });
    if (!finalVerification.ok) {
      errors.push({ step: 'final-verification', message: 'At least one root verification command failed after finish.' });
    }
  } else if (errors.length === 0) {
    progress.emit('final-verification', 'skipped', 'No final verification commands configured', {
      commandCount: 0
    });
    steps.push({
      name: 'final-verification',
      status: 'skipped_no_verify_commands',
      ok: true
    });
  }

  progress.emit('code-task-run', errors.length === 0 ? 'passed' : 'failed', `Code task run ${errors.length === 0 ? 'completed' : 'needs attention'}`, {
    queue: normalized,
    taskId,
    errors: errors.length
  });

  return {
    version: 1,
    queue: normalized,
    taskId,
    title: enqueued.task.title,
    startedAt,
    finishedAt: new Date().toISOString(),
    status: errors.length === 0 ? 'completed' : 'needs_attention',
    ok: errors.length === 0,
    enqueue: enqueued,
    queueRun: queueRun ? {
      processed: queueRun.processed,
      status: queueRun.status,
      exitCode: queueRun.exitCode,
      taskPath: queueRun.taskPath ?? null,
      runPath: queueRun.runPath ?? null
    } : null,
    autoflow,
    finish: finish ? {
      status: finish.status,
      ok: finish.ok,
      finishFile: finish.finishFile,
      jsonFile: finish.jsonFile,
      patchApplied: Boolean(finish.patchApply?.applied),
      worktreeCleaned: Boolean(finish.cleanup?.removed)
    } : null,
    finalVerification,
    steps,
    errors,
    progress: progress.events,
    safety: {
      requiredConfirmApply: true,
      requiredConfirmCleanup: true,
      appliedPatch: Boolean(finish?.patchApply?.applied),
      cleanedWorktree: Boolean(finish?.cleanup?.removed),
      changedQueueState: true,
      stagedCommittedPushedOrMerged: false,
      deletedBranch: false
    }
  };
}
