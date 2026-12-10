#!/usr/bin/env node
import { access, readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { dispatcherSource } from './openclaw-install.mjs';
import path from 'node:path';
import { diagnosticSources, verifyDiagnosticRuntime, diagnosticEnvironment } from '../lib/openclaw-diagnostic-source.mjs';
import { trustedBinary, lingerWarning, dashboardDoctorChecks, schedulerTimerWarning, installedQueue, installedWorkerAgent, integrationManifests, manageCommand, sharedQueueAdvice, userSystemdDir } from './install-shared.mjs';

function parseArgs(argv) {
  const out = { root: process.cwd(), queue: null, workerAgent: null, openclawBin: 'openclaw', json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root') out.root = path.resolve(argv[++i]);
    else if (arg === '--queue') out.queue = argv[++i];
    else if (arg === '--worker-agent') out.workerAgent = argv[++i];
    else if (arg === '--openclaw-bin') out.openclawBin = argv[++i];
    else if (arg === '--systemctl-bin') out.systemctlBin = argv[++i];
    else if (arg === '--loginctl-bin') out.loginctlBin = argv[++i];
    else if (arg === '--claude-bin') out.claudeBin = argv[++i];
    else if (['--source-channel', '--source-account', '--source-target'].includes(arg)) {
      const key = { '--source-channel': 'sourceChannel', '--source-account': 'sourceAccount', '--source-target': 'sourceTarget' }[arg];
      const value = argv[++i];
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
      out[key] = value;
    }
    else if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}

function run(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env || process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ code: 127, stdout, stderr: `${stderr}${error.message}` }));
    child.on('close', (code, signal) => resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr }));
  });
}

// The markers openclaw-install.mjs writes around its AGENTS.md block.
const blockMarkers = { start: '<!-- loop-engineering:openclaw:start -->', end: '<!-- loop-engineering:openclaw:end -->' };

