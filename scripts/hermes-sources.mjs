// Generated Hermes workspace scripts. Shared by the installer, which writes
// them, and the doctor, which warns when an installed copy is out of date.

import { CHECKPOINT_BATCH_INSTRUCTION, CURRENT_STATE_LABEL } from '../lib/current-state.mjs';

export const text =(language, en, zh) => language === 'zh' ? zh : en;

export function dispatcherSource({ hermesBin, language }) {
  const intro = language === 'zh' ? ['你收到的是一个已经由 Loop Engineering 管理的任务。', '不要再次路由或入队。', '实施前阅读任务合同、开发计划、验收计划和实时补充要求。'] : ['You are receiving an already loop-managed task.', 'Do not route or enqueue this task again.', 'Read the task contract, development plan, acceptance plan, and live amendments before implementation.'];
  // The runner kills a turn at its dispatch timeout; a one-shot Hermes turn
  // that runs into it loses unsaved work and spends a recovery attempt.
  const timeBudget = text(language, 'Complete as much of the task as this turn allows and update this run\'s checkpoint after each verified sub-step. This turn is stopped after about MINUTES minutes: by about BUDGET minutes in, stop starting new sub-steps, update the checkpoint with the remaining work and finish.', '这一轮尽量多完成任务，每验证完一个子步骤更新一次本轮的检查点。这一轮约 MINUTES 分钟后会被终止：到约 BUDGET 分钟时不要再开始新的子步骤，把剩余工作写进检查点后结束。');
  const finish = text(language, 'Before each checkpoint and final completion, reread the live amendment file, and copy the latest applied amendment_version and matching amendment_ack from the refreshed dev_plan.checkpoint_schema into the checkpoint. Write a checkpoint when possible and finish with status, evidence, verification, blockers, and next action. Follow the completion_rules in the development plan to mark the task (or project) complete; once the work is done and verified, do not keep re-running checks.', '每次写检查点和最终完成前都重新读取实时补充要求文件，并从最新 dev_plan.checkpoint_schema 原样复制已应用的 amendment_version 和对应的 amendment_ack 到检查点。尽可能写检查点，并以状态、证据、验证、阻塞和下一步结束。按开发计划里的 completion_rules 标记任务（或项目）完成；工作完成并验证后，不要反复重跑检查。');
  return `#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { checkpointClockInstructions } from ${JSON.stringify(new URL('../lib/checkpoint-clocks.mjs', import.meta.url).href)};
const task = JSON.parse(await readFile(process.env.LOOP_TASK_FILE, 'utf8'));
const prompt = [
  ${intro.map((line) => JSON.stringify(line)).join(',\n  ')},
  \`Task id: \${task.id}\`,
  \`Task contract: \${process.env.LOOP_TASK_CONTRACT_FILE || 'not provided'}\`,
  \`Development plan: \${process.env.LOOP_DEV_PLAN_FILE || 'not provided'}\`,
  \`Acceptance plan: \${process.env.LOOP_ACCEPTANCE_PLAN_FILE || 'not provided'}\`,
  \`Live amendments: \${process.env.LOOP_LATEST_AMENDMENT_FILE || 'not provided'}\`,
  // A project item review run proves itself with this one-time token.
  ...(process.env.LOOP_ITEM_REVIEW_TOKEN ? ['Review token (pass it to project-item-review as --review-token): ' + process.env.LOOP_ITEM_REVIEW_TOKEN] : []),
  ...(process.env.LOOP_CURRENT_STATE_FILE ? [${JSON.stringify(text(language, CURRENT_STATE_LABEL.en, CURRENT_STATE_LABEL.zh))} + ': ' + process.env.LOOP_CURRENT_STATE_FILE] : []),
  \`Checkpoints dir: \${process.env.LOOP_CHECKPOINTS_DIR || 'not provided'}\`,
  ...(process.env.LOOP_HUMAN_INPUT_CONTEXT_FILE ? [${JSON.stringify(text(language, "Answers a person gave to this task's questions (read them before continuing; they are authoritative)", '人对本任务提问的回答（继续之前先读取，以此为准）'))} + ': ' + process.env.LOOP_HUMAN_INPUT_CONTEXT_FILE] : []),
  // The prompt travels in argv, which the kernel bounds; a long body is read from the task file instead.
  '', Buffer.byteLength(String(task.body || ''), 'utf8') <= 8192 ? task.body : 'Read the full task in bounded ranges from: ' + process.env.LOOP_TASK_FILE, '',
  process.env.LOOP_BUSINESS_OUTCOME_INSTRUCTIONS || '',
  ...(Number(process.env.LOOP_TURN_TIMEOUT_MS) > 0 ? [${JSON.stringify(timeBudget)}.replace('MINUTES', String(Math.max(1, Math.floor(Number(process.env.LOOP_TURN_TIMEOUT_MS) / 60000)))).replace('BUDGET', String(Math.max(1, Math.floor(Number(process.env.LOOP_TURN_TIMEOUT_MS) * 0.8 / 60000))))] : []),
  checkpointClockInstructions(),
  // Only with a current state file to read (the runner drops it if it
  // could not be written).
  ...(process.env.LOOP_CURRENT_STATE_FILE ? [${JSON.stringify(text(language, CHECKPOINT_BATCH_INSTRUCTION.en, CHECKPOINT_BATCH_INSTRUCTION.zh))}] : []),
  ${JSON.stringify(finish)}
].join('\\n');
let child;
try { child = spawn(${JSON.stringify(hermesBin)}, ['-z', prompt], { cwd: process.cwd(), env: process.env, stdio: 'inherit' }); }
catch (error) { console.error('Cannot start Hermes: ' + error.message); process.exit(127); }
let failed = false;
child.on('error', (error) => { failed = true; console.error('Cannot start Hermes: ' + error.message); process.exitCode = 127; });
child.on('close', (code, signal) => { if (!failed) process.exitCode = code ?? (signal ? 128 : 1); });
`;
}

