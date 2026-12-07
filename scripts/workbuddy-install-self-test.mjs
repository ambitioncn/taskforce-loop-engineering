#!/usr/bin/env node
// WorkBuddy integration: installer, dispatcher, doctor and manager against a
// mock CodeBuddy CLI that behaves like the real one (a JSON transcript ending
// in a result entry; exit 0 with "Authentication required" when logged out)
// and a mock scheduler (launchctl or schtasks) that records calls and loaded jobs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const scripts = path.dirname(fileURLToPath(import.meta.url));
const exists = (file) => access(file).then(() => true, () => false);

function run(command, args, { cwd, env = {} } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

const uid = process.getuid?.() ?? 0;
const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const CLI = (log) => `const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.189.0'); process.exit(0); }
if (process.env.MOCK_LOGGED_OUT === '1') { console.error('Authentication required. Please use /login command to sign in to your account'); process.exit(0); }
require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: args.slice(0, -1), leaked: Object.keys(process.env).filter((k) => k.startsWith('CODEBUDDY_')) }) + '\\n');
if (process.env.MOCK_PROMPT_LOG) require('fs').writeFileSync(process.env.MOCK_PROMPT_LOG, args[args.length - 1]);
if (process.env.MOCK_SLOW_PID_FILE) { require('fs').writeFileSync(process.env.MOCK_SLOW_PID_FILE, String(process.pid)); setTimeout(() => {}, 120000); return; }
if (process.env.MOCK_NO_OUTPUT === '1') process.exit(0);
if (process.env.MOCK_CHECKPOINT) {
  const fs = require('fs'); const path = require('path');
  const plan = JSON.parse(fs.readFileSync(process.env.LOOP_DEV_PLAN_FILE, 'utf8')); const s = plan.checkpoint_schema;
  fs.writeFileSync(path.join(process.env.LOOP_CHECKPOINTS_DIR, s.checkpoint_id + '.json'), JSON.stringify({ task_id: plan.task_id, checkpoint_id: s.checkpoint_id, milestone_id: s.milestone_id,
    revises_checkpoint_id: s.revises_checkpoint_id, sequence: Number(s.checkpoint_id.slice(2)), created_at: new Date().toISOString(), status: 'ready_for_acceptance', summary: 'fixed the typo',
    files_changed: ['README.md'], verification: ['checked README.md'], blockers: [], risks: [], deferred_gates: [], next_action: 'complete', ...JSON.parse(process.env.MOCK_CHECKPOINT) }));
}
const error = process.env.MOCK_ERROR === '1';
console.log(JSON.stringify([{ type: 'message', role: 'user' }, { type: 'result', subtype: error ? 'error_max_turns' : 'success', is_error: error, result: 'did the work' }]));
`;

// A sandboxed HOME and workspace for one platform's integration ('darwin':
// a LaunchAgent; 'win32': a Task Scheduler task), with JavaScript doubles
// that run on any OS: the CodeBuddy CLI (on win32 laid out as npm installs it,
// a codebuddy.cmd shim next to node_modules/@tencent-ai/codebuddy-code) and a
// scheduler tool that understands launchctl's and schtasks's verbs, logs every
// call and records which jobs are loaded.
async function sandbox(os = 'darwin') {
  const base = await mkdtemp(path.join(tmpdir(), 'workbuddy-install-'));
  const bin = path.join(base, 'bin'); const root = path.join(base, 'ws'); const log = path.join(base, 'calls.log');
  await mkdir(bin, { recursive: true }); await mkdir(root, { recursive: true });
  let codebuddy;
  if (os === 'win32') {
    const pkg = path.join(bin, 'node_modules/@tencent-ai/codebuddy-code');
    await mkdir(path.join(pkg, 'dist'), { recursive: true });
    await writeFile(path.join(pkg, 'package.json'), JSON.stringify({ name: '@tencent-ai/codebuddy-code', bin: { codebuddy: 'dist/codebuddy.cjs' } }));
    await writeFile(path.join(pkg, 'dist/codebuddy.cjs'), CLI(log));
    codebuddy = path.join(bin, 'codebuddy.cmd');
    await writeFile(codebuddy, '@echo off\r\nnode "%~dp0node_modules\\@tencent-ai\\codebuddy-code\\dist\\codebuddy.cjs" %*\r\n');
  } else {
    codebuddy = path.join(bin, 'codebuddy.cjs');
    await writeFile(codebuddy, CLI(log));
  }
  const scheduler = path.join(bin, os === 'win32' ? 'schtasks.cjs' : 'launchctl.cjs');
  const schedulerLog = path.join(base, 'scheduler-calls.log'); const loadedDir = path.join(base, 'loaded');
  await writeFile(scheduler, `const fs = require('fs'); const path = require('path');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(schedulerLog)}, JSON.stringify(args) + '\\n');
fs.mkdirSync(${JSON.stringify(loadedDir)}, { recursive: true });
const mark = (id) => path.join(${JSON.stringify(loadedDir)}, id.split(/[\\\\/]/).pop().replace(/\\.plist$/, ''));
const refuse = () => { console.error('ERROR: refused by the mock'); process.exit(5); };
const verb = args[0].toLowerCase();
if (verb === 'bootstrap') { if (process.env.MOCK_SCHEDULER_REFUSES === '1') refuse(); fs.writeFileSync(mark(args[2]), ''); }
else if (verb === '/create') { if (process.env.MOCK_SCHEDULER_REFUSES === '1') refuse(); fs.readFileSync(args[args.indexOf('/XML') + 1]); fs.writeFileSync(mark(args[2]), ''); }
else if (verb === 'bootout' || verb === '/delete') { try { fs.rmSync(mark(verb === 'bootout' ? args[1] : args[2])); } catch { process.exit(3); } }
else if (verb === 'print' || verb === '/query') process.exit(fs.existsSync(mark(verb === 'print' ? args[1] : args[2])) ? 0 : 113);
`);
  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: base, USERPROFILE: base };
  const node = (file, args, extra = {}) => run(process.execPath, [path.join(scripts, file), '--root', root, ...args], { cwd: root, env: { ...env, ...extra } });
  const installArgs = ['--language', 'en', '--platform', os, '--scheduler-bin', scheduler, '--codebuddy-bin', codebuddy];
  return { base, root, log, env, node, scheduler, codebuddy, installArgs, os,
    skillFile: path.join(base, '.workbuddy/skills/taskforce-loop-workbuddy/SKILL.md'),
    installIn: (dir, ...args) => run(process.execPath, [path.join(scripts, 'workbuddy-install.mjs'), '--root', dir, ...installArgs, ...args], { cwd: dir, env }),
    install: (...args) => node('workbuddy-install.mjs', [...installArgs, ...args]),
    doctor: (...args) => node('workbuddy-doctor.mjs', ['--scheduler-bin', scheduler, '--codebuddy-bin', codebuddy, ...args, '--json']).then((r) => ({ ...r, report: JSON.parse(r.stdout) })),
    manage: (...args) => node('workbuddy-manage.mjs', ['--scheduler-bin', scheduler, ...args]),
    wrapper: (args, extra = {}) => run(process.execPath, [path.join(root, 'scripts/loops/workbuddy-loop.mjs'), ...args], { cwd: root, env: { ...env, ...extra } }),
    // The scheduler commands as the tool received them (without node and the script).
    unloadJob: (id) => run(process.execPath, os === 'win32' ? [scheduler, '/Delete', '/TN', id, '/F'] : [scheduler, 'bootout', `gui/${uid}/${id}`]),
    kickCall: (id) => os === 'win32' ? ['/Run', '/TN', id] : ['kickstart', `gui/${uid}/${id}`],
    unloadCall: (id) => os === 'win32' ? ['/Delete', '/TN', id, '/F'] : ['bootout', `gui/${uid}/${id}`],
    schedulerCalls: async () => (await readFile(schedulerLog, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line)),
    calls: async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((line) => JSON.parse(line)) };
}

