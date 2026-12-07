#!/usr/bin/env node
// Release check: install the package exactly as npm would ship it, and the
// previous published release from npm, then exercise fresh install, upgrade
// from the previous release, doctor, smoke and uninstall for OpenClaw and
// Hermes. The platform CLIs and systemctl are local mocks that record calls;
// generated systemd units are validated with systemd-analyze when available.
//
// Usage: node scripts/release-install-e2e.mjs [--candidate <package.tgz>] [--previous <version>|auto|none]
// Needs network access to the npm registry unless --previous none.
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repo = fileURLToPath(new URL('..', import.meta.url));
const { name: packageName, version: candidateVersion } = JSON.parse(await readFile(path.join(repo, 'package.json'), 'utf8'));

function parseArgs(argv) {
  const out = { candidate: null, previous: 'auto', keep: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--candidate') out.candidate = path.resolve(argv[++i]);
    else if (arg === '--previous') out.previous = argv[++i];
    else if (arg === '--keep') out.keep = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 800) }); };
const exists = (f) => access(f).then(() => true, () => false);
function run(cmd, args, { env = process.env, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; }); child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (e) => resolve({ code: 127, stdout, stderr: e.message }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const json = (r) => { try { return JSON.parse(r.stdout); } catch { return {}; } };
const semverParts = (v) => v.split('.').map(Number);
const semverLess = (a, b) => { const [x, y] = [semverParts(a), semverParts(b)]; for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i]; return false; };

async function resolvePrevious(requested) {
  if (requested === 'none') return null;
  if (requested !== 'auto') return requested;
  const r = await run(npm, ['view', packageName, 'versions', '--json']);
  if (r.code !== 0) throw new Error(`Cannot list published versions of ${packageName}: ${r.stderr.trim()}`);
  const versions = [].concat(JSON.parse(r.stdout)).filter((v) => /^\d+\.\d+\.\d+$/.test(v) && semverLess(v, candidateVersion));
  return versions.sort((a, b) => (semverLess(a, b) ? -1 : 1)).at(-1) ?? null;
}

async function installPackage(spec, dir) {
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'package.json'), '{"private":true}\n');
  const r = await run(npm, ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--no-save', spec], { cwd: dir });
  if (r.code !== 0) throw new Error(`npm install ${spec} failed: ${r.stderr.trim()}`);
  return path.join(dir, 'node_modules', packageName);
}

const checkpointWriter = `if (process.env.LOOP_CHECKPOINTS_DIR) { const dir = path.resolve(process.cwd(), process.env.LOOP_CHECKPOINTS_DIR); await mkdir(dir, { recursive: true }); await writeFile(path.join(dir, 'cp1.json'), JSON.stringify({ version: 1, task_id: process.env.LOOP_TASK_ID, checkpoint_id: 'cp1', status: 'ready_for_acceptance', summary: 'Read-only smoke completed.', files_changed: [], verification: [{ command: 'mock smoke', outcome: 'passed' }], blockers: [], risks: [], next_action: 'acceptance_review' })); }`;
const mockSources = {
  openclaw: `#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('OpenClaw mock 1.0');
else if (args[0] === 'channels' && args[1] === 'list') console.log(JSON.stringify({ chat: { feishu: ['main'] } }));
else if (args[0] === 'agents' && args[1] === 'list') console.log(JSON.stringify([{ id: 'builder' }]));
else { if (args[0] === 'agent') { ${checkpointWriter} } console.log(JSON.stringify({ ok: true, dryRun: args.includes('--dry-run') })); }
`,
  hermes: `#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('Hermes Agent v0.20.0');
else if (args[0] === 'send' && args.includes('--help')) console.log('hermes send --to TARGET MESSAGE');
else if (args[0] === 'send') console.log('sent');
else if (args.includes('-z')) { ${checkpointWriter} console.log('SMOKE_OK'); }
else process.exitCode = 2;
`,
  systemctl: `#!/usr/bin/env node
import { appendFile } from 'node:fs/promises';
if (process.env.SYSTEMCTL_CAPTURE) await appendFile(process.env.SYSTEMCTL_CAPTURE, JSON.stringify(process.argv.slice(2)) + '\\n');
`
};

