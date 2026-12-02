import { readFileSync, readlinkSync } from 'node:fs';
import { hostname } from 'node:os';

// Who holds a lock, in one shape shared by every lock in this package.
//
// A pid alone does not identify a process: after the holder dies the kernel
// may hand the same pid to an unrelated process (or, after a reboot, to any
// process at all), and a lock judged only by "is this pid alive" would then
// never be reclaimed. So a holder records, besides its pid and host:
//   - boot_id:    the kernel boot it ran in (Linux /proc/sys/kernel/random/boot_id)
//   - start_time: its own start time in clock ticks since boot (/proc/<pid>/stat
//                 field 22), which a reused pid will not share
//   - pid_ns:     its PID namespace (/proc/self/ns/pid). Two containers (or a
//                 container and the host) can share a kernel, a hostname and
//                 a workspace volume while numbering processes separately; a
//                 pid recorded in another namespace says nothing about the
//                 process with that number here.
// A holder on another host or in another PID namespace cannot be probed at
// all; callers fall back to a heartbeat (the lock's mtime or a renewed
// expiry) for those.
//
// Locks written by earlier versions carry only a pid (and maybe a host); they
// are judged by the pid probe alone, as before.

let cachedBootId;
export function currentBootId() {
  if (cachedBootId === undefined) {
    try { cachedBootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null; }
    catch { cachedBootId = null; }
  }
  return cachedBootId;
}

// Start time of a process in clock ticks since boot, as a string, or null
// when it cannot be read (not Linux, process gone, /proc hidden).
export function processStartTime(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  let stat;
  try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { return null; }
  // The command name (field 2) is in parentheses and may contain spaces or
  // parentheses itself; the remaining fields start after the last ")".
  const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
  const value = fields[19];
  return /^\d+$/.test(value ?? '') ? value : null;
}

let cachedPidNamespace;
export function currentPidNamespace() {
  if (cachedPidNamespace === undefined) {
    try { cachedPidNamespace = readlinkSync('/proc/self/ns/pid') || null; }
    catch { cachedPidNamespace = null; }
  }
  return cachedPidNamespace;
}

let cachedSelf;
// Identity fields to store in a lock this process creates.
export function lockOwnerIdentity() {
  cachedSelf ??= {
    pid: process.pid,
    host: hostname(),
    boot_id: currentBootId(),
    pid_ns: currentPidNamespace(),
    start_time: processStartTime(process.pid)
  };
  return { ...cachedSelf };
}

function probe(pid) {
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    if (error?.code === 'EPERM') return 'alive';
    if (error?.code === 'ESRCH') return 'dead';
    return 'unknown';
  }
}

// Judge a recorded owner:
//   'alive'   - a process on this host that is provably the recorded holder
//               (or, for a legacy owner, some process with that pid)
//   'dead'    - provably gone: pid missing, a different boot, or the pid now
//               belongs to a process started at another time
//   'foreign' - recorded on another host or in another PID namespace (or in
//               a namespace this process cannot confirm); cannot be probed
//   'unknown' - no usable pid, or the probe itself failed
// `owner.hostname` is accepted as an alias of `owner.host` (human gates).
export function ownerLiveness(owner) {
  if (!owner || typeof owner !== 'object') return 'unknown';
  const host = typeof owner.host === 'string' ? owner.host : typeof owner.hostname === 'string' ? owner.hostname : null;
  if (host !== null && host !== hostname()) return 'foreign';
  if (typeof owner.pid_ns === 'string' && owner.pid_ns !== currentPidNamespace()) return 'foreign';
  const pid = owner.pid;
  if (!Number.isSafeInteger(pid) || pid <= 0) return 'unknown';
  const boot = currentBootId();
  if (typeof owner.boot_id === 'string' && boot && owner.boot_id !== boot) return 'dead';
  const state = probe(pid);
  if (state !== 'alive') return state;
  if (typeof owner.start_time === 'string') {
    const now = processStartTime(pid);
    if (now !== null && now !== owner.start_time) return 'dead';
  }
  return 'alive';
}

export function isOwnProcess(owner) {
  return ownerLiveness(owner) === 'alive' && owner.pid === process.pid;
}
