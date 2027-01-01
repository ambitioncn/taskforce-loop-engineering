// Questions to a person, their answers, decisions and parked waits.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { canApprove, clearReviewState } from '../acceptance-state.mjs';
import {
  compactCommandResult, exists, isoStamp, listJson, normalizeLoopId, readJson, runCommand, shellQuote,
  writeJson
} from './base.mjs';
import {
  ensureQueueDirs, findTaskFile, queueDirFor, queueSubdirFor, safeTaskId, taskRecency, taskRuntimeDirFor,
  tasksById
} from './queue-files.mjs';
import { installedQueueLanguage, projectSpecs, projectTerminalAccepted } from './project-store.mjs';
import {
  boundGateMetadata, closeWaitingGatesForTask, gateBacklog, gateCheckpointId, gateCheckpointSuperseded,
  gateInvalidity, isDeferredOnlyCheckpoint, isSafeCheckpointId, materializableBlockers,
  materializableDeferredGates, projectHasSafeActionableBacklog, reconcileProjectGates, withGateLock
} from './gate-store.mjs';
import { activePark, parkedDisplayState } from './queue-status.mjs';
import { requiresBatchCheckpoint } from './judging.mjs';
import { archiveHumanReviewDecision, refreshTaskAcceptanceLocked } from './refresh.mjs';
import { describeBlocker, queueLineage, queueRevisionNext, UNCOMMENTED_CHANGE_REQUEST } from './revision.mjs';
import { requestTaskStop } from './queue-ops.mjs';

const PARKED_WAIT_KINDS = new Set(['human_input', 'external_condition']);

function normalizeParkPolicy(value = {}) {
  const positive = (input, fallback) => Number.isFinite(Number(input)) && Number(input) > 0 ? Number(input) : fallback;
  return {
    timeoutMs: positive(value.timeoutMs, 24 * 60 * 60 * 1000),
    reminderIntervalMs: positive(value.reminderIntervalMs, 60 * 60 * 1000),
    escalationIntervalMs: positive(value.escalationIntervalMs, 24 * 60 * 60 * 1000),
    maxReminders: Math.max(0, Number.isInteger(Number(value.maxReminders)) ? Number(value.maxReminders) : 3)
  };
}

export async function parkQueueTask(root, options = {}) {
  const queue = normalizeLoopId(options.queue);
  const taskId = safeTaskId(options.taskId);
  const kind = String(options.kind ?? 'external_condition');
  if (!PARKED_WAIT_KINDS.has(kind)) throw new Error(`Unsupported wait kind: ${kind}`);
  // Under the gate lock like every other task move tied to a wait (cancel,
  // requeue, reply, the runner's final move): nothing lands mid-move.
  return withGateLock(root, queue, () => parkQueueTaskLocked(root, queue, taskId, kind, options));
}

async function parkQueueTaskLocked(root, queue, taskId, kind, options) {
  const found = await findTaskFile(root, queue, taskId, ['inbox', 'active', 'waiting', 'failed']);
  if (!found) throw new Error(`Task not found: ${taskId}`);
  const task = await readJson(found.file);
  if (found.subdir === 'waiting' && activePark(task)?.state) return { outcome: 'already_parked', task, file: path.relative(root, found.file) };
  const now = options.now ? new Date(options.now) : new Date();
  if (!Number.isFinite(now.getTime())) throw new Error(`Invalid park time: ${options.now}`);
  const waitId = options.waitId ? normalizeLoopId(options.waitId) : `${taskId}.${isoStamp(now)}`;
  const parked = {
    version: 2,
    wait_id: waitId,
    kind,
    state: kind === 'human_input' ? 'waiting_for_human' : 'external_condition_wait',
    reason: String(options.reason ?? 'Waiting for an external condition.'),
    parked_at: now.toISOString(),
    policy: normalizeParkPolicy(options.policy),
    reminder_count: 0,
    escalation_count: 0,
    last_notification_at: null,
    recovery: {
      verification_required: true,
      signal_sha256: null,
      verified_at: null
    },
    execution_boundary: {
      key: String(options.executionKey ?? waitId),
      action_executed: Boolean(options.actionExecuted),
      resumed_at: null
    },
    authorization: options.authorization ?? task.parked?.authorization ?? null
  };
  const waitingFile = path.join(queueSubdirFor(root, queue, 'waiting'), path.basename(found.file));
  if (path.resolve(found.file) !== path.resolve(waitingFile)) await rename(found.file, waitingFile);
  await writeJson(waitingFile, { ...task, status: 'parked', parked });
  if (found.subdir === 'active') await requestTaskStop(root, queue, taskId, 'operator_park');
  return { outcome: 'parked', task: { ...task, status: 'parked', parked }, file: path.relative(root, waitingFile) };
}