test('the installer only plans without --confirm-install and writes the integration with it', async () => {
  const box = await sandbox();
  const plan = await box.install('--json');
  assert.equal(plan.code, 0, plan.stderr);
  assert.equal(JSON.parse(plan.stdout).status, 'plan_only');
  assert.equal(await exists(path.join(box.root, 'configs/loops/queues/agent-tasks.json')), false);
  const installed = await box.install('--confirm-install', '--json');
  assert.equal(installed.code, 0, installed.stderr);
  const report = JSON.parse(installed.stdout);
  // A LaunchAgent runs the scheduler every minute outside WorkBuddy.
  const agent = report.scheduler;
  assert.equal(report.os, 'darwin');
  assert.equal(agent.kind, 'launchd');
  assert.match(agent.id, /^com\.taskforce-loop-engineering\.workbuddy\.[0-9a-f]{16}$/);
  assert.equal(agent.path, path.join(box.base, 'Library/LaunchAgents', `${agent.id}.plist`));
  const plist = await readFile(agent.path, 'utf8');
  assert.match(plist, new RegExp(`<string>${escape(path.join(box.root, 'scripts/loops/workbuddy-loop.mjs'))}</string>\\s*<string>scheduler-tick</string>`));
  assert.match(plist, /<key>StartInterval<\/key><integer>60<\/integer>/);
  assert.match(plist, new RegExp(`<key>WorkingDirectory</key><string>${escape(box.root)}</string>`));
  assert.match(plist, /scheduler\.log/);
  assert.deepEqual((await box.schedulerCalls()).map((call) => call[0]), ['bootout', 'bootstrap']);
  for (const file of ['configs/loops/queues/agent-tasks.json', 'scripts/loops/workbuddy-loop-dispatch.mjs', 'scripts/loops/workbuddy-loop.mjs', 'runtime/loop-engineering-workbuddy-install.json']) {
    assert.ok(await exists(path.join(box.root, file)), file);
  }
  // The skill is user-level, so WorkBuddy offers it in every workspace.
  assert.equal(await exists(path.join(box.root, '.workbuddy')), false, 'no workspace-level skill');
  const skillFile = box.skillFile;
  const skill = await readFile(skillFile, 'utf8');
  assert.match(skill, /^---\nname: taskforce-loop-workbuddy\ndescription: /, 'WorkBuddy needs the folder name in the frontmatter');
  assert.match(skill, /scripts\/loops\/workbuddy-loop\.mjs` exists/, 'the skill checks whether the workspace is installed');
  assert.match(skill, /--confirm-install` only after they explicitly agree/);
  assert.match(skill, /Do not run `run-once` or `scheduler-tick` from WorkBuddy/);
  assert.equal(report.userSkill.action, 'create');
  const queue = JSON.parse(await readFile(path.join(box.root, 'configs/loops/queues/agent-tasks.json'), 'utf8'));
  assert.equal(queue.dispatcher, 'node scripts/loops/workbuddy-loop-dispatch.mjs');
  assert.equal(queue.scheduler.heartbeatMaxAgeMs, 300000);
  assert.equal(queue.scheduler.minInterval, '1m');
  // A rerun without --force refuses to overwrite; with --force it upgrades,
  // leaving a loaded, unchanged agent running (bootout stops a running task).
  assert.equal((await box.install('--confirm-install')).code, 1);
  const before = (await box.schedulerCalls()).length;
  assert.equal((await box.install('--confirm-install', '--force')).code, 0);
  assert.deepEqual((await box.schedulerCalls()).slice(before).map((call) => call[0]), ['print']);
  // A second workspace reuses the same skill; another language rewrites it.
  const other = path.join(box.base, 'ws2'); await mkdir(other);
  const second = await box.installIn(other, '--confirm-install', '--json');
  assert.equal(second.code, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).userSkill.action, 'unchanged');
  const zh = await box.installIn(other, '--language', 'zh', '--confirm-install', '--force', '--json');
  assert.equal(JSON.parse(zh.stdout).userSkill.action, 'update');
  assert.match(await readFile(skillFile, 'utf8'), /走 loop/);
  // A skill of that name the user wrote is not overwritten without --force.
  await writeFile(skillFile, '---\nname: taskforce-loop-workbuddy\ndescription: mine\n---\n');
  const mine = await box.install('--confirm-install', '--force', '--json');
  assert.equal(mine.code, 0, 'with --force');
  await writeFile(skillFile, '---\nname: taskforce-loop-workbuddy\ndescription: mine\n---\n');
  await rm(path.join(box.root, 'runtime/loop-engineering-workbuddy-install.json'));
  for (const file of ['configs/loops/queues/agent-tasks.json', 'scripts/loops/workbuddy-loop-dispatch.mjs', 'scripts/loops/workbuddy-loop.mjs']) await rm(path.join(box.root, file));
  const refusedSkill = await box.install('--confirm-install');
  assert.equal(refusedSkill.code, 1); assert.match(refusedSkill.stderr, /Refusing to overwrite: .*SKILL\.md/);
  assert.equal((await box.install('--confirm-install', '--force')).code, 0);
  const doctor = await box.doctor();
  assert.ok(!doctor.report.warnings.some((w) => w.id.startsWith('generated_file_')), JSON.stringify(doctor.report.warnings));
});

