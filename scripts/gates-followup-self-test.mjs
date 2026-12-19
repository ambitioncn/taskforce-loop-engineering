#!/usr/bin/env node
// Human gates (follow-up): route --supersede-active under the gate lock;
// notify and replies never reviving a canceled task; raise-time project
// binding and validity matching reconciliation; acceptance refresh, requeue,
// cancel and approve closing the task's gates; revision goals from the
// effective review set; notify outcomes for closed gates.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  enqueueTask, notifyHumanInputRequests, queueCancel, queueHumanDecision, queueRequeue, queueStatus,
  reconcileProjectGates, refreshTaskAcceptance, resolveHumanInput, routeLoopMessage, taskRuntimeDirFor,
  writeAcceptanceReviews, writeFinalJudgement, writeJson, writeRevisionRequest
} from '../lib/core.mjs';

const coreUrl = pathToFileURL(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'core.mjs')).href;
const tempRoot = (tag) => mkdtemp(path.join(tmpdir(), `gates-followup-${tag}-`));
const queueDir = (root, queue, sub) => path.join(root, 'runtime/loops', queue, sub);
const gateFile = (root, queue, gateId) => path.join(queueDir(root, queue, 'human-input/gates'), `${gateId.replace(':', '.')}.json`);
const readGate = async (root, queue, gateId) => JSON.parse(await readFile(gateFile(root, queue, gateId), 'utf8'));
const exists = async (file) => readFile(file).then(() => true, () => false);
async function where(root, queue, taskId) {
  const found = [];
  for (const d of ['inbox', 'active', 'waiting', 'done', 'failed', 'canceled']) {
    if ((await readdir(queueDir(root, queue, d)).catch(() => [])).includes(`${taskId}.json`)) found.push(d);
  }
  return found;
}
async function blockedTask(root, queue, title, checkpoint = {}, taskOptions = {}) {
  const { task } = await enqueueTask(root, { queue, title, task: title, sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main', ...taskOptions });
  const dir = path.join(taskRuntimeDirFor(root, queue, task.id), 'checkpoints');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'cp1.json'), JSON.stringify({ version: 1, task_id: task.id, checkpoint_id: 'cp1', status: 'needs_human_input', blockers: ['Owner must log in'], ...checkpoint }));
  return task;
}

test('route --supersede-active racing a reply never leaves the superseded task runnable next to its replacement', async () => {
  for (let i = 0; i < 40; i += 1) {
    const root = await tempRoot('route');
    const queue = 'shared';
    const task = await blockedTask(root, queue, 'job');
    await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
    const [routed] = await Promise.all([
      routeLoopMessage(root, { route: true, confirmExecute: true, localOperator: true, supersedeActive: true, queue, message: '走 loop：换个任务' }),
      new Promise((resolve) => setTimeout(resolve, i % 8)).then(() => resolveHumanInput(root, { queue, gateId: `${task.id}:cp1`, input: 'logged in' }))
    ]);
    if (routed.action !== 'supersede_requested') continue; // the reply fully preceded the route: nothing to supersede
    assert.deepEqual(await where(root, queue, task.id), ['canceled'], `run ${i}`);
    assert.deepEqual(await readdir(queueDir(root, queue, 'inbox')), [`${routed.task.id}.json`], `run ${i}: only the replacement is queued`);
    assert.ok(['superseded', 'resolved'].includes((await readGate(root, queue, `${task.id}:cp1`)).status));
  }
});

test('a task canceled while notify runs gets no gate and no notification', async () => {
  const root = await tempRoot('notify-cancel');
  const queue = 'shared';
  const first = await blockedTask(root, queue, 'aaa first');
  await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await blockedTask(root, queue, 'bbb second');
  // The first gate's notifier cancels the second task (any concurrent cancel
  // between candidate collection and the gate write does the same).
  const scripts = await tempRoot('notify-cancel-cmd');
  const helper = path.join(scripts, 'cancel.mjs');
  const log = path.join(scripts, 'sent.log');
  await writeFile(helper, [
    "import { appendFileSync, existsSync, writeFileSync } from 'node:fs';",
    `import { queueCancel } from ${JSON.stringify(coreUrl)};`,
    'const [root, queue, taskId, marker, log, gate] = process.argv.slice(2);',
    "appendFileSync(log, gate + '\\n');",
    "if (!existsSync(marker)) { writeFileSync(marker, '1'); await queueCancel(root, queue, taskId); }"
  ].join('\n'));
  const command = `${JSON.stringify(process.execPath)} ${JSON.stringify(helper)} ${JSON.stringify(root)} ${queue} ${second.id} ${JSON.stringify(path.join(scripts, 'marker'))} ${JSON.stringify(log)} "$LOOP_HUMAN_INPUT_GATE_ID"`;
  const sent = await notifyHumanInputRequests(root, { queue, notifyCommand: command });
  const outcomes = Object.fromEntries(sent.results.map((item) => [item.taskId, item.outcome]));
  assert.equal(outcomes[first.id], 'sent');
  assert.equal(outcomes[second.id], 'task_canceled');
  assert.equal(await exists(gateFile(root, queue, `${second.id}:cp1`)), false, 'no gate for a canceled task');
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n'), [`${first.id}:cp1`], 'only the live task was notified');
  assert.deepEqual(await where(root, queue, second.id), ['canceled']);
});

