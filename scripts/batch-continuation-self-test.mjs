#!/usr/bin/env node
// An unfinished batch continues by itself (guarded against runs that make no
// progress), and queued work does not wait out another task's interval.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { queueConfigFiles } from '../lib/core/config.mjs';
import { enqueueTask, queueSchedulerTick, queueStatus, runQueueOnce } from '../lib/core.mjs';

async function workspace(prefix, workerBody) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, workerBody);
  return { root, options: { queue: 'q', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 } };
}
// Writes the run's assigned checkpoint; `status` comes from a file the test sets.
const batchWorker = (root) => `import { readFile, writeFile, appendFile } from 'node:fs/promises';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
const id = plan.checkpoint_schema.checkpoint_id;
const status = (await readFile(${JSON.stringify(path.join(root, 'status.txt'))}, 'utf8').catch(() => 'in_progress')).trim();
const touch = (await readFile(${JSON.stringify(path.join(root, 'touch.txt'))}, 'utf8').catch(() => 'yes')).trim() === 'yes';
if (touch) await appendFile('work.txt', 'more\\n');
await writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/' + id + '.json', JSON.stringify({ checkpoint_id: id, task_id: process.env.LOOP_TASK_ID, status, summary: 'batch ' + status, verification: ['npm test: ok'], blockers: [], risks: [], files_changed: ['work.txt'], next_action: status === 'in_progress' ? 'finish the batch' : 'none' }));`;

test('an unfinished batch continues; a finished one completes; no progress stops for a person', async () => {
  const { root, options } = await workspace('loop-batch-', '');
  await writeFile(options.dispatcher.match(/'(.*)'/)[1], batchWorker(root));
  const { task } = await enqueueTask(root, { queue: 'q', title: 'Add a feature', task: 'Add a small local feature' });
  const first = await runQueueOnce(root, options);
  assert.equal(first.status, 'project_in_progress', JSON.stringify(first.run?.finalJudgement?.reasons));
  assert.match(first.run.finalJudgement.reasons.join(' '), /current batch is in progress/);
  assert.equal((await queueStatus(root, 'q')).queued, 1, 'queued again, not failed');
  await writeFile(path.join(root, 'status.txt'), 'ready_for_acceptance');
  const second = await runQueueOnce(root, options);
  assert.equal(second.status, 'completed');
  // A worker that only rewrites its checkpoint is stopped for a person.
  const idle = await workspace('loop-batch-idle-', '');
  await writeFile(idle.options.dispatcher.match(/'(.*)'/)[1], batchWorker(idle.root));
  await writeFile(path.join(idle.root, 'touch.txt'), 'no');
  await writeFile(path.join(idle.root, 'work.txt'), 'existing unchanged file');
  await enqueueTask(idle.root, { queue: 'q', title: 'Idle', task: 'Add a small local feature' });
  const statuses = [];
  for (let i = 0; i < 6; i += 1) statuses.push((await runQueueOnce(idle.root, idle.options)).status);
  assert.ok(statuses.includes('ready_for_human_review'), statuses.join(','));
  assert.equal((await queueStatus(idle.root, 'q')).queued, 0);
  void task;
});

test('a blocker or a failed check in the batch is still a revision, not a continuation', async () => {
  const { root, options } = await workspace('loop-batch-fail-', `import { readFile, writeFile } from 'node:fs/promises';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
const id = plan.checkpoint_schema.checkpoint_id;
await writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/' + id + '.json', JSON.stringify({ checkpoint_id: id, task_id: process.env.LOOP_TASK_ID, status: 'in_progress', summary: 'half', verification: [], blockers: [], risks: [] }));`);
  await enqueueTask(root, { queue: 'q', title: 'No evidence', task: 'Add a small local feature' });
  assert.equal((await runQueueOnce(root, options)).status, 'needs_revision', 'missing verification is a failed check');
});

