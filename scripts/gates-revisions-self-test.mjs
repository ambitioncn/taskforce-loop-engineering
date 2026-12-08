#!/usr/bin/env node
// Human-gate and revision regressions: late replies to closed human-input
// gates, failed checkpoints that carry revision coverage, stale gate-command
// locks, and gates without allowed actors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildFinalJudgement, enqueueTask, notifyHumanInputRequests, queueStatus, resolveHumanInput,
  selectEffectiveAcceptanceReviews, taskRuntimeDirFor, writeAcceptanceReviews
} from '../lib/core.mjs';
import { createHumanGate, executeGateCommand, getHumanGate } from '../lib/human-gate-command.mjs';

import { admitCheckpointAuthority, publishCheckpointFile } from '../lib/checkpoint-transaction.mjs';

// --- 1. resolveHumanInput only resolves gates that are still waiting ---

async function gatedTask() {
  const root = await mkdtemp(path.join(tmpdir(), 'gates-revisions-'));
  const queue = 'shared';
  const projectFile = path.join(root, 'configs/loops/projects/p1.json');
  const spec = { schemaVersion: 1, project: 'p1', queues: [{ queue }], backlog: [{ id: 'X-01', required: true, status: 'human_gated', dependsOn: [] }] };
  await mkdir(path.dirname(projectFile), { recursive: true });
  await writeFile(projectFile, JSON.stringify(spec));
  const { task } = await enqueueTask(root, { queue, title: 'X-01', task: 'Project p1 requirement X-01', projectId: 'p1', sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main' });
  const dir = path.join(taskRuntimeDirFor(root, queue, task.id), 'checkpoints');
  await mkdir(dir, { recursive: true });
  const authority = { generation: 0, attempt: 1, checkpointId: 'cp1' };
  const admitted = await admitCheckpointAuthority(dir, null, authority);
  await publishCheckpointFile(path.join(dir, 'cp1.json'), { ...authority, revision: admitted.revision }, { generation: 0, attempt: 1, version: 1, task_id: task.id, checkpoint_id: 'cp1', milestone_id: 'X-01', requirement_ids: ['X-01'], status: 'needs_human_input', blockers: ['Owner must authorize X-01'] });
  const sent = await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  assert.equal(sent.sent, 1);
  return { root, queue, task, spec, projectFile, ledger: path.join(root, sent.results[0].ledger), gateId: `${task.id}:cp1` };
}
const listing = async (root, queue) => Object.fromEntries(await Promise.all(['inbox', 'waiting', 'failed', 'canceled'].map(async (d) => [d, await readdir(path.join(root, 'runtime/loops', queue, d)).catch(() => [])])));

test('a late reply to a gate canceled by the owner does not revive the canceled task', async () => {
  const { root, queue, task, spec, projectFile, ledger, gateId } = await gatedTask();
  spec.backlog[0] = { ...spec.backlog[0], required: false, status: 'out_of_scope', disposition: 'canceled_by_owner' };
  await writeFile(projectFile, JSON.stringify(spec));
  await queueStatus(root, queue); // reconciles project gates
  assert.equal(JSON.parse(await readFile(ledger, 'utf8')).status, 'canceled');
  assert.deepEqual((await listing(root, queue)).canceled, [`${task.id}.json`]);
  const result = await resolveHumanInput(root, { queue, gateId, input: 'late approval' });
  assert.equal(result.outcome, 'gate_not_waiting');
  assert.equal(result.requeued, null);
  assert.equal(JSON.parse(await readFile(ledger, 'utf8')).status, 'canceled');
  const after = await listing(root, queue);
  assert.deepEqual(after.inbox, []);
  assert.deepEqual(after.canceled, [`${task.id}.json`]);
});

test('a reply to a superseded gate is not applied and moves no task', async () => {
  const { root, queue, task, ledger, gateId } = await gatedTask();
  const gate = JSON.parse(await readFile(ledger, 'utf8'));
  await writeFile(ledger, JSON.stringify({ ...gate, status: 'superseded', reconciliation: { code: 'superseded_by_owner' } }));
  // Put the task where a failed run would leave it.
  const waiting = path.join(root, 'runtime/loops', queue, 'waiting', `${task.id}.json`);
  const failedDir = path.join(root, 'runtime/loops', queue, 'failed');
  await mkdir(failedDir, { recursive: true });
  await rename(waiting, path.join(failedDir, `${task.id}.json`));
  const result = await resolveHumanInput(root, { queue, gateId, input: 'late reply' });
  assert.equal(result.outcome, 'gate_not_waiting');
  assert.equal(JSON.parse(await readFile(ledger, 'utf8')).status, 'superseded');
  const after = await listing(root, queue);
  assert.deepEqual(after.inbox, []);
  assert.deepEqual(after.failed, [`${task.id}.json`]);
  assert.deepEqual(await readdir(path.join(root, 'runtime/loops', queue, 'human-input/events')).catch(() => []), []);
});

test('a waiting gate still resolves and requeues its task', async () => {
  const { root, queue, task, gateId } = await gatedTask();
  const result = await resolveHumanInput(root, { queue, gateId, input: 'authorized' });
  assert.equal(result.outcome, 'resolved_and_requeued');
  assert.deepEqual((await listing(root, queue)).inbox, [`${task.id}.json`]);
});

// --- 2. a failed checkpoint with revision_coverage can be superseded ---

const contract = { task_id: 'ct', task_scope: 'project', requires_human_gate: false };
const plan = { checkpoints: [{ id: 'stable' }] };
const acceptance = { functional_checks: [], regression_checks: [], negative_tests: [], edge_cases: [], manual_review: [], automation: [], rubric: [] };
const sha = (cp) => createHash('sha256').update(JSON.stringify(cp)).digest('hex');
const phase = (extra = {}) => ({ task_id: 'ct', checkpoint_id: 'p1', milestone_id: 'stable', status: 'in_progress', summary: 'Phase done', verification: ['phase test passed'], risks: ['integration pending'], blockers: [], project_completion: { status: 'in_progress' }, ...extra });
const revision = (id, sequence, extra = {}) => ({ task_id: 'ct', checkpoint_id: id, milestone_id: 'stable', sequence, status: 'ready_for_acceptance', summary: 'Integrated', verification: ['integration test passed'], risks: [], blockers: [], project_completion: { status: 'accepted' }, ...extra });
const cover = (target) => [{ checkpoint_id: target.checkpoint_id, checkpoint_sha256: sha(target), resolution: 'Integrated and verified', verification: ['integration test passed'] }];

async function judge(records) {
  const dir = await mkdtemp(path.join(tmpdir(), 'gates-revisions-cov-'));
  await mkdir(path.join(dir, 'checkpoints'), { recursive: true });
  await mkdir(path.join(dir, 'reviews'));
  for (const cp of records) await writeFile(path.join(dir, 'checkpoints', `${cp.checkpoint_id}.json`), JSON.stringify(cp));
  const reviews = await writeAcceptanceReviews(dir, 'q', { id: 'ct' }, { contract }, { plan: acceptance }, { plan, checkpointsDir: 'checkpoints', reviewsDir: 'reviews' }, { persist: false });
  return {
    effective: selectEffectiveAcceptanceReviews(plan, reviews, contract).map((r) => r.checkpointId).sort(),
    outcome: buildFinalJudgement(contract, acceptance, plan, { count: records.length }, reviews, { dispatchStatus: 'completed' }).outcome
  };
}

test('a later accepted revision supersedes a failed checkpoint that carried revision coverage', async () => {
  const p1 = phase({ sequence: 1 });
  // r1 covers p1 but fails its own review (empty summary).
  const r1 = revision('r1', 2, { summary: '', revises_checkpoint_id: 'p1', revision_coverage: cover(p1) });
  const r2 = revision('r2', 3, { summary: 'All fixed', revises_checkpoint_id: 'r1' });
  const result = await judge([p1, r1, r2]);
  assert.deepEqual(result.effective, ['r2']);
  assert.equal(result.outcome, 'ready_to_apply');
});

test('a failed covering checkpoint still does not close a clockless phase record', async () => {
  const p1 = phase();
  const r1 = revision('r1', 2, { summary: '', revises_checkpoint_id: 'p1', revision_coverage: cover(p1) });
  const r2 = revision('r2', 3, { revises_checkpoint_id: 'r1' });
  const uncovered = await judge([p1, r1, r2]);
  assert.equal(uncovered.outcome, 'needs_revision');
  assert.deepEqual(uncovered.effective, ['p1', 'r2']);
  // The later valid revision may cover the phase record itself.
  const covered = await judge([p1, r1, revision('r2', 3, { revises_checkpoint_id: 'r1', revision_coverage: cover(p1) })]);
  assert.equal(covered.outcome, 'ready_to_apply');
});

// --- 3. gate command core ---

const gateBase = { project: 'p', task: 't', action: 'deploy', reason: 'release', impact: 'production', risk: { level: 'low' }, cost: { amount: 0, currency: 'CNY', budget: null }, evidence: [], dashboard_url: null, expiry: '2099-01-01T00:00:00.000Z', confirmation_required: false, allowed_actors: ['owner'], source_bindings: [{ channel: 'feishu', message_id: 'card-1', reply_to: 'card-1', adapter: 'feishu' }] };
const approve = (gateId, key, extra = {}) => ({ gate_id: gateId, decision: 'approve', expected_generation: 1, actor_id: 'owner', source_channel: 'feishu', source_message_id: 'card-1', event_type: 'card_button', idempotency_key: key, ...extra });
const lockPath = (root, gateId) => path.join(root, 'runtime/loops/human-gates/locks', `${gateId}.lock`);
const exitedPid = () => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['-e', '']);
  child.on('error', reject);
  child.on('exit', () => resolve(child.pid));
});

