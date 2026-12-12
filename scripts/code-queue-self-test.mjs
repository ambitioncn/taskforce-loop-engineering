#!/usr/bin/env node
// Code-queue worktree regressions: cleanup racing a running task, work the
// agent committed inside its worktree, applying a patch from a subdirectory
// root, and code-* commands inferring the queue config from --queue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  codePatchApply,
  codePatchApplyPlan,
  codeWorktreeCleanup,
  codeWorktreeCleanupPlan,
  codeWorktreeExport,
  codeWorktreeList,
  enqueueTask,
  initCodeQueueConfig,
  loadQueueConfig,
  mergeQueueOptions,
  runQueueOnce
} from '../lib/core.mjs';

const cli = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
const present = (file) => access(file).then(() => true, () => false);

async function gitRepo(prefix) {
  const root = await mkdtemp(path.join(tmpdir(), `code-queue-${prefix}-`));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'loop@example.invalid');
  git('config', 'user.name', 'loop');
  await writeFile(path.join(root, 'a.txt'), 'one\n');
  await writeFile(path.join(root, '.gitignore'), 'runtime/\nconfigs/\nwt/\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  return { root, git };
}

async function codeQueue(root, queue, worktree = {}) {
  await initCodeQueueConfig(root, queue);
  const configFile = path.join(root, 'configs/loops/queues', `${queue}.json`);
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  config.worktree = { ...config.worktree, verifyCommands: [], ...worktree };
  delete config.preflightConfig;
  await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`);
  return mergeQueueOptions(await loadQueueConfig(root, path.relative(root, configFile)), { queue });
}

async function runTask(root, options, dispatcher) {
  await enqueueTask(root, { queue: options.queue, title: 'Change', task: 'Change a.txt.' });
  return runQueueOnce(root, { ...options, dispatcher, checkpointPollMs: 0, progressHeartbeatMs: 0 });
}

// Waits until the file exists and has content: a writer creates the file
// before it writes, so an empty read can be seen in between.
async function waitFor(file, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await readFile(file, 'utf8').catch(() => ''))) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('cleanup --include-orphans never removes the worktree of a task that is still running', async () => {
  const { root } = await gitRepo('race');
  const options = await codeQueue(root, 'cq');
  const started = path.join(root, 'started');
  const go = path.join(root, 'go');
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { access, appendFile, writeFile } from 'node:fs/promises';
await writeFile(${JSON.stringify(started)}, process.cwd());
while (!(await access(${JSON.stringify(go)}).then(() => true, () => false))) await new Promise((r) => setTimeout(r, 50));
await appendFile('a.txt', 'two\\n');
`);
  const running = runTask(root, options, `"${process.execPath}" "${worker}"`);
  await waitFor(started);
  const worktreeDir = await readFile(started, 'utf8');
  let cleanup;
  let survived;
  try {
    cleanup = await codeWorktreeCleanup(root, 'cq', { config: options, confirmCleanup: true, includeOrphans: true });
    survived = await present(worktreeDir);
  } finally {
    await writeFile(go, '');
  }
  const result = await running;
  assert.deepEqual(cleanup.removedOrphans, [], 'the running task worktree is not an orphan to remove');
  assert.equal(survived, true, 'the agent working directory survives cleanup');
  assert.equal(result.run.worktree.setup.exitCode, 0);
  assert.equal(await readFile(path.join(worktreeDir, 'a.txt'), 'utf8'), 'one\ntwo\n');
  assert.equal(cleanup.skipped.some((item) => item.reason === 'queue_locked'), true);

  // With no runner, cleanup takes and releases the lock itself.
  const idle = await codeWorktreeCleanup(root, 'cq', { config: options, confirmCleanup: true, includeOrphans: true });
  assert.deepEqual(idle.removedOrphans, []);
  assert.equal(await present(path.join(root, 'runtime/loops/cq/queue.lock')), false, 'cleanup releases the queue lock');
});

