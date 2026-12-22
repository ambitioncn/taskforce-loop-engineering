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

async function relayFixture(t, mode, humanGateRequired = false) {
  const { root, read, write } = await setup(t);
  const spec = await read(config);
  spec.queues[0].autostart = true;
  const a = { ...LOCAL, humanGateRequired, id: 'A', title: 'Report', task: 'Inspect data', autoRun: true,
    status: mode === 'missing' ? 'completed' : 'in_progress' };
  const b = { ...a, humanGateRequired: false, id: 'B', title: 'Next', task: 'Inspect next', status: 'ready', dependsOn: ['A'] };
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
  return acceptSubmission(root, await connectHost(root), { ...args, replace });
}

async function acceptSubmission(root, host, options) {
  host.response = host.grant('D');
  const sub = await host.api.projectItemSubmit(root, options);
  host.response = host.grant('runner');
  const reviewToken = await running(host.api, root, sub.reviewTaskId, options.queue);
  host.response = host.grant('R');
  const result = await host.api.projectItemReview(root, { ...options, reviewToken, verdict: 'accept', reason: 'ok' });
  if (sub.tier === 'owner') {
    assert.equal(result.state, 'awaiting_owner_decision');
    host.response = host.grant('owner');
    const decided = await host.api.projectItemDecide(root, { ...options, decision: 'accept' });
    assert.equal(decided.state, 'accepted');
  } else {
    assert.equal(result.state, 'accepted');
  }
  const dir = path.join(root, 'runtime/loops', options.queue);
  await rename(path.join(dir, 'active', sub.reviewTaskId + '.json'), path.join(dir, 'done', sub.reviewTaskId + '.json'));
  return sub.file;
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

async function resumeAfterA({ root, write }) {
  await write('runtime/loops/opsq/done/dev.json', {
    id: 'dev', projectId: 'ops', backlogItemId: 'A', status: 'completed',
    body: '[project-relay:ops/A]\nInspect data', enqueuedAt: '2026-01-01T00:00:00Z',
    source: { channel: 'feishu', target: 'owner', account: 'default', message_id: 'm' }
  });
  await write('runtime/loops/opsq/tasks/dev/final_judgement.json', { outcome: 'ready_to_apply', requires_human_gate: false });
  return core.projectRelayResume(root, { queue: 'opsq', project: 'ops' });
}

for (const mode of ['legacy', 'missing', 'host']) test(`scheduler resume with ${mode} review`, async t => {
  const { root, write } = await relayFixture(t, mode);
  if (mode === 'host') await acceptWithHost(root);
  const result = await resumeAfterA({ root, write });
  assert.equal(result?.itemId, mode === 'host' ? 'B' : undefined);
});

for (const mode of ['valid', 'without owner', 'wrong digest', 'missing receipt', 'changed criteria', 'missing state', 'unreadable state']) {
  test(`owner prerequisite (${mode})`, async t => {
    const { root, read, write } = await relayFixture(t, 'host', true);
    const file = await acceptWithHost(root);
    const state = await read(file);
    const decision = state.submissions.at(-1).decisions.at(-1);
    if (mode === 'without owner') delete decision.by.hostProof;
    if (mode === 'wrong digest') decision.by.hostProof.verificationSha256 = 'b'.repeat(64);
    if (mode === 'missing receipt') state.receipts = [];
    if (mode === 'changed criteria') {
      const backlog = await read('state/backlog.json');
      backlog.items[0].title = 'Different requirement';
      await write('state/backlog.json', backlog);
    }
    if (mode === 'missing state') await rm(path.join(root, file));
    else await write(file, mode === 'unreadable state' ? '{invalid' : state);
    const out = await core.routeLoopMessage(root, chatOptions);
    if (mode === 'valid') assert.equal(out.itemId, 'B');
    else assert.deepEqual(out.waiting.dependencies_pending, ['B']);
  });
}

for (const force of [false, true]) test(`project planning preserves host policy, force=${force}`, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-plan-host-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = 'ops';
  await core.projectIntake(root, { name: project, brief: 'Build a small website' });
  await core.projectPlan(root, { project });
  const file = path.join(root, config);
  const spec = { ...await core.readJson(file), itemReview: 'required', reviewIdentity: 'host-v1' };
  await core.writeJson(file, spec);
  const before = await readFile(file, 'utf8');
  if (force) await core.projectPlan(root, { project, force: true });
  assert.equal(await readFile(file, 'utf8'), before);
  const { api } = await connectHost(root);
  const item = (await core.readJson(path.join(root, spec.backlogSource))).tasks[0].id;
  await writeFile(path.join(root, 'evidence.txt'), 'evidence');
  await assert.rejects(api.projectItemSubmit(root, {
    project, item, taskId: 'developer', queue: spec.queues[0].queue, evidence: 'evidence.txt'
  }), /Trusted review binding refused/);
});