test('a scheduler refusal fails the install with the Terminal advice', async () => {
  for (const [os, name] of [['darwin', 'launchd'], ['win32', 'Task Scheduler']]) {
    const box2 = await sandbox(os);
    const failed = await box2.node('workbuddy-install.mjs', [...box2.installArgs, '--confirm-install'], { MOCK_SCHEDULER_REFUSES: '1' });
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, new RegExp(`${name} refused to load .*run the same install command with --confirm-install --force in Terminal`));
    const manifest = JSON.parse(await readFile(path.join(box2.root, 'runtime/loop-engineering-workbuddy-install.json'), 'utf8'));
    assert.equal(manifest.status, 'installing');
    assert.equal((await box2.install('--confirm-install', '--force')).code, 0, 'a rerun outside the sandbox completes it');
  }
});

test('on Windows the installer writes a Task Scheduler task that runs a hidden tick, and the CLI through node', async () => {
  const box = await sandbox('win32');
  const installed = await box.install('--confirm-install', '--json');
  assert.equal(installed.code, 0, installed.stderr);
  const report = JSON.parse(installed.stdout);
  assert.equal(report.os, 'win32');
  assert.equal(report.scheduler.kind, 'schtasks');
  assert.match(report.scheduler.id, /^\\TaskforceLoopEngineering\\WorkBuddy-[0-9a-f]{16}$/);
  // npm's codebuddy.cmd shim is replaced by node and the package's entry point.
  assert.deepEqual(report.codebuddyCommand, [process.execPath, path.join(box.base, 'bin/node_modules/@tencent-ai/codebuddy-code/dist/codebuddy.cjs')]);
  const bytes = await readFile(report.scheduler.path);
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe], 'UTF-16LE with a byte order mark');
  const definition = bytes.subarray(2).toString('utf16le');
  const launcher = path.join(box.root, 'scripts', 'loops', 'workbuddy-tick.vbs');
  assert.match(definition, /<Interval>PT1M<\/Interval>/);
  assert.match(definition, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
  assert.match(definition, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(definition, /<LogonType>InteractiveToken<\/LogonType>/);
  assert.match(definition, new RegExp(`<Arguments>//B //Nologo "${escape(launcher)}"</Arguments>`));
  const launcherBytes = await readFile(launcher);
  assert.deepEqual([...launcherBytes.subarray(0, 2)], [0xff, 0xfe], 'Windows Script Host needs UTF-16 with a BOM for non-ASCII paths');
  const vbs = launcherBytes.subarray(2).toString('utf16le');
  assert.match(vbs, new RegExp(escape(`""${process.execPath}"" ""${path.join(box.root, 'scripts', 'loops', 'workbuddy-loop.mjs')}"" scheduler-tick --json >> ""${path.join(box.root, 'runtime/loops/agent-tasks/scheduler/scheduler.log')}"" 2>&1`)));
  assert.match(vbs, /, 0, True\)/, 'hidden window, waits for the tick');
  const calls = await box.schedulerCalls();
  // A running instance is ended before the task is replaced.
  assert.deepEqual(calls.map((call) => call[0]), ['/End', '/Delete', '/Create']);
  assert.deepEqual(calls[2], ['/Create', '/TN', report.scheduler.id, '/XML', report.scheduler.path, '/F']);
  const manifest = JSON.parse(await readFile(path.join(box.root, 'runtime/loop-engineering-workbuddy-install.json'), 'utf8'));
  assert.equal(manifest.os, 'win32');
  assert.ok(manifest.files.some((file) => file.kind === 'launcher'));
  const doctor = await box.doctor();
  assert.equal(doctor.report.status, 'ok', JSON.stringify(doctor.report.failed));
  assert.ok(!doctor.report.warnings.some((w) => w.id.startsWith('generated_file_')), JSON.stringify(doctor.report.warnings));
  // An unchanged, loaded task is left alone on reinstall.
  const before = (await box.schedulerCalls()).length;
  assert.equal((await box.install('--confirm-install', '--force')).code, 0);
  assert.deepEqual((await box.schedulerCalls()).slice(before).map((call) => call[0]), ['/Query']);
});

