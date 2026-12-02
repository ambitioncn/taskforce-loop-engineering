#!/usr/bin/env node
import { access, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dispatcherSource, notifierSource, wrapperSource } from './hermes-sources.mjs';
import { dashboardDoctorChecks, dashboardForRoot, installedQueue, integrationManifests, nonDefaultBinary, normalizeAllowedHost, sharedQueueAdvice, shellQuote, userSystemdDir } from './install-shared.mjs';

function parseArgs(argv) {
  const out = { root: process.cwd(), queue: null, hermesBin: 'hermes', json: false };
  for (let i = 0; i < argv.length; i++) { const arg = argv[i]; if (arg === '--root') out.root = path.resolve(argv[++i]); else if (arg === '--queue') out.queue = argv[++i]; else if (arg === '--hermes-bin') out.hermesBin = argv[++i]; else if (arg === '--json') out.json = true; else if (arg === '--help' || arg === '-h') out.help = true; else throw new Error(`Unknown argument: ${arg}`); }
  return out;
}
function run(command, args, options = {}) { return new Promise((resolve) => { const child = spawn(command, args, { cwd: options.cwd, env: options.env || process.env, stdio: ['ignore', 'pipe', 'pipe'] }); let stdout = ''; let stderr = ''; child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; }); child.on('error', (error) => resolve({ code: 127, stdout, stderr: `${stderr}${error.message}` })); child.on('close', (code, signal) => resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr })); }); }
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

// Generated scripts only change when the installer is rerun. Compare each
// installed copy with what this package would write, so an npm upgrade that
// changes them is not silently missed. Warnings, not failures: the old copies
// still run.
async function generatedFileWarnings(root, queue, sharedQueue = null) {
  const manifest = await readFile(path.join(root, 'runtime/loop-engineering-hermes-install.json'), 'utf8').then(JSON.parse).catch(() => null);
  if (!manifest?.hermesBin) return [];
  const loopBin = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
  // The manifest is workspace data: a queue it records is validated like the
  // doctor's own (manifests written before the queue was recorded use the
  // doctor's). Manifests written before the language was recorded fall back
  // to the queue config.
  const queueName = manifest.queue === undefined ? queue : installedQueue(null, manifest);
  const queueLanguage = manifest.language ?? await readFile(path.join(root, `configs/loops/queues/${queueName}.json`), 'utf8').then((value) => JSON.parse(value).language).catch(() => undefined);
  const options = { hermesBin: manifest.hermesBin, language: queueLanguage === 'zh' ? 'zh' : 'en', queue: queueName, loopBin };
  const expected = { dispatcher: dispatcherSource(options), wrapper: wrapperSource(options), notifier: notifierSource(options) };
  const relative = { dispatcher: 'scripts/loops/hermes-loop-dispatch.mjs', wrapper: 'scripts/loops/hermes-loop.mjs', notifier: 'scripts/loops/hermes-loop-notify.mjs' };
  // Name the dashboard settings in use, so following this advice cannot switch
  // a Tailnet dashboard back to localhost or drop its extra host names.
  const listen = (await dashboardForRoot(root))?.listen ?? (['localhost', 'tailscale'].includes(manifest.dashboard?.listen) ? manifest.dashboard.listen : 'localhost');
  const hosts = (Array.isArray(manifest.dashboard?.allowedHosts) ? manifest.dashboard.allowedHosts : []).flatMap((value) => { try { return [normalizeAllowedHost(value, 4174)]; } catch { return []; } });
  // Name the programs the install recorded when they are not the defaults on
  // PATH, so the rerun keeps them. Every value is shell-quoted.
  const hermesBin = await nonDefaultBinary(manifest.hermesBin, 'hermes');
  const systemctlBin = await nonDefaultBinary(manifest.systemctlBin, 'systemctl');
  const tailscaleBin = listen === 'tailscale' ? await nonDefaultBinary(manifest.dashboard?.tailscaleBin, 'tailscale') : null;
  const flags = [...(hermesBin ? [['--hermes-bin', hermesBin]] : []), ...(systemctlBin ? [['--systemctl-bin', systemctlBin]] : []), ['--dashboard-listen', listen], ...hosts.map((value) => ['--allowed-host', value]), ...(tailscaleBin ? [['--tailscale-bin', tailscaleBin]] : [])];
  const quoted = (pairs) => pairs.flatMap(([flag, value]) => [flag, shellQuote(value)]);
  const command = ['loop-engineering-hermes-install', '--root', shellQuote(root), ...quoted([['--queue', options.queue], ['--language', options.language]]), '--confirm-install', '--force', ...quoted(flags)].join(' ');
  // While OpenClaw records the same queue the installer refuses that rerun,
  // even with --force, so point at the separation steps instead.
  const upgrade = sharedQueue
    ? 'it is regenerated once the integrations use separate queues (follow the queue_not_shared steps; until then the installer refuses to reinstall on the shared queue)'
    : `rerun ${command} to regenerate it (this also rewrites the queue config, the scheduler units and the managed AGENTS.md block)`;
  const warnings = [];
  for (const [kind, content] of Object.entries(expected)) {
    const installed = await readFile(path.join(root, relative[kind]), 'utf8').catch(() => null);
    if (installed === null) continue;
    const installedSha = sha256(installed);
    if (installedSha === sha256(content)) continue;
    const recorded = Array.isArray(manifest.files) ? manifest.files.find((file) => file.kind === kind)?.sha256 : undefined;
    const edited = recorded !== undefined && recorded !== installedSha;
    warnings.push({
      id: `generated_file_${edited ? 'edited' : 'outdated'}:${relative[kind]}`,
      detail: edited
        ? `${relative[kind]} was edited after installation and differs from what this package generates; ${upgrade}, which overwrites the edits.`
        : `${relative[kind]} was generated by another Loop Engineering version or package location (the wrapper runs the CLI it was generated for); ${upgrade}.`
    });
  }
  return warnings;
}