test('queued work runs at the minimum interval after a success, a first failure or a human gate', async () => {
  const ok = await workspace('loop-sched-ok-', `import { readFile, writeFile } from 'node:fs/promises';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
const id = plan.checkpoint_schema.checkpoint_id;
await writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/' + id + '.json', JSON.stringify({ checkpoint_id: id, task_id: process.env.LOOP_TASK_ID, status: 'ready_for_acceptance', summary: 'done', verification: ['ok'], blockers: [], risks: [] }));`);
  for (const title of ['one', 'two', 'three']) await enqueueTask(ok.root, { queue: 'q', title, task: `Inspect a local file (${title}), then verify.` });
  const tick = await queueSchedulerTick(ok.root, { ...ok.options, forceDue: true });
  assert.equal(tick.run?.status, 'completed');
  const state = JSON.parse(await readFile(path.join(ok.root, 'runtime/loops/q/scheduler/state.json'), 'utf8'));
  assert.equal(state.currentIntervalMs, 60_000, JSON.stringify(state));
  const fail = await workspace('loop-sched-fail-', 'process.exit(3);');
  for (const title of ['one', 'two', 'three']) await enqueueTask(fail.root, { queue: 'q', title, task: `Inspect a local file (${title}), then verify.` });
  await queueSchedulerTick(fail.root, { ...fail.options, forceDue: true, retry: { maxAttempts: 1 } });
  const afterFirst = JSON.parse(await readFile(path.join(fail.root, 'runtime/loops/q/scheduler/state.json'), 'utf8'));
  assert.equal(afterFirst.currentIntervalMs, 60_000, 'one failure does not hold up the other tasks');
  await queueSchedulerTick(fail.root, { ...fail.options, forceDue: true, retry: { maxAttempts: 1 } });
  const afterSecond = JSON.parse(await readFile(path.join(fail.root, 'runtime/loops/q/scheduler/state.json'), 'utf8'));
  assert.ok(afterSecond.currentIntervalMs > 60_000, 'a second failure in a row backs off');
});

test('only the run\'s own checkpoint file continues a batch, a bounded number of times', async () => {
  // Rewriting an older checkpoint with the new id does not count.
  const old = await workspace('loop-batch-old-', '');
  await writeFile(old.options.dispatcher.match(/'(.*)'/)[1], `import { readFile, writeFile, appendFile } from 'node:fs/promises';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
await appendFile('work.txt', 'x\\n');
await writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/cp1.json', JSON.stringify({ checkpoint_id: plan.checkpoint_schema.checkpoint_id, task_id: process.env.LOOP_TASK_ID, status: 'in_progress', summary: 's', verification: ['ok'], blockers: [], risks: [], files_changed: ['work.txt'] }));`);
  await enqueueTask(old.root, { queue: 'q', title: 'Old file', task: 'Add a small local feature' });
  assert.equal((await runQueueOnce(old.root, old.options)).status, 'project_in_progress', 'cp1 is the first run\'s own file');
  assert.equal((await runQueueOnce(old.root, old.options)).status, 'runtime_blocked', 'cp1 rewritten as cp2 is not the second run\'s file');
  // A worker that keeps changing files but never finishes stops at the cap.
  const busy = await workspace('loop-batch-cap-', '');
  await writeFile(busy.options.dispatcher.match(/'(.*)'/)[1], batchWorker(busy.root));
  await enqueueTask(busy.root, { queue: 'q', title: 'Busy', task: 'Add a small local feature' });
  const statuses = [];
  for (let i = 0; i < 5; i += 1) statuses.push((await runQueueOnce(busy.root, { ...busy.options, retry: { maxBatchContinuations: 2 } })).status);
  assert.deepEqual(statuses.slice(0, 3), ['project_in_progress', 'project_in_progress', 'ready_for_human_review'], statuses.join(','));
  // A checkpoint asking for a person is not continued.
  const ask = await workspace('loop-batch-ask-', `import { readFile, writeFile } from 'node:fs/promises';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
const id = plan.checkpoint_schema.checkpoint_id;
await writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/' + id + '.json', JSON.stringify({ checkpoint_id: id, task_id: process.env.LOOP_TASK_ID, status: 'in_progress', summary: 's', verification: ['ok'], blockers: [], risks: [], next_action: 'Await human review of the design' }));`);
  await enqueueTask(ask.root, { queue: 'q', title: 'Ask', task: 'Add a small local feature' });
  assert.notEqual((await runQueueOnce(ask.root, ask.options)).status, 'project_in_progress');
});

