#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { access, mkdir, readFile, writeFile, realpath } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { CHECKPOINT_BATCH_INSTRUCTION, CURRENT_STATE_LABEL } from '../lib/current-state.mjs';
import { trustedBinary, ensureLinger, applyManagedInstructions, dashboardNote, dashboardSettings,installDashboardUnlessShared, integrationQueueConflict, manageCommand, normalizeAllowedHost, schedulerCollision } from './install-shared.mjs';

// A Claude model name or alias, as the CLI's --model takes it.
const CLAUDE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:\/\[\]-]{0,99}$/;

function parseArgs(argv) {
  const out = { root: process.cwd(), queue: 'agent-tasks', workerAgent: null, workerRuntime: null, claudeBin: null, claudeModel: null, openclawBin: 'openclaw', systemctlBin: 'systemctl', dashboardListen: null, allowedHosts: null, tailscaleBin: 'tailscale', language: 'auto', json: false, confirmInstall: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--root') out.root = path.resolve(argv[++i]);
    else if (arg === '--queue') out.queue = argv[++i];
    else if (arg === '--worker-agent') out.workerAgent = argv[++i];
    else if (arg === '--worker-runtime') { const value = argv[++i]; if (!value || value.startsWith('--')) throw new Error('Missing value for --worker-runtime'); out.workerRuntime = value; }
    else if (arg === '--claude-bin') { const value = argv[++i]; if (!value || value.startsWith('--')) throw new Error('Missing value for --claude-bin'); out.claudeBin = value; }
    else if (arg === '--claude-model') {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) throw new Error('Missing value for --claude-model');
      // "default" (or "") clears a recorded model: Claude Code picks its own.
      if (value === '' || value === 'default') out.claudeModel = '';
      else if (CLAUDE_MODEL.test(value)) out.claudeModel = value;
      else throw new Error('--claude-model must be a model name or alias (letters, digits, . _ : / - [ ]), or "default".');
    }
    else if (arg === '--openclaw-bin') out.openclawBin = argv[++i];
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
  const locale = String(env.LC_ALL || env.LC_MESSAGES || env.LANG || '').toLowerCase();
  return /(^|[_.-])zh(?:[_-]|\.|$)/.test(locale) || locale.startsWith('zh') ? 'zh' : 'en';
}

const text = (language, en, zh) => language === 'zh' ? zh : en;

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

function safeId(value, label) {
  if (!/^[a-zA-Z0-9._-]+$/.test(value)) throw new Error(`${label} contains unsupported characters.`);
  return value;
}
const sha256 = (value) => createHash('sha256').update(value).digest('hex');


function run(command, args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: options.cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ code: 127, stdout, stderr: `${stderr}${error.message}` }));
    child.on('close', (code, signal) => resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr }));
  });
}

async function resolveWorkerAgent(args) {
  const result = await run(args.openclawBin, ['agents', 'list', '--json'], { cwd: args.root });
  if (result.code !== 0) throw new Error(`Cannot inspect OpenClaw agents with ${args.openclawBin}: ${(result.stderr || result.stdout).trim() || `exit ${result.code}`}`);
  let agents;
  try { agents = JSON.parse(result.stdout); } catch { throw new Error('OpenClaw agents list did not return valid JSON.'); }
  if (!Array.isArray(agents)) throw new Error('OpenClaw agents list did not return an array.');
  const ids = agents.map((agent) => agent?.id).filter((id) => typeof id === 'string' && id);
  if (args.workerAgent) {
    if (!ids.includes(args.workerAgent)) throw new Error(`Worker agent ${args.workerAgent} does not exist. Available agents: ${ids.join(', ') || 'none'}. Create it first or choose an existing agent.`);
    return { workerAgent: args.workerAgent, selection: 'explicit', availableAgents: ids };
  }
  if (ids.includes('main')) return { workerAgent: 'main', selection: 'default_main', availableAgents: ids };
  // An id reported by the OpenClaw CLI is embedded in generated scripts, so it
  // is held to the same rule as --worker-agent.
  if (ids.length === 1) return { workerAgent: safeId(ids[0], 'worker agent'), selection: 'only_available', availableAgents: ids };
  throw new Error(`Cannot choose a worker agent automatically. Available agents: ${ids.join(', ') || 'none'}. Pass --worker-agent <id>; create the agent first if needed.`);
}

async function exists(file) {
  try { await access(file); return true; } catch { return false; }
}

async function resolveExecutable(command) {
  if (path.isAbsolute(command) || command.includes(path.sep)) {
    const resolved = path.resolve(command);
    if (!await exists(resolved)) throw new Error(`Executable not found: ${resolved}`);
    return resolved;
  }
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, command);
    if (await exists(candidate)) return candidate;
  }
  throw new Error(`Executable not found on PATH: ${command}`);
}

function formatConfirmationSummary(summary, language) {
  if (language === 'zh') return [
    '安装确认',
    `  目标平台：${summary.targetPlatform}`,
    `  平台 CLI：${summary.platformCli}`,
    `  Worker：${summary.workerRuntime}${summary.claudeBin ? " · " + summary.claudeBin : ""}${summary.claudeModel ? " · " + summary.claudeModel : ""}`,
    `  工作区：${summary.workspace}`,
    `  队列：${summary.queue}`,
    `  调度器：${summary.scheduler}`,
    `  仪表盘：${summary.dashboard}`,
    `  通知目标：${summary.notificationTarget}`,
    `  允许写入：${summary.writesEnabled ? '是' : '否（仅生成计划）'}`
  ].join('\n');
  return [
    'Installation confirmation',
    `  target platform: ${summary.targetPlatform}`,
    `  platform CLI: ${summary.platformCli}`,
    `  worker: ${summary.workerRuntime}${summary.claudeBin ? " · " + summary.claudeBin : ""}${summary.claudeModel ? " · " + summary.claudeModel : ""}`,
    `  workspace: ${summary.workspace}`,
    `  queue: ${summary.queue}`,
    `  scheduler: ${summary.scheduler}`,
    `  dashboard: ${summary.dashboard}`,
    `  notification target: ${summary.notificationTarget}`,
    `  writes enabled: ${summary.writesEnabled ? 'yes' : 'no (plan only)'}`
  ].join('\n');
}

