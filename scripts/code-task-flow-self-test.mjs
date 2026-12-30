// Code tasks from request to landed change, and the views that say what is left
// to do: code-task-run, autoflow --all-actionable, code-task-status and
// code-task-dashboard. Each test follows real worktrees and real patches.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  codeTaskAutoflowBatch, codeTaskDashboard, codeTaskFinish, codeTaskRun, codeTaskStatus, enqueueTask, runQueueOnce
} from '../lib/core.mjs';

const present = (file) => access(file).then(() => true, () => false);
const roots = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));

// The worker writes the file its task names and records a checkpoint for it.
const worker = `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const { LOOP_TASK_FILE, LOOP_DEV_PLAN_FILE, LOOP_CHECKPOINTS_DIR } = process.env;
const file = JSON.parse(readFileSync(LOOP_TASK_FILE, 'utf8')).body.match(/notes-\\w+\\.txt/)[0];
appendFileSync(file, 'line\\n');
const schema = JSON.parse(readFileSync(LOOP_DEV_PLAN_FILE, 'utf8')).checkpoint_schema;
writeFileSync(path.join(LOOP_CHECKPOINTS_DIR, schema.checkpoint_id + '.json'), JSON.stringify({
  ...schema, created_at: new Date().toISOString(), status: 'ready_for_acceptance', summary: 'Wrote ' + file,
  files_changed: [file], verification: [{ command: 'test -s ' + file, outcome: 'passed', exitCode: 0 }],
  blockers: [], deferred_gates: [], risks: [], next_action: 'complete'
}));
`;
async function repository({ verifyCommands = [] } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'code-flow-'));
  roots.push(root);
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'loop@example.invalid');
  git('config', 'user.name', 'loop');
  await writeFile(path.join(root, 'worker.mjs'), worker);
  await writeFile(path.join(root, '.gitignore'), 'runtime/\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  const config = {
    queue: 'cq', dispatcher: `node '${path.join(root, 'worker.mjs')}'`, checkpointPollMs: 0, progressHeartbeatMs: 0,
    worktree: { enabled: true, baseDir: 'runtime/loops/cq/worktrees', verifyCommands, keepOnSuccess: true }
  };
  const work = async (name) => {
    const { task } = await enqueueTask(root, { queue: 'cq', title: `Note ${name}`, task: `Write notes-${name}.txt` });
    assert.equal((await runQueueOnce(root, config)).status, 'completed');
    return task.id;
  };
  const status = async (taskId) => (await codeTaskStatus(root, 'cq', { config, taskId })).tasks[0];
  return { root, git, config, work, status };
}
const stepsOf = (result) => result.steps.map((step) => [step.name, step.ok]);

test('code-task-run lands the change in the checkout and leaves git history alone', async () => {
  const { root, git, config, status } = await repository({ verifyCommands: ['test -s notes-one.txt'] });
  const head = git('rev-parse', 'HEAD');
  const result = await codeTaskRun(root, 'cq', { config, title: 'Note one', task: 'Write notes-one.txt', confirmApply: true, confirmCleanup: true });
  assert.deepEqual(result.errors, []);
  assert.equal(result.status, 'completed');
  assert.deepEqual(stepsOf(result), [['enqueue', true], ['run-queue', true], ['autoflow', true], ['finish', true], ['final-verification', true]]);
  assert.equal(await readFile(path.join(root, 'notes-one.txt'), 'utf8'), 'line\n');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('status', '--short').trim(), '?? notes-one.txt', 'applied, neither staged nor committed');
  assert.equal(git('worktree', 'list').trim().split('\n').length, 1, 'the task worktree is gone');
  const ledger = await status(result.taskId);
  assert.equal(ledger.overallStatus, 'landed');
  assert.equal(ledger.taskState, 'done');
  assert.deepEqual([ledger.finish.patchApplied, ledger.finish.worktreeCleaned, ledger.nextActions], [true, true, []]);
});

