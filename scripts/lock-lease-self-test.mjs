#!/usr/bin/env node
// File mutex ownership fails closed even for stale identities; queue leases
// retain their separate fenced recovery contract. A runner that loses its
// queue lease writes nothing more for the task.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, rmdir, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, loadQueueConfig, notifyHumanInputRequests, resolveHumanInput, runCommand, runQueueOnce, taskRuntimeDirFor } from '../lib/core.mjs';
import { acquireFileMutex, releaseFileMutex } from '../lib/file-mutex.mjs';
import { TransactionalStateKernel } from '../lib/transactional-state-kernel.mjs';
import { createHumanGate, executeGateCommand } from '../lib/human-gate-command.mjs';
import { currentBootId, currentPidNamespace, lockOwnerIdentity, ownerLiveness, processStartTime } from '../lib/lock-owner.mjs';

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

test('file mutex: stale owner identity fails closed without reclaiming the mutex', { skip: !linux && 'needs /proc' }, async () => {
  for (const owner of [reusedPid(), previousBoot()]) {
    const dir = await temp('lock-lease-mutex-');
    const lock = path.join(dir, 'state.lock');
    await mkdir(lock);
    await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ ...owner, token: 'old' }));
    await assert.rejects(acquireFileMutex(lock, { timeoutMs: 500 }), /Timed out acquiring/);
    assert.equal(JSON.parse(await readFile(path.join(lock, 'owner.json'), 'utf8')).token, 'old');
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

// ---- Round 4: PID namespaces, expired leases, timers, output ----

test('a lock from another PID namespace is judged by its heartbeat, not by a local pid probe', async () => {
  const ns = currentPidNamespace();
  if (!ns) return; // no /proc: the namespace is never recorded
  const other = { pid: 999999999, host: hostname(), boot_id: currentBootId(), pid_ns: 'pid:[1]', start_time: '1' };
  assert.equal(ownerLiveness(other), 'foreign', 'pid 999999999 does not exist here, but it may in its own namespace');
  assert.equal(lockOwnerIdentity().pid_ns, ns);
  const dir = await temp('lock-lease-pidns-');
  const lock = path.join(dir, 'state.lock');
  await mkdir(lock);
  await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ ...other, token: 'live-elsewhere' }));
  await assert.rejects(acquireFileMutex(lock, { timeoutMs: 300, staleMs: 30_000, label: 'ns mutex' }), /Timed out acquiring ns mutex/);
  await utimes(lock, old(60_000), old(60_000));
  await assert.rejects(acquireFileMutex(lock, { timeoutMs: 500, staleMs: 30_000 }), /Timed out acquiring/);
  assert.equal(JSON.parse(await readFile(path.join(lock, 'owner.json'), 'utf8')).token, 'live-elsewhere');
});

test('a queue lock from another PID namespace is kept until its lease expires', async () => {
  if (!currentPidNamespace()) return;
  const { root, opts, dispatchCount } = await queueWorkspace('pidns', 'await checkpoint();');
  await mkdir(path.join(root, 'runtime/loops/pidns'), { recursive: true });
  await writeFile(path.join(root, 'runtime/loops/pidns/queue.lock'), JSON.stringify({ version: 1, queue: 'pidns', pid: 999999999, host: hostname(), boot_id: currentBootId(), pid_ns: 'pid:[1]', token: 't', acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString() }));
  assert.equal((await runQueueOnce(root, opts())).status, 'locked');
  assert.equal(await dispatchCount(), 0);
});

