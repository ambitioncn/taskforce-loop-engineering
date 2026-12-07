// Running a shell command and stopping it with everything it started, on
// POSIX and on Windows.
//
// POSIX: the command runs in its own process group (`detached`), and a stop
// signals the whole group (`kill(-pgid)`).
// Windows has no process groups or POSIX signals: a stop is `taskkill /T /F`,
// which ends the process and the tree of processes it started (always
// forcibly; there is no SIGTERM). Commands are written for a POSIX shell
// (quoting, `VAR=value cmd`, /dev/null), so on Windows they run through the
// sh.exe that ships with Git for Windows. There is no cmd.exe fallback: cmd
// reads POSIX-quoted text such as "<your input>" or a worker's message as
// redirections and command separators, so without sh a command fails with
// advice instead.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

export const isWindows = process.platform === 'win32';

// Whether spawned commands get their own process group.
export const ownProcessGroup = !isWindows;

// The POSIX shell on Windows: LOOP_ENGINEERING_SH, else Git for Windows'
// sh.exe found next to git on PATH (Git\cmd\git.exe -> Git\bin\sh.exe) or
// on PATH itself, else its default install folder. Null when there is none.
export function findWindowsSh(env = process.env) {
  if (env.LOOP_ENGINEERING_SH) return env.LOOP_ENGINEERING_SH;
  const dirs = String(env.PATH ?? env.Path ?? '').split(';').filter(Boolean);
  const candidates = [];
  for (const dir of dirs) {
    if (existsSync(path.win32.join(dir, 'git.exe'))) {
      candidates.push(path.win32.join(dir, '..', 'bin', 'sh.exe'), path.win32.join(dir, '..', 'usr', 'bin', 'sh.exe'));
    }
  }
  for (const dir of dirs) candidates.push(path.win32.join(dir, 'sh.exe'));
  for (const base of [env.ProgramFiles, env['ProgramFiles(x86)'], env.LOCALAPPDATA && path.win32.join(env.LOCALAPPDATA, 'Programs')]) {
    if (base) candidates.push(path.win32.join(base, 'Git', 'bin', 'sh.exe'));
  }
  return candidates.find((file) => existsSync(file)) ?? null;
}
let windowsSh;
export function windowsShell() {
  if (windowsSh === undefined) windowsSh = findWindowsSh();
  return windowsSh;
}

// Spawns `cmd` through the platform shell. `options` are passed to spawn;
// `detached` is set here.
export function spawnShell(cmd, options = {}) {
  if (isWindows) {
    const sh = windowsShell();
    // Not a login shell: Git's /etc/profile would change to the home folder.
    if (sh) return spawn(sh, ['-c', cmd], { ...options, windowsHide: true, detached: false });
    const advice = 'Loop Engineering runs commands with a POSIX shell: install Git for Windows (it provides sh.exe) or set LOOP_ENGINEERING_SH to a sh.exe.';
    return spawn(process.execPath, ['-e', `process.stderr.write(${JSON.stringify(advice)} + '\\n'); process.exit(127)`], { ...options, windowsHide: true, detached: false });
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
