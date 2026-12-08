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

test('verification given as an object says it must be an array', async () => {
  const { judgement, review } = await judge([cp({ verification: { tests: 'passed' } })]);
  assert.equal(judgement.outcome, 'needs_revision');
  assert.match(JSON.stringify((await review('cp1')).failed), /verification is an object; it must be an array of strings/);
});
