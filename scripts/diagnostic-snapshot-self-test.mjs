#!/usr/bin/env node
// diagnostic-snapshot: one read-only JSON file with where runs spend their
// time, idle gaps, runs per task and backlog granularity; no secrets, code or
// checkpoint bodies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enqueueTask, runQueueOnce } from '../lib/core.mjs';

const cli = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));

test('the snapshot covers run phases, gaps, tasks and projects, and leaves out secrets and checkpoint text', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-diag-'));
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { readFile, writeFile } from 'node:fs/promises';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
const id = plan.checkpoint_schema.checkpoint_id;
await writeFile(process.env.LOOP_CHECKPOINTS_DIR + '/' + id + '.json', JSON.stringify({ checkpoint_id: id, task_id: process.env.LOOP_TASK_ID, status: 'ready_for_acceptance', summary: 'SECRET-CHECKPOINT-BODY', verification: ['ok'], blockers: [], risks: [] }));`);
  await mkdir(path.join(root, 'configs/loops/queues'), { recursive: true });
  await writeFile(path.join(root, 'configs/loops/queues/q.json'), JSON.stringify({ queue: 'q', dispatcher: `node '${worker}'`, notifyCommand: 'curl -H "Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz123456" https://x', progressNotifyCommand: 'curl https://open.feishu.cn/open-apis/bot/v2/hook/0a1b2c3d-1111-2222-3333-444455556666 https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/sendMessage https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abc' }));
  await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
  await mkdir(path.join(root, 'state'), { recursive: true });
  await writeFile(path.join(root, 'configs/loops/projects/ops.json'), JSON.stringify({ schemaVersion: 1, project: 'ops', type: 'web_app', goal: 'g', queues: [{ queue: 'q', kind: 'standard' }], backlogSource: 'state/backlog.json' }));
  await writeFile(path.join(root, 'state/backlog.json'), JSON.stringify({ items: [{ id: 'A', title: 'Small one', status: 'done', task: 'x' }, { id: 'B', title: 'Another', status: 'ready', autoRun: true, scope: 'local_only', task: 'y' }] }));
  const taskIds = [];
  for (const title of ['one', 'two']) taskIds.push((await enqueueTask(root, { queue: 'q', title, task: `Inspect a local file (${title}), then verify.` })).task.id);
  for (let i = 0; i < 2; i += 1) await runQueueOnce(root, { queue: 'q', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  const doneFile = path.join(root, 'runtime/loops/q/done', `${taskIds[0]}.json`);
  await writeFile(doneFile, JSON.stringify({ ...JSON.parse(await readFile(doneFile, 'utf8')), projectId: 'ops', contextHandoffCount: 3, source: { channel: 'feishu', target: 'chat:1', account: 'main', message_id: 'm1' } }));
  // Malformed records do not stop the snapshot.
  await writeFile(path.join(root, 'runtime/loops/q/runs/2026-01-01T00-00-00-000Z_bad.json'), JSON.stringify({ taskId: 42, progress: [null, 'x'], startedAt: 'nope' }));
  await writeFile(path.join(root, 'runtime/loops/q/runs/2026-01-01T00-00-00-001Z_worse.json'), '[1,2');
  await mkdir(path.join(root, 'runtime/loops/goals'), { recursive: true });
  const out = path.join(root, 'snap.json');
  const printed = execFileSync(process.execPath, [cli, 'diagnostic-snapshot', '--root', root, '--output', out], { encoding: 'utf8', env: { ...process.env, LANG: 'en_US.UTF-8' } });
  assert.match(printed, /Diagnostic snapshot written to/);
  assert.match(printed, /q: 3 runs, 2 tasks/);
  const text = await readFile(out, 'utf8');
  const snapshot = JSON.parse(text);
  assert.equal(snapshot.kind, 'loop-engineering-diagnostic-snapshot');
  const queue = snapshot.queues.find((entry) => entry.queue === 'q');
  assert.equal(queue.summary.runs, 3, 'two real runs and one malformed but readable record');
  assert.equal(queue.tasks.length, 2);
  assert.equal(queue.tasks[0].checkpoints, 1);
  // The project's backlog relay does not run on this queue: the unbound
  // limit does not apply, so no warning.
  assert.equal(queue.tasks.find((entry) => entry.taskId === taskIds[0]).handoffSignal, null);
  assert.equal(queue.tasks.find((entry) => entry.taskId === taskIds[0]).contextHandoffCount, 3);
  // Once it does (autostart), the same task is flagged.
  const specFile = path.join(root, 'configs/loops/projects/ops.json');
  await writeFile(specFile, JSON.stringify({ ...JSON.parse(await readFile(specFile, 'utf8')), queues: [{ queue: 'q', kind: 'standard', autostart: true }], acceptanceLedger: 'state/ledger.json' }));
  await writeFile(path.join(root, 'state/ledger.json'), JSON.stringify({ status: 'in_progress' }));
  const relayOut = path.join(root, 'snap-relay.json');
  execFileSync(process.execPath, [cli, 'diagnostic-snapshot', '--root', root, '--output', relayOut], { encoding: 'utf8' });
  const relayQueue = JSON.parse(await readFile(relayOut, 'utf8')).queues.find((entry) => entry.queue === 'q');
  assert.equal(relayQueue.tasks.find((entry) => entry.taskId === taskIds[0]).handoffSignal, 'unbound_project_handoffs');
  for (const phase of ['total', 'beforeWorker', 'worker', 'afterWorker']) assert.ok(queue.summary.phasesSec[phase], phase);
  assert.ok(queue.summary.idleGapsSec, 'gap between the two runs');
  assert.ok(queue.summary.share && queue.summary.share.worker + queue.summary.share.runnerOverhead + queue.summary.share.likelyProgressNotifications + queue.summary.share.idleBetweenRuns >= 98);
  assert.ok(queue.runs.some((run) => run.phasesMs.timed_planning !== undefined), 'recorded timings are included');
  const project = snapshot.projects.find((entry) => entry.project === 'ops');
  assert.equal(project.backlog.items, 2);
  assert.deepEqual(project.backlog.byStatus, { done: 1, ready: 1 });
  assert.doesNotMatch(text, /SECRET-CHECKPOINT-BODY/, 'no checkpoint bodies');
  assert.doesNotMatch(text, /sk-abcdefghijklmnopqrstuvwxyz123456/, 'secrets are masked');
  for (const secret of ['0a1b2c3d-1111-2222-3333-444455556666', 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-abc']) assert.ok(!text.includes(secret), secret);
  assert.ok(!snapshot.queues.some((entry) => entry.queue === 'goals'), 'subsystem folders are not queues');
  assert.equal(queue.summary.skippedRuns, 1, 'the unreadable record is skipped');
  // --no-text drops titles.
  execFileSync(process.execPath, [cli, 'diagnostic-snapshot', '--root', root, '--output', out, '--no-text'], { encoding: 'utf8' });
  const plain = JSON.parse(await readFile(out, 'utf8'));
  assert.equal(plain.queues[0].tasks[0].title, undefined);
  assert.equal(plain.projects[0].backlog.sample, undefined);
});
