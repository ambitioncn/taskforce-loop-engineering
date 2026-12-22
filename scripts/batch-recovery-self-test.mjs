// Start the task with a previous CLI to exercise an in-flight upgrade.
// Optional PREVIOUS_LOOP_ROOT points to a v0.16.37 checkout for the first tick.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import * as core from '../lib/core.mjs';

const first = process.env.PREVIOUS_LOOP_ROOT
  ? await import(pathToFileURL(path.resolve(process.env.PREVIOUS_LOOP_ROOT, 'lib/core.mjs')))
  : core;

async function worker(mode) {
  const e = process.env;
  const schema = JSON.parse(await readFile(e.LOOP_DEV_PLAN_FILE, 'utf8')).checkpoint_schema;
  const id = schema.checkpoint_id;
  if (id === 'cp1') await writeFile('prior-run', e.LOOP_RUN_ID);
  if (id === 'cp3' && mode.endsWith('silent')) {
    console.log('stop_unchanged');
    return;
  }
  const file = id + '.txt';
  await writeFile(file, 'observed ' + id);
  const cp = {
    version: 1,
    checkpoint_id: id,
    task_id: e.LOOP_TASK_ID,
    loop_run_id: e.LOOP_RUN_ID,
    sequence: Number(id.slice(2)),
    created_at: new Date().toISOString(),
    milestone_id: schema.milestone_id,
    revises_checkpoint_id: schema.revises_checkpoint_id,
    status: id === 'cp1' ? 'in_progress' : 'ready_for_acceptance',
    summary: 'checked ' + id,
    verification: ['read ' + file + ': ' + (await readFile(file, 'utf8'))],
    files_changed: [file],
    blockers: [],
    risks: [],
    next_action: id === 'cp1' ? 'inspect next local file' : 'none'
  };
  const gate = (action) => [
    { action, required_authority: 'owner approval', authorization_state: 'missing', needed_when: 'now' }
  ];
  let name = id;
  if (id === 'cp2') {
    if (mode.includes('foreign')) cp.task_id = 'different-task';
    if (mode.includes('stale')) cp.loop_run_id = await readFile('prior-run', 'utf8');
    if (mode.includes('wrongfile')) name = cp.checkpoint_id = 'cp9';
    if (mode.includes('wrongid') || mode.includes('repeat')) cp.checkpoint_id = 'cp9';
    if (mode.includes('futureid')) cp.checkpoint_id = 'cp3';
    if (mode.includes('absent')) delete cp.checkpoint_id;
    if (mode.includes('gate')) cp.deferred_gates = gate('inspect next local file');
  }
  if (id === 'cp3' && mode.includes('repeat')) {
    cp.checkpoint_id = 'cp9';
    cp.deferred_gates = gate('inspect a different source');
  }
  if (id === 'cp3' && mode.endsWith('second-request')) {
    cp.status = 'needs_human_input';
    cp.blockers = ['Owner to confirm a different action'];
    cp.next_action = 'Wait for owner';
  }
  await writeFile(path.join(e.LOOP_CHECKPOINTS_DIR, name + '.json'), JSON.stringify(cp));
  if (id === 'cp2' && mode.includes('nonzero')) process.exitCode = 1;
}

