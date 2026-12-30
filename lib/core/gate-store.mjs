// Human gate records: their lock, validity and reconciliation.
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { withFileMutex } from '../file-mutex.mjs';
import { exists, listJson, normalizeLoopId, readJson, writeJson } from './base.mjs';
import { ensureQueueDirs, findTaskFile, queueDirFor, queueSubdirFor, taskRuntimeDirFor } from './queue-files.mjs';
import {
  gateProjectMetadata, gateRequirementIds, projectBacklogItems, projectContractHash, projectContractVersion,
  projectSpecs, projectTerminalAccepted
} from './project-store.mjs';

// Raising and reconciling a gate must bind it to the same project: reconcile
// resolves the project with projectSpecForCheckpoint (which also reads
// backlogSource files), so raising does too and stamps that project's
// contract. Before, a gate of a backlogSource-only project was raised with no
// project and no contract version, then canceled as stale_contract.
export async function boundGateMetadata(root, specs, task, checkpoint) {
  const metadata = await gateProjectMetadata(root, task, checkpoint);
  const spec = await projectSpecForCheckpoint(root, specs, metadata.project_id, checkpoint) ?? null;
  if (!spec || spec.project === metadata.project_id) return { metadata, spec };
  // Bound to another project: the gated items are that project's.
  return {
    spec,
    metadata: {
      ...metadata, project_id: spec.project, contract_version: projectContractVersion(spec), contract_hash: projectContractHash(spec),
      requirement_ids: await gateRequirementIds(root, checkpoint, spec)
    }
  };
}

// Requirements live in the embedded backlog and/or an external backlog file
// (backlogSource). Reading only spec.backlog treated every requirement of a
// backlogSource project as missing and canceled its gates.
export async function gateBacklog(root, spec) {
  const embedded = Array.isArray(spec?.backlog) ? spec.backlog : [];
  const external = spec ? await projectBacklogItems(root, spec) : [];
  return { items: [...embedded, ...external], known: embedded.length > 0 || external.length > 0 };
}

export function gateInvalidity(gate, spec, backlogView = { items: spec?.backlog ?? [], known: Array.isArray(spec?.backlog) }) {
  // Human-input gates may be task-scoped and intentionally have no project
  // binding. Project reconciliation must leave those gates alone; only a gate
  // that explicitly names a missing project is stale project state.
  if (!spec) return gate.project_id
    ? { code: 'project_not_found', status: 'superseded' }
    : null;
  const backlog = new Map(backlogView.items.map((item) => [String(item.id), item]));
  // An unreadable backlog is not evidence that a requirement was removed.
  for (const id of backlogView.known ? (gate.requirement_ids ?? []) : []) {
    const requirement = backlog.get(String(id));
    if (!requirement) return { code: 'requirement_not_found', requirement_id: id, status: 'superseded' };
    if (requirement.required === false || ['out_of_scope', 'canceled_by_owner'].includes(requirement.status) || requirement.disposition === 'canceled_by_owner') {
      return {
        code: requirement.disposition === 'canceled_by_owner' ? 'canceled_by_owner' : 'requirement_not_required',
        requirement_id: id,
        status: requirement.disposition === 'canceled_by_owner' ? 'canceled' : 'superseded'
      };
    }
  }
  if (gate.contract_version !== projectContractVersion(spec)) {
    return { code: 'stale_contract', status: 'superseded' };
  }
  return null;
}

// Every change to a queue's human gates, and every task move tied to one
// (raise, reconcile, reply, operator cancel/requeue), runs under this
// per-queue mutex and re-reads the gate inside it. Without it a reply racing
// a reconciliation could leave two copies of a task or overwrite a resolved
// gate. The lock is never held across an external command.
function gateLockFile(root, queue) {
  return path.join(queueDirFor(root, queue), 'human-input', 'gates.lock');
}

export async function withGateLock(root, queue, operation, { timeoutMs = 30_000 } = {}) {
  return withFileMutex(gateLockFile(root, queue), { timeoutMs, label: 'human gate lock' }, operation);
}

// Close every gate still waiting on this task. Call under withGateLock.
export async function closeWaitingGatesForTask(root, queue, taskId, status, code) {
  const gatesDir = path.join(queueDirFor(root, queue), 'human-input', 'gates');
  const closed = [];
  for (const file of await listJson(gatesDir)) {
    const full = path.join(gatesDir, file);
    const gate = await readJson(full).catch(() => null);
    if (gate?.task_id !== taskId || gate.status !== 'waiting_for_human') continue;
    await writeJson(full, { ...gate, status, reconciliation: { code, status, reconciled_at: new Date().toISOString() } });
    closed.push(gate.gate_id);
  }
  return closed;
}