test('a runner whose lease expired while it was stopped does not move the task while another runner is reclaiming', { skip: !linux && 'needs /proc and SIGSTOP' }, async () => {
  const root = await temp('lock-lease-stop-');
  await enqueueTask(root, { queue: 'q', title: 'demo', task: 'Fix the login redirect bug in the auth module.' });
  const runner = path.join(root, 'runner.mjs');
  // The dispatcher stops its own runner (its parent's parent is the node process).
  await writeFile(runner, `import { runQueueOnce } from ${JSON.stringify(new URL('../lib/core.mjs', import.meta.url).href)};
const r = await runQueueOnce(${JSON.stringify(root)}, { queue: 'q', dispatcher: 'kill -STOP $PPID; exit 0', leaseMs: 1000, timeoutMs: 600000, checkpointPollMs: 0, progressHeartbeatMs: 0 });
console.log(JSON.stringify({ status: r.status }));`);
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [runner], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = ''; child.stdout.on('data', (d) => { out += d; });
  const state = () => { try { const s = readFileSync(`/proc/${child.pid}/stat`, 'utf8'); return s.slice(s.lastIndexOf(')') + 2).split(' ')[0]; } catch { return null; } };
  const started = Date.now();
  while (state() !== 'T' && Date.now() - started < 20_000) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(state(), 'T', 'the runner stopped itself');
  await new Promise((resolve) => setTimeout(resolve, 1500)); // the 1000 ms lease expires
  const lockFile = path.join(root, 'runtime/loops/q/queue.lock');
  await mkdir(`${lockFile}.reclaim`); // another runner is inside its reclaim
  process.kill(child.pid, 'SIGCONT');
  await new Promise((resolve) => child.on('exit', resolve));
  await rm(`${lockFile}.reclaim`, { recursive: true, force: true });
  assert.equal(JSON.parse(out.trim()).status, 'lease_lost');
  const active = await readdir(path.join(root, 'runtime/loops/q/active'));
  assert.equal(active.length, 1, 'the task is left for the runner taking over the queue');
});

test('queue config rejects timer values Node cannot schedule and leases too short to renew', async () => {
  const root = await temp('lock-lease-config-');
  const write = async (extra) => {
    await mkdir(path.join(root, 'configs/loops/queues'), { recursive: true });
    const file = path.join(root, 'configs/loops/queues/q.json');
    await writeFile(file, JSON.stringify({ queue: 'q', dispatcher: 'true', ...extra }));
    return 'configs/loops/queues/q.json';
  };
  await assert.rejects(loadQueueConfig(root, await write({ progressHeartbeatMs: 3_000_000_000 })), /progressHeartbeatMs/);
  await assert.rejects(loadQueueConfig(root, await write({ checkpointPollMs: 3_000_000_000 })), /checkpointPollMs/);
  await assert.rejects(loadQueueConfig(root, await write({ progressNotifyTimeoutMs: 3_000_000_000 })), /progressNotifyTimeoutMs/);
  await assert.rejects(loadQueueConfig(root, await write({ leaseMs: 200 })), /leaseMs must be at least 10000/);
  await assert.rejects(loadQueueConfig(root, await write({ leaseMs: 5000 })), /leaseMs must be at least 10000/);
  await loadQueueConfig(root, await write({ progressHeartbeatMs: 0, checkpointPollMs: 0, leaseMs: 10_000 }));
});

test('an oversized heartbeat interval passed to the library does not fire every millisecond', async () => {
  const root = await temp('lock-lease-heartbeat-');
  await enqueueTask(root, { queue: 'hb', title: 'demo', task: 'Fix the login redirect bug in the auth module.' });
  const result = await runQueueOnce(root, { queue: 'hb', dispatcher: 'sleep 1', checkpointPollMs: 3_000_000_000, progressHeartbeatMs: 3_000_000_000 });
  assert.ok(result.progress.filter((event) => event.status === 'heartbeat').length <= 1);
});