export async function tickParkedTasks(root, options = {}) {
  const queue = normalizeLoopId(options.queue);
  await reconcileProjectGates(root, { queue });
  const now = options.now ? new Date(options.now) : new Date();
  if (!Number.isFinite(now.getTime())) throw new Error(`Invalid tick time: ${options.now}`);
  if (!options.notifyCommand && !options.dryRun) throw new Error('queue-wait-tick requires --notify-command unless --dry-run is used.');
  const evidenceDir = path.join(queueDirFor(root, queue), 'wait-notifications');
  await mkdir(evidenceDir, { recursive: true });
  const results = [];
  for (const file of await listJson(queueSubdirFor(root, queue, 'waiting'))) {
    const full = path.join(queueSubdirFor(root, queue, 'waiting'), file);
    let task;
    try {
      task = await readJson(full);
    } catch (error) {
      // One corrupt waiting file must not stop reminders for the others;
      // queueStatus quarantines it.
      if (error?.code !== 'ENOENT') results.push({ taskId: null, file: path.relative(root, full), outcome: 'unreadable', error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    const parked = activePark(task);
    if (!parked?.wait_id) continue;
    const policy = normalizeParkPolicy(parked.policy);
    const elapsed = now.getTime() - Date.parse(parked.parked_at);
    const lastAt = parked.last_notification_at ? Date.parse(parked.last_notification_at) : 0;
    const notificationElapsed = lastAt ? now.getTime() - lastAt : Infinity;
    const timedOut = elapsed >= policy.timeoutMs;
    const type = timedOut && notificationElapsed >= policy.escalationIntervalMs
      ? 'escalation'
      : Number(parked.reminder_count ?? 0) < policy.maxReminders && notificationElapsed >= policy.reminderIntervalMs
        ? 'reminder'
        : null;
    if (!type) {
      results.push({ taskId: task.id, waitId: parked.wait_id, outcome: 'throttled', state: parkedDisplayState(parked, now.getTime()) });
      continue;
    }
    const sequence = type === 'reminder' ? Number(parked.reminder_count ?? 0) + 1 : Number(parked.escalation_count ?? 0) + 1;
    const evidenceFile = path.join(evidenceDir, `${safeTaskId(task.id)}.${normalizeLoopId(parked.wait_id)}.${type}.${sequence}.json`);
    if (await exists(evidenceFile)) {
      results.push({ taskId: task.id, waitId: parked.wait_id, outcome: 'already_notified', type, sequence });
      continue;
    }
    const message = `Loop task parked (${parked.kind}): ${task.title}\nreason: ${parked.reason}\nstate: ${timedOut ? 'timed_out_or_escalated' : parked.state}\nwait: ${parked.wait_id}`;
    if (options.dryRun) {
      results.push({ taskId: task.id, waitId: parked.wait_id, outcome: 'dry_run', type, sequence, message });
      continue;
    }
    // Claim the sequence before the external send. After a crash, a later tick
    // observes this durable boundary and will not duplicate the notification.
    await writeJson(evidenceFile, { version: 1, queue, task_id: task.id, wait_id: parked.wait_id, type, sequence, status: 'sending', claimed_at: now.toISOString() });
    const result = await runCommand(`${options.notifyCommand} ${shellQuote(message)}`, { cwd: root, timeoutMs: options.timeoutMs ?? 60_000 });
    if (result.exitCode !== 0) {
      await writeJson(evidenceFile, { version: 1, queue, task_id: task.id, wait_id: parked.wait_id, type, sequence, status: 'failed', attempted_at: now.toISOString(), result: compactCommandResult(result) });
      results.push({ taskId: task.id, waitId: parked.wait_id, outcome: 'failed', type, result: compactCommandResult(result) });
      continue;
    }
    const nextParked = {
      ...parked,
      policy,
      state: timedOut ? 'timed_out_or_escalated' : parked.state,
      reminder_count: Number(parked.reminder_count ?? 0) + (type === 'reminder' ? 1 : 0),
      escalation_count: Number(parked.escalation_count ?? 0) + (type === 'escalation' ? 1 : 0),
      last_notification_at: now.toISOString()
    };
    await writeJson(evidenceFile, { version: 1, queue, task_id: task.id, wait_id: parked.wait_id, type, sequence, status: 'sent', notified_at: now.toISOString(), result: compactCommandResult(result) });
    // The send ran outside any lock: the task may have been canceled,
    // resumed, answered or re-parked meanwhile. Record the reminder under the
    // gate lock, re-reading the task, and only if it still waits on this wait.
    const recorded = await withGateLock(root, queue, async () => {
      const current = await readJson(full).catch((error) => {
        if (error?.code === 'ENOENT') return null;
        throw error;
      });
      if (activePark(current)?.wait_id !== parked.wait_id) return false;
      const currentParked = current.parked;
      await writeJson(full, {
        ...current,
        parked: {
          ...currentParked,
          policy,
          state: timedOut ? 'timed_out_or_escalated' : currentParked.state,
          reminder_count: Math.max(Number(currentParked.reminder_count ?? 0), nextParked.reminder_count),
          escalation_count: Math.max(Number(currentParked.escalation_count ?? 0), nextParked.escalation_count),
          last_notification_at: now.toISOString()
        }
      });
      return true;
    });
    if (!recorded) {
      results.push({ taskId: task.id, waitId: parked.wait_id, outcome: 'sent', taskMoved: true, type, sequence, evidence: path.relative(root, evidenceFile) });
      continue;
    }
    results.push({ taskId: task.id, waitId: parked.wait_id, outcome: 'sent', type, sequence, evidence: path.relative(root, evidenceFile) });
  }
  return { queue, inspected: results.length, sent: results.filter((item) => item.outcome === 'sent').length, failed: results.filter((item) => item.outcome === 'failed').length, results };
}

export async function resumeParkedTask(root, options = {}) {
  const queue = normalizeLoopId(options.queue);
  const taskId = safeTaskId(options.taskId);
  if (!options.verified || typeof options.recoverySignal !== 'string' || !options.recoverySignal.trim()) {
    throw new Error('queue-wait-resume requires --verified and --recovery-signal.');
  }
  // A verified human-input resume supersedes that question. External
  // recovery and a human reply are independent, in either order.
  return withGateLock(root, queue, () => resumeParkedTaskLocked(root, queue, taskId, options));
}

async function resumeParkedTaskLocked(root, queue, taskId, options) {
  const found = await findTaskFile(root, queue, taskId, ['waiting', 'inbox', 'failed']);
  if (!found) throw new Error(`Parked task not found: ${taskId}`);
  const task = await readJson(found.file);
  if (found.subdir === 'failed' && !task.waitingOnAuthorization) throw new Error(`Task is not parked: ${taskId}`);
  if (task.parked?.execution_boundary?.resumed_at) {
    return { outcome: 'already_resumed', task, file: path.relative(root, found.file) };
  }
  if (found.subdir === 'failed' || !task.parked?.wait_id) throw new Error(`Task is not parked: ${taskId}`);
  const signalSha256 = createHash('sha256').update(options.recoverySignal.trim()).digest('hex');
  const now = options.now ? new Date(options.now) : new Date();
  const resumed = {
    ...task.parked,
    state: 'runnable',
    recovery: { ...task.parked.recovery, signal_sha256: signalSha256, verified_at: now.toISOString() },
    execution_boundary: { ...task.parked.execution_boundary, resumed_at: now.toISOString() }
  };
  if (task.parked.kind === 'external_condition' && found.subdir === 'waiting') {
    // A gate may have been raised either before or during the park.
    const gatesDir = path.join(queueDirFor(root, queue), 'human-input', 'gates');
    for (const file of await listJson(gatesDir)) {
      if (!file.startsWith(taskId + '.')) continue;
      const gate = await readJson(path.join(gatesDir, file));
      if (gate.task_id !== taskId || gate.status !== 'waiting_for_human') continue;
      const waiting = { ...task, parked: resumed, status: 'waiting_for_human',
        waitingGateId: gate.gate_id, waitKind: gate.gate_kind ?? 'human_input', waitingSince: gate.requested_at };
      await writeJson(found.file, waiting);
      return { outcome: 'verified_waiting_for_human', signalSha256, task: waiting, file: path.relative(root, found.file) };
    }
    // A stop may precede the first notify pass. Restore its pre-notify
    // location so refresh can verify a receipt or notify can raise the gate.
    if (task.waitingOnAuthorization) {
      const stopped = { ...task, parked: resumed, status: 'needs_human_input' };
      const failedFile = path.join(queueSubdirFor(root, queue, 'failed'), path.basename(found.file));
      await rename(found.file, failedFile);
      await writeJson(failedFile, stopped);
      return { outcome: 'verified_waiting_for_human', signalSha256, task: stopped, file: path.relative(root, failedFile) };
    }
  }
  const inboxFile = path.join(queueSubdirFor(root, queue, 'inbox'), path.basename(found.file));
  if (path.resolve(found.file) !== path.resolve(inboxFile)) await rename(found.file, inboxFile);
  const closedGates = await closeWaitingGatesForTask(root, queue, task.id ?? taskId, 'superseded', 'operator_resume');
  await archiveHumanReviewDecision(root, queue, task.id ?? taskId, now.toISOString());
  const requeued = { ...clearReviewState(task), status: 'queued', parked: resumed, requeuedAt: now.toISOString(), requeuedFrom: 'waiting', supersedeClearedAt: new Date().toISOString() };
  delete requeued.waitingGateId;
  delete requeued.waitKind;
  delete requeued.waitingSince;
  await writeJson(inboxFile, requeued);
  return { outcome: 'verified_and_requeued', signalSha256, task: { ...task, status: 'queued', parked: resumed }, file: path.relative(root, inboxFile), ...(closedGates.length ? { closedGates } : {}) };
}

function humanInputMessage(queue, task, checkpoint, gateId, language = 'en', blockers = null) {
  blockers = blockers ?? (Array.isArray(checkpoint.blockers) ? checkpoint.blockers : []);
  const deferredGates = materializableDeferredGates(checkpoint);
  const requirements = blockers.length > 0 ? blockers : deferredGates;
  const blockerText = requirements.length
    ? requirements.map((item) => describeBlocker(item))
    : [checkpoint.next_action ?? 'Human input is required before the task can continue.'];
  const unstructured = requirements.some((item) => typeof item === 'string');
  if (language === 'zh') return [
    'Loop 任务正在等待你的输入',
    `任务：${task.title}`,
    `队列：${queue}`,
    `门禁：${gateId}`,
    ...blockerText.map((item) => `需要：${item}`),
    ...(unstructured ? ['提示：这条阻塞是纯文字，系统只能当作"现在就需要"。如果它其实是以后（例如验收之后、下个版本）才需要的，可以直接这样回复；任务会带着你的回答继续，由 worker 把它改记为以后的门禁。'] : []),
    `回复：LOOP ${gateId} <你的输入>`
  ].join('\n');
  return [
    'Loop task is waiting for your input',
    `task: ${task.title}`,
    `queue: ${queue}`,
    `gate: ${gateId}`,
    ...blockerText.map((item) => `needed: ${item}`),
    ...(unstructured ? ['note: this blocker is plain text, so it counts as needed now. If it is only needed later (after acceptance, a later release), say so in your reply; the task continues with your answer and the worker records it as a later gate.'] : []),
    `reply: LOOP ${gateId} <your input>`
  ].join('\n');
}

function authoritativeGateBindings(task) {
  const source = task?.source;
  const generation = Number(task?.runtimeSessionGeneration ?? 0);
  if (!source?.channel || !source?.target || !source?.account || !Number.isInteger(generation) || generation < 0) return null;
  return {
    source_binding: {
      channel: source.channel,
      target: source.target,
      account: source.account,
      message_id: source.messageId ?? source.message_id ?? null
    },
    actor_binding: { kind: 'source_target', actor_id: source.target, account: source.account },
    generation
  };
}

function authoritativeGateReady(gate, task) {
  const expected = authoritativeGateBindings(task);
  if (!expected || !gate || gate.status !== 'waiting_for_human') return false;
  return gate.source_binding?.channel === expected.source_binding.channel
    && gate.source_binding?.target === expected.source_binding.target
    && gate.source_binding?.account === expected.source_binding.account
    && gate.actor_binding?.actor_id === expected.actor_binding.actor_id
    && gate.actor_binding?.account === expected.actor_binding.account
    && gate.generation === expected.generation;
}

async function authoritativeHumanGateCandidates(root, queue, tasks) {
  const specs = await projectSpecs(root);
  const candidates = [];
  for (const [taskId, entry] of tasks) {
    if (!entry.task.source || entry.subdir === 'canceled') continue;
    // A batch worker can still be writing a misbound checkpoint. Wait for
    // the dispatch to establish which requests belong to this assignment.
    if (entry.subdir === 'active' && requiresBatchCheckpoint(entry.task)) continue;
    const runtimeDir = taskRuntimeDirFor(root, queue, taskId);
    const contractFile = path.join(runtimeDir, 'task_contract.json');
    const contract = await exists(contractFile) ? await readJson(contractFile) : null;
    const files = await listJson(path.join(runtimeDir, 'checkpoints'));
    const judgementFile = path.join(runtimeDir, 'final_judgement.json');
    let effectiveIds = null;
    // A protocol failure has no effective acceptance IDs. Match its saved
    // authorization sources, never an arbitrary file from the task history.
    const pending = entry.task.pendingAuthorizations;
    let batchRequests = Array.isArray(pending) && pending.some(request => request?.source) ? pending : null;
    if (await exists(judgementFile)) {
      const judgement = await readJson(judgementFile).catch(() => null);
      const ids = new Set(Array.isArray(judgement?.coverage?.effective_review_ids)
        ? judgement.coverage.effective_review_ids
        : []);
      if (ids.size > 0) effectiveIds = ids;
      if (judgement?.checkpoint_protocol_error && !batchRequests) {
        batchRequests = Array.isArray(judgement.pending_authorizations) ? judgement.pending_authorizations : [];
      }
    }
    const checkpoints = [];
    for (const file of files) {
      const checkpointFile = path.join(runtimeDir, 'checkpoints', file);
      // One unreadable checkpoint must not stop gates for every other task.
      const request = batchRequests?.find(item => item?.source?.file === file);
      if (batchRequests && !request) continue;
      let checkpoint;
      try {
        const bytes = await readFile(checkpointFile);
        if (request && createHash('sha256').update(bytes).digest('hex') !== request.source.sha256) continue;
        checkpoint = JSON.parse(bytes.toString('utf8'));
      } catch { continue; }
      if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) continue;
      // Effective review ids are checkpoint ids; file names need not match them.
      // A checkpoint without checkpoint_id is reviewed as 'missing' by older
      // judgements; one with an unsafe id is reviewed under its file name.
      if (effectiveIds && !effectiveIds.has(path.basename(file, '.json'))
        && !effectiveIds.has(gateCheckpointId(checkpoint, file))
        && !(checkpoint.checkpoint_id === undefined && effectiveIds.has('missing'))) continue;
      const deferred = materializableDeferredGates(checkpoint);
      const blockers = materializableBlockers(checkpoint, contract);
      if ((['needs_human_input', 'blocked'].includes(checkpoint?.status) && blockers.length > 0) || deferred.length > 0) {
        const checkpointId = request?.checkpointId ?? gateCheckpointId(checkpoint, file);
        checkpoints.push({ file, checkpoint, checkpointId, blockers, mtimeMs: (await stat(checkpointFile)).mtimeMs });
      }
    }
    if (checkpoints.length === 0) continue;
    checkpoints.sort((a, b) => Number(b.checkpoint.sequence ?? 0) - Number(a.checkpoint.sequence ?? 0)
      || b.mtimeMs - a.mtimeMs
      || String(b.checkpoint.checkpoint_id ?? b.file).localeCompare(String(a.checkpoint.checkpoint_id ?? a.file)));
    const latestCheckpoint = checkpoints[0].checkpoint;
    const { metadata, spec } = await boundGateMetadata(root, specs, entry.task, latestCheckpoint);
    const deferredOnly = isDeferredOnlyCheckpoint(latestCheckpoint, contract);
    if (deferredOnly && await projectTerminalAccepted(root, spec)) continue;
    // deferred_gates describe later authority boundaries. They become a
    // waiting gate only after the authoritative backlog has no unrelated safe
    // item left to run. Otherwise a future paid/deploy/publish boundary would
    // incorrectly stop local project development.
    // The item this checkpoint is blocked on is not "unrelated" work.
    const gatedItems = new Set([...(metadata.requirement_ids ?? []), latestCheckpoint.milestone_id].filter(Boolean));
    if (deferredOnly && await projectHasSafeActionableBacklog(root, spec, latestCheckpoint, gatedItems)) continue;
    // Reconciliation would supersede or cancel a gate gateInvalidity rejects
    // (requirement out of scope, project gone) right after it was sent; such a
    // gate is not raised at all.
    const invalid = gateInvalidity(metadata, spec, await gateBacklog(root, spec));
    candidates.push({ taskId, entry, projectId: spec?.project ?? metadata.project_id, contract, metadata, invalid, ...checkpoints[0] });
  }

  // A project deferred gate is materialized only from its newest authoritative
  // carrier. Historical terminal tasks are audit evidence, not a replay queue.
  const newestByProject = new Map();
  for (const candidate of candidates.filter((item) => item.projectId)) {
    const current = newestByProject.get(candidate.projectId);
    if (!current || taskRecency(candidate.entry.task) > taskRecency(current.entry.task)) newestByProject.set(candidate.projectId, candidate);
  }
  return candidates.filter((candidate) => {
    if (candidate.projectId) {
      const authoritative = newestByProject.get(candidate.projectId) === candidate;
      const actionableFailed = candidate.entry.subdir === 'failed'
        && (['needs_human_input', 'blocked'].includes(candidate.checkpoint.status) || candidate.entry.task.waitingOnAuthorization === true);
      return authoritative && (candidate.entry.subdir !== 'failed' || actionableFailed);
    }
    // A task the runner stopped because it kept waiting on an authorization
    // needed now has an accepted checkpoint; its gate is still the way on.
    return ['inbox', 'active', 'waiting'].includes(candidate.entry.subdir)
      || (candidate.entry.subdir === 'failed' && (['needs_human_input', 'blocked'].includes(candidate.checkpoint.status) || candidate.entry.task.waitingOnAuthorization === true));
  });
}

// How long past its sender's notify timeout a 'sending' claim is still
// honoured; after that the sender is presumed dead and the send is retried.
const NOTIFY_CLAIM_MARGIN_MS = 30_000;

export async function notifyHumanInputRequests(root, options = {}) {
  const queue = normalizeLoopId(options.queue);
  await reconcileProjectGates(root, { queue });
  const language = await installedQueueLanguage(root, queue, options.language);
  if (!options.notifyCommand && !options.dryRun) {
    throw new Error('queue-human-input-notify requires --notify-command unless --dry-run is used.');
  }
  await ensureQueueDirs(root, queue);
  const tasks = await tasksById(root, queue);
  const gatesDir = path.join(queueDirFor(root, queue), 'human-input', 'gates');
  await mkdir(gatesDir, { recursive: true });
  const results = [];
  const candidates = await authoritativeHumanGateCandidates(root, queue, tasks);
  for (const { taskId, entry, file, checkpoint, checkpointId, blockers, contract, metadata, invalid } of candidates) {
      const deferredGates = materializableDeferredGates(checkpoint);
      const gateId = `${taskId}:${checkpointId}`;
      if (!isSafeCheckpointId(checkpointId)) {
        results.push({ taskId, checkpointId, gateId, outcome: 'fail_closed', error: 'invalid_checkpoint_id' });
        continue;
      }
      const ledgerFile = path.join(gatesDir, `${safeTaskId(taskId)}.${checkpointId}.json`);
      // Only a checkpoint whose sole asks are deferred authorizations is a
      // deferred gate. Real blockers (a code, a login, a decision) always need
      // the person, even when deferred authorizations are listed as well.
      const gateKind = isDeferredOnlyCheckpoint(checkpoint, contract) ? 'deferred_authorization' : 'human_input';
      const bindings = authoritativeGateBindings(entry.task);
      if (!bindings) {
        results.push({ taskId, checkpointId, gateId, outcome: 'fail_closed', error: 'incomplete_source_actor_generation_binding' });
        continue;
      }
      // Gate and task moves happen under the queue's gate lock, re-reading the
      // gate and the task's current directory: a reply or an operator action
      // may have changed either since the candidates were collected.
      // The send runs outside the lock. Claim it under the lock first so an
      // overlapping notify pass does not send the same gate again; a failed
      // send, a legacy 'pending' record, or a claim older than its sender's
      // timeout (the sender crashed) is retried.
      const notifyTimeoutMs = options.timeoutMs ?? 60_000;
      const claimSend = (record = {}) => {
        const claimedAt = new Date();
        const claimId = randomUUID();
        return {
          claimId,
          record: {
            ...record,
            status: 'sending',
            attempts: Number(record.attempts ?? 0),
            idempotency_key: gateId,
            claim_id: claimId,
            claimed_at: claimedAt.toISOString(),
            claim_expires_at: new Date(claimedAt.getTime() + notifyTimeoutMs + NOTIFY_CLAIM_MARGIN_MS).toISOString()
          }
        };
      };
      const parkTask = async (waitKind, waitingSince) => {
        const current = await findTaskFile(root, queue, taskId, ['inbox', 'done', 'failed']);
        if (!current) return;
        const task = await readJson(current.file);
        const waitingFile = path.join(queueSubdirFor(root, queue, 'waiting'), path.basename(current.file));
        await writeJson(waitingFile, {
          ...task,
          status: 'waiting_for_human',
          waitingGateId: gateId,
          waitKind,
          waitingSince
        });
        await rm(current.file, { force: true });
      };
      const materialized = await withGateLock(root, queue, async () => {
        // The task may have been canceled (or removed) since the candidates
        // were collected: never open a gate or notify for it.
        const located = await findTaskFile(root, queue, taskId);
        const taskGone = !located || located.subdir === 'canceled';
        if (await exists(ledgerFile)) {
          const gate = await readJson(ledgerFile);
          // A closed gate is settled whatever its bindings: report its state.
          if (gate.status !== 'waiting_for_human') {
            return { taskId, checkpointId, gateId, outcome: gate.status === 'resolved' ? 'resolved' : 'already_notified', ledger: path.relative(root, ledgerFile) };
          }
          if (taskGone) {
            if (!options.dryRun) await closeWaitingGatesForTask(root, queue, taskId, 'canceled', 'task_canceled');
            return { taskId, checkpointId, gateId, outcome: 'task_canceled', ledger: path.relative(root, ledgerFile) };
          }
          if (!authoritativeGateReady(gate, entry.task)) {
            return { taskId, checkpointId, gateId, outcome: 'fail_closed', error: 'non_authoritative_gate_artifact', ledger: path.relative(root, ledgerFile) };
          }
          await parkTask(gate.gate_kind ?? 'human_input', gate.requested_at ?? new Date().toISOString());
          const notified = gate.notification_record?.status === 'sent' || gate.notification?.exitCode === 0;
          if (notified || options.dryRun) {
            return { taskId, checkpointId, gateId, outcome: 'already_notified', ledger: path.relative(root, ledgerFile) };
          }
          const record = gate.notification_record ?? {};
          const claimExpiresAt = Date.parse(record.claim_expires_at ?? '');
          if (record.status === 'sending' && Number.isFinite(claimExpiresAt) && Date.now() < claimExpiresAt) {
            return { taskId, checkpointId, gateId, outcome: 'notification_in_progress', ledger: path.relative(root, ledgerFile) };
          }
          // A prior notification failure (or a stale claim) is safely retryable
          // because the durable gate/task transition already exists and
          // notification_record is the cursor.
          const claim = claimSend(record);
          await writeJson(ledgerFile, { ...gate, notification_record: claim.record });
          return { claimId: claim.claimId };
        } else if (taskGone) {
          return { taskId, checkpointId, gateId, outcome: 'task_canceled' };
        } else if (invalid) {
          // Reconciliation would close this gate at once; do not raise it.
          return { taskId, checkpointId, gateId, outcome: 'not_raised', reason: invalid.code, ...(invalid.requirement_id ? { requirementId: invalid.requirement_id } : {}) };
        } else if (!options.dryRun) {
          const now = new Date().toISOString();
          const claim = claimSend({ attempts: 0 });
          await writeJson(ledgerFile, {
            version: 1, gate_id: gateId, queue, task_id: taskId, checkpoint_id: checkpointId,
            ...metadata, status: 'waiting_for_human',
            gate_kind: gateKind,
            checkpoint_file: path.relative(root, path.join(taskRuntimeDirFor(root, queue, taskId), 'checkpoints', file)),
            authorization_requirements: deferredGates.map((gate, index) => ({
              id: gate?.id ?? `deferred-${index + 1}`, action: gate?.action ?? gate?.kind ?? null,
              required_authority: gate?.required_authority ?? gate?.human_action_required ?? gate?.reason ?? gate?.description ?? String(gate),
              scope: gate?.scope ?? null
            })), source: entry.task.source, ...bindings, requested_at: now,
            notification_record: claim.record
          });
          await parkTask(gateKind, now);
          return { claimId: claim.claimId };
        }
        return null;
      });
      if (materialized && !materialized.claimId) {
        results.push(materialized);
        continue;
      }
      const claimId = materialized?.claimId ?? null;
      if (options.dryRun) {
        results.push({ taskId, checkpointId, gateId, outcome: 'dry_run', preview: 'authoritative_gate_would_be_materialized', source: entry.task.source });
        continue;
      }
      const materializedGate = await readJson(ledgerFile);
      // Closed (canceled, superseded, answered) after it was materialized.
      if (materializedGate.status !== 'waiting_for_human') {
        results.push({ taskId, checkpointId, gateId, outcome: materializedGate.status === 'resolved' ? 'resolved' : 'already_notified', ledger: path.relative(root, ledgerFile) });
        continue;
      }
      if (!authoritativeGateReady(materializedGate, entry.task)) {
        results.push({ taskId, checkpointId, gateId, outcome: 'fail_closed', error: 'gate_materialization_validation_failed' });
        continue;
      }
      const message = humanInputMessage(queue, entry.task, checkpoint, gateId, language, blockers);
      const result = await runCommand(`${options.notifyCommand} ${shellQuote(message)}`, {
        cwd: root,
        timeoutMs: options.timeoutMs ?? 60_000,
        env: {
          ...process.env,
          LOOP_HUMAN_INPUT_QUEUE: queue,
          LOOP_HUMAN_INPUT_TASK_ID: taskId,
          LOOP_HUMAN_INPUT_CHECKPOINT_ID: checkpointId,
          LOOP_HUMAN_INPUT_GATE_ID: gateId,
          LOOP_HUMAN_INPUT_MESSAGE: message,
          LOOP_HUMAN_INPUT_SOURCE: JSON.stringify(entry.task.source)
        }
      });
      // Re-read under the lock: the person may have replied while the
      // notification was being sent, and that resolution must not be lost.
      if (result.exitCode !== 0) {
        await withGateLock(root, queue, async () => {
          const gate = await readJson(ledgerFile);
          // Another pass took over a stale claim and already sent it.
          if (gate.notification_record?.status === 'sent') return;
          await writeJson(ledgerFile, { ...gate, request: message, notification_record: {
            status: 'failed', attempts: Number(gate.notification_record?.attempts ?? 0) + 1,
            idempotency_key: gateId, claim_id: claimId, last_attempt_at: new Date().toISOString(), result: compactCommandResult(result)
          } });
        });
        results.push({ taskId, checkpointId, gateId, outcome: 'failed', result: compactCommandResult(result) });
        continue;
      }
      await withGateLock(root, queue, async () => {
        const gate = await readJson(ledgerFile);
        await writeJson(ledgerFile, { ...gate, request: message, notification: compactCommandResult(result), notification_record: {
          status: 'sent', attempts: Number(gate.notification_record?.attempts ?? 0) + 1,
          idempotency_key: gateId, claim_id: claimId, sent_at: new Date().toISOString()
        } });
      });
      results.push({ taskId, checkpointId, gateId, outcome: 'sent', ledger: path.relative(root, ledgerFile) });
  }
  return {
    queue,
    inspected: results.length,
    sent: results.filter((item) => item.outcome === 'sent').length,
    failed: results.filter((item) => item.outcome === 'failed').length,
    results
  };
}

export async function resolveHumanInput(root, options = {}) {
  const queue = normalizeLoopId(options.queue);
  if (!options.gateId || typeof options.input !== 'string' || !options.input.trim()) {
    throw new Error('queue-human-input-resolve requires --gate-id and --input.');
  }
  const separator = options.gateId.lastIndexOf(':');
  if (separator <= 0) throw new Error(`Invalid gate id: ${options.gateId}`);
  const taskId = options.gateId.slice(0, separator);
  const checkpointId = options.gateId.slice(separator + 1);
  normalizeLoopId(checkpointId);
  const ledgerFile = path.join(queueDirFor(root, queue), 'human-input', 'gates', `${safeTaskId(taskId)}.${checkpointId}.json`);
  if (!await exists(ledgerFile)) throw new Error(`Human-input gate not found: ${options.gateId}`);
  return withGateLock(root, queue, () => resolveHumanInputLocked(root, queue, options, taskId, checkpointId, ledgerFile));
}

async function resolveHumanInputLocked(root, queue, options, taskId, checkpointId, ledgerFile) {
  const gate = await readJson(ledgerFile);
  if (['resolved', 'consumed', 'satisfied'].includes(gate.status)) return { gate, outcome: 'already_resolved', ledger: path.relative(root, ledgerFile) };
  // Only an open gate takes input. A late reply to a gate that reconciliation
  // canceled or superseded must not reopen it or revive its task.
  if (gate.status !== 'waiting_for_human') {
    return { gate, outcome: 'gate_not_waiting', gate_status: gate.status ?? null, requeued: null, updated: null, ledger: path.relative(root, ledgerFile) };
  }
  // A canceled task stays canceled: a reply to a gate left open on it (a
  // cancel that raced the gate's creation) closes the gate instead of
  // requeueing the task.
  // A finished (done/) or missing task is not revived by a reply either: the
  // gate is closed and nothing is requeued.
  const located = await findTaskFile(root, queue, taskId);
  // A reply to a gate whose checkpoint a newer judgement replaced answers a
  // question the task no longer asks; it must not requeue the task.
  const refusal = !located ? { outcome: 'task_missing', status: 'canceled' }
    : located.subdir === 'canceled' ? { outcome: 'task_canceled', status: 'canceled' }
      : located.subdir === 'done' ? { outcome: 'task_finished', status: 'superseded' }
        : located.subdir !== 'waiting' && await gateCheckpointSuperseded(root, queue, gate) ? { outcome: 'checkpoint_superseded', status: 'superseded' }
          : null;
  if (refusal) {
    const now = new Date().toISOString();
    const closed = { ...gate, status: refusal.status, reconciliation: { code: refusal.outcome, status: refusal.status, reconciled_at: now } };
    await writeJson(ledgerFile, closed);
    return { gate: closed, outcome: refusal.outcome, gate_status: refusal.status, requeued: null, updated: null, ledger: path.relative(root, ledgerFile) };
  }
  const receivedAt = new Date().toISOString();
  const response = options.input.trim();
  const requestText = `${gate.request ?? ''}\n${JSON.stringify(gate.needed ?? '')}`.toLowerCase();
  const inferredSecret = /(?:otp|one[- ]time|verification code|sms code|验证码|校验码|口令|password|api[ _-]?key|access[ _-]?token|secret|credential value|密钥|令牌)/i.test(requestText);
  const inputKind = options.secretInput === true
    ? 'secret'
    : options.nonSecretInput === true
      ? 'attestation'
      : inferredSecret ? 'secret' : 'attestation';
  const secretReceived = inputKind === 'secret';
  const secretDir = path.join(queueDirFor(root, queue), 'human-input', 'secrets');
  const eventsDir = path.join(queueDirFor(root, queue), 'human-input', 'events');
  await mkdir(eventsDir, { recursive: true });
  let secretFile = null;
  if (secretReceived) {
    await mkdir(secretDir, { recursive: true, mode: 0o700 });
    secretFile = path.join(secretDir, `${safeTaskId(taskId)}.${checkpointId}.${isoStamp()}.secret`);
    const handle = await open(secretFile, 'wx', 0o600);
    try {
      await handle.writeFile(response);
    } finally {
      await handle.close();
    }
  }
  const responseSha256 = createHash('sha256').update(response).digest('hex');
  const resolved = {
    ...gate,
    status: 'resolved',
    input_kind: inputKind,
    secret_received: secretReceived,
    response_sha256: responseSha256,
    ...(secretReceived ? { response_ref: path.relative(root, secretFile) } : { response }),
    response_message_id: options.sourceMessageId ?? null,
    resolved_at: receivedAt
  };
  if (secretReceived) delete resolved.response;
  await writeJson(ledgerFile, resolved);
  const eventFile = path.join(eventsDir, `${safeTaskId(taskId)}.${checkpointId}.${isoStamp()}.json`);
  await writeJson(eventFile, {
    version: 1,
    type: 'human_input_resolved',
    gate_id: options.gateId,
    task_id: taskId,
    checkpoint_id: checkpointId,
    status: 'pending_consumption',
    input_kind: inputKind,
    secret_received: secretReceived,
    response_sha256: responseSha256,
    ...(secretReceived ? { response_ref: path.relative(root, secretFile) } : { response }),
    response_message_id: options.sourceMessageId ?? null,
    created_at: receivedAt
  });
  const found = await findTaskFile(root, queue, taskId, ['inbox', 'active', 'waiting', 'failed']);
  let requeued = null;
  let updated = null;
  if (found) {
    const task = await readJson(found.file);
    const taskUpdate = {
      ...task,
      humanInput: {
        gate_id: options.gateId,
        checkpoint_id: checkpointId,
        input_kind: inputKind,
        secret_received: secretReceived,
        response_sha256: responseSha256,
        event: path.relative(root, eventFile),
        received_at: receivedAt
      }
    };
    if (found.subdir === 'waiting' && activePark(task)?.kind === 'external_condition') {
      // Store the reply for the eventual dispatch without releasing a
      // separate vendor/device wait or consuming its recovery boundary.
      delete taskUpdate.waitingGateId;
      delete taskUpdate.waitKind;
      delete taskUpdate.waitingSince;
      delete taskUpdate.waitingOnAuthorization;
      delete taskUpdate.pendingAuthorizations;
      await writeJson(found.file, taskUpdate);
      return { gate: resolved, outcome: 'resolved_and_parked', requeued: null,
        updated: path.relative(root, found.file), event: path.relative(root, eventFile) };
    }
    if (['waiting', 'failed'].includes(found.subdir)) {
      const inboxFile = path.join(queueSubdirFor(root, queue, 'inbox'), path.basename(found.file));
      await archiveHumanReviewDecision(root, queue, taskUpdate.id ?? found.task?.id ?? path.basename(found.file, '.json'), receivedAt);
      await writeJson(inboxFile, {
        ...clearReviewState(taskUpdate),
        status: 'queued',
        requeuedAt: receivedAt,
        requeuedFrom: found.subdir
      });
      await rm(found.file, { force: true });
      requeued = path.relative(root, inboxFile);
    } else if (found.subdir === 'inbox') {
      await writeJson(found.file, taskUpdate);
      updated = path.relative(root, found.file);
    } else {
      // An active dispatcher cannot be mutated safely. The durable event is
      // consumed on the next bounded tick after the active run finishes.
      updated = path.relative(root, eventFile);
    }
  }
  return {
    gate: resolved,
    outcome: requeued ? 'resolved_and_requeued' : found?.subdir === 'active' ? 'resolved_pending_safe_boundary' : 'resolved_for_next_tick',
    requeued,
    updated,
    event: path.relative(root, eventFile)
  };
}

export async function prepareHumanInputContext(root, queue, taskId) {
  const gatesDir = path.join(queueDirFor(root, queue), 'human-input', 'gates');
  const runtimeDir = taskRuntimeDirFor(root, queue, taskId);
  const contextFile = path.join(runtimeDir, 'human_input_context.json');
  const gates = [];
  for (const file of await listJson(gatesDir)) {
    const full = path.join(gatesDir, file);
    const gate = await readJson(full);
    // Earlier answers (consumed, or satisfied by a later checkpoint) stay in
    // the context, so a task run again does not ask the same question.
    if (gate.task_id !== taskId || !['resolved', 'consumed', 'satisfied', 'waiting_for_human'].includes(gate.status)) continue;
    if (gate.status === 'waiting_for_human') {
      gates.push({
        gate_id: gate.gate_id,
        checkpoint_id: gate.checkpoint_id,
        status: gate.status,
        source_binding: gate.source_binding ?? null,
        actor_binding: gate.actor_binding ?? null,
        generation: gate.generation ?? null,
        authoritative: true
      });
      continue;
    }
    const consumedAt = gate.consumed_at ?? new Date().toISOString();
    const consumed = gate.status === 'resolved' ? { ...gate, status: 'consumed', consumed_at: consumedAt } : gate;
    if (gate.status === 'resolved') await writeJson(full, consumed);
    gates.push({
      gate_id: consumed.gate_id,
      checkpoint_id: consumed.checkpoint_id,
      status: consumed.status,
      secret_received: Boolean(consumed.secret_received),
      input_kind: consumed.input_kind ?? (consumed.secret_received ? 'secret' : 'attestation'),
      response_sha256: consumed.response_sha256 ?? null,
      response_ref: consumed.response_ref ? path.join(root, consumed.response_ref) : null,
      response: consumed.secret_received ? null : consumed.response ?? null,
      resolved_at: consumed.resolved_at ?? null,
      consumed_at: consumed.consumed_at ?? null
    });
  }
  await writeJson(contextFile, { version: 1, task_id: taskId, gates });
  return contextFile;
}

export async function destroyConsumedHumanInputSecrets(root, queue, taskId) {
  const gatesDir = path.join(queueDirFor(root, queue), 'human-input', 'gates');
  for (const file of await listJson(gatesDir)) {
    const full = path.join(gatesDir, file);
    const gate = await readJson(full);
    if (gate.task_id !== taskId || gate.status !== 'consumed' || !gate.response_ref) continue;
    await rm(path.join(root, gate.response_ref), { force: true });
    await writeJson(full, {
      ...gate,
      secret_destroyed: true,
      secret_destroyed_at: new Date().toISOString()
    });
  }
}

export async function reconcileHumanInputGates(root, queue, taskId) {
  const gatesDir = path.join(queueDirFor(root, queue), 'human-input', 'gates');
  const checkpointsDir = path.join(taskRuntimeDirFor(root, queue, taskId), 'checkpoints');
  const checkpoints = [];
  for (const file of await listJson(checkpointsDir)) {
    let checkpoint;
    try { checkpoint = await readJson(path.join(checkpointsDir, file)); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // Unknown evidence cannot satisfy a consumed gate. Preserve all gates.
      return;
    }
    if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) return;
    checkpoints.push(checkpoint);
  }
  for (const file of await listJson(gatesDir)) {
    const full = path.join(gatesDir, file);
    const gate = await readJson(full);
    if (gate.task_id !== taskId || gate.status !== 'consumed') continue;
    const successor = checkpoints
      .filter((checkpoint) => checkpoint?.revises_checkpoint_id === gate.checkpoint_id)
      .sort((a, b) => Number(b.sequence ?? 0) - Number(a.sequence ?? 0))[0];
    if (!successor) continue;
    await writeJson(full, {
      ...gate,
      status: 'satisfied',
      satisfied_at: new Date().toISOString(),
      satisfied_by_checkpoint_id: successor.checkpoint_id,
      successor_status: successor.status ?? null
    });
  }
}

const HUMAN_DECISIONS = new Set(['approve', 'request_changes', 'reject']);

function normalizeHumanDecision(decision) {
  if (typeof decision !== 'string' || !HUMAN_DECISIONS.has(decision)) {
    throw new Error('Human decision must be approve, request_changes, or reject.');
  }
  return decision;
}

function buildHumanRevisionRequest(task, decision, lineage) {
  const latestAttempt = lineage.attempts[lineage.attempts.length - 1] ?? null;
  const nextRound = (latestAttempt?.revisionRound ?? task.revisionRound ?? 0) + 1;
  const nextCheckpoint = `cp${Math.max(nextRound + 1, 2)}`;
  return {
    version: 1,
    task_id: task.id,
    generated_by: 'human_gate_revision_request_v1',
    source_human_review_decision: 'human_review_decision.json',
    status: 'requested',
    summary: 'Human reviewer requested changes before approval.',
    revision_goals: [
      {
        checkpoint_id: latestAttempt?.revisionNextCheckpoint ?? latestAttempt?.run?.revisionRequest?.nextCheckpoint ?? null,
        source: 'human_review_decision',
        check: 'human_requested_changes',
        evidence: decision.comment ?? decision.reason ?? UNCOMMENTED_CHANGE_REQUEST.evidence,
        suggested_fix: decision.comment ?? decision.reason ?? UNCOMMENTED_CHANGE_REQUEST.suggested_fix
      }
    ],
    carry_forward: {
      root_task_id: lineage.rootTaskId,
      current_path: lineage.currentPath,
      previous_attempts: lineage.totalKnownAttempts
    },
    next_checkpoint: {
      suggested_id: nextCheckpoint,
      required_status: 'ready_for_acceptance',
      required_fields: ['summary', 'files_changed', 'verification', 'blockers', 'risks', 'next_action']
    },
    created_at: decision.created_at
  };
}

// A task moved by a concurrent requeue or runner while its decision was
// being recorded is reported as moved, at whichever step noticed it.
export async function queueHumanDecision(root, queue, taskId, options = {}) {
  try {
    return await recordQueueHumanDecision(root, queue, taskId, options);
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`Task ${taskId} moved while the decision was being recorded (queued to run again, or claimed); check queue-status and decide on its current result.`);
    throw error;
  }
}

