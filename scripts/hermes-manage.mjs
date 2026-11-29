#!/usr/bin/env node
// Plan-first, hash-audited removal of a Hermes integration installed by
// loop-engineering-hermes-install. Mirrors loop-engineering-openclaw-manage:
// it removes only what the install manifest records and what is unchanged,
// keeps queue runtime and evidence, and leaves a Dashboard it does not own.
import { createHash } from 'node:crypto';
import { access, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';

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
  const systemctlBin = args.systemctlBin || manifest.systemctlBin || 'systemctl';
  const display = (file) => (path.relative(args.root, file).startsWith('..') ? file : path.relative(args.root, file));

  const files = []; const units = [];
  for (const entry of manifest.files || []) {
    const file = path.resolve(args.root, entry.path);
    const present = await exists(file);
    const current = present ? await readFile(file, 'utf8') : '';
    (unitKinds.has(entry.kind) ? units : files).push({ kind: entry.kind, path: file, present, clean: present && sha256(current) === entry.sha256 });
  }
  const agentsFile = path.join(args.root, manifest.managedInstructions?.path || 'AGENTS.md');
  const agentsText = await exists(agentsFile) ? await readFile(agentsFile, 'utf8') : '';
  const block = manifest.managedInstructions?.content || '';
  const instructionsClean = Boolean(block) && sha256(block) === manifest.managedInstructions?.sha256 && agentsText.includes(block);
  const modified = [...files, ...units].filter((item) => item.present && !item.clean).map((item) => display(item.path));
  // The per-user Dashboard is removed only while it is exactly what this
  // installation wrote; otherwise another workspace or a person now owns it.
  const dashboardFiles = [];
  if (manifest.dashboard?.installed && manifest.dashboard.service) {
    const service = await readFile(manifest.dashboard.service, 'utf8').catch(() => null);
    dashboardFiles.push({ path: manifest.dashboard.service, present: service !== null, clean: service !== null && sha256(service) === manifest.dashboard.serviceSha256 });
    for (const dropIn of manifest.dashboard.dropIns ?? []) {
      const content = await readFile(dropIn, 'utf8').catch(() => null);
      dashboardFiles.push({ path: dropIn, present: content !== null, clean: content !== null && sha256(content) === manifest.dashboard.dropInSha256 });
    }
  }
  const dashboardOwned = dashboardFiles.length > 0 && dashboardFiles[0].clean;
  const retained = [
    `runtime/loops/${manifest.queue}`,
    'configs/loops/workspace-health.json',
    ...(dashboardFiles.length && !dashboardOwned ? [`${manifest.dashboard.service} (changed since install)`] : []),
    ...(manifest.dashboard?.skipped ? ['loop-engineering-dashboard.service (not installed by this integration)'] : [])
  ];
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
    dashboardRemoved: dashboardOwned,
    instructionsClean,
    modified,
    retained,
    ready: modified.length === 0 && instructionsClean
  };

  if (args.action === 'uninstall') {
    if (!plan.ready) throw new Error(`Refusing uninstall because managed content changed: ${[...modified, ...(!instructionsClean ? ['AGENTS.md managed block'] : [])].join(', ')}`);
    const timer = manifest.scheduler?.timer;
    if (timer && units.some((item) => item.present)) {
      const stopped = await run(systemctlBin, ['--user', 'disable', '--now', timer], args.root);
      if (stopped.code !== 0) throw new Error(`Cannot disable Hermes Loop scheduler timer ${timer}: ${stopped.stderr || stopped.stdout}`);
    }
    for (const item of [...files, ...units]) if (item.present && item.clean) await rm(item.path, { force: true });
    if (dashboardOwned) {
      const stopped = await run(systemctlBin, ['--user', 'stop', manifest.dashboard.unit || 'loop-engineering-dashboard.service'], args.root);
      if (stopped.code !== 0) throw new Error(`Cannot stop the Dashboard service: ${stopped.stderr || stopped.stdout}`);
      for (const item of dashboardFiles) if (item.present && item.clean) await rm(item.path, { force: true });
    }
    const reload = await run(systemctlBin, ['--user', 'daemon-reload'], args.root);
    if (reload.code !== 0) throw new Error(`Cannot reload user systemd units: ${reload.stderr || reload.stdout}`);
    await writeFile(agentsFile, agentsText.replace(block, ''));
    await rm(manifestFile, { force: true });
    plan.status = 'uninstalled'; plan.readOnly = false;
  } else plan.status = plan.ready ? 'ready' : 'review_required';

  console.log(args.json ? JSON.stringify(plan, null, 2) : `Hermes integration ${args.action}: ${plan.status}\nremoves: ${[...files, ...units].filter((item) => item.present).map((item) => display(item.path)).join(', ') || 'none'}${dashboardOwned ? ', loop-engineering-dashboard.service' : ''}\nmodified: ${modified.join(', ') || 'none'}\nretained: ${retained.join(', ')}`);
}
main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
