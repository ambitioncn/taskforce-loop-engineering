#!/usr/bin/env node
// Runner and CLI regressions: a timed-out worker or verify command that exits
// 0 on SIGTERM, timer values above 2^31-1 ms, live progress after a requeue,
// a corrupt waiting/ file, run records that hide aborted/held-open/truncated
// dispatches, queue-human-decision ignoring revisionPolicy, the revision CI
// doctor accepting a source-checkout workflow and --input-file resolution.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dispatchFailureClassification } from '../lib/dispatch-classification.mjs';
import {
  enqueueTask,
  initCodeQueueConfig,
  loadQueueConfig,
  mergeQueueOptions,
  queueSchedulerTick,
  queueStatus,
  queueSubdirFor,
  runCheck,
  runCommand,
  runQueueDrain,
  runQueueOnce
} from '../lib/core.mjs';

const cli = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
const tempRoot = (label) => mkdtemp(path.join(tmpdir(), `runner-cli-${label}-`));
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
const writeJsonFile = async (file, value) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, `${JSON.stringify(value)}\n`); };
function run(args, options = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', input: options.input ?? '', cwd: options.cwd, timeout: 60_000 });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}
// A shell that exits 0 when the runner sends SIGTERM at the timeout.
const exitZeroOnTerm = 'trap "exit 0" TERM; sleep 30 & wait';
const quiet = { checkpointPollMs: 0, progressHeartbeatMs: 0 };

test('a worker killed at its timeout that exits 0 is a recoverable timeout, not a pass', async () => {
  const classification = dispatchFailureClassification({ exitCode: 0, timedOut: true, stdout: '', stderr: '' });
  assert.equal(classification.category, 'timeout');
  assert.equal(classification.recoverableRuntime, true);
  // A structured runtime trailer still wins.
  assert.equal(dispatchFailureClassification({ exitCode: 0, timedOut: true, stdout: '{"kind": "incomplete_turn"}', stderr: '' }).category, 'incomplete_turn');

  const root = await tempRoot('timeout');
  await enqueueTask(root, { queue: 'to', title: 'slow', task: 'Inspect a local file.' });
  const result = await runQueueOnce(root, { queue: 'to', dispatcher: exitZeroOnTerm, timeoutMs: 800, ...quiet });
  assert.equal(result.processed, true);
  assert.notEqual(result.status, 'completed');
  const record = await readJson(path.join(root, result.runPath));
  assert.equal(record.dispatch.timedOut, true);
  assert.equal(record.dispatch.exitCode, 0);
  assert.notEqual(record.status, 'completed');
});

test('a command check or verify command that timed out never passes on exit 0', async () => {
  const check = await runCheck(await tempRoot('check'), { id: 'slow', type: 'command', cmd: exitZeroOnTerm, timeoutMs: 500 });
  assert.equal(check.timedOut, true);
  assert.equal(check.ok, false);

  const root = await tempRoot('verify');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
  git('init', '-q');
  git('config', 'user.email', 'loop@example.invalid');
  git('config', 'user.name', 'loop');
  await writeFile(path.join(root, 'a.txt'), 'one\n');
  await writeFile(path.join(root, '.gitignore'), 'runtime/\nconfigs/\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  await initCodeQueueConfig(root, 'cq');
  const configFile = path.join(root, 'configs/loops/queues/cq.json');
  const config = await readJson(configFile);
  config.worktree = { ...config.worktree, verifyCommands: [exitZeroOnTerm] };
  delete config.preflightConfig;
  await writeFile(configFile, `${JSON.stringify(config, null, 2)}\n`);
  const options = mergeQueueOptions(await loadQueueConfig(root, path.relative(root, configFile)), { queue: 'cq' });
  await enqueueTask(root, { queue: 'cq', title: 'Change', task: 'Change a.txt.' });
  const result = await runQueueOnce(root, { ...options, dispatcher: 'true', timeoutMs: 800, ...quiet });
  assert.equal(result.processed, true);
  const record = await readJson(path.join(root, result.runPath));
  assert.equal(record.verification.length, 1);
  assert.equal(record.verification[0].result.timedOut, true);
  assert.notEqual(record.verification[0].result.exitCode, 0);
  assert.notEqual(result.status, 'completed');
});

test('timeouts above 2^31-1 ms are rejected by the CLI and config, and clamped by runCommand', async () => {
  const started = Date.now();
  const result = await runCommand('sleep 0.3; echo done', { timeoutMs: 3_000_000_000 });
  assert.equal(result.timedOut, false, `killed after ${Date.now() - started}ms`);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.trim(), 'done');

  const root = await tempRoot('overflow');
  for (const flag of ['--timeout-ms', '--lease-ms', '--stale-active-ms']) {
    const refused = run(['queue-status', '--root', root, '--queue', 'q', flag, '3000000000']);
    assert.notEqual(refused.code, 0, flag);
    assert.match(refused.stderr, /2147483647/, flag);
  }
  assert.equal(run(['queue-status', '--root', root, '--queue', 'q', '--timeout-ms', '2147483647', '--json']).code, 0);
  for (const key of ['timeoutMs', 'leaseMs', 'staleActiveMs']) {
    await writeJsonFile(path.join(root, 'configs', `${key}.json`), { queue: 'q', [key]: 3_000_000_000 });
    await assert.rejects(loadQueueConfig(root, `configs/${key}.json`), /2147483647/);
  }
});

test('live progress is sent again for a second run of the same task', async () => {
  const root = await tempRoot('progress');
  await enqueueTask(root, { queue: 'p', title: 'progress', task: 'Inspect a local file.', sourceChannel: 'test', sourceTarget: 'owner' });
  const log = path.join(root, 'progress.log');
  const notifier = path.join(root, 'notify.mjs');
  await writeFile(notifier, `import { appendFile } from 'node:fs/promises';\nawait appendFile(${JSON.stringify(log)}, 'x\\n');\n`);
  const options = { queue: 'p', dispatcher: 'true', progressNotifyCommand: `"${process.execPath}" "${notifier}"`, ...quiet };
  const first = await runQueueOnce(root, options);
  assert.equal(first.processed, true);
  const sentFirst = first.progressNotifications.filter((item) => item.outcome === 'sent').length;
  assert.ok(sentFirst > 0);
  const linesAfterFirst = (await readFile(log, 'utf8')).trim().split('\n').length;
  // Requeue the finished task.
  const terminal = path.join(root, first.taskPath);
  await writeJsonFile(path.join(queueSubdirFor(root, 'p', 'inbox'), path.basename(terminal)), { ...(await readJson(terminal)), status: 'queued' });
  await rename(terminal, path.join(root, 'moved.json'));
  const second = await runQueueOnce(root, options);
  assert.equal(second.processed, true);
  assert.equal(second.progressNotifications.filter((item) => item.outcome === 'sent').length, sentFirst, JSON.stringify(second.progressNotifications));
  assert.equal(second.progressNotifications.filter((item) => item.outcome === 'already_notified').length, 0);
  assert.equal((await readFile(log, 'utf8')).trim().split('\n').length, linesAfterFirst * 2);
});

test('a corrupt waiting/ file is quarantined instead of failing status, ticks and drains', async () => {
  const root = await tempRoot('waiting');
  await enqueueTask(root, { queue: 'w', title: 't', task: 'Inspect a local file.' });
  const waiting = queueSubdirFor(root, 'w', 'waiting');
  await mkdir(waiting, { recursive: true });
  await writeFile(path.join(waiting, 'bad.json'), '{oops');
  const status = await queueStatus(root, 'w');
  assert.equal(status.waiting, 0);
  assert.equal(status.quarantinedWaiting.length, 1);
  assert.deepEqual(await readdir(waiting), []);
  const quarantine = await readdir(path.join(root, 'runtime', 'loops', 'w', 'quarantine'));
  assert.ok(quarantine.some((name) => name.endsWith('_bad.json')));
  await writeFile(path.join(waiting, 'bad2.json'), '[');
  const tick = await queueSchedulerTick(root, { queue: 'w', dispatcher: 'true', forceDue: true, ...quiet });
  assert.equal(tick.executed, true);
  await writeFile(path.join(waiting, 'bad3.json'), '[');
  const drain = await runQueueDrain(root, { queue: 'w', dispatcher: 'true', maxTasks: 2, ...quiet });
  assert.equal(drain.status, 'drained');
});

test('run records keep outputHeldOpen, aborted and outputTruncated', async () => {
  const root = await tempRoot('compact');
  await enqueueTask(root, { queue: 'c', title: 'held', task: 'Inspect a local file.' });
  // A background child keeps stdout open after the shell exits 0.
  const result = await runQueueOnce(root, { queue: 'c', dispatcher: 'sleep 20 & exit 0', timeoutMs: 30_000, ...quiet });
  const record = await readJson(path.join(root, result.runPath));
  assert.equal(record.dispatch.outputHeldOpen, true);
  assert.equal(record.dispatch.aborted, false);
  assert.equal(record.dispatch.outputTruncated, false);
  assert.equal(record.dispatchAttempts[0].result.outputHeldOpen, true);
});

test('queue-human-decision --enqueue-revision applies the inferred queue revisionPolicy', async () => {
  const root = await tempRoot('decision');
  const queueDir = path.join(root, 'runtime', 'loops', 'q1');
  await writeJsonFile(path.join(root, 'configs', 'loops', 'queues', 'q1.json'), { queue: 'q1', revisionPolicy: { maxRevisionRounds: 1 } });
  await writeJsonFile(path.join(queueDir, 'failed', 't1.json'), { id: 't1', title: 'T', body: 'do it', revisionRound: 1, runPath: 'runtime/loops/q1/runs/r1.json' });
  await writeJsonFile(path.join(queueDir, 'runs', 'r1.json'), { finalJudgement: { outcome: 'needs_revision' }, revisionRequest: { path: 'runtime/loops/q1/runs/rr.json' } });
  await writeJsonFile(path.join(queueDir, 'runs', 'rr.json'), { revision_goals: [{ checkpoint_id: 'c1', check: 'npm test' }] });
  const result = run(['queue-human-decision', '--root', root, '--queue', 'q1', '--task-id', 't1', '--decision', 'request_changes',
    '--comment', 'redo', '--enqueue-revision', '--strategy', 'Strategy: change approach', '--json']);
  assert.notEqual(result.code, 0, result.stdout);
  assert.match(result.stderr, /exceeds maxRevisionRounds 1/);
  assert.deepEqual(await readdir(path.join(queueDir, 'inbox')).catch(() => []), []);
});

test('queue-revision-ci-doctor fails a workflow that runs the CLI from a source checkout path', async () => {
  const root = await tempRoot('doctor');
  const workflowFile = path.join(root, '.github', 'workflows', 'loop-revision-ci.yml');
  assert.equal(run(['queue-revision-ci-workflow-template', '--root', root, '--queue', 'q', '--output', '.github/workflows/loop-revision-ci.yml', '--json']).code, 0);
  const current = await readFile(workflowFile, 'utf8');
  const doctor = () => JSON.parse(run(['queue-revision-ci-doctor', '--root', root, '--queue', 'q', '--json']).stdout);
  assert.equal(doctor().checks.find((item) => item.id === 'workflow-runnable-cli')?.ok, true);
  await writeFile(workflowFile, current.replace(/npx --yes -p \S+ loop-engineering /g, 'node packages/loop-engineering/bin/loop-engineering.mjs '));
  const report = doctor();
  const check = report.checks.find((item) => item.id === 'workflow-runnable-cli');
  assert.equal(check?.ok, false, JSON.stringify(report.checks));
  assert.equal(check.level, 'fail');
  assert.match(check.detail, /--force/);
  assert.equal(report.ok, false);
  // An installed bin is runnable too.
  await writeFile(workflowFile, current.replace(/npx --yes -p \S+ loop-engineering /g, 'loop-engineering '));
  assert.equal(doctor().checks.find((item) => item.id === 'workflow-runnable-cli')?.ok, true);
});

test('queue-human-input-resolve --input-file resolves a relative path against --root', async () => {
  const root = await tempRoot('input-file');
  for (const gate of ['t1', 't2']) {
    await writeJsonFile(path.join(root, 'runtime', 'loops', 'q', 'human-input', 'gates', `${gate}.cp1.json`), { version: 1, queue: 'q', task_id: gate, checkpoint_id: 'cp1', gate_id: `${gate}:cp1`, status: 'waiting_for_human', request: 'Enter the OTP' });
  }
  await writeFile(path.join(root, 'otp.txt'), '515151\n');
  await chmod(path.join(root, 'otp.txt'), 0o600);
  const elsewhere = await tempRoot('cwd');
  const relative = run(['queue-human-input-resolve', '--root', root, '--queue', 'q', '--gate-id', 't1:cp1', '--input-file', 'otp.txt', '--json'], { cwd: elsewhere });
  assert.equal(relative.code, 0, relative.stderr);
  const absolute = run(['queue-human-input-resolve', '--root', root, '--queue', 'q', '--gate-id', 't2:cp1', '--input-file', path.join(root, 'otp.txt'), '--json'], { cwd: elsewhere });
  assert.equal(absolute.code, 0, absolute.stderr);
  assert.match(run(['--help']).stdout, /relative --input-file is resolved against --root/);
});

test('the adapter SDK demo points at a dashboard command that exists', async () => {
  const demo = await readFile(new URL('../examples/adapter-sdk-demo.mjs', import.meta.url), 'utf8');
  const commands = [...demo.matchAll(/loop-engineering ([a-z][a-z0-9-]*)/g)].map((match) => match[1]);
  assert.ok(commands.length > 0);
  const help = run(['--help']).stdout;
  for (const command of commands) assert.match(help, new RegExp(`^  loop-engineering ${command}(?: |$)`, 'm'), command);
});
