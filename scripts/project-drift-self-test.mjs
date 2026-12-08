#!/usr/bin/env node
// Judging rules from the plan/backlog drift report: boundaries needed later do
// not block now, plain-text blockers say how to record a later one, made-up
// milestone labels and status-only phase records do not loop a finished task,
// and a malformed verification field says what is wrong.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildFinalJudgement, writeAcceptanceReviews } from '../lib/core.mjs';

async function judge(checkpoints, { milestones = ['cp1'] } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-drift-judge-'));
  for (const cp of checkpoints) {
    await mkdir(path.join(root, 'rt/checkpoints'), { recursive: true });
    await writeFile(path.join(root, 'rt/checkpoints', `${cp.checkpoint_id}.json`), JSON.stringify(cp));
  }
  const contract = { task_id: 't1', risk_level: 'low', requires_human_gate: false, task_scope: 'scoped_task' };
  const plan = { functional_checks: [], regression_checks: [], negative_tests: [], rubric: [], automation: [], required_evidence: ['verification'] };
  const devPlan = { plan: { checkpoints: milestones.map((id) => ({ id })) }, checkpointsDir: 'rt/checkpoints', reviewsDir: 'rt/reviews' };
  const reviews = await writeAcceptanceReviews(root, 'q', { id: 't1' }, { contract }, { plan }, devPlan);
  const review = async (id) => JSON.parse(await readFile(path.join(root, 'rt/reviews', `${id}.json`), 'utf8'));
  return { review, reviews, judgement: buildFinalJudgement(contract, plan, devPlan.plan, { count: checkpoints.length }, reviews, { dispatchStatus: 'completed' }) };
}
const cp = (extra) => ({ task_id: 't1', checkpoint_id: 'cp1', milestone_id: 'cp1', status: 'ready_for_acceptance', summary: 's', verification: ['npm test: pass'], blockers: [], risks: [], next_action: 'complete', ...extra });

test('a blocker needed only after acceptance does not block the release being accepted', async () => {
  for (const neededWhen of ['after_acceptance', 'after_completion', 'future', 'later']) {
    const { judgement } = await judge([cp({ blockers: [{ action: 'publish v2', required_authority: 'owner approval', authorization_state: 'missing', needed_when: neededWhen }] })]);
    assert.equal(judgement.outcome, 'ready_to_apply', neededWhen);
  }
  const now = await judge([cp({ blockers: [{ action: 'deploy', required_authority: 'owner approval', authorization_state: 'missing', needed_when: 'now' }] })]);
  assert.equal(now.judgement.outcome, 'blocked', 'a boundary needed now still blocks');
  const forced = await judge([cp({ blockers: [{ action: 'deploy', required_authority: 'owner', authorization_state: 'missing', needed_when: 'after_acceptance', materialize: true }] })]);
  assert.equal(forced.judgement.outcome, 'blocked', 'materialize: true still blocks');
});

