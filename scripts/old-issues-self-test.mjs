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
  assert.equal(again.action, 'supersede_requested', 'her own new request still replaces it');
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