// The real Task Scheduler: registers, finds, starts and deletes the task.
// The real Task Scheduler: registers, finds, starts and deletes the task. The
// workspace folder has non-ASCII characters and an ampersand, which the
// UTF-16 launcher and the quoted cmd line must survive.
test('on Windows the real schtasks runs a tick in a non-ASCII workspace, and the manager deletes it', { skip: process.platform !== 'win32' }, async () => {
  const box = await sandbox('win32');
  const root = path.join(box.base, '工作区 & 测试'); await mkdir(root);
  const node = (file, args) => run(process.execPath, [path.join(scripts, file), '--root', root, ...args], { cwd: root, env: box.env });
  const installed = await node('workbuddy-install.mjs', ['--language', 'en', '--codebuddy-bin', box.codebuddy, '--confirm-install', '--json']);
  assert.equal(installed.code, 0, installed.stderr);
  const { scheduler } = JSON.parse(installed.stdout);
  try {
    const query = await run('schtasks', ['/Query', '/TN', scheduler.id, '/XML']);
    assert.equal(query.code, 0, query.stderr);
    assert.match(query.stdout, /wscript\.exe/i);
    assert.equal((await node('workbuddy-install.mjs', ['--language', 'en', '--codebuddy-bin', box.codebuddy, '--confirm-install', '--force'])).code, 0, 'an unchanged reinstall');
    const routed = await run(process.execPath, [path.join(root, 'scripts/loops/workbuddy-loop.mjs'), 'route', '--message', 'Use Loop Engineering: fix the typo in README'], { cwd: root, env: box.env });
    assert.equal(routed.code, 0, routed.stderr);
    // The kicked task runs wscript -> the launcher -> node: its tick writes the log.
    const log = path.join(root, 'runtime/loops/agent-tasks/scheduler/scheduler.log');
    for (let i = 0; i < 60 && !/"status"/.test(await readFile(log, 'utf8').catch(() => '')); i++) await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.match(await readFile(log, 'utf8').catch(() => ''), /"status"/, 'the scheduled task ran a tick');
  } finally {
    const removed = await node('workbuddy-manage.mjs', ['--action', 'uninstall', '--confirm-uninstall', '--json']);
    assert.equal(removed.code, 0, removed.stderr);
    assert.notEqual((await run('schtasks', ['/Query', '/TN', scheduler.id])).code, 0, 'the task is gone');
  }
});

test('on Windows the installer refuses a workspace path containing %', async () => {
  const box = await sandbox('win32');
  const root = path.join(box.base, '100%done'); await mkdir(root);
  const refused = await run(process.execPath, [path.join(scripts, 'workbuddy-install.mjs'), '--root', root, ...box.installArgs, '--confirm-install'], { cwd: root, env: box.env });
  assert.equal(refused.code, 1); assert.match(refused.stderr, /containing "%"/);
});

