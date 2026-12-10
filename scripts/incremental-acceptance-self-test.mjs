#!/usr/bin/env node
// Incremental acceptance: a checkpoint's review is reused (and its review
// file left alone) while the checkpoint, the contract, the acceptance plan
// and the reviewer are unchanged; anything else rebuilds it. The runner
// records the order in which it first saw each checkpoint file, so a later
// checkpoint supersedes earlier ones even when the worker wrote no clocks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildFinalJudgement, selectEffectiveAcceptanceReviews, taskRuntimeDirFor, writeAcceptanceReviews } from '../lib/core.mjs';

const taskId = 'inc-task';
const queue = 'inc';
const baseContract = { task_id: taskId, task_scope: 'project', requires_human_gate: false, constraints: { blocked_actions: ['deploy'] } };
const basePlan = { checkpoints: [{ id: 'm' }] };
const baseAcceptance = { functional_checks: [], regression_checks: [], negative_tests: [], edge_cases: [], manual_review: [], automation: [], rubric: [{ id: 'works', required: true }] };
const accepted = (id, extra = {}) => ({ task_id: taskId, checkpoint_id: id, milestone_id: 'm', status: 'ready_for_acceptance', summary: `Done ${id}`, verification: ['npm test: passed'], risks: [], blockers: [], files_changed: ['a.txt'], ...extra });
const blocked = (id, extra = {}) => ({ ...accepted(id), status: 'blocked', blockers: ['Owner must provide the API key'], ...extra });

async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-incremental-acceptance-'));
  await mkdir(path.join(root, 'checkpoints'), { recursive: true });
  return root;
}
const put = (root, name, value) => writeFile(path.join(root, 'checkpoints', `${name}.json`), typeof value === 'string' ? value : JSON.stringify(value));
const devPlan = { plan: basePlan, checkpointsDir: 'checkpoints', reviewsDir: 'reviews' };
const pass = (root, { contract = baseContract, acceptance = baseAcceptance, ...options } = {}) =>
  writeAcceptanceReviews(root, queue, { id: taskId }, { contract }, { plan: acceptance }, devPlan, options);
const reviewInode = async (root, id) => (await stat(path.join(root, 'reviews', `${id}.json`))).ino;
const inodes = async (root, ids) => Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await reviewInode(root, id)])));
const effective = (result, contract = baseContract) => selectEffectiveAcceptanceReviews(basePlan, result, contract).map((review) => review.checkpointId).sort();