export async function reconcileProjectGates(root, options = {}) {
  const queues = options.queue
    ? [normalizeLoopId(options.queue)]
    : [...new Set((await projectSpecs(root)).flatMap((spec) => (spec.queues ?? []).map((item) => item.queue)))];
  const specs = new Map((await projectSpecs(root)).map((spec) => [spec.project, spec]));
  const results = [];
  const skipped = [];
  for (const queue of queues) {
    await ensureQueueDirs(root, queue);
    await withGateLock(root, queue, () => reconcileQueueGates(root, queue, specs, results, skipped));
  }
  return { inspectedQueues: queues.length, reconciled: results.length, results, ...(skipped.length ? { skipped } : {}) };
}

// A gate asks about one checkpoint. Once the worker has written a later
// checkpoint that revises it (revises_checkpoint_id) or replaces it on the
// same milestone with a higher sequence, the question is stale: the task no
// longer depends on the answer, and a revising checkpoint that still needs
// the person raises its own gate. A late reply to the stale gate must not
// requeue the task, and the gate must not stay open forever.
export async function gateCheckpointSuperseded(root, queue, gate) {
  const dir = path.join(taskRuntimeDirFor(root, queue, gate.task_id), 'checkpoints');
  const ownFile = gate.checkpoint_file ? path.basename(gate.checkpoint_file) : null;
  let own = null;
  const others = [];
  for (const file of await listJson(dir)) {
    const checkpoint = await readJson(path.join(dir, file)).catch(() => null);
    if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) continue;
    if (file === ownFile || (!ownFile && gateCheckpointId(checkpoint, file) === gate.checkpoint_id)) own = checkpoint;
    else others.push(checkpoint);
  }
  if (!own) return false;
  const ownId = own.checkpoint_id ?? gate.checkpoint_id;
  const ownSequence = Number(own.sequence);
  return others.some((other) => (ownId && other.revises_checkpoint_id === ownId)
    || (own.milestone_id && other.milestone_id === own.milestone_id
      && Number.isFinite(ownSequence) && Number(other.sequence) > ownSequence));
}

