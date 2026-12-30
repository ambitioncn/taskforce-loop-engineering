#!/usr/bin/env node
// Finishing a task: a worker with nothing left to do must not be sent back
// to re-run its tests forever. The dev plan tells it how to finish, terminal
// next actions written as free text settle the task, and a project whose
// runs stop changing files is handed to a human review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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
  const run = async (extra = {}) => runQueueOnce(root, { ...options, ...extra });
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

for (const edit of [false, true]) test('refresh preserves a stop for authorization, edit=' + edit, async t => {
  const { refreshTaskAcceptance } = await import('../lib/core.mjs');
  const gate = { action:'deploy to production', required_authority:'owner approval', authorization_state:'missing', needed_when:'now' };
  const box = await setup(`() => ({ deferred_gates: [${JSON.stringify(gate)}], project_completion: { status:'accepted', summary:'done' }, next_action:'complete' })`);
  t.after(() => rm(box.root, { recursive:true, force:true }));
  const { task } = await enqueueTask(box.root, { queue:'cq', title:'project', task:PROJECT });
  const dir = path.join(box.root, 'runtime/loops/cq/tasks', task.id);
  const statuses = [];
  for (let i = 0; i < 3; i++) statuses.push((await box.run()).status);
  assert.equal(statuses.at(-1), 'needs_human_input');
  if (edit) {
    const file = path.join(dir, 'checkpoints/cp3.json');
    await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file)), summary:'fixed typo' }));
  }
  const after = await refreshTaskAcceptance(box.root, { queue:'cq', taskId:task.id });
  assert.equal(after.status, 'needs_human_input');
  assert.deepEqual(await box.where(task.id), ['failed']);
  const judge = JSON.parse(await readFile(path.join(dir, 'final_judgement.json')));
  assert.equal(judge.outcome, 'blocked');
  assert.ok(judge.coverage.deferred_gates > 0);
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

