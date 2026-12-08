// code-task-finish must land every kind of worktree change and then remove
// the worktree, even when the checkout moved since the worktree's base or
// git config changes diff output; its safety net must check what the patch
// produces (not whole-file equality with the worktree), refuse what it
// cannot land before applying anything, and let a stopped finish be rerun.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  codePatchApply, codePatchVerify, codeReviewBundle, codeTaskCloseout, codeTaskFinish, codeWorktreeExport,
  enqueueTask, initCodeQueueConfig, loadQueueConfig, mergeQueueOptions, runQueueOnce
} from '../lib/core.mjs';

const present = (file) => access(file).then(() => true, () => false);
const QUEUE = 'cq';
const LINES = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
const W = (body) => `import { writeFile, readFile, rm, mkdir } from 'node:fs/promises';\nimport { execFileSync } from 'node:child_process';\n${body}`;

// A repository (optional git config and extra committed files from `init`)
// with a code queue whose single task runs `workerSource` in a worktree.
async function runWorkerTask(t, { gitConfig = [], init = async () => {} } = {}, workerSource) {
  const root = await mkdtemp(path.join(tmpdir(), 'codefinish-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1e9 });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  for (const [key, value] of gitConfig) git('config', key, value);
  await writeFile(path.join(root, '.gitignore'), 'runtime/\nconfigs/\nworker.mjs\n');
  await writeFile(path.join(root, 'a.txt'), LINES);
  await init(root, git);
  git('add', '-A');
  git('commit', '-qm', 'init');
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
  if (closeout) await codeTaskCloseout(root, QUEUE, { taskId }).catch(() => {});
  return exported;
}

const finishTask = ({ root, options, taskId }, extra = {}) => codeTaskFinish(root, QUEUE, { taskId, config: options, confirmApply: true, confirmCleanup: true, allowUnaccepted: true /* the fake worker writes no checkpoint */, ...extra });

async function assertLanded(task, finish, expected) {
  assert.equal(finish.status, 'finished', JSON.stringify(finish.errors));
  assert.equal(await present(task.worktree), false, 'the worktree is removed');
  for (const [name, bytes] of Object.entries(expected)) {
    const now = await readFile(path.join(task.root, name)).catch(() => null);
    if (bytes === null) assert.equal(now, null, `${name} must be gone`);
    else assert.ok(now?.equals(Buffer.from(bytes)), `${name} in the checkout: ${JSON.stringify(now?.toString())}`);
  }
}

test('finish refuses a task the final judge did not accept, unless asked to land it anyway', async (t) => {
  const task = await runWorkerTask(t, {}, W(`await writeFile('new.txt', 'n\\n');`));
  await exportAndReview(task);
  const refused = await finishTask(task, { allowUnaccepted: false });
  assert.notEqual(refused.status, 'finished');
  assert.match(JSON.stringify(refused.errors), /not completed; nothing was applied/);
  assert.equal(await readFile(path.join(task.root, 'new.txt')).catch(() => null), null, 'nothing landed');
  await assertLanded(task, await finishTask(task, { force: true }), { 'new.txt': 'n\n' });
});

test('a requeued task that already landed starts from the checkout, not its landed branch', async (t) => {
  const task = await runWorkerTask(t, {}, W(`await writeFile('first.txt', 'f\\n'); execFileSync('git', ['add', 'first.txt']); execFileSync('git', ['-c', 'user.name=w', '-c', 'user.email=w@example.invalid', 'commit', '-qm', 'first']);`));
  await exportAndReview(task);
  await assertLanded(task, await finishTask(task), { 'first.txt': 'f\n' });
  task.git('add', '-A'); task.git('commit', '-qm', 'landed');
  const { queueRequeue } = await import('../lib/core.mjs');
  await queueRequeue(task.root, QUEUE, task.taskId);
  await writeFile(path.join(task.root, 'worker.mjs'), W(`await writeFile('second.txt', 's\\n');`));
  const again = await runQueueOnce(task.root, { ...task.options, dispatcher: `"${process.execPath}" "${path.join(task.root, 'worker.mjs')}"`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  const exported = await codeWorktreeExport(task.root, QUEUE, { taskId: task.taskId, force: true });
  const patch = await readFile(path.join(task.root, exported.patchFile), 'utf8');
  assert.match(patch, /second\.txt/);
  assert.doesNotMatch(patch, /first\.txt/, 'the landed change is not exported again');
  await codeReviewBundle(task.root, QUEUE, { taskId: task.taskId, force: true });
  await codeTaskCloseout(task.root, QUEUE, { taskId: task.taskId, force: true }).catch(() => {});
  const finish = await finishTask({ ...task, worktree: path.resolve(task.root, again.run.worktree.path) });
  await assertLanded({ ...task, worktree: path.resolve(task.root, again.run.worktree.path) }, finish, { 'second.txt': 's\n', 'first.txt': 'f\n' });
});

test('finish lands a change after another commit touched the same file in the checkout', async (t) => {
  const task = await runWorkerTask(t, {}, W(`const t = await readFile('a.txt', 'utf8'); await writeFile('a.txt', t.replace('line 25\\n', 'line 25 AGENT\\n'));`));
  await writeFile(path.join(task.root, 'a.txt'), LINES.replace('line 2\n', 'line 2 MAIN\n'));
  task.git('commit', '-qam', 'main moved');
  await exportAndReview(task);
  const finish = await finishTask(task);
  await assertLanded(task, finish, { 'a.txt': LINES.replace('line 2\n', 'line 2 MAIN\n').replace('line 25\n', 'line 25 AGENT\n') });
});

for (const [name, gitConfig] of [['diff.mnemonicPrefix', [['diff.mnemonicPrefix', 'true']]], ['diff.noprefix', [['diff.noprefix', 'true']]],
  ['diff.relative, color.diff=always and diff.submodule=log', [['diff.relative', 'true'], ['color.diff', 'always'], ['color.ui', 'always'], ['diff.submodule', 'log']]]]) {
  test(`export and finish work with ${name} set${name.startsWith('diff.relative') ? ' (guard: already pinned before)' : ''}`, async (t) => {
    const task = await runWorkerTask(t, { gitConfig }, W(`const t = await readFile('a.txt', 'utf8'); await writeFile('a.txt', t.replace('line 5\\n', 'line 5 AGENT\\n')); await writeFile('new.txt', 'n\\n');`));
    const exported = await exportAndReview(task);
    assert.equal(exported.complete, true);
    const finish = await finishTask(task);
    await assertLanded(task, finish, { 'a.txt': LINES.replace('line 5\n', 'line 5 AGENT\n'), 'new.txt': 'n\n' });
  });
}

test('a new file converted by core.autocrlf lands and the worktree is removed', async (t) => {
  const task = await runWorkerTask(t, { gitConfig: [['core.autocrlf', 'true']] }, W(`await writeFile('new.txt', 'n1\\nn2\\n');`));
  await exportAndReview(task);
  const finish = await finishTask(task);
  await assertLanded(task, finish, { 'new.txt': 'n1\r\nn2\r\n' });
});

test('a new LF file under an eol=crlf attribute lands and the worktree is removed', async (t) => {
  const task = await runWorkerTask(t, { init: (root) => writeFile(path.join(root, '.gitattributes'), '*.txt text eol=crlf\n') }, W(`await writeFile('new.txt', 'n1\\nn2\\n');`));
  await exportAndReview(task);
  const finish = await finishTask(task);
  await assertLanded(task, finish, { 'new.txt': 'n1\r\nn2\r\n' });
});

test('a directory replaced by a file lands', async (t) => {
  const task = await runWorkerTask(t, { init: async (root) => { await mkdir(path.join(root, 'dd')); await writeFile(path.join(root, 'dd/f.txt'), 'f\n'); } },
    W(`await rm('dd', { recursive: true }); await writeFile('dd', 'now a file\\n');`));
  await exportAndReview(task);
  const finish = await finishTask(task);
  await assertLanded(task, finish, { dd: 'now a file\n' });
});

test('a file replaced by a directory lands', async (t) => {
  const task = await runWorkerTask(t, { init: (root) => writeFile(path.join(root, 'ff'), 'f\n') },
    W(`await rm('ff'); await mkdir('ff'); await writeFile('ff/g.txt', 'g\\n');`));
  await exportAndReview(task);
  const finish = await finishTask(task);
  await assertLanded(task, finish, { 'ff/g.txt': 'g\n' });
});

test('a tracked name containing " b/" is exported and lands', async (t) => {
  const task = await runWorkerTask(t, { init: async (root) => { await mkdir(path.join(root, 'dir b/x b'), { recursive: true }); await writeFile(path.join(root, 'dir b/x b/y.txt'), 'orig\n'); } },
    W(`await writeFile('dir b/x b/y.txt', 'changed\\n');`));
  const exported = await exportAndReview(task);
  const verified = await codePatchVerify(task.root, { patch: exported.patchFile });
  assert.deepEqual(verified.diffFiles, [{ oldPath: 'dir b/x b/y.txt', newPath: 'dir b/x b/y.txt' }]);
  const finish = await finishTask(task);
  await assertLanded(task, finish, { 'dir b/x b/y.txt': 'changed\n' });
});

test('a submodule pointer bump is refused before anything is applied', async (t) => {
  const sub = await mkdtemp(path.join(tmpdir(), 'codefinish-sub-'));
  t.after(() => rm(sub, { recursive: true, force: true }));
  const g = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  g(sub, 'init', '-q'); g(sub, 'config', 'user.email', 'x@x.invalid'); g(sub, 'config', 'user.name', 'x');
  await writeFile(path.join(sub, 's.txt'), 's1\n'); g(sub, 'add', '-A'); g(sub, 'commit', '-qm', 's1');
  await writeFile(path.join(sub, 's.txt'), 's2\n'); g(sub, 'commit', '-qam', 's2');
  const s2 = g(sub, 'rev-parse', 'HEAD').trim();
  const task = await runWorkerTask(t, { init: async (root, git) => { git('-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', sub, 'sub'); git('-C', 'sub', 'checkout', '-q', 'HEAD~1'); git('add', 'sub'); } },
    W(`execFileSync('git', ['update-index', '--cacheinfo', '160000,${s2},sub']); execFileSync('git', ['commit', '-qm', 'bump sub']); await writeFile('other.txt', 'other\\n');`));
  await exportAndReview(task);
  const finish = await finishTask(task);
  assert.equal(finish.status, 'needs_attention');
  assert.ok(finish.errors.some((e) => /submodule_change_unsupported: sub /.test(e.message)), JSON.stringify(finish.errors));
  assert.equal(finish.safety.appliedPatch, false);
  assert.equal(await present(path.join(task.root, 'other.txt')), false, 'nothing may be applied');
  assert.equal(await present(task.worktree), true);
});

test('the safety net refuses, before applying, an export that lost a file', async (t) => {
  const task = await runWorkerTask(t, {}, W(`await writeFile('keep-a.txt', 'A\\n'); await writeFile('keep-b.txt', 'B\\n');`));
  const exported = await exportAndReview(task);
  // An export bug: the patch lost keep-b.txt, yet its manifest vouches for it.
  const file = path.join(task.root, exported.patchFile);
  const raw = await readFile(file, 'utf8');
  const tampered = Buffer.from(raw.slice(0, raw.indexOf('diff --git a/keep-b.txt')) + raw.slice(raw.indexOf('\n# Untracked files from worktree')));
  await writeFile(file, tampered);
  const manifest = JSON.parse(await readFile(`${file}.json`, 'utf8'));
  manifest.patchBytes = tampered.length;
  manifest.patchSha256 = createHash('sha256').update(tampered).digest('hex');
  await writeFile(`${file}.json`, JSON.stringify(manifest));
  const finish = await finishTask(task);
  assert.equal(finish.status, 'needs_attention');
  assert.ok(finish.errors.some((e) => /export_does_not_match_worktree: .*keep-b\.txt/.test(e.message)), JSON.stringify(finish.errors));
  assert.equal(await present(path.join(task.root, 'keep-a.txt')), false, 'nothing may be applied');
  assert.equal(await present(path.join(task.worktree, 'keep-b.txt')), true, 'the worktree is kept');
});

test('finish can be rerun after it stopped at a gate, without --force', async (t) => {
  const task = await runWorkerTask(t, {}, W(`await writeFile('new.txt', 'agent work\\n');`));
  await exportAndReview(task, { closeout: false });
  const first = await finishTask(task);
  assert.equal(first.status, 'needs_attention');
  assert.ok(first.errors.some((e) => /Closeout artifact is incomplete/.test(e.message)));
  await codeTaskCloseout(task.root, QUEUE, { taskId: task.taskId });
  const second = await finishTask(task);
  await assertLanded(task, second, { 'new.txt': 'agent work\n' });
  assert.equal(JSON.parse(await readFile(path.join(task.root, second.jsonFile), 'utf8')).status, 'finished');
  // A finished record is not replaced without --force, and nothing runs first.
  await assert.rejects(finishTask(task), /Finish artifact already exists: .*already finished/);
});

// Since round 6 only a finish record of this task proves an earlier apply
// (scripts/codeverify-self-test.mjs covers the rerun); a patch someone
// applied by hand is reported, not taken as applied from the content alone.
test('finish refuses, without applying, when the change is already in the checkout but no finish applied it', async (t) => {
  const task = await runWorkerTask(t, {}, W(`const t = await readFile('a.txt', 'utf8'); await writeFile('a.txt', t.replace('line 9\\n', 'line 9 AGENT\\n')); await writeFile('new.txt', 'n\\n');`));
  const exported = await exportAndReview(task);
  const applied = await codePatchApply(task.root, { patch: exported.patchFile, confirmApply: true });
  assert.equal(applied.applied, true);
  const finish = await finishTask(task);
  assert.equal(finish.status, 'needs_attention');
  assert.ok(finish.errors.some((e) => /checkout_already_has_change: .*git worktree remove --force/.test(e.message)), JSON.stringify(finish.errors));
  assert.equal(finish.safety.patchAlreadyApplied, false);
  assert.equal(finish.safety.appliedPatch, false);
  assert.equal(await readFile(path.join(task.root, 'a.txt'), 'utf8'), LINES.replace('line 9\n', 'line 9 AGENT\n'));
  assert.equal(await present(task.worktree), true);
});
