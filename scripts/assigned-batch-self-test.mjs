import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, notifyTerminalTasks, refreshTaskAcceptance, queueSchedulerTick, queueStatus } from '../lib/core.mjs';

for (const mode of ['text only', 'wrong id', 'malformed', 'fresh work', 'idle', 'blocked']) test('cp3 continuation: ' + mode, async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'assigned-'));
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { readFile, writeFile, appendFile } from 'node:fs/promises';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
const id = plan.checkpoint_schema.checkpoint_id;
if (id === 'cp4' && ${mode === 'wrong id'}) {
  plan.checkpoint_schema.checkpoint_id = 'cp9';
  await writeFile(process.env.LOOP_DEV_PLAN_FILE, JSON.stringify(plan));
}
await appendFile('assigned', id + ' ');
if (id === 'cp4' && ${mode === 'text only'}) {
  console.log('stop_unchanged');
} else if (id === 'cp4' && ${mode === 'malformed'}) {
  await writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/cp4.json', '{');
} else {
  const blocked = id === 'cp4' && ${mode === 'blocked'};
  const idle = ${mode === 'idle'} && Number(id.slice(2)) >= 4;
  const file = idle ? 'cp3.txt' : id + '.txt';
  if (!idle) await writeFile(file, 'local result ' + id);
  const ready = (!idle && id === 'cp5') || (id === 'cp4' && ${mode === 'wrong id'});
  await writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/' + id + '.json', JSON.stringify({
    checkpoint_id: id === 'cp4' && ${mode === 'wrong id'} ? 'cp9' : id, task_id: process.env.LOOP_TASK_ID, status: blocked ? 'blocked' : ready ? 'ready_for_acceptance' : 'in_progress',
    summary: 'result ' + id, verification: ['read ' + file + ': ' + await readFile(file, 'utf8')],
    blockers: blocked ? ['Owner must grant access to the next file'] : [], risks: [], files_changed: [file], next_action: ready ? 'none' : 'inspect next local file'
  }));
}`);
  const { task } = await enqueueTask(root, { queue: 'q', title: 'Local inspection', sourceChannel: 'feishu', sourceTarget: 'chat:fixture', sourceAccount: 'main', task: 'Inspect local files and verify results.' });
  const tick = async () => (await queueSchedulerTick(root, { queue: 'q', dispatcher: `node '${worker}'`, forceDue: true, retry: { maxIdleContinuations: 2 }, checkpointPollMs: 0, progressHeartbeatMs: 0 })).run;
  for (let n = 1; n <= 3; n++) assert.equal((await tick()).status, 'project_in_progress');
  const fourth = await tick();
  assert.equal(await readFile(path.join(root, 'assigned'), 'utf8'), 'cp1 cp2 cp3 cp4 ');
  console.log(mode, root, fourth.status, fourth.exitCode);
  if (mode === 'blocked') {
    assert.equal(fourth.status, 'blocked');
    assert.equal(fourth.run.finalJudgement.checkpointProtocolError, undefined);
  } else if (mode === 'idle') {
    const statuses = [fourth.status];
    while (statuses.at(-1) === 'project_in_progress' && statuses.length < 5) statuses.push((await tick()).status);
    console.log('idle sequence', statuses);
    assert.equal(statuses.at(-1), 'ready_for_human_review');
    const stopped = JSON.parse(await readFile(path.join(root, 'runtime/loops/q/tasks', task.id, 'final_judgement.json'), 'utf8'));
    assert.doesNotMatch([...stopped.reasons, ...stopped.next_actions].join(' '), /continuing automatically|Continue the batch/);
    assert.ok(stopped.stopped_batch);
  } else if (mode !== 'fresh work') {
    assert.equal(fourth.status, 'runtime_blocked');
    assert.equal(fourth.exitCode, 1);
    assert.equal(fourth.run.dispatchAttempts.at(-1).result.exitCode, 0);
    assert.equal(fourth.run.revisionRequest, null);
    const judgement = JSON.parse(await readFile(path.join(root, 'runtime/loops/q/tasks', task.id, 'final_judgement.json'), 'utf8'));
    assert.deepEqual(judgement.coverage.effective_review_ids, []);
    assert.equal(judgement.coverage.revise, 0);
    assert.equal(judgement.checkpoint_protocol_error.expected_file, 'checkpoints/cp4.json');
    assert.match(judgement.next_actions.join(' '), /do not replay/);
    assert.ok(fourth.progress.some(event => event.status === 'checkpoint_protocol_error'));
    const notice = await notifyTerminalTasks(root, { queue: 'q', dryRun: true, language: 'zh' });
    assert.match(notice.results[0].message, /cp4.json.*不自动重试/);
    const failed = JSON.parse(await readFile(path.join(root, 'runtime/loops/q/failed', task.id + '.json'), 'utf8'));
    assert.equal(failed.runtimeBlockedRetryAt, undefined);
    assert.equal((await refreshTaskAcceptance(root, { queue: 'q', taskId: task.id })).outcome, 'execution_not_completed');
    console.log(JSON.stringify({ protocol: fourth.run.finalJudgement.checkpointProtocolError, coverage: judgement.coverage, notice: notice.results[0].message }));
    await tick();
    assert.equal(await readFile(path.join(root, 'assigned'), 'utf8'), 'cp1 cp2 cp3 cp4 ');
  } else {
    assert.equal(fourth.status, 'project_in_progress');
    assert.equal((await tick()).status, 'completed');
  }
  assert.equal((await queueStatus(root, 'q')).queued, 0);
});
