// code-task-finish verification is exact: the checkout must end up as the
// clean 3-way merge of its own version and the agent's change, worked out
// (and refused on conflict) before anything is applied; "already applied" is
// only accepted from this task's own finish record; --timeout-ms is
// honoured; sparse checkouts work; scratch indexes leave nothing in the
// repository's gitdir; and code-worktree-cleanup refuses a submodule change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  codePatchApply, codeReviewBundle, codeTaskCloseout, codeTaskFinish, codeWorktreeCleanup, codeWorktreeExport,
  enqueueTask, initCodeQueueConfig, loadQueueConfig, mergeQueueOptions, runQueueOnce
} from '../lib/core.mjs';

const present = (file) => access(file).then(() => true, () => false);
const QUEUE = 'cq';
const W = (body) => `import { writeFile, readFile, rm, mkdir, appendFile } from 'node:fs/promises';\nimport { execFileSync } from 'node:child_process';\n${body}`;
const BLOCK = (mode) => `function handler() {\n  setup();\n  check();\n  mode = '${mode}';\n  run();\n  teardown();\n  done();\n}\n`;
const CFG = (first, second) => `// handlers\n\n${BLOCK(first)}\n${BLOCK(second)}\nexport {};\n`;
const modes = (text) => [...text.matchAll(/mode = '(\w+)'/g)].map((m) => m[1]).join(',');
const AGENT_SAFE = W(`const t = await readFile('cfg.js', 'utf8'); await writeFile('cfg.js', t.replace("mode = 'fast'", "mode = 'safe'"));`);

