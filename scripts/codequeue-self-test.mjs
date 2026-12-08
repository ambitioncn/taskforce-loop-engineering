#!/usr/bin/env node
// Code queue follow-up regressions: code-task-finish and code-worktree-cleanup
// refuse a patch export that no longer matches its manifest, keep the
// worktrees of queued and waiting tasks, and keep the queue lock's lease
// renewed (and stop removing once the lock is lost) while they run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  codeTaskAutoflow,
  codeTaskFinish,
  codeWorktreeCleanup,
  enqueueTask,
  initCodeQueueConfig,
  loadQueueConfig,
  mergeQueueOptions,
  runQueueOnce
} from '../lib/core.mjs';

const present = (file) => access(file).then(() => true, () => false);
const readJsonFile = async (file) => JSON.parse(await readFile(file, 'utf8'));
const writeJsonFile = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);

async function gitRepo() {
  const root = await mkdtemp(path.join(tmpdir(), 'codequeue-'));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'loop@example.invalid');
  git('config', 'user.name', 'loop');
  await writeFile(path.join(root, 'a.txt'), 'one\n');
  await writeFile(path.join(root, '.gitignore'), 'runtime/\nconfigs/\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  return root;
}

// Finished code tasks whose worktrees hold uncommitted work (an edit to a.txt
// and a new untracked file), each with patch, review bundle and closeout
// exported, so code-task-finish and code-worktree-cleanup would remove them.
async function finishedCodeTasks(count = 1) {
  const root = await gitRepo();
  await initCodeQueueConfig(root, 'cq');
  const configFile = path.join(root, 'configs/loops/queues/cq.json');
  const config = await readJsonFile(configFile);
  config.worktree = { ...config.worktree, verifyCommands: [] };
  delete config.preflightConfig;
  await writeJsonFile(configFile, config);
  const options = mergeQueueOptions(await loadQueueConfig(root, path.relative(root, configFile)), { queue: 'cq' });
  const tasks = [];
  for (let i = 0; i < count; i++) {
    const { task } = await enqueueTask(root, { queue: 'cq', title: `Change ${i}`, task: 'Change files.' });
    const result = await runQueueOnce(root, { ...options, dispatcher: `echo two >> a.txt && echo new${i} > b${i}.txt`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
    assert.equal(result.run.worktree.setup.exitCode, 0);
    const flow = await codeTaskAutoflow(root, 'cq', { taskId: task.id, until: 'closeout' });
    assert.deepEqual(flow.errors, [], JSON.stringify(flow.errors));
    const taskFile = (await Promise.all(['done', 'failed', 'waiting'].map(async (dir) => {
      const file = path.join(root, 'runtime/loops/cq', dir, `${task.id}.json`);
      return (await present(file)) ? file : null;
    }))).find(Boolean);
    assert.ok(taskFile, 'the run left its task file in a finished state');
    const worktree = path.join(root, result.run.worktree.path);
    assert.ok(await present(path.join(worktree, `b${i}.txt`)), 'the worktree holds the untracked file');
    tasks.push({ task, taskFile, worktree, patchFile: path.join(root, flow.patchExport.patchFile) });
  }
  return { root, options, tasks };
}

// Cut the untracked new file out of an exported patch: the tracked hunk still
// applies, so only the manifest can tell the patch is incomplete.
async function truncatePatch(patchFile) {
  const content = await readFile(patchFile, 'utf8');
  const cut = content.indexOf('diff --git a/b0.txt');
  assert.ok(cut > 0, 'the export contains the untracked file');
  await writeFile(patchFile, content.slice(0, cut));
}

test('code-task-finish refuses a truncated patch export and keeps the worktree', async () => {
  const { root, options, tasks: [{ task, worktree, patchFile }] } = await finishedCodeTasks();
  await truncatePatch(patchFile);
  const finish = await codeTaskFinish(root, 'cq', { config: options, taskId: task.id, confirmApply: true, confirmCleanup: true, allowUnaccepted: true /* the fake worker writes no checkpoint */ });
  assert.equal(finish.ok, false);
  assert.equal(finish.patchApply, null, 'nothing was applied');
  assert.equal(await readFile(path.join(root, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(await present(path.join(worktree, 'b0.txt')), true, 'the uncommitted work survives');
  const error = finish.errors.find((entry) => entry.step === 'patch-integrity');
  assert.ok(error, JSON.stringify(finish.errors));
  assert.match(error.message, /code-worktree-export .*--force/, 'the error names the next action');
});

test('code-worktree-cleanup refuses a dirty worktree whose patch export was truncated', async () => {
  const { root, options, tasks: [{ worktree, patchFile }] } = await finishedCodeTasks();
  // A manifest from before patchSha256 existed is checked by the patch body.
  const manifest = await readJsonFile(`${patchFile}.json`);
  delete manifest.patchSha256;
  delete manifest.patchBytes;
  await writeJsonFile(`${patchFile}.json`, manifest);
  await truncatePatch(patchFile);
  const cleanup = await codeWorktreeCleanup(root, 'cq', { config: options, confirmCleanup: true });
  assert.deepEqual(cleanup.removedWorktrees, []);
  assert.equal(cleanup.skipped[0]?.reason, 'patch_file_changed_since_export');
  assert.equal(await present(path.join(worktree, 'b0.txt')), true, 'the uncommitted work survives');
});

test('an intact legacy patch export still finishes', async () => {
  const { root, options, tasks: [{ task, worktree, patchFile }] } = await finishedCodeTasks();
  const manifest = await readJsonFile(`${patchFile}.json`);
  delete manifest.patchSha256;
  await writeJsonFile(`${patchFile}.json`, manifest);
  const finish = await codeTaskFinish(root, 'cq', { config: options, taskId: task.id, confirmApply: true, confirmCleanup: true, allowUnaccepted: true /* the fake worker writes no checkpoint */ });
  assert.deepEqual(finish.errors, []);
  assert.equal(await readFile(path.join(root, 'b0.txt'), 'utf8'), 'new0\n');
  assert.equal(await present(worktree), false);
});

for (const subdir of ['waiting', 'inbox']) {
  test(`code-worktree-cleanup keeps the worktree of a task in ${subdir}/ while it holds the lock itself`, async () => {
    const { root, options, tasks: [{ task, taskFile, worktree }] } = await finishedCodeTasks();
    await writeFile(path.join(root, 'runtime/loops/cq', subdir, `${task.id}.json`), await readFile(taskFile));
    await rm(taskFile);
    const cleanup = await codeWorktreeCleanup(root, 'cq', { config: options, confirmCleanup: true });
    assert.deepEqual(cleanup.removedWorktrees, []);
    assert.equal(cleanup.skipped[0]?.reason, 'task_in_progress');
    assert.equal(await present(path.join(worktree, 'b0.txt')), true, 'the uncommitted work survives');
    assert.equal(await present(path.join(root, 'runtime/loops/cq/queue.lock')), false, 'no lock is left behind');
  });
}

test('code-task-finish refuses a task waiting for human input before applying', async () => {
  const { root, options, tasks: [{ task, taskFile, worktree }] } = await finishedCodeTasks();
  await writeFile(path.join(root, 'runtime/loops/cq/waiting', `${task.id}.json`), await readFile(taskFile));
  await rm(taskFile);
  const finish = await codeTaskFinish(root, 'cq', { config: options, taskId: task.id, confirmApply: true, confirmCleanup: true, allowUnaccepted: true /* the fake worker writes no checkpoint */ });
  assert.equal(finish.ok, false);
  assert.equal(finish.gates.cleanupGate.reason, 'task_in_progress');
  assert.equal(finish.patchApply, null);
  assert.equal(await present(path.join(worktree, 'b0.txt')), true);
});

// A `git` shim that runs a shell snippet before matching git commands (by
// default `git worktree remove`), so a test can act in the middle of a
// cleanup or finish.
async function withGitShim(t, snippet, fn, when = '[ "$1" = worktree ] && [ "$2" = remove ]') {
  const bin = await mkdtemp(path.join(tmpdir(), 'codequeue-bin-'));
  const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(path.join(bin, 'git'), `#!/bin/sh\nif ${when}; then\n${snippet}\nfi\nexec ${realGit} "$@"\n`);
  await chmod(path.join(bin, 'git'), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${bin}${path.delimiter}${savedPath}`;
  try {
    // runCommand uses a login shell; skip where its profile hides the shim.
    const seen = execFileSync('/bin/sh', ['-lc', 'command -v git'], { encoding: 'utf8' }).trim();
    if (seen !== path.join(bin, 'git')) return t.skip('a login shell profile overrides PATH here');
    return await fn();
  } finally {
    process.env.PATH = savedPath;
  }
}

test('code-worktree-cleanup renews the queue lock lease while it works', async (t) => {
  const { root, options } = await finishedCodeTasks();
  const lockFile = path.join(root, 'runtime/loops/cq/queue.lock');
  const snapshot = path.join(root, 'lock-during-remove.json');
  await withGitShim(t, `sleep 1.5; cp '${lockFile}' '${snapshot}'; date +%s%3N > '${snapshot}.now'`, async () => {
    const cleanup = await codeWorktreeCleanup(root, 'cq', { config: options, confirmCleanup: true, lockLeaseMs: 600 });
    assert.equal(cleanup.removedWorktrees.length, 1, JSON.stringify(cleanup.skipped));
    const lock = await readJsonFile(snapshot);
    const now = Number((await readFile(`${snapshot}.now`, 'utf8')).trim());
    assert.ok(Date.parse(lock.expiresAt) > now, `lease still valid during removal (expires ${lock.expiresAt}, now ${new Date(now).toISOString()})`);
  });
});

test('code-worktree-cleanup stops removing once another runner took the queue lock', async (t) => {
  const { root, options, tasks } = await finishedCodeTasks(2);
  const lockFile = path.join(root, 'runtime/loops/cq/queue.lock');
  const foreign = { version: 1, queue: 'cq', pid: process.pid, token: 'other-runner', acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString() };
  const foreignFile = path.join(root, 'foreign-lock.json');
  await writeJsonFile(foreignFile, foreign);
  const marker = path.join(root, 'took-over');
  await mkdir(path.dirname(marker), { recursive: true });
  // During the first removal another runner takes the lock over.
  await withGitShim(t, `if [ ! -e '${marker}' ]; then touch '${marker}'; cp '${foreignFile}' '${lockFile}'; fi`, async () => {
    const cleanup = await codeWorktreeCleanup(root, 'cq', { config: options, confirmCleanup: true });
    assert.equal(cleanup.removedWorktrees.length, 1);
    assert.equal(cleanup.skipped.find((item) => item.worktree)?.reason, 'queue_lock_lost');
    assert.equal(cleanup.ok, false);
    const kept = tasks.filter((entry) => entry.worktree && execFileSync('/bin/sh', ['-c', `test -e '${entry.worktree}' && echo yes || echo no`], { encoding: 'utf8' }).trim() === 'yes');
    assert.equal(kept.length, 1, 'one worktree is kept');
    assert.deepEqual(await readJsonFile(lockFile), foreign, 'the other runner keeps its lock');
  });
});

test('code-task-finish re-checks the cleanup gate before removing the worktree', async (t) => {
  const { root, options, tasks: [{ task, worktree }] } = await finishedCodeTasks();
  // New work lands in the worktree while the patch is being applied.
  await withGitShim(t, `echo late > '${path.join(worktree, 'late.txt')}'`, async () => {
    const finish = await codeTaskFinish(root, 'cq', { config: options, taskId: task.id, confirmApply: true, confirmCleanup: true, allowUnaccepted: true /* the fake worker writes no checkpoint */ });
    assert.equal(finish.patchApply?.applied, true);
    assert.equal(finish.ok, false);
    assert.equal(finish.cleanup?.reason, 'dirty_worktree_changed_since_export');
    assert.equal(await readFile(path.join(worktree, 'late.txt'), 'utf8'), 'late\n', 'the late work survives');
  }, '[ "$1" = apply ] && [ "$2" = --binary ]');
});
