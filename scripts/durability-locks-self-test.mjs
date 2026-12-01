#!/usr/bin/env node
// Durability and lock regressions: an in-flight queue lease renewal never
// resurrects a released lock or overwrites another runner's lock, atomic JSON
// writes are flushed before they are renamed into place, journal checkpoints
// and restores stay consistent with their events, outcome ledgers and
// scheduler state survive concurrent writers, and crash-left launch/gate
// locks are recovered without robbing a live owner.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rmdir, stat, utimes, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, queueDirFor, queueSchedulerTick, readJson, runQueueOnce, writeJson } from '../lib/core.mjs';
import { DurableJournal } from '../lib/durable-journal.mjs';
import { verifyOutcomes } from '../lib/business-outcomes.mjs';
import { startSupervisedVerification } from '../lib/supervised-verification.mjs';
import { createHumanGate, executeGateCommand } from '../lib/human-gate-command.mjs';
import { registerStep } from '../lib/execution-ledger.mjs';
import { reserveAction } from '../lib/action-reservations.mjs';
import { TransactionalStateKernel } from '../lib/transactional-state-kernel.mjs';

const temp = (prefix) => mkdtemp(path.join(tmpdir(), `durability-${prefix}-`));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const age = async (file, ms) => { const then = new Date(Date.now() - ms); await utimes(file, then, then); };
const exists = (file) => stat(file).then(() => true, () => false);
const DEAD_PID = 2_147_483_646;

// Patch node:fs/promises for every module (ESM named imports included) and
// restore it afterwards.
async function withFsHooks(hooks, body) {
  const original = {};
  for (const [name, wrap] of Object.entries(hooks)) {
    original[name] = fs.promises[name];
    fs.promises[name] = wrap(original[name]);
  }
  syncBuiltinESMExports();
  try {
    return await body();
  } finally {
    Object.assign(fs.promises, original);
    syncBuiltinESMExports();
  }
}

async function sleeperWorker(root, ms) {
  const worker = path.join(root, 'sleep-worker.mjs');
  await writeFile(worker, `setTimeout(() => process.exit(0), ${ms});\n`);
  return `"${process.execPath}" "${worker}"`;
}

test('queue lock: an in-flight lease renewal does not resurrect the lock after release', async () => {
  const root = await temp('renew-release');
  const queue = 'renew-release';
  await enqueueTask(root, { queue, title: 'sleep', task: 'Inspect a local file.' });
  const lockFile = path.join(queueDirFor(root, queue), 'queue.lock');
  let delayed = false;
  const result = await withFsHooks({
    readFile: (original) => async (file, ...rest) => {
      const content = await original(file, ...rest);
      if (!delayed && String(file) === lockFile && /renewQueueLock/.test(new Error().stack)) {
        delayed = true;
        await sleep(900);
      }
      return content;
    }
    // The worker outlives the first renewal tick (leaseMs / 3 = 250ms); the
    // run finishes while that renewal is still in flight.
  }, async () => runQueueOnce(root, { queue, dispatcher: await sleeperWorker(root, 700), leaseMs: 750, checkpointPollMs: 0, progressHeartbeatMs: 0 }));
  assert.equal(result.processed, true, JSON.stringify(result.status));
  assert.equal(delayed, true, 'the renewal read was intercepted');
  await sleep(1200);
  assert.equal(await exists(lockFile), false, 'released queue lock must stay released');
});

