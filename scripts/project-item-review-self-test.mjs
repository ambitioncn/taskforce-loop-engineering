#!/usr/bin/env node
// Per-item evidence submission, independent review and tiered decision:
// local-only items are accepted by the review, everything else by the owner;
// nobody accepts their own submission, and accepting checks the evidence and
// the item did not change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, projectItemDecide, projectItemReview, projectItemSubmit, projectStatus, routeLoopMessage, writeDevPlan, writeTaskContract, writeAcceptancePlan } from '../lib/core.mjs';

const LOCAL = { scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false };
async function project(items) {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-item-review-'));
  const write = async (file, value) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value)); };
  await write('configs/loops/projects/ops.json', { schemaVersion: 1, project: 'ops', type: 'web_app', goal: 'g', queues: [{ queue: 'opsq', kind: 'standard' }], backlogSource: 'state/backlog.json', terminalContract: 'state/terminal.json' });
  await write('state/backlog.json', { items });
  await write('state/terminal.json', { status: 'in_progress', unmet: items.map((item) => item.id), blockers: [] });
  await write('evidence/metrics.txt', 'metrics ok\n');
  const read = async (file) => JSON.parse(await readFile(path.join(root, file), 'utf8'));
  return { root, write, read };
}

test('a local-only item is accepted by its independent review and applied with a receipt', async () => {
  const { root, read } = await project([{ id: 'OPS-1', title: 'Local dashboard', status: 'in_progress', required: true, ...LOCAL }]);
  const submitted = await projectItemSubmit(root, { project: 'ops', item: 'OPS-1', evidence: 'evidence/metrics.txt', summary: 'dashboard renders live metrics' });
  assert.equal(submitted.state, 'pending_review'); assert.equal(submitted.tier, 'auto');
  const reviewTask = await read(`runtime/loops/opsq/inbox/${submitted.reviewTaskId}.json`);
  assert.deepEqual({ ...reviewTask.itemReview, request: undefined }, { project: 'ops', item: 'OPS-1', sequence: 1, request: undefined });
  assert.match(reviewTask.body, /project-item-review --project ops --item OPS-1/);
  await assert.rejects(projectItemReview(root, { project: 'ops', item: 'OPS-1', verdict: 'accept', reason: 'ok', taskId: 'someone-else' }), /Only review task/);
  await assert.rejects(projectItemReview(root, { project: 'ops', item: 'OPS-1', verdict: 'accept', taskId: submitted.reviewTaskId }), /requires --reason/);
  const reviewed = await projectItemReview(root, { project: 'ops', item: 'OPS-1', verdict: 'accept', reason: 'clause 1: evidence/metrics.txt shows live metrics', taskId: submitted.reviewTaskId });
  assert.equal(reviewed.state, 'accepted');
  assert.equal((await read('state/backlog.json')).items[0].status, 'accepted');
  assert.deepEqual((await read('state/terminal.json')).unmet, [], 'removed from unmet');
  const state = await read('runtime/loops/projects/ops/item-reviews/OPS-1.json');
  assert.equal(state.receipts.length, 1); assert.equal(state.receipts[0].by, 'reviewer');
  await assert.rejects(projectItemSubmit(root, { project: 'ops', item: 'OPS-1', evidence: 'evidence/metrics.txt' }), /already accepted/);
});

test('an owner item waits for the owner after the review; only the submitting conversation decides it by chat', async () => {
  const { root, read } = await project([{ id: 'OPS-2', title: 'Production failover', status: 'in_progress', required: true }]);
  const source = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' };
  const submitted = await projectItemSubmit(root, { project: 'ops', item: 'OPS-2', evidence: 'evidence/metrics.txt', ...source });
  assert.equal(submitted.tier, 'owner');
  const reviewed = await projectItemReview(root, { project: 'ops', item: 'OPS-2', verdict: 'accept', reason: 'fail-closed path verified on the release', taskId: submitted.reviewTaskId });
  assert.equal(reviewed.state, 'awaiting_owner_decision');
  assert.equal((await read('state/backlog.json')).items[0].status, 'in_progress', 'a recommendation changes nothing');
  const status = await projectStatus(root, { project: 'ops' });
  assert.ok(status.needsAttention.includes('item_decision_required'));
  assert.match(status.nextActions.join(' '), /LOOP ITEM ops:OPS-2 accept/);
  const other = await routeLoopMessage(root, { route: true, message: 'LOOP ITEM ops:OPS-2 accept', sourceChannel: 'feishu', sourceTarget: 'chat:2', sourceAccount: 'main' });
  assert.equal(other.action, 'item_decision_refused'); assert.match(other.reason, /another conversation/);
  const decided = await routeLoopMessage(root, { route: true, message: 'LOOP ITEM ops:OPS-2 accept looks right', ...source });
  assert.equal(decided.action, 'item_decided'); assert.equal(decided.state, 'accepted');
  assert.equal((await read('state/backlog.json')).items[0].status, 'accepted');
});

