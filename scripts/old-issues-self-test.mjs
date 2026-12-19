#!/usr/bin/env node
// Issues present since 0.16.18: a paused queue's scheduler tick in text mode,
// structured blockers in notifications, and a chat request superseding
// another conversation's task.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enqueueTask, notifyTerminalTasks, queuePause, routeLoopMessage, runQueueOnce } from '../lib/core.mjs';

const cli = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
const run = (args, cwd) => new Promise((resolve) => {
  const child = spawn(process.execPath, [cli, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('close', (code) => resolve({ code, stdout, stderr }));
});

test('a paused queue\'s scheduler tick prints that it is paused and exits 0', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-paused-tick-'));
  await queuePause(root, 'q');
  const result = await run(['queue-scheduler-tick', '--root', root, '--queue', 'q'], root);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /scheduler paused/);
  assert.match(result.stdout, /nothing runs until queue-resume/);
});

test('a structured blocker reads as text in the finished-task notification', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-blocker-text-'));
  const worker = path.join(root, 'w.mjs');
  await writeFile(worker, `import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8')); const s = plan.checkpoint_schema;
await writeFile(path.join(process.env.LOOP_CHECKPOINTS_DIR, s.checkpoint_id + '.json'), JSON.stringify({ task_id: plan.task_id, checkpoint_id: s.checkpoint_id, milestone_id: s.milestone_id, created_at: new Date().toISOString(), status: 'blocked', summary: 'needs a deploy approval', files_changed: [], verification: ['checked'], blockers: [{ action: 'deploy to production', required_authority: 'owner approval', authorization_state: 'missing', needed_when: 'now' }], risks: [], next_action: 'wait' }));`);
  await enqueueTask(root, { queue: 'q', title: 'deploy', task: 'Prepare the release, then verify.', sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' });
  await runQueueOnce(root, { queue: 'q', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  const log = path.join(root, 'sent.log');
  await notifyTerminalTasks(root, { queue: 'q', notifyCommand: `sh -c 'printf "%s\\n---\\n" "$1" >> "${log}"' x` });
  const sent = await readFile(log, 'utf8').catch(() => '');
  assert.doesNotMatch(sent, /\[object Object\]/);
  assert.match(sent, /deploy to production: owner approval/);
});

test('a chat request does not supersede another conversation\'s task; it queues behind it', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-supersede-scope-'));
  await mkdir(path.join(root, 'runtime/loops/q/waiting'), { recursive: true });
  const alice = { sourceChannel: 'feishu', sourceTarget: 'chat:alice', sourceAccount: 'alice' };
  const waiting = { id: 'alice-task', title: 'alice', body: 'x', status: 'waiting_for_human', queue: 'q', source: { channel: 'feishu', target: 'chat:alice', account: 'alice' } };
  await writeFile(path.join(root, 'runtime/loops/q/waiting/alice-task.json'), JSON.stringify(waiting));
  const bob = await routeLoopMessage(root, { route: true, confirmExecute: true, supersedeActive: true, queue: 'q', message: 'Use Loop Engineering: fix the login page, then verify', sourceChannel: 'feishu', sourceTarget: 'chat:bob', sourceAccount: 'bob' });
  assert.equal(bob.action, 'enqueued', 'queued, not superseding');
  assert.deepEqual(await readdir(path.join(root, 'runtime/loops/q/waiting')), ['alice-task.json'], "alice's task still waits for her answer");
  const again = await routeLoopMessage(root, { route: true, confirmExecute: true, supersedeActive: true, queue: 'q', message: 'Use Loop Engineering: rewrite the README, then verify', ...alice });
  assert.equal(again.action, 'enqueued', 'even the owner must resolve a waiting gate separately');
  assert.deepEqual(await readdir(path.join(root, 'runtime/loops/q/waiting')), ['alice-task.json']);
});

test('a request that queues behind another conversation\'s running task says so', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-queued-behind-'));
  await mkdir(path.join(root, 'runtime/loops/q/active'), { recursive: true });
  await writeFile(path.join(root, 'runtime/loops/q/active/cli-task.json'), JSON.stringify({ id: 'cli-task', title: 'nightly build', body: 'x', status: 'running', queue: 'q' }));
  const result = await routeLoopMessage(root, { route: true, confirmExecute: true, supersedeActive: true, queue: 'q', message: 'Use Loop Engineering: fix the login page, then verify', sourceChannel: 'feishu', sourceTarget: 'chat:bob', sourceAccount: 'bob' });
  assert.equal(result.action, 'enqueued');
  assert.deepEqual(result.queuedBehind, [{ taskId: 'cli-task', title: 'nightly build' }]);
});

test('a decision on an earlier result is archived when the task is queued again; deciding while it runs again is refused', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-decision-archive-'));
  const { queueHumanDecision, queueRequeue } = await import('../lib/core.mjs');
  const worker = path.join(root, 'w.mjs');
  await writeFile(worker, `import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8')); const s = plan.checkpoint_schema;
await writeFile(path.join(process.env.LOOP_CHECKPOINTS_DIR, s.checkpoint_id + '.json'), JSON.stringify({ task_id: plan.task_id, checkpoint_id: s.checkpoint_id, milestone_id: s.milestone_id, created_at: new Date().toISOString(), status: 'ready_for_acceptance', summary: 'done', files_changed: [], verification: ['checked'], blockers: [], risks: [], next_action: 'complete' }));`);
  const { task } = await enqueueTask(root, { queue: 'q', title: 'deploy', task: 'Deploy to production, then verify.' });
  const options = { queue: 'q', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 };
  assert.equal((await runQueueOnce(root, options)).status, 'ready_for_human_review');
  await queueHumanDecision(root, 'q', task.id, { decision: 'request_changes', comment: 'cover Windows' });
  await queueRequeue(root, 'q', task.id);
  await assert.rejects(queueHumanDecision(root, 'q', task.id, { decision: 'approve' }), /queued to run again/);
  assert.equal((await runQueueOnce(root, options)).status, 'ready_for_human_review');
  const decided = await queueHumanDecision(root, 'q', task.id, { decision: 'approve' });
  assert.ok(decided, 'the new result can be decided');
  const files = await readdir(path.join(root, 'runtime/loops/q/tasks', task.id));
  assert.ok(files.some((file) => /^human_review_decision\..+\.json$/.test(file)), 'the earlier decision is kept');
});

