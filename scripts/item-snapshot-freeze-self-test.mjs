#!/usr/bin/env node
// A submitted item's snapshot is frozen on what the review judges. Dynamic
// run/review state has exactly one sanctioned home (loopProgress, plus the
// progress status and the loop's own loopAcceptance receipt), so recording it
// while a submission is pending cannot invalidate the submission or alter an
// accepted item. Fail closed: every other field - including a new one - is
// frozen content, so real pollution of the item is still refused, and the
// refusal now names the fields that changed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { issueItemReviewToken, projectItemReview, projectItemSubmit } from '../lib/core.mjs';

const LOCAL = { scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false };
async function project(items) {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-item-freeze-'));
  const write = async (file, value) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value)); };
  await write('configs/loops/projects/ops.json', { schemaVersion: 1, project: 'ops', type: 'web_app', goal: 'g', queues: [{ queue: 'opsq', kind: 'standard' }], backlogSource: 'state/backlog.json', terminalContract: 'state/terminal.json' });
  await write('state/backlog.json', { items });
  await write('state/terminal.json', { status: 'in_progress', unmet: items.map((item) => item.id), blockers: [] });
  await write('evidence/metrics.txt', 'metrics ok\n');
  const read = async (file) => JSON.parse(await readFile(path.join(root, file), 'utf8'));
  // The reviewer's one-time token comes from the review task's own run.
  const token = async (taskId) => {
    // The queue the review task is enqueued in depends on the project spec
    // and the caller's environment: find the one that holds it.
    const queues = await readdir(path.join(root, 'runtime/loops'));
    const queue = (await Promise.all(queues.map(async (name) => await access(path.join(root, 'runtime/loops', name, 'inbox', `${taskId}.json`)).then(() => name, () => null)))).find(Boolean);
    assert.ok(queue, `review task ${taskId} is enqueued`);
    await mkdir(path.join(root, 'runtime/loops', queue, 'active'), { recursive: true });
    const active = path.join(root, 'runtime/loops', queue, 'active', `${taskId}.json`);
    await rename(path.join(root, 'runtime/loops', queue, 'inbox', `${taskId}.json`), active);
    return issueItemReviewToken(root, JSON.parse(await readFile(active, 'utf8')), 'run-1');
  };
  // Mutate one item the way a later worker would, in place.
  const patch = async (id, fields) => {
    const backlog = await read('state/backlog.json');
    backlog.items = backlog.items.map((item) => String(item.id) === id ? { ...item, ...fields } : item);
    await write('state/backlog.json', backlog);
  };
  return { root, read, write, token, patch };
}
const item = (id, extra = {}) => ({ id, title: `Thing ${id}`, status: 'in_progress', required: true, acceptanceCriteria: ['renders live metrics'], ...LOCAL, ...extra });