test('queue lock: a renewal never overwrites a lock another runner took over', async () => {
  const root = await temp('renew-takeover');
  const queue = 'renew-takeover';
  await enqueueTask(root, { queue, title: 'sleep', task: 'Inspect a local file.' });
  const lockFile = path.join(queueDirFor(root, queue), 'queue.lock');
  const other = { version: 1, queue, pid: process.pid, acquiredAt: '2000-01-01T00:00:00.000Z', expiresAt: new Date(Date.now() + 600_000).toISOString(), token: 'other-runner' };
  // Another runner replaces a lock only inside the reclaim mutex, as
  // acquireQueueLock does.
  const takeOver = async () => {
    const mutex = `${lockFile}.reclaim`;
    for (let i = 0; ; i += 1) {
      try { await mkdir(mutex); break; } catch (error) { if (error.code !== 'EEXIST' || i > 400) throw error; await sleep(5); }
    }
    try { await fs.promises.writeFile(lockFile, JSON.stringify(other)); } finally { await rmdir(mutex); }
  };
  let takeover = null;
  await withFsHooks({
    readFile: (original) => async (file, ...rest) => {
      const content = await original(file, ...rest);
      if (!takeover && String(file) === lockFile && /renewQueueLock/.test(new Error().stack)) {
        takeover = takeOver();
        await sleep(150);
      }
      return content;
    }
  }, async () => runQueueOnce(root, { queue, dispatcher: await sleeperWorker(root, 900), leaseMs: 750, checkpointPollMs: 0, progressHeartbeatMs: 0 }));
  await takeover;
  await sleep(700);
  const current = JSON.parse(await readFile(lockFile, 'utf8').catch(() => 'null'));
  assert.equal(current?.acquiredAt, other.acquiredAt, 'the other runner keeps its lock');
});

test('atomic JSON writes fsync the temporary file before rename and the directory after', async () => {
  const root = await temp('fsync');
  const events = [];
  await withFsHooks({
    open: (original) => async (file, ...rest) => {
      const handle = await original(file, ...rest);
      const sync = handle.sync.bind(handle);
      handle.sync = async () => { events.push(['sync', String(file)]); return sync(); };
      return handle;
    },
    rename: (original) => async (from, to) => { events.push(['rename', String(from), String(to)]); return original(from, to); }
  }, async () => {
    await writeJson(path.join(root, 'core', 'state.json'), { ok: true });
    await registerStep(root, { stepId: 'step:1', kind: 'tool', input: { command: 'x' } });
    await reserveAction(root, { idempotencyKey: 'k:1', kind: 'paid_api', authorizationScope: 'scope', request: { cents: 1 } });
    const kernel = new TransactionalStateKernel(path.join(root, 'kernel'));
    await kernel.release(await kernel.acquire('worker'));
  });
  const renames = events.filter(([kind, from]) => kind === 'rename' && from.endsWith('.tmp'));
  assert.ok(renames.length >= 4, JSON.stringify(events));
  for (const [, from, to] of renames) {
    const renameAt = events.findIndex(([kind, f]) => kind === 'rename' && f === from);
    const syncAt = events.findIndex(([kind, f]) => kind === 'sync' && f === from);
    assert.ok(syncAt >= 0 && syncAt < renameAt, `temp ${from} synced before rename`);
    assert.ok(events.slice(renameAt).some(([kind, f]) => kind === 'sync' && f === path.dirname(to)), `directory of ${to} synced after rename`);
  }
});

test('journal checkpoint: refuses a state replayed before a newer append', async () => {
  const journal = new DurableJournal(path.join(await temp('journal-stale'), 'state'));
  await journal.append('a', 1);
  const replay = await journal.replay();
  await journal.append('b', 2);
  await assert.rejects(journal.checkpoint(replay.state, { lastChecksum: replay.lastChecksum }), /stale|changed/i);
  const fresh = await journal.replay();
  const snapshot = await journal.checkpoint(fresh.state, { lastChecksum: fresh.lastChecksum });
  assert.equal(snapshot.eventCount, 2);
  assert.deepEqual(snapshot.state, { a: 1, b: 2 });
});

test('journal checkpoint: concurrent checkpoints in one process do not collide', async () => {
  const journal = new DurableJournal(path.join(await temp('journal-concurrent'), 'state'));
  await journal.append('a', 1);
  const { state } = await journal.replay();
  await Promise.all(Array.from({ length: 8 }, () => journal.checkpoint(state)));
  assert.equal(JSON.parse(await readFile(journal.snapshotFile, 'utf8')).eventCount, 1);
});

test('journal restore: a backup without a snapshot removes the stale destination snapshot', async () => {
  const root = await temp('journal-restore');
  const journal = new DurableJournal(path.join(root, 'source'));
  await journal.append('a', 1);
  const backup = path.join(root, 'backup');
  await journal.backup(backup);
  const destination = new DurableJournal(path.join(root, 'destination'));
  for (const name of ['x', 'y', 'z']) await destination.append(name, name);
  await destination.checkpoint((await destination.replay()).state);
  const restored = await DurableJournal.restore(backup, destination.directory);
  assert.equal(restored.count, 1);
  assert.equal(await exists(destination.snapshotFile), false, 'old snapshot (eventCount 3) must not survive a restore of 1 event');
});

