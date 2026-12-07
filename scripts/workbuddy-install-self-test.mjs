#!/usr/bin/env node
// WorkBuddy integration: installer, dispatcher, doctor and manager against a
// mock CodeBuddy CLI that behaves like the real one (a JSON transcript ending
// in a result entry; exit 0 with "Authentication required" when logged out).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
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

async function sandbox() {
  const base = await mkdtemp(path.join(tmpdir(), 'workbuddy-install-'));
  const bin = path.join(base, 'bin'); const root = path.join(base, 'ws'); const log = path.join(base, 'calls.log');
  await mkdir(bin, { recursive: true }); await mkdir(root, { recursive: true });
  await writeFile(path.join(bin, 'codebuddy'), `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.189.0'); process.exit(0); }
if (process.env.MOCK_LOGGED_OUT === '1') { console.error('Authentication required. Please use /login command to sign in to your account'); process.exit(0); }
require('fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args: args.slice(0, -1), leaked: Object.keys(process.env).filter((k) => k.startsWith('CODEBUDDY_')) }) + '\\n');
if (process.env.MOCK_NO_OUTPUT === '1') process.exit(0);
const error = process.env.MOCK_ERROR === '1';
console.log(JSON.stringify([{ type: 'message', role: 'user' }, { type: 'result', subtype: error ? 'error_max_turns' : 'success', is_error: error, result: 'did the work' }]));
`);
  await chmod(path.join(bin, 'codebuddy'), 0o755);
  const env = { PATH: `${bin}${path.delimiter}${process.env.PATH}`, HOME: base };
  const node = (file, args, extra = {}) => run(process.execPath, [path.join(scripts, file), '--root', root, ...args], { cwd: root, env: { ...env, ...extra } });
  return { base, root, log, env, node,
    install: (...args) => node('workbuddy-install.mjs', ['--language', 'en', ...args]),
    doctor: (...args) => node('workbuddy-doctor.mjs', [...args, '--json']).then((r) => ({ ...r, report: JSON.parse(r.stdout) })),
    manage: (...args) => node('workbuddy-manage.mjs', [...args]),
    wrapper: (args, extra = {}) => run(process.execPath, [path.join(root, 'scripts/loops/workbuddy-loop.mjs'), ...args], { cwd: root, env: { ...env, ...extra } }),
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
  assert.match(report.automation.instruction, /scheduler-tick --json/);
  // WorkBuddy runs a scheduled task at most once an hour.
  assert.match(report.automation.instruction, /every hour, run exactly/);
  assert.equal(report.automation.intervalHours, 1);
  for (const file of ['configs/loops/queues/agent-tasks.json', 'scripts/loops/workbuddy-loop-dispatch.mjs', 'scripts/loops/workbuddy-loop.mjs', 'runtime/loop-engineering-workbuddy-install.json']) {
    assert.ok(await exists(path.join(box.root, file)), file);
  }
  // The skill is user-level, so WorkBuddy offers it in every workspace.
  assert.equal(await exists(path.join(box.root, '.workbuddy')), false, 'no workspace-level skill');
  const skillFile = path.join(box.base, '.workbuddy/skills/taskforce-loop-workbuddy/SKILL.md');
  const skill = await readFile(skillFile, 'utf8');
  assert.match(skill, /^---\nname: taskforce-loop-workbuddy\ndescription: /, 'WorkBuddy needs the folder name in the frontmatter');
  assert.match(skill, /scripts\/loops\/workbuddy-loop\.mjs` exists/, 'the skill checks whether the workspace is installed');
  assert.match(skill, /--confirm-install` only after they explicitly agree/);
  assert.equal(report.userSkill.action, 'create');
  const queue = JSON.parse(await readFile(path.join(box.root, 'configs/loops/queues/agent-tasks.json'), 'utf8'));
  assert.equal(queue.dispatcher, 'node scripts/loops/workbuddy-loop-dispatch.mjs');
  assert.equal(queue.scheduler.heartbeatMaxAge, '3h', 'three missed hourly ticks before scheduler_missing');
  // A rerun without --force refuses to overwrite; with --force it upgrades.
  assert.equal((await box.install('--confirm-install')).code, 1);
  assert.equal((await box.install('--confirm-install', '--force')).code, 0);
  // A second workspace reuses the same skill; another language rewrites it.
  const other = path.join(box.base, 'ws2'); await mkdir(other);
  const second = await run(process.execPath, [path.join(scripts, 'workbuddy-install.mjs'), '--root', other, '--language', 'en', '--confirm-install', '--json'], { cwd: other, env: box.env });
  assert.equal(second.code, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).userSkill.action, 'unchanged');
  const zh = await run(process.execPath, [path.join(scripts, 'workbuddy-install.mjs'), '--root', other, '--language', 'zh', '--confirm-install', '--force', '--json'], { cwd: other, env: box.env });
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
  const slow = await box.install('--confirm-install', '--force', '--automation-hours', '2', '--json');
  assert.equal(slow.code, 0, slow.stderr);
  assert.match(JSON.parse(slow.stdout).automation.instruction, /every 2 hours/);
  assert.equal(JSON.parse(await readFile(path.join(box.root, 'configs/loops/queues/agent-tasks.json'), 'utf8')).scheduler.heartbeatMaxAge, '6h');
  const doctor = await box.doctor();
  assert.ok(!doctor.report.warnings.some((w) => w.id.startsWith('generated_file_')), JSON.stringify(doctor.report.warnings));
  const tooFast = await box.install('--automation-hours', '0');
  assert.equal(tooFast.code, 1); assert.match(tooFast.stderr, /--automation-hours must be an integer from 1 to 24/);
});

