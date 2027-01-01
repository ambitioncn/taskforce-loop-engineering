// Moving a project from one item to the next.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withFileMutex } from '../file-mutex.mjs';
import { digest as reviewHash } from '../review-host.mjs';
import {
  canonicalJson, exists, isoStamp, listJson, normalizeLoopId, readJson, safeRelativePath, writeJson
} from './base.mjs';
import {
  findTaskFile, queueDirFor, queueSubdirFor, safeTaskId, taskRecency, taskRuntimeDirFor
} from './queue-files.mjs';
import {
  acceptedTerminalRecord, changeView, hasHostAcceptance, ITEM_REVIEW_OPEN, itemReviewFile, itemTier,
  listChangeRecords, normalizeProjectId, projectAcceptanceLedgerPath, projectAcceptanceRecord,
  projectConfigPathFor, projectItemReviews, projectRuntimeDirFor, projectSpecs, readItemReview,
  readProjectReconciliation, readRelayDraftRecord, recordedPath, RELAY_TASK_SUBDIRS, relayDraftRecordPath,
  validateReviewPolicy
} from './project-store.mjs';
import { acceptanceEvidenceDigest } from './judging.mjs';
import { validVerification } from './evidence.mjs';
import { materializableDeferredGates, withGateLock } from './gate-store.mjs';
import { queueStatus, readProviderHold } from './queue-status.mjs';
import { enqueueTask, taskSourceFromOptions, taskSourceOptions } from './queue-store.mjs';
import { projectInitialBacklogPath, projectItemContext, validateProjectSpec } from './project.mjs';
import { projectBacklogRows, RELAY_COMPLETE_STATUSES, relayTaskSnapshot } from './project-change.mjs';

export async function projectRelayReconcile(root, { queue, project, beforeWrite, tasks } = {}) {
  project = normalizeProjectId(project);
  const spec = await readJson(projectConfigPathFor(root, project));
  if (Object.hasOwn(spec, 'reviewIdentity')) return { changed: 0 };
  if (spec.relayStatusReconciliation !== true || !spec.backlogSource
    || !spec.queues?.some((entry) => entry.queue === queue && entry.autostart === true)) return { changed: 0 };
  const acceptance = await projectAcceptanceRecord(root, spec);
  const ledger = acceptance?.record;
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)
    || !['in_progress', 'ongoing'].includes(ledger.status)
    || ledger.terminalState?.accepted === true || ledger.terminalAccepted === true) return { changed: 0 };
  const backlogFile = path.resolve(root, safeRelativePath(spec.backlogSource, 'project backlog source'));
  let backlogText;
  let backlog;
  try {
    backlogText = await readFile(backlogFile, 'utf8');
    backlog = JSON.parse(backlogText);
  } catch { return { changed: 0 }; }
  if (!backlog || typeof backlog !== 'object' || Array.isArray(backlog)) return { changed: 0 };
  const field = Array.isArray(backlog.items) ? 'items' : Array.isArray(backlog.tasks) ? 'tasks' : null;
  if (!field) return { changed: 0 };
  // Revision rounds keep the backlog binding but not the leading marker, so
  // resolve each completed task to the relay task that started its lineage.
  const snapshot = tasks ?? await relayTaskSnapshot(root, queue, ['done', 'failed']);
  const finished = new Map();
  for (const subdir of ['done', 'failed']) {
    for (const task of snapshot[subdir]) {
      if (task?.id && !finished.has(task.id)) finished.set(task.id, { task, subdir });
    }
  }
  const relayRoot = (task) => {
    const seen = new Set();
    let current = task;
    while (current && !seen.has(current.id)) {
      if (current.projectId !== project || current.backlogItemId !== task.backlogItemId) return null;
      seen.add(current.id);
      if (!current.revisionOf) {
        const marker = String(current.body ?? '').match(/^\[project-relay:([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)\](?:\n|$)/);
        return marker?.[1] === project && marker[2] === task.backlogItemId ? current.id : null;
      }
      current = finished.get(current.revisionOf)?.task;
    }
    return null;
  };
  const completed = new Map();
  for (const { task, subdir } of finished.values()) {
    if (subdir !== 'done' || task.projectId !== project || task.status !== 'completed'
      || typeof task.backlogItemId !== 'string'
      || !task.source?.channel || !task.source?.target || !task.source?.account || !task.source?.message_id) continue;
    const rootId = relayRoot(task);
    if (!rootId) continue;
    const evidence = completed.get(task.backlogItemId) ?? { roots: new Set(), taskIds: [] };
    evidence.roots.add(rootId);
    evidence.taskIds.push(task.id);
    completed.set(task.backlogItemId, evidence);
  }
  const itemCounts = new Map();
  for (const item of backlog[field]) {
    if (item?.id) itemCounts.set(item.id, (itemCounts.get(item.id) ?? 0) + 1);
  }
  let changed = 0;
  const items = [];
  for (const item of backlog[field]) {
    if (!item || typeof item !== 'object' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(String(item.id ?? ''))
      || itemCounts.get(item.id) !== 1
      || completed.get(item.id)?.roots.size !== 1
      || item.status !== 'ready' || item.autoRun !== true || item.scope !== 'local_only'
      || item.externalActionsAllowed !== false || item.humanGateRequired !== false) {
      items.push(item);
      continue;
    }
    // Legacy queue reconciliation is not an independent item verdict.
    // Once an item uses review, pending/rejected/owner-gated records must
    // never be promoted merely because its producer task completed.
    // An unreadable record is not an acceptance either.
    if (await exists(itemReviewFile(root, project, item.id))
      && (await readItemReview(root, project, item.id).catch(() => null))?.state !== 'accepted') {
      items.push(item);
      continue;
    }
    // One relay lineage may contain rejected rounds, but exactly one round
    // must carry an accepted, gate-free final judgement.
    let accepted = 0;
    for (const taskId of completed.get(item.id).taskIds) {
      const judgementFile = path.join(taskRuntimeDirFor(root, queue, taskId), 'final_judgement.json');
      const judgement = await exists(judgementFile) ? await readJson(judgementFile) : null;
      if (judgement?.outcome === 'ready_to_apply' && judgement.requires_human_gate === false) accepted += 1;
    }
    if (accepted !== 1) {
      items.push(item);
      continue;
    }
    items.push({ ...item, status: 'completed' });
    changed += 1;
  }
  if (changed) {
    const temporary = `${backlogFile}.${process.pid}.tmp`;
    await writeJson(temporary, { ...backlog, [field]: items });
    if (beforeWrite) await beforeWrite();
    // The backlog is shared with agents that may edit it from another queue
    // or process. Never replace a version this reconciliation did not read.
    let currentText = null;
    try { currentText = await readFile(backlogFile, 'utf8'); } catch {}
    if (currentText !== backlogText) {
      await rm(temporary, { force: true });
      return { changed: 0, conflict: true };
    }
    await rename(temporary, backlogFile);
  }
  return { changed };
}

// An independently accepted local item may outlive its development task's
// auxiliary-checkpoint formatting failure. Recover only that narrow case.
async function acceptedItemRelayRecovery(root, queue, task, judgement, predecessor) {
  if (task?.status !== 'needs_revision' || judgement?.outcome !== 'needs_revision'
    || judgement.requires_human_gate !== false || predecessor?.status !== 'accepted'
    || predecessor.scope !== 'local_only' || predecessor.externalActionsAllowed !== false
    || predecessor.humanGateRequired !== false) return false;
  const decision = predecessor.loopAcceptance;
  if (!Number.isSafeInteger(decision?.submission) || decision.submission < 1
    || !decision.decidedBy?.reviewerTaskId || !Array.isArray(decision.evidence) || !decision.evidence.length) return false;
  const state = await readItemReview(root, task.projectId, predecessor.id).catch(() => null);
  const submission = state?.submissions?.find((entry) => entry.sequence === decision.submission);
  if (state?.state !== 'accepted' || state.item !== predecessor.id || submission?.tier !== 'auto'
    || submission.decisions?.at(-1)?.decision !== 'accept'
    || submission.decisions.at(-1)?.by?.reviewerTaskId !== decision.decidedBy.reviewerTaskId
    || canonicalJson(submission.evidence) !== canonicalJson(decision.evidence)
    || !state.receipts?.some((entry) => entry.submission === decision.submission && entry.decision === 'accept')) return false;
  for (const evidence of decision.evidence) {
    if (typeof evidence?.path !== 'string' || !/^[a-f0-9]{64}$/.test(evidence.sha256 ?? '')) return false;
    const file = path.resolve(root, safeRelativePath(evidence.path, 'accepted item evidence'));
    const bytes = await readFile(file).catch(() => null);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== evidence.sha256) return false;
  }
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const reviewFiles = await listJson(path.join(dir, 'reviews'));
  if (!reviewFiles.length) return false;
  let substantiveAccepted = 0;
  for (const file of reviewFiles) {
    const review = await readJson(path.join(dir, 'reviews', file)).catch(() => null);
    if (review?.status === 'accepted' && review.checkpoint_id && review.checkpoint_id !== 'missing') {
      const checkpoint = await readJson(path.join(dir, 'checkpoints', file)).catch(() => null);
      if (checkpoint?.checkpoint_id !== review.checkpoint_id || checkpoint.status !== 'ready_for_acceptance'
        || !validVerification(checkpoint.verification)) return false;
      substantiveAccepted += 1;
      continue;
    }
    if (!['loop-doctor.json', 'project-item-submission.json'].includes(file)
      || review?.status !== 'revise' || review.checkpoint_id !== 'missing'
      || review.blocked?.length) return false;
    const auxiliary = await readJson(path.join(dir, 'checkpoints', file)).catch(() => null);
    if (!auxiliary || auxiliary.checkpoint_id !== undefined) return false;
  }
  return substantiveAccepted > 0;
}

