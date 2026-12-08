import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkpointTransaction, publishCheckpointFile, readPublishedCheckpoint } from '../lib/checkpoint-transaction.mjs';
test('committed progress requires exact admission; receipt supports missing body identity', async () => {
 const dir = await mkdtemp(path.join(os.tmpdir(), 'progress-attribution-'));
 try {
  const authority = { generation: 7, attempt: 2, checkpointId: 'run-attempt-2' };
  const state = await checkpointTransaction(dir, null, () => ({ authority }));
  const file = path.join(dir, 'checkpoint.json');
  await publishCheckpointFile(file, { ...authority, revision: state.revision }, { generation: 7, attempt: 2, checkpoint_id: authority.checkpointId });
  await readPublishedCheckpoint(file, authority);
  for (const patch of [{generation: 8}, {attempt: 3}, {checkpointId: 'other'}])
   await assert.rejects(readPublishedCheckpoint(file, {...authority, ...patch}), /Stale checkpoint publication/);
  // Receipt identity is authoritative even for producers omitting body fields.
  const snapshot = JSON.parse(await readFile(path.join(dir, '.checkpoint-state')));
  assert.deepEqual(snapshot.value.publications['checkpoint.json'].authority, authority);
 } finally { await rm(dir, {recursive: true, force: true}); }
});
test('poll checks lease after awaited publication read and before emit', async () => {
 const source = await readFile(new URL('../lib/core.mjs', import.meta.url), 'utf8');
 const poll = source.slice(source.indexOf('const checkpointTimer ='), source.indexOf('    let result;', source.indexOf('const checkpointTimer =')));
 assert.match(poll, /readPublishedCheckpoint\([^\n]+checkpointAuthority\?\.value.authority/);
 assert.match(poll, /if \(!await leaseHeld\(\) \|\| !attemptActive\) break;\s+knownCheckpoints.add\(checkpointFile\);\s+runContext.progress\?\.emit/);
});
