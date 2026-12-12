#!/usr/bin/env node
// Live progress announces only checkpoints this run wrote (or whose status
// changed), never the task's history; each run records where its time went.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, writeFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, runQueueOnce } from '../lib/core.mjs';
import { setTimeout as delay } from 'node:timers/promises';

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
  const result = await runQueueOnce(root, { queue: 'q', dispatcher: `node '${worker}'`, checkpointPollMs: 25, progressHeartbeatMs: 0, progressDetail: true, progressNotifyCommand: `node '${notifier}'` });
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

test('by default only the start reaches the conversation, then a progress summary per interval', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-summary-'));
  const log = path.join(root, 'notify.log');
  const notifier = path.join(root, 'notify.mjs');
  await writeFile(notifier, `import { appendFile } from 'node:fs/promises';\nawait appendFile(${JSON.stringify(log)}, JSON.stringify({ event: JSON.parse(process.env.LOOP_PROGRESS_EVENT), message: process.argv[2] }) + '\\n');\n`);
  const { task } = await enqueueTask(root, { queue: 'q', title: 'long task', task: 'Keep improving the thing', sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' });
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
const id = plan.checkpoint_schema.checkpoint_id;
const write = (status, summary) => writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/' + id + '.json', JSON.stringify({ checkpoint_id: id, task_id: process.env.LOOP_TASK_ID, status, summary, verification: ['npm test ok'], blockers: [], risks: [] }));
await write('in_progress', 'parser rewritten');
await delay(700);
await write('ready_for_acceptance', 'parser and tests done');
await delay(700);`);
  const result = await runQueueOnce(root, { queue: 'q', language: 'en', dispatcher: `node '${worker}'`, checkpointPollMs: 25, progressHeartbeatMs: 100, progressSummaryIntervalMs: 500, progressNotifyCommand: `node '${notifier}'` });
  assert.equal(result.status, 'completed');
  // A summary send that started before the run returned is not awaited (by
  // design): it may log and record after this point. Wait until no send
  // holds the summary lock and the log and ledger have agreed for a full
  // second, so a send that was still on its way is counted too.
  const ledgerFile = path.join(root, 'runtime/loops/q/tasks', task.id, 'progress_summary.json');
  let quietSince = null;
  for (const deadline = Date.now() + 15000; Date.now() < deadline; await delay(50)) {
    const logged = (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((entry) => entry.event.phase === 'summary').length;
    const recorded = JSON.parse(await readFile(ledgerFile, 'utf8').catch(() => '{}')).sent ?? 0;
    const sending = await access(ledgerFile + '.lock').then(() => true, () => false);
    const state = `${logged}:${recorded}`;
    if (sending || logged !== recorded) { quietSince = null; continue; }
    if (!quietSince || quietSince.state !== state) quietSince = { state, at: Date.now() };
    else if (Date.now() - quietSince.at >= 1000) break;
  }
  const sent = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const steps = sent.filter((entry) => entry.event.phase !== 'summary').map((entry) => `${entry.event.phase}:${entry.event.status}`);
  assert.deepEqual(steps, ['queue:activated'], 'no checkpoint, heartbeat or step messages');
  const summaries = sent.filter((entry) => entry.event.phase === 'summary');
  assert.ok(summaries.length >= 1, JSON.stringify(sent));
  assert.match(summaries.map((entry) => entry.message).join('\n'), /Loop progress \(last \d+ min\)[\s\S]*Task: long task[\s\S]*parser/);
  const ledger = JSON.parse(await readFile(ledgerFile, 'utf8'));
  assert.equal(ledger.sent, summaries.length);
});

test('progressSummaryIntervalMs 0 turns summaries off', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-summary-off-'));
  const log = path.join(root, 'notify.log');
  const notifier = path.join(root, 'notify.mjs');
  await writeFile(notifier, `import { appendFile } from 'node:fs/promises';\nawait appendFile(${JSON.stringify(log)}, process.env.LOOP_PROGRESS_EVENT + '\\n');\n`);
  await enqueueTask(root, { queue: 'q', title: 't', task: 'Inspect a local file, then verify.', sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' });
  await runQueueOnce(root, { queue: 'q', dispatcher: `node -e "setTimeout(()=>{}, 600)"`, checkpointPollMs: 0, progressHeartbeatMs: 0, progressSummaryIntervalMs: 0, progressNotifyCommand: `node '${notifier}'` });
  const events = (await readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(events.every((event) => event.phase !== 'summary'));
});

test('a task that starts again starts a new summary window; a failed send is recorded', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-summary-again-'));
  const log = path.join(root, 'notify.log');
  const notifier = path.join(root, 'notify.mjs');
  await writeFile(notifier, `import { appendFile } from 'node:fs/promises';\nconst event = JSON.parse(process.env.LOOP_PROGRESS_EVENT);\nawait appendFile(${JSON.stringify(log)}, event.phase + '\\n');\nif (event.phase === 'summary') process.exit(1);\n`);
  const { task } = await enqueueTask(root, { queue: 'q', title: 't', task: 'Inspect a local file, then verify.', sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' });
  const dir = path.join(root, 'runtime/loops/q/tasks', task.id);
  await mkdir(dir, { recursive: true });
  // An old window from an earlier life of the task.
  await writeFile(path.join(dir, 'progress_summary.json'), JSON.stringify({ version: 1, taskId: task.id, lastSentAt: new Date(Date.now() - 3 * 3600_000).toISOString(), sent: 4 }));
  await runQueueOnce(root, { queue: 'q', dispatcher: `node -e "setTimeout(()=>{}, 1500)"`, checkpointPollMs: 0, progressHeartbeatMs: 0, progressSummaryIntervalMs: 400, progressNotifyCommand: `node '${notifier}'` });
  const phases = (await readFile(log, 'utf8')).trim().split('\n');
  assert.equal(phases[0], 'queue', 'the start comes first, not an old summary');
  // A failed send is recorded and waits min(interval, 5 minutes) before
  // another try (at the 30-minute default: 5 minutes, not every check).
  const ledger = JSON.parse(await readFile(path.join(dir, 'progress_summary.json'), 'utf8'));
  if (phases.includes('summary')) assert.ok(ledger.lastFailedAt, JSON.stringify(ledger));
});

test('a project task\'s summary lists every module with its completion and what changed', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-summary-project-'));
  const log = path.join(root, 'notify.log');
  const notifier = path.join(root, 'notify.mjs');
  await writeFile(notifier, `import { appendFile } from 'node:fs/promises';\nif (JSON.parse(process.env.LOOP_PROGRESS_EVENT).phase === 'summary') await appendFile(${JSON.stringify(log)}, process.argv[2] + '\\n---\\n');\n`);
  await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
  await mkdir(path.join(root, 'state'), { recursive: true });
  await writeFile(path.join(root, 'configs/loops/projects/shop.json'), JSON.stringify({ schemaVersion: 1, project: 'shop', type: 'web_app', goal: 'g', queues: [{ queue: 'q', kind: 'standard' }], backlogSource: 'state/backlog.json' }));
  const backlog = { items: [
    { id: 'M1', title: '工程骨架', status: 'local_done' },
    { id: 'M2', title: '小程序页面', status: 'partial', subtasks: [{ name: 'a', done: true }, { name: 'b', done: true }, { name: 'c', done: false }, { name: 'd', done: false }] },
    { id: 'M3', title: '运营后台', status: 'in_progress', progress: '30%' },
    { id: 'M4', title: '发布准备', status: 'ready' }
  ] };
  await writeFile(path.join(root, 'state/backlog.json'), JSON.stringify(backlog));
  await enqueueTask(root, { queue: 'q', title: 'shop 一期', task: 'Work on project shop', projectId: 'shop', taskScope: 'project', sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' });
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
await delay(300);
const file = ${JSON.stringify(path.join(root, 'state/backlog.json'))};
const backlog = JSON.parse(await readFile(file, 'utf8'));
backlog.items[1].status = 'local_done';
await writeFile(file, JSON.stringify(backlog));
await delay(1200);`);
  await runQueueOnce(root, { queue: 'q', language: 'zh', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0, progressSummaryIntervalMs: 700, progressNotifyCommand: `node '${notifier}'` });
  const text = await readFile(log, 'utf8');
  assert.match(text, /项目进度（shop，状态和百分比由 worker 填写）：共 4 个模块/);
  assert.match(text, /- M1 工程骨架：本地完成（未验收）/);
  assert.match(text, /- M2 小程序页面：本地完成（未验收）（本期：部分完成→本地完成（未验收））/);
  assert.match(text, /- M3 运营后台：进行中 30%/);
  assert.match(text, /- M4 发布准备：未开始/);
});