// Opt-in queue approval is not an identity assertion. Never substitute for owner policies.
async function approvedLocalRelay(root, queue, task, j, spec, row, current) {
  if (spec.relayAfterQueueApproval !== true || spec.reviewIdentity || spec.localDevelopment?.humanReview
    || spec.humanReview || j.outcome !== 'ready_for_human_review' || j.requires_human_gate !== true
    || task.status !== 'completed' || !task.humanApprovedAt || !task.runPath
    || row.scope !== 'local_only' || row.externalActionsAllowed !== false || row.humanGateRequired !== false
    || row.status !== 'accepted' || !row.loopAcceptance?.decidedBy?.reviewerTaskId
    || !/^[a-f0-9]{64}$/.test(j.evidence_digest ?? '') || j.delivery_digests || j.waiting_on_authorization
    || j.task_id !== task.id || j.dispatch_status !== 'completed') return false;
  const done = current.done.find(t => t.id === task.id);
  if (!done || canonicalJson(done) !== canonicalJson(task)) return false;
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const file = path.join(dir, 'human_review_decision.json');
  if (task.humanReviewDecision !== path.relative(root, file)
    || await exists(path.join(dir, 'human_revision_request.json')) || await exists(path.join(dir, 'amendments/latest.json'))) return false;
  const d = await readJson(file);
  const transition = d.effects?.queueTransition;
  if (d.generated_by !== 'human_gate_decision_v1' || d.normal_approval?.project !== task.projectId
    || d.normal_approval.item !== row.id || d.task_id !== task.id || d.queue !== queue || d.decision !== 'approve'
    || d.created_at !== task.humanApprovedAt || d.run_path !== task.runPath || d.evidence_digest !== j.evidence_digest
    || d.effects?.approved !== true || transition?.from !== 'failed' || transition.to !== 'done'
    || transition.status !== 'completed' || d.lineage?.requestedTaskId !== task.id
    || canonicalJson(j) !== canonicalJson(await readJson(path.join(dir, 'final_judgement.json')))) return false;
  const state = await readItemReview(root, task.projectId, row.id);
  const sub = state?.submissions?.at(-1);
  const a = row.loopAcceptance;
  if (state?.state !== 'accepted' || sub?.tier !== 'auto' || sub.sequence !== a.submission
    || sub.decisions?.at(-1)?.decision !== 'accept'
    || sub.decisions.at(-1).by?.reviewerTaskId !== a.decidedBy.reviewerTaskId
    || !state.receipts?.some(r => r.submission === a.submission && r.decision === 'accept')
    || !a.evidence?.length || canonicalJson(a.evidence) !== canonicalJson(sub.evidence)) return false;
  for (const e of a.evidence) {
    const bytes = await readFile(path.resolve(root, safeRelativePath(e.path, 'review evidence')));
    if (createHash('sha256').update(bytes).digest('hex') !== e.sha256) return false;
  }
  const cp = path.join(dir, 'checkpoints');
  const hashes = new Map();
  for (const name of await listJson(cp)) hashes.set(name, createHash('sha256').update(await readFile(path.join(cp, name))).digest('hex'));
  return hashes.size > 0 && j.evidence_digest === acceptanceEvidenceDigest(
    await readJson(path.join(dir, 'task_contract.json')), await readJson(path.join(dir, 'acceptance_plan.json')),
    await readJson(path.join(dir, 'dev_plan.json')), hashes);
}

export async function projectRelayNext(root, { queue, task, finalJudgement, tasks } = {}) {
  if (!task?.projectId || (finalJudgement?.requires_human_gate && !task.humanApprovedAt)) return null;
  const project = normalizeProjectId(task.projectId);
  if (await pendingProjectChange(root, project)) return null;
  const spec = await readJson(projectConfigPathFor(root, project));
  if (!spec.queues?.some((entry) => entry.queue === queue && entry.autostart === true)) return null;
  const acceptance = await projectAcceptanceRecord(root, spec);
  const ledger = acceptance?.record;
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)
    || !['in_progress', 'ongoing'].includes(ledger.status)
    || ledger.terminalState?.accepted === true || ledger.terminalAccepted === true) return null;
  if (!task.source?.channel || !task.source?.target || !task.source?.account || !task.source?.message_id) return null;
  // A completed queue task is not proof that any particular backlog item was
  // accepted. Require a durable binding before advancing to another item.
  const predecessorId = task.backlogItemId;
  if (typeof predecessorId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(predecessorId)) return null;
  const queueState = await queueStatus(root, queue);
  if (queueState.queued || queueState.active || queueState.waiting) return null;
  const snapshot = tasks ?? await relayTaskSnapshot(root, queue);
  await projectRelayReconcile(root, { queue, project, tasks: snapshot });
  // One item start at a time per project (a conversation may start one too):
  // re-read what is in flight under the lock.
  return withFileMutex(projectRelayLock(root, queue, project), { label: 'project relay', timeoutMs: 30_000 }, async () => {
    // A conversation may have started an item since the idle check above.
    const now = await queueStatus(root, queue);
    if (now.queued || now.active || now.waiting) return null;
    const current = await relayTaskSnapshot(root, queue);
    const view = await relayBacklogView(root, project, spec, current);
    if (!view) return null;
    const predecessor = view.byId.get(predecessorId);
    if (!RELAY_COMPLETE_STATUSES.has(predecessor?.status) || view.reviewOpen.has(predecessorId)) return null;
    // A legacy completed label cannot bypass an existing independent review.
    if (await exists(itemReviewFile(root, project, predecessorId))
      && (await readItemReview(root, project, predecessorId).catch(() => null))?.state !== 'accepted') return null;
    // A task that did not end ready_to_apply relays on only in the narrow
    // recovery case (its item independently accepted).
    if (finalJudgement?.requires_human_gate) {
      if (canonicalJson(await readJson(projectConfigPathFor(root, project))) !== canonicalJson(spec)) return null;
      if (!await approvedLocalRelay(root, queue, task, finalJudgement, spec, predecessor, current).catch(() => false)) return null;
    } else if (finalJudgement?.outcome !== 'ready_to_apply'
      && !await acceptedItemRelayRecovery(root, queue, task, finalJudgement, predecessor)) return null;
    const item = view.items.find((candidate) => !relayItemBlocker(candidate, view));
    if (!item) return null;
    const { task: _started, ...relayed } = await enqueueRelayItem(root, queue, project, item, task.source);
    return relayed;
  });
}

// The project's backlog as relay sees it, with what is already in flight.
// Null when the project has no readable backlog.
export async function relayBacklogView(root, project, spec, snapshot) {
  const backlogSource = spec.backlogSource ?? spec.authoritativeBacklog;
  if (typeof backlogSource !== 'string' || !backlogSource.trim()) return null;
  let backlog;
  try {
    backlog = await readJson(path.resolve(root, safeRelativePath(backlogSource, 'project backlog source')));
  } catch { return null; }
  const rows = Array.isArray(backlog?.items) ? backlog.items : Array.isArray(backlog?.tasks) ? backlog.tasks : null;
  if (!rows?.length) return null;
  return relayViewFromRows(root, project, spec, rows, snapshot);
}

