// Running a shell command and stopping it with everything it started, on
// POSIX and on Windows.
//
// POSIX: the command runs in its own process group (`detached`), and a stop
// signals the whole group (`kill(-pgid)`).
// Windows has no process groups or POSIX signals: the command runs through
// cmd.exe, and a stop is `taskkill /T /F`, which ends the process and the
// tree of processes it started (always forcibly; there is no SIGTERM).
import { spawn, spawnSync } from 'node:child_process';

export const isWindows = process.platform === 'win32';

// Whether spawned commands get their own process group.
export const ownProcessGroup = !isWindows;

// Spawns `cmd` through the platform shell. `options` are passed to spawn;
// `detached` is set here.
export function spawnShell(cmd, options = {}) {
  if (isWindows) {
    return spawn(cmd, { ...options, shell: process.env.ComSpec || 'cmd.exe', windowsHide: true, detached: false });
  }
  return spawn('/bin/sh', ['-lc', cmd], { ...options, detached: true });
}

// Detached for a separate process group on POSIX; on Windows a detached child
// gets its own console, so it is not detached there.
export function spawnGroup(command, args, options = {}) {
  return spawn(command, args, { ...options, detached: ownProcessGroup, ...(isWindows ? { windowsHide: true } : {}) });
}

// Stops the process `pid` and its descendants. Returns true when the whole
// tree was signalled. On POSIX `pid` must lead its own process group.
export function killProcessTree(pid, signal = 'SIGTERM') {
  if (!pid) return false;
  if (isWindows) {
    const result = spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    return result.status === 0;
  }
  try {
    process.kill(-pid, signal);
    return true;
  } catch {
    return false;
  }
}

// Whether any process of the tree is still running. On Windows only the
// root process can be checked.
export function processTreeAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(isWindows ? pid : -pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}