test('a relay task for a local item the owner marked gate-free is not gated by keywords in its text', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-relay-gate-'));
  const { writeTaskContract } = await import('../lib/core.mjs');
  const write = async (file, value) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), JSON.stringify(value)); };
  await write('configs/loops/projects/site.json', { schemaVersion: 1, project: 'site', type: 'web_app', goal: 'g', queues: [{ queue: 'q', kind: 'standard' }], backlogSource: 'state/backlog.json', terminalContract: 'state/terminal.json' });
  await write('state/backlog.json', { items: [{ id: 'P-2', title: 'Fix the code and add tests', status: 'ready', autoRun: true, scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false, task: 'Fix the failing code path and add tests.' }, { id: 'P-3', title: 'Gated', status: 'ready', scope: 'local_only', externalActionsAllowed: false, humanGateRequired: true, task: 'Fix the code.' }] });
  const relay = (id) => ({ id: `t-${id}`, title: 'x', body: `[project-relay:site/${id}]\nFix the failing code path and add tests.\nLocal-only project continuation: it authorizes no writes outside this workspace and does not satisfy project terminal acceptance.`, projectId: 'site', backlogItemId: id, queue: 'q' });
  assert.equal((await writeTaskContract(root, 'q', relay('P-2'))).contract.requires_human_gate, false);
  assert.equal((await writeTaskContract(root, 'q', relay('P-3'))).contract.requires_human_gate, true, 'an item that asks for a gate keeps it');
  const plain = { id: 't-plain', title: 'x', body: 'Fix the failing code path and add tests.', projectId: 'site', backlogItemId: 'P-2', queue: 'q' };
  assert.equal((await writeTaskContract(root, 'q', plain)).contract.requires_human_gate, true, 'only relay tasks');
});

// Put a chat task straight into a queue directory with the given fields.
const chat = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' };
async function placeTask(root, title, subdir, fields = {}) {
  const { rename } = await import('node:fs/promises');
  const { task, file } = await enqueueTask(root, { queue: 'q', title, task: `Do ${title}, then verify.`, ...chat });
  const target = path.join(root, 'runtime/loops/q', subdir, `${task.id}.json`);
  await mkdir(path.dirname(target), { recursive: true });
  await rename(path.join(root, file), target);
  await writeFile(target, JSON.stringify({ ...task, ...fields }));
  await new Promise((resolve) => setTimeout(resolve, 5));
  return task;
}
const amend = (root, message = '继续，用loop修复：改用 PostgreSQL') => routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'q', message, ...chat });
const ago = (ms) => new Date(Date.now() - ms).toISOString();

