#!/usr/bin/env node
// Human gates (races): the runner's final move under the gate lock and
// closing gates of finished tasks; project binding from a checkpoint's own
// backlog_source; replies to finished or missing tasks; wait reminders, wait
// resume and overlapping notify passes against operator actions; route
// --supersede-active after a reply was already recorded.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  enqueueTask, notifyHumanInputRequests, parkQueueTask, queueCancel, queueStatus, refreshTaskAcceptance,
  resolveHumanInput, resumeParkedTask, routeLoopMessage, runQueueOnce, taskRuntimeDirFor, tickParkedTasks, writeJson
} from '../lib/core.mjs';
import { checkpointSnapshot, admitCheckpointAuthority, publishCheckpointFile } from '../lib/checkpoint-transaction.mjs';
import { withFileMutex } from '../lib/file-mutex.mjs';

// Synthetic offline checkpoints still pass through the publication fence.
async function publishFixture(file, checkpoint) {
  const dir = path.dirname(file);
  const previous = await checkpointSnapshot(dir);
  const authority = { generation: 1, attempt: (previous?.value?.lastAuthority?.attempt ?? 0) + 1, checkpointId: checkpoint.checkpoint_id };
  const admitted = await admitCheckpointAuthority(dir, previous?.revision ?? null, authority);
  await publishCheckpointFile(file, { ...authority, revision: admitted.revision }, { ...checkpoint, generation: authority.generation, attempt: authority.attempt });
}

