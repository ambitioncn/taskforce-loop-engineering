// A finished task stays finished when its item was sent back and another
// task's later submission of the same item was accepted. Everything is real:
// two workers submit, review tasks reject and accept, and the first task is
// refreshed.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { args, connectHost, running, setup } from './review-host-fixture.mjs';
import { projectRelayResume, queueHumanDecision, refreshTaskAcceptance, routeLoopMessage, runQueueOnce, taskRuntimeDirFor } from '../lib/core.mjs';

const cli = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
const roots = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));
const json = async (file) => JSON.parse(await readFile(file, 'utf8'));

const worker = `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
const task = JSON.parse(readFileSync(process.env.LOOP_TASK_FILE, 'utf8'));
const schema = JSON.parse(readFileSync(process.env.LOOP_DEV_PLAN_FILE, 'utf8')).checkpoint_schema;
const loop = (...args) => execFileSync(process.execPath, [${JSON.stringify(cli)}, ...args, '--root', process.cwd()]);
let files = [];
if (task.itemReview) {
  const verdict = task.itemReview.sequence === 1 || existsSync('reject') ? 'reject' : 'accept';
  loop('project-item-review', '--request', task.body.match(/--request ["']?([^"' ]+)/)[1], '--verdict', verdict, '--reason', 'clause 1');
} else {
  const evidence = existsSync('second.json') ? JSON.parse(readFileSync('second.json', 'utf8')) : { 'evidence/one.txt': 'one' };
  mkdirSync('evidence', { recursive: true });
  for (const [file, text] of Object.entries(evidence)) writeFileSync(file, text);
  writeFileSync('work.txt', task.id);
  files = ['work.txt'];
  loop('project-item-submit', '--project', 'p', '--item', task.backlogItemId, '--queue', 'q', '--task-id', task.id, '--evidence', Object.keys(evidence).join(','), '--summary', 'done');
}
writeFileSync(path.join(process.env.LOOP_CHECKPOINTS_DIR, schema.checkpoint_id + '.json'), JSON.stringify({
  ...schema, loop_run_id: process.env.LOOP_RUN_ID, sequence: 1, created_at: new Date().toISOString(), status: 'ready_for_acceptance',
  summary: 'Did it.', files_changed: files, verification: ['npm test passed'], project_completion: null, blockers: [], deferred_gates: [], risks: [], next_action: 'complete'
}));`;

