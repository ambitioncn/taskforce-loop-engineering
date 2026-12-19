// "Continue the project" from a conversation starts a backlog item (a task
// bound to it), the same item relay would start, instead of a broad task.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { routeLoopMessage } from '../lib/core.mjs';

const source = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main', sourceMessageId: 'm1' };
const ready = { status: 'ready', autoRun: true, scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false };

async function workspace(t, items, { autostart = true, projects = ['app'], ledger = { status: 'in_progress' } } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'chat-relay-')); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
  await mkdir(path.join(root, 'state'), { recursive: true });
  for (const project of projects) {
    await writeFile(path.join(root, `configs/loops/projects/${project}.json`), JSON.stringify({ schemaVersion: 1, project, type: 'web_app', goal: 'g', queues: [{ queue: 'q', kind: 'standard', ...(autostart ? { autostart: true } : {}) }], backlogSource: `state/${project}-backlog.json`, acceptanceLedger: `state/${project}-ledger.json` }));
    if (ledger) await writeFile(path.join(root, `state/${project}-ledger.json`), JSON.stringify(ledger));
    await writeFile(path.join(root, `state/${project}-backlog.json`), JSON.stringify({ items }));
  }
  let delivery = 0;
  const route = (message, extra = {}) => routeLoopMessage(root, { queue: 'q', route: true, confirmExecute: true, supersedeActive: true, message, ...source, sourceMessageId: 'm' + (++delivery), ...extra });
  const inbox = async () => Promise.all((await readdir(path.join(root, 'runtime/loops/q/inbox')).catch(() => [])).map(async (f) => JSON.parse(await readFile(path.join(root, 'runtime/loops/q/inbox', f), 'utf8'))));
  return { root, route, inbox };
}

const items = [
  { id: 'login', title: 'Login page', task: 'Build the login page.', ...ready },
  { id: 'orders', title: 'Order list', task: 'Build the order list.', ...ready, dependsOn: ['login'] },
  { id: 'pay', title: 'Payments', task: 'Wire payments.', ...ready, humanGateRequired: true }
];

test('"continue the project" starts the next item as a bound relay task; again, it changes nothing', async (t) => {
  const { route, inbox } = await workspace(t, items);
  const started = await route('走 loop：继续项目 app');
  assert.equal(started.action, 'project_item_started', JSON.stringify(started));
  assert.equal(started.itemId, 'login');
  const [task] = await inbox();
  assert.equal(task.backlogItemId, 'login');
  assert.equal(task.projectId, 'app');
  assert.ok(task.body.startsWith('[project-relay:app/login]'));
  assert.equal(task.source.message_id, 'm1');
  const again = await route('走 loop：继续项目 app');
  assert.equal(again.action, 'project_already_running');
  assert.equal(again.itemId, 'login');
  assert.equal((await inbox()).length, 1, 'no second task, nothing superseded');
});

test('a named item starts when relay could start it, and says why when not', async (t) => {
  const { root, route } = await workspace(t, items);
  assert.equal((await route('走 loop：继续做 Payments')).reason, 'needs_person');
  assert.equal((await route('走 loop：继续 app 的 orders')).reason, 'dependencies_pending');
  const login = await route('走 loop：继续做 Login page');
  assert.equal(login.action, 'project_item_started');
  // Once its task exists (here: finished), the item is not started twice.
  const inboxDir = path.join(root, 'runtime/loops/q/inbox');
  const [file] = await readdir(inboxDir);
  await mkdir(path.join(root, 'runtime/loops/q/done'), { recursive: true });
  await rename(path.join(inboxDir, file), path.join(root, 'runtime/loops/q/done', file));
  const named = await route('走 loop：继续做 Login page');
  assert.equal(named.action, 'project_item_not_startable');
  assert.equal(named.reason, 'has_task');
  assert.ok(named.taskId);
});

test('nothing startable is reported item by item; a request with new work stays an ordinary task', async (t) => {
  const { route, inbox } = await workspace(t, [{ ...items[2] }, { id: 'later', title: 'Later', task: 'x', status: 'planned' }]);
  const none = await route('走 loop：继续项目 app');
  assert.equal(none.action, 'project_no_startable_item');
  assert.deepEqual(none.waiting, { needs_person: ['pay'], not_ready: ['later'] });
  const work = await route('走 loop：继续 app，顺便加一个导出功能');
  assert.equal(work.action, 'enqueued');
  const [task] = await inbox();
  assert.equal(task.backlogItemId, undefined);
});

