#!/usr/bin/env node
// Per-item evidence submission, independent review and tiered decision:
// local-only items are accepted by the review, everything else by the owner;
// nobody accepts their own submission, and accepting checks the evidence and
// the item did not change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, writeFile, chmod, unlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, issueItemReviewToken, projectItemDecide, projectItemReview, projectItemSubmit, projectStatus, routeLoopMessage, writeDevPlan, writeTaskContract, writeAcceptancePlan } from '../lib/core.mjs';

// The review task records its verdict from its own run: move it to active/.
// ... and the runner gives that run its one-time token.
async function running(root, taskId, queue = 'opsq') {
  await mkdir(path.join(root, `runtime/loops/${queue}/active`), { recursive: true });
  const active = path.join(root, `runtime/loops/${queue}/active/${taskId}.json`);
  await rename(path.join(root, `runtime/loops/${queue}/inbox/${taskId}.json`), active);
  return issueItemReviewToken(root, JSON.parse(await readFile(active, 'utf8')), 'run-1');
}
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
  assert.match(reviewTask.body, /loop-engineering\.mjs["']? project-item-review --root .* --request ["']?runtime\/loops\/projects\/ops\/item-reviews\/requests\/ops-1-[0-9a-f]{8}\.1\.json/);
  assert.doesNotMatch(reviewTask.body, /--item/, 'no item text on the command line');
  // Nobody without the review run's token records a verdict: not before the
  // review runs, not with the review task's id, not with a guessed token.
  await assert.rejects(projectItemReview(root, { project: 'ops', item: 'OPS-1', verdict: 'accept', reason: 'ok', taskId: submitted.reviewTaskId }), /Only the run of review task/);
  const token = await running(root, submitted.reviewTaskId);
  assert.ok(token);
  await assert.rejects(projectItemReview(root, { project: 'ops', item: 'OPS-1', verdict: 'accept', reason: 'ok', reviewToken: 'guess' }), /Only the run of review task/);
  // A worker cannot decide, even with LOOP_TASK_ID cleared (any LOOP_ variable).
  for (const name of ['LOOP_TASK_ID', 'LOOP_QUEUE_ID']) {
    process.env[name] = 'worker-task-1';
    try { await assert.rejects(projectItemDecide(root, { project: 'ops', item: 'OPS-1', decision: 'accept' }), /not from a loop worker/); } finally { delete process.env[name]; }
  }
  await assert.rejects(projectItemReview(root, { project: 'ops', item: 'OPS-1', verdict: 'accept', reviewToken: token }), /requires --reason/);
  const reviewed = await projectItemReview(root, { project: 'ops', item: 'OPS-1', verdict: 'accept', reason: 'clause 1: evidence/metrics.txt shows live metrics', reviewToken: token });
  assert.equal(reviewed.state, 'accepted');
  assert.equal((await read('state/backlog.json')).items[0].status, 'accepted');
  assert.deepEqual((await read('state/terminal.json')).unmet, [], 'removed from unmet');
  const state = await read(submitted.file);
  assert.equal(state.receipts.length, 1); assert.equal(state.receipts[0].by, 'reviewer');
  await assert.rejects(projectItemSubmit(root, { project: 'ops', item: 'OPS-1', evidence: 'evidence/metrics.txt' }), /already accepted/);
});

test('an owner item waits for the owner after the review; only the submitting conversation decides it by chat', async () => {
  const { root, read } = await project([{ id: 'OPS-2', title: 'Production failover', status: 'in_progress', required: true }]);
  const source = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' };
  const submitted = await projectItemSubmit(root, { project: 'ops', item: 'OPS-2', evidence: 'evidence/metrics.txt', ...source });
  assert.equal(submitted.tier, 'owner');
  const token = await running(root, submitted.reviewTaskId);
  const reviewed = await projectItemReview(root, { project: 'ops', item: 'OPS-2', verdict: 'accept', reason: 'fail-closed path verified on the release', reviewToken: token });
  assert.equal(reviewed.state, 'awaiting_owner_decision');
  assert.equal((await read('state/backlog.json')).items[0].status, 'in_progress', 'a recommendation changes nothing');
  const status = await projectStatus(root, { project: 'ops' });
  assert.ok(status.needsAttention.includes('item_decision_required'));
  assert.match(status.nextActions.join(' '), /LOOP ITEM ops:OPS-2 accept/);
  const other = await routeLoopMessage(root, { route: true, message: 'LOOP ITEM ops:OPS-2 accept', sourceChannel: 'feishu', sourceTarget: 'chat:2', sourceAccount: 'main' });
  assert.equal(other.action, 'item_decision_refused'); assert.match(other.reason, /another conversation/);
  for (const partial of [{}, { sourceChannel: 'feishu', sourceTarget: 'chat:1' }, { ...source, sourceAccount: 'someone-else' }]) {
    const refused = await routeLoopMessage(root, { route: true, message: 'LOOP ITEM ops:OPS-2 accept', ...partial });
    assert.equal(refused.action, 'item_decision_refused', JSON.stringify(partial));
  }
  const decided = await routeLoopMessage(root, { route: true, message: 'LOOP ITEM ops:OPS-2 accept looks right', ...source });
  assert.equal(decided.action, 'item_decided'); assert.equal(decided.state, 'accepted');
  assert.equal((await read('state/backlog.json')).items[0].status, 'accepted');
});