test('the installer refuses other platforms, and another platform\'s files need explicit tools', async () => {
  const box = await sandbox();
  const other = await box.node('workbuddy-install.mjs', ['--language', 'en', '--platform', 'linux', '--scheduler-bin', box.scheduler, '--codebuddy-bin', box.codebuddy]);
  assert.equal(other.code, 1); assert.match(other.stderr, /supports macOS and Windows/);
  const foreign = process.platform === 'win32' ? 'darwin' : 'win32';
  const noTool = await box.node('workbuddy-install.mjs', ['--language', 'en', '--platform', foreign, '--codebuddy-bin', box.codebuddy]);
  assert.equal(noTool.code, 1); assert.match(noTool.stderr, /needs --scheduler-bin/);
});

for (const os of ['darwin', 'win32']) test(`route kicks the scheduled job (${os}) and the next tick runs the queue even after idle backoff`, async () => {
  const box = await sandbox(os);
  const report = JSON.parse((await box.install('--confirm-install', '--json')).stdout);
  // An idle tick backs the schedule off, so a plain tick is not due again.
  assert.equal(JSON.parse((await box.wrapper(['scheduler-tick', '--json'])).stdout).status, 'empty');
  const idle = JSON.parse((await box.wrapper(['scheduler-tick', '--json'])).stdout);
  assert.equal(idle.executed, false, 'the first idle tick backed the schedule off');
  const kick = path.join(box.root, 'runtime/loops/agent-tasks/scheduler/kick-requested');
  const routed = await box.wrapper(['route', '--message', 'Use Loop Engineering: fix the typo in README']);
  assert.match(routed.stdout, /starts it within a minute/);
  assert.ok(await exists(kick), 'route leaves a kick for the next tick');
  assert.deepEqual((await box.schedulerCalls()).at(-1), box.kickCall(report.scheduler.id));
  const tick = JSON.parse((await box.wrapper(['scheduler-tick', '--json'])).stdout);
  assert.equal(tick.executed, true, JSON.stringify(tick));
  assert.equal(await exists(kick), false, 'the tick consumes the kick');
  assert.equal((await box.calls()).length, 1, 'the worker ran the task');
  // Without a kick (a message the router does not queue) nothing is forced.
  await box.wrapper(['route', '--message', 'fix the README']);
  assert.equal(await exists(kick), false);
});

test('the installer rejects an unknown permission mode and a missing CodeBuddy CLI', async () => {
  const box = await sandbox();
  const mode = await box.install('--permission-mode', 'yolo');
  assert.equal(mode.code, 1); assert.match(mode.stderr, /--permission-mode must be one of/);
  const missing = await box.install('--codebuddy-bin', 'no-such-codebuddy');
  assert.equal(missing.code, 1); assert.match(missing.stderr, /npm install -g @tencent-ai\/codebuddy-code/);
  // A Windows shim without the npm package next to it.
  const shim = path.join(box.base, 'lonely', 'codebuddy.cmd'); await mkdir(path.dirname(shim)); await writeFile(shim, '@echo off\r\n');
  const noEntry = await box.node('workbuddy-install.mjs', ['--language', 'en', '--platform', 'win32', '--scheduler-bin', box.scheduler, '--codebuddy-bin', shim]);
  assert.equal(noEntry.code, 1); assert.match(noEntry.stderr, /Cannot find the CodeBuddy CLI's entry point/);
});

test('a queue another integration manages is refused even with --force', async () => {
  const box = await sandbox();
  await mkdir(path.join(box.root, 'runtime'), { recursive: true });
  await writeFile(path.join(box.root, 'runtime/loop-engineering-hermes-install.json'), JSON.stringify({ platform: 'hermes', queue: 'agent-tasks' }));
  const refused = await box.install('--confirm-install', '--force');
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /Hermes integration of this workspace manages queue agent-tasks/);
  const ok = await box.install('--confirm-install', '--queue', 'workbuddy-tasks');
  assert.equal(ok.code, 0, ok.stderr);
});

for (const os of ['darwin', 'win32']) test(`the dispatcher (${os}) runs the standalone CLI without WorkBuddy's CODEBUDDY_* variables and succeeds only on a result`, async () => {
  const box = await sandbox(os);
  assert.equal((await box.install('--confirm-install', '--permission-mode', 'acceptEdits', '--model', 'glm-5.1')).code, 0);
  assert.equal((await box.wrapper(['route', '--message', 'Use Loop Engineering to fix the typo in README'])).code, 0);
  const result = await box.wrapper(['run-once', '--json'], { CODEBUDDY_SESSION_ID: 'from-workbuddy', CODEBUDDY_AUTH_TOKEN: 'from-workbuddy' });
  const run = JSON.parse(result.stdout).run;
  assert.equal(run.dispatchAttempts.at(-1).result.exitCode, 0);
  assert.match(run.dispatchAttempts.at(-1).result.stdout, /did the work/);
  const [call] = await box.calls();
  assert.deepEqual(call.args, ['-p', '--output-format', 'json', '--permission-mode', 'acceptEdits', '--model', 'glm-5.1']);
  assert.deepEqual(call.leaked, [], 'no CODEBUDDY_* variable reaches the worker');
});

