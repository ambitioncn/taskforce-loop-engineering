// A revision is the same work as the task it revises, so it needs a person's
// review only when that task did, or when people asked for something risky.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  enqueueTask, queueHumanDecision, queueRevisionApplyPlan, queueRevisionNext, queueRevisionPlan, runQueueOnce, taskRuntimeDirFor
} from '../lib/core.mjs';
import { queueRevisionApplyFromReview } from '../lib/cli/revisions.mjs';

const roots = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));
async function queue() {
  const root = await mkdtemp(path.join(tmpdir(), 'revision-risk-'));
  roots.push(root);
  const passes = path.join(root, 'passes');
  await writeFile(path.join(root, 'worker.mjs'), `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const schema = JSON.parse(readFileSync(process.env.LOOP_DEV_PLAN_FILE, 'utf8')).checkpoint_schema;
const ok = existsSync(${JSON.stringify(passes)});
writeFileSync('out.txt', Date.now() + '' + Math.random());
writeFileSync(path.join(process.env.LOOP_CHECKPOINTS_DIR, schema.checkpoint_id + '.json'), JSON.stringify({
  ...schema, created_at: new Date().toISOString(), status: 'ready_for_acceptance', summary: 'Described it.', files_changed: ['out.txt'],
  verification: [{ command: 'npm test', outcome: ok ? 'passed' : 'failed', exitCode: ok ? 0 : 1 }],
  blockers: [], deferred_gates: [], risks: [], next_action: 'complete'
}));`);
  const run = async (options = {}) => {
    const { run: record, status } = await runQueueOnce(root, { queue: 'q', dispatcher: 'node worker.mjs', checkpointPollMs: 0, progressHeartbeatMs: 0, ...options });
    const file = path.join(taskRuntimeDirFor(root, 'q', record.taskId), 'task_contract.json');
    const contract = JSON.parse(await readFile(file, 'utf8'));
    return { id: record.taskId, status, file, level: contract.risk_level, gate: contract.requires_human_gate, reasons: contract.risk_reasons };
  };
  // Queue a task whose first round fails its test.
  const start = async (title, extra = {}) => {
    await enqueueTask(root, { queue: 'q', title, task: `${title}.`, ...extra });
    return run();
  };
  return { root, run, start, pass: () => writeFile(passes, '') };
}
const next = (root, id, options) => queueRevisionNext(root, 'q', id, options);

test('a revision of a low-risk task completes without a person, round after round', async () => {
  const { root, run, start, pass } = await queue();
  const first = await start('Describe the export');
  assert.deepEqual([first.status, first.level, first.gate], ['needs_revision', 'L1', false]);
  await next(root, first.id, { strategy: 'Strategy change: verification_evidence will fix the implementation and record a new test.' });
  const second = await run();
  assert.deepEqual([second.status, second.level, second.gate], ['needs_revision', 'L1', false], second.reasons.join('; '));
  await next(root, second.id, { strategy: 'Strategy change: verification_evidence comes from another command.', revisionPolicy: { sameFailureThreshold: 5 } });
  await pass();
  const third = await run();
  assert.deepEqual([third.status, third.level, third.gate], ['completed', 'L1', false], third.reasons.join('; '));
});

test('a revision keeps the review its task needed, for the same reasons', async () => {
  for (const [title, level, reason] of [['Fix the export', 'L2', /keyword: fix$/], ['Deploy the export', 'L3', /keyword: deploy$/]]) {
    const { root, run, start, pass } = await queue();
    const first = await start(title);
    assert.equal(first.level, level);
    await next(root, first.id);
    await pass();
    const second = await run();
    assert.deepEqual([second.status, second.level, second.gate], ['ready_for_human_review', level, true]);
    assert.deepEqual(second.reasons.map((text) => reason.test(text)), [true], second.reasons.join('; '));
  }
});

test('what people add to a revision can raise its risk', async () => {
  const cases = {
    'a strategy with a high-risk action': { strategy: 'Strategy change: wipe the database and start over.' },
    'a rewritten task': { task: 'Describe the export, then email all customers.' },
    'a new title': { title: 'Delete the export' }
  };
  for (const [name, options] of Object.entries(cases)) {
    const { root, run, start } = await queue();
    await next(root, (await start('Describe the export')).id, options);
    const second = await run();
    assert.deepEqual([second.level, second.gate], ['L3', true], name);
  }
});