test('without a project name, the queue\'s one relay project is meant only when the message says project or names an item', async (t) => {
  const { route, inbox } = await workspace(t, items);
  assert.equal((await route('走 loop：继续')).action, 'enqueued', 'a bare continue is not taken over');
  const { route: route2 } = await workspace(t, items);
  assert.equal((await route2('走 loop：继续项目')).action, 'project_item_started');
  assert.equal((await inbox()).length, 1);
});

test('projects whose relay does not run on the queue are routed as before', async (t) => {
  const { route, inbox } = await workspace(t, items, { autostart: false });
  assert.equal((await route('走 loop：继续项目 app')).action, 'enqueued');
  assert.equal((await inbox())[0].backlogItemId, undefined);
});

test('relay must be able to carry the item on: an in-progress ledger and a full source, else routed as before', async (t) => {
  for (const ledger of [null, { status: 'planned' }]) {
    const { route, inbox } = await workspace(t, items, { ledger });
    assert.equal((await route('走 loop：继续项目 app')).action, 'enqueued', JSON.stringify(ledger));
    assert.equal((await inbox())[0].backlogItemId, undefined);
  }
  const { route } = await workspace(t, items);
  assert.equal((await route('走 loop：继续项目 app', { sourceMessageId: undefined })).action, 'enqueued', 'no message id');
  const done = await workspace(t, items, { ledger: { status: 'accepted' } });
  assert.equal((await done.route('走 loop：继续项目 app')).action, 'project_complete');
});

test('short new work, refusals and questions are not taken for "continue"', async () => {
  const { continueProjectRequest } = await import('../lib/core.mjs');
  const spec = { project: 'app' };
  const list = [...items, { id: 'on', title: 'x' }, { id: 'a', title: 'y' }];
  for (const message of ['走 loop：继续项目，部署', '继续项目，停下', '继续项目吗', '继续 app 项目，跑测试', 'continue the app project, no', '继续项目，上线', 'continue app and deploy it', '继续项目？', '继续项目 ❌', 'continue the project 🛑', '🤔 继续项目']) {
    assert.equal(continueProjectRequest(message, spec, list), null, message);
  }
  for (const message of ['走 loop：继续项目 app', '走 loop 继续项目 app', '走 loop，继续项目', '请走 loop：继续 app', 'Use Loop Engineering to continue the app project', 'Use Loop Engineering: keep going on app', 'continue with the login page please', '继续做 Order list', '好的，继续项目', 'ok, continue the project', 'continue the project, thanks', '继续项目 👍', 'carry on with the project', 'go ahead and continue the project', '继续完成项目', '谢谢，继续项目', 'thanks, continue the project']) {
    assert.ok(continueProjectRequest(message, spec, list), message);
  }
  assert.equal(continueProjectRequest('keep going on app', spec, list).named, null, 'a filler-word id is not a name');
  assert.equal(continueProjectRequest('continue a project', spec, list), null, '"a" is not an item and not the project');
});

test('"continue" preserves multiple broad tasks; others are left alone; a waiting question is pointed to', async (t) => {
  const { enqueueTask } = await import('../lib/core.mjs');
  const { root, route, inbox } = await workspace(t, items);
  // This conversation's broad project tasks: one running, one queued that never ran.
  const running = await enqueueTask(root, { queue: 'q', title: 'broad', task: 'work on app', projectId: 'app', ...source });
  await mkdir(path.join(root, 'runtime/loops/q/active'), { recursive: true });
  await rename(path.join(root, 'runtime/loops/q/inbox', path.basename(running.file)), path.join(root, 'runtime/loops/q/active', path.basename(running.file)));
  const queued = await enqueueTask(root, { queue: 'q', title: 'broad 2', task: 'more on app', projectId: 'app', ...source });
  // An unrelated task of the same conversation (another project, nothing).
  const unrelated = await enqueueTask(root, { queue: 'q', title: 'essay', task: 'write an essay', ...source });
  const replaced = await route('走 loop：替换当前任务：继续项目');
  assert.equal(replaced.action, 'project_already_running');
  const left = await inbox();
  assert.ok(left.some(task => task.id === unrelated.task.id));
  assert.ok(left.some(task => task.id === queued.task.id));
  assert.ok(!left.some(task => task.backlogItemId === 'login'));
  await assert.rejects(readFile(path.join(root, 'runtime/loops/q/tasks', running.task.id, 'supersede_request.json')), { code: 'ENOENT' });
  // Another conversation's project task is left alone.
  const other = await route('走 loop：继续项目 app', { sourceTarget: 'chat:2' });
  assert.equal(other.action, 'project_already_running');
  // A task waiting for an answer: point to the question.
  const { root: root2, route: route2 } = await workspace(t, items);
  const waiting = await enqueueTask(root2, { queue: 'q', title: 'item', task: '[project-relay:app/login]\nx', projectId: 'app', backlogItemId: 'login', ...source });
  await mkdir(path.join(root2, 'runtime/loops/q/waiting'), { recursive: true });
  await writeFile(path.join(root2, 'runtime/loops/q/waiting', path.basename(waiting.file)), JSON.stringify({ ...waiting.task, waitingGateId: 'g1', status: 'needs_human_input' }));
  await rm(path.join(root2, 'runtime/loops/q/inbox', path.basename(waiting.file)));
  const asked = await route2('走 loop：继续项目 app');
  assert.equal(asked.action, 'project_waiting_for_answer');
  assert.equal(asked.gateId, 'g1');
});

