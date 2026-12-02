#!/usr/bin/env node
// Small edge-case regressions: queue-peek shows the runner's order,
// code-task-finish respects the queue lock, concurrent goal reviews pick
// distinct revisions, chat replies must name a generation, and installer
// ExecStart= lines keep '$' and '%' in workspace paths literal.
// Installers run with a temporary HOME/XDG_CONFIG_HOME and mock binaries.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { access, chmod, cp, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  codeTaskAutoflow,
  codeTaskFinish,
  enqueueTask,
  initCodeQueueConfig,
  loadQueueConfig,
  mergeQueueOptions,
  queuePeek,
  runQueueOnce
} from '../lib/core.mjs';
import { initGoal, reviewGoal, statusGoal } from '../lib/goal-api.mjs';
import { createHumanGate, getHumanGate } from '../lib/human-gate-command.mjs';
import { handleChannelGateEvent } from '../lib/human-gate-channel-adapter.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const present = (file) => access(file).then(() => true, () => false);
const readJsonFile = async (file) => JSON.parse(await readFile(file, 'utf8'));
const writeJsonFile = (file, value) => writeFile(file, `${JSON.stringify(value, null, 2)}\n`);

test('queue-peek lists the inbox in the order the runner takes it', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'small-edges-peek-'));
  const log = path.join(root, 'dispatches.log');
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { appendFile } from 'node:fs/promises';
await appendFile(${JSON.stringify(log)}, process.env.LOOP_TASK_ID + '\\n');
process.exit(1);
`);
  const { task: first } = await enqueueTask(root, { queue: 'peek', title: 'continuing', task: 'Inspect a local file, then report.' });
  const { task: second } = await enqueueTask(root, { queue: 'peek', title: 'waiting', task: 'Inspect a local file, then report.' });
  const inbox = path.join(root, 'runtime/loops/peek/inbox');
  assert.deepEqual((await readdir(inbox)).sort(), [`${first.id}.json`, `${second.id}.json`].sort());
  // The first task was put back in the inbox after a continuing run, so it
  // now waits behind the second one although its file sorts first.
  const firstFile = path.join(inbox, `${first.id}.json`);
  await writeJsonFile(firstFile, { ...(await readJsonFile(firstFile)), queueOrderAt: new Date(Date.now() + 60_000).toISOString() });
  assert.equal((await readdir(inbox)).sort()[0], `${first.id}.json`, 'precondition: filename order differs from queue order');

  const peek = await queuePeek(root, 'peek');
  assert.deepEqual(peek.tasks.map((task) => task.id), [second.id, first.id]);
  assert.equal(peek.tasks[1].queueOrderAt !== undefined, true);

  await runQueueOnce(root, { queue: 'peek', dispatcher: `"${process.execPath}" "${worker}"`, checkpointPollMs: 0, progressHeartbeatMs: 0, retry: { maxAttempts: 1 } });
  assert.deepEqual((await readFile(log, 'utf8')).split('\n').filter(Boolean), [peek.tasks[0].id], 'the runner took the task queue-peek showed first');
});

async function gitRepo() {
  const root = await mkdtemp(path.join(tmpdir(), 'small-edges-finish-'));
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

// A finished code task with its patch, review bundle and closeout exported, so
// code-task-finish would apply it and remove its worktree.
async function finishedCodeTask() {
  const root = await gitRepo();
  await initCodeQueueConfig(root, 'cq');
  const configFile = path.join(root, 'configs/loops/queues/cq.json');
  const config = await readJsonFile(configFile);
  config.worktree = { ...config.worktree, verifyCommands: [] };
  delete config.preflightConfig;
  await writeJsonFile(configFile, config);
  const options = mergeQueueOptions(await loadQueueConfig(root, path.relative(root, configFile)), { queue: 'cq' });
  const { task } = await enqueueTask(root, { queue: 'cq', title: 'Change', task: 'Change a.txt.' });
  const result = await runQueueOnce(root, { ...options, dispatcher: 'echo two >> a.txt', checkpointPollMs: 0, progressHeartbeatMs: 0 });
  assert.equal(result.run.worktree.setup.exitCode, 0);
  const flow = await codeTaskAutoflow(root, 'cq', { taskId: task.id, until: 'closeout' });
  assert.deepEqual(flow.errors, [], JSON.stringify(flow.errors));
  const taskFile = (await Promise.all(['done', 'failed', 'waiting'].map(async (dir) => {
    const file = path.join(root, 'runtime/loops/cq', dir, `${task.id}.json`);
    return (await present(file)) ? file : null;
  }))).find(Boolean);
  assert.ok(taskFile, 'the run left its task file in a finished state');
  return { root, options, task, taskFile, worktree: path.join(root, result.run.worktree.path) };
}

test('code-task-finish keeps the worktree of a queued task while a runner holds the queue lock', async () => {
  const { root, options, task, taskFile, worktree } = await finishedCodeTask();
  // The task is queued again (a continuation) and a live runner holds the
  // queue lock, so it may pick the task up and reuse its worktree any moment.
  await writeFile(path.join(root, 'runtime/loops/cq/inbox', `${task.id}.json`), await readFile(taskFile));
  const lockFile = path.join(root, 'runtime/loops/cq/queue.lock');
  const lock = { version: 1, queue: 'cq', pid: process.pid, acquiredAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 600_000).toISOString() };
  await writeJsonFile(lockFile, lock);
  const finish = await codeTaskFinish(root, 'cq', { config: options, taskId: task.id, confirmApply: true, confirmCleanup: true });
  assert.equal(await present(worktree), true, 'the worktree survives');
  assert.equal(finish.ok, false);
  // A queued task continues in this worktree, so finish refuses before applying.
  assert.equal(finish.gates.cleanupGate.reason, 'task_in_progress');
  assert.equal(finish.patchApply, null, 'nothing was applied');
  assert.deepEqual(await readJsonFile(lockFile), lock, 'the runner lock is untouched');
});

test('code-task-finish refuses an active task before applying its patch', async () => {
  const { root, options, task, taskFile, worktree } = await finishedCodeTask();
  await writeFile(path.join(root, 'runtime/loops/cq/active', `${task.id}.json`), await readFile(taskFile));
  const finish = await codeTaskFinish(root, 'cq', { config: options, taskId: task.id, confirmApply: true, confirmCleanup: true });
  assert.equal(await present(worktree), true, 'the worktree survives');
  assert.equal(finish.ok, false);
  assert.equal(finish.gates.cleanupGate.reason, 'task_in_progress');
  assert.equal(finish.patchApply, null, 'nothing was applied');
  assert.equal(await readFile(path.join(root, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(await present(path.join(root, 'runtime/loops/cq/queue.lock')), false, 'no lock is left behind');
});

test('two concurrent goal reviews without a key pick distinct revisions', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'small-edges-goal-'));
  await initGoal(root, { id: 'g', goal: 'Ship the concurrent review fix' });
  const results = await Promise.allSettled([
    reviewGoal(root, 'g', { decision: 'revise', reason: 'first reason' }),
    reviewGoal(root, 'g', { decision: 'revise', reason: 'second reason' })
  ]);
  assert.deepEqual(results.map((item) => item.status), ['fulfilled', 'fulfilled'], JSON.stringify(results.map((item) => item.reason?.message)));
  assert.deepEqual(results.map((item) => item.value.replayed), [0, 0], 'neither review was replayed');
  const { runtime } = await statusGoal(root, 'g');
  const reviews = Object.entries(runtime.applied_effects).filter(([key]) => key.startsWith('review:revise:'));
  assert.deepEqual(reviews.map(([, entry]) => entry.effect.payload.reason).sort(), ['first reason', 'second reason']);
  assert.equal(new Set(reviews.map(([key]) => key)).size, 2);
});

test('a reply without a generation is not completed from the event envelope', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'small-edges-gate-'));
  await createHumanGate(root, {
    gate_id: 'gate_stale', project: 'p', task: 't', action: 'deploy', reason: 'r', impact: 'i',
    risk: { level: 'low' }, cost: { amount: 0, currency: 'CNY', budget: null }, evidence: [], dashboard_url: null,
    expiry: '2099-01-01T00:00:00.000Z', allowed_actors: ['owner'], confirmation_required: false,
    source_bindings: [{ channel: 'feishu', message_id: 'card-1', reply_to: 'card-1', adapter: 'feishu' }]
  });
  const reply = (text, eventId, extra = {}) => ({ kind: 'message_reply', event_id: eventId, actor_id: 'owner', channel: 'feishu', card_message_id: 'card-1', reply_to: 'card-1', text, ...extra });
  const unnamed = await handleChannelGateEvent(root, reply('/approve gate_stale', 'e1', { expected_generation: 1 }));
  assert.equal(unnamed.outcome, 'generation_required');
  assert.equal((await getHumanGate(root, 'gate_stale')).status, 'pending');
  const named = await handleChannelGateEvent(root, reply('/approve gate_stale@1', 'e2'));
  assert.equal(named.outcome, 'approved');
});

// How systemd reads one ExecStart= word: C escapes are decoded, then
// specifiers are expanded, then (arguments only) $VAR is expanded at run time.
function systemdExecWord(word, { executable = false } = {}) {
  const decoded = Buffer.from(word.replace(/\\x([0-9a-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16))), 'latin1').toString('utf8');
  const specified = decoded.replace(/%(.)/g, (_, next) => {
    if (next !== '%') throw new Error(`specifier %${next} would be expanded in ${word}`);
    return '%';
  });
  if (executable) return specified;
  return specified.replace(/\$(\$|\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*)/g, (match, next) => {
    if (next === '$') return '$';
    throw new Error(`variable ${match} would be expanded in ${word}`);
  });
}

async function installSandbox() {
  const base = await mkdtemp(path.join(tmpdir(), 'small-edges-install-'));
  const root = path.join(base, 'ws $HOME%h${USER}');
  const bin = path.join(base, 'bin');
  const xdg = path.join(base, 'xdg');
  await mkdir(root, { recursive: true });
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(root, 'AGENTS.md'), '# Test workspace\n');
  const mocks = {
    systemctl: '#!/usr/bin/env node\n',
    openclaw: `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('OpenClaw mock 1.0');
