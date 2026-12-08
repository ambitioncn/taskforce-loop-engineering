import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { admitCheckpointAuthority, publishCheckpointFile } from '../lib/checkpoint-transaction.mjs';
import { checkpointClockErrors, checkCheckpointClocks, checkpointClockInstructions } from '../lib/checkpoint-clocks.mjs';
import { contextWorkerInstructions } from '../lib/context-budget.mjs';
import { dispatcherSource } from './hermes-sources.mjs';
import { selectEffectiveAcceptanceReviews } from '../lib/core.mjs';

const root = await mkdtemp(path.join(tmpdir(), "loop-clock space'$-"));
const nowMs = Date.parse('2024-06-01T12:00:00Z');
const old = { task_id: 'task', checkpoint_id: 'phase', milestone_id: 'unit', loop_run_id: 'previous',
  sequence: 7, created_at: '2024-06-01T10:10:00Z', status: 'in_progress' };
const accepted = { ...old, checkpoint_id: 'done', loop_run_id: 'intermediate', sequence: 8,
  created_at: '2024-06-01T10:06:00Z', status: 'ready_for_acceptance', revises_checkpoint_id: 'phase' };
const repair = { ...accepted, checkpoint_id: 'repair', loop_run_id: 'current', sequence: 9, created_at: '2024-06-01T11:00:00Z' };
const cli = fileURLToPath(new URL('./checkpoint-preflight.mjs', import.meta.url));
// Rebuild an isolated fixture world: committed records are immutable, so each
// scenario gets fresh admissions rather than overwriting a published file.
const fixtures = new Map();
const put = async (file, value) => {
  fixtures.set(file, value);
  await rm(root, { recursive: true, force: true });
  let revision = null;
  let generation = 0;
  for (const [name, record] of fixtures) {
    const authority = { generation: generation++, attempt: 1, checkpointId: record.checkpoint_id || 'malformed-fixture' };
    const admitted = await admitCheckpointAuthority(root, revision, authority);
    // Missing identity cannot cross the publication fence; exercise its clock
    // diagnostic directly as well as the fail-closed raw-file reader.
    if (!record.checkpoint_id) {
      assert(checkpointClockErrors(record, [], nowMs).some(error => error.includes('checkpoint_id')));
      await writeFile(path.join(root, name), JSON.stringify(record) + '\n');
      revision = admitted.revision;
    } else {
      const published = await publishCheckpointFile(path.join(root, name), { ...authority, revision: admitted.revision },
        { ...record, generation: authority.generation, attempt: authority.attempt });
      revision = published.revision;
    }
  }
};
const check = () => checkCheckpointClocks(root, 'current', { nowMs });
try {
  await put('old.json', old);
  const oldBytes = await readFile(path.join(root, 'old.json'));
  await put('new.json', { ...accepted, loop_run_id: 'current' });
  let report = await check();
  assert.equal(report.ok, false);
  assert(report.errors.some(entry => entry.errors.some(error => error.includes('disagree'))));
  const red = spawnSync(process.execPath, [cli, root, 'current'], { encoding: 'utf8' });
  assert.equal(red.status, 1);
  assert.equal(JSON.parse(red.stdout).checked, 1);

  // Historical conflicts are left untouched: the later real revision can pass.
  await put('intermediate.json', accepted);
  await put('new.json', repair);
  report = await check();
  assert.equal(report.ok, true);
  assert.deepEqual(await readFile(path.join(root, 'old.json')), oldBytes);
  const review = (checkpoint, status) => ({ checkpointId: checkpoint.checkpoint_id,
    milestoneId: checkpoint.milestone_id, taskId: checkpoint.task_id, sequence: checkpoint.sequence,
    checkpointCreatedAt: checkpoint.created_at, revisesCheckpointId: checkpoint.revises_checkpoint_id, status });
  const plan = { checkpoints: [{ id: 'unit' }] }, contract = { task_id: 'task' };
  const before = [review(old, 'revise'), review(accepted, 'accepted')];
  assert.equal(selectEffectiveAcceptanceReviews(plan, { reviews: before }, contract).length, 2);
  assert.deepEqual(selectEffectiveAcceptanceReviews(plan, { reviews: [...before, review(repair, 'accepted')] }, contract)
    .map(item => item.checkpointId), ['repair']);

  for (const patch of [{ created_at: undefined }, { created_at: 'not-a-date' },
    { created_at: '2024-06-01T11:00:00' }, { created_at: '2024-06-01T13:00:00Z' },
    { task_id: undefined }, { checkpoint_id: undefined },
    { sequence: undefined }, { sequence: -1 }, { sequence: 1.5 }, { sequence: 8 },
    { sequence: Number.MAX_SAFE_INTEGER + 1 }]) {
    await put('new.json', { ...repair, ...patch });
    assert.equal((await check()).ok, false, JSON.stringify(patch));
  }
  // Progress/handoff records get the same check, not only ready-for-acceptance.
  await put('new.json', { ...repair, status: 'in_progress', created_at: '2024-06-01T10:01:00Z' });
  assert.equal((await check()).ok, false);
  await put('new.json', repair);
  await put('same-turn.json', { ...repair, checkpoint_id: 'later', sequence: 10, created_at: repair.created_at });
  assert.equal((await check()).ok, false);
  await put('same-turn.json', { ...repair, checkpoint_id: 'later', sequence: 10, created_at: '2024-06-01T11:01:00Z' });
  assert.equal((await check()).ok, true);
  assert(checkpointClockErrors({ ...repair, checkpoint_id: 'phase' }, [old]).some(error => error.includes('duplicate checkpoint_id')));
  assert.deepEqual(checkpointClockErrors(repair, [{ ...old, task_id: 'other-task', sequence: 999 }], nowMs), []);
  assert.deepEqual(checkpointClockErrors(repair, [{ ...old, sequence: undefined, created_at: undefined }], nowMs), []);
  assert(checkpointClockErrors(repair, [{ ...old, sequence: undefined, created_at: '2024-06-01T11:30:00Z' }], nowMs).length);
  assert.equal((await checkCheckpointClocks(root, 'absent', { nowMs })).checked, 0);
  await assert.rejects(checkCheckpointClocks(root, ''), /run id/);
  await put('bad.json', []);
  assert.equal((await check()).ok, false);
  await writeFile(path.join(root, 'bad.json'), '{');
  assert.equal((await check()).ok, false);
  await rm(path.join(root, 'bad.json'));
  fixtures.delete('bad.json');

  // A missing checkpoints directory has nothing to check, and that is not progress.
  assert.deepEqual(await checkCheckpointClocks(path.join(root, 'not-created-yet'), 'current', { nowMs }), { ok: true, checked: 0, errors: [], needsHuman: [] });
  const missingCli = spawnSync(process.execPath, [cli, path.join(root, 'not-created-yet'), 'current'], { encoding: 'utf8' });
  assert.equal(missingCli.status, 0, missingCli.stderr);
  assert.equal(JSON.parse(missingCli.stdout).checked, 0);

  // A historical record dated in the future cannot be exceeded by a truthful
  // clock: report it once as needing human repair instead of failing every
  // new record, keep its bytes, and keep checking the current run's own clocks.
  const skewed = { ...old, checkpoint_id: 'skewed', loop_run_id: 'skewed-host', sequence: 3, created_at: new Date(Date.now() + 86_400_000).toISOString() };
  await put('skewed.json', skewed);
  const skewedBytes = await readFile(path.join(root, 'skewed.json'));
  report = await check();
  assert.equal(report.ok, false);
  assert.deepEqual(report.needsHuman.map(item => item.file), ['skewed.json']);
  assert.deepEqual(report.errors, [], JSON.stringify(report.errors));
  const skewedCli = spawnSync(process.execPath, [cli, root, 'current'], { encoding: 'utf8' });
  assert.equal(skewedCli.status, 3, skewedCli.stdout);
  await put('same-turn.json', { ...repair, checkpoint_id: 'later', sequence: 10, created_at: repair.created_at });
  report = await check();
  assert(report.errors.some(entry => entry.file === 'same-turn.json'), 'own-run clock errors are still reported next to needsHuman');
  await put('same-turn.json', { ...repair, checkpoint_id: 'later', sequence: 10, created_at: '2024-06-01T11:01:00Z' });
  assert.deepEqual(await readFile(path.join(root, 'skewed.json')), skewedBytes);
  await rm(path.join(root, 'skewed.json'));
  fixtures.delete('skewed.json');
  assert.equal((await check()).ok, true);

  const instructions = checkpointClockInstructions({ LOOP_CHECKPOINTS_DIR: root, LOOP_RUN_ID: 'current' });
  assert.match(instructions, /actual machine clock/);
  assert.match(instructions, /passing is not business acceptance/);
  assert.match(instructions, /needsHuman/);
  const command = instructions.split('records: ')[1].split('. This validates')[0];
  const green = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf8' });
  assert.equal(green.status, 0, green.stderr); // paths with spaces, apostrophes and $ stay literal
  assert.equal(JSON.parse(green.stdout).checked, 2);
  assert.equal(spawnSync(process.execPath, [cli], { env: {}, encoding: 'utf8' }).status, 2);
  assert.match(contextWorkerInstructions({ LOOP_CHECKPOINTS_DIR: root, LOOP_RUN_ID: 'current' }), /checkpoint-preflight\.mjs/);
  assert.match(dispatcherSource({ hermesBin: '/bin/true', language: 'en' }), /contextWorkerInstructions\(\)/);
  console.log('Checkpoint clocks: contradictory revisions, truthful recovery, immutable history, progress, future/missing/duplicate clocks, CLI exit codes and worker wiring passed.');
} finally {
  await rm(root, { recursive: true, force: true });
}