async function present(file) { try { await access(file); return true; } catch { return false; } }

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log('Usage: loop-engineering-hermes-doctor [--root workspace] [--queue <installed queue>] [--hermes-bin hermes] [--json]'); return; }
  const manifest = await readFile(path.join(args.root, integrationManifests.hermes), 'utf8').then(JSON.parse).catch(() => null);
  args.queue = installedQueue(args.queue, manifest);
  const systemdUserDir = userSystemdDir();
  const required = [`configs/loops/queues/${args.queue}.json`, 'configs/loops/workspace-health.json', 'scripts/loops/hermes-loop-dispatch.mjs', 'scripts/loops/hermes-loop.mjs', 'scripts/loops/hermes-loop-notify.mjs', 'runtime/loop-engineering-hermes-install.json', 'AGENTS.md', path.relative(args.root, path.join(systemdUserDir, `hermes-loop-${args.queue}-scheduler.service`)), path.relative(args.root, path.join(systemdUserDir, `hermes-loop-${args.queue}-scheduler.timer`))];
  const checks = []; for (const relative of required) checks.push({ id: `file:${relative}`, ok: await present(path.join(args.root, relative)) });
  checks.push(...await dashboardDoctorChecks({ root: args.root, manifest, gateway: 'hermes', systemdDir: systemdUserDir }));
  const agentsText = await readFile(path.join(args.root, 'AGENTS.md'), 'utf8').catch(() => '');
  const blockStart = agentsText.indexOf('<!-- loop-engineering:hermes:start -->');
  checks.push({ id: 'managed_instructions', ok: blockStart !== -1 && agentsText.indexOf('<!-- loop-engineering:hermes:end -->', blockStart) !== -1, detail: 'AGENTS.md managed Loop Engineering block' });
  const cli = await run(args.hermesBin, ['--version'], { cwd: args.root }); checks.push({ id: 'hermes_cli', ok: cli.code === 0, detail: (cli.stdout || cli.stderr).trim().slice(0, 300) });
  const sendHelp = await run(args.hermesBin, ['send', '--help'], { cwd: args.root }); checks.push({ id: 'hermes_send', ok: sendHelp.code === 0, detail: (sendHelp.stdout || sendHelp.stderr).trim().slice(0, 300) });
  const queueFile = path.join(args.root, `configs/loops/queues/${args.queue}.json`);
  if (await present(queueFile)) { try { const queue = JSON.parse(await readFile(queueFile, 'utf8')); checks.push({ id: 'queue_config', ok: queue.queue === args.queue && queue.dispatcher === 'node scripts/loops/hermes-loop-dispatch.mjs' }); } catch (error) { checks.push({ id: 'queue_config', ok: false, detail: error.message }); } }
  const notifier = path.join(args.root, 'scripts/loops/hermes-loop-notify.mjs');
  if (await present(notifier)) { const dry = await run(process.execPath, [notifier, 'Loop Engineering notification dry-run'], { cwd: args.root, env: { ...process.env, LOOP_NOTIFICATION_DRY_RUN: '1', LOOP_NOTIFICATION_SOURCE: JSON.stringify({ channel: 'telegram', target: 'telegram:loop-doctor-dry-run' }) } }); checks.push({ id: 'notification_dry_run', ok: dry.code === 0 && dry.stdout.includes('"dryRun":true'), detail: (dry.stdout || dry.stderr).trim().slice(0, 500) }); }
  const sharedQueue = await sharedQueueAdvice({ root: args.root, platform: 'hermes', queue: args.queue });
  if (sharedQueue) checks.push({ id: 'queue_not_shared', ok: false, detail: sharedQueue });
  const warnings = await generatedFileWarnings(args.root, args.queue, sharedQueue);
  const failed = checks.filter((check) => !check.ok); const report = { version: 1, platform: 'hermes', status: failed.length ? 'fail' : 'ok', readOnly: true, externalWrite: false, root: args.root, queue: args.queue, checks, failed: failed.map((check) => check.id), warnings };
  console.log(args.json ? JSON.stringify(report, null, 2) : [`Hermes Loop doctor: ${report.status}`, `checks: ${checks.length - failed.length}/${checks.length}`, `failed: ${report.failed.join(', ') || 'none'}`, ...(sharedQueue ? [sharedQueue] : []), ...warnings.map((warning) => `warning: ${warning.detail}`)].join('\n')); if (failed.length) process.exitCode = 1;
}
main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
