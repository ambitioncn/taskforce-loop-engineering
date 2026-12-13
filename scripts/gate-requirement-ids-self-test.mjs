// Which backlog items a human gate is about: items named by the checkpoint's
// blockers, deferred gates or listed ids, looked up in the embedded backlog
// and the backlog file. An item named only as the next action is where the
// work goes next, not what is blocked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, notifyHumanInputRequests, queueStatus, reconcileProjectGates, taskRuntimeDirFor } from '../lib/core.mjs';

const queue = 'work';
const source = { sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main' };

async function workspace(t, items, { project = 'shop', extra = {} } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'gate-ids-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
  await mkdir(path.join(root, 'docs'), { recursive: true });
  await writeBacklog(root, project, items);
  await writeFile(path.join(root, `docs/${project}-ledger.json`), JSON.stringify({ status: 'in_progress' }));
  await writeFile(path.join(root, `configs/loops/projects/${project}.json`), `${JSON.stringify({
    schemaVersion: 1, project, type: 'code_project', goal: 'g', queues: [{ queue, kind: 'standard' }],
    backlogSource: `docs/${project}-backlog.json`, acceptanceLedger: `docs/${project}-ledger.json`, ...extra
  }, null, 2)}\n`);
  return root;
}
const writeBacklog = (root, project, items) => writeFile(path.join(root, `docs/${project}-backlog.json`), JSON.stringify({ items }));

async function checkpointTask(root, checkpoint, { project = 'shop', title = 'Shop work' } = {}) {
  const { task } = await enqueueTask(root, { queue, title, task: `Project ${project}`, projectId: project, ...source });
  const dir = path.join(taskRuntimeDirFor(root, queue, task.id), 'checkpoints');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'cp1.json'), JSON.stringify({ version: 1, task_id: task.id, checkpoint_id: 'cp1', ...checkpoint }));
  return task;
}
const notify = (root) => notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
const gateOf = async (root, notice, task) => {
  const result = notice.results.find((item) => item.taskId === task.id);
  return result?.ledger ? JSON.parse(await readFile(path.join(root, result.ledger), 'utf8')) : null;
};

const futureDeploy = { id: 'deploy-later', action: 'production_deploy', required_authority: 'Owner authorization after the local candidate is accepted.' };

test('an item named only as the next action is the safe next step: a future authorization does not stop the project', async (t) => {
  const root = await workspace(t, [
    { id: 'LOCAL-01', status: 'phase_complete', dependsOn: [] },
    { id: 'LOCAL-02', status: 'pending', dependsOn: ['LOCAL-01'] }
  ]);
  const task = await checkpointTask(root, {
    status: 'ready_for_acceptance', blockers: [], project_completion: { status: 'in_progress' },
    next_action: 'Implement LOCAL-02 locally.', deferred_gates: [futureDeploy]
  });
  const notice = await notify(root);
  assert.equal(notice.results.some((item) => item.taskId === task.id), false);
  assert.equal((await queueStatus(root, queue)).waiting, 0);
});

test('a blocker naming an item in the backlog file binds the gate to that item, with the config\'s contract', async (t) => {
  const root = await workspace(t, [{ id: 'PAY-01', status: 'pending' }, { id: 'UI-01', status: 'pending' }]);
  const task = await checkpointTask(root, {
    status: 'needs_human_input', milestone_id: 'cp1',
    blockers: ['PAY-01 needs the merchant account from the owner.'], next_action: 'Then continue with UI-01.'
  });
  const notice = await notify(root);
  const ledger = path.join(root, notice.results.find((item) => item.taskId === task.id).ledger);
  const gate = await gateOf(root, notice, task);
  assert.ok(gate, 'a real blocker raises a gate');
  assert.equal(gate.status, 'waiting_for_human');
  assert.equal(gate.project_id, 'shop');
  assert.deepEqual(gate.requirement_ids, ['PAY-01'], 'UI-01, named only as the next action, is not gated');
  const config = JSON.parse(await readFile(path.join(root, 'configs/loops/projects/shop.json'), 'utf8'));
  assert.equal(gate.contract_hash, createHash('sha256').update(JSON.stringify(config)).digest('hex'), 'the contract is the config as written');

  // The item leaves the backlog: the gate about it is stale and is closed.
  await writeBacklog(root, 'shop', [{ id: 'UI-01', status: 'pending' }]);
  await reconcileProjectGates(root, { queue });
  const after = JSON.parse(await readFile(ledger, 'utf8'));
  assert.notEqual(after.status, 'waiting_for_human', JSON.stringify(after.status));
});

