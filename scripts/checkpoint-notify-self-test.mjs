#!/usr/bin/env node
// Live progress announces only checkpoints this run wrote (or whose status
// changed), never the task's history; each run records where its time went.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, runQueueOnce } from '../lib/core.mjs';

test('history checkpoints are not announced again; a new checkpoint and its status change are', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-cp-notify-'));
  const log = path.join(root, 'notify.log');
  const notifier = path.join(root, 'notify.mjs');
  await writeFile(notifier, `import { appendFile } from 'node:fs/promises';\nawait appendFile(${JSON.stringify(log)}, JSON.stringify(process.env.LOOP_PROGRESS_EVENT) + '\\n');\n`);
  const { task } = await enqueueTask(root, { queue: 'q', title: 'long task', task: 'Keep improving the thing', sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' });
  // Forty checkpoints from earlier runs.
  const dir = path.join(root, 'runtime/loops/q/tasks', task.id, 'checkpoints');
  await mkdir(dir, { recursive: true });
  for (let i = 1; i <= 40; i += 1) await writeFile(path.join(dir, `old${i}.json`), JSON.stringify({ checkpoint_id: `old${i}`, task_id: task.id, status: 'ready_for_acceptance', summary: `old work ${i}`, verification: ['ok'], blockers: [], risks: [], sequence: i }));
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
const file = process.env.LOOP_CHECKPOINTS_DIR + '/batch.json';
const write = (status) => writeFile(file, JSON.stringify({ checkpoint_id: 'batch', task_id: process.env.LOOP_TASK_ID, status, summary: 'batch ' + status, verification: ['npm test ok'], blockers: [], risks: [], sequence: 100 }));
await delay(150);
await write('in_progress');
await delay(150);
await write('in_progress');
await delay(150);
await write('ready_for_acceptance');
await delay(200);`);
  const result = await runQueueOnce(root, { queue: 'q', dispatcher: `node '${worker}'`, checkpointPollMs: 25, progressHeartbeatMs: 0, progressNotifyCommand: `node '${notifier}'` });
  const events = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(JSON.parse(line)));
  const updates = events.filter((event) => event.status === 'checkpoint_update');
  assert.deepEqual(updates.map((event) => `${event.checkpointFile}:${event.checkpointStatus}`), ['batch.json:in_progress', 'batch.json:ready_for_acceptance'], JSON.stringify(updates));
  const timings = result.run.timings;
  assert.ok(timings.totalMs >= 0);
  for (const phase of ['planning', 'preDispatchReview', 'dispatch', 'acceptanceReview', 'finalJudgement']) assert.equal(typeof timings.phases[phase], 'number', phase);
  assert.equal(timings.checkpoints, 41);
  assert.ok(timings.progressNotifications.count >= 2 && timings.progressNotifications.sent >= 2);
  const runs = await readdir(path.join(root, 'runtime/loops/q/runs'));
  const recorded = JSON.parse(await readFile(path.join(root, 'runtime/loops/q/runs', runs[0]), 'utf8'));
  assert.equal(recorded.timings.progressNotifications.count, timings.progressNotifications.count, 'the run file has the final timings');
});