test('a plain-text blocker still blocks, and the review says how to record a later one', async () => {
  const { review, judgement } = await judge([cp({ blockers: ['Release v2 needs owner approval after acceptance'] })]);
  assert.equal(judgement.outcome, 'blocked');
  const written = await review('cp1');
  assert.deepEqual(written.unstructured_blockers, ['Release v2 needs owner approval after acceptance']);
  assert.match(written.blocker_format_hint, /needed_when": "after_acceptance"/);
});

test('a made-up milestone label on a single-milestone plan says which label to use', async () => {
  const { judgement } = await judge([cp({ checkpoint_id: 'ops-final', milestone_id: 'OPS-2-closeout' })]);
  assert.equal(judgement.outcome, 'needs_revision', 'labels stay scope identities');
  assert.match(judgement.reasons.join(' '), /ops-final is accepted but its milestone_id "OPS-2-closeout" is not a planned milestone \(cp1\)/);
  assert.match(judgement.next_actions.join(' '), /milestone_id "cp1"/);
});

test('a status-only phase record is settled by a later accepted checkpoint of the same task', async () => {
  const t0 = Date.now();
  const phase = cp({ checkpoint_id: 'p1', milestone_id: 'phase-a', status: 'in_progress', created_at: new Date(t0).toISOString() });
  const done = cp({ checkpoint_id: 'p2', milestone_id: 'cp1', created_at: new Date(t0 + 1000).toISOString() });
  assert.equal((await judge([phase, done])).judgement.outcome, 'ready_to_apply');
  const noClock = await judge([{ ...phase, created_at: undefined }, { ...done, created_at: undefined }]);
  assert.equal(noClock.judgement.outcome, 'needs_revision', 'without clocks nothing is settled');
  const realFailure = await judge([{ ...phase, milestone_id: 'cp9', status: 'ready_for_acceptance', verification: [] }, done]);
  assert.equal(realFailure.judgement.outcome, 'needs_revision', 'a real failed check is never settled this way');
});

test('a phase record is not settled when the clocks contradict each other', async () => {
  const t0 = Date.now();
  const phase = cp({ checkpoint_id: 'p1', status: 'in_progress', sequence: 5, created_at: new Date(t0).toISOString() });
  const done = cp({ checkpoint_id: 'p2', sequence: 4, created_at: new Date(t0 + 1000).toISOString() });
  assert.equal((await judge([phase, done])).judgement.outcome, 'needs_revision');
});

test('boundaries needed later are reported, and a checkpoint blocked only by them is told to mark itself ready', async () => {
  const later = { action: 'deploy to production', required_authority: 'owner approval', authorization_state: 'missing', needed_when: 'after_acceptance' };
  const { judgement } = await judge([cp({ blockers: [later] })]);
  assert.equal(judgement.outcome, 'ready_to_apply');
  assert.deepEqual(judgement.later_boundaries, ['deploy to production (after_acceptance; needs owner approval)']);
  assert.match(judgement.residual_risks.join(' '), /Needed later, not authorized by this acceptance: deploy to production/);
  const { review } = await judge([cp({ status: 'blocked', blockers: [later] })]);
  assert.match(JSON.stringify((await review('cp1')).failed), /its only blockers are needed later .* mark it ready_for_acceptance/);
});

test('verification given as an object says it must be an array', async () => {
  const { judgement, review } = await judge([cp({ verification: { tests: 'passed' } })]);
  assert.equal(judgement.outcome, 'needs_revision');
  assert.match(JSON.stringify((await review('cp1')).failed), /verification is an object; it must be an array of strings/);
});

// ---- Project reconciliation (amendments vs the project's own files) ----
import { enqueueTask, projectReconcile, projectStatus, routeLoopMessage, runQueueOnce } from '../lib/core.mjs';

async function opsProject() {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-drift-project-'));
  const write = async (file, value) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), JSON.stringify(value)); };
  await write('configs/loops/projects/ops.json', {
    schemaVersion: 1, project: 'ops', type: 'web_app', goal: 'g', contractVersion: 'r1',
    queues: [{ queue: 'opsq', kind: 'standard' }],
    backlogSource: 'state/backlog.json', terminalContract: 'state/terminal.json'
  });
  await write('state/backlog.json', { items: [{ id: 'OPS-2', status: 'in_progress', required: true, remaining: ['Deploy automatic failover'] }, { id: 'OPS-3', status: 'ready', required: true }] });
  await write('state/terminal.json', { status: 'in_progress', unmet: ['OPS-2', 'OPS-3'], blockers: [] });
  const { task } = await enqueueTask(root, { queue: 'opsq', title: 'ops OPS-2', task: 'Work on project ops item OPS-2', projectId: 'ops' });
  return { root, write, task };
}