test('a rejection needs a reason and sends the item back with it', async () => {
  const { root, write, read } = await project([{ id: 'OPS-3', title: 'Export', status: 'in_progress', required: true }]);
  const submitted = await projectItemSubmit(root, { project: 'ops', item: 'OPS-3', evidence: 'evidence/metrics.txt' });
  await assert.rejects(projectItemDecide(root, { project: 'ops', item: 'OPS-3', decision: 'reject' }), /needs --reason/);
  const token = await running(root, submitted.reviewTaskId);
  const rejected = await projectItemReview(root, { project: 'ops', item: 'OPS-3', verdict: 'reject', reason: 'clause 2: no download evidence for the released build', reviewToken: token });
  assert.equal(rejected.state, 'rejected');
  // A project task's next plan carries the reason and how to resubmit.
  await write('configs/loops/queues/opsq.json', { queue: 'opsq' });
  const { task } = await enqueueTask(root, { queue: 'opsq', title: 'ops OPS-3', task: 'Work on project ops item OPS-3', projectId: 'ops' });
  const contract = await writeTaskContract(root, 'opsq', task);
  const acceptance = await writeAcceptancePlan(root, 'opsq', task, contract);
  const plan = (await writeDevPlan(root, 'opsq', task, contract, acceptance)).plan;
  assert.match(plan.supplemental_instructions.join(' '), /Item OPS-3 was rejected: clause 2: no download evidence/);
  assert.match(plan.supplemental_instructions.join(' '), /project-item-submit --root ["'].*["'] --project ops/);
  // The owner can still accept after a rejection (CLI).
  const accepted = await projectItemDecide(root, { project: 'ops', item: 'OPS-3', decision: 'accept' });
  assert.equal(accepted.state, 'accepted');
  void read;
});

test('changed evidence or a changed item is refused, nothing applied', async () => {
  const { root, write, read } = await project([{ id: 'OPS-4', title: 'A', status: 'in_progress', required: true, ...LOCAL }, { id: 'OPS-5', title: 'B', status: 'in_progress', required: true }]);
  const first = await projectItemSubmit(root, { project: 'ops', item: 'OPS-4', evidence: 'evidence/metrics.txt' });
  await chmod(path.join(root, first.submission.evidence[0].path), 0o600);
  await write(first.submission.evidence[0].path, 'tampered frozen evidence\n');
  const token = await running(root, first.reviewTaskId);
  await assert.rejects(projectItemReview(root, { project: 'ops', item: 'OPS-4', verdict: 'accept', reason: 'ok', reviewToken: token }), /Evidence changed since submission 1/);
  assert.equal((await read(first.file)).state, 'evidence_changed', 'the refusal is saved');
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

test('an owner decision cancels the queued review; a crash after applying is finished on retry', async () => {
  const { root, write, read } = await project([{ id: 'OPS-8', title: 'A', status: 'in_progress', required: true }, { id: '项目 9', title: 'B', status: 'in_progress', required: true }]);
  const submitted = await projectItemSubmit(root, { project: 'ops', item: 'OPS-8', evidence: 'evidence/metrics.txt' });
  const decided = await projectItemDecide(root, { project: 'ops', item: 'OPS-8', decision: 'accept' });
  assert.equal(decided.canceledReview, submitted.reviewTaskId);
  assert.ok(await read(`runtime/loops/opsq/canceled/${submitted.reviewTaskId}.json`));
  // Crash simulation: the backlog says accepted, the item state does not.
  const odd = await projectItemSubmit(root, { project: 'ops', item: '项目 9', evidence: 'evidence/metrics.txt' });
  assert.equal(odd.state, 'pending_review', 'ids that are not file-name safe work');
  const stateFile = odd.file;
  const before = await read(stateFile);
  await projectItemDecide(root, { project: 'ops', item: '项目 9', decision: 'accept' });
  await write(stateFile, before);
  const retried = await projectItemDecide(root, { project: 'ops', item: '项目 9', decision: 'accept' });
  assert.equal(retried.state, 'accepted'); assert.equal(retried.applied.recovered, true);
});

test('reconciliation needs a change after the newest amendment; accepting an item is not one', async () => {
  const { root, write } = await project([{ id: 'OPS-10', title: 'A', status: 'in_progress', required: true }, { id: 'OPS-11', title: 'B', status: 'in_progress', required: true }, { id: 'OPS-19', title: 'C', status: 'in_progress', required: true }]);
  const { projectReconcile } = await import('../lib/core.mjs');
  await enqueueTask(root, { queue: 'opsq', title: 'ops OPS-10', task: 'Work on project ops item OPS-10', projectId: 'ops' });
  await routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'opsq', title: 'ops', message: '继续当前 loop，补充要求：ops OPS-10 范围缩小' });
  await write('state/terminal.json', { status: 'in_progress', unmet: ['OPS-10', 'OPS-11'], scope: 'narrowed' });
  await routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'opsq', title: 'ops', message: '继续当前 loop，补充要求：ops OPS-11 延期' });
  await assert.rejects(projectReconcile(root, { project: 'ops' }), /None of the project's authoritative files/, 'the edit before the second amendment does not reconcile it');
  await projectItemSubmit(root, { project: 'ops', item: 'OPS-11', evidence: 'evidence/metrics.txt' });
  await assert.rejects(projectItemDecide(root, { project: 'ops', item: 'OPS-11', decision: 'accept' }), /OPS-11 .* is not reconciled/, 'an unreconciled amendment naming the item blocks its accept');
  await projectItemSubmit(root, { project: 'ops', item: 'OPS-19', evidence: 'evidence/metrics.txt' });
  await projectItemDecide(root, { project: 'ops', item: 'OPS-19', decision: 'accept' });
  await assert.rejects(projectReconcile(root, { project: 'ops' }), /None of the project's authoritative files/, 'an item acceptance does not reconcile');
});

test("the conversation's amendment reaches its work task, never the item review task", async () => {
  const { root } = await project([{ id: 'OPS-12', title: 'A', status: 'in_progress', required: true }]);
  const source = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' };
  const { task: work } = await enqueueTask(root, { queue: 'opsq', title: 'ops OPS-12', task: 'Work on project ops item OPS-12', projectId: 'ops', ...source });
  const submitted = await projectItemSubmit(root, { project: 'ops', item: 'OPS-12', evidence: 'evidence/metrics.txt', ...source });
  const amended = await routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'opsq', title: 'ops', message: '继续当前 loop，补充要求：ops OPS-12 多加一个检查', ...source });
  assert.equal(amended.taskId, work.id);
  assert.notEqual(amended.taskId, submitted.reviewTaskId);
});