async function relayViewFromRows(root, project, spec, rows, snapshot) {
  // Chat and the scheduler can read a project without running setup.
  validateReviewPolicy(spec);
  // Ambiguous ids cannot prove a predecessor or dependency, and cannot be
  // relayed: drop every row that shares its id with another row.
  const items = rows.filter((item) => item && typeof item === 'object' && !Array.isArray(item));
  const idCounts = new Map();
  for (const item of items) idCounts.set(item.id, (idCounts.get(item.id) ?? 0) + 1);
  const byId = new Map(items.filter((item) => idCounts.get(item.id) === 1).map((item) => [item.id, item]));
  const queuedBodies = RELAY_TASK_SUBDIRS.flatMap((subdir) => snapshot[subdir].map((entry) => String(entry?.body ?? '')));
  // An item an unreconciled amendment names may no longer be what the
  // backlog says: wait for the project files to be updated.
  const amendedItems = new Set((await readProjectReconciliation(root, project).catch(() => ({ pending: [] }))).pending.flatMap((entry) => (entry.items ?? []).map(String)));
  const openBodies = ['inbox', 'active', 'waiting'].flatMap((subdir) => (snapshot[subdir] ?? []).map((entry) => String(entry?.body ?? '')));
  // An item whose independent review exists but is not accepted (or cannot
  // be read) is not done, whatever its backlog row says: items that depend on
  // it wait.
  const reviewStates = new Map((await projectItemReviews(root, project).catch(() => [])).map((entry) => [String(entry.item), entry.state]));
  const hostSpecDigest = spec.reviewIdentity === 'host-v1' ? reviewHash(spec) : null;
  const reviewOpen = new Set([...reviewStates].filter(([, state]) => state !== 'accepted').map(([item]) => item));
  for (const item of items) {
    const id = String(item?.id ?? '');
    if (!id) continue;
    if (hostSpecDigest && RELAY_COMPLETE_STATUSES.has(item.status)) {
      const accepted = reviewStates.get(id) === 'accepted' &&
        await readItemReview(root, project, id).then(state => hasHostAcceptance(project, hostSpecDigest, item, state)).catch(() => false);
      if (!accepted) reviewOpen.add(id);
      continue;
    }
    if (reviewStates.has(id) || !await exists(itemReviewFile(root, project, id)).catch(() => false)) continue;
    if (!(await readItemReview(root, project, id).catch(() => null))?.submissions?.length) reviewOpen.add(id);
  }
  // Each item's tasks in this queue, newest last: relay tasks (by marker) and
  // tasks bound to the item (a revision keeps the binding, not the marker).
  const itemTasks = new Map();
  for (const subdir of RELAY_TASK_SUBDIRS) {
    for (const entry of snapshot[subdir] ?? []) {
      if (entry?.itemReview) continue;
      const marker = String(entry?.body ?? '').match(/^\[project-relay:([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)\]/);
      const item = marker?.[1] === project ? marker[2]
        : entry?.projectId === project && typeof entry.backlogItemId === 'string' ? entry.backlogItemId : null;
      if (!item) continue;
      const list = itemTasks.get(item) ?? [];
      list.push({ subdir, status: entry.status ?? null, time: taskRecency(entry) });
      itemTasks.set(item, list);
    }
  }
  for (const list of itemTasks.values()) list.sort((a, b) => a.time - b.time);
  // Whether the project requires item review (see projectItemReviewRequired).
  const reviewRequired = (id) => spec?.itemReview === 'required' ? true
    : spec?.itemReview === 'optional' ? reviewStates.has(String(id))
    : reviewStates.size > 0;
  return { project, items, byId, queuedBodies, openBodies, amendedItems, reviewOpen, reviewStates, itemTasks, reviewRequired, hostReview: Boolean(hostSpecDigest) };
}

// Review verdicts that send an item back for more work; relay starts it
// again (a bounded number of times) instead of waiting on a finished task.
const RELAY_REWORK_STATES = new Set(['rejected', 'evidence_changed', 'resubmit_required']);
const RELAY_ITEM_TASK_LIMIT = 3;

// Why relay would not start this item (null: it would). The same rules hold
// for an item started from a conversation.
export function relayItemBlocker(candidate, { project, hostReview, byId, queuedBodies, openBodies = queuedBodies, amendedItems, reviewOpen = new Set(), reviewStates = new Map(), itemTasks = new Map(), reviewRequired = () => false }) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(String(candidate.id ?? '')) || byId.get(candidate.id) !== candidate) return 'ambiguous_id';
  const reviewState = reviewStates.get(String(candidate.id));
  // Sent back by its review: more work on it when its row says ready, in
  // progress or done (a row marked completed before the review, or by its
  // worker). A row a person set otherwise (cancelled, deferred, blocked) is
  // their call.
  // Dropped by a change request (or by hand): not work, whatever its tasks.
  if (String(candidate.status ?? '').toLowerCase() === 'cancelled') return 'cancelled';
  const sentBack = RELAY_REWORK_STATES.has(reviewState)
    && (candidate.status === 'ready' || candidate.status === 'in_progress' || RELAY_COMPLETE_STATUSES.has(candidate.status));
  if (!sentBack && RELAY_COMPLETE_STATUSES.has(candidate.status)) {
    // Apply the same proof test to the last item as to a dependency.
    if (hostReview && reviewOpen.has(String(candidate.id)))
      return ITEM_REVIEW_OPEN.has(reviewState) ? 'under_review' : 'host_review_required';
    return 'already_complete';
  }
  if (amendedItems.has(String(candidate.id))) return 'pending_amendment';
  const marker = `[project-relay:${project}/${candidate.id}]`;
  // Submitted and waiting for its review or the owner: not development work.
  if (reviewState === 'pending_review' || reviewState === 'awaiting_owner_decision') return 'under_review';
  if (sentBack) {
    // Started again only after a task that finished and was reviewed: not
    // while one is going, not after a task a person stopped or one that
    // failed (those are a person's call), and up to a limit of tasks for the
    // item in this queue (then a person looks at it).
    const tasks = itemTasks.get(String(candidate.id)) ?? [];
    if (openBodies.some((body) => body.includes(marker)) || tasks.some((task) => ['inbox', 'active', 'waiting'].includes(task.subdir))) return 'has_task';
    if (tasks.length && tasks.at(-1).subdir !== 'done') return 'has_task';
    if (tasks.length >= RELAY_ITEM_TASK_LIMIT) return 'needs_person';
  } else if (queuedBodies.some((body) => body.includes(marker))) {
    // Relay starts an item once: a task for it exists (queued, running, done,
    // failed or canceled; a person requeues that task to run it again).
    return 'has_task';
  }
  if (!sentBack && candidate.status !== 'ready') return 'not_ready';
  if (candidate.blocked === true || candidate.requires_human_input === true || candidate.humanGateRequired !== false) return 'needs_person';
  if (candidate.scope !== 'local_only' || candidate.externalActionsAllowed !== false) return 'not_local_only';
  if (candidate.autoRun !== true) return 'not_ready';
  if (typeof candidate.title !== 'string' || !candidate.title.trim() || typeof candidate.task !== 'string' || !candidate.task.trim()) return 'incomplete_item';
  const dependencies = candidate.dependsOn ?? candidate.depends_on ?? [];
  // A dependency is done when its row says so and no review holds it. In a
  // project that requires review, a dependency whose latest task ended
  // without finishing (no submission) is not done until its review accepts it,
  // even if its row was marked completed.
  const dependencyDone = (id) => {
    if (!RELAY_COMPLETE_STATUSES.has(byId.get(id)?.status) || reviewOpen.has(String(id))) return false;
    const tasks = itemTasks.get(String(id)) ?? [];
    return !(reviewRequired(id) && reviewStates.get(String(id)) !== 'accepted' && tasks.length && tasks.at(-1).subdir !== 'done');
  };
  if (!Array.isArray(dependencies) || !dependencies.every(dependencyDone)) return 'dependencies_pending';
  return null;
}

