// A client's change request: one message drafts a proposal, the requesting
// conversation confirms it once, and the runner applies it (PRD, backlog,
// unmet lists) when the project's queues are idle, never replacing the
// conversation's running work.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rename, rm, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { routeLoopMessage, writeTaskContract, queueSchedulerTick, projectChangeShow, projectRelayAdvice, projectStatus } from '../lib/core.mjs';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'loop-engineering.mjs');
const run = promisify(execFile);
const conv = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main', sourceMessageId: 'm1' };
const other = { sourceChannel: 'feishu', sourceTarget: 'chat:2', sourceAccount: 'main', sourceMessageId: 'm9' };
const ready = { status: 'ready', autoRun: true, scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false };
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));

async function workspace(t, { prdFile } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-change-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const put = async (file, value) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value, null, 2)); };
  await put('configs/loops/projects/p.json', { schemaVersion: 1, project: 'p', type: 'web_app', goal: 'g', queues: [{ queue: 'q', kind: 'standard', autostart: true }], backlogSource: 'docs/backlog.json', acceptanceLedger: 'docs/ledger.json', relayStatusReconciliation: true, ...(prdFile ? { prdFile } : {}) });
  await put('docs/backlog.json', { items: [
    { id: 'A', title: 'Login', task: 'Build login.', status: 'completed', ...ready, status_: undefined },
    { id: 'B', title: 'Checkout', task: 'Build checkout.', ...ready },
    { id: 'C', title: 'Points', task: 'Build points redemption.', ...ready, dependsOn: ['B'] }
  ].map((item) => ({ ...item, status: item.id === 'A' ? 'completed' : item.status })) });
  await put('docs/ledger.json', { status: 'in_progress', unmet: ['B', 'C'] });
  await put('docs/PRD.md', '# 商城 PRD\n\n## 1 范围\n登录、下单、积分。\n');
  // Different chat turns have different transport IDs. Pass a fixed
  // source explicitly to simulate a redelivery.
  let messageNumber = 0;
  const route = (message, source = { ...conv, sourceMessageId: 'm' + ++messageNumber }) => routeLoopMessage(root, { queue: 'q', route: true, confirmExecute: true, supersedeActive: true, message, ...source });
  const queueFiles = async (subdir) => (await readdir(path.join(root, 'runtime/loops/q', subdir)).catch(() => [])).filter((file) => file.endsWith('.json'));
  return { root, put, route, queueFiles };
}

test('redelivery of a change request creates one draft per conversation and message', async t => {
  const f = await workspace(t);
  const message = '走 loop：需求变更 p：增加支付页面';
  const pair = await Promise.all([f.route(message, conv), f.route(message, conv)]);
  assert.deepEqual(pair.map(r => r.action).sort(), ['change_requested', 'duplicate_message']);
  assert.equal(pair[0].draftTaskId, pair[1].draftTaskId);
  assert.equal((await f.route(message, conv)).id, 'CR-001');
  assert.equal((await f.queueFiles('inbox')).length, 1);
  assert.equal((await f.route(message, { ...conv, sourceAccount: 'other' })).id, 'CR-002');
  assert.equal((await f.route(message, { ...conv, sourceMessageId: 'new' })).id, 'CR-003');
});

test('Feishu escapes in a project name: a new change request and the replies to it', async t => {
  const f = await workspace(t);
  const spec = await readJson(path.join(f.root, 'configs/loops/projects/p.json'));
  // Two projects on the queue, so the name must decide.
  await f.put('configs/loops/projects/ops-t_b.v2.json', { ...spec, project: 'ops-t_b.v2' });
  const text = 'file\\_name 保持原样';
  const created = await f.route(`走 loop：需求变更 ops\\-t\\_b\\.v2：${text}`);
  assert.deepEqual([created.action, created.project], ['change_requested', 'ops-t_b.v2']);
  const record = await readJson(path.join(f.root, 'runtime/loops/projects/ops-t_b.v2/changes', `${created.id}.json`));
  assert.equal(record.request, text);
  const reply = (verb, source) => f.route(`LOOP CR ops\\-t\\_b\\.v2：${created.id.replace('-', '\\-')} ${verb}`, source);
  assert.equal((await reply('show')).action, 'change_shown');
  assert.equal((await reply('cancel', other)).action, 'change_refused');
  assert.equal((await reply('cancel')).action, 'change_canceled');
  // Only Feishu escapes names, and an unknown name stays part of the request.
  const message = '走 loop：需求变更 ops\\-t\\_b\\.v2：加导出';
  const slack = await f.route(message, { ...conv, sourceChannel: 'slack', sourceMessageId: 's1' }).catch(() => null);
  assert.notEqual(slack?.action, 'change_requested');
  await rm(path.join(f.root, 'configs/loops/projects/p.json'));
  const named = await f.route('走 loop：需求变更 login\\_page：加导出');
  assert.equal((await readJson(path.join(f.root, 'runtime/loops/projects/ops-t_b.v2/changes', `${named.id}.json`))).request, 'login\\_page：加导出');
});

test('redelivery resumes an incomplete change after a draft rules write failed', async t => {
  const f = await workspace(t);
  const message = '走 loop：需求变更 p：增加支付页面';
  const changes = path.join(f.root, 'runtime/loops/projects/p/changes');
  const rules = path.join(changes, 'CR-001.rules.md');
  await mkdir(rules, { recursive:true });
  assert.equal((await f.route(message, conv)).action, 'change_refused');
  const record = path.join(changes, 'CR-001.json');
  assert.equal((await readJson(record)).draftTask, undefined);
  await rmdir(rules);
  const resumed = await f.route(message, conv);
  assert.equal(resumed.action, 'change_requested');
  assert.equal(resumed.id, 'CR-001');
  assert.equal((await readJson(record)).draftTask.taskId, resumed.draftTaskId);
  assert.equal((await f.route(message, conv)).action, 'duplicate_message');
  assert.deepEqual(await f.queueFiles('inbox'), [resumed.draftTaskId + '.json']);
  assert.deepEqual((await readdir(changes)).filter(name => name.endsWith('.json')), ['CR-001.json']);
});

test('redelivery rebinds an already published draft when the final record write was lost', async t => {
  const f = await workspace(t);
  const message = '走 loop：需求变更 p：增加支付页面';
  const first = await f.route(message, conv);
  const file = 'runtime/loops/projects/p/changes/CR-001.json';
  const { draftTask, ...incomplete } = await readJson(path.join(f.root, file));
  await f.put(file, incomplete);
  const name = first.draftTaskId + '.json';
  await rename(path.join(f.root, 'runtime/loops/q/inbox', name), path.join(f.root, 'runtime/loops/q/active', name));
  const replay = await f.route(message, conv);
  assert.equal(replay.draftTaskId, first.draftTaskId);
  assert.deepEqual((await readJson(path.join(f.root, file))).draftTask, draftTask);
  assert.deepEqual(await f.queueFiles('inbox'), []);
});