async function reconcileQueueGates(root, queue, specs, results, skipped) {
  const gatesDir = path.join(queueDirFor(root, queue), 'human-input', 'gates');
  for (const file of await listJson(gatesDir)) {
    const full = path.join(gatesDir, file);
    // One unreadable gate, task or checkpoint must not stop reconciliation
    // (and so every run) for the whole queue. Leave that gate waiting.
    let gate;
    let found;
    let task;
    let checkpoint;
    let gateContract = null;
    try {
      gate = await readJson(full);
      if (gate?.status !== 'waiting_for_human') continue;
      found = await findTaskFile(root, queue, gate.task_id);
      task = found ? await readJson(found.file) : null;
      const checkpointFile = gate.checkpoint_file
        ? path.resolve(root, gate.checkpoint_file)
        : path.join(taskRuntimeDirFor(root, queue, gate.task_id), 'checkpoints', `${gate.checkpoint_id}.json`);
      checkpoint = await exists(checkpointFile) ? await readJson(checkpointFile) : null;
      const contractFile = path.join(taskRuntimeDirFor(root, queue, gate.task_id), 'task_contract.json');
      gateContract = await exists(contractFile) ? await readJson(contractFile).catch(() => null) : null;
    } catch (error) {
      skipped.push({ queue, gateId: gate?.gate_id ?? file, outcome: 'skipped_unreadable', reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    // A gate whose checkpoint a newer judgement no longer counts is stale for
    // any task, project or not. A task parked on it in waiting/ has not run
    // since, so that case cannot arise; leave it alone if it does.
    if (found?.subdir !== 'waiting' && await gateCheckpointSuperseded(root, queue, gate)) {
      const reconciliation = { code: 'checkpoint_superseded', status: 'superseded', reconciled_at: new Date().toISOString() };
      await writeJson(full, { ...gate, status: 'superseded', reconciliation });
      results.push({ queue, gateId: gate.gate_id, projectId: gate.project_id ?? null, outcome: 'superseded', reason: 'checkpoint_superseded' });
      continue;
    }
    if (!gate.project_id || !Array.isArray(gate.requirement_ids) || !gate.contract_hash) {
      gate = { ...gate, ...await gateProjectMetadata(root, task, checkpoint) };
      await writeJson(full, gate);
    }
    const spec = await projectSpecForCheckpoint(root, [...specs.values()], gate.project_id, checkpoint);
    // Gates for tasks outside any project are not project-governed: there
    // is no contract to go stale, so reconciliation must leave them alone.
    // A gate bound to a project that has since disappeared still fails.
    if (!spec && !gate.project_id) continue;
    // A gate raised with no project binding never recorded a contract
    // version; there is nothing to go stale, so bind it to the current
    // contract instead of canceling it as stale_contract. (A project-bound
    // gate without a version predates contract versions and stays stale.)
    const unversioned = !gate.project_id && (gate.contract_version === undefined || gate.contract_version === null);
    if (spec?.project && (gate.project_id !== spec.project || unversioned)) {
      gate = {
        ...gate,
        project_id: spec.project,
        ...(unversioned ? { contract_version: projectContractVersion(spec), contract_hash: projectContractHash(spec) } : {})
      };
      await writeJson(full, gate);
    }
    // Re-check the checkpoint: a gate with real blockers (including one
    // labelled deferred by an earlier version) or whose checkpoint cannot
    // be read is never resolved on the person's behalf.
    const deferredOnly = gate.gate_kind === 'deferred_authorization'
      && isDeferredOnlyCheckpoint(checkpoint, gateContract);
    // Other backlog work may proceed; the gated item itself cannot.
    const gatedItems = new Set([...(gate.requirement_ids ?? []), checkpoint?.milestone_id].filter(Boolean));
    const safeBacklogActionable = deferredOnly
      && await projectHasSafeActionableBacklog(root, spec, checkpoint, gatedItems);
    const invalid = deferredOnly && await projectTerminalAccepted(root, spec)
      ? { code: 'project_accepted_optional_deferred', status: 'superseded' }
      : safeBacklogActionable
        ? { code: 'safe_backlog_actionable', status: 'superseded' }
        : gateInvalidity(gate, spec, await gateBacklog(root, spec));
    if (!invalid) continue;
    const now = new Date().toISOString();
    const reconciled = { ...gate, status: invalid.status, reconciliation: { ...invalid, reconciled_at: now } };
    await writeJson(full, reconciled);
    if (found?.subdir === 'waiting' && task?.waitingGateId === gate.gate_id) {
      const resumeSafeBacklog = invalid.code === 'safe_backlog_actionable';
      const projectAccepted = invalid.code === 'project_accepted_optional_deferred';
      const destination = resumeSafeBacklog ? 'inbox' : projectAccepted ? 'done' : 'canceled';
      const destinationFile = path.join(queueSubdirFor(root, queue, destination), path.basename(found.file));
      const restored = {
        ...task,
        status: resumeSafeBacklog ? 'queued' : projectAccepted ? 'completed' : invalid.status,
        gateReconciliation: reconciled.reconciliation
      };
      delete restored.waitingGateId;
      delete restored.waitKind;
      delete restored.waitingSince;
      if (projectAccepted) restored.completedAt ??= now;
      else if (!resumeSafeBacklog) restored.canceledAt = now;
      else restored.requeuedAt = now;
      await writeJson(destinationFile, restored);
      await rm(found.file, { force: true });
    }
    results.push({ queue, gateId: gate.gate_id, projectId: gate.project_id, outcome: invalid.status, reason: invalid.code });
  }
}

function blockerCoveredByContractAuthorization(blocker, contract) {
  if (!blocker || typeof blocker !== 'object' || Array.isArray(blocker)) return false;
  const state = String(blocker.authorization_state ?? blocker.state ?? '')
    .trim().toLowerCase().replaceAll('-', '_').replaceAll(' ', '_');
  const neededWhen = String(blocker.needed_when ?? '')
    .trim().toLowerCase().replaceAll('-', '_').replaceAll(' ', '_');
  if (['authorized', 'consumed', 'satisfied', 'future', 'not_required'].includes(state)) return true;
  // A conditional blocker is non-materializable only while the condition is
  // still in the future. Once the producer explicitly says it is needed now
  // and materialize=true, it is a real current blocker and must stop the
  // queue instead of being downgraded to an endless development revision.
  if (state === 'conditional'
    && blocker.materialize !== true
    && !['now', 'current', 'immediate'].includes(neededWhen)) return true;
  if (blocker.materialize === false) return true;
  // A boundary the producer says is needed later (after this release is
  // accepted, after completion) is not a current blocker, whatever its
  // authorization state; it stays in the checkpoint as a record, and the
  // checkpoint that needs it now says so (needed_when: now).
  if (blocker.materialize !== true && ['future', 'later', 'after_acceptance', 'after_completion', 'after_release'].includes(neededWhen)) return true;
  const allowed = new Set(contract?.constraints?.allowed_actions ?? []);
  if (!allowed.has('in_scope_production_deploy_config_backup_restore_rollback_under_standing_authorization')) return false;
  const text = `${blocker.action ?? ''} ${blocker.required_authority ?? blocker.reason ?? ''}`.toLowerCase();
  const productionSequence = /(deploy|deployment|materialize|activate|reactivate|restart|process[- ]control|backup|restore|rollback|readiness|persistence|部署|重启|备份|恢复|回滚)/.test(text);
  const excluded = /(publish|publication|credential|secret|delete|destructive|external send|发布|凭据|密钥|删除|破坏性|外部发送)/.test(text);
  return productionSequence && !excluded;
}

export function materializableBlockers(checkpoint, contract = null) {
  const blockers = Array.isArray(checkpoint?.blockers) ? checkpoint.blockers.filter(Boolean) : [];
  return blockers.filter((blocker) => !blockerCoveredByContractAuthorization(blocker, contract));
}

// A checkpoint is deferred-only when its only current asks are deferred
// authorizations needed now: no real (materializable) blocker remains. The
// worker's status label does not change that. Raising (gate candidates),
// labelling (gate_kind) and reconciliation all use this one predicate, so a
// gate is never raised by one rule and superseded by another.
export function isDeferredOnlyCheckpoint(checkpoint, contract = null) {
  return Boolean(checkpoint)
    && materializableDeferredGates(checkpoint).length > 0
    && materializableBlockers(checkpoint, contract).length === 0;
}

export function materializableDeferredGates(checkpoint) {
  const gates = Array.isArray(checkpoint?.deferred_gates) ? checkpoint.deferred_gates : [];
  return gates.filter((gate) => {
    if (!gate || typeof gate !== 'object' || Array.isArray(gate)) return false;
    const action = gate.action ?? gate.kind;
    const authority = gate.required_authority ?? gate.human_action_required;
    const authorizationState = String(gate.authorization_state ?? gate.state ?? '')
      .trim().toLowerCase().replaceAll('-', '_').replaceAll(' ', '_');
    const neededWhen = String(gate.needed_when ?? '')
      .trim().toLowerCase().replaceAll('-', '_').replaceAll(' ', '_');
    const nonMaterializableStates = new Set([
      'authorized', 'consumed', 'satisfied', 'future', 'conditional', 'not_required'
    ]);
    // Deferred gates are future-boundary records, not implicit current human
    // requests. Require an explicit missing/required state and a current
    // needed_when marker before materializing one. Legacy unstructured notes
    // remain audit evidence and cannot manufacture a waiting gate.
    const explicitlyMissing = ['missing', 'required', 'unauthorized'].includes(authorizationState);
    const neededNow = ['now', 'current', 'immediate'].includes(neededWhen);
    return typeof action === 'string' && action.trim().length > 0
      && typeof authority === 'string' && authority.trim().length > 0
      && gate.materialize !== false
      && explicitlyMissing
      && neededNow
      && !nonMaterializableStates.has(authorizationState)
      && !['future', 'later', 'conditional', 'after_acceptance', 'after_completion'].includes(neededWhen);
  });
}

async function projectSpecForCheckpoint(root, specs, projectId, checkpoint) {
  const direct = specs.find((item) => item.project === projectId);
  const milestoneId = checkpoint?.milestone_id;
  if (!milestoneId) return direct;
  if ((await projectBacklogItems(root, direct, checkpoint)).some((item) => item.id === milestoneId)) return direct;
  // Another project claims the checkpoint only through its OWN backlog
  // sources. The checkpoint's backlog_source applies to the project it names:
  // reading it for every project bound an unrelated task (one with no
  // project, or a sub-backlog) to the first registered project.
  for (const spec of specs) {
    if (spec === direct) continue;
    if ((await projectBacklogItems(root, spec)).some((item) => item.id === milestoneId)) return spec;
  }
  return direct;
}

export async function projectHasSafeActionableBacklog(root, spec, checkpoint = null, excludeIds = new Set()) {
  const items = await projectBacklogItems(root, spec, checkpoint);
  const byId = new Map(items.map((item) => [item.id, item]));
  const complete = new Set(['accepted', 'complete', 'completed', 'done', 'phase_complete']);
  const runnable = new Set(['pending', 'queued', 'ready', 'in_progress', 'active']);
  return items.some((item) => {
    // Gate ids are strings; a backlog may use numbers.
    if (!item?.id || !runnable.has(item.status) || excludeIds.has(item.id) || excludeIds.has(String(item.id))) return false;
    if (item.requires_human_input === true || item.blocked === true || item.status === 'blocked') return false;
    const dependencies = Array.isArray(item.dependsOn) ? item.dependsOn : Array.isArray(item.depends_on) ? item.depends_on : [];
    return dependencies.every((id) => complete.has(byId.get(id)?.status));
  });
}

// A gate is named after the checkpoint id when it is a plain identifier, and
// otherwise after the checkpoint file, the same name writeAcceptanceReviews
// gives that checkpoint's review. A missing or unsafe checkpoint_id must not
// leave a blocked task without a gate.
export function gateCheckpointId(checkpoint, file) {
  return isSafeCheckpointId(checkpoint?.checkpoint_id) ? checkpoint.checkpoint_id : path.basename(file, '.json');
}

const SAFE_CHECKPOINT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
export function isSafeCheckpointId(value) {
  return typeof value === 'string' && SAFE_CHECKPOINT_ID.test(value) && !value.includes('..');
}
