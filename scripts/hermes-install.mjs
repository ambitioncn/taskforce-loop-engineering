#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { ensureLinger, applyManagedInstructions, dashboardNote, dashboardSettings, installDashboardUnlessShared, integrationQueueConflict, manageCommand, normalizeAllowedHost, schedulerCollision } from './install-shared.mjs';
import { dispatcherSource, notifierSource, text, wrapperSource } from './hermes-sources.mjs';

function parseArgs(argv) {
  const out = { root: process.cwd(), queue: 'agent-tasks', hermesBin: 'hermes', systemctlBin: 'systemctl', dashboardListen: null, allowedHosts: null, tailscaleBin: 'tailscale', language: 'auto', json: false, confirmInstall: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root') out.root = path.resolve(argv[++i]);
    else if (arg === '--queue') out.queue = argv[++i];
    else if (arg === '--hermes-bin') out.hermesBin = argv[++i];
    else if (arg === '--systemctl-bin') out.systemctlBin = argv[++i];
    else if (arg === '--enable-linger') out.enableLinger = true;
    else if (arg === '--loginctl-bin') out.loginctlBin = argv[++i];
    else if (arg === '--dashboard-listen') out.dashboardListen = argv[++i];
    else if (arg === '--tailscale-bin') out.tailscaleBin = argv[++i];
    else if (arg === '--allowed-host') (out.allowedHosts ??= []).push(argv[++i]);
    else if (arg === '--language') out.language = argv[++i];
    else if (arg === '--confirm-install') out.confirmInstall = true;
    else if (arg === '--force') out.force = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (out.allowedHosts) out.allowedHosts = out.allowedHosts.map((value) => normalizeAllowedHost(value, 4174));
  if (out.dashboardListen !== null && !['localhost', 'tailscale'].includes(out.dashboardListen)) throw new Error('--dashboard-listen must be localhost or tailscale.');
  return out;
}

function resolveLanguage(requested = 'auto', env = process.env) {
  if (!['auto', 'en', 'zh'].includes(requested)) throw new Error('--language must be auto, en, or zh.');
  if (requested !== 'auto') return requested;
  return String(env.LC_ALL || env.LC_MESSAGES || env.LANG || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

function safeId(value, label) { if (!/^[a-zA-Z0-9._-]+$/.test(value)) throw new Error(`${label} contains unsupported characters.`); return value; }
// WorkingDirectory= takes the path literally (systemd does not decode C
// escapes there); only specifiers need escaping. Newlines cannot be encoded.
function systemdWorkingDirectory(value) {
  const text = String(value);
  if (/[\n\r]/.test(text)) throw new Error('Workspace path must not contain a newline.');
  return text.replace(/%/g, '%%');
}

// ExecStart= words are C-unescaped, then % specifiers are expanded in each
// word, and at run time $VAR/${VAR} are expanded in the arguments (not in the
// executable path). So escape every byte of the UTF-8 encoding outside a safe
// set as \xNN (a code point above 0xff is not a single \x escape), except that
// '%' is written '%%' (a decoded \x25 would still start a specifier) and '$'
// in an argument is written '$$' (a decoded \x24 would still be expanded).
// Pass { executable: true } for the program path, where '$' is literal.
function systemdEscapePath(value, { executable = false } = {}) {
  return [...Buffer.from(String(value))]
    .map((byte) => {
      const char = String.fromCharCode(byte);
      if (/[A-Za-z0-9/_.:-]/.test(char)) return char;
      if (char === '%') return '%%';
      if (char === '$' && !executable) return '$$';
      return `\\x${byte.toString(16).padStart(2, '0')}`;
    })
    .join('');
}
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
async function exists(file) { try { await access(file); return true; } catch { return false; } }
async function resolveExecutable(command) {
  if (path.isAbsolute(command) || command.includes(path.sep)) {
    const resolved = path.resolve(command); if (!await exists(resolved)) throw new Error(`Executable not found: ${resolved}`); return resolved;
  }
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) { const candidate = path.join(dir, command); if (await exists(candidate)) return candidate; }
  throw new Error(`Executable not found on PATH: ${command}`);
}
function run(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, env: options.env || process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ code: 127, stdout, stderr: `${stderr}${error.message}` }));
    child.on('close', (code, signal) => resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr }));
  });
}