for (const retry of ['same queue', 'different queue', 'original queue removed', 'legacy record']) {
  test('recover an interrupted draft registration with ' + retry, async t => {
    const f = await workspace(t);
    const config = 'configs/loops/projects/p.json';
    const spec = await readJson(path.join(f.root, config));
    const queues = ['q', 'other'].map(queue => ({ queue, kind:'standard', autostart:true }));
    await f.put(config, { ...spec, queues });
    const message = '走 loop：需求变更 p：优化结算页面';
    const first = await f.route(message, conv);
    assert.equal(first.action, 'change_requested');
    const file = 'runtime/loops/projects/p/changes/CR-001.json';
    const { draftTask, ...incomplete } = await readJson(path.join(f.root, file));
    assert.equal(draftTask.taskId, first.draftTaskId);
    if (retry === 'legacy record') delete incomplete.draftQueue;
    await f.put(file, incomplete);
    if (retry === 'original queue removed' || retry === 'legacy record') {
      await f.put(config, { ...spec, queues:queues.slice(1) });
    }
    const source = { ...conv, queue:retry === 'same queue' ? 'q' : 'other' };
    const second = await f.route(message, source);
    assert.equal(second.draftTaskId, first.draftTaskId);
    assert.equal(second.queue, 'q');
    assert.deepEqual((await readJson(path.join(f.root, file))).draftTask, draftTask);
    assert.equal((await f.route(message, source)).action, 'duplicate_message');
    assert.deepEqual(await f.queueFiles('inbox'), [first.draftTaskId + '.json']);
    const other = path.join(f.root, 'runtime/loops/other/inbox');
    assert.deepEqual(await readdir(other).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return [];
    }), []);
  });
}

for (const interrupted of [false, true]) test('retry after adding a second auto-start queue, interrupted=' + interrupted, async t => {
  const f = await workspace(t);
  const message = '走 loop：需求变更 p：增加支付页面';
  const route = () => f.route(message, { ...conv, queue:'chat' });
  const first = await route();
  assert.equal(first.action, 'change_requested');
  const record = 'runtime/loops/projects/p/changes/CR-001.json';
  if (interrupted) {
    const { draftTask, ...incomplete } = await readJson(path.join(f.root, record));
    await f.put(record, incomplete);
  }
  const config = 'configs/loops/projects/p.json';
  const spec = await readJson(path.join(f.root, config));
  spec.queues.push({ queue:'other', kind:'standard', autostart:true });
  await f.put(config, spec);
  const replay = await route();
  assert.equal(replay.draftTaskId, first.draftTaskId);
  assert.equal(replay.queue, 'q');
  assert.equal((await route()).action, 'duplicate_message');
  assert.deepEqual(await f.queueFiles('inbox'), [first.draftTaskId + '.json']);
  const fresh = await f.route(message, { ...conv, queue:'chat', sourceMessageId:'different' });
  assert.equal(fresh.action, 'change_refused');
  assert.match(fresh.reason, /several queues/);
});

// The drafting task "runs": it writes the proposal and finishes.
async function draftFinishes(f, record, proposal) {
  const dir = path.join(f.root, 'runtime/loops/q/tasks', record.draftTask.taskId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'change-proposal.json'), JSON.stringify(proposal));
  await mkdir(path.join(f.root, 'runtime/loops/q/done'), { recursive: true });
  const file = `${record.draftTask.taskId}.json`;
  await rename(path.join(f.root, 'runtime/loops/q/inbox', file), path.join(f.root, 'runtime/loops/q/done', file));
}
const changeRecord = (f, id = 'CR-001') => readJson(path.join(f.root, 'runtime/loops/projects/p/changes', `${id}.json`));
const proposal = (extra = {}) => ({
  version: 1, project: 'p', changeId: 'CR-001', summary: '下单页增加发票抬头，取消积分兑换',
  prd: { file: 'docs/PRD.md', content: '# 商城 PRD\n\n## 1 范围\n登录、下单（含发票抬头）。\n\n## 2 发票\n下单时可选发票抬头。\n' },
  add: [{ id: 'D', title: 'Invoice title', task: 'Let the order page pick an invoice title.', acceptance: ['the title is saved with the order'], dependsOn: ['B'], ...ready }],
  modify: [{ id: 'B', set: { acceptance: ['an order can be placed', 'the invoice title field is shown'] } }],
  cancel: [{ id: 'C', reason: 'the client dropped points' }],
  running: [{ id: 'B', amendment: 'Also show the invoice title field on the order page.' }],
  notes: [],
  ...extra
});