// A conversation asking to continue a project whose backlog relay runs (an
// autostart queue with a backlog file): the request starts the next item relay
// would start, or the item the message names, as a task bound to that item,
// instead of a broad task no item can be attributed to. Null when the message
// is not such a request (it is routed as before). Strict on purpose: any word
// beyond the names and a few filler words ("continue the project, deploy",
// "继续项目，停下", a question) is new work or not an order, and routes as before.
const CONTINUE_FILLER_CJK = ['请', '帮我', '麻烦', '继续', '接着', '恢复', '开发', '推进', '完成', '执行', '做', '项目', '这个', '当前', '的', '下一个', '下一项', '下个', '条目', '吧', '一下', '好的', '好', '嗯', '行', '谢谢', '辛苦了', '辛苦'];
const CONTINUE_FILLER_EN = new Set(['please', 'continue', 'resume', 'keep', 'going', 'working', 'work', 'on', 'with', 'the', 'this', 'project', 'next', 'item', 'developing', 'development', 'to', 'go', 'carry', 'proceed', 'ahead', 'and', 'ok', 'okay', 'thanks', 'thank', 'you']);
export function continueProjectRequest(message, spec, items = []) {
  let text = String(message ?? '').normalize('NFKC').toLowerCase().trim();
  // The documented order forms: "走 loop：…", "走 loop …", "请走 loop：…",
  // "Use Loop Engineering: …", "Use Loop Engineering to …".
  // Emoji and a leading acknowledgement ("好的，", "ok,") are not content.
  // Only approving emoji are filler; any other (❌, 🛑, 🤔) may mean the opposite.
  text = text.replace(/[\u{1F3FB}-\u{1F3FF}\u{FE0F}\u{200D}]/gu, '').replace(/(?:👍|🙏|✅|👌|💪|🚀|❤|🙂|😊)/gu, ' ').trim();
  if (/\p{Extended_Pictographic}/u.test(text)) return null;
  text = text.replace(/^\s*(?:好的|好|嗯|行|谢谢|辛苦了|ok(?:ay)?|thanks|thank\s+you)\s*[,，.。!！]?\s*/i, '');
  text = text.replace(/^\s*(?:请\s*)?(?:走\s*loop|use\s+loop\s+engineering)(?:\s+to\b)?\s*[:：,，]?\s*/i, '');
  text = text.replace(/^\s*(?:好的|好|嗯|行|ok(?:ay)?)\s*[,，.。!！]?\s*/i, '');
  if (!/^(?:(?:请|帮我|麻烦|please)\s*)?(?:继续|接着|恢复|continue\b|resume\b|keep\s+going\b|go\s+on\b|carry\s+on\b|proceed\b|go\s+ahead\b)/.test(text)) return null;
  // A question or a refusal is not an order to continue.
  if (/[?？]|吗\s*$|(?:不要|别|停|暂停|取消|\bstop\b|\bdon'?t\b|\bno\b|\bnot\b)/.test(text)) return null;
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ascii = (value) => /^[\x00-\x7f]+$/.test(value);
  // A name as a whole word (ASCII) or as a substring (CJK).
  const nameMatch = (name) => {
    const value = String(name ?? '').toLowerCase().trim();
    if (!value) return null;
    if (!ascii(value)) return value.length >= 2 && text.includes(value) ? value : null;
    return new RegExp(`(^|[^a-z0-9_.-])${escape(value)}(?![a-z0-9_-]|\\.[a-z0-9])`).test(text) ? value : null;
  };
  // An item id that is a filler word ("on", "a") or a single character is not
  // a name a person uses for it.
  const named = items.filter((item) => {
    const id = String(item?.id ?? '').toLowerCase();
    const idUsable = id.length >= 2 && !CONTINUE_FILLER_EN.has(id) && !CONTINUE_FILLER_CJK.includes(id);
    const title = String(item?.title ?? '').trim().toLowerCase();
    const titleUsable = title.length >= 2 && !CONTINUE_FILLER_CJK.includes(title) && !CONTINUE_FILLER_EN.has(title);
    return (idUsable && nameMatch(id)) || (titleUsable && nameMatch(item.title));
  });
  // Only the request itself may remain: remove names (longest first, whole
  // words for ASCII) and filler words; anything left is new work.
  let rest = text;
  const names = [spec?.project, spec?.name, spec?.title, ...named.flatMap((item) => [item.id, item.title])]
    .filter((name) => typeof name === 'string' && name.trim()).map((name) => name.toLowerCase().trim()).sort((a, b) => b.length - a.length);
  for (const name of names) {
    rest = ascii(name)
      ? rest.replace(new RegExp(`(^|[^a-z0-9_.-])${escape(name)}(?![a-z0-9_-]|\\.[a-z0-9])`, 'g'), '$1 ')
      : rest.split(name).join(' ');
  }
  for (const word of CONTINUE_FILLER_CJK.slice().sort((a, b) => b.length - a.length)) rest = rest.split(word).join(' ');
  rest = rest.replace(/[a-z][a-z'-]*/g, (word) => CONTINUE_FILLER_EN.has(word) ? ' ' : word)
    .replace(/\bkeep\b|\bgoing\b/g, ' ')
    .replace(/[\s,，.。!！:：;；、\-_"'“”‘’()（）]+/g, '');
  if (rest.length > 0) return null;
  return { named: named.length === 1 ? named[0] : null, ambiguous: named.length > 1 };
}

// Whether relay can carry this project on from a completed item: the same
// conditions projectRelayNext and projectRelayReconcile require.
export async function projectRelayRuns(root, spec, queue) {
  if (!spec?.queues?.some((entry) => entry.queue === queue && entry.autostart === true)) return false;
  if (typeof (spec.backlogSource ?? spec.authoritativeBacklog) !== 'string') return false;
  const ledger = (await projectAcceptanceRecord(root, spec).catch(() => null))?.record;
  return Boolean(ledger && typeof ledger === 'object' && !Array.isArray(ledger)
    && ['in_progress', 'ongoing'].includes(ledger.status)
    && ledger.terminalState?.accepted !== true && ledger.terminalAccepted !== true);
}

// The project's relay starts one item at a time: a conversation and the
// scheduler must not both start the same item.
export function projectRelayLock(root, queue, project) {
  return path.join(queueDirFor(root, queue), 'scheduler', `relay-${normalizeProjectId(project)}.lock`);
}

// The phrase that starts a relay project's next item from a conversation.
export const relayStartMessage = (project) => `走 loop：继续项目 ${project}`;

// A task that drafts a relay backlog for a person to review. Its body starts
// with this marker; the draft is a file in the task's runtime folder (every
// worker, worktree or not, writes there), which --use-draft copies next to
// the project's backlog once a person has looked at it.
const relayDraftMarker = (project) => `[relay-backlog-draft:${project}]`;
const RELAY_DRAFT_FILE = 'relay-backlog.draft.json';

// Where the registered draft task is now, and whether it wrote its draft.
async function relayDraftState(root, project) {
  const record = await readRelayDraftRecord(root, project);
  if (!record) return null;
  let subdir = null;
  let task = null;
  for (const candidate of RELAY_TASK_SUBDIRS) {
    const found = await readJson(path.join(queueSubdirFor(root, record.queue, candidate), `${safeTaskId(record.taskId)}.json`)).catch(() => null);
    if (found?.id === record.taskId) { subdir = candidate; task = found; break; }
  }
  const file = recordedPath(path.relative(root, path.join(taskRuntimeDirFor(root, record.queue, record.taskId), RELAY_DRAFT_FILE)));
  return {
    taskId: record.taskId,
    queue: record.queue,
    subdir,
    status: task?.status ?? null,
    running: ['inbox', 'active', 'waiting'].includes(subdir),
    file,
    written: await exists(path.join(root, file)),
    ...(record.usedAt ? { usedAt: record.usedAt } : {})
  };
}

// The drafting rules, in a file the task points to: the task body itself
// stays free of words that would make a read-and-write-a-draft task look risky.
function relayDraftRules(project, source) {
  return [
    `# Relay backlog draft: ${project}`,
    '',
    `Turn the current backlog (${source}) into a backlog that relay can run item by item. Read it and the project documents it points to; change none of them.`,
    '',
    'Write one JSON file:',
    '',
    '```json',
    `{ "version": 1, "project": "${project}", "source": "${source}", "items": [ ... ] }`,
    '```',
    '',
    'Each item:',
    '',
    '- `id`: unique; letters, digits, `.`, `_` and `-`, starting with a letter or digit.',
    '- `title`: short.',
    '- `task`: what to do, and what "done" means for this item.',
    '- `acceptance`: a list of checks that show the item is done.',
    '- `dependsOn`: ids of items that must be completed first (empty when none).',
    '',
    'Work that can be done and checked inside this workspace alone:',
    '',
    '```json',
    '"status": "ready", "autoRun": true, "scope": "local_only", "externalActionsAllowed": false, "humanGateRequired": false',
    '```',
    '',
    'Work that needs accounts, keys, a live system, a release or a decision by someone outside the workspace:',
    '',
    '```json',
    '"status": "blocked", "autoRun": false, "humanGateRequired": true',
    '```',
    '',
    'and say in `task` what is needed.',
    '',
    'Rules:',
    '',
    '- Do not list work that is already done; mention it in the final summary instead.',
    '- Keep each item small enough for one task (a few hours of work), and closely related work in one item.',
    '- Do not invent work the backlog and documents do not support; list open questions in the final summary.',
    '- Put the final integrated check of the whole project last, depending on the items it checks.',
    ''
  ].join('\n');
}

// Switch an existing project to item-by-item relay. Read-only unless
// options.apply: reports what would change, which items relay could start and
// why the others wait, and the project's tasks no item is bound to.
export async function projectRelaySetup(root, options = {}) {
  const project = normalizeProjectId(options.project ?? options.name);
  const configFile = projectConfigPathFor(root, project);
  const spec = await readJson(configFile);
  validateProjectSpec(spec);
  const problems = [];
  const changes = [];
  const queues = spec.queues.map((entry) => entry.queue);
  const queue = options.queue ? normalizeLoopId(options.queue) : queues.length === 1 ? queues[0] : null;
  if (!queue) problems.push({ code: 'queue_required', detail: `The project has ${queues.length} queues (${queues.join(', ')}): name the one relay runs on with --queue.` });
  else if (!queues.includes(queue)) problems.push({ code: 'queue_not_in_project', detail: `Queue ${queue} is not one of the project's queues (${queues.join(', ')}).` });

  // The backlog relay reads: --backlog, else the configured file, else the
  // embedded backlog exported to the project's backlog file.
  const relative = (file) => recordedPath(path.relative(root, file));
  let current = spec.backlogSource ?? spec.authoritativeBacklog ?? null;
  // A project with only an embedded backlog moves it to the project's backlog
  // file (written by project-plan, else exported now): relay records progress
  // in the file, and an embedded copy would drift from it.
  const embeddedOnly = !current && Array.isArray(spec.backlog) && spec.backlog.length > 0;
  let exportEmbedded = false;
  if (embeddedOnly) {
    const file = projectInitialBacklogPath(root, project);
    current = relative(file);
    exportEmbedded = !await exists(file);
    changes.push(`backlog: move the embedded backlog to ${current}${exportEmbedded ? ' (exported)' : ' (already written by project-plan)'}`);
  }
  const backlogDirOf = (file) => file ? path.posix.dirname(file) : relative(path.dirname(projectInitialBacklogPath(root, project)));
  const draftDestination = path.posix.join(backlogDirOf(current), 'relay-backlog.json');
  const snapshot = queue && queues.includes(queue)
    ? await relayTaskSnapshot(root, queue, RELAY_TASK_SUBDIRS, { tolerant: true })
    : Object.fromEntries(RELAY_TASK_SUBDIRS.map((subdir) => [subdir, []]));
  const draftTask = await relayDraftState(root, project);
  if (options.draftBacklog) return projectRelayDraft(root, { options, project, queue, problems, current: current ?? (Array.isArray(spec.backlog) ? relative(configFile) : null), draftDestination, relative });
  if (options.useDraft && options.backlog) problems.push({ code: 'draft_and_backlog', detail: 'Pass --use-draft or --backlog, not both.' });

  let target = options.backlog ? relative(path.resolve(root, safeRelativePath(options.backlog, 'backlog'))) : current;
  let rows = null;
  let draftText = null;
  let replaceDestination = false;
  const liveSource = spec.backlogSource ?? spec.authoritativeBacklog ?? null;
  if (options.useDraft) {
    // The registered draft becomes the backlog, copied next to the current one.
    target = draftDestination;
    if (!draftTask) problems.push({ code: 'no_draft', detail: 'No draft task for this project: run with --draft-backlog first.' });
    else if (draftTask.running) problems.push({ code: 'draft_not_finished', detail: `The draft task ${draftTask.taskId} is still ${draftTask.subdir === 'waiting' ? 'waiting' : 'queued or running'}.` });
    else if (draftTask.usedAt) problems.push({ code: 'draft_already_used', detail: `The draft of task ${draftTask.taskId} was already switched to (${draftTask.usedAt}). For a new draft, run with --draft-backlog.` });
    else if (!draftTask.written) problems.push({ code: 'draft_missing', detail: `The draft task ${draftTask.taskId} (${draftTask.subdir ?? 'task file not found'}) wrote no ${draftTask.file}.` });
    else {
      draftText = await readFile(path.join(root, draftTask.file), 'utf8');
      let loaded = null;
      try { loaded = JSON.parse(draftText); } catch { /* reported below */ }
      rows = Array.isArray(loaded?.items) ? loaded.items : Array.isArray(loaded?.tasks) ? loaded.tasks : null;
      if (!rows?.length) problems.push({ code: 'draft_unreadable', detail: `${draftTask.file} is not JSON with an "items" list.` });
      const existing = await readFile(path.resolve(root, safeRelativePath(draftDestination, 'backlog')), 'utf8').catch(() => null);
      const live = draftDestination === liveSource;
      if (existing !== null && existing !== draftText) {
        // An existing copy (the backlog relay uses, when it is the live one)
        // holds progress: replace it only when asked, and back it up first.
        if (!options.force) problems.push({ code: 'draft_destination_exists', detail: `${draftDestination} exists and differs from the draft${live ? '; it is the project\'s backlog, where relay records progress' : ''}. Pass --force to replace it (it is backed up first).` });
        else { replaceDestination = true; changes.push(`backlog: back up ${draftDestination}, then replace it with the draft ${draftTask.file}`); }
      } else if (existing !== draftText) changes.push(`backlog: copy the draft ${draftTask.file} to ${draftDestination}`);
    }
  }
  if (!options.useDraft && !target) problems.push({ code: 'no_backlog', detail: 'The project has no backlog: pass --backlog <file>.' });
  else if (!options.useDraft && exportEmbedded && target === current) rows = spec.backlog;
  else if (!options.useDraft) {
    const loaded = await readJson(path.resolve(root, safeRelativePath(target, 'backlog'))).catch(() => null);
    rows = Array.isArray(loaded?.items) ? loaded.items : Array.isArray(loaded?.tasks) ? loaded.tasks : null;
    if (!rows?.length) problems.push({ code: 'backlog_unreadable', detail: `${target} is missing, unreadable, or has no "items" or "tasks" list.` });
  }
  // The embedded backlog leaves the config: when the file project-plan wrote
  // has since diverged from it, which one is right is the person's call.
  if (embeddedOnly && !exportEmbedded && !options.backlog && !options.useDraft) {
    const file = await readJson(path.resolve(root, safeRelativePath(current, 'backlog'))).catch(() => null);
    const fileRows = Array.isArray(file?.items) ? file.items : Array.isArray(file?.tasks) ? file.tasks : null;
    if (JSON.stringify(fileRows) !== JSON.stringify(spec.backlog)) {
      const byId = (list) => new Map((list ?? []).map((item) => [String(item?.id), JSON.stringify(item)]));
      const a = byId(spec.backlog);
      const b = byId(fileRows);
      const differing = [...new Set([...a.keys(), ...b.keys()])].filter((id) => a.get(id) !== b.get(id));
      problems.push({ code: 'embedded_backlog_differs', detail: `The config's embedded backlog and ${current} differ (${differing.join(', ') || 'order'}). Make ${current} what the project should run, or pass --backlog <file>; the embedded copy stays in the config backup.` });
    }
  }
  if (target && target !== (spec.backlogSource ?? spec.authoritativeBacklog ?? null)) changes.push(`backlogSource: ${spec.backlogSource ?? spec.authoritativeBacklog ?? '(none)'} -> ${target}`);

  // Relay continues only while the project's acceptance record is in progress.
  const acceptance = await projectAcceptanceRecord(root, spec).catch(() => null);
  const configuredRecord = spec.acceptanceLedger ?? spec.ledger ?? spec.terminalContract ?? null;
  let createLedger = false;
  if (configuredRecord && !acceptance) problems.push({ code: 'acceptance_record_unreadable', detail: `The project's acceptance record ${configuredRecord} is missing or unreadable.` });
  else if (acceptance && acceptedTerminalRecord(acceptance.record)) problems.push({ code: 'project_accepted', detail: `${configuredRecord} says the project is accepted; relay starts no items.` });
  else if (acceptance && (acceptance.record?.terminalState?.accepted === true || acceptance.record?.terminalAccepted === true || !['in_progress', 'ongoing'].includes(acceptance.record?.status))) {
    problems.push({ code: 'acceptance_status', detail: `${configuredRecord} has status "${acceptance.record?.status}"; relay needs "in_progress" (or "ongoing"). If the project is still in progress, set that by hand: this command does not change an existing record.` });
  } else if (!acceptance) {
    createLedger = true;
    changes.push(`acceptanceLedger: create ${relative(projectAcceptanceLedgerPath(root, project))} (status in_progress)`);
  }

  const queueEntry = spec.queues.find((entry) => entry.queue === queue);
  if (queueEntry && queueEntry.autostart !== true) changes.push(`queue ${queue}: autostart true`);
  const hostReview = spec.reviewIdentity === 'host-v1';
  if (!hostReview && spec.relayStatusReconciliation !== true) changes.push('relayStatusReconciliation: true');
  if (spec.relay === false) changes.push('relay: true');

  const next = {
    ...spec,
    ...(target && !(hostReview && target === liveSource) ? { backlogSource: target } : {}),
    ...(target && current && target !== current ? { historyBacklog: current } : {}),
    ...(createLedger ? { acceptanceLedger: relative(projectAcceptanceLedgerPath(root, project)) } : {}),
    ...(hostReview ? {} : { relayStatusReconciliation: true }),
    queues: spec.queues.map((entry) => entry.queue === queue ? { ...entry, autostart: true } : entry)
  };
  if (spec.relay === false) next.relay = true;
  if (target && next.authoritativeBacklog && next.authoritativeBacklog !== target) delete next.authoritativeBacklog;
  if (embeddedOnly) delete next.backlog;

  // Preview the same policy and backlog that --apply would install.
  const items = [];
  const waiting = {};
  if (rows?.length) {
    const view = await relayViewFromRows(root, project, next, rows, snapshot);
    for (const item of view.items) {
      const reason = relayItemBlocker(item, view);
      items.push({ id: item.id ?? null, title: item.title ?? null, status: item.status ?? null, ...(reason ? { waiting: reason } : { startable: true }) });
      if (reason && reason !== 'already_complete' && reason !== 'cancelled') (waiting[reason] ??= []).push(String(item.id ?? '?'));
    }
  }
  const startable = items.filter((item) => item.startable).map((item) => item.id);
  const open = items.filter((item) => item.waiting !== 'already_complete' && item.waiting !== 'cancelled').length;

  // This project's work no item is bound to.
  const unboundTasks = [];
  for (const subdir of ['inbox', 'active', 'waiting']) {
    for (const task of snapshot[subdir] ?? []) {
      if (task?.projectId === project && !task.backlogItemId && !task.itemReview) unboundTasks.push({ taskId: task.id, subdir, title: task.title ?? null });
    }
  }

  // No item can start: the backlog was not written for relay. Offer a draft
  // (unless one is under way or waiting to be used).
  const waitingOnWork = Object.keys(waiting).every((reason) =>
    ['has_task', 'dependencies_pending'].includes(reason) ||
    (hostReview && ['host_review_required', 'under_review'].includes(reason)));
  const draft = !options.useDraft && rows?.length && open > 0 && startable.length === 0 && !waitingOnWork
    ? { command: `loop-engineering project-relay-setup --root ${root} --project ${project}${options.queue ? ` --queue ${queue}` : ''} --draft-backlog` }
    : null;

  let applied = false;
  let backup = null;
  if (options.apply && !problems.length) {
    if (draftText !== null) {
      const destination = path.resolve(root, safeRelativePath(draftDestination, 'backlog'));
      await mkdir(path.dirname(destination), { recursive: true });
      if (replaceDestination) await copyFile(destination, `${destination}.bak-${isoStamp()}`);
      await writeFile(destination, draftText);
      const record = await readRelayDraftRecord(root, project);
      await writeJson(relayDraftRecordPath(root, project), { ...record, usedAt: new Date().toISOString() });
    }
    if (exportEmbedded) await writeJson(path.resolve(root, safeRelativePath(current, 'backlog')), { version: 1, project, generatedAt: new Date().toISOString(), tasks: spec.backlog });
    if (createLedger) {
      await writeJson(projectAcceptanceLedgerPath(root, project), {
        version: 1, project, status: 'in_progress', unmet: [], blockers: [],
        note: 'Project acceptance record. Set status to "accepted" only when the whole project is accepted.',
        createdAt: new Date().toISOString()
      });
    }
    if (JSON.stringify(next) !== JSON.stringify(spec)) {
      backup = `${configFile}.bak-${isoStamp()}`;
      await copyFile(configFile, backup);
      await writeJson(configFile, next);
    }
    applied = true;
  }
  return {
    project,
    queue,
    apply: Boolean(options.apply),
    applied,
    ok: problems.length === 0,
    problems,
    changes,
    ...(backup ? { backup: relative(backup) } : {}),
    backlog: target,
    items,
    startable,
    waiting,
    unboundTasks,
    ...(draft ? { draft } : {}),
    ...(draftTask ? { draftTask } : {}),
    startMessage: relayStartMessage(project),
    nextSteps: [
      ...(problems.length ? ['Fix the problems above, then run this again.'] : []),
      ...(!options.apply && !problems.length && changes.length ? ['Run again with --apply to make these changes.'] : []),
      ...(draftTask && !options.useDraft && !draftTask.usedAt && draftTask.written && !draftTask.running ? [`A draft is ready: review ${draftTask.file}, then run this again with --use-draft (and then --use-draft --apply).`] : []),
      ...(draftTask && !options.useDraft && draftTask.running ? [`The draft task ${draftTask.taskId} is under way; its result is announced in its conversation.`] : []),
      ...(draft && !(draftTask && !draftTask.usedAt && (draftTask.written || draftTask.running)) ? [`No item can start: the backlog was not written for relay. Have the loop draft one: ${draft.command} (then again with --apply).`] : []),
      ...(unboundTasks.length ? [`Tasks no item is bound to (${unboundTasks.map((task) => task.taskId).join(', ')}): "${relayStartMessage(project)}" from their conversation replaces them by the next item; otherwise stop them with queue-cancel --include-active.`] : []),
      ...(startable.length ? [`To start, send in the conversation that should hear about the project: ${relayStartMessage(project)}`] : [])
    ]
  };
}

// --draft-backlog: queue one task that drafts a relay backlog for a person to
// review. Changes nothing in the project; writes only with --apply.
async function projectRelayDraft(root, { options, project, queue, problems, current, draftDestination, relative }) {
  if (!current) problems.push({ code: 'no_backlog', detail: 'The project has no backlog to draft from.' });
  const running = async () => {
    const state = await relayDraftState(root, project);
    return state?.running ? { code: 'draft_running', detail: `The draft task ${state.taskId} (queue ${state.queue}) is already ${state.subdir === 'waiting' ? 'waiting' : 'queued or running'}.` } : null;
  };
  const busy = await running();
  if (busy) problems.push(busy);
  const rulesFile = path.join(projectRuntimeDirFor(root, project), 'relay-draft-rules.md');
  const title = `Draft item backlog for ${project}`;
  // The task's contract comes from its registration (low risk: it reads the
  // backlog and writes one draft file), not from words in its text.
  const body = [
    relayDraftMarker(project),
    `Draft an item backlog for project ${project}, for a person to review.`,
    `Read the current backlog ${current} and the rules in ${relative(rulesFile)}.`,
    `Write the draft only to ${RELAY_DRAFT_FILE} in this task's runtime folder (LOOP_TASK_RUNTIME_DIR, that is runtime/loops/${queue}/tasks/<this task id>/ under the workspace). Leave ${current} and every other project file as they are.`,
    `In the final summary, give the draft's path and its item count, list open questions, and say that a person reviews the draft and then runs: loop-engineering project-relay-setup --project ${project} --use-draft`
  ].join('\n');
  const source = taskSourceFromOptions(options);
  const announced = Boolean(source?.channel && source.target);
  let task = null;
  if (options.apply && !problems.length) {
    // One draft task per project at a time, whichever queue it runs on.
    await mkdir(projectRuntimeDirFor(root, project), { recursive: true });
    await withFileMutex(path.join(projectRuntimeDirFor(root, project), 'relay-draft.lock'), { label: 'relay backlog draft', timeoutMs: 30_000 }, async () => {
      const raced = await running();
      if (raced) { problems.push(raced); return; }
      await writeFile(rulesFile, relayDraftRules(project, current));
      ({ task } = await enqueueTask(root, { queue, title, task: body, taskScope: 'scoped_task', relayBacklogDraft: { project }, ...(source ? taskSourceOptions(source) : {}) }));
      await writeJson(relayDraftRecordPath(root, project), {
        version: 1, project, queue, taskId: task.id,
        bodySha256: createHash('sha256').update(task.body).digest('hex'),
        source: current, createdAt: new Date().toISOString()
      });
    });
  }
  return {
    project,
    queue,
    mode: 'draft_backlog',
    apply: Boolean(options.apply),
    applied: Boolean(task),
    ok: problems.length === 0,
    problems,
    changes: [`queue a task on ${queue ?? '?'} that drafts a relay backlog from ${current ?? '?'} (the project is not changed)`],
    source: current,
    rules: relative(rulesFile),
    task: { title, body },
    ...(task ? { taskId: task.id, draftFile: relative(path.join(taskRuntimeDirFor(root, queue, task.id), RELAY_DRAFT_FILE)) } : {}),
    draftDestination,
    announced,
    nextSteps: [
      ...(problems.length ? ['Fix the problems above, then run this again.'] : []),
      ...(!options.apply && !problems.length ? ['Run again with --apply to queue the draft task.'] : []),
      ...(task ? [
        announced ? 'The result is announced in this conversation when the task finishes.' : 'No conversation was given (--source-channel/--source-target ...): check the task with queue-status.',
        `Then review the draft and run: loop-engineering project-relay-setup --project ${project} --use-draft (then again with --apply). It is copied to ${draftDestination}.`
      ] : [])
    ]
  };
}

// A confirmed change not yet applied: relay starts nothing for the project
// meanwhile, so no item runs from a backlog the change is about to rewrite.
export async function pendingProjectChange(root, project) {
  return (await listChangeRecords(root, project).catch(() => [])).find((record) => ['confirmed', 'applying'].includes(record.status)) ?? null;
}

// Projects not advancing item by item: relay off, or work running that no
// backlog item is bound to. Read-only; doctor and queue-status report it.
export async function projectRelayAdvice(root, { project = null, queue = null } = {}) {
  const advice = [];
  for (const spec of await projectSpecs(root)) {
    let id;
    try { id = normalizeProjectId(spec.project); } catch { continue; }
    if (project && id !== project) continue;
    const specQueues = [];
    for (const entry of Array.isArray(spec.queues) ? spec.queues : []) {
      try { specQueues.push(normalizeLoopId(entry?.queue)); } catch { /* doctor reports malformed specs elsewhere */ }
    }
    if (queue && !specQueues.includes(queue)) continue;
    const record = (await projectAcceptanceRecord(root, spec).catch(() => null))?.record;
    if (acceptedTerminalRecord(record)) continue;
    const relayQueues = [];
    for (const name of specQueues) if (await projectRelayRuns(root, spec, name).catch(() => false)) relayQueues.push(name);
    const unbound = [];
    for (const name of specQueues) {
      const snapshot = await relayTaskSnapshot(root, name, ['inbox', 'active', 'waiting'], { tolerant: true }).catch(() => null);
      for (const subdir of ['inbox', 'active', 'waiting']) {
        for (const task of snapshot?.[subdir] ?? []) {
          if (task?.projectId === id && !task.backlogItemId && !task.itemReview) unbound.push({ queue: name, taskId: task.id, subdir });
        }
      }
    }
    // Change requests waiting for a person, or that could not be applied.
    for (const record of await listChangeRecords(root, id).catch(() => [])) {
      const view = await changeView(root, record).catch(() => null);
      if (view?.phase === 'proposed') advice.push({ project: id, code: 'change_awaiting_confirmation', change: record.id, detail: `Change ${record.id} is drafted and waits for its confirmation.`, command: `loop-engineering project-change --root ${root} --project ${id} --id ${record.id} --show`, message: `LOOP CR ${id}:${record.id} confirm` });
      else if (view?.phase === 'draft_failed') advice.push({ project: id, code: 'change_draft_failed', change: record.id, detail: `Change ${record.id}: its drafting task wrote no usable proposal (${view.proposalError ?? 'none'}). Revise or cancel it.`, message: `LOOP CR ${id}:${record.id} revise <what to change>` });
      else if (view?.phase === 'failed') advice.push({ project: id, code: 'change_failed', change: record.id, detail: `Change ${record.id} was confirmed but could not be applied: ${record.failure}`, command: `loop-engineering project-change --root ${root} --project ${id} --id ${record.id} --show` });
      // Confirmed or part-applied and not applied yet: relay is held for it.
      else if (['confirmed', 'applying'].includes(view?.phase) && (record.lastApplyError || Date.now() - Date.parse(record.confirmedAt ?? '') > 6 * 3600 * 1000)) {
        advice.push({ project: id, code: 'change_pending_apply', change: record.id, detail: record.lastApplyError
          ? `Change ${record.id} is confirmed but its last apply failed (${record.lastApplyError}); relay waits for it. Fix the cause, or cancel the change (LOOP CR ${id}:${record.id} cancel).`
          : `Change ${record.id} is confirmed and waits for the project's queues to be idle; relay waits for it.`, message: `LOOP CR ${id}:${record.id} cancel` });
      }
    }
    // A project planned without relay is left alone.
    if (spec.relay === false) continue;
    const setup = `loop-engineering project-relay-setup --root ${root} --project ${id}`;
    // Relay is on, nothing of the project is going, and no item can start:
    // relay will not move the project (a backlog not written for relay, or
    // every open item waiting for a person).
    for (const name of relayQueues) {
      const snapshot = await relayTaskSnapshot(root, name, RELAY_TASK_SUBDIRS, { tolerant: true }).catch(() => null);
      if (!snapshot || ['inbox', 'active', 'waiting'].some((subdir) => snapshot[subdir].some((task) => task?.projectId === id))) continue;
      const view = await relayBacklogView(root, id, spec, snapshot).catch(() => null);
      if (!view) continue;
      const waiting = {};
      let startable = false;
      for (const item of view.items) {
        const reason = relayItemBlocker(item, view);
        if (!reason) { startable = true; break; }
        if (reason !== 'already_complete' && reason !== 'cancelled') (waiting[reason] ??= []).push(String(item.id ?? '?'));
      }
      // Say what a person does next: the owner's decision, an item sent back
      // too often, or an item whose latest task did not finish. Setup helps
      // only when the backlog itself is the problem.
      const missingHostReview = waiting.host_review_required?.[0];
      const ownerItems = (waiting.under_review ?? []).filter((item) => view.reviewStates?.get(String(item)) === 'awaiting_owner_decision');
      const reworkItems = (waiting.needs_person ?? []).filter((item) => RELAY_REWORK_STATES.has(view.reviewStates?.get(String(item))));
      const rejectedItems = reworkItems.filter((item) => view.reviewStates?.get(String(item)) === 'rejected');
      // has_task covers an item whose latest task failed or was stopped, and
      // one whose task finished but whose row was never marked done (status
      // reconciliation off): only the first needs a revision.
      const unfinishedItems = (waiting.has_task ?? []).filter((item) => ['failed', 'canceled'].includes(view.itemTasks?.get(String(item))?.at(-1)?.subdir));
      const decide = (item) => `loop-engineering project-item-decide --root ${root} --project ${id} --item ${item} --decision accept|reject`;
      const context = view.hostReview ? ' --queue <developer-queue> --task-id <developer-task-id>' : '';
      const resubmit = (item) => `loop-engineering project-item-submit --root ${root} --project ${id} --item ${item}${context} --evidence <file,file> --summary "<what the evidence shows>" --replace`;
      if (startable) {
        const held = await relayHeldByApproval(root, name, id, spec, view, snapshot);
        if (held) advice.push({ project: id, code: 'relay_waits_for_approval', queue: name, ...held });
      }
      if (!startable && Object.keys(waiting).length) advice.push({
        project: id, code: 'relay_stalled', queue: name, waiting,
        detail: ownerItems.length ? `Relay is waiting for the owner's decision on ${ownerItems.join(', ')}.`
          : missingHostReview ? `Item ${missingHostReview} needs a host review. Resubmit through the protected host using the original developer task and queue.`
          : reworkItems.length ? `Relay stopped: ${reworkItems.join(', ')} was sent back by its review too many times. ${rejectedItems.length ? 'Decide it, or fix' : 'Fix'} it and submit it again (project-item-submit --replace).`
          : unfinishedItems.length ? `Relay stopped: the latest task of ${unfinishedItems.join(', ')} did not finish (it failed or was stopped). Revise it (queue-revise), or finish and submit the item.`
          : 'Relay is on, but no backlog item can start and nothing of the project is queued or running.',
        command: ownerItems.length ? decide(ownerItems[0])
          : missingHostReview ? resubmit(missingHostReview)
          : reworkItems.length ? (rejectedItems.length ? decide(rejectedItems[0]) : resubmit(reworkItems[0]))
          : unfinishedItems.length ? `loop-engineering queue-status --root ${root} --queue ${name}` : setup
      });
    }
    if (!relayQueues.length) {
      advice.push({ project: id, code: 'relay_off', detail: 'The project does not advance item by item (no autostart queue, backlog file, or in-progress acceptance record).', command: setup });
    }
    if (unbound.length) {
      advice.push({
        project: id, code: 'unbound_project_task', tasks: unbound,
        detail: relayQueues.length
          ? `Tasks bound to no backlog item are working on the project. "${relayStartMessage(id)}" from their conversation replaces them by the next item.`
          : 'Tasks bound to no backlog item are working on the project; set up relay first.',
        ...(relayQueues.length ? { message: relayStartMessage(id) } : { command: setup })
      });
    }
  }
  return advice;
}

export async function enqueueRelayItem(root, queue, project, item, source, extra = {}) {
  const marker = `[project-relay:${project}/${item.id}]`;
  const result = await enqueueTask(root, {
    ...extra,
    queue,
    title: item.title,
    // (Worded without risk keywords: the task's risk comes from the item.)
    task: `${marker}\n${item.task}\nLocal-only project continuation: it authorizes no writes outside this workspace and does not satisfy project terminal acceptance.`,
    projectId: project,
    backlogItemId: item.id,
    ...taskSourceOptions(source)
  });
  return { project, itemId: item.id, taskId: result.task.id, file: result.file, task: result.task };
}

// Relay is attempted when a bound task is accepted, but it is skipped while
// the queue is busy. Retry once the queue is idle, but only when the most
// recently enqueued backlog-bound task is accepted, or its independent local
// item review passed despite only auxiliary-checkpoint formatting failures.
// Other failed or canceled tasks still stop the chain.
// projectRelayNext keeps every authority and duplicate check.
// A producer can finish verified work but omit project-item-submit. This is
// not a product acceptance or an unbounded development retry: permit exactly
// one source-preserving closeout continuation, without resetting any budget.
export async function projectItemSubmissionResume(root, { queue, project } = {}) {
  queue = normalizeLoopId(queue); project = normalizeProjectId(project);
  const status = await queueStatus(root, queue);
  if (status.paused || status.queued || status.active || status.waiting || await readProviderHold(root, queue)) return null;
  return withFileMutex(projectRelayLock(root, queue, project), { label: 'item submission closeout', timeoutMs: 30_000 }, async () => {
    const snapshot = await relayTaskSnapshot(root, queue);
    const latest = Object.values(snapshot).flat().filter((task) => task.projectId === project && task.backlogItemId && !task.itemReview)
      .sort((a, b) => String(b.enqueuedAt ?? '').localeCompare(String(a.enqueuedAt ?? '')))[0];
    if (!latest || latest.status !== 'needs_revision' || latest.itemSubmissionRecovery?.attempts >= 1) return null;
    return withGateLock(root, queue, async () => {
      const found = await findTaskFile(root, queue, latest.id, ['failed']);
      if (!found) return null;
      const task = await readJson(found.file);
      if (task.itemSubmissionRecovery?.attempts >= 1 || task.itemReview || !task.runPath
        || !task.source?.channel || !task.source?.target || !task.source?.account || !task.source?.message_id) return null;
      if (await exists(path.join(taskRuntimeDirFor(root, queue, task.id), 'human_review_decision.json'))) return null;
      const { spec, item } = await projectItemContext(root, project, task.backlogItemId);
      if (itemTier(item) !== 'auto' || item.autoRun !== true || item.blocked === true || item.requires_human_input === true
        || !['ready', 'in_progress'].includes(item.status) || !spec.queues?.some((entry) => entry.queue === queue && entry.autostart === true)) return null;
      const acceptance = await projectAcceptanceRecord(root, spec);
      if (!['in_progress', 'ongoing'].includes(acceptance?.record?.status) || acceptance.record.terminalAccepted === true || acceptance.record.terminalState?.accepted === true) return null;
      const state = await readItemReview(root, project, item.id);
      if (state.submissions.length || state.state) return null; // never replace a review or another submitter
      const dir = taskRuntimeDirFor(root, queue, task.id);
      const judgement = await readJson(path.join(dir, 'final_judgement.json'));
      const contract = await readJson(path.join(dir, 'task_contract.json'));
      const reason = `Bound item ${item.id} has no current independent review submission from this task.`;
      if (judgement.outcome !== 'needs_revision' || judgement.requires_human_gate !== false
        || canonicalJson(judgement.reasons) !== canonicalJson([reason]) || contract.requires_human_gate !== false
        || contract.task_id !== task.id || contract.task_scope !== 'scoped_task'
        || contract.project_item?.project !== project || contract.project_item?.item !== item.id) return null;
      const coverage = judgement.coverage;
      if (!coverage?.effective_review_ids?.length || coverage.revise !== 0 || coverage.blocked !== 0
        || coverage.deferred_gates !== 0 || coverage.explicit_continuations !== 0) return null;
      if ((await listJson(path.join(dir, 'amendments'))).length) return null;
      const recon = await readProjectReconciliation(root, project);
      if (recon.pending.some((entry) => (entry.items ?? []).map(String).includes(String(item.id)))) return null;
      const files = await listJson(path.join(dir, 'checkpoints'));
      if (files.length !== coverage.produced_checkpoints) return null;
      const hashes = {};
      const selectedIds = [];
      for (const file of files) {
        const raw = await readFile(path.join(dir, 'checkpoints', file));
        const checkpoint = JSON.parse(raw);
        const review = await readJson(path.join(dir, 'reviews', file));
        if (checkpoint.task_id !== task.id || review.task_id !== task.id || checkpoint.checkpoint_id !== review.checkpoint_id) return null;
        const selected = coverage.effective_review_ids.includes(checkpoint.checkpoint_id);
        if (selected) selectedIds.push(checkpoint.checkpoint_id);
        if (selected && (review.status !== 'accepted' || checkpoint.status !== 'ready_for_acceptance'
          || !validVerification(checkpoint.verification)
          || (checkpoint.blockers ?? []).length || materializableDeferredGates(checkpoint).length)) return null;
        if (!selected && review.status !== 'accepted' && !(checkpoint.status === 'in_progress' && review.status === 'revise'
          && review.failed?.length === 1 && review.failed[0].check === 'checkpoint_status' && review.blocked?.length === 0)) return null;
        hashes[file] = createHash('sha256').update(raw).digest('hex');
      }
      if (canonicalJson(selectedIds.sort()) !== canonicalJson([...coverage.effective_review_ids].sort())) return null;
      const now = new Date().toISOString();
      const recovery = { attempts: 1, at: now, sourceRun: task.runPath, checkpointSha256: hashes };
      // Persist the one-shot marker before moving: a crash cannot reset it.
      await writeJson(found.file, { ...task, itemSubmissionRecovery: recovery });
      await rename(found.file, path.join(queueSubdirFor(root, queue, 'inbox'), path.basename(found.file)));
      await writeJson(path.join(queueSubdirFor(root, queue, 'inbox'), path.basename(found.file)), {
        ...task, status: 'queued', itemSubmissionRecovery: recovery, requeuedAt: now, requeuedFrom: 'failed'
      });
      return { project, itemId: item.id, taskId: task.id, status: 'item_submission_closeout_queued' };
    });
  });
}

export async function projectRelayResume(root, { queue, project, tasks } = {}) {
  project = normalizeProjectId(project);
  // A closeout check that cannot read its records (a missing judgement, an
  // edited backlog or config) changes nothing: relay goes on as before.
  const closeout = await projectItemSubmissionResume(root, { queue, project }).catch(() => null);
  if (closeout) return closeout;
  const snapshot = tasks ?? await relayTaskSnapshot(root, queue);
  const spec = await readJson(projectConfigPathFor(root, project)).catch(() => null);
  const newest = await newestItemTask(root, project, spec, snapshot);
  if (!newest || newest.tied || (newest.subdir !== 'done' || newest.task.status !== 'completed')
    && (newest.subdir !== 'failed' || newest.task.status !== 'needs_revision')) return null;
  const judgementFile = path.join(taskRuntimeDirFor(root, queue, newest.task.id), 'final_judgement.json');
  if (!await exists(judgementFile)) return null;
  return await projectRelayNext(root, { queue, task: newest.task, finalJudgement: await readJson(judgementFile), tasks: snapshot })
    ?? await projectRelayRework(root, queue, project, newest.task);
}

// The task relay carries on from. A task of an item that is now cancelled
// (dropped by a change, or by hand), or one stopped because a change dropped
// its item, is not it.
async function newestItemTask(root, project, spec, snapshot) {
  const cancelledItems = new Set((await projectBacklogRows(root, spec).catch(() => []))
    .filter((row) => String(row?.status ?? '').toLowerCase() === 'cancelled').map((row) => String(row.id)));
  let newest = null;
  for (const subdir of ['done', 'failed', 'canceled']) {
    for (const task of snapshot[subdir]) {
      if (task?.projectId !== project || typeof task.backlogItemId !== 'string' || !task.id) continue;
      if (cancelledItems.has(task.backlogItemId)) continue;
      if (subdir === 'canceled' && String(task.cancelReason ?? '').startsWith('dropped_by_change_')) continue;
      const time = Date.parse(task.enqueuedAt ?? task.finishedAt ?? '') || 0;
      if (!newest || time > newest.time) newest = { task, subdir, time, tied: false };
      else if (time === newest.time) newest.tied = true;
    }
  }
  return newest;
}

// Why relay does not start the next item although one could start: the latest
// item task needs a person's approval, or its approval does not carry relay on.
async function relayHeldByApproval(root, queue, project, spec, view, snapshot) {
  const newest = await newestItemTask(root, project, spec, snapshot);
  if (!newest || newest.tied) return null;
  const { task, subdir } = newest;
  const item = task.backlogItemId;
  const go = { message: `走 loop：继续项目 ${project}` };
  const byHand = `To start the next item yourself, send "${go.message}" in the project's conversation.`;
  if (subdir === 'failed' && task.status === 'ready_for_human_review') {
    return { item, detail: `The task of item ${item} waits for a person's approval; relay waits for it.${spec.relayAfterQueueApproval === true ? '' : ' It goes on by itself afterwards only if the project sets relayAfterQueueApproval.'}`,
      command: `loop-engineering queue-human-decision --root ${root} --queue ${queue} --task-id ${task.id} --decision approve|request_changes|reject` };
  }
  if (subdir !== 'done' || task.status !== 'completed' || !task.humanApprovedAt) return null;
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const judgement = await readJson(path.join(dir, 'final_judgement.json')).catch(() => null);
  if (!judgement?.requires_human_gate) return null;
  const row = view.byId.get(item);
  if (!RELAY_COMPLETE_STATUSES.has(row?.status) || view.reviewOpen.has(item)) {
    return { item, detail: `The task of item ${item} was approved, but the item itself is not accepted yet; relay waits for its review. ${byHand}`, ...go };
  }
  if (await approvedLocalRelay(root, queue, task, judgement, spec, row, snapshot).catch(() => false)) return null;
  const decision = await readJson(path.join(dir, 'human_review_decision.json')).catch(() => null);
  const named = spec.reviewIdentity || spec.humanReview || spec.localDevelopment?.humanReview;
  const reason = named ? 'this project names its reviewers, and a queue approval does not say who approved'
    : spec.relayAfterQueueApproval !== true ? `the project does not set "relayAfterQueueApproval": true in configs/loops/projects/${project}.json`
    : !decision?.normal_approval ? 'it was approved with --force, or before 0.16.50'
    : judgement.delivery_digests ? 'its task has required files'
    : await exists(path.join(dir, 'amendments/latest.json')) ? 'its task was amended'
    : 'its records changed since the approval, or the item is not local-only and accepted by an independent review';
  return { item, detail: `Item ${item} was approved, but relay does not go on by itself: ${reason}. ${byHand}`, ...go };
}

// The newest item task's work was sent back by its review (rejected,
// evidence changed, resubmit required): start that item again, so the next
// development run fixes it, as the review's notice says. Same authority as
// relay: an autostart queue, an in-progress ledger, a full source, an idle
// queue, and the item's own relay checks (including the task limit).
async function projectRelayRework(root, queue, project, task) {
  const itemId = task.backlogItemId;
  if (await pendingProjectChange(root, project)) return null;
  if (typeof itemId !== 'string' || !task.source?.channel || !task.source?.target || !task.source?.account || !task.source?.message_id) return null;
  const state = (await readItemReview(root, project, itemId).catch(() => null))?.state;
  if (!RELAY_REWORK_STATES.has(state)) return null;
  const spec = await readJson(projectConfigPathFor(root, project)).catch(() => null);
  if (!spec || !await projectRelayRuns(root, spec, queue)) return null;
  return withFileMutex(projectRelayLock(root, queue, project), { label: 'project relay', timeoutMs: 30_000 }, async () => {
    const now = await queueStatus(root, queue);
    if (now.queued || now.active || now.waiting) return null;
    const view = await relayBacklogView(root, project, spec, await relayTaskSnapshot(root, queue));
    const item = view?.byId.get(itemId);
    if (!item || relayItemBlocker(item, view)) return null;
    const { task: _started, ...relayed } = await enqueueRelayItem(root, queue, project, item, task.source);
    return { ...relayed, rework: state };
  });
}
