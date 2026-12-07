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
import { buildFinalJudgement, enqueueTask, runQueueOnce } from '../lib/core.mjs';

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
// Like a real worker, create the files the checkpoint says it changed.
const { mkdir } = await import('node:fs/promises');
for (const file of ((${fields})(tick) ?? {}).files_changed ?? []) { await mkdir(path.dirname(path.resolve(file)), { recursive: true }); await writeFile(path.resolve(file), 'tick ' + tick); }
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

test('a completion claim after several milestones settles the project; older in-progress milestones do not contest it', async () => {
  const box = await setup(`(tick) => ({ files_changed: ['src/part' + tick + '.js'], project_completion: tick >= 2 ? { status: 'accepted', summary: 'all deliverables done' } : { status: 'in_progress', remaining: ['part ' + (tick + 1)] }, next_action: tick >= 2 ? 'complete' : 'continue' })`);
  await enqueueTask(box.root, { queue: 'cq', title: 'project', task: '整体项目：做一个小工具' });
  const statuses = [];
  for (let i = 0; i < 3; i += 1) statuses.push((await box.run()).status);
  assert.deepEqual(statuses, ['project_in_progress', 'project_in_progress', 'completed']);
  assert.equal((await box.run()).processed, false);
});

test('a task that once asked to continue finishes when a later checkpoint says complete', async () => {
  const box = await setup(`(tick) => ({ files_changed: ['src/' + tick + '.js'], risks: tick === 0 ? ['the settings page is not done'] : [], next_action: tick === 0 ? 'build the settings page' : 'complete' })`);
  await enqueueTask(box.root, { queue: 'cq', title: 'inspect', task: 'Inspect a local file, then verify.' });
  assert.deepEqual([(await box.run()).status, (await box.run()).status], ['project_in_progress', 'completed']);
});

test('the newest checkpoint decides: a newer in-progress status still contests an older claim', () => {
  const plan = { rubric: [], automation: [] };
  const review = (o) => ({ status: 'accepted', taskId: 't1', checkpointRisks: [], deferredGates: [], verification: ['npm test'], ...o });
  const judge = (reviews) => buildFinalJudgement({ task_id: 't1', task_scope: 'project', requires_human_gate: false }, plan,
    { checkpoints: [{ id: 'cp1' }, { id: 'cp2' }] }, { count: reviews.length }, { reviews }, { dispatchStatus: 'completed' });
  const older = review({ checkpointId: 'cp1', milestoneId: 'cp1', sequence: 1, checkpointCreatedAt: '2026-01-01T00:00:00Z', projectCompletion: { status: 'in_progress' } });
  const newer = review({ checkpointId: 'cp2', milestoneId: 'cp2', sequence: 2, checkpointCreatedAt: '2026-01-02T00:00:00Z', projectCompletion: { status: 'accepted' } });
  assert.equal(judge([older, newer]).outcome, 'ready_to_apply');
  const reversed = [{ ...older, projectCompletion: { status: 'accepted' } }, { ...newer, projectCompletion: { status: 'in_progress' } }];
  assert.equal(judge(reversed).outcome, 'project_in_progress');
  // Clocks that disagree keep both current, so they never settle the project.
  assert.equal(judge([{ ...older, sequence: 3 }, newer]).outcome, 'project_in_progress');
});

test('a newer checkpoint naming unfinished work contests an older completion claim', () => {
  const plan = { rubric: [], automation: [] };
  const review = (o) => ({ status: 'accepted', taskId: 't1', checkpointRisks: [], deferredGates: [], verification: ['npm test'], ...o });
  const at = (n) => ({ checkpointId: 'cp' + n, milestoneId: 'cp' + n, sequence: n, checkpointCreatedAt: `2026-01-0${n}T00:00:00Z` });
  const judge = (reviews) => buildFinalJudgement({ task_id: 't1', task_scope: 'project', requires_human_gate: false }, plan,
    { checkpoints: reviews.map((r) => ({ id: r.checkpointId })) }, { count: reviews.length }, { reviews }, { dispatchStatus: 'completed' });
  const claim = review({ ...at(2), projectCompletion: { status: 'accepted' } });
  const followUp = review({ ...at(3), checkpointRisks: ['payment page broken'], checkpointNextAction: 'fix the payment page' });
  assert.equal(judge([review({ ...at(1), projectCompletion: { status: 'in_progress' } }), claim, followUp]).outcome, 'project_in_progress');
  // A later checkpoint that leaves nothing open does not undo the claim.
  assert.equal(judge([claim, review({ ...at(3), checkpointNextAction: 'complete' })]).outcome, 'ready_to_apply');
});

