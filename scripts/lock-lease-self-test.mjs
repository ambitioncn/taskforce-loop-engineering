#!/usr/bin/env node
// Lock and lease ownership: every lock records host, pid, boot id and process
// start time, so a reused pid or a lock from before a reboot is reclaimed; a
// holder on another host is judged by its heartbeat or lease expiry; a runner
// that lost its queue lease writes nothing more for the task.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { access, mkdir, mkdtemp, readFile, readdir, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, runCommand, runQueueOnce, taskRuntimeDirFor } from '../lib/core.mjs';
import { acquireFileMutex, releaseFileMutex } from '../lib/file-mutex.mjs';
import { TransactionalStateKernel } from '../lib/transactional-state-kernel.mjs';
import { createHumanGate, executeGateCommand } from '../lib/human-gate-command.mjs';
import { currentBootId, lockOwnerIdentity, ownerLiveness, processStartTime } from '../lib/lock-owner.mjs';

const temp = (prefix) => mkdtemp(path.join(tmpdir(), prefix));
const linux = Boolean(currentBootId() && processStartTime(process.pid));
const old = (ms) => new Date(Date.now() - ms);
// This test process is alive, so a lock naming its pid looks owned to a pid
// probe. A different start time (or boot id) shows the pid was reused.
const reusedPid = () => ({ pid: process.pid, host: hostname(), boot_id: currentBootId(), start_time: '1' });
const previousBoot = () => ({ pid: process.pid, host: hostname(), boot_id: '00000000-0000-0000-0000-000000000000', start_time: processStartTime(process.pid) });

test('owner liveness distinguishes the holder, a reused pid, a previous boot and another host', { skip: !linux && 'needs /proc' }, () => {
  assert.equal(ownerLiveness(lockOwnerIdentity()), 'alive');
  assert.equal(ownerLiveness(reusedPid()), 'dead');
  assert.equal(ownerLiveness(previousBoot()), 'dead');
  assert.equal(ownerLiveness({ pid: 999999999, host: hostname() }), 'dead');
  assert.equal(ownerLiveness({ pid: process.pid, host: 'another-host.example' }), 'foreign');
  assert.equal(ownerLiveness({ pid: process.pid }), 'alive', 'a legacy owner keeps the pid-only probe');
});

test('file mutex: a lock whose pid was reused or predates a reboot is reclaimed', { skip: !linux && 'needs /proc' }, async () => {
  for (const owner of [reusedPid(), previousBoot()]) {
    const dir = await temp('lock-lease-mutex-');
    const lock = path.join(dir, 'state.lock');
    await mkdir(lock);
    await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ ...owner, token: 'old' }));
    const handle = await acquireFileMutex(lock, { timeoutMs: 500 });
    assert.equal(JSON.parse(await readFile(path.join(lock, 'owner.json'), 'utf8')).token, handle.token);
    await releaseFileMutex(handle);
  }
});

test('file mutex: a waiter blocked by a busy reclaim guard respects its deadline', async () => {
  const dir = await temp('lock-lease-guard-');
  const lock = path.join(dir, 'state.lock');
  await mkdir(lock);
  await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: 999999999, host: hostname(), token: 'dead' }));
  await mkdir(`${lock}.reclaim`);
  const started = Date.now();
  await assert.rejects(acquireFileMutex(lock, { timeoutMs: 300, label: 'test mutex' }), /Timed out acquiring test mutex/);
  assert.ok(Date.now() - started < 3000, `gave up after ${Date.now() - started}ms`);
});

test('state kernel: a lease with a reused pid is reclaimed', { skip: !linux && 'needs /proc' }, async () => {
  const dir = await temp('lock-lease-kernel-');
  const kernel = new TransactionalStateKernel(dir);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'writer.lock'), JSON.stringify({ owner: 'old', ...reusedPid(), fencing_token: 1 }));
  const result = await kernel.transact({ effects: [{ type: 'evidence', payload: { n: 1 } }] });
  assert.equal(result.receipts.length, 1);
});

test('state kernel: a lease from another host is reclaimed only after its heartbeat stops', async () => {
  const dir = await temp('lock-lease-kernel-');
  const kernel = new TransactionalStateKernel(dir);
  await mkdir(dir, { recursive: true });
  const lockFile = path.join(dir, 'writer.lock');
  await writeFile(lockFile, JSON.stringify({ owner: 'remote', pid: 4242, host: 'another-host.example', fencing_token: 1 }));
  await assert.rejects(kernel.acquire(), /lease is active/);
  await utimes(lockFile, old(10 * 60_000), old(10 * 60_000));
  const lease = await kernel.acquire();
  assert.ok(lease.fencingToken >= 1);
  await kernel.release(lease);
});

