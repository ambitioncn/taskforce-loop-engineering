// A project goes on with its next local item after a person approved the task
// of an accepted one, when the project says so. The whole way is real: the
// worker submits the item, a review task accepts it and a person approves.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { projectRelayAdvice, projectRelayResume, queueHumanDecision, queueRevisionNext, routeLoopMessage, runQueueOnce } from '../lib/core.mjs';

const cli = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
const roots = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));
const json = async (file) => JSON.parse(await readFile(file, 'utf8'));

const worker = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
const task = JSON.parse(readFileSync(process.env.LOOP_TASK_FILE, 'utf8'));
const schema = JSON.parse(readFileSync(process.env.LOOP_DEV_PLAN_FILE, 'utf8')).checkpoint_schema;
const loop = (...args) => execFileSync(process.execPath, [${JSON.stringify(cli)}, ...args, '--root', process.cwd()]);
const ready = existsSync('ready');
let files = [];
if (task.itemReview) loop('project-item-review', '--request', task.body.match(/--request ["']?([^"' ]+)/)[1], '--verdict', 'accept', '--reason', 'clause 1: evidence.txt');
else {
  writeFileSync('evidence.txt', task.id);
  files = ['evidence.txt'];
  if (ready) loop('project-item-submit', '--project', 'p', '--item', task.backlogItemId, '--queue', 'q', '--task-id', task.id, '--evidence', 'evidence.txt', '--summary', 'done');
}
writeFileSync(path.join(process.env.LOOP_CHECKPOINTS_DIR, schema.checkpoint_id + '.json'), JSON.stringify({
  ...schema, loop_run_id: process.env.LOOP_RUN_ID, sequence: Number(schema.checkpoint_id.slice(2)), created_at: new Date().toISOString(),
  status: 'ready_for_acceptance', summary: 'Did it.', files_changed: files, verification: [ready || task.itemReview ? 'npm test passed' : 'npm test failed'],
  project_completion: null, blockers: [], deferred_gates: [], risks: [], next_action: 'complete'
}));`;

// Item A, done in a revision that a person has to approve, is accepted.
async function acceptedItem(spec, request = 'Fix the export.') {
  const root = await mkdtemp(path.join(tmpdir(), 'approved-relay-'));
  roots.push(root);
  const put = async (file, value) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
  };
  const local = { status: 'ready', autoRun: true, scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false };
  await put('worker.mjs', worker);
  await put('configs/loops/projects/p.json', { schemaVersion: 1, project: 'p', type: 'web_app', goal: 'g', queues: [{ queue: 'q', kind: 'standard', autostart: true }], backlogSource: 'backlog.json', acceptanceLedger: 'ledger.json', relayStatusReconciliation: true, ...spec });
  await put('backlog.json', { items: [{ ...local, id: 'A', title: 'Export', task: request }, { ...local, id: 'B', title: 'Notes', task: 'Describe the result.', dependsOn: ['A'] }] });
  await put('ledger.json', { status: 'in_progress', unmet: ['A', 'B'] });
  const run = async () => (await runQueueOnce(root, { queue: 'q', dispatcher: 'node worker.mjs', checkpointPollMs: 0, progressHeartbeatMs: 0 }));
  await routeLoopMessage(root, { queue: 'q', route: true, confirmExecute: true, message: '走 loop：继续项目 p', sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main', sourceMessageId: 'm1' });
  const first = await run();
  assert.equal(first.status, 'needs_revision');
  await queueRevisionNext(root, 'q', first.run.taskId, { strategy: 'Strategy change: read the file another way.' });
  await put('ready', '');
  const second = await run();
  assert.equal(second.status, 'ready_for_human_review');
  assert.equal((await run()).status, 'completed', 'the review task');
  assert.equal((await json(path.join(root, 'backlog.json'))).items[0].status, 'accepted');
  const resume = async () => (await projectRelayResume(root, { queue: 'q', project: 'p' }))?.itemId ?? null;
  assert.equal(await resume(), null, 'nobody approved yet');
  // What doctor says about the project: one warning, or none.
  const advice = async () => { const all = await projectRelayAdvice(root); assert.ok(all.length < 2, JSON.stringify(all)); return all[0] ?? null; };
  return { root, put, resume, advice, approve: (options) => queueHumanDecision(root, 'q', second.run.taskId, { decision: 'approve', ...options }) };
}

test('after an approval the next local item starts, once', async () => {
  const { resume, approve } = await acceptedItem({ relayAfterQueueApproval: true });
  await approve();
  assert.equal(await resume(), 'B');
  assert.equal(await resume(), null);
});

test('without the setting, or after a forced approval, the relay waits', async () => {
  for (const [spec, options] of [[{}, {}], [{ relayAfterQueueApproval: 'true' }, {}], [{ relayAfterQueueApproval: true }, { force: true }]]) {
    const { resume, approve } = await acceptedItem(spec);
    await approve(options);
    assert.equal(await resume(), null, JSON.stringify([spec, options]));
  }
});

test('an item changed after the approval stops the relay', async () => {
  const { root, put, resume, approve } = await acceptedItem({ relayAfterQueueApproval: true });
  await approve();
  const backlog = await json(path.join(root, 'backlog.json'));
  for (const change of [{ status: 'cancelled' }, { humanGateRequired: true }, { externalActionsAllowed: true }]) {
    await put('backlog.json', { items: [{ ...backlog.items[0], ...change }, backlog.items[1]] });
    assert.equal(await resume(), null, JSON.stringify(change));
  }
  await put('backlog.json', backlog);
  assert.equal(await resume(), 'B');
});

test('doctor says what the relay waits for, and nothing when it goes on', async () => {
  const on = { relayAfterQueueApproval: true };
  for (const [spec, options, request, reason] of [
    [{}, {}, undefined, /does not set "relayAfterQueueApproval": true in configs\/loops\/projects\/p\.json/],
    [on, { force: true }, undefined, /approved with --force/],
    [on, {}, 'Fix the export.\nRequired-File: evidence.txt', /required files/]
  ]) {
    const { root, resume, advice, approve } = await acceptedItem(spec, request);
    const waiting = await advice();
    assert.deepEqual([waiting.code, waiting.item], ['relay_waits_for_approval', 'A']);
    assert.match(waiting.command, /queue-human-decision .* --task-id /);
    await approve(options);
    assert.equal(await resume(), null);
    const held = await advice();
    assert.equal(held.code, 'relay_waits_for_approval');
    assert.match(held.detail, reason);
    assert.equal(held.message, '走 loop：继续项目 p');
    const shown = execFileSync(process.execPath, [cli, 'queue-status', '--queue', 'q', '--root', root], { encoding: 'utf8' });
    assert.match(shown, /warning: project p: Item A was approved.*\n.*send in the project's conversation: 走 loop：继续项目 p/);
  }
  const { resume, advice, approve } = await acceptedItem(on);
  await approve();
  assert.equal(await advice(), null, 'the next tick starts it');
  assert.equal(await resume(), 'B');
  assert.equal(await advice(), null);
});
