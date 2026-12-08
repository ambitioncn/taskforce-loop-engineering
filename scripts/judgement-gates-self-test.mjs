#!/usr/bin/env node
// Final judgement and human-gate regressions: contested completion claims,
// authorizations needed now, gates with real blockers, file names that differ
// from checkpoint ids, and one bad checkpoint among many.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildFinalJudgement, enqueueTask, notifyHumanInputRequests, reconcileProjectGates, taskRuntimeDirFor } from '../lib/core.mjs';

import { checkpointSnapshot, checkpointTransaction, admitCheckpointAuthority, publishCheckpointFile } from "../lib/checkpoint-transaction.mjs";
async function publishFixture(file, checkpoint) {
  const dir = path.dirname(file);
  const before = await checkpointSnapshot(dir);
  // A fixture replacement models a new admission, not an uncontrolled overwrite.
  const authority = { generation: (before?.value?.authority?.generation ?? 0) + 1, attempt: 1, checkpointId: checkpoint.checkpoint_id ?? "current" };
  const admitted = await admitCheckpointAuthority(dir, before?.revision ?? null, authority);
  await publishCheckpointFile(file, { ...authority, revision: admitted.revision }, { ...checkpoint, checkpoint_id: authority.checkpointId, generation: authority.generation, attempt: authority.attempt });
}

const plan = { rubric: [], automation: [] };
const review = (o) => ({ status: 'accepted', taskId: 't1', checkpointRisks: [], deferredGates: [], verification: ['npm test'], ...o });
const judge = (scope, checkpoints, reviews) => buildFinalJudgement({ task_id: 't1', task_scope: scope, requires_human_gate: false }, plan,
  { checkpoints }, { count: reviews.length }, { reviews }, { dispatchStatus: 'completed' });
const nowGate = { action: 'deploy', required_authority: 'production deploy approval', authorization_state: 'missing', needed_when: 'now' };

test('an uncontested project completion claim is still accepted', () => {
  const j = judge('project', [{ id: 'cp1' }], [review({ checkpointId: 'cp1', milestoneId: 'cp1', sequence: 1, checkpointCreatedAt: '2026-01-01T00:00:00Z', projectCompletion: { status: 'accepted' } })]);
  assert.equal(j.outcome, 'ready_to_apply');
});

test('an authorization needed now blocks a project completion claim', () => {
  const j = judge('project', [{ id: 'cp1' }], [review({ checkpointId: 'cp1', milestoneId: 'cp1', sequence: 1, checkpointCreatedAt: '2026-01-01T00:00:00Z', projectCompletion: { status: 'accepted' }, deferredGates: [nowGate] })]);
  assert.notEqual(j.outcome, 'ready_to_apply');
  assert.equal(j.outcome, 'project_in_progress');
});

test('an older completion claim on another milestone does not override a newer in-progress one', () => {
  const j = judge('project', [{ id: 'A' }, { id: 'B' }], [
    review({ checkpointId: 'a1', milestoneId: 'A', sequence: 1, checkpointCreatedAt: '2026-01-01T00:00:00Z', projectCompletion: 'complete' }),
    review({ checkpointId: 'b1', milestoneId: 'B', sequence: 2, checkpointCreatedAt: '2026-01-02T00:00:00Z', projectCompletion: { status: 'in_progress' } })
  ]);
  assert.equal(j.outcome, 'project_in_progress');
});

test('conflicting or missing clocks never resolve toward completion', () => {
  const conflicting = judge('project', [{ id: 'cp1' }], [
    review({ checkpointId: 'c1', milestoneId: 'cp1', sequence: 1, checkpointCreatedAt: '2026-01-03T00:00:00Z', projectCompletion: 'complete' }),
    review({ checkpointId: 'c2', milestoneId: 'cp1', sequence: 2, checkpointCreatedAt: '2026-01-02T00:00:00Z', projectCompletion: { status: 'in_progress' } })
  ]);
  assert.equal(conflicting.outcome, 'project_in_progress');
  const clockless = judge('project', [{ id: 'cp1' }], [
    review({ checkpointId: 'c1', milestoneId: 'cp1', sequence: 1, checkpointCreatedAt: '2026-01-01T00:00:00Z', projectCompletion: 'complete' }),
    review({ checkpointId: 'c2', milestoneId: 'cp1', sequence: null, checkpointCreatedAt: null, projectCompletion: { status: 'in_progress' } })
  ]);
  assert.equal(clockless.outcome, 'project_in_progress');
});

