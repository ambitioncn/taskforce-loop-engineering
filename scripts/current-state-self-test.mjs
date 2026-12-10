#!/usr/bin/env node
// The worker's current state: before each dispatch the runner writes
// current_state.json with the current plan, the open items of the latest
// (effective) acceptance reviews only, pending amendments and the newest
// checkpoint of each milestone. A resolved historical finding never shows up
// again, and the file stays bounded however long the history is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  enqueueTask, queueRequeue, runQueueOnce, taskRuntimeDirFor, writeAcceptancePlan, writeAcceptanceReviews,
  writeCurrentState, writeDevPlan, writeTaskContract
} from '../lib/core.mjs';
import { MAX_CURRENT_STATE_BYTES, boundCurrentState } from '../lib/current-state.mjs';
import { dispatcherSource as hermesDispatcher } from './hermes-sources.mjs';
import { dispatcherSource as workbuddyDispatcher } from './workbuddy-sources.mjs';

const minute = (n) => new Date(Date.UTC(2026, 0, 1) + n * 60000).toISOString();

test('300 checkpoints: open items only from the latest reviews, bounded size', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-current-state-'));
  const queue = 'cs';
  const { task } = await enqueueTask(root, { queue, title: 'long task', task: 'Implement the feature and verify it with tests.' });
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const checkpoints = path.join(dir, 'checkpoints');
  await mkdir(checkpoints, { recursive: true });
  await mkdir(path.join(dir, 'amendments'), { recursive: true });
  // Requested after every checkpoint below, so none of them must apply it.
  await writeFile(path.join(dir, 'amendments', '0001.json'), JSON.stringify({ sequence: 1, instruction: 'Also support dark mode.', requestedAt: '2026-06-01T00:00:00.000Z' }));
  const long = 'x'.repeat(4000);
  for (let n = 1; n <= 300; n += 1) {
    const base = { task_id: task.id, checkpoint_id: `cp${n}`, sequence: n, created_at: minute(n), files_changed: ['src/a.js'], risks: [], deferred_gates: [], next_action: 'acceptance_review' };
    let checkpoint;
    if (n <= 240) {
      // 60 old milestones, each four snapshots: three blocked, the newest accepted.
      const accepted = n % 4 === 0;
      checkpoint = { ...base, milestone_id: `m${Math.ceil(n / 4)}`, status: accepted ? 'ready_for_acceptance' : 'needs_human_input',
        summary: `old ${n} ${long}`, verification: ['npm test passed'], blockers: accepted ? [] : [`OLD-BLOCKER-${n} ${long}`] };
    } else if (n < 300) {
      checkpoint = { ...base, milestone_id: 'current', status: 'in_progress', summary: `OLD-FAIL ${n}`, verification: [], blockers: [] };
    } else {
      checkpoint = { ...base, milestone_id: 'current', status: 'in_progress', summary: 'latest progress on the current batch', verification: ['npm test: 3 failed'], blockers: [] };
    }
    await writeFile(path.join(checkpoints, `cp${n}.json`), JSON.stringify(checkpoint));
  }
  const taskContract = await writeTaskContract(root, queue, task, {});
  const acceptancePlan = await writeAcceptancePlan(root, queue, task, taskContract, {});
  const devPlan = await writeDevPlan(root, queue, task, taskContract, acceptancePlan);
  assert.equal(devPlan.plan.checkpoint_schema.checkpoint_id, 'cp301');
  assert.match(devPlan.plan.checkpoint_policy.join('\n'), /current_state\.json/);
  assert.match(devPlan.plan.checkpoint_policy.join('\n'), /keep rewriting that same file/);
  assert.match(devPlan.plan.checkpoint_policy.join('\n'), /ready_for_acceptance only when the deliverable batch/);
  const reviews = await writeAcceptanceReviews(root, queue, task, taskContract, acceptancePlan, devPlan, { persist: false });
  assert.equal(reviews.count, 300);

  const rel = await writeCurrentState(root, queue, task, taskContract, acceptancePlan, devPlan, reviews);
  assert.equal(rel, path.relative(root, path.join(dir, 'current_state.json')));
  const file = path.join(root, rel);
  assert.ok((await stat(file)).size <= MAX_CURRENT_STATE_BYTES, `current_state.json is ${(await stat(file)).size} bytes`);
  const raw = await readFile(file, 'utf8');
  const state = JSON.parse(raw);
  // Only the latest review of the open milestone is open; everything it
  // superseded (the 59 failed snapshots, the 180 old blockers) is resolved.
  assert.deepEqual(state.open_items.map((item) => item.checkpoint_id), ['cp300']);
  assert.ok(state.open_items[0].items.some((item) => item.check === 'checkpoint_status'));
  assert.doesNotMatch(raw, /OLD-BLOCKER|OLD-FAIL/);
  assert.equal(state.assigned_checkpoint.checkpoint_id, 'cp301');
  assert.equal(state.plan.current_milestone, 'cp301');
  assert.equal(state.max_sequence, 300);
  assert.equal(state.history.checkpoint_count, 300);
  assert.match(state.history.note, /only when you need a specific older detail/);
  assert.deepEqual(state.pending_amendments.map((item) => [item.sequence, item.instruction]), [[1, 'Also support dark mode.']]);
  // Newest checkpoint per milestone, newest first, capped.
  assert.equal(state.latest_evidence[0].checkpoint_id, 'cp300');
  assert.equal(state.latest_evidence[0].summary, 'latest progress on the current batch');
  assert.equal(state.latest_evidence[0].status, 'in_progress');
  assert.equal(state.latest_evidence.length, 40);
  assert.equal(state.more_evidence, 21);
  assert.ok(state.latest_evidence.slice(1).every((entry) => entry.review_status === 'accepted' && Number(entry.checkpoint_id.slice(2)) % 4 === 0));
  assert.ok(state.latest_evidence.every((entry) => (entry.summary ?? '').length <= 300));
});