else if (args[0] === 'agents' && args[1] === 'list') console.log(JSON.stringify([{ id: 'builder' }]));
else console.log(JSON.stringify({ ok: true }));
`,
    hermes: `#!/usr/bin/env node
if (process.argv[2] === '--version') console.log('Hermes Agent v0.20.0');
`
  };
  for (const [name, source] of Object.entries(mocks)) {
    await writeFile(path.join(bin, name), source);
    await chmod(path.join(bin, name), 0o755);
  }
  const env = { ...process.env, HOME: base, XDG_CONFIG_HOME: xdg, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const run = (args) => new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
  return { base, root, bin, unitDir: path.join(xdg, 'systemd', 'user'), run };
}

function execStartWords(service) {
  const line = service.match(/^ExecStart=(.*)$/m)?.[1];
  assert.ok(line, 'unit has ExecStart=');
  const [executable, ...args] = line.split(' ');
  return { executable: systemdExecWord(executable, { executable: true }), args: args.map((word) => systemdExecWord(word)) };
}

test('installer ExecStart= keeps $ and % in workspace paths literal', async () => {
  const box = await installSandbox();
  const openclaw = await box.run([path.join(here, 'openclaw-install.mjs'), '--root', box.root, '--queue', 'tasks', '--language', 'en', '--confirm-install', '--json']);
  assert.equal(openclaw.code, 0, openclaw.stderr);
  const hermes = await box.run([path.join(here, 'hermes-install.mjs'), '--root', box.root, '--queue', 'tasks', '--language', 'en', '--confirm-install', '--force', '--json']);
  assert.equal(hermes.code, 0, hermes.stderr);
  // Copy the package so the dashboard CLI path itself contains '$' and '%'.
  const pkg = path.join(box.base, 'pkg $PATH%i');
  for (const dir of ['bin', 'lib', 'scripts']) await cp(path.join(here, '..', dir), path.join(pkg, dir), { recursive: true });
  await writeFile(path.join(pkg, 'package.json'), await readFile(path.join(here, '..', 'package.json')));
  const dashboard = await box.run([path.join(pkg, 'scripts', 'dashboard-autostart-install.mjs'), '--root', box.root, '--systemctl-bin', path.join(box.bin, 'systemctl'), '--confirm-install', '--json']);
  assert.equal(dashboard.code, 0, dashboard.stderr);

  for (const [unit, script] of [
    ['openclaw-loop-tasks-scheduler.service', path.join(box.root, 'scripts/loops/openclaw-loop.mjs')],
    ['hermes-loop-tasks-scheduler.service', path.join(box.root, 'scripts/loops/hermes-loop.mjs')]
  ]) {
    const service = await readFile(path.join(box.unitDir, unit), 'utf8');
    const words = execStartWords(service);
    assert.equal(words.executable, process.execPath);
    assert.equal(words.args[0], script);
    assert.equal(service.match(/^WorkingDirectory=(.*)$/m)?.[1], box.root.replace(/%/g, '%%'));
  }
  const service = await readFile(path.join(box.unitDir, 'loop-engineering-dashboard.service'), 'utf8');
  const words = execStartWords(service);
  assert.equal(words.executable, process.execPath);
  assert.equal(words.args[0], path.join(pkg, 'bin', 'loop-engineering.mjs'));
  assert.equal(words.args[words.args.indexOf('--root') + 1], box.root);
});