test('an unreadable task file does not break routing; concurrent continues over a running broad task start the item once', async (t) => {
  const { enqueueTask } = await import('../lib/core.mjs');
  const { root, route, inbox } = await workspace(t, items);
  await mkdir(path.join(root, 'runtime/loops/q/done'), { recursive: true });
  await writeFile(path.join(root, 'runtime/loops/q/done/old.json'), '{broken');
  assert.equal((await route('走 loop：修一下 app 的登录 bug')).action, 'enqueued', 'an ordinary message still routes');
  const { root: root2, route: route2, inbox: inbox2 } = await workspace(t, items);
  const broad = await enqueueTask(root2, { queue: 'q', title: 'broad', task: 'work on app', projectId: 'app', ...source });
  await mkdir(path.join(root2, 'runtime/loops/q/active'), { recursive: true });
  await rename(path.join(root2, 'runtime/loops/q/inbox', path.basename(broad.file)), path.join(root2, 'runtime/loops/q/active', path.basename(broad.file)));
  assert.equal((await route2('走 loop：继续项目 app')).action, 'project_already_running');
  const results = await Promise.all([1, 2, 3].map((n) => route2('走 loop：替换当前任务：继续项目 app', { sourceMessageId: 'c' + n })));
  assert.equal(results.filter((r) => r.action === 'project_item_started').length, 1, JSON.stringify(results.map((r) => r.action)));
  const queued = await inbox2();
  assert.equal(queued.filter((task) => task.backlogItemId === 'login').length, 1);
  const canceled = await readdir(path.join(root2, 'runtime/loops/q/canceled'));
  for (const file of canceled) assert.notEqual(JSON.parse(await readFile(path.join(root2, 'runtime/loops/q/canceled', file), 'utf8')).backlogItemId, 'login', 'the item task is never canceled');
});

test('concurrent "continue" requests start an item once', async (t) => {
  const { route, inbox } = await workspace(t, items);
  const results = await Promise.all([1, 2, 3, 4].map((n) => route('走 loop：继续项目 app', { sourceMessageId: 'm' + n })));
  assert.equal(results.filter((r) => r.action === 'project_item_started').length, 1, JSON.stringify(results.map((r) => r.action)));
  assert.equal((await inbox()).length, 1);
});

test('a replaced task\'s notice says the item took over; without --supersede-active nothing is replaced; own waiting questions are pointed to', async (t) => {
  const { enqueueTask, notifyTerminalTasks } = await import('../lib/core.mjs');
  const { root, route } = await workspace(t, items);
  const broad = await enqueueTask(root, { queue: 'q', title: 'broad', task: 'work on app', projectId: 'app', ...source });
  // Routed without --supersede-active: the broad task stays, nothing new starts.
  const kept = await route('走 loop：继续项目 app', { supersedeActive: false });
  assert.equal(kept.action, 'project_already_running');
  const started = await route('走 loop：替换当前任务：继续项目 app');
  assert.equal(started.action, 'project_item_started');
  assert.deepEqual(started.replacedTaskIds, [broad.task.id]);
  const canceled = JSON.parse(await readFile(path.join(root, 'runtime/loops/q/canceled', path.basename(broad.file)), 'utf8'));
  assert.equal(canceled.replacedBy.itemId, 'login');
  const notices = await notifyTerminalTasks(root, { queue: 'q', dryRun: true, language: 'zh' });
  const message = notices.results.map((entry) => entry.message ?? '').join('\n');
  assert.match(message, /由项目条目接手/);
  assert.doesNotMatch(message, /重新入队：/);
  // This conversation's own broad task waiting for an answer is not replaced.
  const { root: root2, route: route2 } = await workspace(t, items);
  const asking = await enqueueTask(root2, { queue: 'q', title: 'broad', task: 'work on app', projectId: 'app', ...source });
  await mkdir(path.join(root2, 'runtime/loops/q/waiting'), { recursive: true });
  await writeFile(path.join(root2, 'runtime/loops/q/waiting', path.basename(asking.file)), JSON.stringify({ ...asking.task, waitingGateId: 'g2', status: 'needs_human_input' }));
  await rm(path.join(root2, 'runtime/loops/q/inbox', path.basename(asking.file)));
  const answer = await route2('走 loop：继续项目 app');
  assert.equal(answer.action, 'project_waiting_for_answer');
  assert.equal(answer.gateId, 'g2');
});