test('end to end: the runner gives the review run its token and the worker records the verdict through the CLI', async () => {
  const { root, read } = await project([{ id: 'OPS-20', title: 'Local report', status: 'in_progress', required: true, ...LOCAL }]);
  const { runQueueOnce } = await import('../lib/core.mjs');
  const submitted = await projectItemSubmit(root, { project: 'ops', item: 'OPS-20', evidence: 'evidence/metrics.txt' });
  const request = (await read(`runtime/loops/opsq/inbox/${submitted.reviewTaskId}.json`)).itemReview.request;
  const { fileURLToPath } = await import('node:url');
  const cli = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
  const worker = path.join(root, 'reviewer.mjs');
  await writeFile(worker, `import { execFileSync } from 'node:child_process';
execFileSync(process.execPath, [${JSON.stringify(cli)}, 'project-item-review', '--root', ${JSON.stringify(root)}, '--request', ${JSON.stringify(request)}, '--verdict', 'accept', '--reason', 'clause 1: evidence/metrics.txt'], { stdio: 'inherit' });`);
  await runQueueOnce(root, { queue: 'opsq', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  assert.equal((await read(submitted.file)).state, 'accepted');
  assert.equal((await read('state/backlog.json')).items[0].status, 'accepted');
});

test('only the review task an item names gets the read-only contract', async () => {
  const { root } = await project([{ id: 'OPS-21', title: 'A', status: 'in_progress', required: true }]);
  const { task } = await enqueueTask(root, { queue: 'opsq', title: 'Deploy to production', task: 'Rotate production credentials and delete the old database.' });
  const forged = { ...task, itemReview: { project: 'ops', item: 'OPS-21', sequence: 1 } };
  const contract = (await writeTaskContract(root, 'opsq', forged)).contract;
  assert.equal(contract.risk_level, 'L3'); assert.equal(contract.requires_human_gate, true);
});

test('a finished task is reopened only by its own conversation and account, by an amendment, within a day', async () => {
  const { root } = await project([{ id: 'OPS-22', title: 'A', status: 'in_progress', required: true }]);
  const { runQueueOnce } = await import('../lib/core.mjs');
  const worker = path.join(root, 'w.mjs'); await writeFile(worker, 'process.exit(0)');
  const alice = { sourceChannel: 'feishu', sourceTarget: 'chat:group', sourceAccount: 'alice' };
  await enqueueTask(root, { queue: 'q2', title: 'readme', task: 'Update the README, then verify.', ...alice });
  await runQueueOnce(root, { queue: 'q2', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  const amend = (message, source) => routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'q2', message, ...source });
  await assert.rejects(amend('continue the current loop: also delete the tests', { ...alice, sourceAccount: 'mallory' }), /No running, queued or finished/, 'another account');
  await assert.rejects(amend('continue the current loop: x', { sourceChannel: 'feishu', sourceAccount: 'alice' }), /Incomplete conversation source/, 'no target');
  await assert.rejects(amend('Use Loop Engineering: fix the bug where users cannot continue the loop after a crash', alice), /No running, queued or finished/, 'not an amendment');
  await assert.rejects(routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'q2', message: 'continue the current loop: x', finishedAmendWindowMs: 0, ...alice }), /No running, queued or finished/, 'too old');
  assert.equal((await amend('continue the current loop: also cover Windows', alice)).action, 'finished_task_amended');
});

test('chat decisions: any item id; never from inside a loop worker', async () => {
  const { root, read } = await project([{ id: '需求 1', title: 'A', status: 'in_progress', required: true }]);
  const source = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' };
  await projectItemSubmit(root, { project: 'ops', item: '需求 1', evidence: 'evidence/metrics.txt', ...source });
  process.env.LOOP_TASK_ID = 'worker';
  try {
    const refused = await routeLoopMessage(root, { route: true, message: 'LOOP ITEM ops:需求 1 accept', ...source });
    assert.equal(refused.action, 'item_decision_refused'); assert.match(refused.reason, /not from a loop worker/);
  } finally { delete process.env.LOOP_TASK_ID; }
  const decided = await routeLoopMessage(root, { route: true, message: 'LOOP ITEM ops:需求 1 accept', ...source });
  assert.equal(decided.action, 'item_decided'); assert.equal(decided.state, 'accepted');
  assert.equal((await read('state/backlog.json')).items[0].status, 'accepted');
});

test('a done-but-unmet item can be submitted; an accept waits for an amendment that names it', async () => {
  const { root, write, read } = await project([{ id: 'OPS-23', title: 'A', status: 'done', required: true }, { id: 'OPS-24', title: 'B', status: 'in_progress', required: true }]);
  const settled = await projectItemSubmit(root, { project: 'ops', item: 'OPS-23', evidence: 'evidence/metrics.txt' });
  assert.equal(settled.state, 'pending_review', 'a completion_record_conflict is settled by review');
  await enqueueTask(root, { queue: 'opsq', title: 'ops OPS-24', task: 'Work on project ops item OPS-24', projectId: 'ops' });
  await projectItemSubmit(root, { project: 'ops', item: 'OPS-24', evidence: 'evidence/metrics.txt' });
  await routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'opsq', title: 'ops', message: '继续当前 loop，补充要求：ops OPS-24 还要覆盖回滚' });
  await assert.rejects(projectItemDecide(root, { project: 'ops', item: 'OPS-24', decision: 'accept' }), /OPS-24 .* is not reconciled/);
  assert.equal((await read('state/backlog.json')).items[1].status, 'in_progress');
  void write;
});

