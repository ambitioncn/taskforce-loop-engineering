import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { allocateCheckpointAuthority, revokeCheckpointAuthority, checkpointSnapshot, publishCheckpointFile } from '../lib/checkpoint-transaction.mjs';

for (const revokeMode of ['ok', 'transient', 'persistent', 'delayed'])
for (const stage of ['list', 'lease', 'emit']) test(`poll ${stage} / ${revokeMode} rejection is immediately observed and fails closed at cleanup`, async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'poll-fence-'));
  try {
  let admitted;
  const source = await readFile(new URL('../lib/core.mjs', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('async function runDispatchWithRetry('), source.indexOf('\nfunction worktreeEnabled'));
  let tick, exit, polls = 0, revoked = 0, cleared = 0, leaseCalls = 0;
  const failure = new Error(stage);
  const fenceFailure = new Error('fence unavailable');
  let releaseFence;
  const names = ['MAX_TIMER_MS','allocateCheckpointAuthority','revokeCheckpointAuthority','setInterval','clearInterval','listJson','readPublishedCheckpoint','path','runCommand','buildQueueEnv','taskRuntimeDirFor'];
  const run = new Function(...names, body.replaceAll('import.meta.url', JSON.stringify(import.meta.url)) + '\nreturn runDispatchWithRetry;')(
    2147483647, async (_dir, authority) => (admitted = await allocateCheckpointAuthority(dir, authority)),
    async () => {
      revoked++;
      if (revokeMode === 'persistent' || (revokeMode === 'transient' && revoked === 1)) throw fenceFailure;
      if (revokeMode === 'delayed') await new Promise(r => { releaseFence = r; });
      await revokeCheckpointAuthority(dir, admitted.value.authority);
    }, fn => { tick = fn; return 1; }, () => { cleared++; },
    async () => { polls++; if (stage === 'list') throw failure; return ['one.json']; },
    async () => ({ summary: 'checkpoint' }), path, () => new Promise(r => { exit = r; }), () => ({}), () => '/tmp'
  );
  const pending = run('/tmp', { dispatcher: 'stub', progressHeartbeatMs: 0, checkpointPollMs: 1 }, 'q', { id: 't' }, 'active', 'run', 100, {
    env: { LOOP_CHECKPOINTS_DIR: '/tmp/checkpoints' },
    leaseHeld: async () => { if (++leaseCalls === 3 && stage === 'lease') throw failure; return true; },
    progress: { emit: (_category, event) => { if (event === 'checkpoint_update' && stage === 'emit') throw failure; } }
  });
  const rejected = assert.rejects(pending, error => revokeMode === 'persistent'
    ? error instanceof AggregateError && error.errors.includes(failure) && error.errors.includes(fenceFailure)
    : error === failure);
  while (!exit) await new Promise(r => setImmediate(r));
  tick();
  // Advance beyond Node's unhandled-rejection turn while worker stays pending.
  await new Promise(r => setImmediate(r));
  await new Promise(r => setImmediate(r));
  tick();
  assert.equal(polls, 1, 'failure disables further polling');
  assert.equal(revoked, 1, 'authority revoked while worker remains pending');
  exit({ exitCode: 0 });
  if (revokeMode === 'delayed') {
    await new Promise(r => setImmediate(r));
    assert.equal(revoked, 1, 'cleanup joins in-flight fence');
    releaseFence();
  }
  await rejected;
  assert.equal(revoked, ['transient', 'persistent'].includes(revokeMode) ? 2 : 1);
  assert.equal(cleared, 1);
  if (revokeMode !== 'persistent') {
    const fenced = await checkpointSnapshot(dir);
    assert.equal(fenced.value.authority, null);
    const authority = admitted.value.authority;
    const checkpoint = { checkpoint_id: authority.checkpointId, generation: authority.generation, attempt: authority.attempt };
    for (const revision of [admitted.revision, fenced.revision]) {
      await assert.rejects(publishCheckpointFile(path.join(dir, 'late.json'), { ...authority, revision }, checkpoint), /Stale checkpoint/);
    }
    assert.deepEqual(await checkpointSnapshot(dir), fenced, 'late publication cannot alter durable fence');
  }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