test('the installer rejects an unknown permission mode and a missing CodeBuddy CLI', async () => {
  const box = await sandbox();
  const mode = await box.install('--permission-mode', 'yolo');
  assert.equal(mode.code, 1); assert.match(mode.stderr, /--permission-mode must be one of/);
  const missing = await box.install('--codebuddy-bin', 'no-such-codebuddy');
  assert.equal(missing.code, 1); assert.match(missing.stderr, /npm install -g @tencent-ai\/codebuddy-code/);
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

test('the dispatcher runs the standalone CLI without WorkBuddy\'s CODEBUDDY_* variables and succeeds only on a result', async () => {
  const box = await sandbox();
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
  assert.ok(ok.report.warnings.some((warning) => warning.id === 'scheduled_task_not_seen'));
  const probed = await box.doctor('--probe');
  assert.equal(probed.report.checks.find((check) => check.id === 'codebuddy_login').ok, true);
  const loggedOut = await box.node('workbuddy-doctor.mjs', ['--probe', '--json'], { MOCK_LOGGED_OUT: '1' });
  const report = JSON.parse(loggedOut.stdout);
  assert.equal(report.status, 'fail');
  assert.match(report.checks.find((check) => check.id === 'codebuddy_login').detail, /not logged in/);
  const noCli = await box.doctor('--codebuddy-bin', path.join(box.base, 'missing'));
  assert.ok(noCli.report.failed.includes('codebuddy_cli'));
  const skillFile = path.join(box.base, '.workbuddy/skills/taskforce-loop-workbuddy/SKILL.md');
  await writeFile(skillFile, `${await readFile(skillFile, 'utf8')}\nold text\n`);
  assert.ok((await box.doctor()).report.warnings.some((warning) => warning.id === 'user_skill_outdated'));
  await rm(skillFile);
  assert.ok((await box.doctor()).report.failed.includes('user_skill'));
});

test('the manager removes only unchanged managed files, keeps queue runtime and names the scheduled task', async () => {
  const box = await sandbox();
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
  assert.match(plan.scheduledTask, /WorkBuddy scheduled task/);
  for (const file of ['scripts/loops/workbuddy-loop-dispatch.mjs', 'configs/loops/queues/agent-tasks.json', 'runtime/loop-engineering-workbuddy-install.json']) {
    assert.equal(await exists(path.join(box.root, file)), false, file);
  }
  assert.ok(await exists(path.join(box.root, 'runtime/loops/agent-tasks/inbox')), 'queue runtime is kept');
  // The user-level skill serves other workspaces: kept unless asked.
  const skillFile = path.join(box.base, '.workbuddy/skills/taskforce-loop-workbuddy/SKILL.md');
  assert.ok(await exists(skillFile));
  assert.match(plan.userSkill.path, /taskforce-loop-workbuddy/);
  assert.equal((await box.install('--confirm-install')).code, 0);
  const all = await box.manage('--action', 'uninstall', '--confirm-uninstall', '--remove-user-skill', '--json');
  assert.equal(all.code, 0, all.stderr);
  assert.equal(await exists(path.dirname(skillFile)), false, 'skill folder removed');
});