export function dispatcherSource({ workerAgent, openclawBin, language, workerRuntime = 'openclaw', claudeBin, claudeModel }) {
  const promptLines = language === 'zh' ? [
    '你收到的是一个已经由 Loop Engineering 管理的任务。',
    '不要再次路由或入队，即使引用的用户请求中包含 loop 触发词。',
    '实施前先阅读任务合同、开发计划和验收计划。'
  ] : [
    'You are receiving an already loop-managed task.',
    'Do not route or enqueue this task again, even if its quoted request contains a loop trigger.',
    'Read the task contract, development plan, and acceptance plan before implementation.'
  ];
  const labels = language === 'zh' ? {
    taskId: '任务 ID', taskContract: '任务合同', devPlan: '开发计划', acceptancePlan: '验收计划',
    amendments: '实时补充要求', checkpoints: '检查点目录', missing: '未提供', humanInput: '人对本任务提问的回答（继续之前先读取，以此为准）',
    reread: '写入每个检查点以及最终完成前，如果实时补充要求文件存在，请重新读取。所有已记录的补充要求都是任务合同和验收标准的一部分。',
    finish: '尽可能写入检查点，并包含最新已应用的 amendment_version 及对应的 amendment_ack（从最新 dev_plan.checkpoint_schema 原样复制，不要猜测）。最终报告必须包含状态、证据、验证、阻塞和下一步。按开发计划里的 completion_rules 标记任务（或项目）完成；工作完成并验证后，不要反复重跑检查。'
  } : {
    taskId: 'Task id', taskContract: 'Task contract', devPlan: 'Development plan', acceptancePlan: 'Acceptance plan',
    amendments: 'Live amendments', checkpoints: 'Checkpoints dir', missing: 'not provided', humanInput: "Answers a person gave to this task's questions (read them before continuing; they are authoritative)",
    reread: 'Before writing each checkpoint and before final completion, reread the live amendment file if it exists. Treat every recorded amendment as part of the task contract and acceptance criteria.',
    finish: 'Write a checkpoint when possible. Copy the latest applied amendment_version and matching amendment_ack from the refreshed dev_plan.checkpoint_schema. Finish with status, evidence, verification, blockers, and next action. Follow the completion_rules in the development plan to mark the task (or project) complete; once the work is done and verified, do not keep re-running checks.'
  };
  return `#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { lifecycleHint } from ${JSON.stringify(new URL('../lib/task-lifecycle.mjs', import.meta.url).href)};
import { contextWorkerInstructions, observeOpenClawWorker, checkpointBaseline } from ${JSON.stringify(new URL('../lib/context-budget.mjs', import.meta.url).href)};
${workerRuntime === 'claude-code' ? `import { runClaudeWorker } from ${JSON.stringify(new URL('../lib/claude-code-worker.mjs', import.meta.url).href)};\n` : ''}const task = JSON.parse(await readFile(process.env.LOOP_TASK_FILE, 'utf8'));
const sessionGeneration = Number.parseInt(process.env.LOOP_SESSION_GENERATION || '0', 10) || 0;
const prompt = [${workerRuntime === 'claude-code' ? '\n  ' + JSON.stringify(language === 'zh'
    ? '开始实现前先读工作区的 AGENTS.md 和适用的项目说明。保留所有人工、对外、生产和资金方面的把关。保持分配给本轮的检查点 ID 与 output_file 的对应关系；不要用检查点 ID 替换已登记的里程碑标识，也不要仅为复述已完成的批次再写一个检查点。'
    : 'Read workspace AGENTS.md and applicable project instructions before implementation. Preserve all human, external, production and funds gates. Preserve the assigned checkpoint ID/output_file binding. Do not replace a registered milestone identity with a checkpoint ID, or create another checkpoint merely to restate a finished batch.') + ',' : ''}
  ${promptLines.map((line) => JSON.stringify(line)).join(',\n  ')},
  \`${labels.taskId}: \${task.id}\`,
  \`${labels.taskContract}: \${process.env.LOOP_TASK_CONTRACT_FILE || ${JSON.stringify(labels.missing)}}\`,
  \`${labels.devPlan}: \${process.env.LOOP_DEV_PLAN_FILE || ${JSON.stringify(labels.missing)}}\`,
  \`${labels.acceptancePlan}: \${process.env.LOOP_ACCEPTANCE_PLAN_FILE || ${JSON.stringify(labels.missing)}}\`,
  \`${labels.amendments}: \${process.env.LOOP_LATEST_AMENDMENT_FILE || ${JSON.stringify(labels.missing)}}\`,
  // A project item review run proves itself with this one-time token.
  ...(process.env.LOOP_ITEM_REVIEW_TOKEN ? ['Review token (pass it to project-item-review as --review-token): ' + process.env.LOOP_ITEM_REVIEW_TOKEN] : []),
  ...(process.env.LOOP_CURRENT_STATE_FILE ? [${JSON.stringify(CURRENT_STATE_LABEL[language === 'zh' ? 'zh' : 'en'])} + ': ' + process.env.LOOP_CURRENT_STATE_FILE] : []),
  \`${labels.checkpoints}: \${process.env.LOOP_CHECKPOINTS_DIR || ${JSON.stringify(labels.missing)}}\`,
  ...(process.env.LOOP_HUMAN_INPUT_CONTEXT_FILE ? [\`${labels.humanInput}: \${process.env.LOOP_HUMAN_INPUT_CONTEXT_FILE}\`, ...[await lifecycleHint(task, process.env.LOOP_HUMAN_INPUT_CONTEXT_FILE, ${JSON.stringify(language === 'zh' ? 'zh' : 'en')})].filter(Boolean)] : []),
  '', Buffer.byteLength(String(task.body || ''), 'utf8') <= 8192 ? task.body : 'Read the full task in bounded ranges from: ' + process.env.LOOP_TASK_FILE, '',
  contextWorkerInstructions(),
  // Only with a current state file to read (the runner drops it if it
  // could not be written).
  ...(process.env.LOOP_CURRENT_STATE_FILE ? [${JSON.stringify(CHECKPOINT_BATCH_INSTRUCTION[language === 'zh' ? 'zh' : 'en'])}] : []),
  ${JSON.stringify(labels.reread)},
  ${JSON.stringify(labels.finish)}
].join('\\n');
${workerRuntime === 'claude-code' ? `// worker-runtime: claude-code\nprocess.exitCode = await runClaudeWorker({ prompt, cwd: process.cwd(), binary: ${JSON.stringify(claudeBin)}, env: { ...process.env, LOOP_CLAUDE_MODEL: ${JSON.stringify(claudeModel || '')} } });` : `const baseline = await checkpointBaseline();
const child = spawn(${JSON.stringify(openclawBin)}, [
  'agent', '--agent', ${JSON.stringify(workerAgent)},
  '--session-key', \`agent:\${${JSON.stringify(workerAgent)}}:loop-task-\${task.id}-g\${sessionGeneration}\`,
  // The agent's own limit follows the queue's timeoutMs (LOOP_TURN_TIMEOUT_MS).
  '--message', prompt, '--json', '--timeout', String(Math.max(60, Math.floor((Number(process.env.LOOP_TURN_TIMEOUT_MS) || 1800000) / 1000)))
], { cwd: process.cwd(), env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
process.exitCode = await observeOpenClawWorker(child, process.env, baseline);`}
`;
}

function wrapperSource({ queue, loopBin, language }) {
  const missingSourceError = text(language, 'loop route requires conversation metadata', 'loop 路由需要会话来源元数据');
  const usage = text(language, 'Usage: node scripts/loops/openclaw-loop.mjs route --message "Use Loop Engineering: task" --source-channel <channel> --source-target <target> --source-account <account> --source-message-id <id>', '用法：node scripts/loops/openclaw-loop.mjs route --message "走 loop：任务" --source-channel <渠道> --source-target <会话> --source-account <账号> --source-message-id <消息 ID>');
  const amendmentPattern = language === 'zh'
    ? '(?:继续(?:当前|这个)?\\s*loop|给(?:当前|这个)?\\s*loop\\s*(?:补充|增加|加)|补充当前\\s*loop)'
    : '(?:continue\\s+(?:the\\s+)?(?:current\\s+)?loop|amend\\s+(?:the\\s+)?(?:current\\s+)?loop|add\\s+(?:this\\s+)?amendment\\s+to\\s+(?:the\\s+)?(?:current\\s+)?loop)';
  const queueOnlyPattern = language === 'zh'
    ? '(?:只入队|只排队|暂不执行|不立即执行)'
    : '(?:queue\\s+(?:this|it)\\s+only|only\\s+queue\\s+(?:this|it)|enqueue\\s+(?:this|it)\\s+only|do\\s+not\\s+(?:run|execute)\\s+(?:this|it)\\s+(?:yet|now))';
  return `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdirSync, openSync, closeSync, readdirSync } from 'node:fs';
const [command, ...rest] = process.argv.slice(2);
// Tasks waiting to run; a worker is launched only when route added one.
const inboxTasks = () => { try { return new Set(readdirSync('runtime/loops/${queue}/inbox').filter((name) => name.endsWith('.json'))); } catch { return new Set(); } };
async function launchWorker() {
  mkdirSync('runtime/loops/${queue}/launches', { recursive: true });
  const log = 'runtime/loops/${queue}/launches/' + Date.now() + '-' + process.pid + '.log';
  const fd = openSync(log, 'wx', 0o600);
  try {
    const child = spawn(process.execPath, [process.argv[1], 'run-background'], {
      cwd: process.cwd(), env: process.env, detached: true, stdio: ['ignore', fd, fd]
    });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    console.log(JSON.stringify({ status: 'worker_started', pid: child.pid, log, accepted: false }));
  } finally { closeSync(fd); }
}
function run(args, inspectLock = false) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [${JSON.stringify(loopBin)}, ...args], {
      cwd: process.cwd(), env: process.env,
      stdio: inspectLock ? ['ignore', 'pipe', 'inherit'] : 'inherit'
    });
    let stdout = ''; let overflow = false;
    if (inspectLock) child.stdout.on('data', (chunk) => {
      process.stdout.write(chunk);
      if (stdout.length + chunk.length <= 1024 * 1024 && !overflow) stdout += chunk;
      else { stdout = ''; overflow = true; }
    });
    child.on('error', (error) => {
      console.error(error.message);
      resolve(inspectLock ? { code: 1, locked: false } : 1);
    });
    child.on('close', (code, signal) => {
      code = code ?? (signal ? 128 : 1);
      let result;
      if (inspectLock && !overflow) { try { result = JSON.parse(stdout); } catch {} }
      resolve(inspectLock ? { code, locked: code === 2 && result?.status === 'locked' && result?.processed === false } : code);
    });
  });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function runWhenUnlocked(args, waitMs = 300000) {
  const deadline = Date.now() + waitMs;
  let attempts = 0;
  while (true) {
    const result = await run([...args, '--json'], true);
    attempts++;
    // Exit 2 also represents preflight/gate failures: never retry those.
    if (!result.locked) return result.code;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      console.error(JSON.stringify({ status: 'worker_lock_wait_timeout', attempts, waitMs, accepted: false }));
      return result.code;
    }
    console.log(JSON.stringify({ status: 'worker_waiting_for_lock', attempts, accepted: false }));
    await wait(Math.min(250, remaining));
  }
}
if (command === 'route') {
  const messageIndex = rest.indexOf('--message');
  const message = messageIndex >= 0 ? String(rest[messageIndex + 1] || '') : '';
  const relayEnqueue = rest.includes('--relay-enqueue');
  if (relayEnqueue && !/\\[project-(?:relay:[a-zA-Z0-9._-]+\\/[a-zA-Z0-9._-]+|scout:[a-z0-9_-]+)\\]/.test(message)) {
    console.error('--relay-enqueue requires an internal project relay marker');
    process.exit(2);
  }
  const optionValue = (name) => {
    const index = rest.indexOf(name);
    return index >= 0 ? String(rest[index + 1] || '').trim() : '';
  };
  const requiredSource = ['--source-channel', '--source-target', '--source-account', '--source-message-id'];
  const missingSource = requiredSource.filter((name) => !optionValue(name));
  if (missingSource.length) {
    console.error(\`${missingSourceError}: \${missingSource.join(', ')}\`);
    process.exitCode = 2;
    process.exit();
  }
  const amendment = new RegExp(${JSON.stringify(amendmentPattern)}, 'i').test(message);
  const routeMode = (amendment ? ['--amend-active'] : []);
  const routedArgs = rest.filter((arg) => arg !== '--relay-enqueue');
  const before = inboxTasks();
  const routeCode = await run(['route-message', '--queue', ${JSON.stringify(queue)}, '--route', '--confirm-execute', ...routeMode, ...routedArgs]);
  const queueOnly = relayEnqueue || new RegExp(${JSON.stringify(queueOnlyPattern)}, 'i').test(message);
  // Not queued (handled directly, a status summary): there is nothing to run.
  const added = [...inboxTasks()].some((name) => !before.has(name));
  // An amendment adds a task only when it requeues a finished one: run it.
  if (!routeCode && !queueOnly && added) {
    await launchWorker();
    process.exit(0);
  }
  const runCode = routeCode;
  const humanNotifyCode = await run(['queue-human-input-notify', '--queue', ${JSON.stringify(queue)}, '--notify-command', 'node scripts/loops/openclaw-loop-notify.mjs']);
  const terminalNotifyCode = await run(['queue-terminal-notify', '--queue', ${JSON.stringify(queue)}, '--notify-command', 'node scripts/loops/openclaw-loop-notify.mjs']);
  process.exitCode = routeCode || runCode || humanNotifyCode || terminalNotifyCode;
} else if (command === 'run-once' || command === 'run-background') {
  const execute = command === 'run-background' ? runWhenUnlocked : run;
  const runCode = await execute(['run-queue', '--config', ${JSON.stringify(`configs/loops/queues/${queue}.json`)}, '--progress-notify-command', 'node scripts/loops/openclaw-loop-notify.mjs', ...rest]);
  const humanNotifyCode = await run(['queue-human-input-notify', '--queue', ${JSON.stringify(queue)}, '--notify-command', 'node scripts/loops/openclaw-loop-notify.mjs']);
  const terminalNotifyCode = await run(['queue-terminal-notify', '--queue', ${JSON.stringify(queue)}, '--notify-command', 'node scripts/loops/openclaw-loop-notify.mjs']);
  process.exitCode = runCode || humanNotifyCode || terminalNotifyCode;
} else if (command === 'scheduler-tick') {
  const tickCode = await run(['queue-scheduler-tick', '--config', ${JSON.stringify(`configs/loops/queues/${queue}.json`)}, '--progress-notify-command', 'node scripts/loops/openclaw-loop-notify.mjs', ...rest]);
  const humanNotifyCode = await run(['queue-human-input-notify', '--queue', ${JSON.stringify(queue)}, '--notify-command', 'node scripts/loops/openclaw-loop-notify.mjs']);
  const terminalNotifyCode = await run(['queue-terminal-notify', '--queue', ${JSON.stringify(queue)}, '--notify-command', 'node scripts/loops/openclaw-loop-notify.mjs']);
  process.exitCode = tickCode;
} else {
  console.error(${JSON.stringify(usage)});
  process.exitCode = 1;
}
`;
}

function gateBridgeSource({ humanGateAdapter }) {
  return `#!/usr/bin/env node
import { handleChannelGateEvent, normalizeFeishuGateEvent } from ${JSON.stringify(humanGateAdapter)};
if (process.argv.includes('--self-test')) {
  let rejected = false;
  try { normalizeFeishuGateEvent({ event: {} }); } catch (error) { rejected = error?.message === 'feishu_signature_unverified'; }
  if (!rejected) throw new Error('feishu_signature_boundary_not_fail_closed');
  const ignored = await handleChannelGateEvent(process.env.LOOP_WORKSPACE_ROOT || process.cwd(), { kind: 'ordinary_message', text: 'approve the first one' });
  if (ignored.outcome !== 'ignored_untrusted_chat') throw new Error('ordinary_chat_not_fail_closed');
  process.stdout.write(JSON.stringify({ status: 'ok', externalWrite: false, signatureBoundary: 'fail_closed', ordinaryChat: 'ignored' }) + '\\n');
  process.exit(0);
}
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
if (!chunks.length) throw new Error('gate_event_required_on_stdin');
const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const channel = String(process.env.LOOP_GATE_CHANNEL || payload.channel || '').toLowerCase();
const event = channel === 'feishu'
  ? normalizeFeishuGateEvent(payload, { signatureVerified: process.env.LOOP_FEISHU_SIGNATURE_VERIFIED === '1' })
  : payload;
const result = await handleChannelGateEvent(process.env.LOOP_WORKSPACE_ROOT || process.cwd(), event);
process.stdout.write(JSON.stringify(result) + '\\n');
`;
}

function schedulerServiceSource({ root, queue, language }) {
  return `[Unit]\nDescription=${text(language, `Taskforce Loop Engineering scheduler for ${queue}`, `${queue} 的 Taskforce Loop Engineering 调度器`)}\nAfter=default.target\n\n[Service]\nType=oneshot\nWorkingDirectory=${systemdWorkingDirectory(root)}\nExecStart=${systemdEscapePath(process.execPath, { executable: true })} ${systemdEscapePath(path.join(root, 'scripts', 'loops', 'openclaw-loop.mjs'))} scheduler-tick --json\n`;
}

function schedulerTimerSource({ queue, language }) {
  return `[Unit]\nDescription=${text(language, `Wake Taskforce Loop Engineering scheduler for ${queue}`, `唤醒 ${queue} 的 Taskforce Loop Engineering 调度器`)}\n\n[Timer]\nOnBootSec=30s\nOnUnitActiveSec=1min\nAccuracySec=10s\nPersistent=true\nUnit=openclaw-loop-${queue}-scheduler.service\n\n[Install]\nWantedBy=timers.target\n`;
}

function notifierSource({ openclawBin, language }) {
  const missingMessage = text(language, 'loop notifier requires a message argument.', 'loop 通知器需要消息参数。');
  const invalidSource = text(language, 'loop notifier received invalid source metadata.', 'loop 通知器收到无效的来源元数据。');
  const unscoped = text(language, 'loop notifier requires source.channel and source.target; refusing an unscoped delivery.', 'loop 通知器需要 source.channel 和 source.target；拒绝无范围投递。');
  return `#!/usr/bin/env node
import { spawn } from 'node:child_process';
const message = process.argv.slice(2).join(' ').trim();
const rawSource = process.env.LOOP_HUMAN_INPUT_SOURCE || process.env.LOOP_NOTIFICATION_SOURCE || '';
if (!message) { console.error(${JSON.stringify(missingMessage)}); process.exit(2); }
let source;
try { source = JSON.parse(rawSource); } catch { console.error(${JSON.stringify(invalidSource)}); process.exit(2); }
if (!source || typeof source !== 'object' || !source.channel || !source.target) {
  console.error(${JSON.stringify(unscoped)});
  process.exit(2);
}
const args = ['message', 'send', '--channel', String(source.channel), '--target', String(source.target), '--message', message, '--json'];
if (source.account) args.push('--account', String(source.account));
if (source.reply_to) args.push('--reply-to', String(source.reply_to));
if (process.env.LOOP_NOTIFICATION_DRY_RUN === '1') args.push('--dry-run');
const child = spawn(${JSON.stringify(openclawBin)}, args, { cwd: process.cwd(), env: process.env, stdio: 'inherit' });
child.on('close', (code, signal) => { process.exitCode = code ?? (signal ? 128 : 1); });
`;
}

function instructionsBlock({ queue, language }) {
  if (language === 'zh') return `\n<!-- loop-engineering:openclaw:start -->
## Loop Engineering 会话路由

- 仅路由明确要求使用 Loop 的请求。\`走 loop\` 表示入队并立即执行一次；只有 \`只入队\` 或 \`只排队\` 才不立即执行。
- 产品名不等于执行指令。比如“升级 Loop Engineering”“把 Loop 的改动提交到 GitHub”应直接处理，除非用户明确要求交给 Loop 执行。不要仅因提到 Loop 就补执行前缀。
- 如果 route 说没有入队（handle_directly 或只返回状态摘要），但用户确实明确要求用 Loop 执行，请把消息开头改成 \`走 loop：\` 后重新运行一次 route。回复问题的消息（\`LOOP <gate> <回答>\`）和对项目条目的决定（\`LOOP ITEM <项目>:<条目> accept|reject <原因>\`）也要原样交给 route，由它直接记录，不要改写，也不要自己回答。
- 从当前工作区运行 \`node scripts/loops/openclaw-loop.mjs route --message "<完整用户消息>" --source-channel <渠道> --source-target <会话> --source-account <账号> --source-message-id <消息 ID>\`，四个来源参数都必须提供。
- 会话来源任务必须使用标准包装器。缺少来源元数据时必须失败关闭，不能退回手工入队或直接运行队列。
- 人工门禁或终态只有在通知命令成功并写入通知记录后才算已送达。
- Dashboard 与聊天审批必须共用 Gate Command 和同一份门禁状态；聊天接入使用 \`scripts/loops/openclaw-loop-gate.mjs\`。
- 飞书回调必须先由可信传输层验签，再设置 \`LOOP_FEISHU_SIGNATURE_VERIFIED=1\` 调用 Gate bridge；未验签失败关闭。普通聊天、引用、转发和截图不能审批。
- 已由 Loop 管理的任务必须直接执行，不能再次路由。
- 状态查询只读。高风险外部动作、破坏性操作、生产变更、凭据操作和记忆迁移仍需单独确认。
- 进度、证据和失败原因问询：只读检查点、验证结果及 worker 存活状态后立即回复；发现失败不等于获准在聊天主会话修复、构建或复测。已授权的后续执行留给独立任务 worker。
- 会话路由返回后台 worker 启动回执后结束本轮聊天等待；启动回执不代表验收通过。不得把独立 worker 的实现工作接回聊天主会话。
- 队列：\`${queue}\`。
<!-- loop-engineering:openclaw:end -->\n`;
  return `\n<!-- loop-engineering:openclaw:start -->
## Loop Engineering conversation routing

- Route only explicit Loop Engineering requests. For example, \`Use Loop Engineering to fix this issue\` and \`Run this through Loop Engineering\` enqueue the request and immediately execute one tick.
- A product name is not an execution request. Handle "Upgrade Loop Engineering" and "Submit the Loop changes to GitHub" directly unless the user explicitly asks to run the work through Loop. Never add an execution prefix just because the message names Loop.
- If route reports that the message was not queued (handle_directly, or only a status summary) but the user explicitly asked Loop to execute the work, run route once more with the message starting with \`Use Loop Engineering:\`. Replies to a question (\`LOOP <gate> <answer>\`) and decisions on a project item (\`LOOP ITEM <project>:<item> accept|reject <reason>\`) also go to route unchanged, which records them; never rewrite them or answer them yourself.
- \`Queue this only; do not run it yet\` suppresses immediate execution. \`Continue the current loop with this amendment: ...\` amends the active task instead of replacing it.
- Run \`node scripts/loops/openclaw-loop.mjs route --message "<full user message>" --source-channel <channel> --source-target <target> --source-account <account> --source-message-id <message id>\` from this workspace; all four source flags are required.
- For conversation-originated work, the standard wrapper is mandatory. Missing source metadata must fail closed; never fall back to manual enqueue or direct run-queue.
- A human-gated or terminal state is not delivered until its notification command succeeds and writes a notification record.
- Dashboard and chat approvals must share the Gate Command core and one gate state; chat transports use \`scripts/loops/openclaw-loop-gate.mjs\`.
- A trusted transport must verify Feishu callbacks before setting \`LOOP_FEISHU_SIGNATURE_VERIFIED=1\`; unverified callbacks fail closed. Ordinary chat, quotes, forwards, and screenshots cannot approve.
- An already loop-managed task must be executed directly and never routed again.
- Status questions are read-only. High-risk external, destructive, production, credential, or memory migration actions remain separately gated.
- Queue: \`${queue}\`.
<!-- loop-engineering:openclaw:end -->\n`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  args.language = resolveLanguage(args.language);
  if (args.help) {
    console.log('Usage: loop-engineering-openclaw-install [--root workspace] [--queue agent-tasks] [--worker-agent agent-id] [--worker-runtime openclaw|claude-code] [--claude-bin executable] [--claude-model model] [--dashboard-listen localhost|tailscale] [--allowed-host name[:port]]... [--tailscale-bin tailscale] [--language auto|en|zh] [--openclaw-bin openclaw] [--systemctl-bin systemctl] [--enable-linger] [--loginctl-bin loginctl] [--confirm-install] [--force] [--json]');
    return;
  }
  const installedWorker = await readFile(path.join(args.root, 'runtime/loop-engineering-openclaw-install.json'), 'utf8').then(JSON.parse).catch(() => null);
  // A recorded runtime this version does not know is not the user's choice.
  args.workerRuntime ??= ['openclaw', 'claude-code'].includes(installedWorker?.workerRuntime) ? installedWorker.workerRuntime : 'openclaw';
  if (!['openclaw', 'claude-code'].includes(args.workerRuntime)) throw new Error('--worker-runtime must be openclaw or claude-code');
  if (args.workerRuntime === 'claude-code') {
    // The install manifest is workspace data a worker can edit: the program
    // it records runs only when it is the claude on PATH, or when named with
    // --claude-bin (see trustedBinary).
    args.claudeBin = await trustedBinary({ explicit: args.claudeBin, recorded: installedWorker?.claudeBin, defaultName: 'claude', flag: '--claude-bin' });
    // A recorded model is workspace data too: kept only when it is a model name.
    args.claudeModel ??= typeof installedWorker?.claudeModel === 'string' && CLAUDE_MODEL.test(installedWorker.claudeModel) ? installedWorker.claudeModel : '';
    const probe = await run(args.claudeBin, ['--version']);
    if (probe.code !== 0 || !/Claude Code/.test(probe.stdout)) throw new Error('claude binary must identify as Claude Code');
  } else {
    // Claude options mean nothing for an OpenClaw worker: refuse rather than
    // record them unchecked.
    if (args.claudeBin || args.claudeModel !== null) throw new Error('--claude-bin and --claude-model go with --worker-runtime claude-code.');
    args.claudeBin = null;
    args.claudeModel = null;
  }
  safeId(args.queue, 'queue');
  if (args.workerAgent) safeId(args.workerAgent, 'worker agent');
  args.openclawBin = await resolveExecutable(args.openclawBin);
  const worker = await resolveWorkerAgent(args);
  args.workerAgent = worker.workerAgent;
  args.loopBin = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
  args.humanGateAdapter = new URL('../lib/human-gate-channel-adapter.mjs', import.meta.url).href;
  const systemdUserDir = path.join(process.env.XDG_CONFIG_HOME || path.join(process.env.HOME || '', '.config'), 'systemd', 'user');
  const schedulerUnit = `openclaw-loop-${args.queue}-scheduler.service`;
  const schedulerTimer = `openclaw-loop-${args.queue}-scheduler.timer`;
  const files = {
    workspaceHealth: path.join(args.root, 'configs', 'loops', 'workspace-health.json'),
    queueConfig: path.join(args.root, 'configs', 'loops', 'queues', `${args.queue}.json`),
    dispatcher: path.join(args.root, 'scripts', 'loops', 'openclaw-loop-dispatch.mjs'),
    wrapper: path.join(args.root, 'scripts', 'loops', 'openclaw-loop.mjs'),
    notifier: path.join(args.root, 'scripts', 'loops', 'openclaw-loop-notify.mjs'),
    gateBridge: path.join(args.root, 'scripts', 'loops', 'openclaw-loop-gate.mjs'),
    manifest: path.join(args.root, 'runtime', 'loop-engineering-openclaw-install.json'),
    instructions: path.join(args.root, 'AGENTS.md'),
    schedulerService: path.join(systemdUserDir, schedulerUnit),
    schedulerTimer: path.join(systemdUserDir, schedulerTimer)
  };
  const conflicts = [];
  for (const [kind, file] of Object.entries(files)) if (!['instructions', 'workspaceHealth', 'manifest'].includes(kind) && await exists(file)) conflicts.push(path.relative(args.root, file));
  // One integration manages one queue. Switching in place would leave the old
  // queue's scheduler timer enabled and drop it from the manifest, so neither
  // --force nor uninstall would ever remove it.
  const previousManifest = await readFile(files.manifest, 'utf8').then(JSON.parse).catch(() => null);
  const previousQueue = previousManifest?.queue;
  const queueSwitch = previousQueue !== undefined && previousQueue !== args.queue
    ? `This workspace's OpenClaw integration manages queue ${previousQueue}. Uninstall it first (${await manageCommand({ root: args.root, platform: 'openclaw', manifest: previousManifest, action: 'uninstall' })}), then install queue ${args.queue}.`
    : null;
  if (queueSwitch) conflicts.push(path.relative(args.root, files.manifest));
  const schedulerConflict = await schedulerCollision({ root: args.root, serviceFile: files.schedulerService, queue: args.queue });
  const queueConflict = await integrationQueueConflict({ root: args.root, platform: 'openclaw', queue: args.queue });
  // The dashboard unit is shared with the Hermes integration: keep its listen
  // mode and extra hosts unless they are passed explicitly.
  const dashboardChoice = await dashboardSettings({ root: args.root, listen: args.dashboardListen, allowedHosts: args.allowedHosts, previousDashboard: previousManifest?.dashboard });
  args.dashboardListen = dashboardChoice.listen;
  const dashboardDescription = `${args.dashboardListen === 'tailscale' ? 'Tailnet address on port 4174 coupled to openclaw-gateway.service' : 'http://127.0.0.1:4174/ coupled to openclaw-gateway.service'}; viewing is open, deciding gates needs an operator token (dashboard-operator-add)${dashboardNote(dashboardChoice)}`;
  const confirmationSummary = { workerRuntime: args.workerRuntime, claudeBin: args.claudeBin, claudeModel: args.claudeModel, targetPlatform: 'OpenClaw', platformCli: args.openclawBin, workspace: args.root, queue: args.queue, scheduler: `systemd user timer ${schedulerTimer}`, dashboard: dashboardDescription, humanGate: 'Dashboard + source-bound chat Gate Command bridge', notificationTarget: text(args.language, 'source-bound at runtime (original OpenClaw conversation)', '运行时绑定到原始 OpenClaw 会话'), writesEnabled: args.confirmInstall };
  const report = { version: 1, platform: 'openclaw', language: args.language, status: args.confirmInstall ? 'installed' : 'plan_only', readOnly: !args.confirmInstall, root: args.root, queue: args.queue, workerAgent: args.workerAgent, workerRuntime: args.workerRuntime, claudeBin: args.claudeBin, claudeModel: args.claudeModel, workerSelection: worker.selection, availableAgents: worker.availableAgents, workerValidated: true, createsWorkerAgent: false, openclawBin: args.openclawBin, systemctlBin: args.systemctlBin, scheduler: { required: true, unit: schedulerUnit, timer: schedulerTimer }, dashboardAutostart: { required: true, listen: args.dashboardListen, address: args.dashboardListen === 'localhost' ? 'http://127.0.0.1:4174/' : null, gateway: 'openclaw-gateway.service' }, confirmationSummary, files: Object.fromEntries(Object.entries(files).map(([key, file]) => [key, path.relative(args.root, file)])), conflicts };
  report.next = args.confirmInstall ? text(args.language, 'Run loop-engineering-openclaw-doctor, then route a harmless smoke task.', '运行 loop-engineering-openclaw-doctor，然后路由一个无害的冒烟任务。') : text(args.language, 'Review this plan, then rerun with --confirm-install.', '检查此计划，然后使用 --confirm-install 重新运行。');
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
    await mkdir(path.dirname(files.queueConfig), { recursive: true });
    await mkdir(path.dirname(files.dispatcher), { recursive: true });
    await mkdir(path.join(args.root, 'runtime', 'loops', args.queue), { recursive: true });
    if (!await exists(files.workspaceHealth)) {
      await writeFile(files.workspaceHealth, `${JSON.stringify({
        id: 'workspace-health', goal: 'Keep this workspace loop-ready and detect obvious drift.', level: 'L1', mode: 'report-only',
        maxRuntimeMs: 120000,
        breaker: { maxConsecutiveFailures: 3, sameFailureThreshold: 2 },
        checks: [{ id: 'workspace-root', type: 'files', paths: ['.'] }]
      }, null, 2)}\n`);
    }
    const queueContent = `${JSON.stringify({
      queue: args.queue,
      language: args.language,
      description: args.workerRuntime === 'claude-code' ? 'OpenClaw conversation queue dispatched to Claude Code.' : `OpenClaw conversation queue dispatched to agent ${args.workerAgent}.`,
      workerRuntime: args.workerRuntime,
      dispatcher: 'node scripts/loops/openclaw-loop-dispatch.mjs',
      preflightConfig: 'configs/loops/workspace-health.json',
      timeoutMs: 1800000, leaseMs: 1860000, staleActiveMs: 3600000,
      scheduler: { required: true, heartbeatMaxAgeMs: 300000, initialInterval: '1m', minInterval: '1m', maxInterval: '4h', speedupFactor: 0.5, backoffFactor: 2, idleBackoffFactor: 2, humanGateBackoffFactor: 3, longRunHeadroomFactor: 1.25, jitter: '10s' },
      retry: { maxAttempts: 1, runtimeRecoveryMaxAttempts: 2, sessionMaxTicks: 3, contextBudget: { softRatio: 0.60, hardRatio: 0.75 }, retryDelayMs: 0, retryExitCodes: [1], requiresHumanActionPatterns: ['requires human', '需要人工', 'Permission denied', 'Operation not permitted'] },
      revisionPolicy: { enabled: true, maxRevisionRounds: 3, sameFailureThreshold: 2, requireStrategyChange: true }
    }, null, 2)}\n`;
    const dispatcherContent = dispatcherSource(args);
    const wrapperContent = wrapperSource(args);
    const notifierContent = notifierSource(args);
    const gateBridgeContent = gateBridgeSource(args);
    const schedulerServiceContent = schedulerServiceSource(args);
    const schedulerTimerContent = schedulerTimerSource(args);
    await writeFile(files.queueConfig, queueContent);
    await writeFile(files.dispatcher, dispatcherContent);
    await writeFile(files.wrapper, wrapperContent);
    await writeFile(files.notifier, notifierContent);
    await writeFile(files.gateBridge, gateBridgeContent);
    await mkdir(systemdUserDir, { recursive: true });
    await writeFile(files.schedulerService, schedulerServiceContent);
    await writeFile(files.schedulerTimer, schedulerTimerContent);
    // Record ownership before anything is enabled, so a failure in a later
    // step leaves an integration that manage --action uninstall can remove.
    const managedInstructions = instructionsBlock(args);
    const recordedInstructions = await applyManagedInstructions(files.instructions, managedInstructions, {
      previousBlock: previousManifest?.managedInstructions?.content,
      force: args.force,
      startMarker: '<!-- loop-engineering:openclaw:start -->',
      endMarker: '<!-- loop-engineering:openclaw:end -->'
    });
    const manifest = {
      version: 5, workerRuntime: args.workerRuntime, claudeBin: args.claudeBin, claudeModel: args.claudeModel, status: 'installing', queue: args.queue, language: args.language, workerAgent: args.workerAgent, openclawBin: args.openclawBin, systemctlBin: args.systemctlBin, installedAt: new Date().toISOString(),
      managedFiles: [
        { path: path.relative(args.root, files.queueConfig), sha256: sha256(queueContent) },
        { path: path.relative(args.root, files.dispatcher), sha256: sha256(dispatcherContent) },
        { path: path.relative(args.root, files.wrapper), sha256: sha256(wrapperContent) },
        { path: path.relative(args.root, files.notifier), sha256: sha256(notifierContent) },
        { path: path.relative(args.root, files.gateBridge), sha256: sha256(gateBridgeContent) }
      ],
      managedUnits: [
        { path: files.schedulerService, unit: schedulerUnit, sha256: sha256(schedulerServiceContent) },
        { path: files.schedulerTimer, unit: schedulerTimer, sha256: sha256(schedulerTimerContent) }
      ],
      managedInstructions: { path: 'AGENTS.md', sha256: sha256(recordedInstructions), content: recordedInstructions },
      dashboard: { listen: args.dashboardListen, allowedHosts: dashboardChoice.allowedHosts ?? [], tailscaleBin: args.tailscaleBin, installed: false },
      retainedOnUninstall: [`runtime/loops/${args.queue}`]
    };
    const writeManifest = async () => {
      await mkdir(path.dirname(files.manifest), { recursive: true });
      await writeFile(files.manifest, `${JSON.stringify(manifest, null, 2)}\n`);
    };
    await writeManifest();
    const daemonReload = await run(args.systemctlBin, ['--user', 'daemon-reload'], { cwd: args.root });
    if (daemonReload.code !== 0) throw new Error(`Cannot reload user systemd units: ${(daemonReload.stderr || daemonReload.stdout).trim() || `exit ${daemonReload.code}`}`);
    const enableTimer = await run(args.systemctlBin, ['--user', 'enable', '--now', schedulerTimer], { cwd: args.root });
    if (enableTimer.code !== 0) throw new Error(`Cannot enable Loop scheduler timer ${schedulerTimer}: ${(enableTimer.stderr || enableTimer.stdout).trim() || `exit ${enableTimer.code}`}`);
    // The timer stops after a reboot or logout unless the user lingers.
    report.linger = await ensureLinger({ loginctlBin: args.loginctlBin, enable: args.enableLinger === true, language: args.language });
    if (report.linger.hint && !args.json) console.log(`${text(args.language, 'warning', '警告')}: ${report.linger.hint}`);
    if (report.linger.status === 'turned_on' && !args.json) console.log(text(args.language, `linger: turned on for ${report.linger.user}`, `linger：已为用户 ${report.linger.user} 开启`));
    const dashboard = await installDashboardUnlessShared({ root: args.root, listen: args.dashboardListen, allowedHosts: dashboardChoice.allowedHosts, tailscaleBin: args.tailscaleBin, systemctlBin: args.systemctlBin, run });
    manifest.dashboard = dashboard;
    if (dashboard.skipped) report.dashboardAutostart = { ...report.dashboardAutostart, skipped: dashboard.skipped };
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
  console.log(args.json ? JSON.stringify(report, null, 2) : text(args.language, `OpenClaw integration: ${report.status}\n${args.force ? 'replaced' : 'conflicts'}: ${report.conflicts.join(', ') || 'none'}\nnext: ${report.next}`, `OpenClaw 集成：${report.status}\n${args.force ? '已覆盖' : '冲突'}：${report.conflicts.join(', ') || '无'}\n下一步：${report.next}`));
}

// Run only as the program (not when the doctor imports dispatcherSource);
// both sides resolved, so a symlinked bin and --preserve-symlinks-main agree.
if (process.argv[1] && await realpath(process.argv[1]).catch(() => null) === await realpath(fileURLToPath(import.meta.url)).catch(() => fileURLToPath(import.meta.url))) main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