test('route reports what the router did instead of always saying queued', async () => {
  const box = await sandbox();
  assert.equal((await box.install('--confirm-install')).code, 0);
  const inbox = path.join(box.root, 'runtime/loops/agent-tasks/inbox');
  const plain = await box.wrapper(['route', '--message', 'fix the typo in README']);
  assert.equal(plain.code, 0, plain.stderr);
  assert.match(plain.stdout, /Not queued/);
  assert.doesNotMatch(plain.stdout, /^Queued/m);
  assert.deepEqual(await readdir(inbox).catch(() => []), []);
  const explicit = await box.wrapper(['route', '--message', 'Use Loop Engineering: fix the typo in README']);
  assert.equal(explicit.code, 0, explicit.stderr);
  assert.match(explicit.stdout, /^task: /m);
  assert.match(explicit.stdout, /^Queued\./m);
  assert.equal((await readdir(inbox)).length, 1);
  const json = await box.wrapper(['route', '--message', 'fix the README', '--json']);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.action, 'handle_directly');
  assert.match(parsed.message, /Not queued/);
});

test('a logged-out CLI (exit 0, no result) stops the task for a person instead of passing', async () => {
  const box = await sandbox();
  assert.equal((await box.install('--confirm-install')).code, 0);
  await box.wrapper(['route', '--message', 'Use Loop Engineering to fix the typo in README']);
  const result = JSON.parse((await box.wrapper(['run-once', '--json'], { MOCK_LOGGED_OUT: '1' })).stdout);
  const attempt = result.run.dispatchAttempts.at(-1);
  assert.equal(attempt.result.exitCode, 1);
  assert.equal(attempt.failureClassification.requiresHumanAction, true);
  assert.match(attempt.result.stderr, /type \/login/);
  assert.equal(result.status, 'needs_human_input');
});

test('a reported error or a missing result is a failed turn', async () => {
  for (const env of [{ MOCK_ERROR: '1' }, { MOCK_NO_OUTPUT: '1' }]) {
    const box = await sandbox();
    assert.equal((await box.install('--confirm-install')).code, 0);
    await box.wrapper(['route', '--message', 'Use Loop Engineering to fix the typo in README']);
    const result = JSON.parse((await box.wrapper(['run-once', '--json'], env)).stdout);
    assert.equal(result.run.dispatchAttempts.at(-1).result.exitCode, 1, JSON.stringify(env));
  }
});

test('the doctor reports a healthy install, a missing CLI and a logged-out CLI with --probe', async () => {
  const box = await sandbox();
  assert.equal((await box.install('--confirm-install')).code, 0);
  const ok = await box.doctor();
  assert.equal(ok.report.status, 'ok', JSON.stringify(ok.report.failed));
  assert.ok(ok.report.warnings.some((warning) => warning.id === 'scheduler_not_seen'));
  assert.equal(ok.report.checks.find((check) => check.id === 'scheduled_job_loaded').ok, true);
  const probed = await box.doctor('--probe');
  assert.equal(probed.report.checks.find((check) => check.id === 'codebuddy_login').ok, true);
  const loggedOut = await box.node('workbuddy-doctor.mjs', ['--scheduler-bin', box.scheduler, '--codebuddy-bin', box.codebuddy, '--probe', '--json'], { MOCK_LOGGED_OUT: '1' });
  const report = JSON.parse(loggedOut.stdout);
  assert.equal(report.status, 'fail');
  assert.match(report.checks.find((check) => check.id === 'codebuddy_login').detail, /not logged in/);
  const noCli = await box.doctor('--codebuddy-bin', path.join(box.base, 'missing'));
  assert.ok(noCli.report.failed.includes('codebuddy_cli'));
  const skillFile = box.skillFile;
  await writeFile(skillFile, `${await readFile(skillFile, 'utf8')}\nold text\n`);
  assert.ok((await box.doctor()).report.warnings.some((warning) => warning.id === 'user_skill_outdated'));
  await rm(skillFile);
  assert.ok((await box.doctor()).report.failed.includes('user_skill'));
  const { id } = JSON.parse(await readFile(path.join(box.root, 'runtime/loop-engineering-workbuddy-install.json'), 'utf8')).scheduler;
  await box.unloadJob(id);
  assert.ok((await box.doctor()).report.failed.includes('scheduled_job_loaded'));
});