test('human gate lock: a lock left by a reused pid does not block the gate', { skip: !linux && 'needs /proc' }, async () => {
  const root = await temp('lock-lease-gate-');
  await createHumanGate(root, {
    gate_id: 'gate_pid', project: 'p', task: 't', action: 'deploy', reason: 'r', impact: 'i', risk: { level: 'low' },
    evidence: ['e'], expiry: '2030-01-01T00:00:00.000Z', allowed_actors: ['owner'], confirmation_required: false,
    source_bindings: [{ channel: 'feishu', message_id: 'card-1' }]
  });
  const lockFile = path.join(root, 'runtime/loops/human-gates/locks/gate_pid.lock');
  await mkdir(path.dirname(lockFile), { recursive: true });
  await writeFile(lockFile, JSON.stringify({ ...reusedPid(), hostname: hostname(), nonce: 'x' }));
  const result = await executeGateCommand(root, { gate_id: 'gate_pid', decision: 'approve', expected_generation: 1, actor_id: 'owner', source_channel: 'feishu', source_message_id: 'card-1', event_type: 'card_button', idempotency_key: 'k1' }, { now: '2029-01-01T00:00:00.000Z' });
  assert.equal(result.outcome, 'approved');
  await assert.rejects(access(lockFile), /ENOENT/);
});

