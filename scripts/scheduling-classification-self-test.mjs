#!/usr/bin/env node
// Scheduling and failure-classification regressions: a continuing task must
// not starve tasks queued behind it, a timed-out worker is a runtime
// interruption whatever its log says, compact structured trailers are still
// trailers, and exhausted runtime recovery counts as a scheduler failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dispatchFailureClassification, enqueueTask, queueSchedulerTick, runQueueOnce, writeJson } from '../lib/core.mjs';

const list = async (root, queue, dir) => (await readdir(path.join(root, 'runtime/loops', queue, dir)).catch(() => []))
  .filter((name) => name.endsWith('.json')).sort();
const dispatched = async (file) => (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean);

// The worker logs each dispatched task id. Project tasks write an accepted
// in-progress checkpoint (project_in_progress); tasks titled "flaky" fail
// with a recoverable runtime signature (runtime_interrupted); anything else
// writes a terminal checkpoint.
async function workspace(prefix) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const log = path.join(root, 'dispatches.log');
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { appendFile, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { publishCheckpointFile } from ${JSON.stringify(new URL('../lib/checkpoint-transaction.mjs', import.meta.url).href)};
const e = process.env;
const authority = { revision: e.LOOP_CHECKPOINT_REVISION, generation: Number(e.LOOP_CHECKPOINT_GENERATION), attempt: Number(e.LOOP_CHECKPOINT_ATTEMPT), checkpointId: e.LOOP_CHECKPOINT_ID };
await appendFile(${JSON.stringify(log)}, e.LOOP_TASK_ID + '\\n');
if (e.LOOP_TASK_ID.includes('flaky')) { console.error('connection reset'); process.exit(1); }
const plan = JSON.parse(await readFile(e.LOOP_DEV_PLAN_FILE, 'utf8'));
const project = e.LOOP_TASK_ID.includes('project');
await publishCheckpointFile(path.join(e.LOOP_CHECKPOINTS_DIR, authority.checkpointId + '.json'), authority, { generation: authority.generation, attempt: authority.attempt, version: 1, task_id: e.LOOP_TASK_ID, checkpoint_id: authority.checkpointId, status: 'ready_for_acceptance', summary: 'Read-only inspection verified', files_changed: [], verification: [{ command: 'read-only inspection', outcome: 'passed' }], blockers: [], risks: [], next_action: 'continue', ...(project ? { project_completion: { status: 'in_progress' } } : {}) });
`);
  const options = { queue: 'fair', dispatcher: `"${process.execPath}" "${worker}"`, checkpointPollMs: 0, progressHeartbeatMs: 0, retry: { maxAttempts: 1, runtimeRecoveryMaxAttempts: 5 } };
  return { root, log, options };
}

test('a continuing project task goes behind a task queued before its requeue', async () => {
  const { root, log, options } = await workspace('sched-fair-project-');
  const { task: project } = await enqueueTask(root, { queue: 'fair', title: 'project', task: '开发完整项目并完成整体目标' });
  const { task: urgent } = await enqueueTask(root, { queue: 'fair', title: 'urgent fix', task: 'Inspect a local file, then report.' });
  const first = await runQueueOnce(root, options);
  assert.equal(first.status, 'project_in_progress', JSON.stringify(first.run?.finalJudgement));
  // Task identity is unchanged by the requeue.
  assert.ok((await list(root, 'fair', 'inbox')).includes(`${project.id}.json`));
  const requeued = JSON.parse(await readFile(path.join(root, 'runtime/loops/fair/inbox', `${project.id}.json`), 'utf8'));
  assert.equal(requeued.id, project.id);
  await runQueueOnce(root, options);
  assert.deepEqual(await dispatched(log), [project.id, urgent.id], 'the urgent task runs before the project continues');
  // A task enqueued after the project was requeued waits its turn, so the
  // project and the new task alternate instead of the project monopolising.
  const { task: later } = await enqueueTask(root, { queue: 'fair', title: 'later fix', task: 'Inspect a local file, then report.' });
  await runQueueOnce(root, options);
  await runQueueOnce(root, options);
  assert.deepEqual(await dispatched(log), [project.id, urgent.id, project.id, later.id]);
});

test('a runtime-interrupted task goes behind a task queued before its requeue', async () => {
  const { root, log, options } = await workspace('sched-fair-interrupted-');
  const { task: flaky } = await enqueueTask(root, { queue: 'fair', title: 'flaky', task: 'Inspect a local file, then report.' });
  const { task: urgent } = await enqueueTask(root, { queue: 'fair', title: 'urgent fix', task: 'Inspect a local file, then report.' });
  const first = await runQueueOnce(root, options);
  assert.equal(first.status, 'runtime_interrupted');
  assert.ok((await list(root, 'fair', 'inbox')).includes(`${flaky.id}.json`), 'the interrupted task keeps its id and file name');
  await runQueueOnce(root, options);
  assert.deepEqual(await dispatched(log), [flaky.id, urgent.id]);
});

test('a timed-out worker is a runtime timeout even if its log mentions a human-action word', () => {
  for (const log of ['FAIL auth.test.js: expected 401 Unauthorized', 'npm install --prefer-offline', 'Permission denied (publickey) in fixture']) {
    const classification = dispatchFailureClassification({ exitCode: 143, timedOut: true, stdout: log, stderr: '' });
    assert.equal(classification.category, 'timeout', log);
    assert.equal(classification.requiresHumanAction, false);
    assert.equal(classification.recoverableRuntime, true);
  }
  // A recoverable runtime signature on a timed-out run keeps its category.
  assert.equal(dispatchFailureClassification({ exitCode: 143, timedOut: true, stdout: 'Unauthorized; context_length_exceeded', stderr: '' }).category, 'context_overflow');
  // A genuine human-action failure that did not time out is unchanged.
  const human = dispatchFailureClassification({ exitCode: 1, timedOut: false, stdout: '', stderr: 'adb: device unauthorized' });
  assert.equal(human.category, 'requires_human_action');
  assert.equal(human.requiresHumanAction, true);
  assert.equal(dispatchFailureClassification({ exitCode: 1, timedOut: false, stdout: '', stderr: 'Permission denied; context_length_exceeded' }).category, 'requires_human_action');
});

test('a compact incomplete_turn trailer is not accepted as a successful turn', () => {
  for (const trailer of ['{"kind":"incomplete_turn","reason":"stopped"}', '{ "kind" : "incomplete_turn" }', '{"livenessState":"abandoned"}', '{"kind": "incomplete_turn"}']) {
    const classification = dispatchFailureClassification({ exitCode: 0, timedOut: false, stdout: `done\n${trailer}\n`, stderr: '' });
    assert.equal(classification.category, 'incomplete_turn', trailer);
    assert.equal(classification.recoverableRuntime, true);
  }
  assert.equal(dispatchFailureClassification({ exitCode: 0, timedOut: false, stdout: '{"kind":"complete_turn"}', stderr: '' }).category, 'ok');
});

test('runtime_blocked counts as a scheduler failure with backoff and an immediate failure report', async () => {
  const { root, options } = await workspace('sched-blocked-');
  await enqueueTask(root, { queue: 'fair', title: 'flaky', task: 'Inspect a local file, then report.' });
  const tick = await queueSchedulerTick(root, {
    ...options,
    retry: { maxAttempts: 1, runtimeRecoveryMaxAttempts: 0 },
    scheduler: { initialInterval: '10m', minInterval: '1m', maxInterval: '4h', backoffFactor: 2 },
    forceDue: true
  });
  assert.equal(tick.status, 'runtime_blocked');
  assert.equal((await list(root, 'fair', 'failed')).length, 1);
  assert.equal(tick.outcomeGroup, 'failure');
  assert.ok(tick.currentIntervalMs > 10 * 60 * 1000, `failure backoff applied (${tick.currentIntervalMs})`);
  assert.ok(tick.progressReport.attention.includes('failure'));
});

test('staleActiveMs does not fail an orphaned active task: orphan recovery requeues it', async () => {
  // Documents the chosen behaviour: staleActiveMs is accepted but inert.
  const { root, log, options } = await workspace('sched-stale-');
  const { task } = await enqueueTask(root, { queue: 'fair', title: 'orphan', task: 'Inspect a local file, then report.' });
  const queueDir = path.join(root, 'runtime/loops/fair');
  await mkdir(path.join(queueDir, 'active'), { recursive: true });
  const inboxFile = path.join(queueDir, 'inbox', `${task.id}.json`);
  await writeJson(path.join(queueDir, 'active', `${task.id}.json`), JSON.parse(await readFile(inboxFile, 'utf8')));
  await rm(inboxFile);
  const result = await runQueueOnce(root, { ...options, staleActiveMs: 1 });
  assert.equal(result.processed, true);
  assert.deepEqual(await dispatched(log), [task.id], 'the orphan is resumed, not failed as stale');
});