test('a dangling task file does not break "continue"; a stopped broad task\'s record names the item that took over', async (t) => {
  const { symlink } = await import('node:fs/promises');
  const { root, route } = await workspace(t, items);
  await mkdir(path.join(root, 'runtime/loops/q/done'), { recursive: true });
  await symlink(path.join(root, 'nowhere.json'), path.join(root, 'runtime/loops/q/done/stale.json'));
  const started = await route('走 loop：继续项目 app');
  assert.equal(started.action, 'project_item_started', JSON.stringify(started));
  const { enqueueTask } = await import('../lib/core.mjs');
  const { root: root2, route: route2 } = await workspace(t, items);
  const broad = await enqueueTask(root2, { queue: 'q', title: 'broad', task: 'work on app', projectId: 'app', ...source });
  await mkdir(path.join(root2, 'runtime/loops/q/active'), { recursive: true });
  await rename(path.join(root2, 'runtime/loops/q/inbox', path.basename(broad.file)), path.join(root2, 'runtime/loops/q/active', path.basename(broad.file)));
  const replaced = await route2('走 loop：替换当前任务：继续项目 app');
  const stop = JSON.parse(await readFile(path.join(root2, 'runtime/loops/q/tasks', broad.task.id, 'supersede_request.json'), 'utf8'));
  assert.equal(stop.kind, 'replaced');
  assert.equal(stop.replacementTaskId, replaced.taskId);
});

test('relay retries failed stop publication before marking the active task canceled', async t => {
  const { enqueueTask, runQueueOnce } = await import('../lib/core.mjs');
  const { default: fs } = await import('node:fs/promises');
  const { syncBuiltinESMExports } = await import('node:module');
  const { existsSync } = await import('node:fs');
  const { root, route, inbox } = await workspace(t, items);
  const { task } = await enqueueTask(root, { queue: 'q', title: 'broad', task: 'work on app', projectId: 'app', ...source });
  const q = path.join(root, 'runtime/loops/q');
  const stop = path.join(q, 'tasks', task.id, 'supersede_request.json');
  await writeFile(path.join(root, 'worker.mjs'), "import fs from 'node:fs';fs.writeFileSync('started','1');setTimeout(()=>fs.writeFileSync('unexpected','1'),4000)");
  const running = runQueueOnce(root, { queue: 'q', dispatcher: 'node worker.mjs', checkpointPollMs: 0, progressHeartbeatMs: 0, timeoutMs: 12000 });
  for (let i = 0; i < 150 && !existsSync(path.join(root, 'started')); i++) await new Promise(r => setTimeout(r, 30));
  assert.ok(existsSync(path.join(root, 'started')));
  const go = () => route('走 loop：替换当前任务：继续项目 app', { sourceMessageId: 'relay-stop' });
  const original = fs.rename;
  try {
    fs.rename = async (a, b) => {
      if (b === stop) throw new Error('simulated stop write failure');
      return original(a, b);
    };
    syncBuiltinESMExports();
    await assert.rejects(go(), /simulated stop write failure/);
    assert.ok(existsSync(path.join(q, 'active', task.id + '.json')));
  } finally {
    fs.rename = original;
    syncBuiltinESMExports();
  }
  assert.equal((await go()).action, 'duplicate_message');
  const outcome = await running;
  assert.equal(outcome.status, 'superseded');
  assert.equal(existsSync(path.join(root, 'unexpected')), false);
  const queued = await inbox();
  assert.equal(queued.length, 1);
  assert.equal(JSON.parse(await readFile(stop, 'utf8')).replacementTaskId, queued[0].id);
});