test('a reply to a gate left open on a canceled task closes the gate and does not requeue the task', async () => {
  const root = await tempRoot('reply-canceled');
  const queue = 'shared';
  const task = await blockedTask(root, queue, 'job');
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  // Simulate a cancel that bypassed gate closing (an older version, a crash between the two writes).
  await rename(path.join(queueDir(root, queue, 'waiting'), `${task.id}.json`), path.join(queueDir(root, queue, 'canceled'), `${task.id}.json`));
  const reply = await resolveHumanInput(root, { queue, gateId: `${task.id}:cp1`, input: 'logged in' });
  assert.equal(reply.outcome, 'task_canceled');
  assert.equal(reply.requeued, null);
  assert.deepEqual(await where(root, queue, task.id), ['canceled']);
  const gate = await readGate(root, queue, `${task.id}:cp1`);
  assert.equal(gate.status, 'canceled');
  assert.equal(gate.reconciliation.code, 'task_canceled');
});

test('a gate for a backlogSource-only project milestone is bound to that project and survives reconciliation', async () => {
  const root = await tempRoot('backlog-source');
  const queue = 'shared';
  await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
  await mkdir(path.join(root, 'state'), { recursive: true });
  await writeFile(path.join(root, 'state/backlog.json'), JSON.stringify({ items: [{ id: 'M-7', status: 'in_progress', required: true }] }));
  await writeFile(path.join(root, 'configs/loops/projects/alpha.json'), JSON.stringify({ project: 'alpha', contractVersion: '3', queues: [{ queue }], backlogSource: 'state/backlog.json' }));
  const task = await blockedTask(root, queue, 'Do the thing', { milestone_id: 'M-7', blockers: ['Owner must enter the SMS code'] });
  const sent = await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  assert.equal(sent.results[0].outcome, 'sent');
  let gate = await readGate(root, queue, `${task.id}:cp1`);
  assert.equal(gate.project_id, 'alpha');
  assert.equal(gate.contract_version, '3');
  await queueStatus(root, queue);
  gate = await readGate(root, queue, `${task.id}:cp1`);
  assert.equal(gate.status, 'waiting_for_human');
  assert.deepEqual(await where(root, queue, task.id), ['waiting']);
});

test('a gate raised without a project binding is bound to the current contract, not canceled as stale_contract', async () => {
  const root = await tempRoot('unbound');
  const queue = 'shared';
  await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
  await mkdir(path.join(root, 'state'), { recursive: true });
  await writeFile(path.join(root, 'state/backlog.json'), JSON.stringify({ items: [{ id: 'M-7', status: 'in_progress', required: true }] }));
  await writeFile(path.join(root, 'configs/loops/projects/alpha.json'), JSON.stringify({ project: 'alpha', contractVersion: '3', queues: [{ queue }], backlogSource: 'state/backlog.json' }));
  const task = await blockedTask(root, queue, 'Do the thing', { milestone_id: 'M-7' });
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  // A gate written by an earlier version: no project, no contract version.
  const file = gateFile(root, queue, `${task.id}:cp1`);
  const raised = JSON.parse(await readFile(file, 'utf8'));
  await writeJson(file, { ...raised, project_id: null, contract_version: null, contract_hash: null });
  await reconcileProjectGates(root, { queue });
  const gate = JSON.parse(await readFile(file, 'utf8'));
  assert.equal(gate.status, 'waiting_for_human');
  assert.equal(gate.project_id, 'alpha');
  assert.equal(gate.contract_version, '3');
  assert.deepEqual(await where(root, queue, task.id), ['waiting']);
});

test('a gate for a requirement the project already marks out of scope is not raised', async () => {
  const root = await tempRoot('out-of-scope');
  const queue = 'shared';
  await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
  await writeFile(path.join(root, 'configs/loops/projects/p1.json'), JSON.stringify({ schemaVersion: 1, project: 'p1', queues: [{ queue }], backlog: [{ id: 'X-01', required: false, status: 'out_of_scope' }] }));
  const task = await blockedTask(root, queue, 'X-01', { milestone_id: 'X-01', requirement_ids: ['X-01'], blockers: ['Owner must authorize X-01'] }, { projectId: 'p1' });
  const sent = await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/false' });
  assert.equal(sent.results[0].outcome, 'not_raised');
  assert.equal(sent.results[0].reason, 'requirement_not_required');
  assert.equal(await exists(gateFile(root, queue, `${task.id}:cp1`)), false);
  assert.deepEqual(await where(root, queue, task.id), ['inbox']);
});

