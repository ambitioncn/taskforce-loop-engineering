#!/usr/bin/env node
// Regression tests for the installers, managers and doctors around the shared
// dashboard unit and the per-user scheduler units. Every run uses a temporary
// HOME/XDG_CONFIG_HOME and mock openclaw/hermes/systemctl/tailscale binaries.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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

// One user (HOME, systemd directory, mock binaries) with any number of
// workspaces. The tailscale mock reports a MagicDNS name unless
// TAILSCALE_STATUS_FAIL is set.
async function sandbox() {
  const base = await mkdtemp(path.join(tmpdir(), 'loop-install-'));
  const bin = path.join(base, 'bin'); const xdg = path.join(base, 'xdg');
  await mkdir(bin, { recursive: true });
  const capture = path.join(base, 'systemctl.jsonl');
  const mocks = {
    systemctl: `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(capture)}, JSON.stringify(process.argv.slice(2)) + '\\n');
`,
    openclaw: `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('OpenClaw mock 1.0');
else if (args[0] === 'agents' && args[1] === 'list') console.log(JSON.stringify([{ id: 'builder' }]));
else console.log(JSON.stringify({ ok: true }));
`,
    hermes: `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('Hermes Agent v0.20.0');
else if (args[0] === 'send') console.log('sent');
else process.exitCode = 2;
`,
    tailscale: `#!/usr/bin/env node
const args = process.argv.slice(2).join(' ');
if (args === 'ip -4') console.log('100.64.10.20');
else if (args === 'status --json' && !process.env.TAILSCALE_STATUS_FAIL) console.log(JSON.stringify({ Self: { DNSName: 'myhost.tailnet.ts.net.', HostName: 'myhost' } }));
else { console.error('tailscale: not logged in'); process.exitCode = 1; }
`
  };
  for (const [name, source] of Object.entries(mocks)) { await writeFile(path.join(bin, name), source); await chmod(path.join(bin, name), 0o755); }
  const env = { ...process.env, HOME: base, XDG_CONFIG_HOME: xdg, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  delete env.TAILSCALE_STATUS_FAIL;
  const unitDir = path.join(xdg, 'systemd', 'user');
  const workspace = async (name) => {
    const root = path.join(base, name);
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, 'AGENTS.md'), '# Test workspace\n');
    const node = (file, args, extraEnv = {}) => run(process.execPath, [script(file), '--root', root, ...args], { env: { ...env, ...extraEnv }, cwd: root });
    return {
      root,
      openclawInstall: (...args) => node('openclaw-install.mjs', ['--language', 'en', ...args, '--json']),
      hermesInstall: (...args) => node('hermes-install.mjs', ['--language', 'en', ...args, '--json']),
      openclawManage: (...args) => node('openclaw-manage.mjs', [...args, '--json']),
      hermesManage: (...args) => node('hermes-manage.mjs', [...args, '--json']),
      openclawDoctor: (...args) => node('openclaw-doctor.mjs', ['--worker-agent', 'builder', ...args, '--json']).then((result) => JSON.parse(result.stdout)),
      openclawDoctorDefault: (...args) => node('openclaw-doctor.mjs', [...args, '--json']).then((result) => JSON.parse(result.stdout)),
      hermesDoctor: (...args) => node('hermes-doctor.mjs', [...args, '--json']).then((result) => JSON.parse(result.stdout)),
      autostart: (args, extraEnv) => node('dashboard-autostart-install.mjs', ['--systemctl-bin', path.join(bin, 'systemctl'), ...args, '--json'], extraEnv),
      manifest: (platform) => readFile(path.join(root, `runtime/loop-engineering-${platform}-install.json`), 'utf8').then(JSON.parse)
    };
  };
  return {
    base, bin, env, unitDir, workspace,
    service: path.join(unitDir, 'loop-engineering-dashboard.service'),
    unit: () => readFile(path.join(unitDir, 'loop-engineering-dashboard.service'), 'utf8'),
    systemctlCalls: async () => (await readFile(capture, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
  };
}

// Item 1: Tailscale dashboard reachable by MagicDNS name and --allowed-host.
test('tailscale dashboard autostart allows the MagicDNS names and --allowed-host', async () => {
  const box = await sandbox(); const ws = await box.workspace('ws');
  const result = await ws.autostart(['--listen', 'tailscale', '--allowed-host', 'Dash.Example.com', '--allowed-host', 'proxy.example.com:8443', '--confirm-install']);
  assert.equal(result.code, 0, result.stderr);
  const unit = await box.unit();
  for (const host of ['100.64.10.20:4174', 'myhost.tailnet.ts.net:4174', 'myhost:4174', 'dash.example.com:4174', 'proxy.example.com:8443']) {
    assert.ok(unit.includes(` --allowed-host ${host}`), `${host} missing from ${unit}`);
  }
  // Rerunning without --allowed-host keeps the operator's hosts.
  assert.equal((await ws.autostart(['--confirm-install'])).code, 0);
  const again = await box.unit();
  assert.ok(again.includes('--allow-non-loopback') && again.includes(' --allowed-host dash.example.com:4174'), again);
  assert.equal(again.split(' --allowed-host myhost:4174').length, 2, 'auto names duplicated');
});

test('tailscale DNS discovery failure falls back to the address with a hint', async () => {
  const box = await sandbox(); const ws = await box.workspace('ws');
  const result = await ws.autostart(['--listen', 'tailscale', '--tailscale-bin', path.join(box.bin, 'tailscale'), '--confirm-install'], { TAILSCALE_STATUS_FAIL: '1' });
  assert.equal(result.code, 0, result.stderr);
  assert.match(JSON.parse(result.stdout).hint, /--allowed-host/);
  assert.match(result.stderr, /hint: .*--allowed-host/);
  assert.match(await box.unit(), / --allowed-host 100\.64\.10\.20:4174\n/);
});

test('integration installers accept --allowed-host, record it, and the OpenClaw upgrade keeps it', async () => {
  const box = await sandbox(); const ws = await box.workspace('ws');
  const install = await ws.openclawInstall('--dashboard-listen', 'tailscale', '--allowed-host', 'dash.example.com', '--confirm-install');
  assert.equal(install.code, 0, install.stderr);
  assert.deepEqual((await ws.manifest('openclaw')).dashboard.allowedHosts, ['dash.example.com:4174']);
  await rm(box.service);
  const upgrade = await ws.openclawManage('--action', 'upgrade', '--confirm-upgrade');
  assert.equal(upgrade.code, 0, upgrade.stderr);
  const unit = await box.unit();
  assert.ok(unit.includes(' --allowed-host dash.example.com:4174') && unit.includes(' --allowed-host myhost.tailnet.ts.net:4174'), unit);
  const hermes = await ws.hermesInstall('--queue', 'h', '--allowed-host', 'other.example.com:4174', '--confirm-install');
  assert.equal(hermes.code, 0, hermes.stderr);
  assert.deepEqual((await ws.manifest('hermes')).dashboard.allowedHosts, ['other.example.com:4174']);
});

// Item 2: install and upgrade restart a running dashboard.
test('installing or upgrading restarts an active dashboard', async () => {
  const box = await sandbox(); const ws = await box.workspace('ws');
  assert.equal((await ws.openclawInstall('--confirm-install')).code, 0);
  const restarts = async () => (await box.systemctlCalls()).filter((call) => call.join(' ') === '--user try-restart loop-engineering-dashboard.service').length;
  assert.equal(await restarts(), 1);
  assert.equal((await ws.openclawManage('--action', 'upgrade', '--confirm-upgrade')).code, 0);
  assert.equal(await restarts(), 2);
});

// Item 3: the second uninstall removes the dashboard even after the other
// integration rewrote the unit.
test('the last uninstall removes the dashboard after the other integration rewrote it', async () => {
  const box = await sandbox(); const ws = await box.workspace('ws');
  assert.equal((await ws.openclawInstall('--confirm-install')).code, 0);
  assert.equal((await ws.hermesInstall('--queue', 'h', '--confirm-install')).code, 0);
  // OpenClaw rewrites the shared unit (another listen mode, as an upgrade to
  // a new package version would), so Hermes' install-time hash goes stale.
  assert.equal((await ws.openclawInstall('--dashboard-listen', 'tailscale', '--confirm-install', '--force')).code, 0);
  assert.equal((await ws.openclawManage('--action', 'uninstall', '--confirm-uninstall')).code, 0);
  assert.ok(await present(box.service), 'dashboard removed while Hermes still uses it');
  const last = await ws.hermesManage('--action', 'uninstall', '--confirm-uninstall');
  assert.equal(last.code, 0, last.stderr);
  assert.equal(await present(box.service), false, `dashboard left running: ${last.stdout}`);
  assert.ok((await box.systemctlCalls()).some((call) => call.join(' ') === '--user stop loop-engineering-dashboard.service'));
});

test('uninstall keeps a dashboard unit that serves another workspace or was edited by hand', async () => {
  const box = await sandbox(); const a = await box.workspace('a'); const b = await box.workspace('b');
  assert.equal((await a.hermesInstall('--confirm-install')).code, 0);
  const unit = await box.unit();
  // Repointed at another workspace (as --force would do).
  await writeFile(box.service, unit.split(a.root).join(b.root));
  const plan = JSON.parse((await a.hermesManage('--action', 'uninstall-plan')).stdout);
  assert.equal(plan.dashboardRemoved, false);
  assert.ok(plan.retained.some((item) => item.includes('serves another workspace')), JSON.stringify(plan.retained));
  // Hand-edited beyond the generated shape.
  await writeFile(box.service, unit.replace('Restart=on-failure', 'Restart=always\nEnvironment=X=1'));
  const result = await a.hermesManage('--action', 'uninstall', '--confirm-uninstall');
  assert.equal(result.code, 0, result.stderr);
  assert.ok(await present(box.service), 'a hand-edited dashboard unit was removed');
  assert.ok(!(await box.systemctlCalls()).some((call) => call.includes('stop')), 'a dashboard it does not own was stopped');
});

// Item 4a: doctors follow the manifest for the dashboard.
test('doctors report a dashboard owned by another workspace as not managed here', async () => {
  const box = await sandbox(); const a = await box.workspace('a'); const b = await box.workspace('b');
  assert.equal((await a.openclawInstall('--queue', 'qa', '--confirm-install')).code, 0);
  assert.equal((await b.openclawInstall('--queue', 'qb', '--confirm-install')).code, 0);
  assert.equal((await b.hermesInstall('--queue', 'hb', '--confirm-install')).code, 0);
  for (const doctor of [b.openclawDoctor, b.hermesDoctor]) {
    const report = await doctor();
    assert.ok(report.checks.some((check) => check.id === 'dashboard' && check.managed === false), JSON.stringify(report.checks));
  }
  // The other workspace releasing the dashboard does not break these doctors.
  assert.equal((await a.openclawManage('--action', 'uninstall', '--confirm-uninstall')).code, 0);
  assert.equal(await present(box.service), false);
  for (const doctor of [b.openclawDoctor, b.hermesDoctor]) {
    const report = await doctor();
    assert.ok(!report.failed.some((id) => id.includes('dashboard')), JSON.stringify(report.failed));
  }
});

test('doctors fail when the dashboard they manage serves another workspace', async () => {
  const box = await sandbox(); const a = await box.workspace('a'); const b = await box.workspace('b');
  assert.equal((await a.hermesInstall('--confirm-install')).code, 0);
  await writeFile(box.service, (await box.unit()).split(a.root).join(b.root));
  const report = await a.hermesDoctor();
  assert.equal(report.status, 'fail');
  assert.ok(report.failed.includes('dashboard_workspace'), JSON.stringify(report.failed));
});

// Item 4b: doctors check the installed queue.
test('doctors check the installed queue when --queue is omitted', async () => {
  const box = await sandbox(); const ws = await box.workspace('ws');
  assert.equal((await ws.openclawInstall('--queue', 'oc-tasks', '--confirm-install')).code, 0);
  assert.equal((await ws.hermesInstall('--queue', 'h-tasks', '--confirm-install')).code, 0);
  const openclaw = await ws.openclawDoctor();
  assert.equal(openclaw.queue, 'oc-tasks');
  assert.deepEqual(openclaw.warnings, [], 'a fresh dispatcher is current');
  // A dispatcher from before the completion rules is reported as outdated.
  const dispatcher = path.join(ws.root, 'scripts/loops/openclaw-loop-dispatch.mjs');
  const current = await readFile(dispatcher, 'utf8');
  await writeFile(dispatcher, current.replaceAll('completion_rules', 'completion rules'));
  assert.deepEqual((await ws.openclawDoctor()).warnings.map((warning) => warning.id), ['generated_file_outdated:scripts/loops/openclaw-loop-dispatch.mjs']);
  await writeFile(dispatcher, current);
  assert.ok(!openclaw.failed.some((id) => id.includes('scheduler') || id.includes('queues/')), JSON.stringify(openclaw.failed));
  const hermes = await ws.hermesDoctor();
  assert.equal(hermes.queue, 'h-tasks');
  assert.equal(hermes.status, 'ok', JSON.stringify(hermes.failed));
});

test('openclaw-doctor checks the installed worker agent when --worker-agent is omitted', async () => {
  const box = await sandbox(); const ws = await box.workspace('ws');
  // The mock OpenClaw has only "builder"; the installer picks it.
  assert.equal((await ws.openclawInstall('--confirm-install')).code, 0);
  assert.equal((await ws.manifest('openclaw')).workerAgent, 'builder');
  const report = await ws.openclawDoctorDefault();
  assert.equal(report.workerAgent, 'builder');
  assert.equal(report.workerAgentSource, 'install_manifest');
  assert.ok(!report.failed.includes('worker_agent'), JSON.stringify(report.failed));
  // An agent that no longer exists is reported, not hidden behind "main".
  const manifest = await ws.manifest('openclaw');
  await writeFile(path.join(ws.root, 'runtime/loop-engineering-openclaw-install.json'), JSON.stringify({ ...manifest, workerAgent: 'deleted-agent' }));
  const stale = await ws.openclawDoctorDefault();
  assert.equal(stale.workerAgent, 'deleted-agent');
  assert.ok(stale.failed.includes('worker_agent'));
  // --worker-agent still overrides the manifest.
  const explicit = await ws.openclawDoctorDefault('--worker-agent', 'builder');
  assert.equal(explicit.workerAgentSource, 'explicit');
  assert.ok(!explicit.failed.includes('worker_agent'));
});

// Item 5: listen mode survives reruns and the other integration's install.
test('reinstalling keeps the dashboard listen mode and the doctor hint names it', async () => {
  const box = await sandbox(); const ws = await box.workspace('ws');
  assert.equal((await ws.hermesInstall('--queue', 'h', '--dashboard-listen', 'tailscale', '--confirm-install')).code, 0);
  // OpenClaw installed without --dashboard-listen keeps the Tailnet dashboard.
  const openclaw = await ws.openclawInstall('--confirm-install');
  assert.equal(openclaw.code, 0, openclaw.stderr);
  assert.match(await box.unit(), /--host 100\.64\.10\.20 /);
  assert.equal(JSON.parse(openclaw.stdout).dashboardAutostart.listenSource, 'existing_unit');
  // The doctor's regenerate hint carries --dashboard-listen.
  const dispatcher = path.join(ws.root, 'scripts/loops/hermes-loop-dispatch.mjs');
  await writeFile(dispatcher, `${await readFile(dispatcher, 'utf8')}\n// older package\n`);
  const manifest = await ws.manifest('hermes');
  manifest.files.find((entry) => entry.kind === 'dispatcher').sha256 = undefined;
  await writeFile(path.join(ws.root, 'runtime/loop-engineering-hermes-install.json'), JSON.stringify(manifest));
  const warning = (await ws.hermesDoctor()).warnings.find((item) => item.id.includes('hermes-loop-dispatch'));
  assert.match(warning.detail, /--dashboard-listen tailscale/);
  // Rerunning Hermes as advised but without the flag also keeps it.
  assert.equal((await ws.hermesInstall('--queue', 'h', '--confirm-install', '--force')).code, 0);
  assert.match(await box.unit(), /--host 100\.64\.10\.20 /);
  // An explicit switch is reported.
  const local = await ws.hermesInstall('--queue', 'h', '--dashboard-listen', 'localhost', '--confirm-install', '--force');
  assert.equal(JSON.parse(local.stdout).dashboardAutostart.previousListen, 'tailscale');
  assert.match(await box.unit(), /--host 127\.0\.0\.1 /);
});

// Item 6: the same queue name in two workspaces.
for (const platform of ['openclaw', 'hermes']) {
  test(`${platform} install refuses, even with --force, a scheduler unit serving another workspace`, async () => {
    const box = await sandbox(); const a = await box.workspace('a'); const b = await box.workspace('b');
    const install = (ws, ...args) => (platform === 'openclaw' ? ws.openclawInstall : ws.hermesInstall)('--queue', 'shared', ...args);
    assert.equal((await install(a, '--confirm-install')).code, 0);
    const serviceFile = path.join(box.unitDir, `${platform}-loop-shared-scheduler.service`);
    const before = await readFile(serviceFile, 'utf8');
    const plan = await install(b);
    assert.match(JSON.parse(plan.stdout).schedulerConflict, /another workspace \(WorkingDirectory=.*\/a\)/);
    const forced = await install(b, '--confirm-install', '--force');
    assert.notEqual(forced.code, 0);
    assert.match(forced.stderr, /WorkingDirectory=.*\/a\)/);
    assert.equal(await readFile(serviceFile, 'utf8'), before, 'the first workspace scheduler was repointed');
  });
}

