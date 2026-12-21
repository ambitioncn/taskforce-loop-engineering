import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  enqueueTask, notifyHumanInputRequests, notifyTerminalTasks, queueRequeue,
  queueSchedulerTick, queueStatus, refreshTaskAcceptance, resolveHumanInput
} from '../lib/core.mjs';

for (const mode of ['text only', 'wrong id', 'malformed', 'fresh work', 'idle', 'blocked']) test('cp3 continuation: ' + mode, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'assigned-'));
  t.after(() => rm(root, { recursive: true, force: true }));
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
  if (mode === 'blocked') {
    assert.equal(fourth.status, 'blocked');
    assert.equal(fourth.run.finalJudgement.checkpointProtocolError, undefined);
  } else if (mode === 'idle') {
    const statuses = [fourth.status];
    while (statuses.at(-1) === 'project_in_progress' && statuses.length < 5) statuses.push((await tick()).status);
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
    await tick();
    assert.equal(await readFile(path.join(root, 'assigned'), 'utf8'), 'cp1 cp2 cp3 cp4 ');
  } else {
    assert.equal(fourth.status, 'project_in_progress');
    assert.equal((await tick()).status, 'completed');
  }
  assert.equal((await queueStatus(root, 'q')).queued, 0);
});

// cp1 starts a batch. cp2 exercises the handoff. A manual requeue or gate
// reply gets cp3, which must stand on its own even if cp9 looked complete.
async function batchFixture(t, mode) {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-batch-binding-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { readFile, writeFile, appendFile } from 'node:fs/promises';
const mode = ${JSON.stringify(mode)};
const env = process.env;
const plan = JSON.parse(await readFile(env.LOOP_DEV_PLAN_FILE, 'utf8'));
const id = plan.checkpoint_schema.checkpoint_id;
await appendFile('trace', id + ' ');
if (id === 'cp1') await writeFile('first-run', env.LOOP_RUN_ID);
if ((id === 'cp2' && mode === 'missing') ||
    (id === 'cp3' && ['resume-silent', 'wrong-id-gate'].includes(mode))) {
  console.log('stop_unchanged');
  process.exit(0);
}
const file = id + '.txt';
await writeFile(file, 'local observation ' + id);
const cp = {
  checkpoint_id: id, task_id: env.LOOP_TASK_ID, files_changed: [file], summary: 'checked ' + id,
  status: id === 'cp1' ? 'in_progress' : 'ready_for_acceptance',
  verification: ['read ' + file + ': ' + await readFile(file, 'utf8')],
  blockers: [], risks: [], next_action: id === 'cp1' ? 'inspect next local file' : 'none'
};
let name = id;
if (id === 'cp2') {
  if (mode === 'stale-run') cp.loop_run_id = await readFile('first-run', 'utf8');
  if (mode === 'current-run') cp.loop_run_id = env.LOOP_RUN_ID;
  if (mode === 'wrong-task') cp.task_id = 'other';
  if (mode === 'wrong-id' || mode === 'wrong-id-gate') cp.checkpoint_id = 'cp9';
  if (mode.startsWith('resume-') || mode === 'wrong-file-gate') name = cp.checkpoint_id = 'cp9';
  if (mode === 'wrong-milestone') cp.milestone_id = 'other';
  if (mode === 'blocked') {
    cp.status = 'blocked';
    cp.blockers = ['Owner must supply input'];
  }
  if (mode.endsWith('-gate')) cp.deferred_gates = [{
    action: 'read next local file', required_authority: 'owner approval',
    authorization_state: 'missing', needed_when: 'now'
  }];
}
await writeFile(env.LOOP_CHECKPOINTS_DIR + '/' + name + '.json', JSON.stringify(cp));`);
  const { task } = await enqueueTask(root, {
    queue: 'q', title: 'Local inspection', task: 'Inspect local files and verify results.',
    sourceChannel: 'feishu', sourceTarget: 'chat:fixture', sourceAccount: 'main'
  });
  const tick = async () => (await queueSchedulerTick(root, {
    queue: 'q', dispatcher: `node '${worker}'`, forceDue: true,
    retry: { maxAttempts: 1 }, checkpointPollMs: 0, progressHeartbeatMs: 0
  })).run;
  const read = async file => JSON.parse(await readFile(path.join(root, 'runtime/loops/q', file), 'utf8'));
  const judge = () => read(`tasks/${task.id}/final_judgement.json`);
  const trace = async () => (await readFile(path.join(root, 'trace'), 'utf8')).trim();
  assert.equal((await tick()).status, 'project_in_progress');
  const result = await tick();
  assert.equal(await trace(), 'cp1 cp2');
  return { root, task, tick, read, judge, trace, result };
}

for (const mode of ['legacy', 'current-run', 'stale-run', 'missing', 'wrong-id', 'wrong-task',
  'wrong-milestone', 'blocked', 'wrong-id-gate', 'wrong-file-gate', 'resume-silent', 'resume-fresh']) {
  test('batch assignment and recovery: ' + mode, async t => {
    const { root, task, tick, read, judge, trace, result } = await batchFixture(t, mode);
    const judgement = await judge();
    if (mode === 'legacy' || mode === 'current-run') {
      assert.equal(result.status, 'completed');
      assert.deepEqual(judgement.coverage.effective_review_ids, ['cp2']);
      return;
    }
    if (mode === 'blocked') {
      assert.equal(result.status, 'blocked');
      assert.equal(judgement.checkpoint_protocol_error, undefined);
      return;
    }

    const gate = mode.endsWith('-gate');
    assert.equal(result.status, gate ? 'needs_human_input' : 'runtime_blocked');
    assert.equal(result.exitCode, 1);
    assert.equal(judgement.checkpoint_protocol_error.expected_file, 'checkpoints/cp2.json');
    assert.deepEqual(judgement.coverage.effective_review_ids, []);
    assert.equal((await queueStatus(root, 'q')).queued, 0);
    const failed = await read('failed/' + task.id + '.json');
    assert.equal(failed.batchCheckpointRequired, true);
    assert.equal(failed.runtimeBlockedRetryAt, undefined);
    if (gate) {
      assert.equal(judgement.coverage.deferred_gates, 1);
      assert.equal(failed.waitingOnAuthorization, true);
      assert.equal(failed.pendingAuthorizations.length, 1);
      await tick();
      assert.equal(await trace(), 'cp1 cp2');
      const notice = await notifyHumanInputRequests(root, { queue: 'q', notifyCommand: 'true' });
      const reply = await resolveHumanInput(root, { queue: 'q', gateId: notice.results[0].gateId, input: 'authorized' });
      assert.equal(reply.outcome, 'resolved_and_requeued');
    } else if (mode.startsWith('resume-')) {
      await queueRequeue(root, 'q', task.id);
    } else return;

    const resumed = await tick();
    assert.equal(await trace(), 'cp1 cp2 cp3');
    const after = await judge();
    if (mode === 'resume-silent' || mode === 'wrong-id-gate') {
      assert.equal(resumed.status, 'runtime_blocked');
      assert.equal(after.coverage.deferred_gates, 0);
      assert.equal(resumed.exitCode, 1);
      assert.equal(after.checkpoint_protocol_error.expected_file, 'checkpoints/cp3.json');
      assert.deepEqual(after.coverage.effective_review_ids, []);
    } else {
      assert.equal(resumed.status, 'completed');
      assert.deepEqual(after.coverage.effective_review_ids, ['cp3']);
      assert.equal((await read('done/' + task.id + '.json')).batchCheckpointRequired, undefined);
    }
    assert.equal((await queueStatus(root, 'q')).queued, 0);
  });
}
