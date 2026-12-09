#!/usr/bin/env node
// queue-pause / queue-resume: a paused queue takes no task (requests still
// queue), a running task is left to finish, and resuming runs what queued.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enqueueTask, queuePause, queueResume, queueSchedulerTick, queueStatus, runQueueDrain, runQueueOnce } from '../lib/core.mjs';
import { buildOperatorProjection } from '../lib/operator-dashboard.mjs';
import { lockOwnerIdentity } from '../lib/lock-owner.mjs';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '../bin/loop-engineering.mjs');
function run(args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
async function workspace(prefix) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const worker = path.join(root, 'w.mjs');
  await writeFile(worker, 'process.exit(0)');
  return { root, options: { queue: 'q', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 } };
}

test('a paused queue queues requests but takes none until it is resumed', async () => {
  const { root, options } = await workspace('loop-pause-');
  const paused = await queuePause(root, 'q', { reason: 'upgrade' });
  assert.equal(paused.paused, true); assert.equal(paused.alreadyPaused, false); assert.equal(paused.reason, 'upgrade');
  assert.equal((await queuePause(root, 'q')).alreadyPaused, true, 'pausing twice keeps the first pause');
  await enqueueTask(root, { queue: 'q', title: 'inspect', task: 'Inspect a local file, then verify.' });
  const skipped = await runQueueOnce(root, options);
  assert.equal(skipped.status, 'paused'); assert.equal(skipped.processed, false); assert.equal(skipped.exitCode, 0);
  assert.equal((await runQueueDrain(root, options)).status, 'paused');
  const status = await queueStatus(root, 'q');
  assert.equal(status.paused, true); assert.equal(status.pauseReason, 'upgrade'); assert.equal(status.queued, 1);
  const projection = await buildOperatorProjection(root);
  assert.equal(projection.queues.find((queue) => queue.id === 'q').paused?.reason, 'upgrade');
  const resumed = await queueResume(root, 'q');
  assert.equal(resumed.wasPaused, true); assert.equal(resumed.queued, 1);
  assert.equal((await queueStatus(root, 'q')).paused, false);
  assert.equal((await runQueueOnce(root, options)).processed, true, 'the queued task runs after resume');
  assert.equal((await queueResume(root, 'q')).wasPaused, false);
});

test('a paused scheduler tick runs nothing and keeps its schedule', async () => {
  const { root, options } = await workspace('loop-pause-tick-');
  await mkdir(path.join(root, 'runtime/loops/q/scheduler'), { recursive: true });
  const state = path.join(root, 'runtime/loops/q/scheduler/state.json');
  await enqueueTask(root, { queue: 'q', title: 'inspect', task: 'Inspect a local file, then verify.' });
  await queuePause(root, 'q');
  const before = await readFile(state, 'utf8').catch(() => null);
  for (let i = 0; i < 3; i += 1) {
    const tick = await queueSchedulerTick(root, { ...options, forceDue: true });
    assert.equal(tick.status, 'paused'); assert.equal(tick.executed, false);
  }
  assert.equal(await readFile(state, 'utf8').catch(() => null), before, 'no backoff builds up while paused');
  await queueResume(root, 'q');
  const tick = await queueSchedulerTick(root, options);
  assert.equal(tick.executed, true); assert.equal(tick.run?.processed, true);
});

test('queue-pause --wait waits for the running task; the CLI says what to do', async () => {
  const { root } = await workspace('loop-pause-cli-');
  await mkdir(path.join(root, 'configs/loops/queues'), { recursive: true });
  await writeFile(path.join(root, 'configs/loops/queues/q.json'), JSON.stringify({ queue: 'q', language: 'zh' }));
  await mkdir(path.join(root, 'runtime/loops/q/active'), { recursive: true });
  const active = path.join(root, 'runtime/loops/q/active/t.json');
  await writeFile(active, JSON.stringify({ id: 't', status: 'running' }));
  // A live runner (this process) holds the queue lock while the task runs.
  const lockFile = path.join(root, 'runtime/loops/q/queue.lock');
  await writeFile(lockFile, JSON.stringify({ version: 1, queue: 'q', ...lockOwnerIdentity(), token: 'test', acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString() }));
  const timedOut = await run(['queue-pause', '--root', root, '--queue', 'q', '--wait', '--timeout-ms', '300'], root);
  assert.equal(timedOut.code, 1); assert.match(timedOut.stdout, /已暂停/); assert.match(timedOut.stdout, /等待超时：还有 1 个任务在运行/);
  const { rm } = await import('node:fs/promises');
  setTimeout(() => { rm(active, { force: true }).then(() => rm(lockFile, { force: true })); }, 500);
  const waited = await queuePause(root, 'q', { wait: true, timeoutMs: 10000, pollMs: 100 });
  assert.equal(waited.timedOut, false); assert.equal(waited.active, 0); assert.equal(waited.alreadyPaused, true);
  const routed = JSON.parse((await run(['route-message', '--root', root, '--queue', 'q', '--route', '--confirm-execute', '--json', '--message', '走 loop：检查 README 然后验证'], root)).stdout);
  assert.equal(routed.action, 'enqueued'); assert.ok(routed.queuePaused, 'a chat request says the queue is paused');
  const resumed = await run(['queue-resume', '--root', root, '--queue', 'q'], root);
  assert.equal(resumed.code, 0); assert.match(resumed.stdout, /已恢复；排队中 1 个任务/);
  const statusText = (await run(['queue-status', '--root', root, '--queue', 'q'], root)).stdout;
  assert.match(statusText, /paused: false/);
});

test('queue-pause --wait does not wait for a task whose runner died, nor return while a live runner holds the lock', async () => {
  const { root } = await workspace('loop-pause-orphan-');
  await mkdir(path.join(root, 'runtime/loops/q/active'), { recursive: true });
  await writeFile(path.join(root, 'runtime/loops/q/active/t.json'), JSON.stringify({ id: 't', status: 'running' }));
  // No live lock: the task was left by a runner that died; it is recovered on resume.
  const orphan = await queuePause(root, 'q', { wait: true, timeoutMs: 5000, pollMs: 50 });
  assert.equal(orphan.timedOut, false); assert.equal(orphan.active, 0); assert.equal(orphan.orphaned, 1);
  // A dead owner's lock does not count either.
  const lockFile = path.join(root, 'runtime/loops/q/queue.lock');
  await writeFile(lockFile, JSON.stringify({ version: 1, queue: 'q', ...lockOwnerIdentity(), pid: 2 ** 22 + 12345, start_time: null, token: 'dead', acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString() }));
  assert.equal((await queuePause(root, 'q', { wait: true, timeoutMs: 5000, pollMs: 50 })).timedOut, false);
  // A live runner between tasks (no active task) still holds the lock: wait for it.
  const { rm } = await import('node:fs/promises');
  await rm(path.join(root, 'runtime/loops/q/active/t.json'));
  await writeFile(lockFile, JSON.stringify({ version: 1, queue: 'q', ...lockOwnerIdentity(), token: 'live', acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString() }));
  const held = await queuePause(root, 'q', { wait: true, timeoutMs: 300, pollMs: 50 });
  assert.equal(held.timedOut, true, 'a live queue lock is waited for');
  await rm(lockFile);
  assert.equal((await queuePause(root, 'q', { wait: true, timeoutMs: 5000, pollMs: 50 })).timedOut, false);
});