function formatConfirmationSummary(summary, language) {
  if (language === 'zh') return ['安装确认', `  目标平台：${summary.targetPlatform}`, `  平台 CLI：${summary.platformCli}`, `  工作区：${summary.workspace}`, `  队列：${summary.queue}`, `  调度器：${summary.scheduler}`, `  仪表盘：${summary.dashboard}`, `  通知目标：${summary.notificationTarget}`, `  允许写入：${summary.writesEnabled ? '是' : '否（仅生成计划）'}`].join('\n');
  return [
    'Installation confirmation',
    `  target platform: ${summary.targetPlatform}`,
    `  platform CLI: ${summary.platformCli}`,
    `  workspace: ${summary.workspace}`,
    `  queue: ${summary.queue}`,
    `  scheduler: ${summary.scheduler}`,
    `  dashboard: ${summary.dashboard}`,
    `  notification target: ${summary.notificationTarget}`,
    `  writes enabled: ${summary.writesEnabled ? 'yes' : 'no (plan only)'}`
  ].join('\n');
}

function schedulerServiceSource({ root, queue }) { return `[Unit]\nDescription=Taskforce Loop Engineering Hermes scheduler for ${queue}\nAfter=default.target\n\n[Service]\nType=oneshot\nWorkingDirectory=${systemdWorkingDirectory(root)}\nExecStart=${systemdEscapePath(process.execPath, { executable: true })} ${systemdEscapePath(path.join(root, 'scripts', 'loops', 'hermes-loop.mjs'))} scheduler-tick --json\n`; }
function schedulerTimerSource({ queue }) { return `[Unit]\nDescription=Wake Taskforce Loop Engineering Hermes scheduler for ${queue}\n\n[Timer]\nOnBootSec=30s\nOnUnitActiveSec=1min\nAccuracySec=10s\nPersistent=true\nUnit=hermes-loop-${queue}-scheduler.service\n\n[Install]\nWantedBy=timers.target\n`; }
function instructionsBlock({ queue, language }) {
  if (language === 'zh') return `\n<!-- loop-engineering:hermes:start -->\n## Loop Engineering 会话路由（Hermes）\n\n- 仅路由明确的 Loop Engineering 请求。已管理的任务不能再次路由。\n- 产品名不等于执行指令。比如“升级 Loop Engineering”“把 Loop 的改动提交到 GitHub”应直接处理，除非用户明确要求交给 Loop 执行。不要仅因提到 Loop 就补执行前缀。\n- 如果 route 说没有入队（handle_directly 或只返回状态摘要），但用户确实明确要求用 Loop 执行，请把消息开头改成 \`走 loop：\` 后重新运行一次 route。回复问题的消息（\`LOOP <gate> <回答>\`）和对项目条目的决定（\`LOOP ITEM <项目>:<条目> accept|reject <原因>\`）也要原样交给 route，由它直接记录，不要改写，也不要自己回答。\n- 运行 \`node scripts/loops/hermes-loop.mjs route --message "<完整用户消息>"\` 并传入来源 channel 和 target，使通知返回原始 Hermes 会话。\n- \`走 loop\` 立即执行；只有 \`只入队\` 或 \`只排队\` 才不立即执行。高风险动作仍需单独门禁。\n- 队列：\`${queue}\`。\n<!-- loop-engineering:hermes:end -->\n`;
  return `\n<!-- loop-engineering:hermes:start -->\n## Loop Engineering conversation routing (Hermes)\n\n- Route only explicit Loop Engineering requests. Already managed tasks must never be routed again.\n- A product name is not an execution request. Handle "Upgrade Loop Engineering" and "Submit the Loop changes to GitHub" directly unless the user explicitly asks to run the work through Loop. Never add an execution prefix just because the message names Loop.\n- If route reports that the message was not queued (handle_directly, or only a status summary) but the user explicitly asked Loop to execute the work, run route once more with the message starting with \`Use Loop Engineering:\`. Replies to a question (\`LOOP <gate> <answer>\`) and decisions on a project item (\`LOOP ITEM <project>:<item> accept|reject <reason>\`) also go to route unchanged, which records them; never rewrite them or answer them yourself.\n- Run \`node scripts/loops/hermes-loop.mjs route --message "<full user message>"\` and pass \`--source-channel <platform> --source-target <platform:chat_id[:thread_id]>\` so notifications return to the originating Hermes conversation.\n- \`Use Loop Engineering to fix this issue\` and \`Run this through Loop Engineering\` execute immediately. \`Queue this only; do not run it yet\` suppresses execution. \`Continue the current loop with this amendment: ...\` amends the active task.\n- External, destructive, production, credential, or memory migration actions remain separately gated.\n- Queue: \`${queue}\`.\n<!-- loop-engineering:hermes:end -->\n`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  args.language = resolveLanguage(args.language);
  if (args.help) { console.log('Usage: loop-engineering-hermes-install [--root workspace] [--queue agent-tasks] [--dashboard-listen localhost|tailscale] [--allowed-host name[:port]]... [--tailscale-bin tailscale] [--language auto|en|zh] [--hermes-bin hermes] [--systemctl-bin systemctl] [--enable-linger] [--loginctl-bin loginctl] [--confirm-install] [--force] [--json]'); return; }
  safeId(args.queue, 'queue');
  args.hermesBin = await resolveExecutable(args.hermesBin);
  const hermes = await run(args.hermesBin, ['--version'], { cwd: args.root });
  if (hermes.code !== 0) throw new Error(`Cannot run Hermes CLI with ${args.hermesBin}: ${(hermes.stderr || hermes.stdout).trim() || `exit ${hermes.code}`}`);
  const loopBin = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
  const systemdUserDir = path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || '', '.config'), 'systemd', 'user');
  const unit = `hermes-loop-${args.queue}-scheduler.service`; const timer = `hermes-loop-${args.queue}-scheduler.timer`;
  const files = { workspaceHealth: path.join(args.root, 'configs/loops/workspace-health.json'), queueConfig: path.join(args.root, 'configs/loops/queues', `${args.queue}.json`), dispatcher: path.join(args.root, 'scripts/loops/hermes-loop-dispatch.mjs'), wrapper: path.join(args.root, 'scripts/loops/hermes-loop.mjs'), notifier: path.join(args.root, 'scripts/loops/hermes-loop-notify.mjs'), manifest: path.join(args.root, 'runtime/loop-engineering-hermes-install.json'), instructions: path.join(args.root, 'AGENTS.md'), schedulerService: path.join(systemdUserDir, unit), schedulerTimer: path.join(systemdUserDir, timer) };
  const conflicts = []; for (const [kind, file] of Object.entries(files)) if (!['instructions', 'workspaceHealth', 'manifest'].includes(kind) && await exists(file)) conflicts.push(path.relative(args.root, file));
  // One integration manages one queue. Switching in place would leave the old
  // queue's scheduler timer enabled and drop it from the manifest, so neither
  // --force nor uninstall would ever remove it.
  const previousManifest = await readFile(files.manifest, 'utf8').then(JSON.parse).catch(() => null);
  const previousQueue = previousManifest?.queue;
  const queueSwitch = previousQueue !== undefined && previousQueue !== args.queue
    ? `This workspace's Hermes integration manages queue ${previousQueue}. Uninstall it first (${await manageCommand({ root: args.root, platform: 'hermes', manifest: previousManifest, action: 'uninstall' })}), then install queue ${args.queue}.`
    : null;
  if (queueSwitch) conflicts.push(path.relative(args.root, files.manifest));
  const schedulerConflict = await schedulerCollision({ root: args.root, serviceFile: files.schedulerService, queue: args.queue });
  const queueConflict = await integrationQueueConflict({ root: args.root, platform: 'hermes', queue: args.queue });
  // The dashboard unit is shared with the OpenClaw integration: keep its
  // listen mode and extra hosts unless they are passed explicitly.
  const dashboardChoice = await dashboardSettings({ root: args.root, listen: args.dashboardListen, allowedHosts: args.allowedHosts, previousDashboard: previousManifest?.dashboard });
  args.dashboardListen = dashboardChoice.listen;
  const dashboardDescription = `${args.dashboardListen === 'tailscale' ? 'Tailnet address on port 4174 coupled to hermes-gateway.service' : 'http://127.0.0.1:4174/ coupled to hermes-gateway.service'}; viewing is open, deciding gates needs an operator token (dashboard-operator-add)${dashboardNote(dashboardChoice)}`;
  const confirmationSummary = { targetPlatform: 'Hermes', platformCli: args.hermesBin, workspace: args.root, queue: args.queue, scheduler: `systemd user timer ${timer}`, dashboard: dashboardDescription, notificationTarget: text(args.language, 'source-bound at runtime (original Hermes conversation)', '运行时绑定到原始 Hermes 会话'), writesEnabled: args.confirmInstall };
  const report = { version: 1, platform: 'hermes', language: args.language, status: args.confirmInstall ? 'installed' : 'plan_only', readOnly: !args.confirmInstall, root: args.root, queue: args.queue, hermesBin: args.hermesBin, hermesVersion: (hermes.stdout || hermes.stderr).trim().slice(0, 200), scheduler: { required: true, unit, timer }, dashboardAutostart: { required: true, listen: args.dashboardListen, address: args.dashboardListen === 'localhost' ? 'http://127.0.0.1:4174/' : null, gateway: 'hermes-gateway.service' }, confirmationSummary, files: Object.fromEntries(Object.entries(files).map(([key, file]) => [key, path.relative(args.root, file)])), conflicts };
  if (queueSwitch) report.queueSwitch = queueSwitch;
  report.dashboardAutostart.listenSource = dashboardChoice.source;
  if (dashboardChoice.previousListen) report.dashboardAutostart.previousListen = dashboardChoice.previousListen;
  if (dashboardChoice.allowedHosts) report.dashboardAutostart.allowedHosts = dashboardChoice.allowedHosts;
  if (schedulerConflict) report.schedulerConflict = schedulerConflict;
  if (queueConflict) report.queueConflict = queueConflict;
  if (queueConflict && args.confirmInstall) throw new Error(`Refusing to install: ${queueConflict}`);
  if (queueSwitch && args.confirmInstall) throw new Error(`Refusing to switch queues: ${queueSwitch}`);
  if (schedulerConflict && args.confirmInstall) throw new Error(`Refusing to install: ${schedulerConflict}`);
  if (conflicts.length && !args.force && args.confirmInstall) throw new Error(`Refusing to overwrite: ${conflicts.join(', ')}. Use --force after review.`);
  if (!args.json) console.log(formatConfirmationSummary(confirmationSummary, args.language));
  if (args.confirmInstall) {
    await mkdir(path.dirname(files.queueConfig), { recursive: true }); await mkdir(path.dirname(files.dispatcher), { recursive: true }); await mkdir(path.join(args.root, 'runtime', 'loops', args.queue), { recursive: true });
    if (!await exists(files.workspaceHealth)) await writeFile(files.workspaceHealth, `${JSON.stringify({ id: 'workspace-health', goal: 'Keep this workspace loop-ready and detect obvious drift.', level: 'L1', mode: 'report-only', maxRuntimeMs: 120000, breaker: { maxConsecutiveFailures: 3, sameFailureThreshold: 2 }, checks: [{ id: 'workspace-root', type: 'files', paths: ['.'] }] }, null, 2)}\n`);
    const queueContent = `${JSON.stringify({ queue: args.queue, language: args.language, description: text(args.language, 'Hermes conversation queue.', 'Hermes 会话队列。'), dispatcher: 'node scripts/loops/hermes-loop-dispatch.mjs', preflightConfig: 'configs/loops/workspace-health.json', timeoutMs: 1800000, leaseMs: 1860000, staleActiveMs: 3600000, scheduler: { required: true, heartbeatMaxAgeMs: 300000, initialInterval: '1m', minInterval: '1m', maxInterval: '4h', speedupFactor: 0.5, backoffFactor: 2, idleBackoffFactor: 2, humanGateBackoffFactor: 3, longRunHeadroomFactor: 1.25, jitter: '10s' }, retry: { maxAttempts: 1, runtimeRecoveryMaxAttempts: 2, sessionMaxTicks: 10, retryDelayMs: 0, retryExitCodes: [1], requiresHumanActionPatterns: ['requires human', '需要人工', 'Permission denied', 'Operation not permitted'] }, revisionPolicy: { enabled: true, maxRevisionRounds: 3, sameFailureThreshold: 2, requireStrategyChange: true } }, null, 2)}\n`;
    const contents = { queueConfig: queueContent, dispatcher: dispatcherSource(args), wrapper: wrapperSource({ queue: args.queue, loopBin, language: args.language }), notifier: notifierSource(args), schedulerService: schedulerServiceSource({ root: args.root, queue: args.queue }), schedulerTimer: schedulerTimerSource({ queue: args.queue }) };
    await mkdir(systemdUserDir, { recursive: true });
    for (const [kind, content] of Object.entries(contents)) await writeFile(files[kind], content);
    // Record ownership before enabling anything, so a later failure still
    // leaves a manifest describing what was installed.
    const managedInstructions = await applyManagedInstructions(files.instructions, instructionsBlock({ queue: args.queue, language: args.language }), {
      previousBlock: previousManifest?.managedInstructions?.content,
      force: args.force,
      startMarker: '<!-- loop-engineering:hermes:start -->',
      endMarker: '<!-- loop-engineering:hermes:end -->'
    });
    const manifest = { version: 3, status: 'installing', platform: 'hermes', language: args.language, installedAt: new Date().toISOString(), root: args.root, queue: args.queue, hermesBin: args.hermesBin, systemctlBin: args.systemctlBin, files: Object.entries(contents).map(([kind, content]) => ({ kind, path: files[kind], sha256: sha256(content) })), scheduler: { unit, timer }, managedInstructions: { path: 'AGENTS.md', sha256: sha256(managedInstructions), content: managedInstructions }, dashboard: { listen: args.dashboardListen, allowedHosts: dashboardChoice.allowedHosts ?? [], tailscaleBin: args.tailscaleBin, installed: false } };
    const writeManifest = async () => { await mkdir(path.dirname(files.manifest), { recursive: true }); await writeFile(files.manifest, `${JSON.stringify(manifest, null, 2)}\n`); };
    await writeManifest();
    const reload = await run(args.systemctlBin, ['--user', 'daemon-reload'], { cwd: args.root }); if (reload.code !== 0) throw new Error(`Cannot reload user systemd units: ${(reload.stderr || reload.stdout).trim()}`);
    const enable = await run(args.systemctlBin, ['--user', 'enable', '--now', timer], { cwd: args.root }); if (enable.code !== 0) throw new Error(`Cannot enable Hermes Loop scheduler ${timer}: ${(enable.stderr || enable.stdout).trim()}`);
    // The timer stops after a reboot or logout unless the user lingers.
    report.linger = await ensureLinger({ loginctlBin: args.loginctlBin, enable: args.enableLinger === true, language: args.language });
    if (report.linger.hint && !args.json) console.log(`${text(args.language, 'warning', '警告')}: ${report.linger.hint}`);
    if (report.linger.status === 'turned_on' && !args.json) console.log(text(args.language, `linger: turned on for ${report.linger.user}`, `linger：已为用户 ${report.linger.user} 开启`));
    manifest.dashboard = await installDashboardUnlessShared({ root: args.root, listen: args.dashboardListen, allowedHosts: dashboardChoice.allowedHosts, tailscaleBin: args.tailscaleBin, systemctlBin: args.systemctlBin, run });
    const dashboard = manifest.dashboard;
    if (dashboard.skipped) report.dashboardAutostart = { ...(report.dashboardAutostart ?? {}), skipped: dashboard.skipped };
    else Object.assign(report.dashboardAutostart, { allowedHosts: dashboard.allowedHosts, autoAllowedHosts: dashboard.autoAllowedHosts, ...(dashboard.hint ? { hint: dashboard.hint } : {}), ...(dashboard.restart ? { restart: dashboard.restart } : {}) });
    if (dashboard.hint && !args.json) console.log(`hint: ${dashboard.hint}`);
    manifest.status = 'installed';
    await writeManifest();
  }
  // The plan says what the confirmed install will find and do about
  // lingering (read only here).
  if (!args.confirmInstall) {
    const lingerNow = await ensureLinger({ loginctlBin: args.loginctlBin, enable: false, language: args.language });
    report.linger = { ...lingerNow, ...(args.enableLinger && lingerNow.status !== 'enabled' ? { willEnable: true } : {}) };
    if (!args.json && args.enableLinger && report.linger.status === 'disabled') console.log(text(args.language, 'linger: the confirmed install will run loginctl enable-linger (keeps all of this user\'s services running after logout)', 'linger：确认安装时会执行 loginctl enable-linger（注销后这个用户的所有服务都会继续运行）'));
    else if (!args.json && report.linger.hint) console.log(`${text(args.language, 'warning', '警告')}: ${report.linger.hint}`);
  }
  console.log(args.json ? JSON.stringify(report, null, 2) : text(args.language, `Hermes Loop installer: ${report.status}\nnext: ${args.confirmInstall ? 'Run loop-engineering-hermes-doctor, then route a harmless smoke task.' : 'Review this summary, then rerun with --confirm-install.'}`, `Hermes Loop 安装器：${report.status}\n下一步：${args.confirmInstall ? '运行 loop-engineering-hermes-doctor，然后路由一个无害的冒烟任务。' : '检查此摘要，然后使用 --confirm-install 重新运行。'}`));
}
main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
