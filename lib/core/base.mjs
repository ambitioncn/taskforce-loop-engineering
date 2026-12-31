// Paths, JSON files, shell commands and loop specs. Depends on no other part.
import { randomUUID } from 'node:crypto';
import { access, copyFile, link, mkdir, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renameSynced, syncDirectory, writeFileSynced } from '../durable-file.mjs';
import { killProcessTree, ownProcessGroup, spawnShell } from '../process-tree.mjs';

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function isoStamp(date = new Date()) {
  return date.toISOString().replace(/[:.]/g, '-');
}

export function normalizeLoopId(id) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(id)) {
    throw new Error(`Invalid loop id: ${id}`);
  }
  return id;
}

export function goalStrategyFingerprint(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/[^a-z0-9\u4e00-\u9fff ]/g, '')
    .trim();
}

export function normalizeGoalDecision(value = {}) {
  const raw = String(value.decision ?? value.verdict ?? '').toLowerCase();
  const aliases = {
    pass: 'goal_achieved',
    completed: 'goal_achieved',
    revise: 'change_strategy',
    retry: 'retry_same_strategy',
    blocked: 'change_strategy',
    human_input: 'waiting_for_human',
    needs_human_input: 'waiting_for_human',
    unreachable: 'goal_unreachable'
  };
  const decision = aliases[raw] ?? raw;
  const allowed = new Set([
    'goal_achieved',
    'retry_same_strategy',
    'change_strategy',
    'investigate',
    'waiting_for_human',
    'goal_unreachable'
  ]);
  return {
    decision: allowed.has(decision) ? decision : 'change_strategy',
    summary: String(value.summary ?? ''),
    evidence: Array.isArray(value.evidence) ? value.evidence.map(String) : [],
    next_strategy: String(value.next_strategy ?? value.next_instruction ?? ''),
    human_question: String(value.human_question ?? ''),
    unreachable_reason: String(value.unreachable_reason ?? '')
  };
}

export function goalLoopTransition(decision, context = {}) {
  const normalized = normalizeGoalDecision(decision);
  const round = Number(context.round ?? 1);
  const maxRounds = Number(context.maxRounds ?? 1);
  if (normalized.decision === 'goal_achieved') return { status: 'completed', continue: false, terminal: true };
  if (normalized.decision === 'waiting_for_human') return { status: 'waiting_for_human', continue: false, terminal: false };
  if (normalized.decision === 'goal_unreachable') return { status: 'goal_unreachable', continue: false, terminal: true };
  if (round >= maxRounds) return { status: 'exploration_exhausted', continue: false, terminal: false };
  return {
    status: normalized.decision === 'retry_same_strategy' ? 'retry_pending' : normalized.decision === 'investigate' ? 'investigation_pending' : 'replan_pending',
    continue: true,
    terminal: false
  };
}

export function safeRelativePath(p, label = 'path') {
  if (typeof p !== 'string' || p.length === 0 || p.includes('\0')) {
    throw new Error(`Invalid ${label}: ${p}`);
  }
  const normalized = path.normalize(p);
  if (path.isAbsolute(normalized) || normalized === '..' || normalized.startsWith(`..${path.sep}`)) {
    throw new Error(`Unsafe ${label}: ${p}`);
  }
  return normalized;
}

export async function exists(p) {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

// JSON equality must not depend on object key order.
export function canonicalJson(value) {
  const sort = (item) => Array.isArray(item)
    ? item.map(sort)
    : item && typeof item === 'object'
      ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, sort(item[key])]))
      : item;
  return JSON.stringify(sort(value));
}

export async function readJson(file) {
  return JSON.parse(await readFile(file, 'utf8'));
}

