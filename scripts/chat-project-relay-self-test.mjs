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

async function workspace(t, items, { autostart = true, projects = ['app'] } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'chat-relay-')); t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
  await mkdir(path.join(root, 'state'), { recursive: true });
  for (const project of projects) {
    await writeFile(path.join(root, `configs/loops/projects/${project}.json`), JSON.stringify({ schemaVersion: 1, project, type: 'web_app', goal: 'g', queues: [{ queue: 'q', kind: 'standard', ...(autostart ? { autostart: true } : {}) }], backlogSource: `state/${project}-backlog.json` }));
    await writeFile(path.join(root, `state/${project}-backlog.json`), JSON.stringify({ items }));
  }
  const route = (message) => routeLoopMessage(root, { queue: 'q', route: true, confirmExecute: true, supersedeActive: true, message, ...source });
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