test('missing delivery claims require revision; no claims still use the idle budget', async () => {
  const { execFileSync } = await import('node:child_process');
  // Claims a ledger it never writes, then "none": both are invalid. No claims is idle.
  for (const claim of [['PROJECT_LEDGER.md'], ['none'], []]) {
    const box = await setup(`() => ({ project_completion: { status: 'in_progress' } })`);
    // The fake worker would create claimed files; claim them only in the checkpoint here.
    await writeFile(path.join(box.root, 'worker.mjs'), (await readFile(path.join(box.root, 'worker.mjs'), 'utf8')).replace("files_changed: [], verification", `files_changed: ${JSON.stringify(claim)}, verification`));
    const git = (...args) => execFileSync('git', args, { cwd: box.root, stdio: 'ignore' });
    git('init', '-q'); git('-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
    await writeFile(path.join(box.root, '.gitignore'), 'tick\nplan.json\n');
    await enqueueTask(box.root, { queue: 'cq', title: 'project', task: PROJECT });
    if (claim.length) assert.equal((await box.run()).status, 'needs_revision');
    else {
      const statuses = [];
      for (let i = 0; i < 3; i += 1) statuses.push((await box.run()).status);
      assert.deepEqual(statuses, ['project_in_progress', 'project_in_progress', 'ready_for_human_review']);
    }
  }
  // Without git, a claimed file that does not exist is not a change either.
  const box = await setup(`() => ({ project_completion: { status: 'in_progress' } })`);
  await writeFile(path.join(box.root, 'worker.mjs'), (await readFile(path.join(box.root, 'worker.mjs'), 'utf8')).replace("files_changed: [], verification", "files_changed: ['none'], verification"));
  await enqueueTask(box.root, { queue: 'cq', title: 'project', task: PROJECT });
  assert.equal((await box.run()).status, 'needs_revision');
});

test('a task stopped while waiting on an authorization raises its gate', async () => {
  const { notifyHumanInputRequests } = await import('../lib/core.mjs');
  const gate = { action: 'deploy to production', required_authority: 'owner approval', authorization_state: 'missing', needed_when: 'now' };
  const box = await setup(`() => ({ project_completion: { status: 'in_progress', remaining: ['deploy'] }, deferred_gates: [${JSON.stringify(gate)}] })`);
  const { task } = await enqueueTask(box.root, { queue: 'cq', title: 'project', task: PROJECT, sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main' });
  for (let i = 0; i < 3; i += 1) await box.run();
  assert.deepEqual(await box.where(task.id), ['failed']);
  const sent = await notifyHumanInputRequests(box.root, { queue: 'cq', notifyCommand: 'true' });
  assert.equal(sent.results[0]?.outcome, 'sent', JSON.stringify(sent.results));
});

test('a later checkpoint recording the authorization settles the same gate on an older milestone', () => {
  const plan = { rubric: [], automation: [] };
  const gate = { action: 'Deploy to production', required_authority: 'owner', authorization_state: 'missing', needed_when: 'now' };
  const review = (n, o) => ({ status: 'accepted', taskId: 't1', checkpointRisks: [], deferredGates: [], settledGateActions: [], verification: ['npm test'], checkpointId: 'cp' + n, milestoneId: 'cp' + n, sequence: n, checkpointCreatedAt: `2026-01-0${n}T00:00:00Z`, ...o });
  const judge = (reviews) => buildFinalJudgement({ task_id: 't1', task_scope: 'project', requires_human_gate: false }, plan,
    { checkpoints: reviews.map((r) => ({ id: r.checkpointId })) }, { count: reviews.length }, { reviews }, { dispatchStatus: 'completed' });
  const open = review(1, { deferredGates: [gate], projectCompletion: { status: 'in_progress' } });
  assert.equal(judge([open, review(2, { projectCompletion: { status: 'accepted' }, settledGateActions: ['deploy to production'] })]).outcome, 'project_in_progress');
  // Silence is not an authorization.
  assert.equal(judge([open, review(2, { projectCompletion: { status: 'accepted' } })]).outcome, 'project_in_progress');
  // An authorization for another authority does not settle it.
  assert.equal(judge([open, review(2, { projectCompletion: { status: 'accepted' }, settledGateActions: ['deploy to production\u0000finance sign-off'] })]).outcome, 'project_in_progress');
  assert.equal(judge([open, review(2, { projectCompletion: { status: 'accepted' }, settledGateActions: ['deploy to production\u0000owner'] })]).outcome, 'ready_to_apply');
});

for (const [ref, expected] of [
  ['owner/receipt-1', 'ready_for_human_review'],
  ['finance/receipt-1', 'project_in_progress'],
  ['receipt-1', 'project_in_progress']
]) test('omitted authority across milestones with ' + ref, async t => {
  const request = { action: 'deploy', required_authority: 'owner approval', authorization_state: 'missing', needed_when: 'now' };
  const receipt = { action: 'deploy', authorization_state: 'authorized', authority_ref: ref };
  const box = await setup(`tick => ({
    project_completion: { status: tick ? 'accepted' : 'in_progress', summary: 'project' },
    deferred_gates: [tick ? ${JSON.stringify(receipt)} : ${JSON.stringify(request)}]
  })`);
  t.after(() => rm(box.root, { recursive: true, force: true }));
  await enqueueTask(box.root, { queue: 'cq', title: 'project', task: PROJECT });
  assert.equal((await box.run()).status, 'project_in_progress');
  assert.equal((await box.run()).status, expected);
});

test('a checkpoint asking for a human review stops the task for review instead of finishing or continuing', async () => {
  for (const action of ['human review', 'Awaiting human acceptance', '等待人工验收', 'Await human review of the PR', 'Human review required', 'Ready for human review: all milestones done', 'awaiting review', 'Waiting for human approval to deploy', '请人工验收登录功能', '需要人工审核后上线', '等待负责人确认部署']) {
    const box = await setup(`() => ({ risks: ['layout untested on mobile'], next_action: ${JSON.stringify(action)} })`);
    await enqueueTask(box.root, { queue: 'cq', title: 'inspect', task: 'Inspect a local file, then verify.' });
    assert.equal((await box.run()).status, 'ready_for_human_review', action);
  }
});

test('registered work outside the workspace counts by content rather than a claimed mtime', async () => {
  const { execFileSync } = await import('node:child_process');
  const elsewhere = await mkdtemp(path.join(tmpdir(), 'loop-elsewhere-'));
  const box = await setup(`(tick) => ({ files_changed: [${JSON.stringify(elsewhere)} + '/part' + tick + '.js'], project_completion: { status: 'in_progress' } })`);
  const git = (...args) => execFileSync('git', args, { cwd: box.root, stdio: 'ignore' });
  git('init', '-q'); git('-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'init');
  await writeFile(path.join(box.root, '.gitignore'), 'tick\nplan.json\n');
  await enqueueTask(box.root, { queue: 'cq', title: 'project', task: PROJECT });
  // Without registration the runner has no before-image for this claim.
  assert.equal((await box.run()).status, 'needs_revision');
  await enqueueTask(box.root, { queue: 'cq', title: 'registered project', task: PROJECT });
  // With the other repository registered, its content decides.
  const registered = [];
  for (let i = 0; i < 2; i += 1) registered.push((await box.run({ progress: { paths: [elsewhere] } })).status);
  assert.deepEqual(registered, ['project_in_progress', 'project_in_progress']);
});

test('a stopped runner leaves the task for the next run: no failure, no retry, no surviving worker', { skip: process.platform === 'win32' }, async () => {
  const { spawn } = await import('node:child_process');
  const root = await mkdtemp(path.join(tmpdir(), 'loop-stop-'));
  const pids = path.join(root, 'pids');
  const slow = path.join(root, 'slow.mjs');
  await writeFile(slow, `import { appendFileSync } from 'node:fs'; appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n'); setTimeout(() => {}, 60000);`);
  await enqueueTask(root, { queue: 'q', title: 'inspect', task: 'Inspect a local file, then verify.' });
  await writeFile(path.join(root, 'cfg.json'), JSON.stringify({ queue: 'q', dispatcher: `node '${slow}'`, retry: { maxAttempts: 3 } }));
  const cli = spawn(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), '../bin/loop-engineering.mjs'), 'run-queue', '--root', root, '--config', 'cfg.json', '--json'], { cwd: root, stdio: 'ignore' });
  const exited = new Promise((resolve) => cli.on('exit', (code, signal) => resolve({ code, signal })));
  for (let i = 0; i < 200 && !(await readFile(pids, 'utf8').catch(() => '')).trim(); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  cli.kill('SIGTERM');
  assert.deepEqual(await exited, { code: null, signal: 'SIGTERM' }, 'ends the way SIGTERM would');
  const workers = (await readFile(pids, 'utf8')).trim().split('\n').map(Number);
  assert.equal(workers.length, 1, 'no retry started');
  const gone = (pid) => { try { process.kill(pid, 0); return false; } catch { return true; } };
  for (let i = 0; i < 100 && !workers.every(gone); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(workers.every(gone), 'no worker survives');
  assert.equal((await readdir(path.join(root, 'runtime/loops/q/active'))).length, 1, 'the task stays active');
  assert.deepEqual(await readdir(path.join(root, 'runtime/loops/q/failed')).catch(() => []), []);
  // The next run recovers it as an orphan and runs it again.
  const worker = path.join(root, 'done.mjs');
  await writeFile(worker, 'process.exit(0)');
  const next = await runQueueOnce(root, { queue: 'q', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  assert.equal(next.processed, true);
  assert.ok(next.orphanRecovered?.length === 1 || next.run, JSON.stringify(next.status));
});

test('a next action that merely mentions reviews or approvals is not a review request', async () => {
  for (const action of ['implement the user review form and star ratings', 'add the manual approval workflow for refunds', 'write tests for the owner approval API', '实现评论的人工审核功能', '请继续实现验收脚本', 'fix the PR awaiting review comments, then build the export page']) {
    const box = await setup(`() => ({ files_changed: ['src/a.js'], risks: ['not finished'], next_action: ${JSON.stringify(action)} })`);
    await enqueueTask(box.root, { queue: 'cq', title: 'inspect', task: 'Inspect a local file, then verify.' });
    assert.equal((await box.run()).status, 'project_in_progress', action);
  }
});

test('a command with its own stop handler (dashboard-serve) still exits cleanly on SIGTERM', { skip: process.platform === 'win32' }, async () => {
  const { spawn } = await import('node:child_process');
  const root = await mkdtemp(path.join(tmpdir(), 'loop-dash-'));
  const cli = spawn(process.execPath, [path.join(path.dirname(new URL(import.meta.url).pathname), '../bin/loop-engineering.mjs'), 'dashboard-serve', '--root', root, '--port', '0'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise((resolve) => { cli.stdout.once('data', resolve); setTimeout(resolve, 3000); });
  const exited = new Promise((resolve) => cli.on('exit', (code, signal) => resolve({ code, signal })));
  cli.kill('SIGTERM');
  assert.deepEqual(await exited, { code: 0, signal: null });
});

test('ticks that come before the due time do not push it further out', async () => {
  const { queueSchedulerTick } = await import('../lib/core.mjs');
  const root = await mkdtemp(path.join(tmpdir(), 'loop-due-'));
  const worker = path.join(root, 'w.mjs'); await writeFile(worker, 'process.exit(1)');
  const options = { queue: 'q', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 };
  const start = Date.parse('2026-12-07T00:00:00Z');
  // The backoff after a failure holds new work; an idle deadline does not
  // (see the next test).
  await enqueueTask(root, { queue: 'q', title: 'fails', task: 'Inspect a local file.' });
  const first = await queueSchedulerTick(root, { ...options, nowMs: start });
  const due = Date.parse(first.nextRunAt ?? first.state?.nextRunAt);
  assert.ok(due > start, JSON.stringify(first).slice(0, 300));
  await enqueueTask(root, { queue: 'q', title: 'inspect', task: 'Inspect a local file, then verify.' });
  // Early ticks, more often than the interval.
  for (let at = start + 1000; at < due; at += Math.max(1000, Math.floor((due - start) / 4))) {
    const early = await queueSchedulerTick(root, { ...options, nowMs: at });
    assert.equal(early.executed, false);
    assert.equal(Date.parse(early.nextRunAt ?? early.state?.nextRunAt), due, 'the due time stays put');
  }
  const reached = await queueSchedulerTick(root, { ...options, nowMs: due });
  assert.equal(reached.executed, true, 'the queued task runs at the due time');
});

test('work queued during an idle backoff runs on the next tick, once the queue is not paused', async () => {
  const { queuePause, queueResume, queueSchedulerTick } = await import('../lib/core.mjs');
  const root = await mkdtemp(path.join(tmpdir(), 'loop-idle-'));
  const worker = path.join(root, 'w.mjs'); await writeFile(worker, 'process.exit(1)');
  const options = { queue: 'q', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 };
  const start = Date.parse('2026-12-07T00:00:00Z');
  const tick = (offset) => queueSchedulerTick(root, { ...options, nowMs: start + offset });
  assert.equal((await tick(0)).status, 'empty');
  assert.equal((await tick(1000)).executed, false, 'an empty queue keeps its idle backoff');
  await enqueueTask(root, { queue: 'q', title: 'inspect', task: 'Inspect a local file.' });
  await queuePause(root, 'q', { reason: 'test' });
  assert.equal((await tick(2000)).executed, false, 'a paused queue is not woken');
  await queueResume(root, 'q');
  assert.equal((await tick(3000)).executed, true);
  await enqueueTask(root, { queue: 'q', title: 'second', task: 'Inspect a local file.' });
  assert.equal((await tick(4000)).executed, false, 'the backoff after a failure still holds');
});

test('a "LOOP <gate> <answer>" reply answers the question instead of starting a new task', async () => {
  const { notifyHumanInputRequests, routeLoopMessage } = await import('../lib/core.mjs');
  const box = await setup(`(tick) => tick === 0 ? ({ status: 'needs_human_input', blockers: ['Which database should the export use?'] }) : ({ next_action: 'complete' })`);
  const { task } = await enqueueTask(box.root, { queue: 'cq', title: 'inspect', task: 'Inspect a local file, then verify.', sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' });
  await box.run();
  const [gate] = (await notifyHumanInputRequests(box.root, { queue: 'cq', notifyCommand: 'true' })).results;
  assert.equal(gate.outcome, 'sent');
  const route = (message, target = 'chat:1') => routeLoopMessage(box.root, { queue: 'cq', route: true, confirmExecute: true, supersedeActive: true, message, sourceChannel: 'feishu', sourceTarget: target, sourceAccount: 'main' });
  // From another conversation: refused, nothing changes.
  assert.equal((await route(`LOOP ${gate.gateId} postgres`, 'chat:2')).action, 'gate_reply_refused');
  // Feishu rich text escapes the hyphens every gate id contains. Only the id
  // is decoded, only for Feishu; the answer reaches the task as it was sent.
  const escaped = gate.gateId.replace(/[._-]/g, '\\$&');
  assert.match(escaped, /\\_/);
  assert.equal((await route('LOOP fake\\-task\\_id\\.v:cp1 hello')).action, 'gate_not_found');
  assert.equal((await route('LOOP fake\\!task:cp1 hello')).action, 'handle_directly');
  assert.equal((await routeLoopMessage(box.root, { queue: 'cq', route: true, message: `LOOP ${escaped} postgres`, sourceChannel: 'slack', sourceTarget: 'chat:1', sourceAccount: 'main' })).action, 'handle_directly');
  assert.equal((await route(`LOOP ${escaped} postgres`, 'chat:2')).action, 'gate_reply_refused');
  const answered = await route(`LOOP ${escaped} postgres\\-main`);
  assert.equal(answered.action, 'gate_answered', JSON.stringify(answered));
  assert.deepEqual(await box.where(task.id), ['inbox'], 'the task resumes; no new task was created');
  assert.match(await readFile(path.join(box.root, 'runtime/loops/cq/human-input/gates', `${gate.gateId.replace(':', '.')}.json`), 'utf8'), /postgres\\\\-main/);
  assert.equal((await route('LOOP nope:cp9 hello')).action, 'gate_not_found');
});
