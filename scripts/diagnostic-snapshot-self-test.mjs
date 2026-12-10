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
  await writeFile(path.join(root, 'configs/loops/queues/q.json'), JSON.stringify({ queue: 'q', dispatcher: `node '${worker}'`, notifyCommand: 'curl -H "Authorization: Bearer sk-abcdefghijklmnopqrstuvwxyz123456" https://x' }));
  await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
  await mkdir(path.join(root, 'state'), { recursive: true });
  await writeFile(path.join(root, 'configs/loops/projects/ops.json'), JSON.stringify({ schemaVersion: 1, project: 'ops', type: 'web_app', goal: 'g', queues: [{ queue: 'q', kind: 'standard' }], backlogSource: 'state/backlog.json' }));
  await writeFile(path.join(root, 'state/backlog.json'), JSON.stringify({ items: [{ id: 'A', title: 'Small one', status: 'done', task: 'x' }, { id: 'B', title: 'Another', status: 'ready', autoRun: true, scope: 'local_only', task: 'y' }] }));
  for (const title of ['one', 'two']) await enqueueTask(root, { queue: 'q', title, task: `Inspect a local file (${title}), then verify.` });
  for (let i = 0; i < 2; i += 1) await runQueueOnce(root, { queue: 'q', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  const out = path.join(root, 'snap.json');
  const printed = execFileSync(process.execPath, [cli, 'diagnostic-snapshot', '--root', root, '--output', out], { encoding: 'utf8', env: { ...process.env, LANG: 'en_US.UTF-8' } });
  assert.match(printed, /Diagnostic snapshot written to/);
  assert.match(printed, /q: 2 runs, 2 tasks/);
  const text = await readFile(out, 'utf8');
  const snapshot = JSON.parse(text);
  assert.equal(snapshot.kind, 'loop-engineering-diagnostic-snapshot');
  const queue = snapshot.queues.find((entry) => entry.queue === 'q');
  assert.equal(queue.summary.runs, 2);
  assert.equal(queue.tasks.length, 2);
  assert.equal(queue.tasks[0].checkpoints, 1);
  for (const phase of ['total', 'beforeWorker', 'worker', 'afterWorker']) assert.ok(queue.summary.phasesSec[phase], phase);
  assert.ok(queue.summary.idleGapsSec, 'gap between the two runs');
  assert.ok(queue.summary.share && queue.summary.share.worker + queue.summary.share.runnerOverhead + queue.summary.share.idleBetweenRuns >= 98);
  assert.ok(queue.runs[0].phasesMs.timed_planning !== undefined, 'recorded timings are included');
  const project = snapshot.projects.find((entry) => entry.project === 'ops');
  assert.equal(project.backlog.items, 2);
  assert.deepEqual(project.backlog.byStatus, { done: 1, ready: 1 });
  assert.doesNotMatch(text, /SECRET-CHECKPOINT-BODY/, 'no checkpoint bodies');
  assert.doesNotMatch(text, /sk-abcdefghijklmnopqrstuvwxyz123456/, 'secrets are masked');
  // --no-text drops titles.
  execFileSync(process.execPath, [cli, 'diagnostic-snapshot', '--root', root, '--output', out, '--no-text'], { encoding: 'utf8' });
  const plain = JSON.parse(await readFile(out, 'utf8'));
  assert.equal(plain.queues[0].tasks[0].title, undefined);
  assert.equal(plain.projects[0].backlog.sample, undefined);
});
