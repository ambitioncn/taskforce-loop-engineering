import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, utimes, readFile, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkpointTransaction as tx, checkpointSnapshot, allocateCheckpointAuthority as allocate, revokeCheckpointAuthority as revoke } from '../lib/checkpoint-transaction.mjs';
import { acquireFileMutex, releaseFileMutex } from '../lib/file-mutex.mjs';
const own = { generation: 2, attempt: 1, checkpointId: 'old' };
async function fixture(fn) {
 const dir = await mkdtemp(path.join(os.tmpdir(), 'checkpoint-races-'));
 try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}
test('revocation queued behind successor admission cannot revoke successor', () => fixture(async dir => {
 await allocate(dir, own);
 let entered, release;
 const ready = new Promise(r => entered = r);
 const barrier = new Promise(r => release = r);
 const transition = tx(dir, undefined, async current => {
  entered(); await barrier;
  const successor = { ...own, attempt: 2, checkpointId: 'new' };
  return { ...current, authority: successor, lastAuthority: successor };
 });
 await ready;
 const revocation = revoke(dir, own);
 release();
 await transition; await revocation;
 assert.equal((await checkpointSnapshot(dir)).value.authority.checkpointId, 'new');
}));
test('same-generation restart allocates strictly monotonic attempts after revocation', () => fixture(async dir => {
 const first = await allocate(dir, own);
 await revoke(dir, first.value.authority);
 const restarted = await allocate(dir, { ...own, checkpointId: 'restart' });
 assert.equal(restarted.value.authority.attempt, 2);
 const concurrent = await Promise.all([allocate(dir, own), allocate(dir, own)]);
 assert.deepEqual(concurrent.map(s => s.value.authority.attempt).sort(), [3, 4]);
 await assert.rejects(allocate(dir, { ...own, generation: 1 }), /rollback/);
}));
test('orphan mutex fails closed even when ownerless and arbitrarily old', () => fixture(async dir => {
 const lock = path.join(dir, 'orphan');
 await mkdir(lock); await utimes(lock, new Date(0), new Date(0));
 await assert.rejects(acquireFileMutex(lock, { timeoutMs: 0, staleMs: 0, ownerlessStaleMs: 0 }), /Timed out/);
 await access(lock);
}));
test('dispatch admission failure precedes timer allocation (ordering contract)', async () => {
 // Private dispatcher has no injectable admission seam. Guard its exact scope,
 // not unrelated timers elsewhere in core; moving either timer before await
 // reintroduces leaked intervals when admission throws.
 const source = await readFile(new URL('../lib/core.mjs', import.meta.url), 'utf8');
 const body = source.slice(source.indexOf('async function runDispatchWithRetry('));
 const admission = body.indexOf('await allocateCheckpointAuthority(');
 const firstTimer = body.indexOf('setInterval(');
 assert.ok(admission >= 0 && firstTimer > admission);
 assert.ok(body.indexOf(') : null;', admission) < firstTimer);
 assert.match(body, /finally \{\s*if \(heartbeatTimer\) clearInterval\(heartbeatTimer\);\s*if \(checkpointTimer\) clearInterval\(checkpointTimer\);/);
});
test('paused old controller cannot replace takeover authority', () => fixture(async dir => {
 let held = true;
 await allocate(dir, own);
 const lock = await acquireFileMutex(path.join(dir, '.checkpoint-mutex'));
 const stale = allocate(dir, { ...own, checkpointId: 'stale' }, async () => held);
 held = false;
 await releaseFileMutex(lock);
 await assert.rejects(stale, /controller lease/);
 const successor = await allocate(dir, { ...own, checkpointId: 'successor' });
 assert.equal(successor.value.authority.checkpointId, 'successor');
}));
test('exit revokes attempt while poll awaits valid lease and drains it before return', async () => {
 const source = await readFile(new URL('../lib/core.mjs', import.meta.url), 'utf8');
 const body = source.slice(source.indexOf('async function runDispatchWithRetry('), source.indexOf('\nfunction worktreeEnabled'));
 let tick, exit, resumeLease, reachedLease, revoked;
 const leaseBarrier = new Promise(r => resumeLease = r);
 const leaseReached = new Promise(r => reachedLease = r);
 const revokedBarrier = new Promise(r => revoked = r);
 let leaseCalls = 0, settled = false;
 const events = [];
 const names = ['MAX_TIMER_MS','allocateCheckpointAuthority','revokeCheckpointAuthority','setInterval','clearInterval','listJson','readPublishedCheckpoint','path','runCommand','buildQueueEnv','taskRuntimeDirFor','dispatchFailureClassification','exists','shouldRetryDispatch','delay'];
 const values = [2147483647, async () => ({ revision: 1, value: { authority: {} } }), async () => revoked(),
  fn => { tick = fn; return 1; }, () => {}, async () => ['one.json'], async () => ({ summary: 'late' }), path,
  () => new Promise(r => exit = r), () => ({}), () => '/tmp', () => ({}), async () => false, () => false, async () => {}];
 const run = new Function(...names, body.replaceAll('import.meta.url', JSON.stringify(import.meta.url)) + '\nreturn runDispatchWithRetry;')(...values);
 const pending = run('/tmp', { dispatcher: 'stub', progressHeartbeatMs: 0, checkpointPollMs: 1 }, 'q', { id: 't' }, 'active', 'run', 100, {
  env: { LOOP_CHECKPOINTS_DIR: '/tmp/checkpoints' },
  leaseHeld: async () => { if (++leaseCalls === 3) { reachedLease(); await leaseBarrier; } return true; },
  progress: { emit: (...args) => events.push(args) }
 }).then(() => { settled = true; });
 while (!exit) await new Promise(r => setImmediate(r));
 tick();
 await leaseReached;
 exit({ exitCode: 0 });
 await revokedBarrier;
 await new Promise(r => setImmediate(r));
 assert.equal(settled, false, 'cleanup must drain the suspended poll');
 resumeLease();
 await pending;
 assert.equal(events.filter(e => e[1] === 'checkpoint_update').length, 0);
});