async function queueWorkspace(queue, workerBody) {
  const root = await temp('lock-lease-queue-');
  const { task } = await enqueueTask(root, { queue, title: 'fix bug', task: 'Fix the login redirect bug in the auth module.' });
  const worker = path.join(root, 'worker.mjs');
  const dispatches = path.join(root, 'dispatches.log');
  await writeFile(worker, `import { appendFile, mkdir, readFile, utimes, writeFile } from 'node:fs/promises'; import path from 'node:path';
await appendFile(${JSON.stringify(dispatches)}, 'dispatch\\n');
const root = ${JSON.stringify(root)};
const lockFile = path.join(root, 'runtime/loops/${queue}/queue.lock');
const dir = process.env.LOOP_CHECKPOINTS_DIR;
const checkpoint = () => writeFile(path.join(dir, 'cp1.json'), JSON.stringify({ task_id: process.env.LOOP_TASK_ID, loop_run_id: process.env.LOOP_RUN_ID, checkpoint_id: 'cp1', sequence: 1, created_at: new Date().toISOString(), status: 'ready_for_acceptance', summary: 'done', verification: ['ok'], blockers: [], risks: [] }));
${workerBody}`);
  const opts = (extra = {}) => ({ queue, dispatcher: `"${process.execPath}" "${worker}"`, checkpointPollMs: 0, progressHeartbeatMs: 0, ...extra });
  const dispatchCount = async () => (await readFile(dispatches, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;
  const list = async (sub) => (await readdir(path.join(root, 'runtime/loops', queue, sub)).catch(() => [])).filter((n) => n.endsWith('.json'));
  return { root, task, opts, dispatchCount, list };
}

test('queue lock: a live lock held from another host is not taken over', async () => {
  const { root, opts, dispatchCount } = await queueWorkspace('foreign', 'await checkpoint();');
  await mkdir(path.join(root, 'runtime/loops/foreign'), { recursive: true });
  // pid 4242 does not exist here; on its own host it is a working runner.
  await writeFile(path.join(root, 'runtime/loops/foreign/queue.lock'), JSON.stringify({ version: 1, queue: 'foreign', pid: 4242, host: 'another-host.example', token: 't', acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() }));
  const result = await runQueueOnce(root, opts());
  assert.equal(result.status, 'locked');
  assert.equal(await dispatchCount(), 0);
});

test('queue lock: an expired lock from another host is reclaimed', async () => {
  const { root, opts, dispatchCount } = await queueWorkspace('foreign2', 'await checkpoint();');
  await mkdir(path.join(root, 'runtime/loops/foreign2'), { recursive: true });
  await writeFile(path.join(root, 'runtime/loops/foreign2/queue.lock'), JSON.stringify({ version: 1, queue: 'foreign2', pid: 4242, host: 'another-host.example', token: 't', acquiredAt: old(120_000).toISOString(), expiresAt: old(60_000).toISOString() }));
  const result = await runQueueOnce(root, opts());
  assert.equal(result.processed, true);
  assert.equal(await dispatchCount(), 1);
});

test('queue lock: a lock whose pid was reused is reclaimed before its expiry', { skip: !linux && 'needs /proc' }, async () => {
  const { root, opts, dispatchCount } = await queueWorkspace('reused', 'await checkpoint();');
  await mkdir(path.join(root, 'runtime/loops/reused'), { recursive: true });
  await writeFile(path.join(root, 'runtime/loops/reused/queue.lock'), JSON.stringify({ version: 1, queue: 'reused', ...reusedPid(), token: 't', acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60 * 60_000).toISOString() }));
  const result = await runQueueOnce(root, opts());
  assert.equal(result.processed, true);
  assert.equal(await dispatchCount(), 1);
});

test('queue lock: the lock records host, boot id and process start time', async () => {
  const { root, opts } = await queueWorkspace('identity', `await writeFile(path.join(root, 'seen-lock.json'), await readFile(lockFile, 'utf8')); await checkpoint();`);
  await runQueueOnce(root, opts());
  const lock = JSON.parse(await readFile(path.join(root, 'seen-lock.json'), 'utf8'));
  assert.equal(lock.pid, process.pid);
  assert.equal(lock.host, hostname());
  assert.equal(lock.boot_id, currentBootId());
  assert.equal(lock.start_time, processStartTime(process.pid));
});

test('lease renewal recovers a reclaim mutex left by a crashed process', async () => {
  // The worker leaves a stale reclaim mutex behind, then works for several
  // lease periods. The runner must keep renewing its lease meanwhile.
  const { root, opts, list } = await queueWorkspace('mutex', `
await mkdir(lockFile + '.reclaim');
await utimes(lockFile + '.reclaim', new Date(Date.now() - 60000), new Date(Date.now() - 60000));
await new Promise((resolve) => setTimeout(resolve, 2500));
const lock = JSON.parse(await readFile(lockFile, 'utf8'));
await writeFile(path.join(root, 'lease-state.txt'), Date.parse(lock.expiresAt) > Date.now() ? 'fresh' : 'expired');
await checkpoint();`);
  const result = await runQueueOnce(root, opts({ leaseMs: 900, timeoutMs: 30_000 }));
  assert.equal(await readFile(path.join(root, 'lease-state.txt'), 'utf8'), 'fresh');
  assert.notEqual(result.status, 'lease_lost');
  assert.deepEqual(await list('active'), [], 'the run finished and moved its task');
});

test('a lease lost right after dispatch stops the runner before any review, judgement or move', async () => {
  // The renewal interval (leaseMs / 3) never fires during this short run, so
  // only the ownership check before the writes can notice the takeover.
  const { root, task, opts, list } = await queueWorkspace('late', `
await checkpoint();
await writeFile(lockFile, JSON.stringify({ version: 1, queue: 'late', pid: 999999999, host: 'another-host.example', token: 'other', acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString() }));`);
  const result = await runQueueOnce(root, opts({ leaseMs: 10 * 60_000 }));
  assert.equal(result.status, 'lease_lost');
  assert.equal((await list('active')).length, 1, 'the task stays for the runner that owns the queue');
  assert.deepEqual(await list('done'), []);
  const runtime = taskRuntimeDirFor(root, 'late', task.id);
  await assert.rejects(access(path.join(runtime, 'final_judgement.json')), /ENOENT/);
  assert.deepEqual(await readdir(path.join(runtime, 'reviews')).catch(() => []), []);
  const lock = JSON.parse(await readFile(path.join(root, 'runtime/loops/late/queue.lock'), 'utf8'));
  assert.equal(lock.token, 'other', "the other runner's lock is left in place");
});

test('a lease lost during the retry delay ends the run without waiting or retrying', async () => {
  const { root, opts, dispatchCount } = await queueWorkspace('delay', `
await writeFile(lockFile, JSON.stringify({ version: 1, queue: 'delay', pid: 999999999, host: 'another-host.example', token: 'other', acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600000).toISOString() }));
process.exit(1);`);
  const started = Date.now();
  const result = await runQueueOnce(root, opts({ leaseMs: 900, retry: { maxAttempts: 3, retryDelayMs: 30_000 } }));
  assert.equal(result.status, 'lease_lost');
  assert.ok(Date.now() - started < 10_000, `returned after ${Date.now() - started}ms`);
  assert.equal(await dispatchCount(), 1);
});

test('runCommand does not start a command whose signal is already aborted', async () => {
  const dir = await temp('lock-lease-cmd-');
  const marker = path.join(dir, 'ran');
  const controller = new AbortController();
  controller.abort();
  const result = await runCommand(`touch "${marker}"`, { signal: controller.signal, timeoutMs: 5000 });
  assert.equal(result.aborted, true);
  assert.equal(result.notStarted, true);
  await new Promise((resolve) => setTimeout(resolve, 200));
  await assert.rejects(access(marker), /ENOENT/);
});

test('runCommand removes its abort listener once the command has finished', async () => {
  const controller = new AbortController();
  for (let i = 0; i < 3; i++) await runCommand('true', { signal: controller.signal, timeoutMs: 5000 });
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
});
