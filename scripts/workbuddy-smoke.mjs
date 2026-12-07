#!/usr/bin/env node
// End-to-end smoke of a WorkBuddy integration: doctor, then one read-only
// task routed into a temporary copy of the queue and run by the real
// CodeBuddy worker. It makes one real model call; the temporary queue and its
// runtime are removed afterwards unless --keep-artifacts.
import { fileURLToPath } from 'node:url';
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { installedQueue, integrationManifests } from './install-shared.mjs';

function parseArgs(argv) {
  // By default this package's own CLI, run with node: a bare
  // "loop-engineering" is a .cmd shim on Windows (not spawnable without a
  // shell) and is not on PATH after an npx install.
  const out = { root: process.cwd(), queue: null, loopBin: null, codebuddyBin: null, json: false, keepArtifacts: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = () => { const next = argv[++i]; if (next === undefined || next.startsWith('--')) throw new Error(`Missing value for ${arg}`); return next; };
    if (arg === '--root') out.root = path.resolve(value());
    else if (arg === '--queue') out.queue = value();
    else if (arg === '--loop-bin') out.loopBin = value();
    else if (arg === '--codebuddy-bin') out.codebuddyBin = value();
    else if (arg === '--keep-artifacts') out.keepArtifacts = true;
    else if (arg === '--json') out.json = true;
    else if (arg === '--help' || arg === '-h') out.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return out;
}
function run(command, args, options = {}) { return new Promise((resolve) => { const child = spawn(command, args, { cwd: options.cwd, env: options.env || process.env, stdio: ['ignore', 'pipe', 'pipe'] }); let stdout = ''; let stderr = ''; child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; }); child.on('error', (error) => resolve({ code: 127, stdout, stderr: `${stderr}${error.message}` })); child.on('close', (code, signal) => resolve({ code: code ?? (signal ? 128 : 1), stdout, stderr })); }); }
async function exists(file) { try { await access(file); return true; } catch { return false; } }
function safeId(value) { if (!/^[a-zA-Z0-9._-]+$/.test(value)) throw new Error('queue contains unsupported characters.'); return value; }

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) { console.log('Usage: loop-engineering-workbuddy-smoke [--root workspace] [--queue <installed queue>] [--loop-bin loop-engineering] [--codebuddy-bin <path>] [--keep-artifacts] [--json]'); return; }
  const manifest = await readFile(path.join(args.root, integrationManifests.workbuddy), 'utf8').then(JSON.parse).catch(() => null);
  args.queue = installedQueue(args.queue, manifest);
  safeId(args.queue);
  const runToken = `${Date.now()}-${process.pid}`; const smokeQueue = `smoke-${args.queue}-${runToken}`;
  const baseConfig = path.join(args.root, `configs/loops/queues/${args.queue}.json`); const smokeConfig = path.join(args.root, `configs/loops/queues/${smokeQueue}.json`); const smokeRuntime = path.join(args.root, 'runtime', 'loops', smokeQueue);
  const doctorScript = fileURLToPath(new URL('./workbuddy-doctor.mjs', import.meta.url));
  const loop = args.loopBin ? [args.loopBin] : [process.execPath, fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url))];
  const runLoop = (loopArgs, options) => run(loop[0], [...loop.slice(1), ...loopArgs], options);
  const steps = []; let taskId = null;
  try {
    const doctor = await run(process.execPath, [doctorScript, '--root', args.root, '--queue', args.queue, ...(args.codebuddyBin ? ['--codebuddy-bin', args.codebuddyBin] : []), '--json'], { cwd: args.root }); steps.push({ id: 'doctor', ok: doctor.code === 0 }); if (doctor.code !== 0) throw new Error(`doctor failed: ${doctor.stderr || doctor.stdout}`);
    const config = JSON.parse(await readFile(baseConfig, 'utf8')); config.queue = smokeQueue; config.description = 'Temporary read-only WorkBuddy integration smoke queue.'; config.retry = { ...(config.retry || {}), maxAttempts: 1 }; config.timeoutMs = Math.min(Number(config.timeoutMs) || 600000, 600000);
    await mkdir(path.dirname(smokeConfig), { recursive: true }); await writeFile(smokeConfig, `${JSON.stringify(config, null, 2)}\n`);
    const message = '走 loop：Perform a read-only WorkBuddy integration smoke. Do not change files or external state. Report SMOKE_OK with verification evidence.';
    const route = await runLoop(['route-message', '--root', args.root, '--queue', smokeQueue, '--message', message, '--route', '--confirm-execute', '--source-channel', 'workbuddy', '--source-target', 'workbuddy:smoke', '--source-message-id', `smoke-${runToken}`, '--json'], { cwd: args.root }); steps.push({ id: 'route', ok: route.code === 0 }); if (route.code !== 0) throw new Error(`route failed: ${route.stderr || route.stdout}`);
    taskId = JSON.parse(route.stdout).task?.id || null;
    const execute = await runLoop(['run-queue', '--root', args.root, '--config', path.relative(args.root, smokeConfig), '--json'], { cwd: args.root });
    let result = null; try { result = JSON.parse(execute.stdout); } catch {}
    const attempt = result?.run?.dispatchAttempts?.at(-1)?.result ?? null;
    const workerOk = attempt?.exitCode === 0;
    steps.push({ id: 'worker_execution', ok: workerOk, detail: workerOk ? 'CodeBuddy worker returned a successful result' : String(attempt?.stderr || execute.stderr || execute.stdout).trim().slice(-600) });
    if (!workerOk) throw new Error(`worker execution failed: ${steps.at(-1).detail}`);
    const taskDir = taskId ? path.join(smokeRuntime, 'tasks', taskId) : '';
    for (const artifact of ['task_contract.json', 'dev_plan.json', 'acceptance_plan.json', 'final_judgement.json']) { const ok = Boolean(taskDir) && await exists(path.join(taskDir, artifact)); steps.push({ id: `artifact:${artifact}`, ok }); if (!ok) throw new Error(`missing smoke artifact: ${artifact}`); }
    const report = { version: 1, platform: 'workbuddy', status: 'ok', readOnlyTask: true, externalWrite: false, queue: args.queue, smokeQueue, taskId, runStatus: result?.status ?? null, steps, keptArtifacts: args.keepArtifacts };
    console.log(args.json ? JSON.stringify(report, null, 2) : `WorkBuddy Loop smoke: ok\ntask: ${taskId}\nrun status: ${report.runStatus}\nexternal write: no\nartifacts: ${args.keepArtifacts ? smokeRuntime : 'cleaned'}`);
  } finally { if (!args.keepArtifacts && smokeQueue.startsWith(`smoke-${args.queue}-`)) { await rm(smokeConfig, { force: true }); await rm(smokeRuntime, { recursive: true, force: true }); } }
}
main().catch((error) => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