async function outcomeFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'durability-outcomes-'));
  for (const d of ['configs/loops/outcomes', 'sources', 'src']) await mkdir(path.join(root, d), { recursive: true });
  await writeFile(path.join(root, 'sources/terminal.json'), JSON.stringify({ terminalState: { accepted: false } }));
  await writeFile(path.join(root, 'sources/backlog.json'), JSON.stringify({ items: [{ id: 'req', required: true, status: 'planned' }] }));
  await writeFile(path.join(root, 'src/app.js'), 'v1');
  await writeFile(path.join(root, 'validator.mjs'), `import {writeFile} from 'node:fs/promises';await writeFile(process.env.LOOP_OUTCOME_DIR+'/artifact.bin','out');await writeFile(process.env.LOOP_OUTCOME_OUTPUT,JSON.stringify({checks:{'c.a':true,'c.b':true},artifacts:['artifact.bin']}));`);
  const sha = createHash('sha256').update(await readFile(path.join(root, 'validator.mjs'))).digest('hex');
  const step = { id: 'real', script: 'validator.mjs', script_sha256: sha, argv: ['$NODE', path.join(root, 'validator.mjs')], cwd: 'src', timeout_ms: 5000 };
  const config = { task_id: 'fixture', inputs: ['src'], source_refs: { terminal: 'sources/terminal.json', backlog: 'sources/backlog.json' }, batches: [{ id: 'a', criteria: ['c.a'], steps: [step] }, { id: 'b', criteria: ['c.b'], steps: [step] }] };
  await writeFile(path.join(root, 'configs/loops/outcomes/fixture.json'), JSON.stringify(config));
  return root;
}

test('business outcomes: concurrent verifications of two batches both land in the ledger', async () => {
  const root = await outcomeFixture();
  const ledger = path.join(root, 'runtime/loops/business-outcomes/fixture/ledger.json');
  // Make the race deterministic: a ledger read for the final read-modify-write
  // (not the status check) waits until the other verification has read too,
  // or for one second when a lock keeps the other one out.
  const waiting = [];
  await mkdir(path.dirname(ledger), { recursive: true });
  await writeFile(ledger, '{}\n');
  const results = await withFsHooks({
    readFile: (original) => async (file, ...rest) => {
      const content = await original(file, ...rest);
      if (String(file) === ledger && !/outcomeStatus/.test(new Error().stack)) {
        await new Promise((resolve) => {
          waiting.push(resolve);
          if (waiting.length >= 2) waiting.splice(0).forEach((release) => release());
          else setTimeout(resolve, 1000);
        });
      }
      return content;
    }
  }, () => Promise.all([verifyOutcomes(root, 'fixture', 'a'), verifyOutcomes(root, 'fixture', 'b')]));
  assert.deepEqual(results.map((item) => item.ok), [true, true]);
  const state = await readJson(ledger);
  assert.deepEqual(Object.keys(state.batches).sort(), ['a', 'b']);
});

test('queue scheduler: concurrent ticks do not lose each other\'s counter updates', async () => {
  const root = await temp('scheduler');
  const queue = 'sched';
  const ticks = await Promise.all(Array.from({ length: 4 }, () => queueSchedulerTick(root, { queue, planOnly: true, forceDue: true })));
  const groups = new Set(ticks.map((tick) => tick.outcomeGroup));
  assert.equal(groups.size, 1, JSON.stringify([...groups]));
  const state = await readJson(path.join(queueDirFor(root, queue), 'scheduler', 'state.json'));
  const total = Object.values(state.counters).reduce((sum, value) => sum + value, 0);
  assert.equal(total, 4, JSON.stringify(state.counters));
});