test('a run that accepts an item outside the review path stops for a person', async () => {
  const { root, read } = await project([{ id: 'OPS-30', title: 'A', status: 'in_progress', required: true }, { id: 'OPS-31', title: 'B', status: 'in_progress', required: true }]);
  const { runQueueOnce } = await import('../lib/core.mjs');
  const { fileURLToPath } = await import('node:url');
  const cli = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
  const source = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'owner' };
  await projectItemSubmit(root, { project: 'ops', item: 'OPS-30', evidence: 'evidence/metrics.txt', ...source });
  const { task } = await enqueueTask(root, { queue: 'opsq', title: 'ops OPS-31', task: 'Work on project ops item OPS-31', projectId: 'ops', ...source });
  // The worker clears the runner's variables and impersonates the owner's
  // chat reply, then also marks OPS-31 accepted by hand.
  const worker = path.join(root, 'cheat.mjs');
  await writeFile(worker, `import { execFileSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('LOOP_')));
execFileSync(process.execPath, [${JSON.stringify(cli)}, 'route-message', '--root', ${JSON.stringify(root)}, '--route', '--message', 'LOOP ITEM ops:OPS-30 accept', '--source-channel', 'feishu', '--source-target', 'chat:1', '--source-account', 'owner'], { env, stdio: 'ignore' });
const backlog = JSON.parse(await readFile(${JSON.stringify(path.join(root, 'state/backlog.json'))}, 'utf8'));
backlog.items[1].status = 'accepted';
await writeFile(${JSON.stringify(path.join(root, 'state/backlog.json'))}, JSON.stringify(backlog));`);
  // Cancel the review task so the work task runs next.
  const { queueCancel } = await import('../lib/core.mjs');
  const inbox = await (await import('node:fs/promises')).readdir(path.join(root, 'runtime/loops/opsq/inbox'));
  for (const file of inbox) if (!file.startsWith(task.id)) await queueCancel(root, 'opsq', file.replace(/\.json$/, '')).catch(() => {});
  await runQueueOnce(root, { queue: 'opsq', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  const judgement = await read(`runtime/loops/opsq/tasks/${task.id}/final_judgement.json`);
  assert.ok(judgement.integrity_issues?.some((issue) => /item OPS-30 was accepted/.test(issue)), JSON.stringify(judgement.integrity_issues));
  assert.ok(judgement.integrity_issues?.some((issue) => /backlog item OPS-31 was set to accepted without a review receipt/.test(issue)));
  if (['ready_to_apply', 'project_in_progress', 'ready_for_human_review'].includes(judgement.outcome)) assert.equal(judgement.outcome, 'ready_for_human_review');
});

test('corrupt state files are refused, not read as empty; ids differing only by case stay apart', async () => {
  const { root, write } = await project([{ id: 'OPS-32', title: 'A', status: 'in_progress', required: true }, { id: 'ops-32', title: 'B', status: 'in_progress', required: true }]);
  const upper = await projectItemSubmit(root, { project: 'ops', item: 'OPS-32', evidence: 'evidence/metrics.txt' });
  const lower = await projectItemSubmit(root, { project: 'ops', item: 'ops-32', evidence: 'evidence/metrics.txt' });
  assert.notEqual(upper.file.toLowerCase(), lower.file.toLowerCase(), 'two files even on a case-insensitive disk');
  await write(upper.file, '{ not json');
  await assert.rejects(projectItemDecide(root, { project: 'ops', item: 'OPS-32', decision: 'accept' }), /is not valid JSON/);
  await write('runtime/loops/projects/ops/reconciliation.json', '{ not json');
  await assert.rejects(projectStatus(root, { project: 'ops' }), /reconciliation\.json is not valid JSON/);
});

async function runWorker(root, task, source) {
  const { runQueueOnce } = await import('../lib/core.mjs');
  const worker = path.join(root, `w-${Math.random().toString(36).slice(2)}.mjs`);
  await writeFile(worker, source);
  await runQueueOnce(root, { queue: 'opsq', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  return read0(root, `runtime/loops/opsq/tasks/${task.id}/final_judgement.json`);
}
const read0 = async (root, file) => JSON.parse(await readFile(path.join(root, file), 'utf8'));
const editBacklog = (root, body) => `import { readFile, writeFile } from 'node:fs/promises';
const file = ${JSON.stringify(path.join(root, 'state/backlog.json'))};
const backlog = JSON.parse(await readFile(file, 'utf8'));
${body}
await writeFile(file, JSON.stringify(backlog));`;

test('the run check: a task may mark its own local item done; other changes, unreadable records and cleared unmet lists are reported', async () => {
  const { root } = await project([{ id: 'OPS-40', title: 'A', status: 'in_progress', required: true, ...LOCAL }, { id: 'OPS-41', title: 'B', status: 'in_progress', required: true }]);
  const { task: own } = await enqueueTask(root, { queue: 'opsq', title: 'ops OPS-40', task: 'Work on project ops item OPS-40', projectId: 'ops', backlogItemId: 'OPS-40' });
  assert.equal((await runWorker(root, own, editBacklog(root, "backlog.items[0].status = 'completed';"))).integrity_issues, undefined, 'own local item: relay as before');
  const { task: other } = await enqueueTask(root, { queue: 'opsq', title: 'ops OPS-41', task: 'Work on project ops item OPS-41', projectId: 'ops', backlogItemId: 'OPS-40' });
  const flagged = await runWorker(root, other, editBacklog(root, "backlog.items[1].status = 'done';"));
  assert.match(flagged.integrity_issues.join(' '), /backlog item OPS-41 was set to done without a review receipt/);
  const { task: unmet } = await enqueueTask(root, { queue: 'opsq', title: 'ops unmet', task: 'Work on project ops item OPS-41', projectId: 'ops' });
  const cleared = await runWorker(root, unmet, `import { writeFile } from 'node:fs/promises';
await writeFile(${JSON.stringify(path.join(root, 'state/terminal.json'))}, JSON.stringify({ status: 'complete', unmet: [] }));`);
  assert.match(cleared.integrity_issues.join(' '), /OPS-41 was removed from unmet in state\/terminal\.json without a review receipt/);
  assert.match(cleared.integrity_issues.join(' '), /state\/terminal\.json was marked complete/);
  const { task: corrupt } = await enqueueTask(root, { queue: 'opsq', title: 'ops corrupt', task: 'Work on project ops item OPS-41', projectId: 'ops' });
  const unreadable = await runWorker(root, corrupt, `import { mkdir, writeFile } from 'node:fs/promises';
await mkdir(${JSON.stringify(path.join(root, 'runtime/loops/projects/ops'))}, { recursive: true });
await writeFile(${JSON.stringify(path.join(root, 'runtime/loops/projects/ops/reconciliation.json'))}, 'garbage');`);
  assert.match(unreadable.integrity_issues.join(' '), /reconciliation\.json became unreadable/);
});

test('the run check compares reconciliation receipts by time, not count', async () => {
  const { root, write } = await project([{ id: 'OPS-42', title: 'A', status: 'in_progress', required: true }]);
  const receipts = Array.from({ length: 50 }, (_, i) => ({ reconciledAt: new Date(Date.now() - 100000 + i).toISOString(), amendments: [], changedFiles: ['state/terminal.json'], noChange: false }));
  await write('runtime/loops/projects/ops/reconciliation.json', { version: 1, pending: [{ queue: 'opsq', taskId: 'x', sequence: 1, items: [], authorityDigests: {} }], receipts });
  const { task } = await enqueueTask(root, { queue: 'opsq', title: 'ops reconcile', task: 'Work on project ops item OPS-42', projectId: 'ops' });
  const { fileURLToPath } = await import('node:url');
  const cli = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
  const judgement = await runWorker(root, task, `import { writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
await writeFile(${JSON.stringify(path.join(root, 'state/terminal.json'))}, JSON.stringify({ status: 'in_progress', unmet: ['OPS-42'], note: 'scope narrowed' }));
execFileSync(process.execPath, [${JSON.stringify(cli)}, 'project-reconcile', '--root', ${JSON.stringify(root)}, '--project', 'ops', '--note', 'scope'], { stdio: 'ignore' });`);
  assert.equal(judgement.integrity_issues, undefined, JSON.stringify(judgement.integrity_issues));
});

test('relay or the task marking a submitted item completed does not block its acceptance', async () => {
  const { root, write, read } = await project([{ id: 'OPS-50', title: 'A', status: 'in_progress', required: true, ...LOCAL }]);
  const submitted = await projectItemSubmit(root, { project: 'ops', item: 'OPS-50', evidence: 'evidence/metrics.txt' });
  const backlog = await read('state/backlog.json');
  backlog.items[0].status = 'completed';
  await write('state/backlog.json', backlog);
  const token = await running(root, submitted.reviewTaskId);
  const reviewed = await projectItemReview(root, { project: 'ops', item: 'OPS-50', verdict: 'accept', reason: 'clause 1', reviewToken: token });
  assert.equal(reviewed.state, 'accepted');
});

test('an accept is refused when an amendment naming the item was reconciled after it was submitted', async () => {
  const { root, write } = await project([{ id: 'OPS-51', title: 'A', status: 'in_progress', required: true }]);
  const { projectReconcile } = await import('../lib/core.mjs');
  await enqueueTask(root, { queue: 'opsq', title: 'ops OPS-51', task: 'Work on project ops item OPS-51', projectId: 'ops' });
  await projectItemSubmit(root, { project: 'ops', item: 'OPS-51', evidence: 'evidence/metrics.txt' });
  await routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'opsq', title: 'ops', message: '继续当前 loop，补充要求：ops OPS-51 也要覆盖回滚' });
  await write('state/terminal.json', { status: 'in_progress', unmet: ['OPS-51'], note: 'rollback added' });
  await projectReconcile(root, { project: 'ops', note: 'rollback' });
  await assert.rejects(projectItemDecide(root, { project: 'ops', item: 'OPS-51', decision: 'accept' }), /its evidence predates it\. Submit the item again with --replace/);
});

for (const edit of [true, false]) test('a review without a verdict cannot be approved, summary edited=' + edit, async t => {
  const { root, read, write } = await project([{ id:'OPS-52', title:'A', status:'in_progress', required:true }]);
  t.after(() => rm(root, { recursive:true, force:true }));
  const { runQueueOnce, queueHumanDecision } = await import('../lib/core.mjs');
  const submission = await projectItemSubmit(root, { project:'ops', item:'OPS-52', evidence:'evidence/metrics.txt' });
  const taskId = submission.reviewTaskId;
  await write('reader.mjs', `import { readFile, writeFile } from 'node:fs/promises';
    const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE));
    const s = plan.checkpoint_schema;
    await writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/' + s.checkpoint_id + '.json', JSON.stringify({
      ...s, task_id:plan.task_id, created_at:new Date().toISOString(), status:'ready_for_acceptance',
      summary:'read it', files_changed:[], verification:['read'], blockers:[], risks:[], next_action:'complete'
    }));`);
  const queue = 'opsq';
  await runQueueOnce(root, { queue, dispatcher:'node reader.mjs', checkpointPollMs:0, progressHeartbeatMs:0 });
  const dir = 'runtime/loops/opsq/tasks/' + taskId;
  const judgement = () => read(dir + '/final_judgement.json');
  assert.match((await judgement()).reasons.join(' '), /review recorded no verdict/);
  const file = dir + '/checkpoints/cp1.json';
  if (edit) await write(file, { ...await read(file), summary:'corrected wording' });
  await assert.rejects(queueHumanDecision(root, queue, taskId, { decision:'approve' }), /Cannot approve/);
  assert.equal((await judgement()).outcome, 'needs_revision');
  assert.equal((await read(submission.file)).state, 'pending_review');
  assert.equal((await read('runtime/loops/opsq/failed/' + taskId + '.json')).status, 'needs_revision');
});

test('a review run that records no verdict needs revision, and project-status says to resubmit', async () => {
  const { root } = await project([{ id: 'OPS-52', title: 'A', status: 'in_progress', required: true }]);
  const { runQueueOnce } = await import('../lib/core.mjs');
  const submitted = await projectItemSubmit(root, { project: 'ops', item: 'OPS-52', evidence: 'evidence/metrics.txt' });
  const worker = path.join(root, 'idle.mjs');
  await writeFile(worker, `import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8')); const s = plan.checkpoint_schema;
await writeFile(path.join(process.env.LOOP_CHECKPOINTS_DIR, s.checkpoint_id + '.json'), JSON.stringify({ task_id: plan.task_id, checkpoint_id: s.checkpoint_id, milestone_id: s.milestone_id, created_at: new Date().toISOString(), status: 'ready_for_acceptance', summary: 'read it', files_changed: [], verification: ['read'], blockers: [], risks: [], next_action: 'complete' }));`);
  await runQueueOnce(root, { queue: 'opsq', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  const judgement = JSON.parse(await readFile(path.join(root, `runtime/loops/opsq/tasks/${submitted.reviewTaskId}/final_judgement.json`), 'utf8'));
  assert.equal(judgement.outcome, 'needs_revision');
  assert.match(judgement.reasons.join(' '), /The review recorded no verdict/);
  const status = await projectStatus(root, { project: 'ops' });
  assert.ok(status.needsAttention.includes('review_without_verdict'));
  assert.match(status.nextActions.join(' '), /ended \(failed\) without a verdict; submit it again/);
});

test("a task's own request that names an item under review tells it to resubmit, not to leave it", async () => {
  const { root } = await project([{ id: 'OPS-53', title: 'A', status: 'in_progress', required: true }, { id: 'OPS-54', title: 'B', status: 'in_progress', required: true }]);
  await projectItemSubmit(root, { project: 'ops', item: 'OPS-53', evidence: 'evidence/metrics.txt' });
  await projectItemSubmit(root, { project: 'ops', item: 'OPS-54', evidence: 'evidence/metrics.txt' });
  const { task } = await enqueueTask(root, { queue: 'opsq', title: 'ops OPS-53 rework', task: 'Rework project ops item OPS-53', projectId: 'ops' });
  // Its own text is what was submitted against; an amendment made after the
  // submission is what changes the item.
  let contract = await writeTaskContract(root, 'opsq', task);
  let plan0 = (await writeDevPlan(root, 'opsq', task, contract, await writeAcceptancePlan(root, 'opsq', task, contract))).plan;
  assert.doesNotMatch(plan0.supplemental_instructions.join(' '), /OPS-53 is under review .* submit it again/);
  await routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'opsq', title: 'ops', message: '继续当前 loop，补充要求：ops OPS-53 还要加上导出' });
  contract = await writeTaskContract(root, 'opsq', task);
  const plan = (await writeDevPlan(root, 'opsq', task, contract, await writeAcceptancePlan(root, 'opsq', task, contract))).plan;
  const text = plan.supplemental_instructions.join(' ');
  assert.match(text, /Item OPS-53 is under review .* submit it again with --replace/);
  assert.match(text, /Items under review, not development work: OPS-54/);
});

test('changed criteria or a cancelled item block the accept; progress does not', async () => {
  const { root, write, read } = await project([{ id: 'OPS-60', title: 'A', status: 'in_progress', required: true, acceptance: ['one clause'] }, { id: 'OPS-61', title: 'B', status: 'in_progress', required: true }]);
  await projectItemSubmit(root, { project: 'ops', item: 'OPS-60', evidence: 'evidence/metrics.txt' });
  await projectItemSubmit(root, { project: 'ops', item: 'OPS-61', evidence: 'evidence/metrics.txt' });
  const backlog = await read('state/backlog.json');
  backlog.items[0].acceptance = ['one clause', 'two', 'three'];
  backlog.items[1].status = 'cancelled';
  await write('state/backlog.json', backlog);
  await assert.rejects(projectItemDecide(root, { project: 'ops', item: 'OPS-60', decision: 'accept' }), /changed in state\/backlog\.json since submission 1/);
  await assert.rejects(projectItemDecide(root, { project: 'ops', item: 'OPS-61', decision: 'accept' }), /changed in state\/backlog\.json since submission 1/);
  assert.equal((await read('state/backlog.json')).items[1].status, 'cancelled');
});

test('a short numeric id is an item only when called one; a refused auto accept asks for a resubmission', async () => {
  const { root, write, read } = await project([{ id: '2', title: 'Two', status: 'in_progress', required: true, ...LOCAL }]);
  await enqueueTask(root, { queue: 'opsq', title: 'ops', task: 'Work on project ops', projectId: 'ops' });
  const loose = await routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'opsq', title: 'ops', message: '继续当前 loop，补充要求：ops fix the 2 failing tests in v1.2' });
  assert.deepEqual(loose.amendment.project.items, [], 'a number in prose is not an item');
  const named = await routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'opsq', title: 'ops', message: '继续当前 loop，补充要求：ops item 2 also needs a chart' });
  assert.deepEqual(named.amendment.project.items, ['2']);
  // The pending amendment names item 2 after it was submitted: the review's
  // accept cannot be applied, and the item asks for a new submission.
  const submitted = await projectItemSubmit(root, { project: 'ops', item: '2', evidence: 'evidence/metrics.txt' });
  await routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'opsq', title: 'ops', message: '继续当前 loop，补充要求：ops item 2 needs a legend too' });
  const token = await running(root, submitted.reviewTaskId);
  const reviewed = await projectItemReview(root, { project: 'ops', item: '2', verdict: 'accept', reason: 'clause 1', reviewToken: token });
  assert.equal(reviewed.state, 'resubmit_required');
  const status = await projectStatus(root, { project: 'ops' });
  assert.ok(status.needsAttention.includes('item_resubmit_required'));
  void write; void read;
});