test('an amendment of a project task marks the project for reconciliation until its files are updated', async () => {
  const { root, write, task } = await opsProject();
  const amended = await routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'opsq', title: 'ops',
    message: '继续当前 loop，补充要求：ops OPS-2 范围改为 fail-closed/manual recovery，持续监控延期' });
  assert.equal(amended.taskId, task.id);
  assert.equal(amended.amendment.project?.id, 'ops');
  assert.deepEqual(amended.amendment.project.items, ['OPS-2'], 'items named in the amendment');
  let status = await projectStatus(root, { project: 'ops' });
  assert.equal(status.consistency.ok, false);
  assert.equal(status.consistency.reconciliation.required, true);
  assert.ok(status.needsAttention.includes('reconciliation_required'));
  assert.match(status.nextActions.join(' '), /project-reconcile --project ops/);
  // The next run's plan tells the worker to update the project files first.
  const worker = path.join(root, 'w.mjs');
  await writeFile(worker, `import { readFile, writeFile } from 'node:fs/promises';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
await writeFile(${JSON.stringify(path.join(root, 'plan-seen.json'))}, JSON.stringify(plan));`);
  await runQueueOnce(root, { queue: 'opsq', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  const seen = JSON.parse(await readFile(path.join(root, 'plan-seen.json'), 'utf8'));
  assert.equal(seen.project_reconciliation?.required, true);
  assert.match(seen.supplemental_instructions.join(' '), /project-reconcile --root ["'].*["'] --project ops/);
  // Nothing changed: refused unless told no change was needed.
  await assert.rejects(projectReconcile(root, { project: 'ops' }), /None of the project's authoritative files .* changed/);
  await write('state/terminal.json', { status: 'in_progress', unmet: ['OPS-2', 'OPS-3'], blockers: [], scope: { 'OPS-2': 'fail-closed/manual recovery; monitoring deferred' } });
  const reconciled = await projectReconcile(root, { project: 'ops', note: 'OPS-2 scope narrowed' });
  assert.equal(reconciled.reconciled, 1);
  assert.deepEqual(reconciled.receipt.changedFiles, ['state/terminal.json']);
  assert.deepEqual(reconciled.receipt.items, ['OPS-2']);
  status = await projectStatus(root, { project: 'ops' });
  assert.equal(status.consistency.reconciliation.required, false);
  assert.equal(status.consistency.reconciliation.lastReceipt.note, 'OPS-2 scope narrowed');
  assert.equal((await projectReconcile(root, { project: 'ops' })).reconciled, 0);
});

test('an amendment that needs no project change is reconciled explicitly', async () => {
  const { root } = await opsProject();
  await routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'opsq', title: 'ops', message: '继续当前 loop，补充要求：ops 日志里多打一行', items: 'OPS-3' });
  const status = await projectStatus(root, { project: 'ops' });
  assert.deepEqual(status.consistency.reconciliation.pending[0].items, ['OPS-3'], 'explicit items win');
  const result = await projectReconcile(root, { project: 'ops', noChange: true });
  assert.equal(result.receipt.noChange, true);
});

test('an item done in the backlog but unmet in the terminal contract is a conflict, not remaining work', async () => {
  const { root, write } = await opsProject();
  await write('state/backlog.json', { items: [{ id: 'OPS-2', status: 'completed', required: true }, { id: 'OPS-3', status: 'ready', required: true }] });
  const status = await projectStatus(root, { project: 'ops' });
  assert.deepEqual(status.consistency.conflicts.map((item) => item.id), ['OPS-2']);
  assert.ok(status.needsAttention.includes('completion_record_conflict'));
  assert.match(status.nextActions.join(' '), /submit each for review \(loop-engineering project-item-submit --project ops/);
});

test('amending when nothing runs reaches the last finished task from the conversation and runs it again', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-drift-finished-'));
  const worker = path.join(root, 'w.mjs'); await writeFile(worker, 'process.exit(0)');
  const { task } = await enqueueTask(root, { queue: 'q', title: 'inspect', task: 'Inspect a local file, then verify.', sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' });
  await runQueueOnce(root, { queue: 'q', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  const result = await routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'q', message: 'continue the current loop: also cover Windows', sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' });
  assert.equal(result.action, 'finished_task_amended');
  assert.equal(result.taskId, task.id);
  assert.match(result.file, /inbox/);
  await assert.rejects(routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'q', message: 'continue the current loop: x', sourceChannel: 'feishu', sourceTarget: 'chat:2' }), /No running, queued or finished loop task/, 'another conversation');
});
