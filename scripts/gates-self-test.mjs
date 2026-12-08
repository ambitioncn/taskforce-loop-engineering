#!/usr/bin/env node
// Human gate consistency: one deferred-only rule for raising, labelling and
// reconciling gates; completion claims that revise a review with a needed-now
// authorization; operator cancel/requeue closing the waiting gate; gates for
// checkpoints without a usable checkpoint_id; the per-queue gate lock; and
// acceptance refresh never moving active or canceled tasks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildFinalJudgement, enqueueTask, notifyHumanInputRequests, queueCancel, queueRequeue,
  queueSubdirFor, reconcileProjectGates, refreshTaskAcceptance, resolveHumanInput, taskRuntimeDirFor, writeJson
} from '../lib/core.mjs';
import { acquireFileMutex, releaseFileMutex } from '../lib/file-mutex.mjs';

import { checkpointSnapshot, checkpointTransaction, admitCheckpointAuthority, publishCheckpointFile } from "../lib/checkpoint-transaction.mjs";
async function publishFixture(file, checkpoint) {
  const dir = path.dirname(file);
  const before = await checkpointSnapshot(dir);
  // A fixture replacement models a new admission, not an uncontrolled overwrite.
  const authority = { generation: (before?.value?.authority?.generation ?? 0) + 1, attempt: 1, checkpointId: checkpoint.checkpoint_id ?? "current" };
  const admitted = await admitCheckpointAuthority(dir, before?.revision ?? null, authority);
  await publishCheckpointFile(file, { ...authority, revision: admitted.revision }, { ...checkpoint, checkpoint_id: authority.checkpointId, generation: authority.generation, attempt: authority.attempt });
}

const nowGate = { action: 'deploy', required_authority: 'production deploy approval', authorization_state: 'missing', needed_when: 'now' };
const realBlocker = { checkpoint_id: 'cp1', milestone_id: 'X-01', status: 'needs_human_input', blockers: ['Owner must provide the SMS verification code to log in'] };