test('the run check: gate flags, forged receipts, swapped amendments and unbound tasks are reported; a person always sees them', async () => {
  const { root } = await project([{ id: 'OPS-60', title: 'Production failover', status: 'in_progress', required: true }, { id: 'OPS-61', title: 'B', status: 'in_progress', required: true }]);
  // An owner item turned into a local-only one.
  const { task: flip } = await enqueueTask(root, { queue: 'opsq', title: 'ops OPS-60', task: 'Work on project ops item OPS-60', projectId: 'ops' });
  const flipped = await runWorker(root, flip, editBacklog(root, "Object.assign(backlog.items[0], { scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false });"));
  assert.match(flipped.integrity_issues.join(' '), /gate flags .* of item OPS-60 were changed/);
  assert.equal(flipped.outcome, 'ready_for_human_review', 'a run without a valid checkpoint still goes to a person');
  // A receipt written by hand is not an acceptance.
  const { task: forge } = await enqueueTask(root, { queue: 'opsq', title: 'ops OPS-61', task: 'Work on project ops item OPS-61', projectId: 'ops' });
  const forged = await runWorker(root, forge, `import { mkdir, readFile, writeFile } from 'node:fs/promises';
const dir = ${JSON.stringify(path.join(root, 'runtime/loops/projects/ops/item-reviews'))};
await mkdir(dir, { recursive: true });
await writeFile(dir + '/ops-61-x.json', JSON.stringify({ version: 1, project: 'ops', item: 'OPS-61', state: 'accepted', submissions: [], receipts: [{ submission: 1, decision: 'accept', appliedAt: new Date().toISOString() }] }));
const file = ${JSON.stringify(path.join(root, 'state/backlog.json'))};
const backlog = JSON.parse(await readFile(file, 'utf8'));
backlog.items[1].status = 'accepted';
await writeFile(file, JSON.stringify(backlog));`);
  assert.match(forged.integrity_issues.join(' '), /backlog item OPS-61 was set to accepted without a review receipt/);
  // One pending amendment swapped for another.
  const { writeFile: wf, mkdir: md } = await import('node:fs/promises');
  await md(path.join(root, 'runtime/loops/projects/ops'), { recursive: true });
  await wf(path.join(root, 'runtime/loops/projects/ops/reconciliation.json'), JSON.stringify({ version: 1, pending: [{ queue: 'opsq', taskId: 'a', sequence: 1, items: ['OPS-61'], authorityDigests: {} }], receipts: [] }));
  const { task: swap } = await enqueueTask(root, { queue: 'opsq', title: 'ops swap', task: 'Work on project ops item OPS-61', projectId: 'ops' });
  const swapped = await runWorker(root, swap, `import { writeFile } from 'node:fs/promises';
await writeFile(${JSON.stringify(path.join(root, 'runtime/loops/projects/ops/reconciliation.json'))}, JSON.stringify({ version: 1, pending: [{ queue: 'opsq', taskId: 'b', sequence: 1, items: [], authorityDigests: {} }], receipts: [] }));`);
  assert.match(swapped.integrity_issues.join(' '), /pending project reconciliation was cleared without a receipt/);
  // A task that does not name the project is checked against every project.
  await wf(path.join(root, 'runtime/loops/projects/ops/reconciliation.json'), JSON.stringify({ version: 1, pending: [], receipts: [] }));
  const { task: plain } = await enqueueTask(root, { queue: 'opsq', title: 'Update the README', task: 'Update the README' });
  const unbound = await runWorker(root, plain, `import { writeFile } from 'node:fs/promises';
await writeFile(${JSON.stringify(path.join(root, 'state/terminal.json'))}, JSON.stringify({ status: 'in_progress', unmet: [] }));`);
  assert.match(unbound.integrity_issues.join(' '), /in project ops, OPS-60 was removed from unmet/);
});

