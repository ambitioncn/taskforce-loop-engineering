// code-task-finish, last fixes: a file committed with CRLF under
// core.autocrlf or `text=auto` is read as git stores it (seeded from the
// checkout's own index entry), a finish record's "already applied" claim is
// accepted only when it lists exactly the export's changed paths and is
// bound to this task, a patch applied by hand reports
// checkout_already_has_change, and the apply steps use finish's timeout.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  codePatchApply, codeReviewBundle, codeTaskCloseout, codeTaskFinish, codeWorktreeExport,
  enqueueTask, initCodeQueueConfig, loadQueueConfig, mergeQueueOptions, runQueueOnce
} from '../lib/core.mjs';

const present = (file) => access(file).then(() => true, () => false);
const QUEUE = 'cq';
const LINES = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join('\n') + '\n';
const W = (body) => `import { writeFile, readFile } from 'node:fs/promises';\n${body}`;
const AGENT_EDIT = W(`const t = await readFile('a.txt', 'utf8'); await writeFile('a.txt', t.replace('line 5\\n', 'line 5 AGENT\\n')); await writeFile('new.txt', 'agent file\\n');`);

async function runWorkerTask(t, { gitConfig = [], init = async () => {} } = {}, workerSource) {
  const root = await mkdtemp(path.join(tmpdir(), 'codefinal-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1e9 });
  git('init', '-q');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  for (const [key, value] of gitConfig) git('config', key, value);
  await writeFile(path.join(root, '.gitignore'), 'runtime/\nconfigs/\nworker.mjs\n');
  await writeFile(path.join(root, 'a.txt'), LINES);
  git('add', '-A');
  git('commit', '-qm', 'init');
  await init(root, git);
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

async function exportAndReview({ root, taskId }) {
  const exported = await codeWorktreeExport(root, QUEUE, { taskId });
  await codeReviewBundle(root, QUEUE, { taskId });
  await codeTaskCloseout(root, QUEUE, { taskId });
  return exported;
}

const finishTask = ({ root, options, taskId }, extra = {}) => codeTaskFinish(root, QUEUE, { taskId, config: options, confirmApply: true, confirmCleanup: true, allowUnaccepted: true /* the fake worker writes no checkpoint */, ...extra });
const stepNames = (finish) => JSON.stringify(finish.steps.map((step) => `${step.name}:${step.status}`));
const sha = async (file) => createHash('sha256').update(await readFile(file)).digest('hex');

for (const variant of ['autocrlf', 'text-auto']) {
  test(`a file committed with CRLF is not taken as changed by the checkout (${variant})`, async (t) => {
    const task = await runWorkerTask(t, {
      init: async (root, git) => {
        await writeFile(path.join(root, 'w.txt'), 'one\r\ntwo\r\nthree\r\nfour\r\n');
        git('add', 'w.txt');
        git('commit', '-qm', 'crlf file');
        if (variant === 'autocrlf') git('config', 'core.autocrlf', 'true');
        else await writeFile(path.join(root, '.gitattributes'), '* text=auto\n');
        git('config', 'core.splitIndex', 'true');
        git('config', 'core.untrackedCache', 'true');
        git('status');
      }
    }, W(`const t = await readFile('w.txt', 'utf8'); await writeFile('w.txt', t.replace('two', 'TWO by agent'));`));
    assert.equal(task.git('status', '--porcelain', '--', 'w.txt'), '');
    await exportAndReview(task);
    const indexBefore = await sha(path.join(task.root, '.git/index'));
    const finish = await finishTask(task);
    assert.equal(finish.status, 'finished', JSON.stringify(finish.errors));
    assert.equal(await readFile(path.join(task.root, 'w.txt'), 'utf8'), 'one\r\nTWO by agent\r\nthree\r\nfour\r\n');
    assert.equal(await present(task.worktree), false);
    assert.equal(await sha(path.join(task.root, '.git/index')), indexBefore, 'the checkout index is never written');
  });
}

test('guard: a checkout path marked assume-unchanged is still read from disk', async (t) => {
  const task = await runWorkerTask(t, {}, W(`const t = await readFile('a.txt', 'utf8'); await writeFile('a.txt', t.replace('line 5\\n', 'line 5 AGENT\\n'));`));
  // The checkout's copy conflicts with the agent's line, but the index says
  // "unchanged": the conflict must still be seen.
  task.git('update-index', '--assume-unchanged', 'a.txt');
  await writeFile(path.join(task.root, 'a.txt'), LINES.replace('line 5\n', 'line 5 LOCAL\n'));
  await exportAndReview(task);
  const finish = await finishTask(task, { allowDirty: true });
  assert.equal(finish.status, 'needs_attention', stepNames(finish));
  assert.ok(finish.errors.some((e) => /checkout_conflicts_with_export/.test(e.message)), JSON.stringify(finish.errors));
  assert.equal(await readFile(path.join(task.root, 'a.txt'), 'utf8'), LINES.replace('line 5\n', 'line 5 LOCAL\n'));
  assert.equal(await present(task.worktree), true);
});

// A genuine record of a finish that applied the export and then stopped
// (a locked worktree makes the removal fail), then the checkout reset so
// the change is nowhere in it.
async function recordedThenReverted(t) {
  const task = await runWorkerTask(t, {}, AGENT_EDIT);
  await exportAndReview(task);
  task.git('worktree', 'lock', task.worktree);
  const first = await finishTask(task);
  task.git('worktree', 'unlock', task.worktree);
  assert.equal(first.safety.appliedPatch, true);
  assert.equal(first.appliedExport.expected.length, 2);
  const recordFile = path.join(task.root, first.jsonFile);
  return { task, recordFile, record: JSON.parse(await readFile(recordFile, 'utf8')) };
}

const revertCheckout = async (task) => {
  task.git('checkout', '--', 'a.txt');
  await rm(path.join(task.root, 'new.txt'));
};

for (const variant of ['empty', 'subset', 'base-state']) {
  test(`a finish record whose expected list is ${variant} is refused, nothing is applied and the worktree is kept`, async (t) => {
    const { task, recordFile, record } = await recordedThenReverted(t);
    await revertCheckout(task);
    const expected = record.appliedExport.expected;
    const baseBlob = task.git('rev-parse', 'HEAD:a.txt').trim();
    record.appliedExport.expected = variant === 'empty' ? []
      : variant === 'subset' ? expected.filter((item) => item.path === 'new.txt')
        : expected.map((item) => (item.path === 'a.txt' ? { ...item, mode: '100644', oid: baseBlob } : item));
    await writeFile(recordFile, JSON.stringify(record));
    const finish = await finishTask(task);
    assert.equal(finish.status, 'needs_attention', stepNames(finish));
    assert.equal(finish.safety.patchAlreadyApplied, false);
    assert.equal(finish.safety.appliedPatch, false);
    assert.ok(finish.errors.some((e) => /recorded_apply_unverifiable/.test(e.message)), JSON.stringify(finish.errors));
    assert.equal(await readFile(path.join(task.root, 'a.txt'), 'utf8'), LINES, 'nothing may be applied');
    assert.equal(await present(task.worktree), true, 'the worktree holds the only copy of the change');
  });
}

test('a finish record not bound to this task\'s run, worktree and base is refused', async (t) => {
  const { task, recordFile, record } = await recordedThenReverted(t);
  // The checkout still holds the change, but the record has no binding (as
  // one written by an earlier version, or by anything else) or a wrong one.
  delete record.appliedExport.runId;
  delete record.appliedExport.baseHead;
  delete record.appliedExport.worktreePath;
  await writeFile(recordFile, JSON.stringify(record));
  const finish = await finishTask(task);
  assert.equal(finish.status, 'needs_attention', stepNames(finish));
  assert.equal(finish.safety.patchAlreadyApplied, false);
  assert.ok(finish.errors.some((e) => /recorded_apply_unverifiable: .*not bound/.test(e.message)), JSON.stringify(finish.errors));
  assert.equal(await present(task.worktree), true);
});

test('guard: a bound, complete record still lets a rerun only verify and remove the worktree', async (t) => {
  const { task } = await recordedThenReverted(t);
  const finish = await finishTask(task);
  assert.equal(finish.status, 'finished', JSON.stringify(finish.errors));
  assert.equal(finish.safety.patchAlreadyApplied, true);
  assert.equal(finish.safety.appliedPatch, false);
  assert.equal(await present(task.worktree), false);
});

test('a patch applied by hand reports checkout_already_has_change with the worktree-removal recovery', async (t) => {
  // A text edit only, so every changed path is one the merge could take.
  const task = await runWorkerTask(t, {}, W(`const t = await readFile('a.txt', 'utf8'); await writeFile('a.txt', t.replace('line 5\\n', 'line 5 AGENT\\n'));`));
  const exported = await exportAndReview(task);
  assert.equal((await codePatchApply(task.root, { patch: exported.patchFile, confirmApply: true })).applied, true);
  const finish = await finishTask(task);
  assert.equal(finish.status, 'needs_attention', stepNames(finish));
  assert.equal(finish.safety.appliedPatch, false);
  const message = finish.errors.find((e) => e.step === 'apply-check')?.message ?? '';
  assert.match(message, /^checkout_already_has_change: /);
  assert.match(message, /git worktree remove --force/);
  assert.doesNotMatch(message, /--3way/);
  assert.equal(await present(task.worktree), true, 'the worktree is not removed automatically');
});

test('the apply steps use finish\'s default timeout, not a fixed 60 s', async (t) => {
  const task = await runWorkerTask(t, {}, AGENT_EDIT);
  await exportAndReview(task);
  const delays = [];
  const original = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...rest) => { delays.push(ms); return original(fn, ms, ...rest); };
  let finish;
  try {
    finish = await finishTask(task);
  } finally {
    globalThis.setTimeout = original;
  }
  assert.equal(finish.status, 'finished', JSON.stringify(finish.errors));
  assert.ok(!delays.includes(60000), `timers: ${JSON.stringify(delays)}`);
  assert.ok(delays.includes(120000));
});