test('the size guard halves lists until the file fits', () => {
  const big = 'y'.repeat(2000);
  const state = {
    plan: { milestones: Array.from({ length: 40 }, (_, i) => ({ id: `m${i}`, goal: big })) },
    open_items: Array.from({ length: 12 }, (_, i) => ({ checkpoint_id: `cp${i}`, items: Array.from({ length: 8 }, () => ({ evidence: big })) })),
    pending_amendments: [], latest_evidence: Array.from({ length: 40 }, () => ({ summary: big }))
  };
  const bounded = boundCurrentState(state);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) <= MAX_CURRENT_STATE_BYTES);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.open_items[0].checkpoint_id, 'cp0', 'the newest open review is kept');
});

test('the runner passes the current state to the worker and refreshes it each dispatch', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-current-state-run-'));
  const capture = path.join(root, 'captures.jsonl');
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { appendFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
const schema = plan.checkpoint_schema;
const state = JSON.parse(await readFile(process.env.LOOP_CURRENT_STATE_FILE, 'utf8'));
const resume = JSON.parse(await readFile(process.env.LOOP_RESUME_FILE, 'utf8'));
await appendFile(${JSON.stringify(capture)}, JSON.stringify({ env: process.env.LOOP_CURRENT_STATE_FILE, rel: process.env.LOOP_CURRENT_STATE_FILE_REL, resume: resume.currentState, state }) + '\\n');
const n = Number(schema.checkpoint_id.slice(2));
const file = path.join(process.env.LOOP_CHECKPOINTS_DIR, schema.checkpoint_id + '.json');
const write = (fields) => writeFile(file, JSON.stringify({ task_id: plan.task_id, checkpoint_id: schema.checkpoint_id, milestone_id: schema.milestone_id,
  revises_checkpoint_id: schema.revises_checkpoint_id, loop_run_id: process.env.LOOP_RUN_ID, sequence: n, created_at: new Date().toISOString(),
  summary: 'work', files_changed: ['a.txt'], blockers: [], risks: [], deferred_gates: [], next_action: 'complete', ...fields }));
if (n === 1) {
  // The first run ends unverified: its findings are the next run's open items.
  await write({ status: 'in_progress', verification: [] });
} else {
  // Small fixes rewrite this run's one checkpoint; the last write is the batch.
  await write({ status: 'in_progress', verification: ['fix 1'] });
  await write({ status: 'in_progress', verification: ['fix 1', 'fix 2'] });
  await write({ status: 'ready_for_acceptance', verification: ['npm test passed'] });
}
await writeFile(path.join(process.cwd(), 'a.txt'), 'run ' + n);
`);
  const options = { queue: 'csr', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 };
  const { task } = await enqueueTask(root, { queue: 'csr', title: 'inspect', task: 'Inspect a local file, then verify.' });
  const first = await runQueueOnce(root, options);
  assert.equal(first.status, 'needs_revision');
  // The operator runs the same task again (same milestone, next checkpoint id).
  await queueRequeue(root, 'csr', task.id).catch(() => queueRequeue(root, 'csr', task.id, { from: 'done' }));
  const second = await runQueueOnce(root, options);
  assert.equal(second.status, 'completed', JSON.stringify(second.run?.finalJudgement ?? second));
  const [one, two] = (await readFile(capture, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(path.isAbsolute(one.env) && one.env.endsWith('current_state.json'));
  assert.equal(one.resume, one.rel);
  assert.deepEqual(one.state.open_items, []);
  assert.equal(one.state.assigned_checkpoint.checkpoint_id, 'cp1');
  // The second run sees the first run's findings, and only those.
  assert.deepEqual(two.state.open_items.map((item) => item.checkpoint_id), ['cp1']);
  assert.ok(two.state.open_items[0].items.some((item) => item.check === 'verification_evidence'));
  assert.equal(two.state.assigned_checkpoint.checkpoint_id, 'cp2');
  assert.equal(two.state.latest_evidence[0].checkpoint_id, 'cp1');
  assert.equal(two.state.max_sequence, 1);
});

test('the generated Hermes and WorkBuddy dispatchers point the worker at the current state', () => {
  for (const source of [
    hermesDispatcher({ hermesBin: 'hermes', language: 'en' }),
    workbuddyDispatcher({ codebuddyCommand: ['codebuddy'], permissionMode: 'acceptEdits', model: null, language: 'en' })
  ]) {
    assert.ok(source.includes('LOOP_CURRENT_STATE_FILE'));
    assert.match(source, /CHECKPOINT BATCHES: Read the current state file first, not the checkpoint history/);
    assert.match(source, /keep rewriting the one checkpoint assigned to it/);
    assert.match(source, /ready_for_acceptance only when the deliverable batch is complete, verified and acceptable/);
    assert.doesNotMatch(source, /and checkpoint after each verified sub-step/);
  }
  for (const source of [hermesDispatcher({ hermesBin: 'hermes', language: 'zh' }), workbuddyDispatcher({ codebuddyCommand: ['codebuddy'], permissionMode: 'acceptEdits', model: null, language: 'zh' })]) {
    assert.match(source, /检查点批次/);
    assert.match(source, /当前状态/);
  }
});
