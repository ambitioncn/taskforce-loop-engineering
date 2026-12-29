// Where a queue keeps its tasks, and how they are found and set aside.
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { exists, isoStamp, listJson, normalizeLoopId, readJson, runtimeDirFor } from './base.mjs';

// Move an unreadable queue file aside so one corrupt file cannot block every
// task behind it. The original bytes are kept for inspection.
export async function quarantineQueueFile(root, queue, file, reason) {
  const dir = path.join(queueDirFor(root, queue), 'quarantine');
  await mkdir(dir, { recursive: true });
  const target = path.join(dir, `${isoStamp()}_${path.basename(file)}`);
  try {
    await rename(file, target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  await writeFile(`${target}.reason.txt`, `${reason}\n`);
  return path.relative(root, target);
}

export function queueDirFor(root, queue) {
  return runtimeDirFor(root, queue);
}

export function queueSubdirFor(root, queue, subdir) {
  return path.join(queueDirFor(root, queue), subdir);
}

export async function ensureQueueDirs(root, queue) {
  normalizeLoopId(queue);
  await Promise.all(['inbox', 'active', 'waiting', 'done', 'failed', 'runs', 'canceled', 'tasks']
    .map((subdir) => mkdir(queueSubdirFor(root, queue, subdir), { recursive: true })));
}

export async function findQueueTask(root, queue, taskId, subdirs) {
  for (const subdir of subdirs) {
    const task = await readJson(path.join(queueSubdirFor(root, queue, subdir), `${safeTaskId(taskId)}.json`)).catch(() => null);
    if (task) return { subdir, task };
  }
  return null;
}

export async function tasksById(root, queue) {
  const tasks = new Map();
  for (const subdir of ['inbox', 'active', 'waiting', 'done', 'failed', 'canceled']) {
    for (const file of await listJson(queueSubdirFor(root, queue, subdir))) {
      const task = await readJson(path.join(queueSubdirFor(root, queue, subdir), file));
      if (task?.id) tasks.set(task.id, { task, subdir });
    }
  }
  return tasks;
}

export function taskRecency(task) {
  // Queue-carrier authority follows creation/enqueue order. Later bookkeeping
  // updates on an old task must never make it newer than its successor.
  const value = task?.enqueuedAt ?? task?.createdAt ?? task?.updatedAt ?? task?.completedAt ?? '';
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function taskRuntimeDirFor(root, queue, taskId) {
  return path.join(queueSubdirFor(root, normalizeLoopId(queue), 'tasks'), safeTaskId(taskId));
}

export function safeTaskId(taskId) {
  if (typeof taskId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(taskId)) {
    throw new Error(`Invalid task id: ${taskId}`);
  }
  return taskId;
}

// What last put this task back in the queue: a judged and accepted project
// milestone (project_continued), a runtime or orphan recovery of an
// unfinished run (recovered), an operator requeue, or nothing (first run).
export function lastTaskTransition(task) {
  const at = (field) => Date.parse(task?.[field] ?? '') || 0;
  const transitions = [
    ['project_continued', at('projectContinuedAt')],
    ['recovered', Math.max(at('runtimeInterruptedAt'), at('orphanRecoveredAt'))],
    ['requeued', task?.orphanRecoveredAt && at('requeuedAt') === at('orphanRecoveredAt') ? 0 : at('requeuedAt')]
  ].filter(([, time]) => time > 0).sort((a, b) => b[1] - a[1]);
  return transitions[0]?.[0] ?? 'first_run';
}

// Inbox file names are task ids and must not change, so fairness comes from
// the task's queue position: a continuation that runQueueOnce puts back in the
// inbox carries `queueOrderAt` (its requeue time) and waits behind tasks that
// were queued before it. Other tasks keep their enqueue order; unreadable or
// unstamped files sort first, as before, so they are quarantined promptly.
// queue-peek lists the inbox in this same order, so its first task is the one
// the runner takes next. The sort is stable: ties keep filename order.
export async function orderedInboxEntries(root, queue) {
  const dir = queueSubdirFor(root, queue, 'inbox');
  const files = await listJson(dir);
  const entries = [];
  for (const file of files) {
    let task = null;
    let order = 0;
    try {
      task = await readJson(path.join(dir, file));
      order = Date.parse(task?.queueOrderAt ?? task?.enqueuedAt ?? '') || 0;
    } catch {
      task = null;
    }
    entries.push({ file, full: path.join(dir, file), task, order });
  }
  return entries.sort((a, b) => a.order - b.order);
}

export async function findTaskFile(root, queue, taskId, subdirs = ['inbox', 'active', 'waiting', 'failed', 'done', 'canceled']) {
  // Task ids reach here from CLI flags; never let one escape the queue.
  const id = safeTaskId(String(taskId ?? '').replace(/\.json$/, ''));
  const wanted = `${id}.json`;
  for (const subdir of subdirs) {
    const file = path.join(queueSubdirFor(root, queue, subdir), wanted);
    if (await exists(file)) return { file, subdir };
  }
  return null;
}

const TASK_STATE_DIRS = ['inbox', 'active', 'waiting', 'failed', 'done', 'canceled'];

export async function listQueueTasks(root, queue) {
  const tasks = [];
  for (const subdir of TASK_STATE_DIRS) {
    const dir = queueSubdirFor(root, queue, subdir);
    for (const file of await listJson(dir)) {
      const full = path.join(dir, file);
      const task = await readJson(full);
      tasks.push({
        task,
        file: path.relative(root, full),
        subdir
      });
    }
  }
  return tasks;
}

export function sanitizeFileSegment(value) {
  return String(value)
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120) || 'worktree';
}