async function projectQueue(backlogItems) {
  const root = await mkdtemp(path.join(tmpdir(), 'gates-self-test-'));
  const queue = 'shared';
  await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
  await writeFile(path.join(root, 'configs/loops/projects/p1.json'), JSON.stringify({ schemaVersion: 1, project: 'p1', queues: [{ queue }], backlogSource: 'backlog.json' }));
  await writeFile(path.join(root, 'backlog.json'), JSON.stringify({ items: backlogItems }));
  return { root, queue };
}
async function plainQueue() {
  return { root: await mkdtemp(path.join(tmpdir(), 'gates-self-test-')), queue: 'plain' };
}
async function blockedTask(root, queue, title, checkpointFile, checkpoint, projectId = 'p1') {
  const { task } = await enqueueTask(root, { queue, title, task: `Task ${title}`, ...(projectId ? { projectId } : {}), sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main' });
  const dir = path.join(taskRuntimeDirFor(root, queue, task.id), 'checkpoints');
  await mkdir(dir, { recursive: true });
  if (!checkpoint.checkpoint_id || checkpoint.checkpoint_id.includes('/')) {
    await writeFile(path.join(dir, checkpointFile), JSON.stringify({ task_id: task.id, ...checkpoint }));
  } else {
    await publishFixture(path.join(dir, checkpointFile), { task_id: task.id, ...checkpoint });
  }
  return task;
}
const listing = async (root, queue) => Object.fromEntries(await Promise.all(['inbox', 'active', 'waiting', 'done', 'failed', 'canceled']
  .map(async (d) => [d, await readdir(path.join(root, 'runtime/loops', queue, d)).catch(() => [])])));
const gateFile = (root, queue, gateId) => path.join(root, 'runtime/loops', queue, 'human-input', 'gates', `${gateId.replace(':', '.')}.json`);
const readGate = async (root, queue, gateId) => JSON.parse(await readFile(gateFile(root, queue, gateId), 'utf8'));

// 1. Raising and reconciling agree on "deferred-only".
test('a needs_human_input checkpoint whose only ask is a deferred gate waits for the backlog like any deferred gate', async () => {
  const checkpoint = { checkpoint_id: 'cp1', milestone_id: 'X-01', requirement_ids: ['X-01'], status: 'needs_human_input', blockers: [], deferred_gates: [nowGate] };
  const busy = await projectQueue([{ id: 'X-01', status: 'in_progress' }, { id: 'X-02', status: 'pending' }]);
  await blockedTask(busy.root, busy.queue, 'X-01', 'cp1.json', checkpoint);
  const sent = await notifyHumanInputRequests(busy.root, { queue: busy.queue, notifyCommand: '/bin/true' });
  assert.deepEqual(sent.results, [], 'not raised while unrelated safe work is actionable');
  assert.deepEqual((await listing(busy.root, busy.queue)).waiting, []);

  const idle = await projectQueue([{ id: 'X-01', status: 'in_progress' }, { id: 'X-02', status: 'blocked' }]);
  const task = await blockedTask(idle.root, idle.queue, 'X-01', 'cp1.json', checkpoint);
  const raised = await notifyHumanInputRequests(idle.root, { queue: idle.queue, notifyCommand: '/bin/true' });
  assert.equal(raised.results[0].outcome, 'sent');
  const gateId = `${task.id}:cp1`;
  assert.equal((await readGate(idle.root, idle.queue, gateId)).gate_kind, 'deferred_authorization');
  // The next pass keeps the gate it raised, and the reply is accepted.
  await notifyHumanInputRequests(idle.root, { queue: idle.queue, notifyCommand: '/bin/true' });
  assert.equal((await readGate(idle.root, idle.queue, gateId)).status, 'waiting_for_human');
  const reply = await resolveHumanInput(idle.root, { queue: idle.queue, gateId, input: 'approved', nonSecretInput: true });
  assert.equal(reply.outcome, 'resolved_and_requeued');
});

// 2. A completion claim cannot settle a project while a review it revises
// still carries an authorization needed now.
test('a completion claim does not settle the project when the review it revises carries a needed-now deferred gate', () => {
  const review = (o) => ({ status: 'accepted', taskId: 't1', checkpointRisks: [], deferredGates: [], verification: ['npm test'], ...o });
  const reviews = [
    review({ checkpointId: 'cp1', milestoneId: 'cp1', sequence: null, checkpointCreatedAt: null, deferredGates: [nowGate] }),
    review({ checkpointId: 'cp2', milestoneId: 'cp1', revisesCheckpointId: 'cp1', sequence: 2, checkpointCreatedAt: '2026-01-02T00:00:00Z', projectCompletion: { status: 'accepted' } })
  ];
  const judgement = buildFinalJudgement({ task_id: 't1', task_scope: 'project', requires_human_gate: false }, { rubric: [], automation: [] },
    { checkpoints: [{ id: 'cp1' }] }, { count: 2 }, { reviews }, { dispatchStatus: 'completed' });
  assert.deepEqual(judgement.coverage.effective_review_ids, ['cp1', 'cp2']);
  assert.notEqual(judgement.outcome, 'ready_to_apply');
  assert.equal(judgement.outcome, 'project_in_progress');
});

// 3. Operator cancel/requeue close the task's waiting gate.
test('queue-requeue --from waiting supersedes the gate: notify does not park the task again and a late reply is refused', async () => {
  const { root, queue } = await plainQueue();
  const task = await blockedTask(root, queue, 'login', 'cp1.json', realBlocker, null);
  const gateId = `${task.id}:cp1`;
  assert.equal((await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' })).results[0].outcome, 'sent');
  assert.deepEqual((await listing(root, queue)).waiting, [`${task.id}.json`]);
  await queueRequeue(root, queue, task.id, { from: 'waiting' });
  const gate = await readGate(root, queue, gateId);
  assert.equal(gate.status, 'superseded');
  assert.equal(gate.reconciliation.code, 'operator_requeue');
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  assert.deepEqual((await listing(root, queue)).inbox, [`${task.id}.json`]);
  assert.deepEqual((await listing(root, queue)).waiting, []);
  const late = await resolveHumanInput(root, { queue, gateId, input: '123456', secretInput: true });
  assert.equal(late.outcome, 'gate_not_waiting');
});

test('queue-cancel cancels the task\'s waiting gate so a late reply does not revive it', async () => {
  const { root, queue } = await plainQueue();
  const task = await blockedTask(root, queue, 'login', 'cp1.json', realBlocker, null);
  const gateId = `${task.id}:cp1`;
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  // The task is back in the inbox while its gate is still open (for example
  // after an older requeue); the operator cancels it there.
  await rename(path.join(queueSubdirFor(root, queue, 'waiting'), `${task.id}.json`), path.join(queueSubdirFor(root, queue, 'inbox'), `${task.id}.json`));
  await queueCancel(root, queue, task.id);
  const gate = await readGate(root, queue, gateId);
  assert.equal(gate.status, 'canceled');
  assert.equal(gate.reconciliation.code, 'operator');
  const late = await resolveHumanInput(root, { queue, gateId, input: '123456', secretInput: true });
  assert.equal(late.outcome, 'gate_not_waiting');
  assert.deepEqual((await listing(root, queue)).canceled, [`${task.id}.json`]);
  assert.deepEqual((await listing(root, queue)).inbox, []);
});

// 4. Checkpoints without a usable checkpoint_id still raise a gate.
test('a blocked checkpoint without checkpoint_id cannot raise an unadmitted gate', async () => {
  const { root, queue } = await plainQueue();
  const { checkpoint_id: _omit, ...noId } = realBlocker;
  const task = await blockedTask(root, queue, 'no-id', 'checkpoint-001.json', noId, null);
  // writeAcceptanceReviews reviews such a checkpoint as 'missing'.
  await writeFile(path.join(taskRuntimeDirFor(root, queue, task.id), 'final_judgement.json'), JSON.stringify({ coverage: { effective_review_ids: ['missing'] } }));
  const sent = await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  assert.equal(sent.results.length, 0); // Unpublished malformed identity cannot authorize a gate.
  assert.deepEqual((await listing(root, queue)).waiting, []);
});

test('a blocked checkpoint with an unsafe checkpoint_id cannot raise an unadmitted gate', async () => {
  const { root, queue } = await plainQueue();
  const task = await blockedTask(root, queue, 'unsafe', 'cp-file.json', { ...realBlocker, checkpoint_id: '../escape' }, null);
  // writeAcceptanceReviews reviews an unsafe id under the file name.
  await writeFile(path.join(taskRuntimeDirFor(root, queue, task.id), 'final_judgement.json'), JSON.stringify({ coverage: { effective_review_ids: ['cp-file'] } }));
  const sent = await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  assert.equal(sent.results.length, 0); // Unsafe raw identity is not an admitted publication.
});

// 5. Gate state changes are serialized per queue.
async function waitsForGateLock(root, queue, operation) {
  const lock = await acquireFileMutex(path.join(root, 'runtime/loops', queue, 'human-input', 'gates.lock'), { label: 'test holder' });
  let finished = false;
  const pending = operation().then((value) => { finished = true; return value; });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const finishedWhileHeld = finished;
  await releaseFileMutex(lock);
  return { finishedWhileHeld, result: await pending };
}

test('a reply waits for the queue gate lock before changing the gate or moving the task', async () => {
  const { root, queue } = await plainQueue();
  const task = await blockedTask(root, queue, 'login', 'cp1.json', realBlocker, null);
  const gateId = `${task.id}:cp1`;
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  const { finishedWhileHeld, result } = await waitsForGateLock(root, queue, () => resolveHumanInput(root, { queue, gateId, input: '123456', secretInput: true }));
  assert.equal(finishedWhileHeld, false);
  assert.equal(result.outcome, 'resolved_and_requeued');
  assert.deepEqual((await listing(root, queue)).inbox, [`${task.id}.json`]);
});

test('reconciliation waits for the queue gate lock', async () => {
  const { root, queue } = await projectQueue([{ id: 'X-01', status: 'in_progress' }]);
  await blockedTask(root, queue, 'X-01', 'cp1.json', realBlocker);
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  const { finishedWhileHeld } = await waitsForGateLock(root, queue, () => reconcileProjectGates(root, { queue }));
  assert.equal(finishedWhileHeld, false);
});

// 6. Acceptance refresh never moves an active or canceled task.
async function refreshableTask(subdir) {
  const { root, queue } = await plainQueue();
  const taskId = 'refresh-me';
  const runtimeDir = taskRuntimeDirFor(root, queue, taskId);
  await mkdir(queueSubdirFor(root, queue, subdir), { recursive: true });
  await writeJson(path.join(queueSubdirFor(root, queue, subdir), `${taskId}.json`), { version: 1, id: taskId, title: 'Refresh', status: subdir === 'active' ? 'running' : 'canceled' });
  await writeJson(path.join(runtimeDir, 'task_contract.json'), { version: 1, task_id: taskId, task_scope: 'project', risk_level: 'L1', requires_human_gate: false, constraints: { blocked_actions: [] } });
  await writeJson(path.join(runtimeDir, 'acceptance_plan.json'), { version: 1, functional_checks: [], regression_checks: [], negative_tests: [], manual_review: [], automation: [], rubric: [] });
  await writeJson(path.join(runtimeDir, 'dev_plan.json'), { version: 1, checkpoints: [{ id: 'cp1' }] });
  await publishFixture(path.join(runtimeDir, 'checkpoints', 'cp1.json'), {
    version: 1, task_id: taskId, checkpoint_id: 'cp1', milestone_id: 'cp1', sequence: 1, status: 'ready_for_acceptance', summary: 'Done.',
    files_changed: ['a.txt'], verification: ['passed'], blockers: [], risks: [], project_completion: { status: 'accepted' }
  });
  return { root, queue, taskId };
}

for (const subdir of ['active', 'canceled']) {
  test(`queue-acceptance-refresh reports and does not move a task in ${subdir}/`, async () => {
    const { root, queue, taskId } = await refreshableTask(subdir);
    const result = await refreshTaskAcceptance(root, { queue, taskId });
    assert.equal(result.outcome, 'not_refreshable');
    assert.equal(result.subdir, subdir);
    const dirs = await listing(root, queue);
    assert.deepEqual(dirs[subdir], [`${taskId}.json`]);
    assert.deepEqual([...dirs.done, ...dirs.failed, ...dirs.inbox], []);
  });
}