test("an amendment does not reopen an older finished task behind the conversation's waiting, gated or canceled newest task", async () => {
  for (const [subdir, fields, code] of [
    ['waiting', { status: 'waiting_for_human' }, 'newest_task_waiting_for_answer'],
    ['failed', { status: 'needs_human_input', finishedAt: ago(60_000) }, 'newest_task_waiting_for_answer'],
    ['canceled', { status: 'superseded', canceledAt: ago(60_000) }, 'newest_task_superseded'],
    ['canceled', { status: 'canceled', canceledAt: ago(60_000) }, 'newest_task_canceled']
  ]) {
    const root = await mkdtemp(path.join(tmpdir(), 'loop-amend-newest-'));
    const older = await placeTask(root, 'A', 'done', { status: 'completed', finishedAt: ago(3600_000) });
    const newest = await placeTask(root, 'B', subdir, fields);
    const result = await amend(root);
    assert.equal(result.action, 'amendment_refused', `${subdir}/${fields.status}: ${result.action}`);
    assert.equal(result.code, code);
    assert.equal(result.taskId, newest.id);
    assert.deepEqual(await readdir(path.join(root, 'runtime/loops/q/inbox')), [], 'nothing was requeued');
    assert.deepEqual(await readdir(path.join(root, 'runtime/loops/q/done')), [`${older.id}.json`]);
  }
  // The CLI says what to do, in the queue's language.
  const root = await mkdtemp(path.join(tmpdir(), 'loop-amend-newest-cli-'));
  await mkdir(path.join(root, 'configs/loops/queues'), { recursive: true });
  await writeFile(path.join(root, 'configs/loops/queues/q.json'), JSON.stringify({ queue: 'q', language: 'zh' }));
  await placeTask(root, 'A', 'done', { status: 'completed', finishedAt: ago(3600_000) });
  await placeTask(root, 'B', 'waiting', { status: 'waiting_for_human' });
  const cli = await run(['route-message', '--root', root, '--queue', 'q', '--route', '--confirm-execute', '--amend-active', '--source-channel', 'feishu', '--source-target', 'chat:1', '--source-account', 'main', '--message', '继续，用loop修复：改用 PostgreSQL'], root);
  assert.equal(cli.code, 0, cli.stderr);
  assert.match(cli.stdout, /action: amendment_refused/);
  assert.match(cli.stdout, /最新的任务正在等待回答/);
});

test('a failed task with an open question is not the finished task an amendment reopens', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-amend-gated-'));
  // Finished more recently, but waits for an answer (and is not the newest).
  const gated = await placeTask(root, 'C', 'failed', { status: 'needs_human_input', finishedAt: ago(60_000) });
  const done = await placeTask(root, 'A', 'done', { status: 'completed', finishedAt: ago(3600_000) });
  const result = await amend(root);
  assert.equal(result.action, 'finished_task_amended');
  assert.equal(result.taskId, done.id);
  assert.notEqual(result.taskId, gated.id);
});

test('two amendments at once to the same finished task keep both and requeue it once', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-amend-concurrent-'));
  const done = await placeTask(root, 'A', 'done', { status: 'completed', finishedAt: ago(60_000) });
  const results = await Promise.all([amend(root, 'continue the loop: also cover Windows'), amend(root, 'continue the loop: also cover macOS')]);
  const amendments = (await readdir(path.join(root, 'runtime/loops/q/tasks', done.id, 'amendments'))).filter((file) => /^\d{4}\.json$/.test(file)).sort();
  assert.deepEqual(amendments, ['0001.json', '0002.json'], 'neither amendment overwrote the other');
  const instructions = await Promise.all(amendments.map(async (file) => JSON.parse(await readFile(path.join(root, 'runtime/loops/q/tasks', done.id, 'amendments', file), 'utf8')).instruction));
  assert.deepEqual(instructions.map((text) => /Windows/.test(text) ? 'w' : 'm').sort(), ['m', 'w']);
  assert.deepEqual(results.map((result) => result.action).sort(), ['active_task_amended', 'finished_task_amended'], JSON.stringify(results.map((result) => result.action)));
  // The second lands on the requeued task (found queued, or after losing the requeue).
  assert.ok([undefined, 'inbox'].includes(results.find((result) => result.action === 'active_task_amended').taskSubdir));
  assert.deepEqual(await readdir(path.join(root, 'runtime/loops/q/inbox')), [`${done.id}.json`]);
});

test('a human decision racing a requeue never leaves a decision on a task queued to run again', async () => {
  const { queueHumanDecision, queueRequeue } = await import('../lib/core.mjs');
  for (let i = 0; i < 8; i += 1) {
    const root = await mkdtemp(path.join(tmpdir(), 'loop-decision-race-'));
    const task = await placeTask(root, 'A', 'failed', { status: 'ready_for_human_review', finishedAt: ago(60_000) });
    const [decided, requeued] = await Promise.allSettled([
      queueHumanDecision(root, 'q', task.id, { decision: 'reject', comment: 'no' }),
      queueRequeue(root, 'q', task.id)
    ]);
    assert.equal(requeued.status, 'fulfilled');
    const decisionFile = path.join(root, 'runtime/loops/q/tasks', task.id, 'human_review_decision.json');
    const current = await readFile(decisionFile, 'utf8').catch(() => null);
    assert.equal(current, null, `round ${i}: a decision ${decided.status} is not left on the requeued task`);
    // Refused when the requeue came first (or moved it mid-lookup).
    if (decided.status === 'rejected') assert.match(String(decided.reason?.message), /queued to run again|not found|moved while/);
  }
});