export function wrapperSource({ queue, loopBin, language }) {
  const amendmentPattern = language === 'zh' ? '(?:继续(?:当前|这个)?\\s*loop|给(?:当前|这个)?\\s*loop\\s*(?:补充|增加|加)|补充当前\\s*loop)' : '(?:continue\\s+(?:the\\s+)?(?:current\\s+)?loop|amend\\s+(?:the\\s+)?(?:current\\s+)?loop|add\\s+(?:this\\s+)?amendment\\s+to\\s+(?:the\\s+)?(?:current\\s+)?loop)';
  const queueOnlyPattern = language === 'zh' ? '(?:只入队|只排队|暂不执行|不立即执行)' : '(?:queue\\s+(?:this|it)\\s+only|only\\s+queue\\s+(?:this|it)|enqueue\\s+(?:this|it)\\s+only|do\\s+not\\s+(?:run|execute)\\s+(?:this|it)\\s+(?:yet|now))';
  return `#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readdirSync } from 'node:fs';
const [command, ...rest] = process.argv.slice(2);
const inboxTasks = () => { try { return new Set(readdirSync('runtime/loops/${queue}/inbox').filter((name) => name.endsWith('.json'))); } catch { return new Set(); } };
// Routing returns a launch receipt instead of waiting for the run (which can
// take up to the task timeout); the run continues in the background.
async function launchWorker() {
  mkdirSync('runtime/loops/${queue}/launches', { recursive: true });
  const log = 'runtime/loops/${queue}/launches/' + Date.now() + '-' + process.pid + '.log';
  const fd = openSync(log, 'wx', 0o600);
  try {
    const child = spawn(process.execPath, [process.argv[1], 'run-background'], { cwd: process.cwd(), env: process.env, detached: true, stdio: ['ignore', fd, fd] });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    console.log(JSON.stringify({ status: 'worker_started', pid: child.pid, log, accepted: false }));
  } finally { closeSync(fd); }
}
function run(args, inspectLock = false) { return new Promise((resolve) => { const child = spawn(process.execPath, [${JSON.stringify(loopBin)}, ...args], { cwd: process.cwd(), env: process.env, stdio: inspectLock ? ['ignore', 'pipe', 'inherit'] : 'inherit' }); let stdout = ''; let overflow = false; if (inspectLock) child.stdout.on('data', (chunk) => { process.stdout.write(chunk); if (!overflow && stdout.length + chunk.length <= 1024 * 1024) stdout += chunk; else { stdout = ''; overflow = true; } }); child.on('error', (error) => { console.error(error.message); resolve(inspectLock ? { code: 1, locked: false } : 1); }); child.on('close', (code, signal) => { code = code ?? (signal ? 128 : 1); let result; if (inspectLock && !overflow) { try { result = JSON.parse(stdout); } catch {} } resolve(inspectLock ? { code, locked: code === 2 && result?.status === 'locked' && result?.processed === false } : code); }); }); }
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Exit 2 also means a preflight or gate failure. Retry only a run that the
// queue lock refused; retrying a preflight failure would block task after task.
async function runWhenUnlocked(args, waitMs = 300000) { const deadline = Date.now() + waitMs; while (true) { const result = await run([...args, '--json'], true); if (!result.locked || Date.now() >= deadline) return result.code; await wait(250); } }
if (command === 'route') {
  const messageIndex = rest.indexOf('--message'); const message = messageIndex >= 0 ? String(rest[messageIndex + 1] || '') : '';
  const amendment = new RegExp(${JSON.stringify(amendmentPattern)}, 'i').test(message);
  // Hermes has one account per platform: without it a question the task asks
  // could not become a gate (gates need a complete source binding).
  const account = rest.includes('--source-account') ? [] : ['--source-account', 'hermes'];
  // A message id completes the source (relay needs it to carry a project on).
  if (!rest.includes('--source-message-id')) account.push('--source-message-id', 'hermes-' + Date.now() + '-' + process.pid);
  const before = inboxTasks();
  const routeCode = await run(['route-message', '--queue', ${JSON.stringify(queue)}, '--route', '--confirm-execute', ...(amendment ? ['--amend-active'] : []), ...account, ...rest]);
  const queueOnly = new RegExp(${JSON.stringify(queueOnlyPattern)}, 'i').test(message);
  const added = [...inboxTasks()].some((name) => !before.has(name));
  // An amendment adds a task only when it requeues a finished one: run it.
  if (!routeCode && !queueOnly && added) await launchWorker();
  const runCode = routeCode;
  const humanCode = await run(['queue-human-input-notify', '--queue', ${JSON.stringify(queue)}, '--notify-command', 'node scripts/loops/hermes-loop-notify.mjs']);
  const terminalCode = await run(['queue-terminal-notify', '--queue', ${JSON.stringify(queue)}, '--notify-command', 'node scripts/loops/hermes-loop-notify.mjs']);
  process.exitCode = routeCode || runCode || humanCode || terminalCode;
} else if (command === 'run-background') {
  const runCode = await runWhenUnlocked(['run-queue', '--config', ${JSON.stringify(`configs/loops/queues/${queue}.json`)}, '--progress-notify-command', 'node scripts/loops/hermes-loop-notify.mjs']);
  const humanCode = await run(['queue-human-input-notify', '--queue', ${JSON.stringify(queue)}, '--notify-command', 'node scripts/loops/hermes-loop-notify.mjs']);
  const terminalCode = await run(['queue-terminal-notify', '--queue', ${JSON.stringify(queue)}, '--notify-command', 'node scripts/loops/hermes-loop-notify.mjs']);
  process.exitCode = runCode || humanCode || terminalCode;
} else if (command === 'run-once') {
  const runCode = await run(['run-queue', '--config', ${JSON.stringify(`configs/loops/queues/${queue}.json`)}, '--progress-notify-command', 'node scripts/loops/hermes-loop-notify.mjs', ...rest]);
  const humanCode = await run(['queue-human-input-notify', '--queue', ${JSON.stringify(queue)}, '--notify-command', 'node scripts/loops/hermes-loop-notify.mjs']);
  const terminalCode = await run(['queue-terminal-notify', '--queue', ${JSON.stringify(queue)}, '--notify-command', 'node scripts/loops/hermes-loop-notify.mjs']);
  process.exitCode = runCode || humanCode || terminalCode;
} else if (command === 'scheduler-tick') {
  const tickCode = await run(['queue-scheduler-tick', '--config', ${JSON.stringify(`configs/loops/queues/${queue}.json`)}, '--progress-notify-command', 'node scripts/loops/hermes-loop-notify.mjs', ...rest]);
  const humanCode = await run(['queue-human-input-notify', '--queue', ${JSON.stringify(queue)}, '--notify-command', 'node scripts/loops/hermes-loop-notify.mjs']);
  const terminalCode = await run(['queue-terminal-notify', '--queue', ${JSON.stringify(queue)}, '--notify-command', 'node scripts/loops/hermes-loop-notify.mjs']);
  process.exitCode = tickCode;
} else { console.error(${JSON.stringify(text(language, 'Usage: node scripts/loops/hermes-loop.mjs route|run-once|scheduler-tick', '用法：node scripts/loops/hermes-loop.mjs route|run-once|scheduler-tick'))}); process.exitCode = 1; }
`;
}

