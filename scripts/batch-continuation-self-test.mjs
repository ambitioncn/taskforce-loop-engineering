#!/usr/bin/env node
// An unfinished batch continues by itself (guarded against runs that make no
// progress), and queued work does not wait out another task's interval.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, queueSchedulerTick, queueStatus, runQueueOnce } from '../lib/core.mjs';

async function workspace(prefix, workerBody) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, workerBody);
  return { root, options: { queue: 'q', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 } };
}
// Writes the run's assigned checkpoint; `status` comes from a file the test sets.
const batchWorker = (root) => `import { readFile, writeFile, appendFile } from 'node:fs/promises';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
const id = plan.checkpoint_schema.checkpoint_id;
const status = (await readFile(${JSON.stringify(path.join(root, 'status.txt'))}, 'utf8').catch(() => 'in_progress')).trim();
const touch = (await readFile(${JSON.stringify(path.join(root, 'touch.txt'))}, 'utf8').catch(() => 'yes')).trim() === 'yes';
if (touch) await appendFile('work.txt', 'more\\n');
await writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/' + id + '.json', JSON.stringify({ checkpoint_id: id, task_id: process.env.LOOP_TASK_ID, status, summary: 'batch ' + status, verification: ['npm test: ok'], blockers: [], risks: [], files_changed: ['work.txt'], next_action: status === 'in_progress' ? 'finish the batch' : 'none' }));`;

test('an unfinished batch continues; a finished one completes; no progress stops for a person', async () => {
  const { root, options } = await workspace('loop-batch-', '');
  await writeFile(options.dispatcher.match(/'(.*)'/)[1], batchWorker(root));
  const { task } = await enqueueTask(root, { queue: 'q', title: 'Add a feature', task: 'Add a small local feature' });
  const first = await runQueueOnce(root, options);
  assert.equal(first.status, 'project_in_progress', JSON.stringify(first.run?.finalJudgement?.reasons));
  assert.match(first.run.finalJudgement.reasons.join(' '), /current batch is in progress/);
  assert.equal((await queueStatus(root, 'q')).queued, 1, 'queued again, not failed');
  await writeFile(path.join(root, 'status.txt'), 'ready_for_acceptance');
  const second = await runQueueOnce(root, options);
  assert.equal(second.status, 'completed');
  // A worker that only rewrites its checkpoint is stopped for a person.
  const idle = await workspace('loop-batch-idle-', '');
  await writeFile(idle.options.dispatcher.match(/'(.*)'/)[1], batchWorker(idle.root));
  await writeFile(path.join(idle.root, 'touch.txt'), 'no');
  await enqueueTask(idle.root, { queue: 'q', title: 'Idle', task: 'Add a small local feature' });
  const statuses = [];
  for (let i = 0; i < 6; i += 1) statuses.push((await runQueueOnce(idle.root, idle.options)).status);
  assert.ok(statuses.includes('ready_for_human_review'), statuses.join(','));
  assert.equal((await queueStatus(idle.root, 'q')).queued, 0);
  void task;
});

test('a blocker or a failed check in the batch is still a revision, not a continuation', async () => {
  const { root, options } = await workspace('loop-batch-fail-', `import { readFile, writeFile } from 'node:fs/promises';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
const id = plan.checkpoint_schema.checkpoint_id;
await writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/' + id + '.json', JSON.stringify({ checkpoint_id: id, task_id: process.env.LOOP_TASK_ID, status: 'in_progress', summary: 'half', verification: [], blockers: [], risks: [] }));`);
  await enqueueTask(root, { queue: 'q', title: 'No evidence', task: 'Add a small local feature' });
  assert.equal((await runQueueOnce(root, options)).status, 'needs_revision', 'missing verification is a failed check');
});

test('queued work runs at the minimum interval after a success, a first failure or a human gate', async () => {
  const ok = await workspace('loop-sched-ok-', `import { readFile, writeFile } from 'node:fs/promises';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
const id = plan.checkpoint_schema.checkpoint_id;
await writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/' + id + '.json', JSON.stringify({ checkpoint_id: id, task_id: process.env.LOOP_TASK_ID, status: 'ready_for_acceptance', summary: 'done', verification: ['ok'], blockers: [], risks: [] }));`);
  for (const title of ['one', 'two', 'three']) await enqueueTask(ok.root, { queue: 'q', title, task: `Inspect a local file (${title}), then verify.` });
  const tick = await queueSchedulerTick(ok.root, { ...ok.options, forceDue: true });
  assert.equal(tick.run?.status, 'completed');
  const state = JSON.parse(await readFile(path.join(ok.root, 'runtime/loops/q/scheduler/state.json'), 'utf8'));
  assert.equal(state.currentIntervalMs, 60_000, JSON.stringify(state));
  const fail = await workspace('loop-sched-fail-', 'process.exit(3);');
  for (const title of ['one', 'two', 'three']) await enqueueTask(fail.root, { queue: 'q', title, task: `Inspect a local file (${title}), then verify.` });
  await queueSchedulerTick(fail.root, { ...fail.options, forceDue: true, retry: { maxAttempts: 1 } });
  const afterFirst = JSON.parse(await readFile(path.join(fail.root, 'runtime/loops/q/scheduler/state.json'), 'utf8'));
  assert.equal(afterFirst.currentIntervalMs, 60_000, 'one failure does not hold up the other tasks');
  await queueSchedulerTick(fail.root, { ...fail.options, forceDue: true, retry: { maxAttempts: 1 } });
  const afterSecond = JSON.parse(await readFile(path.join(fail.root, 'runtime/loops/q/scheduler/state.json'), 'utf8'));
  assert.ok(afterSecond.currentIntervalMs > 60_000, 'a second failure in a row backs off');
});