test('work the agent committed inside its worktree counts as pending change', async () => {
  const { root } = await gitRepo('commit');
  const options = await codeQueue(root, 'cq');
  const result = await runTask(root, options, 'echo two >> a.txt && git commit -qam agent && echo new > b.txt');
  assert.equal(result.run.worktree.setup.exitCode, 0);
  const listed = await codeWorktreeList(root, 'cq');
  assert.equal(listed.worktrees[0].worktree.dirty, true, 'a worktree with commits beyond base is not clean');

  const plan = await codeWorktreeCleanupPlan(root, 'cq', { config: options });
  assert.equal(plan.worktrees[0].recommendation, 'export_before_cleanup');
  const cleanup = await codeWorktreeCleanup(root, 'cq', { config: options, confirmCleanup: true });
  assert.deepEqual(cleanup.removedWorktrees, [], 'committed work is not cleaned up unexported');

  const exported = await codeWorktreeExport(root, 'cq', { taskId: listed.worktrees[0].taskId });
  const patch = await readFile(path.join(root, exported.patchFile), 'utf8');
  assert.match(patch, /^diff --git a\/a\.txt b\/a\.txt$/m, 'the committed edit is exported');
  assert.match(patch, /^diff --git a\/b\.txt b\/b\.txt$/m);
  const applied = await codePatchApply(root, { patch: exported.patchFile, confirmApply: true });
  assert.equal(applied.status, 'applied');
  assert.equal(await readFile(path.join(root, 'a.txt'), 'utf8'), 'one\ntwo\n');
});

test('a commit made in a clean worktree after its run blocks cleanup', async () => {
  const { root } = await gitRepo('late-commit');
  const options = await codeQueue(root, 'cq');
  const result = await runTask(root, options, 'true');
  assert.equal(result.run.worktree.setup.exitCode, 0);
  const worktreeDir = path.join(root, result.run.worktree.path);
  execFileSync('git', ['commit', '-q', '--allow-empty', '-m', 'empty'], { cwd: worktreeDir });
  await writeFile(path.join(worktreeDir, 'a.txt'), 'late\n');
  execFileSync('git', ['commit', '-qam', 'late'], { cwd: worktreeDir });
  const cleanup = await codeWorktreeCleanup(root, 'cq', { config: options, confirmCleanup: true });
  assert.deepEqual(cleanup.removedWorktrees, []);
  assert.equal(await present(worktreeDir), true, 'the worktree with a late commit is kept');
});

test('a patch applied from a subdirectory root changes every patched path or fails', async () => {
  const { root, git } = await gitRepo('subdir');
  await mkdir(path.join(root, 'sub'));
  await writeFile(path.join(root, 'sub/b.txt'), 'one\n');
  git('add', '-A');
  git('commit', '-qm', 'sub');
  await writeFile(path.join(root, 'a.txt'), 'one\ntwo\n');
  await writeFile(path.join(root, 'sub/b.txt'), 'one\ntwo\n');
  const patch = git('diff', '--binary');
  git('checkout', '--', '.');
  const sub = path.join(root, 'sub');
  await writeFile(path.join(sub, 'change.patch'), patch);

  await writeFile(path.join(root, 'a.txt'), 'dirty\n');
  const dirtyPlan = await codePatchApplyPlan(sub, { patch: 'change.patch' });
  assert.equal(dirtyPlan.dirtyAffected, true, 'a dirty patched path outside the subdirectory is detected');
  assert.equal(dirtyPlan.canApply, false);
  git('checkout', '--', '.');

  const applied = await codePatchApply(sub, { patch: 'change.patch', confirmApply: true });
  const top = await readFile(path.join(root, 'a.txt'), 'utf8');
  const nested = await readFile(path.join(root, 'sub/b.txt'), 'utf8');
  if (applied.applied) {
    assert.equal(top, 'one\ntwo\n', 'a path outside the subdirectory is not silently skipped');
    assert.equal(nested, 'one\ntwo\n');
  } else {
    assert.equal(top, 'one\n');
    assert.equal(nested, 'one\n');
  }
});

test('code-* commands infer the queue config from --queue', async () => {
  const { root } = await gitRepo('infer');
  await codeQueue(root, 'cq', { baseDir: 'wt/cq' });
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'stray', path.join(root, 'wt/cq/stray'), 'HEAD'], { cwd: root });
  const run = (...args) => {
    const result = spawnSync(process.execPath, [cli, ...args, '--root', root, '--json'], { cwd: root, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const plan = run('code-worktree-cleanup-plan', '--queue', 'cq');
  assert.deepEqual(plan.orphanWorktrees.map((item) => item.path), ['wt/cq/stray']);
  const dashboard = run('code-task-dashboard', '--queue', 'cq');
  assert.equal(dashboard.cleanupSummary.orphanWorktrees, 1);
  const cleanup = run('code-worktree-cleanup', '--queue', 'cq', '--confirm-cleanup', '--include-orphans');
  assert.deepEqual(cleanup.removedOrphans.map((item) => item.path), ['wt/cq/stray']);
  assert.equal(await present(path.join(root, 'wt/cq/stray')), false);
});
