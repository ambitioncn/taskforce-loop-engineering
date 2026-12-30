#!/usr/bin/env node
import { chmod, mkdtemp, readFile, readdir, rm, writeFile, symlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { enqueueTask, runQueueOnce, runQueueDrain, queueResume, queueStatus, queueRequeue, queueSchedulerTick } from '../lib/core.mjs';
import { shellQuote } from './install-shared.mjs';

const root = await mkdtemp(path.join(tmpdir(), 'loop openclaw 安装-'));
const deliveryCapture = path.join(root, 'delivery.json');
const mockOpenClaw = path.join(root, 'mock-openclaw.mjs');
const mockSystemctl = path.join(root, 'mock-systemctl.mjs');
const systemctlCapture = path.join(root, 'systemctl-calls.jsonl');
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg');
process.env.SYSTEMCTL_CAPTURE = systemctlCapture;
await writeFile(mockOpenClaw, `#!/usr/bin/env node
import { mkdir, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
const args = process.argv.slice(2);
if (process.env.DIAGNOSTIC_CALLS) await appendFile(process.env.DIAGNOSTIC_CALLS, JSON.stringify({ invocation: process.env.TEST_INVOKED_AS, args }) + '\\n');
if (args.includes('--account') && args[args.indexOf('--account') + 1] === 'doctor') {
  console.error('Unknown account: doctor');
  process.exit(1);
}
if (args[0] === 'message' && process.env.TEST_IM_CHANNEL) {
  const value = (flag) => args[args.indexOf(flag) + 1];
  if (!args.includes('--dry-run') || value('--channel') !== process.env.TEST_IM_CHANNEL || value('--account') !== (process.env.TEST_IM_ACCOUNT || 'main')) {
    console.error('Wrong channel/account or unsafe notification'); process.exit(1);
  }
}
if (args[0] === '--version') console.log('OpenClaw mock 1.0');
else if (args[0] === 'channels' && args[1] === 'list') console.log(process.env.TEST_BROKEN_INVENTORY || JSON.stringify({ chat: { [process.env.TEST_IM_CHANNEL || 'feishu']: [process.env.TEST_IM_ACCOUNT || 'main'] } }));
else if (args[0] === 'agents' && args[1] === 'list') console.log(JSON.stringify([{ id: 'builder' }]));
else {
  if (args[0] === 'agent' && process.env.LOOP_CHECKPOINTS_DIR) {
    const dir = path.resolve(process.cwd(), process.env.LOOP_CHECKPOINTS_DIR);
    await mkdir(dir, { recursive: true });
    if (process.env.LOOP_REVIEW_TEST) {
      for (const [id, sequence, blockers] of [['cp99', 1, []], ['progress-latest', 2, ['Unknown external outcome']]]) await writeFile(path.join(dir, id + '.json'), JSON.stringify({ task_id: process.env.LOOP_TASK_ID, checkpoint_id: id, sequence, status: blockers.length ? 'needs_human_input' : 'ready_for_acceptance', project_completion: process.env.LOOP_REVIEW_TEST.startsWith('terminal-') ? { status: sequence === 1 ? 'complete' : 'needs_human_acceptance' } : undefined, summary: 'Mock progress', blockers, risks: [], verification: [{ command: 'mock check', outcome: 'passed' }] }));
      console.error(process.env.LOOP_REVIEW_TEST.endsWith('overflow') ? 'context_length_exceeded' : 'generic worker failure');
      process.exit(1);
    }
    await writeFile(path.join(dir, 'cp1.json'), JSON.stringify({ version: 1, task_id: process.env.LOOP_TASK_ID, checkpoint_id: 'cp1', status: 'ready_for_acceptance', summary: 'Read-only smoke completed.', files_changed: [], verification: [{ command: 'mock smoke', outcome: 'passed' }], blockers: [], risks: [], next_action: 'acceptance_review' }));
  }
  if (process.env.DELIVERY_CAPTURE) await writeFile(process.env.DELIVERY_CAPTURE, JSON.stringify(args));
  console.log(JSON.stringify({ ok: true, dryRun: args.includes('--dry-run') }));
}
`);
await chmod(mockOpenClaw, 0o755);
await writeFile(mockSystemctl, `#!/usr/bin/env node
import { appendFile } from 'node:fs/promises';
if (process.env.SYSTEMCTL_CAPTURE) await appendFile(process.env.SYSTEMCTL_CAPTURE, JSON.stringify(process.argv.slice(2)) + '\\n');
`);
await chmod(mockSystemctl, 0o755);
const installer = new URL('./openclaw-install.mjs', import.meta.url).pathname;
function run(args, env = process.env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [installer, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
const installBase = ['--root', root, '--queue', 'test-tasks', '--openclaw-bin', mockOpenClaw, '--systemctl-bin', mockSystemctl];
const plan = await run([...installBase, '--json']);
const planReport = JSON.parse(plan.stdout);
if (plan.code !== 0 || planReport.language !== 'en' || planReport.status !== 'plan_only' || planReport.platform !== 'openclaw' || planReport.workerAgent !== 'builder' || planReport.workerSelection !== 'only_available' || !planReport.workerValidated || planReport.createsWorkerAgent || planReport.confirmationSummary?.targetPlatform !== 'OpenClaw' || planReport.confirmationSummary?.writesEnabled !== false || !path.isAbsolute(planReport.confirmationSummary?.platformCli || '') || !planReport.confirmationSummary?.notificationTarget.includes('OpenClaw') || planReport.dashboardAutostart?.gateway !== 'openclaw-gateway.service') throw new Error(`plan failed: ${plan.stderr}`);
const zhPlan = await run([...installBase, '--language', 'zh']);
if (zhPlan.code !== 0 || !zhPlan.stdout.includes('安装确认') || !zhPlan.stdout.includes('目标平台：OpenClaw') || !zhPlan.stdout.includes('允许写入：否（仅生成计划）')) throw new Error('explicit Chinese installation summary missing');
const autoZhPlan = await run([...installBase, '--json'], { ...process.env, LC_ALL: 'zh_CN.UTF-8', LANG: 'C' });
if (autoZhPlan.code !== 0 || JSON.parse(autoZhPlan.stdout).language !== 'zh') throw new Error('Chinese locale was not auto-detected');
const explicitEnglishPlan = await run([...installBase, '--language', 'en', '--json'], { ...process.env, LC_ALL: 'zh_CN.UTF-8' });
if (explicitEnglishPlan.code !== 0 || JSON.parse(explicitEnglishPlan.stdout).language !== 'en') throw new Error('explicit English did not override locale');
const humanPlan = await run(installBase);
if (humanPlan.code !== 0 || !humanPlan.stdout.includes('Installation confirmation') || !humanPlan.stdout.includes('target platform: OpenClaw') || !humanPlan.stdout.includes('writes enabled: no (plan only)')) throw new Error('human-readable OpenClaw confirmation summary missing');
const missingWorker = await run([...installBase, '--worker-agent', 'missing', '--json']);
if (missingWorker.code === 0 || !missingWorker.stderr.includes('does not exist')) throw new Error('installer accepted a missing worker agent');
const install = await run([...installBase, '--worker-agent', 'builder', '--confirm-install', '--json']);
if (install.code !== 0 || JSON.parse(install.stdout).status !== 'installed') throw new Error(`install failed: ${install.stderr}`);
const queue = JSON.parse(await readFile(path.join(root, 'configs/loops/queues/test-tasks.json'), 'utf8'));
if (queue.dispatcher !== 'node scripts/loops/openclaw-loop-dispatch.mjs') throw new Error('dispatcher was not installed');
if (queue.language !== 'en') throw new Error('resolved installation language was not persisted');
if (queue.scheduler?.required !== true || queue.scheduler?.heartbeatMaxAgeMs !== 300000) throw new Error('required scheduler heartbeat was not installed');
const dispatcher = await readFile(path.join(root, 'scripts/loops/openclaw-loop-dispatch.mjs'), 'utf8');
if (!dispatcher.includes('already loop-managed') || !dispatcher.includes("'--agent', \"builder\"") || !dispatcher.includes('LOOP_LATEST_AMENDMENT_FILE') || !dispatcher.includes('LOOP_SESSION_GENERATION') || !dispatcher.includes('-g${sessionGeneration}')) throw new Error('worker, recursion guard, amendment polling, or session generation missing');
if (queue.retry?.runtimeRecoveryMaxAttempts !== 2 || queue.retry?.sessionMaxTicks !== 3) throw new Error('bounded runtime recovery policy was not installed');
// Exercise the generated dispatcher, including large-task prompt bounds and
// concrete file references (the Gateway worker does not inherit CLI env vars).
const largeTaskFile = path.join(root, 'large-task.json');
const largeCapture = path.join(root, 'large-task-args.json');
await writeFile(largeTaskFile, JSON.stringify({ id: 'large-task', body: 'x'.repeat(100000) }));
const largeDispatch = await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [path.join(root, 'scripts/loops/openclaw-loop-dispatch.mjs')], { cwd: root, env: { ...process.env, LOOP_TASK_FILE: largeTaskFile, LOOP_TASK_ID: 'large-task', LOOP_SESSION_GENERATION: '3', LOOP_CURRENT_STATE_FILE: path.join(root, 'large-task-current_state.json'), DELIVERY_CAPTURE: largeCapture }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stdout.resume();
  child.stderr.on('data', x => stderr += x);
  child.on('error', reject);
  child.on('close', code => resolve({ code, stderr }));
});
if (largeDispatch.code !== 0) throw new Error('generated context dispatcher failed: ' + largeDispatch.stderr);
const largeArgs = JSON.parse(await readFile(largeCapture, 'utf8'));
const largePrompt = largeArgs[largeArgs.indexOf('--message') + 1];
if (Buffer.byteLength(largePrompt) > 16384 || !largePrompt.includes(largeTaskFile) || !largePrompt.includes('CONTEXT BUDGET') || !largeArgs.includes('agent:builder:loop-task-large-task-g3')) throw new Error('generated dispatcher lost bounded prompt, file reference, context instructions or session generation');
// The worker is pointed at the current state, told to read it instead of the
// checkpoint history, and to keep one checkpoint per deliverable batch.
assert.ok(largePrompt.includes(`Current state (read this first, not the checkpoint history): ${path.join(root, 'large-task-current_state.json')}`), largePrompt.slice(0, 2000));
assert.match(largePrompt, /and the current state at .*large-task-current_state\.json \(open items and latest evidence index\)/);
assert.match(largePrompt, /CHECKPOINT BATCHES/);
// No LOOP_TURN_TIMEOUT_MS: the agent's limit stays 30 minutes.
assert.equal(largeArgs[largeArgs.indexOf('--timeout') + 1], '1800');
assert.match(largePrompt, /Update this run's assigned checkpoint at natural boundaries/);
// The generated dispatcher/observer must preserve checkpoint gating through
// actual queue retries and overflow recovery, not just prompt source checks.
for (const failure of ['ordinary', 'overflow', 'terminal-ordinary', 'terminal-overflow']) {
  await enqueueTask(root, { queue: 'review-order', title: failure, task: 'Inspect mocked local data' });
  const options = { queue: 'review-order', dispatcher: `LOOP_REVIEW_TEST=${failure} node scripts/loops/openclaw-loop-dispatch.mjs`, retry: { ...queue.retry, maxAttempts: 3 }, checkpointPollMs: 0, progressHeartbeatMs: 0 };
  const result = await runQueueOnce(root, options);
  assert.equal(result.status, 'needs_human_input');
  assert.equal(result.run.dispatchAttempts.length, 1);
  assert.equal(result.run.revisionRequest, null);
  assert.equal((await runQueueOnce(root, options)).processed, false);
}
const instructions = await readFile(path.join(root, 'AGENTS.md'), 'utf8');
if (!instructions.includes('Upgrade Loop Engineering') || instructions.includes('Treat explicit references')) throw new Error('Missing maintenance routing boundary: Upgrade Loop Engineering');
if (!instructions.includes('Use Loop Engineering to fix this issue') || !instructions.includes('Queue this only; do not run it yet') || /走 loop|只入队|只排队/.test(instructions)) throw new Error('English conversation instructions are missing or contain Chinese routing examples');
const wrapper = await readFile(path.join(root, 'scripts/loops/openclaw-loop.mjs'), 'utf8');
// A slow worker must outlive its routing caller, retaining observable output.
const fakeLoop = path.join(root, 'slow-loop.mjs');
const asyncWrapper = path.join(root, 'async-wrapper.mjs');
const workerDone = path.join(root, 'worker-done');
await writeFile(fakeLoop, `import { mkdir, writeFile } from 'node:fs/promises';
// Like the real route-message, queue the task (the wrapper starts a worker
// only when route added one).
if (process.argv[2] === 'route-message') {
  const queue = process.argv[process.argv.indexOf('--queue') + 1];
  await mkdir('runtime/loops/' + queue + '/inbox', { recursive: true });
  await writeFile('runtime/loops/' + queue + '/inbox/fake-slow.json', '{}');
}
if (process.argv[2] === 'run-queue') {
  await new Promise(resolve => setTimeout(resolve, 4000));
  await writeFile(${JSON.stringify(workerDone)}, 'done');
}
`);
await writeFile(asyncWrapper, wrapper.replace(/spawn\(process\.execPath, \["[^"]+"/, 'spawn(process.execPath, [' + JSON.stringify(fakeLoop)));
const launchStart = Date.now();
const launched = await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [asyncWrapper, 'route', '--message', 'Use loop: slow task', '--source-channel', 'feishu', '--source-target', 'test', '--source-account', 'default', '--source-message-id', 'test-launch'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', x => stdout += x); child.stderr.on('data', x => stderr += x);
  child.on('error', reject); child.on('close', code => resolve({ code, stdout, stderr }));
});
if (launched.code !== 0 || Date.now() - launchStart >= 3000 || !launched.stdout.includes('worker_started')) throw new Error('routing waited for slow worker: ' + launched.stderr);
const receipt = JSON.parse(launched.stdout.trim());
if (receipt.accepted !== false || !receipt.pid || !receipt.log) throw new Error('launch receipt misrepresents acceptance');
while (Date.now() - launchStart < 8000 && !(await readFile(workerDone, 'utf8').catch(() => ''))) await new Promise(resolve => setTimeout(resolve, 100));
if (await readFile(workerDone, 'utf8') !== 'done') throw new Error('background worker did not finish');
// Exercise the actual generated background entry, not just a function-name check.
// Each fixture has its own CLI, counters and completion marker; no real delivery.
for (const scenario of ['lock-once', 'lock-timeout', 'preflight', 'malformed', 'fatal', 'manual-lock']) {
  const cli = path.join(root, scenario + '-cli.mjs');
  const entry = path.join(root, scenario + '-wrapper.mjs');
  const countFile = path.join(root, scenario + '-count');
  const doneFile = path.join(root, scenario + '-done');
  await writeFile(cli, `import { mkdir, readFile, writeFile } from 'node:fs/promises';
const scenario = ${JSON.stringify(scenario)};
const command = process.argv[2];
if (command === 'route-message') {
  const queue = process.argv[process.argv.indexOf('--queue') + 1];
  await mkdir('runtime/loops/' + queue + '/inbox', { recursive: true });
  await writeFile('runtime/loops/' + queue + '/inbox/fake-' + scenario + '.json', '{}');
}
if (command === 'run-queue') {
  const count = Number(await readFile(${JSON.stringify(countFile)}, 'utf8').catch(() => '0')) + 1;
  await writeFile(${JSON.stringify(countFile)}, String(count));
  if (scenario === 'fatal') process.exit(1);
  if (scenario === 'malformed') { console.log('not JSON'); process.exit(2); }
  if (scenario === 'preflight') { console.log(JSON.stringify({ processed: true, status: 'blocked_preflight' })); process.exit(2); }
  if (scenario !== 'lock-once' || count === 1) {
    console.log(JSON.stringify({ processed: false, status: 'locked' })); process.exit(2);
  }
  console.log(JSON.stringify({ processed: true, status: 'completed' }));
}
if (command === 'queue-terminal-notify') await writeFile(${JSON.stringify(doneFile)}, 'done');
`);
  const source = wrapper
    .replace(/spawn\(process\.execPath, \["[^"]+"/, 'spawn(process.execPath, [' + JSON.stringify(cli))
    .replace('waitMs = 300000', 'waitMs = 600');
  await writeFile(entry, source);
  const startedAt = Date.now();
  const result = await new Promise((resolve, reject) => {
    const args = scenario === 'manual-lock' ? ['run-once'] : ['route', '--message', 'Use loop: lock regression', '--source-channel', 'feishu', '--source-target', 'test', '--source-account', 'default', '--source-message-id', scenario];
    const child = spawn(process.execPath, [entry, ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', chunk => stdout += chunk);
    child.stderr.on('data', chunk => stderr += chunk);
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
  while (Date.now() - startedAt < 8000 && !(await readFile(doneFile, 'utf8').catch(() => ''))) await new Promise(resolve => setTimeout(resolve, 50));
  if (await readFile(doneFile, 'utf8').catch(() => '') !== 'done') throw new Error(scenario + ': worker did not reach notifications');
  const count = Number(await readFile(countFile, 'utf8'));
  if (scenario === 'manual-lock') {
    if (result.code !== 2 || count !== 1) throw new Error('manual run-once changed semantics');
    continue;
  }
  if (result.code !== 0) throw new Error(scenario + ': route failed: ' + result.stderr);
  const receipt = JSON.parse(result.stdout.trim());
  if (receipt.status !== 'worker_started' || receipt.accepted !== false) throw new Error(scenario + ': invalid receipt');
  const log = await readFile(path.join(root, receipt.log), 'utf8');
  if (scenario === 'lock-once' && (count !== 2 || !log.includes('worker_waiting_for_lock') || !log.includes('completed'))) throw new Error('background worker did not recover after lock release');
  if (scenario === 'lock-timeout' && (count < 2 || count > 10 || !log.includes('worker_lock_wait_timeout'))) throw new Error('lock wait was not bounded/observable');
  if (['preflight', 'malformed', 'fatal'].includes(scenario) && (count !== 1 || log.includes('worker_waiting_for_lock'))) throw new Error(scenario + ': non-lock failure was retried');
}
if (wrapper.includes('--supersede-active') || !wrapper.includes('--amend-active') || !wrapper.includes('--progress-notify-command') || !wrapper.includes('runWhenUnlocked') || wrapper.includes("run-queue-drain', '--config'") || wrapper.includes("spawn('loop-engineering'") || !wrapper.includes('queue-human-input-notify') || !wrapper.includes('queue-terminal-notify') || !wrapper.includes('queue-scheduler-tick') || !wrapper.includes('queue') || !wrapper.includes('continue') || /只入队|只排队|继续当前/.test(wrapper) || !wrapper.includes('requiredSource') || !wrapper.includes('--source-message-id')) throw new Error('supersede/amend routing, source fail-closed policy, localization, absolute CLI, scheduler, live progress, async notification, or queue-only routing missing');
if (!wrapper.includes('process.exitCode = tickCode;') || wrapper.includes('process.exitCode = tickCode || humanNotifyCode || terminalNotifyCode;')) throw new Error('scheduler health still depends on notification delivery');
const missingSourceRoute = await new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(root, 'scripts/loops/openclaw-loop.mjs'), 'route', '--message', '用 loop engineering 对齐系统'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = ''; child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('close', (code) => resolve({ code, stderr }));
});
if (missingSourceRoute.code !== 2 || !missingSourceRoute.stderr.includes('requires conversation metadata')) throw new Error('installed wrapper did not fail closed without source routing');
const serviceFile = path.join(process.env.XDG_CONFIG_HOME, 'systemd/user/openclaw-loop-test-tasks-scheduler.service');
const timerFile = path.join(process.env.XDG_CONFIG_HOME, 'systemd/user/openclaw-loop-test-tasks-scheduler.timer');
const dashboardServiceFile = path.join(process.env.XDG_CONFIG_HOME, 'systemd/user/loop-engineering-dashboard.service');
const dashboardDropIn = path.join(process.env.XDG_CONFIG_HOME, 'systemd/user/openclaw-gateway.service.d/loop-engineering-dashboard.conf');
const service = await readFile(serviceFile, 'utf8');
const timer = await readFile(timerFile, 'utf8');
if (!service.includes('scheduler-tick') || !timer.includes('OnUnitActiveSec=1min')) throw new Error('scheduler systemd units were not installed');
if (!(await readFile(dashboardServiceFile, 'utf8')).includes('dashboard-serve') || !(await readFile(dashboardDropIn, 'utf8')).includes('Wants=loop-engineering-dashboard.service')) throw new Error('OpenClaw installer did not install Dashboard gateway autostart');
if (service.includes('WorkingDirectory="') || service.includes('ExecStart="') || !service.includes('\\x20') || !service.includes('\\xe5\\xae\\x89\\xe8\\xa3\\x85')) throw new Error('scheduler service paths were not encoded with systemd path escapes');
if (service.match(/^WorkingDirectory=(.*)$/m)?.[1] !== root) throw new Error('WorkingDirectory must be the literal workspace path; systemd does not decode escapes there');
const systemdVerify = await new Promise((resolve) => {
  const child = spawn('systemd-analyze', ['verify', serviceFile, timerFile], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = ''; child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('error', (error) => resolve({ code: 127, stdout, stderr: `${stderr}${error.message}` }));
  child.on('close', (code) => resolve({ code, stdout, stderr }));
});
if (systemdVerify.code !== 0) throw new Error(`systemd rejected generated scheduler units: ${systemdVerify.stderr || systemdVerify.stdout}`);
const installSystemctlCalls = await readFile(systemctlCapture, 'utf8');
if (!installSystemctlCalls.includes('["--user","enable","--now","openclaw-loop-test-tasks-scheduler.timer"]')) throw new Error('scheduler timer was not enabled');
const schedulerTick = await new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(root, 'scripts/loops/openclaw-loop.mjs'), 'scheduler-tick', '--force-due', '--plan-only'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = ''; child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('close', (code) => resolve({ code, stdout, stderr }));
});
if (schedulerTick.code !== 0) throw new Error(`installed scheduler tick failed: ${schedulerTick.stderr || schedulerTick.stdout}`);
const schedulerState = JSON.parse(await readFile(path.join(root, 'runtime/loops/test-tasks/scheduler/state.json'), 'utf8'));
if (!schedulerState.generatedAt || !schedulerState.nextRunAt) throw new Error('installed scheduler tick did not persist its heartbeat and cadence');
const notifier = await readFile(path.join(root, 'scripts/loops/openclaw-loop-notify.mjs'), 'utf8');
const gateBridge = await readFile(path.join(root, 'scripts/loops/openclaw-loop-gate.mjs'), 'utf8');
if (!gateBridge.includes('feishu_signature_unverified') || !gateBridge.includes('ignored_untrusted_chat') || !gateBridge.includes('handleChannelGateEvent')) throw new Error('installed Human Gate bridge is incomplete');
if (!notifier.includes("'message', 'send'") || !notifier.includes('source.channel') || !notifier.includes('source.target')) throw new Error('channel-neutral notifier missing');
const delivery = await new Promise((resolve) => {
  const child = spawn(process.execPath, [path.join(root, 'scripts/loops/openclaw-loop-notify.mjs'), 'async result'], {
    cwd: root,
    env: { ...process.env, DELIVERY_CAPTURE: deliveryCapture, LOOP_NOTIFICATION_SOURCE: JSON.stringify({ channel: 'slack', target: 'channel:C123', account: 'work', reply_to: 'M456' }) },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = ''; child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('close', (code) => resolve({ code, stderr }));
});
if (delivery.code !== 0) throw new Error(`notifier delivery failed: ${delivery.stderr}`);
const deliveredArgs = JSON.parse(await readFile(deliveryCapture, 'utf8'));
for (const expected of ['message', 'send', '--channel', 'slack', '--target', 'channel:C123', '--account', 'work', '--reply-to', 'M456', 'async result']) {
  if (!deliveredArgs.includes(expected)) throw new Error(`notifier did not forward ${expected}`);
}
process.env.TEST_IM_CHANNEL = process.env.DIAGNOSTIC_TEST_CHANNEL || 'feishu';
process.env.TEST_IM_ACCOUNT = 'diagnostic-account';
const doctor = new URL('./openclaw-doctor.mjs', import.meta.url).pathname;
const doctorResult = await new Promise((resolve) => {
  const child = spawn(process.execPath, [doctor, '--root', root, '--queue', 'test-tasks', '--worker-agent', 'builder', '--openclaw-bin', mockOpenClaw, '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('close', (code) => resolve({ code, stdout, stderr }));
});
if (doctorResult.code !== 0) throw new Error(`doctor failed: ${doctorResult.stderr}`);
const doctorReport = JSON.parse(doctorResult.stdout);
if (doctorReport.status !== 'ok' || doctorReport.externalWrite !== false || !doctorReport.checks.some((check) => check.id === 'notification_dry_run' && check.ok) || !doctorReport.checks.some((check) => check.id === 'human_gate_bridge_self_test' && check.ok)) throw new Error('doctor did not complete safe notification and Human Gate self-tests');
if (JSON.parse(await readFile(deliveryCapture, 'utf8')).includes('doctor')) throw new Error('doctor notification forwarded a synthetic account');
assert.ok(!doctorReport.warnings.some((warning) => warning.id.startsWith('generated_file_outdated')), JSON.stringify(doctorReport.warnings));
{
  // Staleness checks: the printed upgrade command names the recorded
  // (non-default) programs, quoted for the shell, so following it works.
  const expectedUpgrade = `loop-engineering-openclaw-manage --root ${shellQuote(root)} --action upgrade --confirm-upgrade --systemctl-bin ${shellQuote(mockSystemctl)} --openclaw-bin ${shellQuote(mockOpenClaw)}`;
  const outdated = async () => JSON.parse((await new Promise((resolve) => {
    const child = spawn(process.execPath, [doctor, '--root', root, '--queue', 'test-tasks', '--worker-agent', 'builder', '--openclaw-bin', mockOpenClaw, '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; child.stdout.on('data', (chunk) => { stdout += chunk; }); child.on('close', () => resolve(stdout));
  }))).warnings.filter((warning) => warning.id.startsWith('generated_file_outdated'));
  // The current generated dispatcher passes the item review token; one that
  // does not is outdated (review runs could not record a verdict).
  const dispatcherFile = path.join(root, 'scripts/loops/openclaw-loop-dispatch.mjs');
  const dispatcherCurrent = await readFile(dispatcherFile, 'utf8');
  assert.ok(dispatcherCurrent.includes('LOOP_ITEM_REVIEW_TOKEN'));
  try {
    await writeFile(dispatcherFile, dispatcherCurrent.replaceAll('LOOP_ITEM_REVIEW_TOKEN', 'OLD_TOKEN_NAME'));
    const [warning] = await outdated();
    assert.equal(warning?.id, 'generated_file_outdated:scripts/loops/openclaw-loop-dispatch.mjs');
    assert.match(warning.detail, /cannot record a verdict/);
    assert.ok(warning.detail.includes(`Upgrade it with ${expectedUpgrade} (`), warning.detail);
  } finally { await writeFile(dispatcherFile, dispatcherCurrent); }
  // The current dispatcher points the worker at the current state file and
  // tells it to keep one checkpoint per deliverable batch; one that does not
  // is outdated.
  assert.ok(dispatcherCurrent.includes('LOOP_CURRENT_STATE_FILE'));
  assert.match(dispatcherCurrent, /CHECKPOINT BATCHES: Read the current state file first, not the checkpoint history/);
  assert.match(dispatcherCurrent, /keep rewriting the one checkpoint assigned to it/);
  assert.match(dispatcherCurrent, /ready_for_acceptance only when the deliverable batch is complete, verified and acceptable/);
  try {
    await writeFile(dispatcherFile, dispatcherCurrent.replaceAll('LOOP_CURRENT_STATE_FILE', 'OLD_STATE_NAME'));
    const [warning] = await outdated();
    assert.equal(warning?.id, 'generated_file_outdated:scripts/loops/openclaw-loop-dispatch.mjs');
    assert.match(warning.detail, /current state file/);
    assert.ok(warning.detail.includes(`Upgrade it with ${expectedUpgrade} (`), warning.detail);
  } finally { await writeFile(dispatcherFile, dispatcherCurrent); }
  // The agent's time limit follows the queue's timeoutMs; a dispatcher with a
  // fixed limit is outdated.
  assert.ok(dispatcherCurrent.includes('LOOP_TURN_TIMEOUT_MS'));
  try {
    await writeFile(dispatcherFile, dispatcherCurrent.replaceAll('LOOP_TURN_TIMEOUT_MS', 'OLD_TIMEOUT_NAME'));
    const [warning] = await outdated();
    assert.match(warning?.detail ?? '', /fixed at 30 minutes/);
  } finally { await writeFile(dispatcherFile, dispatcherCurrent); }
  // Only the managed AGENTS.md block counts: LOOP ITEM elsewhere in the file
  // does not make an old block current.
  const agentsFile = path.join(root, 'AGENTS.md');
  const agentsCurrent = await readFile(agentsFile, 'utf8');
  const start = agentsCurrent.indexOf('<!-- loop-engineering:openclaw:start -->');
  const end = agentsCurrent.indexOf('<!-- loop-engineering:openclaw:end -->');
  assert.ok(start !== -1 && end > start);
  try {
    const oldBlock = agentsCurrent.slice(start, end).replaceAll('LOOP ITEM', 'LOOP');
    await writeFile(agentsFile, `${agentsCurrent.slice(0, start)}${oldBlock}${agentsCurrent.slice(end)}\n## My notes\nI reply LOOP ITEM decisions myself.\n`);
    const warnings = await outdated();
    const agentsWarning = warnings.find((warning) => warning.id === 'generated_file_outdated:AGENTS.md');
    assert.ok(agentsWarning, JSON.stringify(warnings));
    assert.ok(agentsWarning.detail.includes(expectedUpgrade), agentsWarning.detail);
    // A current block with an unrelated mention outside it is not outdated.
    await writeFile(agentsFile, `${agentsCurrent}\nloop-engineering:openclaw notes\n`);
    assert.ok(!(await outdated()).some((warning) => warning.id === 'generated_file_outdated:AGENTS.md'));
  } finally { await writeFile(agentsFile, agentsCurrent); }
}
const smoke = new URL('./openclaw-smoke.mjs', import.meta.url).pathname;

// Different executable, same reported version/inventory: never probe installed A
// after discovering B, and never let smoke dispatch a worker after this failure.
async function diagnosticRun(script, executable, extraEnv = {}, extraArgs = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, '--root', root, '--queue', 'test-tasks', '--worker-agent', 'builder', '--openclaw-bin', executable, ...extraArgs, '--json'], { env: { ...process.env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
const alternate = path.join(root, 'alternate-openclaw.mjs');
await writeFile(alternate, await readFile(mockOpenClaw));
await chmod(alternate, 0o755);
const deliveryBefore = await readFile(deliveryCapture, 'utf8');
const mismatch = await diagnosticRun(doctor, alternate);
assert.equal(mismatch.code, 1);
assert.ok(JSON.parse(mismatch.stdout).failed.includes('diagnostic_runtime'));
assert.ok(!JSON.parse(mismatch.stdout).checks.some((check) => check.id === 'notification_dry_run'));
const mismatchSmoke = await diagnosticRun(smoke, alternate);
assert.equal(mismatchSmoke.code, 1);
assert.match(mismatchSmoke.stderr, /diagnostic_runtime/);
assert.equal(await readFile(deliveryCapture, 'utf8'), deliveryBefore);
assert.ok(!(await readdir(path.join(root, 'configs/loops/queues'))).some((name) => name.startsWith('smoke-')));
// PATH and symlink aliases of the same runtime remain valid.
const alias = path.join(root, 'alias-openclaw');
await symlink(mockOpenClaw, alias);
assert.equal((await diagnosticRun(doctor, alias)).code, 0);
assert.equal((await diagnosticRun(doctor, path.basename(mockOpenClaw), { PATH: root + path.delimiter + process.env.PATH })).code, 0);
// Conflicting inherited sources must never override any reported route.
const callsFile = path.join(root, 'diagnostic-calls.jsonl');
const staleEnv = {
  LOOP_HUMAN_INPUT_SOURCE: JSON.stringify({ channel: 'feishu', account: 'stale', target: 'user:stale' }),
  LOOP_NOTIFICATION_SOURCE: JSON.stringify({ channel: 'slack', account: 'stale', target: 'channel:stale' }),
  DIAGNOSTIC_CALLS: callsFile
};
async function capturedCalls() {
  return (await readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}
function assertRoutes(calls, sources) {
  const messages = calls.filter((call) => call.args[0] === 'message');
  assert.equal(messages.length, sources.length);
  messages.forEach(({ args }, index) => {
    const value = (flag) => args[args.indexOf(flag) + 1];
    assert.ok(args.includes('--dry-run'));
    assert.equal(value('--channel'), sources[index].channel);
    assert.equal(value('--account'), sources[index].account);
    assert.equal(value('--target'), sources[index].target);
  });
}
await writeFile(callsFile, '');
const multi = await diagnosticRun(doctor, mockOpenClaw, { ...staleEnv, TEST_IM_CHANNEL: '', TEST_BROKEN_INVENTORY: JSON.stringify({ chat: { telegram: ['one', 'two'], slack: { accounts: ['team'] } } }) });
assert.equal(multi.code, 0, multi.stderr);
assertRoutes(await capturedCalls(), JSON.parse(multi.stdout).notificationSources);

// A shared shell wrapper selects its profile from $0 (not realpath).
// Even when the caller supplies the B alias, all probes must use installed A.
const originalMock = await readFile(mockOpenClaw, 'utf8');
const backingMock = path.join(root, 'backing-mock.mjs');
await writeFile(backingMock, originalMock);
try {
  await writeFile(mockOpenClaw, `#!/bin/sh
export TEST_INVOKED_AS="$0"
case "$0" in *alias-openclaw) export TEST_IM_CHANNEL=telegram TEST_IM_ACCOUNT=profile-b ;; esac
exec node "$(dirname "$0")/backing-mock.mjs" "$@"
`);
  await writeFile(callsFile, '');
  const profiled = await diagnosticRun(doctor, alias, staleEnv);
  assert.equal(profiled.code, 0, profiled.stderr);
  const report = JSON.parse(profiled.stdout);
  assert.equal(report.notificationSources[0].channel, process.env.TEST_IM_CHANNEL);
  const calls = await capturedCalls();
  assert.ok(calls.some((call) => call.args[0] === 'channels'));
  assert.ok(calls.every((call) => call.invocation === mockOpenClaw));
  assertRoutes(calls, report.notificationSources);
} finally { await writeFile(mockOpenClaw, originalMock); }
// A stale/tampered generated caller must fail even if manifest CLI matches.
const notifierPath = path.join(root, 'scripts/loops/openclaw-loop-notify.mjs');
const notifierOriginal = await readFile(notifierPath, 'utf8');
try {
  await writeFile(notifierPath, notifierOriginal.replace(JSON.stringify(mockOpenClaw), JSON.stringify(alternate)));
  const drift = await diagnosticRun(doctor, mockOpenClaw);
  assert.equal(drift.code, 1);
  assert.ok(JSON.parse(drift.stdout).failed.includes('diagnostic_runtime'));
} finally { await writeFile(notifierPath, notifierOriginal); }
const brokenInventory = { TEST_BROKEN_INVENTORY: JSON.stringify({ chat: { [process.env.TEST_IM_CHANNEL]: ['diagnostic-account'], broken: { accounts: 'invalid' } } }) };
const malformed = await diagnosticRun(doctor, mockOpenClaw, brokenInventory);
assert.equal(malformed.code, 1);
assert.ok(JSON.parse(malformed.stdout).failed.includes('notification_channels'));
assert.equal((await diagnosticRun(smoke, mockOpenClaw, brokenInventory)).code, 1);

const smokeSource = await readFile(smoke, 'utf8');
if (!smokeSource.includes('Do not change user or project files, configuration, credentials, or external state.')
  || !smokeSource.includes('Writing the required Loop checkpoint and verification evidence under')
  || !smokeSource.includes('is allowed and required; do not write anywhere else.')
  || !smokeSource.includes('path.relative(args.root, smokeRuntime)')) {
  throw new Error('OpenClaw smoke permission boundary or checkpoint requirement is missing');
}
const loopBin = new URL('../bin/loop-engineering.mjs', import.meta.url).pathname;
await writeFile(callsFile, '');
const smokeResult = await new Promise((resolve) => {
  const child = spawn(process.execPath, [smoke, '--root', root, '--queue', 'test-tasks', '--worker-agent', 'builder', '--openclaw-bin', mockOpenClaw, '--loop-bin', loopBin, '--json'], { env: { ...process.env, ...staleEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('close', (code) => resolve({ code, stdout, stderr }));
});
if (smokeResult.code !== 0) throw new Error(`smoke failed: ${smokeResult.stderr}`);
const smokeReport = JSON.parse(smokeResult.stdout);
assert.equal(smokeReport.notificationSource.channel, process.env.TEST_IM_CHANNEL);
assert.equal(smokeReport.notificationSource.account, 'diagnostic-account');
assertRoutes(await capturedCalls(), [smokeReport.notificationSource, smokeReport.notificationSource]);
if (smokeReport.status !== 'ok' || smokeReport.externalWrite !== false || !smokeReport.steps.every((step) => step.ok)) throw new Error('end-to-end smoke did not pass safely');
if (JSON.parse(await readFile(deliveryCapture, 'utf8')).includes('doctor')) throw new Error('smoke notification forwarded a synthetic account');
delete process.env.TEST_IM_CHANNEL;
delete process.env.TEST_IM_ACCOUNT;
try { await readFile(path.join(root, `configs/loops/queues/${smokeReport.smokeQueue}.json`)); throw new Error('smoke config was not cleaned'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
try { await readFile(path.join(root, `runtime/loops/${smokeReport.smokeQueue}/state.json`)); throw new Error('smoke runtime was not cleaned'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
for (const generated of ['scripts/loops/openclaw-loop-dispatch.mjs', 'scripts/loops/openclaw-loop.mjs', 'scripts/loops/openclaw-loop-notify.mjs', 'scripts/loops/openclaw-loop-gate.mjs']) {
  const syntax = await run(['--help']);
  if (syntax.code !== 0) throw new Error(`installer help failed while checking ${generated}`);
  const check = await new Promise((resolve) => {
    const child = spawn(process.execPath, ['--check', path.join(root, generated)], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = ''; child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stderr }));
  });
  if (check.code !== 0) throw new Error(`generated script syntax failed: ${generated}: ${check.stderr}`);
}
const conflict = await run([...installBase, '--worker-agent', 'builder', '--confirm-install', '--json']);
if (conflict.code === 0) throw new Error('installer overwrote existing files without --force');
const manager = new URL('./openclaw-manage.mjs', import.meta.url).pathname;
async function manage(args) {
  return new Promise((resolve) => {
    // The manifest is workspace data, so non-default binaries are named explicitly.
    const child = spawn(process.execPath, [manager, '--root', root, '--systemctl-bin', mockSystemctl, '--openclaw-bin', mockOpenClaw, ...args, '--json'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = ''; child.stdout.on('data', (c) => { stdout += c; }); child.stderr.on('data', (c) => { stderr += c; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}
await writeFile(path.join(root, 'scripts/loops/openclaw-loop.mjs'), `${wrapper}\n// local edit\n`);
const modifiedPlan = await manage(['--action', 'uninstall-plan']);
if (modifiedPlan.code !== 0 || JSON.parse(modifiedPlan.stdout).status !== 'review_required') throw new Error('modified managed file was not detected');
const refusedUninstall = await manage(['--action', 'uninstall', '--confirm-uninstall']);
if (refusedUninstall.code === 0) throw new Error('uninstall removed modified managed content');
await writeFile(path.join(root, 'scripts/loops/openclaw-loop.mjs'), wrapper);
const upgradePlan = await manage(['--action', 'upgrade-plan']);
if (upgradePlan.code !== 0 || JSON.parse(upgradePlan.stdout).status !== 'ready') throw new Error(`upgrade plan failed: ${upgradePlan.stderr}`);
const upgrade = await manage(['--action', 'upgrade', '--confirm-upgrade']);
if (upgrade.code !== 0 || JSON.parse(upgrade.stdout).status !== 'upgraded') throw new Error(`upgrade failed: ${upgrade.stderr}`);
const uninstallPlan = await manage(['--action', 'uninstall-plan']);
if (uninstallPlan.code !== 0 || JSON.parse(uninstallPlan.stdout).status !== 'ready') throw new Error(`uninstall plan failed: ${uninstallPlan.stderr}`);
const uninstall = await manage(['--action', 'uninstall', '--confirm-uninstall']);
if (uninstall.code !== 0 || JSON.parse(uninstall.stdout).status !== 'uninstalled') throw new Error(`uninstall failed: ${uninstall.stderr}`);
if (!await readFile(path.join(root, 'runtime/loops/test-tasks/state.json'), 'utf8').catch(() => 'retained')) throw new Error('unexpected runtime cleanup result');
if (await readFile(path.join(root, 'scripts/loops/openclaw-loop.mjs'), 'utf8').then(() => true).catch(() => false)) throw new Error('managed wrapper survived uninstall');
if (await readFile(serviceFile, 'utf8').then(() => true).catch(() => false) || await readFile(timerFile, 'utf8').then(() => true).catch(() => false)) throw new Error('managed scheduler units survived uninstall');
const finalSystemctlCalls = await readFile(systemctlCapture, 'utf8');
if (!finalSystemctlCalls.includes('["--user","disable","--now","openclaw-loop-test-tasks-scheduler.timer"]')) throw new Error('scheduler timer was not disabled during uninstall');
const zhInstall = await run([...installBase, '--worker-agent', 'builder', '--language', 'zh', '--confirm-install', '--json']);
if (zhInstall.code !== 0 || JSON.parse(zhInstall.stdout).language !== 'zh') throw new Error(`Chinese installation failed: ${zhInstall.stderr}`);
const zhQueue = JSON.parse(await readFile(path.join(root, 'configs/loops/queues/test-tasks.json'), 'utf8'));
const zhInstructions = await readFile(path.join(root, 'AGENTS.md'), 'utf8');
if (!zhInstructions.includes('升级 Loop Engineering') || zhInstructions.includes('Treat explicit references')) throw new Error('Missing maintenance routing boundary: 升级 Loop Engineering');
const zhDispatcher = await readFile(path.join(root, 'scripts/loops/openclaw-loop-dispatch.mjs'), 'utf8');
const zhNotifier = await readFile(path.join(root, 'scripts/loops/openclaw-loop-notify.mjs'), 'utf8');
if (zhQueue.language !== 'zh' || !zhInstructions.includes('Loop Engineering 会话路由') || !zhDispatcher.includes('已经由 Loop Engineering 管理') || !zhNotifier.includes('通知器需要消息参数')) throw new Error('Chinese installation did not localize generated configuration and runtime files');
const installedWrapper = path.join(root, 'scripts/loops/openclaw-loop.mjs');
async function routeWithRelayFlag(message) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [installedWrapper, 'route', '--relay-enqueue', '--message', message,
      '--source-channel', 'feishu', '--source-target', 'owner', '--source-account', 'main',
      '--source-message-id', 'relay-source-1'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stderr }));
  });
}
const rejectedRelay = await routeWithRelayFlag('走 loop：普通任务');
if (rejectedRelay.code !== 2 || !rejectedRelay.stderr.includes('internal project relay marker')) throw new Error('internal enqueue flag accepted an unmarked task');
const projectRelay = await routeWithRelayFlag('走 loop： [project-relay:relay-project/local-1] 本地任务');
if (projectRelay.code !== 0) throw new Error(`project relay marker was rejected: ${projectRelay.stderr}`);
assert.equal((await routeWithRelayFlag('走 loop： [project-relay:relay-project/local-1] 本地任务')).code, 0);
const internalRelay = await routeWithRelayFlag('走 loop： [project-scout:abc123] 本地只读扫描');
if (internalRelay.code !== 0) throw new Error(`internal relay enqueue failed: ${internalRelay.stderr}`);
const inboxDir = path.join(root, 'runtime/loops/test-tasks/inbox');
const queuedFiles = (await readdir(inboxDir)).filter((name) => name.endsWith('.json') && !name.startsWith('fake-'));
if (queuedFiles.length !== 2) throw new Error('internal relays did not defer exactly two tasks to the scheduler');
const queuedTasks = await Promise.all(queuedFiles.map(async (file) => JSON.parse(await readFile(path.join(inboxDir, file), 'utf8'))));
if (!queuedTasks.some((task) => task.body.includes('[project-relay:relay-project/local-1]'))
  || !queuedTasks.some((task) => task.body.includes('[project-scout:abc123]'))
  || queuedTasks.some((task) => task.body.includes('只入队'))) throw new Error('internal relay corrupted task intent');
// Install lifecycle: reinstall updates the managed AGENTS.md block, uninstall
// removes the dashboard this install owns, a mid-install failure is still
// uninstallable, another workspace's dashboard is left alone, and upgrade
// keeps the Tailnet listen mode.
const dashboardService = path.join(process.env.XDG_CONFIG_HOME, 'systemd/user/loop-engineering-dashboard.service');
const exists = (file) => readFile(file).then(() => true, () => false);
const blockCount = (text) => text.split('<!-- loop-engineering:openclaw:start -->').length - 1;
const enInstall = await run([...installBase, '--worker-agent', 'builder', '--language', 'en', '--confirm-install', '--force', '--json']);
if (enInstall.code !== 0) throw new Error(`reinstall failed: ${enInstall.stderr}`);
const enInstructions = await readFile(path.join(root, 'AGENTS.md'), 'utf8');
if (blockCount(enInstructions) !== 1 || enInstructions.includes('Loop Engineering 会话路由') || !enInstructions.includes('Loop Engineering conversation routing')) throw new Error('reinstall did not replace the managed AGENTS.md block');
await writeFile(path.join(root, 'AGENTS.md'), enInstructions.replace('Loop Engineering conversation routing', 'Loop Engineering conversation routing (edited)'));
const editedReinstall = await run([...installBase, '--worker-agent', 'builder', '--language', 'zh', '--confirm-install', '--force', '--json']);
if (editedReinstall.code !== 0 || blockCount(await readFile(path.join(root, 'AGENTS.md'), 'utf8')) !== 1) throw new Error('--force reinstall did not replace an edited block');
const lifecycleUninstall = await manage(['--action', 'uninstall', '--confirm-uninstall']);
if (lifecycleUninstall.code !== 0) throw new Error(`uninstall after reinstall failed: ${lifecycleUninstall.stderr}`);
if (await exists(dashboardService) || await exists(path.join(process.env.XDG_CONFIG_HOME, 'systemd/user/openclaw-gateway.service.d/loop-engineering-dashboard.conf'))) throw new Error('uninstall left the dashboard service or gateway drop-in behind');
if (!(await readFile(systemctlCapture, 'utf8')).includes('["--user","stop","loop-engineering-dashboard.service"]')) throw new Error('uninstall did not stop the dashboard');
if (blockCount(await readFile(path.join(root, 'AGENTS.md'), 'utf8')) !== 0) throw new Error('uninstall left the managed block');

const failingSystemctl = path.join(root, 'failing-systemctl.mjs');
await writeFile(failingSystemctl, `#!/usr/bin/env node\nif (process.argv.includes('enable')) { console.error('enable refused'); process.exit(1); }\n`);
await chmod(failingSystemctl, 0o755);
const failedInstall = await run(['--root', root, '--queue', 'test-tasks', '--openclaw-bin', mockOpenClaw, '--systemctl-bin', failingSystemctl, '--worker-agent', 'builder', '--confirm-install', '--json']);
if (failedInstall.code === 0) throw new Error('installer ignored a failed timer enable');
const partialManifest = JSON.parse(await readFile(path.join(root, 'runtime/loop-engineering-openclaw-install.json'), 'utf8'));
if (partialManifest.status !== 'installing') throw new Error('a failed install left no manifest');
const partialUninstall = await manage(['--action', 'uninstall', '--confirm-uninstall']);
if (partialUninstall.code !== 0 || await exists(path.join(root, 'scripts/loops/openclaw-loop.mjs'))) throw new Error(`a partial install could not be uninstalled: ${partialUninstall.stderr}`);

const foreignService = '[Service]\nExecStart=/usr/bin/node /opt/loop/bin/loop-engineering.mjs dashboard-serve --root /srv/other --host 127.0.0.1 --port 4174\n';
await writeFile(dashboardService, foreignService);
const sharedInstall = await run([...installBase, '--worker-agent', 'builder', '--confirm-install', '--json']);
if (sharedInstall.code !== 0 || !JSON.parse(sharedInstall.stdout).dashboardAutostart?.skipped) throw new Error(`installer did not skip another workspace's dashboard: ${sharedInstall.stderr}`);
if (await readFile(dashboardService, 'utf8') !== foreignService) throw new Error('installer repointed another workspace dashboard');
if ((await manage(['--action', 'uninstall', '--confirm-uninstall'])).code !== 0 || await readFile(dashboardService, 'utf8') !== foreignService) throw new Error('uninstall touched another workspace dashboard');
await rm(dashboardService);

const mockTailscale = path.join(root, 'mock-tailscale.mjs');
await writeFile(mockTailscale, `#!/usr/bin/env node\nconsole.log('100.64.10.20');\n`);
await chmod(mockTailscale, 0o755);
const tailnetInstall = await run([...installBase, '--worker-agent', 'builder', '--dashboard-listen', 'tailscale', '--tailscale-bin', mockTailscale, '--confirm-install', '--json']);
if (tailnetInstall.code !== 0) throw new Error(`Tailnet install failed: ${tailnetInstall.stderr}`);
const tailnetUpgrade = await manage(['--action', 'upgrade', '--confirm-upgrade', '--tailscale-bin', mockTailscale]);
if (tailnetUpgrade.code !== 0 || !(await readFile(dashboardService, 'utf8')).includes('--host 100.64.10.20')) throw new Error(`upgrade did not keep the Tailnet dashboard: ${tailnetUpgrade.stderr}`);
console.log('openclaw installer self-test passed');

// Claude Code worker runtime: generated, recorded, checked by the doctor,
// kept by upgrades, and never run from the manifest alone.
const mockClaude = path.join(root, 'mock-claude.mjs');
await writeFile(mockClaude, `#!/usr/bin/env node
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
if (process.argv.includes('--version')) { console.log('2.1.test (Claude Code)'); process.exit(0); }
if (process.argv.includes('auth')) { console.log(JSON.stringify({ loggedIn: process.env.CLAUDE_BAD_AUTH !== '1' })); process.exit(0); }
let prompt = '';
for await (const chunk of process.stdin) prompt += chunk;
if (process.env.CLAUDE_CAPTURE) await writeFile(process.env.CLAUDE_CAPTURE, JSON.stringify({ args: process.argv.slice(2), prompt }));
if (process.env.LOOP_CHECKPOINTS_DIR) {
  const dir = path.resolve(process.cwd(), process.env.LOOP_CHECKPOINTS_DIR);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'cp1.json'), JSON.stringify({ task_id: process.env.LOOP_TASK_ID, loop_run_id: process.env.LOOP_RUN_ID, checkpoint_id: 'cp1', status: 'ready_for_acceptance', summary: 'Claude fixture checkpoint', verification: ['Fixture verified'], blockers: [], risks: [] }));
}
if (process.env.CLAUDE_HANDOFF === '1') {
  const checkpoint = path.resolve(process.cwd(), process.env.LOOP_CHECKPOINTS_DIR, 'cp1.json');
  const cp = JSON.parse(await readFile(checkpoint, 'utf8'));
  cp.status = 'in_progress';
  await writeFile(checkpoint, JSON.stringify(cp));
  await writeFile(process.env.LOOP_CONTEXT_HANDOFF_FILE, JSON.stringify({
    version: 1, taskId: process.env.LOOP_TASK_ID, runId: process.env.LOOP_RUN_ID,
    generation: Number(process.env.LOOP_SESSION_GENERATION || 0), attempt: Number(process.env.LOOP_ATTEMPT || 1),
    reason: 'context_budget', checkpoint, summary: 'bounded progress', completed: ['Fixture verified'], remaining: ['complete fixture'],
    evidence: [checkpoint], nextAction: 'collect', authority: 'local only', pendingActions: [], blockers: []
  }));
}
if (process.env.CLAUDE_LIMIT === '1') {
  console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + Number(process.env.CLAUDE_RESET_IN || 3600) } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, permission_denials: [], result: "You've hit your limit" }));
  process.exit(1);
}
if (process.env.CLAUDE_LOGIN === '1') {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, api_error_status: 401, permission_denials: [], result: 'Invalid API key · Please run /login' }));
  process.exit(1);
}
if (process.env.CLAUDE_OVERLOADED === '1') {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, permission_denials: [], result: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}' }));
  process.exit(1);
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, permission_denials: process.env.CLAUDE_DENY === '1' ? [{ tool_name: 'Bash' }] : [], result: 'ok' }));
`);
await chmod(mockClaude, 0o755);
// The earlier steps left a Tailnet dashboard: reinstalls need its program.
const claudeArgs = ['--worker-runtime', 'claude-code', '--claude-bin', mockClaude, '--claude-model', 'opus', '--tailscale-bin', mockTailscale];
const claudePlan = await run([...installBase, ...claudeArgs, '--json']);
assert.equal(claudePlan.code, 0, claudePlan.stderr);
assert.equal(JSON.parse(claudePlan.stdout).confirmationSummary.workerRuntime, 'claude-code');
const claudeInstall = await run([...installBase, ...claudeArgs, '--confirm-install', '--force', '--json']);
assert.equal(claudeInstall.code, 0, claudeInstall.stderr);
const claudeManifestFile = path.join(root, 'runtime/loop-engineering-openclaw-install.json');
const claudeManifest = JSON.parse(await readFile(claudeManifestFile, 'utf8'));
assert.equal(claudeManifest.workerRuntime, 'claude-code');
assert.equal(claudeManifest.claudeBin, mockClaude);
assert.equal(claudeManifest.claudeModel, 'opus');

// The doctor runs the Claude program only when the operator names it: the
// manifest is workspace data a worker can edit.
const claudeDoctorArgs = ['--claude-bin', mockClaude];
const claudeDoctor = await diagnosticRun(doctor, mockOpenClaw, {}, claudeDoctorArgs);
assert.equal(claudeDoctor.code, 0, claudeDoctor.stdout + claudeDoctor.stderr);
assert.ok(JSON.parse(claudeDoctor.stdout).checks.some((check) => check.id === 'claude_code_auth' && check.ok));
const unnamed = await diagnosticRun(doctor, mockOpenClaw);
assert.notEqual(unnamed.code, 0);
assert.match(JSON.parse(unnamed.stdout).checks.find((check) => check.id === 'claude_code_cli')?.detail ?? '', /not trusted|not claude on PATH|--claude-bin/);
assert.notEqual((await diagnosticRun(doctor, mockOpenClaw, { CLAUDE_BAD_AUTH: '1' }, claudeDoctorArgs)).code, 0, 'not logged in');
// Smoke passes the named program to its doctor too.
const unnamedSmoke = await diagnosticRun(smoke, mockOpenClaw);
assert.notEqual(unnamedSmoke.code, 0);
assert.match(unnamedSmoke.stderr, /doctor failed/);
const namedSmoke = await diagnosticRun(smoke, mockOpenClaw, {}, claudeDoctorArgs);
assert.doesNotMatch(namedSmoke.stderr, /doctor failed/, namedSmoke.stderr);

const capture = path.join(root, 'claude-capture.json');
const dispatchFile = path.join(root, 'scripts/loops/openclaw-loop-dispatch.mjs');
async function claudeDispatch(extra = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [dispatchFile], { cwd: root, env: { ...process.env, LOOP_TASK_FILE: largeTaskFile, CLAUDE_CAPTURE: capture, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.resume();
    child.stderr.resume();
    child.on('close', (code) => resolve(code));
  });
}
assert.equal(await claudeDispatch(), 0);
const captured = JSON.parse(await readFile(capture, 'utf8'));
assert.ok(captured.args.includes('opus'));
assert.ok(captured.prompt.includes('Read the full task in bounded ranges'));
assert.equal(await claudeDispatch({ CLAUDE_DENY: '1' }), 3, 'a denied permission asks a person');

// A changed model or dispatcher fails the doctor.
const beforeModelDrift = await readFile(claudeManifestFile, 'utf8');
await writeFile(claudeManifestFile, JSON.stringify({ ...JSON.parse(beforeModelDrift), claudeModel: 'different-model' }));
assert.notEqual((await diagnosticRun(doctor, mockOpenClaw, {}, claudeDoctorArgs)).code, 0);
await writeFile(claudeManifestFile, beforeModelDrift);
const beforeTamper = await readFile(dispatchFile, 'utf8');
await writeFile(dispatchFile, `${beforeTamper}//tamper\n`);
const tampered = await diagnosticRun(doctor, mockOpenClaw, {}, claudeDoctorArgs);
assert.notEqual(tampered.code, 0);
assert.match(JSON.parse(tampered.stdout).checks.find((check) => check.id === 'claude_dispatcher_integrity')?.detail ?? '', /changed after installation; check it, then regenerate it with loop-engineering-openclaw-manage/);
await writeFile(dispatchFile, beforeTamper);
// No OpenClaw-only advice for a Claude worker (it has no agent time limit).
assert.ok(!JSON.parse(claudeDoctor.stdout).warnings.some((warning) => /fixed at 30 minutes/.test(warning.detail)));
// Claude options go with the Claude runtime; a model must be a model name.
assert.match((await run([...installBase, '--worker-runtime', 'openclaw', '--claude-model', 'opus', '--json'])).stderr, /go with --worker-runtime claude-code/);
assert.match((await run([...installBase, ...claudeArgs.slice(0, 4), '--claude-model', '-p', '--json'])).stderr, /Missing value|model name/);
assert.match((await run([...installBase, ...claudeArgs.slice(0, 4), '--claude-model', 'bad model', '--json'])).stderr, /model name/);

// Upgrade keeps the Claude runtime; a recorded program off PATH needs the flag.
const unflagged = await manage(['--action', 'upgrade', '--confirm-upgrade', '--tailscale-bin', mockTailscale]);
assert.notEqual(unflagged.code, 0);
assert.match(unflagged.stderr, /claude-bin/);
assert.equal((await manage(['--action', 'upgrade', '--confirm-upgrade', '--tailscale-bin', mockTailscale, '--claude-bin', mockClaude])).code, 0);
assert.equal(JSON.parse(await readFile(claudeManifestFile, 'utf8')).workerRuntime, 'claude-code');
console.log('Claude installer/doctor/permission/upgrade self-test passed');

// Real queue runs through the Claude dispatcher.
for (const [name, prefix, expected] of [
  ['success', '', 'completed'],
  ['denied', 'CLAUDE_DENY=1 ', 'needs_human_input'],
  ['handoff', 'CLAUDE_HANDOFF=1 ', 'runtime_interrupted'],
  // An overloaded provider is a runtime interruption, not a failed task.
  ['overloaded', 'CLAUDE_OVERLOADED=1 ', 'runtime_interrupted']
]) {
  const queue = `claude-${name}`;
  await enqueueTask(root, { queue, title: 'Claude integration fixture', task: 'Perform local fixture validation' });
  const result = await runQueueOnce(root, { queue, dispatcher: `${prefix}node scripts/loops/openclaw-loop-dispatch.mjs`, retry: { maxAttempts: 2, runtimeRecoveryMaxAttempts: 2 }, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  assert.equal(result.status, expected, JSON.stringify(result.run.finalJudgement));
  assert.equal(result.run.dispatchAttempts.length, 1);
  if (name === 'handoff') {
    const resumed = await runQueueOnce(root, { queue, dispatcher: 'node scripts/loops/openclaw-loop-dispatch.mjs', checkpointPollMs: 0, progressHeartbeatMs: 0 });
    assert.equal(resumed.status, 'completed');
  }
}
console.log('Claude actual queue completion/permission/handoff/overload passed');

// A usage limit holds the queue until its reset, and the task retries then;
// an expired login asks a person.
{
  const queue = 'claude-limit';
  await enqueueTask(root, { queue, title: 'Limited', task: 'Perform local fixture validation' });
  await enqueueTask(root, { queue, title: 'Next in line', task: 'Perform local fixture validation' });
  const limited = await runQueueOnce(root, { queue, dispatcher: 'CLAUDE_LIMIT=1 node scripts/loops/openclaw-loop-dispatch.mjs', retry: { maxAttempts: 1, runtimeRecoveryMaxAttempts: 2 }, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  assert.equal(limited.status, 'runtime_blocked', JSON.stringify(limited.run.finalJudgement));
  const parked = JSON.parse(await readFile(path.join(root, `runtime/loops/${queue}/failed/${limited.run.taskId}.json`), 'utf8'));
  assert.ok(Date.parse(parked.runtimeBlockedRetryAt) > Date.now() + 50 * 60 * 1000, 'retries after the reset, not after 30 minutes');
  assert.equal(parked.runtimeInterruption?.category, 'provider_usage_limit');
  assert.equal(parked.usageLimitResetReported, true);
  const held = await runQueueOnce(root, { queue, dispatcher: 'node scripts/loops/openclaw-loop-dispatch.mjs', checkpointPollMs: 0, progressHeartbeatMs: 0 });
  assert.equal(held.status, 'provider_hold', 'the next task waits for the reset');
  const drained = await runQueueDrain(root, { queue, dispatcher: 'node scripts/loops/openclaw-loop-dispatch.mjs', maxTasks: 3, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  assert.equal(drained.stopReason, 'provider_hold', JSON.stringify(drained));
  assert.equal(drained.processed, 0);
  // A forged hold far ahead is honoured for a day at most.
  const holdFile = path.join(root, `runtime/loops/${queue}/scheduler/provider-hold.json`);
  await writeFile(holdFile, JSON.stringify({ version: 1, until: '2099-01-01T00:00:00.000Z', at: '2099-01-01T00:00:00.000Z', reason: 'provider_usage_limit', taskId: limited.run.taskId }));
  // A held queue still ticks: the heartbeat the doctor checks moves.
  const statePath = path.join(root, `runtime/loops/${queue}/scheduler/state.json`);
  await writeFile(statePath, JSON.stringify({ version: 1, queue, generatedAt: '2020-01-01T00:00:00.000Z', nextRunAt: null }));
  const heldTick = await queueSchedulerTick(root, { queue, dispatcher: 'node scripts/loops/openclaw-loop-dispatch.mjs' });
  assert.equal(heldTick.status, 'provider_hold');
  assert.ok(Date.parse(JSON.parse(await readFile(statePath, 'utf8')).generatedAt) > Date.now() - 60 * 1000, 'heartbeat moved');
  const capped = await queueStatus(root, queue);
  assert.ok(Date.parse(capped.providerHoldUntil) <= Date.now() + 24 * 60 * 60 * 1000 + 1000, capped.providerHoldUntil);
  // queue-resume ends the wait early.
  const resumed = await queueResume(root, queue);
  assert.ok(resumed.providerHoldCleared, JSON.stringify(resumed));
  assert.equal(resumed.limitedTaskRetry, 'next_tick');
  assert.equal((await queueStatus(root, queue)).providerHoldUntil ?? null, null);
  // ...and the task that hit the limit retries from the next tick.
  const brought = JSON.parse(await readFile(path.join(root, `runtime/loops/${queue}/failed/${limited.run.taskId}.json`), 'utf8'));
  assert.ok(Date.parse(brought.runtimeBlockedRetryAt) <= Date.now(), brought.runtimeBlockedRetryAt);
  // An operator's requeue starts a fresh usage-limit streak.
  await writeFile(path.join(root, `runtime/loops/${queue}/failed/${limited.run.taskId}.json`), JSON.stringify({ ...brought, usageLimitWaits: 7 }));
  // A requeue of the task that started a hold ends the hold too.
  await writeFile(holdFile, JSON.stringify({ version: 1, until: new Date(Date.now() + 3600e3).toISOString(), at: new Date().toISOString(), reason: 'provider_usage_limit', taskId: limited.run.taskId }));
  const requeueResult = await queueRequeue(root, queue, limited.run.taskId);
  assert.ok(requeueResult.providerHoldCleared, JSON.stringify(requeueResult));
  assert.equal((await queueStatus(root, queue)).providerHoldUntil ?? null, null);
  const requeuedTask = JSON.parse(await readFile(path.join(root, `runtime/loops/${queue}/inbox/${limited.run.taskId}.json`), 'utf8'));
  assert.equal(requeuedTask.usageLimitWaits, 0);
  // Only the Claude worker's structured report starts a hold: plain text from
  // another dispatcher saying "usage limit reached" does not.
  const plainDispatcher = path.join(root, 'plain-limit.mjs');
  await writeFile(plainDispatcher, "console.log('Error: usage limit reached, try again later'); process.exit(1);\n");
  await enqueueTask(root, { queue: 'plain-limit', title: 'Plain', task: 'Perform local fixture validation' });
  await runQueueOnce(root, { queue: 'plain-limit', dispatcher: `node ${shellQuote(plainDispatcher)}`, retry: { maxAttempts: 1, runtimeRecoveryMaxAttempts: 2 }, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  assert.equal((await queueStatus(root, 'plain-limit')).providerHoldUntil ?? null, null, 'no hold from plain text');
  await enqueueTask(root, { queue: 'claude-login', title: 'Login', task: 'Perform local fixture validation' });
  const login = await runQueueOnce(root, { queue: 'claude-login', dispatcher: 'CLAUDE_LOGIN=1 node scripts/loops/openclaw-loop-dispatch.mjs', retry: { maxAttempts: 1 }, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  assert.equal(login.status, 'needs_human_input', JSON.stringify(login.run.finalJudgement));
  // A weekly limit five days away: checked again after a day, without using
  // up the 6 waits, and the real reset time is kept for the notice.
  await enqueueTask(root, { queue: 'claude-week', title: 'Weekly', task: 'Perform local fixture validation' });
  const weekly = await runQueueOnce(root, { queue: 'claude-week', dispatcher: 'CLAUDE_LIMIT=1 CLAUDE_RESET_IN=432000 node scripts/loops/openclaw-loop-dispatch.mjs', retry: { maxAttempts: 1 }, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  const weeklyTask = JSON.parse(await readFile(path.join(root, `runtime/loops/claude-week/failed/${weekly.run.taskId}.json`), 'utf8'));
  assert.equal(weeklyTask.usageLimitWaits ?? 0, 0);
  assert.ok(Date.parse(weeklyTask.usageLimitReportedResetAt) > Date.now() + 4 * 24 * 3600e3, JSON.stringify(weeklyTask));
  assert.ok(Date.parse(weeklyTask.runtimeBlockedRetryAt) <= Date.now() + 24 * 3600e3 + 120e3);
  assert.equal(weeklyTask.usageLimitCappedChecks, 1);
  // After 8 such checks a reset that keeps moving away counts as a wait.
  const weeklyFile = path.join(root, `runtime/loops/claude-week/failed/${weekly.run.taskId}.json`);
  await writeFile(weeklyFile, JSON.stringify({ ...weeklyTask, usageLimitCappedChecks: 8 }));
  await queueResume(root, 'claude-week');
  await queueSchedulerTick(root, { queue: 'claude-week', dispatcher: 'CLAUDE_LIMIT=1 CLAUDE_RESET_IN=432000 node scripts/loops/openclaw-loop-dispatch.mjs', retry: { maxAttempts: 1 }, checkpointPollMs: 0, progressHeartbeatMs: 0, nowMs: Date.now() + 60e3 });
  const weeklyAgain = JSON.parse(await readFile(weeklyFile, 'utf8'));
  assert.equal(weeklyAgain.usageLimitWaits, 1, JSON.stringify(weeklyAgain));
  // A Claude program that cannot start pauses the queue: the other tasks wait.
  const missingDispatcher = path.join(root, 'missing-claude-dispatch.mjs');
  await writeFile(missingDispatcher, `import { runClaudeWorker } from ${JSON.stringify(new URL('../lib/claude-code-worker.mjs', import.meta.url).href)};\nprocess.exitCode = await runClaudeWorker({ binary: '/nonexistent/claude', prompt: 'x', cwd: process.cwd() });\n`);
  await enqueueTask(root, { queue: 'claude-missing', title: 'Missing A', task: 'Perform local fixture validation' });
  await enqueueTask(root, { queue: 'claude-missing', title: 'Missing B', task: 'Perform local fixture validation' });
  const missingDrain = await runQueueDrain(root, { queue: 'claude-missing', dispatcher: `node ${shellQuote(missingDispatcher)}`, maxTasks: 3, retry: { maxAttempts: 1 }, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  assert.equal(missingDrain.processed, 1, JSON.stringify(missingDrain));
  assert.equal(missingDrain.runs[0].status, 'needs_human_input');
  const missingStatus = await queueStatus(root, 'claude-missing');
  assert.ok(missingStatus.paused, JSON.stringify(missingStatus));
  assert.match(missingStatus.pauseReason ?? '', /Claude Code cannot start \(ENOENT\)/);
  const missingFailed = path.join(root, 'runtime/loops/claude-missing/failed');
  const stoppedMissing = JSON.parse(await readFile(path.join(missingFailed, (await readdir(missingFailed)).find((name) => name.endsWith('.json'))), 'utf8'));
  assert.equal(stoppedMissing.workerUnavailable, 'ENOENT');
  assert.equal(missingStatus.queued, 1);
}
console.log('Claude usage limit hold and login handling passed');