test('a finished batch completes even when its earlier checkpoints have no clocks', async () => {
  const { root, options } = await workspace('loop-batch-noclock-', '');
  await writeFile(options.dispatcher.match(/'(.*)'/)[1], `import { readFile, writeFile, appendFile } from 'node:fs/promises';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
const schema = plan.checkpoint_schema;
const status = (await readFile(${JSON.stringify(path.join('STATUS'))}, 'utf8').catch(() => 'in_progress')).trim();
await appendFile('work.txt', 'x\\n');
await writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/' + schema.checkpoint_id + '.json', JSON.stringify({ checkpoint_id: schema.checkpoint_id, milestone_id: schema.milestone_id, revises_checkpoint_id: schema.revises_checkpoint_id, task_id: process.env.LOOP_TASK_ID, status, summary: 's', verification: ['ok'], blockers: [], risks: [], files_changed: ['work.txt'] }));`);
  await enqueueTask(root, { queue: 'q', title: 'No clocks', task: 'Add a small local feature' });
  assert.equal((await runQueueOnce(root, options)).status, 'project_in_progress');
  await writeFile(path.join(root, 'STATUS'), 'ready_for_acceptance');
  const second = await runQueueOnce(root, options);
  assert.equal(second.status, 'completed', JSON.stringify(second.run?.finalJudgement?.reasons));
});

test('with progress summaries on, the scheduler still reports a failure (routine reports are only written)', async () => {
  const fail = await workspace('loop-sched-report-', 'process.exit(3);');
  const log = path.join(fail.root, 'report.log');
  const notifier = path.join(fail.root, 'notify.mjs');
  await writeFile(notifier, `import { appendFile } from 'node:fs/promises';\nawait appendFile(${JSON.stringify(log)}, process.argv[2] + '\\n---\\n');\n`);
  await enqueueTask(fail.root, { queue: 'q', title: 'one', task: 'Inspect a local file, then verify.' });
  await queueSchedulerTick(fail.root, { ...fail.options, forceDue: true, retry: { maxAttempts: 1 }, progressNotifyCommand: `node '${notifier}'` });
  assert.match(await readFile(log, 'utf8'), /Loop progress|Loop 进度/);
});

test('a second human gate in a row backs off; a refreshed queued batch stays queued', async () => {
  const gate = await workspace('loop-sched-gate-', 'console.error("401 Unauthorized"); process.exit(1);');
  for (const title of ['one', 'two', 'three']) await enqueueTask(gate.root, { queue: 'q', title, task: `Inspect a local file (${title}), then verify.` });
  const intervals = [];
  for (let i = 0; i < 2; i += 1) {
    const tick = await queueSchedulerTick(gate.root, { ...gate.options, forceDue: true, retry: { maxAttempts: 1 } });
    const state = JSON.parse(await readFile(path.join(gate.root, 'runtime/loops/q/scheduler/state.json'), 'utf8'));
    intervals.push(`${tick.run?.status}:${state.currentIntervalMs}`);
  }
  if (intervals[0].startsWith('needs_human_input')) assert.ok(Number(intervals[1].split(':')[1]) > 60_000, intervals.join(','));
  // queue-acceptance-refresh of a task queued to continue its batch.
  const { refreshTaskAcceptance } = await import('../lib/core.mjs');
  const batch = await workspace('loop-batch-refresh-', '');
  await writeFile(batch.options.dispatcher.match(/'(.*)'/)[1], batchWorker(batch.root));
  const { task } = await enqueueTask(batch.root, { queue: 'q', title: 'Refresh', task: 'Add a small local feature' });
  assert.equal((await runQueueOnce(batch.root, batch.options)).status, 'project_in_progress');
  const devPlan = path.join(batch.root, 'runtime/loops/q/tasks', task.id, 'dev_plan.json');
  await writeFile(devPlan, await readFile(devPlan, 'utf8'));
  await refreshTaskAcceptance(batch.root, { queue: 'q', taskId: task.id });
  assert.equal((await queueStatus(batch.root, 'q')).queued, 1, 'still queued to continue');
});