// Item 7: recorded binaries are compared by realpath.
test('manage accepts a recorded binary that is another path to the PATH binary, and names the right remedy for a stale one', async () => {
  const box = await sandbox(); const ws = await box.workspace('ws');
  assert.equal((await ws.openclawInstall('--confirm-install')).code, 0);
  const manifestFile = path.join(ws.root, 'runtime/loop-engineering-openclaw-install.json');
  const manifest = await ws.manifest('openclaw');
  // Like /bin -> /usr/bin on a usr-merged system.
  const alias = path.join(box.base, 'alias-bin');
  await symlink(box.bin, alias);
  await writeFile(manifestFile, JSON.stringify({ ...manifest, systemctlBin: path.join(alias, 'systemctl'), openclawBin: path.join(alias, 'openclaw') }));
  const plan = await ws.openclawManage('--action', 'upgrade', '--confirm-upgrade');
  assert.equal(plan.code, 0, plan.stderr);
  const stale = path.join(box.base, 'gone', 'systemctl');
  await writeFile(manifestFile, JSON.stringify({ ...await ws.manifest('openclaw'), systemctlBin: stale }));
  const missing = await ws.openclawManage('--action', 'uninstall', '--confirm-uninstall');
  assert.notEqual(missing.code, 0);
  assert.match(missing.stderr, /no longer exists/);
  assert.ok(missing.stderr.includes(`--systemctl-bin "${path.join(box.bin, 'systemctl')}"`), missing.stderr);
  assert.ok(!missing.stderr.includes(`--systemctl-bin ${JSON.stringify(stale)}`), missing.stderr);
});

// Item 8: each manage action requires its own confirmation flag.
test('openclaw manage requires the confirmation flag of the action', async () => {
  const box = await sandbox(); const ws = await box.workspace('ws');
  assert.equal((await ws.openclawInstall('--confirm-install')).code, 0);
  const uninstall = await ws.openclawManage('--action', 'uninstall', '--confirm-upgrade');
  assert.notEqual(uninstall.code, 0);
  assert.match(uninstall.stderr, /--confirm-uninstall/);
  assert.ok(await present(path.join(ws.root, 'runtime/loop-engineering-openclaw-install.json')), 'uninstalled with --confirm-upgrade');
  const upgrade = await ws.openclawManage('--action', 'upgrade', '--confirm-uninstall');
  assert.notEqual(upgrade.code, 0);
  assert.match(upgrade.stderr, /--confirm-upgrade/);
});
