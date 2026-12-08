#!/usr/bin/env node
// State, lock and notification regressions: a live mutex owner is never
// robbed, crashed writer leases are recoverable, terminal notification passes
// survive bad task files and never double-send, orphan recovery is bounded per
// stall rather than per lifetime, and failed progress deliveries are retried.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { acquireFileMutex, releaseFileMutex } from '../lib/file-mutex.mjs';
import { TransactionalStateKernel } from '../lib/transactional-state-kernel.mjs';
import { enqueueTask, notifyTerminalTasks, queueSubdirFor, readJson, runQueueOnce, taskRuntimeDirFor, writeJson } from '../lib/core.mjs';

const kernelModule = fileURLToPath(new URL('../lib/transactional-state-kernel.mjs', import.meta.url));
const temp = (prefix) => mkdtemp(path.join(tmpdir(), `state-locks-${prefix}-`));
const age = async (file, ms) => { const then = new Date(Date.now() - ms); await utimes(file, then, then); };
const lines = async (file) => (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean);
const DEAD_PID = 2_147_483_646;

test('file mutex: a live owner keeps its lock past staleMs; a dead owner is retained fail-closed', async () => {
  const dir = await temp('mutex');
  const lock = path.join(dir, 'journal.lock');
  const held = await acquireFileMutex(lock, { staleMs: 1000 });
  try {
    await age(lock, 60_000);
    await assert.rejects(acquireFileMutex(lock, { timeoutMs: 300, staleMs: 1000 }), /Timed out/);
    assert.equal(JSON.parse(await readFile(path.join(lock, 'owner.json'), 'utf8')).token, held.token);
  } finally {
    await releaseFileMutex(held);
  }
  const dead = path.join(dir, 'dead.lock');
  await mkdir(dead);
  await writeFile(path.join(dead, 'owner.json'), JSON.stringify({ pid: DEAD_PID, token: 'crashed' }));
  await assert.rejects(acquireFileMutex(dead, { timeoutMs: 300 }), /Timed out/);
  assert.deepEqual(JSON.parse(await readFile(path.join(dead, 'owner.json'), 'utf8')), { pid: DEAD_PID, token: 'crashed' });
});

test('kernel lease: a crashed custom owner and an empty crash lock are reclaimable; a live owner is not', async () => {
  const crashed = await temp('kernel-custom');
  execFileSync(process.execPath, ['--input-type=module', '-e',
    `import { TransactionalStateKernel } from ${JSON.stringify(kernelModule)}; await new TransactionalStateKernel(${JSON.stringify(crashed)}).acquire('worker-1'); process.exit(0);`]);
  const recovered = new TransactionalStateKernel(crashed);
  await recovered.release(await recovered.acquireWithin('worker-2', 1000));

  const empty = await temp('kernel-empty');
  await writeFile(path.join(empty, 'writer.lock'), '');
  await age(path.join(empty, 'writer.lock'), 60_000);
  const kernel = new TransactionalStateKernel(empty);
  await kernel.release(await kernel.acquireWithin('worker-1', 1000));

  // A fresh empty lock may belong to a writer that has not written yet.
  await writeFile(path.join(empty, 'writer.lock'), '');
  await assert.rejects(kernel.acquireWithin('worker-1', 200), /lease is active/);

  const live = await temp('kernel-live');
  const owner = new TransactionalStateKernel(live);
  const lease = await owner.acquire('worker-1');
  await assert.rejects(owner.acquireWithin('worker-2', 200), /lease is active/);
  await owner.release(lease);
});

async function terminalQueue(queue, tasks) {
  const root = await temp('notify');
  const source = { channel: 'test', target: 'owner' };
  for (const task of tasks) await writeJson(path.join(root, 'runtime/loops', queue, 'failed', `${task.id}.json`), { title: task.id, status: 'runtime_blocked', source, ...task });
  return root;
}

test('terminal notify: an unreadable task file does not stop other notifications', async () => {
  const queue = 'notify-damaged';
  const root = await terminalQueue(queue, [{ id: 'good' }]);
  await writeFile(path.join(root, 'runtime/loops', queue, 'failed', 'broken.json'), '{"truncated":');
  const result = await notifyTerminalTasks(root, { queue, notifyCommand: '/bin/true' });
  assert.equal(result.sent, 1);
  assert.equal(result.results.find((item) => item.taskId === 'good').outcome, 'sent');
  assert.equal(result.failed, 1, JSON.stringify(result.results));
  assert.match(result.results.find((item) => item.outcome === 'failed').error, /unreadable task file/);
});