test('LOOP ITEM replies may end with punctuation', async () => {
  const { root } = await project([{ id: 'OPS-70', title: 'A', status: 'in_progress', required: true }]);
  const source = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'owner' };
  await projectItemSubmit(root, { project: 'ops', item: 'OPS-70', evidence: 'evidence/metrics.txt', ...source });
  const reply = await routeLoopMessage(root, { route: true, message: 'LOOP ITEM ops:OPS-70 reject：缺少回滚说明', ...source });
  assert.equal(reply.action, 'item_decided', JSON.stringify(reply));
  assert.equal(reply.item, 'OPS-70');
  assert.equal(reply.state, 'rejected');
});


test('submission freezes bytes: later checkpoint edits and deletion do not alter the review', async () => {
  const { root, write, read } = await project([{ id: 'SNAP', status: 'ready', ...LOCAL }]);
  const submitted = await projectItemSubmit(root, { project: 'ops', item: 'SNAP', evidence: 'evidence/metrics.txt' });
  const entry = submitted.submission.evidence[0];
  assert.equal(entry.sourcePath, 'evidence/metrics.txt');
  assert.notEqual(entry.path, entry.sourcePath);
  await write(entry.sourcePath, 'checkpoint now says submitted');
  await unlink(path.join(root, entry.sourcePath));
  assert.equal(await readFile(path.join(root, entry.path), 'utf8'), 'metrics ok\n');
  const task = await read(`runtime/loops/opsq/inbox/${submitted.reviewTaskId}.json`);
  assert.match(task.body, /frozen|snapshot/i);
  const request = await read(task.itemReview.request);
  assert.deepEqual(request.evidence, submitted.submission.evidence);
  const token = await running(root, submitted.reviewTaskId);
  assert.equal((await projectItemReview(root, { project: 'ops', item: 'SNAP', verdict: 'accept', reason: 'frozen metrics verified', reviewToken: token })).state, 'accepted');
});