test('a rejection needs a reason and sends the item back with it', async () => {
  const { root, write, read } = await project([{ id: 'OPS-3', title: 'Export', status: 'in_progress', required: true }]);
  const submitted = await projectItemSubmit(root, { project: 'ops', item: 'OPS-3', evidence: 'evidence/metrics.txt' });
  await assert.rejects(projectItemDecide(root, { project: 'ops', item: 'OPS-3', decision: 'reject' }), /needs --reason/);
  const rejected = await projectItemReview(root, { project: 'ops', item: 'OPS-3', verdict: 'reject', reason: 'clause 2: no download evidence for the released build', taskId: submitted.reviewTaskId });
  assert.equal(rejected.state, 'rejected');
  // A project task's next plan carries the reason and how to resubmit.
  await write('configs/loops/queues/opsq.json', { queue: 'opsq' });
  const { task } = await enqueueTask(root, { queue: 'opsq', title: 'ops OPS-3', task: 'Work on project ops item OPS-3', projectId: 'ops' });
  const contract = await writeTaskContract(root, 'opsq', task);
  const acceptance = await writeAcceptancePlan(root, 'opsq', task, contract);
  const plan = (await writeDevPlan(root, 'opsq', task, contract, acceptance)).plan;
  assert.match(plan.supplemental_instructions.join(' '), /Item OPS-3 was rejected: clause 2: no download evidence/);
  assert.match(plan.supplemental_instructions.join(' '), /project-item-submit --project ops/);
  // The owner can still accept after a rejection (CLI).
  const accepted = await projectItemDecide(root, { project: 'ops', item: 'OPS-3', decision: 'accept' });
  assert.equal(accepted.state, 'accepted');
  void read;
});

test('changed evidence or a changed item is refused, nothing applied', async () => {
  const { root, write, read } = await project([{ id: 'OPS-4', title: 'A', status: 'in_progress', required: true, ...LOCAL }, { id: 'OPS-5', title: 'B', status: 'in_progress', required: true }]);
  const first = await projectItemSubmit(root, { project: 'ops', item: 'OPS-4', evidence: 'evidence/metrics.txt' });
  await write('evidence/metrics.txt', 'edited after submission\n');
  await assert.rejects(projectItemReview(root, { project: 'ops', item: 'OPS-4', verdict: 'accept', reason: 'ok', taskId: first.reviewTaskId }), /Evidence changed since submission 1/);
  assert.equal((await read('state/backlog.json')).items[0].status, 'in_progress');
  await projectItemSubmit(root, { project: 'ops', item: 'OPS-5', evidence: 'evidence/metrics.txt' });
  const backlog = await read('state/backlog.json');
  backlog.items[1].remaining = ['someone edited the item'];
  await write('state/backlog.json', backlog);
  await assert.rejects(projectItemDecide(root, { project: 'ops', item: 'OPS-5', decision: 'accept' }), /changed in state\/backlog.json since submission 1/);
  assert.notEqual((await read('state/backlog.json')).items[1].status, 'accepted');
  await assert.rejects(projectItemSubmit(root, { project: 'ops', item: 'OPS-5', evidence: 'evidence/metrics.txt' }), /already has submission 1 pending_review/);
  await assert.rejects(projectItemSubmit(root, { project: 'ops', item: 'OPS-6', evidence: 'evidence/metrics.txt' }), /not in state\/backlog.json/);
  await assert.rejects(projectItemSubmit(root, { project: 'ops', item: 'OPS-5', evidence: 'evidence/missing.txt', replace: true }), /does not exist/);
});

test('the review task is a read-only single task, whatever the item says', async () => {
  const { root, read } = await project([{ id: 'OPS-7', title: '完成整体项目的生产发布 deploy to production', status: 'in_progress', required: true }]);
  const submitted = await projectItemSubmit(root, { project: 'ops', item: 'OPS-7', evidence: 'evidence/metrics.txt' });
  const task = await read(`runtime/loops/opsq/inbox/${submitted.reviewTaskId}.json`);
  assert.doesNotMatch(task.body, /production|生产/, 'the item text stays in the request file');
  assert.equal((await read(task.itemReview.request)).item.id, 'OPS-7');
  const contract = (await writeTaskContract(root, 'opsq', task)).contract;
  assert.equal(contract.task_scope, 'scoped_task');
  assert.equal(contract.risk_level, 'L1');
  assert.equal(contract.requires_human_gate, false);
});