async function present(file) { try { await access(file); return true; } catch { return false; } }

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log('Usage: loop-engineering-openclaw-doctor [--root workspace] [--queue <installed queue>] [--worker-agent <installed agent>] [--openclaw-bin openclaw] [--source-channel channel] [--source-account account] [--source-target dry-run-target] [--loginctl-bin loginctl] [--claude-bin claude] [--json]');
    return;
  }
  const manifest = await readFile(path.join(args.root, integrationManifests.openclaw), 'utf8').then(JSON.parse).catch(() => null);
  args.queue = installedQueue(args.queue, manifest);
  const worker = installedWorkerAgent(args.workerAgent, manifest);
  args.workerAgent = worker.workerAgent;
  const required = [
    `configs/loops/queues/${args.queue}.json`,
    'configs/loops/workspace-health.json',
    'scripts/loops/openclaw-loop-dispatch.mjs',
    'scripts/loops/openclaw-loop.mjs',
    'scripts/loops/openclaw-loop-notify.mjs',
    'scripts/loops/openclaw-loop-gate.mjs',
    'AGENTS.md'
  ];
  const systemdUserDir = userSystemdDir();
  required.push(
    path.relative(args.root, path.join(systemdUserDir, `openclaw-loop-${args.queue}-scheduler.service`)),
    path.relative(args.root, path.join(systemdUserDir, `openclaw-loop-${args.queue}-scheduler.timer`))
  );
  const checks = [];
  for (const relative of required) checks.push({ id: `file:${relative}`, ok: await present(path.join(args.root, relative)) });
  checks.push(...await dashboardDoctorChecks({ root: args.root, manifest, gateway: 'openclaw', systemdDir: systemdUserDir }));
  const agentsText = await readFile(path.join(args.root, 'AGENTS.md'), 'utf8').catch(() => '');
  // The block the installer manages, between its markers (null when absent).
  const blockStart = agentsText.indexOf(blockMarkers.start);
  const blockEnd = blockStart === -1 ? -1 : agentsText.indexOf(blockMarkers.end, blockStart);
  const managedBlock = blockEnd === -1 ? null : agentsText.slice(blockStart, blockEnd + blockMarkers.end.length);
  checks.push({ id: 'managed_instructions', ok: managedBlock !== null, detail: 'AGENTS.md managed Loop Engineering block' });
  let runtimeVerified = false;
  try {
    const executable = await verifyDiagnosticRuntime(args);
    args.openclawBin = executable;
    runtimeVerified = true;
    checks.push({ id: 'diagnostic_runtime', ok: true, detail: executable });
  } catch (error) { checks.push({ id: 'diagnostic_runtime', ok: false, detail: error.message }); }
  const cli = await run(args.openclawBin, ['--version'], { cwd: args.root });
  checks.push({ id: 'openclaw_cli', ok: cli.code === 0, detail: (cli.stdout || cli.stderr).trim().slice(0, 300) });
  const agentsResult = await run(args.openclawBin, ['agents', 'list', '--json'], { cwd: args.root });
  let agents = [];
  try { agents = JSON.parse(agentsResult.stdout); } catch { /* reported below */ }
  checks.push({ id: 'worker_agent', ok: agentsResult.code === 0 && Array.isArray(agents) && agents.some((agent) => agent?.id === args.workerAgent), detail: `${args.workerAgent} (${worker.source.replace('_', ' ')})` });
  let claudeOutdatedWarning = null;
  const queueFile = path.join(args.root, `configs/loops/queues/${args.queue}.json`);
  if (await present(queueFile)) {
    try {
      const queue = JSON.parse(await readFile(queueFile, 'utf8'));
      const workerRuntime = manifest?.workerRuntime ?? 'openclaw';
      checks.push({ id: 'queue_config', ok: queue.queue === args.queue && queue.dispatcher === 'node scripts/loops/openclaw-loop-dispatch.mjs' && (queue.workerRuntime ?? 'openclaw') === workerRuntime && ['openclaw', 'claude-code'].includes(workerRuntime) });
      if (workerRuntime === 'claude-code') {
        // The dispatcher must be what the install wrote (its recorded hash)
        // and what this package would write now; say which, and what to do.
        const dispatcher = await readFile(path.join(args.root, 'scripts/loops/openclaw-loop-dispatch.mjs'), 'utf8').catch(() => null);
        const recorded = manifest?.managedFiles?.find(x => x.path === 'scripts/loops/openclaw-loop-dispatch.mjs');
        const upgrade = await manageCommand({ root: args.root, platform: 'openclaw', manifest, action: 'upgrade' });
        const unrecorded = dispatcher !== null && !recorded?.sha256;
        const edited = dispatcher !== null && !unrecorded && createHash('sha256').update(dispatcher).digest('hex') !== recorded.sha256;
        // The Claude program and model the dispatcher runs must be the ones the
        // manifest records; any other difference is a package change.
        const runsRecorded = dispatcher !== null && dispatcher.includes(`binary: ${JSON.stringify(manifest.claudeBin)}`)
          && dispatcher.includes(`LOOP_CLAUDE_MODEL: ${JSON.stringify(manifest.claudeModel || '')}`);
        const outdated = dispatcher !== null && !edited && !unrecorded && runsRecorded && dispatcher !== dispatcherSource({ ...manifest, workerRuntime });
        // Missing, edited or unrecorded fails; written by another version is a
        // warning (as for the OpenClaw worker) until it is regenerated.
        checks.push({ id: 'claude_dispatcher_integrity', ok: dispatcher !== null && !edited && !unrecorded && runsRecorded, ...(dispatcher === null
          ? { detail: `scripts/loops/openclaw-loop-dispatch.mjs is missing; regenerate it with ${upgrade}.` }
          : unrecorded ? { detail: `The install manifest records no hash for scripts/loops/openclaw-loop-dispatch.mjs; regenerate it with ${upgrade}.` }
            : edited ? { detail: `scripts/loops/openclaw-loop-dispatch.mjs was changed after installation; check it, then regenerate it with ${upgrade}.` }
              : !runsRecorded ? { detail: `scripts/loops/openclaw-loop-dispatch.mjs runs a Claude program or model other than the install manifest records; check both, then regenerate it with ${upgrade}.` } : {}) });
        if (outdated) claudeOutdatedWarning = { id: 'generated_file_outdated:scripts/loops/openclaw-loop-dispatch.mjs', detail: `Written by another Loop Engineering version or package location; regenerate it with ${upgrade}.` };
        // Never run the program the manifest names unless it is the claude on
        // PATH or the operator names it (--claude-bin): the manifest is
        // workspace data a worker can edit.
        const claudeBin = await trustedBinary({ explicit: args.claudeBin, recorded: manifest.claudeBin, defaultName: 'claude', flag: '--claude-bin' })
          .catch((error) => { checks.push({ id: 'claude_code_cli', ok: false, detail: error.message }); return null; });
        if (claudeBin) {
          const version = await run(claudeBin, ['--version'], { cwd: args.root });
          checks.push({ id: 'claude_code_cli', ok: version.code === 0 && /Claude Code/.test(version.stdout), detail: version.stdout.trim().slice(0, 100) });
          const auth = await run(claudeBin, ['auth', 'status'], { cwd: args.root });
          let loggedIn = false;
          try { loggedIn = JSON.parse(auth.stdout).loggedIn === true; } catch {}
          checks.push({ id: 'claude_code_auth', ok: auth.code === 0 && loggedIn, detail: loggedIn ? 'authenticated (identity omitted)' : 'Claude Code login required: run claude once and log in' });
        }
      }
    } catch (error) { checks.push({ id: 'queue_config', ok: false, detail: error.message }); }
  }
  const notifier = path.join(args.root, 'scripts/loops/openclaw-loop-notify.mjs');
  let notificationSources = [];
  try { if (runtimeVerified) notificationSources = await diagnosticSources(args, run); }
  catch (error) { checks.push({ id: 'notification_channels', ok: false, detail: error.message }); }
  if (runtimeVerified && await present(notifier)) {
    for (const source of notificationSources) {
      const smoke = await run(process.execPath, [notifier, 'Loop Engineering notification dry-run'], {
        cwd: args.root,
        env: { ...diagnosticEnvironment(), LOOP_NOTIFICATION_DRY_RUN: '1', LOOP_NOTIFICATION_SOURCE: JSON.stringify(source) }
      });
      checks.push({ id: 'notification_dry_run', channel: source.channel, account: source.account, ok: smoke.code === 0, detail: (smoke.stdout || smoke.stderr).trim().slice(0, 500) });
    }
  }
  const gateBridge = path.join(args.root, 'scripts/loops/openclaw-loop-gate.mjs');
  if (await present(gateBridge)) {
    const syntax = await run(process.execPath, ['--check', gateBridge], { cwd: args.root });
    checks.push({ id: 'human_gate_bridge_syntax', ok: syntax.code === 0, detail: (syntax.stderr || syntax.stdout).trim().slice(0, 500) });
    const selfTest = await run(process.execPath, [gateBridge, '--self-test'], { cwd: args.root, env: { ...process.env, LOOP_WORKSPACE_ROOT: args.root } });
    checks.push({ id: 'human_gate_bridge_self_test', ok: selfTest.code === 0 && /"externalWrite":false/.test(selfTest.stdout), detail: (selfTest.stdout || selfTest.stderr).trim().slice(0, 500) });
  }
  const sharedQueue = await sharedQueueAdvice({ root: args.root, platform: 'openclaw', queue: args.queue });
  if (sharedQueue) checks.push({ id: 'queue_not_shared', ok: false, detail: sharedQueue });
  const failed = checks.filter((check) => !check.ok);
  // A dispatcher written before the completion rules does not tell the
  // worker how to finish a task (0.16.12); the installer rewrites it.
  const warnings = claudeOutdatedWarning ? [claudeOutdatedWarning] : [];
  // The manager names the programs the install recorded (--openclaw-bin,
  // --systemctl-bin, --tailscale-bin) when they are not the defaults on PATH,
  // since it refuses a recorded program it is not told about.
  const upgradeCommand = await manageCommand({ root: args.root, platform: 'openclaw', manifest, action: 'upgrade' });
  const dispatcherText = await readFile(path.join(args.root, 'scripts/loops/openclaw-loop-dispatch.mjs'), 'utf8').catch(() => null);
  if (dispatcherText !== null && (!dispatcherText.includes('completion_rules') || !dispatcherText.includes('LOOP_HUMAN_INPUT_CONTEXT_FILE'))) {
    warnings.push({ id: 'generated_file_outdated:scripts/loops/openclaw-loop-dispatch.mjs', detail: `Written by an older Loop Engineering version: it does not tell the worker how to finish a task or where a person's answers are. Upgrade it with ${upgradeCommand} (it reuses the queue and options of the existing install).` });
  } else if (dispatcherText !== null && !dispatcherText.includes('LOOP_ITEM_REVIEW_TOKEN')) {
    // 0.16.19: an item review run gets a one-time token to record its verdict.
    warnings.push({ id: 'generated_file_outdated:scripts/loops/openclaw-loop-dispatch.mjs', detail: `Written by an older Loop Engineering version: it does not pass the review token to the worker, so project item review runs cannot record a verdict. Upgrade it with ${upgradeCommand} (it reuses the queue and options of the existing install).` });
  } else if (dispatcherText !== null && !dispatcherText.includes('LOOP_CURRENT_STATE_FILE')) {
    // Unreleased: the worker reads current_state.json instead of the whole
    // checkpoint history and keeps one checkpoint per deliverable batch.
    warnings.push({ id: 'generated_file_outdated:scripts/loops/openclaw-loop-dispatch.mjs', detail: `Written by an older Loop Engineering version: it does not point the worker at the current state file, so the worker rereads the whole checkpoint history and writes a checkpoint per small fix. Upgrade it with ${upgradeCommand} (it reuses the queue and options of the existing install).` });
  } else if (dispatcherText !== null && !dispatcherText.includes('LOOP_TURN_TIMEOUT_MS') && (manifest?.workerRuntime ?? 'openclaw') === 'openclaw') {
    // (A Claude Code worker has no agent time limit of its own: the runner's
    // timeoutMs stops it.)
    // Unreleased: the agent's own time limit follows the queue's timeoutMs.
    warnings.push({ id: 'generated_file_outdated:scripts/loops/openclaw-loop-dispatch.mjs', detail: `Written by an older Loop Engineering version: the worker's time limit is fixed at 30 minutes, whatever the queue's timeoutMs. Upgrade it with ${upgradeCommand} (it reuses the queue and options of the existing install).` });
  }
  // A wrapper from before 0.16.16 starts a worker even for a status question.
  const wrapperText = await readFile(path.join(args.root, 'scripts/loops/openclaw-loop.mjs'), 'utf8').catch(() => null);
  if (wrapperText !== null && !wrapperText.includes('inboxTasks')) {
    warnings.push({ id: 'generated_file_outdated:scripts/loops/openclaw-loop.mjs', detail: `Written by an older Loop Engineering version: it starts a worker even when nothing was queued. Upgrade it with ${upgradeCommand} (it reuses the queue and options of the existing install).` });
  } else if (wrapperText !== null && !wrapperText.includes('requeues a finished one')) {
    // 0.16.19: an amendment that requeues a finished task starts a worker.
    warnings.push({ id: 'generated_file_outdated:scripts/loops/openclaw-loop.mjs', detail: `Written by an older Loop Engineering version: an amendment to a finished task waits for the scheduler instead of starting. Upgrade it with ${upgradeCommand} (it reuses the queue and options of the existing install).` });
  }
  // 0.16.19: the chat agent passes LOOP ITEM decisions to route. Only the
  // managed block counts: the rest of AGENTS.md is the user's.
  if (managedBlock !== null && !managedBlock.includes('LOOP ITEM')) {
    warnings.push({ id: 'generated_file_outdated:AGENTS.md', detail: `The Loop Engineering block in AGENTS.md is from an older version: the agent is not told to pass project item decisions (LOOP ITEM …) to route. Upgrade it with ${upgradeCommand} (it reuses the queue and options of the existing install).` });
  }
  const queueLanguage = await readFile(path.join(args.root, 'configs/loops/queues', `${args.queue}.json`), 'utf8').then((raw) => JSON.parse(raw).language, () => undefined);
  const timerWarning = await schedulerTimerWarning({ systemctlBin: args.systemctlBin, timer: `openclaw-loop-${args.queue}-scheduler.timer`, language: queueLanguage });
  if (timerWarning) warnings.push(timerWarning);
  // The scheduler timer stops after a reboot or logout without lingering.
  const linger = await lingerWarning({ loginctlBin: args.loginctlBin, language: queueLanguage });
  if (linger) warnings.push(linger);
  const report = { version: 1, status: failed.length ? 'fail' : 'ok', warnings, readOnly: true, externalWrite: false, root: args.root, queue: args.queue, workerAgent: args.workerAgent, workerAgentSource: worker.source, notificationSources, checks, failed: failed.map((check) => check.id) };
  console.log(args.json ? JSON.stringify(report, null, 2) : `OpenClaw Loop doctor: ${report.status}\nchecks: ${checks.length - failed.length}/${checks.length}\nfailed: ${report.failed.join(', ') || 'none'}${failed.filter((check) => check.detail).map((check) => `\n  ${check.id}: ${check.detail}`).join('')}${warnings.map((warning) => `\nwarning: ${warning.detail}`).join('')}${sharedQueue ? `\n${sharedQueue}` : ''}`);
  if (failed.length) process.exitCode = 1;
}

main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
