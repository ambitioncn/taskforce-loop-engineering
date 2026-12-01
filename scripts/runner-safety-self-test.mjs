#!/usr/bin/env node
// Runner safety regressions: worker-written checkpoint ids, post-dispatch
// evidence failures, unreadable queued tasks, detached descendants holding
// output pipes, and a queue lease lost to another runner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, runCommand, runQueueOnce } from '../lib/core.mjs';

const list = async (root, queue, dir) => (await readdir(path.join(root, 'runtime/loops', queue, dir)).catch(() => []))
  .filter((name) => name.endsWith('.json')).sort();
const count = async (file) => (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
const opts = (queue, worker, extra = {}) => ({ queue, dispatcher: `"${process.execPath}" "${worker}"`, checkpointPollMs: 0, progressHeartbeatMs: 0, ...extra });

async function workspace(queue, workerBody) {
  const root = await mkdtemp(path.join(tmpdir(), 'runner-safety-'));
  await enqueueTask(root, { queue, title: 'fix bug', task: 'Fix the login redirect bug in the auth module.' });
  const dispatches = path.join(root, 'dispatches.log');
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { appendFile, mkdir, writeFile } from 'node:fs/promises'; import path from 'node:path';
await appendFile(${JSON.stringify(dispatches)}, 'dispatch\\n');
const dir = process.env.LOOP_CHECKPOINTS_DIR;
${workerBody}`);
  return { root, worker, dispatches };
}
const checkpoint = (id) => `JSON.stringify({ task_id: process.env.LOOP_TASK_ID, loop_run_id: process.env.LOOP_RUN_ID, checkpoint_id: ${JSON.stringify(id)}, sequence: 1, created_at: new Date().toISOString(), status: 'ready_for_acceptance', summary: 'done', verification: ['ok'], blockers: [], risks: [] })`;

test('a checkpoint_id with "../" cannot write outside the reviews directory', async () => {
  const { root, worker, dispatches } = await workspace('trav', `await writeFile(path.join(dir, 'cp1.json'), ${checkpoint('../../../inbox/0000-injected')});`);
  const first = await runQueueOnce(root, opts('trav', worker));
  assert.equal(first.processed, true);
  assert.deepEqual(await list(root, 'trav', 'inbox'), [], 'no file was written into the inbox');
  assert.deepEqual(await list(root, 'trav', 'active'), []);
  assert.equal(first.run.acceptanceReviews.accepted, 0, 'an unsafe checkpoint id is never accepted');
  const review = first.run.acceptanceReviews.reviews[0];
  assert.equal(review.status, 'revise');
  assert.equal(path.dirname(path.join(root, review.file)), path.join(root, path.dirname(first.run.acceptanceReviews.files[0])));
  assert.match(review.file, /reviews\/cp1\.json$/);
  const second = await runQueueOnce(root, opts('trav', worker));
  assert.equal(second.status, 'empty');
  assert.equal(await count(dispatches), 1);
});

test('a checkpoint_id with a NUL byte does not crash the runner or redispatch the task', async () => {
  const { root, worker, dispatches } = await workspace('nul', `await writeFile(path.join(dir, 'cp1.json'), ${checkpoint('cp\u0000bad')});`);
  const first = await runQueueOnce(root, opts('nul', worker));
  assert.equal(first.processed, true);
  assert.deepEqual(await list(root, 'nul', 'active'), []);
  assert.equal((await list(root, 'nul', 'runs')).length, 1, 'the run is recorded');
  for (let i = 0; i < 3; i++) assert.equal((await runQueueOnce(root, opts('nul', worker))).status, 'empty');
  assert.equal(await count(dispatches), 1, 'the worker ran exactly once');
});

test('an evidence failure after dispatch fails the task once, with its run recorded', async () => {
  // A directory named like a checkpoint makes reading it fail with EISDIR,
  // which is not a JSON syntax error and used to escape runQueueOnce.
  const { root, worker, dispatches } = await workspace('evid', `await mkdir(path.join(dir, 'broken.json'), { recursive: true });`);
  const first = await runQueueOnce(root, opts('evid', worker));
  assert.equal(first.status, 'runtime_error');
  assert.match(first.run.evidenceError, /EISDIR/);
  assert.deepEqual(await list(root, 'evid', 'active'), []);
  assert.equal((await list(root, 'evid', 'failed')).length, 1);
  assert.equal((await list(root, 'evid', 'runs')).length, 1);
  for (let i = 0; i < 3; i++) assert.equal((await runQueueOnce(root, opts('evid', worker))).status, 'empty');
  assert.equal(await count(dispatches), 1, 'no orphan recovery redispatched the worker');
});

test('a readable queued file without a valid task id is quarantined, not retried as an orphan', async () => {
  const { root, worker, dispatches } = await workspace('bad', `await writeFile(path.join(dir, 'cp1.json'), ${checkpoint('cp1')});`);
  await writeFile(path.join(root, 'runtime/loops/bad/inbox/0000-not-a-task.json'), JSON.stringify({ title: 'no id' }));
  const result = await runQueueOnce(root, opts('bad', worker));
  assert.equal(result.processed, true, 'the real task behind it still runs');
  assert.equal(await count(dispatches), 1);
  const quarantine = await readdir(path.join(root, 'runtime/loops/bad/quarantine'));
  assert.ok(quarantine.some((name) => name.endsWith('0000-not-a-task.json')));
  assert.deepEqual(await list(root, 'bad', 'active'), []);
});

test('runCommand reports a timeout even when a detached descendant holds the output open', async () => {
  const started = Date.now();
  const result = await runCommand('setsid sleep 30 & sleep 60', { timeoutMs: 300, exitGraceMs: 500 });
  assert.equal(result.timedOut, true);
  assert.equal(result.outputHeldOpen, true);
  assert.ok(Date.now() - started < 5000, `returned after ${Date.now() - started}ms`);
});

test('runCommand returns after a successful exit even when a detached descendant holds the output open', async () => {
  const started = Date.now();
  const result = await runCommand('setsid sleep 30 & echo done', { timeoutMs: 60000, exitGraceMs: 500 });
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.match(result.stdout, /done/);
  assert.ok(Date.now() - started < 5000, `returned after ${Date.now() - started}ms`);
});

test('runCommand without lingering descendants is unchanged', async () => {
  const result = await runCommand('echo out; echo err >&2; exit 3', { timeoutMs: 5000 });
  assert.equal(result.exitCode, 3);
  assert.equal(result.stdout, 'out\n');
  assert.equal(result.stderr, 'err\n');
  assert.equal(result.outputHeldOpen, undefined);
});

test('a runner whose queue lease is taken by another runner stops and leaves the task alone', async () => {
  // The worker simulates another runner reclaiming the queue lock, then keeps working.
  const { root, worker, dispatches } = await workspace('lease', `
const lockFile = path.join(process.env.LOOP_ROOT ?? process.cwd(), 'runtime/loops/lease/queue.lock');
await writeFile(lockFile, JSON.stringify({ pid: 999999, acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60000).toISOString() }));
await new Promise((resolve) => setTimeout(resolve, 20000));
await appendFile(${JSON.stringify('PLACEHOLDER')}, 'finished\\n');`);
  // Record whether the worker ran to completion in its own file.
  const finished = path.join(root, 'finished.log');
  await writeFile(worker, (await readFile(worker, 'utf8')).replace(JSON.stringify('PLACEHOLDER'), JSON.stringify(finished)));
  const started = Date.now();
  const result = await runQueueOnce(root, opts('lease', worker, { leaseMs: 900, timeoutMs: 60000 }));
  assert.equal(result.status, 'lease_lost');
  assert.ok(Date.now() - started < 10000, `stopped after ${Date.now() - started}ms`);
  assert.equal(await count(finished), 0, 'the worker was stopped');
  assert.equal(await count(dispatches), 1);
  assert.equal(result.run.leaseLost, true);
  assert.equal(result.run.dispatchAttempts.length, 1, 'no retry after losing the lease');
  assert.equal((await list(root, 'lease', 'active')).length, 1, 'the task is left for the runner that owns the queue');
  assert.deepEqual(await list(root, 'lease', 'done'), []);
  assert.deepEqual(await list(root, 'lease', 'failed'), []);
  const lock = JSON.parse(await readFile(path.join(root, 'runtime/loops/lease/queue.lock'), 'utf8'));
  assert.equal(lock.pid, 999999, "the other runner's lock is not released");
});