async function projectQueue(backlogItems) {
  const root = await mkdtemp(path.join(tmpdir(), 'judgement-gates-'));
  const queue = 'shared';
  await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
  await writeFile(path.join(root, 'configs/loops/projects/p1.json'), JSON.stringify({ schemaVersion: 1, project: 'p1', queues: [{ queue }], backlogSource: 'backlog.json' }));
  await writeFile(path.join(root, 'backlog.json'), JSON.stringify({ items: backlogItems }));
  return { root, queue };
}
async function blockedTask(root, queue, title, checkpointFile, checkpoint, projectId = 'p1') {
  const { task } = await enqueueTask(root, { queue, title, task: `Task ${title}`, ...(projectId ? { projectId } : {}), sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main' });
  const dir = path.join(taskRuntimeDirFor(root, queue, task.id), 'checkpoints');
  await mkdir(dir, { recursive: true });
  if (typeof checkpoint === 'string' || !/^[A-Za-z0-9._-]+$/.test(checkpoint.checkpoint_id)) {
    // Deliberately unadmitted malformed/unsafe input must remain fail-closed.
    await writeFile(path.join(dir, checkpointFile), typeof checkpoint === 'string' ? checkpoint : JSON.stringify({ task_id: task.id, ...checkpoint }));
  } else {
    await publishFixture(path.join(dir, checkpointFile), { task_id: task.id, ...checkpoint });
  }
  return task;
}
const subdirs = async (root, queue) => Object.fromEntries(await Promise.all(['inbox', 'waiting', 'done', 'canceled'].map(async (d) => [d, await readdir(path.join(root, 'runtime/loops', queue, d)).catch(() => [])])));
const realBlocker = { checkpoint_id: 'cp1', milestone_id: 'X-01', status: 'needs_human_input', blockers: ['Owner must provide the SMS verification code to log in'], deferred_gates: [nowGate] };

test('a gate with a real blocker is a human-input gate and is not cleared by actionable backlog', async () => {
  const { root, queue } = await projectQueue([{ id: 'X-01', status: 'in_progress' }, { id: 'X-02', status: 'pending' }]);
  const task = await blockedTask(root, queue, 'X-01', 'cp1.json', realBlocker);
  const sent = await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  assert.equal(sent.results[0].outcome, 'sent');
  const ledger = path.join(root, sent.results[0].ledger);
  assert.equal(JSON.parse(await readFile(ledger, 'utf8')).gate_kind, 'human_input');
  const reconciled = await reconcileProjectGates(root, { queue });
  assert.deepEqual(reconciled.results, []);
  assert.equal(JSON.parse(await readFile(ledger, 'utf8')).status, 'waiting_for_human');
  assert.deepEqual((await subdirs(root, queue)).waiting, [`${task.id}.json`]);
});

test('a gate labelled deferred by an earlier version is not cleared while its checkpoint has real blockers', async () => {
  const { root, queue } = await projectQueue([{ id: 'X-01', status: 'in_progress' }, { id: 'X-02', status: 'pending' }]);
  const task = await blockedTask(root, queue, 'X-01', 'cp1.json', realBlocker);
  const sent = await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  const ledger = path.join(root, sent.results[0].ledger);
  const gate = JSON.parse(await readFile(ledger, 'utf8'));
  await writeFile(ledger, JSON.stringify({ ...gate, gate_kind: 'deferred_authorization' }));
  assert.deepEqual((await reconcileProjectGates(root, { queue })).results, []);
  assert.equal(JSON.parse(await readFile(ledger, 'utf8')).status, 'waiting_for_human');
  assert.deepEqual((await subdirs(root, queue)).waiting, [`${task.id}.json`]);
});

test('a deferred-only gate is not cleared by its own in-progress item, only by other actionable work', async () => {
  const deferredOnly = { checkpoint_id: 'cp1', milestone_id: 'X-01', requirement_ids: ['X-01'], status: 'in_progress', blockers: [], deferred_gates: [nowGate] };
  const own = await projectQueue([{ id: 'X-01', status: 'in_progress' }, { id: 'X-02', status: 'blocked' }]);
  await blockedTask(own.root, own.queue, 'X-01', 'cp1.json', deferredOnly);
  const ownSent = await notifyHumanInputRequests(own.root, { queue: own.queue, notifyCommand: '/bin/true' });
  assert.equal(JSON.parse(await readFile(path.join(own.root, ownSent.results[0].ledger), 'utf8')).gate_kind, 'deferred_authorization');
  assert.deepEqual((await reconcileProjectGates(own.root, { queue: own.queue })).results, [], 'the gated item itself is not other actionable work');
  const other = await projectQueue([{ id: 'X-01', status: 'in_progress' }, { id: 'X-02', status: 'pending' }]);
  await blockedTask(other.root, other.queue, 'X-01', 'cp1.json', deferredOnly);
  const otherSent = await notifyHumanInputRequests(other.root, { queue: other.queue, notifyCommand: '/bin/true' });
  assert.deepEqual(otherSent.results, [], 'with unrelated safe work left, a deferred-only gate is not raised yet');
});

test('gates are raised when the checkpoint file name differs from its checkpoint_id', async () => {
  const { root, queue } = await projectQueue([{ id: 'X-01', status: 'in_progress' }]);
  const task = await blockedTask(root, queue, 'X-01', 'checkpoint-001.json', realBlocker);
  await writeFile(path.join(taskRuntimeDirFor(root, queue, task.id), 'final_judgement.json'), JSON.stringify({ coverage: { effective_review_ids: ['cp1'] } }));
  const sent = await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  assert.equal(sent.results.length, 1);
  assert.equal(sent.results[0].outcome, 'sent');
  const gate = JSON.parse(await readFile(path.join(root, sent.results[0].ledger), 'utf8'));
  assert.match(gate.checkpoint_file, /checkpoint-001\.json$/);
});

test('one unreadable checkpoint or unsafe checkpoint id does not stop gates for other tasks', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'judgement-gates-'));
  const queue = 'plain';
  // Tasks outside any project: each may raise its own gate.
  await blockedTask(root, queue, 'broken', 'cp1.json', '{"truncated":', null);
  const unsafe = await blockedTask(root, queue, 'unsafe', 'cp1.json', { ...realBlocker, checkpoint_id: 'milestone 1/cp1' }, null);
  const good = await blockedTask(root, queue, 'good', 'cp1.json', realBlocker, null);
  const sent = await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  const byTask = Object.fromEntries(sent.results.map((r) => [r.taskId, r.outcome]));
  assert.equal(byTask[good.id], 'sent');
  // Unsafe identities are no longer admitted under a filename fallback.
  assert.notEqual(byTask[unsafe.id], 'sent');
});

test('a gate naming requirements from an external backlogSource file is not canceled as requirement_not_found', async () => {
  const { root, queue } = await projectQueue([{ id: 'X-01', status: 'in_progress' }]);
  const task = await blockedTask(root, queue, 'X-01', 'cp1.json', { ...realBlocker, requirement_ids: ['X-01'] });
  const sent = await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  const ledger = path.join(root, sent.results[0].ledger);
  assert.deepEqual(JSON.parse(await readFile(ledger, 'utf8')).requirement_ids, ['X-01']);
  assert.deepEqual((await reconcileProjectGates(root, { queue })).results, []);
  assert.equal(JSON.parse(await readFile(ledger, 'utf8')).status, 'waiting_for_human');
  assert.deepEqual((await subdirs(root, queue)).canceled, []);
  assert.deepEqual((await subdirs(root, queue)).waiting, [`${task.id}.json`]);
});