test('a change request drafts a proposal without replacing the running item, then applies once confirmed and idle', async (t) => {
  const f = await workspace(t);
  // An item task of this conversation is running.
  await f.put('runtime/loops/q/active/relay-b.json', { id: 'relay-b', queue: 'q', status: 'running', title: 'Checkout', body: '[project-relay:p/B]\nBuild checkout.', projectId: 'p', backlogItemId: 'B', source: { channel: 'feishu', target: 'chat:1', account: 'main', message_id: 'm0' }, enqueuedAt: '2026-01-01T00:00:00Z' });
  const requested = await f.route('走 loop：需求变更 p：客户要在下单页增加发票抬头选择，另外取消积分兑换功能。');
  assert.equal(requested.action, 'change_requested', JSON.stringify(requested));
  assert.equal(requested.id, 'CR-001');
  assert.deepEqual(await f.queueFiles('active'), ['relay-b.json'], 'the running item is not replaced');
  const record = await changeRecord(f);
  assert.equal(record.request, '客户要在下单页增加发票抬头选择，另外取消积分兑换功能。');
  const draft = await readJson(path.join(f.root, 'runtime/loops/q/inbox', `${record.draftTask.taskId}.json`));
  assert.ok(draft.body.startsWith('[change-request:p/CR-001]'));
  assert.equal(draft.projectId, undefined, 'not a project task');
  assert.equal(draft.source.target, 'chat:1');
  assert.equal((await writeTaskContract(f.root, 'q', draft)).contract.risk_level, 'L1');
  assert.equal((await f.route('LOOP CR p:CR-001 confirm')).action, 'change_refused', 'still drafting');

  await draftFinishes(f, record, proposal());
  const shown = await f.route('LOOP CR p:CR-001 show');
  assert.equal(shown.phase, 'proposed');
  assert.deepEqual(shown.problems, []);
  assert.ok(shown.summary.some((line) => /adds: D Invoice title/.test(line)));
  assert.ok(shown.summary.some((line) => /drops: C/.test(line)));
  assert.equal(shown.prdDiff.file, 'docs/PRD.md');
  assert.deepEqual((await projectRelayAdvice(f.root)).filter((entry) => entry.code.startsWith('change_')).map((entry) => entry.code), ['change_awaiting_confirmation']);
  assert.ok((await projectStatus(f.root, { project: 'p' })).needsAttention.includes('change_awaiting_confirmation'));

  const refused = await f.route('LOOP CR p:CR-001 confirm', other);
  assert.equal(refused.action, 'change_refused');
  assert.match(refused.reason, /another conversation/);

  // Confirmed while the item task runs: it gets the change now; files wait.
  // As Feishu rich text sends it, with the hyphen escaped.
  const confirmed = await f.route('LOOP CR p:CR\\-001 确认');
  assert.equal(confirmed.action, 'change_confirmed', JSON.stringify(confirmed));
  assert.deepEqual(confirmed.amendedTasks.map((entry) => entry.taskId), ['relay-b']);
  const amendment = await readJson(path.join(f.root, 'runtime/loops/q/tasks/relay-b/amendments/latest.json'));
  assert.match(amendment.instruction, /^Change CR-001: Also show the invoice title field/);
  assert.equal((await readJson(path.join(f.root, 'docs/backlog.json'))).items.length, 3, 'files not changed under a running task');

  // The item task finishes; the next scheduler tick applies the change.
  await mkdir(path.join(f.root, 'runtime/loops/q/done'), { recursive: true });
  await rename(path.join(f.root, 'runtime/loops/q/active/relay-b.json'), path.join(f.root, 'runtime/loops/q/done/relay-b.json'));
  const tick = await queueSchedulerTick(f.root, { queue: 'q', dispatcher: 'true', planOnly: false, quiet: true });
  assert.equal(tick.changeRequests?.[0]?.applied?.[0]?.status, 'applied', JSON.stringify(tick.changeRequests));
  const backlog = await readJson(path.join(f.root, 'docs/backlog.json'));
  const byId = Object.fromEntries(backlog.items.map((item) => [item.id, item]));
  assert.equal(byId.D.addedBy, 'CR-001');
  assert.deepEqual(byId.B.acceptance, ['an order can be placed', 'the invoice title field is shown']);
  assert.equal(byId.B.status, 'ready', 'a modification never changes status');
  assert.equal(byId.C.status, 'cancelled');
  assert.deepEqual((await readJson(path.join(f.root, 'docs/ledger.json'))).unmet, ['B', 'D']);
  const prd = await readFile(path.join(f.root, 'docs/PRD.md'), 'utf8');
  assert.match(prd, /## 2 发票/);
  assert.match(prd, /## 变更记录\n\n- CR-001（\d{4}-\d{2}-\d{2}）：下单页增加发票抬头，取消积分兑换/);
  const applied = await changeRecord(f);
  assert.equal(applied.status, 'applied');
  assert.match(await readFile(path.join(f.root, applied.receipt.backups['docs/PRD.md']), 'utf8'), /积分/, 'the old PRD is backed up');
  assert.ok(applied.receipt.reconciledAt, 'the amendment it sent is reconciled');
  assert.equal((await projectStatus(f.root, { project: 'p' })).consistency.reconciliation.required, false);
});

test('a proposal that breaks the rules is not applied, and says why', async (t) => {
  const f = await workspace(t);
  await f.route('走 loop：需求变更 p：改一下');
  const record = await changeRecord(f);
  await draftFinishes(f, record, proposal({
    prd: { file: 'configs/loops/projects/p.json', content: '{}' },
    add: [{ id: 'B', title: 'dup', task: 'dup', ...ready }, { id: 'E', title: 'Ship', task: 'Ship it.', status: 'ready', autoRun: true, scope: 'production', externalActionsAllowed: true, humanGateRequired: false }],
    modify: [{ id: 'A', set: { task: 'redo' } }, { id: 'B', set: { autoRun: false } }],
    cancel: [{ id: 'A' }],
    running: []
  }));
  const refused = await f.route('LOOP CR p:CR-001 confirm');
  assert.equal(refused.action, 'change_refused');
  for (const reason of [/new item B already exists/, /new item E must be/, /item A is already completed/, /autoRun of item B cannot be changed/, /cancel: item A is already completed/, /not a PRD document/]) assert.match(refused.reason, reason);
  assert.equal((await changeRecord(f)).status, 'drafting', 'nothing was confirmed');
  assert.equal((await readJson(path.join(f.root, 'docs/backlog.json'))).items.length, 3);
});

test('revise drafts again with the feedback; cancel drops it; the CLI confirms only at a terminal', async (t) => {
  const f = await workspace(t);
  await f.route('走 loop：需求变更：增加导出功能');
  const record = await changeRecord(f);
  assert.equal(record.project, 'p', 'the queue\'s one project is meant');
  await draftFinishes(f, record, proposal({ cancel: [], running: [] }));
  const revised = await f.route('LOOP CR p:CR-001 revise 导出也要支持 Excel');
  assert.equal(revised.action, 'change_redrafting', JSON.stringify(revised));
  const again = await changeRecord(f);
  assert.equal(again.revisions.length, 1);
  assert.equal(again.revisions[0].feedback, '导出也要支持 Excel');
  assert.notEqual(again.draftTask.taskId, record.draftTask.taskId);
  const draft = await readJson(path.join(f.root, 'runtime/loops/q/inbox', `${again.draftTask.taskId}.json`));
  assert.match(draft.body, /This is a revision/);
  await assert.rejects(run(process.execPath, [cli, 'project-change', '--root', f.root, '--project', 'p', '--id', 'CR-001', '--confirm']), (error) => /interactive terminal/.test(error.stderr + error.stdout));
  const canceled = await f.route('LOOP CR p:CR-001 cancel');
  assert.equal(canceled.status, 'canceled');
  assert.deepEqual(await f.queueFiles('inbox'), [], 'the drafting task is canceled too');
  const { stdout } = await run(process.execPath, [cli, 'project-change', '--root', f.root, '--project', 'p']);
  assert.match(stdout, /CR-001 canceled/);
});

test('a proposal changed after confirmation is not applied', async (t) => {
  const f = await workspace(t);
  await f.put('runtime/loops/q/active/other.json', { id: 'other', queue: 'q', status: 'running', title: 'x', body: 'x' });
  await f.route('走 loop：需求变更 p：加发票');
  const record = await changeRecord(f);
  await draftFinishes(f, record, proposal({ cancel: [], running: [] }));
  assert.equal((await f.route('LOOP CR p:CR-001 confirm')).action, 'change_confirmed');
  const confirmed = await changeRecord(f);
  await writeFile(path.join(f.root, confirmed.proposalFile), JSON.stringify(proposal({ add: [], cancel: [{ id: 'B' }], running: [] })));
  await rm(path.join(f.root, 'runtime/loops/q/active/other.json'));
  await queueSchedulerTick(f.root, { queue: 'q', dispatcher: 'true', planOnly: false, quiet: true });
  const failed = await changeRecord(f);
  assert.equal(failed.status, 'failed');
  assert.match(failed.failure, /changed or disappeared after confirmation/);
  assert.equal((await readJson(path.join(f.root, 'docs/backlog.json'))).items.find((item) => item.id === 'B').status, 'ready');
  assert.ok((await projectRelayAdvice(f.root)).some((entry) => entry.code === 'change_failed'));
  assert.equal((await projectChangeShow(f.root, { project: 'p', id: 'CR-001' })).phase, 'failed');
});

test('a loop worker cannot request, confirm, revise or cancel a change', async (t) => {
  const f = await workspace(t);
  await f.route('走 loop：需求变更 p：加发票');
  const record = await changeRecord(f);
  await draftFinishes(f, record, proposal({ cancel: [], running: [] }));
  const saved = process.env.LOOP_TASK_ID;
  process.env.LOOP_TASK_ID = 'some-worker-task';
  try {
    for (const message of ['LOOP CR p:CR-001 confirm', 'LOOP CR p:CR-001 cancel', 'LOOP CR p:CR-001 revise more']) {
      const refused = await routeLoopMessage(f.root, { queue: 'q', route: true, message });
      assert.equal(refused.action, 'change_refused', message);
      assert.match(refused.reason, /not from a loop worker/);
    }
    assert.equal((await f.route('走 loop：需求变更 p：再加一个')).action, 'change_refused');
  } finally {
    if (saved === undefined) delete process.env.LOOP_TASK_ID; else process.env.LOOP_TASK_ID = saved;
  }
  assert.equal((await changeRecord(f)).status, 'drafting');
  assert.equal((await readJson(path.join(f.root, 'docs/backlog.json'))).items.length, 3);
});

test('dropping an item others still depend on is refused; ordinary messages are not change requests', async (t) => {
  const f = await workspace(t);
  await f.route('走 loop：需求变更 p：取消下单');
  const record = await changeRecord(f);
  // C depends on B: dropping B alone would leave C waiting forever.
  await draftFinishes(f, record, proposal({ add: [], modify: [], cancel: [{ id: 'B' }], running: [], prd: null }));
  const refused = await f.route('LOOP CR p:CR-001 confirm');
  assert.match(refused.reason, /item C depends on dropped item B/);
  for (const message of ['走 loop：需求变更后，帮我跑一遍回归测试', '走 loop: change request handling is broken in api, fix it']) {
    const routed = await routeLoopMessage(f.root, { queue: 'q', route: true, confirmExecute: true, message, ...conv });
    assert.notEqual(routed.intent, 'change', message);
  }
  // A PRD must be named as one (without prdFile); an agent's instruction file never is.
  await f.put('CLAUDE.md', '# instructions\n');
  await f.route('LOOP CR p:CR-001 cancel');
  await f.route('走 loop：需求变更 p：改说明');
  const second = await changeRecord(f, 'CR-002');
  await draftFinishes(f, second, proposal({ changeId: 'CR-002', add: [], modify: [], cancel: [], running: [], prd: { file: 'CLAUDE.md', content: '# rewritten\n' } }));
  assert.match((await f.route('LOOP CR p:CR-002 confirm')).reason, /CLAUDE\.md is not named as a PRD/);
});

test('an apply that stopped part-way is restored from its backups and applied once', async (t) => {
  const f = await workspace(t);
  await f.put('runtime/loops/q/active/other.json', { id: 'other', queue: 'q', status: 'running', title: 'x', body: 'x' });
  await f.route('走 loop：需求变更 p：加发票');
  const record = await changeRecord(f);
  await draftFinishes(f, record, proposal({ cancel: [], running: [] }));
  assert.equal((await f.route('LOOP CR p:CR-001 confirm')).action, 'change_confirmed');
  // A crash after the backups and the first write: the record says applying.
  const backupDir = path.join(f.root, 'runtime/loops/projects/p/changes/CR-001-backup/docs');
  await mkdir(backupDir, { recursive: true });
  await writeFile(path.join(backupDir, 'backlog.json'), await readFile(path.join(f.root, 'docs/backlog.json')));
  const half = await readJson(path.join(f.root, 'docs/backlog.json'));
  half.items.push({ id: 'D', title: 'half', task: 'half', ...ready });
  await writeFile(path.join(f.root, 'docs/backlog.json'), JSON.stringify(half));
  const crashed = await changeRecord(f);
  await writeFile(path.join(f.root, 'runtime/loops/projects/p/changes/CR-001.json'), JSON.stringify({ ...crashed, status: 'applying', applying: { backups: { 'docs/backlog.json': 'runtime/loops/projects/p/changes/CR-001-backup/docs/backlog.json' }, created: [] } }));
  await rm(path.join(f.root, 'runtime/loops/q/active/other.json'));
  await queueSchedulerTick(f.root, { queue: 'q', dispatcher: 'true', planOnly: false, quiet: true });
  assert.equal((await changeRecord(f)).status, 'applied');
  const items = (await readJson(path.join(f.root, 'docs/backlog.json'))).items;
  assert.equal(items.filter((item) => item.id === 'D').length, 1);
  assert.equal(items.find((item) => item.id === 'D').title, 'Invoice title', 'the proposal, not the half-written item');
  assert.deepEqual((await readJson(path.join(f.root, 'docs/ledger.json'))).unmet, ['B', 'C', 'D']);
  assert.match(await readFile(path.join(f.root, 'docs/PRD.md'), 'utf8'), /## 变更记录/);
});

test('a confirmed change holds relay, stops a dropped item\'s task and gives a modified item\'s task its new wording', async (t) => {
  const f = await workspace(t);
  const task = (id, item, extra = {}) => ({ id, queue: 'q', status: 'queued', title: item, body: `[project-relay:p/${item}]\nBuild ${item}.`, projectId: 'p', backlogItemId: item, source: { channel: 'feishu', target: 'chat:1', account: 'main', message_id: 'm0' }, enqueuedAt: '2026-01-01T00:00:00Z', ...extra });
  await f.put('runtime/loops/q/active/run-b.json', task('run-b', 'B', { status: 'running' }));
  await f.put('runtime/loops/q/inbox/queued-c.json', task('queued-c', 'C', { enqueuedAt: '2026-01-01T00:01:00Z' }));
  await f.route('走 loop：需求变更 p：改需求');
  const record = await changeRecord(f);
  // Drop C (and nothing depends on it); modify B without listing it as running.
  await draftFinishes(f, record, proposal({ add: [], modify: [{ id: 'B', set: { task: 'Build checkout with invoices.' } }], cancel: [{ id: 'C' }], running: [], prd: null }));
  const confirmed = await f.route('LOOP CR p:CR-001 confirm');
  assert.equal(confirmed.action, 'change_confirmed', JSON.stringify(confirmed));
  assert.deepEqual(confirmed.stoppedTasks.map((entry) => entry.taskId), ['queued-c'], 'the dropped item\'s task does not run');
  assert.deepEqual(confirmed.amendedTasks.map((entry) => entry.taskId), ['run-b']);
  assert.match((await readJson(path.join(f.root, 'runtime/loops/q/tasks/run-b/amendments/latest.json'))).instruction, /item B now reads task: Build checkout with invoices\./);
  assert.ok((await f.queueFiles('canceled')).includes('queued-c.json'));
  // Until the change is applied, "continue the project" starts nothing.
  const held = await f.route('走 loop：继续项目 p');
  assert.equal(held.action, 'project_change_pending', JSON.stringify(held));
  assert.equal(held.change, 'CR-001');
});

test('the chat\'s own queue, a full-width colon or a lower-case id still reach the change; an empty request is answered', async (t) => {
  const f = await workspace(t);
  const fromOtherQueue = await routeLoopMessage(f.root, { queue: 'agent-tasks', route: true, confirmExecute: true, message: '走 loop：需求变更 p：加一个页面', ...conv });
  assert.equal(fromOtherQueue.action, 'change_requested', JSON.stringify(fromOtherQueue));
  assert.equal(fromOtherQueue.queue, 'q', 'the project\'s queue');
  assert.equal((await f.route('LOOP CR p：CR-001 查看')).action, 'change_shown');
  assert.equal((await f.route('LOOP CR p:cr-001 show')).action, 'change_shown');
  const empty = await f.route('走 loop：需求变更 p：');
  assert.equal(empty.action, 'change_refused');
  assert.match(empty.reason, /Say what changes/);
});

test('canceling a confirmed change runs a stopped task again and withdraws its amendments', async (t) => {
  const f = await workspace(t);
  const task = (id, item, extra = {}) => ({ id, queue: 'q', status: 'queued', title: item, body: `[project-relay:p/${item}]\nBuild ${item}.`, projectId: 'p', backlogItemId: item, source: { channel: 'feishu', target: 'chat:1', account: 'main', message_id: 'm0' }, enqueuedAt: '2026-01-01T00:00:00Z', ...extra });
  await f.put('runtime/loops/q/active/run-b.json', task('run-b', 'B', { status: 'running' }));
  await f.put('runtime/loops/q/inbox/queued-c.json', task('queued-c', 'C', { enqueuedAt: '2026-01-01T00:01:00Z' }));
  await f.route('走 loop：需求变更 p：改需求');
  const record = await changeRecord(f);
  await draftFinishes(f, record, proposal({ add: [], modify: [{ id: 'B', set: { task: 'Build checkout with invoices.' } }], cancel: [{ id: 'C' }], running: [], prd: null }));
  await f.route('LOOP CR p:CR-001 confirm');
  assert.ok((await f.queueFiles('canceled')).includes('queued-c.json'));
  const canceled = await f.route('LOOP CR p:CR-001 cancel');
  assert.equal(canceled.status, 'canceled', JSON.stringify(canceled));
  assert.deepEqual(canceled.resumedTasks, ['queued-c']);
  assert.deepEqual(canceled.withdrawnFrom, ['run-b']);
  const resumed = await readJson(path.join(f.root, 'runtime/loops/q/inbox/queued-c.json'));
  assert.equal(resumed.status, 'queued');
  assert.equal(resumed.cancelReason, undefined, 'relay carries on from it later');
  assert.match((await readJson(path.join(f.root, 'runtime/loops/q/tasks/run-b/amendments/latest.json'))).instruction, /Change CR-001 was canceled: disregard/);
  assert.equal((await projectStatus(f.root, { project: 'p' })).consistency.reconciliation.required, false, 'its amendments need no project change');
  // Relay is no longer held for it.
  assert.notEqual((await f.route('走 loop：继续项目 p')).action, 'project_change_pending');
});

test('a dropped item is not reported as unfinished work; an apply error is shown and keeps nothing hidden', async (t) => {
  const f = await workspace(t);
  const backlog = await readJson(path.join(f.root, 'docs/backlog.json'));
  backlog.items.find((item) => item.id === 'C').status = 'cancelled';
  await writeFile(path.join(f.root, 'docs/backlog.json'), JSON.stringify(backlog));
  await f.put('runtime/loops/q/canceled/old-c.json', { id: 'old-c', queue: 'q', status: 'canceled', cancelReason: 'dropped_by_change_CR-009', body: '[project-relay:p/C]\nBuild C.', projectId: 'p', backlogItemId: 'C', enqueuedAt: '2026-01-01T00:00:00Z' });
  const advice = await projectRelayAdvice(f.root);
  assert.ok(!JSON.stringify(advice).includes('"C"'), JSON.stringify(advice));
  // A confirmed change whose apply keeps failing is reported.
  await f.route('走 loop：需求变更 p：加发票');
  const record = await changeRecord(f);
  await draftFinishes(f, record, proposal({ cancel: [], running: [] }));
  await f.put('runtime/loops/q/active/other.json', { id: 'other', queue: 'q', status: 'running', title: 'x', body: 'x' });
  await f.route('LOOP CR p:CR-001 confirm');
  const confirmed = await changeRecord(f);
  await writeFile(path.join(f.root, 'runtime/loops/projects/p/changes/CR-001.json'), JSON.stringify({ ...confirmed, lastApplyError: 'EACCES: docs/backlog.json' }));
  assert.ok((await projectRelayAdvice(f.root)).some((entry) => entry.code === 'change_pending_apply' && /last apply failed/.test(entry.detail)));
  assert.ok((await projectStatus(f.root, { project: 'p' })).needsAttention.includes('change_apply_blocked'));
});

test('a change whose apply fails runs its stopped task again instead of stalling the item', async (t) => {
  const f = await workspace(t);
  const task = (id, item, extra = {}) => ({ id, queue: 'q', status: 'queued', title: item, body: `[project-relay:p/${item}]\nBuild ${item}.`, projectId: 'p', backlogItemId: item, source: { channel: 'feishu', target: 'chat:1', account: 'main', message_id: 'm0' }, enqueuedAt: '2026-01-01T00:00:00Z', ...extra });
  await f.put('runtime/loops/q/active/run-b.json', task('run-b', 'B', { status: 'running' }));
  await f.put('runtime/loops/q/active/other.json', { id: 'other', queue: 'q', status: 'running', title: 'x', body: 'x' });
  await f.route('走 loop：需求变更 p：去掉下单');
  const record = await changeRecord(f);
  // Drop C first so B has no dependents, then drop B too.
  await draftFinishes(f, record, proposal({ add: [], modify: [], cancel: [{ id: 'B' }, { id: 'C' }], running: [], prd: null }));
  const confirmed = await f.route('LOOP CR p:CR-001 confirm');
  assert.deepEqual(confirmed.stoppedTasks.map((entry) => entry.taskId), ['run-b'], JSON.stringify(confirmed));
  const saved = await changeRecord(f);
  await writeFile(path.join(f.root, saved.proposalFile), JSON.stringify(proposal({ add: [], modify: [], cancel: [{ id: 'C' }], running: [], prd: null })));
  await rm(path.join(f.root, 'runtime/loops/q/active/other.json'));
  await queueSchedulerTick(f.root, { queue: 'q', dispatcher: 'true', planOnly: false, quiet: true });
  const failed = await changeRecord(f);
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.resumedTasks, ['run-b'], 'the item carries on as it was');
  assert.ok(!(await f.queueFiles('canceled')).includes('run-b.json'));
  assert.equal((await readJson(path.join(f.root, 'docs/backlog.json'))).items.find((item) => item.id === 'B').status, 'ready');
  // Canceling the failed change does not run it a second time.
  const canceled = await f.route('LOOP CR p:CR-001 cancel');
  assert.equal(canceled.status, 'canceled');
  assert.equal(canceled.resumedTasks, undefined);
});

test('canceling tells a failed task the change is withdrawn and lists a finished one for a person', async (t) => {
  const f = await workspace(t);
  const task = (id, item, extra = {}) => ({ id, queue: 'q', status: 'queued', title: item, body: `[project-relay:p/${item}]\nBuild ${item}.`, projectId: 'p', backlogItemId: item, source: { channel: 'feishu', target: 'chat:1', account: 'main', message_id: 'm0' }, enqueuedAt: '2026-01-01T00:00:00Z', ...extra });
  await f.put('runtime/loops/q/active/run-b.json', task('run-b', 'B', { status: 'running' }));
  await f.put('runtime/loops/q/inbox/queued-c.json', task('queued-c', 'C', { enqueuedAt: '2026-01-01T00:01:00Z' }));
  await f.route('走 loop：需求变更 p：改需求');
  const record = await changeRecord(f);
  await draftFinishes(f, record, proposal({ add: [], modify: [{ id: 'B', set: { task: 'Build the NEW B.' } }, { id: 'C', set: { task: 'Build the NEW C.' } }], cancel: [], running: [], prd: null }));
  const confirmed = await f.route('LOOP CR p:CR-001 confirm');
  assert.deepEqual(confirmed.amendedTasks.map((entry) => entry.taskId).sort(), ['queued-c', 'run-b']);
  // B's task fails (it may be revised), C's finishes, before the cancel.
  await mkdir(path.join(f.root, 'runtime/loops/q/failed'), { recursive: true });
  await mkdir(path.join(f.root, 'runtime/loops/q/done'), { recursive: true });
  await rename(path.join(f.root, 'runtime/loops/q/active/run-b.json'), path.join(f.root, 'runtime/loops/q/failed/run-b.json'));
  await rename(path.join(f.root, 'runtime/loops/q/inbox/queued-c.json'), path.join(f.root, 'runtime/loops/q/done/queued-c.json'));
  const canceled = await f.route('LOOP CR p:CR-001 cancel');
  assert.deepEqual(canceled.withdrawnFrom, ['run-b'], JSON.stringify(canceled));
  assert.match((await readJson(path.join(f.root, 'runtime/loops/q/tasks/run-b/amendments/latest.json'))).instruction, /Change CR-001 was canceled: disregard/);
  assert.deepEqual(canceled.finishedWithChange.map((entry) => [entry.taskId, entry.state]), [['queued-c', 'done']]);
  const shown = await projectChangeShow(f.root, { project: 'p', id: 'CR-001' });
  assert.deepEqual(shown.finishedWithChange.map((entry) => entry.taskId), ['queued-c']);
  assert.match(shown.finishedNote, /check any work they did/);
});

const relayTask = (id, item, extra = {}) => ({ id, queue: 'q', status: 'queued', title: item, body: `[project-relay:p/${item}]\nBuild ${item}.`, projectId: 'p', backlogItemId: item, source: { channel: 'feishu', target: 'chat:1', account: 'main', message_id: 'm0' }, enqueuedAt: '2026-01-01T00:00:00Z', ...extra });

test('a failed apply does not restart the task of an item cancelled meanwhile', async (t) => {
  const f = await workspace(t);
  await f.put('runtime/loops/q/active/other.json', { id: 'other', queue: 'q', status: 'running', title: 'x', body: 'x' });
  await f.put('runtime/loops/q/inbox/queued-c.json', relayTask('queued-c', 'C'));
  await f.route('走 loop：需求变更 p：去掉积分');
  const record = await changeRecord(f);
  await draftFinishes(f, record, proposal({ add: [], modify: [{ id: 'B', set: { task: 'Build checkout v2.' } }], cancel: [{ id: 'C' }], running: [], prd: null }));
  assert.deepEqual((await f.route('LOOP CR p:CR-001 confirm')).stoppedTasks.map((entry) => entry.taskId), ['queued-c']);
  const backlog = await readJson(path.join(f.root, 'docs/backlog.json'));
  backlog.items.find((item) => item.id === 'B').status = 'accepted';
  backlog.items.find((item) => item.id === 'C').status = 'cancelled';
  await writeFile(path.join(f.root, 'docs/backlog.json'), JSON.stringify(backlog));
  await rm(path.join(f.root, 'runtime/loops/q/active/other.json'));
  await queueSchedulerTick(f.root, { queue: 'q', dispatcher: 'true', planOnly: false, quiet: true });
  const failed = await changeRecord(f);
  assert.equal(failed.status, 'failed');
  assert.deepEqual(failed.notResumed, [{ itemId: 'C', taskId: 'queued-c', reason: 'item_cancelled' }]);
  assert.ok((await f.queueFiles('canceled')).includes('queued-c.json'));
});

test('canceling a part-applied change with a missing backup touches no task and says which files to check', async (t) => {
  const f = await workspace(t);
  await f.put('runtime/loops/q/active/other.json', { id: 'other', queue: 'q', status: 'running', title: 'x', body: 'x' });
  await f.put('runtime/loops/q/inbox/queued-c.json', relayTask('queued-c', 'C'));
  await f.route('走 loop：需求变更 p：去掉积分');
  const record = await changeRecord(f);
  await draftFinishes(f, record, proposal({ add: [], modify: [], cancel: [{ id: 'C' }], running: [], prd: null }));
  await f.route('LOOP CR p:CR-001 confirm');
  const confirmed = await changeRecord(f);
  // A crash mid-apply, and its backup is gone.
  await writeFile(path.join(f.root, 'runtime/loops/projects/p/changes/CR-001.json'), JSON.stringify({ ...confirmed, status: 'applying', applying: { at: new Date().toISOString(), backups: { 'docs/backlog.json': 'runtime/loops/projects/p/changes/CR-001.backup/docs/backlog.json' }, created: [] } }));
  await rm(path.join(f.root, 'runtime/loops/q/active/other.json'));
  await queueSchedulerTick(f.root, { queue: 'q', dispatcher: 'true', planOnly: false, quiet: true });
  assert.equal((await changeRecord(f)).status, 'failed');
  const canceled = await f.route('LOOP CR p:CR-001 cancel');
  assert.equal(canceled.status, 'canceled', JSON.stringify(canceled));
  assert.deepEqual(canceled.filesNotRestored, ['docs/backlog.json']);
  assert.match(canceled.note, /backup is missing/);
  assert.match(canceled.note, /project-reconcile/, 'says how to clear its pending amendments');
  assert.equal(canceled.resumedTasks, undefined, 'no task is restarted against part-written files');
  assert.ok((await f.queueFiles('canceled')).includes('queued-c.json'));
});

test('a revision of an amended task hears the withdrawal; two changes\' amendments reconcile together', async (t) => {
  const f = await workspace(t);
  await f.put('runtime/loops/q/active/run-b.json', relayTask('run-b', 'B', { status: 'running' }));
  await f.route('走 loop：需求变更 p：改下单');
  const record = await changeRecord(f);
  await draftFinishes(f, record, proposal({ add: [], modify: [{ id: 'B', set: { task: 'Build checkout v2.' } }], cancel: [], running: [], prd: null }));
  await f.route('LOOP CR p:CR-001 confirm');
  // B's task failed and was revised into a new task.
  await mkdir(path.join(f.root, 'runtime/loops/q/failed'), { recursive: true });
  await rename(path.join(f.root, 'runtime/loops/q/active/run-b.json'), path.join(f.root, 'runtime/loops/q/failed/run-b.json'));
  await f.put('runtime/loops/q/inbox/run-b-r1.json', relayTask('run-b-r1', 'B', { revisionOf: 'run-b' }));
  const canceled = await f.route('LOOP CR p:CR-001 cancel');
  assert.deepEqual(canceled.withdrawnFrom, ['run-b', 'run-b-r1'], JSON.stringify(canceled));
  assert.match((await readJson(path.join(f.root, 'runtime/loops/q/tasks/run-b-r1/amendments/latest.json'))).instruction, /was canceled: disregard/);
  assert.equal((await projectStatus(f.root, { project: 'p' })).consistency.reconciliation.required, false);
});

test('a part-applied file changed since is not overwritten by a restore', async (t) => {
  const f = await workspace(t);
  await f.put('runtime/loops/q/active/other.json', { id: 'other', queue: 'q', status: 'running', title: 'x', body: 'x' });
  await f.put('runtime/loops/q/inbox/queued-c.json', relayTask('queued-c', 'C'));
  await f.route('走 loop：需求变更 p：去掉积分');
  const record = await changeRecord(f);
  await draftFinishes(f, record, proposal({ add: [], modify: [], cancel: [{ id: 'C' }], running: [], prd: null }));
  await f.route('LOOP CR p:CR-001 confirm');
  // A crash after the backlog was written as planned ...
  const backupDir = path.join(f.root, 'runtime/loops/projects/p/changes/CR-001-backup/docs');
  await mkdir(backupDir, { recursive: true });
  await writeFile(path.join(backupDir, 'backlog.json'), await readFile(path.join(f.root, 'docs/backlog.json')));
  const written = await readJson(path.join(f.root, 'docs/backlog.json'));
  written.items.find((item) => item.id === 'C').status = 'cancelled';
  const text = `${JSON.stringify(written, null, 2)}\n`;
  await writeFile(path.join(f.root, 'docs/backlog.json'), text);
  const { createHash } = await import('node:crypto');
  const planned = { 'docs/backlog.json': createHash('sha256').update(text).digest('hex') };
  const crashed = await changeRecord(f);
  await writeFile(path.join(f.root, 'runtime/loops/projects/p/changes/CR-001.json'), JSON.stringify({ ...crashed, status: 'applying', applying: { backups: { 'docs/backlog.json': 'runtime/loops/projects/p/changes/CR-001-backup/docs/backlog.json' }, created: [], planned } }));
  // ... and then a person accepted B in the file.
  written.items.find((item) => item.id === 'B').status = 'accepted';
  await writeFile(path.join(f.root, 'docs/backlog.json'), JSON.stringify(written));
  const canceled = await f.route('LOOP CR p:CR-001 cancel');
  assert.deepEqual(canceled.filesNotRestored, ['docs/backlog.json'], JSON.stringify(canceled));
  assert.equal((await readJson(path.join(f.root, 'docs/backlog.json'))).items.find((item) => item.id === 'B').status, 'accepted', 'their edit is kept');
  assert.equal(canceled.resumedTasks, undefined);
});

test('a change left part-written keeps its amendment pending when another change applies', async (t) => {
  const f = await workspace(t);
  await f.put('runtime/loops/q/active/run-b.json', relayTask('run-b', 'B', { status: 'running' }));
  await f.route('走 loop：需求变更 p：改下单');
  await draftFinishes(f, await changeRecord(f), proposal({ add: [], modify: [{ id: 'B', set: { task: 'Build checkout v2.' } }], cancel: [], running: [], prd: null }));
  await f.route('LOOP CR p:CR-001 confirm');
  const first = await changeRecord(f);
  await writeFile(path.join(f.root, 'runtime/loops/projects/p/changes/CR-001.json'), JSON.stringify({ ...first, status: 'failed', failure: 'part-written', undone: { at: new Date().toISOString(), why: 'failed', skipped: 'files part-written' } }));
  await rm(path.join(f.root, 'runtime/loops/q/active/run-b.json'));
  // An unrelated change applies.
  await f.route('走 loop：需求变更 p：加发票');
  const second = await changeRecord(f, 'CR-002');
  await draftFinishes(f, second, { ...proposal({ modify: [], cancel: [], running: [], prd: null }), changeId: 'CR-002' });
  assert.equal((await f.route('LOOP CR p:CR-002 confirm')).status, 'applied');
  const pending = (await projectStatus(f.root, { project: 'p' })).consistency.reconciliation;
  assert.equal(pending.required, true, 'CR-001\'s instruction is still guarded');
});

test('a stopped task cannot be requeued by hand while its change waits; the cancel runs it again', async (t) => {
  const f = await workspace(t);
  await f.put('runtime/loops/q/active/other.json', { id: 'other', queue: 'q', status: 'running', title: 'x', body: 'x' });
  await f.put('runtime/loops/q/inbox/queued-c.json', relayTask('queued-c', 'C'));
  await f.route('走 loop：需求变更 p：去掉积分');
  await draftFinishes(f, await changeRecord(f), proposal({ add: [], modify: [], cancel: [{ id: 'C' }], running: [], prd: null }));
  await f.route('LOOP CR p:CR-001 confirm');
  await assert.rejects(run(process.execPath, [cli, 'queue-requeue', '--root', f.root, '--queue', 'q', '--task-id', 'queued-c', '--from', 'canceled']), (error) => /Cancel the change/.test(error.stderr + error.stdout));
  assert.ok((await f.queueFiles('canceled')).includes('queued-c.json'));
  const canceled = await f.route('LOOP CR p:CR-001 cancel');
  assert.deepEqual(canceled.resumedTasks, ['queued-c']);
  assert.equal((await readJson(path.join(f.root, 'runtime/loops/q/inbox/queued-c.json'))).cancelReason, undefined, 'relay carries on from it');
});

test('a PRD that leads outside the workspace, into configs, or through a hard link is refused', async (t) => {
  const f = await workspace(t);
  const { symlink, link } = await import('node:fs/promises');
  const outside = await mkdtemp(path.join(tmpdir(), 'loop-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, 'PRD.md'), 'outside\n');
  await f.route('走 loop：需求变更 p：加发票');
  const record = await changeRecord(f);
  await draftFinishes(f, record, proposal({ cancel: [], running: [] }));
  const show = async () => (await projectChangeShow(f.root, { project: 'p', id: 'CR-001' })).problems.join('; ');
  await rm(path.join(f.root, 'docs/PRD.md'));
  await symlink(path.join(outside, 'PRD.md'), path.join(f.root, 'docs/PRD.md'));
  assert.match(await show(), /leads outside the workspace/);
  await rm(path.join(f.root, 'docs/PRD.md'));
  await symlink('../configs/loops/projects/p.json', path.join(f.root, 'docs/PRD.md'));
  assert.match(await show(), /not a PRD document/);
  await rm(path.join(f.root, 'docs/PRD.md'));
  await link(path.join(f.root, 'configs/loops/projects/p.json'), path.join(f.root, 'docs/PRD.md'));
  assert.match(await show(), /hard link/);
  assert.equal((await f.route('LOOP CR p:CR-001 confirm')).action, 'change_refused');
  assert.equal(await readFile(path.join(outside, 'PRD.md'), 'utf8'), 'outside\n');
  assert.equal((await readJson(path.join(f.root, 'configs/loops/projects/p.json'))).project, 'p');
});

test('a change keeps a linked PRD a link and keeps its mode', async (t) => {
  const f = await workspace(t);
  const { symlink, lstat: lstatFile, chmod: chmodFile, stat: statFile } = await import('node:fs/promises');
  await f.put('shared/REAL-PRD.md', '# 商城 PRD\n\n## 1 范围\n登录、下单、积分。\n');
  await chmodFile(path.join(f.root, 'shared/REAL-PRD.md'), 0o600);
  await rm(path.join(f.root, 'docs/PRD.md'));
  await symlink('../shared/REAL-PRD.md', path.join(f.root, 'docs/PRD.md'));
  await f.route('走 loop：需求变更 p：加发票');
  await draftFinishes(f, await changeRecord(f), proposal({ cancel: [], running: [] }));
  assert.equal((await f.route('LOOP CR p:CR-001 confirm')).status, 'applied');
  assert.ok((await lstatFile(path.join(f.root, 'docs/PRD.md'))).isSymbolicLink());
  assert.match(await readFile(path.join(f.root, 'shared/REAL-PRD.md'), 'utf8'), /## 2 发票/);
  assert.equal((await statFile(path.join(f.root, 'shared/REAL-PRD.md'))).mode & 0o777, 0o600);
});

test('relay does not carry on from a task of an item a change dropped', async (t) => {
  const f = await workspace(t);
  const { projectRelayResume } = await import('../lib/core.mjs');
  const backlog = await readJson(path.join(f.root, 'docs/backlog.json'));
  backlog.items.find((item) => item.id === 'B').status = 'completed';
  backlog.items.find((item) => item.id === 'C').status = 'cancelled';
  backlog.items.find((item) => item.id === 'C').dependsOn = [];
  backlog.items.push({ id: 'D', title: 'D', task: 'Build D.', ...ready });
  await writeFile(path.join(f.root, 'docs/backlog.json'), JSON.stringify(backlog));
  await f.put('runtime/loops/q/done/old-b.json', relayTask('old-b', 'B', { status: 'completed', enqueuedAt: '2026-01-01T00:00:00Z' }));
  await f.put('runtime/loops/q/done/late-c.json', relayTask('late-c', 'C', { status: 'completed', enqueuedAt: '2026-01-02T00:00:00Z' }));
  for (const id of ['old-b', 'late-c']) await f.put(`runtime/loops/q/tasks/${id}/final_judgement.json`, { outcome: 'ready_to_apply' });
  const resumed = await projectRelayResume(f.root, { queue: 'q', project: 'p' }).catch((error) => ({ error: error.message }));
  assert.equal(resumed?.itemId, 'D', JSON.stringify(resumed));
});

test('canceling one of two changes that drop an item hands its stopped task to the other', async (t) => {
  const f = await workspace(t);
  await f.put('runtime/loops/q/active/other.json', { id: 'other', queue: 'q', status: 'running', title: 'x', body: 'x' });
  await f.put('runtime/loops/q/inbox/queued-c.json', relayTask('queued-c', 'C'));
  await f.route('走 loop：需求变更 p：去掉积分');
  await draftFinishes(f, await changeRecord(f), proposal({ add: [], modify: [], cancel: [{ id: 'C' }], running: [], prd: null }));
  await f.route('LOOP CR p:CR-001 confirm');
  await f.route('走 loop：需求变更 p：还是去掉积分');
  await draftFinishes(f, await changeRecord(f, 'CR-002'), { ...proposal({ add: [], modify: [], cancel: [{ id: 'C' }], running: [], prd: null }), changeId: 'CR-002' });
  await f.route('LOOP CR p:CR-002 confirm');
  const canceled = await f.route('LOOP CR p:CR-001 cancel');
  assert.deepEqual(canceled.notResumed, [{ itemId: 'C', taskId: 'queued-c', reason: 'dropped_by_pending_change', change: 'CR-002' }], JSON.stringify(canceled));
  assert.ok((await f.queueFiles('canceled')).includes('queued-c.json'), 'it does not run on an item still being dropped');
  await assert.rejects(run(process.execPath, [cli, 'queue-requeue', '--root', f.root, '--queue', 'q', '--task-id', 'queued-c', '--from', 'canceled']), (error) => /CR-002/.test(error.stderr + error.stdout));
  assert.deepEqual((await f.route('LOOP CR p:CR-002 cancel')).resumedTasks, ['queued-c']);
});

test('a backlog linked outside the workspace, or a PRD under a dangling link, is refused', async (t) => {
  const f = await workspace(t);
  const { symlink } = await import('node:fs/promises');
  const outside = await mkdtemp(path.join(tmpdir(), 'loop-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, 'backlog.json'), await readFile(path.join(f.root, 'docs/backlog.json')));
  await rm(path.join(f.root, 'docs/backlog.json'));
  await symlink(path.join(outside, 'backlog.json'), path.join(f.root, 'docs/backlog.json'));
  await f.route('走 loop：需求变更 p：加发票');
  await draftFinishes(f, await changeRecord(f), proposal({ cancel: [], running: [] }));
  assert.match((await projectChangeShow(f.root, { project: 'p', id: 'CR-001' })).problems.join('; '), /docs\/backlog\.json leads outside the workspace/);
  assert.equal((await f.route('LOOP CR p:CR-001 confirm')).action, 'change_refused');
  // A new PRD under a link that leads nowhere.
  await rm(path.join(f.root, 'docs/backlog.json'));
  await writeFile(path.join(f.root, 'docs/backlog.json'), await readFile(path.join(outside, 'backlog.json')));
  const config = await readJson(path.join(f.root, 'configs/loops/projects/p.json'));
  await writeFile(path.join(f.root, 'configs/loops/projects/p.json'), JSON.stringify({ ...config, prdFile: 'docs/new/prd.md' }));
  await symlink(path.join(outside, 'gone'), path.join(f.root, 'docs/new'));
  const record = await changeRecord(f);
  await writeFile(path.join(f.root, record.proposalFile ?? path.join('runtime/loops/q/tasks', record.draftTask.taskId, 'change-proposal.json')), JSON.stringify(proposal({ cancel: [], running: [], prd: { file: 'docs/new/prd.md', content: '# PRD\n' } })));
  assert.match((await projectChangeShow(f.root, { project: 'p', id: 'CR-001' })).problems.join('; '), /a link that leads nowhere/);
});

test('a pending change that drops an item refuses a hand requeue of its stopped task; an untouched linked ledger is fine', async (t) => {
  const f = await workspace(t);
  const { symlink } = await import('node:fs/promises');
  await f.put('runtime/loops/q/active/other.json', { id: 'other', queue: 'q', status: 'running', title: 'x', body: 'x' });
  await f.put('runtime/loops/q/canceled/tc.json', relayTask('tc', 'C', { status: 'canceled', cancelReason: 'dropped_by_change_CR-009' }));
  await f.route('走 loop：需求变更 p：去掉积分');
  await draftFinishes(f, await changeRecord(f), proposal({ add: [], modify: [], cancel: [{ id: 'C' }], running: [], prd: null }));
  assert.equal((await f.route('LOOP CR p:CR-001 confirm')).status, 'confirmed');
  await assert.rejects(run(process.execPath, [cli, 'queue-requeue', '--root', f.root, '--queue', 'q', '--task-id', 'tc', '--from', 'canceled']), (error) => /change CR-001 drops its item C/.test(error.stderr + error.stdout));
  // A ledger linked outside that this change does not rewrite does not block it.
  const outside = await mkdtemp(path.join(tmpdir(), 'loop-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(path.join(outside, 'ledger.json'), JSON.stringify({ status: 'in_progress', unmet: ['B'] }));
  await rm(path.join(f.root, 'docs/ledger.json'));
  await symlink(path.join(outside, 'ledger.json'), path.join(f.root, 'docs/ledger.json'));
  await f.route('走 loop：需求变更 p：改下单标题');
  await draftFinishes(f, await changeRecord(f, 'CR-002'), { ...proposal({ add: [], modify: [{ id: 'B', set: { title: 'Checkout v2' } }], cancel: [], running: [], prd: null }), changeId: 'CR-002' });
  assert.deepEqual((await projectChangeShow(f.root, { project: 'p', id: 'CR-002' })).problems, []);
});

test('a PRD file that is a link leading nowhere is refused', async (t) => {
  const f = await workspace(t);
  const { symlink } = await import('node:fs/promises');
  await rm(path.join(f.root, 'docs/PRD.md'));
  await symlink(path.join(f.root, 'gone/PRD.md'), path.join(f.root, 'docs/PRD.md'));
  const config = await readJson(path.join(f.root, 'configs/loops/projects/p.json'));
  await writeFile(path.join(f.root, 'configs/loops/projects/p.json'), JSON.stringify({ ...config, prdFile: 'docs/PRD.md' }));
  await f.route('走 loop：需求变更 p：加发票');
  await draftFinishes(f, await changeRecord(f), proposal({ cancel: [], running: [] }));
  assert.match((await projectChangeShow(f.root, { project: 'p', id: 'CR-001' })).problems.join('; '), /link that leads nowhere/);
});

test('a proposal entry that is not an object is shown as a problem', async (t) => {
  const f = await workspace(t);
  await f.route('走 loop：需求变更 p：去掉积分');
  await draftFinishes(f, await changeRecord(f), proposal({ add: [null], modify: [], cancel: [{ id: 'C' }, null], running: [], prd: null }));
  const shown = await f.route('LOOP CR p:CR-001 show');
  assert.equal(shown.action, 'change_shown', JSON.stringify(shown));
  assert.match(shown.problems.join('; '), /cancel\[1\] is not an object/);
  assert.match(shown.problems.join('; '), /add\[0\] is not an object/);
  assert.equal((await f.route('LOOP CR p:CR-001 confirm')).action, 'change_refused');
});