async function runWorkerTask(t, { gitConfig = [], init = async () => {}, beforeRun = async () => {} } = {}, workerSource) {
  const root = await mkdtemp(path.join(tmpdir(), 'codeverify-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1e9 });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  for (const [key, value] of gitConfig) git('config', key, value);
  await writeFile(path.join(root, '.gitignore'), 'runtime/\nconfigs/\nworker.mjs\n');
  await writeFile(path.join(root, 'a.txt'), 'a\n');
  await init(root, git);
  git('add', '-A');
  git('commit', '-qm', 'init');
  await beforeRun(root, git);
  await initCodeQueueConfig(root, QUEUE);
  const configFile = path.join(root, 'configs/loops/queues', `${QUEUE}.json`);
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  config.worktree = { ...config.worktree, verifyCommands: [] };
  delete config.preflightConfig;
  await writeFile(configFile, JSON.stringify(config));
  const options = mergeQueueOptions(await loadQueueConfig(root, path.relative(root, configFile)), { queue: QUEUE });
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, workerSource);
  await enqueueTask(root, { queue: QUEUE, title: 'Change', task: 'Change things.' });
  const run = await runQueueOnce(root, { ...options, dispatcher: `"${process.execPath}" "${worker}"`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  return { root, git, options, taskId: run.run.taskId, worktree: path.resolve(root, run.run.worktree.path) };
}

async function exportAndReview({ root, taskId }, { closeout = true } = {}) {
  const exported = await codeWorktreeExport(root, QUEUE, { taskId });
  await codeReviewBundle(root, QUEUE, { taskId });
  if (closeout) await codeTaskCloseout(root, QUEUE, { taskId });
  return exported;
}

const finishTask = ({ root, options, taskId }, extra = {}) => codeTaskFinish(root, QUEUE, { taskId, config: options, confirmApply: true, confirmCleanup: true, allowUnaccepted: true /* the fake worker writes no checkpoint */, ...extra });
const stepNames = (finish) => finish.steps.map((step) => `${step.name}:${step.status}`);

test('a conflicting checkout edit next to an identical block is not taken as "already applied"', async (t) => {
  const task = await runWorkerTask(t, { init: (root) => writeFile(path.join(root, 'cfg.js'), CFG('fast', 'safe')) }, AGENT_SAFE);
  // The checkout changed the agent's line to something else: the export no
  // longer applies, but it reverse-applies against the second block.
  await writeFile(path.join(task.root, 'cfg.js'), CFG('turbo', 'safe'));
  task.git('commit', '-qam', 'fast -> turbo');
  await exportAndReview(task);
  const finish = await finishTask(task);
  assert.equal(finish.status, 'needs_attention', JSON.stringify(stepNames(finish)));
  assert.equal(finish.safety.patchAlreadyApplied, false);
  assert.ok(finish.errors.some((e) => /checkout_conflicts_with_export: .*cfg\.js/.test(e.message)), JSON.stringify(finish.errors));
  assert.equal(await present(task.worktree), true, 'the worktree holds the only copy of the change');
});

test('a hunk that would land on another identical block is refused before applying', async (t) => {
  const task = await runWorkerTask(t, { init: (root) => writeFile(path.join(root, 'cfg.js'), CFG('fast', 'fast')) }, AGENT_SAFE);
  await writeFile(path.join(task.root, 'cfg.js'), CFG('turbo', 'fast'));
  task.git('commit', '-qam', 'first block fast -> turbo');
  await exportAndReview(task);
  const finish = await finishTask(task);
  assert.equal(finish.status, 'needs_attention');
  assert.equal(finish.safety.appliedPatch, false);
  assert.ok(finish.steps.some((s) => s.name === 'apply-check' && !s.ok), JSON.stringify(stepNames(finish)));
  assert.equal(modes(await readFile(path.join(task.root, 'cfg.js'), 'utf8')), 'turbo,fast', 'nothing may be applied');
  assert.equal(await present(task.worktree), true);
});

for (const variant of ['commit', 'allow-dirty']) {
  test(`a rerun after the change was applied by hand does not apply it a second time (${variant})`, async (t) => {
    const task = await runWorkerTask(t, { init: (root) => writeFile(path.join(root, 'cfg.js'), CFG('fast', 'fast')) }, AGENT_SAFE);
    const exported = await exportAndReview(task);
    assert.equal((await codePatchApply(task.root, { patch: exported.patchFile, confirmApply: true })).applied, true);
    if (variant === 'commit') task.git('commit', '-qam', 'operator commits the change');
    const finish = await finishTask(task, variant === 'allow-dirty' ? { allowDirty: true } : {});
    assert.equal(finish.status, 'needs_attention');
    assert.equal(finish.safety.appliedPatch, false);
    assert.ok(finish.errors.some((e) => /checkout_already_has_change/.test(e.message)), JSON.stringify(finish.errors));
    assert.equal(modes(await readFile(path.join(task.root, 'cfg.js'), 'utf8')), 'safe,fast');
    assert.equal(await present(task.worktree), true);
  });
}

test('a finish that stopped after applying is rerun from its own record, without a second apply', async (t) => {
  const task = await runWorkerTask(t, { init: (root) => writeFile(path.join(root, 'cfg.js'), CFG('fast', 'fast')) }, AGENT_SAFE);
  await exportAndReview(task);
  // A locked worktree makes `git worktree remove --force` fail after the apply.
  task.git('worktree', 'lock', task.worktree);
  const first = await finishTask(task);
  assert.equal(first.safety.appliedPatch, true);
  assert.equal(first.status, 'needs_attention');
  assert.equal(first.appliedExport?.expected?.[0]?.path, 'cfg.js');
  assert.equal(modes(await readFile(path.join(task.root, 'cfg.js'), 'utf8')), 'safe,fast');
  task.git('worktree', 'unlock', task.worktree);
  // The patch would apply again at an offset (to the second block); the
  // record proves it was applied, so the rerun only verifies and cleans up.
  const second = await finishTask(task);
  assert.equal(second.status, 'finished', JSON.stringify(second.errors));
  assert.equal(second.safety.patchAlreadyApplied, true);
  assert.equal(second.safety.appliedPatch, false);
  assert.equal(modes(await readFile(path.join(task.root, 'cfg.js'), 'utf8')), 'safe,fast');
  assert.equal(await present(task.worktree), false);
});

test('--timeout-ms bounds the export check, and a timeout is reported as one', { skip: process.platform === 'win32' }, async (t) => {
  const task = await runWorkerTask(t, {}, W(`await writeFile('new.txt', 'agent work\\n');`));
  await exportAndReview(task);
  // A git that needs 3 s to write a tree (standing in for a huge repository).
  const shim = await mkdtemp(path.join(tmpdir(), 'codeverify-shim-'));
  t.after(() => rm(shim, { recursive: true, force: true }));
  const realGit = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  await writeFile(path.join(shim, 'git'), `#!/bin/sh\ncase "$*" in *write-tree*) sleep 3;; esac\nexec "${realGit}" "$@"\n`);
  await chmod(path.join(shim, 'git'), 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${shim}${path.delimiter}${savedPath}`;
  let finish;
  try {
    finish = await finishTask(task, { timeoutMs: 1500 });
  } finally {
    process.env.PATH = savedPath;
  }
  assert.equal(finish.status, 'needs_attention');
  assert.ok(finish.errors.some((e) => /export_verification_timed_out: .*timed out after 1500 ms.*--timeout-ms/.test(e.message)), JSON.stringify(finish.errors));
  assert.equal(finish.safety.appliedPatch, false);
  assert.equal(await present(path.join(task.root, 'new.txt')), false, 'nothing may be applied');
});

test('a sparse checkout: a new file outside the cone lands', async (t) => {
  const task = await runWorkerTask(t, {
    init: async (root) => {
      await mkdir(path.join(root, 'pkg'), { recursive: true }); await mkdir(path.join(root, 'docs'), { recursive: true });
      await writeFile(path.join(root, 'pkg/x.js'), 'x\n'); await writeFile(path.join(root, 'docs/d.md'), 'd\n');
    },
    beforeRun: async (root, git) => git('sparse-checkout', 'set', 'pkg', 'runtime', 'configs')
  }, W(`await appendFile('pkg/x.js', 'y\\n'); await mkdir('docs', { recursive: true }); await writeFile('docs/new-guide.md', 'guide\\n');`));
  await exportAndReview(task);
  const finish = await finishTask(task);
  assert.equal(finish.status, 'finished', JSON.stringify(finish.errors));
  assert.equal(await readFile(path.join(task.root, 'pkg/x.js'), 'utf8'), 'x\ny\n');
  assert.equal(await present(task.worktree), false);
});

test('code-worktree-cleanup refuses a worktree with an uncommitted submodule pointer change', async (t) => {
  const sub = await mkdtemp(path.join(tmpdir(), 'codeverify-sub-'));
  t.after(() => rm(sub, { recursive: true, force: true }));
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  g(sub, 'init', '-q'); g(sub, 'config', 'user.email', 'x@x.invalid'); g(sub, 'config', 'user.name', 'x');
  await writeFile(path.join(sub, 's.txt'), 's1\n'); g(sub, 'add', '-A'); g(sub, 'commit', '-qm', 's1');
  await writeFile(path.join(sub, 's.txt'), 's2\n'); g(sub, 'commit', '-qam', 's2');
  const s2 = g(sub, 'rev-parse', 'HEAD').trim();
  const task = await runWorkerTask(t, { init: async (root, git) => { git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub'); git('-C', 'sub', 'checkout', '-q', 'HEAD~1'); git('add', 'sub'); } },
    W(`execFileSync('git', ['update-index', '--cacheinfo', '160000,${s2},sub']);`));
  await exportAndReview(task);
  const cleanup = await codeWorktreeCleanup(task.root, QUEUE, { config: task.options, confirmCleanup: true });
  assert.equal(cleanup.removedWorktrees.length, 0);
  assert.deepEqual(cleanup.skipped.map((s) => s.reason), ['submodule_change_unsupported']);
  assert.equal(await present(task.worktree), true);
});

test('the export check writes nothing into the gitdir of a split-index worktree', async (t) => {
  const task = await runWorkerTask(t, { gitConfig: [['core.splitIndex', 'true']] }, W(`await writeFile('a.txt', 'changed\\n'); await writeFile('new.txt', 'n\\n');`));
  await exportAndReview(task, { closeout: false });
  const gitdir = execFileSync('git', ['rev-parse', '--absolute-git-dir'], { cwd: task.worktree, encoding: 'utf8' }).trim();
  const before = (await readdir(gitdir)).sort();
  const finish = await finishTask(task);
  assert.ok(finish.steps.some((s) => s.name === 'export-check' && s.ok), JSON.stringify(stepNames(finish)));
  assert.deepEqual((await readdir(gitdir)).sort(), before);
});

test('guard: --allow-dirty merges the agent change with an uncommitted local edit of the same file and keeps both', async (t) => {
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
  const task = await runWorkerTask(t, { init: (root) => writeFile(path.join(root, 'b.txt'), lines) },
    W(`const t = await readFile('b.txt', 'utf8'); await writeFile('b.txt', t.replace('line 25\\n', 'line 25 AGENT\\n'));`));
  await writeFile(path.join(task.root, 'b.txt'), lines.replace('line 2\n', 'line 2 LOCAL\n'));
  await exportAndReview(task);
  const finish = await finishTask(task, { allowDirty: true });
  assert.equal(finish.status, 'finished', JSON.stringify(finish.errors));
  assert.equal(await readFile(path.join(task.root, 'b.txt'), 'utf8'), lines.replace('line 2\n', 'line 2 LOCAL\n').replace('line 25\n', 'line 25 AGENT\n'));
  assert.equal(await present(task.worktree), false);
});