test('queue-acceptance-refresh moving a waiting task out of waiting closes its gate', async () => {
  const root = await tempRoot('refresh');
  const queue = 'shared';
  const { task } = await enqueueTask(root, { queue, title: 'soak', task: 'soak', sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main' });
  const dir = taskRuntimeDirFor(root, queue, task.id);
  await writeJson(path.join(dir, 'task_contract.json'), { version: 1, task_id: task.id, task_scope: 'project', risk_level: 'L1', requires_human_gate: false, constraints: { blocked_actions: [] } });
  await writeJson(path.join(dir, 'acceptance_plan.json'), { version: 1, functional_checks: [], regression_checks: [], negative_tests: [], manual_review: [], automation: [], rubric: [] });
  await writeJson(path.join(dir, 'dev_plan.json'), { version: 1, checkpoints: [{ id: 'cp1' }] });
  await writeJson(path.join(dir, 'checkpoints/cp1.json'), { version: 1, task_id: task.id, checkpoint_id: 'cp1', milestone_id: 'cp1', sequence: 1, status: 'needs_human_input', summary: 's', files_changed: ['a'], verification: ['v'], blockers: ['Owner must approve the paid plan'], risks: [] });
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  assert.deepEqual(await where(root, queue, task.id), ['waiting']);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await writeJson(path.join(dir, 'checkpoints/cp2.json'), { version: 1, task_id: task.id, checkpoint_id: 'cp2', milestone_id: 'cp1', revises_checkpoint_id: 'cp1', sequence: 2, status: 'ready_for_acceptance', summary: 'done', files_changed: ['a'], verification: ['passed'], blockers: [], risks: [], project_completion: { status: 'accepted' } });
  const refreshed = await refreshTaskAcceptance(root, { queue, taskId: task.id });
  assert.equal(refreshed.outcome, 'refreshed');
  const moved = JSON.parse(await readFile(path.join(root, refreshed.task), 'utf8'));
  assert.equal(moved.waitingGateId, undefined);
  assert.equal(moved.waitKind, undefined);
  const gate = await readGate(root, queue, `${task.id}:cp1`);
  assert.equal(gate.status, 'superseded');
  assert.equal(gate.reconciliation.code, 'acceptance_refresh');
  assert.equal((await resolveHumanInput(root, { queue, gateId: `${task.id}:cp1`, input: 'approved' })).outcome, 'gate_not_waiting');
});

test('queue-requeue closes the task\'s waiting gate whatever directory it is requeued from', async () => {
  const root = await tempRoot('requeue');
  const queue = 'shared';
  const task = await blockedTask(root, queue, 'job');
  const file = `${task.id}.json`;
  await rename(path.join(queueDir(root, queue, 'inbox'), file), path.join(queueDir(root, queue, 'active'), file));
  assert.equal((await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' })).results[0].outcome, 'sent');
  await rename(path.join(queueDir(root, queue, 'active'), file), path.join(queueDir(root, queue, 'failed'), file));
  const requeued = await queueRequeue(root, queue, task.id, { from: 'failed' });
  assert.deepEqual(requeued.closedGates, [`${task.id}:cp1`]);
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  assert.deepEqual(await where(root, queue, task.id), ['inbox'], 'the next notify pass does not park it again');
});

test('queue-cancel cancels a waiting or failed task and closes its gate', async () => {
  const root = await tempRoot('cancel');
  const queue = 'shared';
  const waiting = await blockedTask(root, queue, 'waiting job');
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  assert.deepEqual(await where(root, queue, waiting.id), ['waiting']);
  const canceled = await queueCancel(root, queue, waiting.id, { reason: 'not needed' });
  assert.equal(canceled.from, 'waiting');
  assert.deepEqual(canceled.closedGates, [`${waiting.id}:cp1`]);
  assert.deepEqual(await where(root, queue, waiting.id), ['canceled']);
  const record = JSON.parse(await readFile(path.join(queueDir(root, queue, 'canceled'), `${waiting.id}.json`), 'utf8'));
  assert.equal(record.waitingGateId, undefined);
  assert.equal((await readGate(root, queue, `${waiting.id}:cp1`)).status, 'canceled');
  assert.equal((await resolveHumanInput(root, { queue, gateId: `${waiting.id}:cp1`, input: 'late' })).outcome, 'gate_not_waiting');

  const { task: failed } = await enqueueTask(root, { queue, title: 'failed job', task: 'failed job' });
  await rename(path.join(queueDir(root, queue, 'inbox'), `${failed.id}.json`), path.join(queueDir(root, queue, 'failed'), `${failed.id}.json`));
  assert.equal((await queueCancel(root, queue, failed.id)).from, 'failed');
  assert.deepEqual(await where(root, queue, failed.id), ['canceled']);
  await assert.rejects(queueCancel(root, queue, failed.id), /not found in cancelable state/);
});

test('approving a waiting task moves it to done and closes its gate', async () => {
  const root = await tempRoot('approve');
  const queue = 'shared';
  const task = await blockedTask(root, queue, 'job');
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  assert.deepEqual(await where(root, queue, task.id), ['waiting']);
  const decision = await queueHumanDecision(root, queue, task.id, { decision: 'approve', force: true });
  assert.equal(decision.artifact.effects.queueTransition.from, 'waiting');
  assert.deepEqual(await where(root, queue, task.id), ['done']);
  assert.equal(decision.transitionedTask.waitingGateId, undefined);
  const gate = await readGate(root, queue, `${task.id}:cp1`);
  assert.equal(gate.status, 'superseded');
  assert.equal(gate.reconciliation.code, 'human_approved');
  assert.equal((await resolveHumanInput(root, { queue, gateId: `${task.id}:cp1`, input: 'late' })).outcome, 'gate_not_waiting');
});

test('revision goals come from the reviews the judgement used, plus its reasons', async () => {
  const root = await tempRoot('revision');
  const queue = 'q';
  const taskId = 't1';
  const dir = path.join(root, 'runtime/loops', queue, 'tasks', taskId);
  const contract = { version: 1, task_id: taskId, task_scope: 'task', risk_level: 'L1', requires_human_gate: false, constraints: { blocked_actions: [] } };
  const plan = { version: 1, functional_checks: [], regression_checks: [], negative_tests: [], manual_review: [], automation: [], rubric: [] };
  await writeJson(path.join(dir, 'checkpoints/cp1.json'), { version: 1, task_id: taskId, checkpoint_id: 'cp1', milestone_id: 'cp1', sequence: 1, status: 'ready_for_acceptance', summary: 'x', files_changed: ['a'], verification: [], blockers: [], risks: [], next_action: 'n' });
  await writeJson(path.join(dir, 'checkpoints/cp1b.json'), { version: 1, task_id: taskId, checkpoint_id: 'cp1b', milestone_id: 'cp1', revises_checkpoint_id: 'cp1', sequence: 2, status: 'ready_for_acceptance', summary: 'fixed', files_changed: ['a'], verification: ['npm test passed'], blockers: [], risks: [], next_action: 'n' });
  const task = { id: taskId };
  const devPlan = { plan: { version: 1, checkpoints: [{ id: 'cp1' }, { id: 'cp2' }] }, file: 'dev', checkpointsDir: path.relative(root, path.join(dir, 'checkpoints')), reviewsDir: path.relative(root, path.join(dir, 'reviews')) };
  const reviews = await writeAcceptanceReviews(root, queue, task, { contract }, { plan }, devPlan);
  const judgement = await writeFinalJudgement(root, queue, task, { contract }, { plan }, devPlan, { count: 2 }, reviews, { dispatchStatus: 'completed' });
  assert.equal(judgement.judgement.outcome, 'needs_revision');
  assert.deepEqual(judgement.judgement.coverage.effective_review_ids, ['cp1b']);
  const revision = await writeRevisionRequest(root, queue, task, { contract }, { plan }, devPlan, judgement, reviews);
  const goals = revision.request.revision_goals;
  assert.equal(goals.some((goal) => goal.checkpoint_id === 'cp1'), false, 'the superseded cp1 failure is not a goal');
  for (const reason of judgement.judgement.reasons) {
    assert.ok(goals.some((goal) => goal.source === 'final_judgement.reason' && goal.evidence === reason), `reason kept: ${reason}`);
  }
});

test('notify reports a resolved gate as resolved, not fail_closed', async () => {
  const root = await tempRoot('notify-resolved');
  const queue = 'shared';
  const task = await blockedTask(root, queue, 'job');
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  assert.equal((await resolveHumanInput(root, { queue, gateId: `${task.id}:cp1`, input: 'logged in' })).outcome, 'resolved_and_requeued');
  const again = await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  assert.equal(again.results[0].outcome, 'resolved');
  assert.deepEqual(await where(root, queue, task.id), ['inbox']);
});

for (const directive of ['Use Loop Engineering: Replace current loop: fix the login page', '走 loop：替换当前任务：修复登录页面']) {
  test('legacy chat defaults to append and preserves gates: ' + directive, async () => {
    const { execFileSync } = await import('node:child_process');
    const cli = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
    const root = await tempRoot('preserve');
    const queue = 'shared';
    const waiting = await blockedTask(root, queue, 'protected');
    await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
    const gate = waiting.id + ':cp1';
    const before = await readGate(root, queue, gate);
    const { task } = await enqueueTask(root, { queue, title: 'active', task: 'running', sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main' });
    const file = task.id + '.json';
    await rename(path.join(queueDir(root, queue, 'inbox'), file), path.join(queueDir(root, queue, 'active'), file));
    const route = (message, ...flags) => JSON.parse(execFileSync(process.execPath, [cli, 'route-message', '--root', root,
      '--queue', queue, '--route', '--confirm-execute', '--source-channel', 'test', '--source-target', 'owner',
      '--source-account', 'main', '--source-message-id', String(message.length), '--message', message, '--json', ...flags], { cwd: root }));
    const normal = route('Use Loop Engineering: 你用loop整理一下travelos的待办', '--supersede-active');
    assert.equal(normal.action, 'enqueued');
    assert.equal(normal.task.supersedesTaskId, undefined);
    assert.equal(await exists(path.join(taskRuntimeDirFor(root, queue, task.id), 'supersede_request.json')), false);
    assert.equal(route('Use Loop Engineering: document “Replace current loop: fix login”', '--supersede-active').action, 'enqueued');
    const explicit = route(directive);
    assert.equal(explicit.supersededTaskId, task.id);
    assert.deepEqual(await where(root, queue, waiting.id), ['waiting']);
    assert.deepEqual(await readGate(root, queue, gate), before);
    assert.equal(await exists(path.join(taskRuntimeDirFor(root, queue, waiting.id), 'supersede_request.json')), false);
  });
}

test('direct chat API cannot replace active work with a stale boolean alone', async () => {
  const root = await tempRoot('legacy-api'), queue = 'shared';
  const source = { sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main' };
  const { task, file } = await enqueueTask(root, { queue, title: 'active', task: 'running', ...source });
  await rename(path.resolve(root, file), path.join(queueDir(root, queue, 'active'), path.basename(file)));
  const opts = Object.freeze({ ...source, route: true, confirmExecute: true, queue, supersedeActive: true,
    message: 'Use Loop Engineering: 你用loop整理一下travelos的待办' });
  const result = await routeLoopMessage(root, opts);
  assert.equal(result.action, 'enqueued');
  assert.equal(result.task.supersedesTaskId, undefined);
  assert.equal(await exists(path.join(taskRuntimeDirFor(root, queue, task.id), 'supersede_request.json')), false);
});

test('partial chat source or absent operator intent cannot retire waiting work', async () => {
  const root = await tempRoot('source'), queue = 'shared';
  const task = await blockedTask(root, queue, 'keep');
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  const gate = task.id + ':cp1', before = await readGate(root, queue, gate);
  const source = { sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main', sourceMessageId: 'm' };
  const request = { route: true, confirmExecute: true, supersedeActive: true, queue, message: '走 loop：替换当前任务：修复登录' };
  for (const key of Object.keys(source)) {
    for (const value of [undefined, null, '  ']) {
      await assert.rejects(routeLoopMessage(root, { ...request, ...source, [key]: value, localOperator: true }), /Incomplete conversation/);
    }
  }
  await assert.rejects(routeLoopMessage(root, request), /local operator/);
  assert.deepEqual(await where(root, queue, task.id), ['waiting']);
  assert.deepEqual(await readGate(root, queue, gate), before);
  assert.deepEqual(await readdir(queueDir(root, queue, 'inbox')), []);
});

test('duplicate chat delivery is serialized, durable and account scoped', async () => {
  const root = await tempRoot('dedup'), queue = 'q';
  const opts = { queue, route: true, confirmExecute: true, sourceChannel: 'test', sourceTarget: 'owner',
    sourceAccount: 'main', sourceMessageId: 'm1', message: 'Use Loop Engineering: prepare a task list' };
  const results = await Promise.all(Array.from({ length: 5 }, () => routeLoopMessage(root, opts)));
  assert.equal(results.filter(r => r.action === 'enqueued').length, 1);
  assert.equal(results.filter(r => r.action === 'duplicate_message').length, 4);
  assert.equal((await routeLoopMessage(root, opts)).action, 'duplicate_message');
  assert.equal((await routeLoopMessage(root, { ...opts, sourceAccount: 'other' })).action, 'enqueued');
  assert.equal((await readdir(queueDir(root, queue, 'inbox'))).length, 2);
});

test('unknown owner or multiple eligible tasks cannot be stopped by chat', async () => {
  for (const accounts of [[undefined], ['main', 'main']]) {
    const root = await tempRoot('ambiguous'), queue = 'q';
    const source = { sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main' };
    const tasks = [];
    for (const account of accounts) {
      const { task, file } = await enqueueTask(root, { ...source, sourceAccount: account, queue, title: 'work', task: 'task' });
      await rename(path.resolve(root, file), path.join(queueDir(root, queue, 'active'), path.basename(file)));
      tasks.push(task);
    }
    const result = await routeLoopMessage(root, { ...source, sourceMessageId: 'replace', queue, route: true,
      confirmExecute: true, message: '走 loop：替换当前任务：修复登录' });
    assert.equal(result.action, accounts.length === 1 ? 'enqueued' : 'ambiguous_replacement');
    for (const task of tasks) assert.equal(await exists(path.join(taskRuntimeDirFor(root, queue, task.id), 'supersede_request.json')), false);
    if (tasks.length === 2) {
      await queueCancel(root, queue, tasks[1].id, { includeActive: true });
      const replay = await routeLoopMessage(root, { ...source, sourceMessageId: 'replace', queue, route: true,
        confirmExecute: true, message: '走 loop：替换当前任务：修复登录' });
      assert.equal(replay.action, 'duplicate_message');
      assert.equal(replay.originalAction, 'ambiguous_replacement');
    }
    assert.equal(await exists(path.join(taskRuntimeDirFor(root, queue, tasks[0].id), 'supersede_request.json')), false);
  }
});

async function replacementFixture() {
  const root = await tempRoot('route-tx'), queue = 'shared';
  const source = { sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main' };
  const { task, file } = await enqueueTask(root, { queue, title: 'old', task: 'old task', ...source });
  await rename(path.resolve(root, file), path.join(queueDir(root, queue, 'active'), path.basename(file)));
  const opts = { ...source, route: true, confirmExecute: true, queue, sourceMessageId: 'replace-1', message: '走 loop：替换当前任务：修复登录' };
  const stop = path.join(taskRuntimeDirFor(root, queue, task.id), 'supersede_request.json');
  const inbox = async () => (await readdir(queueDir(root, queue, 'inbox'))).filter(f => f.endsWith('.json'));
  return { root, queue, opts, stop, inbox };
}

for (const phase of ['publish', 'stop', 'receipt', 'runner', 'receipt-requeue', 'cleanup']) {
  test('routing recovers after child exits before ' + phase, async () => {
    const { spawnSync } = await import('node:child_process');
    const { root, opts, stop, inbox } = await replacementFixture();
    // Exit without finally/lock release. Only the disposable child uses this hook.
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      import { routeLoopMessage } from ${JSON.stringify(coreUrl)};
      const phase = ${JSON.stringify(phase)};
      const op = phase === 'publish' ? 'link' : phase === 'cleanup' ? 'rm' : 'rename';
      const original = fs[op];
      fs[op] = async (from, to) => {
        const dest = (op === 'rm' ? from : to).replaceAll('\\\\', '/');
        if (phase === 'cleanup' ? dest.endsWith('/.route-intent.json') :
            phase === 'publish' ? dest.includes('/inbox/') :
            phase === 'stop' ? dest.endsWith('/supersede_request.json') :
            dest.includes('/route-receipts/') && dest.endsWith('.json')) process.exit(73);
        return original(from, to);
      };
      syncBuiltinESMExports();
      await routeLoopMessage(${JSON.stringify(root)}, ${JSON.stringify(opts)});
    `], { encoding: 'utf8', timeout: 15000 });
    assert.equal(child.status, 73, child.stderr);
    assert.equal((await inbox()).length, phase === 'publish' ? 0 : 1);
    if (phase === 'cleanup' || phase === 'receipt-requeue') {
      const old = path.basename(path.dirname(stop));
      await queueRequeue(root, opts.queue, old, { from: 'active' });
      const marker = await readFile(stop, 'utf8');
      assert.equal((await routeLoopMessage(root, opts)).action, 'duplicate_message');
      assert.deepEqual(await where(root, opts.queue, old), ['inbox']);
      assert.equal(await readFile(stop, 'utf8'), marker);
      assert.equal((await inbox()).length, 2);
      assert.equal(await exists(path.join(root, 'runtime/loops', opts.queue, '.route-intent.json')), false);
      return;
    }
    assert.equal(await exists(stop), phase === 'receipt' || phase === 'runner');
    if (phase === 'runner') {
      const { runQueueOnce } = await import('../lib/core.mjs');
      const run = await runQueueOnce(root, { queue: opts.queue, dispatcher: 'touch unexpected-dispatch', checkpointPollMs: 0, progressHeartbeatMs: 0 });
      assert.equal(run.status, 'superseded');
      assert.equal(await exists(path.join(root, 'unexpected-dispatch')), false);
      assert.equal(await exists(path.join(root, 'runtime/loops', opts.queue, '.route-intent.json')), false);
    }
    const result = await routeLoopMessage(root, opts);
    assert.equal(result.action, phase === 'publish' ? 'supersede_requested' : 'duplicate_message');
    const request = JSON.parse(await readFile(stop, 'utf8'));
    assert.deepEqual(await inbox(), [request.replacementTaskId + '.json']);
    assert.equal((await routeLoopMessage(root, opts)).action, 'duplicate_message');
  });
}

test('two simultaneous distinct requests cannot replace the same active task twice', async () => {
  const { root, opts, stop, inbox } = await replacementFixture();
  const requests = [opts, { ...opts, sourceMessageId: 'second', message: '走 loop：替换当前任务：修复搜索' }];
  const results = await Promise.all(requests.map(o => routeLoopMessage(root, o)));
  assert.deepEqual(results.map(r => r.action).sort(), ['replacement_pending', 'supersede_requested']);
  const winner = results.find(r => r.action === 'supersede_requested').task.id;
  assert.deepEqual(await inbox(), [winner + '.json']);
  assert.equal(JSON.parse(await readFile(stop, 'utf8')).replacementTaskId, winner);
  await queueCancel(root, opts.queue, path.basename(path.dirname(stop)), { includeActive: true });
  await rename(path.join(queueDir(root, opts.queue, 'inbox'), winner + '.json'),
    path.join(queueDir(root, opts.queue, 'active'), winner + '.json'));
  const replay = await routeLoopMessage(root, requests[results.findIndex(r => r.action === 'replacement_pending')]);
  assert.equal(replay.action, 'duplicate_message');
  assert.equal(replay.originalAction, 'replacement_pending');
  assert.equal(await exists(path.join(taskRuntimeDirFor(root, opts.queue, winner), 'supersede_request.json')), false);
});

for (const fault of ['latest.json', 'dev_plan.json', 'receipt']) {
  test('amendment resumes without duplicating records or plan entries after failure at ' + fault, async () => {
    const { root, opts, stop } = await replacementFixture();
    const dir = path.dirname(stop);
    await mkdir(dir, { recursive: true });
    for (const name of ['dev_plan.json', 'task_contract.json']) await writeFile(path.join(dir, name), '{}');
    const request = { ...opts, amendActive: true, message: 'Continue the current loop with this amendment: test offline mode' };
    const { spawnSync } = await import('node:child_process');
    const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
      import fs from 'node:fs/promises';
      import { syncBuiltinESMExports } from 'node:module';
      import { routeLoopMessage } from ${JSON.stringify(coreUrl)};
      const rename = fs.rename, fault = ${JSON.stringify(fault)};
      fs.rename = async (from, to) => {
        if (fault === 'receipt' ? to.includes('route-receipts') && to.endsWith('.json') : to.endsWith(fault)) process.exit(73);
        return rename(from, to);
      };
      syncBuiltinESMExports();
      await routeLoopMessage(${JSON.stringify(root)}, ${JSON.stringify(request)});
    `], { encoding: 'utf8', timeout: 15000 });
    assert.equal(child.status, 73, child.stderr);
    assert.equal((await routeLoopMessage(root, request)).action, 'duplicate_message');
    assert.deepEqual((await readdir(path.join(dir, 'amendments'))).filter(f => /^\d+\.json$/.test(f)), ['0001.json']);
    for (const name of ['dev_plan.json', 'task_contract.json']) {
      const plan = JSON.parse(await readFile(path.join(dir, name), 'utf8'));
      assert.deepEqual(plan.amendments.map(a => a.sequence), [1]);
    }
  });
}

for (const claim of ['live', 'interrupted', 'deleted', 'wrong', 'empty', 'falseClaim', 1, 99, 1.5, 'Infinity', '1', true]) {
  const fault = claim !== 'live';
  test('completion covers late amendment exactly once: ' + JSON.stringify(claim), async () => {
    const { runQueueOnce } = await import('../lib/core.mjs');
    const { default: fs } = await import('node:fs/promises');
    const { syncBuiltinESMExports } = await import('node:module');
    const root = await tempRoot('late'), queue = 'q';
    const source = { sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main' };
    const { task } = await enqueueTask(root, { ...source, queue, title: 'readme', task: 'Create file initial.txt' });
    const dir = taskRuntimeDirFor(root, queue, task.id);
    const record = path.join(dir, 'amendments', '0001.json');
    await writeFile(path.join(root, 'worker.mjs'), `
      import fs from 'node:fs';
      fs.writeFileSync('started', '1');
      while (!fs.existsSync('release')) await new Promise(r => setTimeout(r, 20));
      const plan = JSON.parse(fs.readFileSync(process.env.LOOP_DEV_PLAN_FILE));
      const version = plan.amendment_version ?? 0, id = plan.checkpoint_schema.checkpoint_id;
      fs.appendFileSync('runs', String(version));
      const scenario = ${JSON.stringify(claim)};
      if (!version || scenario === 'live') fs.writeFileSync('initial.txt', 'first');
      if (version && scenario === 'deleted') fs.unlinkSync('initial.txt');
      if (version === 1 && plan.supplemental_instructions.some(x => x.includes('offline mode'))) fs.writeFileSync('offline', scenario === 'wrong' ? 'wrong' : scenario === 'empty' ? '' : 'ok');
      fs.writeFileSync(process.env.LOOP_CHECKPOINTS_DIR + '/' + id + '.json', JSON.stringify({
        checkpoint_id: id, task_id: process.env.LOOP_TASK_ID, status: 'ready_for_acceptance', summary: 'readme complete',
        files_changed: scenario === 'falseClaim' && version ? ['initial.txt'] : ['runs'], verification: ['test: ok'], blockers: [], risks: [], next_action: 'done',
        amendment_version: version || ${JSON.stringify(['live','interrupted'].includes(claim) ? 0 : claim)},
        amendment_ack: plan.checkpoint_schema.amendment_ack
      }));
    `);
    const tick = () => runQueueOnce(root, { queue, dispatcher: 'node worker.mjs', checkpointPollMs: 0, progressHeartbeatMs: 0, timeoutMs: 12000 });
    const running = tick();
    for (let i = 0; i < 150 && !await exists(path.join(root, 'started')); i++) await new Promise(r => setTimeout(r, 30));
    assert.ok(await exists(path.join(root, 'started')));
    const amend = () => routeLoopMessage(root, { ...source, queue, route: true, confirmExecute: true, amendActive: true,
      sourceMessageId: 'a1', message: 'Continue the current loop with this amendment: test offline mode and create file offline containing ok.' });
    const original = fs.rename;
    try {
      if (fault) {
        fs.rename = async (a, b) => {
          if (b === record) throw Error('simulated amendment interruption');
          return original(a, b);
        };
        syncBuiltinESMExports();
        await assert.rejects(amend(), /simulated amendment interruption/);
        assert.equal(await exists(record), false);
      } else await amend();
    } finally {
      fs.rename = original;
      syncBuiltinESMExports();
      await writeFile(path.join(root, 'release'), '1');
    }
    const first = await running;
    assert.equal(first.status, fault ? 'project_in_progress' : 'completed');
    if (fault) {
      assert.equal(first.run.finalJudgement.outcome, 'project_in_progress');
      assert.deepEqual(await where(root, queue, task.id), ['inbox']);
      assert.equal(await exists(path.join(root, 'offline')), false);
      const second = await tick();
      if (['deleted', 'wrong', 'empty', 'falseClaim'].includes(claim)) {
        assert.equal(second.status, 'needs_revision');
        assert.match(JSON.stringify(second.run.acceptanceReviews), claim === 'deleted' ? /Required file missing/ :
          claim === 'falseClaim' ? /no observed change/ : /lacks required literal/);
        return;
      }
      assert.equal(second.status, 'completed');
      assert.equal(await readFile(path.join(root, 'initial.txt'), 'utf8'), 'first');
    }
    assert.equal((await amend()).action, 'duplicate_message');
    assert.equal((await tick()).status, 'empty');
    assert.equal(await readFile(path.join(root, 'runs'), 'utf8'), fault ? '01' : '1');
    assert.equal(await readFile(path.join(root, 'offline'), 'utf8'), 'ok');
    assert.deepEqual(await where(root, queue, task.id), ['done']);
  });
}

test('published amendment requires both the exact integer and its own acknowledgement', async () => {
  const { runQueueOnce } = await import('../lib/core.mjs');
  for (const [version, ack] of [[99, 'copy'], [1.5, 'copy'], ['1', 'copy'], [true, 'copy'],
    ['Infinity', 'copy'], [1, 'wrong'], [1, null], [1, 'copy']]) {
    const root = await tempRoot('confirm'), queue = 'q';
    const source = { sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main' };
    const { task } = await enqueueTask(root, { ...source, queue, title: 'readme', task: 'Update README and verify' });
    await routeLoopMessage(root, { ...source, queue, route: true, confirmExecute: true, amendActive: true,
      sourceMessageId: 'a1', message: 'Continue the current loop with this amendment: test offline mode.' });
    await writeFile(path.join(root, 'worker.mjs'), `
      import fs from 'node:fs';
      const plan = JSON.parse(fs.readFileSync(process.env.LOOP_DEV_PLAN_FILE));
      const s = plan.checkpoint_schema;
      if (!s.amendment_ack || s.amendment_version !== 1) throw Error('missing template acknowledgement');
      fs.writeFileSync(process.env.LOOP_CHECKPOINTS_DIR + '/' + s.checkpoint_id + '.json', JSON.stringify({
        task_id: plan.task_id, checkpoint_id: s.checkpoint_id, status: 'ready_for_acceptance',
        summary: 'readme complete', files_changed: [], verification: ['test: ok'], blockers: [], risks: [],
        next_action: 'done', amendment_version: ${JSON.stringify(version)},
        amendment_ack: ${ack === 'copy' ? 's.amendment_ack' : ack ? JSON.stringify(ack) : 'undefined'}
      }));
    `);
    const result = await runQueueOnce(root, { queue, dispatcher: 'node worker.mjs', checkpointPollMs: 0,
      progressHeartbeatMs: 0, timeoutMs: 12000 });
    const valid = version === 1 && ack === 'copy';
    assert.equal(result.status, valid ? 'completed' : 'ready_for_human_review', JSON.stringify([version, ack]));
    assert.deepEqual(await where(root, queue, task.id), [valid ? 'done' : 'failed']);
  }
});

test('amendment published after checkpoint before exit retries once, never over human review', async () => {
  const { runQueueOnce } = await import('../lib/core.mjs');
  for (const mode of ['apply', 'ignore', 'human', 'badAck']) {
    const root = await tempRoot('before-exit'), queue = 'q';
    const source = { sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main', queue };
    const { task } = await enqueueTask(root, { ...source, title: 'readme', task: 'Update README' });
    await writeFile(path.join(root, 'worker.mjs'), `
      import fs from 'node:fs';
      import { routeLoopMessage } from ${JSON.stringify(coreUrl)};
      const s = JSON.parse(fs.readFileSync(process.env.LOOP_DEV_PLAN_FILE)).checkpoint_schema;
      const mode = '${mode}';
      const version = mode === 'badAck' ? 1 : mode === 'ignore' ? 0 : s.amendment_version;
      fs.writeFileSync(process.env.LOOP_CHECKPOINTS_DIR + '/' + s.checkpoint_id + '.json', JSON.stringify({
        checkpoint_id: s.checkpoint_id, task_id: process.env.LOOP_TASK_ID, status: 'ready_for_acceptance',
        summary: 'done', verification: ['test: ok'], files_changed: [], blockers: [], risks: [],
        next_action: mode === 'human' ? 'human review' : 'done', amendment_version: version,
        amendment_ack: mode === 'badAck' ? 'wrong' : s.amendment_ack
      }));
      if (!s.amendment_version) await routeLoopMessage(process.cwd(), { ...${JSON.stringify(source)}, route: true,
        confirmExecute: true, amendActive: true, sourceMessageId: 'late', message: 'Continue the current loop with this amendment: test offline mode.' });
    `);
    const tick = () => runQueueOnce(root, { queue, dispatcher: 'node worker.mjs', checkpointPollMs: 0, progressHeartbeatMs: 0 });
    const retry = mode === 'apply' || mode === 'ignore';
    assert.equal((await tick()).status, retry ? 'project_in_progress' : 'ready_for_human_review', mode);
    const file = path.join(queueDir(root, queue, retry ? 'inbox' : 'failed'), task.id + '.json');
    assert.equal(JSON.parse(await readFile(file)).amendmentCount, 1);
    if (retry) assert.equal((await tick()).status, mode === 'apply' ? 'completed' : 'ready_for_human_review', mode);
    assert.equal((await tick()).status, 'empty');
  }
});