const tempRoot = (tag) => mkdtemp(path.join(tmpdir(), `gaterace-${tag}-`));
const queueDir = (root, queue, sub) => path.join(root, 'runtime/loops', queue, sub);
const gateFile = (root, queue, gateId) => path.join(queueDir(root, queue, 'human-input/gates'), `${gateId.replace(':', '.')}.json`);
const readGate = async (root, queue, gateId) => JSON.parse(await readFile(gateFile(root, queue, gateId), 'utf8'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function where(root, queue, taskId) {
  const found = [];
  for (const d of ['inbox', 'active', 'waiting', 'done', 'failed', 'canceled']) {
    if ((await readdir(queueDir(root, queue, d)).catch(() => [])).includes(`${taskId}.json`)) found.push(d);
  }
  return found;
}
const source = { sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main' };
async function blockedTask(root, queue, title, checkpoint = {}) {
  const { task } = await enqueueTask(root, { queue, title, task: title, ...source });
  const dir = path.join(taskRuntimeDirFor(root, queue, task.id), 'checkpoints');
  await mkdir(dir, { recursive: true });
  await publishFixture(path.join(dir, 'cp1.json'), { version: 1, task_id: task.id, checkpoint_id: 'cp1', status: 'needs_human_input', blockers: ['Owner must log in'], ...checkpoint });
  return task;
}

test('the runner does not finish a task while an operator holds the gate lock; the operator move wins', async () => {
  const root = await tempRoot('finish');
  const queue = 'shared';
  const { task } = await enqueueTask(root, { queue, title: 'job', task: 'job' });
  const activeFile = path.join(queueDir(root, queue, 'active'), `${task.id}.json`);
  const canceledFile = path.join(queueDir(root, queue, 'canceled'), `${task.id}.json`);
  const run = runQueueOnce(root, { queue, dispatcher: 'sleep 1; exit 1', checkpointPollMs: 0, progressHeartbeatMs: 0 });
  for (let i = 0; i < 200 && !(await where(root, queue, task.id)).includes('active'); i += 1) await sleep(10);
  await withFileMutex(path.join(queueDir(root, queue, 'human-input'), 'gates.lock'), { timeoutMs: 5000, label: 'test' }, async () => {
    // The dispatch ends while the lock is held.
    await sleep(2500);
    // An operator cancel holding the lock: the run has not moved the task.
    assert.deepEqual(await where(root, queue, task.id), ['active']);
    await rename(activeFile, canceledFile);
    await writeJson(canceledFile, { ...task, status: 'canceled', canceledFrom: 'active' });
  });
  const result = await run;
  assert.equal(result.run.movedByOperator, true);
  assert.deepEqual(await where(root, queue, task.id), ['canceled']);
  assert.equal(JSON.parse(await readFile(canceledFile, 'utf8')).status, 'canceled');
});

test('a run that completes the task closes the gate left open on it', async () => {
  const root = await tempRoot('complete');
  const queue = 'shared';
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { publishCheckpointFile } from ${JSON.stringify(new URL('../lib/checkpoint-transaction.mjs', import.meta.url).href)};
const e = process.env;
const authority = { revision: e.LOOP_CHECKPOINT_REVISION, generation: Number(e.LOOP_CHECKPOINT_GENERATION), attempt: Number(e.LOOP_CHECKPOINT_ATTEMPT), checkpointId: e.LOOP_CHECKPOINT_ID };
await mkdir(e.LOOP_CHECKPOINTS_DIR, { recursive: true });
const plan = JSON.parse(await readFile(e.LOOP_DEV_PLAN_FILE, 'utf8'));
await publishCheckpointFile(path.join(e.LOOP_CHECKPOINTS_DIR, authority.checkpointId + '.json'), authority, { generation: authority.generation, attempt: authority.attempt, version: 1, task_id: e.LOOP_TASK_ID, checkpoint_id: authority.checkpointId, status: 'ready_for_acceptance', summary: 'Read-only inspection verified', files_changed: [], verification: [{ command: 'read-only inspection', outcome: 'passed' }], blockers: [], risks: [], next_action: 'none' });
`);
  const { task } = await enqueueTask(root, { queue, title: 'inspect', task: 'Inspect a local file, then verify.', ...source });
  const gateId = `${task.id}:asked`;
  await writeJson(gateFile(root, queue, gateId), { version: 1, gate_id: gateId, queue, task_id: task.id, checkpoint_id: 'asked', status: 'waiting_for_human' });
  const result = await runQueueOnce(root, { queue, dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  assert.equal(result.status, 'completed', JSON.stringify(result.run.finalJudgement));
  assert.deepEqual(await where(root, queue, task.id), ['done']);
  const gate = await readGate(root, queue, gateId);
  assert.equal(gate.status, 'superseded');
  assert.equal(gate.reconciliation.code, 'task_completed');
});

test("a checkpoint's own backlog_source never binds a task to another project", async () => {
  const root = await tempRoot('binding');
  const queue = 'shared';
  await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
  await mkdir(path.join(root, 'state'), { recursive: true });
  await mkdir(path.join(root, 'side'), { recursive: true });
  await writeFile(path.join(root, 'state/backlog.json'), JSON.stringify({ items: [{ id: 'A-1', status: 'in_progress', required: true }] }));
  await writeFile(path.join(root, 'side/backlog.json'), JSON.stringify({ items: [{ id: 'S-1', status: 'in_progress' }] }));
  const spec = (version) => JSON.stringify({ project: 'alpha', contractVersion: version, queues: [{ queue }], backlogSource: 'state/backlog.json' });
  await writeFile(path.join(root, 'configs/loops/projects/alpha.json'), spec('3'));
  const alpha = await blockedTask(root, queue, 'alpha: milestone A-1', { project_id: 'alpha', milestone_id: 'A-1', blockers: ['Owner must enter the SMS code for alpha'] });
  await sleep(20);
  const side = await blockedTask(root, queue, 'Unrelated side job', { milestone_id: 'S-1', backlog_source: 'side/backlog.json', blockers: ['Owner must log in to the side portal'] });
  const sent = await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  const outcomes = Object.fromEntries(sent.results.map((r) => [r.taskId, r.outcome]));
  assert.equal(outcomes[alpha.id], 'sent', 'the project task keeps its gate');
  assert.equal(outcomes[side.id], 'sent');
  assert.equal((await readGate(root, queue, `${alpha.id}:cp1`)).project_id, 'alpha');
  assert.equal((await readGate(root, queue, `${side.id}:cp1`)).project_id ?? null, null);
  // alpha's contract changes: the unrelated task is not canceled as alpha's.
  await writeFile(path.join(root, 'configs/loops/projects/alpha.json'), spec('4'));
  await queueStatus(root, queue);
  assert.equal((await readGate(root, queue, `${side.id}:cp1`)).status, 'waiting_for_human');
  assert.deepEqual(await where(root, queue, side.id), ['waiting']);
});

test('the backlogSource-only project binding still works', async () => {
  const root = await tempRoot('backlogsource');
  const queue = 'shared';
  await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
  await mkdir(path.join(root, 'state'), { recursive: true });
  await writeFile(path.join(root, 'state/backlog.json'), JSON.stringify({ items: [{ id: 'A-1', status: 'in_progress', required: true }] }));
  await writeFile(path.join(root, 'configs/loops/projects/alpha.json'), JSON.stringify({ project: 'alpha', contractVersion: '3', queues: [{ queue }], backlogSource: 'state/backlog.json' }));
  const task = await blockedTask(root, queue, 'do the thing', { milestone_id: 'A-1' });
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  const gate = await readGate(root, queue, `${task.id}:cp1`);
  assert.equal(gate.project_id, 'alpha');
  assert.equal(gate.contract_version, '3');
});

test('refreshing a failed task to done closes a gate raised while it was active; a late reply is refused', async () => {
  const root = await tempRoot('refresh');
  const queue = 'shared';
  const { task } = await enqueueTask(root, { queue, title: 'soak', task: 'soak', ...source });
  const file = `${task.id}.json`;
  const dir = taskRuntimeDirFor(root, queue, task.id);
  await writeJson(path.join(dir, 'task_contract.json'), { version: 1, task_id: task.id, task_scope: 'project', risk_level: 'L1', requires_human_gate: false, constraints: { blocked_actions: [] } });
  await writeJson(path.join(dir, 'acceptance_plan.json'), { version: 1, functional_checks: [], regression_checks: [], negative_tests: [], manual_review: [], automation: [], rubric: [] });
  await writeJson(path.join(dir, 'dev_plan.json'), { version: 1, checkpoints: [{ id: 'cp1' }] });
  await rename(path.join(queueDir(root, queue, 'inbox'), file), path.join(queueDir(root, queue, 'active'), file));
  await publishFixture(path.join(dir, 'checkpoints/cp1.json'), { version: 1, task_id: task.id, checkpoint_id: 'cp1', milestone_id: 'cp1', sequence: 1, status: 'needs_human_input', summary: 's', files_changed: ['a'], verification: ['v'], blockers: ['Owner must approve the paid plan'], risks: [] });
  assert.equal((await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' })).results[0].outcome, 'sent');
  await rename(path.join(queueDir(root, queue, 'active'), file), path.join(queueDir(root, queue, 'failed'), file));
  await sleep(20);
  await publishFixture(path.join(dir, 'checkpoints/cp2.json'), { version: 1, task_id: task.id, checkpoint_id: 'cp2', milestone_id: 'cp1', revises_checkpoint_id: 'cp1', sequence: 2, status: 'ready_for_acceptance', summary: 'done', files_changed: ['a'], verification: ['passed'], blockers: [], risks: [], project_completion: { status: 'accepted' } });
  const refreshed = await refreshTaskAcceptance(root, { queue, taskId: task.id });
  assert.equal(refreshed.status, 'completed');
  assert.equal((await readGate(root, queue, `${task.id}:cp1`)).status, 'superseded');
  const reply = await resolveHumanInput(root, { queue, gateId: `${task.id}:cp1`, input: 'approved' });
  assert.equal(reply.outcome, 'gate_not_waiting');
  assert.deepEqual(await where(root, queue, task.id), ['done']);
});

test('a reply to a gate whose task is done or gone closes the gate and requeues nothing', async () => {
  const root = await tempRoot('resolve');
  const queue = 'shared';
  const done = await blockedTask(root, queue, 'finished');
  const gone = await blockedTask(root, queue, 'removed');
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  await rename(path.join(queueDir(root, queue, 'waiting'), `${done.id}.json`), path.join(queueDir(root, queue, 'done'), `${done.id}.json`));
  await rm(path.join(queueDir(root, queue, 'waiting'), `${gone.id}.json`));
  const finished = await resolveHumanInput(root, { queue, gateId: `${done.id}:cp1`, input: 'ok' });
  assert.equal(finished.outcome, 'task_finished');
  assert.equal((await readGate(root, queue, `${done.id}:cp1`)).status, 'superseded');
  assert.deepEqual(await where(root, queue, done.id), ['done']);
  const missing = await resolveHumanInput(root, { queue, gateId: `${gone.id}:cp1`, input: 'ok' });
  assert.equal(missing.outcome, 'task_missing');
  assert.equal((await readGate(root, queue, `${gone.id}:cp1`)).status, 'canceled');
  assert.deepEqual(await where(root, queue, gone.id), []);
  assert.equal((await readdir(queueDir(root, queue, 'inbox'))).length, 0);
});

test('a cancel during a wait reminder send leaves the task only in canceled/', async () => {
  const root = await tempRoot('tick');
  const queue = 'shared';
  const { task } = await enqueueTask(root, { queue, title: 'job', task: 'job', ...source });
  await parkQueueTask(root, { queue, taskId: task.id, kind: 'external_condition', reason: 'waiting for vendor' });
  const tick = tickParkedTasks(root, { queue, notifyCommand: 'sleep 1; true' });
  await sleep(400);
  assert.equal((await queueCancel(root, queue, task.id)).from, 'waiting');
  const result = await tick;
  assert.equal(result.results[0].outcome, 'sent');
  assert.deepEqual(await where(root, queue, task.id), ['canceled']);
});

test('queue-wait-resume closes the gate, so the next notify does not park the task again', async () => {
  const root = await tempRoot('resume');
  const queue = 'shared';
  const task = await blockedTask(root, queue, 'job');
  assert.equal((await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' })).results[0].outcome, 'sent');
  assert.equal((await parkQueueTask(root, { queue, taskId: task.id, kind: 'human_input', reason: 'login' })).outcome, 'parked');
  const resumed = await resumeParkedTask(root, { queue, taskId: task.id, verified: true, recoverySignal: 'owner logged in' });
  assert.equal(resumed.outcome, 'verified_and_requeued');
  assert.deepEqual(resumed.closedGates, [`${task.id}:cp1`]);
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  assert.deepEqual(await where(root, queue, task.id), ['inbox']);
  const queued = JSON.parse(await readFile(path.join(queueDir(root, queue, 'inbox'), `${task.id}.json`), 'utf8'));
  assert.equal(queued.waitingGateId, undefined);
});

test('overlapping notify passes send a gate once', async () => {
  const root = await tempRoot('double');
  const queue = 'shared';
  await blockedTask(root, queue, 'job');
  const log = path.join(root, 'sent.log');
  const cmd = `sleep 0.5; echo "$LOOP_HUMAN_INPUT_GATE_ID" >> '${log}'; true`;
  const [a, b] = await Promise.all([
    notifyHumanInputRequests(root, { queue, notifyCommand: cmd }),
    sleep(150).then(() => notifyHumanInputRequests(root, { queue, notifyCommand: cmd }))
  ]);
  assert.deepEqual(a.results.map((r) => r.outcome), ['sent']);
  assert.deepEqual(b.results.map((r) => r.outcome), ['notification_in_progress']);
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, 1);
});

test('a failed or stale notify claim is retried', async () => {
  const root = await tempRoot('retry');
  const queue = 'shared';
  const task = await blockedTask(root, queue, 'job');
  const gateId = `${task.id}:cp1`;
  assert.equal((await notifyHumanInputRequests(root, { queue, notifyCommand: 'false' })).results[0].outcome, 'failed');
  assert.equal((await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' })).results[0].outcome, 'sent');
  // A sender that crashed mid-send leaves an expired claim behind.
  const gate = await readGate(root, queue, gateId);
  await writeJson(gateFile(root, queue, gateId), { ...gate, notification: undefined, notification_record: { status: 'sending', attempts: 1, claim_id: 'x', claimed_at: '2026-01-01T00:00:00.000Z', claim_expires_at: '2026-01-01T00:01:30.000Z' } });
  assert.equal((await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' })).results[0].outcome, 'sent');
});

test('route --supersede-active supersedes a task whose reply was recorded just before', async () => {
  const root = await tempRoot('route');
  const queue = 'shared';
  const task = await blockedTask(root, queue, 'job');
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  assert.equal((await resolveHumanInput(root, { queue, gateId: `${task.id}:cp1`, input: 'logged in' })).outcome, 'resolved_and_requeued');
  const routed = await routeLoopMessage(root, { route: true, confirmExecute: true, supersedeActive: true, queue, message: '走 loop：换个任务' });
  assert.equal(routed.supersededTaskId, task.id);
  assert.deepEqual(await where(root, queue, task.id), ['canceled']);
  assert.deepEqual(await readdir(queueDir(root, queue, 'inbox')), [`${routed.task.id}.json`]);
});

test('route --supersede-active leaves a queued task that is not an unstarted answered one alone', async () => {
  const root = await tempRoot('route-queued');
  const queue = 'shared';
  const { task } = await enqueueTask(root, { queue, title: 'plain', task: 'plain', ...source });
  const routed = await routeLoopMessage(root, { route: true, confirmExecute: true, supersedeActive: true, queue, message: '走 loop：换个任务' });
  assert.equal(routed.action, 'enqueued');
  assert.deepEqual(await where(root, queue, task.id), ['inbox']);
});