test('code-task-run refuses without both confirmations, before queueing anything', async () => {
  const { root, config } = await repository();
  const task = { config, title: 'Note one', task: 'Write notes-one.txt' };
  await assert.rejects(codeTaskRun(root, 'cq', { ...task, confirmCleanup: true }), /requires --confirm-apply/);
  await assert.rejects(codeTaskRun(root, 'cq', { ...task, confirmApply: true }), /requires --confirm-cleanup/);
  assert.equal(await present(path.join(root, 'runtime')), false);
});

test('code-task-run stops at the first failed stage and applies nothing', async () => {
  const failing = await repository({ verifyCommands: ['exit 3'] });
  const stopped = await codeTaskRun(failing.root, 'cq', { config: failing.config, title: 'Note one', task: 'Write notes-one.txt', confirmApply: true, confirmCleanup: true });
  assert.equal(stopped.status, 'needs_attention');
  assert.deepEqual(stepsOf(stopped), [['enqueue', true], ['run-queue', false]]);
  assert.equal(stopped.errors[0].step, 'run-queue');
  assert.equal(await present(path.join(failing.root, 'notes-one.txt')), false);

  // A runner that cannot start is reported the same way, with its reason.
  const { root, config } = await repository();
  const broken = await codeTaskRun(root, 'cq', { config: { ...config, dispatcher: undefined }, title: 'Note one', task: 'Write notes-one.txt', confirmApply: true, confirmCleanup: true });
  assert.deepEqual(broken.errors, [{ step: 'run-queue', message: 'run-queue requires --dispatcher.' }]);
  assert.equal(broken.safety.appliedPatch, false);
});

test('code-task-run reports a check that passes in the worktree but fails in the checkout', async () => {
  const { root, config } = await repository({ verifyCommands: ['git rev-parse --show-toplevel | grep -q worktrees'] });
  const result = await codeTaskRun(root, 'cq', { config, title: 'Note one', task: 'Write notes-one.txt', confirmApply: true, confirmCleanup: true });
  assert.equal(result.status, 'needs_attention');
  assert.deepEqual(stepsOf(result).slice(-2), [['finish', true], ['final-verification', false]]);
  assert.equal(result.safety.appliedPatch, true, 'the change did land; the report says so');
});

test('each stage of a code task names the next command, and following it lands the task', async () => {
  const { root, config, work, status } = await repository();
  const id = await work('one');
  let ledger = await status(id);
  assert.equal(ledger.overallStatus, 'needs_patch_export');
  assert.deepEqual([ledger.worktree.exists, ledger.patch.exists], [true, false]);
  assert.equal(ledger.nextActions[0], `loop-engineering code-worktree-export --queue cq --task-id ${id}`);

  const review = await codeTaskAutoflowBatch(root, 'cq', { config });
  assert.deepEqual([review.until, review.ok, review.candidateTasks], ['review', true, 1]);
  ledger = await status(id);
  assert.equal(ledger.overallStatus, 'needs_cleanup');
  assert.deepEqual([ledger.patch.verifyOk, ledger.review.exists, ledger.closeout.exists], [true, true, false]);
  assert.ok(ledger.nextActions.includes(`loop-engineering code-task-closeout --queue cq --task-id ${id}`));

  await codeTaskAutoflowBatch(root, 'cq', { config, until: 'closeout' });
  ledger = await status(id);
  assert.equal(ledger.overallStatus, 'ready_to_finish');
  assert.deepEqual(ledger.nextActions, [`loop-engineering code-task-finish --queue cq --task-id ${id} --confirm-apply --confirm-cleanup`]);

  assert.equal((await codeTaskFinish(root, 'cq', { config, taskId: id, confirmApply: true, confirmCleanup: true })).status, 'finished');
  assert.equal((await status(id)).overallStatus, 'landed');
  const nothing = await codeTaskAutoflowBatch(root, 'cq', { config, until: 'closeout' });
  assert.equal(nothing.candidateTasks, 0);
  assert.deepEqual(nothing.skipped.map((task) => task.overallStatus), ['landed']);
});

