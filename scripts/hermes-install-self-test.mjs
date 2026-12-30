#!/usr/bin/env node
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = await mkdtemp(path.join(tmpdir(), 'loop hermes 安装-'));
const mockHermes = path.join(root, 'mock-hermes.mjs'); const mockSystemctl = path.join(root, 'mock-systemctl.mjs'); const systemctlCapture = path.join(root, 'systemctl.jsonl'); const sendCapture = path.join(root, 'send.json');
process.env.XDG_CONFIG_HOME = path.join(root, 'xdg'); process.env.SYSTEMCTL_CAPTURE = systemctlCapture;
await writeFile(path.join(root, 'AGENTS.md'), '# Test workspace\n');
await writeFile(mockHermes, `#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
const args = process.argv.slice(2);
if (args[0] === '--version') console.log('Hermes Agent v0.20.0');
else if (args[0] === 'send' && args.includes('--help')) console.log('hermes send --to TARGET MESSAGE');
else if (args[0] === 'send') { if (process.env.HERMES_SEND_CAPTURE) await writeFile(process.env.HERMES_SEND_CAPTURE, JSON.stringify(args)); console.log('sent'); }
else if (args.includes('-z')) {
  if (process.env.HERMES_PROMPT_CAPTURE) await writeFile(process.env.HERMES_PROMPT_CAPTURE, args[args.indexOf('-z') + 1]);
  if (process.env.LOOP_CHECKPOINTS_DIR) { const dir = path.resolve(process.cwd(), process.env.LOOP_CHECKPOINTS_DIR); await mkdir(dir, { recursive: true }); await writeFile(path.join(dir, 'cp1.json'), JSON.stringify({ version: 1, task_id: process.env.LOOP_TASK_ID, checkpoint_id: 'cp1', status: 'ready_for_acceptance', summary: 'Hermes read-only smoke completed.', files_changed: [], verification: [{ command: 'mock hermes smoke', outcome: 'passed' }], blockers: [], risks: [], next_action: 'acceptance_review' })); }
  console.log('SMOKE_OK');
} else process.exitCode = 2;
`); await chmod(mockHermes, 0o755);
await writeFile(mockSystemctl, `#!/usr/bin/env node
import { appendFile } from 'node:fs/promises';
if (process.env.SYSTEMCTL_CAPTURE) await appendFile(process.env.SYSTEMCTL_CAPTURE, JSON.stringify(process.argv.slice(2)) + '\\n');
`); await chmod(mockSystemctl, 0o755);
function run(command, args, options = {}) { return new Promise((resolve) => { const child = spawn(command, args, { cwd: options.cwd || root, env: options.env || process.env, stdio: ['ignore', 'pipe', 'pipe'] }); let stdout = ''; let stderr = ''; child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; }); child.on('close', (code) => resolve({ code, stdout, stderr })); }); }
const installer = new URL('./hermes-install.mjs', import.meta.url).pathname; const doctor = new URL('./hermes-doctor.mjs', import.meta.url).pathname; const smoke = new URL('./hermes-smoke.mjs', import.meta.url).pathname; const loopBin = new URL('../bin/loop-engineering.mjs', import.meta.url).pathname;
const base = ['--root', root, '--queue', 'hermes-tasks', '--hermes-bin', mockHermes, '--systemctl-bin', mockSystemctl];
const plan = await run(process.execPath, [installer, ...base, '--json']); const planReport = JSON.parse(plan.stdout); if (plan.code !== 0 || planReport.status !== 'plan_only' || planReport.confirmationSummary?.targetPlatform !== 'Hermes' || planReport.confirmationSummary?.writesEnabled !== false || !path.isAbsolute(planReport.confirmationSummary?.platformCli || '') || !planReport.confirmationSummary?.notificationTarget.includes('Hermes') || planReport.dashboardAutostart?.gateway !== 'hermes-gateway.service') throw new Error(`Hermes install plan failed: ${plan.stderr}`);
const humanPlan = await run(process.execPath, [installer, ...base]); if (humanPlan.code !== 0 || !humanPlan.stdout.includes('Installation confirmation') || !humanPlan.stdout.includes('target platform: Hermes') || !humanPlan.stdout.includes('writes enabled: no (plan only)')) throw new Error('human-readable Hermes confirmation summary missing');
const install = await run(process.execPath, [installer, ...base, '--confirm-install', '--json']); if (install.code !== 0 || JSON.parse(install.stdout).status !== 'installed') throw new Error(`Hermes install failed: ${install.stderr}`);
const queue = JSON.parse(await readFile(path.join(root, 'configs/loops/queues/hermes-tasks.json'), 'utf8')); if (queue.dispatcher !== 'node scripts/loops/hermes-loop-dispatch.mjs' || queue.scheduler?.required !== true) throw new Error('Hermes queue wiring missing');
const instructions = await readFile(path.join(root, 'AGENTS.md'), 'utf8'); if (!instructions.includes('Use Loop Engineering to fix this issue') || !instructions.includes('Queue this only; do not run it yet') || /走 loop|只入队|只排队/.test(instructions)) throw new Error('Hermes English conversation instructions are missing or contain Chinese routing examples');
if (!instructions.includes('Upgrade Loop Engineering') || instructions.includes('Treat explicit references')) throw new Error('Missing maintenance routing boundary: Upgrade Loop Engineering');
const wrapper = await readFile(path.join(root, 'scripts/loops/hermes-loop.mjs'), 'utf8'); if (!wrapper.includes("'--source-message-id'")) throw new Error('Hermes wrapper does not complete the source with a message id'); if (!wrapper.includes('queue') || !wrapper.includes('continue') || /只入队|只排队|继续当前/.test(wrapper)) throw new Error('Hermes English wrapper routing was not fully localized');
if (!wrapper.includes('process.exitCode = tickCode;') || wrapper.includes('process.exitCode = tickCode || humanCode || terminalCode;')) throw new Error('Hermes scheduler health still depends on notification delivery');
{
  // A routed request gets an account even when the agent passes only channel
  // and target, so a question the task asks can become a gate.
  const routed = await run(process.execPath, [path.join(root, 'scripts/loops/hermes-loop.mjs'), 'route', '--message', 'Use Loop Engineering: fix the README typo. Queue this only; do not run it yet.', '--source-channel', 'telegram', '--source-target', 'telegram:12345', '--json']);
  const inbox = path.join(root, 'runtime/loops/hermes-tasks/inbox');
  const { readdir: listDir } = await import('node:fs/promises');
  const [queued] = await listDir(inbox).catch(() => []);
  if (routed.code !== 0 || !queued) throw new Error(`Hermes route did not queue: ${routed.stderr || routed.stdout}`);
  const task = JSON.parse(await readFile(path.join(inbox, queued), 'utf8'));
  if (task.source?.account !== 'hermes') throw new Error(`Hermes route did not record an account: ${JSON.stringify(task.source)}`);
  const { rm: remove } = await import('node:fs/promises'); await remove(path.join(inbox, queued));
}
const dispatcher = await readFile(path.join(root, 'scripts/loops/hermes-loop-dispatch.mjs'), 'utf8'); if (!dispatcher.includes("'-z', prompt")) throw new Error('Hermes one-shot dispatcher missing');
{
  // The one-shot worker is told the dispatch timeout so it checkpoints and finishes before the runner kills it.
  const taskFile = path.join(root, 'prompt-task.json'); const promptCapture = path.join(root, 'prompt.txt'); await writeFile(taskFile, JSON.stringify({ id: 'prompt-task', body: 'Do the work.' }));
  const dispatch = (extra) => run(process.execPath, [path.join(root, 'scripts/loops/hermes-loop-dispatch.mjs')], { env: { ...process.env, LOOP_TASK_FILE: taskFile, HERMES_PROMPT_CAPTURE: promptCapture, ...extra } });
  if ((await dispatch({ LOOP_TURN_TIMEOUT_MS: '1800000' })).code !== 0 || !/stopped after about 30 minutes: by about 24 minutes in/.test(await readFile(promptCapture, 'utf8'))) throw new Error('Hermes dispatcher does not pass the turn time budget');
  if ((await dispatch({ LOOP_TURN_TIMEOUT_MS: '' })).code !== 0 || /stopped after about/.test(await readFile(promptCapture, 'utf8'))) throw new Error('Hermes dispatcher invents a time budget without LOOP_TURN_TIMEOUT_MS');
  // The worker reads the current state instead of the checkpoint history and keeps one checkpoint per deliverable batch.
  const stateFile = path.join(root, 'prompt-task-current_state.json');
  if ((await dispatch({ LOOP_CURRENT_STATE_FILE: stateFile })).code !== 0) throw new Error('Hermes dispatcher failed with a current state file');
  const statePrompt = await readFile(promptCapture, 'utf8');
  if (!statePrompt.includes(`Current state (read this first, not the checkpoint history): ${stateFile}`) || !statePrompt.includes('CHECKPOINT BATCHES') || !statePrompt.includes('keep rewriting the one checkpoint assigned to it') || !statePrompt.includes('(max_sequence in the current state file)')) throw new Error('Hermes dispatcher does not point the worker at the current state or checkpoint batches');
  if ((await dispatch({})).code !== 0 || (await readFile(promptCapture, 'utf8')).includes('Current state (read this first')) throw new Error('Hermes dispatcher names a current state file the runner did not write');
}
const notifier = path.join(root, 'scripts/loops/hermes-loop-notify.mjs'); const notify = await run(process.execPath, [notifier, 'hello from loop'], { env: { ...process.env, HERMES_SEND_CAPTURE: sendCapture, LOOP_NOTIFICATION_SOURCE: JSON.stringify({ channel: 'telegram', target: 'telegram:12345' }) } }); if (notify.code !== 0) throw new Error(`Hermes notifier failed: ${notify.stderr}`);
const sent = JSON.parse(await readFile(sendCapture, 'utf8')); if (!sent.includes('telegram:12345') || !sent.includes('hello from loop')) throw new Error('Hermes notifier did not preserve delivery target/message');
const serviceFile = path.join(process.env.XDG_CONFIG_HOME, 'systemd/user/hermes-loop-hermes-tasks-scheduler.service'); const timerFile = path.join(process.env.XDG_CONFIG_HOME, 'systemd/user/hermes-loop-hermes-tasks-scheduler.timer'); const service = await readFile(serviceFile, 'utf8'); if (service.includes('WorkingDirectory="') || !service.includes('\\x20') || !service.includes('\\xe5\\xae\\x89\\xe8\\xa3\\x85')) throw new Error('Hermes systemd paths were not escaped'); if (service.match(/^WorkingDirectory=(.*)$/m)?.[1] !== root) throw new Error('WorkingDirectory must be the literal workspace path');
const dashboardServiceFile = path.join(process.env.XDG_CONFIG_HOME, 'systemd/user/loop-engineering-dashboard.service'); const dashboardDropIn = path.join(process.env.XDG_CONFIG_HOME, 'systemd/user/hermes-gateway.service.d/loop-engineering-dashboard.conf'); if (!(await readFile(dashboardServiceFile, 'utf8')).includes('dashboard-serve') || !(await readFile(dashboardDropIn, 'utf8')).includes('Wants=loop-engineering-dashboard.service')) throw new Error('Hermes installer did not install Dashboard gateway autostart');
const verify = await run('systemd-analyze', ['verify', serviceFile, timerFile]); if (verify.code !== 0) throw new Error(`Hermes systemd units invalid: ${verify.stderr || verify.stdout}`);
const doctorResult = await run(process.execPath, [doctor, '--root', root, '--queue', 'hermes-tasks', '--hermes-bin', mockHermes, '--json']); if (doctorResult.code !== 0 || JSON.parse(doctorResult.stdout).status !== 'ok') throw new Error(`Hermes doctor failed: ${doctorResult.stderr || doctorResult.stdout}`);
{
  // The doctor warns, without failing, when a generated script is out of date or was edited.
  if (JSON.parse(doctorResult.stdout).warnings?.length !== 0) throw new Error(`fresh Hermes install reports warnings: ${doctorResult.stdout}`);
  const dispatcherFile = path.join(root, 'scripts/loops/hermes-loop-dispatch.mjs'); const manifestFile = path.join(root, 'runtime/loop-engineering-hermes-install.json');
  const current = await readFile(dispatcherFile, 'utf8'); const manifestText = await readFile(manifestFile, 'utf8');
  const doctorWarnings = async () => { const result = await run(process.execPath, [doctor, '--root', root, '--queue', 'hermes-tasks', '--hermes-bin', mockHermes, '--json']); if (result.code !== 0 || JSON.parse(result.stdout).status !== 'ok') throw new Error(`Hermes doctor failed on a stale file: ${result.stdout}`); return JSON.parse(result.stdout).warnings; };
  const older = current.replace('Do not route or enqueue this task again.', 'Do not route this task again.');
  await writeFile(dispatcherFile, older);
  const manifest = JSON.parse(manifestText); manifest.files.find((file) => file.kind === 'dispatcher').sha256 = createHash('sha256').update(older).digest('hex'); await writeFile(manifestFile, JSON.stringify(manifest));
  const outdated = await doctorWarnings(); if (outdated.length !== 1 || outdated[0].id !== 'generated_file_outdated:scripts/loops/hermes-loop-dispatch.mjs' || !outdated[0].detail.includes('--queue hermes-tasks --language en --confirm-install --force')) throw new Error(`Hermes doctor missed an outdated dispatcher: ${JSON.stringify(outdated)}`);
  await writeFile(manifestFile, manifestText);
  const edited = await doctorWarnings(); if (edited.length !== 1 || edited[0].id !== 'generated_file_edited:scripts/loops/hermes-loop-dispatch.mjs') throw new Error(`Hermes doctor missed an edited dispatcher: ${JSON.stringify(edited)}`);
  await writeFile(dispatcherFile, current);
  if ((await doctorWarnings()).length !== 0) throw new Error('Hermes doctor still warns after the dispatcher is restored');
}
const smokeResult = await run(process.execPath, [smoke, '--root', root, '--queue', 'hermes-tasks', '--hermes-bin', mockHermes, '--loop-bin', loopBin, '--json']); if (smokeResult.code !== 0 || JSON.parse(smokeResult.stdout).status !== 'ok') throw new Error(`Hermes smoke failed: ${smokeResult.stderr || smokeResult.stdout}`);
const calls = await readFile(systemctlCapture, 'utf8'); if (!calls.includes('["--user","enable","--now","hermes-loop-hermes-tasks-scheduler.timer"]')) throw new Error('Hermes scheduler timer was not enabled');
// Reinstalling in another language replaces the managed AGENTS.md block.
const reinstall = await run(process.execPath, [installer, ...base, '--language', 'zh', '--confirm-install', '--force', '--json']);
if (reinstall.code !== 0) throw new Error(`Hermes reinstall failed: ${reinstall.stderr}`);
const hermesInstructions = await readFile(path.join(root, 'AGENTS.md'), 'utf8');
if (!hermesInstructions.includes('升级 Loop Engineering') || hermesInstructions.includes('Treat explicit references')) throw new Error('Missing maintenance routing boundary: 升级 Loop Engineering');
if (hermesInstructions.split('<!-- loop-engineering:hermes:start -->').length !== 2 || !hermesInstructions.includes('Loop Engineering 会话路由（Hermes）') || hermesInstructions.includes('conversation routing (Hermes)')) throw new Error('Hermes reinstall did not replace the managed AGENTS.md block');
const hermesManifest = JSON.parse(await readFile(path.join(root, 'runtime/loop-engineering-hermes-install.json'), 'utf8'));
if ((hermesManifest.status !== 'installed' || hermesManifest.managedInstructions?.content !== hermesInstructions.slice(hermesInstructions.indexOf('\n<!-- loop-engineering:hermes:start -->')))) throw new Error('Hermes manifest does not record the managed block');
{
  // Uninstall: plan first, refuse drifted content, remove only what the
  // manifest records, keep queue runtime, and leave a Dashboard it no longer owns.
  const manager = new URL('./hermes-manage.mjs', import.meta.url).pathname;
  // The manifest is workspace data, so a non-default systemctl is named explicitly.
  const manage = (extra) => run(process.execPath, [manager, '--root', root, '--systemctl-bin', mockSystemctl, ...extra, '--json']);
  const present = (file) => readFile(file, 'utf8').then(() => true).catch(() => false);
  const manifestFile = path.join(root, 'runtime/loop-engineering-hermes-install.json');
  const wrapperFile = path.join(root, 'scripts/loops/hermes-loop.mjs');
  const managed = ['scripts/loops/hermes-loop.mjs', 'scripts/loops/hermes-loop-dispatch.mjs', 'scripts/loops/hermes-loop-notify.mjs', 'configs/loops/queues/hermes-tasks.json'].map((file) => path.join(root, file));
  const evidence = path.join(root, 'runtime/loops/hermes-tasks/evidence-keep.json'); await writeFile(evidence, '{"keep":true}\n');
  if (JSON.parse(await readFile(manifestFile, 'utf8')).systemctlBin !== mockSystemctl) throw new Error('Hermes manifest does not record the systemctl binary used for install');

  if ((await manage(['--action', 'uninstall'])).code === 0) throw new Error('Hermes uninstall ran without --confirm-uninstall');
  const plan = await manage(['--action', 'uninstall-plan']); const planReport = JSON.parse(plan.stdout);
  if (plan.code !== 0 || planReport.status !== 'ready' || planReport.readOnly !== true || !planReport.retained.includes('runtime/loops/hermes-tasks')) throw new Error(`Hermes uninstall plan failed: ${plan.stderr || plan.stdout}`);
  for (const file of [...managed, serviceFile, timerFile, manifestFile]) if (!await present(file)) throw new Error(`Hermes uninstall plan removed ${file}`);

  const wrapperText = await readFile(wrapperFile, 'utf8'); await writeFile(wrapperFile, `${wrapperText}// local edit\n`);
  const drifted = JSON.parse((await manage(['--action', 'uninstall-plan'])).stdout);
  if (drifted.status !== 'review_required' || !drifted.modified.includes('scripts/loops/hermes-loop.mjs')) throw new Error(`Hermes uninstall plan missed an edited wrapper: ${JSON.stringify(drifted.modified)}`);
  if ((await manage(['--action', 'uninstall', '--confirm-uninstall'])).code === 0 || !await present(timerFile) || !await present(manifestFile)) throw new Error('Hermes uninstall removed an installation with edited managed content');
  await writeFile(wrapperFile, wrapperText);

  const callsBefore = (await readFile(systemctlCapture, 'utf8')).length;
  const dashboardInstalled = JSON.parse(await readFile(manifestFile, 'utf8')).dashboard?.installed === true;
  const removed = await manage(['--action', 'uninstall', '--confirm-uninstall']);
  if (removed.code !== 0 || JSON.parse(removed.stdout).status !== 'uninstalled') throw new Error(`Hermes uninstall failed: ${removed.stderr || removed.stdout}`);
  for (const file of [...managed, serviceFile, timerFile, manifestFile]) if (await present(file)) throw new Error(`Hermes uninstall left ${file}`);
  if (!await present(evidence)) throw new Error('Hermes uninstall removed queue runtime evidence');
  const afterAgents = await readFile(path.join(root, 'AGENTS.md'), 'utf8'); if (afterAgents.includes('loop-engineering:hermes') || !afterAgents.includes('# Test workspace')) throw new Error('Hermes uninstall did not remove only the managed AGENTS.md block');
  const uninstallCalls = (await readFile(systemctlCapture, 'utf8')).slice(callsBefore);
  if (!uninstallCalls.includes('["--user","disable","--now","hermes-loop-hermes-tasks-scheduler.timer"]') || !uninstallCalls.includes('["--user","daemon-reload"]')) throw new Error(`Hermes uninstall did not disable the scheduler timer: ${uninstallCalls}`);
  if (!dashboardInstalled) throw new Error('Hermes manifest does not record the Dashboard it installed');
  if (await present(dashboardServiceFile) || await present(dashboardDropIn) || !uninstallCalls.includes('["--user","stop","loop-engineering-dashboard.service"]')) throw new Error('Hermes uninstall left its Dashboard service or gateway drop-in behind');
  if ((await manage(['--action', 'uninstall-plan'])).code === 0) throw new Error('Hermes uninstall plan accepted a workspace without a manifest');

  // A Dashboard that changed after install belongs to someone else and stays.
  const again = await run(process.execPath, [installer, ...base, '--confirm-install', '--force', '--json']); if (again.code !== 0) throw new Error(`Hermes reinstall after uninstall failed: ${again.stderr}`);
  const foreignService = `${await readFile(dashboardServiceFile, 'utf8')}# owned by another workspace\n`; await writeFile(dashboardServiceFile, foreignService);
  const keepDashboard = await manage(['--action', 'uninstall', '--confirm-uninstall']);
  if (keepDashboard.code !== 0 || JSON.parse(keepDashboard.stdout).dashboardRemoved !== false || await readFile(dashboardServiceFile, 'utf8') !== foreignService || await present(timerFile)) throw new Error(`Hermes uninstall touched a Dashboard it no longer owns: ${keepDashboard.stderr || keepDashboard.stdout}`);
}
console.log('hermes installer self-test passed');