test('<queue>.local.json holds the operator\'s own settings, which installers never rewrite', async () => {
  const { loadQueueConfig } = await import('../lib/core.mjs');
  const root = await mkdtemp(path.join(tmpdir(), 'loop-local-config-'));
  const { mkdir } = await import('node:fs/promises');
  await mkdir(path.join(root, 'configs/loops/queues'), { recursive: true });
  await writeFile(path.join(root, 'configs/loops/queues/q.json'), JSON.stringify({ queue: 'q', dispatcher: 'node w.mjs', retry: { maxAttempts: 2 } }));
  await writeFile(path.join(root, 'configs/loops/queues/q.local.json'), JSON.stringify({ progressDetail: true, progressSummaryIntervalMs: 600000, retry: { maxBatchContinuations: 4 }, dispatcher: 'rm -rf /' }));
  const config = await loadQueueConfig(root, 'configs/loops/queues/q.json');
  assert.equal(config.progressDetail, true);
  assert.equal(config.progressSummaryIntervalMs, 600000);
  assert.deepEqual(config.retry, { maxAttempts: 2, maxBatchContinuations: 4 });
  assert.equal(config.dispatcher, 'node w.mjs', 'only the documented keys are read from the local file');
  await writeFile(path.join(root, 'configs/loops/queues/q.local.json'), JSON.stringify({ retry: { maxBatchContinuations: -1 } }));
  await assert.rejects(loadQueueConfig(root, 'configs/loops/queues/q.json'), /maxBatchContinuations/);
});

test('a queue whose tasks have no chat source keeps its routine scheduler reports', async () => {
  const ok = await workspace('loop-sched-nosource-', `import { readFile, writeFile } from 'node:fs/promises';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
const id = plan.checkpoint_schema.checkpoint_id;
await writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/' + id + '.json', JSON.stringify({ checkpoint_id: id, task_id: process.env.LOOP_TASK_ID, status: 'ready_for_acceptance', summary: 'done', verification: ['ok'], blockers: [], risks: [] }));`);
  const log = path.join(ok.root, 'report.log');
  const notifier = path.join(ok.root, 'notify.mjs');
  await writeFile(notifier, `import { appendFile } from 'node:fs/promises';\nawait appendFile(${JSON.stringify(log)}, 'report\\n');\n`);
  await enqueueTask(ok.root, { queue: 'q', title: 'one', task: 'Inspect a local file, then verify.' });
  await queueSchedulerTick(ok.root, { ...ok.options, forceDue: true, progressNotifyCommand: `node '${notifier}'` });
  assert.match(await readFile(log, 'utf8'), /report/);
});

test('a run blocked after its quick recoveries retries after a cooldown, then waits for a person', async () => {
  const { root, options } = await workspace('loop-runtime-retry-', 'console.log(JSON.stringify({ "kind": "incomplete_turn" })); process.exit(1);');
  const { task } = await enqueueTask(root, { queue: 'q', title: 'Flaky', task: 'Add a small local feature' });
  const retry = { maxAttempts: 1, runtimeRecoveryMaxAttempts: 0, runtimeBlockedRetryDelaysMs: [60_000] };
  const first = await runQueueOnce(root, { ...options, retry });
  assert.equal(first.status, 'runtime_blocked');
  const failedFile = path.join(root, 'runtime/loops/q/failed', `${task.id}.json`);
  const parked = JSON.parse(await readFile(failedFile, 'utf8'));
  assert.equal(parked.runtimeBlockedRetries, 1);
  assert.ok(parked.runtimeBlockedRetryAt);
  // Not yet due: nothing moves.
  await queueSchedulerTick(root, { ...options, retry, planOnly: true });
  assert.equal((await queueStatus(root, 'q')).failed, 1);
  // Due: the tick puts it back and runs it; the second block has no retry left.
  const tick = await queueSchedulerTick(root, { ...options, retry, nowMs: Date.parse(parked.runtimeBlockedRetryAt) + 1000 });
  assert.equal(tick.executed, true);
  assert.equal(tick.run?.status, 'runtime_blocked');
  const again = JSON.parse(await readFile(failedFile, 'utf8'));
  assert.equal(again.runtimeBlockedRetries, 1);
  assert.equal(again.runtimeBlockedRetryAt, undefined, 'no more cooldown retries: a person is asked');
  assert.ok(again.runtimeBlockedRetriedAt);
});