test('an idle project waiting on an authorization needed now stops as blocked, not as an approvable review', async () => {
  const gate = { action: 'deploy to production', required_authority: 'owner approval', authorization_state: 'missing', needed_when: 'now' };
  const box = await setup(`() => ({ deferred_gates: [${JSON.stringify(gate)}], project_completion: { status: 'accepted', summary: 'done' }, next_action: 'complete' })`);
  const { task } = await enqueueTask(box.root, { queue: 'cq', title: 'project', task: '整体项目：做一个小工具' });
  const statuses = [];
  for (let i = 0; i < 3; i += 1) statuses.push((await box.run()).status);
  assert.deepEqual(statuses, ['project_in_progress', 'project_in_progress', 'needs_human_input']);
  const judgement = JSON.parse(await readFile(path.join(box.root, 'runtime/loops/cq/tasks', task.id, 'final_judgement.json'), 'utf8'));
  assert.equal(judgement.outcome, 'blocked');
  assert.match(judgement.next_actions[0], /authorization/);
  const { queueHumanDecision } = await import('../lib/core.mjs');
  await assert.rejects(queueHumanDecision(box.root, 'cq', task.id, { decision: 'approve' }), /Cannot approve/);
});

test('idle counts restart after any outcome that is not a continuation, and bad limits fall back to defaults', async () => {
  const box = await setup(`(t) => t === 2 ? ({ status: 'needs_human_input', blockers: ['Which database?'], project_completion: { status: 'in_progress' } }) : ({ project_completion: { status: 'in_progress' } })`, { maxIdleContinuations: 'off', maxProjectContinuations: true });
  const { task } = await enqueueTask(box.root, { queue: 'cq', title: 'project', task: PROJECT });
  const statuses = [];
  for (let i = 0; i < 3; i += 1) statuses.push((await box.run()).status);
  assert.deepEqual(statuses, ['project_in_progress', 'project_in_progress', 'blocked']);
  const [file] = (await readdir(path.join(box.root, 'runtime/loops/cq/failed'))).filter((name) => name.includes(task.id));
  const stored = JSON.parse(await readFile(path.join(box.root, 'runtime/loops/cq/failed', file), 'utf8'));
  assert.equal(stored.idleContinuationCount, 0);
  assert.equal(stored.continuationsSinceReview, 0);
  const { queueRequeue } = await import('../lib/core.mjs');
  await queueRequeue(box.root, 'cq', task.id, { reason: 'answered' });
  assert.equal((await box.run()).status, 'project_in_progress', 'the first run after the answer is not a false idle stop');
});