test('a short lease is renewed often enough that a second runner cannot take a live task', async () => {
  const root = await temp('lock-lease-short-');
  await enqueueTask(root, { queue: 'short', title: 'demo', task: 'Fix the login redirect bug in the auth module.' });
  const a = runQueueOnce(root, { queue: 'short', dispatcher: 'sleep 2', leaseMs: 200, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  const others = [];
  for (let i = 0; i < 15; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    others.push(await runQueueOnce(root, { queue: 'short', dispatcher: 'true', leaseMs: 200, checkpointPollMs: 0, progressHeartbeatMs: 0 }));
  }
  const first = await a;
  assert.notEqual(first.status, 'lease_lost');
  assert.deepEqual(others.filter((r) => r.processed).map((r) => r.status), [], 'no other runner processed the live task');
});

test('progress heartbeats of a retry attempt are sent, not suppressed as duplicates', async () => {
  const root = await temp('lock-lease-hbkey-');
  const log = path.join(root, 'notify.log');
  await enqueueTask(root, { queue: 'hbk', title: 'demo', task: 'Fix the login redirect bug in the auth module.', sourceChannel: 'chat', sourceTarget: 'room' });
  const result = await runQueueOnce(root, { queue: 'hbk', dispatcher: 'sleep 1.3; exit 7', timeoutMs: 60_000, checkpointPollMs: 0,
    retry: { maxAttempts: 2 }, progressHeartbeatMs: 1000, progressNotifyCommand: `sh -c 'printf "%s\\n" "$1" >> "${log}"' x` });
  const heartbeats = result.progress.map((event, index) => ({ event, index })).filter(({ event }) => event.status === 'heartbeat');
  assert.ok(heartbeats.length >= 2);
  const sentFor = (attempt) => (result.progressNotifications ?? []).some((n, i) => n?.outcome === 'sent' && n.file && n.file.includes(`heartbeat-${attempt}-1`));
  assert.ok(sentFor(1), 'attempt 1 heartbeat sent');
  assert.ok(sentFor(2), 'attempt 2 heartbeat sent');
});

test('runCommand keeps the tail of very large output without slowing down', async () => {
  const started = Date.now();
  const result = await runCommand(`head -c ${128 * 1024 * 1024} /dev/zero | tr '\\0' a`, { timeoutMs: 120_000 });
  const elapsed = Date.now() - started;
  assert.equal(result.outputTruncated, true);
  assert.equal(result.stdout.length, 16 * 1024 * 1024);
  assert.ok(elapsed < 8000, `took ${elapsed}ms`);
  const small = await runCommand('printf out; printf err >&2');
  assert.equal(small.stdout, 'out');
  assert.equal(small.stderr, 'err');
  assert.equal(small.outputTruncated, undefined);
});

// ---- Round 5: retries under an expired lease, restarted containers, release, output ----

test('a paused runner whose lease expired does not start its next attempt while another runner is reclaiming', { skip: !linux && 'needs /proc and SIGSTOP' }, async () => {
  const root = await temp('lock-lease-retry-');
  await enqueueTask(root, { queue: 'q', title: 'demo', task: 'Fix the login redirect bug in the auth module.' });
  const log = path.join(root, 'dispatch.log');
  const dispatcher = path.join(root, 'disp.sh');
  await writeFile(dispatcher, `#!/bin/sh\necho "start attempt=$LOOP_ATTEMPT" >> "${log}"\nsleep 0.5\nexit 1\n`);
  const runner = path.join(root, 'runner.mjs');
  await writeFile(runner, `import { runQueueOnce } from ${JSON.stringify(new URL('../lib/core.mjs', import.meta.url).href)};
const r = await runQueueOnce(${JSON.stringify(root)}, { queue: 'q', dispatcher: 'sh ${dispatcher}', leaseMs: 1000, timeoutMs: 60000, checkpointPollMs: 0, progressHeartbeatMs: 0, retry: { maxAttempts: 2, retryDelayMs: 0 } });
console.log(JSON.stringify({ status: r.status }));`);
  const { spawn } = await import('node:child_process');
  const child = spawn(process.execPath, [runner], { stdio: ['ignore', 'pipe', 'inherit'] });
  let out = ''; child.stdout.on('data', (d) => { out += d; });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  const logText = () => readFile(log, 'utf8').catch(() => '');
  const started = Date.now();
  while (!(await logText()).includes('attempt=1') && Date.now() - started < 20_000) await new Promise((resolve) => setTimeout(resolve, 10));
  await new Promise((resolve) => setTimeout(resolve, 100));
  const lockFile = path.join(root, 'runtime/loops/q/queue.lock');
  const guard = `${lockFile}.reclaim`;
  try {
    // Renewal also owns this mutex briefly. Never replace a guard belonging
    // to a suspended renewal: its finally would remove our fixture on resume.
    for (let tries = 0; ; tries++) {
      process.kill(child.pid, 'SIGSTOP');
      // SIGSTOP delivery is asynchronous; observe the stopped state first.
      while (true) {
        const stat = await readFile(`/proc/${child.pid}/stat`, 'utf8');
        if (stat.slice(stat.lastIndexOf(')') + 2).startsWith('T ')) break;
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
      try { await mkdir(guard); break; }
      catch (error) {
        if (error.code !== 'EEXIST' || tries >= 100) throw error;
        process.kill(child.pid, 'SIGCONT');
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
  } finally {
    // Even fixture setup failures must never strand a stopped runner.
    try { process.kill(child.pid, 'SIGCONT'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
  }
  try { await exited; }
  finally { await rm(guard, { recursive: true, force: true }); }
  assert.equal(JSON.parse(out.trim()).status, 'lease_lost');
  assert.doesNotMatch(await logText(), /attempt=2/, 'no second worker was started under the expired lease');
});

test('a queue lock left by a restarted container on this machine is reclaimed once its renewals stop', async () => {
  if (!currentPidNamespace() || !currentBootId()) return;
  const base = { version: 1, pid: 999999999, host: hostname(), boot_id: currentBootId(), pid_ns: 'pid:[1]', token: 't' };
  const stale = await queueWorkspace('restarted', 'await checkpoint();');
  await mkdir(path.join(stale.root, 'runtime/loops/restarted'), { recursive: true });
  await writeFile(path.join(stale.root, 'runtime/loops/restarted/queue.lock'), JSON.stringify({ ...base, queue: 'restarted', acquiredAt: old(10 * 60_000).toISOString(), renewedAt: old(5 * 60_000).toISOString(), expiresAt: new Date(Date.now() + 25 * 60_000).toISOString() }));
  assert.equal((await runQueueOnce(stale.root, stale.opts())).processed, true, 'no renewal for 5 minutes: the holder is gone');
  assert.equal(await stale.dispatchCount(), 1);
  const live = await queueWorkspace('sibling', 'await checkpoint();');
  await mkdir(path.join(live.root, 'runtime/loops/sibling'), { recursive: true });
  await writeFile(path.join(live.root, 'runtime/loops/sibling/queue.lock'), JSON.stringify({ ...base, queue: 'sibling', acquiredAt: old(10 * 60_000).toISOString(), renewedAt: old(10_000).toISOString(), expiresAt: new Date(Date.now() + 25 * 60_000).toISOString() }));
  assert.equal((await runQueueOnce(live.root, live.opts())).status, 'locked', 'a sibling that renewed 10 s ago is alive');
});

test('releasing the queue lock waits out a crash-left reclaim mutex instead of leaving the lock behind', async () => {
  const { root, opts } = await queueWorkspace('release', `
await mkdir(lockFile + '.reclaim');
await utimes(lockFile + '.reclaim', new Date(Date.now() - 3000), new Date(Date.now() - 3000));
await checkpoint();`);
  const result = await runQueueOnce(root, opts());
  assert.notEqual(result.status, 'locked');
  await assert.rejects(access(path.join(root, 'runtime/loops/release/queue.lock')), /ENOENT/, 'the lock was released');
  await assert.rejects(access(path.join(root, 'runtime/loops/release/queue.lock.reclaim')), /ENOENT/);
});

test('a lease derived from a short timeoutMs is raised to the minimum', async () => {
  const root = await temp('lock-lease-fallback-');
  await enqueueTask(root, { queue: 'fb', title: 'demo', task: 'Fix the login redirect bug in the auth module.' });
  const result = await runQueueOnce(root, { queue: 'fb', dispatcher: 'true', timeoutMs: 300, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  const locking = result.progress.find((event) => event.status === 'locking');
  assert.ok(locking.leaseMs >= 1000, `leaseMs ${locking.leaseMs}`);
});

test('runCommand reports which stream was truncated and never starts a tail inside a surrogate pair', async () => {
  const both = await runCommand(`printf ok; head -c 5000 /dev/zero | tr '\\0' e >&2`, { maxOutputChars: 1000 });
  assert.equal(both.stdout, 'ok');
  assert.equal(both.stdoutTruncated, undefined, 'stdout is complete');
  assert.equal(both.stderrTruncated, true);
  assert.equal(both.outputTruncated, true);
  for (const extra of ['', 'x']) {
    const emoji = await runCommand(`node -e "process.stdout.write('${extra}' + '😀'.repeat(2000))"`, { maxOutputChars: 1001 });
    assert.ok(emoji.stdout.isWellFormed(), 'the kept tail is well-formed UTF-16');
    assert.equal(emoji.stdoutTruncated, true);
  }
});

// ---- Round 6: gates closed by the run, gate-lock waits, orphan recovery, configured leases ----

test('a run that continues keeps a gate raised during it for an authorization needed now', async () => {
  const root = await temp('lock-lease-deferred-');
  const queue = 'regress';
  await enqueueTask(root, { queue, title: 'fix bug', task: 'Fix the login redirect bug in the auth module.', sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main' });
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { notifyHumanInputRequests } from ${JSON.stringify(new URL('../lib/core.mjs', import.meta.url).href)};
import { publishCheckpointFile } from ${JSON.stringify(new URL('../lib/checkpoint-transaction.mjs', import.meta.url).href)};
const e = process.env;
const authority = { revision: e.LOOP_CHECKPOINT_REVISION, generation: Number(e.LOOP_CHECKPOINT_GENERATION), attempt: Number(e.LOOP_CHECKPOINT_ATTEMPT), checkpointId: e.LOOP_CHECKPOINT_ID };
const dir = path.join(process.env.LOOP_CHECKPOINTS_DIR, '..');
const plan = JSON.parse(await readFile(path.join(dir, 'dev_plan.json'), 'utf8'));
const schema = plan.checkpoint_schema;
await publishCheckpointFile(path.join(process.env.LOOP_CHECKPOINTS_DIR, authority.checkpointId + '.json'), authority, {
  generation: authority.generation, attempt: authority.attempt,
  task_id: plan.task_id, checkpoint_id: authority.checkpointId, milestone_id: schema.milestone_id,
  revises_checkpoint_id: schema.revises_checkpoint_id, sequence: Number(schema.checkpoint_id.slice(2)), created_at: new Date().toISOString(),
  summary: 'work', files_changed: [], verification: ['npm test passed'], blockers: [], risks: [], status: 'ready_for_acceptance',
  deferred_gates: [{ id: 'prod', action: 'production_deploy', required_authority: 'Owner authorization for the production deploy.', authorization_state: 'missing', needed_when: 'now', materialize: true }] });
// A scheduled notify pass that happens to run while this task is active.
await notifyHumanInputRequests(${JSON.stringify(root)}, { queue: ${JSON.stringify(queue)}, notifyCommand: '/bin/true' });
`);
  const run = await runQueueOnce(root, { queue, dispatcher: `"${process.execPath}" "${worker}"`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  assert.notEqual(run.status, 'completed');
  const gatesDir = path.join(root, 'runtime/loops', queue, 'human-input/gates');
  const gates = await Promise.all((await readdir(gatesDir)).map(async (f) => JSON.parse(await readFile(path.join(gatesDir, f), 'utf8'))));
  assert.equal(gates.length, 1);
  assert.equal(gates[0].status, 'waiting_for_human', 'the run did not close the gate');
  const again = await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  assert.deepEqual((await readdir(path.join(root, 'runtime/loops', queue, 'waiting'))).length, 1, 'the next notify pass parks the task');
  const reply = await resolveHumanInput(root, { queue, gateId: gates[0].gate_id, input: 'approved, deploy', nonSecretInput: true });
  assert.equal(reply.outcome, 'resolved_and_requeued', JSON.stringify(again.results));
});

test('the final move waits out a gate lock left by a dead holder in another namespace instead of failing the run', async () => {
  const root = await temp('lock-lease-gatelock-');
  const queue = 'q';
  await enqueueTask(root, { queue, title: 'demo', task: 'Fix the login redirect bug in the auth module.' });
  const q = path.join(root, 'runtime/loops', queue);
  const lock = path.join(q, 'human-input', 'gates.lock');
  const owner = JSON.stringify({ ...lockOwnerIdentity(), pid: 77, pid_ns: 'pid:[4026539999]', token: 'x' });
  const dispatcher = `mkdir -p '${lock}' && printf '%s' '${owner}' > '${lock}/owner.json'; exit 1`;
  // File mutexes fail closed for stale identities. Model explicit fixture
  // owner cleanup after five seconds, not automatic stale reclamation.
  let beats = 0;
  const heartbeat = setInterval(async () => { try { await access(lock); if (beats++ < 5) { const now = new Date(); await utimes(lock, now, now); } else { await rm(lock, { recursive: true, force: true }); } } catch {} }, 1000);
  try {
    const result = await runQueueOnce(root, { queue, dispatcher, checkpointPollMs: 0, progressHeartbeatMs: 0 });
    assert.notEqual(result.status, 'lease_lost');
  } finally {
    clearInterval(heartbeat);
  }
  assert.equal((await readdir(path.join(q, 'active'))).length, 0, 'the task left active/');
  assert.equal((await readdir(path.join(q, 'runs'))).length, 1, 'the run was recorded');
});

test('orphan recovery waits for the gate lock, so a reply never sees the task in neither directory', async () => {
  const root = await temp('lock-lease-orphan-');
  const queue = 'orph';
  const { task } = await enqueueTask(root, { queue, title: 'job', task: 'Fix the login redirect bug in the auth module.' });
  const q = (d) => path.join(root, 'runtime/loops', queue, d);
  await rename(path.join(q('inbox'), `${task.id}.json`), path.join(q('active'), `${task.id}.json`)); // its runner crashed
  const { withFileMutex } = await import('../lib/file-mutex.mjs');
  let sawActiveWhileLocked = false;
  const run = withFileMutex(path.join(q('human-input'), 'gates.lock'), { timeoutMs: 5000 }, async () => {
    const pending = runQueueOnce(root, { queue, dispatcher: 'true', checkpointPollMs: 0, progressHeartbeatMs: 0 });
    await new Promise((resolve) => setTimeout(resolve, 700));
    sawActiveWhileLocked = (await readdir(q('active'))).includes(`${task.id}.json`) && !(await readdir(q('inbox'))).includes(`${task.id}.json`);
    return { pending }; // not awaited here: the run needs the lock released
  });
  const result = await (await run).pending;
  assert.ok(sawActiveWhileLocked, 'the orphan was not moved while another process held the gate lock');
  assert.equal((result.run?.orphanRecovered ?? result.orphanRecovered).length, 1);
});

test('configured queue leases must be at least 10 seconds', async () => {
  const root = await temp('lock-lease-config10-');
  const { mergeQueueOptions } = await import('../lib/core.mjs');
  assert.throws(() => mergeQueueOptions({ queue: 'q' }, { leaseMs: 5000 }), /at least 10000/);
  assert.equal(mergeQueueOptions({ queue: 'q' }, { leaseMs: 10_000 }).leaseMs, 10_000);
  assert.ok(root);
});