test('a deferred gate naming an item waits only when no other safe item is left', async (t) => {
  const items = [{ id: 'APP-01', status: 'pending' }, { id: 'SHIP-01', status: 'pending' }];
  const root = await workspace(t, items);
  const checkpoint = {
    status: 'ready_for_acceptance', blockers: [], project_completion: { status: 'in_progress' },
    deferred_gates: [{ ...futureDeploy, id: 'ship', required_authority: 'Owner authorization to ship SHIP-01.', authorization_state: 'missing', needed_when: 'now', materialize: true }]
  };
  const first = await checkpointTask(root, checkpoint);
  assert.equal((await notify(root)).results.some((item) => item.taskId === first.id), false, 'APP-01 is still safe work');

  await writeBacklog(root, 'shop', [{ ...items[0], status: 'completed' }, items[1]]);
  const second = await checkpointTask(root, checkpoint, { title: 'Shop work 2' });
  const gate = await gateOf(root, await notify(root), second);
  assert.ok(gate, 'only the gated item is left: the gate is raised');
  assert.deepEqual(gate.requirement_ids, ['SHIP-01']);
});

test('inferred ids are the gate project\'s own: another project\'s item named in a blocker is not attached', async (t) => {
  const root = await workspace(t, [{ id: 'PAY-01', status: 'pending' }]);
  await writeFile(path.join(root, 'docs/blog-backlog.json'), JSON.stringify({ items: [{ id: 'POST-01', status: 'pending' }] }));
  await writeFile(path.join(root, 'configs/loops/projects/blog.json'), JSON.stringify({ schemaVersion: 1, project: 'blog', type: 'content', goal: 'g', queues: [{ queue, kind: 'standard' }], backlogSource: 'docs/blog-backlog.json' }));
  const task = await checkpointTask(root, { status: 'needs_human_input', blockers: ['PAY-01 needs the merchant account; POST-01 can wait.'] });
  const gate = await gateOf(root, await notify(root), task);
  assert.deepEqual(gate.requirement_ids, ['PAY-01']);
});

test('an embedded-backlog item named only as the next action is not gated either', async (t) => {
  // Before, any embedded id anywhere in the checkpoint counted as gated.
  const root = await workspace(t, [], { extra: { backlogSource: undefined, backlog: [
    { id: 'LOCAL-01', status: 'phase_complete', dependsOn: [] },
    { id: 'LOCAL-02', status: 'pending', dependsOn: ['LOCAL-01'] }
  ] } });
  const task = await checkpointTask(root, { status: 'needs_human_input', blockers: ['Owner sign-off on the pricing copy.'], next_action: 'Implement LOCAL-02 once signed off.' });
  const gate = await gateOf(root, await notify(root), task);
  assert.ok(gate);
  assert.deepEqual(gate.requirement_ids, []);
});

test('short or word-like ids from a backlog file do not match prose, and do not suppress a real gate', async (t) => {
  const root = await workspace(t, [{ id: '1', status: 'pending' }, { id: '2', status: 'out_of_scope' }, { id: 'tests', status: 'pending' }]);
  const task = await checkpointTask(root, { status: 'needs_human_input', blockers: ['Merchant account needed from the owner (step 2 of onboarding); tests pass.', { priority: 2 }] });
  const notice = await notify(root);
  const result = notice.results.find((item) => item.taskId === task.id);
  assert.equal(result?.outcome, 'sent', JSON.stringify(result));
  assert.deepEqual((await gateOf(root, notice, task)).requirement_ids, []);
});

test('another project\'s backlog-file ids do not decide the project; a rebound gate takes the new project\'s items', async (t) => {
  const root = await workspace(t, [{ id: 'PAY-01', status: 'pending' }]);
  await writeFile(path.join(root, 'docs/blog-backlog.json'), JSON.stringify({ items: [{ id: 'deploy-docs', status: 'pending' }, { id: 'BLOG-01', status: 'pending' }] }));
  await writeFile(path.join(root, 'configs/loops/projects/blog.json'), JSON.stringify({ schemaVersion: 1, project: 'blog', type: 'content', goal: 'g', queues: [{ queue, kind: 'standard' }], backlogSource: 'docs/blog-backlog.json' }));
  // No project id on the task: the name tells the project, not blog's file ids.
  const { task: unnamed } = await enqueueTask(root, { queue, title: 'shop: checkout', task: 'Work on shop checkout', ...source });
  const dir = path.join(taskRuntimeDirFor(root, queue, unnamed.id), 'checkpoints');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'cp1.json'), JSON.stringify({ version: 1, task_id: unnamed.id, checkpoint_id: 'cp1', status: 'needs_human_input', blockers: ['Need owner approval before deploy-docs; PAY-01 needs the account.'] }));
  const first = await gateOf(root, await notify(root), unnamed);
  assert.equal(first.project_id, 'shop');
  assert.deepEqual(first.requirement_ids, ['PAY-01']);

  // A checkpoint whose milestone is blog's item is bound to blog, with blog's items only.
  const rebound = await checkpointTask(root, { status: 'needs_human_input', milestone_id: 'BLOG-01', blockers: ['BLOG-01 and PAY-01 wait for the owner.'] }, { title: 'Shop work 3' });
  const gate = await gateOf(root, await notify(root), rebound);
  assert.equal(gate.project_id, 'blog');
  assert.deepEqual(gate.requirement_ids, ['BLOG-01']);
});