test("a reviewer's request is read like any other request", async () => {
  for (const [comment, level] of [[undefined, 'L1'], ['Mention the date format too.', 'L1'], ['Also delete the old exports.', 'L3']]) {
    const { root, run, pass } = await queue();
    await pass();
    await enqueueTask(root, { queue: 'q', title: 'Describe the export', task: 'Describe the export.' });
    const first = await run({ requiresHumanGate: true });
    assert.equal(first.status, 'ready_for_human_review');
    await queueHumanDecision(root, 'q', first.id, { decision: 'request_changes', comment });
    await next(root, first.id);
    assert.equal((await run()).level, level, comment);
  }
});

test('lowering the earlier contract, or editing the revision, does not lower the risk', async () => {
  const { root, run, start } = await queue();
  const first = await start('Deploy the export');
  const contract = JSON.parse(await readFile(first.file, 'utf8'));
  await writeFile(first.file, JSON.stringify({ ...contract, risk_level: 'L1', risk_reasons: [], requires_human_gate: false }));
  await next(root, first.id);
  assert.equal((await run()).level, 'L3');

  // The carried level holds only for the text it was assessed for.
  const other = await queue();
  const { file, nextTask } = await next(other.root, (await other.start('Describe the export')).id);
  assert.equal(nextTask.revisionRisk.level, 'L1');
  await writeFile(path.join(other.root, file), JSON.stringify({ ...nextTask, body: `${nextTask.body}\nThen wipe the database.` }));
  assert.equal((await other.run()).level, 'L3');
});

test('a saved plan carries the risk, and an edited one is assessed again', async () => {
  for (const [edit, level] of [[(body) => body, 'L1'], [(body) => `${body}\nThen wipe the database.`, 'L3']]) {
    const { root, run, start } = await queue();
    const plan = await queueRevisionPlan(root, 'q', (await start('Describe the export')).id);
    plan.plannedTask.body = edit(plan.plannedTask.body);
    await writeFile(path.join(root, 'plan.json'), JSON.stringify(plan));
    await queueRevisionApplyPlan(root, 'plan.json');
    assert.equal((await run()).level, level);
  }
});

test('risk fields edited into a saved plan have no effect', async () => {
  const edits = {
    'a lowered level': (planned) => { planned.revisionRisk.level = 'L1'; },
    'a removed level': (planned) => { delete planned.revisionRisk; },
    'a claimed assessment': (planned) => { planned.riskAssessment = 'model_assessed'; },
    'a false request path': (planned) => { planned.revisionRisk.level = 'L1'; planned.revisionRequestPath = 'notes.json'; },
    'a harmless text': (planned) => { planned.title = 'Notes'; planned.body = 'Describe it.'; }
  };
  for (const [name, edit] of Object.entries(edits)) {
    const { root, run, start } = await queue();
    const plan = await queueRevisionPlan(root, 'q', (await start('Deploy the export')).id);
    edit(plan.plannedTask);
    await writeFile(path.join(root, 'plan.json'), JSON.stringify(plan));
    await queueRevisionApplyPlan(root, 'plan.json');
    const second = await run();
    assert.deepEqual([second.level, second.gate], ['L3', true], name);
  }
  // A hand-written plan has no source task to vouch for it.
  const { root, run } = await queue();
  await writeFile(path.join(root, 'plan.json'), JSON.stringify({ queue: 'q', plannedTask: { title: 'Deploy it', body: 'Deploy it.', riskAssessment: 'model_assessed' } }));
  await queueRevisionApplyPlan(root, 'plan.json');
  const task = await run();
  assert.deepEqual([task.level, task.gate], ['L3', true]);
});

test('a saved plan for a chat task or with a strategy keeps the level it was planned with', async () => {
  for (const [title, extra, options, level] of [
    ['Fix the export', { riskAssessment: 'model_assessed' }, {}, 'model_assessed'],
    ['Describe the export', {}, { strategy: '  Strategy change: fix the implementation another way.  ' }, 'L1'],
    ['Describe the export', {}, { strategy: 'Strategy change: wipe the database.' }, 'L3']
  ]) {
    const { root, run, start } = await queue();
    const plan = await queueRevisionPlan(root, 'q', (await start(title, extra)).id, options);
    await writeFile(path.join(root, 'plan.json'), JSON.stringify(plan));
    // Applying refreshes the request, so the second time its file has moved.
    await queueRevisionApplyPlan(root, 'plan.json');
    const again = await queueRevisionApplyPlan(root, 'plan.json', { force: true });
    assert.equal((await run()).level, level, title);
    assert.equal(again.nextTask.revisionRisk?.level ?? again.nextTask.riskAssessment, level, title);
  }
});

