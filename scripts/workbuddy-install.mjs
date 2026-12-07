#!/usr/bin/env node
// Installs the WorkBuddy integration into a workspace: a queue whose worker is
// the standalone CodeBuddy CLI, a wrapper that WorkBuddy calls to queue
// requests, a macOS LaunchAgent that runs the queue scheduler every minute
// outside WorkBuddy's sandbox, and the user-level skill (~/.workbuddy/skills)
// that tells WorkBuddy, in every workspace, how to route Loop Engineering
// requests or install the integration. Plan-only unless --confirm-install.
// See workbuddy-sources.mjs.
import { fileURLToPath } from 'node:url';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { integrationQueueConflict, manageCommand } from './install-shared.mjs';
import { PERMISSION_MODES, SKILL_MARKER, dispatcherSource, launchAgentFile, launchAgentLabel, launchAgentSource, queueConfigSource, skillSource, text, userSkillFile, workbuddyFiles, wrapperSource } from './workbuddy-sources.mjs';

function parseArgs(argv) {
  const out = { root: process.cwd(), queue: 'agent-tasks', codebuddyBin: 'codebuddy', launchctlBin: null, permissionMode: 'auto', model: null, language: 'auto', json: false, confirmInstall: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => { const next = argv[++i]; if (next === undefined || next.startsWith('--')) throw new Error(`Missing value for ${arg}`); return next; };
    if (arg === '--root') out.root = path.resolve(value());
    else if (arg === '--queue') out.queue = value();
    else if (arg === '--codebuddy-bin') out.codebuddyBin = value();
    else if (arg === '--launchctl-bin') out.launchctlBin = value();
    else if (arg === '--permission-mode') out.permissionMode = value();
    else if (arg === '--model') out.model = value();
    else if (arg === '--language') out.language = value();
    else if (arg === '--confirm-install') out.confirmInstall = true;
    else if (arg === '--force') out.force = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!PERMISSION_MODES.includes(out.permissionMode)) throw new Error(`--permission-mode must be one of ${PERMISSION_MODES.join(', ')}.`);
  if (out.model !== null && !/^[A-Za-z0-9._:/-]{1,100}$/.test(out.model)) throw new Error('--model contains unsupported characters.');
  return out;
}