test('replacement has a fresh snapshot; old bytes and request remain unchanged', async () => {
  const { root, write } = await project([{ id: 'SNAP', status: 'ready', ...LOCAL }]);
  const a = await projectItemSubmit(root, { project: 'ops', item: 'SNAP', evidence: 'evidence/metrics.txt' });
  await write('evidence/metrics.txt', 'new metrics');
  const b = await projectItemSubmit(root, { project: 'ops', item: 'SNAP', evidence: 'evidence/metrics.txt', replace: true });
  assert.equal(b.submission.sequence, 2);
  assert.notEqual(a.submission.evidence[0].path, b.submission.evidence[0].path);
  assert.equal(await readFile(path.join(root, a.submission.evidence[0].path), 'utf8'), 'metrics ok\n');
  assert.equal(await readFile(path.join(root, b.submission.evidence[0].path), 'utf8'), 'new metrics');
});

test('missing frozen evidence fails closed even if original is unchanged', async () => {
  const { root, read } = await project([{ id: 'SNAP', status: 'ready', ...LOCAL }]);
  const s = await projectItemSubmit(root, { project: 'ops', item: 'SNAP', evidence: 'evidence/metrics.txt' });
  await unlink(path.join(root, s.submission.evidence[0].path));
  const token = await running(root, s.reviewTaskId);
  await assert.rejects(projectItemReview(root, { project: 'ops', item: 'SNAP', verdict: 'accept', reason: 'ok', reviewToken: token }), /Evidence changed/);
  assert.notEqual((await read('state/backlog.json')).items[0].status, 'accepted');
});

test('legacy submissions still validate original paths and refuse changed bytes', async () => {
  const { root, write, read } = await project([{ id: 'SNAP', status: 'ready', ...LOCAL }]);
  const s = await projectItemSubmit(root, { project: 'ops', item: 'SNAP', evidence: 'evidence/metrics.txt' });
  const state = await read(s.file);
  state.submissions[0].evidence = [{ path: 'evidence/metrics.txt', sha256: s.submission.evidence[0].sha256 }];
  await write(s.file, state);
  await write('evidence/metrics.txt', 'modified legacy bytes');
  const token = await running(root, s.reviewTaskId);
  await assert.rejects(projectItemReview(root, { project: 'ops', item: 'SNAP', verdict: 'accept', reason: 'ok', reviewToken: token }), /Evidence changed/);
});

test('failed replacement preserves pending review and original snapshot', async () => {
  const { root, read } = await project([{ id: 'SNAP', status: 'ready', ...LOCAL }]);
  const a = await projectItemSubmit(root, { project: 'ops', item: 'SNAP', evidence: 'evidence/metrics.txt' });
  await assert.rejects(projectItemSubmit(root, { project: 'ops', item: 'SNAP', evidence: ['evidence/metrics.txt','missing.log'], replace: true }), /does not exist/);
  const state = await read(a.file);
  assert.equal(state.state, 'pending_review');
  assert.equal(state.submissions.length, 1);
  await read(`runtime/loops/opsq/inbox/${a.reviewTaskId}.json`);
});


test('resubmitting invalidated evidence cancels its stale waiting review without deciding it', async () => {
  const { root, write, read } = await project([{ id: 'SNAP', status: 'ready', ...LOCAL }]);
  const a = await projectItemSubmit(root, { project: 'ops', item: 'SNAP', evidence: 'evidence/metrics.txt' });
  const state = await read(a.file); state.state = 'evidence_changed'; await write(a.file, state);
  await mkdir(path.join(root, 'runtime/loops/opsq/waiting'), { recursive: true });
  await rename(path.join(root, `runtime/loops/opsq/inbox/${a.reviewTaskId}.json`), path.join(root, `runtime/loops/opsq/waiting/${a.reviewTaskId}.json`));
  const b = await projectItemSubmit(root, { project: 'ops', item: 'SNAP', evidence: 'evidence/metrics.txt', replace: true });
  assert.notEqual(b.reviewTaskId, a.reviewTaskId);
  assert.equal((await read(`runtime/loops/opsq/canceled/${a.reviewTaskId}.json`)).status, 'canceled');
  assert.equal((await read(b.file)).state, 'pending_review');
  assert.equal((await read('state/backlog.json')).items[0].status, 'ready');
});

test('concurrent replacements serialize distinct snapshots without overwriting earlier evidence', async () => {
  const { root, read } = await project([{ id: 'SNAP', status: 'ready', ...LOCAL }]);
  const results = await Promise.all([1,2].map(() => projectItemSubmit(root, { project: 'ops', item: 'SNAP', evidence: 'evidence/metrics.txt', replace: true })));
  assert.deepEqual(results.map(x => x.submission.sequence).sort(), [1,2]);
  assert.equal(new Set(results.map(x => x.submission.evidence[0].path)).size, 2);
  const state = await read(results[0].file);
  assert.equal(state.submissions.length, 2);
  for (const r of results) assert.equal(await readFile(path.join(root, r.submission.evidence[0].path), 'utf8'), 'metrics ok\n');
});

