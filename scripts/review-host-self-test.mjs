import { projectItemSubmit } from '../lib/core.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, writeFile, chmod, unlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// The review task records its verdict from its own run: move it to active/.
// ... and the runner gives that run its one-time token.
async function running(root, taskId, queue = 'opsq') {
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
import { cp } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
const config = 'configs/loops/projects/ops.json';
const args = { project:'ops', item:'A', queue:'opsq', taskId:'dev', evidence:'evidence/metrics.txt' };
let api;
async function setup(t, humanGateRequired = false) {
  const f = await project([{ id:'A', title:'Check', status:'in_progress', ...LOCAL, humanGateRequired }]);
  t.after(() => rm(f.root, {recursive:true, force:true}));
  await f.write(config, { ...await f.read(config), itemReview:'required', reviewIdentity:'host-v1' });
  return f;
}
test('plain API cannot self-attest', async t => {
  const { root } = await setup(t);
  await assert.rejects(projectItemSubmit(root, {...args, actor:'dev', hostAssignment:{}}), /Trusted review host unavailable/);
});
for (const human of [false,true]) test('host-bound public path: human=' + human, async t => {
  const { root, read, write } = await setup(t, human);
  // Replace only transport in a disposable library; no test overrides in production.
  await cp(new URL('../lib',import.meta.url), path.join(root,'lib'), {recursive:true});
  const file = path.join(root,'lib/review-host.mjs');
  await writeFile(file,(await readFile(file,'utf8')).replace(/const adapter =[\s\S]*?export const digest/,
    'export let host; export function connect(fn){ host = fn; } export const digest'));
  const { connect, digest } = await import(file);
  api = await import(path.join(root,'lib/core.mjs'));
  let response;
  connect(event => response?.(event));
  const grant = (actor, patch={}) => event => ({
    actor, consumed:true, developer:'D', reviewer:'R', receipt:randomUUID(), eventSha256:digest(event),
    result:'PASS', verification:'PASS', verificationSha256:digest('metrics ok'), localTechnical:true, ...patch
  });
  response = grant('D');
  const first = await api.projectItemSubmit(root,args);
  assert.equal(first.state,'pending_review');
  const decide = () => api.projectItemDecide(root,{...args, decision:'accept',ownerAttested:true});
  await assert.rejects(decide(),/Independent PASS/);
  response = grant('runner');
  const token = await running(root,first.reviewTaskId);
  const review = (reviewToken=token) => api.projectItemReview(root,{...args, reviewToken, actor:'R', verdict:'accept', reason:'metrics ok'});
  response = null;
  await assert.rejects(review(),/binding refused/);
  for (const patch of [{actor:'D'}, {actor:'other'}, {consumed:false}, {localTechnical:!human ? false : true, verification:'FAIL'}, {reviewer:'D'}, {result:'HOLD'}, {verification:'HOLD'}, {eventSha256:'old'}]) {
    response = grant('R',patch);
    await assert.rejects(review(),/binding refused/);
  }
  let old;
  response = e => { old = grant('R')(e); return {...old,result:'HOLD'}; };
  await assert.rejects(review(),/binding refused/);
  response = grant('D');
  const second = await api.projectItemSubmit(root,{...args,replace:true});
  response = grant('runner');
  const next = await running(root,second.reviewTaskId);
  response = () => old;
  await assert.rejects(review(),/review token/);
  await assert.rejects(review(next),/binding refused/);
  assert.deepEqual((await read('state/terminal.json')).unmet,['A']);
  response = grant('R');
  const current = await read(second.file);
  const altered = structuredClone(current);
  altered.submissions.at(-1).submittedBy.taskId = 'other';
  await write(second.file, altered);
  await assert.rejects(review(next),/Changed host review binding/);
  await write(second.file, current);
  if (!human) {
    response = grant('R',{localTechnical:false});
    await assert.rejects(review(next),/binding refused/);
    response = grant('R');
  }
  const result = await review(next);
  assert.equal(result.state,human?'awaiting_owner_decision':'accepted');
  if (human) {
    assert.deepEqual((await read('state/terminal.json')).unmet,['A']);
    await assert.rejects(decide(),/binding refused/);
    response = grant('owner');
    assert.equal((await decide()).state,'accepted');
  }
  await assert.rejects(review(next),/not pending_review/);
  assert.equal((await read(second.file)).receipts.length,1);
  assert.deepEqual((await read('state/terminal.json')).unmet,[]);
  assert.equal((await read('state/backlog.json')).items[0].status,'accepted');
});
