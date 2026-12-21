import * as core from '../lib/core.mjs';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, writeFile, cp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// The review task records its verdict from its own run: move it to active/.
// ... and the runner gives that run its one-time token.
async function running(api, root, taskId, queue = 'opsq') {
  await mkdir(path.join(root, `runtime/loops/${queue}/active`), { recursive: true });
  const active = path.join(root, `runtime/loops/${queue}/active/${taskId}.json`);
  await rename(path.join(root, `runtime/loops/${queue}/inbox/${taskId}.json`), active);
  return api.issueItemReviewToken(root, JSON.parse(await readFile(active, 'utf8')), 'run-1');
}
const LOCAL = { scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false };
async function project(items) {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-item-review-'));
  const write = async (file, value) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value)); };
  await write('configs/loops/projects/ops.json', { schemaVersion: 1, project: 'ops', type: 'web_app', goal: 'g', queues: [{ queue: 'opsq', kind: 'standard' }], backlogSource: 'state/backlog.json', terminalContract: 'state/terminal.json' });
  await write('state/backlog.json', { items });
  await write('state/terminal.json', { status: 'in_progress', unmet: items.map((item) => item.id), blockers: [] });
  await write('evidence/metrics.txt', 'metrics ok\n');
  const read = async (file) => JSON.parse(await readFile(path.join(root, file), 'utf8'));
  return { root, write, read };
}
const config = 'configs/loops/projects/ops.json';
const args = { project:'ops', item:'A', queue:'opsq', taskId:'dev', evidence:'evidence/metrics.txt' };
async function setup(t, humanGateRequired = false) {
  const f = await project([{ id:'A', title:'Check', status:'in_progress', ...LOCAL, humanGateRequired }]);
  t.after(() => rm(f.root, {recursive:true, force:true}));
  await f.write(config, { ...await f.read(config), itemReview:'required', reviewIdentity:'host-v1' });
  return f;
}
test('plain API cannot self-attest', async t => {
  const { root } = await setup(t);
  await assert.rejects(core.projectItemSubmit(root, {...args, actor:'dev', hostAssignment:{}}), /Trusted review host unavailable/);
});
async function connectHost(root) {
  // Replace only transport in a disposable library; no test overrides in production.
  await cp(new URL('../lib',import.meta.url), path.join(root,'lib'), {recursive:true});
  const file = path.join(root,'lib/review-host.mjs');
  await writeFile(file,(await readFile(file,'utf8')).replace(/const adapter =[\s\S]*?export const digest/,
    'export let host; export function connect(fn){ host = fn; } export const digest'));
  const { connect, digest } = await import(file);
  const api = await import(path.join(root,'lib/core.mjs'));
  let response;
  connect(event => response?.(event));
  const grant = (actor, patch={}) => event => ({
    actor, consumed:true, developer:'D', reviewer:'R', receipt:randomUUID(), eventSha256:digest(event),
    result:'PASS', verification:'PASS', verificationSha256:digest('metrics ok'), localTechnical:true, ...patch
  });
  return { api, grant, set response(value) { response = value; } };
}

for (const human of [false,true]) test('host-bound public path: human=' + human, async t => {
  const { root, read, write } = await setup(t, human);
  const host = await connectHost(root);
  const { api, grant } = host;
  host.response = grant('D');
  const first = await api.projectItemSubmit(root,args);
  assert.equal(first.state,'pending_review');
  const decide = () => api.projectItemDecide(root,{...args, decision:'accept',ownerAttested:true});
  await assert.rejects(decide(),/Independent PASS/);
  host.response = grant('runner');
  const token = await running(api, root,first.reviewTaskId);
  const review = (reviewToken=token) => api.projectItemReview(root,{...args, reviewToken, actor:'R', verdict:'accept', reason:'metrics ok'});
  host.response = null;
  await assert.rejects(review(),/binding refused/);
  for (const patch of [{actor:'D'}, {actor:'other'}, {consumed:false}, {localTechnical:!human ? false : true, verification:'FAIL'}, {reviewer:'D'}, {result:'HOLD'}, {verification:'HOLD'}, {eventSha256:'old'}]) {
    host.response = grant('R',patch);
    await assert.rejects(review(),/binding refused/);
  }
  let old;
  host.response = e => { old = grant('R')(e); return {...old,result:'HOLD'}; };
  await assert.rejects(review(),/binding refused/);
  host.response = grant('D');
  const second = await api.projectItemSubmit(root,{...args,replace:true});
  host.response = grant('runner');
  const next = await running(api, root,second.reviewTaskId);
  host.response = () => old;
  await assert.rejects(review(),/review token/);
  await assert.rejects(review(next),/binding refused/);
  assert.deepEqual((await read('state/terminal.json')).unmet,['A']);
  host.response = grant('R');
  const current = await read(second.file);
  const altered = structuredClone(current);
  altered.submissions.at(-1).submittedBy.taskId = 'other';
  await write(second.file, altered);
  await assert.rejects(review(next),/Changed host review binding/);
  await write(second.file, current);
  if (!human) {
    host.response = grant('R',{localTechnical:false});
    await assert.rejects(review(next),/binding refused/);
    host.response = grant('R');
  }
  const result = await review(next);
  assert.equal(result.state,human?'awaiting_owner_decision':'accepted');
  if (human) {
    assert.deepEqual((await read('state/terminal.json')).unmet,['A']);
    await assert.rejects(decide(),/binding refused/);
    host.response = grant('owner');
    assert.equal((await decide()).state,'accepted');
  }
  await assert.rejects(review(next),/not pending_review/);
  await assert.rejects(api.projectItemSubmit(root, { ...args, replace: true }), /already accepted/);
  assert.equal((await read(second.file)).receipts.length,1);
  assert.deepEqual((await read('state/terminal.json')).unmet,[]);
  assert.equal((await read('state/backlog.json')).items[0].status,'accepted');
});