test('tasks from chat stay model assessed, and a queue setting still decides', async () => {
  const { root, run, start } = await queue();
  const first = await start('Fix the export', { riskAssessment: 'model_assessed' });
  const { nextTask } = await next(root, first.id);
  assert.equal('revisionRisk' in nextTask, false);
  const second = await run();
  assert.deepEqual([second.level, second.gate], ['model_assessed', false]);
  const other = await queue();
  await next(other.root, (await other.start('Describe the export')).id);
  assert.equal((await other.run({ requiresHumanGate: true })).gate, true);
});

// Edits a plan that the revision limits block, or one that is fine.
const saved = async (root, id, edit, options) => {
  const plan = await queueRevisionPlan(root, 'q', id, options);
  edit(plan);
  await writeFile(path.join(root, 'plan.json'), JSON.stringify(plan));
  return plan;
};

test('the revision limits cannot be edited out of a saved plan', async () => {
  const { root, run, start } = await queue();
  await next(root, (await start('Describe the export')).id);
  const second = await run();
  const policy = { revisionPolicy: { maxRevisionRounds: 1 } };
  const allow = (plan) => { plan.canEnqueue = true; plan.revisionPolicyGuard = { allowed: true, reasons: [] }; plan.plannedTask.revisionRound = 0; };
  await saved(root, second.id, allow, policy);
  await assert.rejects(queueRevisionApplyPlan(root, 'plan.json', policy), { code: 'REVISION_PLAN_BLOCKED', message: /exceeds maxRevisionRounds 1/ });
  // The limits come from the queue's config, not from the plan.
  await mkdir(path.join(root, 'configs/loops/queues'), { recursive: true });
  const config = path.join(root, 'configs/loops/queues/q.json');
  await writeFile(config, JSON.stringify({ queue: 'q', dispatcher: 'node worker.mjs', ...policy }));
  await assert.rejects(queueRevisionApplyPlan(root, 'plan.json'), /exceeds maxRevisionRounds 1/);
  const review = { queue: 'q', plansDir: 'plans', plans: [{ file: 'plans/plan.json', recommendedAction: 'apply_ready' }] };
  await mkdir(path.join(root, 'plans'));
  await writeFile(path.join(root, 'plans/plan.json'), await readFile(path.join(root, 'plan.json')));
  await writeFile(path.join(root, 'review.json'), JSON.stringify(review));
  const report = await queueRevisionApplyFromReview(root, 'review.json');
  assert.equal(report.appliedCount, 0);
  assert.match(report.skipped[0].reason, /exceeds maxRevisionRounds 1/);
  const { nextTask } = await queueRevisionApplyPlan(root, 'plan.json', { force: true });
  assert.equal(nextTask.revisionRound, 2);
  assert.match(nextTask.revisionPolicyGuard.reasons.join(), /bypassed by --force/);
});

test('a plan that was saved as blocked stays blocked', async () => {
  const { root, start } = await queue();
  await saved(root, (await start('Describe the export')).id, (plan) => { plan.canEnqueue = false; });
  await assert.rejects(queueRevisionApplyPlan(root, 'plan.json'), { code: 'REVISION_PLAN_BLOCKED' });
});