for (const apply of [false, true]) test(`host relay setup and actual start agree, apply=${apply}`, async t => {
  const { root, read } = await relayFixture(t, 'host', true);
  await acceptWithHost(root);
  const options = { project: 'ops', queue: 'opsq' };
  const before = await read(config);
  const setup = await core.projectRelaySetup(root, { ...options, apply });
  assert.ok(setup.ok);
  assert.deepEqual(setup.changes, []);
  assert.deepEqual(await read(config), before);
  assert.deepEqual(setup.startable, ['B']);
  assert.deepEqual((await core.projectRelaySetup(root, options)).startable, setup.startable);
  assert.equal((await core.routeLoopMessage(root, chatOptions)).itemId, 'B');

  // A real config change invalidates the receipt, including in the preview.
  if (apply) {
    const other = await relayFixture(t, 'host', true);
    const spec = await other.read(config);
    spec.queues[0].autostart = false;
    await other.write(config, spec);
    await acceptWithHost(other.root);
    const preview = await core.projectRelaySetup(other.root, options);
    assert.deepEqual(preview.startable, []);
    assert.deepEqual(preview.waiting, { host_review_required: ['A'], dependencies_pending: ['B'] });
    const applied = await core.projectRelaySetup(other.root, { ...options, apply });
    assert.ok(applied.applied);
    assert.deepEqual(applied.waiting, preview.waiting);
    assert.deepEqual((await core.routeLoopMessage(other.root, chatOptions)).waiting, preview.waiting);
  }
});

for (const mode of ['missing', 'legacy', 'replacing', 'host']) test(`last item completion with ${mode} review`, async t => {
  const { root, read, write } = await relayFixture(t, mode === 'replacing' ? 'legacy' : mode, true);
  if (mode === 'replacing') {
    const host = await connectHost(root);
    host.response = host.grant('D');
    const next = await host.api.projectItemSubmit(root, { ...args, replace: true });
    assert.equal(next.state, 'pending_review');
  }
  if (mode === 'host') await acceptWithHost(root);
  const backlog = await read('state/backlog.json');
  await write('state/backlog.json', { items: [backlog.items[0]] });
  await write('state/terminal.json', { status: 'in_progress', unmet: mode === 'missing' ? ['A'] : [] });
  const out = await core.routeLoopMessage(root, chatOptions);
  if (mode === 'host') assert.equal(out.action, 'project_all_items_complete');
  else {
    assert.equal(out.action, 'project_no_startable_item');
    assert.deepEqual(out.waiting, { [mode === 'replacing' ? 'under_review' : 'host_review_required']: ['A'] });
  }
});

const relayOptions = { queue: 'opsq', project: 'ops' };
for (const route of ['chat', 'scheduler']) {
  const advance = fixture => route === 'chat' ? core.routeLoopMessage(fixture.root, chatOptions) : resumeAfterA(fixture);

  for (const identity of ['host-v1', 'host-v2', null]) test(`${route} blocks legacy proof with reviewIdentity=${identity}`, async t => {
    const fixture = await relayFixture(t, 'legacy', true);
    const { root, read, write } = fixture;
    await write(config, { ...await read(config), reviewIdentity: identity });
    if (identity === 'host-v1') {
      assert.equal((await advance(fixture))?.itemId, undefined);
    } else {
      await assert.rejects(core.projectRelaySetup(root, relayOptions), /reviewIdentity/);
      await assert.rejects(advance(fixture), /reviewIdentity/);
    }
    assert.equal((await core.queueStatus(root, 'opsq')).queued, 0);
  });

  test(`${route} still advances an unchanged legacy project`, async t => {
    const fixture = await relayFixture(t, 'legacy', true);
    const spec = await fixture.read(config);
    delete spec.reviewIdentity;
    await fixture.write(config, spec);
    assert.equal((await advance(fixture)).itemId, 'B');
  });
}

