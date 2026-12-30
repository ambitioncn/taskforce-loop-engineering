// A runner that is killed outright (SIGKILL, out of memory) cannot stop the
// worker it started: the worker has its own process group and keeps going. The
// runner therefore writes down which process it started, and whoever takes
// over the task stops that process before starting another.
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { currentBootId, currentPidNamespace, ownerLiveness, processStartTime } from './lock-owner.mjs';
import { isWindows, killProcessTree, processTreeAlive } from './process-tree.mjs';

const isLinux = process.platform === 'linux';

// Tells a process from a later one that got the same pid. Null when unknown
// (Windows): such a process is never stopped by its record.
function startTime(pid) {
  if (isLinux) return processStartTime(pid);
  if (isWindows) return null;
  const result = spawnSync('ps', ['-o', 'lstart=', '-p', String(pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' } });
  return result.status === 0 && result.stdout.trim() ? result.stdout.trim() : null;
}

// Written at once: every moment without a record is one in which the worker
// would be lost.
export function recordWorker(file, pid, runId) {
  writeFileSync(file, `${JSON.stringify({
    version: 1, run_id: runId, pid, host: hostname(), boot_id: currentBootId(), pid_ns: currentPidNamespace(), start_time: startTime(pid)
  })}\n`);
}

// Linux: the processes of a group that still run. Zombies do not: without an
// init that reaps them (some containers) they would look alive forever.
function groupMembers(pgid) {
  const members = [];
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8');
      const [state, , group] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      if (Number(group) === pgid && state !== 'Z' && state !== 'X') members.push(Number(name));
    } catch { /* it ended meanwhile */ }
  }
  return members;
}

const running = (pid) => isLinux ? groupMembers(pid).length > 0 : processTreeAlive(pid);

function belongsToRun(pid, runId) {
  try { return readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0').includes(`LOOP_RUN_ID=${runId}`); } catch { return false; }
}

// Whether the process group of the record is certainly the recorded worker's.
function isRecordedWorker(record) {
  if (typeof record.start_time !== 'string') return false;
  const owner = ownerLiveness(record);
  if (owner === 'alive') return startTime(record.pid) === record.start_time;
  // The shell may have ended before what it started.
  if (owner !== 'dead' || !isLinux || record.boot_id !== currentBootId()) return false;
  return groupMembers(record.pid).some((pid) => belongsToRun(pid, record.run_id));
}

async function endsWithin(pid, ms) {
  for (const end = Date.now() + ms; running(pid);) {
    if (Date.now() >= end) return false;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return true;
}

// Stops the worker a previous runner left behind, with everything in its
// process group. Returns 'none' when there is nothing to stop (or nothing that
// can be told apart from an unrelated process), 'stopped', or 'running' when
// it could not be stopped.
export async function stopRecordedWorker(file, { graceMs = 3000 } = {}) {
  let record;
  try { record = JSON.parse(await readFile(file, 'utf8')); } catch { return 'none'; }
  // Not ours to judge: a runner on that host or in that container may.
  if (ownerLiveness(record) === 'foreign') return 'none';
  if (!record || !Number.isSafeInteger(record.pid) || record.pid <= 1 || !isRecordedWorker(record) || !running(record.pid)) {
    await rm(file, { force: true });
    return 'none';
  }
  // A worker that runs the queue itself must not stop itself.
  if (isLinux && groupMembers(record.pid).includes(process.pid)) return 'running';
  for (const signal of ['SIGTERM', 'SIGKILL']) {
    killProcessTree(record.pid, signal);
    if (await endsWithin(record.pid, graceMs)) {
      await rm(file, { force: true });
      return 'stopped';
    }
  }
  return 'running';
}