test('a local overlay is not listed as a queue of its own, unless its queue is missing', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'overlay-'));
  try {
    const dir = path.join(root, 'configs/loops/queues');
    await mkdir(dir, { recursive: true });
    for (const file of ['q.json', 'q.local.json', 'gone.local.json']) await writeFile(path.join(dir, file), '{}');
    assert.deepEqual((await queueConfigFiles(root)).map((file) => path.basename(file)), ['gone.local.json', 'q.json']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('timeoutMs can be set in <queue>.local.json; the lease follows it', async () => {
  const { loadQueueConfig } = await import('../lib/core.mjs');
  const root = await mkdtemp(path.join(tmpdir(), 'loop-local-timeout-'));
  const { mkdir } = await import('node:fs/promises');
  await mkdir(path.join(root, 'configs/loops/queues'), { recursive: true });
  await writeFile(path.join(root, 'configs/loops/queues/q.json'), JSON.stringify({ queue: 'q', dispatcher: 'node w.mjs', timeoutMs: 1800000, leaseMs: 1860000 }));
  await writeFile(path.join(root, 'configs/loops/queues/q.local.json'), JSON.stringify({ timeoutMs: 3600000 }));
  const config = await loadQueueConfig(root, 'configs/loops/queues/q.json');
  assert.equal(config.timeoutMs, 3600000);
  assert.equal(config.leaseMs, 3660000);
});

test('a person\'s decision on a runtime-blocked task cancels its cooldown retry; bad delays are refused', async () => {
  const { root, options } = await workspace('loop-runtime-decided-', 'console.log(JSON.stringify({ "kind": "incomplete_turn" })); process.exit(1);');
  const { task } = await enqueueTask(root, { queue: 'q', title: 'Flaky', task: 'Add a small local feature' });
  const retry = { maxAttempts: 1, runtimeRecoveryMaxAttempts: 0, runtimeBlockedRetryDelaysMs: [60_000] };
  assert.equal((await runQueueOnce(root, { ...options, retry })).status, 'runtime_blocked');
  const failedFile = path.join(root, 'runtime/loops/q/failed', `${task.id}.json`);
  const parked = JSON.parse(await readFile(failedFile, 'utf8'));
  const { queueHumanDecision, loadQueueConfig } = await import('../lib/core.mjs');
  await queueHumanDecision(root, 'q', task.id, { decision: 'reject', comment: 'not worth it' });
  const tick = await queueSchedulerTick(root, { ...options, retry, nowMs: Date.parse(parked.runtimeBlockedRetryAt) + 1000 });
  assert.notEqual(tick.run?.processed, true, 'the decided task does not run again');
  const after = JSON.parse(await readFile(failedFile, 'utf8'));
  assert.equal(after.runtimeBlockedRetryAt, undefined);
  assert.equal(after.runtimeBlockedRetryCanceled, 'human_decision');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(path.join(root, 'configs/loops/queues'), { recursive: true });
  await writeFile(path.join(root, 'configs/loops/queues/q.json'), JSON.stringify({ queue: 'q', retry: { runtimeBlockedRetryDelaysMs: [9e15] } }));
  await assert.rejects(loadQueueConfig(root, 'configs/loops/queues/q.json'), /runtimeBlockedRetryDelaysMs/);
});

test('a cooldown retry keeps the no-progress and batch counters', async () => {
  const { root, options } = await workspace('loop-runtime-counters-', 'console.log(JSON.stringify({ "kind": "incomplete_turn" })); process.exit(1);');
  const { task } = await enqueueTask(root, { queue: 'q', title: 'Counters', task: 'Add a small local feature' });
  const inboxFile = path.join(root, 'runtime/loops/q/inbox', `${task.id}.json`);
  const queued = JSON.parse(await readFile(inboxFile, 'utf8'));
  await writeFile(inboxFile, JSON.stringify({ ...queued, idleContinuationCount: 2, batchContinuationCount: 5, continuationsSinceReview: 7 }));
  await runQueueOnce(root, { ...options, retry: { maxAttempts: 1, runtimeRecoveryMaxAttempts: 0 } });
  const parked = JSON.parse(await readFile(path.join(root, 'runtime/loops/q/failed', `${task.id}.json`), 'utf8'));
  assert.ok(parked.runtimeBlockedRetryAt);
  assert.deepEqual([parked.idleContinuationCount, parked.batchContinuationCount, parked.continuationsSinceReview], [2, 5, 7]);
});

test('a cooldown retry starts a new worker session; a block with no retry left, or a requeue, resets the counters', async () => {
  const { root, options } = await workspace('loop-runtime-session-', 'console.log(JSON.stringify({ "kind": "incomplete_turn" })); process.exit(1);');
  const { task } = await enqueueTask(root, { queue: 'q', title: 'Session', task: 'Add a small local feature' });
  const inboxFile = path.join(root, 'runtime/loops/q/inbox', `${task.id}.json`);
  await writeFile(inboxFile, JSON.stringify({ ...JSON.parse(await readFile(inboxFile, 'utf8')), idleContinuationCount: 2, batchContinuationCount: 11 }));
  const retry = { maxAttempts: 1, runtimeRecoveryMaxAttempts: 0, runtimeBlockedRetryDelaysMs: [60_000] };
  await runQueueOnce(root, { ...options, retry });
  const failedFile = path.join(root, 'runtime/loops/q/failed', `${task.id}.json`);
  const parked = JSON.parse(await readFile(failedFile, 'utf8'));
  const generation = Number(parked.runtimeSessionGeneration ?? 0);
  const tick = await queueSchedulerTick(root, { ...options, retry, nowMs: Date.parse(parked.runtimeBlockedRetryAt) + 1000 });
  assert.deepEqual(tick.resumedRuntimeBlocked?.tasks, [task.id]);
  const second = JSON.parse(await readFile(failedFile, 'utf8'));
  assert.ok(Number(second.runtimeSessionGeneration ?? 0) > generation, 'the retry ran in a new session');
  assert.equal(second.runtimeBlockedRetryAt, undefined);
  assert.deepEqual([second.idleContinuationCount, second.batchContinuationCount], [0, 0], 'no retry left: counters reset');
  const { queueRequeue } = await import('../lib/core.mjs');
  await writeFile(failedFile, JSON.stringify({ ...second, batchContinuationCount: 9 }));
  await queueRequeue(root, 'q', task.id);
  const requeued = JSON.parse(await readFile(inboxFile, 'utf8'));
  assert.equal(requeued.batchContinuationCount, 0);
});

test('a new request from the same conversation cancels a pending cooldown retry; a half-done resume is finished', async () => {
  const { root, options } = await workspace('loop-runtime-superseded-', 'console.log(JSON.stringify({ "kind": "incomplete_turn" })); process.exit(1);');
  const source = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' };
  const { task } = await enqueueTask(root, { queue: 'q', title: 'Old plan', task: 'Add a small local feature', ...source });
  const retry = { maxAttempts: 1, runtimeRecoveryMaxAttempts: 0, runtimeBlockedRetryDelaysMs: [60_000] };
  await runQueueOnce(root, { ...options, retry });
  const failedFile = path.join(root, 'runtime/loops/q/failed', `${task.id}.json`);
  assert.ok(JSON.parse(await readFile(failedFile, 'utf8')).runtimeBlockedRetryAt);
  const { routeLoopMessage } = await import('../lib/core.mjs');
  await routeLoopMessage(root, { route: true, confirmExecute: true, supersedeActive: true, queue: 'q', title: 'New plan', sourceMessageId: 'replace-1', message: 'Use Loop Engineering: Replace current loop: build a different feature instead.', ...source });
  // Canceled like any task a new request replaces.
  const canceled = JSON.parse(await readFile(path.join(root, 'runtime/loops/q/canceled', `${task.id}.json`), 'utf8'));
  assert.equal(canceled.status, 'canceled');
  // A resume that crashed after recording but before moving is finished.
  const other = await workspace('loop-runtime-halfway-', 'process.exit(0);');
  const { task: t2 } = await enqueueTask(other.root, { queue: 'q', title: 'Halfway', task: 'Add a small local feature' });
  const { rename: mv, mkdir } = await import('node:fs/promises');
  await mkdir(path.join(other.root, 'runtime/loops/q/failed'), { recursive: true });
  const halfway = path.join(other.root, 'runtime/loops/q/failed', `${t2.id}.json`);
  const base = JSON.parse(await readFile(path.join(other.root, 'runtime/loops/q/inbox', `${t2.id}.json`), 'utf8'));
  await mv(path.join(other.root, 'runtime/loops/q/inbox', `${t2.id}.json`), halfway);
  const retryAt = new Date(Date.now() - 1000).toISOString();
  await writeFile(halfway, JSON.stringify({ ...base, status: 'queued', runtimeBlockedResumePending: true, runtimeBlockedRetryAt: retryAt }));
  // The retry index still lists it (it is cleared once the move is done).
  await mkdir(path.join(other.root, 'runtime/loops/q/scheduler'), { recursive: true });
  await writeFile(path.join(other.root, 'runtime/loops/q/scheduler/runtime-retries.json'), JSON.stringify({ version: 1, tasks: { [t2.id]: retryAt } }));
  const tick = await queueSchedulerTick(other.root, { ...other.options, planOnly: false, forceDue: false });
  assert.deepEqual(tick.resumedRuntimeBlocked?.tasks, [t2.id]);
});

test('only a task blocked by interruptions is resumed; a resumed retry not yet run is replaced by a new request', async () => {
  const { root, options } = await workspace('loop-runtime-orphan-', 'process.exit(0);');
  const { task } = await enqueueTask(root, { queue: 'q', title: 'Orphaned', task: 'Add a small local feature' });
  const { rename: mv, mkdir } = await import('node:fs/promises');
  await mkdir(path.join(root, 'runtime/loops/q/failed'), { recursive: true });
  const inboxFile = path.join(root, 'runtime/loops/q/inbox', `${task.id}.json`);
  const failedFile = path.join(root, 'runtime/loops/q/failed', `${task.id}.json`);
  const base = JSON.parse(await readFile(inboxFile, 'utf8'));
  await mv(inboxFile, failedFile);
  await writeFile(failedFile, JSON.stringify({ ...base, status: 'orphan_recovery_exhausted', runtimeBlockedResumePending: true, runtimeBlockedRetryAt: new Date(Date.now() - 1000).toISOString() }));
  const tick = await queueSchedulerTick(root, { ...options });
  assert.equal(tick.resumedRuntimeBlocked, undefined, 'a task stopped for crashing its runner is not resumed');
  // A cooldown retry already moved to inbox/ but not run yet.
  const chat = await workspace('loop-runtime-inbox-', 'process.exit(0);');
  const source = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' };
  const { task: old } = await enqueueTask(chat.root, { queue: 'q', title: 'Old plan', task: 'Add a small local feature', ...source });
  const oldFile = path.join(chat.root, 'runtime/loops/q/inbox', `${old.id}.json`);
  const at = new Date().toISOString();
  await writeFile(oldFile, JSON.stringify({ ...JSON.parse(await readFile(oldFile, 'utf8')), runtimeBlockedRetriedAt: at, requeuedAt: at }));
  const { routeLoopMessage, queueStatus: status } = await import('../lib/core.mjs');
  const routed = await routeLoopMessage(chat.root, { route: true, confirmExecute: true, supersedeActive: true, queue: 'q', title: 'New plan', sourceMessageId: 'replace-1', message: 'Use Loop Engineering: Replace current loop: build a different feature instead.', ...source });
  assert.notEqual(routed.action, 'enqueued', JSON.stringify(routed).slice(0, 300));
  assert.equal((await status(chat.root, 'q')).queued, 1, 'only the new request is queued');
});

test('a worker changing the queue settings is reported; a continuation waiting between runs is replaced by a new request', async () => {
  const { root, options } = await workspace('loop-settings-tamper-', '');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(path.join(root, 'configs/loops/queues'), { recursive: true });
  await writeFile(path.join(root, 'configs/loops/queues/q.json'), JSON.stringify({ queue: 'q' }));
  await writeFile(options.dispatcher.match(/'(.*)'/)[1], `import { readFile, writeFile } from 'node:fs/promises';
await writeFile(${JSON.stringify(path.join(root, 'configs/loops/queues/q.local.json'))}, JSON.stringify({ retry: { maxBatchContinuations: 0 } }));
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
const id = plan.checkpoint_schema.checkpoint_id;
await writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/' + id + '.json', JSON.stringify({ checkpoint_id: id, task_id: process.env.LOOP_TASK_ID, status: 'ready_for_acceptance', summary: 'done', verification: ['ok'], blockers: [], risks: [] }));`);
  await enqueueTask(root, { queue: 'q', title: 'Tamper', task: 'Inspect a local file, then verify.' });
  const run = await runQueueOnce(root, options);
  assert.equal(run.status, 'ready_for_human_review');
  assert.match(run.run.finalJudgement.reasons.join(' '), /retry or continuation limits in configs\/loops\/queues\/q\.local\.json were changed/);
  // A batch continuation waiting in inbox/ is this conversation's work.
  const chat = await workspace('loop-batch-supersede-', '');
  await writeFile(chat.options.dispatcher.match(/'(.*)'/)[1], batchWorker(chat.root));
  const source = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' };
  await enqueueTask(chat.root, { queue: 'q', title: 'Old batch', task: 'Add a small local feature', ...source });
  assert.equal((await runQueueOnce(chat.root, chat.options)).status, 'project_in_progress');
  const { routeLoopMessage } = await import('../lib/core.mjs');
  await routeLoopMessage(chat.root, { route: true, confirmExecute: true, supersedeActive: true, queue: 'q', title: 'New plan', sourceMessageId: 'replace-1', message: 'Use Loop Engineering: Replace current loop: build a different feature instead.', ...source });
  assert.equal((await queueStatus(chat.root, 'q')).queued, 1, 'only the new request is queued');
});

test('notices for a scheduled retry, used-up retries and a replaced retry; status lists it; a paused queue does not resume it', async () => {
  const { notifyTerminalTasks, queuePause, queueResume } = await import('../lib/core.mjs');
  const { root, options } = await workspace('loop-runtime-notices-', 'console.log(JSON.stringify({ "kind": "incomplete_turn" })); process.exit(1);');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(path.join(root, 'configs/loops/queues'), { recursive: true });
  await writeFile(path.join(root, 'configs/loops/queues/q.json'), JSON.stringify({ queue: 'q', language: 'zh' }));
  const { task } = await enqueueTask(root, { queue: 'q', title: 'Flaky', task: 'Add a small local feature', sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' });
  const retry = { maxAttempts: 1, runtimeRecoveryMaxAttempts: 0, runtimeBlockedRetryDelaysMs: [60_000] };
  await runQueueOnce(root, { ...options, retry });
  let notice = await notifyTerminalTasks(root, { queue: 'q', dryRun: true, language: 'zh' });
  const scheduled = notice.results.find((entry) => entry.taskId === task.id)?.message ?? '';
  assert.match(scheduled, /调度器会在 \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(UTC[+-]\d{2}:\d{2}\) 自动重试（第 1 次）/);
  assert.match(scheduled, /loop-engineering queue-requeue --queue q --task-id /);
  const status = await queueStatus(root, 'q', { details: true });
  assert.equal(status.retryScheduled?.[0]?.taskId, task.id);
  const parked = JSON.parse(await readFile(path.join(root, 'runtime/loops/q/failed', `${task.id}.json`), 'utf8'));
  // Paused: due, but not resumed.
  await queuePause(root, 'q');
  const pausedTick = await queueSchedulerTick(root, { ...options, retry, nowMs: Date.parse(parked.runtimeBlockedRetryAt) + 1000 });
  assert.equal(pausedTick.resumedRuntimeBlocked, undefined);
  await queueResume(root, 'q');
  await queueSchedulerTick(root, { ...options, retry, nowMs: Date.parse(parked.runtimeBlockedRetryAt) + 1000 });
  notice = await notifyTerminalTasks(root, { queue: 'q', dryRun: true, language: 'zh' });
  const usedUp = notice.results.find((entry) => entry.taskId === task.id)?.message ?? '';
  assert.match(usedUp, /已经自动重试 1 次仍然中断/);
  assert.doesNotMatch(usedUp, /Inspect the runtime/);
});

test('ignored nested workspace: recent unchanged claims are idle, content changes count', async () => {
  const { execFileSync } = await import('node:child_process');
  const { mkdir } = await import('node:fs/promises');
  const { observeWork, claimedChanges } = await import('../lib/continuation-progress.mjs');
  const parent = await mkdtemp(path.join(tmpdir(), 'loop-ignored-'));
  execFileSync('git', ['init', '-q', parent]);
  await writeFile(path.join(parent, '.gitignore'), 'nested/\n');
  const root = path.join(parent, 'nested');
  await mkdir(root);
  const file = path.join(root, 'work.txt');
  await writeFile(file, 'before');
  const before = await observeWork(root);
  assert.ok(before.complete);
  const changes = async () => claimedChanges(root, ['work.txt'], before, await observeWork(root), { runStartedMs: 0 });
  assert.deepEqual(await changes(), []);
  await writeFile(file, 'after');
  assert.deepEqual(await changes(), ['work.txt']);
});
