// Code queue patch exports must be byte-exact: no truncation of large
// exports, no lossy decoding of non-UTF-8 text, no trimming of trailing
// context lines, and code-task-finish must never remove a worktree whose
// changes did not all reach the checkout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  codePatchApplyPlan, codeReviewBundle, codeTaskCloseout, codeTaskFinish, codeWorktreeExport,
  enqueueTask, initCodeQueueConfig, loadQueueConfig, mergeQueueOptions, runQueueOnce
} from '../lib/core.mjs';

const present = (file) => access(file).then(() => true, () => false);
const QUEUE = 'cq';

// A repository with a code queue whose single task runs `workerSource` in a
// fresh worktree. Returns the paths needed to export and finish it.
async function runWorkerTask(t, files, workerSource) {
  const root = await mkdtemp(path.join(tmpdir(), 'codeexport-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1e9 });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  for (const [name, content] of Object.entries({ '.gitignore': 'runtime/\nconfigs/\n', ...files })) {
    await writeFile(path.join(root, name), content);
  }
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
  const worktree = path.resolve(root, run.run.worktree.path);
  return { root, options, taskId: run.run.taskId, worktree };
}

async function exportReviewFinish({ root, options, taskId }, beforeFinish = async () => {}) {
  const exported = await codeWorktreeExport(root, QUEUE, { taskId });
  await codeReviewBundle(root, QUEUE, { taskId });
  await codeTaskCloseout(root, QUEUE, { taskId }).catch(() => {});
  await beforeFinish(exported);
  const finish = await codeTaskFinish(root, QUEUE, { taskId, config: options, confirmApply: true, confirmCleanup: true, allowUnaccepted: true /* the fake worker writes no checkpoint */ });
  return { exported, finish };
}

// Every listed path must be in the checkout with the bytes the worker wrote.
async function assertTransferred(root, expected) {
  for (const [name, bytes] of Object.entries(expected)) {
    const now = await readFile(path.join(root, name)).catch(() => null);
    assert.ok(now, `${name} missing from the checkout`);
    assert.ok(now.equals(bytes), `${name} differs from what the worker wrote`);
  }
}

const LATIN1 = Buffer.from('caf\xe9 cr\xe8me br\xfbl\xe9e\n', 'latin1');
const GBK = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0xb2, 0xe2, 0xca, 0xd4, 0x0a]); // "中文测试\n" in GBK
const SHIFT_JIS = Buffer.from([0x93, 0xfa, 0x96, 0x7b, 0x8c, 0xea, 0x0a]); // "日本語\n" in Shift-JIS
const BINARY = Buffer.from([0, 1, 2, 3, 255, 254, 0, 10, 13, 0x80]);

test('a Latin-1 file is exported and applied byte for byte', async (t) => {
  const task = await runWorkerTask(t, { 'a.txt': 'one\n' }, `import { writeFile, appendFile } from 'node:fs/promises';
await appendFile('a.txt', 'two\\n');
await writeFile('notes-latin1.txt', Buffer.from(${JSON.stringify([...LATIN1])}));`);
  const { exported, finish } = await exportReviewFinish(task);
  const onDisk = await readFile(path.join(task.root, exported.patchFile));
  assert.equal(exported.patchBytes, onDisk.length);
  assert.equal(exported.patchSha256, createHash('sha256').update(onDisk).digest('hex'));
  assert.ok(onDisk.includes(LATIN1.subarray(0, 8)), 'the export holds the raw Latin-1 bytes');
  assert.equal(finish.status, 'finished', JSON.stringify(finish.errors));
  await assertTransferred(task.root, { 'notes-latin1.txt': LATIN1, 'a.txt': Buffer.from('one\ntwo\n') });
});

test('a GBK file (tracked edit) is exported and applied byte for byte', async (t) => {
  const task = await runWorkerTask(t, { 'gbk.txt': 'plain\n' }, `import { writeFile } from 'node:fs/promises';
await writeFile('gbk.txt', Buffer.from(${JSON.stringify([...GBK])}));`);
  const { finish } = await exportReviewFinish(task);
  assert.equal(finish.status, 'finished', JSON.stringify(finish.errors));
  await assertTransferred(task.root, { 'gbk.txt': GBK });
});

test('an export over 16MB with mixed encodings and binaries keeps every file', async (t) => {
  const big = Buffer.from(('x'.repeat(99) + '\n').repeat(180000)); // 18MB, past runCommand's 16M-char tail
  const task = await runWorkerTask(t, { 'a.txt': 'one\n', 'gone.txt': 'delete me\n' }, `import { writeFile, appendFile, unlink } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
await writeFile('aaa-first.txt', 'IMPORTANT FIRST FILE\\n');
await writeFile('bin.dat', Buffer.from(${JSON.stringify([...BINARY])}));
await writeFile('latin1.txt', Buffer.from(${JSON.stringify([...LATIN1])}));
await writeFile('gbk.txt', Buffer.from(${JSON.stringify([...GBK])}));
await writeFile('sjis.txt', Buffer.from(${JSON.stringify([...SHIFT_JIS])}));
await writeFile('mmm-big.txt', ('x'.repeat(99) + '\\n').repeat(180000));
await appendFile('a.txt', 'two\\n');
await unlink('gone.txt');
execFileSync('git', ['add', 'aaa-first.txt', 'mmm-big.txt', 'bin.dat']);
await writeFile('zzz-last.txt', 'last\\n');`);
  const { exported, finish } = await exportReviewFinish(task);
  assert.ok(exported.patchBytes > 16 * 1024 * 1024);
  assert.equal(finish.status, 'finished', JSON.stringify(finish.errors));
  await assertTransferred(task.root, {
    'aaa-first.txt': Buffer.from('IMPORTANT FIRST FILE\n'), 'bin.dat': BINARY, 'latin1.txt': LATIN1, 'gbk.txt': GBK,
    'sjis.txt': SHIFT_JIS, 'mmm-big.txt': big, 'a.txt': Buffer.from('one\ntwo\n'), 'zzz-last.txt': Buffer.from('last\n')
  });
  assert.equal(await present(path.join(task.root, 'gone.txt')), false);
  assert.equal(await present(task.worktree), false);
});