test('a lock left by a dead process is recovered', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gates-revisions-lock-'));
  await createHumanGate(root, { ...gateBase, gate_id: 'gate_stale' });
  await mkdir(path.dirname(lockPath(root, 'gate_stale')), { recursive: true });
  await writeFile(lockPath(root, 'gate_stale'), JSON.stringify({ pid: await exitedPid(), hostname: hostname(), nonce: 'crashed', acquired_at: '2026-01-01T00:00:00.000Z' }));
  const receipt = await executeGateCommand(root, approve('gate_stale', 'stale-1'));
  assert.equal(receipt.outcome, 'approved');
  assert.deepEqual(await readdir(path.dirname(lockPath(root, 'gate_stale'))), []);
});

test('a lock held by a live process is never taken', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gates-revisions-lock-'));
  await createHumanGate(root, { ...gateBase, gate_id: 'gate_live' });
  await mkdir(path.dirname(lockPath(root, 'gate_live')), { recursive: true });
  await writeFile(lockPath(root, 'gate_live'), JSON.stringify({ pid: process.ppid, hostname: hostname(), nonce: 'live', acquired_at: '2026-01-01T00:00:00.000Z' }));
  await assert.rejects(executeGateCommand(root, approve('gate_live', 'live-1')), /gate_conflict_retry/);
  assert.equal((await getHumanGate(root, 'gate_live')).status, 'pending');
  assert.equal(JSON.parse(await readFile(lockPath(root, 'gate_live'), 'utf8')).nonce, 'live');
});

test('a gate cannot be created without allowed actors, and an empty list authorizes nobody', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gates-revisions-actors-'));
  await assert.rejects(createHumanGate(root, { ...gateBase, gate_id: 'gate_open', allowed_actors: undefined }), /missing_allowed_actors/);
  await assert.rejects(createHumanGate(root, { ...gateBase, gate_id: 'gate_open', allowed_actors: [] }), /missing_allowed_actors/);
  // A gate file written by an earlier version with an empty list.
  await createHumanGate(root, { ...gateBase, gate_id: 'gate_legacy' });
  const file = path.join(root, 'runtime/loops/human-gates/gates/gate_legacy.json');
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), allowed_actors: [] }));
  await assert.rejects(executeGateCommand(root, approve('gate_legacy', 'legacy-1', { actor_id: 'anyone' })), /actor_unauthorized/);
  assert.equal((await getHumanGate(root, 'gate_legacy')).status, 'pending');
});