test('terminal notify: an invalid task status does not stop other notifications', async () => {
  const queue = 'notify-invalid';
  const root = await terminalQueue(queue, [{ id: 'bad', status: 'not a/status' }, { id: 'good' }]);
  const result = await notifyTerminalTasks(root, { queue, notifyCommand: '/bin/true' });
  assert.equal(result.sent, 1);
  assert.equal(result.results.find((item) => item.taskId === 'bad').outcome, 'failed');
});

test('terminal notify: overlapping passes send once', async () => {
  const queue = 'notify-overlap';
  const root = await terminalQueue(queue, [{ id: 'once', finishedAt: '2026-01-01T00:00:00Z' }]);
  const log = path.join(root, 'sent.log');
  const sender = path.join(root, 'send.mjs');
  await writeFile(sender, `import { appendFile } from 'node:fs/promises';
await new Promise((resolve) => setTimeout(resolve, 400));
await appendFile(${JSON.stringify(log)}, 'sent\\n');`);
  const notifyCommand = `"${process.execPath}" "${sender}"`;
  const passes = await Promise.all([1, 2, 3].map(() => notifyTerminalTasks(root, { queue, notifyCommand })));
  assert.equal(passes.reduce((sum, pass) => sum + pass.sent, 0), 1, JSON.stringify(passes));
  assert.equal((await lines(log)).length, 1, 'the notify command ran exactly once');
  const again = await notifyTerminalTasks(root, { queue, notifyCommand });
  assert.equal(again.results[0].outcome, 'already_notified');
  assert.equal((await lines(log)).length, 1);
});

test('terminal notify: a runPath outside the workspace is never rewritten', async () => {
  const queue = 'notify-outside';
  const outside = await temp('outside');
  const outsideRun = path.join(outside, 'run.json');
  await writeFile(outsideRun, JSON.stringify({ runId: 'foreign' }));
  const root = await terminalQueue(queue, [{ id: 'escape', finishedAt: '2026-01-01T00:00:00Z' }]);
  const taskFile = path.join(root, 'runtime/loops', queue, 'failed', 'escape.json');
  await writeJson(taskFile, { ...(await readJson(taskFile)), runPath: path.relative(root, outsideRun) });
  const result = await notifyTerminalTasks(root, { queue, notifyCommand: '/bin/true' });
  assert.equal(result.sent, 1);
  assert.deepEqual(JSON.parse(await readFile(outsideRun, 'utf8')), { runId: 'foreign' });
  assert.equal((await notifyTerminalTasks(root, { queue, notifyCommand: '/bin/true' })).results[0].outcome, 'already_notified');
  assert.deepEqual(JSON.parse(await readFile(outsideRun, 'utf8')), { runId: 'foreign' });
});

const checkpointModule = fileURLToPath(new URL('../lib/checkpoint-transaction.mjs', import.meta.url));
const projectWorker = `import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { publishCheckpointFile } from ${JSON.stringify(checkpointModule)};
const e = process.env;
const plan = JSON.parse(await readFile(e.LOOP_DEV_PLAN_FILE, 'utf8'));
for (const cp of [{ id: e.LOOP_CHECKPOINT_ID }]) await publishCheckpointFile(path.join(e.LOOP_CHECKPOINTS_DIR, cp.id + '.json'), { revision: e.LOOP_CHECKPOINT_REVISION, generation: Number(e.LOOP_CHECKPOINT_GENERATION), attempt: Number(e.LOOP_CHECKPOINT_ATTEMPT), checkpointId: cp.id }, { generation: Number(e.LOOP_CHECKPOINT_GENERATION), attempt: Number(e.LOOP_CHECKPOINT_ATTEMPT), version: 1, task_id: e.LOOP_TASK_ID, checkpoint_id: cp.id, status: 'ready_for_acceptance', summary: 'Read-only inspection verified', files_changed: [], verification: [{ command: 'read-only inspection', outcome: 'passed' }], blockers: [], risks: [], next_action: 'continue local inspection', project_completion: { status: 'in_progress' } });
`;

