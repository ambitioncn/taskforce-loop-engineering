// Adding a task to a queue.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { exists, isoStamp, normalizeLoopId, safeRelativePath, writeJson, writeJsonExclusive } from './base.mjs';
import { ensureQueueDirs, queueDirFor, queueSubdirFor } from './queue-files.mjs';
import { normalizeProjectId } from './project-store.mjs';

export function taskIdForTitle(title, date = new Date()) {
  const slug = (title || 'task')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'task';
  return `${isoStamp(date)}_${slug}`;
}

export const routeTransaction = Symbol('routeTransaction');
export const revisionMetadata = Symbol('revisionMetadata');

export async function enqueueTask(root, options) {
  const queue = normalizeLoopId(options.queue);
  await ensureQueueDirs(root, queue);
  let body = options.task ?? '';
  if (options.file) {
    body = await readFile(path.resolve(root, safeRelativePath(options.file, 'task file')), 'utf8');
  }
  if (typeof options.title !== 'string' || !options.title.trim()) {
    throw new Error('enqueue requires --title.');
  }
  if (typeof body !== 'string' || !body.trim()) {
    throw new Error('enqueue requires --task or --file.');
  }

  const baseId = taskIdForTitle(options.title);
  const task = {
    version: 1,
    id: baseId,
    queue,
    title: options.title.trim(),
    body: body.trim(),
    status: 'queued',
    enqueuedAt: new Date().toISOString(),
    ...(options[revisionMetadata] ?? {}),
    ...(options.riskAssessment ? { riskAssessment: options.riskAssessment } : {}),
    ...(options.projectId ? { projectId: normalizeProjectId(options.projectId) } : {}),
    ...(options.backlogItemId ? { backlogItemId: normalizeLoopId(options.backlogItemId) } : {}),
    ...(options.supersedesTaskId ? { supersedesTaskId: options.supersedesTaskId } : {}),
    ...(options.supersedeReason ? { supersedeReason: options.supersedeReason } : {}),
    // A task that reviews a project item's submitted evidence.
    ...(options.itemReview ? { itemReview: options.itemReview } : {}),
    // A task drafting a relay backlog (its contract comes from the project's
    // draft record, see registeredRelayDraftTask).
    ...(options.relayBacklogDraft ? { relayBacklogDraft: { project: normalizeProjectId(options.relayBacklogDraft.project) } } : {}),
    // A task drafting a change request (its contract comes from the change
    // record, see registeredChangeDraftTask).
    ...(options.changeRequest ? { changeRequest: { project: normalizeProjectId(options.changeRequest.project), id: String(options.changeRequest.id) } } : {}),
    ...(options.taskScope === 'scoped_task' || options.taskScope === 'project' ? { taskScope: options.taskScope } : {}),
    ...(taskSourceFromOptions(options) ? { source: taskSourceFromOptions(options) } : {})
  };
  // Ids are a millisecond timestamp plus a title slug (non-ASCII titles all
  // slug to "task"), so concurrent enqueues can collide. Never overwrite:
  // take the next free suffix across every task state.
  for (let attempt = 1; attempt <= 1000; attempt += 1) {
    const id = attempt === 1 ? baseId : `${baseId}-${attempt}`;
    let taken = false;
    for (const subdir of ['inbox', 'active', 'waiting', 'done', 'failed', 'canceled']) {
      if (await exists(path.join(queueSubdirFor(root, queue, subdir), `${id}.json`))) { taken = true; break; }
    }
    if (taken) continue;
    const file = path.join(queueSubdirFor(root, queue, 'inbox'), `${id}.json`);
    task.id = id;
    const tx = options[routeTransaction];
    if (tx) {
      task.routeToken = tx.token;
      // The link below publishes this exact token or nothing. A colliding
      // id never authorizes stopping a task on behalf of another delivery.
      await writeJson(routeJournal(root, queue), { ...tx, taskId: id });
    }
    try {
      await writeJsonExclusive(file, task);
    } catch (error) {
      if (error?.code === 'EEXIST') continue;
      throw error;
    }
    return { task, file: path.relative(root, file) };
  }
  throw new Error(`Unable to allocate a unique task id for ${baseId}.`);
}

export function taskSourceFromOptions(options = {}) {
  const source = {
    channel: options.sourceChannel ?? null,
    target: options.sourceTarget ?? null,
    account: options.sourceAccount ?? null,
    message_id: options.sourceMessageId ?? null,
    reply_to: options.sourceReplyTo ?? null
  };
  return Object.values(source).some(Boolean) ? source : null;
}

export function taskSourceOptions(source) {
  if (!source) return {};
  return {
    sourceChannel: source.channel ?? undefined,
    sourceTarget: source.target ?? undefined,
    sourceAccount: source.account ?? undefined,
    sourceMessageId: source.message_id ?? undefined,
    sourceReplyTo: source.reply_to ?? undefined
  };
}

// Serialize publication and runner claims, not worker execution. If the
// writer dies, the next delivery or runner repairs the single outstanding
// intent before it can observe the queue as ready.
export const routeJournal = (root, queue) => path.join(queueDirFor(root, queue), '.route-intent.json');
