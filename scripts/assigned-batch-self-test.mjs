import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, queueSchedulerTick, queueStatus } from '../lib/core.mjs';

for (const mode of ['text only', 'fresh work']) test('cp3 continuation: ' + mode, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'assigned-'));
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { readFile, writeFile, appendFile } from 'node:fs/promises';
const id = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8')).checkpoint_schema.checkpoint_id;
await appendFile('assigned', id + ' ');
if (id === 'cp4' && ${mode === 'text only'}) {
  console.log('stop_unchanged');
} else {
  const file = id + '.txt';
  await writeFile(file, 'local result ' + id);
  const ready = id === 'cp5';
  await writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/' + id + '.json', JSON.stringify({
    checkpoint_id: id, task_id: process.env.LOOP_TASK_ID, status: ready ? 'ready_for_acceptance' : 'in_progress',
    summary: 'result ' + id, verification: ['read ' + file + ': ' + await readFile(file, 'utf8')],
    blockers: [], risks: [], files_changed: [file], next_action: ready ? 'none' : 'inspect next local file'
  }));
}`);
  const { task } = await enqueueTask(root, { queue: 'q', title: 'Local inspection', task: 'Inspect local files and verify results.' });
  const tick = async () => (await queueSchedulerTick(root, { queue: 'q', dispatcher: `node '${worker}'`, forceDue: true, checkpointPollMs: 0, progressHeartbeatMs: 0 })).run;
  for (let n = 1; n <= 3; n++) assert.equal((await tick()).status, 'project_in_progress');
  const fourth = await tick();
  assert.equal(await readFile(path.join(root, 'assigned'), 'utf8'), 'cp1 cp2 cp3 cp4 ');
  if (mode === 'text only') {
    assert.equal(fourth.status, 'needs_revision');
    const judgement = JSON.parse(await readFile(path.join(root, 'runtime/loops/q/tasks', task.id, 'final_judgement.json'), 'utf8'));
    assert.match(judgement.reasons.join(' '), /1 acceptance review.*require development revision/);
  } else {
    assert.equal(fourth.status, 'project_in_progress');
    assert.equal((await tick()).status, 'completed');
  }
  assert.equal((await queueStatus(root, 'q')).queued, 0);
});
