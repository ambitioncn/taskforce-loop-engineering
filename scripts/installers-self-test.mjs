#!/usr/bin/env node
// Regression tests for the OpenClaw/Hermes installers sharing a workspace, the
// Hermes doctor's printed advice, and the Hermes smoke's default queue. Every
// run uses a temporary HOME/XDG_CONFIG_HOME and mock openclaw/hermes/systemctl
// binaries first on PATH.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = (name) => path.join(here, name);
const present = (file) => readFile(file).then(() => true, () => false);

function run(command, args, { env, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ code: 127, stdout, stderr: error.message }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

async function sandbox() {
  const base = await mkdtemp(path.join(tmpdir(), 'loop-installers-r4-'));
  const root = path.join(base, 'workspace'); const bin = path.join(base, 'bin'); const xdg = path.join(base, 'xdg');
  await mkdir(root, { recursive: true }); await mkdir(bin, { recursive: true });
  await writeFile(path.join(root, 'AGENTS.md'), '# Test workspace\n');
  const mocks = {
    systemctl: '#!/bin/sh\nexit 0\n',
    openclaw: `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('OpenClaw mock 1.0');
else if (args[0] === 'agents') console.log(JSON.stringify([{ id: 'builder' }]));
else console.log(JSON.stringify({ ok: true }));
`,
    hermes: `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('Hermes Agent v0.20.0');
else if (args[0] === 'send') console.log('sent');
else process.exitCode = 2;
`
  };
  for (const [name, source] of Object.entries(mocks)) { await writeFile(path.join(bin, name), source); await chmod(path.join(bin, name), 0o755); }
  const env = { ...process.env, HOME: base, XDG_CONFIG_HOME: xdg, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const node = (name, args) => run(process.execPath, [script(name), '--root', root, ...args], { env, cwd: root });
  return {
    base, root, bin, env,
    openclawInstall: (...args) => node('openclaw-install.mjs', ['--language', 'en', '--worker-agent', 'builder', ...args, '--json']),
    hermesInstall: (...args) => node('hermes-install.mjs', ['--language', 'en', ...args, '--json']),
    openclawManage: (...args) => node('openclaw-manage.mjs', [...args, '--json']),
    hermesManage: (...args) => node('hermes-manage.mjs', [...args, '--json']),
    hermesDoctor: (...args) => node('hermes-doctor.mjs', [...args, '--json']),
    hermesSmoke: (...args) => node('hermes-smoke.mjs', args),
    dispatcher: async (queue) => JSON.parse(await readFile(path.join(root, 'configs/loops/queues', `${queue}.json`), 'utf8')).dispatcher
  };
}

const openclawDispatcher = 'node scripts/loops/openclaw-loop-dispatch.mjs';
const hermesDispatcher = 'node scripts/loops/hermes-loop-dispatch.mjs';

test('hermes install --force refuses the queue the OpenClaw integration manages', async () => {
  const box = await sandbox();
  assert.equal((await box.openclawInstall('--confirm-install')).code, 0);
  const forced = await box.hermesInstall('--confirm-install', '--force');
  assert.notEqual(forced.code, 0, 'Hermes --force replaced the OpenClaw queue config');
  assert.match(forced.stderr, /OpenClaw integration of this workspace manages queue agent-tasks/);
  assert.match(forced.stderr, /--queue hermes-tasks/);
  assert.equal(await box.dispatcher('agent-tasks'), openclawDispatcher);
  assert.equal(await present(path.join(box.root, 'runtime/loop-engineering-hermes-install.json')), false);
  const plan = JSON.parse((await box.hermesInstall()).stdout);
  assert.match(plan.queueConflict, /OpenClaw/);
  // Another queue installs, and OpenClaw still uninstalls cleanly.
  assert.equal((await box.hermesInstall('--queue', 'hermes-tasks', '--confirm-install')).code, 0);
  const uninstall = await box.openclawManage('--action', 'uninstall', '--confirm-uninstall');
  assert.equal(uninstall.code, 0, uninstall.stderr);
});

test('openclaw install --force refuses the queue the Hermes integration manages', async () => {
  const box = await sandbox();
  assert.equal((await box.hermesInstall('--confirm-install')).code, 0);
  const forced = await box.openclawInstall('--confirm-install', '--force');
  assert.notEqual(forced.code, 0, 'OpenClaw --force replaced the Hermes queue config');
  assert.match(forced.stderr, /Hermes integration of this workspace manages queue agent-tasks/);
  assert.match(forced.stderr, /--queue openclaw-tasks/);
  assert.equal(await box.dispatcher('agent-tasks'), hermesDispatcher);
  const uninstall = await box.hermesManage('--action', 'uninstall', '--confirm-uninstall');
  assert.equal(uninstall.code, 0, uninstall.stderr);
});

test('a workspace with both integrations on one queue is told how to separate them, and that works', async () => {
  const box = await sandbox();
  assert.equal((await box.openclawInstall('--confirm-install')).code, 0);
  // Recreate what earlier versions allowed: Hermes forced onto OpenClaw's queue.
  const openclawManifest = path.join(box.root, 'runtime/loop-engineering-openclaw-install.json');
  await rename(openclawManifest, `${openclawManifest}.aside`);
  assert.equal((await box.hermesInstall('--confirm-install', '--force')).code, 0);
  await rename(`${openclawManifest}.aside`, openclawManifest);
  assert.equal(await box.dispatcher('agent-tasks'), hermesDispatcher);

  const again = await box.hermesInstall('--confirm-install', '--force');
  assert.notEqual(again.code, 0);
  assert.match(again.stderr, /Both the OpenClaw and Hermes integrations of this workspace record queue agent-tasks/);
  assert.match(again.stderr, /loop-engineering-hermes-manage .*--action uninstall --confirm-uninstall/);
  const stuck = await box.openclawManage('--action', 'uninstall', '--confirm-uninstall');
  assert.notEqual(stuck.code, 0);
  assert.match(stuck.stderr, /now dispatches to Hermes/);
  const doctor = JSON.parse((await box.hermesDoctor('--hermes-bin', path.join(box.bin, 'hermes'))).stdout);
  assert.ok(doctor.failed.includes('queue_not_shared'), JSON.stringify(doctor.failed));

  // Follow the advice.
  assert.equal((await box.hermesManage('--action', 'uninstall', '--confirm-uninstall')).code, 0);
  const upgrade = await box.openclawManage('--action', 'upgrade', '--confirm-upgrade');
  assert.equal(upgrade.code, 0, upgrade.stderr);
  assert.equal(await box.dispatcher('agent-tasks'), openclawDispatcher);
  assert.equal((await box.hermesInstall('--queue', 'hermes-tasks', '--confirm-install')).code, 0);
  assert.equal((await box.openclawManage('--action', 'uninstall', '--confirm-uninstall')).code, 0);
  assert.equal((await box.hermesManage('--action', 'uninstall', '--confirm-uninstall')).code, 0);
});

test('hermes doctor advice validates the manifest queue and quotes every value', async () => {
  const box = await sandbox();
  await mkdir(path.join(box.root, 'runtime'), { recursive: true });
  await mkdir(path.join(box.root, 'scripts/loops'), { recursive: true });
  await writeFile(path.join(box.root, 'scripts/loops/hermes-loop.mjs'), '// old\n');
  const manifest = path.join(box.root, 'runtime/loop-engineering-hermes-install.json');
  await writeFile(manifest, JSON.stringify({ platform: 'hermes', hermesBin: 'hermes', queue: 'agent-tasks; touch /tmp/pwned #', language: 'en' }));
  const injected = JSON.parse((await box.hermesDoctor('--hermes-bin', path.join(box.bin, 'hermes'))).stdout);
  const advice = injected.warnings.map((warning) => warning.detail).join('\n');
  assert.ok(advice.includes('--queue agent-tasks --language en --confirm-install --force'), advice);
  assert.ok(!advice.includes('touch'), `manifest queue printed into a shell command: ${advice}`);

  // Non-default programs the install recorded are named, quoted.
  const odd = path.join(box.base, 'odd bin'); await mkdir(odd);
  for (const name of ['hermes', 'systemctl']) { await writeFile(path.join(odd, name), await readFile(path.join(box.bin, name))); await chmod(path.join(odd, name), 0o755); }
  await writeFile(manifest, JSON.stringify({ platform: 'hermes', hermesBin: path.join(odd, 'hermes'), systemctlBin: path.join(odd, 'systemctl'), queue: 'agent-tasks', language: 'en' }));
  const recorded = JSON.parse((await box.hermesDoctor('--hermes-bin', path.join(box.bin, 'hermes'))).stdout);
  const detail = recorded.warnings.map((warning) => warning.detail).join('\n');
  assert.ok(detail.includes(`--hermes-bin '${path.join(odd, 'hermes')}'`), detail);
  assert.ok(detail.includes(`--systemctl-bin '${path.join(odd, 'systemctl')}'`), detail);
  assert.ok(detail.includes(`--root ${box.root}`) || detail.includes(`--root '${box.root}'`), detail);
});

test('hermes smoke defaults to the installed queue', async () => {
  const box = await sandbox();
  assert.equal((await box.hermesInstall('--queue', 'hermes-tasks', '--confirm-install')).code, 0);
  // A loop CLI that always fails: the smoke must get past the doctor first.
  const smoke = await box.hermesSmoke('--hermes-bin', path.join(box.bin, 'hermes'), '--loop-bin', '/bin/false', '--json');
  assert.notEqual(smoke.code, 0);
  assert.doesNotMatch(smoke.stderr, /doctor failed/, smoke.stderr);
  assert.match(smoke.stderr, /route failed/);
  const help = await box.hermesSmoke('--help');
  assert.doesNotMatch(help.stdout, /--queue agent-tasks/);
});