test('idle is measured, not claimed: in git a run that changes nothing is idle whatever files_changed says', async () => {
  const { execFileSync } = await import('node:child_process');
  // Claims a ledger it never writes, then "none": both are idle.
  for (const claim of [['PROJECT_LEDGER.md'], ['none']]) {
    const box = await setup(`() => ({ files_changed: [], project_completion: { status: 'in_progress' } })`);
    // The fake worker would create claimed files; claim them only in the checkpoint here.
    await writeFile(path.join(box.root, 'worker.mjs'), (await readFile(path.join(box.root, 'worker.mjs'), 'utf8')).replace("files_changed: [], verification", `files_changed: ${JSON.stringify(claim)}, verification`));
    const git = (...args) => execFileSync('git', args, { cwd: box.root, stdio: 'ignore' });
    git('init', '-q'); git('-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    await writeFile(path.join(box.root, '.gitignore'), 'tick\nplan.json\n');
    await enqueueTask(box.root, { queue: 'cq', title: 'project', task: PROJECT });
    const statuses = [];
    for (let i = 0; i < 3; i += 1) statuses.push((await box.run()).status);
    assert.deepEqual(statuses, ['project_in_progress', 'project_in_progress', 'ready_for_human_review'], JSON.stringify(claim));
  }
  // Without git, a claimed file that does not exist is not a change either.
  const box = await setup(`() => ({ project_completion: { status: 'in_progress' } })`);
  await writeFile(path.join(box.root, 'worker.mjs'), (await readFile(path.join(box.root, 'worker.mjs'), 'utf8')).replace("files_changed: [], verification", "files_changed: ['none'], verification"));
  await enqueueTask(box.root, { queue: 'cq', title: 'project', task: PROJECT });
  const statuses = [];
  for (let i = 0; i < 3; i += 1) statuses.push((await box.run()).status);
  assert.deepEqual(statuses, ['project_in_progress', 'project_in_progress', 'ready_for_human_review']);
});

test('a task stopped while waiting on an authorization raises its gate', async () => {
  const { notifyHumanInputRequests } = await import('../lib/core.mjs');
  const gate = { action: 'deploy to production', required_authority: 'owner approval', authorization_state: 'missing', needed_when: 'now' };
  const box = await setup(`() => ({ project_completion: { status: 'in_progress', remaining: ['deploy'] }, deferred_gates: [${JSON.stringify(gate)}] })`);
  const { task } = await enqueueTask(box.root, { queue: 'cq', title: 'project', task: PROJECT, sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main' });
  for (let i = 0; i < 3; i += 1) await box.run();
  assert.deepEqual(await box.where(task.id), ['failed']);
  const sent = await notifyHumanInputRequests(box.root, { queue: 'cq', notifyCommand: process.platform === 'win32' ? 'exit 0' : '/bin/true' });
  assert.equal(sent.results[0]?.outcome, 'sent', JSON.stringify(sent.results));
});

test('a later checkpoint recording the authorization settles the same gate on an older milestone', () => {
  const plan = { rubric: [], automation: [] };
  const gate = { action: 'Deploy to production', required_authority: 'owner', authorization_state: 'missing', needed_when: 'now' };
  const review = (n, o) => ({ status: 'accepted', taskId: 't1', checkpointRisks: [], deferredGates: [], settledGateActions: [], verification: ['npm test'], checkpointId: 'cp' + n, milestoneId: 'cp' + n, sequence: n, checkpointCreatedAt: `2026-01-0${n}T00:00:00Z`, ...o });
  const judge = (reviews) => buildFinalJudgement({ task_id: 't1', task_scope: 'project', requires_human_gate: false }, plan,
    { checkpoints: reviews.map((r) => ({ id: r.checkpointId })) }, { count: reviews.length }, { reviews }, { dispatchStatus: 'completed' });
  const open = review(1, { deferredGates: [gate], projectCompletion: { status: 'in_progress' } });
  assert.equal(judge([open, review(2, { projectCompletion: { status: 'accepted' }, settledGateActions: ['deploy to production'] })]).outcome, 'ready_to_apply');
  // Silence is not an authorization.
  assert.equal(judge([open, review(2, { projectCompletion: { status: 'accepted' } })]).outcome, 'project_in_progress');
});

test('a checkpoint asking for a human review stops the task for review instead of finishing or continuing', async () => {
  for (const action of ['human review', 'Awaiting human acceptance', '等待人工验收']) {
    const box = await setup(`() => ({ risks: ['layout untested on mobile'], next_action: ${JSON.stringify(action)} })`);
    await enqueueTask(box.root, { queue: 'cq', title: 'inspect', task: 'Inspect a local file, then verify.' });
    assert.equal((await box.run()).status, 'ready_for_human_review', action);
  }
});
