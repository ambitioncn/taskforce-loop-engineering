#!/usr/bin/env node
// Finishing a task: a worker with nothing left to do must not be sent back
// to re-run its tests forever. The dev plan tells it how to finish, terminal
// next actions written as free text settle the task, and a project whose
// runs stop changing files is handed to a human review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, runQueueOnce } from '../lib/core.mjs';

const PROJECT = '开发完整项目并完成整体目标';

// A worker that follows the dev plan's checkpoint template. `fields(tick)`
// is evaluated in the worker and returns the checkpoint fields to set.
async function setup(fields, retry = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-completion-'));
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8'));
const schema = plan.checkpoint_schema;
const marker = ${JSON.stringify(path.join(root, 'tick'))};
let tick = 0; try { tick = Number(await readFile(marker, 'utf8')); } catch {}
await writeFile(marker, String(tick + 1));
await writeFile(${JSON.stringify(path.join(root, 'plan.json'))}, JSON.stringify(plan));
const n = Number(schema.checkpoint_id.slice(2));
await writeFile(path.join(process.env.LOOP_CHECKPOINTS_DIR, schema.checkpoint_id + '.json'), JSON.stringify({
  task_id: plan.task_id, checkpoint_id: schema.checkpoint_id, milestone_id: schema.milestone_id,
  revises_checkpoint_id: schema.revises_checkpoint_id, sequence: n, created_at: new Date(Date.UTC(2026, 0, n)).toISOString(),
  status: 'ready_for_acceptance', summary: 'work', files_changed: [], verification: ['npm test passed'], blockers: [], risks: [], deferred_gates: [],
  ...(${fields})(tick) }));
`);
  const options = { queue: 'cq', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0, retry };
  const run = async () => runQueueOnce(root, options);
  const where = async (taskId) => {
    const found = [];
    for (const dir of ['inbox', 'active', 'done', 'failed']) {
      const files = await readdir(path.join(root, 'runtime/loops/cq', dir)).catch(() => []);
      if (files.some((file) => file.includes(taskId))) found.push(dir);
    }
    return found;
  };
  return { root, run, where, plan: async () => JSON.parse(await readFile(path.join(root, 'plan.json'), 'utf8')) };
}

test('the dev plan tells the worker how to finish a task and a project', async () => {
  const scoped = await setup(`() => ({ next_action: 'complete' })`);
  await enqueueTask(scoped.root, { queue: 'cq', title: 'inspect', task: 'Inspect a local file, then verify.' });
  assert.equal((await scoped.run()).status, 'completed');
  const rules = (await scoped.plan()).completion_rules.join('\n');
  assert.match(rules, /next_action "complete"/);
  assert.match(rules, /Do not re-run verification/);
  const project = await setup(`() => ({ project_completion: { status: 'accepted', summary: 'all done', evidence: ['npm test'] } })`);
  await enqueueTask(project.root, { queue: 'cq', title: 'project', task: PROJECT });
  // Building a project is a gated (L2) change: it settles into the human review.
  const settled = await project.run();
  assert.equal(settled.status, 'ready_for_human_review', 'an accepted project_completion settles the project');
  assert.equal(settled.run.finalJudgement.stopped_continuation, undefined);
  assert.match((await project.plan()).completion_rules.join('\n'), /project_completion to \{"status": "accepted"/);
});

test('a free-text terminal next action next to a residual risk completes the task', async () => {
  for (const action of ['None.', 'no further action', 'No_further_action', '无', 'Task complete']) {
    const box = await setup(`() => ({ risks: ['not tested on Windows'], next_action: ${JSON.stringify(action)} })`);
    const { task } = await enqueueTask(box.root, { queue: 'cq', title: 'inspect', task: 'Inspect a local file, then verify.' });
    const result = await box.run();
    assert.equal(result.status, 'completed', `${action}: ${JSON.stringify(result.run.finalJudgement)}`);
    assert.deepEqual(await box.where(task.id), ['done']);
  }
  // Concrete remaining work still continues the task.
  const box = await setup(`() => ({ risks: ['the settings page is not done'], next_action: 'build the settings page' })`);
  await enqueueTask(box.root, { queue: 'cq', title: 'inspect', task: 'Inspect a local file, then verify.' });
  assert.equal((await box.run()).status, 'project_in_progress');
});

test('a project whose runs only re-check the work stops for a human review instead of looping', async () => {
  const box = await setup(`() => ({ project_completion: { status: 'in_progress' } })`);
  const { task } = await enqueueTask(box.root, { queue: 'cq', title: 'project', task: PROJECT });
  const statuses = [];
  for (let i = 0; i < 3; i += 1) statuses.push((await box.run()).status);
  assert.deepEqual(statuses, ['project_in_progress', 'project_in_progress', 'ready_for_human_review']);
  const last = JSON.parse(await readFile(path.join(box.root, 'runtime/loops/cq/tasks', task.id, 'final_judgement.json'), 'utf8'));
  assert.equal(last.outcome, 'ready_for_human_review');
  assert.equal(last.stopped_continuation.idleContinuations, 3);
  assert.match(last.reasons.at(-1), /last 3 runs changed no files/);
  assert.match(last.next_actions[0], /approve the task if it is done/);
  assert.equal((await box.run()).processed, false, 'nothing is queued again');
  // The counts start afresh, so a requeue after the review gets a full allowance.
  const [file] = (await readdir(path.join(box.root, 'runtime/loops/cq/failed'))).filter((name) => name.includes(task.id));
  const stored = JSON.parse(await readFile(path.join(box.root, 'runtime/loops/cq/failed', file), 'utf8'));
  assert.equal(stored.status, 'ready_for_human_review');
  assert.equal(stored.idleContinuationCount, 0);
  assert.equal(stored.continuationsSinceReview, 0);
});

test('a project that keeps changing files continues; an explicit maxProjectContinuations caps it between reviews', async () => {
  const box = await setup(`(tick) => ({ files_changed: ['src/part' + tick + '.js'], project_completion: { status: 'in_progress' } })`);
  await enqueueTask(box.root, { queue: 'cq', title: 'project', task: PROJECT });
  const statuses = [];
  for (let i = 0; i < 4; i += 1) statuses.push((await box.run()).status);
  assert.deepEqual(statuses, ['project_in_progress', 'project_in_progress', 'project_in_progress', 'project_in_progress']);
  const capped = await setup(`(tick) => ({ files_changed: ['src/part' + tick + '.js'], project_completion: { status: 'in_progress' } })`, { maxProjectContinuations: 2 });
  await enqueueTask(capped.root, { queue: 'cq', title: 'project', task: PROJECT });
  assert.deepEqual([(await capped.run()).status, (await capped.run()).status], ['project_in_progress', 'ready_for_human_review']);
  // A run with files changed resets the idle count.
  const mixed = await setup(`(tick) => ({ files_changed: tick === 1 ? ['src/a.js'] : [], project_completion: { status: 'in_progress' } })`);
  await enqueueTask(mixed.root, { queue: 'cq', title: 'project', task: PROJECT });
  const mixedStatuses = [];
  for (let i = 0; i < 4; i += 1) mixedStatuses.push((await mixed.run()).status);
  assert.deepEqual(mixedStatuses, ['project_in_progress', 'project_in_progress', 'project_in_progress', 'project_in_progress']);
});