// Write through a temporary file that is fsynced before it is renamed into
// place, so neither a crash nor a power loss can leave a truncated or empty
// JSON file that later poisons a queue scan.
export async function writeJson(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFileSynced(temporary, `${JSON.stringify(value, null, 2)}\n`);
    await renameSynced(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

// Publish a new JSON file only if nothing exists at that path yet. link()
// fails with EEXIST instead of replacing, so two writers cannot overwrite
// each other, and readers never see a partial file.
export async function writeJsonExclusive(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFileSynced(temporary, `${JSON.stringify(value, null, 2)}\n`);
  try {
    await link(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  await syncDirectory(path.dirname(file));
}

export function runtimeDirFor(root, id) {
  return path.join(root, 'runtime', 'loops', normalizeLoopId(id));
}

export function statePathFor(root, id) {
  return path.join(runtimeDirFor(root, id), 'state.json');
}

export function runsDirFor(root, id) {
  return path.join(runtimeDirFor(root, id), 'runs');
}

export async function loadSpec(root, configPath) {
  const file = path.resolve(root, configPath);
  const spec = await readJson(file);
  validateSpec(spec);
  return { spec, file };
}

export function validateSpec(spec) {
  normalizeLoopId(spec.id);
  if (typeof spec.goal !== 'string' || spec.goal.trim().length < 8) {
    throw new Error('Spec goal must be a meaningful string.');
  }
  if (!['L1', 'L2', 'L3'].includes(spec.level)) {
    throw new Error('Spec level must be L1, L2, or L3.');
  }
  if (!['report-only', 'assisted', 'unattended'].includes(spec.mode)) {
    throw new Error('Spec mode must be report-only, assisted, or unattended.');
  }
  if (!Array.isArray(spec.checks) || spec.checks.length === 0) {
    throw new Error('Spec checks must be a non-empty array.');
  }
  for (const check of spec.checks) validateCheck(check);
  if (spec.maxRuntimeMs !== undefined && !positiveInteger(spec.maxRuntimeMs)) {
    throw new Error('Spec maxRuntimeMs must be a positive integer.');
  }
  if (spec.breaker !== undefined) {
    const { maxConsecutiveFailures, sameFailureThreshold } = spec.breaker;
    if (maxConsecutiveFailures !== undefined && !positiveInteger(maxConsecutiveFailures)) {
      throw new Error('breaker.maxConsecutiveFailures must be a positive integer.');
    }
    if (sameFailureThreshold !== undefined && !positiveInteger(sameFailureThreshold)) {
      throw new Error('breaker.sameFailureThreshold must be a positive integer.');
    }
  }
}

function validateCheck(check) {
  if (typeof check.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(check.id)) {
    throw new Error(`Invalid check id: ${check.id}`);
  }
  if (!['command', 'files', 'json-value'].includes(check.type)) {
    throw new Error(`Unsupported check type for ${check.id}: ${check.type}`);
  }
  if (check.type === 'command') {
    if (typeof check.cmd !== 'string' || check.cmd.trim().length === 0) {
      throw new Error(`Command check ${check.id} needs cmd.`);
    }
    if (check.expectExitCode !== undefined && !Number.isInteger(check.expectExitCode)) {
      throw new Error(`Command check ${check.id} expectExitCode must be an integer.`);
    }
    if (check.timeoutMs !== undefined && !positiveInteger(check.timeoutMs)) {
      throw new Error(`Command check ${check.id} timeoutMs must be a positive integer.`);
    }
  }
  if (check.type === 'files') {
    if (!Array.isArray(check.paths) || check.paths.length === 0) {
      throw new Error(`Files check ${check.id} needs paths.`);
    }
    for (const p of check.paths) safeRelativePath(p, `check path for ${check.id}`);
  }
  if (check.type === 'json-value') {
    if (typeof check.file !== 'string' || check.file.length === 0 || check.file.includes('\0')) {
      throw new Error(`JSON value check ${check.id} needs file.`);
    }
    if (typeof check.pointer !== 'string' || (check.pointer !== '' && !check.pointer.startsWith('/'))) {
      throw new Error(`JSON value check ${check.id} pointer must be an RFC 6901 JSON pointer.`);
    }
    if (!Object.hasOwn(check, 'expected')) {
      throw new Error(`JSON value check ${check.id} needs expected.`);
    }
  }
}

export function positiveInteger(n) {
  return Number.isInteger(n) && n > 0;
}

export async function loadState(root, spec) {
  const stateFile = statePathFor(root, spec.id);
  if (!(await exists(stateFile))) {
    return {
      version: 1,
      loopId: spec.id,
      goal: spec.goal,
      paused: false,
      createdAt: new Date().toISOString(),
      updatedAt: null,
      runs: 0,
      consecutiveFailures: 0,
      lastOutcome: null,
      lastFailureSignature: null,
      sameFailureCount: 0,
      lastRunId: null,
      lastRunPath: null
    };
  }
  const state = await readJson(stateFile);
  if (state.version !== 1 || state.loopId !== spec.id) {
    throw new Error(`Invalid state file for loop ${spec.id}.`);
  }
  return state;
}

export async function runCheck(root, check) {
  const startedAt = new Date().toISOString();
  if (check.type === 'files') {
    const missing = [];
    const present = [];
    for (const rel of check.paths) {
      const safe = safeRelativePath(rel, `check path for ${check.id}`);
      const full = path.join(root, safe);
      if (await exists(full)) present.push(rel);
      else missing.push(rel);
    }
    return {
      id: check.id,
      type: check.type,
      startedAt,
      finishedAt: new Date().toISOString(),
      ok: missing.length === 0,
      present,
      missing
    };
  }

  if (check.type === 'json-value') {
    const file = path.isAbsolute(check.file)
      ? path.normalize(check.file)
      : path.join(root, safeRelativePath(check.file, `JSON check file for ${check.id}`));
    let actual;
    let readError = null;
    try {
      actual = jsonPointerGet(await readJson(file), check.pointer);
    } catch (err) {
      readError = err instanceof Error ? err.message : String(err);
    }
    const equal = readError === null && canonicalJson(actual) === canonicalJson(check.expected);
    return {
      id: check.id,
      type: check.type,
      startedAt,
      finishedAt: new Date().toISOString(),
      ok: equal,
      file: path.isAbsolute(check.file) ? check.file : path.relative(root, file),
      pointer: check.pointer,
      expected: check.expected,
      actual: readError === null ? actual : null,
      drift: equal ? null : {
        kind: readError === null ? 'configuration_value_mismatch' : 'configuration_unreadable',
        expected: check.expected,
        actual: readError === null ? actual : null,
        readError,
        reviewHint: check.reviewHint ?? 'Review whether the observed value is an intended configuration change before editing either the config or the check.'
      }
    };
  }

  const timeoutMs = check.timeoutMs ?? 30000;
  const result = await runCommand(check.cmd, { cwd: root, timeoutMs });
  const expected = check.expectExitCode ?? 0;
  return {
    id: check.id,
    type: check.type,
    startedAt,
    finishedAt: new Date().toISOString(),
    // A check killed at its timeout never passes, even when the shell exited
    // with the expected code on SIGTERM.
    ok: !result.timedOut && result.exitCode === expected,
    cmd: check.cmd,
    expectExitCode: expected,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    stdout: trimOutput(result.stdout),
    stderr: trimOutput(result.stderr)
  };
}

function jsonPointerGet(value, pointer) {
  if (pointer === '') return value;
  return pointer.slice(1).split('/').reduce((current, raw) => {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (current === null || current === undefined || !Object.hasOwn(Object(current), key)) {
      throw new Error(`JSON pointer not found: ${pointer}`);
    }
    return current[key];
  }, value);
}

// Largest delay setTimeout accepts; larger values fire after 1 ms.
export const MAX_TIMER_MS = 2147483647;

export function runCommand(cmd, options = {}) {
  return new Promise((resolve) => {
    // POSIX: /bin/sh -lc in its own process group; Windows: Git for Windows'
    // sh.exe, stopped with taskkill /T (see process-tree.mjs).
    const detached = ownProcessGroup;
    // A spawn failure (missing cwd, NUL byte in the command or environment)
    // is a failed command, not a crash that strands the task in active/.
    const spawnFailure = (error) => ({
      exitCode: 127,
      timedOut: false,
      canceled: false,
      cancelFile: null,
      killedProcessGroup: false,
      stdout: '',
      stderr: `spawn failed: ${error instanceof Error ? error.message : String(error)}`
    });
    // A caller that has already lost its right to run (e.g. its queue lease)
    // must not start the command at all.
    if (options.signal?.aborted) {
      resolve({ exitCode: 130, timedOut: false, canceled: false, cancelFile: null, killedProcessGroup: false, aborted: true, notStarted: true, stdout: '', stderr: 'not started: aborted before spawn' });
      return;
    }
    let child;
    try {
      child = spawnShell(cmd, {
        cwd: options.cwd ?? process.cwd(),
        env: options.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      resolve(spawnFailure(error));
      return;
    }
    if (child.pid) options.onStart?.(child.pid);
    let settled = false;
    let exitGraceTimer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(exitGraceTimer);
      if (cancelTimer) clearInterval(cancelTimer);
      options.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    child.on('error', (error) => finish(spawnFailure(error)));
    // Output is collected as chunks and joined once; see tailOf below.
    const stdout = { chunks: [], length: 0, truncated: false };
    const stderr = { chunks: [], length: 0, truncated: false };
    let timedOut = false;
    let canceled = false;
    let killedProcessGroup = false;
    // Node fires a setTimeout longer than 2^31-1 ms after 1 ms, which would
    // kill the command at once; clamp instead (about 24.8 days).
    const requestedTimeoutMs = Number(options.timeoutMs ?? 30000);
    const timeoutMs = Number.isNaN(requestedTimeoutMs) ? 30000 : Math.min(Math.max(requestedTimeoutMs, 0), MAX_TIMER_MS);
    const exitGraceMs = options.exitGraceMs ?? 2000;
    const terminate = (signal) => {
      // On Windows a PID is not reserved once its process exits: never kill a
      // tree by the PID of a child that has already exited.
      if (process.platform === 'win32' && (child.exitCode !== null || child.signalCode !== null)) return;
      // On Windows taskkill /T stops the shell and its whole tree.
      if (child.pid && (detached || process.platform === 'win32') && killProcessTree(child.pid, signal)) {
        killedProcessGroup = true;
        return;
      }
      // Fall back to the direct child.
      child.kill(signal);
    };
    // SIGTERM, then SIGKILL for whatever is left. taskkill /F is already
    // forceful on Windows, so there is no second kill there.
    const stop = () => {
      terminate('SIGTERM');
      if (process.platform !== 'win32') setTimeout(() => terminate('SIGKILL'), 1000).unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    let cancelCheckRunning = false;
    const cancelTimer = options.cancelFile ? setInterval(async () => {
      if (cancelCheckRunning || canceled) return;
      cancelCheckRunning = true;
      try {
        await access(options.cancelFile);
        canceled = true;
        stop();
      } catch {
        // The cancellation marker does not exist yet.
      } finally {
        cancelCheckRunning = false;
      }
    }, options.cancelPollMs ?? 250) : null;
    cancelTimer?.unref();
    let aborted = false;
    const onAbort = () => {
      if (aborted || settled) return;
      aborted = true;
      stop();
    };
    options.signal?.addEventListener('abort', onAbort, { once: true });
    // setEncoding keeps multi-byte characters intact across chunk boundaries.
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    // Keep only the tail of very large output instead of exhausting memory.
    const maxOutputChars = options.maxOutputChars ?? 16 * 1024 * 1024;
    let outputTruncated = false;
    // Concatenating every chunk onto a 16M-character string copied the whole
    // tail for each 64 KiB chunk once the cap was reached (minutes for a few
    // GB of output). Keep chunks instead, compact only when twice the cap has
    // accumulated, and join once when the command ends.
    const append = (buffer, chunk) => {
      buffer.chunks.push(chunk);
      buffer.length += chunk.length;
      if (buffer.length > 2 * maxOutputChars) {
        const joined = buffer.chunks.join('');
        buffer.chunks = [joined.slice(joined.length - maxOutputChars)];
        buffer.length = maxOutputChars;
        buffer.truncated = true;
        outputTruncated = true;
      }
    };
    // The kept tail starts on a code point: a cut through a surrogate pair
    // would leave a lone low surrogate (U+FFFD once it reaches argv or UTF-8).
    const tailOf = (buffer) => {
      let joined = buffer.chunks.join('');
      if (joined.length > maxOutputChars) {
        joined = joined.slice(joined.length - maxOutputChars);
        buffer.truncated = true;
        outputTruncated = true;
      }
      if (buffer.truncated) {
        const first = joined.charCodeAt(0);
        if (first >= 0xdc00 && first <= 0xdfff) joined = joined.slice(1);
      }
      return joined;
    };
    child.stdout.on('data', (chunk) => append(stdout, chunk));
    child.stderr.on('data', (chunk) => append(stderr, chunk));
    const result = (code, signal, extra = {}) => {
      const out = tailOf(stdout);
      const err = tailOf(stderr);
      return {
      exitCode: code ?? (signal ? 128 : 1),
      timedOut,
      canceled,
      cancelFile: canceled ? options.cancelFile : null,
      killedProcessGroup,
      ...(aborted ? { aborted: true } : {}),
      // outputTruncated: either stream lost its head (kept for compatibility);
      // stdoutTruncated / stderrTruncated say which, so a caller that parses
      // stdout is not failed by a long stderr.
      ...(outputTruncated ? { outputTruncated: true } : {}),
      ...(stdout.truncated ? { stdoutTruncated: true } : {}),
      ...(stderr.truncated ? { stderrTruncated: true } : {}),
      ...extra,
      stdout: out,
      stderr: err
      };
    };
    child.on('close', (code, signal) => finish(result(code, signal)));
    // 'close' waits for stdout/stderr to reach EOF. A descendant that left the
    // process group (setsid, a daemon, a dev server) can hold them open
    // forever, so neither the exit nor the timeout would ever be reported.
    // Once the shell itself has exited, allow a short grace period for the
    // pipes, then stop the remaining group, stop reading and report.
    child.on('exit', (code, signal) => {
      exitGraceTimer = setTimeout(() => {
        if (settled) return;
        terminate('SIGKILL');
        child.stdout.destroy();
        child.stderr.destroy();
        append(stderr, `\n[runner] output was still held open ${exitGraceMs}ms after the command exited (a detached descendant); stopped waiting.\n`);
        finish(result(code, signal, { outputHeldOpen: true }));
      }, exitGraceMs);
    });
  });
}

function trimOutput(value) {
  const max = 12000;
  if (value.length <= max) return value;
  return `${value.slice(0, max)}\n... <truncated ${value.length - max} chars>`;
}

export function trimTail(value, max = 4000) {
  if (!value) return '';
  if (value.length <= max) return value;
  return `... <truncated ${value.length - max} chars>\n${value.slice(-max)}`;
}

export function failureSignature(results) {
  const failed = results.filter((r) => !r.ok);
  if (failed.length === 0) return null;
  return failed.map((r) => {
    if (r.type === 'files') return `${r.id}:missing:${r.missing.join(',')}`;
    if (r.type === 'json-value') return `${r.id}:drift:${normalizeVolatile(JSON.stringify(r.actual))}`;
    const firstErr = (r.stderr || r.stdout || '').split('\n').find((line) => line.trim()) || '';
    return `${r.id}:exit:${r.exitCode}:${normalizeVolatile(firstErr)}`;
  }).join('|');
}

function normalizeVolatile(text) {
  return text
    .replace(/\b\d{4}-\d{2}-\d{2}[T ][\d:.]+Z?\b/g, '<ts>')
    .replace(/0x[0-9a-fA-F]+/g, '<addr>')
    .replace(/:\d+(:\d+)?/g, ':#')
    .replace(/\b\d+\b/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

export function applyBreaker(spec, state, outcome, signature) {
  const breaker = spec.breaker ?? {};
  const maxConsecutiveFailures = breaker.maxConsecutiveFailures ?? 3;
  const sameFailureThreshold = breaker.sameFailureThreshold ?? 2;

  if (outcome !== 'failure') {
    return { escalated: false, trigger: 'ok', reason: 'Loop checks passed.' };
  }

  const nextConsecutive = (state.consecutiveFailures ?? 0) + 1;
  const nextSame = signature && signature === state.lastFailureSignature
    ? (state.sameFailureCount ?? 1) + 1
    : 1;

  if (nextConsecutive >= maxConsecutiveFailures) {
    return {
      escalated: true,
      trigger: 'consecutive-failures',
      reason: `Failure repeated for ${nextConsecutive} consecutive runs.`
    };
  }
  if (nextSame >= sameFailureThreshold) {
    return {
      escalated: true,
      trigger: 'same-failure',
      reason: `Same failure signature repeated ${nextSame} times.`
    };
  }
  return {
    escalated: false,
    trigger: 'failure-observed',
    reason: `Failure observed (${nextConsecutive}/${maxConsecutiveFailures} consecutive).`
  };
}

export function nextState(state, run) {
  const failure = run.outcome === 'failure';
  const sameFailureCount = failure && run.failureSignature === state.lastFailureSignature
    ? (state.sameFailureCount ?? 1) + 1
    : failure ? 1 : 0;
  return {
    ...state,
    updatedAt: run.finishedAt,
    runs: (state.runs ?? 0) + 1,
    consecutiveFailures: failure ? (state.consecutiveFailures ?? 0) + 1 : 0,
    lastOutcome: run.outcome,
    lastFailureSignature: run.failureSignature,
    sameFailureCount,
    lastRunId: run.runId,
    lastRunPath: run.runPath,
    lastBreaker: run.breaker
  };
}

export async function configFilesFromArgs(root, argv) {
  const configs = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--config') configs.push(argv[++i]);
  }
  if (configs.length > 0) return configs;
  const dir = path.join(root, 'configs', 'loops');
  try {
    return (await readdir(dir))
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => path.join('configs', 'loops', f));
  } catch {
    return [];
  }
}

export async function latestRun(root, id) {
  const dir = runsDirFor(root, id);
  try {
    const files = (await readdir(dir)).filter((f) => f.endsWith('.json')).sort();
    if (files.length === 0) return null;
    const file = path.join(dir, files[files.length - 1]);
    return { file: path.relative(root, file), run: await readJson(file) };
  } catch {
    return null;
  }
}

export async function recentRuns(root, id, options = {}) {
  const limit = options.limit ?? 20;
  const dir = runsDirFor(root, id);
  try {
    const files = (await readdir(dir)).filter((f) => f.endsWith('.json')).sort().slice(-limit);
    const runs = [];
    for (const file of files) {
      const full = path.join(dir, file);
      try {
        runs.push({ file: path.relative(root, full), run: await readJson(full) });
      } catch (err) {
        runs.push({
          file: path.relative(root, full),
          readError: err instanceof Error ? err.message : String(err)
        });
      }
    }
    return runs;
  } catch {
    return [];
  }
}

export async function initWorkspace(root, options = {}) {
  const templatesDir = path.join(PACKAGE_ROOT, 'templates');
  const configsDir = path.join(root, 'configs', 'loops');
  await mkdir(configsDir, { recursive: true });
  await mkdir(path.join(root, 'runtime', 'loops'), { recursive: true });
  const target = path.join(configsDir, `${options.template ?? 'workspace-health'}.json`);
  if (!(await exists(target)) || options.force) {
    await copyFile(path.join(templatesDir, 'workspace-health.json'), target);
  }
  return path.relative(root, target);
}

export function normalizeLanguage(value) {
  return value === 'zh' ? 'zh' : 'en';
}

// A task's runPath is task-file data; resolve it only inside the workspace.
export function workspaceRunFile(root, runPath) {
  if (typeof runPath !== 'string' || !runPath) return null;
  const resolvedRoot = path.resolve(root);
  const runFile = path.resolve(resolvedRoot, runPath);
  const relative = path.relative(resolvedRoot, runFile);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return runFile;
}

export async function listJson(dir) {
  try {
    return (await readdir(dir)).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Math.round(value)));
}

export function goalSummary(goal) {
  const parts = [
    goal.critic ? `critic=${goal.critic}` : null,
    goal.check ? `check=${goal.check}` : null,
    Array.isArray(goal.missing_evidence) && goal.missing_evidence.length > 0
      ? `missing=${goal.missing_evidence.join(',')}`
      : null
  ].filter(Boolean);
  return parts.join(' ') || goal.suggested_fix || goal.evidence || 'revision goal';
}

export function goalTextForDiff(goal) {
  return [
    goal.check,
    goal.critic,
    goal.critic_focus,
    goal.evidence,
    goal.suggested_fix,
    ...(goal.missing_evidence ?? []),
    ...(goal.next_development_goals ?? [])
  ].filter(Boolean).join('\n');
}

export function compactCommandResult(result) {
  return {
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    canceled: Boolean(result.canceled),
    cancelFile: result.cancelFile ?? null,
    killedProcessGroup: Boolean(result.killedProcessGroup),
    aborted: Boolean(result.aborted),
    outputHeldOpen: Boolean(result.outputHeldOpen),
    outputTruncated: Boolean(result.outputTruncated),
    stdout: trimTail(result.stdout),
    stderr: trimTail(result.stderr)
  };
}

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
