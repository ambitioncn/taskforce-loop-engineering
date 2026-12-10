#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { access, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { dashboardForRoot, dashboardRemoval, sharedQueueAdvice, trustedBinary, userSystemdDir } from './install-shared.mjs';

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
  const out = { root: process.cwd(), action: 'uninstall-plan', json: false, confirmUninstall: false, confirmUpgrade: false, systemctlBin: null, openclawBin: null, tailscaleBin: null };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root') out.root = path.resolve(argv[++i]);
    else if (arg === '--action') out.action = argv[++i];
    else if (arg === '--confirm-uninstall') out.confirmUninstall = true;
    else if (arg === '--confirm-upgrade') out.confirmUpgrade = true;
    else if (arg === '--systemctl-bin') out.systemctlBin = argv[++i];
    else if (arg === '--openclaw-bin') out.openclawBin = argv[++i];
    else if (arg === '--tailscale-bin') out.tailscaleBin = argv[++i];
    else if (arg === '--enable-linger') out.enableLinger = true;
    else if (arg === '--claude-bin') out.claudeBin = argv[++i];
    else if (arg === '--loginctl-bin') out.loginctlBin = argv[++i];
    else if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log('Usage: loop-engineering-openclaw-manage --action upgrade-plan|upgrade|uninstall-plan|uninstall [--root workspace] [--confirm-upgrade|--confirm-uninstall] [--systemctl-bin systemctl] [--openclaw-bin openclaw] [--tailscale-bin tailscale] [--claude-bin claude] [--enable-linger] [--loginctl-bin loginctl] [--json]'); return; }
  if (!['upgrade-plan', 'upgrade', 'uninstall-plan', 'uninstall'].includes(args.action)) throw new Error('Unsupported action.');
  // Each action takes its own confirmation, so a copied upgrade command
  // cannot confirm an uninstall.
  if (args.action === 'uninstall' && !args.confirmUninstall) throw new Error('uninstall requires --confirm-uninstall.');
  if (args.action === 'upgrade' && !args.confirmUpgrade) throw new Error('upgrade requires --confirm-upgrade.');
  const manifestFile = path.join(args.root, 'runtime', 'loop-engineering-openclaw-install.json');
  if (!await exists(manifestFile)) throw new Error('OpenClaw integration manifest not found; refusing unmanaged removal.');
  const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
  // The manifest lives in the workspace, so every path it names is checked
  // against where the installer writes, computed here.
  const queue = String(manifest.queue ?? '');
  if (!/^[a-zA-Z0-9._-]+$/.test(queue)) throw new Error('The install manifest records an invalid queue; refusing.');
  const systemdDir = userSystemdDir();
  const expectedFiles = new Set([`configs/loops/queues/${queue}.json`, 'scripts/loops/openclaw-loop-dispatch.mjs', 'scripts/loops/openclaw-loop.mjs', 'scripts/loops/openclaw-loop-notify.mjs', 'scripts/loops/openclaw-loop-gate.mjs']);
  const files = [];
  for (const entry of manifest.managedFiles || []) {
    const relative = path.posix.normalize(String(entry.path ?? '').split(path.sep).join('/'));
    if (!expectedFiles.has(relative)) throw new Error(`The install manifest lists ${JSON.stringify(entry.path)}, which the OpenClaw installer does not write; refusing.`);
    const file = path.join(args.root, relative);
    const present = await exists(file);
    const current = present ? await readFile(file, 'utf8') : '';
    files.push({ path: relative, present, clean: present && sha256(current) === entry.sha256 });
  }
  const expectedUnits = new Set([`openclaw-loop-${queue}-scheduler.service`, `openclaw-loop-${queue}-scheduler.timer`]);
  const units = [];
  for (const entry of manifest.managedUnits || []) {
    if (!expectedUnits.has(entry.unit)) throw new Error(`The install manifest lists unit ${JSON.stringify(entry.unit)}, which the OpenClaw installer does not write for queue ${queue}; refusing.`);
    const file = path.join(systemdDir, entry.unit);
    if (entry.path !== undefined && path.resolve(String(entry.path)) !== file) throw new Error(`The install manifest records ${entry.unit} at ${entry.path}, not in this user's systemd directory ${systemdDir}; run as the installing user or remove it by hand.`);
    const present = await exists(file);
    const current = present ? await readFile(file, 'utf8') : '';
    units.push({ path: file, unit: entry.unit, sha256: entry.sha256, present, clean: present && sha256(current) === entry.sha256 });
  }
  if ((manifest.managedInstructions?.path ?? 'AGENTS.md') !== 'AGENTS.md') throw new Error('The install manifest records managed instructions outside AGENTS.md; refusing.');
  const agentsFile = path.join(args.root, 'AGENTS.md');
  const agentsText = await exists(agentsFile) ? await readFile(agentsFile, 'utf8') : '';
  const block = manifest.managedInstructions?.content || '';
  const instructionsClean = Boolean(block) && sha256(block) === manifest.managedInstructions?.sha256 && agentsText.includes(block);
  const modified = [...files.filter((item) => item.present && !item.clean).map((item) => item.path), ...units.filter((item) => item.present && !item.clean).map((item) => item.path)];
  // The per-user dashboard is removed only while it is exactly what this
  // installation wrote and no other integration in this workspace still uses
  // it; otherwise only this integration's gateway drop-in goes.
  const dashboard = await dashboardRemoval({ root: args.root, platform: 'openclaw', manifest, systemdDir, sha256 });
  const dashboardFiles = dashboard.files;
  const dashboardOwned = dashboard.owned;
  const dashboardShared = dashboardOwned && dashboard.sharedWith.length > 0;
  const retained = [
    ...(manifest.retainedOnUninstall || []),
    ...(dashboardFiles.length && !dashboardOwned && dashboardFiles[0].present ? [`${dashboardFiles[0].path} (${dashboard.reason})`] : []),
    ...(dashboardShared ? [`${dashboardFiles[0].path} (still used by ${dashboard.sharedWith.join(', ')})`] : [])
  ];
  const sharedQueue = await sharedQueueAdvice({ root: args.root, platform: 'openclaw', queue });
  const plan = { version: 3, action: args.action, readOnly: args.action.endsWith('-plan'), installStatus: manifest.status ?? 'installed', queue: manifest.queue, workerAgent: manifest.workerAgent, files, units, dashboard: dashboardFiles, dashboardRemoved: dashboardOwned && !dashboardShared, instructionsClean, modified, retained, ready: modified.length === 0 && instructionsClean, ...(sharedQueue ? { sharedQueue } : {}) };
  if (args.action === 'uninstall') {
    if (!plan.ready) throw new Error(`Refusing uninstall because managed content changed: ${[...modified, ...(!instructionsClean ? ['AGENTS.md managed block'] : [])].join(', ')}${sharedQueue ? `. ${sharedQueue}` : ''}`);
    const systemctlBin = await trustedBinary({ explicit: args.systemctlBin, recorded: manifest.systemctlBin, defaultName: 'systemctl', flag: '--systemctl-bin' });
    const timer = units.find((item) => item.unit.endsWith('.timer'));
    if (timer) {
      const stopped = await run(systemctlBin, ['--user', 'disable', '--now', timer.unit], args.root);
      if (stopped.code !== 0) throw new Error(`Cannot disable Loop scheduler timer ${timer.unit}: ${stopped.stderr || stopped.stdout}`);
    }
    for (const item of files) if (item.present && item.clean) await rm(path.join(args.root, item.path), { force: true });
    for (const item of units) if (item.present && item.clean) await rm(item.path, { force: true });
    if (dashboardShared) {
      for (const item of dashboardFiles) if (item.gateway === 'openclaw' && item.present && item.clean) await rm(item.path, { force: true });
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
  } else if (args.action === 'upgrade') {
    if (!plan.ready) throw new Error(`Refusing upgrade because managed content changed: ${[...modified, ...(!instructionsClean ? ['AGENTS.md managed block'] : [])].join(', ')}${sharedQueue ? `. ${sharedQueue}` : ''}`);
    // The installer refuses a queue Hermes also records, even with --force;
    // say so before running it rather than relaying its failure.
    if (sharedQueue) throw new Error(`Refusing upgrade: ${sharedQueue}`);
    const workerAgent = String(manifest.workerAgent ?? '');
    if (!/^[a-zA-Z0-9._-]+$/.test(workerAgent)) throw new Error('The install manifest records an invalid worker agent; refusing.');
    // The installer keeps the listen mode and extra hosts of this workspace's
    // dashboard unit (which Hermes may have changed), else the manifest's.
    const listen = (await dashboardForRoot(args.root, systemdDir))?.listen ?? (manifest.dashboard?.listen === 'tailscale' ? 'tailscale' : 'localhost');
    const systemctlBin = await trustedBinary({ explicit: args.systemctlBin, recorded: manifest.systemctlBin, defaultName: 'systemctl', flag: '--systemctl-bin' });
    const openclawBin = await trustedBinary({ explicit: args.openclawBin, recorded: manifest.openclawBin, defaultName: 'openclaw', flag: '--openclaw-bin' });
    const tailscaleBin = listen === 'tailscale' ? await trustedBinary({ explicit: args.tailscaleBin, recorded: manifest.dashboard?.tailscaleBin, defaultName: 'tailscale', flag: '--tailscale-bin' }) : 'tailscale';
    // A Claude Code worker's program, trusted as the others are.
    const claudeBin = manifest.workerRuntime === 'claude-code' ? await trustedBinary({ explicit: args.claudeBin, recorded: manifest.claudeBin, defaultName: 'claude', flag: '--claude-bin' }) : null;
    const installer = fileURLToPath(new URL('./openclaw-install.mjs', import.meta.url));
    const result = await run(process.execPath, [installer, '--root', args.root, '--queue', queue, '--worker-agent', workerAgent, ...(claudeBin ? ['--worker-runtime', 'claude-code', '--claude-bin', claudeBin, '--claude-model', typeof manifest.claudeModel === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:\/\[\]-]{0,99}$/.test(manifest.claudeModel) ? manifest.claudeModel : 'default'] : []), '--language', manifest.language === 'zh' ? 'zh' : 'en', '--openclaw-bin', openclawBin, '--systemctl-bin', systemctlBin, '--dashboard-listen', listen, '--tailscale-bin', tailscaleBin, ...(args.enableLinger ? ['--enable-linger'] : []), ...(args.loginctlBin ? ['--loginctl-bin', args.loginctlBin] : []), '--confirm-install', '--force', '--json'], args.root);
    if (result.code !== 0) throw new Error(`upgrade installer failed: ${result.stderr || result.stdout}`);
    plan.status = 'upgraded'; plan.readOnly = false;
    // The installer's lingering report (its hint when lingering is off).
    try { const report = JSON.parse(result.stdout); if (report?.linger) plan.linger = report.linger; } catch {}
  } else plan.status = plan.ready ? 'ready' : 'review_required';
  console.log(args.json ? JSON.stringify(plan, null, 2) : `OpenClaw integration ${args.action}: ${plan.status}\nmodified: ${modified.join(', ') || 'none'}\nretained: ${plan.retained.join(', ') || 'none'}${sharedQueue ? `\nwarning: ${sharedQueue}` : ''}${plan.linger?.hint ? `\nwarning: ${plan.linger.hint}` : ''}${plan.linger?.status === 'turned_on' ? `\nlinger: turned on for ${plan.linger.user}` : ''}`);
}
main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