let scratch;
async function workspace(label) {
  // Spaces and non-ASCII characters exercise systemd path escaping.
  const root = await mkdtemp(path.join(scratch, `${label} 安装-`));
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(root, 'xdg'), SYSTEMCTL_CAPTURE: path.join(root, 'systemctl.jsonl') };
  await writeFile(path.join(root, 'AGENTS.md'), '# Workspace\n\nKeep this line.\n');
  const mocks = {};
  for (const [kind, source] of Object.entries(mockSources)) { mocks[kind] = path.join(root, `mock-${kind}.mjs`); await writeFile(mocks[kind], source); await chmod(mocks[kind], 0o755); }
  // Doctors that check the scheduler timer call systemctl by name: they must
  // see the mock (the units exist only there), whatever the release.
  await mkdir(path.join(root, 'bin'), { recursive: true });
  await writeFile(path.join(root, 'bin', 'systemctl'), mockSources.systemctl); await chmod(path.join(root, 'bin', 'systemctl'), 0o755);
  env.PATH = `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`;
  return { root, env, mocks, calls: () => readFile(env.SYSTEMCTL_CAPTURE, 'utf8').catch(() => '') };
}
const node = (pkg, script, args, w) => run(process.execPath, [path.join(pkg, 'scripts', script), ...args], { env: w.env });
const agentsText = (w) => readFile(path.join(w.root, 'AGENTS.md'), 'utf8');

let haveSystemdAnalyze = false;
async function verifyUnits(label, w, prefix) {
  if (!haveSystemdAnalyze) return;
  const dir = path.join(w.env.XDG_CONFIG_HOME, 'systemd', 'user');
  const r = await run('systemd-analyze', ['verify', `${dir}/${prefix}-scheduler.service`, `${dir}/${prefix}-scheduler.timer`, `${dir}/loop-engineering-dashboard.service`], { env: w.env });
  // verify exits 0 for settings it cannot parse and ignores, so any
  // diagnostic output counts as a failure.
  const diagnostics = `${r.stderr}${r.stdout}`.trim();
  check(`${label}: systemd-analyze verify scheduler and Dashboard units`, r.code === 0 && diagnostics === '', diagnostics || `exit ${r.code}`);
}

const platforms = {
  openclaw: {
    title: 'OpenClaw',
    unitPrefix: 'openclaw-loop-e2e-tasks',
    wrapper: 'scripts/loops/openclaw-loop.mjs',
    marker: 'loop-engineering:openclaw:start',
    manifest: 'runtime/loop-engineering-openclaw-install.json',
    installer: 'openclaw-install.mjs',
    installArgs: (w) => ['--root', w.root, '--queue', 'e2e-tasks', '--openclaw-bin', w.mocks.openclaw, '--systemctl-bin', w.mocks.systemctl, '--worker-agent', 'builder', '--language', 'en'],
    doctor: (pkg, w) => node(pkg, 'openclaw-doctor.mjs', ['--root', w.root, '--queue', 'e2e-tasks', '--worker-agent', 'builder', '--openclaw-bin', w.mocks.openclaw, '--json'], w),
    smoke: (pkg, w) => node(pkg, 'openclaw-smoke.mjs', ['--root', w.root, '--queue', 'e2e-tasks', '--worker-agent', 'builder', '--openclaw-bin', w.mocks.openclaw, '--loop-bin', path.join(pkg, 'bin/loop-engineering.mjs'), '--json'], w),
    // The manifest is workspace data, so the manager only runs non-default
    // binaries that are named explicitly.
    manage: (pkg, w, args) => node(pkg, 'openclaw-manage.mjs', ['--root', w.root, ...args, '--systemctl-bin', w.mocks.systemctl, '--openclaw-bin', w.mocks.openclaw, '--json'], w),
    async upgrade(pkg, w, L) {
      const plan = await this.manage(pkg, w, ['--action', 'upgrade-plan']);
      check(`${L}: upgrade-plan is ready and read-only`, plan.code === 0 && json(plan).status === 'ready' && json(plan).readOnly === true, plan.stderr || plan.stdout);
      return this.manage(pkg, w, ['--action', 'upgrade', '--confirm-upgrade']);
    },
    upgradedStatus: 'upgraded'
  },
  hermes: {
    title: 'Hermes',
    unitPrefix: 'hermes-loop-e2e-tasks',
    wrapper: 'scripts/loops/hermes-loop.mjs',
    marker: 'loop-engineering:hermes:start',
    manifest: 'runtime/loop-engineering-hermes-install.json',
    installer: 'hermes-install.mjs',
    installArgs: (w) => ['--root', w.root, '--queue', 'e2e-tasks', '--hermes-bin', w.mocks.hermes, '--systemctl-bin', w.mocks.systemctl, '--language', 'en'],
    doctor: (pkg, w) => node(pkg, 'hermes-doctor.mjs', ['--root', w.root, '--queue', 'e2e-tasks', '--hermes-bin', w.mocks.hermes, '--json'], w),
    smoke: (pkg, w) => node(pkg, 'hermes-smoke.mjs', ['--root', w.root, '--queue', 'e2e-tasks', '--hermes-bin', w.mocks.hermes, '--loop-bin', path.join(pkg, 'bin/loop-engineering.mjs'), '--json'], w),
    // Installs from releases that did not record systemctlBin fall back to
    // `systemctl`, so the mock is passed explicitly.
    manage: (pkg, w, args) => node(pkg, 'hermes-manage.mjs', ['--root', w.root, ...args, '--systemctl-bin', w.mocks.systemctl, '--json'], w),
    // Hermes upgrades by rerunning the installer with --force.
    upgrade(pkg, w) { return node(pkg, this.installer, [...this.installArgs(w), '--confirm-install', '--force', '--json'], w); },
    upgradedStatus: 'installed'
  }
};

