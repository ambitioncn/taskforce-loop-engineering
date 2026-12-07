#!/usr/bin/env node
// Hermes wrapper lock retries and CLI numeric flag bounds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { wrapperSource } from './hermes-sources.mjs';

const cli = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));

async function wrapperWith(mode) {
  const root = await mkdtemp(path.join(tmpdir(), 'hermes-wrapper-'));
  const calls = path.join(root, 'calls.log');
  const mock = path.join(root, 'mock-cli.mjs');
  await writeFile(mock, `import { appendFile, readFile } from 'node:fs/promises';
const args = process.argv.slice(2);
await appendFile(${JSON.stringify(calls)}, args[0] + '\\n');
if (args[0] === 'run-queue') {
  const runs = (await readFile(${JSON.stringify(calls)}, 'utf8')).split('\\n').filter((line) => line === 'run-queue').length;
  if (${JSON.stringify(mode)} === 'preflight') { console.log(JSON.stringify({ processed: true, status: 'blocked_preflight', exitCode: 2 })); process.exit(2); }
  if (runs === 1) { console.log(JSON.stringify({ processed: false, status: 'locked', exitCode: 2 })); process.exit(2); }
  console.log(JSON.stringify({ processed: true, status: 'completed', exitCode: 0 }));
}
`);
  const wrapper = path.join(root, 'wrapper.mjs');
  await writeFile(wrapper, wrapperSource({ queue: 'agent-tasks', loopBin: mock, language: 'en' }));
  return { root, calls, wrapper };
}
function runWrapper(wrapper, cwd, limitMs) {
  return new Promise((resolve) => {
    // route launches this in the background; the lock retry lives here.
    const child = spawn(process.execPath, [wrapper, 'run-background'], { cwd, stdio: 'ignore' });
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ code: null, killed: true }); }, limitMs);
    child.on('close', (code) => { clearTimeout(timer); resolve({ code, killed: false }); });
  });
}
const runQueueCalls = async (calls) => (await readFile(calls, 'utf8')).split('\n').filter((line) => line === 'run-queue').length;

test('the Hermes wrapper does not retry a preflight failure that also exits 2', async () => {
  const { root, calls, wrapper } = await wrapperWith('preflight');
  const result = await runWrapper(wrapper, root, 4000);
  assert.equal(result.killed, false, 'the wrapper returned instead of retrying for five minutes');
  assert.equal(await runQueueCalls(calls), 1);
});

test('the Hermes wrapper still waits for a queue that is only locked', async () => {
  const { root, calls, wrapper } = await wrapperWith('locked-then-run');
  const result = await runWrapper(wrapper, root, 8000);
  assert.equal(result.killed, false);
  assert.equal(await runQueueCalls(calls), 2, 'one locked attempt, then one run');
});

function cliRun(root, extra) {
  return spawnSync(process.execPath, [cli, 'run-queue', '--root', root, '--queue', 'q', '--dispatcher', 'true', ...extra], { encoding: 'utf8' });
}

test('numeric run flags reject zero and negative values instead of disabling safeguards', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cli-flags-'));
  spawnSync(process.execPath, [cli, 'enqueue', '--root', root, '--queue', 'q', '--title', 't', '--task', 'do the thing'], { encoding: 'utf8' });
  for (const flag of [['--max-attempts', '0'], ['--lease-ms', '-100000'], ['--timeout-ms', '0'], ['--stale-active-ms', '0'], ['--retry-delay-ms', '-1']]) {
    const result = cliRun(root, flag);
    assert.notEqual(result.status, 0, flag.join(' '));
    assert.match(result.stderr + result.stdout, new RegExp(`${flag[0]} must be`), flag.join(' '));
  }
  assert.deepEqual(await readdir(path.join(root, 'runtime/loops/q/failed')).catch(() => []), [], 'no task was failed by a rejected flag');
  assert.equal((await readdir(path.join(root, 'runtime/loops/q/inbox'))).length, 1, 'the task is still queued');
  const ok = cliRun(root, ['--max-attempts', '1', '--retry-delay-ms', '0', '--json']);
  assert.equal(JSON.parse(ok.stdout).processed, true, ok.stderr);
});

test('port accepts 0 (any free port) and rejects values outside 0-65535', () => {
  const bad = spawnSync(process.execPath, [cli, 'dashboard-serve', '--port', '70000'], { encoding: 'utf8' });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr + bad.stdout, /--port must be between 0 and 65535/);
});

test('Hermes route returns at once and starts a worker only when it queued something', async () => {
  for (const queues of [true, false]) {
    const root = await mkdtemp(path.join(tmpdir(), 'hermes-route-'));
    const mock = path.join(root, 'mock-cli.mjs');
    await writeFile(mock, `import { mkdirSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'route-message' && ${queues}) { mkdirSync('runtime/loops/agent-tasks/inbox', { recursive: true }); writeFileSync('runtime/loops/agent-tasks/inbox/t.json', '{}'); }
if (args[0] === 'run-queue') setTimeout(() => {}, 60000);
`);
    const wrapper = path.join(root, 'wrapper.mjs');
    await writeFile(wrapper, wrapperSource({ queue: 'agent-tasks', loopBin: mock, language: 'en' }));
    const started = Date.now();
    const out = spawnSync(process.execPath, [wrapper, 'route', '--message', 'Use Loop Engineering to fix this issue', '--source-channel', 'telegram', '--source-target', 'telegram:1'], { cwd: root, encoding: 'utf8', timeout: 20000 });
    assert.ok(Date.now() - started < 15000, 'route does not wait for the run');
    assert.equal(/worker_started/.test(out.stdout), queues, out.stdout);
    const pid = out.stdout.match(/"pid":(\d+)/)?.[1];
    if (pid) try { process.kill(-Number(pid), 'SIGKILL'); } catch { try { process.kill(Number(pid), 'SIGKILL'); } catch {} }
  }
});
