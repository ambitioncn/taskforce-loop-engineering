// A runner that is killed outright leaves its worker running. The next runner
// must stop that worker, and nothing else, before it runs the task again.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enqueueTask, queueCancel, runQueueOnce, taskRuntimeDirFor } from '../lib/core.mjs';
import { recordWorker, stopRecordedWorker } from '../lib/worker-record.mjs';

const posix = { skip: process.platform === 'win32' ? 'a worker cannot be told apart on Windows' : false };
const linux = { skip: process.platform === 'linux' ? false : 'needs /proc' };
const cli = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
const roots = [];
const started = new Set();
after(async () => {
  for (const pid of started) try { process.kill(-pid, 'SIGKILL'); } catch { /* ended */ }
  await Promise.all(roots.map((root) => rm(root, { recursive: true, force: true })));
});
async function temp() {
  const root = await mkdtemp(path.join(tmpdir(), 'worker-record-'));
  roots.push(root);
  return root;
}
const alive = (pid) => {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/\) Z /.test(readFileSync(`/proc/${pid}/stat`, 'utf8')); } catch { return process.platform !== 'linux'; }
};
async function until(check, label) {
  for (const end = Date.now() + 15_000; !check();) {
    assert.ok(Date.now() < end, `timed out: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
const group = (code, env = {}) => {
  const child = spawn('/bin/sh', ['-c', code], { detached: true, stdio: 'ignore', env: { ...process.env, ...env } });
  started.add(child.pid);
  return child;
};

for (const [name, ignoring] of [['a worker and what it started', false], ['a worker that ignores SIGTERM', true]]) {
  test(`after the runner is killed, the next one stops ${name} and runs the task once`, posix, async () => {
    const root = await temp();
    await writeFile(path.join(root, 'worker.mjs'), `
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
if (!existsSync('first')) {
  ${ignoring ? "process.on('SIGTERM', () => {});" : ''}
  const child = spawn('sleep', ['60'], { stdio: 'ignore' });
  writeFileSync('first', process.pid + ' ' + child.pid);
  await new Promise((resolve) => setTimeout(resolve, 60_000));
}
appendFileSync('finished', process.pid + '\\n');
const schema = JSON.parse(readFileSync(process.env.LOOP_DEV_PLAN_FILE, 'utf8')).checkpoint_schema;
writeFileSync(path.join(process.env.LOOP_CHECKPOINTS_DIR, schema.checkpoint_id + '.json'), JSON.stringify({
  ...schema, created_at: new Date().toISOString(), status: 'ready_for_acceptance', summary: 'Described it.', files_changed: ['finished'],
  verification: ['npm test passed'], blockers: [], deferred_gates: [], risks: [], next_action: 'complete'
}));`);
    await enqueueTask(root, { queue: 'q', title: 'Describe it', task: 'Describe it.' });
    const runner = spawn(process.execPath, [cli, 'run-queue', '--root', root, '--queue', 'q', '--dispatcher', 'node worker.mjs'], { cwd: root, stdio: 'ignore' });
    const first = path.join(root, 'first');
    await until(() => existsSync(first) && readFileSync(first, 'utf8').includes(' '), 'the first worker');
    const pids = readFileSync(first, 'utf8').split(' ').map(Number);
    const exited = new Promise((resolve) => runner.once('exit', resolve));
    runner.kill('SIGKILL');
    await exited;
    assert.deepEqual(pids.map(alive), [true, true]);
    const { status, run } = await runQueueOnce(root, { queue: 'q', dispatcher: 'node worker.mjs', checkpointPollMs: 0 });
    assert.equal(status, 'completed');
    assert.deepEqual(pids.map(alive), [false, false]);
    assert.equal((await readFile(path.join(root, 'finished'), 'utf8')).trim().split('\n').length, 1);
    // Neither the stopped worker nor one that ended normally leaves a record.
    assert.deepEqual(readdirSync(path.join(taskRuntimeDirFor(root, 'q', run.taskId), 'workers')), []);
    assert.deepEqual(readdirSync(path.join(root, 'runtime/loops/q/active')), []);
  });
}

for (const killed of [true, false]) {
  test(`canceling a task stops its worker, runner ${killed ? 'killed' : 'alive'}`, posix, async () => {
    const root = await temp();
    const { task } = await enqueueTask(root, { queue: 'q', title: 'Describe it', task: 'Describe it.' });
    const runner = spawn(process.execPath, [cli, 'run-queue', '--root', root, '--queue', 'q', '--dispatcher', 'echo $$ > pid; sleep 60; true'], { cwd: root, stdio: 'ignore' });
    const file = path.join(root, 'pid');
    await until(() => existsSync(file) && readFileSync(file, 'utf8').endsWith('\n'), 'the worker');
    const pid = Number(readFileSync(file, 'utf8'));
    const exited = new Promise((resolve) => runner.once('exit', resolve));
    if (killed) { runner.kill('SIGKILL'); await exited; }
    assert.equal(alive(pid), true);
    const result = await queueCancel(root, 'q', task.id, { includeActive: true });
    // A live runner is asked to stop its worker and does so itself.
    assert.equal(result.leftoverWorker, killed ? 'stopped' : undefined);
    await until(() => !alive(pid), 'the worker to stop');
    await exited;
    assert.deepEqual(readdirSync(path.join(taskRuntimeDirFor(root, 'q', task.id), 'workers')), []);
    assert.deepEqual(readdirSync(path.join(root, 'runtime/loops/q/canceled')), [`${task.id}.json`]);
  });
}

test('a run removes only the record of its own worker', posix, async () => {
  const root = await temp();
  // Stands in for a successor: it writes its record while this worker runs.
  await writeFile(path.join(root, 'worker.mjs'), `
import { readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const records = path.join(path.dirname(process.env.LOOP_CHECKPOINTS_DIR), 'workers');
writeFileSync('seen', String(readdirSync(records).length));
writeFileSync(path.join(records, 'successor.json'), '{}');`);
  const { task } = await enqueueTask(root, { queue: 'q', title: 'Describe it', task: 'Describe it.' });
  await runQueueOnce(root, { queue: 'q', dispatcher: 'node worker.mjs', checkpointPollMs: 0 });
  assert.equal(await readFile(path.join(root, 'seen'), 'utf8'), '1');
  assert.deepEqual(readdirSync(path.join(taskRuntimeDirFor(root, 'q', task.id), 'workers')), ['successor.json']);
});

test('only the recorded process is stopped, never another one with its pid', posix, async () => {
  const file = path.join(await temp(), 'worker_process.json');
  const child = group('sleep 60');
  recordWorker(file, child.pid, 'run-1');
  const record = JSON.parse(await readFile(file, 'utf8'));
  for (const [name, change] of Object.entries({
    'another start time': { start_time: '1' }, 'no start time': { start_time: null }, 'another host': { host: 'elsewhere' },
    'every process': { pid: -1 }, 'init': { pid: 1 }, 'own group': { pid: 0 }, 'text': { pid: `${child.pid}` }
  })) {
    await writeFile(file, JSON.stringify({ ...record, ...change }));
    assert.equal(await stopRecordedWorker(file, { graceMs: 200 }), 'none', name);
    assert.equal(alive(child.pid), true, name);
  }
  for (const text of ['', '{"pid":', 'null', '[]']) {
    await writeFile(file, text);
    assert.equal(await stopRecordedWorker(file), 'none');
  }
  assert.equal(await stopRecordedWorker(`${file}.missing`), 'none');
  await writeFile(file, JSON.stringify(record));
  assert.equal(await stopRecordedWorker(file), 'stopped');
  assert.equal(alive(child.pid), false);
  assert.equal(existsSync(file), false);
});

test('what a worker started is stopped after its shell has ended, if it belongs to the run', linux, async () => {
  for (const [runId, expected] of [['run-1', 'stopped'], ['run-2', 'none']]) {
    const file = path.join(await temp(), 'worker_process.json');
    const child = group('sleep 60 & sleep 0.5', { LOOP_RUN_ID: 'run-1' });
    recordWorker(file, child.pid, runId);
    await new Promise((resolve) => child.once('exit', resolve));
    assert.equal(await stopRecordedWorker(file), expected);
  }
});