function resolveLanguage(requested = 'auto', env = process.env) {
  if (!['auto', 'en', 'zh'].includes(requested)) throw new Error('--language must be auto, en, or zh.');
  if (requested !== 'auto') return requested;
  return String(env.LC_ALL || env.LC_MESSAGES || env.LANG || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
}

function safeId(value, label) { if (!/^[a-zA-Z0-9._-]+$/.test(value)) throw new Error(`${label} contains unsupported characters.`); return value; }
const sha256 = (value) => createHash('sha256').update(value).digest('hex');
async function exists(file) { try { await access(file); return true; } catch { return false; } }
async function resolveExecutable(command, hint, skip = () => false) {
  if (path.isAbsolute(command) || command.includes(path.sep)) {
    const resolved = path.resolve(command); if (!await exists(resolved)) throw new Error(`Executable not found: ${resolved}`); return resolved;
  }
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) { const candidate = path.join(dir, command); if (!skip(candidate) && await exists(candidate)) return candidate; }
  throw new Error(`Executable not found on PATH: ${command}. ${hint}`);
}
// WorkBuddy's shell puts its own Node (under ~/.workbuddy or the app bundle)
// first on PATH; a WorkBuddy update can remove it, so the LaunchAgent prefers
// any other Node.
const workbuddyOwned = (file) => /[/\\]\.workbuddy[/\\]|WorkBuddy\.app/.test(file);
async function resolveNode() {
  if (!workbuddyOwned(process.execPath)) return process.execPath;
  return resolveExecutable('node', '', workbuddyOwned).catch(() => process.execPath);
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

function formatSummary(summary, language) {
  if (language === 'zh') return ['安装确认', `  目标平台：${summary.targetPlatform}`, `  执行 CLI：${summary.platformCli}`, `  工作区：${summary.workspace}`, `  队列：${summary.queue}`, `  技能：${summary.skill}`, `  调度：${summary.scheduler}`, `  权限模式：${summary.permissionMode}`, `  通知：${summary.notifications}`, `  允许写入：${summary.writesEnabled ? '是' : '否（仅生成计划）'}`].join('\n');
  return ['Installation confirmation', `  target platform: ${summary.targetPlatform}`, `  worker CLI: ${summary.platformCli}`, `  workspace: ${summary.workspace}`, `  queue: ${summary.queue}`, `  skill: ${summary.skill}`, `  scheduler: ${summary.scheduler}`, `  permission mode: ${summary.permissionMode}`, `  notifications: ${summary.notifications}`, `  writes enabled: ${summary.writesEnabled ? 'yes' : 'no (plan only)'}`].join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  args.language = resolveLanguage(args.language);
  if (args.help) { console.log(`Usage: loop-engineering-workbuddy-install [--root workspace] [--queue agent-tasks] [--codebuddy-bin codebuddy] [--launchctl-bin launchctl] [--permission-mode ${PERMISSION_MODES.join('|')}] [--model id] [--language auto|en|zh] [--confirm-install] [--force] [--json]`); return; }
  // The scheduler is a launchd LaunchAgent, and the runner starts every
  // command through /bin/sh and POSIX process groups (no Windows yet).
  if (process.platform !== 'darwin' && args.launchctlBin === null) throw new Error('The WorkBuddy integration supports macOS for now: it schedules the queue with a launchd LaunchAgent.');
  safeId(args.queue, 'queue');
  args.codebuddyBin = await resolveExecutable(args.codebuddyBin, 'Install the CodeBuddy CLI with `npm install -g @tencent-ai/codebuddy-code`, run `codebuddy` once and type /login, or pass --codebuddy-bin.');
  args.launchctlBin = await resolveExecutable(args.launchctlBin ?? '/bin/launchctl', 'Pass --launchctl-bin.');
  const cli = await run(args.codebuddyBin, ['--version'], { cwd: args.root });
  if (cli.code !== 0) throw new Error(`Cannot run the CodeBuddy CLI with ${args.codebuddyBin}: ${(cli.stderr || cli.stdout).trim() || `exit ${cli.code}`}`);
  const loopBin = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
  const nodeBin = await resolveNode();
  const files = workbuddyFiles(args.root, args.queue);
  const conflicts = []; for (const [kind, file] of Object.entries(files)) if (!['workspaceHealth', 'manifest'].includes(kind) && await exists(file)) conflicts.push(path.relative(args.root, file));
  const previousManifest = await readFile(files.manifest, 'utf8').then(JSON.parse).catch(() => null);
  const previousQueue = previousManifest?.queue;
  const queueSwitch = previousQueue !== undefined && previousQueue !== args.queue
    ? `This workspace's WorkBuddy integration manages queue ${previousQueue}. Uninstall it first (${await manageCommand({ root: args.root, platform: 'workbuddy', manifest: previousManifest, action: 'uninstall' })}), then install queue ${args.queue}.`
    : null;
  if (queueSwitch) conflicts.push(path.relative(args.root, files.manifest));
  // The user-level skill is shared by every workspace. A copy this package
  // wrote (it carries SKILL_MARKER) is rewritten; any other file of that name
  // is the user's and needs --force.
  const skillFile = userSkillFile();
  const skillContent = skillSource({ language: args.language });
  const currentSkill = await readFile(skillFile, 'utf8').catch(() => null);
  const userSkill = { path: skillFile, action: currentSkill === null ? 'create' : currentSkill === skillContent ? 'unchanged' : currentSkill.includes(SKILL_MARKER) ? 'update' : 'conflict' };
  if (userSkill.action === 'conflict') conflicts.push(skillFile);
  // The LaunchAgent's label is derived from this workspace and queue.
  const label = launchAgentLabel(args.root, args.queue);
  const agentFile = launchAgentFile(label);
  const pathEnv = [...new Set([path.dirname(nodeBin), path.dirname(args.codebuddyBin), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'])].join(':');
  const agentContent = launchAgentSource({ label, root: args.root, queue: args.queue, nodeBin, pathEnv });
  const currentAgent = await readFile(agentFile, 'utf8').catch(() => null);
  const launchAgent = { label, path: agentFile, nodeBin, action: currentAgent === null ? 'create' : currentAgent === agentContent ? 'unchanged' : 'update' };
  if (launchAgent.action === 'update') conflicts.push(agentFile);
  const queueConflict = await integrationQueueConflict({ root: args.root, platform: 'workbuddy', queue: args.queue });
  const summary = {
    targetPlatform: 'WorkBuddy',
    platformCli: args.codebuddyBin,
    workspace: args.root,
    queue: args.queue,
    skill: text(args.language, `${skillFile} (${userSkill.action}; loaded in every WorkBuddy workspace)`, `${skillFile}（${userSkill.action}；在所有 WorkBuddy 工作区生效）`),
    scheduler: text(args.language, `macOS LaunchAgent ${label}, every minute and right after each queued request (${agentFile}, ${launchAgent.action})`, `macOS 后台服务 ${label}，每分钟运行，入队后立即运行（${agentFile}，${launchAgent.action}）`),
    permissionMode: args.permissionMode,
    notifications: text(args.language, 'operator dashboard (loop-engineering dashboard-serve)', '运维仪表盘（loop-engineering dashboard-serve）'),
    writesEnabled: args.confirmInstall
  };
  const report = {
    version: 1, platform: 'workbuddy', language: args.language, status: args.confirmInstall ? 'installed' : 'plan_only', readOnly: !args.confirmInstall,
    root: args.root, queue: args.queue, codebuddyBin: args.codebuddyBin, codebuddyVersion: (cli.stdout || cli.stderr).trim().slice(0, 200),
    permissionMode: args.permissionMode, model: args.model,
    confirmationSummary: summary,
    files: Object.fromEntries(Object.entries(files).map(([key, file]) => [key, path.relative(args.root, file)])),
    userSkill, launchAgent,
    conflicts
  };
  if (queueSwitch) report.queueSwitch = queueSwitch;
  if (queueConflict) report.queueConflict = queueConflict;
  if (queueConflict && args.confirmInstall) throw new Error(`Refusing to install: ${queueConflict}`);
  if (queueSwitch && args.confirmInstall) throw new Error(`Refusing to switch queues: ${queueSwitch}`);
  if (conflicts.length && !args.force && args.confirmInstall) throw new Error(`Refusing to overwrite: ${conflicts.join(', ')}. Use --force after review.`);
  if (!args.json) console.log(formatSummary(summary, args.language));
  if (args.confirmInstall) {
    await mkdir(path.dirname(files.queueConfig), { recursive: true }); await mkdir(path.dirname(files.dispatcher), { recursive: true }); await mkdir(path.join(args.root, 'runtime', 'loops', args.queue, 'scheduler'), { recursive: true });
    if (!await exists(files.workspaceHealth)) await writeFile(files.workspaceHealth, `${JSON.stringify({ id: 'workspace-health', goal: 'Keep this workspace loop-ready and detect obvious drift.', level: 'L1', mode: 'report-only', maxRuntimeMs: 120000, breaker: { maxConsecutiveFailures: 3, sameFailureThreshold: 2 }, checks: [{ id: 'workspace-root', type: 'files', paths: ['.'] }] }, null, 2)}\n`);
    const contents = {
      queueConfig: queueConfigSource({ queue: args.queue, language: args.language }),
      dispatcher: dispatcherSource({ codebuddyBin: args.codebuddyBin, permissionMode: args.permissionMode, model: args.model, language: args.language }),
      wrapper: wrapperSource({ queue: args.queue, loopBin, language: args.language, label, launchctlBin: args.launchctlBin })
    };
    const manifest = {
      version: 1, status: 'installing', platform: 'workbuddy', language: args.language, installedAt: new Date().toISOString(), root: args.root, queue: args.queue,
      codebuddyBin: args.codebuddyBin, launchctlBin: args.launchctlBin, nodeBin, loopBin, permissionMode: args.permissionMode, model: args.model,
      files: Object.entries(contents).map(([kind, content]) => ({ kind, path: files[kind], sha256: sha256(content) })),
      userSkill: { path: skillFile, sha256: sha256(skillContent) },
      launchAgent: { label, path: agentFile, sha256: sha256(agentContent) }
    };
    const writeManifest = async () => { await mkdir(path.dirname(files.manifest), { recursive: true }); await writeFile(files.manifest, `${JSON.stringify(manifest, null, 2)}\n`); };
    // Record ownership first, so a failure part-way still leaves a manifest.
    await writeManifest();
    for (const [kind, content] of Object.entries(contents)) await writeFile(files[kind], content);
    if (userSkill.action !== 'unchanged') { await mkdir(path.dirname(skillFile), { recursive: true }); await writeFile(skillFile, skillContent); }
    await mkdir(path.dirname(agentFile), { recursive: true });
    await writeFile(agentFile, agentContent);
    // Reload the agent only when its plist changed or it is not loaded:
    // bootout stops a tick that is running a task. bootout fails harmlessly
    // when the agent is not loaded.
    const domain = `gui/${process.getuid()}`;
    const running = launchAgent.action === 'unchanged' && (await run(args.launchctlBin, ['print', `${domain}/${label}`])).code === 0;
    if (!running) await run(args.launchctlBin, ['bootout', `${domain}/${label}`]);
    const loaded = running ? { code: 0 } : await run(args.launchctlBin, ['bootstrap', domain, agentFile]);
    if (loaded.code !== 0) {
      throw new Error(text(args.language,
        `The files are written, but launchd refused to load ${agentFile}: ${(loaded.stderr || loaded.stdout).trim() || `exit ${loaded.code}`}. WorkBuddy's sandbox can block this: run the same install command with --confirm-install --force in Terminal.`,
        `文件已写入，但 launchd 拒绝加载 ${agentFile}：${(loaded.stderr || loaded.stdout).trim() || `exit ${loaded.code}`}。WorkBuddy 的沙箱可能会阻止这一步：请在"终端"里用 --confirm-install --force 重新运行同一条安装命令。`));
    }
    manifest.status = 'installed';
    await writeManifest();
  }
  if (args.json) { console.log(JSON.stringify(report, null, 2)); return; }
  const next = args.confirmInstall
    ? text(args.language,
      `Next:\n  1. Make sure the CodeBuddy CLI is logged in: run \`codebuddy\` once in Terminal and type /login.\n  2. In WorkBuddy, ask for a task with "Use Loop Engineering: ..."; it starts within a minute. No WorkBuddy scheduled task is needed: delete one created for an earlier version.\n  3. Run loop-engineering-workbuddy-doctor --root ${args.root} --probe.`,
      `下一步：\n  1. 确认 CodeBuddy CLI 已登录：在终端运行一次 \`codebuddy\` 并输入 /login。\n  2. 在 WorkBuddy 里用"走 loop：……"提出任务，一分钟内开始执行。不需要 WorkBuddy 定时任务：如为旧版本创建过，请删除。\n  3. 运行 loop-engineering-workbuddy-doctor --root ${args.root} --probe。`)
    : text(args.language, 'Review this summary, then rerun with --confirm-install.', '检查此摘要，然后使用 --confirm-install 重新运行。');
  console.log(`${text(args.language, 'WorkBuddy Loop installer', 'WorkBuddy Loop 安装器')}: ${report.status}\n${next}`);
}

main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