async function recordQueueHumanDecision(root, queue, taskId, options = {}) {
  const normalized = normalizeLoopId(queue);
  await ensureQueueDirs(root, normalized);
  const found = await findTaskFile(root, normalized, taskId);
  if (!found) throw new Error(`Task not found for human decision: ${taskId}`);
  // Moved between the lookup and the read (a requeue or runner took it).
  const task = await readJson(found.file).catch((error) => {
    if (error?.code === 'ENOENT') throw new Error(`Task ${taskId} moved while the decision was being recorded (queued to run again, or claimed); check queue-status and decide on its current result.`);
    throw error;
  });
  const decision = normalizeHumanDecision(options.decision);
  const lineage = await queueLineage(root, normalized, task.id);
  const latestAttempt = lineage.attempts[lineage.attempts.length - 1] ?? null;
  const latestOutcome = latestAttempt?.run?.finalJudgement?.outcome ?? null;
  // An amendment or requeue after the review queued the task to run again:
  // deciding on the old result would drop that work (and write files for a
  // task that is not waiting for a decision).
  if (['inbox', 'active'].includes(found.subdir) && !options.force) {
    throw new Error(`Task ${task.id} was queued to run again after its review (an amendment or requeue); decide on the new result when it is ready.`);
  }
  const dir = taskRuntimeDirFor(root, normalized, task.id);
  const file = path.join(dir, 'human_review_decision.json');
  const artifact = {
    version: 1,
    task_id: task.id,
    queue: normalized,
    generated_by: 'human_gate_decision_v1',
    decision,
    comment: options.comment ?? options.reason ?? null,
    reviewer: options.reviewer ?? 'human',
    task_state: {
      location: found.subdir,
      status: task.status ?? null,
      file: path.relative(root, found.file)
    },
    lineage: {
      rootTaskId: lineage.rootTaskId,
      requestedTaskId: lineage.requestedTaskId,
      currentPath: lineage.currentPath,
      totalKnownAttempts: lineage.totalKnownAttempts,
      latestOutcome
    },
    effects: {
      approved: decision === 'approve',
      requestChanges: decision === 'request_changes',
      rejected: decision === 'reject',
      externalWrite: false,
      autoApply: false
    },
    created_at: new Date().toISOString()
  };
  // Checked and written under the gate lock (as queueRequeue archives the
  // decision under it): a requeue or amendment that lands between the check
  // above and this write must not get a decision on the old result.
  let transitionedTask = null;
  let revisionRequest = null;
  const transition = await withGateLock(root, normalized, async () => {
    let current = await findTaskFile(root, normalized, task.id);
    if (current && ['inbox', 'active'].includes(current.subdir) && !options.force) {
      throw new Error(`Task ${task.id} was queued to run again after its review (an amendment or requeue); decide on the new result when it is ready.`);
    }
    if (decision === 'approve' && (!options.force || ['done', 'failed'].includes(current?.subdir))) {
      if (!options.force && (!current || current.subdir === 'canceled' || latestAttempt?.taskId !== task.id)) {
        throw new Error('Cannot approve a canceled, missing or superseded task without --force.');
      }
      // The run summary is historical. Recheck live files and use the
      // current judgement, including any operator refresh since that run.
      const check = await refreshTaskAcceptanceLocked(root, normalized, task.id);
      const judgement = check.judgement ? await readJson(path.join(root, check.judgement)) : null;
      if (!options.force && !canApprove(check, judgement)) {
        throw new Error(`Cannot approve latest outcome ${judgement?.outcome ?? check.outcome} without --force.`);
      }
      if (!options.force && Object.values(judgement?.delivery_digests ?? {}).includes(null)) {
        throw new Error('Cannot approve without readable required files.');
      }
      artifact.lineage.latestOutcome = judgement?.outcome ?? latestOutcome;
      current = await findTaskFile(root, normalized, task.id);
      if (!current || !['failed', 'done'].includes(current.subdir)) throw new Error('Cannot approve a task that moved during review.');
      artifact.evidence_digest = judgement?.evidence_digest ?? null;
      if (judgement?.delivery_digests) artifact.delivery_digests = judgement.delivery_digests;
      artifact.run_path = (await readJson(current.file)).runPath ?? null;
      artifact.task_state = { location: current.subdir, status: check.status, file: path.relative(root, current.file) };
    }
    if ((await exists(file)) && !options.force) {
      throw new Error(`Human review decision already exists: ${path.relative(root, file)}. Use --force to overwrite.`);
    }
    if (decision === 'request_changes') {
      const revisionFile = path.join(dir, 'human_revision_request.json');
      const request = buildHumanRevisionRequest(task, artifact, lineage);
      await writeJson(revisionFile, request);
      revisionRequest = { path: path.relative(root, revisionFile), request };
    }
    await writeJson(file, artifact);
    if (decision !== 'approve') return null;
    // Move re-reading where the task is now (a reply or operator action may
    // have moved it), and close any gate still waiting on it: the approved
    // task needs nothing more from the person.
    if (!current) return null;
    const completedAt = artifact.created_at;
    const currentTask = await readJson(current.file);
    const completedFile = path.join(queueSubdirFor(root, normalized, 'done'), path.basename(current.file));
    const completed = {
      ...clearReviewState(currentTask),
      status: 'completed',
      reviewRequiredForRun: currentTask.runPath ?? null,
      humanApprovedAt: completedAt,
      humanReviewDecision: path.relative(root, file)
    };
    if (current.file !== completedFile) await rename(current.file, completedFile);
    await writeJson(completedFile, completed);
    if (current.subdir === 'done') return null;
    const closedGates = await closeWaitingGatesForTask(root, normalized, task.id, 'superseded', 'human_approved');
    const queueTransition = {
      from: current.subdir,
      to: 'done',
      status: 'completed',
      file: path.relative(root, completedFile),
      ...(closedGates.length ? { closedGates } : {})
    };
    artifact.effects.queueTransition = queueTransition;
    // Distinguish normal post-review transitions from forced or legacy decisions.
    if (!options.force && current.subdir === 'failed' && artifact.task_state.status === 'ready_for_human_review'
        && currentTask.projectId && currentTask.backlogItemId && artifact.run_path && artifact.evidence_digest) {
      artifact.normal_approval = { project: currentTask.projectId, item: currentTask.backlogItemId };
    }
    await writeJson(file, artifact);
    return { completed };
  });
  if (transition) transitionedTask = transition.completed;

  let revisionNext = null;
  if (options.enqueueRevision) {
    if (decision !== 'request_changes') throw new Error('--enqueue-revision requires --decision request_changes.');
    revisionNext = await queueRevisionNext(root, normalized, task.id, {
      title: options.title,
      task: options.task,
      strategy: options.strategy,
      force: options.force,
      // A human request_changes must respect the queue's maxRevisionRounds.
      revisionPolicy: options.revisionPolicy
    });
  }

  return {
    queue: normalized,
    taskId: task.id,
    decision,
    decisionFile: path.relative(root, file),
    revisionRequestFile: revisionRequest?.path ?? null,
    revisionNext,
    transitionedTask,
    artifact
  };
}