for (const refused of [false, true]) test(`runner dispatch with host refusal=${refused}`, async t => {
  const { root, read, write } = await setup(t);
  const host = await connectHost(root);
  host.response = host.grant('D');
  const submitted = await host.api.projectItemSubmit(root, args);
  let phase;
  host.response = event => {
    phase = event.phase;
    if (refused) throw Error('host dispatch refused');
    return host.grant('runner')(event);
  };
  await write('worker.mjs', `import { writeFileSync } from 'node:fs';
    writeFileSync('launched.json', JSON.stringify({ gotToken: Boolean(process.env.LOOP_ITEM_REVIEW_TOKEN) }));`);
  const result = await host.api.runQueueOnce(root, {
    queue: 'opsq', dispatcher: 'node worker.mjs', checkpointPollMs: 0, progressHeartbeatMs: 0
  });
  assert.equal(phase, 'dispatch');
  if (refused) {
    await assert.rejects(read('launched.json'), { code: 'ENOENT' });
    assert.match(JSON.stringify(result.run), /host dispatch refused/);
    assert.equal((await read(submitted.file)).submissions.at(-1).reviewToken, undefined);
  } else {
    assert.equal((await read('launched.json')).gotToken, true);
  }
});

test('auto tier rejects a verification digest wrapped in an array', async t => {
  const { root, read } = await setup(t);
  const host = await connectHost(root);
  host.response = host.grant('D');
  const sub = await host.api.projectItemSubmit(root, args);
  host.response = host.grant('runner');
  const reviewToken = await running(host.api, root, sub.reviewTaskId);
  host.response = host.grant('R', { verificationSha256: ['a'.repeat(64)] });
  await assert.rejects(host.api.projectItemReview(root, {
    ...args, reviewToken, verdict: 'accept', reason: 'ok'
  }), /binding refused/);
  assert.equal((await read(sub.file)).state, 'pending_review');
  assert.deepEqual((await read('state/terminal.json')).unmet, ['A']);
});

async function relayFixture(t, mode) {
  const { root, read, write } = await setup(t);
  const spec = await read(config);
  spec.queues[0].autostart = true;
  const a = { ...LOCAL, id: 'A', title: 'Report', task: 'Inspect data', autoRun: true,
    status: mode === 'missing' ? 'completed' : 'in_progress' };
  const b = { ...a, id: 'B', title: 'Next', task: 'Inspect next', status: 'ready', dependsOn: ['A'] };
  await write('state/backlog.json', { items: [a, b] });
  await write('state/terminal.json', { status: 'in_progress', unmet: ['A', 'B'] });
  await core.ensureQueueDirs(root, 'opsq');
  if (mode === 'legacy' || mode === 'pending') {
    const legacy = { ...spec };
    delete legacy.reviewIdentity;
    await write(config, legacy);
    await core.projectItemSubmit(root, args);
    if (mode === 'legacy') await core.projectItemDecide(root, { ...args, decision: 'accept', ownerAttested: true });
  }
  await write(config, spec);
  return { root, read, write };
}

const chatOptions = {
  queue: 'opsq', route: true, confirmExecute: true, supersedeActive: true,
  message: '走 loop：继续项目 ops', sourceChannel: 'feishu', sourceTarget: 'owner',
  sourceAccount: 'default', sourceMessageId: 'msg'
};

async function acceptWithHost(root, replace = false) {
  const host = await connectHost(root);
  host.response = host.grant('D');
  const sub = await host.api.projectItemSubmit(root, { ...args, replace });
  host.response = host.grant('runner');
  const reviewToken = await running(host.api, root, sub.reviewTaskId);
  host.response = host.grant('R');
  const result = await host.api.projectItemReview(root, { ...args, reviewToken, verdict: 'accept', reason: 'ok' });
  assert.equal(result.state, 'accepted');
  const dir = path.join(root, 'runtime/loops/opsq');
  await rename(path.join(dir, 'active', sub.reviewTaskId + '.json'), path.join(dir, 'done', sub.reviewTaskId + '.json'));
}

for (const mode of ['missing', 'legacy', 'pending']) test(`chat waits for host acceptance with ${mode} review`, async t => {
  const { root } = await relayFixture(t, mode);
  const out = await core.routeLoopMessage(root, chatOptions);
  assert.equal(out.action, 'project_no_startable_item');
  assert.deepEqual(out.waiting.dependencies_pending, ['B']);
  if (mode === 'legacy') {
    await acceptWithHost(root, true);
    const resumed = await core.routeLoopMessage(root, { ...chatOptions, sourceMessageId: 'retry' });
    assert.equal(resumed.itemId, 'B');
  }
});

for (const mode of ['legacy', 'missing', 'host']) test(`scheduler resume with ${mode} review`, async t => {
  const { root, write } = await relayFixture(t, mode);
  if (mode === 'host') await acceptWithHost(root);
  await write('runtime/loops/opsq/done/dev.json', {
    id: 'dev', projectId: 'ops', backlogItemId: 'A', status: 'completed',
    body: '[project-relay:ops/A]\nInspect data', enqueuedAt: '2026-01-01T00:00:00Z',
    source: { channel: 'feishu', target: 'owner', account: 'default', message_id: 'm' }
  });
  await write('runtime/loops/opsq/tasks/dev/final_judgement.json', { outcome: 'ready_to_apply', requires_human_gate: false });
  const result = await core.projectRelayResume(root, { queue: 'opsq', project: 'ops' });
  assert.equal(result?.itemId, mode === 'host' ? 'B' : undefined);
});