// The first task finishes and its item is sent back; a second task submits it
// again with the given evidence.
async function resubmitted({ item = 'task-01', evidence = { 'evidence/one.txt': 'one', 'evidence/two.txt': 'two' }, approve = false, reject = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'later-submission-'));
  roots.push(root);
  const put = async (file, value) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
  };
  const backlog = 'runtime/loops/projects/p/backlog/initial.json';
  await put('worker.mjs', worker);
  await put('configs/loops/projects/p.json', { schemaVersion: 1, project: 'p', type: 'web_app', goal: 'g', queues: [{ queue: 'q', kind: 'standard', autostart: true }], backlogSource: backlog, acceptanceLedger: 'runtime/ledger.json', relayStatusReconciliation: true });
  await put(backlog, { items: [{ id: item, title: 'Report', task: 'Describe the result.', status: 'ready', autoRun: true, scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false }] });
  await put('runtime/ledger.json', { status: 'in_progress', unmet: [item] });
  const run = async (options) => (await runQueueOnce(root, { queue: 'q', dispatcher: 'node worker.mjs', checkpointPollMs: 0, progressHeartbeatMs: 0, ...options }));
  await routeLoopMessage(root, { queue: 'q', route: true, confirmExecute: true, message: '走 loop：继续项目 p', sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main', sourceMessageId: 'm1' });
  const first = (await run(approve ? { requiresHumanGate: true } : {})).run.taskId;
  if (approve) await queueHumanDecision(root, 'q', first, { decision: 'approve' });
  await run();
  await put('second.json', evidence);
  if (reject) await put('reject', '');
  assert.equal((await projectRelayResume(root, { queue: 'q', project: 'p' }))?.rework, 'rejected');
  await run();
  await run();
  assert.equal((await json(path.join(root, backlog))).items[0].status, reject ? 'ready' : 'accepted');
  const where = () => ['done', 'failed'].find((dir) => existsSync(path.join(root, 'runtime/loops/q', dir, `${first}.json`)));
  return { root, put, first, where, backlog: path.join(root, backlog), refresh: () => refreshTaskAcceptance(root, { queue: 'q', taskId: first }) };
}

test('added, corrected or other evidence: the first task stays done, approved or not', async () => {
  for (const options of [
    {}, { item: 'OPS-1' }, { evidence: { 'evidence/one.txt': 'one, corrected' } }, { evidence: { 'evidence/three.txt': 'three' } },
    { approve: true }, { approve: true, item: 'OPS-1', evidence: { 'evidence/one.txt': 'one, corrected' } }
  ]) {
    const { refresh, where } = await resubmitted(options);
    for (let i = 0; i < 2; i++) assert.equal((await refresh()).status, 'completed', JSON.stringify(options));
    assert.equal(where(), 'done');
  }
});

test('a task an earlier version sent back is done again after a refresh', async () => {
  const { root, put, first, refresh, where } = await resubmitted();
  const task = await json(path.join(root, 'runtime/loops/q/done', `${first}.json`));
  await put(`runtime/loops/q/failed/${first}.json`, { ...task, status: 'needs_revision' });
  await rm(path.join(root, 'runtime/loops/q/done', `${first}.json`));
  assert.equal((await refresh()).status, 'completed');
  assert.equal(where(), 'done');
});

test('without a valid later acceptance the first task goes back as before', async () => {
  const { refresh } = await resubmitted({ reject: true });
  assert.equal((await refresh()).status, 'needs_revision', 'the later submission was rejected too');
  const changes = {
    'its evidence changed': async ({ root }) => {
      const dir = path.join(root, 'runtime/loops/projects/p/item-reviews/evidence');
      const folder = (await readdir(dir)).find((name) => name.startsWith('task-01.2'));
      const [file] = await readdir(path.join(dir, folder));
      await writeFile(path.join(dir, folder, file), 'forged');
    },
    'the item changed': async ({ backlog }) => {
      const data = await json(backlog);
      data.items[0].task = 'Describe something else.';
      await writeFile(backlog, JSON.stringify(data));
    },
    'the state was edited without a review': async ({ root }) => {
      const file = path.join(root, 'runtime/loops/projects/p/item-reviews/task-01.json');
      const state = await json(file);
      state.submissions.at(-1).reviews = [];
      await writeFile(file, JSON.stringify(state));
    }
  };
  for (const [name, change] of Object.entries(changes)) {
    const box = await resubmitted();
    await change(box);
    assert.equal((await box.refresh()).status, 'needs_revision', name);
  }
});

test("the first task's own checks still count", async () => {
  const { root, first, refresh } = await resubmitted();
  const dir = path.join(taskRuntimeDirFor(root, 'q', first), 'checkpoints');
  const [name] = (await readdir(dir)).filter((file) => file.endsWith('.json'));
  const checkpoint = await json(path.join(dir, name));
  await writeFile(path.join(dir, name), JSON.stringify({ ...checkpoint, verification: ['npm test failed'] }));
  assert.equal((await refresh()).status, 'needs_revision');
});

test('a task sent back while it waited for a person can be approved once the item is accepted', async () => {
  const { root, put, first } = await resubmitted();
  // As if it had needed an approval from the start.
  const file = path.join(taskRuntimeDirFor(root, 'q', first), 'task_contract.json');
  await writeFile(file, JSON.stringify({ ...await json(file), requires_human_gate: true }));
  const done = path.join(root, 'runtime/loops/q/done', `${first}.json`);
  await put(`runtime/loops/q/failed/${first}.json`, { ...await json(done), status: 'needs_revision' });
  await rm(done);
  await queueHumanDecision(root, 'q', first, { decision: 'approve' });
  assert.ok(existsSync(done));
});

test('with reviewIdentity the later acceptance needs its host proof', async (t) => {
  for (const owner of [false, true]) {
    const { root, read, write } = await setup(t, owner);
    const host = await connectHost(root);
    const { api, grant } = host;
    const { laterAcceptedSubmitter } = await import(path.join(root, 'lib/core/project-store.mjs'));
    const submit = async (taskId, verdict) => {
      host.response = grant('D');
      const sent = await api.projectItemSubmit(root, { ...args, taskId });
      host.response = grant('runner');
      const reviewToken = await running(api, root, sent.reviewTaskId);
      host.response = grant('R', verdict === 'reject' ? { result: 'REJECT' } : {});
      const result = await api.projectItemReview(root, { ...args, reviewToken, actor: 'R', verdict, reason: 'metrics' });
      return { ...sent, state: result.state };
    };
    assert.equal((await submit('dev', 'reject')).state, 'rejected');
    const later = await submit('dev2', 'accept');
    const task = { id: 'dev', projectId: 'ops', backlogItemId: 'A' };
    const found = () => laterAcceptedSubmitter(root, task, ['dev']);
    if (owner) {
      assert.equal(await found(), null, 'the owner has not decided');
      host.response = grant('owner');
      await api.projectItemDecide(root, { ...args, decision: 'accept', ownerAttested: true });
    }
    assert.equal(await found(), 'dev2', `owner=${owner}`);
    assert.equal(await laterAcceptedSubmitter(root, { ...task, id: 'stranger' }, ['stranger']), null, 'a task that never submitted the item');
    const record = await read(later.file);
    const forged = structuredClone(record);
    delete forged.submissions.at(-1).reviews.at(-1).hostProof;
    await write(later.file, forged);
    assert.equal(await found(), null, 'no host proof');
    await write(later.file, record);
    assert.equal(await found(), 'dev2');
  }
});