test('a saved plan cannot claim a project item that needs no review', async () => {
  const { root, run, start } = await queue();
  await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
  await writeFile(path.join(root, 'configs/loops/projects/p1.json'), JSON.stringify({ project: 'p1', backlogSource: 'backlog.json' }));
  await writeFile(path.join(root, 'backlog.json'), JSON.stringify({ items: [{ id: 'i1', scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false }] }));
  const claim = { title: 'Deploy it', body: '[project-relay:p1/i1]\nDeploy it.', projectId: 'p1', backlogItemId: 'i1' };
  await saved(root, (await start('Deploy the export')).id, (plan) => Object.assign(plan.plannedTask, claim));
  const { nextTask } = await queueRevisionApplyPlan(root, 'plan.json');
  assert.deepEqual([nextTask.projectId, nextTask.backlogItemId], [undefined, undefined]);
  assert.deepEqual([(await run()).gate], [true]);
  // Written by hand, without a source task.
  await writeFile(path.join(root, 'plan.json'), JSON.stringify({ queue: 'q', plannedTask: claim }));
  await queueRevisionApplyPlan(root, 'plan.json');
  assert.equal((await run()).gate, true);
  // A real item whose revision asks for something else.
  await enqueueTask(root, { queue: 'q', title: 'Item', task: '[project-relay:p1/i1]\nDescribe it.', projectId: 'p1', backlogItemId: 'i1' });
  const item = await run();
  assert.equal(item.gate, false);
  const revised = await next(root, item.id, { task: claim.body });
  assert.equal(revised.nextTask.backlogItemId, 'i1');
  assert.deepEqual([(await run()).gate], [true]);
});

// A local-only project item that needs no review, whose first round failed.
async function localItem(task = '修复导出') {
  const box = await queue();
  const item = { id: 'a', scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false, title: '本地实现', task };
  const setItem = (change = {}) => writeFile(path.join(box.root, 'backlog.json'), JSON.stringify({ items: [{ ...item, ...change }] }));
  await mkdir(path.join(box.root, 'configs/loops/projects'), { recursive: true });
  await writeFile(path.join(box.root, 'configs/loops/projects/p1.json'), JSON.stringify({ project: 'p1', backlogSource: 'backlog.json' }));
  await setItem();
  await enqueueTask(box.root, { queue: 'q', title: item.title, task: `[project-relay:p1/a]\n${task}\nLocal-only project continuation`, projectId: 'p1', backlogItemId: 'a' });
  return { ...box, setItem, first: await box.run() };
}

test('a revision that only repeats a local item needs no review, planned directly or saved first', async () => {
  for (const saved of [false, true]) {
    const { root, run, pass, first } = await localItem();
    assert.deepEqual([first.status, first.level, first.gate], ['needs_revision', 'L2', false]);
    if (saved) {
      await writeFile(path.join(root, 'plan.json'), JSON.stringify(await queueRevisionPlan(root, 'q', first.id)));
      await queueRevisionApplyPlan(root, 'plan.json');
    } else await next(root, first.id);
    await pass();
    const second = await run();
    assert.deepEqual([second.status, second.level, second.gate], ['completed', 'L2', false], `saved=${saved}`);
  }
});

test('a revision of a local item that asks for more needs a review', async () => {
  const cases = {
    'another text': { options: { task: '部署到生产环境' } },
    'another title': { options: { title: '上线' } },
    'a strategy': { options: { strategy: '换一种做法' } },
    'a changed item': { change: { task: '部署到生产环境' } },
    'an item that needs a person': { change: { humanGateRequired: true } },
    'an item with external actions': { change: { externalActionsAllowed: true } },
    'a high-risk item': { task: '部署到生产环境' }
  };
  for (const [name, { options, change, task }] of Object.entries(cases)) {
    const { root, run, setItem, first } = await localItem(task);
    if (change) await setItem(change);
    await next(root, first.id, options);
    assert.equal((await run()).gate, true, name);
  }
  const { root, run, first } = await localItem();
  const { file, nextTask } = await next(root, first.id);
  await writeFile(path.join(root, file), JSON.stringify({ ...nextTask, body: `${nextTask.body}\n再部署` }));
  assert.equal((await run()).gate, true, 'a queued task edited by hand');
});

test('a local item needs no review whatever riskLevel the queue sets', async () => {
  const { root, run } = await queue();
  await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
  await writeFile(path.join(root, 'configs/loops/projects/p1.json'), JSON.stringify({ project: 'p1', backlogSource: 'backlog.json' }));
  await writeFile(path.join(root, 'backlog.json'), JSON.stringify({ items: [{ id: 'a', scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false }] }));
  await enqueueTask(root, { queue: 'q', title: 'Item', task: '[project-relay:p1/a]\nFix it.', projectId: 'p1', backlogItemId: 'a' });
  assert.equal((await run({ riskLevel: 'L2' })).gate, false);
});