async function fixture(t, mode) {
  const root = await mkdtemp(path.join(tmpdir(), 'batch-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = path.join(root, 'worker.mjs');
  await writeFile(
    file,
    "import path from 'node:path'; import { readFile, writeFile } from 'node:fs/promises';\nawait (" +
      worker.toString() +
      ')(' +
      JSON.stringify(mode) +
      ');'
  );
  const queue = 'q';
  const { task } = await first.enqueueTask(root, {
    queue,
    title: 'Inspect local files',
    task: 'Inspect local files and verify results.',
    sourceChannel: 'feishu',
    sourceTarget: 'chat:fixture',
    sourceAccount: 'main'
  });
  const tick = async (api = core) =>
    (
      await api.queueSchedulerTick(root, {
        queue,
        dispatcher: "node '" + file + "'",
        forceDue: true,
        retry: { maxAttempts: 1 },
        checkpointPollMs: 0,
        progressHeartbeatMs: 0
      })
    ).run;
  const judge = async () =>
    JSON.parse(await readFile(path.join(root, 'runtime/loops/q/tasks', task.id, 'final_judgement.json'), 'utf8'));
  const notify = async () =>
    (await core.notifyHumanInputRequests(root, { queue, notifyCommand: 'true' })).results;
  const reply = async (gateId) =>
    (await core.resolveHumanInput(root, { queue, gateId, input: 'authorized' })).outcome;
  const requeue = () => core.queueRequeue(root, queue, task.id);
  assert.equal((await tick(first)).status, 'project_in_progress');
  const second = await tick();
  return { tick, judge, notify, reply, requeue, second };
}

for (const mode of [
  'nonzero-wrongfile-silent',
  'nonzero-stale-silent',
  'wrongfile-silent',
  'nonzero-wrongfile-fresh',
  'wrongfile-fresh'
]) {
  test('batch recovery: ' + mode, async (t) => {
    const f = await fixture(t, mode);
    assert.equal(f.second.status, mode.includes('nonzero') ? 'failed' : 'runtime_blocked');
    const failure = await f.judge();
    assert.equal(failure.dispatch_status, f.second.status);
    assert.equal(failure.checkpoint_protocol_error.expected_file, 'checkpoints/cp2.json');
    assert.deepEqual(failure.coverage.effective_review_ids, []);
    await f.requeue();
    const third = await f.tick();
    const j = await f.judge();
    if (mode.endsWith('silent')) {
      assert.equal(third.status, 'runtime_blocked');
      assert.equal(j.checkpoint_protocol_error.expected_file, 'checkpoints/cp3.json');
      assert.deepEqual(j.coverage.effective_review_ids, []);
    } else {
      assert.equal(third.status, 'completed');
      assert.deepEqual(j.coverage.effective_review_ids, ['cp3']);
    }
  });
}

for (const mode of ['foreign-gate', 'stale-gate'])
  test('batch recovery: ' + mode, async (t) => {
    const f = await fixture(t, mode);
    const j = await f.judge();
    const notices = await f.notify();
    assert.equal(f.second.status, 'runtime_blocked');
    assert.equal(j.checkpoint_protocol_error.category, 'invalid_assigned_checkpoint');
    assert.equal(j.coverage.deferred_gates, 0);
    assert.equal(j.pending_authorizations, undefined);
    assert.equal(
      notices.filter((n) => n.outcome === 'sent').length,
      0,
      'must not send an authorization for another task or an explicitly different run'
    );
  });

for (const mode of [
  'futureid-gate-second-request',
  'wrongid-gate-second-request',
  'absent-gate-silent',
  'repeat-gate',
  'wrongid-gate-silent',
  'wrongfile-gate-fresh',
  'absent-gate-fresh'
])
  test('batch recovery: ' + mode, async (t) => {
    const f = await fixture(t, mode);
    assert.equal(f.second.status, 'needs_human_input');
    const [pending] = (await f.judge()).pending_authorizations;
    const [ask] = await f.notify();
    assert.equal(ask.checkpointId, pending.checkpointId);
    assert.equal(pending.source.file, mode.includes('wrongfile') ? 'cp9.json' : 'cp2.json');
    assert.equal(ask.outcome, 'sent');
    assert.equal((await f.notify())[0].outcome, 'already_notified');
    assert.equal(await f.reply(ask.gateId), 'resolved_and_requeued');
    const third = await f.tick();
    const j = await f.judge();
    const notices = await f.notify();
    if (mode.endsWith('silent')) {
      assert.equal(third.status, 'runtime_blocked');
      assert.equal(j.coverage.deferred_gates, 0);
      assert.deepEqual(notices, []);
      assert.equal(j.checkpoint_protocol_error.expected_file, 'checkpoints/cp3.json');
    } else if (mode === 'repeat-gate' || mode.endsWith('second-request')) {
      assert.ok(['needs_human_input', 'blocked'].includes(third.status));
      if (mode.endsWith('second-request')) assert.equal(j.checkpoint_protocol_error, undefined);
      assert.equal(notices[0]?.outcome, 'sent', 'a distinct request must have an actionable gate');
      assert.notEqual(notices[0].gateId, ask.gateId);
      assert.equal(await f.reply(ask.gateId), 'already_resolved');
      assert.equal(await f.reply(notices[0].gateId), 'resolved_and_requeued');
    } else {
      assert.equal(third.status, 'completed');
      assert.deepEqual(j.coverage.effective_review_ids, ['cp3']);
    }
  });