async function supervisedFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'durability-suite-'));
  for (const d of ['configs/loops/verifications', 'app', 'bin']) await mkdir(path.join(root, d), { recursive: true });
  await writeFile(path.join(root, 'app/source.js'), 'input');
  await writeFile(path.join(root, 'app/check.mjs'), 'process.exit(0);');
  const sha = createHash('sha256').update(await readFile(path.join(root, 'app/check.mjs'))).digest('hex');
  await writeFile(path.join(root, 'configs/loops/verifications/fixture.json'), JSON.stringify({ task_id: 'fixture', cwd: 'app', argv: ['$NODE', 'check.mjs'], script: 'app/check.mjs', script_sha256: sha, inputs: ['app'], batches: ['flow'], criteria: ['suite.full'], timeout_ms: 1000 }));
  // A fake systemd that refuses to launch, so the test never starts a unit.
  for (const tool of ['systemd-run', 'systemctl']) {
    await writeFile(path.join(root, 'bin', tool), '#!/bin/sh\necho "fake systemd: unavailable" >&2\nexit 3\n');
    await chmod(path.join(root, 'bin', tool), 0o755);
  }
  return root;
}

async function withFakeSystemd(root, body) {
  const previous = process.env.PATH;
  process.env.PATH = `${path.join(root, 'bin')}:${previous}`;
  try { return await body(); } finally { process.env.PATH = previous; }
}

test('supervised verification: a launch lock left by a dead same-host owner is recovered', async () => {
  const root = await supervisedFixture();
  const lock = path.join(root, 'runtime/loops/verifications/fixture/launch.lock');
  await mkdir(lock, { recursive: true });
  await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: DEAD_PID, host: hostname(), token: 'crashed' }));
  await withFakeSystemd(root, () => assert.rejects(startSupervisedVerification(root, 'fixture'), (error) => !/launch already in progress/.test(error.message)));
  assert.equal(await exists(lock), false);
});

test('supervised verification: an ownerless launch lock older than the bound is recovered; a live owner is not', async () => {
  const root = await supervisedFixture();
  const lock = path.join(root, 'runtime/loops/verifications/fixture/launch.lock');
  await mkdir(lock, { recursive: true });
  await age(lock, 24 * 60 * 60 * 1000);
  await withFakeSystemd(root, () => assert.rejects(startSupervisedVerification(root, 'fixture'), (error) => !/launch already in progress/.test(error.message)));
  assert.equal(await exists(lock), false);

  await mkdir(lock, { recursive: true });
  await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, host: hostname(), token: 'live' }));
  await age(lock, 24 * 60 * 60 * 1000);
  await withFakeSystemd(root, () => assert.rejects(startSupervisedVerification(root, 'fixture'), /launch already in progress/));
  assert.equal(JSON.parse(await readFile(path.join(lock, 'owner.json'), 'utf8')).token, 'live');
});

const gateInput = { gate_id: 'gate_lock', project: 'p', task: 't', action: 'deploy', reason: 'r', impact: 'i', risk: { level: 'low' }, evidence: ['e'], dashboard_url: 'http://127.0.0.1/', expiry: '2099-01-01T00:00:00.000Z', allowed_actors: ['owner'], source_bindings: [{ channel: 'dashboard', message_id: 'm1' }] };
const gateCommand = { gate_id: 'gate_lock', decision: 'approve', expected_generation: 1, actor_id: 'owner', source_channel: 'dashboard', source_message_id: 'm1', event_type: 'card_button', idempotency_key: 'evt-1' };

test('human gate: an empty crash-left lock file is recovered after a short grace; a fresh one and a live owner are not', async () => {
  const root = await temp('gate');
  await createHumanGate(root, gateInput);
  const lockFile = path.join(root, 'runtime/loops/human-gates/locks/gate_lock.lock');
  await mkdir(path.dirname(lockFile), { recursive: true });

  await writeFile(lockFile, '');
  await assert.rejects(executeGateCommand(root, gateCommand), /gate_conflict_retry/, 'a fresh empty lock may be mid-write');

  await writeFile(lockFile, JSON.stringify({ pid: process.pid, hostname: hostname(), nonce: 'live' }));
  await age(lockFile, 60_000);
  await assert.rejects(executeGateCommand(root, gateCommand), /gate_conflict_retry/, 'a live owner keeps its lock');

  await writeFile(lockFile, '');
  await age(lockFile, 60_000);
  const result = await executeGateCommand(root, gateCommand);
  assert.equal(result.outcome, 'approved');
  assert.equal(await exists(lockFile), false);
});