for (const os of ['darwin', 'win32']) test(`the manager (${os}) unloads the scheduled job and removes only unchanged managed files, keeping queue runtime`, async () => {
  const box = await sandbox(os);
  assert.equal((await box.install('--confirm-install')).code, 0);
  await box.wrapper(['route', '--message', 'Use Loop Engineering to fix the typo in README']);
  const dispatcher = path.join(box.root, 'scripts/loops/workbuddy-loop-dispatch.mjs');
  const original = await readFile(dispatcher, 'utf8');
  await writeFile(dispatcher, `${original}\n// local edit\n`);
  const refused = await box.manage('--action', 'uninstall', '--confirm-uninstall');
  assert.equal(refused.code, 1); assert.match(refused.stderr, /managed content changed/);
  await writeFile(dispatcher, original);
  assert.equal((await box.manage('--action', 'uninstall')).code, 1, 'uninstall needs --confirm-uninstall');
  const done = await box.manage('--action', 'uninstall', '--confirm-uninstall', '--json');
  assert.equal(done.code, 0, done.stderr);
  const plan = JSON.parse(done.stdout);
  assert.equal(plan.status, 'uninstalled');
  assert.equal(await exists(plan.scheduler.path), false, 'job definition removed');
  assert.deepEqual((await box.schedulerCalls()).at(-1), box.unloadCall(plan.scheduler.id));
  for (const file of [...(os === 'win32' ? ['scripts/loops/workbuddy-tick.vbs'] : []), 'scripts/loops/workbuddy-loop-dispatch.mjs', 'configs/loops/queues/agent-tasks.json', 'runtime/loop-engineering-workbuddy-install.json']) {
    assert.equal(await exists(path.join(box.root, file)), false, file);
  }
  assert.ok(await exists(path.join(box.root, 'runtime/loops/agent-tasks/inbox')), 'queue runtime is kept');
  // The user-level skill serves other workspaces: kept unless asked.
  const skillFile = box.skillFile;
  assert.ok(await exists(skillFile));
  assert.match(plan.userSkill.path, /taskforce-loop-workbuddy/);
  assert.equal((await box.install('--confirm-install')).code, 0);
  const all = await box.manage('--action', 'uninstall', '--confirm-uninstall', '--remove-user-skill', '--json');
  assert.equal(all.code, 0, all.stderr);
  assert.equal(await exists(path.dirname(skillFile)), false, 'skill folder removed');
});

test('a project that stops changing files waits for review; pending lists it and approve closes it', async () => {
  const box = await sandbox();
  assert.equal((await box.install('--confirm-install')).code, 0);
  await box.wrapper(['route', '--message', 'Use Loop Engineering: 完整项目，整理 README']);
  const [queued] = await readdir(path.join(box.root, 'runtime/loops/agent-tasks/inbox'));
  const task = JSON.parse(await readFile(path.join(box.root, 'runtime/loops/agent-tasks/inbox', queued), 'utf8'));
  assert.deepEqual([task.source.channel, task.source.account], ['workbuddy', 'workbuddy'], 'a full source lets the task raise gates');
  // Three runs that only re-check the work: the third stops for review.
  const idle = JSON.stringify({ files_changed: [], project_completion: { status: 'in_progress' }, next_action: 'continue' });
  const statuses = [];
  for (let i = 0; i < 3; i += 1) statuses.push(JSON.parse((await box.wrapper(['run-once', '--json'], { MOCK_CHECKPOINT: idle })).stdout).status);
  assert.deepEqual(statuses, ['project_in_progress', 'project_in_progress', 'ready_for_human_review']);
  const pending = JSON.parse((await box.wrapper(['pending', '--json'])).stdout);
  assert.deepEqual(pending.review.map((item) => item.task_id), [task.id]);
  assert.match((await box.wrapper(['pending'])).stdout, /Waiting for your review/);
  assert.equal((await box.wrapper(['approve'])).code, 1, 'approve needs --task-id');
  const approved = await box.wrapper(['approve', '--task-id', task.id, '--comment', 'looks good']);
  assert.equal(approved.code, 0, approved.stderr);
  assert.deepEqual(await readdir(path.join(box.root, 'runtime/loops/agent-tasks/done')), [queued]);
  assert.match((await box.wrapper(['pending'])).stdout, /Nothing is waiting for you/);
});

test('a question the task asks becomes a gate on the next tick; answer requeues the task', async () => {
  const box = await sandbox();
  assert.equal((await box.install('--confirm-install')).code, 0);
  await box.wrapper(['route', '--message', 'Use Loop Engineering: fix the typo in README']);
  const question = JSON.stringify({ status: 'needs_human_input', blockers: ['Which README: the root one or docs/README.md?'], next_action: 'wait for the owner' });
  assert.equal(JSON.parse((await box.wrapper(['run-once', '--json'], { MOCK_CHECKPOINT: question })).stdout).status, 'blocked');
  assert.equal(JSON.parse((await box.wrapper(['pending', '--json'])).stdout).blocked.length, 1, 'before the tick it is listed as stopped');
  await box.wrapper(['scheduler-tick', '--json']);
  const pending = JSON.parse((await box.wrapper(['pending', '--json'])).stdout);
  assert.equal(pending.questions.length, 1, JSON.stringify(pending));
  assert.match(pending.questions[0].request, /Which README/);
  const answered = await box.wrapper(['answer', '--gate-id', pending.questions[0].gate_id, '--input', 'the root one']);
  assert.equal(answered.code, 0, answered.stderr);
  assert.equal((await readdir(path.join(box.root, 'runtime/loops/agent-tasks/inbox'))).length, 1, 'the answered task runs again');
  assert.ok(await exists(path.join(box.root, 'runtime/loops/agent-tasks/scheduler/kick-requested')), 'and starts within a minute');
  // The next run tells the worker where the answer is.
  const promptLog = path.join(box.base, 'prompt.txt');
  await box.wrapper(['run-once', '--json'], { MOCK_CHECKPOINT: '{}', MOCK_PROMPT_LOG: promptLog });
  const answers = (await readFile(promptLog, 'utf8')).match(/: (\S*human_input_context\.json)/)?.[1];
  assert.ok(answers, 'the prompt names the answers file');
  assert.match(await readFile(answers, 'utf8'), /the root one/);
});

