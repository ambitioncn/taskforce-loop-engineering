import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkpointSnapshot, checkpointTransaction as tx } from '../lib/checkpoint-transaction.mjs';
test('concurrent CAS, ABA, and interrupted operation', async () => {
 const dir = await mkdtemp(path.join(os.tmpdir(), 'checkpoint-tx-'));
 try {
  const a = await tx(dir, null, () => 'A');
  const contenders = await Promise.allSettled([tx(dir, a.revision, () => 'B'), tx(dir, a.revision, () => 'C')]);
  assert.equal(contenders.filter(r => r.status === 'fulfilled').length, 1);
  const b = await checkpointSnapshot(dir);
  const again = await tx(dir, b.revision, () => 'A');
  assert.notEqual(a.revision, again.revision);
  await assert.rejects(tx(dir, a.revision, () => 'bad'), /Stale/);
  await assert.rejects(tx(dir, again.revision, () => { throw Error('interrupted'); }), /interrupted/);
  assert.deepEqual(await checkpointSnapshot(dir), again);
 } finally { await rm(dir, { recursive: true, force: true }); }
});

test('publication rejects future checkpoint, generation and attempt', async () => {
 const { publishCheckpoint } = await import('../lib/checkpoint-transaction.mjs');
 const dir = await mkdtemp(path.join(os.tmpdir(), 'checkpoint-fences-'));
 try {
  const authority = { generation: 0, attempt: 1, checkpointId: 'CP5' };
  const state = await tx(dir, null, () => ({ authority }));
  const expected = { ...authority, revision: state.revision };
  for (const patch of [{ checkpointId: 'CP6' }, { generation: 1 }, { attempt: 2 }]) {
   await assert.rejects(publishCheckpoint(dir, { ...expected, ...patch }, {}), /Stale/);
  }
  await assert.rejects(publishCheckpoint(dir, expected, { checkpoint_id: 'CP6', generation: 0, attempt: 1 }), /mismatch/);
  assert.deepEqual(await checkpointSnapshot(dir), state);
 } finally { await rm(dir, { recursive: true, force: true }); }
});

test('admission, typed fences and recovery from uncommitted final debris', async () => {
 const { admitCheckpointAuthority, publishCheckpointFile, readPublishedCheckpoint } = await import('../lib/checkpoint-transaction.mjs');
 const { writeFile } = await import('node:fs/promises');
 const dir = await mkdtemp(path.join(os.tmpdir(), 'checkpoint-recovery-'));
 try {
  await assert.rejects(admitCheckpointAuthority(dir, null, {}), /fences/);
  const authority = { generation: 0, attempt: 1, checkpointId: 'CP1' };
  const state = await admitCheckpointAuthority(dir, null, authority);
  const file = path.join(dir, 'CP1.json');
  await writeFile(file, 'interrupted unpublished bytes');
  await assert.rejects(publishCheckpointFile(file, { revision: state.revision }, {}), /fences/);
  const checkpoint = { checkpoint_id: 'CP1', generation: 0, attempt: 1 };
  const published = await publishCheckpointFile(file, { ...authority, revision: state.revision }, checkpoint);
  assert.deepEqual(await readPublishedCheckpoint(file), checkpoint);
  await assert.rejects(publishCheckpointFile(file, { ...authority, revision: published.revision }, checkpoint), /already published/);
 } finally { await rm(dir, { recursive: true, force: true }); }
});

test('controller admission -> worker CLI -> read; transition fences stale worker', async () => {
 const { admitCheckpointAuthority, readPublishedCheckpoint } = await import('../lib/checkpoint-transaction.mjs');
 const { writeFile } = await import('node:fs/promises');
 const { promisify } = await import('node:util');
 const exec = promisify((await import('node:child_process')).execFile);
 const dir = await mkdtemp(path.join(os.tmpdir(), 'checkpoint-cli-'));
 try {
  const authority = { generation: 0, attempt: 1, checkpointId: 'CP1' };
  const admitted = await admitCheckpointAuthority(dir, null, authority);
  const input = path.join(dir, 'input');
  const file = path.join(dir, 'CP1.json');
  const checkpoint = { checkpoint_id: 'CP1', generation: 0, attempt: 1 };
  await writeFile(input, JSON.stringify(checkpoint));
  const cli = new URL('../bin/publish-checkpoint.mjs', import.meta.url).pathname;
  const args = [cli, file, admitted.revision, '0', '1', 'CP1', input];
  const result = await exec(process.execPath, args);
  assert.deepEqual(await readPublishedCheckpoint(file), checkpoint);
  await admitCheckpointAuthority(dir, JSON.parse(result.stdout).revision, { ...authority, generation: 1, attempt: 2, checkpointId: 'CP2' });
  await assert.rejects(exec(process.execPath, args), /Stale checkpoint revision/);
 } finally { await rm(dir, { recursive: true, force: true }); }
});

test('revocation preserves generation floor and rejects stale owner', async () => {
 const { admitCheckpointAuthority, publishCheckpointFile } = await import('../lib/checkpoint-transaction.mjs');
 const dir = await mkdtemp(path.join(os.tmpdir(), 'checkpoint-revocation-'));
 try {
  const authority = { generation: 4, attempt: 2, checkpointId: 'CP4' };
  const admitted = await admitCheckpointAuthority(dir, null, authority);
  const revoked = await tx(dir, admitted.revision, current => ({ ...current, authority: null }));
  await assert.rejects(admitCheckpointAuthority(dir, revoked.revision, { ...authority, generation: 3, attempt: 99 }), /rollback/);
  await assert.rejects(admitCheckpointAuthority(dir, revoked.revision, authority), /rollback/);
  await assert.rejects(publishCheckpointFile(path.join(dir, 'stale.json'), { ...authority, revision: revoked.revision },
   { checkpoint_id: 'CP4', generation: 4, attempt: 2 }), /Stale checkpoint/);
  assert.equal((await checkpointSnapshot(dir)).revision, revoked.revision);
  await admitCheckpointAuthority(dir, revoked.revision, { ...authority, attempt: 3 });
 } finally { await rm(dir, { recursive: true, force: true }); }
});

test('generation floor cannot roll back even with a larger attempt', async () => {
 const { admitCheckpointAuthority } = await import('../lib/checkpoint-transaction.mjs');
 const dir = await mkdtemp(path.join(os.tmpdir(), 'checkpoint-generation-floor-'));
 try {
  const first = await admitCheckpointAuthority(dir, null, { generation: 8, attempt: 1, checkpointId: 'CP8' });
  await assert.rejects(admitCheckpointAuthority(dir, first.revision,
   { generation: 7, attempt: 9999, checkpointId: 'CP7' }), /rollback/);
  assert.deepEqual(await checkpointSnapshot(dir), first);
  const next = await admitCheckpointAuthority(dir, first.revision,
   { generation: 9, attempt: 1, checkpointId: 'CP9' });
  assert.equal(next.value.authority.generation, 9);
 } finally { await rm(dir, { recursive: true, force: true }); }
});