async function checkInstalled(p, pkg, w, L) {
  check(`${L}: scheduler timer enabled`, (await w.calls()).includes(`"enable","--now","${p.unitPrefix}-scheduler.timer"`), await w.calls());
  check(`${L}: generated wrapper runs this package's CLI`, (await readFile(path.join(w.root, p.wrapper), 'utf8')).includes(path.join(pkg, 'bin')));
  check(`${L}: exactly one managed AGENTS.md block`, (await agentsText(w)).split(p.marker).length === 2);
  await verifyUnits(L, w, p.unitPrefix);
  const doctor = await p.doctor(pkg, w);
  check(`${L}: doctor ok without warnings`, doctor.code === 0 && json(doctor).status === 'ok' && (json(doctor).warnings ?? []).length === 0, doctor.stderr || doctor.stdout);
  const smoke = await p.smoke(pkg, w);
  check(`${L}: smoke ok`, smoke.code === 0 && json(smoke).status === 'ok', smoke.stderr || smoke.stdout);
}
async function checkUninstall(p, pkg, w, L) {
  const plan = await p.manage(pkg, w, ['--action', 'uninstall-plan']);
  check(`${L}: uninstall-plan ready`, plan.code === 0 && json(plan).status === 'ready', plan.stderr || plan.stdout);
  const removed = await p.manage(pkg, w, ['--action', 'uninstall', '--confirm-uninstall']);
  check(`${L}: uninstall`, removed.code === 0 && json(removed).status === 'uninstalled', removed.stderr || removed.stdout);
  check(`${L}: uninstall removed wrapper, timer and manifest`, !await exists(path.join(w.root, p.wrapper)) && !await exists(path.join(w.env.XDG_CONFIG_HOME, 'systemd/user', `${p.unitPrefix}-scheduler.timer`)) && !await exists(path.join(w.root, p.manifest)));
  check(`${L}: uninstall disabled the scheduler timer`, (await w.calls()).includes(`"disable","--now","${p.unitPrefix}-scheduler.timer"`));
  const agents = await agentsText(w);
  check(`${L}: uninstall kept the user's AGENTS.md content and removed the managed block`, agents.includes('Keep this line.') && !agents.includes(p.marker));
}

async function fresh(p, pkg) {
  const L = `${p.title} fresh ${candidateVersion}`; const w = await workspace(`${p.title}-fresh`);
  const plan = await node(pkg, p.installer, [...p.installArgs(w), '--json'], w);
  check(`${L}: plan is plan_only`, plan.code === 0 && json(plan).status === 'plan_only', plan.stderr || plan.stdout);
  check(`${L}: plan wrote nothing`, !await exists(path.join(w.root, 'scripts/loops')) && !await exists(path.join(w.root, p.manifest)) && !await w.calls());
  const install = await node(pkg, p.installer, [...p.installArgs(w), '--confirm-install', '--json'], w);
  check(`${L}: confirmed install`, install.code === 0 && json(install).status === 'installed', install.stderr || install.stdout);
  await checkInstalled(p, pkg, w, L);
  await checkUninstall(p, pkg, w, L);
}