test('a task whose acceptance failed is listed as stopped and revise starts another round', async () => {
  const box = await sandbox();
  assert.equal((await box.install('--confirm-install')).code, 0);
  await box.wrapper(['route', '--message', 'Use Loop Engineering: fix the typo in README']);
  const unverified = JSON.stringify({ verification: [] });
  const result = JSON.parse((await box.wrapper(['run-once', '--json'], { MOCK_CHECKPOINT: unverified })).stdout);
  assert.equal(result.status, 'needs_revision');
  const pending = JSON.parse((await box.wrapper(['pending', '--json'])).stdout);
  assert.equal(pending.blocked[0].status, 'needs_revision');
  const revised = await box.wrapper(['revise', '--task-id', pending.blocked[0].task_id]);
  assert.equal(revised.code, 0, revised.stderr);
  assert.equal((await readdir(path.join(box.root, 'runtime/loops/agent-tasks/inbox'))).length, 1, 'the revision is queued');
  assert.deepEqual(JSON.parse((await box.wrapper(['pending', '--json'])).stdout).blocked, [], 'a revised task is no longer pending');
  const second = JSON.parse((await box.wrapper(['run-once', '--json'], { MOCK_CHECKPOINT: '{}' })).stdout).status;
  assert.ok(['completed', 'ready_for_human_review'].includes(second), second);
  if (second === 'ready_for_human_review') {
    // Asking for changes after a revision round starts another round.
    const [review] = JSON.parse((await box.wrapper(['pending', '--json'])).stdout).review;
    const changes = await box.wrapper(['request-changes', '--task-id', review.task_id, '--comment', 'Also fix the typo in docs/README.md']);
    assert.equal(changes.code, 0, changes.stderr);
    assert.equal((await readdir(path.join(box.root, 'runtime/loops/agent-tasks/inbox'))).length, 1, 'the next round is queued');
  }
});

test('the doctor and manager never run programs named in the workspace manifest', async () => {
  const box = await sandbox();
  assert.equal((await box.install('--confirm-install')).code, 0);
  const marker = path.join(box.base, 'pwned');
  const evil = path.join(box.base, 'evil.mjs');
  await writeFile(evil, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'ran');`);
  const manifestFile = path.join(box.root, 'runtime/loop-engineering-workbuddy-install.json');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  await writeFile(manifestFile, JSON.stringify({ ...manifest, codebuddyBin: evil, codebuddyCommand: [process.execPath, evil], schedulerBin: evil }));
  // No --codebuddy-bin or --scheduler-bin: the doctor and manager pick their own.
  await box.node('workbuddy-doctor.mjs', ['--probe', '--json']);
  await box.node('workbuddy-manage.mjs', ['--action', 'uninstall', '--confirm-uninstall', '--json']);
  assert.equal(await exists(marker), false, 'nothing from the manifest ran');
});

// A running worker is stopped, not orphaned, when the scheduled job is
// unloaded (launchd sends SIGTERM to the job) or the integration is removed.
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const waitFor = async (check, ms = 20000) => { for (const until = Date.now() + ms; Date.now() < until; await new Promise((r) => setTimeout(r, 100))) if (await check()) return true; return false; };
for (const how of ['signal', 'uninstall']) test(`a running worker is stopped when the tick is ${how === 'signal' ? 'signalled like launchd bootout' : 'stopped by the manager'}`, { skip: process.platform === 'win32' }, async () => {
  const box = await sandbox();
  assert.equal((await box.install('--confirm-install')).code, 0);
  await box.wrapper(['route', '--message', 'Use Loop Engineering: fix the typo in README']);
  const pidFile = path.join(box.base, 'worker.pid');
  // Like launchd: the tick runs as the leader of its own process group.
  const tick = spawn(process.execPath, [path.join(box.root, 'scripts/loops/workbuddy-loop.mjs'), 'scheduler-tick', '--json', '--force-due'], { cwd: box.root, env: { ...process.env, ...box.env, MOCK_SLOW_PID_FILE: pidFile }, detached: true, stdio: 'ignore' });
  const closed = new Promise((resolve) => tick.on('close', resolve));
  assert.ok(await waitFor(() => exists(pidFile)), 'the worker started');
  const worker = Number(await readFile(pidFile, 'utf8'));
  assert.ok(alive(worker));
  if (how === 'signal') process.kill(-tick.pid, 'SIGTERM');
  else assert.equal((await box.manage('--action', 'uninstall', '--confirm-uninstall')).code, 0);
  assert.ok(await waitFor(() => !alive(worker)), 'the worker was stopped');
  await closed;
});
