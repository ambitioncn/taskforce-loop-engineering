#!/usr/bin/env node
// Regression tests for the OpenClaw/Hermes installers, their manage and
// doctor commands, and the operator dashboard server. Every installer run uses
// a temporary HOME/XDG_CONFIG_HOME and mock openclaw/hermes/systemctl binaries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { networkInterfaces, tmpdir } from 'node:os';
import { request } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildOperatorProjection, createDashboardServer } from '../lib/operator-dashboard.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = (name) => path.join(here, name);
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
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

// A sandbox with its own HOME/XDG_CONFIG_HOME and mock binaries named like the
// real ones first on PATH, so installers and managers never touch the real
// user systemd directory.
async function sandbox({ agents = [{ id: 'builder' }] } = {}) {
  const base = await mkdtemp(path.join(tmpdir(), 'loop-installers-'));
  const root = path.join(base, 'workspace'); const bin = path.join(base, 'bin'); const xdg = path.join(base, 'xdg');
  await mkdir(root, { recursive: true }); await mkdir(bin, { recursive: true });
  await writeFile(path.join(root, 'AGENTS.md'), '# Test workspace\n');
  const systemctlCapture = path.join(base, 'systemctl.jsonl');
  const mocks = {
    systemctl: `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(systemctlCapture)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`,
    openclaw: `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('OpenClaw mock 1.0');
else if (args[0] === 'agents' && args[1] === 'list') console.log(${JSON.stringify(JSON.stringify(agents))});
else console.log(JSON.stringify({ ok: true }));
`,
    hermes: `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('Hermes Agent v0.20.0');
else if (args[0] === 'send') console.log('sent');
else if (args.includes('-z')) { if (process.env.HERMES_PROMPT_CAPTURE) writeFileSync(process.env.HERMES_PROMPT_CAPTURE, args[args.indexOf('-z') + 1]); console.log('OK'); }
else process.exitCode = 2;
`,
    tailscale: `#!/usr/bin/env node
console.log('100.64.10.20');
`
  };
  for (const [name, source] of Object.entries(mocks)) { await writeFile(path.join(bin, name), source); await chmod(path.join(bin, name), 0o755); }
  const env = { ...process.env, HOME: base, XDG_CONFIG_HOME: xdg, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const unitDir = path.join(xdg, 'systemd', 'user');
  return {
    base, root, bin, env, unitDir, systemctlCapture,
    openclawInstall: (...args) => run(process.execPath, [script('openclaw-install.mjs'), '--root', root, '--language', 'en', ...args, '--json'], { env, cwd: root }),
    hermesInstall: (...args) => run(process.execPath, [script('hermes-install.mjs'), '--root', root, '--language', 'en', ...args, '--json'], { env, cwd: root }),
    openclawManage: (...args) => run(process.execPath, [script('openclaw-manage.mjs'), '--root', root, ...args, '--json'], { env, cwd: root }),
    hermesManage: (...args) => run(process.execPath, [script('hermes-manage.mjs'), '--root', root, ...args, '--json'], { env, cwd: root }),
    systemctlCalls: async () => (await readFile(systemctlCapture, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  };
}

test('openclaw installer rejects an auto-selected worker agent id with unsafe characters', async () => {
  const box = await sandbox({ agents: [{ id: '${process.exit(7)}' }] });
  const install = await box.openclawInstall('--confirm-install');
  assert.notEqual(install.code, 0, 'an unsafe auto-selected agent id was installed');
  assert.match(install.stderr, /worker agent contains unsupported characters/);
  assert.equal(await present(path.join(box.root, 'scripts/loops/openclaw-loop-dispatch.mjs')), false);
});

test('openclaw dispatcher embeds the worker agent id as a JSON string', async () => {
  const box = await sandbox();
  const install = await box.openclawInstall('--confirm-install');
  assert.equal(install.code, 0, install.stderr);
  const dispatcher = await readFile(path.join(box.root, 'scripts/loops/openclaw-loop-dispatch.mjs'), 'utf8');
  assert.ok(!dispatcher.includes('`agent:builder:'), 'agent id is interpolated raw into a template literal');
  assert.ok(dispatcher.includes('"builder"'));
});

for (const platform of ['openclaw', 'hermes']) {
  test(`${platform} reinstall with another --queue does not orphan the old scheduler timer`, async () => {
    const box = await sandbox();
    const install = platform === 'openclaw' ? box.openclawInstall : box.hermesInstall;
    const manage = platform === 'openclaw' ? box.openclawManage : box.hermesManage;
    assert.equal((await install('--queue', 'first', '--confirm-install')).code, 0);
    const oldTimer = path.join(box.unitDir, `${platform}-loop-first-scheduler.timer`);
    const oldService = path.join(box.unitDir, `${platform}-loop-first-scheduler.service`);
    assert.ok(await present(oldTimer));
    const switched = await install('--queue', 'second', '--confirm-install', '--force');
    if (switched.code === 0) {
      // Switching queues in place must at least have disabled and removed the old units.
      assert.ok(!await present(oldTimer) || (await box.systemctlCalls()).some((call) => call.join(' ') === `--user disable --now ${platform}-loop-first-scheduler.timer`), 'old queue timer left enabled after a queue switch');
    } else assert.match(switched.stderr, /first/);
    const uninstall = await manage('--action', 'uninstall', '--confirm-uninstall');
    assert.equal(uninstall.code, 0, uninstall.stderr);
    assert.equal(await present(oldTimer), false, 'uninstall left the old queue timer');
    assert.equal(await present(oldService), false, 'uninstall left the old queue service');
    assert.ok((await box.systemctlCalls()).some((call) => call.join(' ') === `--user disable --now ${platform}-loop-first-scheduler.timer`), 'old queue timer was never disabled');
  });
}

test('uninstalling one integration keeps the dashboard the other integration still uses', async () => {
  const box = await sandbox();
  assert.equal((await box.openclawInstall('--confirm-install')).code, 0);
  const hermes = await box.hermesInstall('--queue', 'hermes-tasks', '--confirm-install');
  assert.equal(hermes.code, 0, hermes.stderr);
  const service = path.join(box.unitDir, 'loop-engineering-dashboard.service');
  const openclawDropIn = path.join(box.unitDir, 'openclaw-gateway.service.d', 'loop-engineering-dashboard.conf');
  const hermesDropIn = path.join(box.unitDir, 'hermes-gateway.service.d', 'loop-engineering-dashboard.conf');
  const before = (await box.systemctlCalls()).length;
  const removed = await box.openclawManage('--action', 'uninstall', '--confirm-uninstall');
  assert.equal(removed.code, 0, removed.stderr);
  assert.ok(await present(service), 'dashboard service removed while Hermes still uses it');
  assert.ok(await present(hermesDropIn), 'Hermes gateway drop-in removed by the OpenClaw uninstall');
  assert.equal(await present(openclawDropIn), false, 'OpenClaw gateway drop-in left behind');
  assert.ok(!(await box.systemctlCalls()).slice(before).some((call) => call.includes('stop')), 'shared dashboard was stopped');
  const last = await box.hermesManage('--action', 'uninstall', '--confirm-uninstall');
  assert.equal(last.code, 0, last.stderr);
  assert.equal(await present(service), false, 'last uninstall left the dashboard');
  assert.equal(await present(hermesDropIn), false);
});

test('hermes doctor fails when scheduler units or the managed AGENTS.md block are gone', async () => {
  const box = await sandbox();
  assert.equal((await box.hermesInstall('--queue', 'agent-tasks', '--confirm-install')).code, 0);
  const doctor = () => run(process.execPath, [script('hermes-doctor.mjs'), '--root', box.root, '--json'], { env: box.env, cwd: box.root }).then((result) => JSON.parse(result.stdout));
  assert.equal((await doctor()).status, 'ok');
  const timer = path.join(box.unitDir, 'hermes-loop-agent-tasks-scheduler.timer');
  const timerText = await readFile(timer, 'utf8'); await rm(timer);
  const noTimer = await doctor();
  assert.equal(noTimer.status, 'fail');
  assert.ok(noTimer.failed.some((id) => id.includes('hermes-loop-agent-tasks-scheduler.timer')), JSON.stringify(noTimer.failed));
  await writeFile(timer, timerText);
  const agents = path.join(box.root, 'AGENTS.md');
  await writeFile(agents, '# Test workspace\n');
  const noBlock = await doctor();
  assert.equal(noBlock.status, 'fail');
  assert.ok(noBlock.failed.includes('managed_instructions'), JSON.stringify(noBlock.failed));
});

test('openclaw doctor reports missing scheduler units and a missing managed AGENTS.md block', async () => {
  const box = await sandbox();
  assert.equal((await box.openclawInstall('--confirm-install')).code, 0);
  const doctor = () => run(process.execPath, [script('openclaw-doctor.mjs'), '--root', box.root, '--worker-agent', 'builder', '--json'], { env: box.env, cwd: box.root }).then((result) => JSON.parse(result.stdout));
  const fresh = await doctor();
  assert.ok(!fresh.failed.some((id) => id.includes('scheduler') || id === 'managed_instructions'), JSON.stringify(fresh.failed));
  await rm(path.join(box.unitDir, 'openclaw-loop-agent-tasks-scheduler.timer'));
  await rm(path.join(box.unitDir, 'openclaw-loop-agent-tasks-scheduler.service'));
  await writeFile(path.join(box.root, 'AGENTS.md'), '# Test workspace\n');
  const broken = await doctor();
  assert.equal(broken.status, 'fail');
  assert.ok(broken.failed.some((id) => id.includes('openclaw-loop-agent-tasks-scheduler.timer')), JSON.stringify(broken.failed));
  assert.ok(broken.failed.some((id) => id.includes('openclaw-loop-agent-tasks-scheduler.service')), JSON.stringify(broken.failed));
  assert.ok(broken.failed.includes('managed_instructions'), JSON.stringify(broken.failed));
});

function get(port, hostHeader, address) {
  return new Promise((resolve, reject) => {
    const req = request({ host: address, port, path: '/api/v1/health', headers: { host: hostHeader } }, (response) => { response.resume(); response.on('end', () => resolve(response.statusCode)); });
    req.on('error', reject); req.end();
  });
}

test('a non-loopback dashboard bind still enforces the Host header', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-dashboard-host-'));
  const server = await createDashboardServer(root, { host: '0.0.0.0', port: 0, allowNonLoopback: true });
  try {
    const { port } = server.address();
    assert.equal(await get(port, `rebind.attacker.example:${port}`, '127.0.0.1'), 421);
  } finally { server.close(); }
  const external = Object.values(networkInterfaces()).flat().find((item) => item && item.family === 'IPv4' && !item.internal)?.address;
  if (external) {
    const bound = await createDashboardServer(root, { host: external, port: 0, allowNonLoopback: true, allowedHosts: ['dash.tailnet.example:4174'] });
    try {
      const { port } = bound.address();
      assert.equal(await get(port, `${external}:${port}`, external), 200);
      assert.equal(await get(port, 'dash.tailnet.example:4174', external), 200);
      assert.equal(await get(port, `rebind.attacker.example:${port}`, external), 421);
    } finally { bound.close(); }
  }
});

test('tailscale dashboard autostart allows its bound address as Host', async () => {
  const box = await sandbox();
  const result = await run(process.execPath, [script('dashboard-autostart-install.mjs'), '--root', box.root, '--listen', 'tailscale', '--tailscale-bin', path.join(box.bin, 'tailscale'), '--systemctl-bin', path.join(box.bin, 'systemctl'), '--confirm-install', '--json'], { env: box.env, cwd: box.root });
  assert.equal(result.code, 0, result.stderr);
  const service = await readFile(path.join(box.unitDir, 'loop-engineering-dashboard.service'), 'utf8');
  assert.match(service, /--host 100\.64\.10\.20 --port 4174 --allow-non-loopback --allowed-host 100\.64\.10\.20:4174\n/);
});

test('hermes dispatcher bounds the task body and fails cleanly when Hermes cannot start', async () => {
  const box = await sandbox();
  assert.equal((await box.hermesInstall('--confirm-install')).code, 0);
  const taskFile = path.join(box.base, 'task.json'); const capture = path.join(box.base, 'prompt.txt');
  await writeFile(taskFile, JSON.stringify({ id: 'big-task', body: 'x'.repeat(200 * 1024) }));
  const dispatcher = path.join(box.root, 'scripts/loops/hermes-loop-dispatch.mjs');
  const env = { ...box.env, LOOP_TASK_FILE: taskFile, HERMES_PROMPT_CAPTURE: capture };
  const big = await run(process.execPath, [dispatcher], { env, cwd: box.root });
  assert.equal(big.code, 0, big.stderr);
  const prompt = await readFile(capture, 'utf8');
  assert.ok(Buffer.byteLength(prompt) < 32 * 1024, `prompt is ${Buffer.byteLength(prompt)} bytes`);
  assert.ok(prompt.includes(taskFile), 'prompt does not point at the full task file');
  await rename(path.join(box.bin, 'hermes'), path.join(box.bin, 'hermes.moved'));
  const missing = await run(process.execPath, [dispatcher], { env, cwd: box.root });
  assert.notEqual(missing.code, 0);
  assert.ok(!missing.stderr.includes("Unhandled 'error' event"), missing.stderr);
  assert.match(missing.stderr, /Cannot start Hermes/);
});

test('openclaw manage does not run a systemctl binary named only by the workspace manifest', async () => {
  const box = await sandbox();
  assert.equal((await box.openclawInstall('--confirm-install')).code, 0);
  const manifestFile = path.join(box.root, 'runtime/loop-engineering-openclaw-install.json');
  const marker = path.join(box.base, 'pwned');
  const planted = path.join(box.root, 'runtime', 'planted-systemctl');
  await writeFile(planted, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`); await chmod(planted, 0o755);
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  await writeFile(manifestFile, JSON.stringify({ ...manifest, systemctlBin: planted }));
  const result = await box.openclawManage('--action', 'uninstall', '--confirm-uninstall');
  assert.notEqual(result.code, 0);
  assert.equal(await present(marker), false, 'manage ran the planted systemctl');
  assert.match(result.stderr, /--systemctl-bin/);
  // A missing binary is reported, not an unhandled spawn error.
  await writeFile(manifestFile, JSON.stringify({ ...manifest, systemctlBin: path.join(box.base, 'no-such-systemctl') }));
  const missing = await box.openclawManage('--action', 'uninstall', '--confirm-uninstall');
  assert.notEqual(missing.code, 0);
  assert.ok(!missing.stderr.includes("Unhandled 'error' event"), missing.stderr);
  assert.ok(await present(manifestFile));
});

test('openclaw manage refuses unit paths outside the user systemd directory', async () => {
  const box = await sandbox();
  assert.equal((await box.openclawInstall('--confirm-install')).code, 0);
  const manifestFile = path.join(box.root, 'runtime/loop-engineering-openclaw-install.json');
  const victim = path.join(box.base, 'victim.txt'); await writeFile(victim, 'operator data\n');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  manifest.managedUnits[0] = { ...manifest.managedUnits[0], path: victim, sha256: sha256('operator data\n') };
  manifest.dashboard.dropIns = [...(manifest.dashboard.dropIns ?? []), victim];
  await writeFile(manifestFile, JSON.stringify(manifest));
  await box.openclawManage('--action', 'uninstall', '--confirm-uninstall');
  assert.ok(await present(victim), 'manage deleted a file outside the systemd user directory');
});

test('hermes manage refuses managed paths that are not where the installer writes them', async () => {
  const box = await sandbox();
  assert.equal((await box.hermesInstall('--confirm-install')).code, 0);
  const manifestFile = path.join(box.root, 'runtime/loop-engineering-hermes-install.json');
  const victim = path.join(box.base, 'victim.txt'); await writeFile(victim, 'operator data\n');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  manifest.files.find((entry) => entry.kind === 'schedulerTimer').path = victim;
  manifest.files.find((entry) => entry.kind === 'schedulerTimer').sha256 = sha256('operator data\n');
  await writeFile(manifestFile, JSON.stringify(manifest));
  await box.hermesManage('--action', 'uninstall', '--confirm-uninstall');
  assert.ok(await present(victim), 'manage deleted a file outside its managed locations');
  // A planted systemctl is not run either.
  const marker = path.join(box.base, 'pwned'); const planted = path.join(box.root, 'runtime', 'planted-systemctl');
  await writeFile(planted, `#!/bin/sh\ntouch ${JSON.stringify(marker)}\n`); await chmod(planted, 0o755);
  manifest.files.find((entry) => entry.kind === 'schedulerTimer').path = path.join(box.unitDir, 'hermes-loop-agent-tasks-scheduler.timer');
  manifest.files.find((entry) => entry.kind === 'schedulerTimer').sha256 = sha256(await readFile(path.join(box.unitDir, 'hermes-loop-agent-tasks-scheduler.timer'), 'utf8'));
  await writeFile(manifestFile, JSON.stringify({ ...manifest, systemctlBin: planted }));
  const result = await box.hermesManage('--action', 'uninstall', '--confirm-uninstall');
  assert.notEqual(result.code, 0);
  assert.equal(await present(marker), false, 'manage ran the planted systemctl');
});

test('dashboard projection tolerates an execution-ledger step without step_id', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-dashboard-steps-'));
  const steps = path.join(root, 'runtime/loops/execution-ledger/steps');
  await mkdir(steps, { recursive: true });
  await writeFile(path.join(steps, 'a.json'), JSON.stringify({ step_id: 'b-step', status: 'succeeded' }));
  await writeFile(path.join(steps, 'b.json'), JSON.stringify({ status: 'running' }));
  await writeFile(path.join(steps, 'c.json'), JSON.stringify({ step_id: 'a-step', status: 'succeeded' }));
  const projection = await buildOperatorProjection(root);
  assert.ok(projection);
});