export function notifierSource({ hermesBin, language }) {
  return `#!/usr/bin/env node
import { spawn } from 'node:child_process';
const message = process.argv.slice(2).join(' ').trim();
const rawSource = process.env.LOOP_HUMAN_INPUT_SOURCE || process.env.LOOP_NOTIFICATION_SOURCE || '';
if (!message) { console.error(${JSON.stringify(text(language, 'loop notifier requires a message', 'loop 通知器需要消息参数'))}); process.exit(2); }
let source; try { source = JSON.parse(rawSource); } catch { console.error(${JSON.stringify(text(language, 'loop notifier received invalid source metadata', 'loop 通知器收到无效的来源元数据'))}); process.exit(2); }
if (!source || typeof source !== 'object' || !source.target) { console.error(${JSON.stringify(text(language, 'Hermes loop notifier requires source.target in platform[:chat[:thread]] form', 'Hermes loop 通知器要求 source.target 使用 platform[:chat[:thread]] 格式'))}); process.exit(2); }
const args = ['send', '--to', String(source.target), '--quiet', message];
if (process.env.LOOP_NOTIFICATION_DRY_RUN === '1') { console.log(JSON.stringify({ dryRun: true, command: ${JSON.stringify(hermesBin)}, args })); }
else { const child = spawn(${JSON.stringify(hermesBin)}, args, { cwd: process.cwd(), env: process.env, stdio: 'inherit' }); child.on('close', (code, signal) => { process.exitCode = code ?? (signal ? 128 : 1); }); }
`;
}