async function acceptedPlan(t, { alias = false, reconciliation = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-host-plan-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const intake = { name: 'ops', brief: 'Build a small website' };
  await core.projectIntake(root, intake);
  await core.projectPlan(root, { project: 'ops' });
  const file = path.join(root, config);
  const spec = { ...await core.readJson(file), reviewIdentity: 'host-v1', itemReview: 'required' };
  const source = spec.backlogSource;
  if (alias) {
    spec.authoritativeBacklog = source;
    delete spec.backlogSource;
  }
  if (reconciliation === 'unset') delete spec.relayStatusReconciliation;
  else spec.relayStatusReconciliation = reconciliation;
  await core.writeJson(file, spec);
  await writeFile(path.join(root, 'report.txt'), 'report');
  const host = await connectHost(root);
  const queue = spec.queues[0].queue;
  const options = { project: 'ops', item: 'task-01', taskId: 'dev', queue, evidence: 'report.txt' };
  await acceptSubmission(root, host, options);
  const backlog = path.join(root, source);
  assert.equal((await core.readJson(backlog)).tasks[0].status, 'accepted');
  return { root, file, spec, source, backlog, intake, host, queue, options };
}

for (const relay of [true, false]) test(`force keeps the live backlog and review access with relay=${relay}`, async t => {
  const { root, file, spec, source, backlog, intake, host, options } = await acceptedPlan(t);
  const ledger = path.join(root, spec.acceptanceLedger);
  const before = await readFile(backlog, 'utf8');
  const record = await readFile(ledger, 'utf8');
  await core.projectIntake(root, { ...intake, relay });
  const plan = await core.projectPlan(root, { project: 'ops', force: true });
  const after = await core.readJson(file);
  assert.equal(plan.backlogKept, true);
  assert.equal(after.relay, relay);
  assert.equal(after.queues[0].autostart, relay);
  assert.equal(after.backlogSource, source);
  assert.equal(after.acceptanceLedger, spec.acceptanceLedger);
  assert.equal(after.reviewIdentity, 'host-v1');
  assert.equal(after.itemReview, 'required');
  assert.equal(await readFile(backlog, 'utf8'), before);
  assert.equal(await readFile(ledger, 'utf8'), record);
  host.response = host.grant('D');
  const entry = await host.api.projectItemSubmit(root, { ...options, item: 'task-02' });
  assert.equal(entry.state, 'pending_review');
});

for (const alias of [true, false]) test(`force preserves host proof with backlog alias=${alias}`, async t => {
  const { root, file, queue, source } = await acceptedPlan(t, { alias });
  const preview = () => core.projectRelaySetup(root, { project: 'ops', queue });
  const original = await readFile(file, 'utf8');
  const before = await preview();
  assert.ok(before.startable.includes('task-02'));
  const plan = await core.projectPlan(root, { project: 'ops', force: true });
  assert.equal(plan.backlogFile, source);
  assert.equal(await readFile(file, 'utf8'), original);
  const after = await preview();
  assert.deepEqual(after.startable, before.startable);
  assert.deepEqual(after.waiting, before.waiting);
});

for (const mode of ['legacy', 'missing']) {
  test(`host recovery advice includes the developer context for ${mode} review`, async t => {
    const { root } = await relayFixture(t, mode, true);
    const advice = (await core.projectRelayAdvice(root, relayOptions)).find(row => row.code === 'relay_stalled');
    assert.match(advice.detail, /protected host/);
    assert.match(advice.command, /--item A .*--replace/);
    const argv = advice.command.replace('<developer-queue>', args.queue).replace('<developer-task-id>', args.taskId).split(' ');
    const value = flag => {
      assert.ok(argv.includes(flag));
      return argv[argv.indexOf(flag) + 1];
    };
    const host = await connectHost(root);
    host.response = host.grant('D');
    const entry = await host.api.projectItemSubmit(root, {
      project: value('--project'), item: value('--item'), queue: value('--queue'), taskId: value('--task-id'),
      evidence: args.evidence, replace: true
    });
    assert.equal(entry.state, 'pending_review');
    assert.equal(entry.submission.submittedBy.taskId, args.taskId);
  });

  test(`protected resubmission requires task and queue for ${mode} review`, async t => {
    const { root } = await relayFixture(t, mode, true);
    const host = await connectHost(root);
    host.response = host.grant('D');
    await assert.rejects(host.api.projectItemSubmit(root, { ...args, taskId: '', replace: true }), /binding refused/);
    const entry = await host.api.projectItemSubmit(root, { ...args, replace: true });
    assert.equal(entry.state, 'pending_review');
  });
}

for (const reconciliation of ['unset', true, false]) test(`setup keeps backlog alias with reconciliation=${reconciliation}`, async t => {
  const { root, queue, file, source } = await acceptedPlan(t, { alias: true, reconciliation });
  const before = await readFile(file, 'utf8');
  const preview = await core.projectRelaySetup(root, { project: 'ops', queue });
  const applied = await core.projectRelaySetup(root, { project: 'ops', queue, apply: true });
  assert.ok(applied.applied);
  assert.ok(applied.startable.includes('task-02'));
  assert.equal(applied.backlog, source);
  assert.deepEqual(applied.changes, []);
  assert.deepEqual(applied.startable, preview.startable);
  assert.equal(await readFile(file, 'utf8'), before);
});

import { executionScopeBroker } from '../lib/review-session-broker.mjs';
import { digest as scopeDigest } from '../lib/review-host.mjs';

for (const verdict of ['accept','reject']) test('execution scope: '+verdict+' never promotes', async t => {
  const f=await setup(t);
  const {root,write,read}=f;
  const host=await connectHost(root);
  const {api}=host;
  const options={...args,executionScope:true,summary:'Only local synthetic inputs'};
  await assert.rejects(api.projectItemSubmit(root,options),/bound developer/);
  await write('runtime/loops/opsq/waiting/dev.json',{id:'dev',projectId:'ops',backlogItemId:'A',status:'waiting_for_human'});
  const ledger=await mkdtemp(path.join(tmpdir(),'scope-ledger-'));
  t.after(()=>rm(ledger,{recursive:true,force:true}));
  let independent=false,actor='dev',released=0,last,expired=true,target='incorrect';
  const provider={
    async authorize(e){
      last=e;
      return {principal:actor,runner:actor==='scheduler',eventSha256:scopeDigest(e),
        scopeSha256:scopeDigest('frozen scope'),localTechnical:true,external:false,targetSession:target,
        expires:Date.now()+(expired?-1:60000),result:verdict==='accept'?'PASS':'REJECT',
        verification:'PASS',verificationSha256:scopeDigest('scope precheck')};
    },
    async reserve({scopeSha256}){return {session:independent?'independent':'dev',isolated:true,readOnly:true,tools:false,independent:true,scopeSha256};},
    async release(){released++;}
  };
  host.response=executionScopeBroker(ledger,provider);
  await assert.rejects(api.projectItemSubmit(root,options),/stale host authorization/);
  expired=false;
  await assert.rejects(api.projectItemSubmit(root,options),e=>e.code==='review_infrastructure'&&e.needsHumanDecision===false);
  independent=true;
  const first=await api.projectItemSubmit(root,options);
  assert.equal(first.submission.purpose,'execution_scope');
  await assert.rejects(api.projectItemDecide(root,{...args,decision:'accept',ownerAttested:true}),/not an owner/);
  actor='scheduler';
  await assert.rejects(running(api,root,first.reviewTaskId),/reserved session mismatch/);
  target='independent';
  const task=await read('runtime/loops/opsq/active/'+first.reviewTaskId+'.json');
  const token=await api.issueItemReviewToken(root,task,'run-1');
  const decide=()=>api.projectItemReview(root,{...args,reviewToken:token,verdict,reason:'scope verified'});
  actor='dev';
  await assert.rejects(decide(),/refused/);
  actor='independent';
  // Restart the broker between dispatch and decision.
  host.response=executionScopeBroker(ledger,provider);
  const result=await decide();
  assert.equal(result.state,verdict==='accept'?'scope_approved':'scope_rejected');
  assert.equal(released,1);
  await assert.rejects(executionScopeBroker(ledger,provider)(last),/out-of-order/);
  assert.equal((await read('state/backlog.json')).items[0].status,'in_progress');
  assert.deepEqual((await read('state/terminal.json')).unmet,['A']);
  assert.equal((await read(first.file)).receipts.length,0);
  host.response=host.grant('D');
  const final=await api.projectItemSubmit(root,args);
  assert.equal(final.state,'pending_review');
  assert.equal(final.submission.sequence,2);
});
test('execution scope excludes owner items and old hosts',async t=>{
  const owner=await setup(t,true);
  const options={...args,executionScope:true,summary:'local'};
  await assert.rejects(core.projectItemSubmit(owner.root,options),/ready local/);
  const f=await setup(t);
  await f.write('runtime/loops/opsq/active/dev.json',{id:'dev',projectId:'ops',backlogItemId:'A'});
  const host=await connectHost(f.root);
  host.response=host.grant('D');
  await assert.rejects(host.api.projectItemSubmit(f.root,options),/binding refused/);
});