test('dynamic run state does not invalidate a pending submission, and the frozen content still does', async () => {
  const ctx = await project([item('OPS-1'), item('OPS-2'), item('OPS-3')]);
  // 1. Dynamic state written after submission: the accept still applies.
  const first = await projectItemSubmit(ctx.root, { project: 'ops', item: 'OPS-1', evidence: 'evidence/metrics.txt' });
  const snapshot = (await ctx.read(first.file)).submissions[0].itemSnapshot;
  assert.ok(snapshot.fields.title && snapshot.fields.acceptanceCriteria, 'per-field digests are recorded');
  assert.equal(snapshot.fields.loopProgress, undefined, 'dynamic state is outside the frozen snapshot');
  assert.deepEqual(snapshot.dynamicFields, ['status', 'loopAcceptance', 'loopProgress', 'updatedAt']);
  await ctx.patch('OPS-1', { loopProgress: { lastRun: 'run-7', notes: 'closeout pass 2', reviewState: { round: 3 } }, status: 'completed', updatedAt: new Date().toISOString() });
  const accepted = await projectItemReview(ctx.root, { project: 'ops', item: 'OPS-1', verdict: 'accept', reason: 'clause 1: evidence/metrics.txt shows live metrics', reviewToken: await ctx.token(first.reviewTaskId) });
  assert.equal(accepted.state, 'accepted');
  const applied = (await ctx.read('state/backlog.json')).items.find((entry) => entry.id === 'OPS-1');
  assert.equal(applied.status, 'accepted');
  assert.equal(applied.loopProgress.lastRun, 'run-7', 'the dynamic state is kept, not clobbered');
  assert.equal(applied.loopAcceptance.submission, 1, 'the acceptance receipt is recorded');
  assert.deepEqual((await ctx.read('state/terminal.json')).unmet, ['OPS-2', 'OPS-3']);

  // 2. Real pollution of what the review judges is still refused, by name.
  //    The verdict stands, but nothing is applied and the item must be
  //    submitted again - so a later closeout pass cannot accept a changed item.
  const second = await projectItemSubmit(ctx.root, { project: 'ops', item: 'OPS-2', evidence: 'evidence/metrics.txt' });
  await ctx.patch('OPS-2', { acceptanceCriteria: ['renders live metrics', 'and exports CSV'] });
  const refused = await projectItemReview(ctx.root, { project: 'ops', item: 'OPS-2', verdict: 'accept', reason: 'clause 1: evidence/metrics.txt shows live metrics', reviewToken: await ctx.token(second.reviewTaskId) });
  assert.match(refused.refused, /changed frozen field\(s\): acceptanceCriteria \(changed\)/i);
  assert.match(refused.refused, /nothing was applied/);
  assert.match(refused.refused, /loopProgress/, 'the refusal says where dynamic state belongs');
  assert.equal((await ctx.read(second.file)).state, 'resubmit_required');
  const untouched = (await ctx.read('state/backlog.json')).items.find((entry) => entry.id === 'OPS-2');
  assert.equal(untouched.status, 'in_progress', 'the refused accept applied nothing');
  assert.equal(untouched.loopAcceptance, undefined, 'no receipt was written');
  assert.deepEqual((await ctx.read('state/terminal.json')).unmet, ['OPS-2', 'OPS-3'], 'the unmet list is untouched');

  // 3. Fail closed on a field nobody listed: an unknown field added after the
  //    submission is frozen content, not dynamic state.
  const third = await projectItemSubmit(ctx.root, { project: 'ops', item: 'OPS-3', evidence: 'evidence/metrics.txt' });
  await ctx.patch('OPS-3', { closeoutNote: 'auto-finished by a later pass' });
  const unknown = await projectItemReview(ctx.root, { project: 'ops', item: 'OPS-3', verdict: 'accept', reason: 'clause 1: evidence/metrics.txt shows live metrics', reviewToken: await ctx.token(third.reviewTaskId) });
  assert.match(unknown.refused, /closeoutNote \(added\)/);
  assert.equal((await ctx.read('state/backlog.json')).items.find((entry) => entry.id === 'OPS-3').status, 'in_progress');

  // 4. An accepted item stays accepted: resubmitting it is refused outright.
  await assert.rejects(projectItemSubmit(ctx.root, { project: 'ops', item: 'OPS-1', evidence: 'evidence/metrics.txt' }), /already accepted/);
});

test('a submission recorded before per-field digests existed is still enforced', async () => {
  const ctx = await project([item('OPS-9')]);
  const submitted = await projectItemSubmit(ctx.root, { project: 'ops', item: 'OPS-9', evidence: 'evidence/metrics.txt' });
  // Strip the new fields: exactly what an older runtime wrote.
  const state = await ctx.read(submitted.file);
  state.submissions[0].itemSnapshot = { status: state.submissions[0].itemSnapshot.status, digest: state.submissions[0].itemSnapshot.digest };
  await ctx.write(submitted.file, state);
  // A dynamic write still does not invalidate it (the digest is unchanged).
  await ctx.patch('OPS-9', { status: 'completed', loopProgress: { lastRun: 'run-1' } });
  const accepted = await projectItemReview(ctx.root, { project: 'ops', item: 'OPS-9', verdict: 'accept', reason: 'clause 1: evidence/metrics.txt shows live metrics', reviewToken: await ctx.token(submitted.reviewTaskId) });
  assert.equal(accepted.state, 'accepted');
});