test('the batch goes on after a task it cannot prepare, and refuses shared output paths', async () => {
  const { root, config, work } = await repository();
  const blocked = await work('one');
  const fine = await work('two');
  // The first task's patch manifest cannot be written: a directory has its name.
  await mkdir(path.join(root, 'runtime/loops/cq/patches', `${blocked}.patch.json`, 'x'), { recursive: true });
  const batch = await codeTaskAutoflowBatch(root, 'cq', { config, force: true });
  assert.equal(batch.status, 'needs_attention');
  const byTask = Object.fromEntries(batch.results.map((result) => [result.taskId, result]));
  assert.equal(byTask[fine].ok, true);
  assert.equal(byTask[blocked].ok, false);
  assert.deepEqual([byTask[blocked].errors[0].step, /EISDIR|directory/.test(byTask[blocked].errors[0].message)], ['export', true]);
  assert.equal(await present(path.join(root, 'runtime/loops/cq/patches', `${fine}.patch`)), true);
  await assert.rejects(codeTaskAutoflowBatch(root, 'cq', { config, patch: 'all.patch' }), /does not support custom output paths/);
});

test('the dashboard puts every task in one bucket and only looks', async () => {
  const { root, git, config, work } = await repository();
  const landed = await work('one');
  await codeTaskAutoflowBatch(root, 'cq', { config, until: 'closeout' });
  await codeTaskFinish(root, 'cq', { config, taskId: landed, confirmApply: true, confirmCleanup: true });
  const ready = await work('two');
  await codeTaskAutoflowBatch(root, 'cq', { config, until: 'closeout' });
  const rejected = await work('three');
  await codeTaskAutoflowBatch(root, 'cq', { config, until: 'closeout' });
  await writeFile(path.join(root, 'notes-three.txt'), 'already here\n');
  const fresh = await work('four');

  const before = git('status', '--short', '--ignored') + git('worktree', 'list');
  const board = await codeTaskDashboard(root, 'cq', { config });
  assert.equal(git('status', '--short', '--ignored') + git('worktree', 'list'), before);
  const buckets = Object.fromEntries(Object.entries(board.buckets).filter(([, tasks]) => tasks.length).map(([name, tasks]) => [name, tasks.map((task) => task.taskId)]));
  assert.deepEqual(buckets, { landed: [landed], readyToFinish: [ready], blocked: [rejected], needsPatchExport: [fresh] });
  assert.deepEqual(board.priority.map((task) => task.taskId), [rejected, fresh, ready], 'blocked work first, landed work not listed');
  assert.deepEqual(board.taskSummary.counts, { landed: 1, ready_to_finish: 1, blocked_patch_rejected: 1, needs_patch_export: 1 });
  assert.equal(board.actionCounts.finish, 1);
  assert.equal(board.actionCounts.patchExport, 1);
  assert.equal(board.queueSummary.done, 4);
  assert.ok(board.recommendedCommands.includes('loop-engineering code-task-autoflow --queue cq --all-actionable'));
});

test('status still answers when the cleanup plan cannot be made', async () => {
  const { root, config, work } = await repository();
  const id = await work('one');
  const outside = { ...config, worktree: { ...config.worktree, baseDir: '../elsewhere' } };
  const result = await codeTaskStatus(root, 'cq', { config: outside, taskId: id });
  assert.match(result.cleanupPlanError, /\S/);
  assert.equal(result.tasks[0].worktree.exists, true, 'looked up from the run record');
  await rm(path.join(root, result.tasks[0].worktree.path), { recursive: true });
  assert.equal((await codeTaskStatus(root, 'cq', { config: outside, taskId: id })).tasks[0].worktree.exists, false);
});