test('a patch whose last hunk ends in blank context lines applies', async (t) => {
  const task = await runWorkerTask(t, { 'a.txt': 'l1\nl2\nl3\n\n\n\nl7\n' }, `import { writeFile } from 'node:fs/promises';
await writeFile('a.txt', 'l1\\nl2\\nCHANGED\\n\\n\\n\\nl7\\n');
await writeFile('new.txt', 'untracked\\n');`);
  const exported = await codeWorktreeExport(task.root, QUEUE, { taskId: task.taskId });
  const plan = await codePatchApplyPlan(task.root, { patch: exported.patchFile });
  assert.equal(plan.status, 'ready', plan.applyCheck?.stderr);
  // The same with no untracked-files block after the patch.
  await unlink(path.join(task.worktree, 'new.txt'));
  const again = await codeWorktreeExport(task.root, QUEUE, { taskId: task.taskId, force: true });
  const planAgain = await codePatchApplyPlan(task.root, { patch: again.patchFile });
  assert.equal(planAgain.status, 'ready', planAgain.applyCheck?.stderr);
  await codeReviewBundle(task.root, QUEUE, { taskId: task.taskId });
  await codeTaskCloseout(task.root, QUEUE, { taskId: task.taskId }).catch(() => {});
  const finish = await codeTaskFinish(task.root, QUEUE, { taskId: task.taskId, config: task.options, confirmApply: true, confirmCleanup: true, allowUnaccepted: true /* the fake worker writes no checkpoint */ });
  assert.equal(finish.status, 'finished', JSON.stringify(finish.errors));
  await assertTransferred(task.root, { 'a.txt': Buffer.from('l1\nl2\nCHANGED\n\n\n\nl7\n') });
});

test('code-task-finish keeps the worktree when the applied export lost a file', async (t) => {
  const task = await runWorkerTask(t, { 'a.txt': 'one\n' }, `import { writeFile } from 'node:fs/promises';
await writeFile('keep-a.txt', 'A\\n');
await writeFile('keep-b.txt', 'B\\n');`);
  const { finish } = await exportReviewFinish(task, async (exported) => {
    // Simulate an export bug: the file loses keep-b.txt but its manifest still
    // vouches for it (patch hashes recomputed, contentSha256 unchanged).
    const file = path.join(task.root, exported.patchFile);
    const raw = await readFile(file, 'utf8');
    const cut = raw.indexOf('diff --git a/keep-b.txt');
    assert.ok(cut > 0);
    const end = raw.indexOf('\n# Untracked files from worktree');
    const tampered = Buffer.from(raw.slice(0, cut) + raw.slice(end));
    await writeFile(file, tampered);
    const manifest = JSON.parse(await readFile(`${file}.json`, 'utf8'));
    manifest.patchBytes = tampered.length;
    manifest.patchSha256 = createHash('sha256').update(tampered).digest('hex');
    await writeFile(`${file}.json`, JSON.stringify(manifest));
  });
  assert.equal(finish.status, 'needs_attention');
  // Refused before anything is applied: the export does not reproduce the worktree.
  assert.ok(finish.errors.some((e) => /export_does_not_match_worktree: .*keep-b\.txt/.test(e.message)), JSON.stringify(finish.errors));
  assert.equal(finish.safety.appliedPatch, false);
  assert.equal(await present(path.join(task.root, 'keep-a.txt')), false, 'nothing may be applied');
  assert.equal(await present(task.worktree), true, 'the worktree must be kept');
  assert.equal(await present(path.join(task.worktree, 'keep-b.txt')), true);
});

test('a legacy manifest without patchSha256 still verifies for UTF-8 content', async (t) => {
  const task = await runWorkerTask(t, { 'a.txt': 'one\n' }, `import { writeFile } from 'node:fs/promises';
await writeFile('utf8.txt', 'héllo wörld 中文\\n');`);
  const { finish } = await exportReviewFinish(task, async (exported) => {
    const manifestFile = path.join(task.root, `${exported.patchFile}.json`);
    const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
    delete manifest.patchSha256;
    delete manifest.patchBytes;
    await writeFile(manifestFile, JSON.stringify(manifest));
  });
  assert.equal(finish.status, 'finished', JSON.stringify(finish.errors));
  await assertTransferred(task.root, { 'utf8.txt': Buffer.from('héllo wörld 中文\n') });
});