test('orphan recovery: accepted project progress resets the counter', async () => {
  const root = await temp('orphan');
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, projectWorker);
  const { task } = await enqueueTask(root, { queue: 'orphan', title: 'long project', task: 'Inspect a local file, then continue verification.' });
  const inboxFile = path.join(queueSubdirFor(root, 'orphan', 'inbox'), `${task.id}.json`);
  await writeJson(inboxFile, { ...(await readJson(inboxFile)), orphanRecoveryCount: 2 });
  const options = { queue: 'orphan', dispatcher: `"${process.execPath}" "${worker}"`, checkpointPollMs: 0, progressHeartbeatMs: 0 };
  const tick = await runQueueOnce(root, options);
  assert.equal(tick.status, 'project_in_progress', JSON.stringify(tick.run?.finalJudgement));
  assert.equal((await readJson(path.join(root, tick.taskPath))).orphanRecoveryCount, 0);
});

test('orphan recovery: a malformed orphanRecoveryMaxAttempts still bounds recovery', async () => {
  const bounded = await temp('orphan-limit');
  const { task: stuck } = await enqueueTask(bounded, { queue: 'stuck', title: 'crashes runner', task: 'Inspect a local file, then continue verification.' });
  const stuckInbox = path.join(queueSubdirFor(bounded, 'stuck', 'inbox'), `${stuck.id}.json`);
  const stuckActive = path.join(queueSubdirFor(bounded, 'stuck', 'active'), `${stuck.id}.json`);
  await mkdir(path.dirname(stuckActive), { recursive: true });
  await writeJson(stuckInbox, { ...(await readJson(stuckInbox)), status: 'active', orphanRecoveryCount: 5 });
  await rename(stuckInbox, stuckActive);
  const result = await runQueueOnce(bounded, { queue: 'stuck', dispatcher: '/bin/true', retry: { orphanRecoveryMaxAttempts: 'three' }, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  assert.equal(result.status, 'empty', 'the exhausted task is not run again');
  assert.equal((await readJson(path.join(queueSubdirFor(bounded, 'stuck', 'failed'), `${stuck.id}.json`))).status, 'orphan_recovery_exhausted');
});

test('progress notify: a failed delivery does not suppress the milestone', async () => {
  const root = await temp('progress');
  const { task } = await enqueueTask(root, { queue: 'progress', title: 'progress', task: 'Inspect a local file.', sourceChannel: 'test', sourceTarget: 'owner' });
  const log = path.join(root, 'progress.log');
  const notifier = path.join(root, 'notify.mjs');
  await writeFile(notifier, `import { appendFile } from 'node:fs/promises';
await appendFile(${JSON.stringify(log)}, process.env.LOOP_PROGRESS_EVENT + '\\n');
process.exit(process.env.FAIL_PROGRESS === '1' ? 1 : 0);`);
  const options = (fail) => ({ queue: 'progress', dispatcher: '/bin/true', progressNotifyCommand: `FAIL_PROGRESS=${fail} "${process.execPath}" "${notifier}"`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  const first = await runQueueOnce(root, options(1));
  assert.equal(first.processed, true);
  // Ledger files are keyed per run (queue-activated--run-<runId>.json).
  const firstActivated = first.progressNotifications.find((item) => path.basename(item.file ?? '').startsWith('queue-activated--run-'));
  assert.ok(firstActivated, JSON.stringify(first.progressNotifications));
  assert.ok(firstActivated.file.startsWith(path.relative(root, taskRuntimeDirFor(root, 'progress', task.id))));
  assert.equal((await readJson(path.join(root, firstActivated.file))).outcome, 'failed');
  // Run the same task again: the activation milestone was never delivered.
  const terminal = path.join(root, first.taskPath);
  await writeJson(path.join(queueSubdirFor(root, 'progress', 'inbox'), path.basename(terminal)), { ...(await readJson(terminal)), status: 'queued' });
  for (const dir of ['done', 'failed']) await rename(path.join(queueSubdirFor(root, 'progress', dir), path.basename(terminal)), path.join(root, `${dir}-moved.json`)).catch(() => {});
  const second = await runQueueOnce(root, options(0));
  assert.equal(second.processed, true);
  const activated = second.progressNotifications.find((item) => path.basename(item.file ?? '').startsWith('queue-activated--run-'));
  assert.equal(activated?.outcome, 'sent', JSON.stringify(second.progressNotifications));
  assert.equal((await readJson(path.join(root, activated.file))).outcome, 'sent');
});