test('an unchanged checkpoint reuses its review and does not rewrite the review file', async () => {
  const root = await workspace();
  try {
    for (const id of ['a', 'b', 'c']) await put(root, id, accepted(id));
    const first = await pass(root);
    const before = await inodes(root, ['a', 'b', 'c']);
    const reviewBytes = await readFile(path.join(root, 'reviews', 'a.json'), 'utf8');
    const second = await pass(root);
    assert.deepEqual(await inodes(root, ['a', 'b', 'c']), before, 'review files were not rewritten');
    assert.equal(await readFile(path.join(root, 'reviews', 'a.json'), 'utf8'), reviewBytes);
    assert.deepEqual(second, first, 'a cached pass reports the same reviews');
    assert.deepEqual(second.critic_summary, first.critic_summary);
    // The seal still gets the bytes that were judged.
    assert.deepEqual([...second.reviewedBytes.keys()].sort(), ['a.json', 'b.json', 'c.json']);
    assert.equal(second.reviewedBytes.get('a.json').toString('utf8'), JSON.stringify(accepted('a')));
    const cache = JSON.parse(await readFile(path.join(taskRuntimeDirFor(root, queue, taskId), 'acceptance-review-cache.json'), 'utf8'));
    assert.deepEqual(Object.keys(cache.reviews).sort(), ['a.json', 'b.json', 'c.json']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a change to a checkpoint, the contract, the plan or the amendments rebuilds the review', async () => {
  const root = await workspace();
  try {
    for (const id of ['a', 'b']) await put(root, id, accepted(id));
    await pass(root);
    let before = await inodes(root, ['a', 'b']);
    // Checkpoint bytes: only that review is rebuilt.
    await put(root, 'a', accepted('a', { verification: [] }));
    let result = await pass(root);
    assert.equal(result.reviews.find((review) => review.checkpointId === 'a').status, 'revise');
    assert.notEqual(await reviewInode(root, 'a'), before.a);
    assert.equal(await reviewInode(root, 'b'), before.b);
    // Contract: every review is rebuilt.
    before = await inodes(root, ['a', 'b']);
    const contract = { ...baseContract, risk_level: 'L2' };
    await pass(root, { contract });
    const afterContract = await inodes(root, ['a', 'b']);
    assert.notEqual(afterContract.a, before.a);
    assert.notEqual(afterContract.b, before.b);
    // Acceptance plan: every review is rebuilt, and the new plan is used.
    const acceptance = { ...baseAcceptance, rubric: [{ id: 'works', required: true }, { id: 'fast', required: true }] };
    result = await pass(root, { contract, acceptance });
    const afterPlan = await inodes(root, ['a', 'b']);
    assert.notEqual(afterPlan.a, afterContract.a);
    assert.notEqual(afterPlan.b, afterContract.b);
    assert(JSON.parse(await readFile(path.join(root, 'reviews', 'b.json'), 'utf8')).passed.includes('Rubric considered: fast'));
    // Amendment: a checkpoint that does not confirm it is now unconfirmed.
    assert.equal(result.reviews.find((review) => review.checkpointId === 'b').amendmentUnconfirmed, null);
    const amended = { ...contract, amendments: [{ sequence: 1, requested_at: '2020-01-01T00:00:00Z' }] };
    result = await pass(root, { contract: amended, acceptance });
    assert.equal(result.reviews.find((review) => review.checkpointId === 'b').amendmentUnconfirmed, 1);
    assert.notEqual(await reviewInode(root, 'b'), afterPlan.b);
    // Unchanged again: reused.
    const settled = await inodes(root, ['a', 'b']);
    await pass(root, { contract: amended, acceptance });
    assert.deepEqual(await inodes(root, ['a', 'b']), settled);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a missing review file is written again, and a corrupt cache only means a rebuild', async () => {
  const root = await workspace();
  try {
    await put(root, 'a', accepted('a'));
    const first = await pass(root);
    await rm(path.join(root, 'reviews', 'a.json'));
    await pass(root);
    assert.equal(JSON.parse(await readFile(path.join(root, 'reviews', 'a.json'), 'utf8')).status, 'accepted');
    const runtime = taskRuntimeDirFor(root, queue, taskId);
    await writeFile(path.join(runtime, 'acceptance-review-cache.json'), '{not json');
    await writeFile(path.join(runtime, 'checkpoint_order.json'), '[]');
    const rebuilt = await pass(root);
    assert.deepEqual(rebuilt.reviews.map(({ status, checkpointId, checkpointDigest }) => ({ status, checkpointId, checkpointDigest })),
      first.reviews.map(({ status, checkpointId, checkpointDigest }) => ({ status, checkpointId, checkpointDigest })));
    assert.equal(JSON.parse(await readFile(path.join(runtime, 'acceptance-review-cache.json'), 'utf8')).version, 1);
    // A pass that does not persist reviews still never writes review files.
    await rm(path.join(root, 'reviews'), { recursive: true });
    await pass(root, { persist: false });
    await assert.rejects(stat(path.join(root, 'reviews', 'a.json')), /ENOENT/);
    await pass(root);
    assert.equal(JSON.parse(await readFile(path.join(root, 'reviews', 'a.json'), 'utf8')).status, 'accepted');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an invalid checkpoint is never cached and a repaired one is reviewed', async () => {
  const root = await workspace();
  try {
    await put(root, 'a', '{');
    let result = await pass(root);
    assert.equal(result.reviews[0].invalidCheckpoint, true);
    result = await pass(root);
    assert.equal(result.reviews[0].invalidCheckpoint, true);
    await put(root, 'a', accepted('a'));
    result = await pass(root);
    assert.equal(result.reviews[0].status, 'accepted');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a resolved blocker in an old clockless checkpoint is superseded by a newer clockless one', async () => {
  const root = await workspace();
  try {
    await put(root, 'old', blocked('old'));
    let result = await pass(root);
    assert.deepEqual(effective(result), ['old']);
    await put(root, 'new', accepted('new'));
    result = await pass(root);
    const byId = Object.fromEntries(result.reviews.map((review) => [review.checkpointId, review]));
    assert(byId.new.observedPass > byId.old.observedPass, 'the runner saw new.json in a later pass');
    assert.deepEqual(effective(result), ['new']);
    const judgement = buildFinalJudgement(baseContract, baseAcceptance, basePlan, { count: 2 }, result, { dispatchStatus: 'completed' });
    assert.notEqual(judgement.outcome, 'blocked');
    // Rewriting (or the fence restoring) the old file does not make it new.
    await put(root, 'old', blocked('old', { summary: 'touched again' }));
    result = await pass(root);
    assert.deepEqual(effective(result), ['new']);
    // Ordered worker clocks still win over the runner's observation.
    await put(root, 'late', blocked('late', { sequence: 1, created_at: '2020-01-01T00:00:00Z' }));
    await put(root, 'new', accepted('new', { sequence: 2, created_at: '2020-01-02T00:00:00Z' }));
    result = await pass(root);
    assert.deepEqual(effective(result), ['new']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('clockless checkpoints first seen in the same pass stay live (no evidence of their order)', async () => {
  const root = await workspace();
  try {
    await put(root, 'old', blocked('old'));
    await put(root, 'new', accepted('new'));
    const result = await pass(root);
    assert.deepEqual(effective(result), ['new', 'old']);
    // Order of first sight in one pass: worker clocks, then mtime, then name.
    await put(root, 'z-first', accepted('z-first', { created_at: '2020-01-01T00:00:00Z' }));
    await put(root, 'a-second', accepted('a-second'));
    await put(root, 'b-second', accepted('b-second'));
    const now = new Date();
    for (const name of ['a-second', 'b-second']) await utimes(path.join(root, 'checkpoints', `${name}.json`), now, now);
    await pass(root);
    const order = JSON.parse(await readFile(path.join(taskRuntimeDirFor(root, queue, taskId), 'checkpoint_order.json'), 'utf8'));
    const seq = (name) => order.files[`${name}.json`].sequence;
    assert(seq('z-first') < seq('a-second') && seq('a-second') < seq('b-second'));
    assert(seq('new') < seq('z-first'));
    assert.equal(order.files['z-first.json'].pass, order.files['b-second.json'].pass);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the second pass over 300 checkpoints reuses every review', async () => {
  const root = await workspace();
  try {
    const ids = Array.from({ length: 300 }, (_, i) => `cp${String(i).padStart(3, '0')}`);
    for (const [i, id] of ids.entries()) {
      await put(root, id, i % 3 === 0 ? blocked(id, { milestone_id: `m${i}` }) : accepted(id, { milestone_id: `m${i}`, verification: ['npm test: passed', `case ${i}`], risks: [`risk ${i}`] }));
    }
    let started = performance.now();
    const first = await pass(root);
    const firstMs = performance.now() - started;
    const before = await inodes(root, ids);
    started = performance.now();
    const second = await pass(root);
    const secondMs = performance.now() - started;
    started = performance.now();
    await pass(root);
    const thirdMs = performance.now() - started;
    console.log(`300 checkpoints: first pass ${firstMs.toFixed(1)} ms, cached passes ${secondMs.toFixed(1)} ms and ${thirdMs.toFixed(1)} ms`);
    assert.deepEqual(await inodes(root, ids), before, 'no review file was rewritten');
    assert.deepEqual(second, first);
    assert(Math.min(secondMs, thirdMs) < firstMs, 'a cached pass is faster than a full rebuild');
    started = performance.now();
    selectEffectiveAcceptanceReviews({ checkpoints: [{ id: 'm' }] }, { reviews: second.reviews.map((review) => ({ ...review, milestoneId: 'm' })) }, baseContract);
    console.log(`300-review frontier: ${(performance.now() - started).toFixed(1)} ms`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
