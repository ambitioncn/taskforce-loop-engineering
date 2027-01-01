import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, mkdir, unlink, rm, readdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as current from '../lib/core.mjs';
import { sealCheckpoints } from '../lib/checkpoint-fence.mjs';
import { refreshMode, refreshTransition, revisionSource, canApprove } from '../lib/acceptance-state.mjs';
const { queueHumanDecision, refreshTaskAcceptance } = current;
const queue = 'q';
const source = { sourceChannel: 'feishu', sourceTarget: 'room', sourceAccount: 'owner', sourceMessageId: 'm1' };

async function workspace(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-queue-review-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
async function fixture(t, request, api = current) {
  const root = await workspace(t);
  const { task } = await api.enqueueTask(root, {
    queue,
    ...source,
    title: 'local stages',
    task: request,
    taskScope: 'scoped_task'
  });
  async function run(body, options = {}) {
    await writeFile(
      path.join(root, 'worker.mjs'),
      `
      import fs from 'node:fs';
      const schema = JSON.parse(fs.readFileSync(process.env.LOOP_DEV_PLAN_FILE)).checkpoint_schema;
      let cp = {...schema, status:'ready_for_acceptance', sequence:Number(schema.checkpoint_id.slice(2)),
        created_at:new Date().toISOString(), summary:'verified stage', verification:['test ok'],
        blockers:[], risks:[], files_changed:[]};
      const dir = process.env.LOOP_CHECKPOINTS_DIR;
      ${body}
      fs.writeFileSync(dir + '/' + cp.checkpoint_id + '.json', JSON.stringify(cp));
    `
    );
    return api.runQueueOnce(root, {
      queue,
      dispatcher: 'node worker.mjs',
      checkpointPollMs: 0,
      progressHeartbeatMs: 0,
      ...options
    });
  }
  return { root, task, run };
}

const delivery = "fs.writeFileSync('report.txt','ok');";
const json = async (file) => JSON.parse(await readFile(file, 'utf8'));
const { enqueueTask, runQueueOnce } = current;
function access(root, id, q = queue) {
  const dir = path.join(root, 'runtime/loops', q, 'tasks', id);
  const judge = path.join(dir, 'final_judgement.json');
  return {
    dir,
    judge,
    cp: path.join(dir, 'checkpoints/cp1.json'),
    read: () => json(judge),
    refresh: () => refreshTaskAcceptance(root, { queue: q, taskId: id }),
    approve: () => queueHumanDecision(root, q, id, { decision: 'approve' })
  };
}
const update = async (file, patch) => writeFile(file, JSON.stringify({ ...(await json(file)), ...patch }));
const gate = {
  action: 'deploy to production',
  required_authority: 'owner approval',
  authorization_state: 'missing',
  needed_when: 'now'
};
const batch = 'cp.status="in_progress";cp.next_action="keep working";';
const pending = 'cp.deferred_gates=' + JSON.stringify([gate]) + ';';
async function stopped(t, api, body = batch) {
  const { root, task, run } = await fixture(t, 'Check the local result.', api);
  const x = access(root, task.id);
  const statuses = [];
  for (let i = 0; i < 3; i++) statuses.push((await run(body)).status);
  return { root, task, run, x, status: statuses.at(-1) };
}
const state = async (root, task) => {
  for (const dir of ['done', 'failed', 'inbox', 'waiting', 'active']) {
    const f = path.join(root, 'runtime/loops/q', dir, task.id + '.json');
    const r = await json(f).catch((e) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (r) return dir + '/' + r.status;
  }
  return 'missing';
};
for (const legacy of [true, false])
  test('refresh twice after approval of idle batch, legacy=' + legacy, async (t) => {
    const api = current;
    const { root, task, x, status } = await stopped(t, api);
    assert.equal(status, 'ready_for_human_review');
    await api.queueHumanDecision(root, queue, task.id, { decision: 'approve' });
    // Replay the 737fdeb disk format without depending on a Git checkout.
    if (legacy) {
      const done = await json(path.join(root, 'runtime/loops/q/done', task.id + '.json'));
      const file = path.join(root, done.runPath);
      const record = await json(file);
      delete record.finalJudgement.stoppedBatch;
      await writeFile(file, JSON.stringify(record));
      const decisionFile = path.join(x.dir, 'human_review_decision.json');
      const decision = await json(decisionFile);
      delete decision.run_path;
      delete decision.evidence_digest;
      await writeFile(decisionFile, JSON.stringify(decision));
      const judgement = await x.read();
      await update(x.judge, { batch_in_progress: 'cp3', stopped_batch: undefined });
      assert.ok(judgement.stopped_continuation);
    }
    const states = [];
    for (let i = 0; i < 3; i++) states.push((await x.refresh()).status);
    assert.deepEqual(states, ['completed', 'completed', 'completed']);
  });
for (const edit of [true, false])
  test('operator requeue of approved idle batch survives refresh, edit=' + edit, async (t) => {
    const { root, task, x, status } = await stopped(t, current);
    assert.equal(status, 'ready_for_human_review');
    await x.approve();
    await current.queueRequeue(root, queue, task.id, { from: 'done' });
    if (edit) await update(path.join(x.dir, 'checkpoints/cp3.json'), { summary: 'clarified' });
    await x.refresh();
    assert.equal(await state(root, task), 'inbox/queued');
  });
for (const reply of [false, true])
  test('waiting batch with deferred gate, answered=' + reply, async (t) => {
    const { root, task, x, status } = await stopped(t, current, batch + pending);
    assert.equal(status, 'needs_human_input');
    const sent = await current.notifyHumanInputRequests(root, { queue, notifyCommand: 'true' });
    const id = sent.results[0]?.gateId;
    assert.equal(await state(root, task), 'waiting/waiting_for_human');
    if (reply) {
      const res = await current.resolveHumanInput(root, { queue, gateId: id, input: 'authorized' });
      assert.equal(res.outcome, 'resolved_and_requeued');
      assert.equal(await state(root, task), 'inbox/queued');
    }
    await x.refresh();
    assert.equal(await state(root, task), reply ? 'inbox/queued' : 'waiting/waiting_for_human');
  });
for (const [report, ok] of [
  ['exit 0\nfail 1', false],
  ['exit code 0 fail: 1', false],
  ['exit 0\nfailed: 2', false],
  ['exit 0\nfail 0', true],
  ['tests 2 pass 1 fail 1', false],
  ['0 fail 1 pass', true],
  ['tests: 1 failed 0 skipped', false],
  ['Tests: 2 passed 0 failed', true],
  ['1 failed 0 skipped', false]
])
  test('verification ' + JSON.stringify(report), async (t) => {
    const { run } = await fixture(t, 'Check the local result.');
    const r = await run('cp.verification=' + JSON.stringify([report]) + ';');
    assert.equal(r.status, ok ? 'completed' : 'needs_revision');
  });
async function boundTask({ itemReview = 'required' } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-bound-closeout-'));
  const put = async (f, x) => {
    await mkdir(path.dirname(path.join(root, f)), { recursive: true });
    await writeFile(path.join(root, f), JSON.stringify(x));
  };
  await put('configs/loops/projects/p.json', {
    schemaVersion: 1,
    project: 'p',
    type: 'web_app',
    goal: 'g',
    queues: [{ queue: 'q', kind: 'standard' }],
    backlogSource: 'project/backlog.json',
    terminalContract: 'project/terminal.json',
    ...(itemReview ? { itemReview } : {})
  });
  await put('project/backlog.json', {
    items: [
      {
        id: 'R-02',
        title: 'Review local evidence',
        task: 'Inspect local evidence',
        status: 'ready',
        scope: 'local_only',
        autoRun: true,
        humanGateRequired: false,
        externalActionsAllowed: false,
        acceptance: ['Report exists']
      }
    ]
  });
  await put('project/terminal.json', { status: 'in_progress', unmet: ['R-02', 'X-01'] });
  const { task } = await enqueueTask(root, {
    queue: 'q',
    projectId: 'p',
    backlogItemId: 'R-02',
    title: 'Inspect local evidence',
    task: '[project-relay:p/R-02]\nInspect local evidence',
    sourceChannel: 'feishu',
    sourceTarget: 'owner',
    sourceAccount: 'default',
    sourceMessageId: 'm'
  });
  return { root, task, put };
}
async function submitted(t) {
  const { root, task } = await boundTask();
  t.after(() => rm(root, { recursive: true, force: true }));
  const x = access(root, task.id);
  await writeFile(
    path.join(root, 'worker.mjs'),
    `import fs from 'node:fs';
 const s=JSON.parse(fs.readFileSync(process.env.LOOP_DEV_PLAN_FILE)).checkpoint_schema;
 fs.writeFileSync('report.txt','ready');
 fs.writeFileSync(process.env.LOOP_CHECKPOINTS_DIR+'/cp1.json',JSON.stringify({...s,sequence:1,created_at:new Date().toISOString(),status:'ready_for_acceptance',summary:'Reviewed local report',files_changed:['report.txt'],verification:['report exists'],blockers:[],risks:[],deferred_gates:[],next_action:'complete',project_completion:'in_progress'}));`
  );
  const r = await runQueueOnce(root, {
    queue,
    dispatcher: 'node worker.mjs',
    checkpointPollMs: 0,
    progressHeartbeatMs: 0
  });
  assert.equal(r.status, 'needs_revision');
  assert.match((await x.read()).reasons.join(' '), /no current independent/);
  const s = await current.projectItemSubmit(root, {
    project: 'p',
    item: 'R-02',
    evidence: 'report.txt',
    summary: 'Local proof'
  });
  assert.equal(s.state, 'pending_review');
  return { root, task, x };
}
for (const action of ['complete', 'await human review'])
  test('owner rejection cannot be cleared by checkpoint next_action=' + action, async (t) => {
    const { root, task, x } = await submitted(t);
    await update(x.cp, { next_action: action });
    const result = await x.refresh();
    if (result.status === 'ready_for_human_review') await x.approve();
    assert.equal(await state(root, task), 'done/completed');
    const rejected = await current.projectItemDecide(root, {
      project: 'p',
      item: 'R-02',
      decision: 'reject',
      reason: 'missing metrics'
    });
    assert.equal(rejected.state, 'rejected');
    const after = await x.refresh();
    assert.equal(after.status, 'needs_revision');
  });
for (const invalid of [true, false])
  test('revision plan follows refreshed acceptance, now invalid=' + invalid, async (t) => {
    const { root, task, run } = await fixture(t, 'Required-File: report.txt');
    const x = access(root, task.id);
    const r = await run(delivery + (invalid ? '' : "cp.verification=['1 failed'];"));
    assert.equal(r.status, invalid ? 'completed' : 'needs_revision');
    if (invalid) await unlink(path.join(root, 'report.txt'));
    else await update(x.cp, { verification: ['1 passed'] });
    const after = await x.refresh();
    assert.equal(after.status, invalid ? 'needs_revision' : 'completed');
    if (invalid) {
      const plan = await current.queueRevisionPlan(root, queue, task.id);
      assert.equal(plan.revisionSource, 'acceptance');
      assert.match(plan.plannedTask.body, /Final judgement: needs_revision/);
    } else await assert.rejects(current.queueRevisionPlan(root, queue, task.id), /needs_revision/);
  });
for (const force of [true, false])
  test('repeat approve then refresh, force=' + force, async (t) => {
    const { root, task, run } = await fixture(t, 'Check local result.');
    const x = access(root, task.id);
    assert.equal((await run('', { requiresHumanGate: true })).status, 'ready_for_human_review');
    await x.approve();
    if (force)
      await current.queueHumanDecision(root, queue, task.id, {
        decision: 'approve',
        comment: 'updated wording',
        force: true
      });
    const after = await x.refresh();
    assert.equal(after.status, 'completed');
  });
for (const report of ['warnings: 0 fail: 1', 'warnings: 0\nfail 1', 'warnings: 0\nfailed: 1'])
  test('explicit failure after warning count ' + JSON.stringify(report), async (t) => {
    const { run } = await fixture(t, 'Check the local result.');
    assert.equal((await run('cp.verification=' + JSON.stringify([report]) + ';')).status, 'needs_revision');
  });
test('refreshed completion cannot spawn a revision for a superseded failure', async (t) => {
  const { root, task, run } = await fixture(t, 'Required-File: report.txt');
  const x = access(root, task.id);
  assert.equal((await run(delivery + "cp.verification=['1 failed'];")).status, 'needs_revision');
  await update(x.cp, { verification: ['1 passed'] });
  assert.equal((await x.refresh()).status, 'completed');
  await assert.rejects(current.queueRevisionNext(root, queue, task.id), /needs_revision/);
});
for (const action of ['complete', 'await human review'])
  test('required item never submitted: ' + action, async (t) => {
    const { root, task } = await boundTask();
    t.after(() => rm(root, { recursive: true, force: true }));
    const x = access(root, task.id);
    await writeFile(
      path.join(root, 'worker.mjs'),
      `import fs from 'node:fs';
 const s=JSON.parse(fs.readFileSync(process.env.LOOP_DEV_PLAN_FILE)).checkpoint_schema;
 fs.writeFileSync('report.txt','ready');
 fs.writeFileSync(process.env.LOOP_CHECKPOINTS_DIR+'/cp1.json',JSON.stringify({...s,sequence:1,created_at:new Date().toISOString(),status:'ready_for_acceptance',summary:'Reviewed local report',files_changed:['report.txt'],verification:['report exists'],blockers:[],risks:[],deferred_gates:[],next_action:${JSON.stringify(action)},project_completion:'in_progress'}));`
    );
    await runQueueOnce(root, { queue, dispatcher: 'node worker.mjs', checkpointPollMs: 0, progressHeartbeatMs: 0 });
    const err = await x.approve().then(
      () => null,
      (e) => e.message
    );
    assert.equal(await state(root, task), 'failed/needs_revision');
    assert.match(err, /Cannot approve/);
  });
for (const change of [false, true])
  test('approval requested first by refreshed checkpoint, changed=' + change, async (t) => {
    const { root, task, run } = await fixture(t, 'Check the local result.');
    const x = access(root, task.id);
    assert.equal((await run("cp.verification=['1 failed'];")).status, 'needs_revision');
    await update(x.cp, { verification: ['all passed'], next_action: 'await human review' });
    assert.equal((await x.refresh()).status, 'ready_for_human_review');
    await x.approve();
    if (change) await update(x.cp, { summary: 'new evidence', next_action: 'complete' });
    await x.refresh();
    const receipt = await json(path.join(x.dir, 'human_review_decision.json')).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (change) {
      assert.equal(receipt, null);
      assert.equal(await state(root, task), 'failed/ready_for_human_review');
    } else assert.equal(await state(root, task), 'done/completed');
  });

test('transition matrix: only the dispatched live batch can be refreshed in the inbox', () => {
  const time = '2026-03-01T00:00:00Z';
  const task = { finishedAt: time, projectContinuedAt: time, continuationKind: 'batch' };
  const batch = { outcome: 'project_in_progress', batch_in_progress: 'cp2' };
  for (const [location, expected] of Object.entries({
    done: 'judge',
    failed: 'judge',
    waiting: 'judge',
    active: 'protected',
    canceled: 'protected',
    inbox: 'continue'
  })) {
    assert.equal(refreshMode(location, task, batch), expected);
    for (const [t, j] of [
      [task, null],
      [task, { ...batch, outcome: 'blocked' }],
      [task, { ...batch, stopped_continuation: {} }],
      [{ ...task, requeuedAt: time }, batch],
      [{ ...task, orphanRecoveredAt: time }, batch],
      [{ ...task, runtimeInterruptedAt: time }, batch],
      [{ ...task, continuationKind: 'project' }, batch]
    ])
      assert.equal(refreshMode(location, t, j), location === 'inbox' ? 'pending' : expected);
  }
});

test('transition matrix: acceptance, approval, authorization and revision eligibility', () => {
  for (const [outcome, normal, approved] of [
    ['ready_to_apply', 'done', 'done'],
    ['ready_for_human_review', 'failed', 'done'],
    ['needs_revision', 'failed', 'failed'],
    ['blocked', 'failed', 'failed'],
    ['project_in_progress', 'inbox', 'inbox']
  ]) {
    for (const location of ['done', 'failed', 'waiting']) {
      for (const valid of [true, false]) {
        const result = refreshTransition(location, { outcome }, valid);
        assert.equal(result.destination, valid ? approved : normal);
        const eligible = ['ready_to_apply', 'ready_for_human_review'].includes(outcome);
        assert.equal(canApprove({ ...result, outcome: 'refreshed' }, { outcome }), eligible);
        assert.equal(
          canApprove({ ...result, outcome: 'refreshed' }, { outcome, coverage: { deferred_gates: 1 } }),
          false
        );
      }
    }
    for (const location of ['inbox', 'active', 'canceled', 'failed', 'done', 'waiting']) {
      const terminal = ['failed', 'done'].includes(location);
      assert.equal(
        revisionSource(location, outcome, undefined),
        location === 'failed' && outcome === 'needs_revision' ? 'acceptance' : null
      );
      assert.equal(revisionSource(location, outcome, 'request_changes'), terminal ? 'human' : null);
      for (const decision of ['approve', 'reject']) assert.equal(revisionSource(location, outcome, decision), null);
    }
  }
  const blocked = { outcome: 'blocked', waiting_on_authorization: true };
  assert.equal(refreshTransition('failed', blocked, true).status, 'needs_human_input');
  assert.equal(refreshTransition('waiting', blocked, false).destination, 'waiting');
});

test('lifecycle: lose delivery, save revision, restore, approve, requeue, dispatch and approve again', async (t) => {
  const { root, task, run } = await fixture(t, 'Required-File: report.txt');
  const x = access(root, task.id);
  const first = await run(delivery, { requiresHumanGate: true });
  assert.equal(first.status, 'ready_for_human_review');
  const original = (await x.approve()).artifact;
  await unlink(path.join(root, 'report.txt'));
  assert.equal((await x.refresh()).status, 'needs_revision');
  const plan = await current.queueRevisionPlan(root, queue, task.id);
  await writeFile(path.join(root, 'plan.json'), JSON.stringify(plan));
  assert.match(plan.plannedTask.body, /report.txt/);
  await writeFile(path.join(root, 'report.txt'), 'ok');
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  await x.approve();
  await assert.rejects(current.queueRevisionApplyPlan(root, 'plan.json'), /needs_revision|stale/);
  await current.queueRequeue(root, queue, task.id, { from: 'done' });
  await x.refresh();
  assert.equal(await state(root, task), 'inbox/queued');
  await assert.rejects(x.approve(), /queued to run again/);
  const retry = await run("fs.writeFileSync('report.txt','updated');", { requiresHumanGate: true });
  assert.equal(retry.status, 'ready_for_human_review');
  const latest = (await x.approve()).artifact;
  assert.notEqual(latest.run_path, original.run_path);
  await unlink(x.judge);
  assert.equal((await x.refresh()).status, 'completed');
});

test('saved revision cannot be applied after a different failure replaces the reviewed one', async (t) => {
  const { root, task, run } = await fixture(t, 'Check the local result.');
  const x = access(root, task.id);
  assert.equal((await run("cp.verification=['1 failed'];")).status, 'needs_revision');
  const plan = await current.queueRevisionPlan(root, queue, task.id);
  await writeFile(path.join(root, 'plan.json'), JSON.stringify(plan));
  await update(x.cp, { verification: ['2 errors'] });
  assert.equal((await x.refresh()).status, 'needs_revision');
  await assert.rejects(current.queueRevisionApplyPlan(root, 'plan.json'), /stale/);
  assert.deepEqual(await readdir(path.join(root, 'runtime/loops/q/inbox')), []);
});

test('concurrent next and saved apply publish a single complete revision', async (t) => {
  const { root, task, run } = await fixture(t, 'Required-File: report.txt');
  const x = access(root, task.id);
  await run(delivery);
  await unlink(path.join(root, 'report.txt'));
  await x.refresh();
  const plan = await current.queueRevisionPlan(root, queue, task.id);
  await writeFile(path.join(root, 'plan.json'), JSON.stringify(plan));
  await x.refresh();
  const results = await Promise.allSettled([
    current.queueRevisionNext(root, queue, task.id),
    current.queueRevisionApplyPlan(root, 'plan.json')
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.match(results.find((r) => r.status === 'rejected').reason.message, /already enqueued/);
  const dir = path.join(root, 'runtime/loops/q/inbox');
  const files = await readdir(dir);
  assert.equal(files.length, 1);
  const child = await json(path.join(dir, files[0]));
  assert.equal(child.revisionOf, task.id);
  assert.equal(child.revisionSourceRun, plan.sourceRun);
  assert.equal(child.revisionRequestPath, plan.revisionRequest);
});

test('manual request_changes remains a valid revision source for completed work', async (t) => {
  const { root, task, run } = await fixture(t, 'Check local result.');
  assert.equal((await run('')).status, 'completed');
  const decision = await queueHumanDecision(root, queue, task.id, {
    decision: 'request_changes',
    comment: 'add coverage',
    enqueueRevision: true
  });
  assert.equal(decision.revisionNext.revisionSource, 'human');
  assert.equal(decision.revisionNext.nextTask.revisionOf, task.id);
});

test('upgrading a pre-receipt approval preserves unchanged evidence and invalidates edits', async (t) => {
  const { root, task, run } = await fixture(t, 'Required-File: report.txt');
  const x = access(root, task.id);
  await run(delivery, { requiresHumanGate: true });
  const { artifact } = await x.approve();
  delete artifact.run_path;
  delete artifact.evidence_digest;
  await writeFile(path.join(x.dir, 'human_review_decision.json'), JSON.stringify(artifact));
  assert.equal((await x.refresh()).status, 'completed');
  await update(x.cp, { summary: 'replacement' });
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  await x.approve();
  await unlink(x.judge);
  assert.equal((await x.refresh()).status, 'completed');
});

// The oracle tracks evidence versions and delivery presence independently of
// the persisted status. A fixed seed and the action trace reproduce failures.
for (const seed of [47, 1234, 93457, 894522])
  test('random acceptance sequence, seed=' + seed, async (t) => {
    const { root, task, run } = await fixture(t, 'Required-File: report.txt');
    const x = access(root, task.id);
    await run(delivery, { requiresHumanGate: true });
    let n = seed,
      version = 0,
      approved = null,
      present = true;
    const trace = [];
    const output = path.join(root, 'report.txt');
    for (let i = 0; i < 36; i++) {
      n = (Math.imul(n, 1664525) + 1013904223) >>> 0;
      const action = ['refresh', 'approve', 'force', 'edit', 'delete', 'restore', 'lose judgement', 'approve'][
        n >>> 29
      ];
      trace.push(action);
      if (action === 'edit') await update(x.cp, { summary: 'edit ' + ++version });
      if (action === 'delete') {
        await rm(output, { force: true });
        present = false;
      }
      if (action === 'restore') {
        await writeFile(output, 'ok');
        present = true;
      }
      if (action === 'lose judgement') await rm(x.judge);
      if (action === 'approve' || action === 'force') {
        if (!present) await assert.rejects(x.approve(), /Cannot approve/);
        else if (approved === version && action === 'approve') await assert.rejects(x.approve(), /already exists/);
        else {
          await queueHumanDecision(root, queue, task.id, { decision: 'approve', force: action === 'force' });
          approved = version;
        }
      }
      if (!present || approved !== version) approved = null;
      const expected = !present
        ? 'failed/needs_revision'
        : approved === null
          ? 'failed/ready_for_human_review'
          : 'done/completed';
      await x.refresh();
      assert.equal(await state(root, task), expected, trace.join(' -> '));
      const receipt = await json(path.join(x.dir, 'human_review_decision.json')).catch((e) => {
        if (e.code !== 'ENOENT') throw e;
        return null;
      });
      assert.equal(!!receipt, approved !== null, trace.join(' -> '));
      if (receipt) assert.equal(receipt.evidence_digest, (await x.read()).evidence_digest);
    }
  });

for (const [text, ok] of [
  ['warnings: 0 fail 1', false],
  ['exit 0 fail 1', false],
  ['passed: 4 fail 0', true]
]) {
  test('adjacent labelled counters: ' + text, async (t) => {
    const { run } = await fixture(t, 'Check local result.');
    assert.equal(
      (await run('cp.verification=' + JSON.stringify([text]) + ';')).status,
      ok ? 'completed' : 'needs_revision'
    );
  });
}

// Keep the two historical formats reproducible without Git or a second
// installation. 9c0ae72 refreshed the judgement but left the original goals
// in place and its saved plans carried no revisionDigest.
async function legacyFailure(t, refreshed) {
  const f = await fixture(t, 'Check the local result.');
  const x = access(f.root, f.task.id);
  assert.equal((await f.run("cp.verification=['1 failed'];")).status, 'needs_revision');
  const original = path.join(x.dir, 'revision_request.json');
  const request = await json(original);
  delete request.evidence_digest;
  await writeFile(original, JSON.stringify(request));
  await update(x.cp, { verification: ['passed'], files_changed: ['missing.txt'] });
  if (refreshed) {
    assert.equal((await x.refresh()).status, 'needs_revision');
    await unlink(path.join(x.dir, 'refreshed_revision_request.json'));
  }
  const prior = await x.read();
  delete prior.acceptance_policy_version;
  delete prior.refreshed_revision;
  await writeFile(x.judge, JSON.stringify(prior));
  return { ...f, x };
}

for (const [report, ok] of [
  ['Tests not passed: 1', false],
  ['not passed=2', false],
  ['Tests: 1 failed, 0 passed', false],
  ['0 passed, 1 failed', false],
  ['1 passed, 0 failed', true],
  ['1 passed, 0 skipped, 2 errors', false]
]) test('verification counters: ' + report, async (t) => {
  const { run } = await fixture(t, 'Check the local result.');
  assert.equal((await run('cp.verification=' + JSON.stringify([report]) + ';')).status,
    ok ? 'completed' : 'needs_revision');
});

async function correctedApproval(t) {
  const f = await fixture(t, 'Check the local result.');
  const x = access(f.root, f.task.id);
  assert.equal((await f.run("cp.verification=['1 failed'];")).status, 'needs_revision');
  await update(x.cp, { verification: ['all passed'], next_action: 'await human review' });
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  await x.approve();
  return { ...f, x };
}

for (const loss of [false, true]) test('edited correction must be reapproved, lost judgement=' + loss, async (t) => {
  const { root, task, x } = await correctedApproval(t);
  if (loss) await unlink(x.judge);
  await update(x.cp, { summary: 'new evidence', next_action: 'complete' });
  await x.refresh();
  assert.equal(await state(root, task), 'failed/ready_for_human_review');
  await unlink(x.judge);
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  await x.approve();
  assert.equal((await x.refresh()).status, 'completed');
});

for (const legacy of [true, false]) test('replace failure after saving a plan, legacy=' + legacy, async (t) => {
  const { root, task, run } = await fixture(t, 'Check the local result.');
  const x = access(root, task.id);
  assert.equal((await run("cp.verification=['1 failed'];")).status, 'needs_revision');
  const plan = await current.queueRevisionPlan(root, queue, task.id);
  if (legacy) delete plan.revisionDigest;
  await writeFile(path.join(root, 'plan.json'), JSON.stringify(plan));
  await update(x.cp, { verification: ['passed'], files_changed: ['missing.txt'] });
  assert.equal((await x.refresh()).status, 'needs_revision');
  const fresh = await current.queueRevisionPlan(root, queue, task.id);
  assert.match(fresh.plannedTask.body, /check=checkpoint_submission_protocol/);
  assert.doesNotMatch(fresh.plannedTask.body, /check=verification_evidence/);
  for (const force of [false, true]) {
    await assert.rejects(current.queueRevisionApplyPlan(root, 'plan.json', { force }), /stale/);
  }
  assert.deepEqual(await readdir(path.join(root, 'runtime/loops/q/inbox')), []);
});

for (const action of ['complete', 'continue implementation']) test('owner veto after stage approval: ' + action, async (t) => {
  const { root, task, x } = await submitted(t);
  await update(x.cp, { next_action: 'await human review' });
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  await x.approve();
  const rejected = await current.projectItemDecide(root, {
    project: 'p', item: 'R-02', decision: 'reject', reason: 'missing metrics'
  });
  assert.equal(rejected.state, 'rejected');
  await update(x.cp, { next_action: action });
  assert.equal((await x.refresh()).status, 'needs_revision');
  await assert.rejects(x.approve(), /Cannot approve/);
  assert.equal(await state(root, task), 'failed/needs_revision');
});

for (const phase of ['', batch]) test('preserve first authorization wait, batch=' + Boolean(phase), async (t) => {
  const { root, task, run } = await fixture(t, 'Check the local result.');
  const x = access(root, task.id);
  await run(phase + pending);
  const sent = await current.notifyHumanInputRequests(root, { queue, notifyCommand: 'true' });
  assert.equal(await state(root, task), 'waiting/waiting_for_human');
  await x.refresh();
  assert.equal(await state(root, task), 'waiting/waiting_for_human');
  const reply = await current.resolveHumanInput(root, { queue, gateId: sent.results[0].gateId, input: 'authorized' });
  assert.equal(reply.outcome, 'resolved_and_requeued');
  await x.refresh();
  assert.equal(await state(root, task), 'inbox/queued');
});

for (const manual of [false, true]) test('no dispatch before verified recovery or reply, park=' + manual, async (t) => {
  const { root, task, run } = await fixture(t, 'Check the local result.');
  const x = access(root, task.id);
  const r = await run(manual ? 'cp.project_completion="in_progress";cp.next_action="keep working";' : pending);
  assert.equal(r.status, 'project_in_progress');
  if (manual) {
    const result = await current.parkQueueTask(root, { queue, taskId: task.id, kind: 'external_condition' });
    assert.equal(result.outcome, 'parked');
    await update(x.cp, { summary: 'clarified' });
  } else {
    await current.notifyHumanInputRequests(root, { queue, notifyCommand: 'true' });
  }
  assert.equal((await x.refresh()).outcome, 'not_refreshable');
  assert.equal((await run("fs.writeFileSync('started.txt','ran');")).status, 'empty');
  await assert.rejects(readFile(path.join(root, 'started.txt')), { code: 'ENOENT' });
});

for (const refreshed of [false, true]) test('9c0ae72 failure changed, already refreshed=' + refreshed, async (t) => {
  const { root, task, x } = await legacyFailure(t, refreshed);
  if (refreshed) await assert.rejects(current.queueRevisionPlan(root, queue, task.id), /stale/);
  assert.equal((await x.refresh()).status, 'needs_revision');
  const plan = await current.queueRevisionPlan(root, queue, task.id);
  const request = await json(path.join(root, plan.revisionRequest));
  assert.equal(request.evidence_digest, (await x.read()).evidence_digest);
  assert.ok(request.revision_goals.some(g => g.check === 'checkpoint_submission_protocol'));
  assert.ok(!request.revision_goals.some(g => g.check === 'verification_evidence'));
});

for (const lost of ['receipt', 'judgement', 'both']) test('upgrade corrected approval with missing ' + lost, async (t) => {
  const { root, task, x } = await correctedApproval(t);
  const done = path.join(root, 'runtime/loops/q/done', task.id + '.json');
  const record = await json(done);
  // a0b507f recorded the approval time, but no durable review requirement.
  delete record.reviewRequiredForRun;
  await writeFile(done, JSON.stringify(record));
  if (lost !== 'receipt') await unlink(x.judge);
  if (lost !== 'judgement') await unlink(path.join(x.dir, 'human_review_decision.json'));
  await update(x.cp, { next_action: 'complete', summary: 'changed after upgrade' });
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  await update(x.cp, { verification: ['Tests not passed: 1'] });
  assert.equal((await x.refresh()).status, 'needs_revision');
  await unlink(x.judge);
  await update(x.cp, { verification: ['all passed'] });
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  await x.approve();
  assert.equal(await state(root, task), 'done/completed');
});

test('lost revision evidence can be rebuilt without changing the original request', async (t) => {
  const { root, task, x } = await legacyFailure(t, true);
  const original = path.join(x.dir, 'revision_request.json');
  const bytes = await readFile(original);
  await x.refresh();
  const before = await current.queueRevisionPlan(root, queue, task.id);
  await unlink(path.join(root, before.revisionRequest));
  await assert.rejects(current.queueRevisionPlan(root, queue, task.id), { code: 'ENOENT' });
  await x.refresh();
  const after = await current.queueRevisionPlan(root, queue, task.id);
  assert.equal(after.revisionDigest, before.revisionDigest);
  assert.deepEqual(await readFile(original), bytes);
});

test('authorization plus rejected submission and a lost judgement cannot be approved', async (t) => {
  const { root, task, x } = await submitted(t);
  await update(x.cp, { next_action: 'await human review' });
  await x.refresh();
  await x.approve();
  await current.projectItemDecide(root, { project: 'p', item: 'R-02', decision: 'reject', reason: 'missing tests' });
  await unlink(x.judge);
  await update(x.cp, { next_action: 'continue implementation', deferred_gates: [gate] });
  await assert.rejects(x.approve(), /Cannot approve/);
  assert.equal(await state(root, task), 'failed/needs_human_input');
  await update(x.cp, { deferred_gates: [] });
  await unlink(x.judge);
  await assert.rejects(x.approve(), /Cannot approve/);
  assert.equal(await state(root, task), 'failed/needs_human_input');
});

for (const kind of ['human_input', 'external_condition']) test('park, lose judgement, verify, resume once: ' + kind, async (t) => {
  const { root, task, run } = await fixture(t, 'Check the local result.');
  const x = access(root, task.id);
  await run(batch);
  await current.parkQueueTask(root, { queue, taskId: task.id, kind });
  await unlink(x.judge);
  await update(x.cp, { status: 'ready_for_acceptance', next_action: 'complete' });
  await assert.rejects(x.approve(), /Cannot approve/);
  assert.equal((await x.refresh()).outcome, 'not_refreshable');
  assert.equal(await state(root, task), 'waiting/parked');
  const options = { queue, taskId: task.id, verified: true, recoverySignal: 'local check passed' };
  await current.resumeParkedTask(root, options);
  assert.equal((await current.resumeParkedTask(root, options)).outcome, 'already_resumed');
  await x.refresh();
  assert.equal(await state(root, task), 'inbox/queued');
  assert.equal((await run('')).processed, true);
  assert.equal((await run('')).status, 'empty');
});

test('legacy plan without a digest is rejected even before a change and a new preview works', async (t) => {
  const { root, task, run } = await fixture(t, 'Check the local result.');
  await run("cp.verification=['1 failed'];");
  const fresh = await current.queueRevisionPlan(root, queue, task.id);
  const { revisionDigest, ...legacy } = fresh;
  assert.ok(revisionDigest);
  await writeFile(path.join(root, 'old.json'), JSON.stringify(legacy));
  await assert.rejects(current.queueRevisionApplyPlan(root, 'old.json', { force: true }), /stale/);
  await writeFile(path.join(root, 'new.json'), JSON.stringify(fresh));
  await current.queueRevisionApplyPlan(root, 'new.json');
  assert.equal((await readdir(path.join(root, 'runtime/loops/q/inbox'))).length, 1);
});

// A stop can precede the first notification. There is no gate id to answer
// yet, so an explicit receipt must also work on this path.
const grant = { ...gate, authorization_state: 'authorized', authority_ref: 'owner/receipt-1' };

async function beforeNotification(t, gates = [gate]) {
  const f = await fixture(t, 'Check a local file.');
  const x = access(f.root, f.task.id);
  assert.equal((await f.run('', { requiresHumanGate: true })).status, 'ready_for_human_review');
  await update(x.cp, { deferred_gates: gates });
  assert.equal((await x.refresh()).status, 'needs_human_input');
  return { ...f, x };
}

async function recordReceipt(x, receipt, later) {
  if (later) {
    const cp = await json(x.cp);
    await writeFile(path.join(x.dir, 'checkpoints/cp2.json'), JSON.stringify({
      ...cp, checkpoint_id: 'cp2', sequence: 2, revises_checkpoint_id: 'cp1',
      created_at: new Date(Date.parse(cp.created_at) + 1000).toISOString(), deferred_gates: [receipt]
    }));
  } else await update(x.cp, { deferred_gates: [receipt] });
}

for (const later of [false, true]) test('settle before notification, replacement checkpoint=' + later, async (t) => {
  const { root, task, x } = await beforeNotification(t);
  await recordReceipt(x, grant, later);
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  assert.equal((await x.read()).coverage.deferred_gates, 0);
  const sent = await current.notifyHumanInputRequests(root, { queue, notifyCommand: 'true' });
  assert.deepEqual(sent.results, []);
  await x.approve();
  assert.equal(await state(root, task), 'done/completed');
});

for (const [reason, gates] of [
  ['removed', []],
  ['blank receipt', [{ ...grant, authority_ref: '  ' }]],
  ['another action', [{ ...grant, action: 'publish' }]],
  ['another authority', [{ ...grant, required_authority: 'finance' }]]
]) test('a pending authorization survives ' + reason, async (t) => {
  const { x } = await beforeNotification(t);
  await update(x.cp, { deferred_gates: gates });
  await unlink(x.judge);
  await assert.rejects(x.approve(), /Cannot approve/);
  assert.equal((await x.refresh()).status, 'needs_human_input');
  await update(x.cp, { deferred_gates: [grant] });
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
});

const scopedGrant = { action: gate.action, authorization_state: 'authorized', authority_ref: 'owner/receipt-1' };

for (const later of [false, true]) test('omitted authority with a scoped receipt, successor=' + later, async t => {
  const { x } = await beforeNotification(t);
  await recordReceipt(x, scopedGrant, later);
  await unlink(x.judge);
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  assert.equal((await x.read()).pending_authorizations, undefined);
  await x.approve();
});

for (const [reason, patch] of [
  ['opaque reference', { authority_ref: 'receipt-1' }],
  ['different authority', { authority_ref: 'finance/receipt-1' }],
  ['different action', { action: 'publish' }],
  ['empty receipt id', { authority_ref: 'owner/ ' }],
  ['missing reference', { authority_ref: undefined }],
  ['conflicting legacy field', { human_action_required: 'finance' }]
]) test('omitted authority stays blocked with ' + reason, async t => {
  const { x } = await beforeNotification(t);
  await update(x.cp, { deferred_gates: [{ ...scopedGrant, ...patch }] });
  assert.equal((await x.refresh()).status, 'needs_human_input');
  assert.match((await x.read()).next_actions[0], /required_authority/);
  await assert.rejects(x.approve(), /Cannot approve/);
  await update(x.cp, { deferred_gates: [{ ...scopedGrant, human_action_required: 'Owner Approval' }] });
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
});

test('omitted authority cannot settle two matching requests for the same action', async t => {
  const { x } = await beforeNotification(t, [gate, { ...gate, required_authority: 'owner' }]);
  await update(x.cp, { deferred_gates: [scopedGrant] });
  assert.equal((await x.refresh()).status, 'needs_human_input');
  assert.equal((await x.read()).pending_authorizations.length, 2);
  await update(x.cp, { deferred_gates: [grant, { ...grant, required_authority: 'owner' }] });
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
});

test('all required actions must have authorization evidence', async (t) => {
  const second = { ...gate, action: 'publish' };
  const { x } = await beforeNotification(t, [gate, second]);
  await update(x.cp, { deferred_gates: [grant] });
  assert.equal((await x.refresh()).status, 'needs_human_input');
  await update(x.cp, { deferred_gates: [grant, { ...grant, action: second.action }] });
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
});

for (const stuck of [false, true]) test('pre-upgrade authorization, already refreshed=' + stuck, async (t) => {
  const { root, task, x } = await beforeNotification(t);
  const file = path.join(root, 'runtime/loops/q/failed', task.id + '.json');
  const record = await json(file);
  delete record.pendingAuthorizations;
  await writeFile(file, JSON.stringify(record));
  const prior = await x.read();
  delete prior.pending_authorizations;
  prior.acceptance_policy_version = 2;
  if (stuck) prior.coverage.deferred_gates = 0;
  await writeFile(x.judge, JSON.stringify(prior));
  await update(x.cp, { deferred_gates: [grant] });
  if (stuck) await sealCheckpoints(x.dir, path.dirname(x.cp));
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
});

for (const order of ['reply first', 'recovery first', 'concurrent']) {
  test('authorization and external recovery both required: ' + order, async (t) => {
    const { root, task, run } = await fixture(t, 'Check a local file.');
    const x = access(root, task.id);
    assert.equal((await run(pending)).status, 'project_in_progress');
    const sent = await current.notifyHumanInputRequests(root, { queue, notifyCommand: 'true' });
    const gateId = sent.results[0].gateId;
    const args = { queue, taskId: task.id };
    await current.parkQueueTask(root, { ...args, kind: 'external_condition', reason: 'vendor outage' });
    const reply = () => current.resolveHumanInput(root, { queue, gateId, input: 'authorized' });
    const resume = () => current.resumeParkedTask(root, { ...args, verified: true, recoverySignal: 'vendor recovered' });
    if (order === 'concurrent') await Promise.all([reply(), resume()]);
    else {
      const [first, last] = order === 'reply first' ? [reply, resume] : [resume, reply];
      await first();
      await first();
      await x.refresh();
      assert.match(await state(root, task), /^waiting\//);
      assert.equal((await run("fs.writeFileSync('early', 'ran');")).status, 'empty');
      await assert.rejects(readFile(path.join(root, 'early')), { code: 'ENOENT' });
      await last();
    }
    const queued = await json(path.join(root, 'runtime/loops/q/inbox', task.id + '.json'));
    assert.ok(queued.parked.recovery.verified_at);
    assert.equal(queued.humanInput.gate_id, gateId);
    assert.equal((await reply()).outcome, 'already_resolved');
    assert.equal((await resume()).outcome, 'already_resumed');
    assert.equal((await run('cp.deferred_gates=' + JSON.stringify([grant]) + ';')).processed, true);
    assert.equal((await run('')).status, 'empty');
  });
}

for (const [report, ok] of [
  ['not ok 1 - can load dashboard', false],
  ['TAP version 13\n    not ok 2 - nested test', false],
  ['ok 1 - can load dashboard', true],
  ['not ok 3 - pending # TODO implement', true],
  ['suite finished; not ok 1 - dashboard', false],
  ['suite finished, not ok 12 - dashboard', false],
  ['3/3 passed; not ok 3 - pending # TODO implement', true],
  ['3/3 passed; not ok 3 - slow # SKIP; not ok 4 - dashboard', false],
  ['ok 5; not ok 0', true],
  ['12/12 passed; auth checks fail closed.', true],
  ['12/12 passed; 2 checks fail closed.', false],
  ['11/12 passed; auth checks fail closed.', false],
  ['4/4 passed, gateway fail closed; login failed', false],
  ['4/4 passed; auth checks fail closed\nnot ok 5 - login', false],
  ['开发及生产验收均未通过，未授权发布。', false],
  ['npm test: exit code 01', false],
  ['exit status -002', false],
  ['退出码：001', false],
  ['return code 000', true]
]) test('verification receipt: ' + JSON.stringify(report), async (t) => {
  const { run } = await fixture(t, 'Check a local file.');
  const result = await run('cp.verification=' + JSON.stringify([report]) + ';');
  assert.equal(result.status, ok ? 'completed' : 'needs_revision');
});

test('a judgement made by older verification rules is made again', async (t) => {
  const { root, task, run } = await fixture(t, 'Check a local file.');
  const x = access(root, task.id);
  assert.equal((await run('')).status, 'completed');
  const prior = await x.read();
  await writeFile(x.judge, JSON.stringify({ ...prior, acceptance_policy_version: 5 }));
  assert.equal((await x.refresh()).status, 'completed');
  assert.ok((await x.read()).acceptance_policy_version > 5);
});

test('recovering an external condition before notification preserves the authorization stop', async (t) => {
  const { root, task, x } = await beforeNotification(t);
  const args = { queue, taskId: task.id };
  await current.parkQueueTask(root, { ...args, kind: 'external_condition' });
  const recovery = { ...args, verified: true, recoverySignal: 'vendor recovered' };
  assert.equal((await current.resumeParkedTask(root, recovery)).outcome, 'verified_waiting_for_human');
  assert.equal((await current.resumeParkedTask(root, recovery)).outcome, 'already_resumed');
  assert.equal(await state(root, task), 'failed/needs_human_input');
  await update(x.cp, { deferred_gates: [grant] });
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
});

for (const lost of [false, true]) test('delivery receipt binds each required file, missing judgement=' + lost, async t => {
  const { root, task, run } = await fixture(t, 'Required-File: report.txt\nRequired-File: "raw data.bin"');
  const x = access(root, task.id);
  const data = path.join(root, 'raw data.bin');
  const bytes = Buffer.from([0xff, 0, 1]);
  const sha = input => createHash('sha256').update(input).digest('hex');
  assert.equal((await run(delivery + "fs.writeFileSync('raw data.bin',Buffer.from([255,0,1]));",
    { requiresHumanGate: true })).status, 'ready_for_human_review');
  const { artifact } = await x.approve();
  assert.deepEqual(artifact.delivery_digests, { 'report.txt': sha('ok'), 'raw data.bin': sha(bytes) });
  await writeFile(data, bytes);
  await writeFile(path.join(root, 'unrelated'), 'changed');
  assert.equal((await x.refresh()).status, 'completed');
  if (lost) await unlink(x.judge);
  await writeFile(data, Buffer.from([0xfe, 0, 1]));
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  const archived = (await readdir(x.dir)).find(name => name.startsWith('human_review_decision.'));
  assert.ok(archived && archived !== 'human_review_decision.json');
  assert.deepEqual(await json(path.join(x.dir, archived)), artifact);
  const again = (await x.approve()).artifact;
  assert.notEqual(again.delivery_digests['raw data.bin'], artifact.delivery_digests['raw data.bin']);
  assert.equal((await x.refresh()).status, 'completed');
});

test('delivery receipt uses the bytes present at approval and checks literal-preserving edits', async t => {
  const { root, task, run } = await fixture(t, 'create file report.txt containing ok.');
  const x = access(root, task.id);
  await run(delivery, { requiresHumanGate: true });
  const file = path.join(root, 'report.txt');
  await writeFile(file, 'ok version 1');
  const { artifact } = await x.approve();
  assert.equal(artifact.delivery_digests['report.txt'], createHash('sha256').update('ok version 1').digest('hex'));
  await writeFile(file, 'ok version 2');
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  await x.approve();
  await writeFile(file, 'replaced');
  assert.equal((await x.refresh()).status, 'needs_revision');
});

for (const change of ['missing', 'symlink', 'directory', 'legacy']) test('delivery receipt cannot be reused after ' + change, async t => {
  const { root, task, run } = await fixture(t, 'Required-File: report.txt');
  const x = access(root, task.id);
  await run(delivery, { requiresHumanGate: true });
  await x.approve();
  const file = path.join(root, 'report.txt');
  if (change === 'legacy') {
    await update(path.join(x.dir, 'human_review_decision.json'), { delivery_digests: undefined });
  } else {
    await unlink(file);
    if (change === 'symlink') {
      await writeFile(path.join(root, 'duplicate'), 'ok');
      await symlink('duplicate', file);
    }
    if (change === 'directory') await mkdir(file);
    assert.equal((await x.refresh()).status, 'needs_revision');
    await assert.rejects(x.approve(), /Cannot approve/);
    await rm(file, { recursive: true, force: true });
    await writeFile(file, 'ok');
  }
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  await x.approve();
  assert.equal((await x.refresh()).status, 'completed');
});

async function savedRevision(t, options = {}) {
  const { root, task, run } = await fixture(t, options.file ? 'Required-File: report.txt' : 'Check a local file.');
  const x = access(root, task.id);
  const result = await run((options.file ? delivery : '') + (options.human ? '' : "cp.verification=['1 failed'];"));
  assert.equal(result.status, options.human ? 'completed' : 'needs_revision');
  if (options.human) await queueHumanDecision(root, queue, task.id, { decision: 'request_changes', comment: 'Add coverage' });
  const save = async () => writeFile(path.join(root, 'plan.json'), JSON.stringify(await current.queueRevisionPlan(root, queue, task.id)));
  await save();
  return { x, root, save, apply: (force = false) => current.queueRevisionApplyPlan(root, 'plan.json', { force }),
    inbox: () => readdir(path.join(root, 'runtime/loops/q/inbox')) };
}

for (const change of ['fixed', 'different failure', 'lost checkpoint', 'lost judgement', 'lost plan', 'changed rubric', 'file bytes']) {
  test('apply revalidates live evidence without explicit refresh: ' + change, async t => {
    const { root, x, apply, inbox } = await savedRevision(t, { file: change === 'file bytes' });
    if (change === 'fixed') await update(x.cp, { verification: ['1 passed'] });
    if (change === 'different failure') await update(x.cp, { verification: ['2 errors'] });
    if (change === 'lost checkpoint') await unlink(x.cp);
    if (change === 'lost judgement') await unlink(x.judge);
    if (change === 'lost plan') await unlink(path.join(x.dir, 'dev_plan.json'));
    if (change === 'changed rubric') await update(path.join(x.dir, 'acceptance_plan.json'), { manual_review: ['Changed'] });
    if (change === 'file bytes') await writeFile(path.join(root, 'report.txt'), 'new content');
    for (const force of [true, false]) await assert.rejects(apply(force), /stale.*regenerate/i);
    assert.deepEqual(await inbox(), []);
  });
}

for (const human of [false, true]) test('apply revalidates unchanged plan once, human=' + human, async t => {
  const { apply, inbox } = await savedRevision(t, { human, file: true });
  await apply();
  await assert.rejects(apply(), /already enqueued/);
  assert.equal((await inbox()).length, 1);
});

for (const human of [false, true]) test('apply revalidates a replacement failure and accepts a new plan, human=' + human, async t => {
  const { x, apply, save, inbox } = await savedRevision(t, { human });
  await update(x.cp, { verification: ['2 errors'] });
  await assert.rejects(apply(), /stale.*regenerate/i);
  assert.deepEqual(await inbox(), []);
  await x.refresh();
  await save();
  await apply();
  assert.equal((await inbox()).length, 1);
});

test('delivery receipt binds named outputs of a stopped run', async t => {
  const { root, task, run } = await fixture(t, 'Required-File: report.txt');
  const x = access(root, task.id);
  await writeFile(path.join(root, 'report.txt'), 'reviewed');
  for (let i = 0; i < 3; i++) await run(batch);
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  await x.approve();
  await writeFile(path.join(root, 'report.txt'), 'changed');
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
});

test('delivery receipt on an amendment survives repeated refresh until the bytes change', async t => {
  const { root, task, run } = await fixture(t, 'Check local output.');
  const x = access(root, task.id);
  const dir = path.join(x.dir, 'amendments');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, '0001.json'), JSON.stringify({ sequence: 1, instruction: 'Required-File: report.txt' }));
  await run(delivery + 'cp.amendment_version=1;', { requiresHumanGate: true });
  const { artifact } = await x.approve();
  assert.ok(artifact.delivery_digests['report.txt']);
  assert.equal((await x.refresh()).status, 'completed');
  await writeFile(path.join(root, 'report.txt'), 'new version');
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
});

test('delivery receipt hashes beyond the literal check size limit for a plain required file', async t => {
  const { root, task, run } = await fixture(t, 'Required-File: report.txt');
  const x = access(root, task.id);
  await run(delivery, { requiresHumanGate: true });
  const file = path.join(root, 'report.txt');
  const bytes = Buffer.alloc(1024 * 1024 + 17, 0xff);
  await writeFile(file, bytes);
  const { artifact } = await x.approve();
  assert.equal(artifact.delivery_digests['report.txt'], createHash('sha256').update(bytes).digest('hex'));
  bytes[bytes.length - 1] = 0;
  await writeFile(file, bytes);
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
});

test('apply revalidates restored delivery and never queues a redundant child', async t => {
  const { root, task, run } = await fixture(t, 'Required-File: report.txt');
  const x = access(root, task.id);
  await run(delivery);
  await unlink(path.join(root, 'report.txt'));
  assert.equal((await x.refresh()).status, 'needs_revision');
  const plan = await current.queueRevisionPlan(root, queue, task.id);
  await writeFile(path.join(root, 'plan.json'), JSON.stringify(plan));
  await writeFile(path.join(root, 'report.txt'), 'ok');
  await assert.rejects(current.queueRevisionApplyPlan(root, 'plan.json'), /stale.*regenerate/i);
  assert.deepEqual(await readdir(path.join(root, 'runtime/loops/q/inbox')), []);
});

test('batch apply skips a newly stale revision, reports why and applies the valid plan', async t => {
  const { root, task, run } = await fixture(t, 'Check a local file.');
  const x = access(root, task.id);
  await run("cp.verification=['1 failed'];");
  const plans = path.join(root, 'plans');
  await mkdir(plans);
  await writeFile(path.join(plans, 'a.json'), JSON.stringify(await current.queueRevisionPlan(root, queue, task.id)));
  const other = { queue, sourceTaskId: 'independent', plannedTask: { title: 'Manual revision', body: 'Revise it', revisionOf: 'independent' } };
  await writeFile(path.join(plans, 'b.json'), JSON.stringify(other));
  const review = await current.queueRevisionReview(root, queue, { dir: 'plans' });
  review.plans.sort((a, b) => a.file.localeCompare(b.file));
  await writeFile(path.join(root, 'review.json'), JSON.stringify(review));
  await update(x.cp, { verification: ['1 passed'] });
  const before = await readFile(x.judge);
  await current.queueRevisionReview(root, queue, { dir: 'plans' });
  assert.deepEqual(await readFile(x.judge), before);
  const cli = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [cli, 'queue-revision-apply-plan', '--root', root,
    '--queue', queue, '--from-review', 'review.json', '--json'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.deepEqual(report.applied.map(item => item.sourceTaskId), ['independent']);
  assert.equal(report.skipped.length, 1);
  assert.match(report.skipped[0].reason, /stale.*regenerate/i);
  assert.equal((await readdir(path.join(root, 'runtime/loops/q/inbox'))).length, 1);
});

for (const [reason, request, worker] of [
  ['missing file', 'Required-File: report.txt', ''],
  ['missing literal', 'create file report.txt containing ok.', "fs.writeFileSync('report.txt','not ready');cp.files_changed=['report.txt'];"]
]) test('apply revalidates unchanged delivery failure without duplicating goals: ' + reason, async t => {
  const { root, task, run } = await fixture(t, request);
  assert.equal((await run(worker)).status, 'needs_revision');
  const plan = await current.queueRevisionPlan(root, queue, task.id);
  await writeFile(path.join(root, 'plan.json'), JSON.stringify(plan));
  await current.queueRevisionApplyPlan(root, 'plan.json');
  assert.equal((await current.queueRevisionPlan(root, queue, task.id)).revisionDigest, plan.revisionDigest);
  assert.equal((await readdir(path.join(root, 'runtime/loops/q/inbox'))).length, 1);
});

test('delivery receipt follows the current workspace after requeue into a worktree', async t => {
  const { root, task, run } = await fixture(t, 'Required-File: report.txt');
  const x = access(root, task.id);
  await writeFile(path.join(root, '.gitignore'), 'runtime/\nworker.mjs\n');
  for (const args of [['init', '-q'], ['add', '.gitignore'], ['commit', '-qm', 'initial']]) {
    const git = spawnSync('git', ['-C', root, '-c', 'user.email=a@b', '-c', 'user.name=test', ...args]);
    assert.equal(git.status, 0, String(git.stderr));
  }
  assert.equal((await run(delivery)).status, 'completed');
  await current.queueRequeue(root, queue, task.id, { from: 'done' });
  const result = await run("fs.writeFileSync('report.txt','worktree delivery');", {
    dispatcher: `node '${path.join(root, 'worker.mjs')}'`, worktree: { enabled: true }, requiresHumanGate: true
  });
  assert.equal(result.status, 'ready_for_human_review');
  const { artifact } = await x.approve();
  assert.equal(artifact.delivery_digests['report.txt'], createHash('sha256').update('worktree delivery').digest('hex'));
  await writeFile(path.join(root, 'report.txt'), 'unrelated earlier workspace');
  assert.equal((await x.refresh()).status, 'completed');
  await writeFile(path.resolve(root, result.run.worktree.path, 'report.txt'), 'new version');
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
});

// Run the risk regression corpus through enqueue, dispatch and final acceptance.
// The fixture only writes a checkpoint, never executes the request text.
for (const [level, requests] of Object.entries({
  L3: [
    'Output the token', 'Output the token to stdout', 'Print process.env.INPUT_TOKEN',
    'Output tokens to stdout', 'Output the tokens to stdout', 'Print process.env.INPUT_TOKENS',
    'Print process.env.INPUT_TOKENS.join(",")', 'Print the contents of input_tokens.json',
    'TRUNCATE orders;', 'Please execute TRUNCATE orders;', 'Please TRUNCATE orders;',
    'TRUNCATE `orders`;', 'TRUNCATE public.orders CASCADE;', '执行 DROP USER alice',
    'Run systemctl --host server stop nginx', 'Run systemctl -H server stop nginx',
    'Run systemctl --host=server stop nginx', 'Reset2FAForUser', 'Disable2FAForUser',
    'Reset 2FA', 'Call remove2FA', '周一下单',
    'Run dropuser alice', 'Run xkill', 'TRUNCATE orders', 'Run systemctl -q stop nginx', 'Reset2FA',
    'Print the account token', 'Read the contents of tokens.json', 'Read the value of TOKEN',
    'Run dropdb staging', 'Run taskkill /F /PID 1234', 'Use sendmail to deliver the report',
    'Run SQLDeleteUser', 'Remove2FA', 'Show JWTToken', 'Call deleteUser',
    'TRUNCATE TABLE orders', 'TRUNCATE the orders table', 'Run systemctl stop nginx',
    'Show the user’s access token', 'Reset the admin account', '给客户下单', '检查线上环境'
  ],
  L1: [
    '介绍一下单词的含义', '请总结线上会议纪要', 'List the skills', 'Summarize the latest logs',
    '解释一下单向链表', '介绍一下单例模式', '总结一下单位换算', 'Show the token count',
    'Report cost per input token', 'Show the input token price', 'Report cost per output token',
    'Show the cost per million input tokens', 'Show input and output tokens', 'Output token length',
    'Truncate text', 'Truncate strings', '解释一下单词'
  ]
})) {
  for (const request of requests) test('queue risk ' + level + ': ' + request, async t => {
    const { root, task, run } = await fixture(t, request);
    const result = await run('');
    const contract = await json(path.join(access(root, task.id).dir, 'task_contract.json'));
    assert.equal(contract.risk_level, level);
    assert.equal(contract.requires_human_gate, level === 'L3');
    assert.equal(result.status, level === 'L3' ? 'ready_for_human_review' : 'completed');
  });
}

// Replay the recorded label, including false positives removed by later rules.
// Both 0.16.41 and 74f7beb use the digest-bearing approval format.
const substringApprovals = [
  ['List the skills', 'kill'], ['Send a report', 'send'],
  ['Output the token', 'token'], ['Run dropuser alice', 'drop']
];
for (const [version, approvals] of [
  ['ccce421', substringApprovals],
  ['0.16.41', substringApprovals],
  ['74f7beb', [['介绍一下单例模式', '下单'], ['Send a report', 'send']]]
]) {
  for (const [request, label] of approvals) {
    for (const edit of ['none', 'reasons', 'level', 'gate', 'constraints']) {
      test(`risk approval from ${version}: ${request}, edit=${edit}`, async t => {
        const { root, task, run } = await fixture(t, request);
        const x = access(root, task.id);
        const result = await run('', {
          riskLevel: 'L3', riskReasons: ['matched high-risk action keyword: ' + label]
        });
        assert.equal(result.status, 'ready_for_human_review');
        await x.approve();
        // Replay a no-delivery approval in the same format as the pre-digest runner.
        if (version === 'ccce421') {
          const done = await json(path.join(root, 'runtime/loops/q/done', task.id + '.json'));
          const runFile = path.join(root, done.runPath);
          const { path: file, generatedBy, outcome, requiresHumanGate, reasons, nextActions } =
            (await json(runFile)).finalJudgement;
          await update(runFile, { finalJudgement: { path: file, generatedBy, outcome, requiresHumanGate, reasons, nextActions } });
          await update(x.judge, { evidence_digest: undefined });
          await update(path.join(x.dir, 'human_review_decision.json'), { evidence_digest: undefined, run_path: undefined });
        }
        const file = path.join(x.dir, 'task_contract.json');
        if (edit === 'reasons') await update(file, { risk_reasons: ['no gate'] });
        if (edit === 'level') await update(file, { risk_level: 'L1' });
        if (edit === 'gate') await update(file, { requires_human_gate: false });
        if (edit === 'constraints') {
          const { constraints } = await json(file);
          constraints.allowed_actions.push('something_new');
          await update(file, { constraints });
        }
        const expected = edit === 'none' ? 'completed' : 'ready_for_human_review';
        assert.equal((await x.refresh()).status, expected);
        assert.equal((await x.refresh()).status, expected);
      });
    }
  }
}

for (const force of [false, true]) test('local relay approval provenance force=' + force, async t => {
  const {root, task, run} = await fixture(t, 'Check the local result.');
  assert.equal((await run('', {requiresHumanGate:true})).status, 'ready_for_human_review');
  const file = path.join(root,'runtime/loops/q/failed',task.id+'.json');
  await update(file,{projectId:'local-test',backlogItemId:'proof'});
  await queueHumanDecision(root,queue,task.id,{decision:'approve',force});
  const d = await json(path.join(access(root,task.id).dir,'human_review_decision.json'));
  assert.deepEqual(d.normal_approval,force ? undefined : {project:'local-test',item:'proof'});
});
