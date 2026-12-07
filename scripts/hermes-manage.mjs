#!/usr/bin/env node
// Plan-first, hash-audited removal of a Hermes integration installed by
// loop-engineering-hermes-install. Mirrors loop-engineering-openclaw-manage:
// it removes only what the install manifest records and what is unchanged,
// keeps queue runtime and evidence, and leaves a Dashboard it does not own.
import { createHash } from 'node:crypto';
import { access, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { dashboardRemoval, sharedQueueAdvice, trustedBinary, userSystemdDir } from './install-shared.mjs';

const sha256 = (value) => createHash('sha256').update(value).digest('hex');
async function exists(file) { try { await access(file); return true; } catch { return false; } }
function run(command, args, cwd) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; child.stdout.on('data', (c) => { stdout += c; }); child.stderr.on('data', (c) => { stderr += c; });
    child.on('error', (error) => resolve({ code: 127, stdout, stderr: `${stderr}${error.message}` }));
    child.on('close', (code, signal) => resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr }));
  });
}
function parseArgs(argv) {
  const out = { root: process.cwd(), action: 'uninstall-plan', json: false, confirm: false, systemctlBin: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root') out.root = path.resolve(argv[++i]);
    else if (arg === '--action') out.action = argv[++i];
    else if (arg === '--confirm-uninstall') out.confirm = true;
    else if (arg === '--systemctl-bin') out.systemctlBin = argv[++i];
    else if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

const unitKinds = new Set(['schedulerService', 'schedulerTimer']);

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log('Usage: loop-engineering-hermes-manage --action uninstall-plan|uninstall [--root workspace] [--confirm-uninstall] [--systemctl-bin systemctl] [--json]\nUpgrade by rerunning loop-engineering-hermes-install with --confirm-install --force.'); return; }
  if (!['uninstall-plan', 'uninstall'].includes(args.action)) throw new Error('Unsupported action. Use uninstall-plan or uninstall; upgrade by rerunning loop-engineering-hermes-install with --confirm-install --force.');
  if (args.action === 'uninstall' && !args.confirm) throw new Error('uninstall requires --confirm-uninstall.');
  const manifestFile = path.join(args.root, 'runtime', 'loop-engineering-hermes-install.json');
  if (!await exists(manifestFile)) throw new Error('Hermes integration manifest not found; refusing unmanaged removal.');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  if (manifest.platform !== 'hermes') throw new Error(`Manifest ${path.relative(args.root, manifestFile)} is not a Hermes install manifest.`);
  const display = (file) => (path.relative(args.root, file).startsWith('..') ? file : path.relative(args.root, file));
  // The manifest lives in the workspace, so the paths it records are not
  // trusted: each kind maps to where the installer writes it, computed here.
  const queue = String(manifest.queue ?? '');
  if (!/^[a-zA-Z0-9._-]+$/.test(queue)) throw new Error('The install manifest records an invalid queue; refusing.');
  const systemdDir = userSystemdDir();
  const expected = {
    queueConfig: path.join(args.root, 'configs/loops/queues', `${queue}.json`),
    dispatcher: path.join(args.root, 'scripts/loops/hermes-loop-dispatch.mjs'),
    wrapper: path.join(args.root, 'scripts/loops/hermes-loop.mjs'),
    notifier: path.join(args.root, 'scripts/loops/hermes-loop-notify.mjs'),
    schedulerService: path.join(systemdDir, `hermes-loop-${queue}-scheduler.service`),
    schedulerTimer: path.join(systemdDir, `hermes-loop-${queue}-scheduler.timer`)
  };

  const files = []; const units = [];
  for (const entry of manifest.files || []) {
    if (!Object.hasOwn(expected, entry.kind)) throw new Error(`The install manifest lists an unknown file kind ${JSON.stringify(entry.kind)}; refusing.`);
    const file = expected[entry.kind];
    if (unitKinds.has(entry.kind) && path.resolve(args.root, String(entry.path ?? '')) !== file) throw new Error(`The install manifest records ${entry.kind} at ${entry.path}, not ${file} in this user's systemd directory; run as the installing user or remove it by hand.`);
    const present = await exists(file);
    const current = present ? await readFile(file, 'utf8') : '';
    (unitKinds.has(entry.kind) ? units : files).push({ kind: entry.kind, path: file, present, clean: present && sha256(current) === entry.sha256 });
  }
  if ((manifest.managedInstructions?.path ?? 'AGENTS.md') !== 'AGENTS.md') throw new Error('The install manifest records managed instructions outside AGENTS.md; refusing.');
  const agentsFile = path.join(args.root, 'AGENTS.md');
  const agentsText = await exists(agentsFile) ? await readFile(agentsFile, 'utf8') : '';
  const block = manifest.managedInstructions?.content || '';
  const instructionsClean = Boolean(block) && sha256(block) === manifest.managedInstructions?.sha256 && agentsText.includes(block);
  const modified = [...files, ...units].filter((item) => item.present && !item.clean).map((item) => display(item.path));
  // The per-user Dashboard is removed only while it is exactly what this
  // installation wrote and no other integration in this workspace still uses
  // it; otherwise another workspace or a person now owns it, or only this
  // integration's gateway drop-in goes.
  const dashboard = await dashboardRemoval({ root: args.root, platform: 'hermes', manifest, systemdDir, sha256 });
  const dashboardFiles = dashboard.files;
  const dashboardOwned = dashboard.owned;
  const dashboardShared = dashboardOwned && dashboard.sharedWith.length > 0;
  const retained = [
    `runtime/loops/${queue}`,
    'configs/loops/workspace-health.json',
    ...(dashboardFiles.length && !dashboardOwned && dashboardFiles[0].present ? [`${dashboardFiles[0].path} (${dashboard.reason})`] : []),
    ...(dashboardShared ? [`${dashboardFiles[0].path} (still used by ${dashboard.sharedWith.join(', ')})`] : []),
    ...(manifest.dashboard?.skipped ? ['loop-engineering-dashboard.service (not installed by this integration)'] : [])
  ];
  const sharedQueue = await sharedQueueAdvice({ root: args.root, platform: 'hermes', queue });
  const plan = {
    version: 1,
    platform: 'hermes',
    action: args.action,
    readOnly: args.action === 'uninstall-plan',
    installStatus: manifest.status ?? 'installed',
    queue: manifest.queue,
    scheduler: manifest.scheduler,
    files: files.map((item) => ({ ...item, path: display(item.path) })),
    units,
    dashboard: dashboardFiles,
    dashboardRemoved: dashboardOwned && !dashboardShared,
    instructionsClean,
    modified,
    retained,
    ready: modified.length === 0 && instructionsClean,
    ...(sharedQueue ? { sharedQueue } : {})
  };

  if (args.action === 'uninstall') {
    if (!plan.ready) throw new Error(`Refusing uninstall because managed content changed: ${[...modified, ...(!instructionsClean ? ['AGENTS.md managed block'] : [])].join(', ')}${sharedQueue ? `. ${sharedQueue}` : ''}`);
    const systemctlBin = await trustedBinary({ explicit: args.systemctlBin, recorded: manifest.systemctlBin, defaultName: 'systemctl', flag: '--systemctl-bin' });
    const timer = path.basename(expected.schedulerTimer);
    if (timer && units.some((item) => item.present)) {
      const stopped = await run(systemctlBin, ['--user', 'disable', '--now', timer], args.root);
      if (stopped.code !== 0) throw new Error(`Cannot disable Hermes Loop scheduler timer ${timer}: ${stopped.stderr || stopped.stdout}`);
    }
    for (const item of [...files, ...units]) if (item.present && item.clean) await rm(item.path, { force: true });
    if (dashboardShared) {
      for (const item of dashboardFiles) if (item.gateway === 'hermes' && item.present && item.clean) await rm(item.path, { force: true });
      // A drop-in directory left empty is removed too.
      for (const item of dashboardFiles) if (item.kind === 'dropIn') await rmdir(path.dirname(item.path)).catch(() => {});
    } else if (dashboardOwned) {
      const stopped = await run(systemctlBin, ['--user', 'stop', 'loop-engineering-dashboard.service'], args.root);
      if (stopped.code !== 0) throw new Error(`Cannot stop the Dashboard service: ${stopped.stderr || stopped.stdout}`);
      for (const item of dashboardFiles) if (item.present && item.clean) await rm(item.path, { force: true });
      // A drop-in directory left empty is removed too.
      for (const item of dashboardFiles) if (item.kind === 'dropIn') await rmdir(path.dirname(item.path)).catch(() => {});
    }
    const reload = await run(systemctlBin, ['--user', 'daemon-reload'], args.root);
    if (reload.code !== 0) throw new Error(`Cannot reload user systemd units: ${reload.stderr || reload.stdout}`);
    await writeFile(agentsFile, agentsText.replace(block, ''));
    await rm(manifestFile, { force: true });
    plan.status = 'uninstalled'; plan.readOnly = false;
  } else plan.status = plan.ready ? 'ready' : 'review_required';

  console.log(args.json ? JSON.stringify(plan, null, 2) : `Hermes integration ${args.action}: ${plan.status}\nremoves: ${[...files, ...units].filter((item) => item.present).map((item) => display(item.path)).join(', ') || 'none'}${plan.dashboardRemoved ? ', loop-engineering-dashboard.service' : ''}\nmodified: ${modified.join(', ') || 'none'}\nretained: ${retained.join(', ')}${sharedQueue ? `\nwarning: ${sharedQueue}` : ''}`);
}
main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