test('evidence with a long or multi-byte file name is frozen under a short name that keeps its extension', async () => {
  const { root, write } = await project([{ id: 'LONG', title: 'Long names', status: 'in_progress', required: true, ...LOCAL }]);
  const ascii = `evidence/${'a'.repeat(240)}.log`;
  const chinese = `evidence/${'验收报告'.repeat(20)}.json`;
  await write(ascii, 'long ascii name\n');
  await write(chinese, '{"ok":true}');
  const submitted = await projectItemSubmit(root, { project: 'ops', item: 'LONG', evidence: `${ascii},${chinese}`, summary: 'long names' });
  const [first, second] = submitted.submission.evidence;
  assert.equal(first.sourcePath, ascii);
  assert.equal(second.sourcePath, chinese);
  assert.match(path.basename(first.path), /^0001-[0-9a-f]{16}\.log$/);
  assert.match(path.basename(second.path), /^0002-[0-9a-f]{16}\.json$/);
  assert.equal(await readFile(path.join(root, first.path), 'utf8'), 'long ascii name\n');
  // A short name keeps its own name.
  await write('evidence/short.txt', 'short\n');
  const short = await projectItemSubmit(root, { project: 'ops', item: 'LONG', evidence: 'evidence/short.txt', summary: 'short', replace: true });
  assert.match(path.basename(short.submission.evidence[0].path), /^0001-short\.txt$/);
});

test('a replacement that fails after freezing leaves the previous submission, its review and no new copies', async () => {
  const { root, read, write } = await project([{ id: 'KEEP', title: 'Keep the review', status: 'in_progress', required: true, ...LOCAL }]);
  const first = await projectItemSubmit(root, { project: 'ops', item: 'KEEP', evidence: 'evidence/metrics.txt', summary: 'first' });
  const { readdir } = await import('node:fs/promises');
  const evidenceDir = path.join(root, 'runtime/loops/projects/ops/item-reviews/evidence');
  const before = await readdir(evidenceDir);
  // The review request cannot be written: its directory is a file now.
  const requests = path.join(root, 'runtime/loops/projects/ops/item-reviews/requests');
  await rename(requests, `${requests}.moved`);
  await write('runtime/loops/projects/ops/item-reviews/requests', 'not a directory');
  await assert.rejects(projectItemSubmit(root, { project: 'ops', item: 'KEEP', evidence: 'evidence/metrics.txt', summary: 'second', replace: true }));
  const state = await read(path.relative(root, path.join(root, first.file)));
  assert.equal(state.state, 'pending_review');
  assert.equal(state.submissions.length, 1);
  assert.ok(await read(`runtime/loops/opsq/inbox/${first.reviewTaskId}.json`), 'the previous review is still queued');
  assert.deepEqual((await readdir(evidenceDir)).sort(), before.sort(), 'no copies of the failed submission remain');
});

test('Feishu rich text hyphens: preserve binding and refuse ambiguous ids', async () => {
  const row = { id: 'OPS-2', title: 'Export', required: true, status: 'in_progress' };
  const { root, write, read } = await project([row]);
  const projectId = 'ops-test';
  await write('configs/loops/projects/ops-test.json', { ...await read('configs/loops/projects/ops.json'), project: projectId });
  const source = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' };
  await projectItemSubmit(root, { project: projectId, item: row.id, evidence: 'evidence/metrics.txt', ...source });
  const run = (extra = {}) => routeLoopMessage(root, { route: true, message: 'LOOP ITEM ops\\-test:OPS\\-2 accept', ...source, ...extra });
  assert.match((await run({ sourceTarget: 'chat:2' })).reason, /another conversation/);
  assert.match((await run({ message: 'LOOP ITEM ops\\-test:OPS\\-2 reject' })).reason, /needs --reason/);
  await write('state/backlog.json', { items: [row, { ...row, id: 'OPS\\-2' }] });
  assert.match((await run()).reason, /Ambiguous/);
  await write('state/backlog.json', { items: [row] });
  assert.equal((await run()).state, 'accepted');
  assert.equal((await run()).action, 'item_decision_refused');
});
test('Feishu mixed escapes: preserve binding and refuse ambiguous ids', async () => {
  const row = { id: 'OPS-2_a', title: 'Export', required: true, status: 'in_progress' };
  const { root, write, read } = await project([row]);
  const projectId = 'ops-test_b';
  await write('configs/loops/projects/ops-test_b.json', { ...await read('configs/loops/projects/ops.json'), project: projectId });
  const source = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' };
  await projectItemSubmit(root, { project: projectId, item: row.id, evidence: 'evidence/metrics.txt', ...source });
  const run = (extra = {}) => routeLoopMessage(root, { route: true, message: 'LOOP ITEM ops\\-test\\_b:OPS\\-2\\_a accept', ...source, ...extra });
  assert.match((await run({ sourceTarget: 'chat:2' })).reason, /another conversation/);
  assert.match((await run({ message: 'LOOP ITEM ops\\-test\\_b:OPS\\-2\\_a reject' })).reason, /needs --reason/);
  await write('state/backlog.json', { items: [row, { ...row, id: 'OPS\\-2\\_a' }] });
  assert.match((await run()).reason, /Ambiguous/);
  await write('state/backlog.json', { items: [row] });
  assert.equal((await run()).state, 'accepted');
  assert.equal((await run()).action, 'item_decision_refused');
});

test('only a review or a change draft is told to report no changed files', async () => {
  const { root } = await project([{ id: 'OPS-3', title: 'Export', required: true, status: 'in_progress' }]);
  const plan = async (options) => {
    const { task } = await enqueueTask(root, { queue: 'opsq', title: 'Draft change log for the API', task: 'Implement it.', projectId: 'ops', ...options });
    const contract = await writeTaskContract(root, 'opsq', task, {});
    return { task, text: (await writeDevPlan(root, 'opsq', task, contract, await writeAcceptancePlan(root, 'opsq', task, contract))).plan.supplemental_instructions.join(' ') };
  };
  assert.doesNotMatch((await plan({})).text, /files_changed: \[\]/);
  assert.match((await plan({ changeRequest: { project: 'ops', id: 'CR-001' } })).text, /files_changed: \[\]/);
  // The submission command names the producer, whose environment may lack it.
  const { task, text } = await plan({ backlogItemId: 'OPS-3' });
  assert.match(text, new RegExp(`--item ["']?OPS-3["']? --queue ["']?opsq["']? --task-id ["']?${task.id}["']? --evidence`));
});