async function upgrade(p, oldPkg, newPkg, previous) {
  const L = `${p.title} upgrade ${previous}→${candidateVersion}`; const w = await workspace(`${p.title}-upgrade`);
  const install = await node(oldPkg, p.installer, [...p.installArgs(w), '--confirm-install', '--json'], w);
  check(`${L}: install with ${previous}`, install.code === 0 && json(install).status === 'installed', install.stderr || install.stdout);
  check(`${L}: ${previous} wrapper runs the ${previous} CLI`, (await readFile(path.join(w.root, p.wrapper), 'utf8')).includes(path.join(oldPkg, 'bin')));
  const before = JSON.parse(await readFile(path.join(w.root, p.manifest), 'utf8'));
  const evidence = path.join(w.root, 'runtime/loops/e2e-tasks/evidence-keep.json');
  await mkdir(path.dirname(evidence), { recursive: true }); await writeFile(evidence, '{"keep":true}\n');
  const doctorBefore = await p.doctor(newPkg, w);
  check(`${L}: ${candidateVersion} doctor accepts the ${previous} install`, doctorBefore.code === 0 && json(doctorBefore).status === 'ok', doctorBefore.stderr || doctorBefore.stdout);
  const upgraded = await p.upgrade(newPkg, w, L);
  check(`${L}: upgrade`, upgraded.code === 0 && json(upgraded).status === p.upgradedStatus, upgraded.stderr || upgraded.stdout);
  const after = JSON.parse(await readFile(path.join(w.root, p.manifest), 'utf8'));
  check(`${L}: manifest installed with the same queue and language`, after.status === 'installed' && after.queue === before.queue && after.language === before.language && (before.workerAgent === undefined || after.workerAgent === before.workerAgent), JSON.stringify({ before: [before.queue, before.language, before.workerAgent], after: [after.status, after.queue, after.language, after.workerAgent] }));
  check(`${L}: queue runtime evidence kept`, await exists(evidence));
  await checkInstalled(p, newPkg, w, L);
  await checkUninstall(p, newPkg, w, L);
  check(`${L}: queue runtime evidence kept after uninstall`, await exists(evidence));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log('Usage: node scripts/release-install-e2e.mjs [--candidate <package.tgz>] [--previous <version>|auto|none] [--keep]'); return; }
  scratch = await mkdtemp(path.join(tmpdir(), 'loop release check-'));
  try {
    haveSystemdAnalyze = (await run('systemd-analyze', ['--version'])).code === 0;
    let candidate = args.candidate;
    if (!candidate) {
      const packed = await run(npm, ['pack', '--json', '--pack-destination', scratch], { cwd: repo });
      if (packed.code !== 0) throw new Error(`npm pack failed: ${packed.stderr.trim()}`);
      candidate = path.join(scratch, JSON.parse(packed.stdout)[0].filename);
    }
    const previous = await resolvePrevious(args.previous);
    console.log(`candidate: ${path.basename(candidate)} (${candidateVersion})\nprevious: ${previous ?? 'none'}\nsystemd-analyze: ${haveSystemdAnalyze ? 'yes' : 'not available, unit verification skipped'}\n`);
    const newPkg = await installPackage(candidate, path.join(scratch, 'candidate'));
    const installedVersion = JSON.parse(await readFile(path.join(newPkg, 'package.json'), 'utf8')).version;
    check('candidate package version matches package.json', installedVersion === candidateVersion, `${installedVersion} != ${candidateVersion}`);
    const oldPkg = previous ? await installPackage(`${packageName}@${previous}`, path.join(scratch, 'previous')) : null;
    for (const p of Object.values(platforms)) {
      for (const step of [() => fresh(p, newPkg), ...(oldPkg ? [() => upgrade(p, oldPkg, newPkg, previous)] : [])]) {
        try { await step(); } catch (error) { check(`${p.title}: crashed`, false, error.stack); }
      }
    }
  } finally {
    if (!args.keep) await rm(scratch, { recursive: true, force: true });
  }
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? `\n      ${r.detail.replace(/\n/g, '\n      ')}` : ''}`);
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} release install checks passed`);
  if (failed || results.length === 0) process.exitCode = 1;
}
main().catch((error) => { console.error(error instanceof Error ? error.stack : String(error)); process.exitCode = 1; });
