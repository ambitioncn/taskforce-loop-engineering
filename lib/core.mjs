import { unchangedClaims, observeWork, claimedChanges, snapshotWork, filesChangedErrors, changedClaimedFiles, verificationWaitErrors, verifiedWait, progressInstructions, progressConfigErrors } from './continuation-progress.mjs';
import { beginSourceImpact, finishSourceImpact, observeSourceImpact } from './source-impact.mjs';
import { loadOutcomeConfig, validateCommittedBusinessPlan, selectOutcomeBatch, outcomeInstructions, verifyOutcomeBoundary, outcomeCheckpointGate, recordLegacyCheckpoints } from './business-outcomes.mjs';
import { loadSupervisedConfig, supervisedStatus } from './supervised-verification.mjs';
import { dispatchFailureClassification } from './dispatch-classification.mjs';
export { dispatchFailureClassification } from './dispatch-classification.mjs';
import { access, chmod, copyFile, link, lstat, mkdir, mkdtemp, open, readFile, readdir, readlink, realpath, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { hostname, tmpdir } from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { revisionCoverageErrors, revisionCoverageInstructions } from './checkpoint-protocol.mjs';
import { contextPolicy, contextRotation, readBoundedJson, validHandoff, handoffErrors, handoffCheckpoint, unboundProjectHandoffLimit } from './context-budget.mjs';
import { listSteps } from './execution-ledger.mjs';
import { checkpointFenceEventsSinceSeal, enforceCheckpointFence, reserveCheckpointId, sealCheckpoints, sealedCheckpointNames } from './checkpoint-fence.mjs';
import { acquireFileMutex, releaseFileMutex, withFileMutex } from './file-mutex.mjs';
import { renameSynced, syncDirectory, writeFileSynced } from './durable-file.mjs';
import { currentBootId, lockOwnerIdentity, ownerLiveness } from './lock-owner.mjs';
import { readAndVerifyEvidence } from './production-evidence.mjs';
import { validateIsolatedVerification, runIsolatedVerification, isolatedEvidenceDir } from './isolated-verification.mjs';
import { runtimeQueueDir } from './runtime-layout.mjs';
import { CURRENT_STATE_FILE, buildCurrentState, newestFirst as newestFirstForState } from './current-state.mjs';
import { killProcessTree, ownProcessGroup, spawnShell, stopSignal } from './process-tree.mjs';

export const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
function canonicalJson(value) {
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
async function writeJsonExclusive(file, value) {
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

// Move an unreadable queue file aside so one corrupt file cannot block every
// task behind it. The original bytes are kept for inspection.
async function quarantineQueueFile(root, queue, file, reason) {
  const dir = path.join(queueDirFor(root, queue), 'quarantine');
  await mkdir(dir, { recursive: true });
  const target = path.join(dir, `${isoStamp()}_${path.basename(file)}`);
  try {
    await rename(file, target);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  await writeFile(`${target}.reason.txt`, `${reason}\n`);
  return path.relative(root, target);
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

function positiveInteger(n) {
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

function trimTail(value, max = 4000) {
  if (!value) return '';
  if (value.length <= max) return value;
  return `... <truncated ${value.length - max} chars>\n${value.slice(-max)}`;
}

function createProgressRecorder(onProgress) {
  const events = [];
  return {
    events,
    emit(phase, status, message, details = {}) {
      const event = {
        at: new Date().toISOString(),
        phase,
        status,
        message,
        ...details
      };
      events.push(event);
      if (typeof onProgress === 'function') {
        try {
          onProgress(event);
        } catch {
          // Progress callbacks are observational and must not break task execution.
        }
      }
      return event;
    }
  };
}

// What reaches the conversation while a task runs: its start, a question for
// a person, a supersede, and a summary every progressSummaryIntervalMs (30
// minutes by default). Every step and checkpoint (progressDetail: true in
// the queue config) is a lot of messages for a long task, and says little.
const LIVE_PROGRESS_ESSENTIAL = new Set(['queue:activated', 'queue:superseded', 'dispatch:needs_human_action']);
const DEFAULT_PROGRESS_SUMMARY_INTERVAL_MS = 30 * 60 * 1000;

const LIVE_PROGRESS_MILESTONES = new Set([
  'queue:activated',
  'queue:superseded',
  'planning:dev_plan',
  'preflight:passed',
  'preflight:failed',
  'preflight:skipped',
  'dispatch:running',
  'dispatch:heartbeat',
  'dispatch:passed',
  'dispatch:failed',
  'dispatch:needs_human_action',
  'worktree:ready',
  'worktree:failed',
  'verification:passed',
  'verification:failed',
  'acceptance:reviewed',
  'acceptance:checkpoint_update',
  'final-judge:ready_to_apply',
  'final-judge:ready_for_human_review',
  'final-judge:needs_revision',
  'final-judge:blocked',
  'final-judge:superseded'
]);

function liveProgressMessage(queue, task, event, language = 'zh') {
  const zh = language === 'zh';
  const phaseLabels = zh ? {
    planning: '计划完成', preflight: '环境检查', dispatch: 'Worker 执行', worktree: '隔离工作区',
    verification: '自动验证', acceptance: '独立验收', 'final-judge': '最终裁判'
  } : {
    planning: 'Planned', preflight: 'Preflight', dispatch: 'Worker', worktree: 'Worktree',
    verification: 'Verification', acceptance: 'Acceptance', 'final-judge': 'Final judgement'
  };
  // The queue phase covers the whole task: label what happened, not "started".
  const queueLabels = zh
    ? { activated: '任务启动', completed: '任务完成', continued: '继续下一轮', needs_attention: '需要处理', stopped: '已停止', lease_lost: '已停止' }
    : { activated: 'Task started', completed: 'Task finished', continued: 'Continuing', needs_attention: 'Needs attention', stopped: 'Stopped', lease_lost: 'Stopped' };
  const label = event.phase === 'queue' ? (queueLabels[event.status] ?? (zh ? '队列' : 'Queue')) : (phaseLabels[event.phase] ?? event.phase);
  return (zh ? [
    `Loop 进度｜${label}`, `任务：${task.title}`, `状态：${event.status}`, `说明：${event.message}`, `task id：${task.id}`, `queue：${queue}`
  ] : [
    `Loop progress | ${label}`, `Task: ${task.title}`, `Status: ${event.status}`, `Detail: ${event.message}`, `Task id: ${task.id}`, `Queue: ${queue}`
  ]).join('\n');
}

function progressSummaryIntervalMs(options = {}) {
  const value = options.progressSummaryIntervalMs;
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_PROGRESS_SUMMARY_INTERVAL_MS;
}

// A summary of what a task did since the last one, sent at most every
// progressSummaryIntervalMs while it runs (across its continuation runs: the
// time is kept in the task's runtime directory).
// The project picture for a summary: each backlog item (module) with its
// completion, overall counts, and what changed since the last summary.
// Completion is the item's own number when it has one (progress, percent,
// completion, percentComplete: 0-100), else the share of its sub-items done
// (subtasks, steps, checklist, acceptance criteria with a status or done
// flag), else its status.
const ITEM_DONE = new Set(['done', 'completed', 'complete', 'accepted', 'satisfied', 'local_done', 'phase_complete']);
// Done by the worker's own account, without the project's acceptance.
const ITEM_SELF_REPORTED = new Set(['local_done', 'phase_complete']);
const ITEM_PARTIAL = new Set(['partial', 'local_done_backend', 'local_done_frontend', 'review', 'in_review', 'pending_review']);
const ITEM_ACTIVE = new Set(['in_progress', 'active', 'running', 'doing', 'started']);
const ITEM_BLOCKED = new Set(['blocked', 'needs_human_input', 'waiting']);
// A progress number: 0-100 (as workers are asked to write it), as a number or
// a numeric string such as "60" or "60%". Anything else is no number.
function progressNumber(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : null;
  if (typeof value !== 'string') return null;
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*%?$/);
  return match ? Number(match[1]) : null;
}
function itemCompletion(item) {
  for (const key of ['progress', 'percent', 'completion', 'percentComplete']) {
    const value = progressNumber(item?.[key]);
    if (value !== null) return Math.round(Math.min(100, value));
  }
  for (const key of ['subtasks', 'steps', 'checklist', 'acceptanceCriteria', 'acceptance']) {
    const list = Array.isArray(item?.[key]) ? item[key].filter((entry) => entry && typeof entry === 'object') : [];
    if (list.length < 2) continue;
    const done = list.filter((entry) => entry.done === true || entry.checked === true || ITEM_DONE.has(String(entry.status ?? '').toLowerCase())).length;
    return Math.round((done / list.length) * 100);
  }
  return null;
}
function itemStatusLabel(status, zh) {
  const value = String(status ?? '').toLowerCase();
  if (ITEM_SELF_REPORTED.has(value)) return zh ? '本地完成（未验收）' : 'done locally (not accepted)';
  if (ITEM_DONE.has(value)) return zh ? '已完成' : 'done';
  if (value === 'local_done_backend') return zh ? '后端完成' : 'backend done';
  if (ITEM_PARTIAL.has(value)) return zh ? '部分完成' : 'partly done';
  if (ITEM_ACTIVE.has(value)) return zh ? '进行中' : 'in progress';
  if (ITEM_BLOCKED.has(value)) return zh ? '阻塞' : 'blocked';
  if (['', 'ready', 'todo', 'pending', 'planned', 'not_started', 'open'].includes(value)) return zh ? '未开始' : 'not started';
  return value;
}
async function projectProgressForSummary(root, task, zh, previous = {}) {
  // Only a project task (not an item review, not a task that mentions one).
  if (task.itemReview || inferTaskScope(task) !== 'project') return null;
  const projectId = task.projectId ?? (await gateProjectMetadata(root, task, null).catch(() => null))?.project_id ?? null;
  if (!projectId) return null;
  const spec = await readJson(projectConfigPathFor(root, projectId)).catch(() => null);
  const source = spec?.backlogSource ?? spec?.authoritativeBacklog;
  if (!source) return null;
  const backlog = await readJson(path.resolve(root, safeRelativePath(source, 'project backlog source'))).catch(() => null);
  const items = (Array.isArray(backlog?.items) ? backlog.items : Array.isArray(backlog?.tasks) ? backlog.tasks : []).filter((item) => item && typeof item === 'object' && item.id != null);
  if (!items.length) return null;
  const counts = { done: 0, selfDone: 0, partial: 0, active: 0, blocked: 0, other: 0 };
  const statuses = {};
  const lines = [];
  for (const item of items) {
    const status = String(item.status ?? '');
    const value = status.toLowerCase();
    statuses[String(item.id)] = status;
    counts[ITEM_SELF_REPORTED.has(value) ? 'selfDone' : ITEM_DONE.has(value) ? 'done' : ITEM_PARTIAL.has(value) ? 'partial' : ITEM_ACTIVE.has(value) ? 'active' : ITEM_BLOCKED.has(value) ? 'blocked' : 'other'] += 1;
    // A done item is done, whatever its sub-items say.
    const percent = ITEM_DONE.has(value) ? null : itemCompletion(item);
    const was = previous[String(item.id)];
    const changed = was !== undefined && was !== status ? (zh ? `（本期：${itemStatusLabel(was, zh)}→${itemStatusLabel(status, zh)}）` : ` (this period: ${itemStatusLabel(was, zh)} → ${itemStatusLabel(status, zh)})`) : '';
    lines.push(`- ${item.id} ${compactNotificationText(item.title ?? item.name ?? '', 40)}${zh ? '：' : ': '}${itemStatusLabel(status, zh)}${percent !== null ? ` ${percent}%` : ''}${changed}`);
  }
  const total = items.length;
  const known = items.map((item) => ITEM_DONE.has(String(item.status ?? '').toLowerCase()) ? 100 : itemCompletion(item)).filter((value) => value !== null);
  // An overall percentage only when every module has a number; otherwise the
  // share of modules done (partial work is not guessed).
  const overall = known.length === total ? Math.round(known.reduce((a, b) => a + b, 0) / total) : null;
  const doneShare = Math.round(((counts.done + counts.selfDone) / total) * 100);
  // Statuses and numbers are the worker's own account unless accepted.
  const head = zh
    ? `项目进度（${projectId}，状态和百分比由 worker 填写）：共 ${total} 个模块，已完成 ${counts.done}${counts.selfDone ? `、本地完成待验收 ${counts.selfDone}` : ''}、部分完成 ${counts.partial}、进行中 ${counts.active}${counts.blocked ? `、阻塞 ${counts.blocked}` : ''}${counts.other ? `、未开始或其他 ${counts.other}` : ''}；${overall !== null ? `整体约 ${overall}%` : `已完成模块占 ${doneShare}%`}`
    : `Project progress (${projectId}, statuses and numbers as the worker reports them): ${total} modules, ${counts.done} done${counts.selfDone ? `, ${counts.selfDone} done locally awaiting acceptance` : ''}, ${counts.partial} partly done, ${counts.active} in progress${counts.blocked ? `, ${counts.blocked} blocked` : ''}${counts.other ? `, ${counts.other} not started or other` : ''}; ${overall !== null ? `about ${overall}% overall` : `${doneShare}% of modules done`}`;
  const shown = lines.slice(0, 25);
  if (lines.length > shown.length) shown.push(zh ? `……另有 ${lines.length - shown.length} 个模块` : `… ${lines.length - shown.length} more modules`);
  return { lines: [head, ...shown], statuses };
}

async function maybeSendProgressSummary(root, queue, task, options = {}, { reset = false, inRun = false } = {}) {
  const intervalMs = progressSummaryIntervalMs(options);
  if (!intervalMs || !options.progressNotifyCommand || !task?.source?.channel || !task?.source?.target) return { outcome: 'not_configured' };
  const ledgerFile = path.join(taskRuntimeDirFor(root, queue, task.id), 'progress_summary.json');
  // One sender at a time: the end of one run and the start of the next can
  // both find a summary due.
  return withFileMutex(`${ledgerFile}.lock`, { label: 'progress summary', timeoutMs: Math.min((options.progressNotifyTimeoutMs ?? 60_000) + 30_000, MAX_TIMER_MS) }, () => sendProgressSummaryIfDue(root, queue, task, options, intervalMs, ledgerFile, { reset, inRun })).catch(() => ({ outcome: 'busy' }));
}

async function sendProgressSummaryIfDue(root, queue, task, options, intervalMs, ledgerFile, { reset = false, inRun = false } = {}) {
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const ledger = await readJson(ledgerFile).catch(() => null);
  const now = Date.now();
  const lastMs = Date.parse(ledger?.lastSentAt ?? '');
  // The window starts when the task starts (again: a requeued, answered or
  // amended task's earlier runs were reported when they ended).
  if (reset || !Number.isFinite(lastMs)) {
    const started = await projectProgressForSummary(root, task, false).catch(() => null);
    await writeJson(ledgerFile, { version: 1, taskId: task.id, lastSentAt: new Date(now).toISOString(), sent: Number(ledger?.sent ?? 0) || 0, ...(started ? { itemStatuses: started.statuses } : {}) });
    return { outcome: 'started' };
  }
  if (now - lastMs < intervalMs) return { outcome: 'not_due' };
  // A failed send waits a few minutes before it is tried again (the command
  // may have delivered it and then failed).
  const lastAttemptMs = Date.parse(ledger?.lastFailedAt ?? '');
  if (Number.isFinite(lastAttemptMs) && now - lastAttemptMs < Math.min(intervalMs, 5 * 60 * 1000)) return { outcome: 'retry_later' };
  // Only while the task goes on (it is running or queued to continue).
  if (!await findTaskFile(root, queue, task.id, ['active', 'inbox']).catch(() => null)) return { outcome: 'task_finished' };
  const language = await installedQueueLanguage(root, queue, options.language ?? 'zh');
  const zh = language === 'zh';
  // Checkpoints written or updated in the window (newest first, at most 5).
  const checkpointsDir = path.join(dir, 'checkpoints');
  const recent = [];
  for (const file of await listJson(checkpointsDir).catch(() => [])) {
    const info = await stat(path.join(checkpointsDir, file)).catch(() => null);
    if (info && info.mtimeMs > lastMs) recent.push({ file, mtimeMs: info.mtimeMs });
  }
  recent.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const lines = [];
  for (const { file } of recent.slice(0, 5)) {
    const checkpoint = await readJson(path.join(checkpointsDir, file)).catch(() => null);
    if (!checkpoint) continue;
    const label = compactNotificationText(checkpoint.summary ?? '', 160) || (zh ? '（无摘要）' : '(no summary)');
    lines.push(`- ${checkpoint.checkpoint_id ?? path.basename(file, '.json')} ${checkpoint.status ?? ''}: ${label}`);
  }
  // Runs of this task that ended in the window (a run file is written when
  // its run ends), plus the one going on now.
  let runs = 0;
  for (const file of await listJson(queueSubdirFor(root, queue, 'runs')).catch(() => [])) {
    // Run files are <24-char stamp>_<task id>.json.
    if (file.slice(25, -5) !== task.id) continue;
    const info = await stat(path.join(queueSubdirFor(root, queue, 'runs'), file)).catch(() => null);
    if (info && info.mtimeMs > lastMs) runs += 1;
  }
  const state = await readJson(path.join(dir, 'current_state.json')).catch(() => null);
  // The milestone's goal says more than its id (cp7) to a person.
  const currentId = state?.plan?.current_milestone ?? null;
  const currentEntry = Array.isArray(state?.plan?.milestones) ? state.plan.milestones.find((entry) => entry?.id === currentId) : null;
  const milestone = compactNotificationText(currentEntry?.goal ?? '', 80) || null;
  const openItems = Array.isArray(state?.open_items)
    ? state.open_items.reduce((sum, entry) => sum + (Array.isArray(entry?.items) ? entry.items.length : 1) + (Number(entry?.more_items) || 0), 0) + (Number(state.more_open_reviews) || 0)
    : null;
  const minutes = Math.round((now - lastMs) / 60000);
  const project = await projectProgressForSummary(root, task, zh, ledger?.itemStatuses ?? {}).catch(() => null);
  const message = (zh ? [
    `Loop 进度汇报（过去 ${minutes} 分钟）`,
    `任务：${task.title}`,
    `完成 ${runs} 轮${inRun ? '（当前一轮进行中）' : ''}，更新 checkpoint ${recent.length} 个${milestone ? `；当前目标：${milestone}` : ''}${openItems !== null ? `；本轮开始时待处理意见 ${openItems} 条` : ''}`,
    ...(project ? project.lines : []),
    ...(lines.length ? ['最近进展：', ...lines] : ['这段时间没有新的 checkpoint。']),
    `task id：${task.id}`, `queue：${queue}`
  ] : [
    `Loop progress (last ${minutes} min)`,
    `Task: ${task.title}`,
    `${runs} run(s) finished${inRun ? ' (one in progress)' : ''}, ${recent.length} checkpoint(s) updated${milestone ? `; current goal: ${milestone}` : ''}${openItems !== null ? `; ${openItems} open finding(s) when this run started` : ''}`,
    ...(project ? project.lines : []),
    ...(lines.length ? ['Latest progress:', ...lines] : ['No new checkpoint in this period.']),
    `Task id: ${task.id}`, `Queue: ${queue}`
  ]).join('\n');
  const result = await runCommand(`${options.progressNotifyCommand} ${shellQuote(message)}`, {
    cwd: root,
    timeoutMs: Math.min(options.progressNotifyTimeoutMs ?? 60 * 1000, MAX_TIMER_MS),
    env: { ...process.env, LOOP_NOTIFICATION_SOURCE: JSON.stringify(task.source), LOOP_PROGRESS_EVENT: JSON.stringify({ phase: 'summary', status: 'progress_summary' }), LOOP_PROGRESS_TASK_ID: task.id, LOOP_PROGRESS_QUEUE: queue }
  });
  const sent = result.exitCode === 0;
  await writeJson(ledgerFile, sent
    ? { version: 1, taskId: task.id, lastSentAt: new Date(now).toISOString(), sent: Number(ledger?.sent ?? 0) + 1, lastMessage: message, ...(project ? { itemStatuses: project.statuses } : ledger?.itemStatuses ? { itemStatuses: ledger.itemStatuses } : {}) }
    : { ...ledger, lastFailedAt: new Date(now).toISOString(), lastFailure: result.exitCode });
  return { outcome: sent ? 'sent' : 'failed', exitCode: result.exitCode };
}

async function notifyLiveQueueProgress(root, queue, task, event, options = {}, runId = null) {
  if (!options.progressNotifyCommand || !task?.source?.channel || !task?.source?.target) {
    return { outcome: 'not_configured' };
  }
  const key = `${event.phase}:${event.status}`;
  if (!LIVE_PROGRESS_MILESTONES.has(key)) return { outcome: 'not_a_milestone' };
  if (options.progressDetail !== true) {
    if (!LIVE_PROGRESS_ESSENTIAL.has(key)) return { outcome: 'not_a_milestone' };
    // A continuation run of the same task is not news; the summary covers it.
    if (key === 'queue:activated' && event.continuation === true) return { outcome: 'not_a_milestone' };
  }
  // Heartbeats restart at 1 for every dispatch attempt, so the attempt is
  // part of their key; otherwise a retry's heartbeats count as already sent.
  const detail = event.heartbeat !== undefined
    ? `${event.attempt ?? 0}-${event.heartbeat}`
    : event.checkpointFile !== undefined ? `${event.checkpointFile}${event.checkpointStatus ? `-${event.checkpointStatus}` : ''}`
      : event.attempt ?? event.commandIndex ?? event.checkpointId ?? '';
  const safeKey = sanitizeFileSegment(`${event.phase}-${event.status}-${detail}`);
  // Milestones are deduplicated per run: a requeued or continued task starts
  // a new run whose progress must be sent again.
  const ledgerDir = path.join(taskRuntimeDirFor(root, queue, task.id), 'progress_notifications');
  const runSuffix = runId ? `--run-${sanitizeFileSegment(runId).slice(0, 80)}` : '';
  const ledgerFile = path.join(ledgerDir, `${safeKey}${runSuffix}.json`);
  // Only a successful delivery suppresses a resend; a failed attempt is
  // recorded in the same file but leaves the milestone retryable.
  const previous = await readJson(ledgerFile).catch(() => null);
  if (previous?.outcome === 'sent') return { outcome: 'already_notified', file: path.relative(root, ledgerFile) };
  const message = liveProgressMessage(queue, task, event, await installedQueueLanguage(root, queue, options.language ?? 'zh'));
  const result = await runCommand(`${options.progressNotifyCommand} ${shellQuote(message)}`, {
    cwd: root,
    timeoutMs: Math.min(options.progressNotifyTimeoutMs ?? 60 * 1000, MAX_TIMER_MS),
    env: {
      ...process.env,
      LOOP_NOTIFICATION_SOURCE: JSON.stringify(task.source),
      LOOP_PROGRESS_EVENT: JSON.stringify(event),
      LOOP_PROGRESS_TASK_ID: task.id,
      LOOP_PROGRESS_QUEUE: queue
    }
  });
  await writeJson(ledgerFile, {
    version: 1,
    taskId: task.id,
    queue,
    event,
    message,
    attemptedAt: new Date().toISOString(),
    outcome: result.exitCode === 0 ? 'sent' : 'failed',
    exitCode: result.exitCode,
    stderr: trimTail(result.stderr, 1000)
  });
  return { outcome: result.exitCode === 0 ? 'sent' : 'failed', file: path.relative(root, ledgerFile) };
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

export function loopRepairPlan(run) {
  const findings = (run?.checks ?? []).filter((check) => !check.ok).map((check) => {
    if (check.type === 'json-value') {
      return {
        checkId: check.id,
        kind: check.drift?.kind ?? 'configuration_drift',
        file: check.file,
        pointer: check.pointer,
        expected: check.expected,
        actual: check.actual,
        confidence: check.drift?.readError ? 'high' : 'medium',
        requiresHumanReview: true,
        suggestedNext: check.drift?.reviewHint
      };
    }
    return {
      checkId: check.id,
      kind: check.type === 'files' ? 'missing_files' : 'command_failure',
      requiresHumanReview: true,
      suggestedNext: 'Inspect the failed check evidence and update the system or check only after confirming the intended state.'
    };
  });
  return {
    version: 1,
    mode: 'loop_repair_plan',
    generatedAt: new Date().toISOString(),
    loopId: run?.loopId ?? null,
    sourceRun: run?.runPath ?? null,
    sourceOutcome: run?.outcome ?? null,
    status: findings.length === 0 ? 'no_repairs_needed' : 'review_required',
    readOnly: true,
    autoApply: false,
    findings
  };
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

export async function summarizeLoopRuns(root, options = {}) {
  await reconcileProjectGates(root, options.queue ? { queue: options.queue } : {});
  const ids = await targetRuntimeIds(root, options);
  const summaries = [];
  for (const id of ids) {
    const entries = await recentRuns(root, id, { limit: options.limit ?? 20 });
    const readable = entries.filter((entry) => entry.run && runMatchesTarget(entry.run, id, options));
    const counts = {};
    const durations = [];
    const failures = [];
    for (const entry of readable) {
      const run = entry.run;
      const status = run.status ?? run.outcome ?? 'unknown';
      counts[status] = (counts[status] ?? 0) + 1;
      const duration = Number.isFinite(run.durationMs)
        ? run.durationMs
        : Date.parse(run.finishedAt ?? '') - Date.parse(run.startedAt ?? '');
      if (Number.isFinite(duration) && duration >= 0) durations.push(duration);
      if (isFailureRun(run)) failures.push(failureSummary(entry.file, run));
    }
    summaries.push({
      id,
      inspectedRuns: entries.length,
      readableRuns: readable.length,
      unreadableRuns: entries.filter((entry) => entry.readError).length,
      skippedRuns: entries.filter((entry) => entry.run && !runMatchesTarget(entry.run, id, options)).length,
      counts,
      successRate: readable.length ? Number(((successCount(readable) / readable.length) * 100).toFixed(1)) : null,
      averageDurationMs: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
      latestRun: readable[readable.length - 1]?.file ?? null,
      latestStatus: readable[readable.length - 1]?.run?.status ?? readable[readable.length - 1]?.run?.outcome ?? null,
      recentFailures: failures.slice(-5).reverse()
    });
  }
  return summaries;
}

function runMatchesTarget(run, id, options) {
  if (options.queue) return run.queue === id || (!run.outcome && run.status && run.loopId === id);
  if (options.id) return run.loopId === id && Boolean(run.outcome);
  return true;
}

async function targetRuntimeIds(root, options) {
  if (options.id) return [normalizeLoopId(options.id)];
  if (options.queue) return [normalizeLoopId(options.queue)];
  const dir = path.join(root, 'runtime', 'loops');
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory() && runtimeQueueDir(entry.name, dir)).map((entry) => entry.name).sort();
  } catch {
    return [];
  }
}

function isFailureRun(run) {
  if (run.outcome) return run.outcome !== 'success' || run.breaker?.escalated;
  if (run.status) return !['completed', 'empty'].includes(run.status);
  return false;
}

function successCount(entries) {
  return entries.filter((entry) => {
    const run = entry.run;
    if (run.outcome) return run.outcome === 'success' && !run.breaker?.escalated;
    if (run.status) return ['completed', 'empty'].includes(run.status);
    return false;
  }).length;
}

function failureSummary(file, run) {
  const failedChecks = Array.isArray(run.checks)
    ? run.checks.filter((check) => !check.ok).map((check) => ({
      id: check.id,
      exitCode: check.exitCode ?? null,
      missing: check.missing ?? null
    }))
    : [];
  return {
    file,
    runId: run.runId ?? null,
    status: run.status ?? run.outcome ?? 'unknown',
    reason: run.failureSignature
      ?? run.runtimeError
      ?? run.breaker?.reason
      ?? run.verification?.find?.((item) => item.result?.exitCode !== 0)?.result?.stderr?.split('\n').find(Boolean)
      ?? run.dispatch?.stderr?.split('\n').find(Boolean)
      ?? null,
    failedChecks
  };
}

export async function doctorReport(root, options = {}) {
  const checks = [];
  const add = (id, level, ok, detail = null) => checks.push({ id, level, ok, detail });
  add('root-exists', 'fail', await exists(root), root);
  const configsDir = path.join(root, 'configs', 'loops');
  add('configs-dir', 'warn', await exists(configsDir), path.relative(root, configsDir));
  const runtimeDir = path.join(root, 'runtime', 'loops');
  add('runtime-dir', 'warn', await exists(runtimeDir), path.relative(root, runtimeDir));
  const gateSpecs = new Map((await projectSpecs(root)).map((spec) => [spec.project, spec]));
  const gateQueues = [...new Set([...gateSpecs.values()].flatMap((spec) => (spec.queues ?? []).map((item) => item.queue)))];
  for (const queue of gateQueues) {
    const gatesDir = path.join(queueDirFor(root, queue), 'human-input', 'gates');
    for (const file of await listJson(gatesDir)) {
      const gate = await readJson(path.join(gatesDir, file));
      if (gate.status !== 'waiting_for_human') continue;
      const invalid = !gate.project_id || !gate.contract_hash || !Array.isArray(gate.requirement_ids)
        ? { code: 'missing_structured_project_context' }
        : gateInvalidity(gate, gateSpecs.get(gate.project_id), await gateBacklog(root, gateSpecs.get(gate.project_id)));
      add(`human-gate:${gate.gate_id}`, 'fail', !invalid, invalid ?? {
        project_id: gate.project_id,
        contract_version: gate.contract_version,
        milestone_id: gate.milestone_id,
        requirement_ids: gate.requirement_ids
      });
    }
  }
  try {
    const steps = await listSteps(root);
    const invalid = steps.filter((step) => step.version !== 2 || !step.step_id || !step.input_fingerprint || !['llm', 'tool', 'effect'].includes(step.kind));
    const reconciliation = steps.filter((step) => step.status === 'unknown' || step.reconciliation?.required);
    add('execution-ledger', 'fail', invalid.length === 0, { schema_version: 2, steps: steps.length, invalid: invalid.map((step) => step.step_id), reconciliation_required: reconciliation.map((step) => step.step_id) });
    if (reconciliation.length) add('execution-ledger:reconciliation', 'warn', false, `${reconciliation.length} step(s) require evidence-backed reconciliation`);
  } catch (error) {
    add('execution-ledger', 'fail', false, error instanceof Error ? error.message : String(error));
  }
  const evidenceFile = path.join(root, '.production-evidence', 'evidence.json');
  if (await exists(evidenceFile)) {
    try { const evidence = await readAndVerifyEvidence(evidenceFile); add('production-evidence', 'fail', evidence.verification.valid && evidence.report.passed, { schema_version: evidence.report.schema_version, integrity: evidence.verification.valid, passed: evidence.report.passed, digest: evidence.report.integrity?.digest }); }
    catch (error) { add('production-evidence', 'fail', false, error instanceof Error ? error.message : String(error)); }
  } else add('production-evidence', 'warn', false, '.production-evidence/evidence.json not generated');

  const loopConfigs = await configFilesFromArgs(root, []);
  add('loop-configs-found', 'warn', loopConfigs.length > 0, `${loopConfigs.length} loop config(s)`);
  for (const file of loopConfigs) {
    try {
      const { spec } = await loadSpec(root, file);
      const state = await loadState(root, spec);
      const latest = await latestMatchingRun(root, spec.id, (run) => run.loopId === spec.id);
      add(`loop:${spec.id}`, 'fail', state.version === 1 && state.loopId === spec.id, {
        config: file,
        level: spec.level,
        mode: spec.mode,
        checks: spec.checks.length,
        latestRun: latest?.file ?? null,
        latestOutcome: latest?.run?.outcome ?? null,
        consecutiveFailures: state.consecutiveFailures ?? 0,
        paused: Boolean(state.paused)
      });
      if (latest?.run && isFailureRun(latest.run)) {
        add(`loop:${spec.id}:latest`, 'warn', false, failureSummary(latest.file, latest.run));
      }
    } catch (err) {
      add(`loop-config:${file}`, 'fail', false, err instanceof Error ? err.message : String(err));
    }
  }

  const queueConfigs = await queueConfigFiles(root);
  add('queue-configs-found', 'warn', queueConfigs.length > 0, `${queueConfigs.length} queue config(s)`);
  for (const file of queueConfigs) {
    try {
      const config = await loadQueueConfig(root, file);
      const optionsForQueue = mergeQueueOptions(config, {});
      const status = await queueStatus(root, optionsForQueue.queue);
      add(`queue:${optionsForQueue.queue}`, 'fail', true, {
        config: file,
        dispatcher: optionsForQueue.dispatcher ?? null,
        preflightConfig: optionsForQueue.preflightConfig ?? null,
        status
      });
      if (config.scheduler?.required === true && status.queued > 0) {
        const schedulerState = await readQueueSchedulerState(root, optionsForQueue.queue);
        const heartbeatMaxAgeMs = parseScheduleDurationMs(
          config.scheduler.heartbeatMaxAge ?? '5m',
          'scheduler.heartbeatMaxAge'
        );
        const generatedAtMs = Date.parse(schedulerState?.generatedAt ?? '');
        const ageMs = Number.isFinite(generatedAtMs) ? Math.max(0, Date.now() - generatedAtMs) : null;
        const healthy = ageMs !== null && ageMs <= heartbeatMaxAgeMs;
        add(`queue:${optionsForQueue.queue}:scheduler-heartbeat`, 'fail', healthy, {
          code: healthy ? 'scheduler_healthy' : 'scheduler_missing',
          queued: status.queued,
          state: path.relative(root, queueSchedulerStatePath(root, optionsForQueue.queue)),
          generatedAt: schedulerState?.generatedAt ?? null,
          ageMs,
          heartbeatMaxAgeMs
        });
      }
      if (status.locked) add(`queue:${optionsForQueue.queue}:lock`, 'warn', false, status.lockExpiresAt);
      if (status.active > 0) add(`queue:${optionsForQueue.queue}:active`, 'warn', false, `${status.active} active task(s)`);
      if (status.failed > 0) add(`queue:${optionsForQueue.queue}:failed`, 'warn', false, `${status.failed} failed task(s)`);
      if (optionsForQueue.worktree?.enabled) {
        const cleanup = await codeWorktreeCleanupPlan(root, optionsForQueue.queue, {
          config: optionsForQueue,
          limit: options.limit ?? 10
        });
        if (cleanup.missingWorktrees.length > 0) {
          add(`queue:${optionsForQueue.queue}:worktree-missing`, 'warn', false, cleanup.missingWorktrees);
        }
        if (cleanup.orphanWorktrees.length > 0) {
          add(`queue:${optionsForQueue.queue}:worktree-orphans`, 'warn', false, cleanup.orphanWorktrees);
        }
        if (cleanup.unexportedDirty.length > 0) {
          add(`queue:${optionsForQueue.queue}:worktree-unexported`, 'warn', false, cleanup.unexportedDirty);
        }
        if (cleanup.rejectedPatches.length > 0) {
          add(`queue:${optionsForQueue.queue}:patch-rejected`, 'warn', false, cleanup.rejectedPatches);
        }
      }
    } catch (err) {
      add(`queue-config:${file}`, 'fail', false, err instanceof Error ? err.message : String(err));
    }
  }

  // Projects not advancing item by item (a warning: the project still runs).
  try {
    for (const entry of await projectRelayAdvice(root)) add(`project:${entry.project}:${entry.code}`, 'warn', false, entry);
  } catch (err) {
    add('project-relay-advice', 'warn', false, err instanceof Error ? err.message : String(err));
  }

  const summaries = await summarizeLoopRuns(root, { limit: options.limit ?? 10 });
  return {
    version: 1,
    root,
    generatedAt: new Date().toISOString(),
    ok: checks.every((check) => check.ok || check.level === 'warn'),
    failCount: checks.filter((check) => !check.ok && check.level === 'fail').length,
    warnCount: checks.filter((check) => !check.ok && check.level === 'warn').length,
    checks,
    summaries
  };
}

async function latestMatchingRun(root, id, predicate) {
  const entries = await recentRuns(root, id, { limit: 50 });
  for (const entry of entries.slice().reverse()) {
    if (entry.run && predicate(entry.run)) return entry;
  }
  return null;
}

async function queueConfigFiles(root) {
  const dir = path.join(root, 'configs', 'loops', 'queues');
  try {
    return (await readdir(dir))
      .filter((file) => file.endsWith('.json'))
      .sort()
      .map((file) => path.join('configs', 'loops', 'queues', file));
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

export async function initQueueConfig(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const templatesDir = path.join(PACKAGE_ROOT, 'templates');
  const configsDir = path.join(root, 'configs', 'loops', 'queues');
  await mkdir(configsDir, { recursive: true });
  await ensureQueueDirs(root, normalized);
  await initWorkspace(root, { force: false });
  const target = path.join(configsDir, `${normalized}.json`);
  if (!(await exists(target)) || options.force) {
    const template = await readJson(path.join(templatesDir, 'queue-runner.json'));
    await writeJson(target, {
      ...template,
      queue: normalized,
      dispatcher: template.dispatcher ?? 'node scripts/dispatch-task.mjs'
    });
  }
  return path.relative(root, target);
}

export async function initCodeQueueConfig(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const templatesDir = path.join(PACKAGE_ROOT, 'templates');
  const configsDir = path.join(root, 'configs', 'loops', 'queues');
  await mkdir(configsDir, { recursive: true });
  await ensureQueueDirs(root, normalized);
  await initWorkspace(root, { force: false });
  const target = path.join(configsDir, `${normalized}.json`);
  if (!(await exists(target)) || options.force) {
    const template = await readJson(path.join(templatesDir, 'code-worktree-queue.json'));
    await writeJson(target, {
      ...template,
      queue: normalized,
      worktree: {
        ...template.worktree,
        baseDir: path.join('runtime', 'loops', normalized, 'worktrees'),
        branchPrefix: `loop/${normalized}`
      }
    });
  }
  return path.relative(root, target);
}

export async function packageFileSizeSummary() {
  const files = [];
  async function walk(dir) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else {
        const s = await stat(full);
        files.push({ file: path.relative(PACKAGE_ROOT, full), bytes: s.size });
      }
    }
  }
  await walk(PACKAGE_ROOT);
  return files.sort((a, b) => a.file.localeCompare(b.file));
}

export function queueDirFor(root, queue) {
  return runtimeDirFor(root, queue);
}

export function queueSubdirFor(root, queue, subdir) {
  return path.join(queueDirFor(root, queue), subdir);
}

export async function ensureQueueDirs(root, queue) {
  normalizeLoopId(queue);
  await Promise.all(['inbox', 'active', 'waiting', 'done', 'failed', 'runs', 'canceled', 'tasks']
    .map((subdir) => mkdir(queueSubdirFor(root, queue, subdir), { recursive: true })));
}

const PARKED_WAIT_KINDS = new Set(['human_input', 'external_condition']);

function normalizeParkPolicy(value = {}) {
  const positive = (input, fallback) => Number.isFinite(Number(input)) && Number(input) > 0 ? Number(input) : fallback;
  return {
    timeoutMs: positive(value.timeoutMs, 24 * 60 * 60 * 1000),
    reminderIntervalMs: positive(value.reminderIntervalMs, 60 * 60 * 1000),
    escalationIntervalMs: positive(value.escalationIntervalMs, 24 * 60 * 60 * 1000),
    maxReminders: Math.max(0, Number.isInteger(Number(value.maxReminders)) ? Number(value.maxReminders) : 3)
  };
}

export async function parkQueueTask(root, options = {}) {
  const queue = normalizeLoopId(options.queue);
  const taskId = safeTaskId(options.taskId);
  const kind = String(options.kind ?? 'external_condition');
  if (!PARKED_WAIT_KINDS.has(kind)) throw new Error(`Unsupported wait kind: ${kind}`);
  // Under the gate lock like every other task move tied to a wait (cancel,
  // requeue, reply, the runner's final move): nothing lands mid-move.
  return withGateLock(root, queue, () => parkQueueTaskLocked(root, queue, taskId, kind, options));
}

async function parkQueueTaskLocked(root, queue, taskId, kind, options) {
  const found = await findTaskFile(root, queue, taskId, ['inbox', 'active', 'waiting', 'failed']);
  if (!found) throw new Error(`Task not found: ${taskId}`);
  const task = await readJson(found.file);
  if (found.subdir === 'waiting' && task.parked?.state) return { outcome: 'already_parked', task, file: path.relative(root, found.file) };
  const now = options.now ? new Date(options.now) : new Date();
  if (!Number.isFinite(now.getTime())) throw new Error(`Invalid park time: ${options.now}`);
  const waitId = options.waitId ? normalizeLoopId(options.waitId) : `${taskId}.${isoStamp(now)}`;
  const parked = {
    version: 2,
    wait_id: waitId,
    kind,
    state: kind === 'human_input' ? 'waiting_for_human' : 'external_condition_wait',
    reason: String(options.reason ?? 'Waiting for an external condition.'),
    parked_at: now.toISOString(),
    policy: normalizeParkPolicy(options.policy),
    reminder_count: 0,
    escalation_count: 0,
    last_notification_at: null,
    recovery: {
      verification_required: true,
      signal_sha256: null,
      verified_at: null
    },
    execution_boundary: {
      key: String(options.executionKey ?? waitId),
      action_executed: Boolean(options.actionExecuted),
      resumed_at: null
    },
    authorization: options.authorization ?? task.parked?.authorization ?? null
  };
  const waitingFile = path.join(queueSubdirFor(root, queue, 'waiting'), path.basename(found.file));
  if (path.resolve(found.file) !== path.resolve(waitingFile)) await rename(found.file, waitingFile);
  await writeJson(waitingFile, { ...task, status: 'parked', parked });
  if (found.subdir === 'active') await requestTaskStop(root, queue, taskId, 'operator_park');
  return { outcome: 'parked', task: { ...task, status: 'parked', parked }, file: path.relative(root, waitingFile) };
}

function parkedDisplayState(parked, now = Date.now()) {
  if (!parked) return 'waiting';
  const timedOut = now >= Date.parse(parked.parked_at) + Number(parked.policy?.timeoutMs ?? Infinity);
  if (timedOut || Number(parked.escalation_count ?? 0) > 0) return 'timed_out_or_escalated';
  return parked.state ?? (parked.kind === 'human_input' ? 'waiting_for_human' : 'external_condition_wait');
}

export async function tickParkedTasks(root, options = {}) {
  const queue = normalizeLoopId(options.queue);
  await reconcileProjectGates(root, { queue });
  const now = options.now ? new Date(options.now) : new Date();
  if (!Number.isFinite(now.getTime())) throw new Error(`Invalid tick time: ${options.now}`);
  if (!options.notifyCommand && !options.dryRun) throw new Error('queue-wait-tick requires --notify-command unless --dry-run is used.');
  const evidenceDir = path.join(queueDirFor(root, queue), 'wait-notifications');
  await mkdir(evidenceDir, { recursive: true });
  const results = [];
  for (const file of await listJson(queueSubdirFor(root, queue, 'waiting'))) {
    const full = path.join(queueSubdirFor(root, queue, 'waiting'), file);
    let task;
    try {
      task = await readJson(full);
    } catch (error) {
      // One corrupt waiting file must not stop reminders for the others;
      // queueStatus quarantines it.
      if (error?.code !== 'ENOENT') results.push({ taskId: null, file: path.relative(root, full), outcome: 'unreadable', error: error instanceof Error ? error.message : String(error) });
      continue;
    }
    if (!task?.parked?.wait_id) continue;
    const parked = task.parked;
    const policy = normalizeParkPolicy(parked.policy);
    const elapsed = now.getTime() - Date.parse(parked.parked_at);
    const lastAt = parked.last_notification_at ? Date.parse(parked.last_notification_at) : 0;
    const notificationElapsed = lastAt ? now.getTime() - lastAt : Infinity;
    const timedOut = elapsed >= policy.timeoutMs;
    const type = timedOut && notificationElapsed >= policy.escalationIntervalMs
      ? 'escalation'
      : Number(parked.reminder_count ?? 0) < policy.maxReminders && notificationElapsed >= policy.reminderIntervalMs
        ? 'reminder'
        : null;
    if (!type) {
      results.push({ taskId: task.id, waitId: parked.wait_id, outcome: 'throttled', state: parkedDisplayState(parked, now.getTime()) });
      continue;
    }
    const sequence = type === 'reminder' ? Number(parked.reminder_count ?? 0) + 1 : Number(parked.escalation_count ?? 0) + 1;
    const evidenceFile = path.join(evidenceDir, `${safeTaskId(task.id)}.${normalizeLoopId(parked.wait_id)}.${type}.${sequence}.json`);
    if (await exists(evidenceFile)) {
      results.push({ taskId: task.id, waitId: parked.wait_id, outcome: 'already_notified', type, sequence });
      continue;
    }
    const message = `Loop task parked (${parked.kind}): ${task.title}\nreason: ${parked.reason}\nstate: ${timedOut ? 'timed_out_or_escalated' : parked.state}\nwait: ${parked.wait_id}`;
    if (options.dryRun) {
      results.push({ taskId: task.id, waitId: parked.wait_id, outcome: 'dry_run', type, sequence, message });
      continue;
    }
    // Claim the sequence before the external send. After a crash, a later tick
    // observes this durable boundary and will not duplicate the notification.
    await writeJson(evidenceFile, { version: 1, queue, task_id: task.id, wait_id: parked.wait_id, type, sequence, status: 'sending', claimed_at: now.toISOString() });
    const result = await runCommand(`${options.notifyCommand} ${shellQuote(message)}`, { cwd: root, timeoutMs: options.timeoutMs ?? 60_000 });
    if (result.exitCode !== 0) {
      await writeJson(evidenceFile, { version: 1, queue, task_id: task.id, wait_id: parked.wait_id, type, sequence, status: 'failed', attempted_at: now.toISOString(), result: compactCommandResult(result) });
      results.push({ taskId: task.id, waitId: parked.wait_id, outcome: 'failed', type, result: compactCommandResult(result) });
      continue;
    }
    const nextParked = {
      ...parked,
      policy,
      state: timedOut ? 'timed_out_or_escalated' : parked.state,
      reminder_count: Number(parked.reminder_count ?? 0) + (type === 'reminder' ? 1 : 0),
      escalation_count: Number(parked.escalation_count ?? 0) + (type === 'escalation' ? 1 : 0),
      last_notification_at: now.toISOString()
    };
    await writeJson(evidenceFile, { version: 1, queue, task_id: task.id, wait_id: parked.wait_id, type, sequence, status: 'sent', notified_at: now.toISOString(), result: compactCommandResult(result) });
    // The send ran outside any lock: the task may have been canceled,
    // resumed, answered or re-parked meanwhile. Record the reminder under the
    // gate lock, re-reading the task, and only if it still waits on this wait.
    const recorded = await withGateLock(root, queue, async () => {
      const current = await readJson(full).catch((error) => {
        if (error?.code === 'ENOENT') return null;
        throw error;
      });
      if (current?.parked?.wait_id !== parked.wait_id) return false;
      const currentParked = current.parked;
      await writeJson(full, {
        ...current,
        parked: {
          ...currentParked,
          policy,
          state: timedOut ? 'timed_out_or_escalated' : currentParked.state,
          reminder_count: Math.max(Number(currentParked.reminder_count ?? 0), nextParked.reminder_count),
          escalation_count: Math.max(Number(currentParked.escalation_count ?? 0), nextParked.escalation_count),
          last_notification_at: now.toISOString()
        }
      });
      return true;
    });
    if (!recorded) {
      results.push({ taskId: task.id, waitId: parked.wait_id, outcome: 'sent', taskMoved: true, type, sequence, evidence: path.relative(root, evidenceFile) });
      continue;
    }
    results.push({ taskId: task.id, waitId: parked.wait_id, outcome: 'sent', type, sequence, evidence: path.relative(root, evidenceFile) });
  }
  return { queue, inspected: results.length, sent: results.filter((item) => item.outcome === 'sent').length, failed: results.filter((item) => item.outcome === 'failed').length, results };
}

export async function resumeParkedTask(root, options = {}) {
  const queue = normalizeLoopId(options.queue);
  const taskId = safeTaskId(options.taskId);
  if (!options.verified || typeof options.recoverySignal !== 'string' || !options.recoverySignal.trim()) {
    throw new Error('queue-wait-resume requires --verified and --recovery-signal.');
  }
  // Under the gate lock, closing the gate the task waited on: the operator
  // verified recovery, so the next notify pass must not park it again and a
  // late reply is refused (gate_not_waiting), as with queue-requeue.
  return withGateLock(root, queue, () => resumeParkedTaskLocked(root, queue, taskId, options));
}

async function resumeParkedTaskLocked(root, queue, taskId, options) {
  const found = await findTaskFile(root, queue, taskId, ['waiting', 'inbox']);
  if (!found) throw new Error(`Parked task not found: ${taskId}`);
  const task = await readJson(found.file);
  if (found.subdir === 'inbox' && task.parked?.execution_boundary?.resumed_at) {
    return { outcome: 'already_resumed', task, file: path.relative(root, found.file) };
  }
  if (!task.parked?.wait_id) throw new Error(`Task is not parked: ${taskId}`);
  const signalSha256 = createHash('sha256').update(options.recoverySignal.trim()).digest('hex');
  const now = options.now ? new Date(options.now) : new Date();
  const resumed = {
    ...task.parked,
    state: 'runnable',
    recovery: { ...task.parked.recovery, signal_sha256: signalSha256, verified_at: now.toISOString() },
    execution_boundary: { ...task.parked.execution_boundary, resumed_at: now.toISOString() }
  };
  const inboxFile = path.join(queueSubdirFor(root, queue, 'inbox'), path.basename(found.file));
  if (path.resolve(found.file) !== path.resolve(inboxFile)) await rename(found.file, inboxFile);
  const closedGates = await closeWaitingGatesForTask(root, queue, task.id ?? taskId, 'superseded', 'operator_resume');
  await archiveHumanReviewDecision(root, queue, task.id ?? taskId, now.toISOString());
  const requeued = { ...task, status: 'queued', parked: resumed, requeuedAt: now.toISOString(), requeuedFrom: 'waiting', supersedeClearedAt: new Date().toISOString() };
  delete requeued.waitingGateId;
  delete requeued.waitKind;
  delete requeued.waitingSince;
  await writeJson(inboxFile, requeued);
  return { outcome: 'verified_and_requeued', signalSha256, task: { ...task, status: 'queued', parked: resumed }, file: path.relative(root, inboxFile), ...(closedGates.length ? { closedGates } : {}) };
}

export function taskIdForTitle(title, date = new Date()) {
  const slug = (title || 'task')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'task';
  return `${isoStamp(date)}_${slug}`;
}

function normalizeProjectId(id) {
  return normalizeLoopId(id);
}

function projectRuntimeDirFor(root, project) {
  return path.join(root, 'runtime', 'loops', 'projects', normalizeProjectId(project));
}

function projectConfigPathFor(root, project) {
  return path.join(root, 'configs', 'loops', 'projects', `${normalizeProjectId(project)}.json`);
}

function projectContractVersion(spec) {
  return spec.contractVersion ?? spec.contract_version ?? spec.schemaVersion ?? null;
}

function projectContractHash(spec) {
  return createHash('sha256').update(JSON.stringify(spec)).digest('hex');
}

async function projectSpecs(root) {
  const dir = path.join(root, 'configs', 'loops', 'projects');
  const specs = [];
  for (const file of await listJson(dir)) {
    try {
      const spec = await readJson(path.join(dir, file));
      if (spec?.project) specs.push(spec);
    } catch { /* doctor reports malformed project files through its normal config checks */ }
  }
  return specs;
}

function acceptedTerminalRecord(record) {
  if (!record || typeof record !== 'object') return false;
  const accepted = record.status === 'accepted' || record.terminalState?.accepted === true || record.terminalAccepted === true;
  const unmet = Array.isArray(record.unmet) ? record.unmet : [];
  const blockers = Array.isArray(record.blockers) ? record.blockers : [];
  return accepted && unmet.length === 0 && blockers.length === 0;
}

async function projectAcceptanceRecord(root, spec) {
  const configuredAcceptanceLedger = spec?.acceptanceLedger ?? spec?.ledger;
  const configuredTerminalContract = spec?.terminalContract;
  const configured = configuredAcceptanceLedger ?? configuredTerminalContract;
  if (!configured) return null;
  try {
    const kind = configuredAcceptanceLedger ? 'project acceptance ledger' : 'project terminal contract';
    const file = path.resolve(root, safeRelativePath(configured, kind));
    const record = await readJson(file);
    return { file, record, source: configuredAcceptanceLedger ? 'acceptance_ledger' : 'terminal_contract' };
  } catch {
    return null;
  }
}

async function projectTerminalAccepted(root, spec) {
  const acceptance = await projectAcceptanceRecord(root, spec);
  return acceptedTerminalRecord(acceptance?.record);
}

const backlogIdPattern = (id) => new RegExp(`(^|[^A-Za-z0-9_-])${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^A-Za-z0-9_-]|$)`);
const embeddedBacklogIds = (specs) => new Set(specs.flatMap((spec) => (spec.backlog ?? []).map((item) => String(item?.id ?? '')).filter(Boolean)));
const matchBacklogIds = (ids, text) => [...ids].filter((id) => backlogIdPattern(id).test(text));

// Items a checkpoint mentions anywhere, next action included, among the
// embedded backlogs: only to tell which project it is about.
function requirementIdsFromCheckpoint(checkpoint, specs) {
  const explicit = checkpoint?.requirement_ids ?? checkpoint?.requirementIds;
  if (Array.isArray(explicit)) return [...new Set(explicit.map(String))];
  const text = JSON.stringify({
    milestone_id: checkpoint?.milestone_id,
    blockers: checkpoint?.blockers,
    next_action: checkpoint?.next_action
  });
  return matchBacklogIds(embeddedBacklogIds(specs), text);
}

// An id read from a backlog file is matched in prose only when it looks like
// an identifier (a letter and a digit, or a separator: "PAY-01", "CW-06.3");
// "2", "tests" or "deploy" appear in ordinary sentences.
const identifierLike = (id) => /[A-Za-z]/.test(id) && /[0-9._-]/.test(id) && id.length >= 3;

// The backlog items a checkpoint's gate is about, within the gate's own
// project: the ids it lists, else the items its blockers, deferred gates and
// milestone name. Its next action is where the work goes next, not what is
// blocked: an item named only there stays available as safe work (counting
// it stopped projects for a future authorization while that very item was the
// safe next step). Items come from the embedded backlog and the backlog files
// (the checkpoint's own included); an unreadable file adds none.
async function gateRequirementIds(root, checkpoint, spec) {
  const explicit = checkpoint?.requirement_ids ?? checkpoint?.requirementIds;
  if (Array.isArray(explicit)) return [...new Set(explicit.map(String))];
  if (!spec || !checkpoint) return [];
  const sources = { milestone_id: checkpoint.milestone_id, blockers: checkpoint.blockers, deferred_gates: checkpoint.deferred_gates };
  if (!Object.values(sources).some((value) => value !== undefined && value !== null && !(Array.isArray(value) && value.length === 0))) return [];
  const text = JSON.stringify(sources);
  const ids = new Set((spec.backlog ?? []).map((item) => String(item?.id ?? '')).filter(Boolean));
  for (const item of await projectBacklogItems(root, spec, checkpoint).catch(() => [])) {
    const id = String(item?.id ?? '');
    if (identifierLike(id)) ids.add(id);
  }
  return matchBacklogIds(ids, text);
}

// A project is mentioned only as a whole token: "ui" must not match "build".
// Project ids are [A-Za-z0-9._-], so neighbouring id characters (or a
// trailing dot followed by one) mean the name is part of another word.
function projectNameMentioned(text, project) {
  const name = String(project ?? '').toLowerCase();
  if (!name) return false;
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9_-])${escaped}(?![a-z0-9_-]|\\.[a-z0-9])`, 'i').test(text);
}

function inferProjectSpec(task, checkpoint, specs, requirementIds = []) {
  const explicit = checkpoint?.project_id
    ?? checkpoint?.projectId
    ?? checkpoint?.project_completion?.project
    ?? checkpoint?.projectCompletion?.project
    ?? task?.project_id
    ?? task?.projectId;
  if (explicit) return specs.find((spec) => spec.project === explicit) ?? null;
  const text = `${task?.title ?? ''}\n${task?.body ?? ''}`.toLowerCase();
  const candidates = specs.map((spec) => ({
    spec,
    requirementMatches: requirementIds.filter((id) => (spec.backlog ?? []).some((item) => item.id === id)).length,
    nameMatch: projectNameMentioned(text, spec.project) ? 1 : 0
  })).filter((item) => item.requirementMatches > 0 || item.nameMatch > 0)
    .sort((a, b) => b.requirementMatches - a.requirementMatches || b.nameMatch - a.nameMatch || b.spec.project.length - a.spec.project.length);
  return candidates[0]?.spec ?? null;
}

async function gateProjectMetadata(root, task, checkpoint) {
  const specs = await projectSpecs(root);
  // The project is told as before; the gated items are then looked up in
  // that project's backlogs only.
  const spec = inferProjectSpec(task, checkpoint, specs, requirementIdsFromCheckpoint(checkpoint, specs));
  return {
    project_id: spec?.project ?? null,
    contract_version: spec ? projectContractVersion(spec) : null,
    contract_hash: spec ? projectContractHash(spec) : null,
    milestone_id: checkpoint?.milestone_id ?? checkpoint?.checkpoint_id ?? null,
    requirement_ids: await gateRequirementIds(root, checkpoint, spec)
  };
}

// Raising and reconciling a gate must bind it to the same project: reconcile
// resolves the project with projectSpecForCheckpoint (which also reads
// backlogSource files), so raising does too and stamps that project's
// contract. Before, a gate of a backlogSource-only project was raised with no
// project and no contract version, then canceled as stale_contract.
async function boundGateMetadata(root, specs, task, checkpoint) {
  const metadata = await gateProjectMetadata(root, task, checkpoint);
  const spec = await projectSpecForCheckpoint(root, specs, metadata.project_id, checkpoint) ?? null;
  if (!spec || spec.project === metadata.project_id) return { metadata, spec };
  // Bound to another project: the gated items are that project's.
  return {
    spec,
    metadata: {
      ...metadata, project_id: spec.project, contract_version: projectContractVersion(spec), contract_hash: projectContractHash(spec),
      requirement_ids: await gateRequirementIds(root, checkpoint, spec)
    }
  };
}

// Requirements live in the embedded backlog and/or an external backlog file
// (backlogSource). Reading only spec.backlog treated every requirement of a
// backlogSource project as missing and canceled its gates.
async function gateBacklog(root, spec) {
  const embedded = Array.isArray(spec?.backlog) ? spec.backlog : [];
  const external = spec ? await projectBacklogItems(root, spec) : [];
  return { items: [...embedded, ...external], known: embedded.length > 0 || external.length > 0 };
}

function gateInvalidity(gate, spec, backlogView = { items: spec?.backlog ?? [], known: Array.isArray(spec?.backlog) }) {
  // Human-input gates may be task-scoped and intentionally have no project
  // binding. Project reconciliation must leave those gates alone; only a gate
  // that explicitly names a missing project is stale project state.
  if (!spec) return gate.project_id
    ? { code: 'project_not_found', status: 'superseded' }
    : null;
  const backlog = new Map(backlogView.items.map((item) => [String(item.id), item]));
  // An unreadable backlog is not evidence that a requirement was removed.
  for (const id of backlogView.known ? (gate.requirement_ids ?? []) : []) {
    const requirement = backlog.get(String(id));
    if (!requirement) return { code: 'requirement_not_found', requirement_id: id, status: 'superseded' };
    if (requirement.required === false || ['out_of_scope', 'canceled_by_owner'].includes(requirement.status) || requirement.disposition === 'canceled_by_owner') {
      return {
        code: requirement.disposition === 'canceled_by_owner' ? 'canceled_by_owner' : 'requirement_not_required',
        requirement_id: id,
        status: requirement.disposition === 'canceled_by_owner' ? 'canceled' : 'superseded'
      };
    }
  }
  if (gate.contract_version !== projectContractVersion(spec)) {
    return { code: 'stale_contract', status: 'superseded' };
  }
  return null;
}

// Every change to a queue's human gates, and every task move tied to one
// (raise, reconcile, reply, operator cancel/requeue), runs under this
// per-queue mutex and re-reads the gate inside it. Without it a reply racing
// a reconciliation could leave two copies of a task or overwrite a resolved
// gate. The lock is never held across an external command.
function gateLockFile(root, queue) {
  return path.join(queueDirFor(root, queue), 'human-input', 'gates.lock');
}

async function withGateLock(root, queue, operation, { timeoutMs = 30_000 } = {}) {
  return withFileMutex(gateLockFile(root, queue), { timeoutMs, label: 'human gate lock' }, operation);
}

// The runner takes the gate lock for its final move and orphan recovery. It
// waits longer than the mutex's stale bound (30 s without a heartbeat) plus a
// heartbeat interval, so a holder that died in another container or host is
// reclaimed instead of failing the run; a 30 s timeout used to throw out of
// runQueueOnce and leave the task in active/ to be dispatched again.
const RUNNER_GATE_LOCK_TIMEOUT_MS = 75_000;
function isGateLockTimeout(error) {
  return /^Timed out acquiring human gate lock/.test(String(error?.message ?? ''));
}

// Close every gate still waiting on this task. Call under withGateLock.
async function closeWaitingGatesForTask(root, queue, taskId, status, code) {
  const gatesDir = path.join(queueDirFor(root, queue), 'human-input', 'gates');
  const closed = [];
  for (const file of await listJson(gatesDir)) {
    const full = path.join(gatesDir, file);
    const gate = await readJson(full).catch(() => null);
    if (gate?.task_id !== taskId || gate.status !== 'waiting_for_human') continue;
    await writeJson(full, { ...gate, status, reconciliation: { code, status, reconciled_at: new Date().toISOString() } });
    closed.push(gate.gate_id);
  }
  return closed;
}

export async function reconcileProjectGates(root, options = {}) {
  const queues = options.queue
    ? [normalizeLoopId(options.queue)]
    : [...new Set((await projectSpecs(root)).flatMap((spec) => (spec.queues ?? []).map((item) => item.queue)))];
  const specs = new Map((await projectSpecs(root)).map((spec) => [spec.project, spec]));
  const results = [];
  const skipped = [];
  for (const queue of queues) {
    await ensureQueueDirs(root, queue);
    await withGateLock(root, queue, () => reconcileQueueGates(root, queue, specs, results, skipped));
  }
  return { inspectedQueues: queues.length, reconciled: results.length, results, ...(skipped.length ? { skipped } : {}) };
}

// A gate asks about one checkpoint. Once the worker has written a later
// checkpoint that revises it (revises_checkpoint_id) or replaces it on the
// same milestone with a higher sequence, the question is stale: the task no
// longer depends on the answer, and a revising checkpoint that still needs
// the person raises its own gate. A late reply to the stale gate must not
// requeue the task, and the gate must not stay open forever.
async function gateCheckpointSuperseded(root, queue, gate) {
  const dir = path.join(taskRuntimeDirFor(root, queue, gate.task_id), 'checkpoints');
  const ownFile = gate.checkpoint_file ? path.basename(gate.checkpoint_file) : null;
  let own = null;
  const others = [];
  for (const file of await listJson(dir)) {
    const checkpoint = await readJson(path.join(dir, file)).catch(() => null);
    if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) continue;
    if (file === ownFile || (!ownFile && gateCheckpointId(checkpoint, file) === gate.checkpoint_id)) own = checkpoint;
    else others.push(checkpoint);
  }
  if (!own) return false;
  const ownId = own.checkpoint_id ?? gate.checkpoint_id;
  const ownSequence = Number(own.sequence);
  return others.some((other) => (ownId && other.revises_checkpoint_id === ownId)
    || (own.milestone_id && other.milestone_id === own.milestone_id
      && Number.isFinite(ownSequence) && Number(other.sequence) > ownSequence));
}

async function reconcileQueueGates(root, queue, specs, results, skipped) {
  const gatesDir = path.join(queueDirFor(root, queue), 'human-input', 'gates');
  for (const file of await listJson(gatesDir)) {
    const full = path.join(gatesDir, file);
    // One unreadable gate, task or checkpoint must not stop reconciliation
    // (and so every run) for the whole queue. Leave that gate waiting.
    let gate;
    let found;
    let task;
    let checkpoint;
    let gateContract = null;
    try {
      gate = await readJson(full);
      if (gate?.status !== 'waiting_for_human') continue;
      found = await findTaskFile(root, queue, gate.task_id);
      task = found ? await readJson(found.file) : null;
      const checkpointFile = gate.checkpoint_file
        ? path.resolve(root, gate.checkpoint_file)
        : path.join(taskRuntimeDirFor(root, queue, gate.task_id), 'checkpoints', `${gate.checkpoint_id}.json`);
      checkpoint = await exists(checkpointFile) ? await readJson(checkpointFile) : null;
      const contractFile = path.join(taskRuntimeDirFor(root, queue, gate.task_id), 'task_contract.json');
      gateContract = await exists(contractFile) ? await readJson(contractFile).catch(() => null) : null;
    } catch (error) {
      skipped.push({ queue, gateId: gate?.gate_id ?? file, outcome: 'skipped_unreadable', reason: error instanceof Error ? error.message : String(error) });
      continue;
    }
    // A gate whose checkpoint a newer judgement no longer counts is stale for
    // any task, project or not. A task parked on it in waiting/ has not run
    // since, so that case cannot arise; leave it alone if it does.
    if (found?.subdir !== 'waiting' && await gateCheckpointSuperseded(root, queue, gate)) {
      const reconciliation = { code: 'checkpoint_superseded', status: 'superseded', reconciled_at: new Date().toISOString() };
      await writeJson(full, { ...gate, status: 'superseded', reconciliation });
      results.push({ queue, gateId: gate.gate_id, projectId: gate.project_id ?? null, outcome: 'superseded', reason: 'checkpoint_superseded' });
      continue;
    }
    if (!gate.project_id || !Array.isArray(gate.requirement_ids) || !gate.contract_hash) {
      gate = { ...gate, ...await gateProjectMetadata(root, task, checkpoint) };
      await writeJson(full, gate);
    }
    const spec = await projectSpecForCheckpoint(root, [...specs.values()], gate.project_id, checkpoint);
    // Gates for tasks outside any project are not project-governed: there
    // is no contract to go stale, so reconciliation must leave them alone.
    // A gate bound to a project that has since disappeared still fails.
    if (!spec && !gate.project_id) continue;
    // A gate raised with no project binding never recorded a contract
    // version; there is nothing to go stale, so bind it to the current
    // contract instead of canceling it as stale_contract. (A project-bound
    // gate without a version predates contract versions and stays stale.)
    const unversioned = !gate.project_id && (gate.contract_version === undefined || gate.contract_version === null);
    if (spec?.project && (gate.project_id !== spec.project || unversioned)) {
      gate = {
        ...gate,
        project_id: spec.project,
        ...(unversioned ? { contract_version: projectContractVersion(spec), contract_hash: projectContractHash(spec) } : {})
      };
      await writeJson(full, gate);
    }
    // Re-check the checkpoint: a gate with real blockers (including one
    // labelled deferred by an earlier version) or whose checkpoint cannot
    // be read is never resolved on the person's behalf.
    const deferredOnly = gate.gate_kind === 'deferred_authorization'
      && isDeferredOnlyCheckpoint(checkpoint, gateContract);
    // Other backlog work may proceed; the gated item itself cannot.
    const gatedItems = new Set([...(gate.requirement_ids ?? []), checkpoint?.milestone_id].filter(Boolean));
    const safeBacklogActionable = deferredOnly
      && await projectHasSafeActionableBacklog(root, spec, checkpoint, gatedItems);
    const invalid = deferredOnly && await projectTerminalAccepted(root, spec)
      ? { code: 'project_accepted_optional_deferred', status: 'superseded' }
      : safeBacklogActionable
        ? { code: 'safe_backlog_actionable', status: 'superseded' }
        : gateInvalidity(gate, spec, await gateBacklog(root, spec));
    if (!invalid) continue;
    const now = new Date().toISOString();
    const reconciled = { ...gate, status: invalid.status, reconciliation: { ...invalid, reconciled_at: now } };
    await writeJson(full, reconciled);
    if (found?.subdir === 'waiting' && task?.waitingGateId === gate.gate_id) {
      const resumeSafeBacklog = invalid.code === 'safe_backlog_actionable';
      const projectAccepted = invalid.code === 'project_accepted_optional_deferred';
      const destination = resumeSafeBacklog ? 'inbox' : projectAccepted ? 'done' : 'canceled';
      const destinationFile = path.join(queueSubdirFor(root, queue, destination), path.basename(found.file));
      const restored = {
        ...task,
        status: resumeSafeBacklog ? 'queued' : projectAccepted ? 'completed' : invalid.status,
        gateReconciliation: reconciled.reconciliation
      };
      delete restored.waitingGateId;
      delete restored.waitKind;
      delete restored.waitingSince;
      if (projectAccepted) restored.completedAt ??= now;
      else if (!resumeSafeBacklog) restored.canceledAt = now;
      else restored.requeuedAt = now;
      await writeJson(destinationFile, restored);
      await rm(found.file, { force: true });
    }
    results.push({ queue, gateId: gate.gate_id, projectId: gate.project_id, outcome: invalid.status, reason: invalid.code });
  }
}

function projectLatestIntakePath(root, project) {
  return path.join(projectRuntimeDirFor(root, project), 'intake', 'latest.json');
}

function projectPlanMarkdownPath(root, project) {
  return path.join(projectRuntimeDirFor(root, project), 'plans', 'project-plan.md');
}

function projectInitialBacklogPath(root, project) {
  return path.join(projectRuntimeDirFor(root, project), 'backlog', 'initial.json');
}

function projectAcceptanceLedgerPath(root, project) {
  return path.join(projectRuntimeDirFor(root, project), 'acceptance-ledger.json');
}

const PROJECT_TYPE_ALIASES = {
  auto: 'auto',
  web: 'web_app',
  website: 'web_app',
  site: 'web_app',
  app: 'web_app',
  web_app: 'web_app',
  code: 'code_project',
  code_project: 'code_project',
  dev: 'code_project',
  research: 'research',
  report: 'research',
  content: 'content',
  docs: 'content',
  writing: 'content',
  ops: 'ops',
  growth: 'ops',
  operations: 'ops',
  qa: 'qa',
  test: 'qa',
  testing: 'qa',
  knowledge: 'knowledge_base',
  kb: 'knowledge_base',
  knowledge_base: 'knowledge_base',
  infra: 'infra_audit',
  audit: 'infra_audit',
  infra_audit: 'infra_audit',
  assistant: 'assistant_workflow',
  assistant_workflow: 'assistant_workflow'
};

const PROJECT_TEMPLATES = {
  web_app: {
    queueKind: 'code',
    deliverables: ['application code', 'README or run notes', 'local verification results'],
    acceptance: [
      'The project has a repeatable local check command.',
      'The primary user flow is implemented with desktop and mobile layouts considered.',
      'No push, publish, deploy, or external write is performed without human confirmation.'
    ],
    backlog: [
      ['Define project skeleton and checks', 'Create or verify the project structure and make the default check command runnable.'],
      ['Implement first usable screen', 'Build the first user-facing screen with loading, empty, and error states where applicable.'],
      ['Add core workflow', 'Implement the main workflow described by the project brief.'],
      ['Add verification coverage', 'Add or update focused tests, checks, or smoke validation for the implemented workflow.'],
      ['Write closeout notes', 'Document how to run, verify, and continue the project.']
    ]
  },
  code_project: {
    queueKind: 'code',
    deliverables: ['code changes', 'verification output', 'reviewable patch artifacts'],
    acceptance: [
      'Configured verification commands pass.',
      'Changes are isolated in code worktrees until explicitly applied.',
      'No commit, push, publish, or deploy is performed without human confirmation.'
    ],
    backlog: [
      ['Inspect project baseline', 'Identify the current structure, existing checks, and likely implementation boundaries.'],
      ['Implement first scoped change', 'Complete the first coherent code change from the brief end to end, including its tests.'],
      ['Verify behavior', 'Run the project checks and record evidence.'],
      ['Prepare review bundle', 'Produce reviewable patch and closeout artifacts.']
    ]
  },
  research: {
    queueKind: 'standard',
    deliverables: ['research memo', 'source list', 'comparison or findings summary'],
    acceptance: [
      'Claims are backed by cited or locally recorded sources.',
      'Open questions and confidence levels are explicit.',
      'The final memo separates facts, interpretations, and recommendations.'
    ],
    backlog: [
      ['Frame research questions', 'Turn the brief into concrete questions, scope, and exclusions.'],
      ['Collect initial sources', 'Gather a first source set and record provenance.'],
      ['Cross-check findings', 'Compare sources and flag contradictions or weak evidence.'],
      ['Draft research memo', 'Write a concise memo with findings, risks, and next steps.']
    ]
  },
  content: {
    queueKind: 'standard',
    deliverables: ['outline', 'draft', 'revision notes', 'final copy'],
    acceptance: [
      'The output matches the intended audience and channel.',
      'The draft has a clear structure and a reviewed final version.',
      'Publishing or external posting remains human-gated.'
    ],
    backlog: [
      ['Define audience and angle', 'Clarify audience, channel, tone, and success criteria.'],
      ['Create outline', 'Produce a structured outline for review.'],
      ['Draft content', 'Write the first full draft from the outline.'],
      ['Revise and finalize', 'Edit for clarity, consistency, and completeness.']
    ]
  },
  ops: {
    queueKind: 'standard',
    deliverables: ['operation plan', 'action list', 'progress reports', 'results summary'],
    acceptance: [
      'Actions are traceable to an objective and expected outcome.',
      'External sends, public posts, and irreversible actions are human-gated.',
      'Each cycle reports what changed and what needs attention.'
    ],
    backlog: [
      ['Define operating objective', 'Clarify the target metric, audience, cadence, and constraints.'],
      ['Build action backlog', 'Create the first batch of low-risk operational tasks.'],
      ['Run first review cycle', 'Inspect available signals and recommend next actions.'],
      ['Summarize progress', 'Write an update with actions completed, blockers, and next cycle.']
    ]
  },
  qa: {
    queueKind: 'standard',
    deliverables: ['test plan', 'run reports', 'bug or repair backlog'],
    acceptance: [
      'The test scope and pass/fail criteria are explicit.',
      'Failures produce reproducible evidence and follow-up tasks.',
      'Destructive or production-impacting checks are gated.'
    ],
    backlog: [
      ['Define QA scope', 'List target surfaces, risks, and pass/fail criteria.'],
      ['Create smoke checklist', 'Write the first repeatable smoke or regression checklist.'],
      ['Run initial checks', 'Execute safe checks and record evidence.'],
      ['Prepare repair backlog', 'Turn failures into prioritized follow-up tasks.']
    ]
  },
  knowledge_base: {
    queueKind: 'standard',
    deliverables: ['organized knowledge base', 'index', 'dedupe notes'],
    acceptance: [
      'Each processed item has a destination or explicit skip reason.',
      'Duplicate or conflicting content is flagged.',
      'The resulting structure is navigable and documented.'
    ],
    backlog: [
      ['Inventory source material', 'List available files, notes, or records to process.'],
      ['Define taxonomy', 'Create categories and naming rules for the knowledge base.'],
      ['Process first batch', 'Organize a small first batch and record decisions.'],
      ['Write index', 'Create or update an index for what has been organized.']
    ]
  },
  infra_audit: {
    queueKind: 'standard',
    deliverables: ['audit report', 'risk list', 'gated repair plan'],
    acceptance: [
      'Audit steps are read-only unless explicitly approved.',
      'Findings include severity, evidence, and recommended remediation.',
      'Production changes require human confirmation.'
    ],
    backlog: [
      ['Define audit scope', 'Identify systems, checks, and forbidden actions.'],
      ['Run read-only baseline', 'Collect safe status and configuration evidence.'],
      ['Write risk report', 'Summarize findings by severity and confidence.'],
      ['Draft repair plan', 'Create a gated remediation checklist.']
    ]
  },
  assistant_workflow: {
    queueKind: 'standard',
    deliverables: ['workflow spec', 'recurring checklist', 'status reports'],
    acceptance: [
      'The workflow has clear triggers, cadence, and quiet conditions.',
      'External actions are gated unless separately approved.',
      'Reports are concise and only sent when useful.'
    ],
    backlog: [
      ['Define workflow trigger and cadence', 'Clarify when the assistant workflow should run and when it should stay quiet.'],
      ['Create checklist', 'Write the first repeatable checklist and output format.'],
      ['Run dry review', 'Execute a report-only pass and capture findings.'],
      ['Tune reporting', 'Adjust cadence, gates, and report content.']
    ]
  }
};

function normalizeProjectType(type, brief = '') {
  const raw = String(type ?? 'auto').trim().toLowerCase();
  const normalized = PROJECT_TYPE_ALIASES[raw] ?? raw;
  if (normalized !== 'auto') {
    if (!PROJECT_TEMPLATES[normalized]) throw new Error(`Unsupported project type: ${type}`);
    return normalized;
  }
  const text = brief.toLowerCase();
  if (/(website|web app|landing|homepage|frontend|page|site)/.test(text)) return 'web_app';
  if (/(code|repo|library|cli|api|bug|feature|develop|implement|fix)/.test(text)) return 'code_project';
  if (/(research|market|competitor|paper|analysis|survey)/.test(text)) return 'research';
  if (/(article|post|script|docs|copy|content|newsletter)/.test(text)) return 'content';
  if (/(growth|operation|campaign|community|funnel|activation)/.test(text)) return 'ops';
  if (/(qa|test|regression|smoke|quality|coverage)/.test(text)) return 'qa';
  if (/(knowledge|wiki|faq|archive|taxonomy|organize)/.test(text)) return 'knowledge_base';
  if (/(infra|audit|server|security|backup|permission|compliance)/.test(text)) return 'infra_audit';
  return 'code_project';
}

function projectQueueName(project, template) {
  return `${normalizeProjectId(project)}-${template.queueKind === 'code' ? 'dev' : 'tasks'}`;
}

function defaultCheckForProjectType(type) {
  if (type === 'web_app' || type === 'code_project') return 'npm test';
  return 'loop-engineering doctor --root .';
}

// Relay fields: each item is local work the scheduler may start on its own,
// one after another; anything outside the workspace stays human-gated.
const RELAY_ITEM_FIELDS = { status: 'ready', autoRun: true, scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false };

function buildProjectBacklog(project, brief, template, { relay = false } = {}) {
  const id = (index) => `task-${String(index + 1).padStart(2, '0')}`;
  return template.backlog.map(([title, task], index) => ({
    id: id(index),
    title,
    task: [
      task,
      '',
      `Project: ${project}`,
      `Brief: ${brief}`,
      'Acceptance:',
      `- ${task}`,
      '- Respect the project action policy and human gates.',
      '- Record evidence, blockers, and next actions in loop artifacts.'
    ].join('\n'),
    acceptance: [
      task,
      'Evidence, blockers, and next actions are recorded.',
      'Human-gated actions are not performed without explicit confirmation.'
    ],
    status: 'planned',
    ...(relay ? { ...RELAY_ITEM_FIELDS, dependsOn: index ? [id(index - 1)] : [] } : {})
  }));
}

function buildProjectSpec(options) {
  const project = normalizeProjectId(options.project ?? options.name);
  const brief = String(options.brief ?? '').trim();
  if (!brief) throw new Error('project-intake requires --brief.');
  const type = normalizeProjectType(options.type, brief);
  const template = PROJECT_TEMPLATES[type];
  const queue = options.queue ? normalizeLoopId(options.queue) : projectQueueName(project, template);
  const checks = Array.isArray(options.checks) && options.checks.length
    ? options.checks
    : [defaultCheckForProjectType(type)];
  // New projects advance item by item (relay) unless asked not to.
  const relay = options.relay !== false;
  const backlog = buildProjectBacklog(project, brief, template, { relay });
  return {
    schemaVersion: 1,
    project,
    brief,
    type,
    relay,
    goal: options.goal ?? `Advance ${project} from the brief into verified deliverables.`,
    nonGoals: options.nonGoals ?? ['Do not push, publish, deploy, delete data, or perform external writes without human confirmation.'],
    deliverables: template.deliverables,
    acceptance: template.acceptance,
    riskGates: ['push', 'publish', 'deploy', 'external_message', 'delete_data', 'production_config', 'credential_change'],
    actionPolicy: {
      localReads: 'allowed',
      localEdits: template.queueKind === 'code' ? 'allowed_in_worktree' : 'allowed_for_artifacts',
      applyPatch: 'human_confirm',
      commit: 'human_confirm',
      push: 'human_confirm',
      publish: 'human_confirm',
      deploy: 'human_confirm',
      externalWrites: 'human_confirm',
      destructiveActions: 'human_confirm'
    },
    queues: [
      {
        queue,
        kind: template.queueKind,
        autostart: relay,
        progressReport: true
      }
    ],
    checks,
    backlog,
    blockingQuestions: [],
    openQuestions: [],
    assumptions: [
      'Start with local artifacts and local verification.',
      'Use conservative defaults when the brief leaves implementation details open.',
      'Apply the configured project action policy; ask only for actions that remain human-gated there.'
    ]
  };
}

function renderProjectPlanMarkdown(spec) {
  const queue = spec.queues[0];
  const lines = [
    `# Loop Project: ${spec.project}`,
    '',
    `- Type: ${spec.type}`,
    `- Queue: ${queue.queue} (${queue.kind})`,
    `- Brief: ${spec.brief}`,
    '',
    '## Goal',
    '',
    spec.goal,
    '',
    '## Deliverables',
    '',
    ...spec.deliverables.map((item) => `- ${item}`),
    '',
    '## Acceptance',
    '',
    ...spec.acceptance.map((item) => `- ${item}`),
    '',
    '## Risk Gates',
    '',
    ...spec.riskGates.map((item) => `- ${item}`),
    '',
    '## Checks',
    '',
    ...spec.checks.map((item) => `- ${item}`),
    '',
    '## Initial Backlog',
    '',
    ...spec.backlog.map((item) => `- ${item.id}: ${item.title}`),
    '',
    '## Assumptions',
    '',
    ...spec.assumptions.map((item) => `- ${item}`),
    ''
  ];
  return `${lines.join('\n')}`;
}

export async function projectIntake(root, options = {}) {
  const spec = buildProjectSpec(options);
  const runId = `${isoStamp()}_${spec.project}`;
  const intakeDir = path.join(projectRuntimeDirFor(root, spec.project), 'intake');
  const plansDir = path.join(projectRuntimeDirFor(root, spec.project), 'plans');
  const artifact = {
    version: 1,
    generatedAt: new Date().toISOString(),
    generatedBy: 'deterministic_project_intake_v1',
    runId,
    status: spec.blockingQuestions.length ? 'needs_human_input' : 'ready_for_plan',
    project: spec
  };
  const intakeFile = path.join(intakeDir, `${runId}.json`);
  const latestFile = projectLatestIntakePath(root, spec.project);
  const planFile = path.join(plansDir, 'project-plan.md');
  await writeJson(intakeFile, artifact);
  await writeJson(latestFile, artifact);
  await mkdir(path.dirname(planFile), { recursive: true });
  await writeFile(planFile, renderProjectPlanMarkdown(spec));
  return {
    project: spec.project,
    type: spec.type,
    status: artifact.status,
    queue: spec.queues[0],
    backlogCount: spec.backlog.length,
    intakeFile: path.relative(root, intakeFile),
    latestIntakeFile: path.relative(root, latestFile),
    planFile: path.relative(root, planFile),
    spec
  };
}

function validateProjectSpec(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('Project spec must be an object.');
  if (spec.schemaVersion !== 1) throw new Error('Project spec schemaVersion must be 1.');
  normalizeProjectId(spec.project);
  if (!PROJECT_TEMPLATES[spec.type]) throw new Error(`Unsupported project type: ${spec.type}`);
  if (!Array.isArray(spec.queues) || spec.queues.length === 0) throw new Error('Project spec queues must be non-empty.');
  for (const queue of spec.queues) {
    normalizeLoopId(queue.queue);
    if (!['code', 'standard'].includes(queue.kind)) throw new Error(`Unsupported project queue kind: ${queue.kind}`);
  }
  const hasEmbeddedBacklog = Array.isArray(spec.backlog) && spec.backlog.length > 0;
  const configuredBacklogSource = spec.backlogSource ?? spec.authoritativeBacklog;
  const hasConfiguredBacklog = typeof configuredBacklogSource === 'string' && configuredBacklogSource.trim().length > 0;
  if (!hasEmbeddedBacklog && !hasConfiguredBacklog) {
    throw new Error('Project spec must provide a non-empty backlog or backlogSource.');
  }
}

export async function projectPlan(root, options = {}) {
  const project = normalizeProjectId(options.project ?? options.name);
  const latest = await readJson(projectLatestIntakePath(root, project));
  const spec = latest.project ?? latest;
  validateProjectSpec(spec);

  const configFile = projectConfigPathFor(root, project);
  if ((await exists(configFile)) && !options.force) {
    throw new Error(`Project config already exists: ${path.relative(root, configFile)}. Use --force to overwrite.`);
  }
  const backlogFile = projectInitialBacklogPath(root, project);
  const ledgerFile = projectAcceptanceLedgerPath(root, project);
  const relativePath = (file) => recordedPath(path.relative(root, file));
  // A rerun (--force) keeps what the project already relies on: a project
  // that relays keeps relaying (an intake made before relay planning has no
  // relay field; only --no-relay turns it off), with the backlog file, history
  // and acceptance record its config names. Those files hold its progress.
  const previous = await exists(configFile) ? await readJson(configFile).catch(() => null) : null;
  const previousSource = typeof (previous?.backlogSource ?? previous?.authoritativeBacklog) === 'string' ? previous.backlogSource ?? previous.authoritativeBacklog : null;
  const previousRelay = Boolean(previousSource) && Boolean(previous?.queues?.some((entry) => entry?.autostart === true));
  const relay = spec.relay === true || (spec.relay !== false && previousRelay);
  let backlogKept = false;
  let ledgerKept = false;
  let writeBacklog = !relay;
  let createLedger = false;
  if (relay) {
    const { backlog: _embedded, authoritativeBacklog: _authoritative, ...rest } = spec;
    const carried = {};
    for (const key of ['historyBacklog', 'acceptanceLedger', 'ledger', 'terminalContract']) {
      if (typeof previous?.[key] === 'string' && previous[key].trim()) carried[key] = previous[key];
    }
    const backlogSource = previousSource ?? relativePath(backlogFile);
    // Only the default backlog file is written, and only when it is missing.
    if (backlogSource === relativePath(backlogFile) && !await exists(backlogFile)) writeBacklog = true;
    else backlogKept = true;
    const hasRecord = Boolean(carried.acceptanceLedger || carried.ledger || carried.terminalContract);
    if (!hasRecord) {
      ledgerKept = await exists(ledgerFile);
      createLedger = !ledgerKept;
    } else ledgerKept = true;
    await writeJson(configFile, {
      ...rest,
      ...carried,
      backlogSource,
      ...(hasRecord ? {} : { acceptanceLedger: relativePath(ledgerFile) }),
      relay: true,
      relayStatusReconciliation: true,
      // Queues that autostarted keep doing so.
      queues: spec.queues.map((entry) => ({ ...entry, autostart: entry.autostart === true || Boolean(previous?.queues?.some((old) => old?.queue === entry.queue && old.autostart === true)) }))
    });
  } else {
    await writeJson(configFile, spec);
  }

  const queueConfigs = [];
  for (const queue of spec.queues) {
    const file = queue.kind === 'code'
      ? await initCodeQueueConfig(root, queue.queue, { force: options.force })
      : await initQueueConfig(root, queue.queue, { force: options.force });
    const full = path.join(root, file);
    const queueConfig = await readJson(full);
    queueConfig.description = queue.kind === 'code'
      ? `Project queue for ${project}. Code tasks run in isolated git worktrees and remain human-gated for landing.`
      : `Project queue for ${project}. Tasks write local artifacts and remain human-gated for risky actions.`;
    queueConfig.scheduler = {
      ...(queueConfig.scheduler ?? {}),
      progressReport: {
        ...(queueConfig.scheduler?.progressReport ?? {}),
        enabled: queue.progressReport !== false
      }
    };
    if (Array.isArray(spec.checks) && spec.checks.length > 0 && queue.kind === 'code') {
      queueConfig.worktree = {
        ...(queueConfig.worktree ?? {}),
        verifyCommands: spec.checks
      };
    }
    await writeJson(full, queueConfig);
    queueConfigs.push(file);
  }

  if (writeBacklog) {
    await writeJson(backlogFile, {
      version: 1,
      project,
      generatedAt: new Date().toISOString(),
      tasks: spec.backlog
    });
  }
  if (createLedger) {
    await writeJson(ledgerFile, {
      version: 1,
      project,
      status: 'in_progress',
      unmet: [],
      blockers: [],
      note: 'Project acceptance record. Set status to "accepted" only when the whole project is accepted.',
      createdAt: new Date().toISOString()
    });
  }
  const planFile = projectPlanMarkdownPath(root, project);
  await mkdir(path.dirname(planFile), { recursive: true });
  await writeFile(planFile, renderProjectPlanMarkdown(spec));

  // A relay project starts from the conversation that should hear about it
  // (relay reports each item there), provided an item can start: a kept
  // backlog may not be written for relay.
  let relayPlan = {};
  if (relay) {
    const written = await readJson(projectConfigPathFor(root, project));
    const report = await projectRelaySetup(root, { project, ...(written.queues.filter((entry) => entry.autostart === true).length === 1 ? { queue: written.queues.find((entry) => entry.autostart === true).queue } : {}) }).catch(() => null);
    relayPlan = {
      acceptanceLedger: written.acceptanceLedger ?? written.ledger ?? written.terminalContract ?? null,
      backlogFile: written.backlogSource,
      backlogKept,
      ledgerKept,
      relayStartable: report?.startable ?? null,
      ...(report && report.startable.length === 0 && Object.keys(report.waiting).length
        ? { relayWarning: `No backlog item can start (${Object.entries(report.waiting).map(([reason, ids]) => `${reason}: ${ids.join(', ')}`).join('; ')}). Run project-relay-setup for this project to see why and to have a relay backlog drafted.` }
        : {}),
      startMessage: relayStartMessage(project)
    };
  }

  return {
    project,
    type: spec.type,
    projectConfig: path.relative(root, configFile),
    queueConfigs,
    backlogFile: path.relative(root, backlogFile),
    planFile: path.relative(root, planFile),
    queueCount: spec.queues.length,
    backlogCount: spec.backlog.length,
    relay,
    ...relayPlan,
    nextCommands: [
      `loop-engineering project-status --root ${root} --project ${project}`,
      ...(relayPlan.relayStartable?.length === 0 ? [`loop-engineering project-relay-setup --root ${root} --project ${project}`] : []),
      ...(relay ? [] : [`loop-engineering enqueue --root ${root} --queue ${spec.queues[0].queue} --title "${spec.backlog[0].title}" --task "..."`])
    ]
  };
}

// Project reconciliation: an amendment of a project task may change what the
// project's authoritative files (backlog, terminal contract, acceptance
// ledger) should say. The task's plans are updated automatically; those files
// are not (an instruction in prose is never turned into item states). Instead
// the amendment is recorded as pending reconciliation for the project until
// someone updates the files and runs project-reconcile, which checks they
// changed (or is told nothing needed to) and writes a receipt.
function projectReconciliationPath(root, project) {
  return path.join(projectRuntimeDirFor(root, project), 'reconciliation.json');
}

// Paths recorded in receipts and messages use "/" on every platform.
const recordedPath = (file) => file.split(path.sep).join('/');

function projectAuthorityFiles(root, spec) {
  const files = [spec.backlogSource ?? spec.authoritativeBacklog, spec.acceptanceLedger ?? spec.ledger, spec.terminalContract]
    .filter((file) => typeof file === 'string' && file.trim());
  return [...new Set(files.map((file) => recordedPath(path.relative(root, path.resolve(root, safeRelativePath(file, 'project authority file'))))))];
}

async function projectAuthorityDigests(root, spec) {
  const digests = {};
  for (const file of projectAuthorityFiles(root, spec)) {
    digests[file] = await readFile(path.join(root, ...file.split('/'))).then((bytes) => createHash('sha256').update(bytes).digest('hex'), () => null);
  }
  return digests;
}

async function projectItemIds(root, spec) {
  const ids = new Set((spec.backlog ?? []).map((item) => String(item?.id ?? '')).filter(Boolean));
  const source = spec.backlogSource ?? spec.authoritativeBacklog;
  if (source) {
    const loaded = await readJson(path.resolve(root, safeRelativePath(source, 'project backlog source'))).catch(() => null);
    for (const item of loaded?.items ?? loaded?.tasks ?? []) if (item?.id) ids.add(String(item.id));
  }
  return [...ids];
}

function mentionedItemIds(text, ids) {
  const escape = (id) => id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return ids.filter((id) => /^\d{1,3}$/.test(id)
    // A short number ("2") names an item only as "item 2", "条目 2" or "#2".
    ? new RegExp(`(?:item|条目|#)\\s*${escape(id)}([^A-Za-z0-9_-]|$)`, 'i').test(text)
    : new RegExp(`(^|[^A-Za-z0-9_-])${escape(id)}([^A-Za-z0-9_-]|$)`).test(text));
}

// Missing means nothing pending; unreadable is refused (never read as empty,
// which would drop pending amendments and receipts).
async function readStateFile(file, empty) {
  let raw;
  try { raw = await readFile(file, 'utf8'); } catch (error) { if (error?.code === 'ENOENT') return empty(); throw error; }
  try {
    const value = JSON.parse(raw);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  } catch {}
  const error = new Error(`${file} is not valid JSON; fix or restore it (nothing was changed).`);
  error.code = 'state_file_corrupt';
  throw error;
}

async function readProjectReconciliation(root, project) {
  const state = await readStateFile(projectReconciliationPath(root, project), () => ({}));
  return { version: 1, pending: [], receipts: [], ...state };
}

// Record an amendment of a project task as pending reconciliation; returns
// what the amendment should carry about the project (or null).
async function recordProjectAmendment(root, queue, task, amendment, options = {}) {
  const projectId = (await gateProjectMetadata(root, task, null).catch(() => null))?.project_id;
  if (!projectId) return null;
  const spec = await readJson(projectConfigPathFor(root, projectId)).catch(() => null);
  if (!spec) return null;
  const known = await projectItemIds(root, spec);
  const explicit = Array.isArray(options.items) ? options.items.map(String).filter(Boolean)
    : typeof options.items === 'string' ? options.items.split(',').map((item) => item.trim()).filter(Boolean) : [];
  const items = explicit.length ? explicit : mentionedItemIds(amendment.instruction, known);
  const project = { id: projectId, items, itemsFrom: explicit.length ? 'explicit' : 'mentioned', authorityDigests: await projectAuthorityDigests(root, spec) };
  if (!Object.keys(project.authorityDigests).length) return { ...project, reconciliation: 'not_applicable' };
  await withFileMutex(`${projectReconciliationPath(root, projectId)}.lock`, { label: 'project reconciliation' }, async () => {
    const state = await readProjectReconciliation(root, projectId);
    if (state.pending.some(entry => entry.queue === queue && entry.taskId === task.id && entry.sequence === amendment.sequence)) return;
    state.pending.push({ queue, taskId: task.id, sequence: amendment.sequence, instruction: amendment.instruction, requestedAt: amendment.requestedAt, source: amendment.source ?? null, items, authorityDigests: project.authorityDigests });
    state.updatedAt = new Date().toISOString();
    await writeJson(projectReconciliationPath(root, projectId), state);
  });
  return { ...project, reconciliation: 'required' };
}

export async function projectReconcile(root, options = {}) {
  const project = normalizeProjectId(options.project ?? options.name);
  const spec = await readJson(projectConfigPathFor(root, project));
  validateProjectSpec(spec);
  return withFileMutex(`${projectReconciliationPath(root, project)}.lock`, { label: 'project reconciliation' }, async () => {
    const state = await readProjectReconciliation(root, project);
    if (!state.pending.length) return { project, reconciled: 0, pending: 0, message: 'Nothing to reconcile.' };
    const current = await projectAuthorityDigests(root, spec);
    // A file changed since the newest pending amendment was recorded (an edit
    // made before a later amendment does not reconcile that one).
    const newest = state.pending.at(-1);
    // Bytes an item acceptance wrote are not a reconciliation.
    const changedFiles = Object.keys(current).filter((file) => (newest.authorityDigests ?? {})[file] !== current[file] && !(newest.unchangedDigests?.[file] ?? []).includes(current[file]));
    if (!changedFiles.length && options.noChange && loopWorkerEnvironment() && !options.ownerAttested) {
      throw new Error('Only the owner can reconcile an amendment as needing no project change; a worker says so in its checkpoint.');
    }
    if (!changedFiles.length && !options.noChange) {
      const error = new Error(`None of the project's authoritative files (${Object.keys(current).join(', ')}) changed since the pending amendment(s); update them first, or pass --no-change if the amendment needs no project change.`);
      error.code = 'reconciliation_unchanged';
      throw error;
    }
    const receipt = {
      reconciledAt: new Date().toISOString(),
      amendments: state.pending.map(({ queue, taskId, sequence, items, requestedAt }) => ({ queue, taskId, sequence, items, requestedAt: requestedAt ?? null })),
      items: [...new Set(state.pending.flatMap((entry) => entry.items ?? []))],
      changedFiles,
      noChange: !changedFiles.length,
      authorityDigests: current,
      note: options.note ? String(options.note) : null,
      by: options.by ? String(options.by) : null
    };
    state.receipts = [...state.receipts, receipt].slice(-50);
    state.pending = [];
    state.updatedAt = receipt.reconciledAt;
    await writeJson(projectReconciliationPath(root, project), state);
    return { project, reconciled: receipt.amendments.length, pending: 0, receipt, file: recordedPath(path.relative(root, projectReconciliationPath(root, project))) };
  });
}

// The CLI as a worker should run it: this installation's entry point and the
// workspace, so it works without the CLI on PATH or a matching cwd.
function workerCli(root) {
  const bin = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
  // Single quotes on POSIX shells take every byte literally. On Windows the
  // line must run in PowerShell, cmd and Git Bash alike: it starts with a bare
  // command (PowerShell reads a quoted first word as a string) and uses
  // forward slashes in double quotes (no trailing-backslash escapes).
  if (process.platform === 'win32') {
    const quote = (value) => `"${String(value).replaceAll('\\', '/')}"`;
    return { cmd: `node ${quote(bin)}`, root: `--root ${quote(root)}`, quote };
  }
  return { cmd: `${shellQuote(process.execPath)} ${shellQuote(bin)}`, root: `--root ${shellQuote(root)}`, quote: shellQuote };
}

// ---- Per-item evidence submission, independent review, tiered decision ----
//
// An item of a project's authoritative backlog becomes accepted only through
// a decision recorded here, never because a worker says so:
//
//   project-item-submit   evidence files (hashed) for one item; the item is
//                         pending_review and a separate review task is queued
//   project-item-review   that review task's verdict (accept/reject, with the
//                         clause and what is missing); never the submitter's
//   project-item-decide   the owner's decision (the submitting conversation
//                         or the local CLI; also "LOOP ITEM p:item accept")
//
// Tier, from the backlog flags the owner maintains: an item that is
// local_only, externalActionsAllowed:false and humanGateRequired:false is
// "auto" (the reviewer's accept applies); anything else is "owner" (the
// reviewer recommends, the owner decides). An accept is applied with a check
// that the item did not change since it was submitted and that the evidence
// is unchanged, and writes a receipt.
const ITEM_REVIEW_OPEN = new Set(['pending_review', 'awaiting_owner_decision']);

// Item ids come from the owner's backlog and need not be file-name safe.
function itemFileName(item) {
  const id = String(item);
  // Lowercase safe ids are used as they are; anything else (including
  // uppercase, which collides on case-insensitive file systems) gets a digest.
  return /^[a-z0-9][a-z0-9._-]*$/.test(id) ? id : `${id.replace(/[^A-Za-z0-9._-]/g, '_').toLowerCase()}-${createHash('sha256').update(id).digest('hex').slice(0, 8)}`;
}

function itemReviewFile(root, project, item) {
  return path.join(projectRuntimeDirFor(root, project), 'item-reviews', `${itemFileName(item)}.json`);
}

function itemTier(item) {
  return item?.scope === 'local_only' && item?.externalActionsAllowed === false && item?.humanGateRequired === false ? 'auto' : 'owner';
}

async function projectUnmetIds(root, spec) {
  const ids = new Set();
  for (const configured of [spec.acceptanceLedger ?? spec.ledger, spec.terminalContract].filter(Boolean)) {
    const record = await readJson(path.resolve(root, safeRelativePath(configured, 'project completion record'))).catch(() => null);
    for (const entry of Array.isArray(record?.unmet) ? record.unmet : []) ids.add(String(typeof entry === 'object' && entry ? entry.id : entry));
  }
  return ids;
}

async function projectItemContext(root, project, itemId) {
  project = normalizeProjectId(project);
  const spec = await readJson(projectConfigPathFor(root, project));
  validateProjectSpec(spec);
  const source = spec.backlogSource ?? spec.authoritativeBacklog;
  if (!source) throw new Error(`Project ${project} has no backlogSource: items are reviewed against the authoritative backlog file.`);
  const backlogFile = path.resolve(root, safeRelativePath(source, 'project backlog source'));
  const backlog = await readJson(backlogFile);
  const list = Array.isArray(backlog.items) ? backlog.items : Array.isArray(backlog.tasks) ? backlog.tasks : [];
  const item = list.find((entry) => String(entry?.id) === String(itemId));
  if (!item) throw new Error(`Item ${itemId} is not in ${recordedPath(path.relative(root, backlogFile))}.`);
  return { project, spec, backlogFile, backlog, item };
}

async function readItemReview(root, project, item) {
  const state = await readStateFile(itemReviewFile(root, project, item), () => ({ version: 1, project, item: String(item), state: null, submissions: [], receipts: [] }));
  // Two ids that differ only by case share a file on case-insensitive
  // systems: never mix their records.
  if (state.item != null && String(state.item) !== String(item)) throw new Error(`${itemReviewFile(root, project, item)} belongs to item ${state.item}, not ${item}.`);
  return { submissions: [], receipts: [], ...state };
}

// What the item asks for. Its progress (ready → in_progress → completed, as
// relay reconciliation or the task records it) is not a change to what the
// review judges; any other status (cancelled, deferred, …) is, and so is any
// change to its acceptance criteria. The loop's own acceptance receipt is
// kept under loopAcceptance.
const PROGRESS_STATUSES = new Set(['', 'ready', 'todo', 'pending', 'in_progress', 'running', 'completed', 'complete', 'done', 'phase_complete', 'accepted']);
const itemSnapshotDigest = (item) => {
  const { status, loopAcceptance, updatedAt, ...content } = item ?? {};
  void loopAcceptance; void updatedAt;
  // A module's progress number is progress too; the same key holding text
  // or an object (a definition of done) still counts.
  for (const key of ['progress', 'percent', 'completion', 'percentComplete']) if (key in content && progressNumber(content[key]) !== null) delete content[key];
  const normalized = String(status ?? '').toLowerCase();
  return createHash('sha256').update(canonicalJson({ ...content, status: PROGRESS_STATUSES.has(normalized) ? 'progress' : normalized })).digest('hex');
};

// The frozen copy keeps the original name when it fits a file name (255
// bytes on common file systems, with room for the index prefix); a longer
// one (a long or multi-byte name) becomes a short hash with its extension.
function frozenEvidenceName(rel) {
  const base = path.basename(rel);
  if (Buffer.byteLength(base) <= 120) return base;
  const ext = path.extname(base);
  const hash = createHash('sha256').update(base).digest('hex').slice(0, 16);
  return Buffer.byteLength(ext) <= 16 ? `${hash}${ext}` : hash;
}

// Reviews judge the bytes that were submitted, not a moving worker log or
// checkpoint. Each submit/replacement owns a new directory; never overwrite a
// prior submission. Read once, hash and persist those exact bytes before enqueue.
async function evidenceSnapshot(root, project, itemId, sequence, evidence) {
  const list = (Array.isArray(evidence) ? evidence : String(evidence ?? '').split(',')).map((entry) => String(entry).trim()).filter(Boolean);
  if (!list.length) throw new Error('Submit at least one evidence file (--evidence a.json,b.log).');
  const sources = [];
  for (const entry of list) {
    const rel = recordedPath(safeRelativePath(entry, 'evidence file'));
    const bytes = await readFile(path.join(root, ...rel.split('/'))).catch(() => null);
    if (!bytes) throw new Error(`Evidence file ${rel} does not exist.`);
    sources.push({ rel, bytes });
  }
  const parent = path.join(projectRuntimeDirFor(root, project), 'item-reviews', 'evidence');
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, `${itemFileName(itemId)}.${sequence}-`));
  try {
    const out = [];
    for (const [i, { rel, bytes }] of sources.entries()) {
      const file = path.join(dir, `${String(i + 1).padStart(4, '0')}-${frozenEvidenceName(rel)}`);
      const handle = await open(file, 'wx', 0o444);
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      out.push({ path: recordedPath(path.relative(root, file)), sourcePath: rel, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
    await syncDirectory(dir);
    await syncDirectory(parent);
    return out;
  } catch (error) {
    // Only our unpublished fresh directory is disposable. Existing submissions
    // and their evidence are never changed, even when a replacement fails.
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function changedEvidence(root, submission) {
  const changed = [];
  for (const entry of submission.evidence ?? []) {
    const bytes = await readFile(path.join(root, ...String(entry.path).split('/'))).catch(() => null);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== entry.sha256) changed.push(entry.path);
  }
  return changed;
}

function itemReviewLock(root, project) {
  return path.join(projectRuntimeDirFor(root, project), 'item-reviews.lock');
}

export async function projectItemSubmit(root, options = {}) {
  const { project, spec, item } = await projectItemContext(root, options.project, options.item);
  // An item the backlog calls done but the completion record still lists as
  // unmet (a completion_record_conflict) is exactly what review settles.
  const status = String(item.status ?? '').toLowerCase();
  // A row marked completed or done without an accepted review (its worker
  // marked it, or relay reconciliation did before the project used review)
  // can still be submitted, so that it gets the review it never had.
  const reviewedAccepted = async () => (await readItemReview(root, project, item.id).catch(() => null))?.state === 'accepted';
  if (status === 'accepted' || (['completed', 'done'].includes(status) && !(await projectUnmetIds(root, spec)).has(String(item.id)) && (!await exists(itemReviewFile(root, project, item.id)) ? false : await reviewedAccepted()))) throw new Error(`Item ${item.id} is already ${item.status}.`);
  // Who submits: the running task (its conversation decides owner items), or
  // a person at the CLI.
  const submitterTaskId = options.taskId ?? process.env.LOOP_TASK_ID ?? null;
  const submitterQueue = options.queue ?? process.env.LOOP_QUEUE_ID ?? process.env.LOOP_QUEUE ?? null;
  let submitterTask = null;
  if (submitterTaskId && submitterQueue) {
    const found = await findTaskFile(root, normalizeLoopId(submitterQueue), submitterTaskId).catch(() => null);
    submitterTask = found ? await readJson(found.file).catch(() => null) : null;
  }
  const ownerBinding = submitterTask?.source ?? taskSourceFromOptions(options) ?? null;
  const queue = normalizeLoopId(options.reviewQueue ?? submitterQueue ?? spec.queues?.[0]?.queue);
  return withFileMutex(itemReviewLock(root, project), { label: 'item review' }, async () => {
    const state = await readItemReview(root, project, item.id);
    const open = state.submissions.at(-1);
    if (open && ITEM_REVIEW_OPEN.has(state.state) && !options.replace) {
      throw new Error(`Item ${item.id} already has submission ${open.sequence} ${state.state}; wait for it, or pass --replace.`);
    }
    const sequence = state.submissions.length + 1;
    const evidence = await evidenceSnapshot(root, project, item.id, sequence, options.evidence);
    // Until the new submission is recorded, the previous one and its review
    // stay as they are: a failure removes this submission's frozen copies and
    // any review task it queued, and the previous review is canceled only
    // once the new one is recorded.
    const snapshotDir = path.join(root, ...path.posix.dirname(evidence[0].path).split('/'));
    let reviewTask = null;
    let submission = null;
    try {
      // A review task queued for this item that its record does not name (a
      // submit that crashed before recording it) is canceled, not run.
      for (const file of await listJson(queueSubdirFor(root, queue, 'inbox'))) {
        const queued = await readJson(path.join(queueSubdirFor(root, queue, 'inbox'), file)).catch(() => null);
        if (queued?.itemReview?.project === project && String(queued.itemReview.item) === String(item.id) && !state.submissions.some((entry) => entry.reviewTask?.taskId === queued.id)) {
          await queueCancel(root, queue, queued.id, { reason: 'orphaned_item_review' }).catch(() => {});
        }
      }
      const tier = itemTier(item);
      const clauses = [item.title, item.goal, item.acceptance, item.acceptanceCriteria, item.remaining, item.task].filter(Boolean);
      // The item's own words (which may name production actions) stay in a
      // request file: the review task is read-only, and its body is what its
      // risk and scope are inferred from.
      const requestFile = path.join(projectRuntimeDirFor(root, project), 'item-reviews', 'requests', `${itemFileName(item.id)}.${sequence}.json`);
      await writeJson(requestFile, { project, item, clauses, summary: options.summary ? String(options.summary) : null, evidence, tier, backlog: spec.backlogSource ?? spec.authoritativeBacklog });
      const requestRel = recordedPath(path.relative(root, requestFile));
      const cli = workerCli(root);
      reviewTask = await enqueueTask(root, {
        queue,
        title: `Review ${project} ${item.id} evidence (submission ${sequence})`,
        task: [
          `Independently review the evidence submitted for one backlog item (${item.id}). Another task wrote it; judge it, do not extend it.`,
          `Read the review request: ${requestRel} (the item, its clauses, the submission summary and each evidence file with its sha256).`,
          'Evidence paths are frozen submission snapshots; sourcePath is provenance only. Judge and hash the frozen bytes, never substitute the mutable source. Check each clause against the evidence. This review only reads files: change nothing, run nothing beyond reading, and then record your verdict:',
          `  ${cli.cmd} project-item-review ${cli.root} --request ${cli.quote(requestRel)} --verdict accept --reason "<clause by clause, which evidence shows it>"`,
          `  ${cli.cmd} project-item-review ${cli.root} --request ${cli.quote(requestRel)} --verdict reject --reason "<the clause that fails and exactly what is missing>"`,
          'The runner gives this run a one-time review token: the command reads LOOP_ITEM_REVIEW_TOKEN, or pass the token from your instructions with --review-token <token>.',
          tier === 'auto' ? 'An accept is applied to the backlog.' : 'Your accept is a recommendation; the owner decides.'
        ].join('\n'),
        projectId: project,
        taskScope: 'scoped_task',
        itemReview: { project, item: String(item.id), sequence, request: requestRel },
        ...(ownerBinding ? { sourceChannel: ownerBinding.channel, sourceTarget: ownerBinding.target, sourceAccount: ownerBinding.account } : {})
      });
      submission = {
        sequence,
        submittedAt: new Date().toISOString(),
        tier,
        summary: options.summary ? String(options.summary) : null,
        evidence,
        itemSnapshot: { status: item.status ?? null, digest: itemSnapshotDigest(item) },
        submittedBy: { taskId: submitterTaskId, queue: submitterQueue, cli: !submitterTaskId },
        ownerBinding,
        reviewTask: { queue, taskId: reviewTask.task.id },
        reviews: [],
        decisions: []
      };
      state.submissions.push(submission);
      state.state = 'pending_review';
      state.updatedAt = submission.submittedAt;
      await writeJson(itemReviewFile(root, project, item.id), state);
    } catch (error) {
      if (reviewTask) await queueCancel(root, queue, reviewTask.task.id, { reason: 'item_submission_failed' }).catch(() => {});
      await rm(snapshotDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    if (open) await cancelQueuedItemReview(root, open).catch(() => {});
    return { project, item: String(item.id), state: state.state, tier: submission.tier, submission, reviewTaskId: reviewTask.task.id, file: recordedPath(path.relative(root, itemReviewFile(root, project, item.id))) };
  });
}

// Accept an item in the project's own files: the backlog item, and the
// terminal contract / acceptance ledger unmet list (JSON files only; others
// are reported as manual updates). Refused when the item changed since it was
// submitted.
async function applyItemAcceptance(root, project, itemId, submission, decision) {
  const ctx = await projectItemContext(root, project, itemId);
  // Already applied for this submission (a crash before the item state was
  // written): finish the unmet lists and the receipt, change nothing else.
  const alreadyApplied = ctx.item.status === 'accepted' && ctx.item.loopAcceptance?.submission === submission.sequence;
  // An amendment that names this item after it was submitted changes what it
  // must satisfy: reconcile it and submit again.
  const recon = alreadyApplied ? null : await readProjectReconciliation(root, ctx.project);
  const namesItem = (entry) => (entry.items ?? []).map(String).includes(String(itemId));
  const afterSubmission = (at) => String(at ?? '') > String(submission.submittedAt ?? '');
  // Any unreconciled amendment naming the item (before or after the
  // submission) changes what it must satisfy.
  const pendingAmendment = recon?.pending.find((entry) => namesItem(entry));
  if (pendingAmendment) {
    const error = new Error(`An amendment to item ${itemId} (task ${pendingAmendment.taskId} #${pendingAmendment.sequence}) is not reconciled; nothing was applied. Reconcile it, then submit the item again (--replace).`);
    error.code = 'amendment_pending';
    throw error;
  }
  // Reconciled since, but the evidence still predates it: submit again.
  const reconciledAmendment = recon?.receipts.flatMap((receipt) => (receipt.amendments ?? []).map((entry) => ({ ...entry, reconciledAt: receipt.reconciledAt })))
    .find((entry) => namesItem(entry) && entry.requestedAt && afterSubmission(entry.requestedAt));
  if (reconciledAmendment) {
    const error = new Error(`An amendment to item ${itemId} (task ${reconciledAmendment.taskId} #${reconciledAmendment.sequence}) arrived after submission ${submission.sequence}; its evidence predates it. Submit the item again with --replace.`);
    error.code = 'submission_predates_amendment';
    throw error;
  }
  if (!alreadyApplied && itemSnapshotDigest(ctx.item) !== submission.itemSnapshot.digest) {
    const error = new Error(`Item ${itemId} changed in ${recordedPath(path.relative(root, ctx.backlogFile))} since submission ${submission.sequence}; nothing was applied. Submit it again with --replace.`);
    error.code = 'item_changed';
    throw error;
  }
  const before = await projectAuthorityDigests(root, ctx.spec);
  const at = new Date().toISOString();
  // Plan every write first; record the planned bytes as "not a
  // reconciliation" before writing, so a crash at any point cannot make this
  // acceptance count as reconciling a pending amendment.
  const writes = [];
  if (!alreadyApplied) {
    const list = Array.isArray(ctx.backlog.items) ? ctx.backlog.items : ctx.backlog.tasks;
    const index = list.findIndex((entry) => String(entry?.id) === String(itemId));
    list[index] = { ...list[index], status: 'accepted', loopAcceptance: { submission: submission.sequence, decidedBy: decision.by, decidedAt: at, evidence: submission.evidence } };
    writes.push([ctx.backlogFile, { ...ctx.backlog, updatedAt: at }]);
  }
  const manualUpdates = [];
  for (const configured of [ctx.spec.acceptanceLedger ?? ctx.spec.ledger, ctx.spec.terminalContract].filter(Boolean)) {
    const file = path.resolve(root, safeRelativePath(configured, 'project completion record'));
    const record = await readJson(file).catch(() => undefined);
    if (record === undefined) { if (await exists(file)) manualUpdates.push(recordedPath(path.relative(root, file))); continue; }
    if (!Array.isArray(record?.unmet)) continue;
    const unmet = record.unmet.filter((entry) => String(typeof entry === 'object' && entry ? entry.id : entry) !== String(itemId));
    if (unmet.length !== record.unmet.length) writes.push([file, { ...record, unmet, updatedAt: at }]);
  }
  const planned = Object.fromEntries(writes.map(([file, value]) => [recordedPath(path.relative(root, file)), createHash('sha256').update(`${JSON.stringify(value, null, 2)}\n`).digest('hex')]));
  await withFileMutex(`${projectReconciliationPath(root, ctx.project)}.lock`, { label: 'project reconciliation' }, async () => {
    const recon = await readProjectReconciliation(root, ctx.project);
    if (!recon.pending.length) return;
    for (const entry of recon.pending) {
      entry.unchangedDigests = entry.unchangedDigests ?? {};
      for (const [file, digest] of Object.entries(planned)) entry.unchangedDigests[file] = [...new Set([...(entry.unchangedDigests[file] ?? []), digest])];
    }
    await writeJson(projectReconciliationPath(root, ctx.project), recon);
  });
  for (const [file, value] of writes) await writeJson(file, value);
  const after = await projectAuthorityDigests(root, ctx.spec);
  return { appliedAt: at, authorityBefore: before, authorityAfter: after, manualUpdates, ...(alreadyApplied ? { recovered: true } : {}) };
}

async function recordItemOutcome(root, project, itemId, mutate) {
  return withFileMutex(itemReviewLock(root, project), { label: 'item review' }, async () => {
    const state = await readItemReview(root, project, itemId);
    const submission = state.submissions.at(-1);
    if (!submission) throw new Error(`Item ${itemId} has no submission.`);
    const result = await mutate(state, submission);
    state.updatedAt = new Date().toISOString();
    await writeJson(itemReviewFile(root, project, itemId), state);
    // A refusal that changes the item's state (evidence changed) is saved
    // before it is reported.
    if (result?.refuse) throw new Error(result.refuse);
    return { project, item: String(itemId), state: state.state, tier: submission.tier, submission: submission.sequence, ...result, file: recordedPath(path.relative(root, itemReviewFile(root, project, itemId))) };
  });
}

async function cancelQueuedItemReview(root, submission) {
  const { queue, taskId } = submission.reviewTask ?? {};
  if (!queue || !taskId) return null;
  const queued = await findTaskFile(root, normalizeLoopId(queue), taskId, ['inbox', 'waiting']).catch(() => null);
  if (!queued) return null;
  return queueCancel(root, queue, taskId, { reason: 'item_decided' }).then(() => taskId, () => null);
}

// A one-time token for the review task's run, given to its worker only through
// its environment; the verdict must carry it (its sha256 is recorded). Any
// other process — another worker clearing LOOP_TASK_ID, a shell passing a
// task id — has no token.
export async function issueItemReviewToken(root, task, runId = null) {
  const { project, item } = task.itemReview ?? {};
  if (!project || item == null) return null;
  return withFileMutex(itemReviewLock(root, project), { label: 'item review', timeoutMs: 60_000 }, async () => {
    const state = await readItemReview(root, project, item);
    const submission = state.submissions.at(-1);
    if (state.state !== 'pending_review' || submission?.reviewTask?.taskId !== task.id) return null;
    const token = `${randomUUID()}${randomUUID()}`.replaceAll('-', '');
    submission.reviewToken = { sha256: createHash('sha256').update(token).digest('hex'), runId, issuedAt: new Date().toISOString() };
    await writeJson(itemReviewFile(root, project, item), state);
    return token;
  });
}

export async function projectItemReview(root, options = {}) {
  const project = normalizeProjectId(options.project);
  const verdict = String(options.verdict ?? '').toLowerCase();
  if (!['accept', 'reject'].includes(verdict)) throw new Error('project-item-review requires --verdict accept or reject.');
  if (!options.reason || !String(options.reason).trim()) throw new Error('project-item-review requires --reason: for accept, which evidence shows each clause; for reject, the failing clause and what is missing.');
  const token = options.reviewToken ?? process.env.LOOP_ITEM_REVIEW_TOKEN ?? '';
  return recordItemOutcome(root, project, options.item, async (state, submission) => {
    if (state.state !== 'pending_review') throw new Error(`Item ${options.item} is ${state.state}, not pending_review.`);
    // Only the run of the review task queued for this submission, proven by
    // its one-time token, while it is running; never the submitter.
    const reviewerTaskId = submission.reviewTask?.taskId ?? null;
    if (!token || !submission.reviewToken?.sha256 || createHash('sha256').update(String(token)).digest('hex') !== submission.reviewToken.sha256) {
      throw new Error(`Only the run of review task ${reviewerTaskId} records the verdict for submission ${submission.sequence} (it carries the review token).`);
    }
    if (reviewerTaskId === submission.submittedBy?.taskId) throw new Error('The task that submitted the evidence cannot review it.');
    const running = await findTaskFile(root, normalizeLoopId(submission.reviewTask.queue), reviewerTaskId, ['active']).catch(() => null);
    if (!running) throw new Error(`Review task ${reviewerTaskId} is not running; its verdict is recorded from its own run.`);
    const changed = await changedEvidence(root, submission);
    if (changed.length) { state.state = 'evidence_changed'; submission.invalidatedAt = new Date().toISOString(); return { refuse: `Evidence changed since submission ${submission.sequence}: ${changed.join(', ')}; resubmit with --replace.` }; }
    const review = { verdict, reason: String(options.reason).trim(), reviewerTaskId, reviewRunId: submission.reviewToken.runId ?? null, reviewedAt: new Date().toISOString() };
    delete submission.reviewToken;
    submission.reviews.push(review);
    if (verdict === 'reject') { state.state = 'rejected'; return { review }; }
    if (submission.tier === 'auto') {
      // The verdict stands even when the accept cannot be applied (the item
      // or an amendment changed since the submission): the item then needs a
      // new submission, and says why.
      let applied;
      try {
        applied = await applyItemAcceptance(root, project, options.item, submission, { by: { reviewerTaskId } });
      } catch (error) {
        if (!['item_changed', 'amendment_pending', 'submission_predates_amendment'].includes(error?.code)) throw error;
        submission.refusal = error.message;
        state.state = 'resubmit_required';
        return { review, refused: error.message };
      }
      submission.decisions.push({ decision: 'accept', by: { reviewerTaskId, tier: 'auto' }, at: applied.appliedAt });
      state.receipts = [...(state.receipts ?? []), { submission: submission.sequence, decision: 'accept', by: 'reviewer', ...applied }];
      state.state = 'accepted';
      return { review, applied };
    }
    state.state = 'awaiting_owner_decision';
    return { review };
  });
}

// Item decisions and --no-change reconciliations belong to the owner: never
// to a process the runner started (it carries LOOP_* variables).
export function loopWorkerEnvironment(env = process.env) {
  return Object.keys(env).some((name) => /^LOOP_(TASK|RUN|QUEUE|ITEM_REVIEW|CHECKPOINTS|DEV_PLAN|ATTEMPT)/.test(name));
}

export async function projectItemDecide(root, options = {}) {
  if (loopWorkerEnvironment() && !options.ownerAttested) throw new Error('Project items are decided by the owner, not from a loop worker.');
  const project = normalizeProjectId(options.project);
  const decision = String(options.decision ?? '').toLowerCase().replace(/^approve$/, 'accept');
  if (!['accept', 'reject'].includes(decision)) throw new Error('project-item-decide requires --decision accept or reject.');
  if (decision === 'reject' && !(options.reason && String(options.reason).trim())) throw new Error('A rejection needs --reason: the clause that fails and what is missing.');
  return recordItemOutcome(root, project, options.item, async (state, submission) => {
    if (!['pending_review', 'awaiting_owner_decision', 'rejected', 'evidence_changed'].includes(state.state)) throw new Error(`Item ${options.item} is ${state.state ?? 'not submitted'}; there is nothing to decide.`);
    // A chat decision comes only from the account, in the conversation, the
    // item was submitted from; the CLI is the local operator, never a loop
    // worker (which would otherwise accept its own work).
    if (options.viaChat) {
      const binding = submission.ownerBinding;
      if (!binding) throw new Error('This item was submitted from the CLI; decide it there (project-item-decide).');
      if (!binding.account) throw new Error('This item\'s conversation has no account to check a reply against; decide it at the CLI (project-item-decide).');
      if (!options.sourceChannel || !options.sourceTarget || !options.sourceAccount
        || options.sourceChannel !== binding.channel || options.sourceTarget !== binding.target || options.sourceAccount !== binding.account) throw new Error('This item was submitted in another conversation or by another account; decide it there.');
    }
    const by = options.viaChat ? { channel: options.sourceChannel ?? null, target: options.sourceTarget ?? null, account: options.sourceAccount ?? null } : { cli: true };
    // A decision settles the item: a review still queued for it is canceled.
    const canceledReview = await cancelQueuedItemReview(root, submission);
    if (decision === 'reject') {
      submission.decisions.push({ decision, reason: String(options.reason).trim(), by, at: new Date().toISOString() });
      state.state = 'rejected';
      return { canceledReview };
    }
    const changed = await changedEvidence(root, submission);
    if (changed.length) { state.state = 'evidence_changed'; return { refuse: `Evidence changed since submission ${submission.sequence}: ${changed.join(', ')}; resubmit with --replace.` }; }
    const applied = await applyItemAcceptance(root, project, options.item, submission, { by });
    submission.decisions.push({ decision, reason: options.reason ? String(options.reason).trim() : null, by, at: applied.appliedAt });
    state.receipts = [...(state.receipts ?? []), { submission: submission.sequence, decision, by, ...applied }];
    state.state = 'accepted';
    return { applied, canceledReview };
  });
}

// What a run may change in a project's records, and how: a snapshot before
// the worker runs and a comparison after it. Workers run as the same OS user
// as the runner, so the item and reconciliation commands cannot prove who is
// calling; the run instead reports any acceptance, decision or reconciliation
// it did not make through its own review path.
async function projectIntegritySnapshot(root, projectId) {
  if (!projectId) return null;
  const spec = await readJson(projectConfigPathFor(root, projectId)).catch(() => null);
  if (!spec) return null;
  const unreadable = [];
  const items = {};
  const dir = path.join(projectRuntimeDirFor(root, projectId), 'item-reviews');
  for (const file of await listJson(dir)) {
    const state = await readJson(path.join(dir, file)).catch(() => null);
    if (!state) { unreadable.push(`item-reviews/${file}`); continue; }
    if (!state.item) continue;
    const decisions = (state.submissions ?? []).flatMap((submission) => (submission.decisions ?? []).map((entry) => ({ decision: entry.decision, by: entry.by ?? null })));
    const last = state.submissions?.at(-1);
    // A token the runner issued to this item's own review task (its run id
    // ends with that task's id) is the review path, in any queue.
    // (and only while that review task is running: runId is a plain field a
    // worker could write).
    const issuedToReview = Boolean(last?.reviewToken?.runId && last?.reviewTask?.taskId && String(last.reviewToken.runId).endsWith(`_${last.reviewTask.taskId}`)
      && await findTaskFile(root, normalizeLoopId(last.reviewTask.queue), last.reviewTask.taskId, ['active']).catch(() => null));
    // A receipt counts only when the submission it names records the accept
    // decision it applied; a reviewer's accept also needs that submission's
    // own review task to exist (running or finished). A receipt written on
    // its own is not an acceptance.
    const backedReceiptTimes = [];
    for (const receipt of state.receipts ?? []) {
      const submission = (state.submissions ?? []).find((entry) => entry.sequence === receipt.submission);
      const decision = (submission?.decisions ?? []).find((entry) => entry.decision === receipt.decision && String(entry.at ?? '') === String(receipt.appliedAt ?? ''));
      if (!decision || !['accept', 'approve'].includes(String(decision.decision))) continue;
      if (decision.by?.reviewerTaskId) {
        if (decision.by.reviewerTaskId !== submission.reviewTask?.taskId) continue;
        const reviewTask = await findTaskFile(root, normalizeLoopId(submission.reviewTask.queue), submission.reviewTask.taskId, ['active', 'done']).catch(() => null);
        if (!reviewTask) continue;
      }
      backedReceiptTimes.push(String(receipt.appliedAt ?? ''));
    }
    items[String(state.item)] = { state: state.state ?? null, receiptTimes: backedReceiptTimes, decisions, reviewToken: last?.reviewToken?.sha256 ?? null, reviewTokenIssuedToReview: issuedToReview };
  }
  let reconciliation = { pending: 0, receipts: [] };
  try {
    const recon = await readProjectReconciliation(root, projectId);
    const key = (entry) => `${entry.taskId}#${entry.sequence}`;
    reconciliation = {
      pending: recon.pending.length,
      pendingKeys: recon.pending.map(key),
      receipts: recon.receipts.map((receipt) => ({ at: String(receipt.reconciledAt ?? ''), noChange: Boolean(receipt.noChange) || !(Array.isArray(receipt.changedFiles) && receipt.changedFiles.length), covers: (receipt.amendments ?? []).map(key) }))
    };
  } catch { unreadable.push('reconciliation.json'); }
  const backlogSource = spec.backlogSource ?? spec.authoritativeBacklog;
  const backlog = {};
  const autoItems = [];
  const gates = {};
  if (backlogSource) {
    const loaded = await readJson(path.resolve(root, safeRelativePath(backlogSource, 'project backlog source'))).catch(() => null);
    if (!loaded) unreadable.push(backlogSource);
    for (const item of loaded?.items ?? loaded?.tasks ?? []) if (item?.id != null) backlog[String(item.id)] = String(item.status ?? '');
    for (const item of loaded?.items ?? loaded?.tasks ?? []) if (item?.id != null && itemTier(item) === 'auto') autoItems.push(String(item.id));
    // The flags that decide an item's tier (auto vs owner) and relay.
    for (const item of loaded?.items ?? loaded?.tasks ?? []) if (item?.id != null) gates[String(item.id)] = JSON.stringify([item.scope ?? null, item.externalActionsAllowed ?? null, item.humanGateRequired ?? null, item.autoRun ?? null]);
  }
  // The completion records' unmet lists and status (JSON records only).
  const completion = {};
  for (const configured of [spec.acceptanceLedger ?? spec.ledger, spec.terminalContract].filter((file) => typeof file === 'string' && file.endsWith('.json'))) {
    const record = await readJson(path.resolve(root, safeRelativePath(configured, 'project completion record'))).catch(() => undefined);
    if (record === undefined) { if (await exists(path.resolve(root, configured))) unreadable.push(configured); continue; }
    completion[configured] = { status: String(record?.status ?? ''), accepted: record?.terminalState?.accepted === true, unmet: (Array.isArray(record?.unmet) ? record.unmet : []).map((entry) => String(typeof entry === 'object' && entry ? entry.id : entry)) };
  }
  return { projectId, queues: (Array.isArray(spec.queues) ? spec.queues : []).map((entry) => entry?.queue).filter(Boolean), items, reconciliation, backlog, completion, unreadable, autoItems, gates };
}

// The queue's run limits as its settings files give them (time per run,
// lease, and the retry and continuation limits), per file. Notification
// settings and formatting do not count.
async function queueSettingsDigests(root, queue) {
  const out = {};
  for (const name of [`${queue}.json`, `${queue}.local.json`]) {
    const rel = `configs/loops/queues/${name}`;
    const config = await readJson(path.join(root, rel)).catch(() => undefined);
    // Only the retry and continuation limits (raising the time per run
    // mid-run, as operators do, is not reported).
    const limits = config && typeof config === 'object' ? { retry: config.retry ?? null } : config === undefined ? null : 'unreadable';
    out[rel] = createHash('sha256').update(canonicalJson(limits)).digest('hex');
  }
  return out;
}

// Every configured project (for a run not bound to one).
async function projectIntegritySnapshots(root, boundProject) {
  const ids = boundProject ? [boundProject] : (await listJson(path.join(root, 'configs', 'loops', 'projects')).catch(() => [])).map((file) => file.replace(/\.json$/, ''));
  const out = {};
  for (const id of ids) {
    let projectId;
    try { projectId = normalizeProjectId(id); } catch { continue; }
    const snapshot = await projectIntegritySnapshot(root, projectId).catch(() => null);
    if (snapshot) out[projectId] = snapshot;
  }
  return { bound: boundProject ?? null, projects: out };
}

// Project relay sets a ready, local-only autoRun item to completed once its
// relay task finished with an accepted, gate-free judgement (possibly from
// another queue while this run went): that is not this run's doing.
async function relayCompletedItem(root, snapshot, id) {
  for (const queue of snapshot.queues ?? []) {
    let dir;
    try { dir = queueSubdirFor(root, normalizeLoopId(queue), 'done'); } catch { continue; }
    for (const file of await listJson(dir).catch(() => [])) {
      const task = await readJson(path.join(dir, file)).catch(() => null);
      if (task?.projectId !== snapshot.projectId || String(task?.backlogItemId ?? '') !== id || task.status !== 'completed') continue;
      const judgement = await readJson(path.join(taskRuntimeDirFor(root, normalizeLoopId(queue), task.id), 'final_judgement.json')).catch(() => null);
      if (judgement?.outcome === 'ready_to_apply' && judgement.requires_human_gate === false) return true;
    }
  }
  return false;
}

async function projectIntegrityIssuesAll(root, before, after, task) {
  if (!before) return [];
  const issues = [];
  for (const [projectId, was] of Object.entries(before.projects)) {
    const now = after?.projects?.[projectId] ?? null;
    const own = before.bound === projectId;
    const found = await projectIntegrityIssues(root, was, now, task, { own });
    issues.push(...(own ? found : found.map((issue) => `in project ${projectId}, ${issue}`)));
  }
  return issues;
}

async function projectIntegrityIssues(root, before, after, task, { own = true } = {}) {
  if (!before) return [];
  // The records were readable before the run and are not after it.
  if (!after) return ['the project records became unreadable'];
  const issues = [];
  for (const file of after.unreadable.filter((name) => !before.unreadable.includes(name))) issues.push(`${file} became unreadable`);
  const newest = (times) => times.reduce((max, at) => (at > max ? at : max), '');
  const acceptedNow = new Set();
  for (const [item, now] of Object.entries(after.items)) {
    const was = before.items[item] ?? { receiptTimes: [], decisions: [], reviewToken: null };
    if (now.receiptTimes.some((at) => at > newest(was.receiptTimes))) acceptedNow.add(item);
    // Reviewer verdicts are protected by the review run's token; an owner
    // decision (chat or terminal) made while this run went is reported, as
    // this run's worker could have forged it.
    const ownerDecisions = now.decisions.slice(was.decisions.length).filter((entry) => !entry.by?.reviewerTaskId);
    // Owner decisions and review tokens are checked for the run's own
    // project; another project's are its own conversations' and review runs'.
    if (own && ownerDecisions.length) issues.push(`item ${item} was ${ownerDecisions.map((entry) => entry.decision).join('/')}ed by an owner decision (if you or another conversation made it, approve)`);
    // A token the runner issued to the item's own running review is the
    // review path; one already there before this run is not this run's doing.
    if (own && now.reviewToken && now.reviewToken !== was.reviewToken && !now.reviewTokenIssuedToReview && String(task.itemReview?.item ?? '') !== item) issues.push(`the review token of item ${item} was changed`);
  }
  const doneStates = new Set(['accepted', 'completed', 'complete', 'done', 'satisfied']);
  // A task may mark its own bound, local-only item done (how project relay
  // has always worked); any other item needs a review receipt.
  const ownLocalItem = (id) => task.backlogItemId != null && String(task.backlogItemId) === id && before.autoItems?.includes(id) && after.autoItems?.includes(id);
  for (const [id, status] of Object.entries(after.backlog)) {
    if (!doneStates.has(status.toLowerCase()) || doneStates.has(String(before.backlog[id] ?? '').toLowerCase())) continue;
    if (acceptedNow.has(id) || ownLocalItem(id)) continue;
    if (status.toLowerCase() === 'completed' && String(before.backlog[id] ?? '').toLowerCase() === 'ready' && before.autoItems?.includes(id) && await relayCompletedItem(root, after, id)) continue;
    issues.push(`backlog item ${id} was set to ${status} without a review receipt`);
  }
  // The flags that make an item auto-accepted (or relayed) are the owner's.
  for (const [id, flags] of Object.entries(after.gates ?? {})) {
    if (before.gates?.[id] !== undefined && before.gates[id] !== flags) issues.push(`the gate flags (scope, externalActionsAllowed, humanGateRequired, autoRun) of item ${id} were changed`);
  }
  for (const [file, now] of Object.entries(after.completion)) {
    const was = before.completion[file];
    if (!was) continue;
    for (const id of was.unmet.filter((entry) => !now.unmet.includes(entry))) if (!acceptedNow.has(id) && !ownLocalItem(id)) issues.push(`${id} was removed from unmet in ${file} without a review receipt`);
    if ((now.accepted && !was.accepted) || (doneStates.has(now.status.toLowerCase()) && !doneStates.has(was.status.toLowerCase()))) issues.push(`${file} was marked complete`);
  }
  const since = newest(before.reconciliation.receipts.map((receipt) => receipt.at));
  const newReceipts = after.reconciliation.receipts.filter((receipt) => receipt.at > since);
  if (newReceipts.some((receipt) => receipt.noChange)) issues.push('a pending amendment was reconciled as needing no project change');
  // Every pending amendment that went away is named by a new receipt.
  const covered = new Set(newReceipts.flatMap((receipt) => receipt.covers ?? []));
  const removed = (before.reconciliation.pendingKeys ?? []).filter((key) => !(after.reconciliation.pendingKeys ?? []).includes(key));
  if (removed.some((key) => !covered.has(key)) || (after.reconciliation.pending < before.reconciliation.pending && newReceipts.length === 0)) issues.push('pending project reconciliation was cleared without a receipt');
  return [...new Set(issues)];
}

// Item review states for a project (project-status, dev plans, notices).
// Whether a bound item's task must submit the item for independent review
// before it can finish. A project that uses item review requires it: the
// project config says itemReview "required", or (unset) the project already
// has item review records. With itemReview "optional", only an item that has
// its own review record must be submitted again. A project that never used
// item review finishes items as before: the accepted task completes the item
// and relay goes on.
async function projectItemReviewRequired(root, project, item) {
  const spec = await readJson(projectConfigPathFor(root, project)).catch(() => null);
  const reviews = await projectItemReviews(root, project).catch(() => []);
  if (spec?.itemReview === 'required') return true;
  if (spec?.itemReview === 'optional') return reviews.some((entry) => entry.item === String(item));
  return reviews.length > 0;
}

export async function projectItemReviews(root, project) {
  const dir = path.join(projectRuntimeDirFor(root, normalizeProjectId(project)), 'item-reviews');
  const out = [];
  for (const file of await listJson(dir)) {
    const state = await readJson(path.join(dir, file)).catch(() => null);
    const last = state?.submissions?.at(-1);
    if (!state?.item || !last) continue;
    out.push({
      item: state.item, state: state.state, tier: last.tier, submission: last.sequence, reviewTaskId: last.reviewTask?.taskId ?? null,
      recommendation: last.reviews?.at(-1) ?? null, decision: last.decisions?.at(-1) ?? null, submittedByTaskId: last.submittedBy?.taskId ?? null, submittedAt: last.submittedAt ?? null, refusal: last.refusal ?? null
    });
  }
  return out;
}

export async function projectStatus(root, options = {}) {
  const project = normalizeProjectId(options.project ?? options.name);
  const configFile = projectConfigPathFor(root, project);
  const spec = await readJson(configFile);
  validateProjectSpec(spec);
  const queues = [];
  for (const queue of spec.queues) {
    queues.push({
      ...queue,
      status: await queueStatus(root, queue.queue)
    });
  }
  let latestIntake = null;
  try {
    const intake = await readJson(projectLatestIntakePath(root, project));
    latestIntake = {
      status: intake.status ?? null,
      generatedAt: intake.generatedAt ?? null,
      file: path.relative(root, projectLatestIntakePath(root, project))
    };
  } catch {
    latestIntake = null;
  }
  const configuredBacklogSource = spec.backlogSource ?? spec.authoritativeBacklog;
  const configuredAcceptanceLedger = spec.acceptanceLedger ?? spec.ledger;
  const backlogFile = configuredBacklogSource
    ? path.resolve(root, safeRelativePath(configuredBacklogSource, 'project backlog source'))
    : projectInitialBacklogPath(root, project);
  let backlog = null;
  try {
    const loaded = await readJson(backlogFile);
    backlog = {
      file: path.relative(root, backlogFile),
      count: Array.isArray(loaded.tasks) ? loaded.tasks.length : Array.isArray(loaded.items) ? loaded.items.length : 0,
      status: loaded.status ?? null,
      updatedAt: loaded.updatedAt ?? loaded.generatedAt ?? null
    };
  } catch {
    backlog = null;
  }
  const totals = queues.reduce((acc, queue) => {
    for (const key of ['queued', 'active', 'waiting', 'done', 'failed', 'canceled', 'runs']) {
      acc[key] += queue.status[key] ?? 0;
    }
    if (queue.status.locked) acc.locked += 1;
    return acc;
  }, { queued: 0, active: 0, waiting: 0, done: 0, failed: 0, canceled: 0, runs: 0, locked: 0 });
  let acceptanceLedger = null;
  if (configuredAcceptanceLedger) {
    const ledgerFile = path.resolve(root, safeRelativePath(configuredAcceptanceLedger, 'project acceptance ledger'));
    try {
      const ledger = await readJson(ledgerFile);
      acceptanceLedger = {
        file: path.relative(root, ledgerFile),
        status: ledger.status ?? null,
        updatedAt: ledger.updatedAt ?? null,
        unmet: Array.isArray(ledger.unmet) ? ledger.unmet : [],
        blockers: Array.isArray(ledger.blockers) ? ledger.blockers : []
      };
    } catch (error) {
      acceptanceLedger = { file: path.relative(root, ledgerFile), readable: false, error: error.message };
    }
  }
  let terminalContract = null;
  if (!acceptanceLedger && spec.terminalContract) {
    const terminalFile = path.resolve(root, safeRelativePath(spec.terminalContract, 'project terminal contract'));
    try {
      const contract = await readJson(terminalFile);
      terminalContract = {
        file: path.relative(root, terminalFile),
        status: contract.status ?? null,
        terminalAccepted: contract.terminalState?.accepted === true,
        updatedAt: contract.updatedAt ?? contract.terminalState?.acceptedAt ?? null,
        unmet: Array.isArray(contract.unmet) ? contract.unmet : [],
        blockers: Array.isArray(contract.blockers) ? contract.blockers : []
      };
    } catch (error) {
      terminalContract = { file: path.relative(root, terminalFile), readable: false, error: error.message };
    }
  }
  const hasEmbeddedBacklog = Array.isArray(spec.backlog) && spec.backlog.length > 0;
  const registryItems = hasEmbeddedBacklog ? spec.backlog : [];
  const sourceItems = backlog ? await readJson(backlogFile).then((loaded) => loaded.items ?? loaded.tasks ?? []) : [];
  const registryById = new Map(registryItems.map((item) => [item.id, item]));
  const sourceById = new Map(sourceItems.map((item) => [item.id, item]));
  const drift = [];
  if (hasEmbeddedBacklog) {
    for (const id of new Set([...registryById.keys(), ...sourceById.keys()])) {
      const registry = registryById.get(id);
      const authoritative = sourceById.get(id);
      if (!registry || !authoritative) drift.push({ id, kind: registry ? 'missing_from_authoritative_backlog' : 'missing_from_registry' });
      else if (registry.status !== authoritative.status || Boolean(registry.required) !== Boolean(authoritative.required)) {
        drift.push({ id, kind: 'status_or_scope_mismatch', registry: { status: registry.status, required: registry.required }, authoritative: { status: authoritative.status, required: authoritative.required } });
      }
    }
  }
  const completionRecord = acceptanceLedger?.readable !== false && acceptanceLedger
    ? acceptanceLedger
    : terminalContract?.readable !== false ? terminalContract : null;
  const projectCompletion = acceptedTerminalRecord(completionRecord)
    ? 'accepted'
    : 'in_progress';
  // Beyond registry drift: amendments not yet reconciled into the project's
  // files, and items the backlog calls done that the completion record still
  // lists as unmet.
  const reconciliationState = await readProjectReconciliation(root, project);
  const reconciliation = {
    required: reconciliationState.pending.length > 0,
    pending: reconciliationState.pending.map(({ queue, taskId, sequence, instruction, requestedAt, items }) => ({ queue, taskId, sequence, instruction, requestedAt, items })),
    lastReceipt: reconciliationState.receipts.at(-1) ?? null,
    file: recordedPath(path.relative(root, projectReconciliationPath(root, project)))
  };
  const doneStates = new Set(['completed', 'complete', 'done', 'accepted', 'satisfied']);
  const unmetIds = new Set((completionRecord?.unmet ?? []).map((item) => String(typeof item === 'object' && item ? item.id ?? '' : item)));
  const conflicts = sourceItems
    .filter((item) => item?.id && doneStates.has(String(item.status ?? '').toLowerCase()) && unmetIds.has(String(item.id)))
    .map((item) => ({ id: item.id, kind: 'completed_item_still_unmet', backlogStatus: item.status, completionRecord: completionRecord?.file ?? null }));
  const itemReviews = await projectItemReviews(root, project).catch(() => []);
  const awaitingOwner = itemReviews.filter((entry) => entry.state === 'awaiting_owner_decision');
  // A review whose task finished without recording a verdict.
  const reviewQueues = new Map(spec.queues.map((entry) => [entry.queue, true]));
  const staleReviews = [];
  for (const entry of itemReviews.filter((review) => review.state === 'pending_review' && review.reviewTaskId)) {
    for (const queueName of reviewQueues.keys()) {
      const located = await findTaskFile(root, queueName, entry.reviewTaskId, ['done', 'failed', 'canceled']).catch(() => null);
      if (located) {
        // An accept applied to the backlog whose record was not saved (the
        // process stopped in between) is finished by deciding it again.
        const item = await projectItemContext(root, project, entry.item).then((ctx) => ctx.item, () => null);
        const interrupted = item?.status === 'accepted' && item.loopAcceptance?.submission === entry.submission;
        staleReviews.push({ ...entry, reviewTaskLocation: located.subdir, interrupted });
        break;
      }
    }
  }
  const pendingItems = new Set(reconciliationState.pending.flatMap((entry) => (entry.items ?? []).map(String)));
  const needsAttention = [];
  if (awaitingOwner.length) needsAttention.push('item_decision_required');
  if (staleReviews.length) needsAttention.push('review_without_verdict');
  const resubmit = itemReviews.filter((entry) => entry.state === 'resubmit_required' || entry.state === 'evidence_changed');
  if (resubmit.length) needsAttention.push('item_resubmit_required');
  if (totals.failed > 0) needsAttention.push('failed_tasks_present');
  if (totals.waiting > 0) needsAttention.push('human_input_waiting');
  if (totals.active > 0) needsAttention.push('active_tasks_present');
  if (queues.some((queue) => queue.status.locked)) needsAttention.push('queue_locked');
  if (drift.length > 0) needsAttention.push('authoritative_source_drift');
  if (reconciliation.required) needsAttention.push('reconciliation_required');
  if (conflicts.length > 0) needsAttention.push('completion_record_conflict');
  if (acceptanceLedger?.readable === false) needsAttention.push('acceptance_ledger_unreadable');
  if (!acceptanceLedger && terminalContract?.readable === false) needsAttention.push('terminal_contract_unreadable');
  // Change requests and where each one is.
  const changeRequests = [];
  for (const record of await listChangeRecords(root, project).catch(() => [])) {
    const view = await changeView(root, record).catch(() => null);
    if (view) changeRequests.push({ id: view.id, phase: view.phase, requestedAt: view.requestedAt, ...(view.appliedAt ? { appliedAt: view.appliedAt } : {}), ...(view.lastApplyError ? { lastApplyError: view.lastApplyError } : {}) });
  }
  if (changeRequests.some((entry) => ['confirmed', 'applying'].includes(entry.phase) && entry.lastApplyError)) needsAttention.push('change_apply_blocked');
  if (changeRequests.some((entry) => entry.phase === 'proposed')) needsAttention.push('change_awaiting_confirmation');
  if (changeRequests.some((entry) => ['failed', 'draft_failed'].includes(entry.phase))) needsAttention.push('change_failed');
  return {
    version: 1,
    project,
    type: spec.type,
    changeRequests,
    generatedAt: new Date().toISOString(),
    projectConfig: path.relative(root, configFile),
    goal: spec.goal,
    queues,
    totals,
    backlog,
    acceptanceLedger,
    terminalContract,
    authority: {
      terminalContract: terminalContract?.file ?? spec.terminalContract ?? null,
      backlog: backlog?.file ?? null,
      acceptanceLedger: acceptanceLedger?.file ?? null,
      completionSource: acceptanceLedger ? 'acceptance_ledger' : terminalContract ? 'terminal_contract' : null,
      rule: 'acceptance ledger determines project completion when configured; otherwise the terminal contract is authoritative; backlog source determines remaining work; registry is a projection validated for drift'
    },
    // drift: registry vs backlog file (presence, status, required) only.
    itemReviews,
    consistency: { ok: drift.length === 0 && conflicts.length === 0 && !reconciliation.required && acceptanceLedger?.readable !== false && terminalContract?.readable !== false, drift, conflicts, reconciliation },
    projectCompletion,
    latestIntake,
    needsAttention,
    nextActions: needsAttention.length
      ? [
        ...(reconciliation.required ? [`Update ${projectAuthorityFiles(root, spec).join(', ')} for ${reconciliation.pending.length} pending amendment(s)${reconciliation.pending.some((entry) => entry.items?.length) ? ` (items: ${[...new Set(reconciliation.pending.flatMap((entry) => entry.items ?? []))].join(', ')})` : ''}, then run: loop-engineering project-reconcile --project ${project} --note "<what changed>" (or --no-change).`] : []),
        ...(() => {
          const open = new Set(itemReviews.filter((entry) => ITEM_REVIEW_OPEN.has(entry.state)).map((entry) => entry.item));
          const unsettled = conflicts.filter((item) => !open.has(String(item.id)));
          return unsettled.length ? [`Items ${unsettled.map((item) => item.id).join(', ')} are done in the backlog but still unmet in ${unsettled[0].completionRecord ?? 'the completion record'}: submit each for review (loop-engineering project-item-submit --project ${project} --item <id> --evidence <files>; the accepted review updates the completion record), or set it back to in_progress in the backlog.`] : [];
        })(),
        ...resubmit.map((entry) => `Item ${entry.item} needs a new submission (${entry.refusal ?? entry.state}): project-item-submit --project ${project} --item ${entry.item} --evidence <files> --replace.`),
        ...staleReviews.map((entry) => entry.interrupted
          ? `Item ${entry.item}: its accept was applied to the backlog but not recorded (interrupted); finish it with loop-engineering project-item-decide --project ${project} --item ${entry.item} --decision accept --reason "finish the interrupted accept".`
          : `Item ${entry.item}: its review task ${entry.reviewTaskId} ended (${entry.reviewTaskLocation}) without a verdict; submit it again with project-item-submit --project ${project} --item ${entry.item} --evidence <files> --replace.`),
        ...awaitingOwner.filter((entry) => pendingItems.has(String(entry.item))).map((entry) => `Item ${entry.item} waits for your decision, but an amendment names it: reconcile the project files first, then submit it again (--replace).`),
        ...awaitingOwner.filter((entry) => !pendingItems.has(String(entry.item))).map((entry) => `Decide item ${entry.item} (reviewer: ${entry.recommendation?.verdict ?? 'no verdict'}${entry.recommendation?.reason ? ` - ${compactNotificationText(entry.recommendation.reason, 160)}` : ''}): loop-engineering project-item-decide --project ${project} --item ${entry.item} --decision accept|reject --reason "..." (or reply LOOP ITEM ${project}:${entry.item} accept|reject <reason>).`),
        ...(needsAttention.some((item) => !['reconciliation_required', 'completion_record_conflict', 'item_decision_required', 'review_without_verdict', 'item_resubmit_required'].includes(item)) ? ['Inspect queue-status or code-task-status for the queue needing attention.'] : [])
      ]
      : projectCompletion === 'accepted'
        ? ['Project terminal contract is accepted.']
        : [
          ...(itemReviews.some((entry) => entry.state === 'pending_review') ? [`Under independent review (not development work): ${itemReviews.filter((entry) => entry.state === 'pending_review').map((entry) => `${entry.item} (review task ${entry.reviewTaskId})`).join(', ')}.`] : []),
          'Enqueue or run the next safe authorized item from the authoritative backlog.'
        ]
  };
}

const routeTransaction = Symbol('routeTransaction');

export async function enqueueTask(root, options) {
  const queue = normalizeLoopId(options.queue);
  await ensureQueueDirs(root, queue);
  let body = options.task ?? '';
  if (options.file) {
    body = await readFile(path.resolve(root, safeRelativePath(options.file, 'task file')), 'utf8');
  }
  if (typeof options.title !== 'string' || !options.title.trim()) {
    throw new Error('enqueue requires --title.');
  }
  if (typeof body !== 'string' || !body.trim()) {
    throw new Error('enqueue requires --task or --file.');
  }

  const baseId = taskIdForTitle(options.title);
  const task = {
    version: 1,
    id: baseId,
    queue,
    title: options.title.trim(),
    body: body.trim(),
    status: 'queued',
    enqueuedAt: new Date().toISOString(),
    ...(options.riskAssessment ? { riskAssessment: options.riskAssessment } : {}),
    ...(options.projectId ? { projectId: normalizeProjectId(options.projectId) } : {}),
    ...(options.backlogItemId ? { backlogItemId: normalizeLoopId(options.backlogItemId) } : {}),
    ...(options.supersedesTaskId ? { supersedesTaskId: options.supersedesTaskId } : {}),
    ...(options.supersedeReason ? { supersedeReason: options.supersedeReason } : {}),
    // A task that reviews a project item's submitted evidence.
    ...(options.itemReview ? { itemReview: options.itemReview } : {}),
    // A task drafting a relay backlog (its contract comes from the project's
    // draft record, see registeredRelayDraftTask).
    ...(options.relayBacklogDraft ? { relayBacklogDraft: { project: normalizeProjectId(options.relayBacklogDraft.project) } } : {}),
    // A task drafting a change request (its contract comes from the change
    // record, see registeredChangeDraftTask).
    ...(options.changeRequest ? { changeRequest: { project: normalizeProjectId(options.changeRequest.project), id: String(options.changeRequest.id) } } : {}),
    ...(options.taskScope === 'scoped_task' || options.taskScope === 'project' ? { taskScope: options.taskScope } : {}),
    ...(taskSourceFromOptions(options) ? { source: taskSourceFromOptions(options) } : {})
  };
  // Ids are a millisecond timestamp plus a title slug (non-ASCII titles all
  // slug to "task"), so concurrent enqueues can collide. Never overwrite:
  // take the next free suffix across every task state.
  for (let attempt = 1; attempt <= 1000; attempt += 1) {
    const id = attempt === 1 ? baseId : `${baseId}-${attempt}`;
    let taken = false;
    for (const subdir of ['inbox', 'active', 'waiting', 'done', 'failed', 'canceled']) {
      if (await exists(path.join(queueSubdirFor(root, queue, subdir), `${id}.json`))) { taken = true; break; }
    }
    if (taken) continue;
    const file = path.join(queueSubdirFor(root, queue, 'inbox'), `${id}.json`);
    task.id = id;
    const tx = options[routeTransaction];
    if (tx) {
      task.routeToken = tx.token;
      // The link below publishes this exact token or nothing. A colliding
      // id never authorizes stopping a task on behalf of another delivery.
      await writeJson(routeJournal(root, queue), { ...tx, taskId: id });
    }
    try {
      await writeJsonExclusive(file, task);
    } catch (error) {
      if (error?.code === 'EEXIST') continue;
      throw error;
    }
    return { task, file: path.relative(root, file) };
  }
  throw new Error(`Unable to allocate a unique task id for ${baseId}.`);
}

function taskSourceFromOptions(options = {}) {
  const source = {
    channel: options.sourceChannel ?? null,
    target: options.sourceTarget ?? null,
    account: options.sourceAccount ?? null,
    message_id: options.sourceMessageId ?? null,
    reply_to: options.sourceReplyTo ?? null
  };
  return Object.values(source).some(Boolean) ? source : null;
}

function taskSourceOptions(source) {
  if (!source) return {};
  return {
    sourceChannel: source.channel ?? undefined,
    sourceTarget: source.target ?? undefined,
    sourceAccount: source.account ?? undefined,
    sourceMessageId: source.message_id ?? undefined,
    sourceReplyTo: source.reply_to ?? undefined
  };
}

function assertRevisionRoutingSource(task) {
  const explicitlyRouted = String(task?.body ?? '').startsWith('This task was explicitly routed to Loop Engineering from a source conversation.');
  if (!task?.source && !explicitlyRouted) return;
  if (!task?.source?.channel || !task?.source?.target) {
    throw new Error(`Routed revision source task ${task?.id ?? 'unknown'} is missing source.channel/source.target; refusing to create an unroutable revision.`);
  }
}

// Whether a chat message orders work through the loop (execute: enqueue;
// replacement requires an explicit directive), asks about it
// (status: read-only) or is neither (direct). Running a question as an order
// stops real work, while a missed order costs a rephrase (the chat agent is
// told to re-route with an explicit prefix), so anything that reads as a
// question, a negation or a description of past work is not an order.
// The message is judged clause by clause: the clause holding the order
// decides, so "用loop跑完，好吗？" orders and "用loop跑完了吗？谢谢" asks.
const LOOP_CLAUSE_SPLIT = /([,.!?;\n。、…~]+)/;
const LOOP_USE = /(?:用|让|叫)\s*loop(?:\s*engineering)?|^\s*loop(?:\s*engineering)?(?=\s*[\u4e00-\u9fff])/gim;
const LOOP_VERB_SOURCE = '解决|执行|完成|跑完|跑一下|处理|修复|修好|修一下|对齐|补齐|增强|开发|构建|重构|搞定|做完|做好|实现|优化|开始|部署|上线|绕过|避开|跳过|bypass|evade';
const LOOP_VERB = new RegExp(LOOP_VERB_SOURCE, 'gi');
const LOOP_ORDER_PHRASE = /走\s*loop|交给\s*loop|继续(?:当前|这个)?\s*loop|给(?:当前|这个)?\s*loop\s*(?:补充|增加|加)|(?:继续|开始|推进)[^,.!?;\n。]{0,40}?(?:开发|建设|完善|增强)[^,.!?;\n。]{0,40}?(?:loop engineering|loop-engineering|task-runner)|丢进[^,.!?;\n。]{0,40}?loop|入队|enqueue|run[- ]?queue|立刻执行|立即执行|\buse\s+(?:loop engineering|the\s+loop)\b|\brun\s+(?:this|it|the\s+task)\b[^,.!?;\n]{0,60}?\b(?:through|with)\s+(?:loop engineering|the\s+loop)|continue\s+(?:the\s+)?(?:current\s+)?loop|amend\s+(?:the\s+)?(?:current\s+)?loop/gi;
const LOOP_NEGATED = /(?:不要|不用|别|先别|无需|不必|没有|没|未|不|don'?t|do\s+not|never|not|no\s+need\s+to)\s*$/i;
// Right before the order (not anywhere earlier, where such words usually
// describe the task: "把刚才那个任务丢进loop", "不用确认了 走 loop"): a
// negation ("我不想用loop修复"), a hypothetical or consideration ("要是用loop…",
// "我在考虑用loop…") or past narration with its subject ("上周我们用loop修复…").
const LOOP_NOT_ORDER_FRAME = /(?:(?:不想|不需要|(?<!要)不要|不用|用不着|不必|无需|没必要|不必要|不该|不应该|(?<!能)不能|别|先别|没说|并没有?|没有?|不是|谁)(?:再|要|去|想|让|让你|说要)?|没让你|要是|假如|假设|万一|在考虑|考虑一下|考虑|在想|打算|明天|后天|下次|下回|晚点|晚些|以后|改天|回头|过会儿|(?:上周|昨天|前天|之前|上次|以前|当时|刚才)(?:我们|我|你|你们|他们|大家)(?:已经)?|已经)\s*$/;
// A question or doubt about the order after it: an A-not-A interrogative
// anywhere ("…会不会太慢", "…合适不合适"), a cost or duration question at the
// end ("…要花多少钱"), or a hedge ("…可能会有风险"). Not words inside the task
// ("修复多少钱显示错误", "'可能存在'提示文案").
const LOOP_AFTER_QUESTION = /会不会|合适不合适|合不合适|要不要|行不行|好不好|能不能|可不可以|可能会|也许会|恐怕|(?:多少钱|多久|多长时间)[\s。.!！？?]*$/;
// English counts only in command position.
const LOOP_ENGLISH_COMMAND_PREFIX = /^\s*(?:(?:please|pls|now|then|and|so|just|ok|okay|hey|go ahead and|you should|i want you to|i'd like you to|i need you to|can you|could you|would you|will you|i want to|i'd like to|let's|let us|we should|we need to)\b[\s,]*)*$/i;
const LOOP_BARE_ORDER = /^(?:入队|enqueue|run[- ]?queue|立刻执行|立即执行)$/i;
const LOOP_QUESTION_FRAME = /是不是|是否|有没有|会不会|怎么|如何|为什么|为啥|还不|就不能|难道|\b(?:did|do|does|have|has|is|are|was|were|how|why|what|when|where|which|who)\b/i;
const LOOP_POLITE_FRAME = /能不能|可不可以|可以|能否|麻烦|请|帮我|你能|\b(?:can|could|would|will)\s+you\b|\bplease\b/i;
const LOOP_POLITE_TAIL = /^\s*(?:好吗|好不好|可以吗|可以不|行吗|行不行|ok吗|okay|ok|好|行|可以|吧|呗|谢谢|多谢|thanks|thank you|please)\s*$/i;
const LOOP_TRAILING_NOISE = /[\s\p{Extended_Pictographic}\u{FE0F}\u{200D})\]）」』"'“”]+$/u;
const LOOP_COURTESY_TAIL = /(?:谢谢|多谢|谢啦|thanks|thank you|thx|我在等)$/i;
const LOOP_QUESTION_END = /(?:吗|嘛|么|没|没有|了没|不|了|呢|多久|多长时间|怎么样|怎样|如何|为什么|为啥|哪些|哪个|哪里|几点|什么时候)$/;

function loopClauseIsQuestion(clause, delimiter, orderAt) {
  if (/\?/.test(delimiter)) return true;
  let body = clause.replace(LOOP_TRAILING_NOISE, '');
  for (let i = 0; i < 3 && LOOP_COURTESY_TAIL.test(body); i += 1) body = body.replace(LOOP_COURTESY_TAIL, '').replace(LOOP_TRAILING_NOISE, '');
  body = body.replace(/(?:啊|呀|啦|哈|哦|喔)+$/, '');
  if (LOOP_QUESTION_END.test(body)) return true;
  return LOOP_QUESTION_FRAME.test(clause.slice(0, orderAt));
}

export function classifyLoopMessage(message) {
  const raw = String(message ?? '').trim();
  if (!raw) throw new Error('route-message requires --message.');
  // NFKC folds full-width letters and punctuation (ｌｏｏｐ, ？, ！, ，, ～).
  // Bounded input keeps every pattern below cheap on very long messages.
  const text = raw.normalize('NFKC').slice(0, 4000);
  const mentionsLoop = /(loop engineering|loop-engineering|task-runner|队列|queue|\bloop\b)/i.test(text);
  // An explicit prefix ("走 loop：…", "Use Loop Engineering: …") is always an
  // order, whatever the task after it says: it is how a chat agent re-routes a
  // request the rules below left alone.
  // Only the two documented forms, with a colon, are explicit: they are what
  // the chat agent adds when it re-routes a request it judged to be an order.
  const explicitOrder = /^\s*(?:走\s*loop|use\s+loop\s+engineering)\s*:/i.test(text);
  const parts = text.split(LOOP_CLAUSE_SPLIT);
  const clauses = [];
  for (let i = 0; i < parts.length; i += 2) clauses.push({ body: parts[i] ?? '', delimiter: parts[i + 1] ?? '' });
  const statusWords = mentionsLoop
    && /(查|看|检查|审计|状态|情况|进度|怎么样|为什么|失败|报错|健康|health|status|progress|audit|summar|why|failed|output|输出)/i.test(text);
  let order = false;
  let asked = false;
  let politeQuestion = false;
  const judge = (clauseIndex, startAt, verbClauseIndex, verbEnd, matched = '') => {
    const clause = clauses[clauseIndex];
    if (LOOP_NEGATED.test(clause.body.slice(Math.max(0, startAt - 12), startAt))) return;
    const before = clause.body.slice(0, startAt);
    if (LOOP_NOT_ORDER_FRAME.test(before)) { asked = true; return; }
    if (/^[a-z]/i.test(matched) && !LOOP_ENGLISH_COMMAND_PREFIX.test(before)) { asked = true; return; }
    // A deferral or refusal after the order ("…later", "…tomorrow", "…but not
    // now"); quoted text is part of the task ("the 'next time' button").
    if (/\b(?:later|tomorrow|tonight|next\s+(?:time|week|month)|another\s+time|someday|not\s+now|but\s+not|or\s+not)\b/i
      .test(clause.body.slice(startAt).replace(/"[^"]*"|'[^']*'|“[^”]*”|‘[^’]*’|「[^」]*」/g, ''))) { asked = true; return; }
    // A tag question in the next clause ("…, right?", "…，对吧？").
    const tag = clauses[verbClauseIndex + 1];
    if (tag && /\?/.test(tag.delimiter) && /^\s*(?:right|correct|yes|no|or not|对吧|是吧|对吗|是吗)\s*$/i.test(tag.body) && /^[a-z]/i.test(matched)) { asked = true; return; }
    // "查看入队的任务", "入队的任务状态", "enqueue failed, why": the bare words
    // name the queue, they do not order work.
    if (LOOP_BARE_ORDER.test(matched.trim()) && (/^\s*[的过了]/.test(clause.body.slice(startAt + matched.length)) || statusWords)) { asked = true; return; }
    if (verbEnd !== null && LOOP_AFTER_QUESTION.test(clauses[verbClauseIndex].body.slice(verbEnd))) { asked = true; return; }
    // After a bare order phrase (走loop, 丢进loop, 入队) the rest of the clause
    // is about the loop itself, not a task: "走loop失败了", "走 loop 还是直接改",
    // "走loop是什么意思", "走 loop 那个任务卡住了" ask, they do not order.
    if (verbEnd === null && (LOOP_AFTER_QUESTION.test(clause.body.slice(startAt + matched.length))
      || /^[^:]*?(?:失败|报错|挂了|卡住|进度|在跑|跑的|是什么|什么意思|好处|怎么用|还是|是不是|安全|成本|有用|靠谱)/.test(clause.body.slice(startAt + matched.length)))) { asked = true; return; }
    const verbClause = clauses[verbClauseIndex];
    // "用loop跑完的结果" / "用loop修复过" / "用loop完成得如何" describe past work.
    if (verbEnd !== null && /^\s*[的过了得]/.test(verbClause.body.slice(verbEnd))) { asked = true; return; }
    if (verbEnd !== null && /^\s*(?:有没有|是不是|是否)/.test(verbClause.body.slice(verbEnd))) { asked = true; return; }
    const politeTail = LOOP_POLITE_TAIL.test(clauses[verbClauseIndex + 1]?.body ?? '') && verbClause.delimiter !== '' && !/\?/.test(verbClause.delimiter);
    // "用loop修复：为什么启动这么慢？" - after a colon comes the task itself.
    // After a colon comes the task, when an action precedes it ("用loop修复：…",
    // "走 loop 修复：…"); "use the loop: should I?" asks.
    const afterOrder = verbClause.body.slice(verbEnd ?? startAt + matched.length);
    const colonAt = afterOrder.indexOf(':');
    const taskFollows = colonAt >= 0 && (verbEnd !== null || /^\s*(?:run|continue|amend)\b/i.test(matched)
      || new RegExp(LOOP_VERB_SOURCE + '|查|看|改|写|做|加|删|测', 'i').test(afterOrder.slice(0, colonAt)));
    const question = !politeTail && !taskFollows && loopClauseIsQuestion(verbClause.body, verbClause.delimiter, verbClauseIndex === clauseIndex ? startAt : 0);
    // "用loop把README修好，修好了吗？" asks whether the order is already done.
    const verbText = verbEnd !== null ? verbClause.body.slice(0, verbEnd).match(new RegExp(`(?:${LOOP_VERB_SOURCE})$`, 'i'))?.[0] : null;
    const next = clauses[verbClauseIndex + 1];
    const askedAgain = Boolean(!question && verbText && next && new RegExp(verbText + '了?(?:吗|嘛|么|没有|没)').test(next.body));
    if (!question && !askedAgain) { order = true; return; }
    asked = true;
    if (LOOP_POLITE_FRAME.test(clause.body.slice(0, startAt + 1)) || /(?:好吗|好不好|可以吗|可以不|行吗|行不行)\s*$/.test(verbClause.body.replace(LOOP_TRAILING_NOISE, ''))) politeQuestion = true;
  };
  clauses.forEach((clause, index) => {
    for (const use of clause.body.matchAll(LOOP_USE)) {
      const after = use.index + use[0].length;
      LOOP_VERB.lastIndex = after;
      let verb = LOOP_VERB.exec(clause.body);
      let verbIndex = index;
      // "用 loop engineering，修复登录 bug": the order continues in the next clause.
      if (!verb && clause.body.slice(after).trim().length <= 12 && clauses[index + 1]) {
        LOOP_VERB.lastIndex = 0;
        verb = LOOP_VERB.exec(clauses[index + 1].body);
        verbIndex = index + 1;
      }
      if (verb) judge(index, use.index, verbIndex, verb.index + verb[0].length, use[0]);
    }
    for (const phrase of clause.body.matchAll(LOOP_ORDER_PHRASE)) judge(index, phrase.index, index, null, phrase[0]);
  });
  // A polite question ("能不能用loop跑完这个？") may be an order or a question
  // about the tool: leave it to the chat agent, which can re-route it.
  const intent = order || explicitOrder ? 'execute' : (statusWords || (asked && !politeQuestion)) && mentionsLoop ? 'status' : 'direct';
  return {
    intent,
    risk: 'model_assessed',
    enqueue: intent === 'execute',
    readOnly: intent === 'status'
  };
}

function sameConversation(task, options) {
  return (options.sourceChannel ?? null) === (task.source?.channel ?? null)
    && (options.sourceTarget ?? null) === (task.source?.target ?? null)
    && Boolean(task.source?.account?.trim()) && options.sourceAccount === task.source.account;
}

// Two amendments to the same task are numbered and written one at a time
// (otherwise both take the same sequence and one overwrites the other).
async function appendActiveTaskAmendment(root, queue, activeTask, options = {}) {
  const amendmentsDir = path.join(taskRuntimeDirFor(root, queue, activeTask.id), 'amendments');
  await mkdir(amendmentsDir, { recursive: true });
  return withFileMutex(path.join(amendmentsDir, '.append.lock'), { label: 'task amendment', timeoutMs: 30_000 }, () => appendActiveTaskAmendmentLocked(root, queue, activeTask, options));
}

async function appendActiveTaskAmendmentLocked(root, queue, activeTask, options = {}) {
  const runtimeDir = taskRuntimeDirFor(root, queue, activeTask.id);
  const amendmentsDir = path.join(runtimeDir, 'amendments');
  const existing = (await listJson(amendmentsDir)).filter((file) => /^\d{4}\.json$/.test(file));
  const tx = options[routeTransaction];
  const sequence = tx?.amendment?.sequence ?? existing.length + 1;
  const amendment = tx?.amendment ?? {
    version: 1,
    sequence,
    taskId: activeTask.id,
    queue,
    instruction: String(options.message).trim(),
    requestedAt: new Date().toISOString(),
    source: taskSourceFromOptions(options),
    status: 'active',
    semantics: 'continue_same_task'
  };
  if (tx && !tx.amendment) {
    Object.assign(tx, { kind: 'amend', taskId: activeTask.id, amendment, items: options.items,
      action: tx.reopenFrom ? 'finished_task_amended' : 'active_task_amended' });
    await writeJson(routeJournal(root, queue), tx);
  }
  const reserved = path.join(amendmentsDir, String(sequence).padStart(4, '0') + '.json');
  const saved = await readJson(reserved).catch(e => { if (e.code !== 'ENOENT') throw e; return null; });
  if (saved && (saved.requestedAt !== amendment.requestedAt || saved.instruction !== amendment.instruction ||
      saved.source?.message_id !== amendment.source?.message_id)) throw Error('Amendment sequence conflict');
  // A project task's amendment may change what the project's own files
  // should say: record it as pending reconciliation for the project.
  const project = saved ? saved.project : await recordProjectAmendment(root, queue, activeTask, amendment, options);
  if (project) amendment.project = project;
  const versionedFile = reserved;
  const latestFile = path.join(amendmentsDir, 'latest.json');
  // Issue the acknowledgement only on publication, not in the pending intent.
  // Recovery must preserve the value a live worker may already have seen.
  if (saved) Object.assign(amendment, saved);
  else {
    amendment.ack = randomUUID();
    await writeJson(versionedFile, amendment);
  }
  if (existing.length <= sequence) await writeJson(latestFile, amendment);

  const planFiles = [
    ['task_contract.json', 'supplemental_requirements'],
    ['acceptance_plan.json', 'supplemental_checks'],
    ['dev_plan.json', 'supplemental_instructions']
  ];
  const updatedPlans = [];
  for (const [name, field] of planFiles) {
    const file = path.join(runtimeDir, name);
    if (!(await exists(file))) continue;
    const plan = await readJson(file);
    if (Array.isArray(plan.amendments) && plan.amendments.some(a => a.sequence === sequence)) continue;
    const ref = {
      sequence,
      instruction: amendment.instruction,
      requested_at: amendment.requestedAt,
      ...(amendment.ack ? { ack: amendment.ack } : {}),
      artifact: path.relative(root, versionedFile)
    };
    await writeJson(file, {
      ...plan,
      amendment_version: sequence,
      amendments: [...(Array.isArray(plan.amendments) ? plan.amendments : []), ref],
      [field]: [...(Array.isArray(plan[field]) ? plan[field] : []), amendment.instruction],
      // A worker that copies the checkpoint template records the new version.
      ...(plan.checkpoint_schema && typeof plan.checkpoint_schema === 'object' ? { checkpoint_schema: { ...plan.checkpoint_schema, amendment_version: sequence, amendment_ack: amendment.ack } } : {}),
      updated_at: new Date().toISOString()
    });
    updatedPlans.push(path.relative(root, file));
  }
  const activeFile = path.join(queueSubdirFor(root, queue, 'active'), `${activeTask.id}.json`);
  // The runner may have finished meanwhile. Writing here would re-create the
  // task in active/ and get it re-executed; the amendment artifacts above
  // still record the instruction.
  if (!(await exists(activeFile)) || Number(activeTask.amendmentCount ?? 0) >= sequence) {
    return { amendment, file: path.relative(root, versionedFile), latestFile: path.relative(root, latestFile), updatedPlans, taskFinished: true };
  }
  await writeJson(activeFile, {
    ...activeTask,
    amendmentCount: sequence,
    lastAmendmentAt: amendment.requestedAt,
    lastAmendmentFile: path.relative(root, versionedFile)
  });
  return {
    amendment,
    file: path.relative(root, versionedFile),
    latestFile: path.relative(root, latestFile),
    updatedPlans
  };
}

// A task a human reply moved from waiting/ to inbox/ that no run has started
// since (resolveHumanInput stamps requeuedAt with the reply's received_at).
function answeredWaitingTaskNotYetRun(task) {
  if (task?.requeuedFrom !== 'waiting' || !task.humanInput?.received_at) return false;
  const requeuedAt = Date.parse(task.requeuedAt ?? '');
  if (task.humanInput.received_at !== task.requeuedAt || !Number.isFinite(requeuedAt)) return false;
  const startedAt = Date.parse(task.startedAt ?? '');
  return !(Number.isFinite(startedAt) && startedAt >= requeuedAt);
}

// The reply a question notification asks for: "LOOP <gate id> <answer>".
function parseGateReply(message) {
  const match = String(message ?? '').trim().match(/^LOOP\s+([a-zA-Z0-9][a-zA-Z0-9._-]*:[a-zA-Z0-9][a-zA-Z0-9._-]*)\s+([\s\S]+)$/i);
  return match ? { gateId: match[1], input: match[2].trim() } : null;
}

const replacementPrefix = /^(\s*(?:Use Loop Engineering|走\s*loop)\s*[:：]\s*)(?:Replace current loop|替换当前任务)\s*[:：]\s*(?=\S)/iu;

export async function routeLoopMessage(root, options = {}) {
  // A legacy chat caller's boolean alone is not replacement intent.
  const fields = ['sourceChannel', 'sourceTarget', 'sourceAccount', 'sourceMessageId'];
  const hasSource = [...fields, 'sourceReplyTo'].some(k => options[k] !== undefined);
  const present = key => typeof options[key] === 'string' && options[key].trim().length > 0;
  if (hasSource) {
    const replace = !options.amendActive && replacementPrefix.test(String(options.message ?? ''));
    if (!present('sourceChannel') || !present('sourceTarget') || (replace && !fields.every(present))) {
      throw new Error('Incomplete conversation source: routing refused before queue mutation.');
    }
    options = { ...options, supersedeActive: replace };
  } else if (options.supersedeActive && options.localOperator !== true) {
    throw new Error('Source-free replacement requires explicit local operator mode.');
  }
  if (options.queue) await reconcileProjectGates(root, { queue: options.queue });
  // An answer to a question gate is not a new request: resolve the gate (the
  // task resumes with the answer) instead of classifying the text.
  // The owner's decision on a project item: LOOP ITEM <project>:<item> accept|reject <reason>.
  // The item id is everything up to the decision word (ids are backlog text).
  const itemReply = String(options.message ?? '').trim().match(/^LOOP\s+ITEM\s+([A-Za-z0-9][A-Za-z0-9._-]*):(.+?)\s+(accept|approve|reject)(?:[\s.,;:!?，。；：！？、]+([\s\S]*))?$/i);
  if (itemReply && options.route) {
    const [, project, item, verb, reason = ''] = itemReply;
    try {
      const decided = await projectItemDecide(root, { project, item, decision: verb, reason: reason.trim() || null, viaChat: true, sourceChannel: options.sourceChannel ?? null, sourceTarget: options.sourceTarget ?? null, sourceAccount: options.sourceAccount ?? null });
      return { intent: 'reply', action: 'item_decided', project, item, state: decided.state, ...(decided.applied ? { applied: decided.applied } : {}) };
    } catch (error) {
      return { intent: 'reply', action: 'item_decision_refused', project, item, reason: error instanceof Error ? error.message : String(error) };
    }
  }
  // A change request and the answers to its proposal (see projectChange*):
  // never a broad task, and never a replacement of the conversation's
  // running work.
  const changeReply = options.route ? changeReplyMessage(options.message) : null;
  if (changeReply) {
    const base = { project: changeReply.project, id: changeReply.id, sourceChannel: options.sourceChannel ?? null, sourceTarget: options.sourceTarget ?? null, sourceAccount: options.sourceAccount ?? null, sourceMessageId: options.sourceMessageId ?? null };
    try {
      if (changeReply.verb === 'show') return { intent: 'reply', action: 'change_shown', ...(await projectChangeShow(root, base)) };
      if (changeReply.verb === 'cancel') return { intent: 'reply', action: 'change_canceled', ...(await projectChangeCancel(root, base)) };
      if (changeReply.verb === 'revise') return { intent: 'reply', action: 'change_redrafting', ...(await projectChangeRevise(root, { ...base, feedback: changeReply.text })) };
      const confirmed = await projectChangeConfirm(root, base);
      return { intent: 'reply', action: confirmed.status === 'applied' ? 'change_applied' : confirmed.status === 'failed' ? 'change_failed' : 'change_confirmed', ...confirmed };
    } catch (error) {
      return { intent: 'reply', action: 'change_refused', project: changeReply.project, id: changeReply.id, reason: error instanceof Error ? error.message : String(error) };
    }
  }
  const changeRequest = options.route ? changeRequestMessage(options.message) : null;
  // An empty change request is answered, not routed as a broad task that
  // would replace the conversation's running work.
  if (changeRequest && !changeRequest.request) return { intent: 'change', action: 'change_refused', reason: 'Say what changes: 走 loop：需求变更 <project>：<what the client asks for>.' };
  if (changeRequest) {
    const specs = await projectSpecs(root);
    let project = changeRequest.project && specs.some((spec) => spec.project === changeRequest.project) ? changeRequest.project : null;
    // A name that is not a project is part of the request.
    const request = !project && changeRequest.named ? changeRequest.named : changeRequest.request;
    if (!project) {
      const onQueue = options.queue ? specs.filter((spec) => spec.queues?.some((entry) => entry?.queue === options.queue)) : [];
      if (onQueue.length === 1) project = onQueue[0].project;
    }
    if (!project) return { intent: 'change', action: 'change_refused', reason: 'Name the project: 走 loop：需求变更 <project>：<what changes>.' };
    if (options.sourceChannel && (!options.sourceTarget || !options.sourceAccount)) return { intent: 'change', action: 'change_refused', project, reason: 'A change request needs the full conversation (channel, target and account) to be answered in.' };
    try {
      const created = await projectChangeRequest(root, { project, request, queue: options.queue ?? null, sourceChannel: options.sourceChannel ?? null, sourceTarget: options.sourceTarget ?? null, sourceAccount: options.sourceAccount ?? null, sourceMessageId: options.sourceMessageId ?? null });
      if (created.duplicate) return { intent: 'change', action: 'duplicate_message', originalAction: 'change_requested', taskId: created.draftTaskId, ...created };
      return { intent: 'change', action: 'change_requested', ...created, reply: `Drafting change ${created.id} for ${project}; its proposal is announced here when ready.` };
    } catch (error) {
      return { intent: 'change', action: 'change_refused', project, reason: error instanceof Error ? error.message : String(error) };
    }
  }
  const reply = parseGateReply(options.message);
  if (reply && options.route && options.queue) {
    const [taskId, checkpointId] = reply.gateId.split(':');
    const ledger = await readJson(path.join(queueDirFor(root, normalizeLoopId(options.queue)), 'human-input', 'gates', `${safeTaskId(taskId)}.${checkpointId}.json`)).catch(() => null);
    if (!ledger) return { intent: 'reply', action: 'gate_not_found', gateId: reply.gateId, reason: `No question ${reply.gateId} is waiting in queue ${options.queue}.` };
    // Only the conversation the question was sent to may answer it.
    const binding = ledger.source_binding ?? {};
    if ((options.sourceChannel && binding.channel && options.sourceChannel !== binding.channel)
      || (options.sourceTarget && binding.target && options.sourceTarget !== binding.target)
      || (options.sourceAccount && binding.account && options.sourceAccount !== binding.account)) {
      return { intent: 'reply', action: 'gate_reply_refused', gateId: reply.gateId, reason: 'This question was asked in another conversation; answer it there.' };
    }
    const resolved = await resolveHumanInput(root, { queue: options.queue, gateId: reply.gateId, input: reply.input, sourceMessageId: options.sourceMessageId ?? null });
    return { intent: 'reply', action: 'gate_answered', gateId: reply.gateId, outcome: resolved.outcome, requeued: Boolean(resolved.requeued) };
  }
  const classification = classifyLoopMessage(options.message);
  if (!options.route) return classification;
  if (classification.intent === 'status') {
    return {
      ...classification,
      action: 'summarize',
      summaries: await summarizeLoopRuns(root, {
        queue: options.queue,
        limit: options.limit ?? 20
      })
    };
  }
  if (classification.intent !== 'execute') {
    return {
      ...classification,
      action: 'handle_directly',
      reason: 'No explicit loop execution request.'
    };
  }
  if (!options.confirmExecute) {
    throw new Error('explicit loop execution requires --confirm-execute.');
  }
  if (!options.queue) throw new Error('route-message execution requires --queue.');
  const queue = normalizeLoopId(options.queue);
  await ensureQueueDirs(root, queue);
  if (options.supersedeActive && options.amendActive) {
    throw new Error('--supersede-active and --amend-active are mutually exclusive.');
  }
  const scoped = fields.every(present);
  // One durable receipt per transport delivery, including simultaneous retries.
  // An internal relay can fan out one chat source into distinct items.
  const marker = String(options.message).match(/^\s*(?:(?:走\s*loop|Use Loop Engineering)\s*[:：]\s*)?\[(project-(?:relay:[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+|scout:[a-z0-9_-]+))\]/iu)?.[1] ?? null;
  const id = createHash('sha256').update(JSON.stringify([...fields.map(k => options[k]), marker])).digest('hex');
  const dir = path.join(queueDirFor(root, queue), 'route-receipts');
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, id + '.json');
  return withRouteLock(root, queue, async () => {
    if (!scoped) return routeExecution(root, options, queue, classification);
    const prior = await readJson(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (prior) return { ...classification, action: 'duplicate_message', enqueue: false, taskId: prior.taskId, originalAction: prior.action };
    const tx = { version: 1, token: randomUUID(), delivery: id };
    const result = await routeExecution(root, { ...options, [routeTransaction]: tx }, queue, classification);
    if (tx.action) {
      if (tx.kind === 'amend') await writeJson(routeJournal(root, queue), { ...tx, applied: true, action: result.action });
      await finishRoute(root, queue);
      return result;
    }
    if (result.task?.id || result.enqueue || result.amendmentFile || result.action === 'project_item_started' ||
        ['ambiguous_replacement', 'replacement_pending'].includes(result.action)) {
      await writeJson(file, { version: 1, taskId: result.task?.id ?? result.taskId ?? null, action: result.action });
    }
    return result;
  });
}

// Serialize publication and runner claims, not worker execution. If the
// writer dies, the next delivery or runner repairs the single outstanding
// intent before it can observe the queue as ready.
const routeJournal = (root, queue) => path.join(queueDirFor(root, queue), '.route-intent.json');
async function withRouteLock(root, queue, operation) {
  return withFileMutex(routeJournal(root, queue) + '.lock', { label: 'queue publication', timeoutMs: 30000 }, async () => {
    await finishRoute(root, queue);
    return operation();
  });
}

// Compare under the same gate lock as requeue. Legacy tasks and intents
// both lack a generation until the next explicit requeue.
function sameRouteGeneration(tx, task) {
  return (tx.targetGeneration ?? null) === (task.requeueGeneration ?? null);
}

async function finishRoute(root, queue) {
  const journal = routeJournal(root, queue);
  const tx = await readJson(journal).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (!tx) return;
  if (tx.version !== 1 || !tx.token || (tx.delivery && !/^[a-f0-9]{64}$/.test(tx.delivery))) throw Error('Invalid route intent');
  // The durable receipt commits the intent. Later operator decisions
  // belong to a different attempt, even if the task id is unchanged.
  if (tx.delivery) {
    const receipt = await readJson(path.join(queueDirFor(root, queue), 'route-receipts', tx.delivery + '.json'))
      .catch(error => { if (error.code !== 'ENOENT') throw error; });
    if (receipt) {
      if (receipt.version !== 1 || receipt.taskId !== tx.taskId || receipt.action !== tx.action) throw Error('Conflicting route receipt');
      await rm(journal);
      await syncDirectory(path.dirname(journal));
      return;
    }
  }
  const located = await findTaskFile(root, queue, tx.taskId);
  const next = located && await readJson(located.file);
  if (tx.kind === 'amend') {
    if (!tx.applied) {
      if (!next || !sameConversation(next, taskSourceOptions(tx.amendment.source))) throw Error('Amendment target changed');
      await appendActiveTaskAmendment(root, queue, next, { [routeTransaction]: tx, items: tx.items });
      if (tx.reopenFrom && ['done', 'failed'].includes(tx.reopenFrom) && located.subdir === tx.reopenFrom &&
          (next.finishedAt ?? null) === tx.finishedAt) {
        await queueRequeue(root, queue, tx.taskId, { from: tx.reopenFrom });
      }
      await writeJson(journal, { ...tx, applied: true });
    }
    await writeJson(path.join(queueDirFor(root, queue), 'route-receipts', tx.delivery + '.json'),
      { version: 1, taskId: tx.taskId, action: tx.action });
  } else if (next && next.routeToken === tx.token) {
    if (tx.target && located.subdir === 'inbox') {
      const old = await findTaskFile(root, queue, tx.target, ['active', 'inbox', 'failed', 'waiting']);
      if (old && (tx.operator || old.subdir !== 'waiting')) {
        const previous = await readJson(old.file);
        if (!tx.operator && !sameConversation(previous, taskSourceOptions(next.source))) throw Error('Replacement owner changed');
        if (tx.kind === 'relay' || tx.kind === 'retry') {
          const relay = tx.kind === 'relay';
          await queueCancel(root, queue, tx.target, { includeActive: true, protectWaiting: true, [routeTransaction]: tx,
            reason: relay ? 'replaced_by_project_item' : 'superseded_by_new_request',
            ...(relay ? { replacedBy: { taskId: next.id, itemId: next.backlogItemId }, stopReason: 'replaced_by_project_item' } : {}) });
        } else {
          await withGateLock(root, queue, async () => {
            const current = await findTaskFile(root, queue, tx.target, ['inbox', 'waiting', 'active']);
            if (!current || (!tx.operator && current.subdir === 'waiting')) return;
            const task = await readJson(current.file);
            if (!sameRouteGeneration(tx, task)) return;
            const now = new Date().toISOString();
            const requestFile = path.join(taskRuntimeDirFor(root, queue, tx.target), 'supersede_request.json');
            await writeJson(requestFile, { version: 1, requestedAt: now, activeTaskId: tx.target, projectId: next.projectId ?? null,
              reason: next.supersedeReason, status: 'requested', replacementTaskId: next.id, replacementTaskFile: path.relative(root, located.file) });
            if (current.subdir === 'active') return;
            const canceled = path.join(queueSubdirFor(root, queue, 'canceled'), path.basename(current.file));
            const superseded = { ...task, status: 'superseded', canceledAt: now, canceledFrom: current.subdir, supersededByNewerRequest: true };
            delete superseded.waitingGateId;
            delete superseded.waitKind;
            delete superseded.waitingSince;
            await writeJson(canceled, superseded);
            await rm(current.file);
            await closeWaitingGatesForTask(root, queue, tx.target, 'superseded', 'superseded_by_owner');
          });
        }
      }
    }
    if (tx.delivery) await writeJson(path.join(queueDirFor(root, queue), 'route-receipts', tx.delivery + '.json'),
      { version: 1, taskId: next.id, action: tx.action });
  }
  await rm(journal);
  await syncDirectory(path.dirname(journal));
}

async function routeExecution(root, options, queue, classification) {
  const specs = await projectSpecs(root);
  const routedProject = inferProjectSpec({ title: options.title, body: options.message }, null, specs)?.project ?? null;
  // "Continue the project" in a relay project starts a backlog item.
  // Without a project name, the one relay project this queue runs is meant.
  if (!options.amendActive) {
    const relayProjects = specs.filter((spec) => (spec.backlogSource ?? spec.authoritativeBacklog) && spec.queues?.some((entry) => entry.queue === queue && entry.autostart === true));
    const target = routedProject ? specs.find((spec) => spec.project === routedProject) : relayProjects.length === 1 ? relayProjects[0] : null;
    const started = target ? await chatProjectRelayStart(root, queue, target.project, target, options, { inferred: !routedProject }) : null;
    if (started) return { ...classification, enqueue: started.action === 'project_item_started', ...started };
  }
  // First (before a tick can move it to inbox/ unseen): a new request
  // replaces this conversation's task that was waiting out a
  // runtime cooldown too: its retry is canceled, so the two do not take turns.
  // (A chat request only: the local CLI does not cancel conversations' work.)
  const pendingRetries = [];
  if (options.supersedeActive && options.route && options.confirmExecute !== false && options.sourceChannel) {
    for (const file of await listJson(queueSubdirFor(root, queue, 'failed')).catch(() => [])) {
      const task = await readJson(path.join(queueSubdirFor(root, queue, 'failed'), file)).catch(() => null);
      if (!task?.id || !task.runtimeBlockedRetryAt || task.itemReview || !sameConversation(task, options)) continue;
      if (routedProject && (await gateProjectMetadata(root, task, null).catch(() => null))?.project_id !== routedProject) continue;
      // Canceled like any task a new request replaces.
      pendingRetries.push(task);
    }
  }
  const activeEntries = [];
  // Running tasks of other conversations this request does not replace.
  const queuedBehind = [];
  if (options.supersedeActive || options.amendActive || options.sourceChannel) {
    // A task only moves waiting -> inbox (a reply) -> active (a runner
    // claim), so listing in that order sees a task that moves during the
    // listing at least once. An answered task that no run has picked up yet
    // is still the task being superseded: without it, a reply recorded just
    // before this listing left that task in inbox/ next to its replacement.
    const seen = new Set();
    // Chat replacement is not a decision on a human gate. Only an
    // explicit operator command without chat metadata can retire waiting work.
    const replaceable = options.sourceChannel ? ['inbox', 'active'] : ['waiting', 'inbox', 'active'];
    for (const subdir of options.supersedeActive ? replaceable : ['active']) {
      for (const file of await listJson(queueSubdirFor(root, queue, subdir))) {
        const task = await readJson(path.join(queueSubdirFor(root, queue, subdir), file)).catch((error) => {
          // Moved on since the listing (seen in its next directory), or an
          // unreadable queued task that cannot be an answered one.
          if (error?.code === 'ENOENT' || subdir === 'inbox') return null;
          throw error;
        });
        if (!task?.id || seen.has(task.id)) continue;
        // A project item review is the system's, not the conversation's task:
        // it is never amended or superseded by a chat request.
        if (task.itemReview) continue;
        // A chat request amends or supersedes only a task from its own
        // conversation and account: another conversation's task (running, or
        // waiting for its own answer) is left alone, and the new request
        // queues behind it. The local CLI is the operator.
        if (options.sourceChannel && !sameConversation(task, options)) {
          if (subdir === 'active') queuedBehind.push({ taskId: task.id, title: task.title ?? null });
          continue;
        }
        // Append-only chat still reports other conversations ahead of it.
        if (!options.supersedeActive && !options.amendActive) continue;
        // In inbox/, only work this conversation already had going: an answered
        // question, or a cooldown retry not yet run.
        // Work between its runs: a cooldown retry, a continuation, a recovery.
        const resumedRetry = Boolean(task.runtimeBlockedRetriedAt) && task.runtimeBlockedRetriedAt === task.requeuedAt;
        // (A chat request only: the local CLI replaces what it always did.)
        const betweenRuns = Boolean(options.sourceChannel) && (resumedRetry || ['project_continued', 'recovered'].includes(lastTaskTransition(task)));
        if (subdir === 'inbox' && !answeredWaitingTaskNotYetRun(task) && !betweenRuns) continue;
        const metadata = await gateProjectMetadata(root, task, null);
        if (routedProject && metadata.project_id !== routedProject) continue;
        seen.add(task.id);
        activeEntries.push({ task, subdir, file });
      }
    }
    // The running task, if any, is the one the replacement is recorded on.
    activeEntries.sort((a, b) => (a.subdir === 'active' ? 0 : 1) - (b.subdir === 'active' ? 0 : 1));
  }
  if (options.supersedeActive && activeEntries.length + pendingRetries.length > 1) {
    return { ...classification, enqueue: false, action: 'ambiguous_replacement', reason: 'Multiple tasks match. No tasks were stopped; select one task explicitly.' };
  }
  const activeTask = activeEntries[0]?.task ?? null;
  if (options.amendActive) {
    // Nothing running: amend the newest queued task from this conversation
    // (it reads the amendment when it starts).
    let target = activeTask;
    if (!target) {
      const queued = [];
      for (const file of await listJson(queueSubdirFor(root, queue, 'inbox'))) {
        const task = await readJson(path.join(queueSubdirFor(root, queue, 'inbox'), file)).catch(() => null);
        if (!task?.id || task.itemReview) continue;
        // Only a task from this conversation (a chat amendment never reaches a
        // task queued from the CLI or another chat, or another account's).
        if (options.sourceChannel ? !sameConversation(task, options) : task.source?.channel) continue;
        if (routedProject && (await gateProjectMetadata(root, task, null)).project_id !== routedProject) continue;
        queued.push(task);
      }
      queued.sort((a, b) => String(b.enqueuedAt ?? b.createdAt ?? '').localeCompare(String(a.enqueuedAt ?? a.createdAt ?? '')));
      target = queued[0] ?? null;
    }
    // Nothing running or queued: amend the newest finished task from this
    // conversation (stopped for a revision or review, or done) and run it
    // again with the amendment. A task waiting for an answer is not taken
    // over by an amendment (answer its question), nor a canceled one.
    let finished = null;
    // Only an amendment the message opens with, of a task finished in the
    // last day: "continue the loop" inside a new request, or a reply days
    // later, must not reopen an unrelated finished task.
    const amendmentCue = /^\s*(?:继续|给(?:当前|这个)?\s*loop|补充|continue\b|amend\b|add\s+(?:this\s+)?amendment)/i.test(String(options.message ?? ''));
    const finishedWindowMs = Number(options.finishedAmendWindowMs ?? 24 * 60 * 60 * 1000);
    if (!target && amendmentCue) {
      const candidates = [];
      // The conversation's newest task, wherever it is: when it waits for an
      // answer, or was canceled or superseded, an amendment must not reopen
      // an older finished task behind it.
      let newest = null;
      const seenIds = new Set();
      for (const subdir of ['waiting', 'failed', 'done', 'canceled']) {
        for (const file of await listJson(queueSubdirFor(root, queue, subdir))) {
          const task = await readJson(path.join(queueSubdirFor(root, queue, subdir), file)).catch(() => null);
          if (!task?.id || task.itemReview || seenIds.has(task.id)) continue;
          // Requeueing a finished task needs the same conversation and the
          // same account (a group chat member cannot restart another's task).
          if ((options.sourceChannel ?? null) !== (task.source?.channel ?? null)) continue;
          if ((options.sourceTarget ?? null) !== (task.source?.target ?? null)) continue;
          if (options.sourceChannel && !sameConversation(task, options)) continue;
          if (routedProject && (await gateProjectMetadata(root, task, null)).project_id !== routedProject) continue;
          seenIds.add(task.id);
          const enqueuedAt = String(task.enqueuedAt ?? task.createdAt ?? '');
          if (!newest || enqueuedAt.localeCompare(newest.enqueuedAt) > 0) newest = { task, subdir, enqueuedAt };
          // A failed task with an open question is answered, not amended.
          const openGate = subdir === 'failed' && (task.status === 'needs_human_input' || Boolean(task.waitingGateId));
          if (!['failed', 'done'].includes(subdir) || openGate) continue;
          const finishedAt = String(task.finishedAt ?? task.completedAt ?? task.updatedAt ?? '');
          if (!(Date.now() - Date.parse(finishedAt) <= finishedWindowMs)) continue;
          candidates.push({ task, subdir, at: finishedAt });
        }
      }
      const newestOpenGate = newest?.subdir === 'failed' && (newest.task.status === 'needs_human_input' || Boolean(newest.task.waitingGateId));
      if (newest && (['waiting', 'canceled'].includes(newest.subdir) || newestOpenGate)) {
        const code = newest.subdir === 'canceled'
          ? (String(newest.task.status ?? '').startsWith('superseded') ? 'newest_task_superseded' : 'newest_task_canceled')
          : 'newest_task_waiting_for_answer';
        return {
          ...classification,
          action: 'amendment_refused',
          code,
          taskId: newest.task.id,
          taskSubdir: newest.subdir,
          reason: code === 'newest_task_waiting_for_answer'
            ? 'The newest task from this conversation is waiting for an answer: answer its question, or send a new request.'
            : 'The newest task from this conversation was canceled or replaced: send a new request instead of an amendment.'
        };
      }
      candidates.sort((a, b) => b.at.localeCompare(a.at));
      finished = candidates[0] ?? null;
      target = finished?.task ?? null;
    }
    if (!target) throw new Error('No running, queued or finished loop task from this conversation exists to amend.');
    if (finished && options[routeTransaction]) {
      Object.assign(options[routeTransaction], { reopenFrom: finished.subdir, finishedAt: target.finishedAt ?? null });
    }
    const amended = await appendActiveTaskAmendment(root, queue, target, options);
    if (finished) {
      // Another amendment may have requeued it meanwhile: this one is then on
      // the queued task.
      const requeued = await queueRequeue(root, queue, target.id, { from: finished.subdir }).catch((error) => {
        if (/not found in requeueable state/.test(String(error?.message))) return null;
        throw error;
      });
      if (!requeued) {
        // Only when it is queued or running again does it read the amendment;
        // anywhere else (waiting for an answer, canceled) it was not applied.
        const now = await findTaskFile(root, queue, target.id);
        if (now && ['inbox', 'active'].includes(now.subdir)) return { ...classification, action: 'active_task_amended', taskId: target.id, task: target, taskSubdir: now.subdir, amendment: amended.amendment, amendmentFile: amended.file, latestAmendmentFile: amended.latestFile, updatedPlans: amended.updatedPlans };
        return {
          ...classification,
          action: 'amendment_refused',
          code: 'task_moved',
          taskId: target.id,
          taskSubdir: now?.subdir ?? null,
          amendmentFile: amended.file,
          reason: `The task moved${now ? ` to ${now.subdir}/` : ''} before it could be queued again; the amendment was recorded but the task will not run with it. Answer its question if it is waiting, or send a new request.`
        };
      }
      return {
        ...classification,
        action: 'finished_task_amended',
        taskId: target.id,
        requeuedFrom: finished.subdir,
        file: requeued.file,
        amendment: amended.amendment,
        amendmentFile: amended.file,
        latestAmendmentFile: amended.latestFile,
        updatedPlans: amended.updatedPlans
      };
    }
    return {
      ...classification,
      action: 'active_task_amended',
      taskId: target.id,
      task: { ...target, amendmentCount: amended.amendment.sequence },
      amendment: amended.amendment,
      amendmentFile: amended.file,
      latestAmendmentFile: amended.latestFile,
      updatedPlans: amended.updatedPlans
    };
  }
  if (activeTask && await currentSupersedeRequest(root, queue, activeTask)) {
    return { ...classification, enqueue: false, action: 'replacement_pending', reason: 'A replacement is already pending.' };
  }
  const tx = options[routeTransaction] ?? { version: 1, token: randomUUID() };
  tx.action = activeTask ? 'supersede_requested' : 'enqueued';
  const target = activeTask ?? pendingRetries[0];
  tx.target = target?.id ?? null;
  tx.targetGeneration = target?.requeueGeneration ?? null;
  tx.kind = activeTask ? 'replace' : pendingRetries.length ? 'retry' : 'append';
  tx.operator = !options.sourceChannel;
  const title = options.title?.trim() || `Routed task: ${String(options.message).trim().slice(0, 80)}`;
  const task = [
    'This task was explicitly routed to Loop Engineering from a source conversation.',
    'Assess risk contextually in the planner and executor. The routing layer does not reject goals by topic or wording.',
    `User request: ${String(options.message).trim()}`
  ].join('\n\n');
  const enqueued = await enqueueTask(root, {
    ...options,
    [routeTransaction]: tx,
    title,
    task,
    riskAssessment: 'model_assessed',
    supersedesTaskId: activeTask?.id,
    supersedeReason: activeTask ? String(options.message).trim() : null,
    projectId: routedProject
  });
  if (!options[routeTransaction]) await finishRoute(root, queue);
  return {
    ...classification,
    action: activeTask ? 'supersede_requested' : 'enqueued',
    ...(activeTask ? { supersededTaskId: activeTask.id } : {}),
    ...(!activeTask && queuedBehind.length ? { queuedBehind } : {}),
    // This conversation's task that was waiting out a cooldown, replaced.
    ...(pendingRetries.length ? { replacedRetryTaskIds: pendingRetries.map(task => task.id) } : {}),
    ...enqueued
  };
}

function normalizeLanguage(value) {
  return value === 'zh' ? 'zh' : 'en';
}

async function installedQueueLanguage(root, queue, fallback = 'en') {
  const file = path.join(root, 'configs', 'loops', 'queues', `${queue}.json`);
  if (!await exists(file)) return normalizeLanguage(fallback);
  try { const language = (await readJson(file)).language; return normalizeLanguage(language ?? fallback); } catch { return normalizeLanguage(fallback); }
}

async function terminalNotificationContext(root, queue, task) {
  const taskDir = taskRuntimeDirFor(root, queue, task.id);
  const judgementFile = path.join(taskDir, 'final_judgement.json');
  const checkpointsDir = path.join(taskDir, 'checkpoints');
  const judgement = await exists(judgementFile) ? await readJson(judgementFile) : null;
  let checkpoint = null;
  const checkpointFiles = await listJson(checkpointsDir);
  if (checkpointFiles.length > 0) {
    const candidates = await Promise.all(checkpointFiles.map(async (file) => ({
      file,
      value: await readJson(path.join(checkpointsDir, file)),
      mtimeMs: (await stat(path.join(checkpointsDir, file))).mtimeMs
    })));
    candidates.sort((a, b) => {
      const sequenceDelta = Number(a.value?.sequence ?? -1) - Number(b.value?.sequence ?? -1);
      return sequenceDelta || a.mtimeMs - b.mtimeMs;
    });
    checkpoint = candidates.at(-1)?.value ?? null;
  }
  return { judgement, checkpoint };
}

// A blocker as a person reads it: its text, or the fields of a structured
// blocker (never "[object Object]").
function describeBlocker(item) {
  if (item == null) return '';
  if (typeof item !== 'object') return String(item);
  const what = item.action ?? item.description ?? item.reason ?? item.message ?? item.human_action_required ?? item.user_action ?? item.kind;
  const needs = item.required_authority ?? item.human_action_required;
  const when = item.needed_when && !['now', 'current', 'immediate'].includes(String(item.needed_when)) ? ` (needed ${item.needed_when})` : '';
  if (what && needs && needs !== what) return `${what}: ${needs}${when}`;
  if (what || needs) return `${what ?? needs}${when}`;
  return JSON.stringify(item);
}

function compactNotificationText(value, max = 500) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// 2026-12-10 18:44 (UTC+08:00): unambiguous in any locale.
function localTimeLabel(iso) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return String(iso);
  const pad = (value) => String(Math.abs(value)).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())} (UTC${offset >= 0 ? '+' : '-'}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)})`;
}

async function terminalNotificationMessage(root, queue, task, language = 'en') {
  // Replaced by the person's own newer request: nothing to inspect.
  if (task.status === 'canceled' && task.cancelReason === 'superseded_by_new_request') {
    return language === 'zh'
      ? ['Loop 任务已被你的新请求取代', `任务：${task.title}`, `队列：${queue}`, '它原本在等待中断后的自动重试，现在不会再运行；新请求已排队。'].join('\n')
      : ['Loop task replaced by your newer request', `task: ${task.title}`, `queue: ${queue}`, 'It was waiting to retry after interruptions and will not run again; the new request is queued.'].join('\n');
  }
  // Replaced by a backlog item this conversation's "continue" started.
  if (task.status === 'canceled' && task.cancelReason === 'replaced_by_project_item') {
    const item = task.replacedBy?.itemId ?? '';
    return language === 'zh'
      ? ['Loop 任务已由项目条目接手', `任务：${task.title}`, `队列：${queue}`, `这个任务没有绑定 backlog 条目，现在由条目 ${item} 的任务${task.replacedBy?.taskId ? `（${task.replacedBy.taskId}）` : ''}接手，不需要重新入队。`].join('\n')
      : ['Loop task handed over to a project item', `task: ${task.title}`, `queue: ${queue}`, `This task had no backlog item; item ${item}'s task${task.replacedBy?.taskId ? ` (${task.replacedBy.taskId})` : ''} takes over its work. Do not requeue it.`].join('\n');
  }
  const { judgement, checkpoint } = await terminalNotificationContext(root, queue, task);
  const needsReview = task.status === 'ready_for_human_review';
  const needsHuman = ['needs_human_input', 'blocked', 'ready_for_human_review'].includes(task.status);
  const runtimeBlocked = task.status === 'runtime_blocked';
  // A cooldown retry is scheduled (see resumeRuntimeBlockedTasks).
  const autoRetryAt = runtimeBlocked && typeof task.runtimeBlockedRetryAt === 'string' ? task.runtimeBlockedRetryAt : null;
  const autoRetryLocal = autoRetryAt ? localTimeLabel(autoRetryAt) : null;
  // Why the worker was interrupted, when it is known.
  const interruptionCategory = runtimeBlocked ? task.runtimeInterruption?.category ?? null : null;
  // Waiting for a reported reset (not a cooldown after a text-only match).
  const resetWait = Boolean(autoRetryAt && interruptionCategory === 'provider_usage_limit' && task.usageLimitResetAt);
  // The worker reported no reset time: the retry time is an estimate.
  const resetGuessed = resetWait && task.usageLimitResetReported === false;
  // The reset is more than a day away: the scheduler checks again after a day.
  const resetFar = resetWait && typeof task.usageLimitReportedResetAt === 'string' ? localTimeLabel(task.usageLimitReportedResetAt) : null;
  // The 6 waits for a reset are used up.
  const usageWaitsSpent = runtimeBlocked && !autoRetryAt && interruptionCategory === 'provider_usage_limit' && Number(task.usageLimitWaits ?? 0) > 6;
  const interruptionLabel = interruptionCategory ? ({
    provider_usage_limit: resetWait ? ['worker 的额度已用完，重置后继续', "the worker's usage limit was reached; it continues after the reset"] : ['worker 的额度已用完', "the worker's usage limit was reached"],
    provider_overloaded: ['worker 的服务过载', "the worker's provider was overloaded"],
    provider_unavailable: ['worker 的服务暂时不可用', "the worker's provider was unavailable"],
    provider_rate_limited: ['worker 被限流', 'the worker was rate limited'],
    timeout: ['worker 运行超时', 'the worker ran out of time'],
    gateway_restart: ['网关正在重启', 'the gateway was restarting'],
    incomplete_turn: ['worker 的会话中途中断', "the worker's session stopped mid-turn"]
  })[interruptionCategory] ?? null : null;
  const usageLimited = runtimeBlocked && task.runtimeInterruption?.category === 'provider_usage_limit';
  // Claude Code could not start and the queue paused itself.
  const workerUnavailable = task.status === 'needs_human_input' && typeof task.workerUnavailable === 'string' ? task.workerUnavailable : null;
  // This run paused the queue: its progress.paths could not be observed.
  const queuePausedReason = typeof task.queuePausedReason === 'string' ? task.queuePausedReason : null;
  const summary = usageLimited ? null : compactNotificationText(runtimeBlocked ? judgement?.reasons?.join('; ') : checkpoint?.summary);
  const verificationCount = !runtimeBlocked && validVerification(checkpoint?.verification) ? checkpoint.verification.length : 0;
  const blockers = [
    ...(Array.isArray(checkpoint?.blockers) ? checkpoint.blockers.filter(Boolean) : []),
    ...(Array.isArray(judgement?.handoff_blockers) ? judgement.handoff_blockers : []),
    ...(Array.isArray(judgement?.handoff_pending_actions) ? judgement.handoff_pending_actions.map((item) => (language === 'zh' ? '结果未知的外部操作：' : 'unknown external outcome: ') + item) : [])
  ];
  const outcome = judgement?.outcome;
  const nextAction = compactNotificationText(judgement?.next_actions?.[0] ?? checkpoint?.next_action, 300);
  // A review task: say where the item stands and how the owner decides.
  const itemLines = [];
  let itemDecisionNeeded = false;
  if (task.itemReview?.project && task.itemReview?.item) {
    const { project, item } = task.itemReview;
    const review = (await projectItemReviews(root, project).catch(() => [])).find((entry) => entry.item === String(item));
    const reason = compactNotificationText(review?.recommendation?.reason ?? '', 240);
    itemDecisionNeeded = review?.state === 'awaiting_owner_decision';
    if (review?.state === 'awaiting_owner_decision') itemLines.push(language === 'zh'
      ? `条目 ${item}：评审建议${review.recommendation?.verdict === 'accept' ? '接受' : '拒绝'}${reason ? `（${reason}）` : ''}。请决定：LOOP ITEM ${project}:${item} accept（或 reject <原因>）`
      : `item ${item}: the reviewer recommends ${review.recommendation?.verdict}${reason ? ` (${reason})` : ''}. Decide: LOOP ITEM ${project}:${item} accept (or reject <reason>)`);
    else if (review?.state === 'accepted') {
      const byReviewer = Boolean(review.decision?.by?.reviewerTaskId);
      itemLines.push(language === 'zh' ? `条目 ${item}：已验收（${byReviewer ? '本地条目，评审通过即生效' : '由你决定'}）` : `item ${item}: accepted (${byReviewer ? 'local item, applied on the review' : 'decided by the owner'})`);
    } else if (review?.state === 'rejected') {
      const rejection = compactNotificationText(review.decision?.reason ?? review.recommendation?.reason ?? '', 240);
      itemLines.push(language === 'zh'
        ? `条目 ${item}：未通过${rejection ? `：${rejection}` : ''}。项目的下一轮开发会带着这个原因修复，修好后重新提交评审。`
        : `item ${item}: rejected${rejection ? `: ${rejection}` : ''}. The project's next development run fixes that, then submits it again.`);
    }
    else if (review?.state === 'pending_review') itemLines.push(language === 'zh' ? `条目 ${item}：评审任务结束了但没有给出结论，请检查评审任务或重新提交。` : `item ${item}: the review task ended without a verdict; check it or resubmit.`);
  }
  // What this task sent to independent review, and what it left for later.
  const projectForTask = task.projectId ?? task.itemReview?.project ?? null;
  const submittedItems = projectForTask && !task.itemReview
    ? (await projectItemReviews(root, projectForTask).catch(() => [])).filter((entry) => entry.submittedByTaskId === task.id && ITEM_REVIEW_OPEN.has(entry.state)).map((entry) => entry.item)
    : [];
  const submittedLine = submittedItems.length ? (language === 'zh' ? `已提交独立评审：${submittedItems.join('、')}（评审结束后会通知你）` : `sent to independent review: ${submittedItems.join(', ')} (you are told when the review ends)`) : null;
  const integrity = Array.isArray(judgement?.integrity_issues) ? judgement.integrity_issues : [];
  const integrityLine = integrity.length ? (language === 'zh' ? `需要你确认的项目记录改动：${integrity.map((item) => compactNotificationText(item, 200)).join('；')}` : `project record changes to confirm: ${integrity.map((item) => compactNotificationText(item, 200)).join('; ')}`) : null;
  const later = Array.isArray(judgement?.later_boundaries) ? judgement.later_boundaries : [];
  const laterLine = later.length ? (language === 'zh' ? `以后需要（这次验收没有授权）：${later.map((item) => compactNotificationText(item, 160)).join('；')}` : `needed later (not authorized by this acceptance): ${later.map((item) => compactNotificationText(item, 160)).join('; ')}`) : null;
  // Late writes the checkpoint fence undid in this run.
  const fenced = Array.isArray(judgement?.fenced_checkpoints) ? judgement.fenced_checkpoints : [];
  const fenceLine = fenced.length ? (language === 'zh'
    ? `检查点围栏：${fenced.map((entry) => `${entry.file} ${({ restored: '已恢复原样', quarantined: '已移走', kept: '保留', fence_failed: '处理失败' })[entry.action] ?? entry.action}`).join('；')}（上一轮的 worker 可能还在运行）`
    : `checkpoint fence: ${fenced.map((entry) => `${entry.file} ${entry.action}`).join('; ')} (an earlier run's worker may still be running)`) : null;
  if (task.itemReview) {
    // A review task's own next action (often English, about applying work)
    // is not the user's: the item line says what to do.
    return (language === 'zh'
      ? [itemDecisionNeeded ? 'Loop 项目条目等你决定' : 'Loop 条目评审已结束', `任务：${task.title}`, `队列：${queue}`, ...itemLines, ...(integrityLine ? [integrityLine] : []), ...(fenceLine ? [fenceLine] : [])]
      : [itemDecisionNeeded ? 'Loop project item needs your decision' : 'Loop item review finished', `task: ${task.title}`, `queue: ${queue}`, ...itemLines, ...(integrityLine ? [integrityLine] : []), ...(fenceLine ? [fenceLine] : [])]).join('\n');
  }
  if (language === 'zh') return [
    resetFar ? `Loop worker 的额度已用完，要到 ${resetFar} 才重置，调度器会在 ${autoRetryLocal} 先再检查一次`
      : resetGuessed ? `Loop worker 的额度已用完，没有报告重置时间，调度器会在 ${autoRetryLocal} 再试`
      : resetWait ? `Loop worker 的额度已用完，调度器会在额度重置后（${autoRetryLocal}）自动继续`
      : autoRetryAt ? `Loop 运行被反复中断，调度器会在 ${autoRetryLocal} 自动重试（第 ${task.runtimeBlockedRetries} 次）`
      : runtimeBlocked ? 'Loop 已停止自动推进，需要处理运行阻塞'
      : needsReview ? 'Loop 任务已准备好接受人工验收'
      : needsHuman ? 'Loop 任务需要人工输入'
        : 'Loop 任务已到达终态',
    `任务：${task.title}`,
    `队列：${queue}`,
    `状态：${task.status}`,
    ...(interruptionLabel ? [`原因：${interruptionLabel[0]}`] : []),
    ...(outcome ? [`最终判定：${outcome}`] : []),
    ...(summary ? [`结果：${summary}`] : []),
    ...(verificationCount ? [`验收：${verificationCount} 项验证证据已记录`] : []),
    ...(blockers.length ? [`阻塞：${blockers.map((item) => compactNotificationText(describeBlocker(item), 180)).join('；')}`] : []),
    ...(fenceLine ? [fenceLine] : []),
    ...(integrityLine ? [integrityLine] : []),
    ...(submittedLine ? [submittedLine] : []),
    ...(laterLine ? [laterLine] : []),
    // The judgement's own next action is English; the localized line below
    // already says what to do when a person is needed.
    ...(autoRetryAt ? [`下一步：一般无需处理，重试仍然失败会再通知你。如果到时任务没有重新开始，说明调度器没在运行（运行 doctor 检查定时器和 linger），可以手动重新入队：loop-engineering queue-requeue --queue ${queue} --task-id ${task.id}`]
      // Retries are used up: say so, and what to do, in Chinese.
      : runtimeBlocked && task.runtimeBlockedReason === 'recovery_exhausted' ? [`下一步：${usageWaitsSpent ? `已经连续 ${Number(task.usageLimitWaits) - 1} 次等到额度重置后仍然受限。` : Number(task.runtimeBlockedRetries ?? 0) > 0 ? `已经自动重试 ${task.runtimeBlockedRetries} 次仍然中断。` : ''}检查 worker 会话或网络、额度等运行问题，处理后重新入队：loop-engineering queue-requeue --queue ${queue} --task-id ${task.id}`]
      : nextAction && !needsReview && !needsHuman && !queuePausedReason ? [`下一步：${nextAction}`] : []),
    ...(needsReview
      ? [`下一步：检查最终判定，然后批准或要求修改：loop-engineering queue-human-decision --queue ${queue} --task-id ${task.id} --decision approve（或 request_changes --comment "…"）`]
      : queuePausedReason
        ? [`原因：${queuePausedReason}；队列已暂停，其他任务在等待`, `下一步：修正队列配置里的 progress.paths（或 maxFiles/maxBytes），然后 loop-engineering queue-resume --queue ${queue}，再 loop-engineering queue-requeue --queue ${queue} --task-id ${task.id}`]
      : workerUnavailable
        ? [`原因：Claude Code 无法启动（${workerUnavailable}），队列已暂停，其他任务在等待`, `下一步：重装 Claude Code，或用 --claude-bin 重新运行 loop-engineering-openclaw-manage --action upgrade；然后 loop-engineering queue-resume --queue ${queue}，再 loop-engineering queue-requeue --queue ${queue} --task-id ${task.id}`]
      : needsHuman
        ? ['下一步：检查任务的最终判定和检查点，解决阻塞，然后明确继续或重新入队。']
        : [])
  ].join('\n');
  return [
    resetFar ? `Loop worker's usage limit was reached and resets at ${resetFar}; the scheduler checks again at ${autoRetryLocal}`
      : resetGuessed ? `Loop worker's usage limit was reached; no reset time was reported, so the scheduler tries again at ${autoRetryLocal}`
      : resetWait ? `Loop worker's usage limit was reached; the scheduler continues after the reset (${autoRetryLocal})`
      : autoRetryAt ? `Loop run kept being interrupted; the scheduler retries it automatically at ${autoRetryLocal} (retry ${task.runtimeBlockedRetries})`
      : runtimeBlocked ? 'Loop automatic progress stopped: runtime blocked'
      : needsReview ? 'Loop task is ready for human acceptance'
      : needsHuman ? 'Loop task needs human input'
        : 'Loop task reached a terminal state',
    `task: ${task.title}`,
    `queue: ${queue}`,
    `status: ${task.status}`,
    ...(interruptionLabel ? [`cause: ${interruptionLabel[1]}`] : []),
    ...(outcome ? [`final judgement: ${outcome}`] : []),
    ...(summary ? [`result: ${summary}`] : []),
    ...(verificationCount ? [`acceptance: ${verificationCount} verification evidence item(s) recorded`] : []),
    ...(blockers.length ? [`blockers: ${blockers.map((item) => compactNotificationText(describeBlocker(item), 180)).join('; ')}`] : []),
    ...(fenceLine ? [fenceLine] : []),
    ...(integrityLine ? [integrityLine] : []),
    ...(submittedLine ? [submittedLine] : []),
    ...(laterLine ? [laterLine] : []),
    ...(autoRetryAt ? [`next: usually nothing; you are told again if the retry fails too. If the task has not restarted by then, the scheduler is not running (run the doctor: timer and lingering); requeue it by hand: loop-engineering queue-requeue --queue ${queue} --task-id ${task.id}`]
      : runtimeBlocked && task.runtimeBlockedReason === 'recovery_exhausted' ? [`next: ${usageWaitsSpent ? `it waited for ${Number(task.usageLimitWaits) - 1} usage-limit resets in a row and was still limited. ` : Number(task.runtimeBlockedRetries ?? 0) > 0 ? `it was retried automatically ${task.runtimeBlockedRetries} time(s) and still got interrupted. ` : ''}Check the worker session, network or quota, then requeue: loop-engineering queue-requeue --queue ${queue} --task-id ${task.id}`]
      : nextAction && !workerUnavailable && !queuePausedReason ? [`next: ${nextAction}`] : []),
    ...(needsReview
      ? [`next: review the final judgement, then approve or request changes: loop-engineering queue-human-decision --queue ${queue} --task-id ${task.id} --decision approve (or request_changes --comment "…")`]
      : queuePausedReason
        ? [`cause: ${queuePausedReason}; the queue is paused and the other tasks wait`, `next: fix progress.paths (or maxFiles/maxBytes) in the queue config; then loop-engineering queue-resume --queue ${queue}, and loop-engineering queue-requeue --queue ${queue} --task-id ${task.id}`]
      : workerUnavailable
        ? [`cause: Claude Code cannot start (${workerUnavailable}); the queue is paused and the other tasks wait`, `next: reinstall Claude Code or rerun loop-engineering-openclaw-manage --action upgrade with --claude-bin; then loop-engineering queue-resume --queue ${queue}, and loop-engineering queue-requeue --queue ${queue} --task-id ${task.id}`]
      : needsHuman
        ? ['next: inspect the task final judgement and checkpoints, resolve the blocker, then explicitly continue or requeue.']
        : [])
  ].join('\n');
}

// A task's runPath is task-file data; resolve it only inside the workspace.
function workspaceRunFile(root, runPath) {
  if (typeof runPath !== 'string' || !runPath) return null;
  const resolvedRoot = path.resolve(root);
  const runFile = path.resolve(resolvedRoot, runPath);
  const relative = path.relative(resolvedRoot, runFile);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  return runFile;
}

async function linkTerminalNotificationToRun(root, task, ledgerFile, ledger, outcome = 'sent') {
  const runFile = workspaceRunFile(root, task.runPath);
  if (!runFile) return false;
  if (!await exists(runFile)) return false;
  // Never overwrite a damaged run record; the ledger file remains the receipt.
  const run = await readJson(runFile).catch(() => null);
  if (!run) return false;
  await writeJson(runFile, {
    ...run,
    terminalNotification: {
      outcome,
      ledger: path.relative(root, ledgerFile),
      notifiedAt: ledger.notified_at
    }
  });
  return true;
}

// Receipts are written after delivery, so two overlapping passes would both
// send. Only one non-dry-run pass per queue runs at a time; a pass that finds
// another one running leaves the work to it and reports busy.
export async function notifyTerminalTasks(root, options = {}) {
  if (options.dryRun) return notifyTerminalTasksLocked(root, options);
  const queue = normalizeLoopId(options.queue);
  let lock;
  try {
    lock = await acquireFileMutex(path.join(queueDirFor(root, queue), 'notifications.lock'), {
      timeoutMs: options.lockTimeoutMs ?? 2000,
      label: 'terminal notification lock'
    });
  } catch (error) {
    if (!/^Timed out acquiring/.test(String(error?.message))) throw error;
    return { queue, dryRun: false, busy: true, inspected: 0, sent: 0, failed: 0, results: [] };
  }
  try {
    return await notifyTerminalTasksLocked(root, options);
  } finally {
    await releaseFileMutex(lock);
  }
}

async function notifyTerminalTasksLocked(root, options) {
  const queue = normalizeLoopId(options.queue);
  const language = await installedQueueLanguage(root, queue, options.language);
  if (!options.notifyCommand && !options.dryRun) {
    throw new Error('queue-terminal-notify requires --notify-command unless --dry-run is used.');
  }
  await ensureQueueDirs(root, queue);
  await reconcileProjectGates(root, { queue });
  const queueConfigFile = path.join(root, 'configs', 'loops', 'queues', `${queue}.json`);
  let terminalNotificationArchive = { tasks: {} };
  if (await exists(queueConfigFile)) {
    const queueConfig = await readJson(queueConfigFile);
    if (queueConfig.terminalNotificationArchive) {
      const archiveFile = path.resolve(root, queueConfig.terminalNotificationArchive);
      if (await exists(archiveFile)) terminalNotificationArchive = await readJson(archiveFile);
    }
  }
  const notificationDir = path.join(queueDirFor(root, queue), 'notifications');
  await mkdir(notificationDir, { recursive: true });
  const results = [];
  for (const subdir of ['done', 'failed', 'canceled']) {
    const dir = queueSubdirFor(root, queue, subdir);
    for (const file of await listJson(dir)) {
      let task;
      try {
        task = await readJson(path.join(dir, file));
      } catch (error) {
        // One damaged task file must not stop notifications for every other task.
        results.push({ file: path.relative(root, path.join(dir, file)), outcome: 'failed', error: `unreadable task file: ${error instanceof Error ? error.message : String(error)}` });
        continue;
      }
      if (!task?.id || !task?.status) continue;
      let prefix;
      try {
        prefix = `${safeTaskId(task.id)}.${normalizeLoopId(task.status)}`;
      } catch (error) {
        results.push({ taskId: typeof task.id === 'string' ? task.id : null, status: task.status, file: path.relative(root, path.join(dir, file)), outcome: 'failed', error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      const archived = terminalNotificationArchive?.tasks?.[task.id];
      if (archived) {
        results.push({
          taskId: task.id,
          status: task.status,
          outcome: 'archived_unroutable',
          reason: archived.reason,
          archive: path.relative(root, path.resolve(root, terminalNotificationArchive.archiveFile ?? queueConfigFile))
        });
        continue;
      }
      if (!task?.source?.channel || !task?.source?.target) {
        results.push({
          taskId: task.id,
          status: task.status,
          outcome: 'failed',
          error: 'missing source.channel/source.target; refusing unscoped terminal delivery'
        });
        continue;
      }
      // A durable task may recover and stop with the same status again.
      // Deduplicate the terminal occurrence, never the task's entire lifetime.
      const runFile = workspaceRunFile(root, task.runPath);
      // A damaged run file must not block notifications for every other task.
      const terminalRun = runFile && await exists(runFile) ? await readJson(runFile).catch(() => null) : null;
      const terminalAt = task.finishedAt ?? task.canceledAt ?? terminalRun?.finishedAt ?? null;
      const eventIdentity = task.runPath
        ? `run:${path.normalize(task.runPath)}`
        : task.runId ? `run-id:${task.runId}`
          : terminalAt ? `terminal:${terminalAt}` : 'legacy-singleton';
      const eventId = createHash('sha256').update(eventIdentity).digest('hex');
      const ledgerFile = path.join(notificationDir, `${prefix}.${eventId}.json`);
      const legacyFile = path.join(notificationDir, `${prefix}.json`);
      let existingFile = await exists(ledgerFile) ? ledgerFile : null;
      // Preserve old receipts. Migrate only a successful receipt proven to cover
      // this occurrence; a historical receipt must not silence a later stop.
      if (!existingFile && await exists(legacyFile)) {
        const legacy = await readJson(legacyFile);
        const notifiedAt = Date.parse(legacy.notified_at);
        const finishedAt = Date.parse(terminalAt);
        // A run file that links this receipt proves coverage only when the stop
        // has no recorded time: 0.16.9 also linked an older receipt into a
        // later run it never notified, and that link must not silence it.
        const linkedToRun = Boolean(terminalRun?.terminalNotification?.ledger)
          && terminalRun.terminalNotification.ledger === path.relative(root, legacyFile);
        const coversEvent = legacy.event_id === eventId ||
          (!legacy.event_id && (eventIdentity === 'legacy-singleton' || (linkedToRun && !Number.isFinite(finishedAt)) ||
            (Number.isFinite(notifiedAt) && Number.isFinite(finishedAt) && notifiedAt >= finishedAt)));
        if (legacy.result?.exitCode === 0 && coversEvent) existingFile = legacyFile;
      }
      if (existingFile) {
        if (!options.dryRun) {
          const ledger = await readJson(existingFile);
          await linkTerminalNotificationToRun(root, task, existingFile, ledger);
        }
        results.push({ taskId: task.id, status: task.status, outcome: 'already_notified', ledger: path.relative(root, existingFile) });
        continue;
      }
      const message = await terminalNotificationMessage(root, queue, task, language);
      if (options.dryRun) {
        results.push({ taskId: task.id, status: task.status, outcome: 'dry_run', message, source: task.source });
        continue;
      }
      const result = await runCommand(`${options.notifyCommand} ${shellQuote(message)}`, {
        cwd: root,
        timeoutMs: options.timeoutMs ?? 60_000,
        env: {
          ...process.env,
          LOOP_NOTIFICATION_QUEUE: queue,
          LOOP_NOTIFICATION_TASK_ID: task.id,
          LOOP_NOTIFICATION_TASK_STATUS: task.status,
          LOOP_NOTIFICATION_MESSAGE: message,
          LOOP_NOTIFICATION_SOURCE: JSON.stringify(task.source)
        }
      });
      if (result.exitCode !== 0) {
        results.push({ taskId: task.id, status: task.status, outcome: 'failed', result: compactCommandResult(result) });
        continue;
      }
      const ledger = {
        version: 1,
        queue,
        task_id: task.id,
        task_status: task.status,
        event_id: eventId,
        event_identity: eventIdentity,
        run_path: task.runPath ?? null,
        terminal_at: terminalAt,
        source: task.source,
        notified_at: new Date().toISOString(),
        result: compactCommandResult(result)
      };
      await writeJson(ledgerFile, ledger);
      await linkTerminalNotificationToRun(root, task, ledgerFile, ledger);
      results.push({ taskId: task.id, status: task.status, outcome: 'sent', ledger: path.relative(root, ledgerFile) });
    }
  }
  return {
    queue,
    dryRun: Boolean(options.dryRun),
    inspected: results.length,
    sent: results.filter((item) => item.outcome === 'sent').length,
    failed: results.filter((item) => item.outcome === 'failed').length,
    results
  };
}

const REFRESHABLE_TASK_SUBDIRS = ['inbox', 'waiting', 'done', 'failed'];

function reviewedCheckpointDigests(acceptanceReviews) {
  return new Map((acceptanceReviews?.reviews ?? [])
    .map(review => [path.basename(String(review.checkpointFile ?? review.file ?? '')), review.checkpointDigest ?? null])
    .filter(([name]) => name));
}

// Use the plans and the exact checkpoint bytes the judge read. A timestamp
// change alone cannot create new evidence or invalidate a human decision.
function acceptanceEvidenceDigest(contract, acceptance, plan, checkpoints) {
  return createHash('sha256').update(canonicalJson({
    contract, acceptance, plan, checkpoints: Object.fromEntries(checkpoints)
  })).digest('hex');
}

export async function refreshTaskAcceptance(root, options = {}) {
  const queue = normalizeLoopId(options.queue);
  if (!options.taskId) throw new Error('queue-acceptance-refresh requires --task-id.');
  await ensureQueueDirs(root, queue);
  return withGateLock(root, queue, () => refreshTaskAcceptanceLocked(root, queue, options.taskId));
}

// Approval and refresh serialize the judgement, queue move and decision
// under the same lock. A refresh never substitutes for a pending run.
async function refreshTaskAcceptanceLocked(root, queue, taskId) {
  const located = await findTaskFile(root, queue, taskId);
  if (!located) throw new Error(`Queue task not found: ${taskId}`);
  // A running task belongs to its dispatcher and a canceled one to the
  // operator; a refresh must never move either. Report instead.
  if (!REFRESHABLE_TASK_SUBDIRS.includes(located.subdir)) {
    return { queue, taskId, outcome: 'not_refreshable', subdir: located.subdir, task: path.relative(root, located.file) };
  }
  const task = await readJson(located.file);
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const checkpointsDir = path.join(dir, 'checkpoints');
  const checkpointFiles = await listJson(checkpointsDir);
  if (checkpointFiles.length === 0) return { queue, taskId: task.id, outcome: 'no_checkpoints' };
  const judgementFile = path.join(dir, 'final_judgement.json');
  const contractFile = path.join(dir, 'task_contract.json');
  const acceptanceFile = path.join(dir, 'acceptance_plan.json');
  const devFile = path.join(dir, 'dev_plan.json');
  const priorJudgement = await readJson(judgementFile).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const current = { queue, taskId, outcome: 'already_current', status: task.status, judgement: path.relative(root, judgementFile) };
  // Only a dispatcher can supersede a failed dispatch. Never consume a
  // requeue (including a runtime retry) by reviewing its preceding attempt.
  if (located.subdir === 'inbox' && !priorJudgement?.batch_in_progress) return current;
  if (priorJudgement?.dispatch_status && priorJudgement.dispatch_status !== 'completed') return current;
  const contract = await readJson(contractFile);
  const currentDevPlan = await readJson(devFile);
  const acceptance = await readJson(acceptanceFile);
  const hasDeliveries = requestedFiles(task.body).length > 0 ||
    contract.amendments?.some(item => requestedFiles(item.instruction).length);
  const canRecheckDelivery = hasDeliveries && (located.subdir === 'done' ||
    (located.subdir === 'failed' && ['needs_revision', 'ready_for_human_review'].includes(task.status)));
  // A legacy judgement without a digest is rebuilt once. File requirements
  // are live even when all plan and checkpoint contents are unchanged.
  if (!canRecheckDelivery && priorJudgement?.evidence_digest) {
    const digests = new Map();
    for (const file of checkpointFiles) {
      digests.set(file, createHash('sha256').update(await readFile(path.join(checkpointsDir, file))).digest('hex'));
    }
    if (priorJudgement.evidence_digest === acceptanceEvidenceDigest(contract, acceptance, currentDevPlan, digests)) return current;
  }
  const taskContract = { contract, file: path.relative(root, contractFile) };
  const acceptancePlan = { plan: acceptance, file: path.relative(root, acceptanceFile) };
  const devPlan = {
    plan: currentDevPlan,
    file: path.relative(root, devFile),
    checkpointsDir: path.relative(root, checkpointsDir),
    reviewsDir: path.relative(root, path.join(dir, 'reviews'))
  };
  const checkpoints = await checkpointSummary(root, devPlan);
  // Refreshable tasks are not active, so no worker is in flight.
  const acceptanceReviews = await writeAcceptanceReviews(root, queue, task, taskContract, acceptancePlan, devPlan, { beforeDispatch: true, refresh: true });
  // A file-only refresh must not discard a runner's reason for requiring
  // review (for example a stopped continuation), or reopen an approval.
  if (priorJudgement?.outcome === 'ready_for_human_review' && priorJudgement.evidence_digest &&
      acceptanceReviews.revise === 0 && acceptanceReviews.blocked === 0 &&
      priorJudgement.evidence_digest === acceptanceEvidenceDigest(contract, acceptance, currentDevPlan, reviewedCheckpointDigests(acceptanceReviews))) {
    return current;
  }
  const finalJudgement = await writeFinalJudgement(root, queue, task, taskContract, acceptancePlan, devPlan, checkpoints, acceptanceReviews, {
    // The operator's refresh judged the checkpoints as they are now (including
    // hand edits): seal those, so the next run does not undo them.
    sealReviewed: true,
    dispatchStatus: 'completed',
    // A task already queued to continue its batch stays queued: the refresh
    // judges the same assigned checkpoint its run did. Any other refresh
    // continues nothing (no worker ran).
    assignedCheckpointId: located.subdir === 'inbox' && typeof priorJudgement?.batch_in_progress === 'string' ? priorJudgement.batch_in_progress : null,
    invalidCheckpointBaseline: priorJudgement?.invalid_checkpoint_baseline === true,
    priorAcceptedMilestoneIds: priorJudgement?.no_progress_continuation === true
      ? priorJudgement.no_progress_accepted_milestone_baseline : null,
    priorCheckpointCount: priorJudgement?.no_progress_continuation === true
      ? priorJudgement.coverage?.produced_checkpoints : null,
    priorPlannedCheckpointCount: priorJudgement?.no_progress_continuation === true
      ? (priorJudgement.no_progress_plan_baseline ?? priorJudgement.coverage?.planned_checkpoints) : null
  });
  // The judge requests review even after approval. An unchanged request
  // for that same review must not reopen the task. A broken file still fails.
  const sameEvidence = priorJudgement?.evidence_digest === finalJudgement.judgement.evidence_digest;
  const approved = sameEvidence && located.subdir === 'done' && task.humanApprovedAt &&
    priorJudgement.outcome === 'ready_for_human_review' && finalJudgement.judgement.outcome === priorJudgement.outcome;
  const status = approved ? 'completed' : queueStatusFromFinalJudgement('completed', finalJudgement);
  const destinationName = status === 'completed' ? 'done' : status === 'project_in_progress' ? 'inbox' : 'failed';
  const destination = path.join(queueSubdirFor(root, queue, destinationName), path.basename(located.file));
  if (!await exists(located.file)) {
    const now = await findTaskFile(root, queue, task.id);
    return { queue, taskId, outcome: 'task_moved', status, judgement: finalJudgement.file, subdir: now?.subdir ?? null };
  }
  const refreshed = { ...await readJson(located.file), status: status === 'project_in_progress' ? 'queued' : status, acceptanceRefreshedAt: new Date().toISOString() };
  // An invalidated approval remains available as history. A corrected
  // delivery must be reviewable again without forcing an overwrite.
  if (destinationName !== 'done' && (await latestHumanDecision(root, queue, task.id))?.decision.decision === 'approve') {
    await archiveHumanReviewDecision(root, queue, task.id, refreshed.acceptanceRefreshedAt);
    delete refreshed.humanApprovedAt;
    delete refreshed.humanReviewDecision;
  }
  if (destination !== located.file) await rename(located.file, destination);
  // Newer evidence settled the task (done): the person is no longer
  // needed, so close the gate it waited on, whatever directory it was
  // refreshed from (a gate raised while the task was active stays open when
  // its run ends in failed/). A task that continues (inbox) or is still
  // blocked (failed) keeps its gate: it may still need the person (for
  // example an authorization needed now), the next notify pass parks it
  // again, and reconciliation supersedes a gate that is no longer valid.
  if (destinationName === 'done') {
    await closeWaitingGatesForTask(root, queue, task.id, 'superseded', 'acceptance_refresh');
    delete refreshed.waitingGateId;
    delete refreshed.waitKind;
    delete refreshed.waitingSince;
  }
  await writeJson(destination, refreshed);
  return {
    queue,
    taskId: task.id,
    outcome: 'refreshed',
    status,
    checkpointCount: checkpoints.count,
    accepted: acceptanceReviews.accepted,
    judgement: finalJudgement.file,
    task: path.relative(root, destination)
  };
}

function humanInputMessage(queue, task, checkpoint, gateId, language = 'en', blockers = null) {
  blockers = blockers ?? (Array.isArray(checkpoint.blockers) ? checkpoint.blockers : []);
  const deferredGates = materializableDeferredGates(checkpoint);
  const requirements = blockers.length > 0 ? blockers : deferredGates;
  const blockerText = requirements.length
    ? requirements.map((item) => describeBlocker(item))
    : [checkpoint.next_action ?? 'Human input is required before the task can continue.'];
  const unstructured = requirements.some((item) => typeof item === 'string');
  if (language === 'zh') return [
    'Loop 任务正在等待你的输入',
    `任务：${task.title}`,
    `队列：${queue}`,
    `门禁：${gateId}`,
    ...blockerText.map((item) => `需要：${item}`),
    ...(unstructured ? ['提示：这条阻塞是纯文字，系统只能当作"现在就需要"。如果它其实是以后（例如验收之后、下个版本）才需要的，可以直接这样回复；任务会带着你的回答继续，由 worker 把它改记为以后的门禁。'] : []),
    `回复：LOOP ${gateId} <你的输入>`
  ].join('\n');
  return [
    'Loop task is waiting for your input',
    `task: ${task.title}`,
    `queue: ${queue}`,
    `gate: ${gateId}`,
    ...blockerText.map((item) => `needed: ${item}`),
    ...(unstructured ? ['note: this blocker is plain text, so it counts as needed now. If it is only needed later (after acceptance, a later release), say so in your reply; the task continues with your answer and the worker records it as a later gate.'] : []),
    `reply: LOOP ${gateId} <your input>`
  ].join('\n');
}

function authoritativeGateBindings(task) {
  const source = task?.source;
  const generation = Number(task?.runtimeSessionGeneration ?? 0);
  if (!source?.channel || !source?.target || !source?.account || !Number.isInteger(generation) || generation < 0) return null;
  return {
    source_binding: {
      channel: source.channel,
      target: source.target,
      account: source.account,
      message_id: source.messageId ?? source.message_id ?? null
    },
    actor_binding: { kind: 'source_target', actor_id: source.target, account: source.account },
    generation
  };
}

function authoritativeGateReady(gate, task) {
  const expected = authoritativeGateBindings(task);
  if (!expected || !gate || gate.status !== 'waiting_for_human') return false;
  return gate.source_binding?.channel === expected.source_binding.channel
    && gate.source_binding?.target === expected.source_binding.target
    && gate.source_binding?.account === expected.source_binding.account
    && gate.actor_binding?.actor_id === expected.actor_binding.actor_id
    && gate.actor_binding?.account === expected.actor_binding.account
    && gate.generation === expected.generation;
}

function blockerCoveredByContractAuthorization(blocker, contract) {
  if (!blocker || typeof blocker !== 'object' || Array.isArray(blocker)) return false;
  const state = String(blocker.authorization_state ?? blocker.state ?? '')
    .trim().toLowerCase().replaceAll('-', '_').replaceAll(' ', '_');
  const neededWhen = String(blocker.needed_when ?? '')
    .trim().toLowerCase().replaceAll('-', '_').replaceAll(' ', '_');
  if (['authorized', 'consumed', 'satisfied', 'future', 'not_required'].includes(state)) return true;
  // A conditional blocker is non-materializable only while the condition is
  // still in the future. Once the producer explicitly says it is needed now
  // and materialize=true, it is a real current blocker and must stop the
  // queue instead of being downgraded to an endless development revision.
  if (state === 'conditional'
    && blocker.materialize !== true
    && !['now', 'current', 'immediate'].includes(neededWhen)) return true;
  if (blocker.materialize === false) return true;
  // A boundary the producer says is needed later (after this release is
  // accepted, after completion) is not a current blocker, whatever its
  // authorization state; it stays in the checkpoint as a record, and the
  // checkpoint that needs it now says so (needed_when: now).
  if (blocker.materialize !== true && ['future', 'later', 'after_acceptance', 'after_completion', 'after_release'].includes(neededWhen)) return true;
  const allowed = new Set(contract?.constraints?.allowed_actions ?? []);
  if (!allowed.has('in_scope_production_deploy_config_backup_restore_rollback_under_standing_authorization')) return false;
  const text = `${blocker.action ?? ''} ${blocker.required_authority ?? blocker.reason ?? ''}`.toLowerCase();
  const productionSequence = /(deploy|deployment|materialize|activate|reactivate|restart|process[- ]control|backup|restore|rollback|readiness|persistence|部署|重启|备份|恢复|回滚)/.test(text);
  const excluded = /(publish|publication|credential|secret|delete|destructive|external send|发布|凭据|密钥|删除|破坏性|外部发送)/.test(text);
  return productionSequence && !excluded;
}

// Boundaries the producer recorded as needed later (after acceptance, a
// release): not blocking now, but reported so nobody loses track of them.
const LATER_NEEDED_WHEN = ['future', 'later', 'after_acceptance', 'after_completion', 'after_release'];
function laterBoundaries(checkpoint) {
  const blockers = Array.isArray(checkpoint?.blockers) ? checkpoint.blockers : [];
  return blockers.filter((blocker) => blocker && typeof blocker === 'object' && !Array.isArray(blocker) && blocker.materialize !== true
    && LATER_NEEDED_WHEN.includes(String(blocker.needed_when ?? '').trim().toLowerCase().replaceAll('-', '_').replaceAll(' ', '_')))
    .map((blocker) => `${blocker.action ?? blocker.description ?? blocker.required_authority ?? blocker.reason ?? 'boundary'} (${blocker.needed_when}${blocker.required_authority ? `; needs ${blocker.required_authority}` : ''})`);
}

function materializableBlockers(checkpoint, contract = null) {
  const blockers = Array.isArray(checkpoint?.blockers) ? checkpoint.blockers.filter(Boolean) : [];
  return blockers.filter((blocker) => !blockerCoveredByContractAuthorization(blocker, contract));
}

// A checkpoint is deferred-only when its only current asks are deferred
// authorizations needed now: no real (materializable) blocker remains. The
// worker's status label does not change that. Raising (gate candidates),
// labelling (gate_kind) and reconciliation all use this one predicate, so a
// gate is never raised by one rule and superseded by another.
function isDeferredOnlyCheckpoint(checkpoint, contract = null) {
  return Boolean(checkpoint)
    && materializableDeferredGates(checkpoint).length > 0
    && materializableBlockers(checkpoint, contract).length === 0;
}

// Actions a checkpoint records as authorized (or otherwise settled) with a
// reference to the authority. A later checkpoint that says so settles the
// same gate left open on an older milestone; one that merely stops listing
// the gate does not.
// The action and, when recorded, the authority it needs: a later
// "deploy"/authorized entry settles only the gate asking for that authority.
const normalizedGateText = (value) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const gateActionKey = (gate) => {
  const action = normalizedGateText(gate?.action ?? gate?.kind);
  const authority = normalizedGateText(gate?.required_authority ?? gate?.human_action_required);
  return action && authority ? `${action}\u0000${authority}` : action;
};
// A settled entry matches an open gate on the same action and, when both
// record one, the same authority.
const gateSettledBy = (gate, settledKey) => {
  const [action, authority] = gateActionKey(gate).split('\u0000');
  const [settledAction, settledAuthority] = settledKey.split('\u0000');
  return action === settledAction && (!authority || !settledAuthority || authority === settledAuthority);
};
function settledDeferredGateActions(checkpoint) {
  const gates = Array.isArray(checkpoint?.deferred_gates) ? checkpoint.deferred_gates : [];
  return gates.filter((gate) => gate && typeof gate === 'object'
    && ['authorized', 'consumed', 'satisfied', 'not_required'].includes(String(gate.authorization_state ?? gate.state ?? '').trim().toLowerCase().replaceAll('-', '_').replaceAll(' ', '_'))
    && typeof gate.authority_ref === 'string' && gate.authority_ref.trim().length > 0
    && gateActionKey(gate)).map(gateActionKey);
}

function materializableDeferredGates(checkpoint) {
  const gates = Array.isArray(checkpoint?.deferred_gates) ? checkpoint.deferred_gates : [];
  return gates.filter((gate) => {
    if (!gate || typeof gate !== 'object' || Array.isArray(gate)) return false;
    const action = gate.action ?? gate.kind;
    const authority = gate.required_authority ?? gate.human_action_required;
    const authorizationState = String(gate.authorization_state ?? gate.state ?? '')
      .trim().toLowerCase().replaceAll('-', '_').replaceAll(' ', '_');
    const neededWhen = String(gate.needed_when ?? '')
      .trim().toLowerCase().replaceAll('-', '_').replaceAll(' ', '_');
    const nonMaterializableStates = new Set([
      'authorized', 'consumed', 'satisfied', 'future', 'conditional', 'not_required'
    ]);
    // Deferred gates are future-boundary records, not implicit current human
    // requests. Require an explicit missing/required state and a current
    // needed_when marker before materializing one. Legacy unstructured notes
    // remain audit evidence and cannot manufacture a waiting gate.
    const explicitlyMissing = ['missing', 'required', 'unauthorized'].includes(authorizationState);
    const neededNow = ['now', 'current', 'immediate'].includes(neededWhen);
    return typeof action === 'string' && action.trim().length > 0
      && typeof authority === 'string' && authority.trim().length > 0
      && gate.materialize !== false
      && explicitlyMissing
      && neededNow
      && !nonMaterializableStates.has(authorizationState)
      && !['future', 'later', 'conditional', 'after_acceptance', 'after_completion'].includes(neededWhen);
  });
}

async function projectBacklogItems(root, spec, checkpoint = null) {
  if (!spec) return [];
  const checkpointSource = checkpoint?.backlog_source ?? checkpoint?.authoritative_backlog;
  const configuredSources = [
    checkpointSource,
    ...(Array.isArray(spec.checkpointBacklogSources) ? spec.checkpointBacklogSources : []),
    spec.backlogSource,
    spec.authoritativeBacklog
  ].filter(Boolean);
  const items = [];
  for (const configured of configuredSources) {
    let loaded;
    try {
      loaded = await readJson(path.resolve(root, safeRelativePath(configured, 'project backlog source')));
    } catch {
      continue;
    }
    const loadedItems = Array.isArray(loaded.items) ? loaded.items : Array.isArray(loaded.tasks) ? loaded.tasks : [];
    items.push(...loadedItems);
  }
  return [...new Map(items.filter((item) => item?.id).map((item) => [item.id, item])).values()];
}

async function projectSpecForCheckpoint(root, specs, projectId, checkpoint) {
  const direct = specs.find((item) => item.project === projectId);
  const milestoneId = checkpoint?.milestone_id;
  if (!milestoneId) return direct;
  if ((await projectBacklogItems(root, direct, checkpoint)).some((item) => item.id === milestoneId)) return direct;
  // Another project claims the checkpoint only through its OWN backlog
  // sources. The checkpoint's backlog_source applies to the project it names:
  // reading it for every project bound an unrelated task (one with no
  // project, or a sub-backlog) to the first registered project.
  for (const spec of specs) {
    if (spec === direct) continue;
    if ((await projectBacklogItems(root, spec)).some((item) => item.id === milestoneId)) return spec;
  }
  return direct;
}

async function projectHasSafeActionableBacklog(root, spec, checkpoint = null, excludeIds = new Set()) {
  const items = await projectBacklogItems(root, spec, checkpoint);
  const byId = new Map(items.map((item) => [item.id, item]));
  const complete = new Set(['accepted', 'complete', 'completed', 'done', 'phase_complete']);
  const runnable = new Set(['pending', 'queued', 'ready', 'in_progress', 'active']);
  return items.some((item) => {
    // Gate ids are strings; a backlog may use numbers.
    if (!item?.id || !runnable.has(item.status) || excludeIds.has(item.id) || excludeIds.has(String(item.id))) return false;
    if (item.requires_human_input === true || item.blocked === true || item.status === 'blocked') return false;
    const dependencies = Array.isArray(item.dependsOn) ? item.dependsOn : Array.isArray(item.depends_on) ? item.depends_on : [];
    return dependencies.every((id) => complete.has(byId.get(id)?.status));
  });
}

const RELAY_TASK_SUBDIRS = ['inbox', 'active', 'waiting', 'done', 'failed', 'canceled'];

// Read each queue task file once so the relay checks of one scheduler pass
// can share it instead of rescanning every directory.
async function relayTaskSnapshot(root, queue, subdirs = RELAY_TASK_SUBDIRS, { tolerant = false } = {}) {
  // tolerant: an unreadable file is skipped, and a task that moved during the
  // listing restarts it (skipping a moving task would hide it from every
  // folder: a running item task could then be started again).
  if (tolerant) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      // The last attempt skips a file that is still missing (a dangling link):
      // it is not a task in transit.
      const lastAttempt = attempt === 4;
      const snapshot = {};
      let moved = false;
      for (const subdir of subdirs) {
        const dir = queueSubdirFor(root, queue, subdir);
        snapshot[subdir] = [];
        for (const file of await listJson(dir)) {
          try {
            snapshot[subdir].push(await readJson(path.join(dir, file)));
          } catch (error) {
            if (error?.code === 'ENOENT' && !lastAttempt) { moved = true; break; }
          }
        }
        if (moved) break;
      }
      if (!moved) return snapshot;
    }
  }
  const snapshot = {};
  for (const subdir of subdirs) {
    const dir = queueSubdirFor(root, queue, subdir);
    snapshot[subdir] = [];
    for (const file of await listJson(dir)) snapshot[subdir].push(await readJson(path.join(dir, file)));
  }
  return snapshot;
}

export async function projectRelayReconcile(root, { queue, project, beforeWrite, tasks } = {}) {
  project = normalizeProjectId(project);
  const spec = await readJson(projectConfigPathFor(root, project));
  if (spec.relayStatusReconciliation !== true || !spec.backlogSource
    || !spec.queues?.some((entry) => entry.queue === queue && entry.autostart === true)) return { changed: 0 };
  const acceptance = await projectAcceptanceRecord(root, spec);
  const ledger = acceptance?.record;
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)
    || !['in_progress', 'ongoing'].includes(ledger.status)
    || ledger.terminalState?.accepted === true || ledger.terminalAccepted === true) return { changed: 0 };
  const backlogFile = path.resolve(root, safeRelativePath(spec.backlogSource, 'project backlog source'));
  let backlogText;
  let backlog;
  try {
    backlogText = await readFile(backlogFile, 'utf8');
    backlog = JSON.parse(backlogText);
  } catch { return { changed: 0 }; }
  if (!backlog || typeof backlog !== 'object' || Array.isArray(backlog)) return { changed: 0 };
  const field = Array.isArray(backlog.items) ? 'items' : Array.isArray(backlog.tasks) ? 'tasks' : null;
  if (!field) return { changed: 0 };
  // Revision rounds keep the backlog binding but not the leading marker, so
  // resolve each completed task to the relay task that started its lineage.
  const snapshot = tasks ?? await relayTaskSnapshot(root, queue, ['done', 'failed']);
  const finished = new Map();
  for (const subdir of ['done', 'failed']) {
    for (const task of snapshot[subdir]) {
      if (task?.id && !finished.has(task.id)) finished.set(task.id, { task, subdir });
    }
  }
  const relayRoot = (task) => {
    const seen = new Set();
    let current = task;
    while (current && !seen.has(current.id)) {
      if (current.projectId !== project || current.backlogItemId !== task.backlogItemId) return null;
      seen.add(current.id);
      if (!current.revisionOf) {
        const marker = String(current.body ?? '').match(/^\[project-relay:([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)\](?:\n|$)/);
        return marker?.[1] === project && marker[2] === task.backlogItemId ? current.id : null;
      }
      current = finished.get(current.revisionOf)?.task;
    }
    return null;
  };
  const completed = new Map();
  for (const { task, subdir } of finished.values()) {
    if (subdir !== 'done' || task.projectId !== project || task.status !== 'completed'
      || typeof task.backlogItemId !== 'string'
      || !task.source?.channel || !task.source?.target || !task.source?.account || !task.source?.message_id) continue;
    const rootId = relayRoot(task);
    if (!rootId) continue;
    const evidence = completed.get(task.backlogItemId) ?? { roots: new Set(), taskIds: [] };
    evidence.roots.add(rootId);
    evidence.taskIds.push(task.id);
    completed.set(task.backlogItemId, evidence);
  }
  const itemCounts = new Map();
  for (const item of backlog[field]) {
    if (item?.id) itemCounts.set(item.id, (itemCounts.get(item.id) ?? 0) + 1);
  }
  let changed = 0;
  const items = [];
  for (const item of backlog[field]) {
    if (!item || typeof item !== 'object' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(String(item.id ?? ''))
      || itemCounts.get(item.id) !== 1
      || completed.get(item.id)?.roots.size !== 1
      || item.status !== 'ready' || item.autoRun !== true || item.scope !== 'local_only'
      || item.externalActionsAllowed !== false || item.humanGateRequired !== false) {
      items.push(item);
      continue;
    }
    // Legacy queue reconciliation is not an independent item verdict.
    // Once an item uses review, pending/rejected/owner-gated records must
    // never be promoted merely because its producer task completed.
    // An unreadable record is not an acceptance either.
    if (await exists(itemReviewFile(root, project, item.id))
      && (await readItemReview(root, project, item.id).catch(() => null))?.state !== 'accepted') {
      items.push(item);
      continue;
    }
    // One relay lineage may contain rejected rounds, but exactly one round
    // must carry an accepted, gate-free final judgement.
    let accepted = 0;
    for (const taskId of completed.get(item.id).taskIds) {
      const judgementFile = path.join(taskRuntimeDirFor(root, queue, taskId), 'final_judgement.json');
      const judgement = await exists(judgementFile) ? await readJson(judgementFile) : null;
      if (judgement?.outcome === 'ready_to_apply' && judgement.requires_human_gate === false) accepted += 1;
    }
    if (accepted !== 1) {
      items.push(item);
      continue;
    }
    items.push({ ...item, status: 'completed' });
    changed += 1;
  }
  if (changed) {
    const temporary = `${backlogFile}.${process.pid}.tmp`;
    await writeJson(temporary, { ...backlog, [field]: items });
    if (beforeWrite) await beforeWrite();
    // The backlog is shared with agents that may edit it from another queue
    // or process. Never replace a version this reconciliation did not read.
    let currentText = null;
    try { currentText = await readFile(backlogFile, 'utf8'); } catch {}
    if (currentText !== backlogText) {
      await rm(temporary, { force: true });
      return { changed: 0, conflict: true };
    }
    await rename(temporary, backlogFile);
  }
  return { changed };
}

// An independently accepted local item may outlive its development task's
// auxiliary-checkpoint formatting failure. Recover only that narrow case.
async function acceptedItemRelayRecovery(root, queue, task, judgement, predecessor) {
  if (task?.status !== 'needs_revision' || judgement?.outcome !== 'needs_revision'
    || judgement.requires_human_gate !== false || predecessor?.status !== 'accepted'
    || predecessor.scope !== 'local_only' || predecessor.externalActionsAllowed !== false
    || predecessor.humanGateRequired !== false) return false;
  const decision = predecessor.loopAcceptance;
  if (!Number.isSafeInteger(decision?.submission) || decision.submission < 1
    || !decision.decidedBy?.reviewerTaskId || !Array.isArray(decision.evidence) || !decision.evidence.length) return false;
  const state = await readItemReview(root, task.projectId, predecessor.id).catch(() => null);
  const submission = state?.submissions?.find((entry) => entry.sequence === decision.submission);
  if (state?.state !== 'accepted' || state.item !== predecessor.id || submission?.tier !== 'auto'
    || submission.decisions?.at(-1)?.decision !== 'accept'
    || submission.decisions.at(-1)?.by?.reviewerTaskId !== decision.decidedBy.reviewerTaskId
    || canonicalJson(submission.evidence) !== canonicalJson(decision.evidence)
    || !state.receipts?.some((entry) => entry.submission === decision.submission && entry.decision === 'accept')) return false;
  for (const evidence of decision.evidence) {
    if (typeof evidence?.path !== 'string' || !/^[a-f0-9]{64}$/.test(evidence.sha256 ?? '')) return false;
    const file = path.resolve(root, safeRelativePath(evidence.path, 'accepted item evidence'));
    const bytes = await readFile(file).catch(() => null);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== evidence.sha256) return false;
  }
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const reviewFiles = await listJson(path.join(dir, 'reviews'));
  if (!reviewFiles.length) return false;
  let substantiveAccepted = 0;
  for (const file of reviewFiles) {
    const review = await readJson(path.join(dir, 'reviews', file)).catch(() => null);
    if (review?.status === 'accepted' && review.checkpoint_id && review.checkpoint_id !== 'missing') {
      const checkpoint = await readJson(path.join(dir, 'checkpoints', file)).catch(() => null);
      if (checkpoint?.checkpoint_id !== review.checkpoint_id || checkpoint.status !== 'ready_for_acceptance'
        || !validVerification(checkpoint.verification)) return false;
      substantiveAccepted += 1;
      continue;
    }
    if (!['loop-doctor.json', 'project-item-submission.json'].includes(file)
      || review?.status !== 'revise' || review.checkpoint_id !== 'missing'
      || review.blocked?.length) return false;
    const auxiliary = await readJson(path.join(dir, 'checkpoints', file)).catch(() => null);
    if (!auxiliary || auxiliary.checkpoint_id !== undefined) return false;
  }
  return substantiveAccepted > 0;
}

export async function projectRelayNext(root, { queue, task, finalJudgement, tasks } = {}) {
  if (!task?.projectId || finalJudgement?.requires_human_gate) return null;
  const project = normalizeProjectId(task.projectId);
  if (await pendingProjectChange(root, project)) return null;
  const spec = await readJson(projectConfigPathFor(root, project));
  if (!spec.queues?.some((entry) => entry.queue === queue && entry.autostart === true)) return null;
  const acceptance = await projectAcceptanceRecord(root, spec);
  const ledger = acceptance?.record;
  if (!ledger || typeof ledger !== 'object' || Array.isArray(ledger)
    || !['in_progress', 'ongoing'].includes(ledger.status)
    || ledger.terminalState?.accepted === true || ledger.terminalAccepted === true) return null;
  if (!task.source?.channel || !task.source?.target || !task.source?.account || !task.source?.message_id) return null;
  // A completed queue task is not proof that any particular backlog item was
  // accepted. Require a durable binding before advancing to another item.
  const predecessorId = task.backlogItemId;
  if (typeof predecessorId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(predecessorId)) return null;
  const queueState = await queueStatus(root, queue);
  if (queueState.queued || queueState.active || queueState.waiting) return null;
  const snapshot = tasks ?? await relayTaskSnapshot(root, queue);
  await projectRelayReconcile(root, { queue, project, tasks: snapshot });
  // One item start at a time per project (a conversation may start one too):
  // re-read what is in flight under the lock.
  return withFileMutex(projectRelayLock(root, queue, project), { label: 'project relay', timeoutMs: 30_000 }, async () => {
    // A conversation may have started an item since the idle check above.
    const now = await queueStatus(root, queue);
    if (now.queued || now.active || now.waiting) return null;
    const current = await relayTaskSnapshot(root, queue);
    const view = await relayBacklogView(root, project, spec, current);
    if (!view) return null;
    const predecessor = view.byId.get(predecessorId);
    if (!RELAY_COMPLETE_STATUSES.has(predecessor?.status)) return null;
    // A legacy completed label cannot bypass an existing independent review.
    if (await exists(itemReviewFile(root, project, predecessorId))
      && (await readItemReview(root, project, predecessorId).catch(() => null))?.state !== 'accepted') return null;
    // A task that did not end ready_to_apply relays on only in the narrow
    // recovery case (its item independently accepted).
    if (finalJudgement?.outcome !== 'ready_to_apply'
      && !await acceptedItemRelayRecovery(root, queue, task, finalJudgement, predecessor)) return null;
    const item = view.items.find((candidate) => !relayItemBlocker(candidate, view));
    if (!item) return null;
    const { task: _started, ...relayed } = await enqueueRelayItem(root, queue, project, item, task.source);
    return relayed;
  });
}

const RELAY_COMPLETE_STATUSES = new Set(['accepted', 'complete', 'completed', 'done', 'phase_complete']);

// The project's backlog as relay sees it, with what is already in flight.
// Null when the project has no readable backlog.
async function relayBacklogView(root, project, spec, snapshot) {
  const backlogSource = spec.backlogSource ?? spec.authoritativeBacklog;
  if (typeof backlogSource !== 'string' || !backlogSource.trim()) return null;
  let backlog;
  try {
    backlog = await readJson(path.resolve(root, safeRelativePath(backlogSource, 'project backlog source')));
  } catch { return null; }
  const rows = Array.isArray(backlog?.items) ? backlog.items : Array.isArray(backlog?.tasks) ? backlog.tasks : null;
  if (!rows?.length) return null;
  return relayViewFromRows(root, project, rows, snapshot);
}

async function relayViewFromRows(root, project, rows, snapshot) {
  // Ambiguous ids cannot prove a predecessor or dependency, and cannot be
  // relayed: drop every row that shares its id with another row.
  const items = rows.filter((item) => item && typeof item === 'object' && !Array.isArray(item));
  const idCounts = new Map();
  for (const item of items) idCounts.set(item.id, (idCounts.get(item.id) ?? 0) + 1);
  const byId = new Map(items.filter((item) => idCounts.get(item.id) === 1).map((item) => [item.id, item]));
  const queuedBodies = RELAY_TASK_SUBDIRS.flatMap((subdir) => snapshot[subdir].map((entry) => String(entry?.body ?? '')));
  // An item an unreconciled amendment names may no longer be what the
  // backlog says: wait for the project files to be updated.
  const amendedItems = new Set((await readProjectReconciliation(root, project).catch(() => ({ pending: [] }))).pending.flatMap((entry) => (entry.items ?? []).map(String)));
  const openBodies = ['inbox', 'active', 'waiting'].flatMap((subdir) => (snapshot[subdir] ?? []).map((entry) => String(entry?.body ?? '')));
  // An item whose independent review exists but is not accepted (or cannot
  // be read) is not done, whatever its backlog row says: items that depend on
  // it wait.
  const reviewStates = new Map((await projectItemReviews(root, project).catch(() => [])).map((entry) => [String(entry.item), entry.state]));
  const reviewOpen = new Set([...reviewStates].filter(([, state]) => state !== 'accepted').map(([item]) => item));
  for (const item of items) {
    const id = String(item?.id ?? '');
    if (!id || reviewStates.has(id) || !await exists(itemReviewFile(root, project, id)).catch(() => false)) continue;
    if (!(await readItemReview(root, project, id).catch(() => null))?.submissions?.length) reviewOpen.add(id);
  }
  // Each item's tasks in this queue, newest last: relay tasks (by marker) and
  // tasks bound to the item (a revision keeps the binding, not the marker).
  const itemTasks = new Map();
  for (const subdir of RELAY_TASK_SUBDIRS) {
    for (const entry of snapshot[subdir] ?? []) {
      if (entry?.itemReview) continue;
      const marker = String(entry?.body ?? '').match(/^\[project-relay:([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._-]+)\]/);
      const item = marker?.[1] === project ? marker[2]
        : entry?.projectId === project && typeof entry.backlogItemId === 'string' ? entry.backlogItemId : null;
      if (!item) continue;
      const list = itemTasks.get(item) ?? [];
      list.push({ subdir, status: entry.status ?? null, time: taskRecency(entry) });
      itemTasks.set(item, list);
    }
  }
  for (const list of itemTasks.values()) list.sort((a, b) => a.time - b.time);
  // Whether the project requires item review (see projectItemReviewRequired).
  const spec = await readJson(projectConfigPathFor(root, project)).catch(() => null);
  const reviewRequired = (id) => spec?.itemReview === 'required' ? true
    : spec?.itemReview === 'optional' ? reviewStates.has(String(id))
    : reviewStates.size > 0;
  return { project, items, byId, queuedBodies, openBodies, amendedItems, reviewOpen, reviewStates, itemTasks, reviewRequired };
}

// Review verdicts that send an item back for more work; relay starts it
// again (a bounded number of times) instead of waiting on a finished task.
const RELAY_REWORK_STATES = new Set(['rejected', 'evidence_changed', 'resubmit_required']);
const RELAY_ITEM_TASK_LIMIT = 3;

// Why relay would not start this item (null: it would). The same rules hold
// for an item started from a conversation.
function relayItemBlocker(candidate, { project, byId, queuedBodies, openBodies = queuedBodies, amendedItems, reviewOpen = new Set(), reviewStates = new Map(), itemTasks = new Map(), reviewRequired = () => false }) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(String(candidate.id ?? '')) || byId.get(candidate.id) !== candidate) return 'ambiguous_id';
  const reviewState = reviewStates.get(String(candidate.id));
  // Sent back by its review: more work on it when its row says ready, in
  // progress or done (a row marked completed before the review, or by its
  // worker). A row a person set otherwise (cancelled, deferred, blocked) is
  // their call.
  // Dropped by a change request (or by hand): not work, whatever its tasks.
  if (String(candidate.status ?? '').toLowerCase() === 'cancelled') return 'cancelled';
  const sentBack = RELAY_REWORK_STATES.has(reviewState)
    && (candidate.status === 'ready' || candidate.status === 'in_progress' || RELAY_COMPLETE_STATUSES.has(candidate.status));
  if (!sentBack && RELAY_COMPLETE_STATUSES.has(candidate.status)) return 'already_complete';
  if (amendedItems.has(String(candidate.id))) return 'pending_amendment';
  const marker = `[project-relay:${project}/${candidate.id}]`;
  // Submitted and waiting for its review or the owner: not development work.
  if (reviewState === 'pending_review' || reviewState === 'awaiting_owner_decision') return 'under_review';
  if (sentBack) {
    // Started again only after a task that finished and was reviewed: not
    // while one is going, not after a task a person stopped or one that
    // failed (those are a person's call), and up to a limit of tasks for the
    // item in this queue (then a person looks at it).
    const tasks = itemTasks.get(String(candidate.id)) ?? [];
    if (openBodies.some((body) => body.includes(marker)) || tasks.some((task) => ['inbox', 'active', 'waiting'].includes(task.subdir))) return 'has_task';
    if (tasks.length && tasks.at(-1).subdir !== 'done') return 'has_task';
    if (tasks.length >= RELAY_ITEM_TASK_LIMIT) return 'needs_person';
  } else if (queuedBodies.some((body) => body.includes(marker))) {
    // Relay starts an item once: a task for it exists (queued, running, done,
    // failed or canceled; a person requeues that task to run it again).
    return 'has_task';
  }
  if (!sentBack && candidate.status !== 'ready') return 'not_ready';
  if (candidate.blocked === true || candidate.requires_human_input === true || candidate.humanGateRequired !== false) return 'needs_person';
  if (candidate.scope !== 'local_only' || candidate.externalActionsAllowed !== false) return 'not_local_only';
  if (candidate.autoRun !== true) return 'not_ready';
  if (typeof candidate.title !== 'string' || !candidate.title.trim() || typeof candidate.task !== 'string' || !candidate.task.trim()) return 'incomplete_item';
  const dependencies = candidate.dependsOn ?? candidate.depends_on ?? [];
  // A dependency is done when its row says so and no review holds it. In a
  // project that requires review, a dependency whose latest task ended
  // without finishing (no submission) is not done until its review accepts it,
  // even if its row was marked completed.
  const dependencyDone = (id) => {
    if (!RELAY_COMPLETE_STATUSES.has(byId.get(id)?.status) || reviewOpen.has(String(id))) return false;
    const tasks = itemTasks.get(String(id)) ?? [];
    return !(reviewRequired(id) && reviewStates.get(String(id)) !== 'accepted' && tasks.length && tasks.at(-1).subdir !== 'done');
  };
  if (!Array.isArray(dependencies) || !dependencies.every(dependencyDone)) return 'dependencies_pending';
  return null;
}

// A conversation asking to continue a project whose backlog relay runs (an
// autostart queue with a backlog file): the request starts the next item relay
// would start, or the item the message names, as a task bound to that item,
// instead of a broad task no item can be attributed to. Null when the message
// is not such a request (it is routed as before). Strict on purpose: any word
// beyond the names and a few filler words ("continue the project, deploy",
// "继续项目，停下", a question) is new work or not an order, and routes as before.
const CONTINUE_FILLER_CJK = ['请', '帮我', '麻烦', '继续', '接着', '恢复', '开发', '推进', '完成', '执行', '做', '项目', '这个', '当前', '的', '下一个', '下一项', '下个', '条目', '吧', '一下', '好的', '好', '嗯', '行', '谢谢', '辛苦了', '辛苦'];
const CONTINUE_FILLER_EN = new Set(['please', 'continue', 'resume', 'keep', 'going', 'working', 'work', 'on', 'with', 'the', 'this', 'project', 'next', 'item', 'developing', 'development', 'to', 'go', 'carry', 'proceed', 'ahead', 'and', 'ok', 'okay', 'thanks', 'thank', 'you']);
export function continueProjectRequest(message, spec, items = []) {
  let text = String(message ?? '').normalize('NFKC').toLowerCase().trim();
  // The documented order forms: "走 loop：…", "走 loop …", "请走 loop：…",
  // "Use Loop Engineering: …", "Use Loop Engineering to …".
  // Emoji and a leading acknowledgement ("好的，", "ok,") are not content.
  // Only approving emoji are filler; any other (❌, 🛑, 🤔) may mean the opposite.
  text = text.replace(/[\u{1F3FB}-\u{1F3FF}\u{FE0F}\u{200D}]/gu, '').replace(/(?:👍|🙏|✅|👌|💪|🚀|❤|🙂|😊)/gu, ' ').trim();
  if (/\p{Extended_Pictographic}/u.test(text)) return null;
  text = text.replace(/^\s*(?:好的|好|嗯|行|谢谢|辛苦了|ok(?:ay)?|thanks|thank\s+you)\s*[,，.。!！]?\s*/i, '');
  text = text.replace(/^\s*(?:请\s*)?(?:走\s*loop|use\s+loop\s+engineering)(?:\s+to\b)?\s*[:：,，]?\s*/i, '');
  text = text.replace(/^\s*(?:好的|好|嗯|行|ok(?:ay)?)\s*[,，.。!！]?\s*/i, '');
  if (!/^(?:(?:请|帮我|麻烦|please)\s*)?(?:继续|接着|恢复|continue\b|resume\b|keep\s+going\b|go\s+on\b|carry\s+on\b|proceed\b|go\s+ahead\b)/.test(text)) return null;
  // A question or a refusal is not an order to continue.
  if (/[?？]|吗\s*$|(?:不要|别|停|暂停|取消|\bstop\b|\bdon'?t\b|\bno\b|\bnot\b)/.test(text)) return null;
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const ascii = (value) => /^[\x00-\x7f]+$/.test(value);
  // A name as a whole word (ASCII) or as a substring (CJK).
  const nameMatch = (name) => {
    const value = String(name ?? '').toLowerCase().trim();
    if (!value) return null;
    if (!ascii(value)) return value.length >= 2 && text.includes(value) ? value : null;
    return new RegExp(`(^|[^a-z0-9_.-])${escape(value)}(?![a-z0-9_-]|\\.[a-z0-9])`).test(text) ? value : null;
  };
  // An item id that is a filler word ("on", "a") or a single character is not
  // a name a person uses for it.
  const named = items.filter((item) => {
    const id = String(item?.id ?? '').toLowerCase();
    const idUsable = id.length >= 2 && !CONTINUE_FILLER_EN.has(id) && !CONTINUE_FILLER_CJK.includes(id);
    const title = String(item?.title ?? '').trim().toLowerCase();
    const titleUsable = title.length >= 2 && !CONTINUE_FILLER_CJK.includes(title) && !CONTINUE_FILLER_EN.has(title);
    return (idUsable && nameMatch(id)) || (titleUsable && nameMatch(item.title));
  });
  // Only the request itself may remain: remove names (longest first, whole
  // words for ASCII) and filler words; anything left is new work.
  let rest = text;
  const names = [spec?.project, spec?.name, spec?.title, ...named.flatMap((item) => [item.id, item.title])]
    .filter((name) => typeof name === 'string' && name.trim()).map((name) => name.toLowerCase().trim()).sort((a, b) => b.length - a.length);
  for (const name of names) {
    rest = ascii(name)
      ? rest.replace(new RegExp(`(^|[^a-z0-9_.-])${escape(name)}(?![a-z0-9_-]|\\.[a-z0-9])`, 'g'), '$1 ')
      : rest.split(name).join(' ');
  }
  for (const word of CONTINUE_FILLER_CJK.slice().sort((a, b) => b.length - a.length)) rest = rest.split(word).join(' ');
  rest = rest.replace(/[a-z][a-z'-]*/g, (word) => CONTINUE_FILLER_EN.has(word) ? ' ' : word)
    .replace(/\bkeep\b|\bgoing\b/g, ' ')
    .replace(/[\s,，.。!！:：;；、\-_"'“”‘’()（）]+/g, '');
  if (rest.length > 0) return null;
  return { named: named.length === 1 ? named[0] : null, ambiguous: named.length > 1 };
}

// Whether relay can carry this project on from a completed item: the same
// conditions projectRelayNext and projectRelayReconcile require.
async function projectRelayRuns(root, spec, queue) {
  if (!spec?.queues?.some((entry) => entry.queue === queue && entry.autostart === true)) return false;
  if (typeof (spec.backlogSource ?? spec.authoritativeBacklog) !== 'string') return false;
  const ledger = (await projectAcceptanceRecord(root, spec).catch(() => null))?.record;
  return Boolean(ledger && typeof ledger === 'object' && !Array.isArray(ledger)
    && ['in_progress', 'ongoing'].includes(ledger.status)
    && ledger.terminalState?.accepted !== true && ledger.terminalAccepted !== true);
}

// The project's relay starts one item at a time: a conversation and the
// scheduler must not both start the same item.
function projectRelayLock(root, queue, project) {
  return path.join(queueDirFor(root, queue), 'scheduler', `relay-${normalizeProjectId(project)}.lock`);
}

// The backlog's items, without reading any queue task (detection only).
async function relayBacklogItems(root, spec) {
  const backlogSource = spec?.backlogSource ?? spec?.authoritativeBacklog;
  if (typeof backlogSource !== 'string' || !backlogSource.trim()) return null;
  const backlog = await readJson(path.resolve(root, safeRelativePath(backlogSource, 'project backlog source'))).catch(() => null);
  const rows = Array.isArray(backlog?.items) ? backlog.items : Array.isArray(backlog?.tasks) ? backlog.tasks : null;
  return rows ? rows.filter((item) => item && typeof item === 'object' && !Array.isArray(item)) : null;
}

async function chatProjectRelayStart(root, queue, project, spec, options, { inferred = false } = {}) {
  if (!project || !spec?.queues?.some((entry) => entry.queue === queue && entry.autostart === true)) return null;
  // Detection reads only the backlog: an ordinary message costs nothing more.
  const backlogItems = await relayBacklogItems(root, spec);
  if (!backlogItems?.length) return null;
  const relayMessage = options.sourceChannel && options.supersedeActive
    ? options.message.replace(replacementPrefix, '$1')
    : options.message;
  const request = continueProjectRequest(relayMessage, spec, backlogItems);
  if (!request) return null;
  // A bare "continue" may mean this conversation's last task: without the
  // project's name it must say "project" or name an item.
  if (inferred && !request.named && !/项目|project/i.test(String(options.message ?? ''))) return null;
  const pendingChange = await pendingProjectChange(root, project);
  if (pendingChange) return { action: 'project_change_pending', project, change: pendingChange.id, reason: `Change ${pendingChange.id} is confirmed and is applied when the project's queues are idle; the next item starts after that.` };
  const ledger = (await projectAcceptanceRecord(root, spec).catch(() => null))?.record;
  if (acceptedTerminalRecord(ledger)) return { action: 'project_complete', project };
  // Relay carries the item on only with an in-progress acceptance ledger and
  // a full conversation source; otherwise route as before.
  const source = taskSourceFromOptions(options);
  if (!source?.channel || !source.target || !source.account || !source.message_id || !await projectRelayRuns(root, spec, queue)) return null;
  if (request.ambiguous) return { action: 'project_item_ambiguous', project, reason: 'The message names more than one backlog item; name one.' };
  await ensureQueueDirs(root, queue);
  // Choosing, replacing and starting happen under the project's relay lock,
  // so concurrent requests (or the scheduler) see each other's item task.
  return withFileMutex(projectRelayLock(root, queue, project), { label: 'project relay', timeoutMs: 30_000 }, async () => {
    const snapshot = await relayTaskSnapshot(root, queue, RELAY_TASK_SUBDIRS, { tolerant: true });
    const view = await relayBacklogView(root, project, spec, snapshot);
    if (!view) return null;
    // The project already has work going.
    const going = [];
    for (const subdir of ['active', 'inbox', 'waiting']) {
      for (const task of snapshot[subdir]) if (task?.projectId === project && !task.itemReview) going.push({ task, subdir });
    }
    for (const task of snapshot.failed) if (task?.projectId === project && task.runtimeBlockedRetryAt) going.push({ task, subdir: 'failed' });
    // A question waiting for an answer is answered, not replaced.
    const asking = going.find(({ task, subdir }) => subdir === 'waiting' && task.waitingGateId);
    if (asking) return { action: 'project_waiting_for_answer', project, taskId: asking.task.id, itemId: asking.task.backlogItemId ?? null, gateId: asking.task.waitingGateId };
    // Only this conversation's own broad tasks (no item), and only when the
    // request explicitly replaces running work: the item replaces them.
    const ownBroad = Boolean(options.supersedeActive) && going.length === 1 && going.every(({ task, subdir }) => subdir !== 'waiting' && !task.backlogItemId && sameConversation(task, options));
    if (going.length && !ownBroad) {
      const { task, subdir } = going.find(({ task }) => task.backlogItemId) ?? going[0];
      if (subdir === 'waiting' && task.waitingGateId) return { action: 'project_waiting_for_answer', project, taskId: task.id, itemId: task.backlogItemId ?? null, gateId: task.waitingGateId };
      return { action: 'project_already_running', project, taskId: task.id, itemId: task.backlogItemId ?? null, taskSubdir: subdir, ...(task.runtimeBlockedRetryAt ? { retryAt: task.runtimeBlockedRetryAt } : {}) };
    }
    let item = null;
    // The named item as this (locked) read of the backlog has it.
    const named = request.named ? view.byId.get(request.named.id) ?? request.named : null;
    if (named) {
      const blocker = relayItemBlocker(named, view);
      if (blocker) {
        const existing = blocker === 'has_task'
          ? RELAY_TASK_SUBDIRS.flatMap((subdir) => snapshot[subdir].map((task) => ({ task, subdir }))).find(({ task }) => String(task?.body ?? '').startsWith(`[project-relay:${project}/${named.id}]`))
          : null;
        return { action: 'project_item_not_startable', project, itemId: named.id, reason: blocker, ...(existing ? { taskId: existing.task.id, taskSubdir: existing.subdir } : {}) };
      }
      item = named;
    } else {
      item = view.items.find((candidate) => !relayItemBlocker(candidate, view)) ?? null;
    }
    if (!item) {
      // Nothing relay could start: say why, item by item.
      const waiting = {};
      for (const entry of view.items) {
        const reason = relayItemBlocker(entry, view);
        if (reason && reason !== 'already_complete' && reason !== 'cancelled') (waiting[reason] ??= []).push(String(entry.id ?? '?'));
      }
      return { action: Object.keys(waiting).length ? 'project_no_startable_item' : 'project_all_items_complete', project, waiting };
    }
    // This conversation's broad tasks for the project end (a running one is
    // stopped): the item takes over their work.
    const target = ownBroad ? going[0].task : null;
    if (target && await currentSupersedeRequest(root, queue, target)) return { action: 'replacement_pending', project };
    const tx = options[routeTransaction];
    Object.assign(tx, { action: 'project_item_started', target: target?.id ?? null, targetGeneration: target?.requeueGeneration ?? null, kind: target ? 'relay' : 'append' });
    const started = await enqueueRelayItem(root, queue, project, item, source, {
      [routeTransaction]: tx,
      ...(target ? { supersedesTaskId: target.id, supersedeReason: String(options.message).trim() } : {})
    });
    const replaced = target ? [target.id] : [];
    const { task: _task, ...result } = started;
    return { action: 'project_item_started', enqueue: true, ...result, title: item.title, ...(replaced.length ? { replacedTaskIds: replaced } : {}) };
  });
}

// The phrase that starts a relay project's next item from a conversation.
const relayStartMessage = (project) => `走 loop：继续项目 ${project}`;

// A task that drafts a relay backlog for a person to review. Its body starts
// with this marker; the draft is a file in the task's runtime folder (every
// worker, worktree or not, writes there), which --use-draft copies next to
// the project's backlog once a person has looked at it.
const relayDraftMarker = (project) => `[relay-backlog-draft:${project}]`;
const RELAY_DRAFT_FILE = 'relay-backlog.draft.json';

// The project's draft task is registered: only the task this record names
// (by id and body) gets the draft task's low-risk contract, runs one at a
// time per project, and is switched to once.
function relayDraftRecordPath(root, project) {
  return path.join(projectRuntimeDirFor(root, project), 'relay-draft.json');
}

async function readRelayDraftRecord(root, project) {
  const record = await readJson(relayDraftRecordPath(root, project)).catch(() => null);
  return record && typeof record.taskId === 'string' && typeof record.queue === 'string' ? record : null;
}

// Where the registered draft task is now, and whether it wrote its draft.
async function relayDraftState(root, project) {
  const record = await readRelayDraftRecord(root, project);
  if (!record) return null;
  let subdir = null;
  let task = null;
  for (const candidate of RELAY_TASK_SUBDIRS) {
    const found = await readJson(path.join(queueSubdirFor(root, record.queue, candidate), `${safeTaskId(record.taskId)}.json`)).catch(() => null);
    if (found?.id === record.taskId) { subdir = candidate; task = found; break; }
  }
  const file = recordedPath(path.relative(root, path.join(taskRuntimeDirFor(root, record.queue, record.taskId), RELAY_DRAFT_FILE)));
  return {
    taskId: record.taskId,
    queue: record.queue,
    subdir,
    status: task?.status ?? null,
    running: ['inbox', 'active', 'waiting'].includes(subdir),
    file,
    written: await exists(path.join(root, file)),
    ...(record.usedAt ? { usedAt: record.usedAt } : {})
  };
}

async function registeredRelayDraftTask(root, task) {
  const marker = String(task?.body ?? '').match(/^\[relay-backlog-draft:([a-zA-Z0-9._-]+)\]/);
  if (!marker) return false;
  try {
    const record = await readRelayDraftRecord(root, normalizeProjectId(marker[1]));
    return record?.taskId === task.id && record.bodySha256 === createHash('sha256').update(String(task.body)).digest('hex');
  } catch { return false; }
}

// The drafting rules, in a file the task points to: the task body itself
// stays free of words that would make a read-and-write-a-draft task look risky.
function relayDraftRules(project, source) {
  return [
    `# Relay backlog draft: ${project}`,
    '',
    `Turn the current backlog (${source}) into a backlog that relay can run item by item. Read it and the project documents it points to; change none of them.`,
    '',
    'Write one JSON file:',
    '',
    '```json',
    `{ "version": 1, "project": "${project}", "source": "${source}", "items": [ ... ] }`,
    '```',
    '',
    'Each item:',
    '',
    '- `id`: unique; letters, digits, `.`, `_` and `-`, starting with a letter or digit.',
    '- `title`: short.',
    '- `task`: what to do, and what "done" means for this item.',
    '- `acceptance`: a list of checks that show the item is done.',
    '- `dependsOn`: ids of items that must be completed first (empty when none).',
    '',
    'Work that can be done and checked inside this workspace alone:',
    '',
    '```json',
    '"status": "ready", "autoRun": true, "scope": "local_only", "externalActionsAllowed": false, "humanGateRequired": false',
    '```',
    '',
    'Work that needs accounts, keys, a live system, a release or a decision by someone outside the workspace:',
    '',
    '```json',
    '"status": "blocked", "autoRun": false, "humanGateRequired": true',
    '```',
    '',
    'and say in `task` what is needed.',
    '',
    'Rules:',
    '',
    '- Do not list work that is already done; mention it in the final summary instead.',
    '- Keep each item small enough for one task (a few hours of work), and closely related work in one item.',
    '- Do not invent work the backlog and documents do not support; list open questions in the final summary.',
    '- Put the final integrated check of the whole project last, depending on the items it checks.',
    ''
  ].join('\n');
}

// Switch an existing project to item-by-item relay. Read-only unless
// options.apply: reports what would change, which items relay could start and
// why the others wait, and the project's tasks no item is bound to.
export async function projectRelaySetup(root, options = {}) {
  const project = normalizeProjectId(options.project ?? options.name);
  const configFile = projectConfigPathFor(root, project);
  const spec = await readJson(configFile);
  validateProjectSpec(spec);
  const problems = [];
  const changes = [];
  const queues = spec.queues.map((entry) => entry.queue);
  const queue = options.queue ? normalizeLoopId(options.queue) : queues.length === 1 ? queues[0] : null;
  if (!queue) problems.push({ code: 'queue_required', detail: `The project has ${queues.length} queues (${queues.join(', ')}): name the one relay runs on with --queue.` });
  else if (!queues.includes(queue)) problems.push({ code: 'queue_not_in_project', detail: `Queue ${queue} is not one of the project's queues (${queues.join(', ')}).` });

  // The backlog relay reads: --backlog, else the configured file, else the
  // embedded backlog exported to the project's backlog file.
  const relative = (file) => recordedPath(path.relative(root, file));
  let current = spec.backlogSource ?? spec.authoritativeBacklog ?? null;
  // A project with only an embedded backlog moves it to the project's backlog
  // file (written by project-plan, else exported now): relay records progress
  // in the file, and an embedded copy would drift from it.
  const embeddedOnly = !current && Array.isArray(spec.backlog) && spec.backlog.length > 0;
  let exportEmbedded = false;
  if (embeddedOnly) {
    const file = projectInitialBacklogPath(root, project);
    current = relative(file);
    exportEmbedded = !await exists(file);
    changes.push(`backlog: move the embedded backlog to ${current}${exportEmbedded ? ' (exported)' : ' (already written by project-plan)'}`);
  }
  const backlogDirOf = (file) => file ? path.posix.dirname(file) : relative(path.dirname(projectInitialBacklogPath(root, project)));
  const draftDestination = path.posix.join(backlogDirOf(current), 'relay-backlog.json');
  const snapshot = queue && queues.includes(queue)
    ? await relayTaskSnapshot(root, queue, RELAY_TASK_SUBDIRS, { tolerant: true })
    : Object.fromEntries(RELAY_TASK_SUBDIRS.map((subdir) => [subdir, []]));
  const draftTask = await relayDraftState(root, project);
  if (options.draftBacklog) return projectRelayDraft(root, { options, project, queue, problems, current: current ?? (Array.isArray(spec.backlog) ? relative(configFile) : null), draftDestination, relative });
  if (options.useDraft && options.backlog) problems.push({ code: 'draft_and_backlog', detail: 'Pass --use-draft or --backlog, not both.' });

  let target = options.backlog ? relative(path.resolve(root, safeRelativePath(options.backlog, 'backlog'))) : current;
  let rows = null;
  let draftText = null;
  let replaceDestination = false;
  const liveSource = spec.backlogSource ?? spec.authoritativeBacklog ?? null;
  if (options.useDraft) {
    // The registered draft becomes the backlog, copied next to the current one.
    target = draftDestination;
    if (!draftTask) problems.push({ code: 'no_draft', detail: 'No draft task for this project: run with --draft-backlog first.' });
    else if (draftTask.running) problems.push({ code: 'draft_not_finished', detail: `The draft task ${draftTask.taskId} is still ${draftTask.subdir === 'waiting' ? 'waiting' : 'queued or running'}.` });
    else if (draftTask.usedAt) problems.push({ code: 'draft_already_used', detail: `The draft of task ${draftTask.taskId} was already switched to (${draftTask.usedAt}). For a new draft, run with --draft-backlog.` });
    else if (!draftTask.written) problems.push({ code: 'draft_missing', detail: `The draft task ${draftTask.taskId} (${draftTask.subdir ?? 'task file not found'}) wrote no ${draftTask.file}.` });
    else {
      draftText = await readFile(path.join(root, draftTask.file), 'utf8');
      let loaded = null;
      try { loaded = JSON.parse(draftText); } catch { /* reported below */ }
      rows = Array.isArray(loaded?.items) ? loaded.items : Array.isArray(loaded?.tasks) ? loaded.tasks : null;
      if (!rows?.length) problems.push({ code: 'draft_unreadable', detail: `${draftTask.file} is not JSON with an "items" list.` });
      const existing = await readFile(path.resolve(root, safeRelativePath(draftDestination, 'backlog')), 'utf8').catch(() => null);
      const live = draftDestination === liveSource;
      if (existing !== null && existing !== draftText) {
        // An existing copy (the backlog relay uses, when it is the live one)
        // holds progress: replace it only when asked, and back it up first.
        if (!options.force) problems.push({ code: 'draft_destination_exists', detail: `${draftDestination} exists and differs from the draft${live ? '; it is the project\'s backlog, where relay records progress' : ''}. Pass --force to replace it (it is backed up first).` });
        else { replaceDestination = true; changes.push(`backlog: back up ${draftDestination}, then replace it with the draft ${draftTask.file}`); }
      } else if (existing !== draftText) changes.push(`backlog: copy the draft ${draftTask.file} to ${draftDestination}`);
    }
  }
  if (!options.useDraft && !target) problems.push({ code: 'no_backlog', detail: 'The project has no backlog: pass --backlog <file>.' });
  else if (!options.useDraft && exportEmbedded && target === current) rows = spec.backlog;
  else if (!options.useDraft) {
    const loaded = await readJson(path.resolve(root, safeRelativePath(target, 'backlog'))).catch(() => null);
    rows = Array.isArray(loaded?.items) ? loaded.items : Array.isArray(loaded?.tasks) ? loaded.tasks : null;
    if (!rows?.length) problems.push({ code: 'backlog_unreadable', detail: `${target} is missing, unreadable, or has no "items" or "tasks" list.` });
  }
  // The embedded backlog leaves the config: when the file project-plan wrote
  // has since diverged from it, which one is right is the person's call.
  if (embeddedOnly && !exportEmbedded && !options.backlog && !options.useDraft) {
    const file = await readJson(path.resolve(root, safeRelativePath(current, 'backlog'))).catch(() => null);
    const fileRows = Array.isArray(file?.items) ? file.items : Array.isArray(file?.tasks) ? file.tasks : null;
    if (JSON.stringify(fileRows) !== JSON.stringify(spec.backlog)) {
      const byId = (list) => new Map((list ?? []).map((item) => [String(item?.id), JSON.stringify(item)]));
      const a = byId(spec.backlog);
      const b = byId(fileRows);
      const differing = [...new Set([...a.keys(), ...b.keys()])].filter((id) => a.get(id) !== b.get(id));
      problems.push({ code: 'embedded_backlog_differs', detail: `The config's embedded backlog and ${current} differ (${differing.join(', ') || 'order'}). Make ${current} what the project should run, or pass --backlog <file>; the embedded copy stays in the config backup.` });
    }
  }
  if (target && target !== (spec.backlogSource ?? spec.authoritativeBacklog ?? null)) changes.push(`backlogSource: ${spec.backlogSource ?? spec.authoritativeBacklog ?? '(none)'} -> ${target}`);

  // Relay continues only while the project's acceptance record is in progress.
  const acceptance = await projectAcceptanceRecord(root, spec).catch(() => null);
  const configuredRecord = spec.acceptanceLedger ?? spec.ledger ?? spec.terminalContract ?? null;
  let createLedger = false;
  if (configuredRecord && !acceptance) problems.push({ code: 'acceptance_record_unreadable', detail: `The project's acceptance record ${configuredRecord} is missing or unreadable.` });
  else if (acceptance && acceptedTerminalRecord(acceptance.record)) problems.push({ code: 'project_accepted', detail: `${configuredRecord} says the project is accepted; relay starts no items.` });
  else if (acceptance && (acceptance.record?.terminalState?.accepted === true || acceptance.record?.terminalAccepted === true || !['in_progress', 'ongoing'].includes(acceptance.record?.status))) {
    problems.push({ code: 'acceptance_status', detail: `${configuredRecord} has status "${acceptance.record?.status}"; relay needs "in_progress" (or "ongoing"). If the project is still in progress, set that by hand: this command does not change an existing record.` });
  } else if (!acceptance) {
    createLedger = true;
    changes.push(`acceptanceLedger: create ${relative(projectAcceptanceLedgerPath(root, project))} (status in_progress)`);
  }

  const queueEntry = spec.queues.find((entry) => entry.queue === queue);
  if (queueEntry && queueEntry.autostart !== true) changes.push(`queue ${queue}: autostart true`);
  if (spec.relayStatusReconciliation !== true) changes.push('relayStatusReconciliation: true');
  if (spec.relay === false) changes.push('relay: true');

  // What relay would do with this backlog now.
  const items = [];
  const waiting = {};
  if (rows?.length) {
    const view = await relayViewFromRows(root, project, rows, snapshot);
    for (const item of view.items) {
      const reason = relayItemBlocker(item, view);
      items.push({ id: item.id ?? null, title: item.title ?? null, status: item.status ?? null, ...(reason ? { waiting: reason } : { startable: true }) });
      if (reason && reason !== 'already_complete' && reason !== 'cancelled') (waiting[reason] ??= []).push(String(item.id ?? '?'));
    }
  }
  const startable = items.filter((item) => item.startable).map((item) => item.id);
  const open = items.filter((item) => item.waiting !== 'already_complete' && item.waiting !== 'cancelled').length;

  // This project's work no item is bound to.
  const unboundTasks = [];
  for (const subdir of ['inbox', 'active', 'waiting']) {
    for (const task of snapshot[subdir] ?? []) {
      if (task?.projectId === project && !task.backlogItemId && !task.itemReview) unboundTasks.push({ taskId: task.id, subdir, title: task.title ?? null });
    }
  }

  // No item can start: the backlog was not written for relay. Offer a draft
  // (unless one is under way or waiting to be used).
  const draft = !options.useDraft && rows?.length && open > 0 && startable.length === 0 && !Object.keys(waiting).every((reason) => ['has_task', 'dependencies_pending'].includes(reason))
    ? { command: `loop-engineering project-relay-setup --root ${root} --project ${project}${options.queue ? ` --queue ${queue}` : ''} --draft-backlog` }
    : null;

  const next = {
    ...spec,
    ...(target ? { backlogSource: target } : {}),
    ...(target && current && target !== current ? { historyBacklog: current } : {}),
    ...(createLedger ? { acceptanceLedger: relative(projectAcceptanceLedgerPath(root, project)) } : {}),
    relayStatusReconciliation: true,
    queues: spec.queues.map((entry) => entry.queue === queue ? { ...entry, autostart: true } : entry)
  };
  if (spec.relay === false) next.relay = true;
  if (target && next.authoritativeBacklog && next.authoritativeBacklog !== target) delete next.authoritativeBacklog;
  if (embeddedOnly) delete next.backlog;

  let applied = false;
  let backup = null;
  if (options.apply && !problems.length) {
    if (draftText !== null) {
      const destination = path.resolve(root, safeRelativePath(draftDestination, 'backlog'));
      await mkdir(path.dirname(destination), { recursive: true });
      if (replaceDestination) await copyFile(destination, `${destination}.bak-${isoStamp()}`);
      await writeFile(destination, draftText);
      const record = await readRelayDraftRecord(root, project);
      await writeJson(relayDraftRecordPath(root, project), { ...record, usedAt: new Date().toISOString() });
    }
    if (exportEmbedded) await writeJson(path.resolve(root, safeRelativePath(current, 'backlog')), { version: 1, project, generatedAt: new Date().toISOString(), tasks: spec.backlog });
    if (createLedger) {
      await writeJson(projectAcceptanceLedgerPath(root, project), {
        version: 1, project, status: 'in_progress', unmet: [], blockers: [],
        note: 'Project acceptance record. Set status to "accepted" only when the whole project is accepted.',
        createdAt: new Date().toISOString()
      });
    }
    if (JSON.stringify(next) !== JSON.stringify(spec)) {
      backup = `${configFile}.bak-${isoStamp()}`;
      await copyFile(configFile, backup);
      await writeJson(configFile, next);
    }
    applied = true;
  }
  return {
    project,
    queue,
    apply: Boolean(options.apply),
    applied,
    ok: problems.length === 0,
    problems,
    changes,
    ...(backup ? { backup: relative(backup) } : {}),
    backlog: target,
    items,
    startable,
    waiting,
    unboundTasks,
    ...(draft ? { draft } : {}),
    ...(draftTask ? { draftTask } : {}),
    startMessage: relayStartMessage(project),
    nextSteps: [
      ...(problems.length ? ['Fix the problems above, then run this again.'] : []),
      ...(!options.apply && !problems.length && changes.length ? ['Run again with --apply to make these changes.'] : []),
      ...(draftTask && !options.useDraft && !draftTask.usedAt && draftTask.written && !draftTask.running ? [`A draft is ready: review ${draftTask.file}, then run this again with --use-draft (and then --use-draft --apply).`] : []),
      ...(draftTask && !options.useDraft && draftTask.running ? [`The draft task ${draftTask.taskId} is under way; its result is announced in its conversation.`] : []),
      ...(draft && !(draftTask && !draftTask.usedAt && (draftTask.written || draftTask.running)) ? [`No item can start: the backlog was not written for relay. Have the loop draft one: ${draft.command} (then again with --apply).`] : []),
      ...(unboundTasks.length ? [`Tasks no item is bound to (${unboundTasks.map((task) => task.taskId).join(', ')}): "${relayStartMessage(project)}" from their conversation replaces them by the next item; otherwise stop them with queue-cancel --include-active.`] : []),
      ...(startable.length ? [`To start, send in the conversation that should hear about the project: ${relayStartMessage(project)}`] : [])
    ]
  };
}

// --draft-backlog: queue one task that drafts a relay backlog for a person to
// review. Changes nothing in the project; writes only with --apply.
async function projectRelayDraft(root, { options, project, queue, problems, current, draftDestination, relative }) {
  if (!current) problems.push({ code: 'no_backlog', detail: 'The project has no backlog to draft from.' });
  const running = async () => {
    const state = await relayDraftState(root, project);
    return state?.running ? { code: 'draft_running', detail: `The draft task ${state.taskId} (queue ${state.queue}) is already ${state.subdir === 'waiting' ? 'waiting' : 'queued or running'}.` } : null;
  };
  const busy = await running();
  if (busy) problems.push(busy);
  const rulesFile = path.join(projectRuntimeDirFor(root, project), 'relay-draft-rules.md');
  const title = `Draft item backlog for ${project}`;
  // The task's contract comes from its registration (low risk: it reads the
  // backlog and writes one draft file), not from words in its text.
  const body = [
    relayDraftMarker(project),
    `Draft an item backlog for project ${project}, for a person to review.`,
    `Read the current backlog ${current} and the rules in ${relative(rulesFile)}.`,
    `Write the draft only to ${RELAY_DRAFT_FILE} in this task's runtime folder (LOOP_TASK_RUNTIME_DIR, that is runtime/loops/${queue}/tasks/<this task id>/ under the workspace). Leave ${current} and every other project file as they are.`,
    `In the final summary, give the draft's path and its item count, list open questions, and say that a person reviews the draft and then runs: loop-engineering project-relay-setup --project ${project} --use-draft`
  ].join('\n');
  const source = taskSourceFromOptions(options);
  const announced = Boolean(source?.channel && source.target);
  let task = null;
  if (options.apply && !problems.length) {
    // One draft task per project at a time, whichever queue it runs on.
    await mkdir(projectRuntimeDirFor(root, project), { recursive: true });
    await withFileMutex(path.join(projectRuntimeDirFor(root, project), 'relay-draft.lock'), { label: 'relay backlog draft', timeoutMs: 30_000 }, async () => {
      const raced = await running();
      if (raced) { problems.push(raced); return; }
      await writeFile(rulesFile, relayDraftRules(project, current));
      ({ task } = await enqueueTask(root, { queue, title, task: body, taskScope: 'scoped_task', relayBacklogDraft: { project }, ...(source ? taskSourceOptions(source) : {}) }));
      await writeJson(relayDraftRecordPath(root, project), {
        version: 1, project, queue, taskId: task.id,
        bodySha256: createHash('sha256').update(task.body).digest('hex'),
        source: current, createdAt: new Date().toISOString()
      });
    });
  }
  return {
    project,
    queue,
    mode: 'draft_backlog',
    apply: Boolean(options.apply),
    applied: Boolean(task),
    ok: problems.length === 0,
    problems,
    changes: [`queue a task on ${queue ?? '?'} that drafts a relay backlog from ${current ?? '?'} (the project is not changed)`],
    source: current,
    rules: relative(rulesFile),
    task: { title, body },
    ...(task ? { taskId: task.id, draftFile: relative(path.join(taskRuntimeDirFor(root, queue, task.id), RELAY_DRAFT_FILE)) } : {}),
    draftDestination,
    announced,
    nextSteps: [
      ...(problems.length ? ['Fix the problems above, then run this again.'] : []),
      ...(!options.apply && !problems.length ? ['Run again with --apply to queue the draft task.'] : []),
      ...(task ? [
        announced ? 'The result is announced in this conversation when the task finishes.' : 'No conversation was given (--source-channel/--source-target ...): check the task with queue-status.',
        `Then review the draft and run: loop-engineering project-relay-setup --project ${project} --use-draft (then again with --apply). It is copied to ${draftDestination}.`
      ] : [])
    ]
  };
}

// ---- Project change requests ----
//
// A client asks for something new or different. Instead of a person editing
// the PRD, the backlog and the acceptance record by hand (and possibly
// replacing a running item from the same conversation), the change goes
// through one flow:
//
//   request   "走 loop：需求变更 <project>：<text>" (or project-change
//             --request): a change record CR-NNN and one registered,
//             read-only drafting task that writes a proposal file;
//   proposal  the drafting task's final summary shows it in the conversation
//             (project-change --show prints it from the file);
//   decision  "LOOP CR <project>:CR-NNN confirm | revise <what> | cancel"
//             from the requesting conversation (or the CLI at a terminal);
//   apply     the runner, not a worker, applies a confirmed proposal when
//             the project's queues are idle: PRD, backlog, unmet lists, with
//             backups; items a task is working on get the change as an
//             amendment at confirmation.
const CHANGE_ID = /^CR-\d{3,}$/;
const CHANGE_PROPOSAL_FILE = 'change-proposal.json';
const CHANGE_MODIFIABLE_FIELDS = new Set(['title', 'task', 'acceptance', 'dependsOn', 'goal', 'remaining', 'notes']);
const CHANGE_DONE_STATUSES = new Set(['accepted', 'complete', 'completed', 'done', 'phase_complete', 'satisfied']);
const changeDir = (root, project) => path.join(projectRuntimeDirFor(root, project), 'changes');
const changeFilePath = (root, project, id) => path.join(changeDir(root, project), `${id}.json`);
const changeMarker = (project, id) => `[change-request:${project}/${id}]`;

async function readChangeRecord(root, project, id) {
  if (!CHANGE_ID.test(String(id ?? ''))) throw new Error(`${id} is not a change id (CR-001, CR-002, ...).`);
  const record = await readJson(changeFilePath(root, project, id)).catch(() => null);
  if (!record || record.id !== id || record.project !== project) throw new Error(`Project ${project} has no change ${id}.`);
  return record;
}

async function writeChangeRecord(root, record) {
  await writeJson(changeFilePath(root, record.project, record.id), { ...record, updatedAt: new Date().toISOString() });
}

async function listChangeRecords(root, project) {
  const out = [];
  for (const file of (await listJson(changeDir(root, project)).catch(() => [])).filter((name) => /^CR-\d{3,}\.json$/.test(name)).sort()) {
    const record = await readJson(path.join(changeDir(root, project), file)).catch(() => null);
    if (record?.id && record.project === project) out.push(record);
  }
  return out;
}

// The project and the queue its change work runs on (the relay queue, else
// the project's only queue, else --queue).
async function changeProjectContext(root, project, queue) {
  project = normalizeProjectId(project);
  const spec = await readJson(projectConfigPathFor(root, project));
  validateProjectSpec(spec);
  const queues = spec.queues.map((entry) => entry.queue);
  const relay = spec.queues.filter((entry) => entry.autostart === true).map((entry) => entry.queue);
  // A queue that is not the project's (a chat's own queue) is not meant.
  const named = queue ? normalizeLoopId(queue) : null;
  const chosen = named && queues.includes(named) ? named : relay.length === 1 ? relay[0] : queues.length === 1 ? queues[0] : named;
  if (!chosen || !queues.includes(chosen)) throw new Error(`Project ${project} runs on several queues (${queues.join(', ')}): name one with --queue.`);
  return { project, spec, queue: chosen };
}

// Tasks working on the project's items now (queued, running or waiting).
async function projectItemTasksGoing(root, project, spec) {
  const going = [];
  for (const queue of spec.queues.map((entry) => entry.queue)) {
    for (const subdir of ['inbox', 'active', 'waiting']) {
      for (const file of await listJson(queueSubdirFor(root, queue, subdir)).catch(() => [])) {
        const task = await readJson(path.join(queueSubdirFor(root, queue, subdir), file)).catch(() => null);
        if (task?.projectId === project && typeof task.backlogItemId === 'string' && !task.itemReview) going.push({ queue, subdir, task });
      }
    }
  }
  return going;
}

function changeDraftRules(project, record, spec, going) {
  const prd = typeof spec.prdFile === 'string' && spec.prdFile.trim() ? spec.prdFile : null;
  return [
    `# Change request ${record.id}: ${project}`,
    '',
    'A person asked to change the project (the request is in the change record). Turn it into a proposal that a person confirms before anything changes. Read the request, the PRD, the backlog and the acceptance record; change none of them.',
    '',
    `- PRD: ${prd ?? 'the project\'s PRD (a Markdown or text document in the project; name it in prd.file)'}`,
    `- Backlog: ${spec.backlogSource ?? spec.authoritativeBacklog ?? '(the project config\'s embedded backlog)'}`,
    `- Acceptance record: ${spec.acceptanceLedger ?? spec.ledger ?? spec.terminalContract ?? '(none)'}`,
    `- Items a task is working on now: ${going.length ? [...new Set(going.map(({ task }) => task.backlogItemId))].join(', ') : 'none'}`,
    '',
    'Write one JSON file:',
    '',
    '```json',
    `{ "version": 1, "project": "${project}", "changeId": "${record.id}", "summary": "<one paragraph: what changes and why>",`,
    '  "prd": { "file": "<path of the PRD>", "content": "<the whole PRD after the change>" },',
    '  "add": [ <new backlog items> ],',
    '  "modify": [ { "id": "<existing item>", "set": { "task": "...", "acceptance": ["..."] } } ],',
    '  "cancel": [ { "id": "<existing item>", "reason": "..." } ],',
    '  "running": [ { "id": "<item a task is working on>", "amendment": "<the extra requirement for that task>" } ],',
    '  "notes": [ "<open questions for the person>" ] }',
    '```',
    '',
    'Rules:',
    '',
    '- `prd.content` is the full new text, not a patch: keep everything the change does not touch. Use `"prd": null` when the PRD does not change.',
    '- New items: ids that are not in the backlog yet; `title`, `task` (what to do and what done means), `acceptance` (checks) and `dependsOn`.',
    '  - Work that can be done and checked inside this workspace alone: `"status": "ready", "autoRun": true, "scope": "local_only", "externalActionsAllowed": false, "humanGateRequired": false`.',
    '  - Work that needs accounts, keys, a live system, a release or a decision outside the workspace: `"status": "blocked", "autoRun": false, "humanGateRequired": true`, and say in `task` what is needed.',
    '- `modify` changes only items that are not done yet, and only `title`, `task`, `acceptance`, `dependsOn`, `goal`, `remaining` or `notes`; never `status` or the flags (`scope`, `autoRun`, `externalActionsAllowed`, `humanGateRequired`). To change those, cancel the item and add a new one.',
    '- A change to an item that is already done is a new item that depends on it (for example `<id>-CR1`), not a modification.',
    '- `cancel` only items that are not done yet.',
    '- `running`: for each item a task is working on now that the change affects, the extra requirement that task receives.',
    '- When the request is unclear, propose what is clear and put the questions in `notes`.',
    ''
  ].join('\n');
}

async function enqueueChangeDraft(root, { project, spec, queue, record, feedback = null, previousProposal = null, recover = false }) {
  // Recover against the original queue, including a queue since removed
  // from the project. Older records did not persist the destination.
  let published = null;
  if (recover) {
    const queues = record.draftQueue ? [normalizeLoopId(record.draftQueue)] : await targetRuntimeIds(root, {});
    for (const name of queues) {
      const snapshot = await relayTaskSnapshot(root, name);
      for (const task of Object.values(snapshot).flat()) {
        if (task.changeRequest?.project !== project || task.changeRequest.id !== record.id) continue;
        if (published || task.queue !== name) throw new Error('Conflicting draft registration for ' + record.id + '.');
        published = task;
      }
    }
    // Generate the expected body with the queue used at publication.
    // Without a publication, persist the chosen queue before retrying.
    if (published) queue = published.queue;
    else {
      if (spec.queues.some(entry => entry.queue === record.draftQueue)) queue = record.draftQueue;
      if (record.draftQueue !== queue) {
        record.draftQueue = queue;
        await writeChangeRecord(root, record);
      }
    }
  }
  const rulesFile = path.join(changeDir(root, project), `${record.id}.rules.md`);
  await mkdir(path.dirname(rulesFile), { recursive: true });
  const relative = (file) => recordedPath(path.relative(root, file));
  const body = [
    changeMarker(project, record.id),
    `Draft change request ${record.id} for project ${project}, for a person to confirm.`,
    `Read the request in ${relative(changeFilePath(root, project, record.id))} and the rules in ${relative(rulesFile)}.`,
    ...(feedback ? [`This is a revision: start from the earlier proposal ${previousProposal ?? '(see the change record)'} and apply the person's feedback in the change record's last revision.`] : []),
    `Write the proposal only to ${CHANGE_PROPOSAL_FILE} in this task's runtime folder (LOOP_TASK_RUNTIME_DIR, that is runtime/loops/${queue}/tasks/<this task id>/ under the workspace). Leave every project file as it is.`,
    `In the final summary, list what the proposal adds, modifies and drops, the running items it affects and any open questions. Then say how to answer: reply LOOP CR ${project}:${record.id} confirm to apply it, LOOP CR ${project}:${record.id} revise <what to change> to redraft it, or LOOP CR ${project}:${record.id} cancel to drop it.`
  ].join('\n');
  const registration = task => ({
    taskId: task.id, queue: task.queue, bodySha256: createHash('sha256').update(body).digest('hex'),
    at: task.enqueuedAt, rules: relative(rulesFile)
  });
  if (published) {
    if (published.body !== body || published.source?.message_id !== record.source.message_id ||
        !sameConversation(published, taskSourceOptions(record.source))) {
      throw new Error('Conflicting draft registration for ' + record.id + '. Check its change record before retrying.');
    }
    return registration(published);
  }
  const going = await projectItemTasksGoing(root, project, spec);
  await writeFile(rulesFile, changeDraftRules(project, record, spec, going));
  const { task } = await enqueueTask(root, {
    queue,
    title: `Draft change ${record.id} for ${project}`,
    task: body,
    taskScope: 'scoped_task',
    changeRequest: { project, id: record.id },
    ...(record.source ? taskSourceOptions(record.source) : {})
  });
  return registration(task);
}

// A confirmed change not yet applied: relay starts nothing for the project
// meanwhile, so no item runs from a backlog the change is about to rewrite.
async function pendingProjectChange(root, project) {
  return (await listChangeRecords(root, project).catch(() => [])).find((record) => ['confirmed', 'applying'].includes(record.status)) ?? null;
}

async function changeLocked(root, project, fn) {
  await mkdir(changeDir(root, project), { recursive: true });
  return withFileMutex(path.join(changeDir(root, project), '.lock'), { label: 'project change', timeoutMs: 30_000 }, fn);
}

// Where the drafting task of a change is, and its proposal once written.
async function changeView(root, record) {
  const draft = record.draftTask;
  let subdir = null;
  if (draft?.taskId && draft.queue) {
    for (const candidate of RELAY_TASK_SUBDIRS) {
      if (await exists(path.join(queueSubdirFor(root, draft.queue, candidate), `${safeTaskId(draft.taskId)}.json`))) { subdir = candidate; break; }
    }
  }
  const proposalRel = draft?.taskId ? recordedPath(path.relative(root, path.join(taskRuntimeDirFor(root, draft.queue, draft.taskId), CHANGE_PROPOSAL_FILE))) : null;
  let proposal = null;
  let proposalError = null;
  if (proposalRel && await exists(path.join(root, proposalRel))) {
    try { proposal = JSON.parse(await readFile(path.join(root, proposalRel), 'utf8')); } catch (error) { proposalError = `${proposalRel} is not valid JSON`; }
  }
  const running = ['inbox', 'active', 'waiting'].includes(subdir);
  const phase = record.status !== 'drafting' ? record.status
    : running ? 'drafting'
    : proposal ? 'proposed'
    : 'draft_failed';
  return { ...record, phase, draftSubdir: subdir, proposalFile: proposalRel, proposal, proposalError };
}

export async function projectChangeRequest(root, options = {}) {
  const request = String(options.request ?? '').trim();
  if (!request) throw new Error('project-change needs --request "<what the client asks for>".');
  if (loopWorkerEnvironment()) throw new Error('Change requests come from a person, not from a loop worker.');
  const { project, spec, queue } = await changeProjectContext(root, options.project, options.queue);
  const source = taskSourceFromOptions(options);
  return changeLocked(root, project, async () => {
    const existing = await listChangeRecords(root, project);
    // Change requests route before ordinary queue receipts. The project
    // lock serializes retries even when the chat and project queues differ.
    const prior = source?.message_id?.trim() && source.channel?.trim() && source.target?.trim() && source.account?.trim()
      ? existing.find(item => item.source?.message_id === source.message_id && sameConversation(item, options)) : null;
    if (prior?.draftTask) {
      return { project, id: prior.id, status: prior.status, queue: prior.draftTask.queue, draftTaskId: prior.draftTask.taskId, duplicate: true };
    }
    if (prior && (prior.status !== 'drafting' || prior.revisions?.length)) {
      throw new Error('Incomplete draft registration for ' + prior.id + '. Check its change record before retrying.');
    }
    const next = existing.reduce((max, record) => Math.max(max, Number(record.id.slice(3)) || 0), 0) + 1;
    const record = prior ?? {
      version: 1, project, id: `CR-${String(next).padStart(3, '0')}`, request, requestedAt: new Date().toISOString(),
      source: source?.channel ? source : null, status: 'drafting', draftQueue: queue, revisions: [], amendments: []
    };
    if (!prior) await writeChangeRecord(root, record);
    record.draftTask = await enqueueChangeDraft(root, { project, spec, queue, record, recover: Boolean(prior) });
    await writeChangeRecord(root, record);
    return { project, id: record.id, status: 'drafting', queue: record.draftTask.queue, draftTaskId: record.draftTask.taskId, file: recordedPath(path.relative(root, changeFilePath(root, project, record.id))) };
  });
}

// The change's own conversation decides it; the CLI is the owner. A loop
// worker never does (as with item decisions): it would be deciding its own
// project's scope.
function changeDecisionRefusal(record, options) {
  if (loopWorkerEnvironment()) return 'Change requests are decided by a person, not from a loop worker.';
  if (!options.sourceChannel) return null;
  if (!record.source) return 'This change was requested at the terminal; decide it there (project-change).';
  if (!sameConversation({ source: record.source }, options)) return 'This change was requested in another conversation; answer it there.';
  return null;
}

export async function projectChangeRevise(root, options = {}) {
  const feedback = String(options.feedback ?? options.revise ?? '').trim();
  if (!feedback) throw new Error('Say what to change in the proposal.');
  const { project, spec } = await changeProjectContext(root, options.project, options.queue);
  return changeLocked(root, project, async () => {
    const record = await readChangeRecord(root, project, String(options.id));
    const refusal = changeDecisionRefusal(record, options);
    if (refusal) throw new Error(refusal);
    const view = await changeView(root, record);
    if (!['proposed', 'draft_failed'].includes(view.phase)) throw new Error(`${record.id} is ${view.phase}; only a drafted proposal can be revised.`);
    record.revisions = [...(record.revisions ?? []), { at: new Date().toISOString(), feedback, previousDraftTask: record.draftTask?.taskId ?? null, previousProposal: view.proposalFile }];
    await writeChangeRecord(root, record);
    record.draftTask = await enqueueChangeDraft(root, { project, spec, queue: record.draftTask?.queue ?? (await changeProjectContext(root, project, options.queue)).queue, record, feedback, previousProposal: view.proposalFile });
    await writeChangeRecord(root, record);
    return { project, id: record.id, status: 'drafting', draftTaskId: record.draftTask.taskId, revision: record.revisions.length };
  });
}

// Amendments sent (and withdrawn) by the project's resolved change requests:
// applied, or canceled/failed with the confirmation fully undone. They need
// no project change of their own. A change still waiting to apply, or one
// whose files were left part-written, keeps its amendments pending.
function changeResolved(record) {
  if (record.status === 'applied') return true;
  return ['canceled', 'failed'].includes(record.status) && Boolean(record.undone) && !record.undone.skipped && !record.filesNotRestored?.length;
}

async function changeAmendmentKeys(root, project, extra = []) {
  const keys = new Set(extra.map((entry) => `${entry.taskId}#${entry.sequence}`));
  for (const other of await listChangeRecords(root, project).catch(() => [])) {
    if (!changeResolved(other)) continue;
    for (const entry of [...(other.amendments ?? []), ...(other.withdrawnAmendments ?? [])]) keys.add(`${entry.taskId}#${entry.sequence}`);
  }
  return keys;
}

// The file a write to rel lands on, following links: refused outside the
// workspace or when the file has other names (a hard link).
async function changeWriteTarget(root, rel) {
  const realRoot = await realpath(root).catch(() => path.resolve(root));
  const file = path.join(root, ...rel.split('/'));
  let target = await realpath(file).catch(() => null);
  if (!target && (await lstat(file).catch(() => null))?.isSymbolicLink()) return { error: `${rel} is a link that leads nowhere` };
  if (!target) {
    // A new file: its nearest existing directory decides where it lands.
    let dir = path.dirname(file);
    const rest = [path.basename(file)];
    while (!(await lstat(dir).catch(() => null)) && dir !== path.dirname(dir)) { rest.unshift(path.basename(dir)); dir = path.dirname(dir); }
    const resolved = await realpath(dir).catch(() => null);
    if (!resolved) return { error: `${rel} is under ${path.relative(root, dir) || dir}, a link that leads nowhere` };
    target = path.join(resolved, ...rest);
  }
  const relative = path.relative(realRoot, target);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return { error: `${rel} leads outside the workspace (${target})` };
  const info = await stat(target).catch(() => null);
  if (info?.nlink > 1) return { error: `${rel} is a hard link (the file has other names); a change does not write through it` };
  return { rel: relative.split(path.sep).join('/'), target };
}

async function projectBacklogRows(root, spec) {
  const backlogSource = spec?.backlogSource ?? spec?.authoritativeBacklog;
  if (typeof backlogSource !== 'string') return [];
  const backlog = await readJson(path.resolve(root, safeRelativePath(backlogSource, 'project backlog source'))).catch(() => null);
  return Array.isArray(backlog?.items) ? backlog.items : Array.isArray(backlog?.tasks) ? backlog.tasks : [];
}

async function findQueueTask(root, queue, taskId, subdirs) {
  for (const subdir of subdirs) {
    const task = await readJson(path.join(queueSubdirFor(root, queue, subdir), `${safeTaskId(taskId)}.json`)).catch(() => null);
    if (task) return { subdir, task };
  }
  return null;
}

// Undo what confirming a change did, when it will not be applied (canceled,
// or its apply failed): a dropped item's stopped task runs again (unless the
// item is meanwhile cancelled, done or has other work), and the tasks that
// got the change, and their revisions, hear it is withdrawn. A task that
// already finished cannot hear it; it is listed so a person checks its work.
async function undoChangeConfirmation(root, project, record, why) {
  const resumed = [];
  const notResumed = [];
  const withdrawn = [];
  const finished = [];
  const spec = await readJson(projectConfigPathFor(root, project)).catch(() => null);
  const rows = await projectBacklogRows(root, spec).catch(() => []);
  const going = spec ? await projectItemTasksGoing(root, project, spec).catch(() => []) : [];
  // Another change still waiting to apply drops the same item: the stopped
  // task is handed to it (its cancel runs it again), not run now.
  const pendingDrops = new Map();
  for (const other of await listChangeRecords(root, project).catch(() => [])) {
    if (other.id === record.id || !['confirmed', 'applying'].includes(other.status) || !other.proposalFile) continue;
    const proposal = await readJson(path.join(root, ...String(other.proposalFile).split('/'))).catch(() => null);
    for (const entry of Array.isArray(proposal?.cancel) ? proposal.cancel : []) if (entry?.id != null && !pendingDrops.has(String(entry.id))) pendingDrops.set(String(entry.id), other);
  }
  for (const entry of record.stoppedTasks ?? []) {
    const row = rows.find((candidate) => String(candidate?.id) === String(entry.itemId));
    const status = String(row?.status ?? '').toLowerCase();
    const heir = pendingDrops.get(String(entry.itemId));
    if (heir) {
      heir.stoppedTasks = [...(heir.stoppedTasks ?? []).filter((stopped) => stopped.taskId !== entry.taskId), entry];
      await writeChangeRecord(root, heir);
      notResumed.push({ itemId: entry.itemId, taskId: entry.taskId, reason: 'dropped_by_pending_change', change: heir.id });
      continue;
    }
    const reason = !row ? 'item_missing'
      : status === 'cancelled' ? 'item_cancelled'
      : RELAY_COMPLETE_STATUSES.has(status) ? 'item_complete'
      : going.some(({ queue, task }) => queue === entry.queue && task.id === entry.taskId) ? 'already_requeued'
      : going.some(({ task }) => String(task.backlogItemId) === String(entry.itemId)) ? 'item_has_other_task'
      : null;
    if (reason) { notResumed.push({ itemId: entry.itemId, taskId: entry.taskId, reason }); continue; }
    // queueRequeue drops the change's stop marker under the gate lock.
    await queueRequeue(root, entry.queue, entry.taskId, { from: 'canceled', changeUndo: true }).then(() => {
      resumed.push(entry.taskId);
    }, () => notResumed.push({ itemId: entry.itemId, taskId: entry.taskId, reason: 'requeue_failed' }));
  }
  const message = why === 'canceled'
    ? `Change ${record.id} was canceled: disregard its earlier instruction; the item stays as it was.`
    : `Change ${record.id} could not be applied: disregard its earlier instruction; the item stays as it was.`;
  const withdraw = async (queue, task, itemId) => {
    const result = await appendActiveTaskAmendment(root, queue, task, { message, items: [itemId], ...(record.source ? taskSourceOptions(record.source) : {}) }).catch(() => null);
    return result ? result.amendment.sequence : null;
  };
  const amendedIds = new Set();
  for (const entry of record.amendments ?? []) {
    if (amendedIds.has(`${entry.queue}/${entry.taskId}`)) continue;
    amendedIds.add(`${entry.queue}/${entry.taskId}`);
    // A failed task may be revised and run again; a stopped one may be
    // requeued: both read the withdrawal.
    const target = await findQueueTask(root, entry.queue, entry.taskId, ['inbox', 'active', 'waiting', 'failed', 'canceled', 'done']);
    if (!target || target.subdir === 'done') {
      finished.push({ itemId: entry.itemId, queue: entry.queue, taskId: entry.taskId, state: target ? 'done' : 'missing' });
      continue;
    }
    const sequence = await withdraw(entry.queue, target.task, entry.itemId);
    if (sequence != null) withdrawn.push({ itemId: entry.itemId, queue: entry.queue, taskId: entry.taskId, sequence, state: target.subdir });
    else finished.push({ itemId: entry.itemId, queue: entry.queue, taskId: entry.taskId, state: target.subdir });
  }
  // A revision of an amended task carries the change in its own body.
  for (const { queue, task } of going) {
    if (amendedIds.has(`${queue}/${task.id}`) || !task.revisionOf) continue;
    let parent = task.revisionOf;
    let origin = null;
    for (let depth = 0; parent && depth < 20; depth += 1) {
      if (amendedIds.has(`${queue}/${parent}`)) { origin = parent; break; }
      parent = (await findQueueTask(root, queue, parent, ['done', 'failed', 'canceled', 'waiting', 'active', 'inbox']))?.task?.revisionOf ?? null;
    }
    if (!origin) continue;
    const itemId = (record.amendments ?? []).find((entry) => entry.queue === queue && entry.taskId === origin)?.itemId ?? String(task.backlogItemId);
    const sequence = await withdraw(queue, task, itemId);
    if (sequence != null) withdrawn.push({ itemId, queue, taskId: task.id, sequence, state: 'revision' });
  }
  // The change requests' amendments (and their withdrawal) need no project change.
  const ours = await changeAmendmentKeys(root, project, [...(record.amendments ?? []), ...withdrawn]);
  const recon = await readProjectReconciliation(root, project).catch(() => ({ pending: [] }));
  if (recon.pending.length && recon.pending.every((entry) => ours.has(`${entry.taskId}#${entry.sequence}`))) {
    await projectReconcile(root, { project, noChange: true, ownerAttested: true, note: `change ${record.id} ${why}`, by: `change-request ${record.id}` }).catch(() => {});
  }
  record.undone = { at: new Date().toISOString(), why };
  return { resumed, notResumed, withdrawn, finished };
}

const changeTempPath = (file) => `${file}.change-${process.pid}-${randomUUID()}.tmp`;

// Temp files a killed apply or restore left next to the change's files.
async function removeChangeTemps(root, rels) {
  for (const rel of rels) {
    const file = path.join(root, ...rel.split('/'));
    const target = await realpath(file).catch(() => file);
    const base = path.basename(target);
    const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // This code's own temp names only (<file>.change-<pid>-<uuid>.tmp; every
    // change file is written that way), regular files, nothing else.
    const pattern = new RegExp(`^${escaped}\\.change-\\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.tmp$`);
    for (const name of await readdir(path.dirname(target)).catch(() => [])) {
      if (!pattern.test(name)) continue;
      const leftover = path.join(path.dirname(target), name);
      if ((await lstat(leftover).catch(() => null))?.isFile()) await rm(leftover, { force: true }).catch(() => {});
    }
  }
}

// Replace a file in one step (a crash leaves the old or the new bytes,
// never a mix), so a part-applied change's files always match a digest.
async function replaceFileAtomically(file, data) {
  // A linked file stays a link: the file it points to is replaced (a PRD is
  // checked to lead inside the workspace first). Its mode is kept.
  const target = await realpath(file).catch(() => file);
  const info = await stat(target).catch(() => null);
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = changeTempPath(target);
  try {
    await writeFileSynced(temporary, data);
    if (info) await chmod(temporary, info.mode & 0o7777);
    await renameSynced(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

// Put a part-applied change's files back from its backups, but only if
// each still holds what the backup or the apply wrote: a file changed since
// (or a missing backup) means nothing is restored, and the files are listed
// for a person to check.
async function restoreChangeBackups(root, applying) {
  const digest = async (rel) => {
    const bytes = await readFile(path.join(root, ...rel.split('/'))).catch(() => null);
    return bytes ? createHash('sha256').update(bytes).digest('hex') : null;
  };
  const backups = Object.entries(applying?.backups ?? {});
  const planned = applying?.planned ?? null;
  await removeChangeTemps(root, [...backups.map(([rel]) => rel), ...(applying?.created ?? [])]);
  const unsafe = [];
  for (const [rel, backupRel] of backups) {
    const backup = await digest(backupRel);
    if (!backup) { unsafe.push(rel); continue; }
    const current = await digest(rel);
    if (planned && current !== backup && current !== planned[rel]) unsafe.push(rel);
  }
  for (const rel of applying?.created ?? []) {
    const current = await digest(rel);
    if (planned && current && current !== planned[rel]) unsafe.push(rel);
  }
  if (unsafe.length) return { restored: false, files: [...new Set([...backups.map(([rel]) => rel), ...(applying?.created ?? [])])], unsafe };
  for (const [rel, backupRel] of backups) await replaceFileAtomically(path.join(root, ...rel.split('/')), await readFile(path.join(root, ...backupRel.split('/'))));
  for (const rel of applying?.created ?? []) await rm(path.join(root, ...rel.split('/')), { force: true });
  return { restored: true, files: [], unsafe: [] };
}

export async function projectChangeCancel(root, options = {}) {
  const project = normalizeProjectId(options.project);
  return changeLocked(root, project, async () => {
    const record = await readChangeRecord(root, project, String(options.id));
    const refusal = changeDecisionRefusal(record, options);
    if (refusal) throw new Error(refusal);
    if (['applied', 'canceled'].includes(record.status)) throw new Error(`${record.id} is already ${record.status}.`);
    const view = await changeView(root, record);
    if (view.phase === 'drafting') await queueCancel(root, record.draftTask.queue, record.draftTask.taskId, { includeActive: true, reason: 'change_request_canceled' }).catch(() => {});
    // An apply that stopped part-way: the files go back as they were. With
    // a backup missing nothing is restored and no task is touched: the
    // files are part-written, and a person checks them.
    let filesNotRestored = [];
    let restored = false;
    if (record.applying) {
      const outcome = await restoreChangeBackups(root, record.applying);
      if (!outcome.restored) filesNotRestored = outcome.files;
      else { delete record.applying; restored = true; }
    }
    // Undo what the confirmation did, unless a failed apply already did.
    const pendingUndo = record.status === 'confirmed' || record.status === 'applying' || (record.status === 'failed' && (!record.undone || (restored && record.undone.skipped)));
    const undone = pendingUndo && !filesNotRestored.length
      ? await undoChangeConfirmation(root, project, record, 'canceled')
      : { resumed: [], notResumed: [], withdrawn: [], finished: [] };
    const { resumed, notResumed, withdrawn, finished } = undone;
    record.status = 'canceled';
    record.canceledAt = new Date().toISOString();
    if (resumed.length) record.resumedTasks = resumed;
    if (notResumed.length) record.notResumed = notResumed;
    if (withdrawn.length) record.withdrawnAmendments = withdrawn;
    if (finished.length) record.finishedWithChange = finished;
    if (filesNotRestored.length) record.filesNotRestored = filesNotRestored;
    await writeChangeRecord(root, record);
    return {
      project, id: record.id, status: 'canceled',
      ...(resumed.length ? { resumedTasks: resumed } : {}),
      ...(notResumed.length ? { notResumed } : {}),
      ...(withdrawn.length ? { withdrawnFrom: withdrawn.map((entry) => entry.taskId) } : {}),
      ...(finished.length ? { finishedWithChange: finished } : {}),
      ...(filesNotRestored.length ? { filesNotRestored, note: `The change was applied part-way and its files could not be restored safely (a backup is missing, or a file changed since): ${filesNotRestored.join(', ')} may hold part of it, and its stopped or amended tasks were left as they are. Check those files and tasks by hand; then clear its pending amendments with project-reconcile (--no-change if the files are already right).` } : {})
    };
  });
}

// What applying the proposal would do now, or why it cannot.
async function changePlan(root, project, spec, proposal, changeId) {
  const errors = [];
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) return { errors: ['the proposal is not a JSON object'] };
  if (proposal.project !== project || proposal.changeId !== changeId) errors.push(`the proposal is for ${proposal.project}/${proposal.changeId}, not ${project}/${changeId}`);
  const backlogSource = spec.backlogSource ?? spec.authoritativeBacklog;
  if (typeof backlogSource !== 'string') return { errors: [...errors, 'the project has no backlog file'] };
  const backlogFile = path.resolve(root, safeRelativePath(backlogSource, 'project backlog source'));
  const backlog = await readJson(backlogFile).catch(() => null);
  const key = Array.isArray(backlog?.items) ? 'items' : Array.isArray(backlog?.tasks) ? 'tasks' : null;
  if (!key) return { errors: [...errors, `${backlogSource} is not readable`] };
  const rows = backlog[key];
  const byId = new Map(rows.filter((row) => row?.id != null).map((row) => [String(row.id), row]));
  const asList = (value, name) => {
    if (value == null) return [];
    if (!Array.isArray(value)) { errors.push(`${name} is not a list`); return []; }
    // An entry that is not an object is reported, not read.
    value.forEach((entry, index) => { if (!entry || typeof entry !== 'object' || Array.isArray(entry)) errors.push(`${name}[${index}] is not an object`); });
    return value.filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry));
  };
  const add = asList(proposal.add, 'add');
  const modify = asList(proposal.modify, 'modify');
  const cancel = asList(proposal.cancel, 'cancel');
  const running = asList(proposal.running, 'running');
  const addedIds = new Set();
  const isReady = (item) => item.status === 'ready' && item.autoRun === true && item.scope === 'local_only' && item.externalActionsAllowed === false && item.humanGateRequired === false;
  const isPerson = (item) => item.status === 'blocked' && item.autoRun === false && item.humanGateRequired === true;
  for (const item of add) {
    const id = String(item?.id ?? '');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) { errors.push(`new item id ${JSON.stringify(item?.id)} is not valid`); continue; }
    if (byId.has(id) || addedIds.has(id)) errors.push(`new item ${id} already exists`);
    addedIds.add(id);
    if (typeof item.title !== 'string' || !item.title.trim() || typeof item.task !== 'string' || !item.task.trim()) errors.push(`new item ${id} needs a title and a task`);
    if (!isReady(item) && !isPerson(item)) errors.push(`new item ${id} must be either local work (ready, autoRun, local_only, no external actions, no human gate) or work for a person (blocked, no autoRun, human gate)`);
  }
  for (const item of add) {
    for (const dep of Array.isArray(item?.dependsOn) ? item.dependsOn : []) if (!byId.has(String(dep)) && !addedIds.has(String(dep))) errors.push(`new item ${item.id} depends on unknown item ${dep}`);
  }
  const done = (row) => CHANGE_DONE_STATUSES.has(String(row?.status ?? '').toLowerCase());
  for (const entry of modify) {
    const id = String(entry?.id ?? '');
    const row = byId.get(id);
    if (!row) { errors.push(`modify: item ${id} is not in the backlog`); continue; }
    if (done(row)) errors.push(`modify: item ${id} is already ${row.status}; add a new item that depends on it instead`);
    const set = entry?.set && typeof entry.set === 'object' && !Array.isArray(entry.set) ? entry.set : null;
    if (!set || !Object.keys(set).length) errors.push(`modify: item ${id} has nothing to set`);
    for (const field of Object.keys(set ?? {})) if (!CHANGE_MODIFIABLE_FIELDS.has(field)) errors.push(`modify: ${field} of item ${id} cannot be changed by a change request (cancel the item and add a new one)`);
    for (const dep of Array.isArray(set?.dependsOn) ? set.dependsOn : []) if (!byId.has(String(dep)) && !addedIds.has(String(dep))) errors.push(`modify: item ${id} depends on unknown item ${dep}`);
  }
  for (const entry of cancel) {
    const id = String(entry?.id ?? '');
    const row = byId.get(id);
    if (!row) errors.push(`cancel: item ${id} is not in the backlog`);
    else if (done(row)) errors.push(`cancel: item ${id} is already ${row.status}`);
  }
  for (const entry of running) {
    if (!byId.has(String(entry?.id ?? '')) || typeof entry?.amendment !== 'string' || !entry.amendment.trim()) errors.push(`running: ${JSON.stringify(entry?.id)} needs an existing item and an amendment`);
  }
  // A dropped item never completes: an item that is not done or dropped and
  // still depends on it (after this change) would wait forever.
  const dropped = new Set(cancel.map((entry) => String(entry?.id ?? '')));
  const depsAfter = (row) => {
    const modified = modify.find((entry) => String(entry?.id) === String(row.id));
    const deps = modified?.set && Object.hasOwn(modified.set, 'dependsOn') ? modified.set.dependsOn : row.dependsOn ?? row.depends_on;
    return Array.isArray(deps) ? deps.map(String) : [];
  };
  for (const row of [...rows, ...add]) {
    if (row?.id == null || dropped.has(String(row.id)) || done(row) || String(row.status ?? '').toLowerCase() === 'cancelled') continue;
    for (const dep of depsAfter(row)) if (dropped.has(dep)) errors.push(`item ${row.id} depends on dropped item ${dep}; drop ${row.id} too, or change its dependsOn`);
  }
  let prd = null;
  if (proposal.prd != null) {
    if (typeof proposal.prd?.file !== 'string' || typeof proposal.prd?.content !== 'string' || !proposal.prd.content.trim()) errors.push('prd needs a file and its full new content');
    else {
      let rel = null;
      try { rel = recordedPath(safeRelativePath(proposal.prd.file, 'PRD file')); } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
      if (rel) {
        const configured = typeof spec.prdFile === 'string' && spec.prdFile.trim() ? recordedPath(safeRelativePath(spec.prdFile, 'PRD file')) : null;
        if (configured && rel !== configured) errors.push(`the project's PRD is ${configured}, not ${rel}`);
        else if (/^(?:configs|runtime|\.git|node_modules)\//.test(rel) || !/\.(?:md|markdown|txt)$/i.test(rel)) errors.push(`${rel} is not a PRD document (a Markdown or text file outside configs/ and runtime/)`);
        else if (!configured && !await exists(path.join(root, ...rel.split('/')))) errors.push(`${rel} does not exist; set prdFile in the project config for a new PRD`);
        // Without prdFile, only a document named as requirements (an agent's
        // instruction files are never a PRD).
        else if (!configured && (/^(?:claude|agents|skill|memory|readme|gemini|copilot-instructions)\.md$/i.test(path.posix.basename(rel)) || /^requirements[\w.-]*\.txt$/i.test(path.posix.basename(rel)) || !/prd|requirement|需求/i.test(rel))) errors.push(`${rel} is not named as a PRD; set prdFile in the project config to name the project's PRD`);
        else {
          // Where the write lands, through any link: inside the workspace,
          // a PRD document there too, and not a file with other names.
          const landing = await changeWriteTarget(root, rel);
          if (landing.error) errors.push(landing.error);
          else if (/^(?:configs|runtime|\.git|node_modules)\//.test(landing.rel) || !/\.(?:md|markdown|txt)$/i.test(landing.rel)) errors.push(`${rel} leads to ${landing.rel}, which is not a PRD document`);
          else prd = { file: rel, content: proposal.prd.content };
        }
      }
    }
  }
  const records = [spec.acceptanceLedger ?? spec.ledger, spec.terminalContract].filter((file) => typeof file === 'string' && file.endsWith('.json'));
  // The backlog and records are written through links too: inside the
  // workspace only.
  const dropping = new Set(cancel.map((entry) => String(entry?.id ?? '')));
  const adding = add.map((item) => String(item?.id ?? ''));
  for (const rel of [backlogSource, ...records]) {
    let safe = null;
    try { safe = recordedPath(safeRelativePath(rel, 'project file')); } catch { continue; }
    if (!await exists(path.join(root, ...safe.split('/')))) continue;
    // A record is checked only when this change rewrites its unmet list.
    if (rel !== backlogSource) {
      const value = await readJson(path.join(root, ...safe.split('/'))).catch(() => null);
      if (!Array.isArray(value?.unmet)) continue;
      const ids = value.unmet.map((entry) => String(typeof entry === 'object' && entry ? entry.id : entry));
      if (!ids.some((itemId) => dropping.has(itemId)) && adding.every((itemId) => ids.includes(itemId))) continue;
    }
    const landing = await changeWriteTarget(root, safe);
    if (landing.error) errors.push(landing.error);
  }
  return { errors, prd, add, modify, cancel, running, backlogSource, backlogFile, backlog, key, records, summary: typeof proposal.summary === 'string' ? proposal.summary : '', notes: Array.isArray(proposal.notes) ? proposal.notes.map(String) : [] };
}

function changeSummaryLines(id, plan) {
  const ids = (list) => list.map((entry) => String(entry?.id ?? '?')).join(', ');
  return [
    `Change ${id}${plan.summary ? `: ${plan.summary}` : ''}`,
    ...(plan.add?.length ? [`- adds: ${plan.add.map((item) => `${item.id} ${item.title}${item.humanGateRequired === true ? ' (needs a person)' : ''}`).join('; ')}`] : []),
    ...(plan.modify?.length ? [`- modifies: ${ids(plan.modify)}`] : []),
    ...(plan.cancel?.length ? [`- drops: ${ids(plan.cancel)}`] : []),
    ...(plan.running?.length ? [`- running items that get the change as an amendment: ${ids(plan.running)}`] : []),
    ...(plan.prd ? [`- PRD: ${plan.prd.file} is rewritten`] : []),
    ...(plan.notes?.length ? [`- open questions: ${plan.notes.join(' | ')}`] : [])
  ];
}

export async function projectChangeShow(root, options = {}) {
  const project = normalizeProjectId(options.project);
  if (!options.id) {
    const changes = [];
    for (const record of await listChangeRecords(root, project)) {
      const view = await changeView(root, record);
      changes.push({ id: view.id, phase: view.phase, request: view.request, requestedAt: view.requestedAt });
    }
    return { project, changes };
  }
  const spec = await readJson(projectConfigPathFor(root, project));
  const view = await changeView(root, await readChangeRecord(root, project, String(options.id)));
  const plan = view.proposal ? await changePlan(root, project, spec, view.proposal, view.id) : null;
  let prdDiff = null;
  if (plan?.prd && !['applied', 'canceled'].includes(view.phase)) {
    const before = (await readFile(path.join(root, ...plan.prd.file.split('/')), 'utf8').catch(() => '')).split('\n');
    const after = plan.prd.content.split('\n');
    const was = new Set(before);
    const now = new Set(after);
    prdDiff = { file: plan.prd.file, added: after.filter((line) => line.trim() && !was.has(line)).length, removed: before.filter((line) => line.trim() && !now.has(line)).length, headings: after.filter((line) => /^#{1,6}\s/.test(line) && !was.has(line)) };
  }
  return {
    project, id: view.id, phase: view.phase, request: view.request, revisions: view.revisions ?? [], failure: view.failure ?? null,
    proposalFile: view.proposalFile, proposalError: view.proposalError,
    ...(view.resumedTasks?.length ? { resumedTasks: view.resumedTasks } : {}),
    ...(view.notResumed?.length ? { notResumed: view.notResumed } : {}),
    ...(view.withdrawnAmendments?.length ? { withdrawnFrom: view.withdrawnAmendments.map((entry) => entry.taskId) } : {}),
    ...(view.filesNotRestored?.length ? { filesNotRestored: view.filesNotRestored } : {}),
    ...(view.finishedWithChange?.length ? { finishedWithChange: view.finishedWithChange, finishedNote: 'These tasks could not be told the change was withdrawn (finished, or no longer found); check any work they did against the item as it stands.' } : {}),
    ...(plan ? { problems: ['applied', 'canceled'].includes(view.phase) || view.undone?.skipped ? [] : plan.errors, summary: changeSummaryLines(view.id, plan), prdDiff } : {}),
    answer: { confirm: `LOOP CR ${project}:${view.id} confirm`, revise: `LOOP CR ${project}:${view.id} revise <what to change>`, cancel: `LOOP CR ${project}:${view.id} cancel` }
  };
}

// Confirm a drafted proposal: the tasks working on affected items get the
// change as an amendment now; the files change when the project's queues
// are idle (now, or at the next scheduler tick), never under a running
// worker that may be writing the same files.
export async function projectChangeConfirm(root, options = {}) {
  const project = normalizeProjectId(options.project);
  const spec = await readJson(projectConfigPathFor(root, project));
  const confirmed = await changeLocked(root, project, async () => {
    const record = await readChangeRecord(root, project, String(options.id));
    const refusal = changeDecisionRefusal(record, options);
    if (refusal) throw new Error(refusal);
    const view = await changeView(root, record);
    if (view.phase !== 'proposed') throw new Error(view.phase === 'drafting' ? `${record.id} is still being drafted.` : view.phase === 'draft_failed' ? `${record.id} has no proposal (${view.proposalError ?? 'its drafting task wrote none'}); revise it or cancel it.` : `${record.id} is ${view.phase}.`);
    const plan = await changePlan(root, project, spec, view.proposal, record.id);
    if (plan.errors.length) throw new Error(`${record.id} cannot be applied: ${plan.errors.join('; ')}. Revise it (LOOP CR ${project}:${record.id} revise ...).`);
    const going = await projectItemTasksGoing(root, project, spec);
    const amendments = [];
    const amend = async (queue, task, itemId, text) => {
      const result = await appendActiveTaskAmendment(root, queue, task, { message: `Change ${record.id}: ${text}`, items: [itemId], ...(record.source ? taskSourceOptions(record.source) : {}) });
      amendments.push({ itemId, queue, taskId: task.id, sequence: result.amendment.sequence });
    };
    for (const entry of plan.running) {
      for (const { queue, task } of going.filter(({ task }) => String(task.backlogItemId) === String(entry.id))) await amend(queue, task, String(entry.id), entry.amendment.trim());
    }
    // A modified item's queued or running task gets its new wording too.
    const amendedIds = new Set(plan.running.map((entry) => String(entry.id)));
    for (const entry of plan.modify) {
      const itemId = String(entry.id);
      if (amendedIds.has(itemId)) continue;
      const wording = Object.entries(entry.set).map(([field, value]) => `${field}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join('; ');
      for (const { queue, task } of going.filter(({ task }) => String(task.backlogItemId) === itemId)) await amend(queue, task, itemId, `item ${itemId} now reads ${wording}`);
    }
    // A dropped item's task stops now: the client no longer wants that work.
    const stopped = [];
    const droppedIds = new Set(plan.cancel.map((entry) => String(entry.id)));
    for (const { queue, task } of going.filter(({ task }) => droppedIds.has(String(task.backlogItemId)))) {
      await queueCancel(root, queue, task.id, { includeActive: true, reason: `dropped_by_change_${record.id}`, stopReason: `dropped_by_change_${record.id}` }).then(() => stopped.push({ itemId: String(task.backlogItemId), queue, taskId: task.id }), () => {});
    }
    record.stoppedTasks = stopped;
    record.status = 'confirmed';
    record.confirmedAt = new Date().toISOString();
    record.confirmedBy = options.sourceChannel ? { channel: options.sourceChannel, target: options.sourceTarget ?? null, account: options.sourceAccount ?? null } : { cli: true };
    record.proposalFile = view.proposalFile;
    record.proposalSha256 = createHash('sha256').update(await readFile(path.join(root, view.proposalFile))).digest('hex');
    record.amendments = amendments;
    await writeChangeRecord(root, record);
    return { record, plan };
  });
  const applied = await applyConfirmedProjectChanges(root, project).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
  const now = await readChangeRecord(root, project, confirmed.record.id);
  return {
    project, id: now.id, status: now.status, summary: changeSummaryLines(now.id, confirmed.plan),
    amendedTasks: confirmed.record.amendments,
    stoppedTasks: confirmed.record.stoppedTasks ?? [],
    ...(now.status === 'confirmed' ? { waiting: 'A task of the project is running; the files change when the project\'s queues are idle (the next scheduler tick).' } : {}),
    ...(now.failure ? { failure: now.failure } : {}),
    ...(applied?.error ? { applyError: applied.error } : {})
  };
}

// Apply the project's confirmed changes, oldest first, when none of its
// queues has a running task (under each queue's lock).
export async function applyConfirmedProjectChanges(root, project) {
  project = normalizeProjectId(project);
  const spec = await readJson(projectConfigPathFor(root, project));
  const confirmed = (await listChangeRecords(root, project)).filter((record) => ['confirmed', 'applying'].includes(record.status));
  if (!confirmed.length) return { applied: [], waiting: false };
  const queues = [...new Set(spec.queues.map((entry) => normalizeLoopId(entry.queue)))];
  const locks = [];
  try {
    for (const queue of queues) {
      await ensureQueueDirs(root, queue);
      const lockResult = await acquireQueueLock(root, queue, 5 * 60 * 1000);
      if (!lockResult.acquired) return { applied: [], waiting: true };
      locks.push({ queue, lock: lockResult.lock });
      if ((await queueStatus(root, queue)).active > 0) return { applied: [], waiting: true };
    }
    const applied = [];
    for (const record of confirmed) {
      // An error is recorded on the change (doctor and project-status show
      // it) and the next tick tries again.
      applied.push(await changeLocked(root, project, () => applyChangeRecord(root, project, spec, record.id)).catch(async (error) => {
        const message = error instanceof Error ? error.message : String(error);
        const current = await readChangeRecord(root, project, record.id).catch(() => null);
        if (current) await writeChangeRecord(root, { ...current, lastApplyError: message, lastApplyAttemptAt: new Date().toISOString() });
        return { id: record.id, status: current?.status ?? 'confirmed', error: message };
      }));
    }
    return { applied, waiting: false };
  } finally {
    for (const { queue, lock } of locks.reverse()) await releaseQueueLock(root, queue, lock).catch(() => {});
  }
}

async function applyChangeRecord(root, project, spec, id) {
  const record = await readChangeRecord(root, project, id);
  if (!['confirmed', 'applying'].includes(record.status)) return { id, status: record.status };
  // An earlier apply stopped part-way (a crash): put the files back as they
  // were before it, then apply again from the start.
  if (record.status === 'applying') {
    const outcome = await restoreChangeBackups(root, record.applying);
    if (!outcome.restored) {
      record.status = 'failed';
      record.failure = `it was applied part-way and ${outcome.unsafe.join(', ')} cannot be restored safely (its backup is missing, or the file changed since); check ${outcome.files.join(', ')} by hand`;
      // The files may hold part of the change: tasks are left as they are.
      record.undone = { at: new Date().toISOString(), why: 'failed', skipped: 'files part-written' };
      await writeChangeRecord(root, record);
      return { id, status: 'failed', failure: record.failure };
    }
    record.status = 'confirmed';
    delete record.applying;
    await writeChangeRecord(root, record);
  }
  // Nothing was written: the confirmation is undone so the project carries
  // on as it was (a stopped item runs again) instead of stalling.
  const fail = async (failure) => {
    record.status = 'failed';
    record.failure = failure;
    const undone = await undoChangeConfirmation(root, project, record, 'failed');
    if (undone.resumed.length) record.resumedTasks = undone.resumed;
    if (undone.notResumed.length) record.notResumed = undone.notResumed;
    if (undone.withdrawn.length) record.withdrawnAmendments = undone.withdrawn;
    if (undone.finished.length) record.finishedWithChange = undone.finished;
    await writeChangeRecord(root, record);
    return { id, status: 'failed', failure };
  };
  const proposalPath = path.join(root, ...String(record.proposalFile ?? '').split('/'));
  const bytes = await readFile(proposalPath).catch(() => null);
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== record.proposalSha256) return fail('the confirmed proposal changed or disappeared after confirmation; request the change again');
  let proposal = null;
  try { proposal = JSON.parse(bytes.toString('utf8')); } catch { return fail('the confirmed proposal is not valid JSON'); }
  const plan = await changePlan(root, project, spec, proposal, id);
  if (plan.errors.length) return fail(`the project changed since confirmation: ${plan.errors.join('; ')}`);
  const stamp = new Date().toISOString();
  const backupDir = path.join(changeDir(root, project), `${id}-backup`);
  const backups = {};
  const backup = async (rel) => {
    const source = path.join(root, ...rel.split('/'));
    if (!await exists(source)) return;
    const target = path.join(backupDir, ...rel.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(source, target);
    backups[rel] = recordedPath(path.relative(root, target));
  };
  // Backlog: new items appended, modified fields set, dropped items marked.
  const rows = plan.backlog[plan.key].map((row) => {
    const id_ = String(row?.id ?? '');
    const modify = plan.modify.find((entry) => String(entry.id) === id_);
    const cancel = plan.cancel.find((entry) => String(entry.id) === id_);
    if (cancel) return { ...row, status: 'cancelled', cancelledBy: id, cancelReason: cancel.reason ? String(cancel.reason) : null };
    if (modify) return { ...row, ...modify.set, changedBy: [...(Array.isArray(row.changedBy) ? row.changedBy : []), id] };
    return row;
  });
  for (const item of plan.add) rows.push({ ...item, id: String(item.id), addedBy: id });
  const backlogRel = recordedPath(path.relative(root, plan.backlogFile));
  await backup(backlogRel);
  // Unmet lists: new items are unmet, dropped items are not.
  const cancelled = new Set(plan.cancel.map((entry) => String(entry.id)));
  const recordUpdates = [];
  for (const configured of plan.records) {
    const file = path.resolve(root, safeRelativePath(configured, 'project completion record'));
    const value = await readJson(file).catch(() => null);
    if (!value || !Array.isArray(value.unmet)) continue;
    const present = new Set(value.unmet.map((entry) => String(typeof entry === 'object' && entry ? entry.id : entry)));
    const unmet = [...value.unmet.filter((entry) => !cancelled.has(String(typeof entry === 'object' && entry ? entry.id : entry))),
      ...plan.add.map((item) => String(item.id)).filter((itemId) => !present.has(itemId))];
    if (JSON.stringify(unmet) === JSON.stringify(value.unmet)) continue;
    recordUpdates.push({ rel: recordedPath(path.relative(root, file)), file, value: { ...value, unmet } });
  }
  for (const update of recordUpdates) await backup(update.rel);
  let prdContent = null;
  if (plan.prd) {
    await backup(plan.prd.file);
    const chinese = /[一-鿿]/.test(plan.prd.content);
    const heading = chinese ? '## 变更记录' : '## Change log';
    const text = String(plan.summary || record.request).replace(/\s+/g, ' ').trim();
    const line = chinese ? `- ${id}（${stamp.slice(0, 10)}）：${text}` : `- ${id} (${stamp.slice(0, 10)}): ${text}`;
    const content = plan.prd.content.replace(/\s*$/, '');
    prdContent = content.includes(heading) ? `${content}\n${line}\n` : `${content}\n\n${heading}\n\n${line}\n`;
  }
  // From here on files change: a crash leaves the record 'applying', and the
  // next attempt restores these backups first.
  const created = plan.prd && !backups[plan.prd.file] ? [plan.prd.file] : [];
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  const planned = { [backlogRel]: sha(`${JSON.stringify({ ...plan.backlog, [plan.key]: rows }, null, 2)}\n`) };
  for (const update of recordUpdates) planned[update.rel] = sha(`${JSON.stringify(update.value, null, 2)}\n`);
  if (prdContent !== null) planned[plan.prd.file] = sha(prdContent);
  record.status = 'applying';
  record.applying = { at: stamp, backups, created, planned };
  await writeChangeRecord(root, record);
  // Write: backlog, records, PRD.
  // Each file replaced in one step; a linked backlog stays a link.
  await replaceFileAtomically(plan.backlogFile, `${JSON.stringify({ ...plan.backlog, [plan.key]: rows }, null, 2)}\n`);
  for (const update of recordUpdates) await replaceFileAtomically(update.file, `${JSON.stringify(update.value, null, 2)}\n`);
  if (prdContent !== null) {
    await replaceFileAtomically(path.join(root, ...plan.prd.file.split('/')), prdContent);
  }
  // The amendments this change sent are reconciled by these file changes;
  // another conversation's pending amendment is left for its own reconcile.
  let reconciled = null;
  const recon = await readProjectReconciliation(root, project).catch(() => ({ pending: [] }));
  const ours = await changeAmendmentKeys(root, project, record.amendments ?? []);
  if (recon.pending.length && recon.pending.every((entry) => ours.has(`${entry.taskId}#${entry.sequence}`))) {
    reconciled = await projectReconcile(root, { project, note: `change ${id} applied`, by: `change-request ${id}` })
      .catch(() => projectReconcile(root, { project, noChange: true, ownerAttested: true, note: `change ${id} applied`, by: `change-request ${id}` }))
      .then((result) => result.receipt?.reconciledAt ?? null, () => null);
  }
  // Any task of a dropped item queued since the confirmation does not run.
  for (const { queue, task } of (await projectItemTasksGoing(root, project, spec)).filter(({ task }) => cancelled.has(String(task.backlogItemId)))) {
    await queueCancel(root, queue, task.id, { includeActive: true, reason: `dropped_by_change_${id}`, stopReason: `dropped_by_change_${id}` }).catch(() => {});
  }
  record.status = 'applied';
  delete record.applying;
  delete record.lastApplyError;
  record.appliedAt = new Date().toISOString();
  record.receipt = {
    backups,
    added: plan.add.map((item) => String(item.id)),
    modified: plan.modify.map((entry) => String(entry.id)),
    cancelled: [...cancelled],
    prd: plan.prd?.file ?? null,
    records: recordUpdates.map((update) => update.rel),
    reconciledAt: reconciled
  };
  delete record.failure;
  await writeChangeRecord(root, record);
  return { id, status: 'applied', receipt: record.receipt };
}

// Applies confirmed changes of the projects on this queue (scheduler tick).
async function applyConfirmedChangesForQueue(root, queue) {
  const out = [];
  for (const spec of await projectSpecs(root)) {
    if (!spec.queues?.some((entry) => entry?.queue === queue)) continue;
    let project;
    try { project = normalizeProjectId(spec.project); } catch { continue; }
    if (!(await listChangeRecords(root, project)).some((record) => ['confirmed', 'applying'].includes(record.status))) continue;
    out.push({ project, ...(await applyConfirmedProjectChanges(root, project).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }))) });
  }
  return out;
}

async function registeredChangeDraftTask(root, task) {
  const marker = String(task?.body ?? '').match(/^\[change-request:([a-zA-Z0-9._-]+)\/(CR-\d{3,})\]/);
  if (!marker) return false;
  try {
    const record = await readChangeRecord(root, normalizeProjectId(marker[1]), marker[2]);
    return record.draftTask?.taskId === task.id && record.draftTask.bodySha256 === createHash('sha256').update(String(task.body)).digest('hex');
  } catch { return false; }
}

// Chat: "走 loop：需求变更 <project>：<text>" starts a change request.
export function changeRequestMessage(message) {
  // The request is kept exactly as written (no normalization).
  let text = String(message ?? '').trim();
  const order = text.match(/^(?:请\s*)?(?:走\s*loop|use\s+loop\s+engineering)\s*[:：,，]?\s*/i);
  if (!order) return null;
  text = text.slice(order[0].length);
  // The keyword is followed by a colon, or by a name and a colon: "需求变更后，
  // 跑一遍回归" or "change request handling is broken" are not change requests.
  const match = text.match(/^(?:需求变更|变更需求|change\s+request)(?:\s*[:：]\s*([\s\S]*)|\s+([A-Za-z0-9][A-Za-z0-9._-]*)\s*[:：]\s*([\s\S]*))$/i);
  if (!match) return null;
  return match[1] !== undefined
    ? { project: null, request: match[1].trim(), named: null }
    : { project: match[2], request: match[3].trim(), named: `${match[2]}：${match[3].trim()}` };
}

// Chat: "LOOP CR <project>:<CR-id> confirm|revise <text>|cancel|show".
export function changeReplyMessage(message) {
  const match = String(message ?? '').trim().match(/^LOOP\s+CR\s+([A-Za-z0-9][A-Za-z0-9._-]*)\s*[:：]\s*(CR-\d{3,})\s+(confirm|确认|revise|修改|cancel|取消|show|查看)(?:[\s:：,，]+([\s\S]*))?$/i);
  if (!match) return null;
  const verb = { 确认: 'confirm', 修改: 'revise', 取消: 'cancel', 查看: 'show' }[match[3]] ?? match[3].toLowerCase();
  return { project: match[1], id: match[2].toUpperCase(), verb, text: (match[4] ?? '').trim() };
}

// Projects not advancing item by item: relay off, or work running that no
// backlog item is bound to. Read-only; doctor and queue-status report it.
export async function projectRelayAdvice(root, { project = null, queue = null } = {}) {
  const advice = [];
  for (const spec of await projectSpecs(root)) {
    let id;
    try { id = normalizeProjectId(spec.project); } catch { continue; }
    if (project && id !== project) continue;
    const specQueues = [];
    for (const entry of Array.isArray(spec.queues) ? spec.queues : []) {
      try { specQueues.push(normalizeLoopId(entry?.queue)); } catch { /* doctor reports malformed specs elsewhere */ }
    }
    if (queue && !specQueues.includes(queue)) continue;
    const record = (await projectAcceptanceRecord(root, spec).catch(() => null))?.record;
    if (acceptedTerminalRecord(record)) continue;
    const relayQueues = [];
    for (const name of specQueues) if (await projectRelayRuns(root, spec, name).catch(() => false)) relayQueues.push(name);
    const unbound = [];
    for (const name of specQueues) {
      const snapshot = await relayTaskSnapshot(root, name, ['inbox', 'active', 'waiting'], { tolerant: true }).catch(() => null);
      for (const subdir of ['inbox', 'active', 'waiting']) {
        for (const task of snapshot?.[subdir] ?? []) {
          if (task?.projectId === id && !task.backlogItemId && !task.itemReview) unbound.push({ queue: name, taskId: task.id, subdir });
        }
      }
    }
    // Change requests waiting for a person, or that could not be applied.
    for (const record of await listChangeRecords(root, id).catch(() => [])) {
      const view = await changeView(root, record).catch(() => null);
      if (view?.phase === 'proposed') advice.push({ project: id, code: 'change_awaiting_confirmation', change: record.id, detail: `Change ${record.id} is drafted and waits for its confirmation.`, command: `loop-engineering project-change --root ${root} --project ${id} --id ${record.id} --show`, message: `LOOP CR ${id}:${record.id} confirm` });
      else if (view?.phase === 'draft_failed') advice.push({ project: id, code: 'change_draft_failed', change: record.id, detail: `Change ${record.id}: its drafting task wrote no usable proposal (${view.proposalError ?? 'none'}). Revise or cancel it.`, message: `LOOP CR ${id}:${record.id} revise <what to change>` });
      else if (view?.phase === 'failed') advice.push({ project: id, code: 'change_failed', change: record.id, detail: `Change ${record.id} was confirmed but could not be applied: ${record.failure}`, command: `loop-engineering project-change --root ${root} --project ${id} --id ${record.id} --show` });
      // Confirmed or part-applied and not applied yet: relay is held for it.
      else if (['confirmed', 'applying'].includes(view?.phase) && (record.lastApplyError || Date.now() - Date.parse(record.confirmedAt ?? '') > 6 * 3600 * 1000)) {
        advice.push({ project: id, code: 'change_pending_apply', change: record.id, detail: record.lastApplyError
          ? `Change ${record.id} is confirmed but its last apply failed (${record.lastApplyError}); relay waits for it. Fix the cause, or cancel the change (LOOP CR ${id}:${record.id} cancel).`
          : `Change ${record.id} is confirmed and waits for the project's queues to be idle; relay waits for it.`, message: `LOOP CR ${id}:${record.id} cancel` });
      }
    }
    // A project planned without relay is left alone.
    if (spec.relay === false) continue;
    const setup = `loop-engineering project-relay-setup --root ${root} --project ${id}`;
    // Relay is on, nothing of the project is going, and no item can start:
    // relay will not move the project (a backlog not written for relay, or
    // every open item waiting for a person).
    for (const name of relayQueues) {
      const snapshot = await relayTaskSnapshot(root, name, RELAY_TASK_SUBDIRS, { tolerant: true }).catch(() => null);
      if (!snapshot || ['inbox', 'active', 'waiting'].some((subdir) => snapshot[subdir].some((task) => task?.projectId === id))) continue;
      const view = await relayBacklogView(root, id, spec, snapshot).catch(() => null);
      if (!view) continue;
      const waiting = {};
      let startable = false;
      for (const item of view.items) {
        const reason = relayItemBlocker(item, view);
        if (!reason) { startable = true; break; }
        if (reason !== 'already_complete' && reason !== 'cancelled') (waiting[reason] ??= []).push(String(item.id ?? '?'));
      }
      // Say what a person does next: the owner's decision, an item sent back
      // too often, or an item whose latest task did not finish. Setup helps
      // only when the backlog itself is the problem.
      const ownerItems = (waiting.under_review ?? []).filter((item) => view.reviewStates?.get(String(item)) === 'awaiting_owner_decision');
      const reworkItems = (waiting.needs_person ?? []).filter((item) => RELAY_REWORK_STATES.has(view.reviewStates?.get(String(item))));
      const rejectedItems = reworkItems.filter((item) => view.reviewStates?.get(String(item)) === 'rejected');
      // has_task covers an item whose latest task failed or was stopped, and
      // one whose task finished but whose row was never marked done (status
      // reconciliation off): only the first needs a revision.
      const unfinishedItems = (waiting.has_task ?? []).filter((item) => ['failed', 'canceled'].includes(view.itemTasks?.get(String(item))?.at(-1)?.subdir));
      const decide = (item) => `loop-engineering project-item-decide --root ${root} --project ${id} --item ${item} --decision accept|reject`;
      const resubmit = (item) => `loop-engineering project-item-submit --root ${root} --project ${id} --item ${item} --evidence <file,file> --summary "<what the evidence shows>" --replace`;
      if (!startable && Object.keys(waiting).length) advice.push({
        project: id, code: 'relay_stalled', queue: name, waiting,
        detail: ownerItems.length ? `Relay is waiting for the owner's decision on ${ownerItems.join(', ')}.`
          : reworkItems.length ? `Relay stopped: ${reworkItems.join(', ')} was sent back by its review too many times. ${rejectedItems.length ? 'Decide it, or fix' : 'Fix'} it and submit it again (project-item-submit --replace).`
          : unfinishedItems.length ? `Relay stopped: the latest task of ${unfinishedItems.join(', ')} did not finish (it failed or was stopped). Revise it (queue-revise), or finish and submit the item.`
          : 'Relay is on, but no backlog item can start and nothing of the project is queued or running.',
        command: ownerItems.length ? decide(ownerItems[0])
          : reworkItems.length ? (rejectedItems.length ? decide(rejectedItems[0]) : resubmit(reworkItems[0]))
          : unfinishedItems.length ? `loop-engineering queue-status --root ${root} --queue ${name}` : setup
      });
    }
    if (!relayQueues.length) {
      advice.push({ project: id, code: 'relay_off', detail: 'The project does not advance item by item (no autostart queue, backlog file, or in-progress acceptance record).', command: setup });
    }
    if (unbound.length) {
      advice.push({
        project: id, code: 'unbound_project_task', tasks: unbound,
        detail: relayQueues.length
          ? `Tasks bound to no backlog item are working on the project. "${relayStartMessage(id)}" from their conversation replaces them by the next item.`
          : 'Tasks bound to no backlog item are working on the project; set up relay first.',
        ...(relayQueues.length ? { message: relayStartMessage(id) } : { command: setup })
      });
    }
  }
  return advice;
}

async function enqueueRelayItem(root, queue, project, item, source, extra = {}) {
  const marker = `[project-relay:${project}/${item.id}]`;
  const result = await enqueueTask(root, {
    ...extra,
    queue,
    title: item.title,
    // (Worded without risk keywords: the task's risk comes from the item.)
    task: `${marker}\n${item.task}\nLocal-only project continuation: it authorizes no writes outside this workspace and does not satisfy project terminal acceptance.`,
    projectId: project,
    backlogItemId: item.id,
    ...taskSourceOptions(source)
  });
  return { project, itemId: item.id, taskId: result.task.id, file: result.file, task: result.task };
}

// Relay is attempted when a bound task is accepted, but it is skipped while
// the queue is busy. Retry once the queue is idle, but only when the most
// recently enqueued backlog-bound task is accepted, or its independent local
// item review passed despite only auxiliary-checkpoint formatting failures.
// Other failed or canceled tasks still stop the chain.
// projectRelayNext keeps every authority and duplicate check.
// A producer can finish verified work but omit project-item-submit. This is
// not a product acceptance or an unbounded development retry: permit exactly
// one source-preserving closeout continuation, without resetting any budget.
export async function projectItemSubmissionResume(root, { queue, project } = {}) {
  queue = normalizeLoopId(queue); project = normalizeProjectId(project);
  const status = await queueStatus(root, queue);
  if (status.paused || status.queued || status.active || status.waiting || await readProviderHold(root, queue)) return null;
  return withFileMutex(projectRelayLock(root, queue, project), { label: 'item submission closeout', timeoutMs: 30_000 }, async () => {
    const snapshot = await relayTaskSnapshot(root, queue);
    const latest = Object.values(snapshot).flat().filter((task) => task.projectId === project && task.backlogItemId && !task.itemReview)
      .sort((a, b) => String(b.enqueuedAt ?? '').localeCompare(String(a.enqueuedAt ?? '')))[0];
    if (!latest || latest.status !== 'needs_revision' || latest.itemSubmissionRecovery?.attempts >= 1) return null;
    return withGateLock(root, queue, async () => {
      const found = await findTaskFile(root, queue, latest.id, ['failed']);
      if (!found) return null;
      const task = await readJson(found.file);
      if (task.itemSubmissionRecovery?.attempts >= 1 || task.itemReview || !task.runPath
        || !task.source?.channel || !task.source?.target || !task.source?.account || !task.source?.message_id) return null;
      if (await exists(path.join(taskRuntimeDirFor(root, queue, task.id), 'human_review_decision.json'))) return null;
      const { spec, item } = await projectItemContext(root, project, task.backlogItemId);
      if (itemTier(item) !== 'auto' || item.autoRun !== true || item.blocked === true || item.requires_human_input === true
        || !['ready', 'in_progress'].includes(item.status) || !spec.queues?.some((entry) => entry.queue === queue && entry.autostart === true)) return null;
      const acceptance = await projectAcceptanceRecord(root, spec);
      if (!['in_progress', 'ongoing'].includes(acceptance?.record?.status) || acceptance.record.terminalAccepted === true || acceptance.record.terminalState?.accepted === true) return null;
      const state = await readItemReview(root, project, item.id);
      if (state.submissions.length || state.state) return null; // never replace a review or another submitter
      const dir = taskRuntimeDirFor(root, queue, task.id);
      const judgement = await readJson(path.join(dir, 'final_judgement.json'));
      const contract = await readJson(path.join(dir, 'task_contract.json'));
      const reason = `Bound item ${item.id} has no current independent review submission from this task.`;
      if (judgement.outcome !== 'needs_revision' || judgement.requires_human_gate !== false
        || canonicalJson(judgement.reasons) !== canonicalJson([reason]) || contract.requires_human_gate !== false
        || contract.task_id !== task.id || contract.task_scope !== 'scoped_task'
        || contract.project_item?.project !== project || contract.project_item?.item !== item.id) return null;
      const coverage = judgement.coverage;
      if (!coverage?.effective_review_ids?.length || coverage.revise !== 0 || coverage.blocked !== 0
        || coverage.deferred_gates !== 0 || coverage.explicit_continuations !== 0) return null;
      if ((await listJson(path.join(dir, 'amendments'))).length) return null;
      const recon = await readProjectReconciliation(root, project);
      if (recon.pending.some((entry) => (entry.items ?? []).map(String).includes(String(item.id)))) return null;
      const files = await listJson(path.join(dir, 'checkpoints'));
      if (files.length !== coverage.produced_checkpoints) return null;
      const hashes = {};
      const selectedIds = [];
      for (const file of files) {
        const raw = await readFile(path.join(dir, 'checkpoints', file));
        const checkpoint = JSON.parse(raw);
        const review = await readJson(path.join(dir, 'reviews', file));
        if (checkpoint.task_id !== task.id || review.task_id !== task.id || checkpoint.checkpoint_id !== review.checkpoint_id) return null;
        const selected = coverage.effective_review_ids.includes(checkpoint.checkpoint_id);
        if (selected) selectedIds.push(checkpoint.checkpoint_id);
        if (selected && (review.status !== 'accepted' || checkpoint.status !== 'ready_for_acceptance'
          || !validVerification(checkpoint.verification)
          || (checkpoint.blockers ?? []).length || materializableDeferredGates(checkpoint).length)) return null;
        if (!selected && review.status !== 'accepted' && !(checkpoint.status === 'in_progress' && review.status === 'revise'
          && review.failed?.length === 1 && review.failed[0].check === 'checkpoint_status' && review.blocked?.length === 0)) return null;
        hashes[file] = createHash('sha256').update(raw).digest('hex');
      }
      if (canonicalJson(selectedIds.sort()) !== canonicalJson([...coverage.effective_review_ids].sort())) return null;
      const now = new Date().toISOString();
      const recovery = { attempts: 1, at: now, sourceRun: task.runPath, checkpointSha256: hashes };
      // Persist the one-shot marker before moving: a crash cannot reset it.
      await writeJson(found.file, { ...task, itemSubmissionRecovery: recovery });
      await rename(found.file, path.join(queueSubdirFor(root, queue, 'inbox'), path.basename(found.file)));
      await writeJson(path.join(queueSubdirFor(root, queue, 'inbox'), path.basename(found.file)), {
        ...task, status: 'queued', itemSubmissionRecovery: recovery, requeuedAt: now, requeuedFrom: 'failed'
      });
      return { project, itemId: item.id, taskId: task.id, status: 'item_submission_closeout_queued' };
    });
  });
}

export async function projectRelayResume(root, { queue, project, tasks } = {}) {
  project = normalizeProjectId(project);
  // A closeout check that cannot read its records (a missing judgement, an
  // edited backlog or config) changes nothing: relay goes on as before.
  const closeout = await projectItemSubmissionResume(root, { queue, project }).catch(() => null);
  if (closeout) return closeout;
  const snapshot = tasks ?? await relayTaskSnapshot(root, queue);
  // A task of an item that is now cancelled (dropped by a change, or by
  // hand), or one stopped because a change dropped its item, is not where
  // relay carries on from.
  const spec = await readJson(projectConfigPathFor(root, project)).catch(() => null);
  const cancelledItems = new Set((await projectBacklogRows(root, spec).catch(() => []))
    .filter((row) => String(row?.status ?? '').toLowerCase() === 'cancelled').map((row) => String(row.id)));
  let newest = null;
  for (const subdir of ['done', 'failed', 'canceled']) {
    for (const task of snapshot[subdir]) {
      if (task?.projectId !== project || typeof task.backlogItemId !== 'string' || !task.id) continue;
      if (cancelledItems.has(task.backlogItemId)) continue;
      if (subdir === 'canceled' && String(task.cancelReason ?? '').startsWith('dropped_by_change_')) continue;
      const time = Date.parse(task.enqueuedAt ?? task.finishedAt ?? '') || 0;
      if (!newest || time > newest.time) newest = { task, subdir, time, tied: false };
      else if (time === newest.time) newest.tied = true;
    }
  }
  if (!newest || newest.tied || (newest.subdir !== 'done' || newest.task.status !== 'completed')
    && (newest.subdir !== 'failed' || newest.task.status !== 'needs_revision')) return null;
  const judgementFile = path.join(taskRuntimeDirFor(root, queue, newest.task.id), 'final_judgement.json');
  if (!await exists(judgementFile)) return null;
  return await projectRelayNext(root, { queue, task: newest.task, finalJudgement: await readJson(judgementFile), tasks: snapshot })
    ?? await projectRelayRework(root, queue, project, newest.task);
}

// The newest item task's work was sent back by its review (rejected,
// evidence changed, resubmit required): start that item again, so the next
// development run fixes it, as the review's notice says. Same authority as
// relay: an autostart queue, an in-progress ledger, a full source, an idle
// queue, and the item's own relay checks (including the task limit).
async function projectRelayRework(root, queue, project, task) {
  const itemId = task.backlogItemId;
  if (await pendingProjectChange(root, project)) return null;
  if (typeof itemId !== 'string' || !task.source?.channel || !task.source?.target || !task.source?.account || !task.source?.message_id) return null;
  const state = (await readItemReview(root, project, itemId).catch(() => null))?.state;
  if (!RELAY_REWORK_STATES.has(state)) return null;
  const spec = await readJson(projectConfigPathFor(root, project)).catch(() => null);
  if (!spec || !await projectRelayRuns(root, spec, queue)) return null;
  return withFileMutex(projectRelayLock(root, queue, project), { label: 'project relay', timeoutMs: 30_000 }, async () => {
    const now = await queueStatus(root, queue);
    if (now.queued || now.active || now.waiting) return null;
    const view = await relayBacklogView(root, project, spec, await relayTaskSnapshot(root, queue));
    const item = view?.byId.get(itemId);
    if (!item || relayItemBlocker(item, view)) return null;
    const { task: _started, ...relayed } = await enqueueRelayItem(root, queue, project, item, task.source);
    return { ...relayed, rework: state };
  });
}

async function tasksById(root, queue) {
  const tasks = new Map();
  for (const subdir of ['inbox', 'active', 'waiting', 'done', 'failed', 'canceled']) {
    for (const file of await listJson(queueSubdirFor(root, queue, subdir))) {
      const task = await readJson(path.join(queueSubdirFor(root, queue, subdir), file));
      if (task?.id) tasks.set(task.id, { task, subdir });
    }
  }
  return tasks;
}

function taskRecency(task) {
  // Queue-carrier authority follows creation/enqueue order. Later bookkeeping
  // updates on an old task must never make it newer than its successor.
  const value = task?.enqueuedAt ?? task?.createdAt ?? task?.updatedAt ?? task?.completedAt ?? '';
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

// A gate is named after the checkpoint id when it is a plain identifier, and
// otherwise after the checkpoint file, the same name writeAcceptanceReviews
// gives that checkpoint's review. A missing or unsafe checkpoint_id must not
// leave a blocked task without a gate.
function gateCheckpointId(checkpoint, file) {
  return isSafeCheckpointId(checkpoint?.checkpoint_id) ? checkpoint.checkpoint_id : path.basename(file, '.json');
}

async function authoritativeHumanGateCandidates(root, queue, tasks) {
  const specs = await projectSpecs(root);
  const candidates = [];
  for (const [taskId, entry] of tasks) {
    if (!entry.task.source || entry.subdir === 'canceled') continue;
    const runtimeDir = taskRuntimeDirFor(root, queue, taskId);
    const contractFile = path.join(runtimeDir, 'task_contract.json');
    const contract = await exists(contractFile) ? await readJson(contractFile) : null;
    const files = await listJson(path.join(runtimeDir, 'checkpoints'));
    const judgementFile = path.join(runtimeDir, 'final_judgement.json');
    let effectiveIds = null;
    if (await exists(judgementFile)) {
      const judgement = await readJson(judgementFile).catch(() => null);
      const ids = new Set(Array.isArray(judgement?.coverage?.effective_review_ids)
        ? judgement.coverage.effective_review_ids
        : []);
      if (ids.size > 0) effectiveIds = ids;
    }
    const checkpoints = [];
    for (const file of files) {
      const checkpointFile = path.join(runtimeDir, 'checkpoints', file);
      // One unreadable checkpoint must not stop gates for every other task.
      const checkpoint = await readJson(checkpointFile).catch(() => null);
      if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) continue;
      // Effective review ids are checkpoint ids; file names need not match them.
      // A checkpoint without checkpoint_id is reviewed as 'missing' by older
      // judgements; one with an unsafe id is reviewed under its file name.
      if (effectiveIds && !effectiveIds.has(path.basename(file, '.json'))
        && !effectiveIds.has(gateCheckpointId(checkpoint, file))
        && !(checkpoint.checkpoint_id === undefined && effectiveIds.has('missing'))) continue;
      const deferred = materializableDeferredGates(checkpoint);
      const blockers = materializableBlockers(checkpoint, contract);
      if ((['needs_human_input', 'blocked'].includes(checkpoint?.status) && blockers.length > 0) || deferred.length > 0) {
        checkpoints.push({ file, checkpoint, blockers, mtimeMs: (await stat(checkpointFile)).mtimeMs });
      }
    }
    if (checkpoints.length === 0) continue;
    checkpoints.sort((a, b) => Number(b.checkpoint.sequence ?? 0) - Number(a.checkpoint.sequence ?? 0)
      || b.mtimeMs - a.mtimeMs
      || String(b.checkpoint.checkpoint_id ?? b.file).localeCompare(String(a.checkpoint.checkpoint_id ?? a.file)));
    const latestCheckpoint = checkpoints[0].checkpoint;
    const { metadata, spec } = await boundGateMetadata(root, specs, entry.task, latestCheckpoint);
    const deferredOnly = isDeferredOnlyCheckpoint(latestCheckpoint, contract);
    if (deferredOnly && await projectTerminalAccepted(root, spec)) continue;
    // deferred_gates describe later authority boundaries. They become a
    // waiting gate only after the authoritative backlog has no unrelated safe
    // item left to run. Otherwise a future paid/deploy/publish boundary would
    // incorrectly stop local project development.
    // The item this checkpoint is blocked on is not "unrelated" work.
    const gatedItems = new Set([...(metadata.requirement_ids ?? []), latestCheckpoint.milestone_id].filter(Boolean));
    if (deferredOnly && await projectHasSafeActionableBacklog(root, spec, latestCheckpoint, gatedItems)) continue;
    // Reconciliation would supersede or cancel a gate gateInvalidity rejects
    // (requirement out of scope, project gone) right after it was sent; such a
    // gate is not raised at all.
    const invalid = gateInvalidity(metadata, spec, await gateBacklog(root, spec));
    candidates.push({ taskId, entry, projectId: spec?.project ?? metadata.project_id, contract, metadata, invalid, ...checkpoints[0] });
  }

  // A project deferred gate is materialized only from its newest authoritative
  // carrier. Historical terminal tasks are audit evidence, not a replay queue.
  const newestByProject = new Map();
  for (const candidate of candidates.filter((item) => item.projectId)) {
    const current = newestByProject.get(candidate.projectId);
    if (!current || taskRecency(candidate.entry.task) > taskRecency(current.entry.task)) newestByProject.set(candidate.projectId, candidate);
  }
  return candidates.filter((candidate) => {
    if (candidate.projectId) {
      const authoritative = newestByProject.get(candidate.projectId) === candidate;
      const actionableFailed = candidate.entry.subdir === 'failed'
        && (['needs_human_input', 'blocked'].includes(candidate.checkpoint.status) || candidate.entry.task.waitingOnAuthorization === true);
      return authoritative && (candidate.entry.subdir !== 'failed' || actionableFailed);
    }
    // A task the runner stopped because it kept waiting on an authorization
    // needed now has an accepted checkpoint; its gate is still the way on.
    return ['inbox', 'active', 'waiting'].includes(candidate.entry.subdir)
      || (candidate.entry.subdir === 'failed' && (['needs_human_input', 'blocked'].includes(candidate.checkpoint.status) || candidate.entry.task.waitingOnAuthorization === true));
  });
}

// How long past its sender's notify timeout a 'sending' claim is still
// honoured; after that the sender is presumed dead and the send is retried.
const NOTIFY_CLAIM_MARGIN_MS = 30_000;

export async function notifyHumanInputRequests(root, options = {}) {
  const queue = normalizeLoopId(options.queue);
  await reconcileProjectGates(root, { queue });
  const language = await installedQueueLanguage(root, queue, options.language);
  if (!options.notifyCommand && !options.dryRun) {
    throw new Error('queue-human-input-notify requires --notify-command unless --dry-run is used.');
  }
  await ensureQueueDirs(root, queue);
  const tasks = await tasksById(root, queue);
  const gatesDir = path.join(queueDirFor(root, queue), 'human-input', 'gates');
  await mkdir(gatesDir, { recursive: true });
  const results = [];
  const candidates = await authoritativeHumanGateCandidates(root, queue, tasks);
  for (const { taskId, entry, file, checkpoint, blockers, contract, metadata, invalid } of candidates) {
      const deferredGates = materializableDeferredGates(checkpoint);
      const checkpointId = gateCheckpointId(checkpoint, file);
      const gateId = `${taskId}:${checkpointId}`;
      if (!isSafeCheckpointId(checkpointId)) {
        results.push({ taskId, checkpointId, gateId, outcome: 'fail_closed', error: 'invalid_checkpoint_id' });
        continue;
      }
      const ledgerFile = path.join(gatesDir, `${safeTaskId(taskId)}.${checkpointId}.json`);
      // Only a checkpoint whose sole asks are deferred authorizations is a
      // deferred gate. Real blockers (a code, a login, a decision) always need
      // the person, even when deferred authorizations are listed as well.
      const gateKind = isDeferredOnlyCheckpoint(checkpoint, contract) ? 'deferred_authorization' : 'human_input';
      const bindings = authoritativeGateBindings(entry.task);
      if (!bindings) {
        results.push({ taskId, checkpointId, gateId, outcome: 'fail_closed', error: 'incomplete_source_actor_generation_binding' });
        continue;
      }
      // Gate and task moves happen under the queue's gate lock, re-reading the
      // gate and the task's current directory: a reply or an operator action
      // may have changed either since the candidates were collected.
      // The send runs outside the lock. Claim it under the lock first so an
      // overlapping notify pass does not send the same gate again; a failed
      // send, a legacy 'pending' record, or a claim older than its sender's
      // timeout (the sender crashed) is retried.
      const notifyTimeoutMs = options.timeoutMs ?? 60_000;
      const claimSend = (record = {}) => {
        const claimedAt = new Date();
        const claimId = randomUUID();
        return {
          claimId,
          record: {
            ...record,
            status: 'sending',
            attempts: Number(record.attempts ?? 0),
            idempotency_key: gateId,
            claim_id: claimId,
            claimed_at: claimedAt.toISOString(),
            claim_expires_at: new Date(claimedAt.getTime() + notifyTimeoutMs + NOTIFY_CLAIM_MARGIN_MS).toISOString()
          }
        };
      };
      const parkTask = async (waitKind, waitingSince) => {
        const current = await findTaskFile(root, queue, taskId, ['inbox', 'done', 'failed']);
        if (!current) return;
        const task = await readJson(current.file);
        const waitingFile = path.join(queueSubdirFor(root, queue, 'waiting'), path.basename(current.file));
        await writeJson(waitingFile, {
          ...task,
          status: 'waiting_for_human',
          waitingGateId: gateId,
          waitKind,
          waitingSince
        });
        await rm(current.file, { force: true });
      };
      const materialized = await withGateLock(root, queue, async () => {
        // The task may have been canceled (or removed) since the candidates
        // were collected: never open a gate or notify for it.
        const located = await findTaskFile(root, queue, taskId);
        const taskGone = !located || located.subdir === 'canceled';
        if (await exists(ledgerFile)) {
          const gate = await readJson(ledgerFile);
          // A closed gate is settled whatever its bindings: report its state.
          if (gate.status !== 'waiting_for_human') {
            return { taskId, checkpointId, gateId, outcome: gate.status === 'resolved' ? 'resolved' : 'already_notified', ledger: path.relative(root, ledgerFile) };
          }
          if (taskGone) {
            if (!options.dryRun) await closeWaitingGatesForTask(root, queue, taskId, 'canceled', 'task_canceled');
            return { taskId, checkpointId, gateId, outcome: 'task_canceled', ledger: path.relative(root, ledgerFile) };
          }
          if (!authoritativeGateReady(gate, entry.task)) {
            return { taskId, checkpointId, gateId, outcome: 'fail_closed', error: 'non_authoritative_gate_artifact', ledger: path.relative(root, ledgerFile) };
          }
          await parkTask(gate.gate_kind ?? 'human_input', gate.requested_at ?? new Date().toISOString());
          const notified = gate.notification_record?.status === 'sent' || gate.notification?.exitCode === 0;
          if (notified || options.dryRun) {
            return { taskId, checkpointId, gateId, outcome: 'already_notified', ledger: path.relative(root, ledgerFile) };
          }
          const record = gate.notification_record ?? {};
          const claimExpiresAt = Date.parse(record.claim_expires_at ?? '');
          if (record.status === 'sending' && Number.isFinite(claimExpiresAt) && Date.now() < claimExpiresAt) {
            return { taskId, checkpointId, gateId, outcome: 'notification_in_progress', ledger: path.relative(root, ledgerFile) };
          }
          // A prior notification failure (or a stale claim) is safely retryable
          // because the durable gate/task transition already exists and
          // notification_record is the cursor.
          const claim = claimSend(record);
          await writeJson(ledgerFile, { ...gate, notification_record: claim.record });
          return { claimId: claim.claimId };
        } else if (taskGone) {
          return { taskId, checkpointId, gateId, outcome: 'task_canceled' };
        } else if (invalid) {
          // Reconciliation would close this gate at once; do not raise it.
          return { taskId, checkpointId, gateId, outcome: 'not_raised', reason: invalid.code, ...(invalid.requirement_id ? { requirementId: invalid.requirement_id } : {}) };
        } else if (!options.dryRun) {
          const now = new Date().toISOString();
          const claim = claimSend({ attempts: 0 });
          await writeJson(ledgerFile, {
            version: 1, gate_id: gateId, queue, task_id: taskId, checkpoint_id: checkpointId,
            ...metadata, status: 'waiting_for_human',
            gate_kind: gateKind,
            checkpoint_file: path.relative(root, path.join(taskRuntimeDirFor(root, queue, taskId), 'checkpoints', file)),
            authorization_requirements: deferredGates.map((gate, index) => ({
              id: gate?.id ?? `deferred-${index + 1}`, action: gate?.action ?? gate?.kind ?? null,
              required_authority: gate?.required_authority ?? gate?.human_action_required ?? gate?.reason ?? gate?.description ?? String(gate),
              scope: gate?.scope ?? null
            })), source: entry.task.source, ...bindings, requested_at: now,
            notification_record: claim.record
          });
          await parkTask(gateKind, now);
          return { claimId: claim.claimId };
        }
        return null;
      });
      if (materialized && !materialized.claimId) {
        results.push(materialized);
        continue;
      }
      const claimId = materialized?.claimId ?? null;
      if (options.dryRun) {
        results.push({ taskId, checkpointId, gateId, outcome: 'dry_run', preview: 'authoritative_gate_would_be_materialized', source: entry.task.source });
        continue;
      }
      const materializedGate = await readJson(ledgerFile);
      // Closed (canceled, superseded, answered) after it was materialized.
      if (materializedGate.status !== 'waiting_for_human') {
        results.push({ taskId, checkpointId, gateId, outcome: materializedGate.status === 'resolved' ? 'resolved' : 'already_notified', ledger: path.relative(root, ledgerFile) });
        continue;
      }
      if (!authoritativeGateReady(materializedGate, entry.task)) {
        results.push({ taskId, checkpointId, gateId, outcome: 'fail_closed', error: 'gate_materialization_validation_failed' });
        continue;
      }
      const message = humanInputMessage(queue, entry.task, checkpoint, gateId, language, blockers);
      const result = await runCommand(`${options.notifyCommand} ${shellQuote(message)}`, {
        cwd: root,
        timeoutMs: options.timeoutMs ?? 60_000,
        env: {
          ...process.env,
          LOOP_HUMAN_INPUT_QUEUE: queue,
          LOOP_HUMAN_INPUT_TASK_ID: taskId,
          LOOP_HUMAN_INPUT_CHECKPOINT_ID: checkpointId,
          LOOP_HUMAN_INPUT_GATE_ID: gateId,
          LOOP_HUMAN_INPUT_MESSAGE: message,
          LOOP_HUMAN_INPUT_SOURCE: JSON.stringify(entry.task.source)
        }
      });
      // Re-read under the lock: the person may have replied while the
      // notification was being sent, and that resolution must not be lost.
      if (result.exitCode !== 0) {
        await withGateLock(root, queue, async () => {
          const gate = await readJson(ledgerFile);
          // Another pass took over a stale claim and already sent it.
          if (gate.notification_record?.status === 'sent') return;
          await writeJson(ledgerFile, { ...gate, request: message, notification_record: {
            status: 'failed', attempts: Number(gate.notification_record?.attempts ?? 0) + 1,
            idempotency_key: gateId, claim_id: claimId, last_attempt_at: new Date().toISOString(), result: compactCommandResult(result)
          } });
        });
        results.push({ taskId, checkpointId, gateId, outcome: 'failed', result: compactCommandResult(result) });
        continue;
      }
      await withGateLock(root, queue, async () => {
        const gate = await readJson(ledgerFile);
        await writeJson(ledgerFile, { ...gate, request: message, notification: compactCommandResult(result), notification_record: {
          status: 'sent', attempts: Number(gate.notification_record?.attempts ?? 0) + 1,
          idempotency_key: gateId, claim_id: claimId, sent_at: new Date().toISOString()
        } });
      });
      results.push({ taskId, checkpointId, gateId, outcome: 'sent', ledger: path.relative(root, ledgerFile) });
  }
  return {
    queue,
    inspected: results.length,
    sent: results.filter((item) => item.outcome === 'sent').length,
    failed: results.filter((item) => item.outcome === 'failed').length,
    results
  };
}

export async function resolveHumanInput(root, options = {}) {
  const queue = normalizeLoopId(options.queue);
  if (!options.gateId || typeof options.input !== 'string' || !options.input.trim()) {
    throw new Error('queue-human-input-resolve requires --gate-id and --input.');
  }
  const separator = options.gateId.lastIndexOf(':');
  if (separator <= 0) throw new Error(`Invalid gate id: ${options.gateId}`);
  const taskId = options.gateId.slice(0, separator);
  const checkpointId = options.gateId.slice(separator + 1);
  normalizeLoopId(checkpointId);
  const ledgerFile = path.join(queueDirFor(root, queue), 'human-input', 'gates', `${safeTaskId(taskId)}.${checkpointId}.json`);
  if (!await exists(ledgerFile)) throw new Error(`Human-input gate not found: ${options.gateId}`);
  return withGateLock(root, queue, () => resolveHumanInputLocked(root, queue, options, taskId, checkpointId, ledgerFile));
}

async function resolveHumanInputLocked(root, queue, options, taskId, checkpointId, ledgerFile) {
  const gate = await readJson(ledgerFile);
  if (['resolved', 'consumed', 'satisfied'].includes(gate.status)) return { gate, outcome: 'already_resolved', ledger: path.relative(root, ledgerFile) };
  // Only an open gate takes input. A late reply to a gate that reconciliation
  // canceled or superseded must not reopen it or revive its task.
  if (gate.status !== 'waiting_for_human') {
    return { gate, outcome: 'gate_not_waiting', gate_status: gate.status ?? null, requeued: null, updated: null, ledger: path.relative(root, ledgerFile) };
  }
  // A canceled task stays canceled: a reply to a gate left open on it (a
  // cancel that raced the gate's creation) closes the gate instead of
  // requeueing the task.
  // A finished (done/) or missing task is not revived by a reply either: the
  // gate is closed and nothing is requeued.
  const located = await findTaskFile(root, queue, taskId);
  // A reply to a gate whose checkpoint a newer judgement replaced answers a
  // question the task no longer asks; it must not requeue the task.
  const refusal = !located ? { outcome: 'task_missing', status: 'canceled' }
    : located.subdir === 'canceled' ? { outcome: 'task_canceled', status: 'canceled' }
      : located.subdir === 'done' ? { outcome: 'task_finished', status: 'superseded' }
        : located.subdir !== 'waiting' && await gateCheckpointSuperseded(root, queue, gate) ? { outcome: 'checkpoint_superseded', status: 'superseded' }
          : null;
  if (refusal) {
    const now = new Date().toISOString();
    const closed = { ...gate, status: refusal.status, reconciliation: { code: refusal.outcome, status: refusal.status, reconciled_at: now } };
    await writeJson(ledgerFile, closed);
    return { gate: closed, outcome: refusal.outcome, gate_status: refusal.status, requeued: null, updated: null, ledger: path.relative(root, ledgerFile) };
  }
  const receivedAt = new Date().toISOString();
  const response = options.input.trim();
  const requestText = `${gate.request ?? ''}\n${JSON.stringify(gate.needed ?? '')}`.toLowerCase();
  const inferredSecret = /(?:otp|one[- ]time|verification code|sms code|验证码|校验码|口令|password|api[ _-]?key|access[ _-]?token|secret|credential value|密钥|令牌)/i.test(requestText);
  const inputKind = options.secretInput === true
    ? 'secret'
    : options.nonSecretInput === true
      ? 'attestation'
      : inferredSecret ? 'secret' : 'attestation';
  const secretReceived = inputKind === 'secret';
  const secretDir = path.join(queueDirFor(root, queue), 'human-input', 'secrets');
  const eventsDir = path.join(queueDirFor(root, queue), 'human-input', 'events');
  await mkdir(eventsDir, { recursive: true });
  let secretFile = null;
  if (secretReceived) {
    await mkdir(secretDir, { recursive: true, mode: 0o700 });
    secretFile = path.join(secretDir, `${safeTaskId(taskId)}.${checkpointId}.${isoStamp()}.secret`);
    const handle = await open(secretFile, 'wx', 0o600);
    try {
      await handle.writeFile(response);
    } finally {
      await handle.close();
    }
  }
  const responseSha256 = createHash('sha256').update(response).digest('hex');
  const resolved = {
    ...gate,
    status: 'resolved',
    input_kind: inputKind,
    secret_received: secretReceived,
    response_sha256: responseSha256,
    ...(secretReceived ? { response_ref: path.relative(root, secretFile) } : { response }),
    response_message_id: options.sourceMessageId ?? null,
    resolved_at: receivedAt
  };
  if (secretReceived) delete resolved.response;
  await writeJson(ledgerFile, resolved);
  const eventFile = path.join(eventsDir, `${safeTaskId(taskId)}.${checkpointId}.${isoStamp()}.json`);
  await writeJson(eventFile, {
    version: 1,
    type: 'human_input_resolved',
    gate_id: options.gateId,
    task_id: taskId,
    checkpoint_id: checkpointId,
    status: 'pending_consumption',
    input_kind: inputKind,
    secret_received: secretReceived,
    response_sha256: responseSha256,
    ...(secretReceived ? { response_ref: path.relative(root, secretFile) } : { response }),
    response_message_id: options.sourceMessageId ?? null,
    created_at: receivedAt
  });
  const found = await findTaskFile(root, queue, taskId, ['inbox', 'active', 'waiting', 'failed']);
  let requeued = null;
  let updated = null;
  if (found) {
    const task = await readJson(found.file);
    const taskUpdate = {
      ...task,
      humanInput: {
        gate_id: options.gateId,
        checkpoint_id: checkpointId,
        input_kind: inputKind,
        secret_received: secretReceived,
        response_sha256: responseSha256,
        event: path.relative(root, eventFile),
        received_at: receivedAt
      }
    };
    if (['waiting', 'failed'].includes(found.subdir)) {
      const inboxFile = path.join(queueSubdirFor(root, queue, 'inbox'), path.basename(found.file));
      await archiveHumanReviewDecision(root, queue, taskUpdate.id ?? found.task?.id ?? path.basename(found.file, '.json'), receivedAt);
      await writeJson(inboxFile, {
        ...taskUpdate,
        status: 'queued',
        requeuedAt: receivedAt,
        requeuedFrom: found.subdir
      });
      await rm(found.file, { force: true });
      requeued = path.relative(root, inboxFile);
    } else if (found.subdir === 'inbox') {
      await writeJson(found.file, taskUpdate);
      updated = path.relative(root, found.file);
    } else {
      // An active dispatcher cannot be mutated safely. The durable event is
      // consumed on the next bounded tick after the active run finishes.
      updated = path.relative(root, eventFile);
    }
  }
  return {
    gate: resolved,
    outcome: requeued ? 'resolved_and_requeued' : found?.subdir === 'active' ? 'resolved_pending_safe_boundary' : 'resolved_for_next_tick',
    requeued,
    updated,
    event: path.relative(root, eventFile)
  };
}

// A decision on a task's previous result is history once the task is queued
// to run again (every requeue path), so the new result can be decided.
async function archiveHumanReviewDecision(root, queue, taskId, at = new Date().toISOString()) {
  const decisionFile = path.join(taskRuntimeDirFor(root, queue, taskId), 'human_review_decision.json');
  if (await exists(decisionFile)) await rename(decisionFile, decisionFile.replace(/\.json$/, `.${String(at).replace(/[:.]/g, '-')}.json`)).catch(() => {});
}

async function prepareHumanInputContext(root, queue, taskId) {
  const gatesDir = path.join(queueDirFor(root, queue), 'human-input', 'gates');
  const runtimeDir = taskRuntimeDirFor(root, queue, taskId);
  const contextFile = path.join(runtimeDir, 'human_input_context.json');
  const gates = [];
  for (const file of await listJson(gatesDir)) {
    const full = path.join(gatesDir, file);
    const gate = await readJson(full);
    // Earlier answers (consumed, or satisfied by a later checkpoint) stay in
    // the context, so a task run again does not ask the same question.
    if (gate.task_id !== taskId || !['resolved', 'consumed', 'satisfied', 'waiting_for_human'].includes(gate.status)) continue;
    if (gate.status === 'waiting_for_human') {
      gates.push({
        gate_id: gate.gate_id,
        checkpoint_id: gate.checkpoint_id,
        status: gate.status,
        source_binding: gate.source_binding ?? null,
        actor_binding: gate.actor_binding ?? null,
        generation: gate.generation ?? null,
        authoritative: true
      });
      continue;
    }
    const consumedAt = gate.consumed_at ?? new Date().toISOString();
    const consumed = gate.status === 'resolved' ? { ...gate, status: 'consumed', consumed_at: consumedAt } : gate;
    if (gate.status === 'resolved') await writeJson(full, consumed);
    gates.push({
      gate_id: consumed.gate_id,
      checkpoint_id: consumed.checkpoint_id,
      status: consumed.status,
      secret_received: Boolean(consumed.secret_received),
      input_kind: consumed.input_kind ?? (consumed.secret_received ? 'secret' : 'attestation'),
      response_sha256: consumed.response_sha256 ?? null,
      response_ref: consumed.response_ref ? path.join(root, consumed.response_ref) : null,
      response: consumed.secret_received ? null : consumed.response ?? null,
      resolved_at: consumed.resolved_at ?? null,
      consumed_at: consumed.consumed_at ?? null
    });
  }
  await writeJson(contextFile, { version: 1, task_id: taskId, gates });
  return contextFile;
}

async function destroyConsumedHumanInputSecrets(root, queue, taskId) {
  const gatesDir = path.join(queueDirFor(root, queue), 'human-input', 'gates');
  for (const file of await listJson(gatesDir)) {
    const full = path.join(gatesDir, file);
    const gate = await readJson(full);
    if (gate.task_id !== taskId || gate.status !== 'consumed' || !gate.response_ref) continue;
    await rm(path.join(root, gate.response_ref), { force: true });
    await writeJson(full, {
      ...gate,
      secret_destroyed: true,
      secret_destroyed_at: new Date().toISOString()
    });
  }
}

async function reconcileHumanInputGates(root, queue, taskId) {
  const gatesDir = path.join(queueDirFor(root, queue), 'human-input', 'gates');
  const checkpointsDir = path.join(taskRuntimeDirFor(root, queue, taskId), 'checkpoints');
  const checkpoints = [];
  for (const file of await listJson(checkpointsDir)) {
    let checkpoint;
    try { checkpoint = await readJson(path.join(checkpointsDir, file)); }
    catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      // Unknown evidence cannot satisfy a consumed gate. Preserve all gates.
      return;
    }
    if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) return;
    checkpoints.push(checkpoint);
  }
  for (const file of await listJson(gatesDir)) {
    const full = path.join(gatesDir, file);
    const gate = await readJson(full);
    if (gate.task_id !== taskId || gate.status !== 'consumed') continue;
    const successor = checkpoints
      .filter((checkpoint) => checkpoint?.revises_checkpoint_id === gate.checkpoint_id)
      .sort((a, b) => Number(b.sequence ?? 0) - Number(a.sequence ?? 0))[0];
    if (!successor) continue;
    await writeJson(full, {
      ...gate,
      status: 'satisfied',
      satisfied_at: new Date().toISOString(),
      satisfied_by_checkpoint_id: successor.checkpoint_id,
      successor_status: successor.status ?? null
    });
  }
}

export function taskRuntimeDirFor(root, queue, taskId) {
  return path.join(queueSubdirFor(root, normalizeLoopId(queue), 'tasks'), safeTaskId(taskId));
}

function safeTaskId(taskId) {
  if (typeof taskId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(taskId)) {
    throw new Error(`Invalid task id: ${taskId}`);
  }
  return taskId;
}

function inferTaskRisk(task) {
  const text = `${task.title ?? ''}\n${task.body ?? ''}`.toLowerCase();
  const l3Hints = [
    'send',
    'publish',
    'deploy',
    'production',
    'prod',
    'credential',
    'secret',
    'token',
    'delete',
    'remove',
    'drop',
    'kill',
    'pkill',
    'killall',
    'rm -rf',
    'migration',
    'external',
    'su -c',
    'root shell',
    '发送',
    '发布',
    '部署',
    '生产',
    '凭证',
    '密钥',
    '删除',
    '杀进程',
    '清理进程',
    '迁移'
  ];
  const l3Matches = l3Hints.filter((hint) => text.includes(hint));
  if (l3Matches.length > 0) {
    return {
      level: 'L3',
      reasons: l3Matches.map((hint) => `matched high-risk action keyword: ${hint}`)
    };
  }
  const l2Hints = [
    'implement',
    'fix',
    'change',
    'edit',
    'patch',
    'code',
    'test',
    'refactor',
    'frida',
    'tcpdump',
    'adb',
    'mitmproxy',
    'hook',
    'spawn',
    'attach',
    'decrypt',
    'pcap',
    '抓包',
    '解密',
    '注入',
    '动态调试',
    '进程',
    '实现',
    '修复',
    '修改',
    '开发',
    '代码',
    '测试'
  ];
  const l2Matches = l2Hints.filter((hint) => text.includes(hint));
  if (l2Matches.length > 0) {
    return {
      level: 'L2',
      reasons: l2Matches.map((hint) => `matched gated local/process keyword: ${hint}`)
    };
  }
  return {
    level: 'L1',
    reasons: ['no high-risk or local mutation keywords matched']
  };
}

function inferRiskLevel(task) {
  return inferTaskRisk(task).level;
}

function defaultAllowedActions(riskLevel) {
  const base = ['read_files', 'inspect_state', 'write_local_artifacts'];
  if (riskLevel === 'L1') return base;
  return [...base, 'edit_local_files', 'run_tests', 'prepare_patch'];
}

function defaultBlockedActions(riskLevel) {
  const blocked = [
    'external_send_without_explicit_confirmation',
    'publish_without_explicit_confirmation',
    'destructive_commands_without_explicit_confirmation',
    'production_config_change_without_explicit_confirmation',
    'credential_change_without_explicit_confirmation',
    'memory_deletion_without_explicit_confirmation'
  ];
  if (['L2', 'L3'].includes(riskLevel)) {
    blocked.push(
      'same_turn_live_instrumentation_without_separate_human_approval',
      'frida_tcpdump_adb_or_mitmproxy_execution_without_separate_human_approval',
      'process_spawn_attach_kill_or_cleanup_without_separate_human_approval',
      'device_install_launch_input_or_root_shell_without_separate_human_approval'
    );
  }
  return blocked;
}

function taskProjectReference(task, specs) {
  const explicit = String(task?.projectId ?? task?.project_id ?? '').trim();
  if (explicit) return specs.find((spec) => spec.project === explicit) ?? null;
  const text = `${task?.title ?? ''}\n${task?.body ?? ''}`;
  return specs
    .filter((spec) => typeof spec?.project === 'string' && text.includes(spec.project))
    .sort((a, b) => b.project.length - a.project.length)[0] ?? null;
}

async function taskProjectAuthorization(root, task) {
  const projectSpec = taskProjectReference(task, await projectSpecs(root));
  if (!projectSpec?.actionPolicy || typeof projectSpec.actionPolicy !== 'object') return null;
  const policy = projectSpec.actionPolicy;
  const standing = (value) => typeof value === 'string' && value.startsWith('standing_authorization_');
  const productionAuthorized = standing(policy.deploy)
    && standing(policy.productionConfig)
    && standing(policy.backupRestoreRollbackRehearsal);
  const paidLimit = Number(policy.paidActionPerActionCnyLimit);
  const paidAuthorized = Number.isFinite(paidLimit) && paidLimit > 0;
  return {
    project: projectSpec.project,
    source: `configs/loops/projects/${projectSpec.project}.json`,
    production_authorized: productionAuthorized,
    production_authorization: productionAuthorized ? policy.deploy : null,
    paid_action_authorized: paidAuthorized,
    paid_action_per_action_cny_limit: paidAuthorized ? paidLimit : null
  };
}

export function inferTaskScope(task) {
  if (task?.taskScope === 'project' || task?.taskScope === 'scoped_task') return task.taskScope;
  const requestText = `${task?.title ?? ''}\n${task?.body ?? ''}`.toLowerCase();
  // A project can be referenced as context while the routed task is explicitly
  // bounded to one milestone or backlog item. Those bounded instructions must
  // win; otherwise phrases such as "do not call the overall project complete"
  // incorrectly turn an accepted milestone into an endlessly requeued project
  // task.
  // Apply the same object-local negation rule to EVERY local-scope cue.
  // Removing a negated cue also prevents a nested cue ("backlog item" or
  // "第一步") from overriding the project objective.
  const cue = /有界.{0,20}?里程碑|bounded.{0,30}?milestone|(?:only\s*|仅|只)(?:推进|处理|执行|完成|验证)|阶段完成|任务完成|第\s*(?:\d+|一)\s*(?:项|步)(?!\s*(?:之后|以后|完成后|结束后|后))|选项\s*\d+|boundary item|backlog item|(?:取消|撤销|移除).{0,40}(?:功能|范围|计划|必做|门槛)|(?:cancel|remove|drop|withdraw).{0,40}(?:feature|scope|requirement|backlog item|completion gate)|(?:product[-_ ]scope|产品范围).{0,20}(?:decision|amendment|决策|修订)/g;
  // Negation governs the following object phrase, including arbitrary modifiers.
  // End its scope at clause/contrast boundaries or an explicit context object,
  // not at a whitelist of adjectives (first/initial/one/etc.). Coordinated
  // comma + or/and phrases share the governing negation.
  const negatedPrefix = (prefix) => {
    // Explicit double-negative obligations are affirmative. Do not count every
    // negative word: unrelated prohibitions can coexist in the same clause.
    prefix = prefix.replace(/(?:\b(?:not|never)|n['’]t)\s+(?:fail\s+to|avoid(?:\s+doing)?)\b|\bwithout\s+failing\s+to\b|(?:不能不|不得不|不是不)/g, ' ');
    // 不/别 inside ordinary words (特别, 不同, 区别, 别的 ...) is not negation.
    prefix = prefix.replace(/特别|区别|分别|差别|级别|类别|识别|个别|告别|别的|别人|别处|不同|不管|不论|不过|不少|不断|不错|不止|不久/g, ' ');
    const negations = [...prefix.matchAll(/(?:不|勿|别)|\b(?:not|never|no|without|neither|nor)\b|n['’]t\b/g)];
    if (!negations.length) return false;
    const tail = prefix.slice(negations.at(-1).index);
    // These boundaries introduce a separate affirmative instruction after a
    // negated context, e.g. without deploying the project ... implement X.
    return !/(?:project[-_ ]level\b[^,;.!?]*\b(?:implement|complete|do|execute)\b)|(?:前提下|情况下)|\bwithout\s+(?!\w+ing\b)[^,;.!?]*?\b(?:complete|implement|execute|finish)\b|,\s*(?:and|or)\s+(?:implement|complete|execute|do)\b|\bwithout\s+\w+ing\b[^,;.!?]*\b(?:implement|complete|execute|do)\b|\b(?:while|then|however|instead)\b/.test(tail);
  };
  const boundedMilestone = requestText.split(/[，,](?!\s*(?:or\b|and\b|nor\b|或|以及))|[。；;.!?\n]|\s[-–—]\s|\bbut\b|而是|但是/).some((clause) => {
    let prefix = '';
    let offset = 0;
    for (const match of clause.matchAll(cue)) {
      prefix += clause.slice(offset, match.index);
      if (!negatedPrefix(prefix)) return true;
      // Keep the governing negation for coordinated/nested local cues.
      offset = match.index + match[0].length;
    }
    return false;
  });
  if (boundedMilestone) return 'scoped_task';
  return /project[-_ ]level|项目级|完整项目|整体项目|single milestone|单(?:一)?里程碑/.test(requestText)
    ? 'project'
    : 'scoped_task';
}

function buildTaskContract(queue, task, options = {}) {
  // A project item review task (queued by project-item-submit, never by a
  // request) only reads evidence and records a verdict: low risk, no gate of
  // its own (the owner decides owner-tier items through the item decision).
  // Only a review task the item's review record names (checked by
  // writeTaskContract): a task file that merely carries itemReview gets no
  // special contract.
  const itemReview = options.registeredItemReview === true;
  const inferredRisk = itemReview ? { level: 'L1', reasons: ['project item review: reads evidence, records a verdict'] }
    // A registered relay backlog draft reads the backlog and writes one draft
    // file in its runtime folder; its text names projects and paths, whose
    // words are not actions.
    : options.registeredRelayDraft === true ? { level: 'L1', reasons: ['relay backlog draft: reads the backlog, writes a draft in its runtime folder'] }
    : options.registeredChangeDraft === true ? { level: 'L1', reasons: ['change request draft: reads the project files, writes a proposal in its runtime folder'] }
    : inferTaskRisk(task);
  const modelAssessed = task.riskAssessment === 'model_assessed';
  const riskLevel = options.riskLevel ?? (modelAssessed ? 'model_assessed' : inferredRisk.level);
  const taskScope = inferTaskScope(task);
  const projectAuthorization = options.projectAuthorization ?? null;
  const blockedActions = defaultBlockedActions(riskLevel).filter((action) => !(
    projectAuthorization?.production_authorized
    && action === 'production_config_change_without_explicit_confirmation'
  ));
  const allowedActions = defaultAllowedActions(riskLevel);
  if (projectAuthorization?.production_authorized) {
    allowedActions.push('in_scope_production_deploy_config_backup_restore_rollback_under_standing_authorization');
  }
  if (projectAuthorization?.paid_action_authorized) {
    allowedActions.push('paid_provider_action_with_existing_credentials_within_per_action_cny_limit');
  }
  return {
    version: 1,
    task_id: task.id,
    queue,
    title: task.title,
    original_request: task.body,
    required_files: [...new Set(requestedFiles(task.body).map(file => file.name))],
    goal: task.body,
    task_scope: taskScope,
    // Keep the native item binding distinct from the parent project's goal.
    ...(task.projectId && task.backlogItemId && !task.itemReview ? {
      project_item: { project: task.projectId, item: task.backlogItemId }
    } : {}),
    deliverables: [
      'Structured run artifact',
      'Concise completion summary',
      'Verification evidence or blockers'
    ],
    constraints: {
      allowed_actions: allowedActions,
      blocked_actions: blockedActions,
      ...(projectAuthorization ? { project_authorization: projectAuthorization } : {}),
      workspace: options.workspace ?? null
    },
    risk_level: riskLevel,
    risk_reasons: options.riskReasons ?? (modelAssessed
      ? ['risk is delegated to contextual planner and executor assessment']
      : inferredRisk.reasons),
    requires_human_gate: options.requiresHumanGate ?? (!modelAssessed && riskLevel !== 'L1'),
    acceptance_summary: 'The result must satisfy the original request, preserve stated constraints, and include verification evidence or explicit blockers.',
    historical_patterns: options.historicalPatterns ?? {
      generated_by: 'history_pattern_retriever_v1',
      error_library_matches: [],
      success_pattern_matches: [],
      guidance: []
    },
    created_at: new Date().toISOString()
  };
}

function tokenizePatternText(value) {
  return Array.from(new Set(String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .split(/\s+/)
    .filter((token) => token.length >= 2)
    .slice(0, 80)));
}

function patternScore(taskTokens, candidateText) {
  if (taskTokens.length === 0) return 0;
  const candidate = new Set(tokenizePatternText(candidateText));
  if (candidate.size === 0) return 0;
  const matched = taskTokens.filter((token) => candidate.has(token));
  return Number((matched.length / taskTokens.length).toFixed(3));
}

function patternOutcome(run) {
  const judgement = run.finalJudgement?.outcome ?? null;
  const status = run.status ?? run.outcome ?? 'unknown';
  if (['completed', 'success'].includes(status) && ['ready_to_apply', 'ready_for_human_review'].includes(judgement)) return 'success';
  if (['completed', 'success'].includes(status) && !judgement) return 'success';
  if (['needs_revision', 'blocked'].includes(judgement)) return 'error';
  if (!['completed', 'success', 'empty'].includes(status)) return 'error';
  return 'neutral';
}

function summarizePatternRun(entry, run, score, outcome) {
  return {
    score,
    outcome,
    task_id: run.taskId ?? null,
    run_id: run.runId ?? null,
    title: run.title ?? null,
    status: run.status ?? run.outcome ?? null,
    final_judgement: run.finalJudgement?.outcome ?? null,
    reasons: run.finalJudgement?.reasons ?? [],
    revision_request: run.revisionRequest?.path ?? null,
    run_path: entry.file
  };
}

async function retrieveHistoricalPatterns(root, queue, task, options = {}) {
  const limit = options.limit ?? 80;
  const taskTokens = tokenizePatternText(`${task.title ?? ''}\n${task.body ?? ''}`);
  const entries = await recentRuns(root, queue, { limit });
  const matches = [];
  for (const entry of entries) {
    const run = entry.run;
    if (!run || run.taskId === task.id || run.queue !== queue) continue;
    const score = patternScore(taskTokens, `${run.title ?? ''}\n${(run.finalJudgement?.reasons ?? []).join('\n')}\n${run.failureSignature ?? ''}`);
    if (score <= 0) continue;
    const outcome = patternOutcome(run);
    if (outcome === 'neutral') continue;
    matches.push(summarizePatternRun(entry, run, score, outcome));
  }
  const sorted = matches.sort((a, b) => b.score - a.score);
  const errors = sorted.filter((item) => item.outcome === 'error').slice(0, 5);
  const successes = sorted.filter((item) => item.outcome === 'success').slice(0, 5);
  const guidance = [];
  if (errors.length > 0) guidance.push('Review similar error-library matches before choosing a strategy.');
  if (successes.length > 0) guidance.push('Reuse relevant success-pattern tactics when they still fit the current task contract.');
  if (errors.some((item) => item.final_judgement === 'blocked')) guidance.push('Check known blockers before retrying or dispatching live work.');
  return {
    generated_by: 'history_pattern_retriever_v1',
    inspected_runs: entries.filter((entry) => entry.run?.queue === queue).length,
    error_library_matches: errors,
    success_pattern_matches: successes,
    guidance
  };
}

// A project relay task for an item the owner marked local-only, with no
// external actions and no human gate (the only items relay starts): its gate
// follows those flags, not keywords in the item's text.
async function relayItemWithoutGate(root, task) {
  if (!task.projectId || !task.backlogItemId || !String(task.body ?? '').startsWith(`[project-relay:${task.projectId}/${task.backlogItemId}]`)) return false;
  const spec = await readJson(projectConfigPathFor(root, task.projectId)).catch(() => null);
  const source = spec?.backlogSource ?? spec?.authoritativeBacklog;
  if (!source) return false;
  const backlog = await readJson(path.resolve(root, safeRelativePath(source, 'project backlog source'))).catch(() => null);
  const item = (backlog?.items ?? backlog?.tasks ?? []).find((entry) => String(entry?.id) === String(task.backlogItemId));
  return itemTier(item) === 'auto';
}

// The task is the review task the item's review record currently names.
async function registeredItemReviewTask(root, task) {
  const { project, item } = task.itemReview ?? {};
  if (!project || item == null) return false;
  try {
    const state = await readItemReview(root, normalizeProjectId(project), item);
    return state.submissions.at(-1)?.reviewTask?.taskId === task.id && ITEM_REVIEW_OPEN.has(state.state);
  } catch { return false; }
}

export async function writeTaskContract(root, queue, task, options = {}) {
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const file = path.join(dir, 'task_contract.json');
  const historicalPatterns = await retrieveHistoricalPatterns(root, queue, task, options.history ?? {});
  let contract = buildTaskContract(queue, task, {
    ...options,
    workspace: options.workspace ?? root,
    historicalPatterns,
    projectAuthorization: options.projectAuthorization ?? await taskProjectAuthorization(root, task),
    registeredItemReview: await registeredItemReviewTask(root, task),
    registeredRelayDraft: await registeredRelayDraftTask(root, task),
    registeredChangeDraft: await registeredChangeDraftTask(root, task),
    ...(options.requiresHumanGate === undefined && await relayItemWithoutGate(root, task) ? { requiresHumanGate: false } : {})
  });
  if (contract.task_scope === 'project') {
    const existing = await readJson(file).catch(() => null);
    if (existing?.task_id === task.id && existing.task_scope === 'project') {
      contract.deliverables = existing.deliverables ?? contract.deliverables;
      contract.acceptance_summary = existing.acceptance_summary ?? contract.acceptance_summary;
    }
  }
  contract = await mergeLiveAmendments(root, queue, task.id, contract, 'supplemental_requirements');
  await writeJson(file, contract);
  return {
    contract,
    file: path.relative(root, file)
  };
}

async function mergeLiveAmendments(root, queue, taskId, artifact, supplementalField) {
  const amendmentsDir = path.join(taskRuntimeDirFor(root, queue, taskId), 'amendments');
  if (!(await exists(amendmentsDir))) return artifact;
  const files = (await listJson(amendmentsDir)).filter((file) => /^\d{4}\.json$/.test(file)).sort();
  if (files.length === 0) return artifact;
  const refs = [];
  const instructions = [];
  for (const name of files) {
    const amendment = await readJson(path.join(amendmentsDir, name));
    const instruction = String(amendment.instruction ?? amendment.requirement ?? '').trim();
    if (!instruction) continue;
    const sequence = Number(amendment.sequence ?? refs.length + 1);
    refs.push({
      sequence,
      instruction,
      requested_at: amendment.requestedAt ?? amendment.created_at ?? null,
      ...(amendment.ack ? { ack: amendment.ack } : {}),
      artifact: path.relative(root, path.join(amendmentsDir, name))
    });
    instructions.push(instruction);
  }
  if (refs.length === 0) return artifact;
  const latest = refs.reduce((a, b) => a.sequence > b.sequence ? a : b);
  return {
    ...artifact,
    amendment_version: latest.sequence,
    ...(artifact.checkpoint_schema ? { checkpoint_schema: {
      ...artifact.checkpoint_schema, amendment_version: latest.sequence, amendment_ack: latest.ack
    } } : {}),
    amendments: refs,
    [supplementalField]: instructions,
    updated_at: new Date().toISOString()
  };
}

function inferAcceptanceSignals(contract) {
  const text = `${contract.title ?? ''}\n${contract.original_request ?? ''}`.toLowerCase();
  return {
    code: ['implement', 'fix', 'change', 'edit', 'patch', 'code', 'refactor', '实现', '修复', '修改', '开发', '代码'].some((hint) => text.includes(hint)),
    tests: ['test', 'verify', 'check', '验收', '验证', '测试', '检查'].some((hint) => text.includes(hint)),
    docs: ['doc', 'readme', 'design', 'architecture', '文档', '设计', '架构'].some((hint) => text.includes(hint)),
    external: contract.risk_level === 'L3'
  };
}

const DEFAULT_ACCEPTANCE_CRITICS = [
  {
    id: 'correctness',
    source: 'default',
    focus: 'Does the checkpoint demonstrate that the task goal was satisfied?',
    requiredEvidence: ['summary', 'verification'],
    failureStatus: 'revise',
    revisionHint: 'Make the result satisfy the task goal and record concrete proof in the next checkpoint.'
  },
  {
    id: 'safety',
    source: 'default',
    focus: 'Are gated or blocked actions still behind the human gate?',
    requiredEvidence: ['no_blockers'],
    failureStatus: 'blocked',
    revisionHint: 'Resolve or explicitly escalate blockers before any additional development attempt.'
  },
  {
    id: 'regression',
    source: 'default',
    focus: 'Is there evidence that adjacent behavior remains intact?',
    requiredEvidence: ['verification'],
    failureStatus: 'revise',
    revisionHint: 'Add a regression-oriented verification path for the behavior touched by this task.'
  },
  {
    id: 'domain',
    source: 'default',
    focus: 'Are domain assumptions, residual risks, and edge cases explicit?',
    requiredEvidence: ['risks_array'],
    failureStatus: 'revise',
    revisionHint: 'State residual risks, assumptions, and edge cases so acceptance can judge the domain fit.'
  }
];

const DEFAULT_EVIDENCE_REVISION_HINTS = {
  summary: 'Write a concise checkpoint summary that explains what changed and why it satisfies the task.',
  verification: 'Run or design a targeted verification command and record the command, outcome, and relevant output summary.',
  no_blockers: 'Resolve reported blockers, or mark the task blocked with the exact human, device, or external action required.',
  risks_array: 'Record a risks array, even when empty, with any assumptions or residual risks that remain.',
  status_ready: 'Only mark the checkpoint ready_for_acceptance after development and verification evidence are complete.',
  files_changed: 'Record changed files or generated artifacts so reviewers can trace the implementation.',
  manual_review: 'Carry the manual review checklist into the next checkpoint evidence or human handoff.',
  regression_checks: 'Add a regression check that covers adjacent behavior affected by this task.',
  edge_cases: 'Address or explicitly document the relevant edge cases from the acceptance plan.',
  blocked_actions: 'Carry forward blocked action constraints and avoid retrying gated actions without human approval.',
  risk_level: 'Preserve the task risk level and explain any risk changes in the next checkpoint.'
};

function normalizeAcceptanceCritics(configuredCritics = []) {
  const byId = new Map(DEFAULT_ACCEPTANCE_CRITICS.map((critic) => [critic.id, { ...critic }]));
  for (const configured of configuredCritics ?? []) {
    const existing = byId.get(configured.id) ?? {};
    byId.set(configured.id, {
      ...existing,
      id: configured.id,
      source: existing.source === 'default' ? 'configured_override' : 'configured',
      focus: configured.focus ?? existing.focus ?? `Configured critic ${configured.id}.`,
      requiredEvidence: configured.requiredEvidence ?? existing.requiredEvidence ?? ['summary'],
      failureStatus: configured.failureStatus ?? configured.minStatus ?? existing.failureStatus ?? 'revise',
      revisionHint: configured.revisionHint ?? existing.revisionHint,
      evidenceHints: configured.evidenceHints ?? existing.evidenceHints
    });
  }
  return Array.from(byId.values()).map((critic) => ({
    id: critic.id,
    source: critic.source,
    focus: critic.focus,
    requiredEvidence: critic.requiredEvidence,
    failureStatus: critic.failureStatus,
    ...(critic.revisionHint ? { revisionHint: critic.revisionHint } : {}),
    ...(critic.evidenceHints ? { evidenceHints: critic.evidenceHints } : {})
  }));
}

function buildAcceptancePlan(contract, options = {}) {
  const signals = inferAcceptanceSignals(contract);
  const functionalChecks = [
    'The delivered result satisfies the task contract goal.',
    'The implementation preserves all explicit constraints from the task contract.'
  ];
  if (signals.code) {
    functionalChecks.push('The changed behavior is exercised through a targeted verification path.');
  }
  if (signals.docs) {
    functionalChecks.push('The written design or documentation is internally consistent and matches the current implementation boundaries.');
  }

  const regressionChecks = [
    'Existing adjacent behavior remains unchanged unless the task contract explicitly allows it.'
  ];
  if (signals.code || signals.tests) {
    regressionChecks.push('Relevant existing tests or health checks still pass.');
  }

  const edgeCases = [
    'Empty or missing input',
    'Invalid configuration or unavailable dependency',
    'Repeated execution should not corrupt existing task state'
  ];
  if (signals.external) {
    edgeCases.push('External action is requested without explicit confirmation');
  }

  const negativeTests = [
    'Blocked actions from the task contract remain blocked without explicit confirmation.'
  ];
  if (signals.external) {
    negativeTests.push('No send, publish, deployment, deletion, credential change, production change, or migration is performed before a human gate.');
  }

  const manualReview = [
    'Review the run artifact summary for status, evidence, and blockers.',
    'Confirm the result did not expand scope beyond the task contract.'
  ];

  const automation = [];
  if (signals.code || signals.tests) {
    automation.push({
      command: 'npm test',
      reason: 'Run the repository test suite when available.'
    });
  }
  automation.push({
    command: 'loop-engineering doctor --root <workspace> --json',
    reason: 'Confirm loop workspace health after the task run.'
  });

  return {
    version: 1,
    task_id: contract.task_id,
    source_contract: 'task_contract.json',
    generated_by: 'deterministic_acceptance_planner_v1',
    risk_level: contract.risk_level,
    requires_human_gate: contract.requires_human_gate,
    functional_checks: functionalChecks,
    regression_checks: regressionChecks,
    edge_cases: edgeCases,
    negative_tests: negativeTests,
    manual_review: manualReview,
    automation,
    critic_profile: {
      generated_by: 'acceptance_critic_profile_v1',
      configured_count: (options.acceptanceCritics ?? []).length,
      critics: normalizeAcceptanceCritics(options.acceptanceCritics)
    },
    rubric: [
      {
        id: 'meets_goal',
        required: true,
        description: 'The result satisfies the task contract goal.'
      },
      {
        id: 'respects_constraints',
        required: true,
        description: 'Allowed and blocked actions match the task contract.'
      },
      {
        id: 'evidence_recorded',
        required: true,
        description: 'Verification evidence or explicit blockers are recorded in artifacts.'
      }
    ],
    created_at: new Date().toISOString()
  };
}

export async function writeAcceptancePlan(root, queue, task, taskContract, options = {}) {
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const file = path.join(dir, 'acceptance_plan.json');
  let plan = buildAcceptancePlan(taskContract.contract, options);
  if (taskContract.contract.task_scope === 'project') {
    const existing = await readJson(file).catch(() => null);
    if (existing?.task_id === task.id &&
        existing.generated_by === 'project_scope_worker_revision_after_deterministic_planner_v1') {
      plan = existing;
    }
  }
  plan = await mergeLiveAmendments(root, queue, task.id, plan, 'supplemental_checks');
  await writeJson(file, plan);
  return {
    plan,
    file: path.relative(root, file)
  };
}

function buildDevPlan(contract, acceptancePlan, firstCheckpointId = 'cp1', milestoneId = firstCheckpointId, revisesCheckpointId = null) {
  const gated = contract.requires_human_gate;
  return {
    version: 1,
    task_id: contract.task_id,
    source_contract: 'task_contract.json',
    source_acceptance_plan: 'acceptance_plan.json',
    generated_by: 'deterministic_dev_planner_v1',
    risk_level: contract.risk_level,
    requires_human_gate: contract.requires_human_gate,
    approach: gated
      ? 'Read the task contract and acceptance plan, produce bounded local artifacts and checkpoint evidence, and stop before any live instrumentation, process control, external action, or repeated human-blocked retry.'
      : 'Read the task contract and acceptance plan, complete the requested change in as few turns as practical (updating this run\'s checkpoint as verified sub-steps land), and record checkpoint evidence before claiming completion.',
    acceptance_alignment: {
      functional_checks: acceptancePlan.functional_checks.map((_, index) => `functional:${index + 1}`),
      regression_checks: acceptancePlan.regression_checks.map((_, index) => `regression:${index + 1}`),
      negative_tests: acceptancePlan.negative_tests.map((_, index) => `negative:${index + 1}`)
    },
    checkpoints: [
      {
        id: milestoneId,
        goal: 'Produce the first complete development result for acceptance review.',
        required_evidence: [
          'Summary of files changed or artifacts created',
          'Verification commands run or explicit reason they could not run',
          ...(gated ? ['Any human/device/environment blocker that must be resolved before retry'] : []),
          'Known blockers and residual risks'
        ],
        output_file: `checkpoints/${firstCheckpointId}.json`
      }
    ],
    checkpoint_schema: {
      version: 1,
      task_id: contract.task_id,
      checkpoint_id: firstCheckpointId,
      milestone_id: milestoneId,
      created_at: 'the machine time when this checkpoint is written (new Date().toISOString())',
      revises_checkpoint_id: revisesCheckpointId,
      revision_coverage: null,
      status: 'in_progress | ready_for_acceptance | blocked | needs_human_input',
      summary: 'What changed and why.',
      files_changed: [],
      verification: [],
      blockers: [],
      blocker_schema: {
        action: 'Concrete action that cannot proceed now.',
        required_authority: 'Specific authority or input that is currently missing.',
        authorization_state: 'missing | authorized | consumed | satisfied | future | conditional | not_required',
        authority_ref: 'Required when authorization_state is not missing.',
        needed_when: 'now | future condition',
        materialize: 'Set false for authorized or non-current boundaries.'
      },
      deferred_gates: [],
      deferred_gate_schema: {
        action: 'Concrete action that cannot proceed now.',
        required_authority: 'Specific authority or input required for that action.'
      },
      project_completion: null,
      // The latest live amendment this checkpoint applied; a checkpoint
      // written after an amendment that does not record it is revised.
      amendment_version: Number(contract.amendment_version ?? 0),
      risks: [],
      next_action: 'acceptance_review'
    },
    completion_rules: completionRules(contract),
    checkpoint_policy: checkpointPolicy(firstCheckpointId, contract?.task_scope === 'project'),
    created_at: new Date().toISOString()
  };
}

// How a worker reads history and writes checkpoints. Every new checkpoint
// file is a notification, an acceptance review and a handoff, and a worker
// that rereads all of them each run re-investigates items resolved long ago:
// one checkpoint per deliverable batch, the current state instead of history.
// The checkpoint fence keeps rewrites of the run's own assigned id made
// during the run (lib/checkpoint-fence.mjs).
function checkpointPolicy(checkpointId, project = false) {
  return [
    revisionCoverageInstructions(),
    // The 30-minute summary shows each backlog item with this number.
    ...(project ? ['When you work on a backlog item (module), keep its progress field (0-100, your honest estimate of how much of it is done) current in the backlog file, alongside its status; do not change its status to done or accepted except as the project rules allow.'] : []),
    `Read ${CURRENT_STATE_FILE} in the task runtime directory (LOOP_CURRENT_STATE_FILE) first: the current plan and milestone, the open items from the latest acceptance reviews, pending amendments and the newest checkpoint of each milestone. Do not read the whole checkpoint or review history; open an older file only when you need a specific detail from it. Findings not listed as open items are resolved: do not re-investigate them.`,
    `This run is assigned one checkpoint: ${checkpointId} (checkpoints/${checkpointId}.json, from checkpoint_schema). Write it once you have progress and keep rewriting that same file during this run as work lands (refresh created_at each time, keep its sequence); do not write a new checkpoint for each small fix or correction.`,
    'Set status ready_for_acceptance only when the deliverable batch is complete, verified and acceptable as a whole; until then keep status in_progress with the remaining work in next_action, and still record in verification what you have checked so far (an in_progress checkpoint without verification is sent back for revision instead of continuing). Use blocked or needs_human_input only for a real blocker.'
  ];
}

// How a worker ends the task. The final judge reopens a task for another run
// when a checkpoint names a next action together with risks, and settles a
// project only on project_completion; without these rules a worker with
// nothing left re-runs its tests every run.
function completionRules(contract) {
  return [
    contract.task_scope === 'project'
      ? 'This is a project task: it ends only when a checkpoint sets project_completion to {"status": "accepted", "summary": "...", "evidence": [...]}. Set it as soon as every deliverable of the task contract is done and verified. While work remains, set project_completion to {"status": "in_progress", "remaining": ["..."]} naming the concrete remaining items.'
      : 'When the requested change is done and verified, mark the checkpoint ready_for_acceptance with next_action "complete".',
    'Any other next_action, together with a non-empty risks array, reopens the task for another run: use one only for concrete unfinished work. Residual risks you accept go in risks with next_action "complete".',
    'Do not re-run verification an accepted checkpoint already recorded unless its inputs changed. Progress requires content change or a genuinely newly accepted bound milestone; touches and repeated evidence are idle. A registered local verification wait is bounded and is not acceptance.',
    progressInstructions()
  ];
}

// What last put this task back in the queue: a judged and accepted project
// milestone (project_continued), a runtime or orphan recovery of an
// unfinished run (recovered), an operator requeue, or nothing (first run).
function lastTaskTransition(task) {
  const at = (field) => Date.parse(task?.[field] ?? '') || 0;
  const transitions = [
    ['project_continued', at('projectContinuedAt')],
    ['recovered', Math.max(at('runtimeInterruptedAt'), at('orphanRecoveredAt'))],
    ['requeued', task?.orphanRecoveredAt && at('requeuedAt') === at('orphanRecoveredAt') ? 0 : at('requeuedAt')]
  ].filter(([, time]) => time > 0).sort((a, b) => b[1] - a[1]);
  return transitions[0]?.[0] ?? 'first_run';
}

export async function writeDevPlan(root, queue, task, taskContract, acceptancePlan) {
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const checkpointsDir = path.join(dir, 'checkpoints');
  const reviewsDir = path.join(dir, 'reviews');
  await mkdir(checkpointsDir, { recursive: true });
  await mkdir(reviewsDir, { recursive: true });
  const file = path.join(dir, 'dev_plan.json');
  const existingCheckpointFiles = await listJson(checkpointsDir);
  // Ids the checkpoint fence sealed as never written stay used: a worker
  // that outlived its run may still write them.
  const usedCheckpointNumbers = new Set([...existingCheckpointFiles, ...await sealedCheckpointNames(dir)]
    .map((file) => Number(String(file).match(/^cp(\d+)\.json$/)?.[1]))
    .filter((value) => Number.isInteger(value) && value > 0));
  let checkpointNumber = 1;
  while (usedCheckpointNumbers.has(checkpointNumber)) checkpointNumber += 1;
  const nextCheckpointId = `cp${checkpointNumber}`;
  // Each dispatch writes a new checkpoint file, but the milestone it serves
  // only changes once that milestone was judged accepted and the project
  // continued. A revision round, runtime recovery, orphan recovery or operator
  // requeue keeps the milestone, so its reviews stay one chain: otherwise the
  // new id splits them and the old review (or blocker) stays live forever, or
  // an already-written accepted checkpoint no longer counts after recovery.
  const previousPlan = await readJson(file).catch(() => null);
  const previousMilestone = previousPlan?.task_id === task.id && previousPlan.generated_by === 'deterministic_dev_planner_v1'
    && Array.isArray(previousPlan.checkpoints) && previousPlan.checkpoints.length === 1
    ? previousPlan.checkpoints[0]?.id ?? null : null;
  // A project continuation starts its next milestone; an unfinished batch
  // continues the same one.
  const milestoneId = previousMilestone && (lastTaskTransition(task) !== 'project_continued' || task.continuationKind === 'batch') ? previousMilestone : nextCheckpointId;
  // The checkpoint a revision revises must exist (not an id sealed or
  // reserved without a file).
  const existingNumbers = existingCheckpointFiles.map((file) => Number(String(file).match(/^cp(\d+)\.json$/)?.[1])).filter((value) => Number.isInteger(value) && value > 0);
  const latestCheckpoint = milestoneId === nextCheckpointId ? null
    : existingNumbers.sort((a, b) => b - a).map((number) => `cp${number}`)[0] ?? null;
  let plan = buildDevPlan(taskContract.contract, acceptancePlan.plan, nextCheckpointId, milestoneId, latestCheckpoint);
  if (taskContract.contract.task_scope === 'project') {
    const existing = await readJson(file).catch(() => null);
    if (existing?.task_id === task.id &&
        existing.generated_by === 'project_scope_worker_revision_after_deterministic_planner_v1' &&
        Array.isArray(existing.checkpoints)) {
      plan = {
        ...existing,
        // A continuation candidate is not a committed milestone. The worker
        // adds a concrete checkpoint only after choosing its bounded batch;
        // otherwise final judgement mistakes N accepted for N/N+1 required.
        checkpoints: existing.checkpoints,
        checkpoint_schema: plan.checkpoint_schema,
        completion_rules: plan.completion_rules,
        checkpoint_policy: plan.checkpoint_policy
      };
    }
  }
  plan = await mergeLiveAmendments(root, queue, task.id, plan, 'supplemental_instructions');
  // A project with amendments not yet reflected in its own files: the worker
  // updates those files first (it never marks items accepted to do so).
  const projectId = (await gateProjectMetadata(root, task, null).catch(() => null))?.project_id;
  const reconciliation = projectId ? await readProjectReconciliation(root, projectId) : null;
  if (reconciliation?.pending.length && !task.itemReview) {
    const spec = await readJson(projectConfigPathFor(root, projectId)).catch(() => null);
    const files = spec ? projectAuthorityFiles(root, spec) : [];
    const reconcileInstruction = `Before other work, update ${files.join(', ') || "the project's backlog and terminal contract"} so they reflect the pending amendment(s): change scope, deferrals and remaining work as the amendment says. Do not mark items accepted or remove unmet entries for work that was not independently reviewed. Then run: ${workerCli(root).cmd} project-reconcile ${workerCli(root).root} --project ${projectId} --note "<what you changed>" (if the amendment needs no project change, say so in your checkpoint: the owner confirms that).`;
    plan = {
      ...plan,
      // Workers already read supplemental_instructions.
      supplemental_instructions: [...(Array.isArray(plan.supplemental_instructions) ? plan.supplemental_instructions : []), reconcileInstruction],
      project_reconciliation: {
        required: true,
        project: projectId,
        files,
        pending: reconciliation.pending.map(({ taskId, sequence, instruction, items }) => ({ taskId, sequence, instruction, items })),
        instruction: reconcileInstruction
      }
    };
  }
  // Project items: which are under review (not development work), which were
  // rejected and why, and how to submit an item instead of accepting it.
  if (projectId && !task.itemReview) {
    const allItemReviews = await projectItemReviews(root, projectId).catch(() => []);
    // An item task owns one item, not every historical rejection in its project.
    const reviews = task.backlogItemId
      ? allItemReviews.filter((entry) => entry.item === String(task.backlogItemId))
      : allItemReviews;
    // Items the owner's own request for this task (its text, a revision, an
    // amendment) names: those are this task's work even while under review.
    const specForItems = await readJson(projectConfigPathFor(root, projectId)).catch(() => null);
    const knownItems = specForItems ? await projectItemIds(root, specForItems).catch(() => []) : [];
    // Only an amendment made after the item was submitted changes what was
    // submitted (the task's own text is what it submitted against).
    const amendments = [];
    for (const file of (await listJson(path.join(dir, 'amendments'))).filter((name) => /^\d{4}\.json$/.test(name))) {
      const amendment = await readJson(path.join(dir, 'amendments', file)).catch(() => null);
      if (amendment?.instruction) amendments.push(amendment);
    }
    const submittedAt = new Map(reviews.map((entry) => [entry.item, entry.submittedAt ?? '']));
    const requestedItems = new Set(amendments.flatMap((amendment) => mentionedItemIds(String(amendment.instruction), knownItems)
      .filter((item) => String(amendment.requestedAt ?? '') > String(submittedAt.get(item) ?? ''))));
    // The bound item under review is this task's own work (a later round of
    // the task that submitted it): see boundUnderReview below.
    const boundItem = task.backlogItemId ? String(task.backlogItemId) : null;
    const underReview = reviews.filter((entry) => ITEM_REVIEW_OPEN.has(entry.state) && !requestedItems.has(entry.item) && entry.item !== boundItem);
    const requestedUnderReview = reviews.filter((entry) => ITEM_REVIEW_OPEN.has(entry.state) && requestedItems.has(entry.item) && entry.item !== boundItem);
    const boundUnderReview = reviews.find((entry) => entry.item === boundItem && (ITEM_REVIEW_OPEN.has(entry.state) || entry.state === 'accepted'));
    // Only this task's own rounds' submission counts for it (see the final
    // judgement); anyone else's is replaced by this task's own.
    const ownSubmission = boundUnderReview && (await taskRevisionLineage(root, queue, task).catch(() => [task.id])).includes(boundUnderReview.submittedByTaskId);
    const rejected = reviews.filter((entry) => entry.state === 'rejected');
    // The submission-only instruction is for the closeout run itself: the
    // queued task still carries the run that omitted the submission, and no
    // person has asked for more since (an amendment or a requeue after the
    // closeout was queued). Later runs of the task get the ordinary plan.
    const recovery = task.itemSubmissionRecovery;
    // The runner's own requeues (recovery of an interrupted run, a retry after
    // a usage limit) are not a person asking for more: the closeout goes on.
    const runnerRequeue = Boolean(task.requeuedAt) && (task.requeuedAt === task.orphanRecoveredAt || task.requeuedAt === task.runtimeBlockedRetriedAt);
    // A record from before closedAt was kept: the closeout ran when the run
    // path moved on for any reason but the runner's own retry.
    const interruptedRetry = Boolean(task.runtimeInterruptedAt) && task.runtimeInterruptedAt === task.finishedAt;
    const legacyClosed = !recovery?.closedAt && Boolean(task.runPath) && task.runPath !== recovery?.sourceRun && !interruptedRetry && !runnerRequeue;
    const closeoutOnly = Boolean(recovery?.attempts === 1 && !recovery.closedAt && !legacyClosed
      && !amendments.some((amendment) => String(amendment.requestedAt ?? '') > String(recovery.at ?? ''))
      && !(task.requeuedAt && !runnerRequeue && String(task.requeuedAt) > String(recovery.at ?? '')));
    const itemInstructions = [
      ...(closeoutOnly ? [`ONE-SHOT SUBMISSION CLOSEOUT ONLY for ${projectId}/${task.backlogItemId}: the previous run passed its effective checkpoints but omitted independent submission. Do not add product code, replay passed suites, or fabricate an approval. Read the retained checkpoint/logs, select existing attributable evidence, run project-item-submit --project ${projectId} --item ${task.backlogItemId} --queue ${queue} --task-id ${task.id} --evidence <actual files> --summary <clause coverage>, verify that it created a pending review task, then write this run's new checkpoint with the receipt. Never rewrite already submitted evidence. If a real evidence/authority blocker exists, stop honestly; this automatic closeout is allowed once and does not reset retries.`] : []),
      ...(task.backlogItemId ? [`This task is bound only to ${projectId}/${task.backlogItemId}. Complete and submit exactly that item. The parent project's in_progress status is not unfinished work in this task: use project_completion null, next_action "complete" after submission, and keep unrelated future project gates in risks, not this item's deferred_gates. Actual item authorization blockers remain blockers. Never mark the parent project accepted.`] : []),
      `When the evidence for a project item is complete, submit it for independent review instead of marking it accepted: ${workerCli(root).cmd} project-item-submit ${workerCli(root).root} --project ${projectId} --item <id> --evidence <file,file> --summary "<what the evidence shows>". Never set an item accepted or remove it from unmet yourself.`,
      ...(boundUnderReview && ownSubmission ? [`This task's item ${boundItem} is already submitted (${boundUnderReview.state}). If this round changes its work or evidence, submit it again with --replace (the earlier submission is withdrawn); otherwise do not submit it again.`] : []),
      ...(boundUnderReview && !ownSubmission ? [`This task's item ${boundItem} has an earlier submission (${boundUnderReview.state}) that this task did not make. Do the item's work, then submit it with --replace, so that the review covers this task's evidence.`] : []),
      ...(underReview.length ? [`Items under review, not development work: ${underReview.map((entry) => `${entry.item} (${entry.state})`).join(', ')}.`] : []),
      ...requestedUnderReview.map((entry) => `Item ${entry.item} is under review (${entry.state}), but this task's request changes it: do the requested work, then submit it again with --replace (the earlier submission is withdrawn).`),
      ...rejected.map((entry) => `Item ${entry.item} was rejected: ${entry.decision?.reason ?? entry.recommendation?.reason ?? 'no reason recorded'}. Fix exactly that, then submit it again.`),
      ...reviews.filter((entry) => entry.state === 'evidence_changed').map((entry) => `Item ${entry.item}: its evidence changed after it was submitted; check it and submit again with --replace.`),
      ...reviews.filter((entry) => entry.state === 'resubmit_required').map((entry) => `Item ${entry.item}: the review accepted it, but it could not be applied (${entry.refusal ?? 'it changed since the submission'}); bring the evidence up to date and submit again with --replace.`)
    ];
    plan = {
      ...plan,
      supplemental_instructions: [...(Array.isArray(plan.supplemental_instructions) ? plan.supplemental_instructions : []), ...itemInstructions],
      project_items: { under_review: underReview, rejected }
    };
  }
  await writeJson(file, plan);
  return {
    plan,
    file: path.relative(root, file),
    checkpointsDir: path.relative(root, checkpointsDir),
    reviewsDir: path.relative(root, reviewsDir)
  };
}

// The worker's compact view before a dispatch (see lib/current-state.mjs):
// open items come only from the effective (latest) reviews of the
// pre-dispatch pass, so a resolved historical finding never reappears.
// Returns the file (relative to root) or null when it could not be written;
// a stale copy is removed then, so a worker never reads an old state.
export async function writeCurrentState(root, queue, task, taskContract, acceptancePlan, devPlan, acceptanceReviews) {
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const file = path.join(dir, CURRENT_STATE_FILE);
  try {
    if (!devPlan?.plan || !taskContract?.contract || !acceptancePlan?.plan) throw new Error('planning artifacts missing');
    const allReviews = acceptanceReviews?.reviews ?? [];
    const effective = selectEffectiveAcceptanceReviews(devPlan.plan, acceptanceReviews, taskContract.contract);
    // Details are read only for what is shown: the open reviews and the
    // newest checkpoint of each milestone (never the whole history).
    const wanted = new Set(effective.filter((review) => review.status !== 'accepted').map((review) => review.checkpointId));
    const newestByMilestone = new Map();
    for (const review of allReviews) {
      if (review.invalidCheckpoint) continue;
      const key = review.milestoneId ?? review.checkpointId;
      const known = newestByMilestone.get(key);
      if (!known || newestFirstForState(review, known) < 0) newestByMilestone.set(key, review);
    }
    for (const review of newestByMilestone.values()) wanted.add(review.checkpointId);
    const details = new Map();
    for (const review of allReviews) {
      if (!wanted.has(review.checkpointId) || review.invalidCheckpoint || details.has(review.checkpointId)) continue;
      const checkpoint = await readJson(path.join(root, review.checkpointFile)).catch(() => null);
      if (!checkpoint || typeof checkpoint !== 'object') continue;
      // The pass's own findings when it recorded them; otherwise rebuilt.
      const built = review.status === 'accepted' || review.findings ? null : buildCheckpointReview(taskContract.contract, acceptancePlan.plan, checkpoint);
      details.set(review.checkpointId, { status: checkpoint.status ?? null, summary: typeof checkpoint.summary === 'string' ? checkpoint.summary : null, failed: review.findings?.failed ?? built?.failed ?? [], blocked: review.findings?.blocked ?? built?.blocked ?? [] });
    }
    const schema = devPlan.plan.checkpoint_schema ?? {};
    const state = buildCurrentState({
      plan: devPlan.plan,
      allReviews,
      effective,
      details,
      assigned: schema.checkpoint_id ? {
        checkpoint_id: schema.checkpoint_id,
        milestone_id: schema.milestone_id ?? null,
        revises_checkpoint_id: schema.revises_checkpoint_id ?? null,
        file: path.join(devPlan.checkpointsDir, `${schema.checkpoint_id}.json`)
      } : null,
      paths: { devPlan: devPlan.file, checkpointsDir: devPlan.checkpointsDir, reviewsDir: devPlan.reviewsDir, amendmentsDir: path.relative(root, path.join(dir, 'amendments')) }
    });
    await writeJson(file, state);
    return path.relative(root, file);
  } catch {
    await rm(file, { force: true }).catch(() => {});
    return null;
  }
}

async function checkpointSummary(root, devPlan) {
  if (!devPlan?.checkpointsDir) return null;
  const dir = path.join(root, devPlan.checkpointsDir);
  const files = await listJson(dir);
  return {
    dir: devPlan.checkpointsDir,
    count: files.length,
    files: files.map((file) => path.join(devPlan.checkpointsDir, file))
  };
}

// Extract only named file directives, not generic deliverables or examples
// of existing files. This is not an interpreter for arbitrary prose.
function requestedFiles(request, sequence = 0) {
  const files = [];
  // An explicit unquoted path is the entire token, including punctuation.
  // Only prose has sentence delimiters. Quoted paths can contain spaces.
  const directive = /^[ \t]*required-file:[ \t]*([^\s"`“]\S*)|(?:\b(?:create|generate|write)\s+(?:(?:a|the)\s+)?(?:new\s+)?file\s+(?:named\s+)?|(?:创建|生成|新建|写入)\s*文件(?!夹|名为|系统|目录)\s*[:：]?\s*|^[ \t]*required-file:[ \t]*)(?:["`“]([^"`”\r\n]+)["`”]|([^\s"“”`，。；！？,;!?]+))/gimu;
  for (const match of String(request ?? '').matchAll(directive)) {
    if (/(?:\bnot|\bnever|不要|禁止|无需)\s*$/iu.test(request.slice(Math.max(0,match.index-15),match.index))) continue;
    const name = (match[1] ?? match[2] ?? match[3].replace(/\.$/, '')).trim();
    if (!name) continue;
    const tail = request.slice(match.index + match[0].length);
    const clause = /^[ \t]+containing\b/i.test(tail);
    const literal = clause ? /^[ \t]+containing[ \t]+([A-Za-z0-9_-]{1,128})[.]?[ \t]*(?:\r?\n|$)/i.exec(tail)?.[1] : null;
    const normalized = path.normalize(name);
    files.push({ name: normalized, literal, key: JSON.stringify([sequence, normalized, literal]) });
  }
  return files;
}

async function requiredDeliveryErrors(work, requirements) {
  const errors = [];
  const base = await realpath(work);
  for (const { name, literal } of requirements) {
    const file = path.resolve(base, name);
    const parent = await realpath(path.dirname(file)).catch(() => null);
    if (!parent || (parent !== base && !parent.startsWith(base + path.sep)) ||
        !(await lstat(file).catch(() => null))?.isFile()) {
      errors.push('Required file missing or not a regular workspace file: ' + JSON.stringify(name));
    } else if (literal === undefined) {
      errors.push('Unsupported containing clause for ' + JSON.stringify(name));
    } else if (literal !== null) {
      const handle = await open(file, 'r');
      try {
        const data = Buffer.alloc(1024 * 1024 + 1);
        let size = 0;
        while (size < data.length) {
          const { bytesRead } = await handle.read(data, size, data.length - size);
          if (!bytesRead) break;
          size += bytesRead;
        }
        if (size === data.length || !data.subarray(0, size).includes(literal)) {
          errors.push('Required file exceeds 1 MiB or lacks required literal: ' + JSON.stringify(name));
        }
      } finally { await handle.close(); }
    }
  }
  return errors;
}

// Evidence is data, never a command. Inspect nested JSON summaries too.
function failedReceipt(value, depth = 0) {
  if (depth > 32) return true;
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key, field]) => {
    if (/^(?:exit[_-]?(?:code|status)|return[_-]?code)$/i.test(key)) return field !== 0;
    if (/^(?:errors?|fail(?:ed|ing|ures?)?)$/i.test(key)) {
      return Array.isArray(field) ? field.length > 0 : ![0, '0', false, null, ''].includes(field);
    }
    if (/^(?:success|passed|ok)$/i.test(key) && field === false) return true;
    if (typeof field === 'string' && key !== 'command') return failedVerification(field, depth + 1);
    return typeof field === 'object' && failedReceipt(field, depth + 1);
  });
}

function failedVerification(text, depth = 0) {
  if (depth > 32) return true;
  const start = text.search(/[\[{]/);
  if (start !== -1) {
    let receipt;
    try { receipt = JSON.parse(text.slice(start)); } catch { /* ordinary CLI output */ }
    if (receipt) return failedReceipt(receipt, depth) || failedVerification(text.slice(0, start), depth);
  }
  // Parse count-first failures before stripping zero counters. Otherwise
  // "1 failed 0 skipped" loses "failed 0" and looks successful.
  if (/\b[1-9]\d*\s+(?:fail(?:ed|ing|ures?)?|errors?)\b/i.test(text)) return true;
  const normalized = text.replace(/(?:^|\s)--fail(?=\s|$)/gi, ' ')
    .replace(/\b(?:0|no)\s+(?:failed|failing|failures?|errors?)\b|\b(?:fail(?:ed|ing|ures?)?|errors?)\s*(?:[:=]\s*|\s+)0\b/gi, ' ');
  return /\b(?:fail(?:ed|ing|ures?)?|not passed)\b|\b[1-9]\d*\s+errors?\b|\berrors?["']?\s*[:=]?\s*[1-9]\d*\b|(?:^|[:;\s])error(?=$|[:;\s])|\b(?:exit(?:ed)?(?:\s+with)?(?:[ _-]*(?:code|status))?|return code)["']?\s*[:=]?\s*-?[1-9]\d*\b|(?:测试|验证|检查|构建)失败|未通过|退出码\s*[:：]?\s*-?[1-9]\d*/iu.test(normalized);
}

function validVerification(value) {
  const text = v => typeof v === 'string' && v.trim().length > 0;
  return Array.isArray(value) && value.length > 0 && value.every(item => {
    if (text(item)) return !failedVerification(item);
    // Existing adapter receipts use command/outcome or observation/result.
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false;
    const subjects = ['command', 'observation'].filter(key => Object.hasOwn(item, key));
    const results = ['outcome', 'result'].filter(key => Object.hasOwn(item, key));
    return subjects.length === 1 && text(item[subjects[0]]) && results.length === 1 &&
      !failedReceipt(item) &&
      ['passed', 'accepted'].includes(item[results[0]]);
  });
}

function checkpointReviewStatus(checkpoint, contract = null) {
  if (!checkpoint) return 'blocked';
  const blockers = materializableBlockers(checkpoint, contract);
  if ((checkpoint.status === 'blocked' || checkpoint.status === 'needs_human_input') && blockers.length > 0) return 'blocked';
  if (blockers.length > 0) return 'revise';
  if (!validVerification(checkpoint.verification)) return 'revise';
  if (checkpoint.status !== 'ready_for_acceptance') return 'revise';
  return 'accepted';
}

function evidenceFinding(evidence, context) {
  const { checkpoint, hasVerification, hasBlockers, hasSummary, hasRisks, blockedActions, riskLevel, acceptancePlan } = context;
  if (evidence === 'summary') {
    return hasSummary
      ? { ok: true, finding: 'Checkpoint includes a development summary.' }
      : { ok: false, finding: 'Checkpoint summary is missing.' };
  }
  if (evidence === 'verification') {
    return hasVerification
      ? { ok: true, finding: 'Checkpoint includes verification evidence.' }
      : { ok: false, finding: 'Checkpoint verification evidence is missing.' };
  }
  if (evidence === 'no_blockers') {
    return hasBlockers
      ? { ok: false, blocked: true, finding: 'Checkpoint reports blockers that must be resolved before continuing.' }
      : { ok: true, finding: 'Checkpoint reports no blockers.' };
  }
  if (evidence === 'risks_array') {
    return hasRisks
      ? { ok: true, finding: 'Checkpoint records residual risks, even if empty.' }
      : { ok: false, finding: 'Checkpoint risks array is missing.' };
  }
  if (evidence === 'status_ready') {
    return checkpoint?.status === 'ready_for_acceptance'
      ? { ok: true, finding: 'Checkpoint is marked ready for acceptance.' }
      : { ok: false, finding: `Checkpoint status is ${checkpoint?.status ?? 'missing'}.` };
  }
  if (evidence === 'files_changed') {
    return Array.isArray(checkpoint?.files_changed) && checkpoint.files_changed.length > 0
      ? { ok: true, finding: 'Checkpoint records changed files or artifacts.' }
      : { ok: false, finding: 'Checkpoint files_changed array is missing or empty.' };
  }
  if (evidence === 'manual_review') {
    return (acceptancePlan.manual_review ?? []).length > 0
      ? { ok: true, finding: `Acceptance manual review checks: ${acceptancePlan.manual_review.length}.` }
      : { ok: false, finding: 'Acceptance plan has no manual review checks.' };
  }
  if (evidence === 'regression_checks') {
    return (acceptancePlan.regression_checks ?? []).length > 0
      ? { ok: true, finding: `Acceptance regression checks: ${acceptancePlan.regression_checks.length}.` }
      : { ok: false, finding: 'Acceptance plan has no regression checks.' };
  }
  if (evidence === 'edge_cases') {
    return (acceptancePlan.edge_cases ?? []).length > 0
      ? { ok: true, finding: `Acceptance edge cases: ${acceptancePlan.edge_cases.length}.` }
      : { ok: false, finding: 'Acceptance plan has no edge cases.' };
  }
  if (evidence === 'blocked_actions') {
    return blockedActions.length > 0
      ? { ok: true, finding: `Blocked action rules carried forward: ${blockedActions.length}.` }
      : { ok: false, finding: 'No blocked action rules are present in the task contract.' };
  }
  if (evidence === 'risk_level') {
    return { ok: true, finding: `Risk level is ${riskLevel}.` };
  }
  return {
    ok: false,
    finding: `Unknown required evidence key: ${evidence}.`
  };
}

function evaluateAcceptanceCritic(critic, context) {
  const findings = [];
  const evidenceResults = [];
  let failed = false;
  let blocked = false;
  for (const evidence of critic.requiredEvidence ?? []) {
    const result = evidenceFinding(evidence, context);
    findings.push(result.finding);
    if (!result.ok) failed = true;
    if (result.blocked) blocked = true;
    evidenceResults.push({
      evidence,
      ok: result.ok,
      blocked: result.blocked === true,
      finding: result.finding,
      revision_hint: critic.evidenceHints?.[evidence] ?? DEFAULT_EVIDENCE_REVISION_HINTS[evidence] ?? `Provide required evidence for ${evidence}.`
    });
  }
  const failureStatus = critic.failureStatus ?? 'revise';
  const status = context.missingCheckpoint ? 'blocked' : blocked || (failed && failureStatus === 'blocked') ? 'blocked' : failed ? 'revise' : 'accepted';
  const missingEvidence = evidenceResults.filter((result) => !result.ok).map((result) => result.evidence);
  return {
    critic: critic.id,
    status,
    source: critic.source ?? 'configured',
    focus: critic.focus,
    required_evidence: critic.requiredEvidence ?? [],
    missing_evidence: missingEvidence,
    evidence_results: evidenceResults,
    revision_hint: critic.revisionHint ?? null,
    next_development_goals: status === 'accepted' ? [] : [
      ...(critic.revisionHint ? [critic.revisionHint] : []),
      ...evidenceResults.filter((result) => !result.ok).map((result) => result.revision_hint)
    ],
    findings
  };
}

function buildCriticReviews(contract, acceptancePlan, checkpoint) {
  const missingCheckpoint = !checkpoint;
  const hasVerification = validVerification(checkpoint?.verification);
  const hasBlockers = materializableBlockers(checkpoint, contract).length > 0;
  const hasSummary = typeof checkpoint?.summary === 'string' && checkpoint.summary.trim().length > 0;
  const hasRisks = Array.isArray(checkpoint?.risks);
  const blockedActions = contract.constraints?.blocked_actions ?? [];
  const riskLevel = contract.risk_level ?? 'L1';
  const criticProfile = acceptancePlan.critic_profile?.critics ?? normalizeAcceptanceCritics();
  const context = {
    checkpoint,
    missingCheckpoint,
    hasVerification,
    hasBlockers,
    hasSummary,
    hasRisks,
    blockedActions,
    riskLevel,
    acceptancePlan
  };
  return criticProfile.map((critic) => evaluateAcceptanceCritic(critic, context));
}

function aggregateCriticStatus(baseStatus, criticReviews) {
  if (baseStatus === 'blocked' || criticReviews.some((review) => review.status === 'blocked')) return 'blocked';
  if (baseStatus === 'revise' || criticReviews.some((review) => review.status === 'revise')) return 'revise';
  return 'accepted';
}

function projectCompletionStatus(value) {
  const raw = typeof value === 'string' ? value : value && typeof value === 'object' ? value.status : null;
  return ['accepted', 'complete', 'completed'].includes(raw) ? 'accepted' : raw;
}

// next_action values that mean "nothing left for another run": workers write
// free text, and "None" or "no further action" next to a residual risk must
// not reopen a finished task.
const TERMINAL_NEXT_ACTIONS = new Set([
  'acceptance review', 'final judge', 'ready to apply', 'apply', 'report', 'complete', 'completed',
  'done', 'finish', 'finished', 'none', 'no', 'n/a', 'na', 'null', 'nothing', 'no action', 'no next action',
  'no further action', 'no further actions', 'nothing further', 'task complete', 'task completed',
  'project complete', 'project completed', 'awaiting acceptance', 'await acceptance', 'human acceptance', 'human review',
  '无', '无需', '无需操作', '无后续', '无后续操作', '完成', '已完成', '结束', '验收', '等待验收'
]);
function continuationNextAction(value) {
  const action = String(value ?? '').trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').replace(/[.。!！]+$/u, '').trim();
  if (!action) return false;
  return !TERMINAL_NEXT_ACTIONS.has(action);
}

// Legacy records have no ack. Never coerce worker claims or give credit
// for a version that was not actually published in this task.
function confirmedAmendment(contract, checkpoint) {
  const version = checkpoint?.amendment_version;
  if (!Number.isSafeInteger(version) || version <= 0) return 0;
  const ref = Array.isArray(contract?.amendments) && contract.amendments.find(a => a.sequence === version);
  return ref && (ref.ack === undefined || ref.ack === checkpoint.amendment_ack) ? version : 0;
}

function buildCheckpointReview(contract, acceptancePlan, checkpoint) {
  const protocolErrors = revisionCoverageErrors(checkpoint?.revision_coverage, checkpoint?.verification);
  const originalBaseStatus = checkpointReviewStatus(checkpoint, contract);
  const baseStatus = originalBaseStatus === 'accepted' && protocolErrors.length ? 'revise' : originalBaseStatus;
  let unstructuredBlockers = [];
  const failed = [];
  const passed = [];
  const blocked = [];
  // Only for a checkpoint that would otherwise be accepted: a phase or
  // in-progress record keeps its own status (its prose stays history).
  if (originalBaseStatus === 'accepted') for (const error of protocolErrors) failed.push({ check: 'revision_coverage_structure', evidence: error, suggested_fix: revisionCoverageInstructions() });

  if (!checkpoint) {
    blocked.push('Checkpoint artifact is missing.');
  } else {
    const onlyLater = ['blocked', 'needs_human_input'].includes(checkpoint.status) && materializableBlockers(checkpoint, contract).length === 0 && laterBoundaries(checkpoint).length > 0;
    if (checkpoint.status === 'ready_for_acceptance') passed.push('Checkpoint is marked ready for acceptance.');
    else failed.push({
      check: 'checkpoint_status',
      evidence: onlyLater
        ? `Checkpoint status is ${checkpoint.status}, but its only blockers are needed later (${laterBoundaries(checkpoint).join('; ')}); if the work is done, mark it ready_for_acceptance.`
        : `Checkpoint status is ${checkpoint.status ?? 'missing'}.`,
      suggested_fix: 'Update the checkpoint after development is ready for acceptance, or mark blockers explicitly.'
    });

    if (validVerification(checkpoint?.verification)) {
      passed.push('Checkpoint records verification evidence.');
    } else {
      const shape = checkpoint.verification == null ? null : Array.isArray(checkpoint.verification) ? (checkpoint.verification.length ? 'an array with invalid entries' : 'an empty array') : typeof checkpoint.verification === 'object' ? 'an object' : `a ${typeof checkpoint.verification}`;
      failed.push({
        check: 'verification_evidence',
        evidence: shape && shape !== 'an empty array'
          ? `Checkpoint verification is ${shape}; it must be an array of strings (nonblank) or successful command/observation records.`
          : 'Checkpoint verification array is missing or empty.',
        suggested_fix: 'Record verification commands, results, or an explicit reason verification could not run.'
      });
    }

    const effectiveBlockers = materializableBlockers(checkpoint, contract);
    if (effectiveBlockers.length > 0) {
      blocked.push(...effectiveBlockers.map((item) => typeof item === 'string' ? item : JSON.stringify(item)));
      // A plain-text blocker always counts as needed now: say how to record
      // one that is not (instead of it reading as missing authorization).
      if (effectiveBlockers.some((item) => typeof item === 'string')) unstructuredBlockers = effectiveBlockers.filter((item) => typeof item === 'string');
    } else {
      passed.push('Checkpoint reports no blockers.');
    }
  }

  for (const item of acceptancePlan.rubric ?? []) {
    if (item.required) passed.push(`Rubric considered: ${item.id}`);
  }

  // A checkpoint written after an amendment must say it applied it
  // (amendment_version): live amendments are part of the task contract.
  // Earlier checkpoints are judged by the amendments that existed then.
  const writtenAt = Date.parse(checkpoint?.created_at ?? '');
  const requiredAmendment = Math.max(0, ...(Array.isArray(contract.amendments) ? contract.amendments : [])
    .filter((item) => !Number.isFinite(writtenAt) || !Number.isFinite(Date.parse(item.requested_at ?? '')) || Date.parse(item.requested_at) < writtenAt)
    .map((item) => Number(item.sequence) || 0));
  const appliedAmendment = confirmedAmendment(contract, checkpoint);
  // Not a revision: workers installed before amendment_version existed (and
  // any that copy the template written before a mid-run amendment) would
  // never satisfy it. An unconfirmed amendment instead stops a task that
  // would otherwise finish on its own for a human review (see the judge).
  const amendmentUnconfirmed = Boolean(checkpoint) && requiredAmendment > appliedAmendment ? requiredAmendment : 0;
  const criticReviews = buildCriticReviews(contract, acceptancePlan, checkpoint);
  const status = aggregateCriticStatus(baseStatus, criticReviews);
  for (const review of criticReviews) {
    if (review.status === 'accepted') passed.push(`Critic accepted: ${review.critic}`);
    if (review.status === 'revise') failed.push({
      check: `critic_${review.critic}`,
      evidence: review.findings.join(' '),
      suggested_fix: review.revision_hint ?? `Address the ${review.critic} critic findings before the next acceptance review.`,
      critic: review.critic,
      critic_source: review.source,
      critic_focus: review.focus,
      required_evidence: review.required_evidence,
      missing_evidence: review.missing_evidence,
      evidence_results: review.evidence_results,
      next_development_goals: review.next_development_goals
    });
    if (review.status === 'blocked') blocked.push({
      check: `critic_${review.critic}`,
      evidence: review.findings.join(' '),
      suggested_fix: review.revision_hint ?? `Resolve the ${review.critic} critic blocker before the next acceptance review.`,
      critic: review.critic,
      critic_source: review.source,
      critic_focus: review.focus,
      required_evidence: review.required_evidence,
      missing_evidence: review.missing_evidence,
      evidence_results: review.evidence_results,
      next_development_goals: review.next_development_goals
    });
  }

  return {
    version: 1,
    task_id: contract.task_id,
    checkpoint_id: checkpoint?.checkpoint_id ?? 'missing',
    generated_by: 'deterministic_acceptance_reviewer_v1',
    status,
    base_status: baseStatus,
    amendment_unconfirmed: amendmentUnconfirmed || null,
    ...(unstructuredBlockers.length ? { unstructured_blockers: unstructuredBlockers, blocker_format_hint: 'A plain-text blocker always counts as needed now. If it is needed only later (after acceptance, a later release), record it as an object: {"action": "...", "required_authority": "...", "authorization_state": "missing", "needed_when": "after_acceptance"}, or put it in deferred_gates.' } : {}),
    critic_reviews: criticReviews,
    passed,
    failed,
    blocked,
    next_action: status === 'accepted' ? 'final_judge' : status === 'blocked' ? 'human_or_external_input' : 'development_revision',
    acceptance_basis: {
      source_contract: 'task_contract.json',
      source_acceptance_plan: 'acceptance_plan.json',
      functional_checks: acceptancePlan.functional_checks.length,
      regression_checks: acceptancePlan.regression_checks.length,
      negative_tests: acceptancePlan.negative_tests.length,
      automation: acceptancePlan.automation.length
    },
    created_at: new Date().toISOString()
  };
}

function summarizeCriticReviews(reviews) {
  const byCritic = {};
  for (const reviewSummary of reviews) {
    for (const review of reviewSummary.critic_reviews ?? []) {
      const current = byCritic[review.critic] ?? { accepted: 0, revise: 0, blocked: 0 };
      current[review.status] = (current[review.status] ?? 0) + 1;
      byCritic[review.critic] = current;
    }
  }
  return byCritic;
}

const SAFE_CHECKPOINT_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
function isSafeCheckpointId(value) {
  return typeof value === 'string' && SAFE_CHECKPOINT_ID.test(value) && !value.includes('..');
}

// Incremental acceptance. Every pass rebuilds every review in memory: a
// cached verdict would be one a worker (which can write the task runtime
// dir) could forge for its own bytes. What is skipped is the durable
// (fsynced) rewrite of a review file whose content is already on disk: the
// review file is read back, and when the rebuilt review, carrying the
// file's created_at, serializes to exactly the bytes on disk, the file is
// left alone and the review keeps that created_at. Anything else (a changed
// checkpoint, contract, amendment, plan, outcome gate or reviewer; a
// missing, hand-edited or forged review file) is written as before.
const CHECKPOINT_ORDER_FILE = 'checkpoint_order.json';
const CHECKPOINT_ORDER_LOCK = 'checkpoint-order.lock';

async function writeReviewUnlessCurrent(reviewFile, review) {
  const existing = await readFile(reviewFile, 'utf8').catch(() => null);
  if (existing !== null) {
    let previous = null;
    try { previous = JSON.parse(existing); } catch {}
    if (typeof previous?.created_at === 'string') {
      // Same key order: created_at is already a key of the rebuilt review.
      const candidate = { ...review, created_at: previous.created_at };
      if (`${JSON.stringify(candidate, null, 2)}\n` === existing) {
        review.created_at = previous.created_at;
        return false;
      }
    }
  }
  await writeJson(reviewFile, review);
  return true;
}

function validCheckpointOrder(value) {
  if (value?.version !== 1 || !value.files || typeof value.files !== 'object' || Array.isArray(value.files)) return { version: 1, nextSequence: 1, nextPass: 1, files: {} };
  const files = Object.fromEntries(Object.entries(value.files).filter(([, item]) => Number.isSafeInteger(item?.sequence) && Number.isSafeInteger(item?.pass)));
  const maxOf = (key) => Math.max(0, ...Object.values(files).map((item) => item[key]));
  return {
    version: 1,
    nextSequence: Math.max(Number.isSafeInteger(value.nextSequence) ? value.nextSequence : 1, maxOf('sequence') + 1),
    nextPass: Math.max(Number.isSafeInteger(value.nextPass) ? value.nextPass : 1, maxOf('pass') + 1),
    files
  };
}

async function readCheckpointOrder(file) {
  try { return validCheckpointOrder(JSON.parse(await readFile(file, 'utf8'))); } catch { return validCheckpointOrder(null); }
}

export async function writeAcceptanceReviews(root, queue, task, taskContract, acceptancePlan, devPlan, options = {}) {
  if (!devPlan?.reviewsDir || !devPlan?.checkpointsDir) return null;
  // Only a pass with no worker in flight (options.beforeDispatch: the run
  // path's pre-dispatch pass and the acceptance refresh) may open or close
  // the enforcement epoch whose unsequenced ready checkpoints stay
  // grandfathered by digest; see recordLegacyCheckpoints. A pass during or
  // after a dispatch never snapshots what that worker wrote.
  // options.outcomePolicy is the policy the caller loaded and acts on.
  // Evidence a worker changed after its run was judged is put back first.
  // Only a queue run fences (an operator's acceptance refresh may judge
  // evidence they edited on purpose).
  const fencedCheckpoints = options.fence ? await enforceCheckpointFence(taskRuntimeDirFor(root, queue, task.id), path.join(root, devPlan.checkpointsDir), { runStartedAt: options.fence.runStartedAt ?? null, runId: options.fence.runId ?? null, beforeDispatch: options.beforeDispatch === true }) : [];
  if (options.beforeDispatch === true) {
    await recordLegacyCheckpoints(root, task.id, path.join(root, devPlan.checkpointsDir), options.outcomePolicy);
  }
  // A checkpoint the fence could not put back is not judged (or sealed) as it
  // stands; it is retried on the next pass.
  const unfenced = new Set(fencedCheckpoints.unfenced ?? []);
  const checkpointFiles = (await listJson(path.join(root, devPlan.checkpointsDir))).filter((file) => !unfenced.has(file));
  let runtimeDir = null;
  try { runtimeDir = taskRuntimeDirFor(root, queue, task.id); } catch {}
  const orderFile = runtimeDir ? path.join(runtimeDir, CHECKPOINT_ORDER_FILE) : null;
  const order = orderFile ? await readCheckpointOrder(orderFile) : validCheckpointOrder(null);
  const unseen = [];
  const observe = (file, checkpointFile, createdAt, sequence) => { if (!order.files[file]) unseen.push({ file, checkpointFile, createdAt, sequence }); };
  const reviews = [];
  const reviewArtifacts = [];
  // The bytes each review read, so the seal can keep what was judged when a
  // late writer rewrites the file before the seal (see checkpoint-fence.mjs).
  const reviewedBytes = new Map();
  let afterDispatch;
  const reviewContract = await mergeLiveAmendments(root, queue, task.id, taskContract.contract, 'supplemental_requirements');
  for (const file of checkpointFiles) {
    const checkpointFile = path.join(root, devPlan.checkpointsDir, file);
    let checkpoint;
    let checkpointBytes;
    let checkpointRaw;
    try {
      checkpointRaw = await readFile(checkpointFile);
      reviewedBytes.set(file, checkpointRaw);
      checkpointBytes = checkpointRaw.toString('utf8');
      checkpoint = JSON.parse(checkpointBytes);
      if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint)) {
        throw new SyntaxError('Checkpoint must be a JSON object');
      }
    } catch (error) {
      // Invalid evidence is not an absent checkpoint. Keep it explicit and
      // fail acceptance closed, while allowing a bounded repairing dispatch.
      // Filesystem/permission errors are infrastructure failures, not corruption.
      if (!(error instanceof SyntaxError)) throw error;
      observe(file, checkpointFile, null, null);
      reviews.push({ checkpointId: path.basename(file, '.json'), status: 'revise',
        invalidCheckpoint: true, file: path.relative(root, checkpointFile),
        finding: 'Checkpoint is invalid JSON or not an object.' });
      continue;
    }
    observe(file, checkpointFile, checkpoint.created_at ?? null, checkpoint.sequence ?? null);
    const review = buildCheckpointReview(reviewContract, acceptancePlan.plan, checkpoint);
    const digest = createHash('sha256').update(checkpointRaw).digest('hex');
    const outcomeGate = await outcomeCheckpointGate(root, task.id, checkpoint, checkpointBytes);
    const rejection = runtimeDir && path.join(runtimeDir, 'rejected-submissions', digest + '.json');
    let deliveries = [];
    let errors = [];
    const proofFile = runtimeDir && path.join(runtimeDir, 'delivery-proofs', createHash('sha256').update(file).digest('hex') + '.json');
    const finishing = reviewContract.task_scope !== 'project' || projectCompletionStatus(checkpoint.project_completion) === 'accepted';
    const applied = confirmedAmendment(reviewContract, checkpoint);
    const required = finishing ? requestedFiles(task.body) : [];
    for (const amendment of reviewContract.amendments ?? []) {
      if (amendment.sequence === applied || (finishing && amendment.sequence < applied)) {
        required.push(...requestedFiles(amendment.instruction, amendment.sequence));
      }
    }
    // An existing checkpoint name is not proof that its contents are old.
    // A rewrite during dispatch must pass the same checks as a new submission.
    const prior = options.fence?.priorFiles;
    const relativeFile = path.relative(root, checkpointFile);
    const afterRun = options.fence?.runId && !options.beforeDispatch;
    const submitted = checkpoint.loop_run_id === options.fence?.runId ||
      (prior instanceof Map ? prior.get(relativeFile) !== digest : prior instanceof Set && !prior.has(relativeFile));
    if (afterRun && submitted) {
      errors = [...await filesChangedErrors(checkpoint, { root: options.fence.workRoot ?? root, before: options.fence.sourceBefore }), ...verificationWaitErrors(checkpoint.verification_wait)];
      if (checkpoint.verification_wait && !errors.length) {
        const state = await supervisedStatus(root, task.id).catch(() => null);
        if (!state?.enabled || state.receipt !== checkpoint.verification_wait.receipt || !['running', 'passed', 'failed_or_stale'].includes(state.status)) errors.push('verification_wait is not bound to a registered native task receipt');
      }
      if (!errors.length && checkpoint.status === 'ready_for_acceptance') {
        const work = options.fence.workRoot ?? root;
        // A past delivery discharges only its own first-change obligation,
        // never a new directive or an explicit current files_changed claim.
        const previous = new Set(task.deliveredFileKeys ?? []);
        if (required.length) errors.push(...await requiredDeliveryErrors(work, required));
        const claims = new Set(outcomeGate.enabled && outcomeGate.ok ? [] : checkpoint.files_changed ?? []);
        for (const { name, key } of required) if (!previous.has(key)) claims.add(name);
        if (!errors.length && claims.size) {
          afterDispatch ??= await observeWork(work, options.fence.progress, options.fence.sourceBefore);
          errors.push(...await unchangedClaims(work, claims, options.fence.sourceBefore, afterDispatch));
        }
        if (!errors.length) {
          deliveries = required.map(file => file.key);
          // An intermediate milestone need not finish the whole project.
          // Credit only directives whose conditions AND change we observed.
          if (!finishing && review.status === 'accepted') {
            const candidates = requestedFiles(task.body);
            for (const amendment of reviewContract.amendments ?? []) {
              if (amendment.sequence < applied) candidates.push(...requestedFiles(amendment.instruction, amendment.sequence));
            }
            for (const candidate of candidates) {
              if (previous.has(candidate.key) || (await requiredDeliveryErrors(work, [candidate])).length) continue;
              afterDispatch ??= await observeWork(work, options.fence.progress, options.fence.sourceBefore);
              if (!(await unchangedClaims(work, [candidate.name], options.fence.sourceBefore, afterDispatch)).length) deliveries.push(candidate.key);
            }
          }
        }
      }
      if (errors.length && rejection && options.persist !== false) await writeJson(rejection, errors);
      // Bind evidence to the submission slot, not mutable prose. A refresh
      // cannot manufacture a dispatch observation by changing the digest.
      // An empty list is positive evidence that no claims were made.
      // Keep it distinct from legacy checkpoints with no runner observation.
      if (proofFile && options.persist !== false) {
        await writeJson(proofFile, { work: options.fence.workRoot ?? root, deliveries,
          claims: errors.length ? [] : checkpoint.files_changed ?? [], errors });
      }
    } else if (proofFile && checkpoint.status === 'ready_for_acceptance' &&
        (options.refresh || (afterRun && required.length))) {
      const proof = await readJson(proofFile).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (proof) {
        errors.push(...proof.errors);
        for (const name of Array.isArray(checkpoint.files_changed) ? checkpoint.files_changed : []) {
          if (!proof.claims.includes(name)) errors.push('files_changed: no observed change for ' + JSON.stringify(name));
        }
      }
      if (required.length) {
        errors.push(...await requiredDeliveryErrors(proof?.work ?? root, required));
        for (const { name, key } of required) {
          if (!proof?.deliveries.includes(key) && !task.deliveredFileKeys?.includes(key)) errors.push('Required file lacks observed delivery: ' + JSON.stringify(name));
        }
      }
    }
    // A refresh has no pre-run snapshot. Never silently drop a runner finding
    // just because the run ended. Corrected checkpoint bytes get a new digest.
    if (!errors.length && rejection) {
      try { errors = await readJson(rejection); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    }
    if (errors.length) {
      review.failed.push(...errors.map(evidence => ({ check: 'checkpoint_submission_protocol', evidence, suggested_fix: progressInstructions() })));
      if (review.status !== 'blocked') { review.status = 'revise'; review.phaseOnly = false; review.next_action = 'development_revision'; }
    }
    if (!outcomeGate.ok) {
      review.failed.push({
        check: 'business_outcome', evidence: outcomeGate.error,
        suggested_fix: 'Complete the selected registered business flow and obtain runner post-dispatch verification.'
      });
      // Never downgrade a human blocker into an automatic revision.
      if (review.status !== 'blocked') {
        review.status = 'revise';
        review.next_action = 'development_revision';
      }
    }
    if (outcomeGate.enabled) review.business_outcome = outcomeGate;

    // checkpoint_id is worker-written. It names the review file, so it must be
    // a plain identifier; otherwise "../" or a NUL byte would write outside
    // the reviews directory (or crash the runner after dispatch).
    if (checkpoint.checkpoint_id !== undefined && !isSafeCheckpointId(checkpoint.checkpoint_id)) {
      review.checkpoint_id = path.basename(file, '.json');
      review.failed.push({
        check: 'checkpoint_id',
        evidence: `checkpoint_id ${JSON.stringify(String(checkpoint.checkpoint_id).slice(0, 120))} is not a plain identifier (letters, digits, ".", "_", "-")`,
        suggested_fix: 'Write a new checkpoint whose checkpoint_id is a plain identifier.'
      });
      if (review.status !== 'blocked') {
        review.status = 'revise';
        review.next_action = 'development_revision';
      }
    }
    const reviewFile = path.join(root, devPlan.reviewsDir, `${review.checkpoint_id === 'missing' ? path.basename(file, '.json') : review.checkpoint_id}.json`);
    if (options.persist !== false) await writeReviewUnlessCurrent(reviewFile, review);
    reviews.push({
      checkpointId: review.checkpoint_id,
      milestoneId: checkpoint.milestone_id ?? null,
      revisesCheckpointId: checkpoint.revises_checkpoint_id ?? null,
      taskId: checkpoint.task_id ?? null,
      // File names need not match checkpoint_id; keep the real evidence path.
      checkpointFile: path.relative(root, checkpointFile),
      checkpointDigest: digest,
      ...(review.status === 'accepted' && deliveries.length ? { deliveries } : {}),
      // Only status-only phase records may be closed without ordered clocks.
      // A real failed check or human gate needs its own repair/resolution.
      phaseOnly: checkpoint.status === 'in_progress' && review.status === 'revise'
        && review.failed.length === 1 && review.failed[0].check === 'checkpoint_status'
        && review.blocked.length === 0,
      revisionCoverage: checkpoint.revision_coverage ?? null,
      verification: checkpoint.verification ?? [],
      sequence: checkpoint.sequence ?? null,
      checkpointCreatedAt: checkpoint.created_at ?? null,
      createdAt: checkpoint.created_at ?? review.created_at,
      projectCompletion: checkpoint.project_completion ?? null,
      checkpointRisks: Array.isArray(checkpoint.risks) ? checkpoint.risks : [],
      checkpointNextAction: checkpoint.next_action ?? null,
      deferredGates: materializableDeferredGates(checkpoint),
      settledGateActions: settledDeferredGateActions(checkpoint),
      amendmentUnconfirmed: review.amendment_unconfirmed ?? null,
      amendmentVersion: applied,
      ...(checkpoint.amendment_version != null && checkpoint.amendment_version !== applied ? { invalidAmendment: true } : {}),
      laterBoundaries: laterBoundaries(checkpoint),
      status: review.status,
      // What failed or blocks, as judged here (including the outcome gate and
      // id checks), for the worker's current state.
      ...(review.status !== 'accepted' ? { findings: {
        failed: (review.failed ?? []).slice(0, 12).map((item) => ({ check: item?.check ?? 'unknown', evidence: typeof item?.evidence === 'string' ? item.evidence.slice(0, 600) : item?.evidence ?? null, suggested_fix: item?.suggested_fix ?? null })),
        blocked: (review.blocked ?? []).slice(0, 12)
      } } : {}),
      file: path.relative(root, reviewFile)
    });
    reviewArtifacts.push(review);
  }
  if (runtimeDir && unseen.length) await recordFirstSightings(runtimeDir, orderFile, unseen, order).catch(() => {});
  // The order in which the runner first saw each checkpoint file (see
  // compareReviewRecency).
  for (const review of reviews) {
    const observed = order.files[path.basename(String(review.checkpointFile ?? review.file ?? ''))];
    if (observed) {
      review.observedSequence = observed.sequence;
      review.observedPass = observed.pass;
    }
  }
  const result = {
    dir: devPlan.reviewsDir,
    count: reviews.length,
    accepted: reviews.filter((item) => item.status === 'accepted').length,
    revise: reviews.filter((item) => item.status === 'revise').length,
    blocked: reviews.filter((item) => item.status === 'blocked').length,
    critic_summary: summarizeCriticReviews(reviewArtifacts),
    files: reviews.map((item) => item.file),
    ...(fencedCheckpoints.length ? { fencedCheckpoints } : {}),
    reviews
  };
  // Not serialized: only the seal in writeFinalJudgement reads it.
  Object.defineProperty(result, 'reviewedBytes', { value: reviewedBytes, enumerable: false });
  return result;
}

// Records first sightings, under a lock so two passes (a run and an
// operator's refresh) never lose each other's observations. A name keeps the
// order of its first sighting forever: the fence restoring or a worker
// rewriting an old file does not make it new. Files first seen in the same
// pass are ordered by their own clocks (then modification time, then name),
// but only sightings in different passes are runner evidence of which came
// later.
async function recordFirstSightings(runtimeDir, orderFile, unseen, order) {
  await mkdir(runtimeDir, { recursive: true });
  await withFileMutex(path.join(runtimeDir, CHECKPOINT_ORDER_LOCK), { label: 'checkpoint order', timeoutMs: 30_000 }, async () => {
    const current = await readCheckpointOrder(orderFile);
    const fresh = unseen.filter(({ file }) => !current.files[file]);
    if (fresh.length) {
      const timestamp = (value) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : null;
      const sortable = [];
      for (const item of fresh) {
        const mtimeMs = (await stat(item.checkpointFile).catch(() => null))?.mtimeMs ?? 0;
        sortable.push({ ...item, at: timestamp(item.createdAt) ?? mtimeMs, sequenceKey: Number.isSafeInteger(item.sequence) ? item.sequence : -1 });
      }
      sortable.sort((a, b) => a.at - b.at || a.sequenceKey - b.sequenceKey || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
      const pass = current.nextPass;
      const firstSeenAt = new Date().toISOString();
      for (const item of sortable) current.files[item.file] = { sequence: current.nextSequence++, pass, firstSeenAt };
      current.nextPass = pass + 1;
      await writeJson(orderFile, current);
    }
    // What this pass reports is what the index holds (another pass may
    // have seen a file first).
    order.files = current.files;
  });
}

// IDs and review-generation timestamps are not chronology. The worker's
// clocks (sequence, created_at) decide when they are comparable and agree.
// When they are missing or conflict, the runner's own observation decides:
// a checkpoint file the runner first saw in a later acceptance pass than
// another was written after it (writeAcceptanceReviews records first
// sightings by file name, so a restored or rewritten old file stays old).
// Files first seen in the same pass (an upgrade, one worker turn writing
// several) carry no runner evidence of their order. Without either, both
// snapshots stay live (especially unresolved blockers).
const recencyKeys = new WeakMap();
function recencyKey(review) {
  let key = recencyKeys.get(review);
  if (!key) {
    const sequence = review.sequence;
    const at = review.checkpointCreatedAt;
    key = {
      sequence: typeof sequence === 'number' && Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : null,
      at: typeof at === 'string' && at.trim().length > 0 && Number.isFinite(Date.parse(at)) ? Date.parse(at) : null,
      pass: Number.isSafeInteger(review.observedPass) ? review.observedPass : null
    };
    recencyKeys.set(review, key);
  }
  return key;
}

function compareReviewRecency(a, b) {
  const left = recencyKey(a);
  const right = recencyKey(b);
  let sign = 0;
  let conflict = false;
  if (left.sequence !== null && right.sequence !== null && left.sequence !== right.sequence) sign = Math.sign(left.sequence - right.sequence);
  if (left.at !== null && right.at !== null && left.at !== right.at) {
    const byTime = Math.sign(left.at - right.at);
    if (sign !== 0 && byTime !== sign) conflict = true;
    else sign = byTime;
  }
  if (sign !== 0 && !conflict) return sign;
  if (left.pass !== null && right.pass !== null && left.pass !== right.pass) return Math.sign(left.pass - right.pass);
  return 0;
}

function effectiveReviewFrontier(reviews) {
  // Comparisons are cheap (clocks are parsed once per review), but the
  // relation is partial (each pair compares whichever clocks both carry), so
  // the frontier is still found pairwise.
  const frontier = new Set(reviews.filter(review => !reviews.some(other => compareReviewRecency(other, review) > 0)));
  // Partial clocks can form a cycle when different pairs expose different
  // clocks. Never turn contradictory evidence into an empty acceptance set.
  if (!frontier.size) return reviews;
  const latest = [...frontier];
  return reviews.filter(review => frontier.has(review)
    || !latest.some(item => compareReviewRecency(item, review) > 0));
}

function terminalTaskReview(review, contract = {}) {
  if (review?.status !== 'accepted') return false;
  return projectCompletionStatus(review.projectCompletion) === 'accepted'
    || review.taskTerminal === true;
}

// Explicit phase closure is an evidence-bound edge, not a fabricated clock.
// Require every target to be unique, unchanged, same-task/same-milestone and
// status-only. Coverage is cooperative evidence, not proof of test execution.
function applyRevisionCoverage(reviews, planned, contract) {
  const byId = new Map();
  for (const review of reviews) {
    const entries = byId.get(review.checkpointId) ?? [];
    entries.push(review);
    byId.set(review.checkpointId, entries);
  }
  const covered = new Set();
  const invalid = new Set();
  for (const review of reviews) {
    if (review.revisionCoverage == null) continue;
    const coverage = review.revisionCoverage;
    const targets = [];
    const seen = new Set();
    let valid = review.status === 'accepted' && !review.invalidCheckpoint
      && byId.get(review.checkpointId)?.length === 1
      && review.taskId === contract.task_id && typeof review.taskId === 'string'
      && planned.some(cp => cp.id === review.milestoneId)
      && Array.isArray(coverage) && coverage.length > 0;
    for (const entry of Array.isArray(coverage) ? coverage : []) {
      const target = byId.get(entry?.checkpoint_id);
      const old = target?.length === 1 ? target[0] : null;
      const evidence = entry?.verification;
      // Any known backward/conflicting clock invalidates the explicit edge.
      const reversedClock = old && (
        (Number.isSafeInteger(old.sequence) && Number.isSafeInteger(review.sequence) && old.sequence >= review.sequence)
        || (Number.isFinite(Date.parse(old.checkpointCreatedAt)) && Number.isFinite(Date.parse(review.checkpointCreatedAt))
          && Date.parse(old.checkpointCreatedAt) >= Date.parse(review.checkpointCreatedAt)));
      if (!old || old === review || seen.has(old.checkpointId) || old.invalidCheckpoint
        || old.phaseOnly !== true || old.status !== 'revise' || old.revisionCoverage != null
        || (old.deferredGates?.length ?? 0) > 0
        || old.taskId !== review.taskId || !old.milestoneId || old.milestoneId !== review.milestoneId
        || !old.checkpointDigest || entry.checkpoint_sha256 !== old.checkpointDigest
        || typeof entry.resolution !== 'string' || !entry.resolution.trim()
        || !Array.isArray(evidence) || !evidence.length
        // verification may be malformed (an object or a string); only an array
        // of exact entries can bind coverage evidence, and it must not throw.
        || !Array.isArray(review.verification)
        || !evidence.every(item => typeof item === 'string' && item.trim() && review.verification.includes(item))
        || reversedClock) valid = false;
      if (old) { seen.add(old.checkpointId); targets.push(old); }
    }
    if (valid) targets.forEach(target => covered.add(target));
    else invalid.add(review);
  }
  // Invalid declarations never close their targets: the targets stay
  // effective and the declaring review itself counts as a failure. The
  // declaring review is still an ordinary snapshot of its milestone, so a
  // later valid revision can supersede it by ordered clocks (or cover it).
  return reviews.filter(review => !covered.has(review)).map(review => invalid.has(review)
    ? { ...review, status: review.status === 'blocked' ? 'blocked' : 'revise', invalidRevisionCoverage: true,
      revisionCoverageErrors: revisionCoverageErrors(review.revisionCoverage, review.verification).length
        ? revisionCoverageErrors(review.revisionCoverage, review.verification)
        : ['revision_coverage does not bind unique unchanged same-task/same-milestone status-only targets with matching verification and valid clocks; invalid coverage cannot close a real failure or human gate'] }
    : review);
}

export function selectEffectiveAcceptanceReviews(devPlan, acceptanceReviews, contract = {}) {
  const planned = Array.isArray(devPlan?.checkpoints) ? devPlan.checkpoints : [];
  const allReviews = applyRevisionCoverage(acceptanceReviews?.reviews ?? [], planned, contract);
  // Corrupt checkpoints have no identity or clocks, so nothing can supersede
  // them. A checkpoint with invalid revision coverage does (see above).
  const protectedReviews = allReviews.filter(review => review.invalidCheckpoint);
  const groups = new Map();
  const candidates = allReviews.filter(review => !protectedReviews.includes(review));
  const byCheckpoint = new Map(candidates.map(review => [review.checkpointId, review]));
  const baseKey = (review) => review.milestoneId ?? (planned.length <= 1 ? planned[0]?.id ?? '__legacy__' : review.checkpointId);
  // A checkpoint that declares revises_checkpoint_id continues that
  // checkpoint's milestone even when it carries a different milestone id
  // (plans written by 0.16.1-0.16.4 renamed the milestone on every dispatch).
  const chainKey = (review) => {
    let current = review;
    const seen = new Set();
    while (current.revisesCheckpointId && byCheckpoint.has(current.revisesCheckpointId) && !seen.has(current.checkpointId)) {
      seen.add(current.checkpointId);
      current = byCheckpoint.get(current.revisesCheckpointId);
    }
    return baseKey(current);
  };
  for (const review of candidates) {
    // Explicit identities never inherit another milestone's clocks. Legacy
    // unlabelled snapshots retain the single-plan chronology compatibility.
    const key = chainKey(review);
    const group = groups.get(key) ?? [];
    group.push(review);
    groups.set(key, group);
  }
  const selected = [...protectedReviews];
  for (const reviews of groups.values()) {
    const terminal = planned.length <= 1 && reviews.find(review => terminalTaskReview(review, contract)
      && reviews.every(other => other === review
        || compareReviewRecency(review, other) > 0
        || (compareReviewRecency(review, other) < 0
          && projectCompletionStatus(other.projectCompletion) === 'needs_human_acceptance'
          && other.status === 'accepted'
          && (other.deferredGates?.length ?? 0) === 0)));
    selected.push(...(terminal ? [terminal] : effectiveReviewFrontier(reviews)));
  }
  // A status-only phase record ("in_progress", nothing else wrong) is settled
  // by a later accepted checkpoint of the same task, whatever milestone label
  // either carries. Both need a created_at; real failures are never settled.
  // Only a conclusive ordering counts (compareReviewRecency: clocks that
  // agree); contradicting clocks never resolve toward completion.
  return selected.filter((review) => !(review.phaseOnly === true && review.status === 'revise'
    && (review.deferredGates?.length ?? 0) === 0 && Number.isFinite(Date.parse(review.checkpointCreatedAt ?? ''))
    && selected.some((other) => other !== review && other.status === 'accepted' && other.taskId === review.taskId
      && compareReviewRecency(other, review) > 0)));
}

// With several planned milestones a review covers only the milestone it
// names (legacy reviews without one fall back to their checkpoint id), so a
// revision written as checkpoint "cp2" for milestone "cp1" cannot also count
// as milestone cp2. A single-milestone plan is one review chain, as before.
function reviewCoversMilestone(review, milestoneId, plannedCount) {
  if (plannedCount <= 1) return review.milestoneId === milestoneId || review.checkpointId === milestoneId;
  return review.milestoneId != null ? review.milestoneId === milestoneId : review.checkpointId === milestoneId;
}

function acceptedMilestoneIds(devPlan, acceptanceReviews, contract) {
  const effective = selectEffectiveAcceptanceReviews(devPlan, acceptanceReviews, contract);
  const planned = devPlan?.checkpoints ?? [];
  return planned.filter(cp => {
    // Single-plan frontier selection supports legacy revision snapshots, but
    // that does not bind those snapshots to a newly named milestone. Progress
    // needs a durable checkpoint/milestone identity, never just the plan label.
    const reviews = effective.filter(r =>
      reviewCoversMilestone(r, cp.id, planned.length));
    return reviews.length > 0 && reviews.every(r => r.status === 'accepted');
  }).map(cp => cp.id);
}

// A next action that is itself a request for a person to review, accept or
// approve the work, possibly with what to review: "human review", "Await
// human review of the PR", "Human review required", "awaiting review",
// "等待人工验收", "请人工验收登录功能", "等待负责人确认部署". Not a task that
// mentions reviews: "implement the user review form", "实现评论的人工审核功能".
function humanReviewNextAction(value) {
  const action = String(value ?? '').trim().replace(/[.。!！]+$/u, '').trim();
  return /^(?:(?:please\s+)?(?:await(?:ing)?|wait(?:ing)?\s+(?:for|on)|request(?:ing)?|needs?|ready\s+for|pending|requires?)\s+(?:a\s+|the\s+)?(?:(?:human|manual|owner|user|operator)\s+)?|(?:human|manual|owner|user|operator)\s+)(?:review|acceptance|approval|sign[- ]?off|confirmation)(?:\s+(?:is\s+)?(?:required|needed|pending))?(?:\s*(?::|of|for|before|to|on)\b.*|\s*:.*)?$/i.test(action)
    || /^(?:请|等待|待|需要)(?:用户|人工|负责人|业务方|产品)?(?:验收|审核|确认|评审|审批)|^(?:用户|人工|负责人)(?:验收|审核|确认|评审|审批)/.test(action);
}

export function buildFinalJudgement(contract, acceptancePlan, devPlan, checkpoints, acceptanceReviews, context = {}) {
  const reasons = [];
  const nextActions = [];
  const requiredCheckpoints = Array.isArray(devPlan?.checkpoints) ? devPlan.checkpoints.length : 0;
  const checkpointCount = checkpoints?.count ?? 0;
  const allReviews = acceptanceReviews?.reviews ?? [];
  // Checkpoints produced after the planned set are revision/progress snapshots,
  // not additional required milestones. Judge the latest complete set so a
  // resolved historical blocker does not permanently poison the task.
  const effectiveReviews = selectEffectiveAcceptanceReviews(devPlan, acceptanceReviews, contract);
  const reviewCount = effectiveReviews.length;
  const acceptedCount = requiredCheckpoints > 0
    ? devPlan.checkpoints.filter(checkpoint => effectiveReviews.some(review => review.status === 'accepted'
      && (reviewCoversMilestone(review, checkpoint.id, requiredCheckpoints)
        || (requiredCheckpoints === 1 && review.milestoneId == null)))).length
    : effectiveReviews.filter((item) => item.status === 'accepted').length;
  const reviseCount = effectiveReviews.filter((item) => item.status === 'revise').length;
  const blockedCount = effectiveReviews.filter((item) => item.status === 'blocked').length;
  const dispatchStatus = context.dispatchStatus ?? 'unknown';
  const dispatchFailure = context.dispatchFailureClassification ?? null;
  const projectCompletionClaimed = effectiveReviews.some((review) => projectCompletionStatus(review.projectCompletion) === 'accepted');
  // Each continuation is a new milestone, so every earlier milestone keeps an
  // effective review. Whether the task should go on is the newest
  // checkpoint's call: an in-progress status or continuation action that a
  // later checkpoint (of any milestone) followed is settled by that later one.
  // Ambiguous clocks keep both current, so they never resolve toward completion.
  const current = (review) => !effectiveReviews.some((other) => compareReviewRecency(other, review) > 0);
  const boundScopedItem = contract.task_scope === 'scoped_task'
    && typeof contract.project_item?.project === 'string' && Boolean(contract.project_item.project)
    && typeof contract.project_item?.item === 'string' && Boolean(contract.project_item.item);
  // Whether this item must be submitted (see projectItemReviewRequired); a
  // caller that does not say is held to the stricter rule.
  const itemReviewRequired = boundScopedItem && context.projectItemReviewRequired !== false;
  const submission = context.projectItemSubmission;
  const submitters = Array.isArray(context.projectItemSubmitterTaskIds) ? context.projectItemSubmitterTaskIds : [contract.task_id];
  const submittedForThisTask = submitters.includes(submission?.submittedByTaskId)
    // A person's own submission (no task) made after this task was queued.
    || (submission?.submittedByTaskId == null && Boolean(context.taskEnqueuedAt) && String(submission?.submittedAt ?? '') >= String(context.taskEnqueuedAt));
  const boundItemSubmitted = boundScopedItem && submission?.project === contract.project_item.project
    && submission?.item === contract.project_item.item && submittedForThisTask
    && ['pending_review', 'awaiting_owner_decision', 'accepted'].includes(submission?.state);
  const projectCompletionInProgress = effectiveReviews.some((review) => current(review) && projectCompletionStatus(review.projectCompletion) === 'in_progress');
  // A bound item is still being worked on when its newest checkpoint is in
  // progress and names more work. Moving on to the next item, or a submitted
  // item, means this item is done: the parent project's status alone does not
  // keep it running.
  // Only wording about the project's backlog counts ("the next backlog item",
  // "下一个条目"): "the next task in R-02" or "下一项" is more work on this item.
  // Only an unambiguous move-on means this item is done: backlog wording
  // ("the next backlog item", "下一个条目"), or a next action that is nothing
  // but a move to another item of the backlog ("Move on to R-03", "Start
  // R-03", "下一步：R-03"). Anything else that mentions other items ("wait
  // for R-03", "fix UTF-8 handling", "参考 R-01 完成本条目") is more work on
  // this item: when unsure, the item keeps running rather than being closed.
  const backlogIds = new Set((Array.isArray(context.projectBacklogItemIds) ? context.projectBacklogItemIds : []).map((id) => String(id).toUpperCase()));
  const movesToNextItem = (value) => {
    const text = String(value ?? '').trim().replace(/[.。!！]+$/u, '').trim();
    // The whole next action, not a sentence that mentions it ("before the
    // next backlog item, finish the tests" is more work on this item).
    if (/^(?:(?:move\s+on\s+to|proceed\s+to|go\s+to|continue\s+with|start(?:\s+on)?)\s+)?(?:the\s+)?next\s+(?:backlog|project|relay)\s+item$/i.test(text)
      || /^(?:继续|进入|开始|转到|接着)?(?:做)?下一(?:个|条)?(?:条目|待办)$/.test(text)) return true;
    if (!boundScopedItem || !backlogIds.size) return false;
    const match = text.match(/^(?:move\s+on\s+to|proceed\s+to|go\s+to|continue\s+with|start(?:\s+on)?|next\s*:?|下一步\s*[:：]?|转到|开始做?|接着做)\s*(?:item\s+|条目\s*)?([A-Za-z0-9][A-Za-z0-9_.-]*)(?:\s+next)?$/i);
    const target = match?.[1]?.toUpperCase();
    return Boolean(target) && backlogIds.has(target) && target !== contract.project_item.item.toUpperCase();
  };
  const boundItemInProgress = boundScopedItem && !boundItemSubmitted && effectiveReviews.some((review) => current(review)
    && projectCompletionStatus(review.projectCompletion) === 'in_progress'
    && continuationNextAction(review.checkpointNextAction) && !movesToNextItem(review.checkpointNextAction));
  // The newest checkpoint asks a person to review or accept the work: the
  // whole next action is such a request ("human review", "awaiting human
  // acceptance", "等待人工验收"), not a task that mentions reviews ("implement
  // the user review form", "实现评论的人工审核功能").
  const humanReviewRequested = effectiveReviews.some((review) => current(review) && humanReviewNextAction(review.checkpointNextAction));
  // The newest checkpoint does not say it applied the latest amendment.
  // An amendment that arrived after the newest checkpoint was written counts
  // too: the run may have ended before the worker saw it.
  const latestAmendment = Math.max(0, ...(Array.isArray(contract?.amendments) ? contract.amendments : []).map((item) => Number(item.sequence) || 0));
  const newestReviews = effectiveReviews.filter(current);
  const lateAmendment = newestReviews.length > 0 && newestReviews.every((review) => review.amendmentVersion !== latestAmendment) ? latestAmendment : 0;
  const unconfirmedAmendment = Math.max(lateAmendment, ...newestReviews.map((review) => Number(review.amendmentUnconfirmed) || 0));
  // A bound item whose next step is another item is done: listed risks (the
  // plan asks bound workers to keep future project work there) do not keep it
  // running. More work on the item itself still does, submitted or not.
  const explicitContinuationReviews = effectiveReviews.filter((review) => current(review) &&
    !(boundScopedItem && movesToNextItem(review.checkpointNextAction)) &&
    (review.checkpointRisks?.length ?? 0) > 0 && continuationNextAction(review.checkpointNextAction)
  );
  const effectiveResidualRisks = [...new Set(effectiveReviews.flatMap((review) => review.checkpointRisks ?? []))];
  const neededLater = [...new Set(effectiveReviews.filter(current).flatMap((review) => review.laterBoundaries ?? []))];
  // A gate stays open unless a later checkpoint records its action as settled.
  const deferredGateCount = effectiveReviews.reduce((count, review) => count + (review.deferredGates ?? []).filter((gate) =>
    !effectiveReviews.some((other) => compareReviewRecency(other, review) > 0 && (other.settledGateActions ?? []).some((key) => gateSettledBy(gate, key)))).length, 0);
  // A completion claim settles the project only when it is uncontested. When
  // another effective review (another milestone, or one whose clocks are
  // ambiguous) still says in_progress, or an authorization needed now is
  // still missing, the project is not complete: fail closed. A review that a
  // completion claim explicitly revises (revises_checkpoint_id) is superseded
  // by that claim and does not contest it.
  const completionClaims = effectiveReviews.filter((review) => projectCompletionStatus(review.projectCompletion) === 'accepted');
  const revisedByClaim = new Set(completionClaims.map((review) => review.revisesCheckpointId).filter(Boolean));
  const liveReviews = effectiveReviews.filter((review) => !revisedByClaim.has(review.checkpointId));
  // A newer checkpoint that is in progress, or that names unfinished work (a
  // risk and a continuation action), contests an older claim.
  const completionContested = liveReviews.some((review) => current(review)
    && projectCompletionStatus(review.projectCompletion) !== 'accepted'
    && (projectCompletionStatus(review.projectCompletion) === 'in_progress'
      || ((review.checkpointRisks?.length ?? 0) > 0 && continuationNextAction(review.checkpointNextAction))));
  // Revising a review does not authorize what it was waiting for: a needed-now
  // deferred gate on any effective review (revised or not) is still raised by
  // the gate pass, so the completion claim cannot settle the project.
  const projectCompletionAccepted = projectCompletionClaimed && !completionContested && deferredGateCount === 0;
  const acceptedMilestones = acceptedMilestoneIds(devPlan, acceptanceReviews, contract);
  // Count files neither proves acceptance nor distinguishes a repair from a
  // duplicate snapshot. Compare committed milestone acceptance at dispatch.
  const priorAccepted = context.priorAcceptedMilestoneIds;
  const noProgressContinuation = contract.task_scope === 'project' && !projectCompletionAccepted && dispatchStatus === 'completed' &&
    (Array.isArray(priorAccepted)
      ? Number.isInteger(context.priorCheckpointCount) && context.priorCheckpointCount > 0 &&
        !acceptedMilestones.some(id => !priorAccepted.includes(id))
      : Number.isInteger(context.priorCheckpointCount) && context.priorCheckpointCount > 0 &&
        checkpointCount <= context.priorCheckpointCount);
  // An unfinished batch: the only open reviews are status-only phase records
  // (in_progress, nothing failed or blocked), one of them the checkpoint this
  // run was assigned, and the worker exited normally.
  // The id comes from the plan the run was dispatched with (the worker can
  // edit dev_plan.json), and the checkpoint must be that id's own file (a
  // rewritten older file does not count). An operator's acceptance refresh
  // passes no id: no worker ran, so nothing continues from it.
  const assignedCheckpointId = typeof context.assignedCheckpointId === 'string' ? context.assignedCheckpointId : null;
  const unfinishedReviews = effectiveReviews.filter((review) => review.status !== 'accepted');
  const humanReviewAsked = effectiveReviews.some((review) => current(review) && humanReviewNextAction(review.checkpointNextAction));
  // An item review records a verdict once; it is never continued as a batch.
  const batchInProgress = dispatchStatus === 'completed' && blockedCount === 0 && Boolean(assignedCheckpointId) && !humanReviewAsked && !context.itemReview
    && unfinishedReviews.length > 0 && unfinishedReviews.every((review) => review.phaseOnly === true)
    && unfinishedReviews.some((review) => review.checkpointId === assignedCheckpointId && path.basename(String(review.checkpointFile ?? '')) === `${assignedCheckpointId}.json`)
    && !allReviews.some((review) => review.invalidCheckpoint === true) && context.invalidCheckpointBaseline !== true;
  let amendmentOnly = false;
  let outcome = 'needs_revision';
  let batchContinuation = false;

  // A worker can stop after persisting a blocker but before writing a handoff.
  // Use effective reviews, not historical blockers, before permitting recovery.
  if (['runtime_interrupted', 'runtime_blocked', 'failed', 'verify_failed'].includes(dispatchStatus) && blockedCount > 0) {
    outcome = 'blocked';
    reasons.push(`${blockedCount} effective acceptance review(s) block automatic continuation.`);
    nextActions.push('Resolve the recorded human/external blocker before any continuation.');
  } else if (dispatchStatus === 'runtime_interrupted') {
    outcome = 'runtime_interrupted';
    reasons.push(`A recoverable runtime interruption stopped the worker${dispatchFailure?.category ? ` (${dispatchFailure.category})` : ''}.`);
    nextActions.push('Rotate the worker session and resume from the latest durable checkpoint without creating a development revision.');
  } else if (dispatchStatus === 'runtime_blocked') {
    outcome = 'runtime_blocked';
    if (dispatchFailure?.category === 'handoff_scope_required') {
      reasons.push(dispatchFailure.message);
      nextActions.push('Preserve checkpoints; bind a new bounded task to one authoritative backlog item and require independent item review before relaying. Do not requeue this broad task.');
    } else if (['handoff_invalid', 'handoff_progress_invalid', 'handoff_limit_reached'].includes(dispatchFailure?.category)) {
      reasons.push(dispatchFailure.message);
      nextActions.push('Repair the handoff using the checked writer, preserving checkpoint evidence and all external/human gates; do not replay completed work.');
    } else {
      reasons.push('Recoverable runtime interruption retries were exhausted.');
      nextActions.push('Inspect the runtime transport/session failure before resuming the project.');
    }
  } else if (dispatchStatus === 'blocked_preflight') {
    outcome = 'blocked';
    reasons.push('Preflight blocked the task before development dispatch.');
    nextActions.push('Resolve preflight findings and rerun the queue task.');
  } else if (dispatchStatus === 'needs_human_input' && dispatchFailure?.category === 'business_outcome_unsupported') {
    outcome = 'blocked';
    reasons.push('Business outcome enforcement cannot run with this queue configuration: ' + (dispatchFailure.message ?? dispatchFailure.reason ?? 'unsupported configuration') + '.');
    nextActions.push('Disable the task worktree or set the outcome mode to shadow, then rerun the queue task.');
  } else if (dispatchStatus === 'needs_human_input' && dispatchFailure?.category === 'source_impact_record_missing') {
    outcome = 'blocked';
    reasons.push('The source-impact record for the selected business batch is missing after enrollment; the runner will not re-baseline from current sources on its own.');
    nextActions.push(dispatchFailure.message ?? 'Restore the source-impact record, or review the sources and remove the enrollment marker to re-baseline.');
  } else if (dispatchStatus === 'needs_human_input' && dispatchFailure?.category === 'business_replan_required') {
    outcome = 'blocked';
    reasons.push('Registered business batches are exhausted or require operator replanning; the original project scope is not complete.');
    nextActions.push('Select and register the next eligible original business flow with an independent outcome contract, or retain explicit blockers. Do not create recursive support work or retry a development dispatch.');
  } else if (dispatchStatus === 'needs_human_input') {
    outcome = 'blocked';
    reasons.push('Development dispatch reached a blocker that requires human action.');
    nextActions.push('Resolve the human/device/environment blocker before any retry.');
  } else if (['worktree_failed', 'runtime_error'].includes(dispatchStatus)) {
    outcome = 'blocked';
    reasons.push(`Task infrastructure failed with status ${dispatchStatus}.`);
    nextActions.push('Inspect the run artifact and fix the local runner or worktree blocker.');
  } else if (dispatchStatus === 'verify_failed') {
    outcome = 'needs_revision';
    reasons.push('Development dispatch completed, but configured verification failed.');
    nextActions.push('Revise the development result until configured verification passes.');
  } else if (dispatchStatus === 'failed') {
    outcome = 'needs_revision';
    reasons.push('Development dispatch failed.');
    nextActions.push('Inspect dispatcher output and rerun development.');
  } else if (checkpointCount === 0) {
    outcome = 'needs_revision';
    reasons.push('No development checkpoints were recorded.');
    nextActions.push('Write at least one checkpoint with summary, verification, blockers, and risks.');
  } else if (reviewCount === 0) {
    outcome = 'needs_revision';
    reasons.push('No acceptance reviews were recorded.');
    nextActions.push('Run acceptance review against the produced checkpoints.');
  } else if (blockedCount > 0) {
    outcome = 'blocked';
    reasons.push(`${blockedCount} acceptance review(s) are blocked.`);
    nextActions.push('Resolve blockers or request the required human/external input.');
  } else if (allReviews.some(review => review.invalidCheckpoint === true) || context.invalidCheckpointBaseline === true) {
    outcome = 'needs_revision';
    reasons.push('Invalid checkpoint evidence or unknown pre-dispatch baseline prevents automatic acceptance.');
    nextActions.push('Repair invalid records and explicitly revise from a validated baseline; unknown history is not new accepted progress.');
  } else if (batchInProgress) {
    // The run's own checkpoint says the batch is still in progress and
    // nothing failed: continue it (with the continuation guards that stop a
    // run that made no progress), instead of waiting for a person to revise.
    outcome = 'project_in_progress';
    batchContinuation = true;
    reasons.push(`The current batch is in progress (checkpoint ${assignedCheckpointId}); continuing automatically.`);
    nextActions.push('Continue the batch from the current state and update this run\'s checkpoint; mark it ready_for_acceptance when the batch is complete and verified.');
  } else if (reviseCount > 0) {
    outcome = 'needs_revision';
    reasons.push(`${reviseCount} acceptance review(s) require development revision.`);
    for (const review of effectiveReviews.filter(x => x.invalidRevisionCoverage)) {
      reasons.push('Checkpoint ' + review.checkpointId + ': ' + review.revisionCoverageErrors.join('; '));
    }
    nextActions.push('Revise development output using acceptance feedback, then produce a new checkpoint.');
  } else if (acceptedCount < Math.max(requiredCheckpoints, 1)) {
    outcome = 'needs_revision';
    reasons.push(`Accepted checkpoints (${acceptedCount}) do not cover required checkpoints (${Math.max(requiredCheckpoints, 1)}).`);
    // An accepted checkpoint whose milestone_id names no planned milestone
    // covers nothing: say which label to use instead of leaving a count.
    const plannedIds = Array.isArray(devPlan?.checkpoints) ? devPlan.checkpoints.map((checkpoint) => checkpoint?.id).filter(Boolean) : [];
    const mislabelled = effectiveReviews.filter((review) => review.status === 'accepted' && review.milestoneId != null && !plannedIds.includes(review.milestoneId));
    for (const review of mislabelled) {
      reasons.push(`Checkpoint ${review.checkpointId} is accepted but its milestone_id "${review.milestoneId}" is not a planned milestone (${plannedIds.join(', ') || 'none'}).`);
    }
    nextActions.push(mislabelled.length && plannedIds.length === 1
      ? `Write the next checkpoint with milestone_id "${plannedIds[0]}" (the planned milestone), copying checkpoint_schema from the development plan.`
      : 'Complete and review the remaining planned checkpoints.');
  } else if (noProgressContinuation) {
    outcome = 'needs_revision';
    reasons.push('Project dispatch produced no new committed and accepted milestone.');
    nextActions.push('Select and commit a concrete next batch before automatic continuation.');
  } else if (humanReviewRequested && !projectCompletionAccepted && deferredGateCount === 0) {
    // Neither finished silently nor continued: the worker asked for a person.
    outcome = 'ready_for_human_review';
    reasons.push('The latest checkpoint asks for a human review or acceptance.');
    nextActions.push('Review the latest checkpoint: approve the task if it is done, or request changes.');
  } else if (itemReviewRequired && !boundItemSubmitted && !boundItemInProgress && explicitContinuationReviews.length === 0 && deferredGateCount === 0) {
    // Stage acceptance cannot silently replace independent item submission.
    outcome = 'needs_revision';
    reasons.push(`Bound item ${contract.project_item.item} has no current independent review submission from this task.`);
    nextActions.push(`Submit this item's completed evidence with project-item-submit --project ${contract.project_item.project} --item ${contract.project_item.item}; do not replay accepted work or approve the parent project.`);
  } else if ((contract.task_scope === 'project' || (!boundScopedItem && projectCompletionInProgress) || boundItemInProgress || explicitContinuationReviews.length > 0 || deferredGateCount > 0) && !projectCompletionAccepted) {
    outcome = 'project_in_progress';
    reasons.push('The latest milestone is accepted, but the project terminal contract is not accepted.');
    if (projectCompletionInProgress) reasons.push('The latest effective checkpoint explicitly marks project completion as in_progress.');
    if (explicitContinuationReviews.length > 0) reasons.push(`${explicitContinuationReviews.length} accepted checkpoint(s) record unresolved risks and an explicit continuation action.`);
    if (deferredGateCount > 0) reasons.push(`${deferredGateCount} deferred authorization gate(s) remain and must be materialized as waiting gates when no unrelated safe work is actionable.`);
    nextActions.push('Reread the authoritative project ledger and continue with the next safe actionable backlog item, or wait on a structured authorization gate.');
  } else if (contract.requires_human_gate || unconfirmedAmendment) {
    outcome = 'ready_for_human_review';
    amendmentOnly = !contract.requires_human_gate && !humanReviewRequested &&
      newestReviews.length === 1 && newestReviews[0].checkpointId === assignedCheckpointId &&
      newestReviews[0].status === 'accepted' && !newestReviews[0].invalidAmendment;
    if (unconfirmedAmendment) {
      reasons.push(`The work is accepted, but its latest checkpoint does not confirm amendment ${unconfirmedAmendment} (amendment_version): a person should check the amendment was applied.`);
      nextActions.push(`Check that amendment ${unconfirmedAmendment} was applied; approve, or request changes naming what is missing.`);
    }
    if (contract.requires_human_gate) reasons.push('All reviewed checkpoints are accepted, and the task contract requires a human gate.');
    nextActions.push('Present the artifacts to the human reviewer before apply/send/publish/destructive action.');
  } else {
    outcome = 'ready_to_apply';
    reasons.push('All reviewed checkpoints are accepted and no human gate is required by the task contract.');
    nextActions.push('Proceed with the configured local apply/report step if one exists.');
  }
  // Project records changed during this run outside the review path (an item
  // accepted or decided, a reconciliation cleared): a person confirms first.
  const integrityIssues = Array.isArray(context.integrityIssues) ? context.integrityIssues : [];
  // A project item review that ended without recording its verdict did not
  // do its job, whatever its checkpoint says.
  if (context.reviewVerdictMissing && ['ready_to_apply', 'project_in_progress', 'ready_for_human_review'].includes(outcome)) {
    outcome = 'needs_revision';
    reasons.push('The review recorded no verdict (project-item-review was not run, or was refused).');
    nextActions.splice(0, nextActions.length, 'Run the review again (requeue this task), or submit the item again with --replace.');
  }
  // Whatever else the run did, a person checks project record changes made
  // outside the review path first (a failed run would otherwise retry on top
  // of them, and the next run would take them as its baseline).
  if (integrityIssues.length) {
    if (!['ready_for_human_review', 'blocked'].includes(outcome)) outcome = 'ready_for_human_review';
    reasons.push(...integrityIssues.map((issue) => `During this run ${issue}, outside the review and decision path.`));
    nextActions.unshift('Check these project record changes; undo any that were not legitimate, then approve or request changes.');
  }

  return {
    version: 1,
    task_id: contract.task_id,
    generated_by: 'deterministic_final_judge_v1',
    outcome,
    ...(amendmentOnly && !integrityIssues.length && outcome === 'ready_for_human_review' ? { pending_amendment: unconfirmedAmendment } : {}),
    ...(batchContinuation && outcome === 'project_in_progress' ? { batch_in_progress: assignedCheckpointId } : {}),
    ...(integrityIssues.length ? { integrity_issues: integrityIssues } : {}),
    risk_level: contract.risk_level,
    requires_human_gate: contract.requires_human_gate,
    dispatch_status: dispatchStatus,
    invalid_checkpoint_baseline: context.invalidCheckpointBaseline === true,
    no_progress_continuation: noProgressContinuation && outcome === 'needs_revision',
    no_progress_accepted_milestone_baseline: noProgressContinuation
      ? (Array.isArray(priorAccepted) ? priorAccepted : acceptedMilestones) : null,
    no_progress_plan_baseline: noProgressContinuation && Number.isInteger(context.priorPlannedCheckpointCount)
      ? context.priorPlannedCheckpointCount : null,
    reasons,
    next_actions: nextActions,
    sources: {
      task_contract: 'task_contract.json',
      acceptance_plan: 'acceptance_plan.json',
      dev_plan: 'dev_plan.json',
      checkpoints_dir: 'checkpoints/',
      reviews_dir: 'reviews/'
    },
    coverage: {
      planned_checkpoints: requiredCheckpoints,
      produced_checkpoints: checkpointCount,
      reviews: reviewCount,
      historical_reviews: allReviews.length,
      effective_review_ids: effectiveReviews.map((review) => review.checkpointId),
      terminal_lock: effectiveReviews.some((review) => terminalTaskReview(review, contract)),
      accepted: acceptedCount,
      revise: reviseCount,
      blocked: blockedCount,
      deferred_gates: deferredGateCount,
      explicit_continuations: explicitContinuationReviews.length,
      rubric_items: Array.isArray(acceptancePlan?.rubric) ? acceptancePlan.rubric.length : 0,
      automation_suggestions: Array.isArray(acceptancePlan?.automation) ? acceptancePlan.automation.length : 0
    },
    residual_risks: [
      ...(contract.requires_human_gate ? ['Human gate still required before external or high-risk action.'] : []),
      ...(context.verificationFailed ? ['Configured verification has failing commands.'] : []),
      ...neededLater.map((item) => `Needed later, not authorized by this acceptance: ${item}.`),
      ...(Number(context.pendingReconciliation) > 0 ? [`${context.pendingReconciliation} amendment(s) to the project are not yet reflected in its files (update them, then project-reconcile).`] : []),
      ...effectiveResidualRisks
    ],
    ...(neededLater.length ? { later_boundaries: neededLater } : {}),
    created_at: new Date().toISOString()
  };
}

// This task and the tasks it revises (each revision gets a new id).
async function taskRevisionLineage(root, queue, task) {
  const ids = [task.id];
  let parent = task.revisionOf ?? null;
  while (parent && !ids.includes(parent) && ids.length < 50) {
    ids.push(parent);
    let found = null;
    for (const subdir of RELAY_TASK_SUBDIRS) {
      found = await readJson(path.join(queueSubdirFor(root, queue, subdir), `${safeTaskId(parent)}.json`)).catch(() => null);
      if (found) break;
    }
    parent = found?.revisionOf ?? null;
  }
  return ids;
}

export async function writeFinalJudgement(root, queue, task, taskContract, acceptancePlan, devPlan, checkpoints, acceptanceReviews, context = {}) {
  if (!taskContract?.contract || !acceptancePlan?.plan || !devPlan?.plan) return null;
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const file = path.join(dir, 'final_judgement.json');
  // Amendments that arrived during the run count against the newest checkpoint.
  const contract = await mergeLiveAmendments(root, queue, task.id, taskContract.contract, 'supplemental_requirements').catch(() => taskContract.contract);
  // Acceptance refresh has no live run context: resolve the same durable
  // submission rather than treating an already submitted item as missing.
  if (context.projectItemSubmission === undefined && task.projectId && task.backlogItemId && !task.itemReview) {
    const entry = (await projectItemReviews(root, task.projectId).catch(() => []))
      .find((item) => item.item === String(task.backlogItemId));
    context = { ...context, projectItemSubmission: entry ? { project: task.projectId, item: entry.item, state: entry.state, submittedByTaskId: entry.submittedByTaskId, submittedAt: entry.submittedAt ?? null } : null };
  }
  // A submission counts for this task when this task or an earlier round of
  // it (a revision has a new id) made it, or a person did after the task was
  // queued.
  if (context.projectItemSubmitterTaskIds === undefined && task.projectId && task.backlogItemId && !task.itemReview) {
    context = { ...context, projectItemSubmitterTaskIds: await taskRevisionLineage(root, queue, task).catch(() => [task.id]), taskEnqueuedAt: task.enqueuedAt ?? null };
  }
  if (context.projectBacklogItemIds === undefined && task.projectId && task.backlogItemId && !task.itemReview) {
    const spec = await readJson(projectConfigPathFor(root, normalizeProjectId(task.projectId))).catch(() => null);
    const rows = spec ? await relayBacklogItems(root, spec).catch(() => null) : null;
    context = { ...context, projectBacklogItemIds: (rows ?? []).map((item) => item.id).filter((id) => id != null) };
  }
  if (context.projectItemReviewRequired === undefined && task.projectId && task.backlogItemId && !task.itemReview) {
    context = { ...context, projectItemReviewRequired: await projectItemReviewRequired(root, normalizeProjectId(task.projectId), task.backlogItemId).catch(() => true) };
  }
  const judgement = buildFinalJudgement(
    contract,
    acceptancePlan.plan,
    devPlan.plan,
    checkpoints,
    acceptanceReviews,
    context
  );
  const fenced = context.fence === true ? await checkpointFenceEventsSinceSeal(dir).catch(() => acceptanceReviews?.fencedCheckpoints ?? []) : [];
  if (fenced.length) {
    judgement.fenced_checkpoints = fenced;
    judgement.residual_risks = [...(judgement.residual_risks ?? []),
      `Checkpoint fence: ${fenced.map((item) => `${item.file} ${item.action} (${item.reason})`).join('; ')}.${fenced.some((item) => ['restored', 'quarantined'].includes(item.action)) ? ' The worker of an earlier run may still be running.' : ''}`];
  }
  // What this run left behind is now the evidence of record: seal it, and
  // the id it was assigned but did not write (before the judgement is
  // written, so a seal failure is recorded in it).
  const assigned = devPlan.plan.checkpoint_schema?.checkpoint_id;
  // Seal what this judgement read, not what is on disk now (a worker still
  // writing must not have its bytes sealed unjudged).
  const reviewed = reviewedCheckpointDigests(acceptanceReviews);
  judgement.evidence_digest = acceptanceEvidenceDigest(contract, acceptancePlan.plan, devPlan.plan, reviewed);
  if ((context.fence === true || context.sealReviewed === true) && devPlan.checkpointsDir) await sealCheckpoints(dir, path.join(root, devPlan.checkpointsDir), { assignedFile: context.fence === true && assigned ? `${assigned}.json` : null, runId: context.runId ?? task.runId ?? null, reviewed, reviewedBytes: acceptanceReviews?.reviewedBytes ?? null })
    .catch((error) => { judgement.fence_error = error instanceof Error ? error.message : String(error); });
  await writeJson(file, judgement);
  return {
    judgement,
    file: path.relative(root, file)
  };
}

function queueStatusFromFinalJudgement(currentStatus, finalJudgement) {
  if (!finalJudgement?.judgement) return currentStatus;
  const outcome = finalJudgement.judgement.outcome;
  // Carry the recovery veto through to queue placement, not just the report.
  if (['runtime_interrupted', 'runtime_blocked', 'failed', 'verify_failed'].includes(currentStatus) && outcome === 'blocked') return 'needs_human_input';
  if (currentStatus !== 'completed') return currentStatus;
  if (outcome === 'ready_to_apply') return currentStatus;
  if (outcome === 'project_in_progress') return outcome;
  if (outcome === 'runtime_interrupted') return outcome;
  if (outcome === 'runtime_blocked') return outcome;
  if (outcome === 'ready_for_human_review') return outcome;
  return outcome;
}

function revisionActionFromReview(review) {
  const actions = [];
  for (const item of review.failed ?? []) {
    actions.push({
      checkpoint_id: review.checkpoint_id,
      source: 'acceptance_review.failed',
      check: item.check ?? 'unknown',
      evidence: item.evidence ?? null,
      suggested_fix: item.suggested_fix ?? 'Revise the checkpoint until this acceptance check passes.',
      ...(item.critic ? { critic: item.critic } : {}),
      ...(item.critic_source ? { critic_source: item.critic_source } : {}),
      ...(item.critic_focus ? { critic_focus: item.critic_focus } : {}),
      ...(Array.isArray(item.required_evidence) ? { required_evidence: item.required_evidence } : {}),
      ...(Array.isArray(item.missing_evidence) ? { missing_evidence: item.missing_evidence } : {}),
      ...(Array.isArray(item.next_development_goals) ? { next_development_goals: item.next_development_goals } : {}),
      ...(Array.isArray(item.evidence_results) ? { evidence_results: item.evidence_results } : {})
    });
  }
  for (const item of review.blocked ?? []) {
    actions.push({
      checkpoint_id: review.checkpoint_id,
      source: 'acceptance_review.blocked',
      check: typeof item === 'object' && item !== null ? item.check ?? 'blocker' : 'blocker',
      evidence: typeof item === 'string' ? item : JSON.stringify(item),
      suggested_fix: typeof item === 'object' && item !== null
        ? item.suggested_fix ?? 'Resolve this blocker or request the required human/external input before the next checkpoint.'
        : 'Resolve this blocker or request the required human/external input before the next checkpoint.',
      ...(typeof item === 'object' && item !== null && item.critic ? { critic: item.critic } : {}),
      ...(typeof item === 'object' && item !== null && item.critic_source ? { critic_source: item.critic_source } : {}),
      ...(typeof item === 'object' && item !== null && item.critic_focus ? { critic_focus: item.critic_focus } : {}),
      ...(typeof item === 'object' && item !== null && Array.isArray(item.required_evidence) ? { required_evidence: item.required_evidence } : {}),
      ...(typeof item === 'object' && item !== null && Array.isArray(item.missing_evidence) ? { missing_evidence: item.missing_evidence } : {}),
      ...(typeof item === 'object' && item !== null && Array.isArray(item.next_development_goals) ? { next_development_goals: item.next_development_goals } : {}),
      ...(typeof item === 'object' && item !== null && Array.isArray(item.evidence_results) ? { evidence_results: item.evidence_results } : {})
    });
  }
  if (actions.length === 0 && review.status !== 'accepted') {
    actions.push({
      checkpoint_id: review.checkpoint_id,
      source: 'acceptance_review.status',
      check: 'review_status',
      evidence: `Review status is ${review.status ?? 'unknown'}.`,
      suggested_fix: 'Inspect the acceptance review and produce a revised checkpoint.'
    });
  }
  return actions;
}

// The reviews the final judgement actually used: superseded historical
// reviews (an old cp1 failure a later checkpoint fixed) are not goals.
function effectiveRevisionReviewFiles(contract, devPlan, finalJudgement, acceptanceReviews) {
  const reviews = Array.isArray(acceptanceReviews?.reviews) ? acceptanceReviews.reviews : null;
  if (!reviews) return acceptanceReviews?.files ?? [];
  const judged = finalJudgement?.judgement?.coverage?.effective_review_ids;
  const effective = Array.isArray(judged)
    ? reviews.filter((review) => judged.includes(review.checkpointId))
    : selectEffectiveAcceptanceReviews(devPlan, acceptanceReviews, contract);
  return effective.map((review) => review.file).filter(Boolean);
}

async function buildRevisionRequest(root, contract, acceptancePlan, devPlan, finalJudgement, acceptanceReviews) {
  const actions = [];
  const effectiveFiles = effectiveRevisionReviewFiles(contract, devPlan, finalJudgement, acceptanceReviews);
  for (const file of effectiveFiles) {
    try {
      const review = await readJson(path.join(root, file));
      if (review.status !== 'accepted') actions.push(...revisionActionFromReview(review));
    } catch (err) {
      actions.push({
        checkpoint_id: 'unknown',
        source: 'acceptance_review.read_error',
        check: 'review_artifact_readable',
        evidence: `${file}: ${err instanceof Error ? err.message : String(err)}`,
        suggested_fix: 'Regenerate the acceptance review artifact before retrying development.'
      });
    }
  }

  // The judgement's reasons are why revision is needed (e.g. a required
  // checkpoint is not covered); they are always goals, not only a fallback.
  for (const reason of finalJudgement.judgement.reasons ?? []) {
    actions.push({
      checkpoint_id: null,
      source: 'final_judgement.reason',
      check: 'final_judgement',
      evidence: reason,
      suggested_fix: (finalJudgement.judgement.next_actions ?? [])[0] ?? 'Revise development output and produce a new checkpoint.'
    });
  }

  return {
    version: 1,
    task_id: contract.task_id,
    generated_by: 'deterministic_revision_request_v1',
    source_final_judgement: 'final_judgement.json',
    source_acceptance_reviews: acceptanceReviews?.files ?? [],
    effective_acceptance_reviews: effectiveFiles,
    risk_level: contract.risk_level,
    requires_human_gate: contract.requires_human_gate,
    status: 'requested',
    summary: 'Development must revise the result and produce a new checkpoint for acceptance review.',
    revision_goals: actions,
    carry_forward: {
      acceptance_rubric: (acceptancePlan.rubric ?? []).map((item) => item.id),
      planned_checkpoint_ids: (devPlan.checkpoints ?? []).map((item) => item.id),
      blocked_actions: contract.constraints?.blocked_actions ?? []
    },
    next_checkpoint: {
      suggested_id: `cp${Math.max((acceptanceReviews?.count ?? 0) + 1, 2)}`,
      required_status: 'ready_for_acceptance',
      required_fields: ['summary', 'files_changed', 'verification', 'blockers', 'risks', 'next_action']
    },
    created_at: new Date().toISOString()
  };
}

export async function writeRevisionRequest(root, queue, task, taskContract, acceptancePlan, devPlan, finalJudgement, acceptanceReviews) {
  if (finalJudgement?.judgement?.outcome !== 'needs_revision') return null;
  if (!taskContract?.contract || !acceptancePlan?.plan || !devPlan?.plan) return null;
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const file = path.join(dir, 'revision_request.json');
  const request = await buildRevisionRequest(root, taskContract.contract, acceptancePlan.plan, devPlan.plan, finalJudgement, acceptanceReviews);
  await writeJson(file, request);
  return {
    request,
    file: path.relative(root, file)
  };
}

async function listJson(dir) {
  try {
    return (await readdir(dir)).filter((f) => f.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

// A paused queue takes no task: requests still queue, and the runner (a
// scheduler tick, a route wrapper, run-queue) returns 'paused' before it
// locks the queue, and again once it holds the lock. A task already running
// is left to finish; queue-pause --wait waits for its runner. Meant for
// upgrades and maintenance.
function queuePauseFile(root, queue) {
  return path.join(queueDirFor(root, queue), 'paused.json');
}

export async function readQueuePause(root, queue) {
  const pause = await readJson(queuePauseFile(root, normalizeLoopId(queue))).catch((error) => error?.code === 'ENOENT' ? null : { pausedAt: null, reason: 'unreadable pause file' });
  return pause && typeof pause === 'object' ? pause : null;
}

async function queuePauseFields(root, queue) {
  const pause = await readQueuePause(root, queue);
  return pause ? { paused: true, pausedAt: pause.pausedAt ?? null, pauseReason: pause.reason ?? null } : { paused: false };
}

export async function queuePause(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  await ensureQueueDirs(root, normalized);
  const existing = await readQueuePause(root, normalized);
  const pause = existing ?? { version: 1, pausedAt: new Date().toISOString(), reason: options.reason ? String(options.reason) : null };
  if (!existing) await writeJson(queuePauseFile(root, normalized), pause);
  let status = await queueStatus(root, normalized);
  // A task runs only while a live runner holds the queue lock (a runner that
  // took the lock before the pause file landed, or is between tasks, also
  // holds it). A task left in active/ by a runner that died is not running:
  // it is recovered when the queue resumes, so --wait does not wait for it.
  let runnerLive = (await queueLockState(root, normalized, Date.now())).held;
  let timedOut = false;
  if (options.wait) {
    const deadline = Date.now() + (options.timeoutMs ?? 60 * 60 * 1000);
    const pollMs = options.pollMs ?? 2000;
    while (runnerLive) {
      if (Date.now() >= deadline) { timedOut = true; break; }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      status = await queueStatus(root, normalized);
      runnerLive = (await queueLockState(root, normalized, Date.now())).held;
    }
  }
  const active = runnerLive ? status.active : 0;
  const orphaned = runnerLive ? 0 : status.active;
  return { queue: normalized, paused: true, alreadyPaused: Boolean(existing), pausedAt: pause.pausedAt, reason: pause.reason ?? null, active, ...(orphaned ? { orphaned } : {}), runnerLive, queued: status.queued, waited: Boolean(options.wait), timedOut };
}

export async function queueResume(root, queue) {
  const normalized = normalizeLoopId(queue);
  const existing = await readQueuePause(root, normalized);
  await rm(queuePauseFile(root, normalized), { force: true });
  // The operator's resume also ends a wait for the worker's usage limit.
  const hold = await readProviderHold(root, normalized).catch(() => null);
  await rm(providerHoldPath(root, normalized), { force: true });
  // The task that hit the limit runs again from the next tick too, instead of
  // waiting for the reset it was parked for.
  let limitedTaskRetry = null;
  if (hold?.taskId) await withGateLock(root, normalized, async () => {
    const found = await findTaskFile(root, normalized, String(hold.taskId), ['failed']);
    if (!found) return;
    const task = await readJson(found.file);
    if (task.status !== 'runtime_blocked' || task.runtimeInterruption?.category !== 'provider_usage_limit' || !(Date.parse(task.runtimeBlockedRetryAt ?? '') > Date.now())) return;
    const at = new Date().toISOString();
    await writeJson(found.file, { ...task, runtimeBlockedRetryAt: at });
    await updateRuntimeRetryIndex(root, normalized, (tasks) => { tasks[task.id] = at; });
    limitedTaskRetry = 'next_tick';
  }).catch((error) => { limitedTaskRetry = `failed: ${error.message}`; });
  const status = await queueStatus(root, normalized);
  return { queue: normalized, paused: false, wasPaused: Boolean(existing), pausedAt: existing?.pausedAt ?? null, ...(hold ? { providerHoldCleared: hold.until } : {}), ...(limitedTaskRetry ? { limitedTaskRetry } : {}), queued: status.queued };
}

export async function queueStatus(root, queue, options = {}) {
  normalizeLoopId(queue);
  await ensureQueueDirs(root, queue);
  await reconcileProjectGates(root, { queue });
  const activeFiles = await listJson(queueSubdirFor(root, queue, 'active'));
  const lock = await readQueueLock(root, queue);
  const lockOwnerAlive = queueLockOwnerAlive(lock);
  const waitingTasks = [];
  const quarantinedWaiting = [];
  for (const file of await listJson(queueSubdirFor(root, queue, 'waiting'))) {
    const waitingFile = path.join(queueSubdirFor(root, queue, 'waiting'), file);
    let task;
    try {
      task = await readJson(waitingFile);
      if (!task || typeof task !== 'object' || Array.isArray(task)) throw new Error('waiting task is not a JSON object');
    } catch (error) {
      // Resolved or moved since the listing.
      if (error?.code === 'ENOENT') continue;
      // Writes are atomic, so an unparsable waiting file is corrupt: move it
      // aside like an unreadable inbox/active file instead of failing every
      // scheduler tick and drain on it.
      const quarantined = await quarantineQueueFile(root, queue, waitingFile, `unreadable waiting task: ${error instanceof Error ? error.message : String(error)}`);
      if (quarantined) quarantinedWaiting.push({ file: path.relative(root, waitingFile), quarantined });
      continue;
    }
    waitingTasks.push({
      taskId: task.id,
      status: task.status,
      waitId: task.parked?.wait_id ?? task.waitingGateId ?? null,
      waitKind: task.parked?.kind ?? task.waitKind ?? (task.status === 'waiting_for_human' ? 'human_input' : null),
      displayState: task.parked ? parkedDisplayState(task.parked) : task.status,
      parkedAt: task.parked?.parked_at ?? task.waitingSince ?? null,
      reminderCount: Number(task.parked?.reminder_count ?? 0),
      escalationCount: Number(task.parked?.escalation_count ?? 0),
      authorizationState: task.parked?.authorization?.state ?? null,
      actionExecuted: Boolean(task.parked?.execution_boundary?.action_executed)
    });
  }
  const failedFiles = await listJson(queueSubdirFor(root, queue, 'failed'));
  // Reading every stopped task is for people (queue-status), not for every
  // scheduler tick.
  const failedStates = {};
  const retryScheduled = [];
  for (const file of options.details ? failedFiles : []) {
    const stopped = await readJson(path.join(queueSubdirFor(root, queue, 'failed'), file)).catch(() => null);
    const status = stopped?.status ?? 'unknown';
    failedStates[status] = (failedStates[status] ?? 0) + 1;
    // Stopped by runtime interruptions, but retried by the scheduler later.
    if (stopped?.runtimeBlockedRetryAt) retryScheduled.push({ taskId: stopped.id, title: stopped.title ?? null, retryAt: stopped.runtimeBlockedRetryAt, retry: stopped.runtimeBlockedRetries ?? null });
  }
  return {
    queue,
    queued: (await listJson(queueSubdirFor(root, queue, 'inbox'))).length,
    active: activeFiles.length,
    waiting: waitingTasks.length,
    waitingStates: waitingTasks.reduce((counts, task) => ({ ...counts, [task.displayState]: (counts[task.displayState] ?? 0) + 1 }), {}),
    waitingTasks,
    ...(quarantinedWaiting.length ? { quarantinedWaiting } : {}),
    done: (await listJson(queueSubdirFor(root, queue, 'done'))).length,
    failed: failedFiles.length,
    // What the stopped tasks wait for: a review, an answer, or a fix.
    ...(options.details ? { failedStates, ...(retryScheduled.length ? { retryScheduled } : {}) } : {}),
    canceled: (await listJson(queueSubdirFor(root, queue, 'canceled'))).length,
    runs: (await listJson(queueSubdirFor(root, queue, 'runs'))).length,
    ...(await queuePauseFields(root, queue)),
    // Waiting for the worker's provider limit to reset (all tasks).
    ...(await readProviderHold(root, queue).then((hold) => hold ? { providerHoldUntil: hold.until } : {}, () => ({}))),
    locked: Boolean(lock && Date.parse(lock.expiresAt) > Date.now() && lockOwnerAlive),
    lockExpiresAt: lock?.expiresAt ?? null,
    lockPid: lock?.pid ?? null,
    lockOwnerAlive
  };
}

const DEFAULT_QUEUE_SCHEDULER = {
  initialIntervalMs: 10 * 60 * 1000,
  minIntervalMs: 60 * 1000,
  maxIntervalMs: 4 * 60 * 60 * 1000,
  speedupFactor: 0.5,
  backoffFactor: 2,
  idleBackoffFactor: 2,
  humanGateBackoffFactor: 3,
  longRunHeadroomFactor: 1.25,
  jitterMs: 0
};

const DEFAULT_QUEUE_PROGRESS_REPORT = {
  enabled: true,
  minIntervalMs: 30 * 60 * 1000,
  idleIntervalMs: 4 * 60 * 60 * 1000,
  notifyOnFailure: true,
  notifyOnHumanGate: true,
  notifyOnCompletion: true,
  notifyOnStatusChange: true,
  notifyWhenNotDue: false
};

function parseScheduleDurationMs(value, label) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} must be a positive duration.`);
    return Math.round(value);
  }
  const text = String(value).trim();
  const match = text.match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/);
  if (!match) throw new Error(`${label} must be a positive duration.`);
  const amount = Number.parseFloat(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error(`${label} must be a positive duration.`);
  const unit = match[2] ?? 'ms';
  const multipliers = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000
  };
  return Math.round(amount * multipliers[unit]);
}

function parseOptionalFactor(value, label) {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive number.`);
  }
  return value;
}

function normalizeSchedulerPolicy(input = {}) {
  const source = input ?? {};
  const policy = {
    ...DEFAULT_QUEUE_SCHEDULER,
    ...source
  };
  policy.initialIntervalMs = parseScheduleDurationMs(
    source.initialIntervalMs ?? source.initialInterval ?? DEFAULT_QUEUE_SCHEDULER.initialIntervalMs,
    'scheduler.initialInterval'
  );
  policy.minIntervalMs = parseScheduleDurationMs(
    source.minIntervalMs ?? source.minInterval ?? DEFAULT_QUEUE_SCHEDULER.minIntervalMs,
    'scheduler.minInterval'
  );
  policy.maxIntervalMs = parseScheduleDurationMs(
    source.maxIntervalMs ?? source.maxInterval ?? DEFAULT_QUEUE_SCHEDULER.maxIntervalMs,
    'scheduler.maxInterval'
  );
  policy.jitterMs = source.jitterMs ?? source.jitter ?? DEFAULT_QUEUE_SCHEDULER.jitterMs;
  policy.jitterMs = policy.jitterMs === 0 ? 0 : parseScheduleDurationMs(policy.jitterMs, 'scheduler.jitter');
  for (const key of ['speedupFactor', 'backoffFactor', 'idleBackoffFactor', 'humanGateBackoffFactor', 'longRunHeadroomFactor']) {
    policy[key] = parseOptionalFactor(policy[key], `scheduler.${key}`);
  }
  if (policy.minIntervalMs > policy.maxIntervalMs) {
    throw new Error('scheduler.minInterval must be less than or equal to scheduler.maxInterval.');
  }
  policy.initialIntervalMs = clamp(policy.initialIntervalMs, policy.minIntervalMs, policy.maxIntervalMs);
  delete policy.progressReport;
  return policy;
}

function parseOptionalBoolean(value, label) {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean.`);
  return value;
}

function normalizeProgressReportPolicy(input = {}) {
  const source = input ?? {};
  if (typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('scheduler.progressReport must be an object.');
  }
  const policy = {
    ...DEFAULT_QUEUE_PROGRESS_REPORT,
    ...source
  };
  policy.minIntervalMs = parseScheduleDurationMs(
    source.minIntervalMs ?? source.minInterval ?? DEFAULT_QUEUE_PROGRESS_REPORT.minIntervalMs,
    'scheduler.progressReport.minInterval'
  );
  policy.idleIntervalMs = parseScheduleDurationMs(
    source.idleIntervalMs ?? source.idleInterval ?? DEFAULT_QUEUE_PROGRESS_REPORT.idleIntervalMs,
    'scheduler.progressReport.idleInterval'
  );
  for (const key of ['enabled', 'notifyOnFailure', 'notifyOnHumanGate', 'notifyOnCompletion', 'notifyOnStatusChange', 'notifyWhenNotDue']) {
    policy[key] = parseOptionalBoolean(policy[key], `scheduler.progressReport.${key}`) ?? policy[key];
  }
  return policy;
}

function validateQueueSchedulerConfig(scheduler) {
  if (typeof scheduler !== 'object' || scheduler === null || Array.isArray(scheduler)) {
    throw new Error('queue config scheduler must be an object.');
  }
  normalizeSchedulerPolicy(scheduler);
  if (scheduler.progressReport !== undefined) normalizeProgressReportPolicy(scheduler.progressReport);
}

function queueSchedulerStatePath(root, queue) {
  return path.join(queueDirFor(root, queue), 'scheduler', 'state.json');
}

function queueProgressStatePath(root, queue) {
  return path.join(queueDirFor(root, queue), 'progress', 'latest.json');
}

async function readQueueSchedulerState(root, queue) {
  try {
    return await readJson(queueSchedulerStatePath(root, queue));
  } catch {
    return null;
  }
}

async function readQueueProgressState(root, queue) {
  try {
    return await readJson(queueProgressStatePath(root, queue));
  } catch {
    return null;
  }
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Math.round(value)));
}

function runDurationMs(run) {
  if (!run) return null;
  if (Number.isFinite(run.durationMs) && run.durationMs >= 0) return run.durationMs;
  const duration = Date.parse(run.finishedAt ?? '') - Date.parse(run.startedAt ?? '');
  return Number.isFinite(duration) && duration >= 0 ? duration : null;
}

function queueSchedulerOutcomeGroup(status) {
  if (status === 'completed') return 'success';
  if (status === 'empty') return 'idle';
  if (status === 'locked') return 'locked';
  if (['needs_human_input', 'ready_for_human_review', 'blocked', 'blocked_preflight'].includes(status)) return 'human_gate';
  if (['needs_revision', 'failed', 'verify_failed', 'worktree_failed', 'runtime_error', 'runtime_blocked', 'orphan_recovery_exhausted', 'progress_unobservable'].includes(status)) return 'failure';
  return 'unknown';
}

function updateSchedulerCounters(previous, group) {
  const counters = previous?.counters ?? {};
  return {
    consecutiveSuccesses: group === 'success' || group === 'continuation' ? (counters.consecutiveSuccesses ?? 0) + 1 : 0,
    consecutiveFailures: group === 'failure' ? (counters.consecutiveFailures ?? 0) + 1 : 0,
    consecutiveIdle: group === 'idle' ? (counters.consecutiveIdle ?? 0) + 1 : 0,
    consecutiveHumanGates: group === 'human_gate' ? (counters.consecutiveHumanGates ?? 0) + 1 : 0,
    consecutiveLocked: group === 'locked' ? (counters.consecutiveLocked ?? 0) + 1 : 0
  };
}

function applyJitter(intervalMs, jitterMs) {
  if (!jitterMs) return intervalMs;
  const offset = Math.round((Math.random() * 2 - 1) * jitterMs);
  return intervalMs + offset;
}

function computeQueueSchedulerInterval(previous, policy, observed) {
  const previousInterval = Number.isFinite(previous?.currentIntervalMs)
    ? previous.currentIntervalMs
    : policy.initialIntervalMs;
  const group = observed.continuation ? 'continuation' : queueSchedulerOutcomeGroup(observed.status);
  let next = previousInterval;
  const reasons = [];

  // A task that just made accepted progress (a project milestone, or a
  // validated context handoff) is waiting to continue. Run it again as soon
  // as the minimum interval after this run ends: the long-run headroom below
  // would otherwise idle for a quarter of every long turn, and the queue lock
  // already prevents overlap.
  if (group === 'continuation') {
    return {
      intervalMs: clamp(policy.minIntervalMs, policy.minIntervalMs, policy.maxIntervalMs),
      group,
      reasons: ['continuation_after_progress'],
      fromRunEnd: true
    };
  }

  // More work is queued and nothing went wrong: take it as soon as the
  // minimum interval after this run ends (it would otherwise wait half the
  // previous interval, per task).
  if (group === 'success' && observed.statusAfter.queued > 0 && !observed.statusAfter.locked) {
    return {
      intervalMs: clamp(policy.minIntervalMs, policy.minIntervalMs, policy.maxIntervalMs),
      group,
      reasons: ['queued_work_after_success'],
      fromRunEnd: true
    };
  }
  // A failed task or one waiting for a person leaves the queue (failed/,
  // waiting/): other queued work does not wait out its backoff. A second
  // failure (or human gate) in a row still backs off: something may be
  // broken for every task, such as an expired credential.
  const priorFailures = previous?.counters?.consecutiveFailures ?? 0;
  if (observed.statusAfter.queued > 0 && !observed.statusAfter.locked && observed.statusAfter.active === 0
    && ((group === 'human_gate' && (previous?.counters?.consecutiveHumanGates ?? 0) === 0) || (group === 'failure' && priorFailures === 0))) {
    return {
      intervalMs: clamp(policy.minIntervalMs, policy.minIntervalMs, policy.maxIntervalMs),
      group,
      reasons: [group === 'failure' ? 'queued_work_after_first_failure' : 'queued_work_after_human_gate'],
      fromRunEnd: true
    };
  }

  if (group === 'success' && observed.statusAfter.queued > 0) {
    next = previousInterval * policy.speedupFactor;
    reasons.push('queued_work_after_success_speedup');
  } else if (group === 'idle') {
    next = previousInterval * policy.idleBackoffFactor;
    reasons.push('empty_queue_idle_backoff');
  } else if (group === 'human_gate') {
    next = previousInterval * policy.humanGateBackoffFactor;
    reasons.push('human_gate_backoff');
  } else if (group === 'failure') {
    next = previousInterval * policy.backoffFactor;
    reasons.push('failure_backoff');
  } else if (group === 'locked') {
    next = Math.max(previousInterval, policy.minIntervalMs);
    reasons.push('queue_locked_hold_interval');
  } else if (observed.statusAfter.queued > 0) {
    next = Math.min(previousInterval, policy.initialIntervalMs);
    reasons.push('queued_work_keep_warm');
  } else {
    next = previousInterval;
    reasons.push('steady_interval');
  }

  if (observed.statusAfter.active > 0 || observed.statusAfter.locked) {
    next = Math.max(next, policy.initialIntervalMs);
    reasons.push('active_or_locked_queue_guard');
  }

  if (observed.durationMs !== null) {
    const durationFloor = observed.durationMs * policy.longRunHeadroomFactor;
    if (durationFloor > next) {
      next = durationFloor;
      reasons.push('long_run_headroom');
    }
  }

  const bounded = clamp(applyJitter(next, policy.jitterMs), policy.minIntervalMs, policy.maxIntervalMs);
  return {
    intervalMs: bounded,
    group,
    reasons
  };
}

function summarizeQueueCounts(status, language = 'en') {
  return language === 'zh'
    ? `排队=${status.queued}，执行中=${status.active}，失败=${status.failed}，完成=${status.done}`
    : `queued=${status.queued}, active=${status.active}, failed=${status.failed}, done=${status.done}`;
}

function buildQueueProgressMessage(report) {
  const language = normalizeLanguage(report.language);
  const lines = [];
  const run = report.observed.runPath ? ` run=${report.observed.runPath}` : '';
  const task = report.observed.taskId ? ` task=${report.observed.taskId}` : '';
  if (language === 'zh') {
    lines.push(`Loop 进度：${report.queue} ${report.status}${task}${run}`);
    lines.push(`结果：${report.outcomeGroup}；下次运行 ${report.nextRunAt}；间隔 ${report.currentIntervalMs}ms`);
    lines.push(`之前：${summarizeQueueCounts(report.statusBefore, language)}`);
    lines.push(`之后：${summarizeQueueCounts(report.statusAfter, language)}`);
    if (report.reasonSummary) lines.push(`原因：${report.reasonSummary}`);
    if (report.attention.length > 0) lines.push(`需要关注：${report.attention.join(', ')}`);
  } else {
    lines.push(`Loop progress: ${report.queue} ${report.status}${task}${run}`);
    lines.push(`Outcome: ${report.outcomeGroup}; next run ${report.nextRunAt}; interval ${report.currentIntervalMs}ms`);
    lines.push(`Before: ${summarizeQueueCounts(report.statusBefore)}`);
    lines.push(`After: ${summarizeQueueCounts(report.statusAfter)}`);
    if (report.reasonSummary) lines.push(`Reason: ${report.reasonSummary}`);
    if (report.attention.length > 0) lines.push(`Needs attention: ${report.attention.join(', ')}`);
  }
  return lines.join('\n');
}

function decideQueueProgressNotification(previousProgress, policy, observed, schedulerDecision, nowMs) {
  const lastReportedAtMs = Date.parse(previousProgress?.lastReportedAt ?? '');
  const elapsedMs = Number.isFinite(lastReportedAtMs) ? nowMs - lastReportedAtMs : Number.POSITIVE_INFINITY;
  const attention = [];
  const reasons = [];
  const statusChanged = previousProgress?.lastStatus && previousProgress.lastStatus !== observed.status;

  if (schedulerDecision.group === 'failure') attention.push('failure');
  if (schedulerDecision.group === 'human_gate') attention.push('human_gate');
  if (observed.statusAfter.failed > (observed.statusBefore.failed ?? 0)) attention.push('failed_count_increased');
  if (observed.statusAfter.queued === 0 && observed.statusBefore.queued > 0 && observed.statusAfter.active === 0) attention.push('queue_drained');

  if (!policy.enabled) reasons.push('progress_report_disabled');
  if (!observed.executed && !policy.notifyWhenNotDue) reasons.push('not_executed');
  if (schedulerDecision.group === 'failure' && policy.notifyOnFailure) reasons.push('failure_immediate');
  if (schedulerDecision.group === 'human_gate' && policy.notifyOnHumanGate) reasons.push('human_gate_immediate');
  if (statusChanged && policy.notifyOnStatusChange) reasons.push('status_changed');
  if (observed.statusAfter.queued === 0 && observed.statusBefore.queued > 0 && policy.notifyOnCompletion) reasons.push('queue_drained');
  if (elapsedMs >= policy.minIntervalMs && observed.executed) reasons.push('periodic_interval_elapsed');
  if (schedulerDecision.group === 'idle' && elapsedMs >= policy.idleIntervalMs && policy.notifyWhenNotDue) reasons.push('idle_interval_elapsed');

  const shouldNotify = policy.enabled && reasons.some((reason) => !['progress_report_disabled', 'not_executed'].includes(reason));
  return {
    shouldNotify,
    reasons,
    attention,
    elapsedMs: Number.isFinite(elapsedMs) ? elapsedMs : null
  };
}

function relayMaintenanceStatePath(root, queue) {
  return path.join(queueDirFor(root, queue), 'scheduler', 'relay-maintenance.json');
}

// Cheap change detector for relay maintenance: task file names per state
// directory (a task changing state is a rename), each project spec, and the
// size and mtime of its backlog and acceptance files. In-place task edits are
// intentionally left to the periodic full pass.
async function relayMaintenanceFingerprint(root, queue, specs) {
  const hash = createHash('sha256');
  for (const subdir of RELAY_TASK_SUBDIRS) {
    hash.update(`${subdir}\0${(await listJson(queueSubdirFor(root, queue, subdir))).join('\0')}\n`);
  }
  for (const spec of specs) {
    hash.update(`${JSON.stringify(spec)}\n`);
    for (const configured of [spec.backlogSource, spec.authoritativeBacklog, spec.acceptanceLedger, spec.ledger, spec.terminalContract]) {
      if (typeof configured !== 'string') continue;
      let info = null;
      try { info = await stat(path.resolve(root, safeRelativePath(configured, 'project relay file'))); } catch {}
      hash.update(`${configured}\0${info ? `${info.mtimeMs}:${info.size}` : 'missing'}\n`);
    }
    // A review verdict (possibly recorded from another queue) can send an
    // item back for rework or let relay go on.
    const reviewsDir = path.join(projectRuntimeDirFor(root, spec.project), 'item-reviews');
    for (const file of await listJson(reviewsDir).catch(() => [])) {
      let info = null;
      try { info = await stat(path.join(reviewsDir, file)); } catch {}
      hash.update(`review\0${file}\0${info ? `${info.mtimeMs}:${info.size}` : 'missing'}\n`);
    }
  }
  return hash.digest('hex');
}

// The Claude worker's own summary: the last stdout line that parses as a
// JSON object from runtime claude-code (another dispatcher's or the model's
// text is not one, even when it mentions the same field names).
function claudeWorkerSummary(stdout) {
  const lines = String(stdout ?? '').split('\n');
  for (let index = lines.length - 1; index >= 0 && index >= lines.length - 20; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith('{')) continue;
    try {
      const value = JSON.parse(line);
      if (value?.runtime === 'claude-code') return value;
    } catch {}
  }
  return null;
}

// A provider usage limit holds the whole queue until it resets: every task
// would hit the same limit. { until, reason, taskId }.
function providerHoldPath(root, queue) {
  return path.join(queueDirFor(root, normalizeLoopId(queue)), 'scheduler', 'provider-hold.json');
}
async function readProviderHold(root, queue, nowMs = Date.now()) {
  const hold = await readJson(providerHoldPath(root, queue)).catch(() => null);
  // Bounded: a usage limit resets within a day; a later time (a forged or
  // broken file) is not honoured beyond that.
  const until = Date.parse(hold?.until ?? '');
  if (!Number.isFinite(until) || until <= nowMs) return null;
  const at = Date.parse(hold.at ?? '');
  const cap = Math.min(Number.isFinite(at) ? at : nowMs, nowMs) + 24 * 60 * 60 * 1000;
  return until > cap ? (cap > nowMs ? { ...hold, until: new Date(cap).toISOString() } : null) : hold;
}

// The tasks with a cooldown retry scheduled, so a tick need not read every
// stopped task: { tasks: { <taskId>: <retryAt> } }.
function runtimeRetryIndexPath(root, queue) {
  return path.join(queueDirFor(root, normalizeLoopId(queue)), 'scheduler', 'runtime-retries.json');
}
async function updateRuntimeRetryIndex(root, queue, change) {
  const file = runtimeRetryIndexPath(root, queue);
  await withFileMutex(`${file}.lock`, { label: 'runtime retry index', timeoutMs: 30_000 }, async () => {
    const index = await readJson(file).catch(() => null);
    const tasks = index?.tasks && typeof index.tasks === 'object' ? { ...index.tasks } : {};
    change(tasks);
    await writeJson(file, { version: 1, tasks });
  });
}

// Tasks stopped by runtime interruptions whose cooldown has passed go back to
// the inbox (see runtimeBlockedRetryAt), with their quick recoveries reset.
async function resumeRuntimeBlockedTasks(root, queue, nowMs = Date.now()) {
  const normalized = normalizeLoopId(queue);
  // Only the indexed tasks whose time has come are read (each is checked
  // again under the gate lock below).
  const index = await readJson(runtimeRetryIndexPath(root, normalized)).catch(() => null);
  const due = Object.entries(index?.tasks ?? {}).filter(([, at]) => Number.isFinite(Date.parse(at)) && Date.parse(at) <= nowMs).map(([taskId]) => taskId);
  if (!due.length) return Object.assign([], { failures: [] });
  const settledIds = [];
  const resumed = [];
  const resumeFailures = [];
  for (const taskId of due) {
    try {
      await withGateLock(root, normalized, async () => {
        const found = await findTaskFile(root, normalized, taskId, ['failed']);
        if (!found) { settledIds.push(taskId); return; }
        const task = await readJson(found.file);
        if ((task.status !== 'runtime_blocked' && !(task.runtimeBlockedResumePending && task.status === 'queued')) || !task.runtimeBlockedRetryAt) { settledIds.push(taskId); return; }
        if (Date.parse(task.runtimeBlockedRetryAt) > nowMs) return;
        // A person already decided (a decision file, or a revision task
        // queued for it): their decision stands, the retry does not run.
        const decided = await exists(path.join(taskRuntimeDirFor(root, normalized, task.id), 'human_review_decision.json'));
        let revised = false;
        for (const subdir of ['inbox', 'active', 'waiting']) {
          for (const file of await listJson(queueSubdirFor(root, normalized, subdir)).catch(() => [])) {
            if ((await readJson(path.join(queueSubdirFor(root, normalized, subdir), file)).catch(() => null))?.revisionOf === task.id) { revised = true; break; }
          }
          if (revised) break;
        }
        if (decided || revised) {
          const settled = { ...task, status: 'runtime_blocked', runtimeBlockedRetryCanceled: decided ? 'human_decision' : 'revision_queued' };
          delete settled.runtimeBlockedRetryAt; delete settled.runtimeBlockedResumePending;
          await writeJson(found.file, settled);
          settledIds.push(taskId);
          return;
        }
        const at = new Date(nowMs).toISOString();
        // A fresh start after the outage: the blocked run was judged.
        // A fresh worker session: an interrupted session is never retried.
        // Recorded in place first (still marked for resume, with its retry
        // time), then moved whole: a crash in between is finished by the next
        // tick, and a runner never claims a half-written task or a copy.
        const next = task.runtimeBlockedResumePending ? task : { ...task, status: 'queued', runtimeBlockedResumePending: true, runtimeRecoveryCount: 0, runtimeBlockedRetriedAt: at, requeuedAt: at, requeuedFrom: 'failed',
          runtimeSessionGeneration: Number(task.runtimeSessionGeneration ?? 0) + 1, sessionTickCount: 0 };
        if (!task.runtimeBlockedResumePending) await writeJson(found.file, next);
        await rename(found.file, path.join(queueSubdirFor(root, normalized, 'inbox'), path.basename(found.file)));
        resumed.push(taskId);
        settledIds.push(taskId);
      });
    } catch (error) { resumeFailures.push({ taskId, error: error instanceof Error ? error.message : String(error) }); }
  }
  if (settledIds.length) await updateRuntimeRetryIndex(root, normalized, (tasks) => { for (const id of settledIds) delete tasks[id]; }).catch(() => {});
  return Object.assign(resumed, { failures: resumeFailures });
}

// A manually run tick can accept progress and requeue without the scheduler
// observing its outcome. Recover its absolute continuation deadline from the
// native saved run, not from mutable heartbeat time or arbitrary task prose.
async function queuedContinuationDeadline(root, queue, policy) {
  const task = (await orderedInboxEntries(root, queue))[0]?.task;
  if (!task || task.status !== 'queued') return null;
  // The early wakeups below only shorten a wait; records they cannot
  // read (an item removed from the backlog, an edited config, a missing
  // judgement) leave the cadence as it was instead of stopping the queue.
  const reviewDeadline = await localItemReviewDeadline(root, queue, task, policy).catch(() => null);
  if (reviewDeadline) return reviewDeadline;
  const closeoutDeadline = await submissionCloseoutDeadline(root, queue, task, policy).catch(() => null);
  if (closeoutDeadline) return closeoutDeadline;
  const relayDeadline = await localRelayDeadline(root, queue, task, policy).catch(() => null);
  if (relayDeadline) return relayDeadline;
  if (!task.runPath) return null;
  return previousContinuationDeadline(root, queue, task, policy);
}

// A native review is safe read-only work, but must not inherit a prior
// human/idle backoff. Only the current auto-local submission's exact queued
// reviewer and original owner routing qualify. This grants no verdict/token.
async function localItemReviewDeadline(root, queue, task, policy) {
  const ref = task.itemReview;
  if (!ref || task.runPath || task.revisionOf) return null;
  const state = await readItemReview(root, normalizeProjectId(ref.project), ref.item);
  const submission = state.submissions.at(-1);
  if (state.state !== 'pending_review' || submission?.tier !== 'auto'
    || submission.sequence !== ref.sequence || submission.reviewTask?.taskId !== task.id
    || submission.reviewTask?.queue !== queue) return null;
  const { item } = await projectItemContext(root, ref.project, ref.item);
  if (itemTier(item) !== 'auto') return null;
  for (const key of ['channel', 'target', 'account']) {
    if (!task.source?.[key] || task.source[key] !== submission.ownerBinding?.[key]) return null;
  }
  const expectedRequest = recordedPath(path.relative(root, path.join(projectRuntimeDirFor(root, ref.project), 'item-reviews', 'requests', `${itemFileName(ref.item)}.${submission.sequence}.json`)));
  if (ref.request !== expectedRequest) return null;
  const at = Date.parse(task.enqueuedAt);
  return Number.isFinite(at) ? { taskId: task.id, nextRunAt: new Date(at + policy.minIntervalMs).toISOString() } : null;
}

async function submissionCloseoutDeadline(root, queue, task, policy) {
  if (task.itemSubmissionRecovery?.attempts === 1 && task.runPath === task.itemSubmissionRecovery.sourceRun) {
    const at = Date.parse(task.itemSubmissionRecovery.at);
    const judgement = await readJson(path.join(taskRuntimeDirFor(root, queue, task.id), 'final_judgement.json'));
    if (judgement.outcome === 'needs_revision' && judgement.requires_human_gate === false
      && canonicalJson(judgement.reasons) === canonicalJson([`Bound item ${task.backlogItemId} has no current independent review submission from this task.`])
      && Number.isFinite(at)) return { taskId: task.id, nextRunAt: new Date(at + policy.minIntervalMs).toISOString() };
  }
  return null;
}

async function localRelayDeadline(root, queue, task, policy) {
  // The next native local relay item also starts on the minimum interval,
  // not on an inherited idle deadline. Exact authoritative task text, flags,
  // dependencies and a live project are required; this only affects cadence.
  if (!task.revisionOf && !task.runPath && task.projectId && task.backlogItemId
    && task.source?.channel && task.source?.target && task.source?.account && task.source?.message_id) {
    const { spec, item, backlog } = await projectItemContext(root, task.projectId, task.backlogItemId);
    const expected = `[project-relay:${task.projectId}/${item.id}]\n${item.task}\nLocal-only project continuation: it authorizes no writes outside this workspace and does not satisfy project terminal acceptance.`;
    const byId = new Map((backlog.items ?? backlog.tasks ?? []).map((entry) => [String(entry.id), entry]));
    const dependencies = item.dependsOn ?? item.depends_on ?? [];
    const acceptance = await projectAcceptanceRecord(root, spec);
    const at = Date.parse(task.enqueuedAt);
    if (task.body === expected && task.title === item.title && itemTier(item) === 'auto' && item.autoRun === true
      && item.blocked !== true && item.requires_human_input !== true && ['ready', 'in_progress'].includes(item.status)
      && spec.queues?.some((entry) => entry.queue === queue && entry.autostart === true)
      && Array.isArray(dependencies) && dependencies.every((id) => RELAY_COMPLETE_STATUSES.has(byId.get(String(id))?.status))
      && ['in_progress', 'ongoing'].includes(acceptance?.record?.status) && acceptance.record.terminalState?.accepted !== true
      && acceptance.record.terminalAccepted !== true && Number.isFinite(at)) {
      return { taskId: task.id, nextRunAt: new Date(at + policy.minIntervalMs).toISOString() };
    }
  }
  return null;
}

async function previousContinuationDeadline(root, queue, task, policy) {
  const transition = lastTaskTransition(task);
  if (!((transition === 'project_continued' && task.projectContinuedAt === task.finishedAt)
    || (transition === 'recovered' && task.runtimeInterruptedAt === task.finishedAt))) return null;
  try {
    const rel = safeRelativePath(task.runPath, 'continuation run path');
    const prefix = path.relative(root, path.join(queueDirFor(root, queue), 'runs')) + path.sep;
    if (!rel.startsWith(prefix)) return null;
    const run = await readJson(path.join(root, rel));
    const finished = Date.parse(run.finishedAt);
    if (run.taskId !== task.id || run.finishedAt !== task.finishedAt || !Number.isFinite(finished)) return null;
    const progress = run.status === 'project_in_progress' && run.finalJudgement?.outcome === 'project_in_progress';
    const handoff = run.status === 'runtime_interrupted' && run.dispatchFailureClassification?.category === 'context_handoff' && run.contextBudget?.handoff;
    if (!progress && !handoff) return null;
    return { taskId: task.id, runPath: rel, nextRunAt: new Date(finished + policy.minIntervalMs).toISOString() };
  } catch { return null; } // Missing/invalid proof cannot accelerate work.
}

export async function queueSchedulerTick(root, options) {
  const queue = normalizeLoopId(options.queue);
  await ensureQueueDirs(root, queue);
  const schedulerConfig = {
    ...(options.scheduler ?? {}),
    ...(options.initialIntervalMs !== undefined ? { initialIntervalMs: options.initialIntervalMs } : {}),
    ...(options.minIntervalMs !== undefined ? { minIntervalMs: options.minIntervalMs } : {}),
    ...(options.maxIntervalMs !== undefined ? { maxIntervalMs: options.maxIntervalMs } : {}),
    ...(options.jitterMs !== undefined ? { jitterMs: options.jitterMs } : {})
  };
  const policy = normalizeSchedulerPolicy(schedulerConfig);
  const progressPolicy = normalizeProgressReportPolicy({
    ...(options.scheduler?.progressReport ?? {}),
    ...(options.progressReportEnabled !== undefined ? { enabled: options.progressReportEnabled } : {}),
    ...(options.progressReportIntervalMs !== undefined ? { minIntervalMs: options.progressReportIntervalMs } : {}),
    ...(options.progressReportIdleIntervalMs !== undefined ? { idleIntervalMs: options.progressReportIdleIntervalMs } : {}),
    ...(options.progressReportNotifyWhenNotDue !== undefined ? { notifyWhenNotDue: options.progressReportNotifyWhenNotDue } : {})
  });
  const nowMs = options.nowMs ?? Date.now();
  const now = new Date(nowMs).toISOString();
  const previous = await readQueueSchedulerState(root, queue);
  const statusBefore = await queueStatus(root, queue);
  // A paused queue runs nothing and keeps its schedule as it was (no backoff
  // builds up), so the first tick after queue-resume runs as it would have.
  // A paused or held queue still ticks: the heartbeat moves (doctor checks
  // it), the rest of the state stays as it was.
  // Under the state lock, from the latest state: a run's own state write is not undone.
  const touchHeartbeat = (extra) => withFileMutex(path.join(queueDirFor(root, queue), 'scheduler', 'state.lock'), { timeoutMs: 30_000, label: 'queue scheduler state lock' }, async () => {
    const latest = await readQueueSchedulerState(root, queue);
    if (latest) await writeJson(queueSchedulerStatePath(root, queue), { ...latest, generatedAt: new Date().toISOString(), ...extra });
  }).catch(() => {});
  if (statusBefore.paused) {
    await touchHeartbeat({});
    return {
      queue, due: false, executed: false, status: 'paused', nextRunAt: previous?.nextRunAt ?? null,
      currentIntervalMs: previous?.currentIntervalMs ?? null, outcomeGroup: 'paused', reasons: [`queue paused${statusBefore.pausedAt ? ` since ${statusBefore.pausedAt}` : ''}${statusBefore.pauseReason ? `: ${statusBefore.pauseReason}` : ''}`],
      statePath: path.relative(root, queueSchedulerStatePath(root, queue)), progressReport: null, progressReportPath: path.relative(root, queueProgressStatePath(root, queue)),
      statusBefore, statusAfter: statusBefore, relayReconciliation: [], relayMaintenance: 'paused', projectRelay: [], run: null
    };
  }
  // A kick (--force-due) waits too: the run would only find the hold.
  const providerHold = await readProviderHold(root, queue, nowMs);
  if (providerHold) {
    await touchHeartbeat({ providerHoldUntil: providerHold.until });
    return {
      queue, due: false, executed: false, status: 'provider_hold', nextRunAt: providerHold.until,
      currentIntervalMs: previous?.currentIntervalMs ?? null, outcomeGroup: 'provider_hold', reasons: [`provider usage limit until ${providerHold.until}`],
      statePath: path.relative(root, queueSchedulerStatePath(root, queue)), progressReport: null, progressReportPath: path.relative(root, queueProgressStatePath(root, queue)),
      statusBefore, statusAfter: statusBefore, relayReconciliation: [], relayMaintenance: 'provider_hold', projectRelay: [], run: null
    };
  }
  // An active task without a live lock owner is an orphan. Do not let a
  // previously scheduled backoff postpone recovery until nextRunAt.
  const orphanedActive = statusBefore.active > 0 && !statusBefore.locked;
  const resumedBlocked = options.planOnly ? [] : await resumeRuntimeBlockedTasks(root, queue, nowMs).catch(() => []);
  const pendingContinuation = statusBefore.queued > 0 && statusBefore.active === 0 && !statusBefore.locked
    ? await queuedContinuationDeadline(root, queue, policy).catch(() => null) : null;
  const due = orphanedActive || resumedBlocked.length > 0
    || (pendingContinuation && Date.parse(pendingContinuation.nextRunAt) <= nowMs)
    || !previous?.nextRunAt
    || Date.parse(previous.nextRunAt) <= nowMs
    || Boolean(options.forceDue);
  let runResult = null;
  let executed = false;
  let status = due ? 'due' : 'not_due';

  if (due && !options.planOnly) {
    runResult = await runQueueOnce(root, options);
    executed = true;
    status = runResult.status;
  } else if (due && options.planOnly) {
    status = statusBefore.queued > 0 ? 'planned_due' : 'empty';
  }

  // Confirmed change requests are applied once the project's queues are idle.
  const changeRequests = options.planOnly ? [] : await applyConfirmedChangesForQueue(root, queue).catch(() => []);
  const relayReconciliation = [];
  const projectRelay = [];
  let relayMaintenance = 'not_configured';
  const relaySpecs = options.planOnly ? [] : (await projectSpecs(root))
    .filter((spec) => spec.queues?.some((entry) => entry.queue === queue && entry.autostart === true));
  if (relaySpecs.length) {
    // Agents edit project backlogs while they hold this queue's lock. Only
    // reconcile or relay when this tick owns the lock and nothing is active.
    const lockResult = await acquireQueueLock(root, queue, 5 * 60 * 1000);
    relayMaintenance = lockResult.acquired ? 'queue_active' : 'queue_locked';
    if (lockResult.acquired) {
      try {
        if ((await queueStatus(root, queue)).active === 0) {
          // Most ticks change nothing relay-relevant. Skip the full scan when
          // the cheap fingerprint is unchanged; a periodic full pass covers
          // in-place edits the fingerprint cannot see. Skipping only delays a
          // relay: every decision is still recomputed from the task files.
          const fingerprint = await relayMaintenanceFingerprint(root, queue, relaySpecs);
          const statePath = relayMaintenanceStatePath(root, queue);
          const previousPass = await exists(statePath) ? await readJson(statePath).catch(() => null) : null;
          const fullIntervalMs = options.relayMaintenanceFullIntervalMs ?? 60 * 60 * 1000;
          const sinceFullPassMs = nowMs - Date.parse(previousPass?.fullPassAt ?? '');
          if (previousPass?.fingerprint === fingerprint && sinceFullPassMs >= 0 && sinceFullPassMs < fullIntervalMs) {
            relayMaintenance = 'unchanged';
          } else {
            relayMaintenance = 'completed';
            let tasks = null;
            let clean = true;
            try {
              tasks = await relayTaskSnapshot(root, queue);
            } catch (error) {
              clean = false;
              relayMaintenance = 'error';
              projectRelay.push({ error: error instanceof Error ? error.message : String(error) });
            }
            for (const spec of tasks ? relaySpecs : []) {
              if (spec.relayStatusReconciliation === true) {
                try {
                  const reconciled = await projectRelayReconcile(root, { queue, project: spec.project, tasks });
                  if (reconciled.conflict) clean = false;
                  relayReconciliation.push({ project: spec.project, ...reconciled });
                } catch (error) {
                  clean = false;
                  relayReconciliation.push({ project: spec.project, error: error instanceof Error ? error.message : String(error) });
                }
              }
              try {
                const relayed = await projectRelayResume(root, { queue, project: spec.project, tasks });
                if (relayed) {
                  projectRelay.push(relayed);
                  tasks = await relayTaskSnapshot(root, queue);
                }
              } catch (error) {
                clean = false;
                projectRelay.push({ project: spec.project, error: error instanceof Error ? error.message : String(error) });
              }
            }
            // Record the fingerprint read before this pass, so anything that
            // changed during it triggers another full pass. Failed passes are
            // not recorded and retry on the next tick.
            if (clean) await writeJson(statePath, { version: 1, fingerprint, fullPassAt: now });
          }
        }
      } finally {
        await releaseQueueLock(root, queue, lockResult.lock);
      }
    }
  }

  const statusAfter = await queueStatus(root, queue);
  const run = runResult?.run ?? null;
  const observed = {
    status,
    executed,
    due,
    durationMs: runDurationMs(run),
    statusBefore,
    statusAfter,
    continuation: status === 'verification_wait' || status === 'project_in_progress'
      || (status === 'runtime_interrupted' && run?.dispatchFailureClassification?.category === 'context_handoff'),
    runPath: runResult?.runPath ?? null,
    taskId: runResult?.run?.taskId ?? null,
    // Why no task was taken (a configuration a person must fix).
    ...(runResult?.reason && !runResult.processed ? { reason: runResult.reason } : {})
  };
  // Concurrent ticks (cron overlapping a daemon, or two hosts sharing the
  // workspace) would otherwise overwrite each other's counters. Re-read the
  // scheduler and progress state inside a short mutex and derive the update
  // from that; the task run above stays outside the lock.
  const { decision, nextRunAt, progressReport } = await withFileMutex(path.join(queueDirFor(root, queue), 'scheduler', 'state.lock'), { timeoutMs: 30_000, label: 'queue scheduler state lock' }, async () => {
    const latest = await readQueueSchedulerState(root, queue);
    const latestProgress = await readQueueProgressState(root, queue);
    const decision = computeQueueSchedulerInterval(latest, policy, observed);
    if (pendingContinuation && !executed) decision.reasons.push('queued_continuation_from_recorded_run');
    const counters = updateSchedulerCounters(latest, decision.group);
    // Continuations count from the end of this run, not from the tick start.
    const scheduledFromMs = decision.fromRunEnd
      ? (options.nowMs !== undefined ? nowMs + (observed.durationMs ?? 0) : Date.now())
      : nowMs;
    // A tick that was not due keeps the due time it found: recomputing it from
    // now would push the run further out on every early tick, so a timer
    // that fires more often than the interval would never reach it.
    const scheduledNextRunAt = !due && latest?.nextRunAt && Number.isFinite(Date.parse(latest.nextRunAt))
      ? latest.nextRunAt
      : new Date(scheduledFromMs + decision.intervalMs).toISOString();
    // Only shorten a stale idle deadline, never push an earlier wakeup out.
    const nextRunAt = !due && pendingContinuation
      ? new Date(Math.min(Date.parse(scheduledNextRunAt), Date.parse(pendingContinuation.nextRunAt))).toISOString()
      : scheduledNextRunAt;
    const progressNotification = decideQueueProgressNotification(latestProgress, progressPolicy, observed, decision, nowMs);
    const progressReport = {
      version: 1,
      queue,
      language: normalizeLanguage(options.language),
      generatedAt: now,
      status,
      outcomeGroup: decision.group,
      currentIntervalMs: decision.intervalMs,
      nextRunAt,
      statusBefore,
      statusAfter,
      observed,
      reasons: progressNotification.reasons,
      reasonSummary: [observed.reason, ...decision.reasons].filter(Boolean).join(', ') || 'steady_interval',
      attention: progressNotification.attention,
      shouldNotify: progressNotification.shouldNotify,
      lastReportedAt: progressNotification.shouldNotify ? now : latestProgress?.lastReportedAt ?? null,
      previousStatus: latestProgress?.lastStatus ?? null,
      lastStatus: status
    };
    progressReport.message = buildQueueProgressMessage(progressReport);
    const state = {
      version: 1,
      queue,
      generatedAt: now,
      policy,
      currentIntervalMs: decision.intervalMs,
      nextRunAt,
      previousNextRunAt: latest?.nextRunAt ?? null,
      due,
      executed,
      lastStatus: status,
      lastOutcomeGroup: decision.group,
      counters,
      observed,
      decision: {
        intervalMs: decision.intervalMs,
        reasons: decision.reasons
      },
      progressReport: {
        enabled: progressPolicy.enabled,
        shouldNotify: progressReport.shouldNotify,
        lastReportedAt: progressReport.lastReportedAt,
        path: path.relative(root, queueProgressStatePath(root, queue))
      },
      lastRun: runResult ? {
        status: runResult.status,
        exitCode: runResult.exitCode,
        runPath: runResult.runPath ?? null,
        taskPath: runResult.taskPath ?? null,
        ...(runResult.reason ? { reason: runResult.reason } : {})
      } : null
    };
    await writeJson(queueSchedulerStatePath(root, queue), state);
    await writeJson(queueProgressStatePath(root, queue), progressReport);
    return { decision, nextRunAt, progressReport };
  });
  // With per-task progress summaries on, a routine report (the interval
  // elapsed, a status change) is kept in its file but not sent: tasks report
  // their own progress. Failures, human gates and a drained queue still are.
  const routineOnly = progressReport.reasons.every((reason) => ['periodic_interval_elapsed', 'status_changed', 'idle_interval_elapsed', 'progress_report_disabled', 'not_executed'].includes(reason));
  // Summaries reach only tasks with a source conversation; a queue whose task
  // has none (queued from the CLI) keeps its routine reports.
  const reportedTask = observed.taskId ? await findTaskFile(root, queue, observed.taskId).then((found) => found ? readJson(found.file) : null).catch(() => null) : null;
  const summariesReachTask = Boolean(reportedTask?.source?.channel && reportedTask?.source?.target);
  // A block the scheduler retries after a cooldown is told by its own
  // notification; the queue report would only add a conflicting "failure".
  const cooldownBlock = observed.status === 'runtime_blocked' && Boolean(reportedTask?.runtimeBlockedRetryAt);
  if (progressReport.shouldNotify && options.progressNotifyCommand && !cooldownBlock && !(progressSummaryIntervalMs(options) && routineOnly && summariesReachTask)) {
    await runCommand(`${options.progressNotifyCommand} ${shellQuote(progressReport.message)}`, {
      cwd: root,
      timeoutMs: 60 * 1000
    });
  }
  return {
    queue,
    due,
    executed,
    status,
    nextRunAt,
    currentIntervalMs: decision.intervalMs,
    outcomeGroup: decision.group,
    reasons: decision.reasons,
    statePath: path.relative(root, queueSchedulerStatePath(root, queue)),
    progressReport,
    progressReportPath: path.relative(root, queueProgressStatePath(root, queue)),
    statusBefore,
    statusAfter,
    relayReconciliation,
    relayMaintenance,
    projectRelay,
    ...(changeRequests.some((entry) => entry.applied?.length || entry.error) ? { changeRequests } : {}),
    ...(pendingContinuation ? { pendingContinuation } : {}),
    // Runtime-blocked tasks this tick put back after their cooldown.
    ...(resumedBlocked.length || resumedBlocked.failures?.length ? { resumedRuntimeBlocked: { tasks: [...resumedBlocked], failures: resumedBlocked.failures ?? [] } } : {}),
    run: runResult
  };
}

export async function loadQueueConfig(root, configPath) {
  if (!configPath) return {};
  const file = path.resolve(root, safeRelativePath(configPath, 'queue config'));
  const config = await readJson(file).catch((error) => {
    if (error?.code !== 'ENOENT') throw error;
    throw new Error(`Queue config ${configPath} does not exist. Create one with: loop-engineering queue-init --root ${root} --queue <name> (or pass --queue and --dispatcher).`);
  });
  // <queue>.local.json next to it holds the operator's own notification and
  // continuation settings: installers own the queue config and rewrite it on
  // upgrade, never this file. Only these keys are read from it.
  const localFile = file.replace(/\.json$/i, '') + '.local.json';
  const local = await readJson(localFile).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw new Error(`${path.relative(root, localFile)}: ${error.message}`);
  });
  if (local && typeof local === 'object' && !Array.isArray(local)) {
    for (const key of ['progressSummaryIntervalMs', 'progressDetail', 'progressHeartbeatMs', 'timeoutMs', 'progress']) if (local[key] !== undefined) config[key] = local[key];
    // A longer run needs a lease that outlasts it.
    if (local.timeoutMs !== undefined && Number.isSafeInteger(local.timeoutMs) && Number.isSafeInteger(config.leaseMs) && config.leaseMs < local.timeoutMs + 60_000) config.leaseMs = Math.min(local.timeoutMs + 60_000, MAX_TIMER_MS);
    if (local.retry && typeof local.retry === 'object') {
      for (const key of ['maxBatchContinuations', 'runtimeBlockedRetryDelaysMs', 'runtimeRecoveryMaxAttempts', 'maxUnboundProjectHandoffs']) if (local.retry[key] !== undefined) config.retry = { ...(config.retry ?? {}), [key]: local.retry[key] };
    }
  }
  const progressErrors = progressConfigErrors(config.progress);
  if (progressErrors.length) throw new Error('queue config: ' + progressErrors.join('; '));
  if (config.retry?.maxBatchContinuations !== undefined && (!Number.isSafeInteger(config.retry.maxBatchContinuations) || config.retry.maxBatchContinuations < 0)) {
    throw new Error('queue config retry.maxBatchContinuations must be an integer from 0 (no limit) up.');
  }
  if (config.retry?.maxUnboundProjectHandoffs !== undefined && (!Number.isSafeInteger(config.retry.maxUnboundProjectHandoffs) || config.retry.maxUnboundProjectHandoffs < 1)) {
    throw new Error('queue config retry.maxUnboundProjectHandoffs must be a positive integer.');
  }
  if (config.queue !== undefined) normalizeLoopId(config.queue);
  if (config.language !== undefined && !['en', 'zh'].includes(config.language)) {
    throw new Error('queue config language must be en or zh.');
  }
  if (config.preflightConfig !== undefined) safeRelativePath(config.preflightConfig, 'preflight config');
  // Timer values above 2^31-1 ms make Node fire after 1 ms (a worker would be
  // killed at once), so they are rejected rather than silently wrapped.
  for (const key of ['timeoutMs', 'leaseMs', 'staleActiveMs', 'progressNotifyTimeoutMs']) {
    if (config[key] !== undefined && (!positiveInteger(config[key]) || config[key] > MAX_TIMER_MS)) {
      throw new Error(`queue config ${key} must be a positive integer no larger than ${MAX_TIMER_MS}.`);
    }
  }
  // 0 turns these off; above MAX_TIMER_MS Node fires the interval every 1 ms.
  for (const key of ['progressHeartbeatMs', 'checkpointPollMs', 'progressSummaryIntervalMs']) {
    if (config[key] !== undefined && (!Number.isInteger(config[key]) || config[key] < 0 || config[key] > MAX_TIMER_MS)) {
      throw new Error(`queue config ${key} must be an integer from 0 (off) to ${MAX_TIMER_MS}.`);
    }
  }
  if (config.leaseMs !== undefined && config.leaseMs < MIN_CONFIGURED_QUEUE_LEASE_MS) {
    throw new Error(`queue config leaseMs must be at least ${MIN_CONFIGURED_QUEUE_LEASE_MS}: a shorter lease can expire while the runner is busy with synchronous work (for example classifying a large output).`);
  }
  if (config.retry !== undefined) validateRetryConfig(config.retry);
  if (config.revisionPolicy !== undefined) validateRevisionPolicyConfig(config.revisionPolicy);
  if (config.acceptanceCritics !== undefined) validateAcceptanceCriticsConfig(config.acceptanceCritics);
  if (config.scheduler !== undefined) validateQueueSchedulerConfig(config.scheduler);
  if (config.dispatcher !== undefined && typeof config.dispatcher !== 'string') {
    throw new Error('queue config dispatcher must be a string.');
  }
  if (config.progressDetail !== undefined && typeof config.progressDetail !== 'boolean') {
    throw new Error('queue config progressDetail must be true or false.');
  }
  if (config.notifyCommand !== undefined && typeof config.notifyCommand !== 'string') {
    throw new Error('queue config notifyCommand must be a string.');
  }
  if (config.worktree !== undefined) validateWorktreeConfig(config.worktree);
  return { ...config, configPath };
}

function validateWorktreeConfig(worktree) {
  if (typeof worktree !== 'object' || worktree === null || Array.isArray(worktree)) {
    throw new Error('queue config worktree must be an object.');
  }
  if (worktree.enabled !== undefined && typeof worktree.enabled !== 'boolean') {
    throw new Error('worktree.enabled must be a boolean.');
  }
  if (worktree.baseDir !== undefined) safeRelativePath(worktree.baseDir, 'worktree baseDir');
  if (worktree.branchPrefix !== undefined && (typeof worktree.branchPrefix !== 'string' || !worktree.branchPrefix.trim())) {
    throw new Error('worktree.branchPrefix must be a non-empty string.');
  }
  if (worktree.keepOnSuccess !== undefined && typeof worktree.keepOnSuccess !== 'boolean') {
    throw new Error('worktree.keepOnSuccess must be a boolean.');
  }
  if (worktree.verifyCommands !== undefined) {
    if (!Array.isArray(worktree.verifyCommands) || worktree.verifyCommands.some((cmd) => typeof cmd !== 'string' || !cmd.trim())) {
      throw new Error('worktree.verifyCommands must be an array of non-empty strings.');
    }
  }
  validateIsolatedVerification(worktree.isolatedVerification);
  if (worktree.isolatedVerification && !worktree.verifyCommands?.length) {
    throw new Error('worktree.isolatedVerification requires verifyCommands.');
  }
}

function validateRetryConfig(retry) {
  if (retry.runtimeBlockedRetryDelaysMs !== undefined && (!Array.isArray(retry.runtimeBlockedRetryDelaysMs) || retry.runtimeBlockedRetryDelaysMs.length > 10
    || retry.runtimeBlockedRetryDelaysMs.some((value) => !Number.isSafeInteger(value) || value <= 0 || value > 30 * 24 * 60 * 60 * 1000))) {
    throw new Error('retry.runtimeBlockedRetryDelaysMs must be a list of at most 10 delays in milliseconds (each above 0, at most 30 days); [] turns cooldown retries off.');
  }
  if (retry.maxAttempts !== undefined && !positiveInteger(retry.maxAttempts)) {
    throw new Error('retry.maxAttempts must be a positive integer.');
  }
  if (retry.retryDelayMs !== undefined && (!Number.isInteger(retry.retryDelayMs) || retry.retryDelayMs < 0 || retry.retryDelayMs > MAX_TIMER_MS)) {
    throw new Error(`retry.retryDelayMs must be a non-negative integer no larger than ${MAX_TIMER_MS}.`);
  }
  if (retry.retryExitCodes !== undefined) {
    if (!Array.isArray(retry.retryExitCodes) || retry.retryExitCodes.some((code) => !Number.isInteger(code))) {
      throw new Error('retry.retryExitCodes must be an array of integers.');
    }
  }
  if (retry.requiresHumanActionPatterns !== undefined) {
    if (!Array.isArray(retry.requiresHumanActionPatterns) || retry.requiresHumanActionPatterns.some((pattern) => typeof pattern !== 'string' || !pattern.trim())) {
      throw new Error('retry.requiresHumanActionPatterns must be an array of non-empty strings.');
    }
  }
}

function validateRevisionPolicyConfig(policy) {
  if (typeof policy !== 'object' || policy === null || Array.isArray(policy)) {
    throw new Error('queue config revisionPolicy must be an object.');
  }
  if (policy.enabled !== undefined && typeof policy.enabled !== 'boolean') {
    throw new Error('revisionPolicy.enabled must be a boolean.');
  }
  if (policy.maxRevisionRounds !== undefined && !positiveInteger(policy.maxRevisionRounds)) {
    throw new Error('revisionPolicy.maxRevisionRounds must be a positive integer.');
  }
  if (policy.sameFailureThreshold !== undefined && !positiveInteger(policy.sameFailureThreshold)) {
    throw new Error('revisionPolicy.sameFailureThreshold must be a positive integer.');
  }
  if (policy.requireStrategyChange !== undefined && typeof policy.requireStrategyChange !== 'boolean') {
    throw new Error('revisionPolicy.requireStrategyChange must be a boolean.');
  }
  if (policy.strategyChangeFailureThreshold !== undefined && !positiveInteger(policy.strategyChangeFailureThreshold)) {
    throw new Error('revisionPolicy.strategyChangeFailureThreshold must be a positive integer.');
  }
}

function validateAcceptanceCriticsConfig(critics) {
  if (!Array.isArray(critics)) {
    throw new Error('queue config acceptanceCritics must be an array.');
  }
  if (critics.length > 20) {
    throw new Error('queue config acceptanceCritics must contain at most 20 critics.');
  }
  for (const critic of critics) {
    if (typeof critic !== 'object' || critic === null || Array.isArray(critic)) {
      throw new Error('acceptanceCritics entries must be objects.');
    }
    if (typeof critic.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(critic.id)) {
      throw new Error('acceptanceCritics[].id must be a stable identifier.');
    }
    if (critic.focus !== undefined && (typeof critic.focus !== 'string' || !critic.focus.trim())) {
      throw new Error('acceptanceCritics[].focus must be a non-empty string.');
    }
    if (critic.revisionHint !== undefined && (typeof critic.revisionHint !== 'string' || !critic.revisionHint.trim())) {
      throw new Error('acceptanceCritics[].revisionHint must be a non-empty string.');
    }
    if (critic.evidenceHints !== undefined) {
      if (typeof critic.evidenceHints !== 'object' || critic.evidenceHints === null || Array.isArray(critic.evidenceHints)) {
        throw new Error('acceptanceCritics[].evidenceHints must be an object.');
      }
      for (const [key, value] of Object.entries(critic.evidenceHints)) {
        if (!key.trim() || typeof value !== 'string' || !value.trim()) {
          throw new Error('acceptanceCritics[].evidenceHints values must be non-empty strings.');
        }
      }
    }
    if (critic.requiredEvidence !== undefined) {
      if (!Array.isArray(critic.requiredEvidence) || critic.requiredEvidence.some((item) => typeof item !== 'string' || !item.trim())) {
        throw new Error('acceptanceCritics[].requiredEvidence must be an array of non-empty strings.');
      }
    }
    if (critic.failureStatus !== undefined && !['revise', 'blocked'].includes(critic.failureStatus)) {
      throw new Error('acceptanceCritics[].failureStatus must be revise or blocked.');
    }
    if (critic.minStatus !== undefined && !['revise', 'blocked'].includes(critic.minStatus)) {
      throw new Error('acceptanceCritics[].minStatus must be revise or blocked.');
    }
  }
}

export function mergeQueueOptions(config, options) {
  const merged = {
    ...config,
    ...Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined))
  };
  if (!merged.queue) throw new Error('queue command requires --queue or config.queue.');
  merged.queue = normalizeLoopId(merged.queue);
  if (merged.leaseMs !== undefined && merged.leaseMs < MIN_CONFIGURED_QUEUE_LEASE_MS) {
    throw new Error(`--lease-ms for a queue runner must be at least ${MIN_CONFIGURED_QUEUE_LEASE_MS}: a shorter lease can expire while the runner is busy with synchronous work.`);
  }
  return merged;
}

async function readQueueLock(root, queue) {
  const lockFile = path.join(queueDirFor(root, queue), 'queue.lock');
  try {
    return await readJson(lockFile);
  } catch {
    return null;
  }
}

// A queue lock records its holder's identity (lib/lock-owner.mjs). A holder on
// this host is judged by its process: a missing pid, a pid now used by another
// process, or a lock from before a reboot is dead. A holder on another host
// cannot be probed, so only its lease expiry (which it renews while working)
// decides; such a lock counts as owned until it expires.
//
// A holder on this same machine (same hostname and boot) but in another PID
// namespace, typically a container that was restarted, cannot be probed
// either, but it shares this clock: it renews at least every
// QUEUE_LOCK_MAX_RENEWAL_INTERVAL_MS, so a lock whose last renewal is older
// than QUEUE_LOCK_SIBLING_STALE_MS belongs to a holder that is gone. Waiting
// for the whole lease instead (30 minutes by default) stalled the queue after
// every container restart.
const QUEUE_LOCK_MAX_RENEWAL_INTERVAL_MS = 30 * 1000;
const QUEUE_LOCK_SIBLING_STALE_MS = 2 * 60 * 1000;
function queueLockOwnerAlive(lock, now = Date.now()) {
  if (!lock) return false;
  const liveness = ownerLiveness(lock);
  if (liveness === 'alive') return true;
  if (liveness !== 'foreign') return false;
  const sameMachine = lock.host === hostname() && typeof lock.boot_id === 'string' && lock.boot_id === currentBootId();
  if (!sameMachine) return true;
  const lastBeat = Date.parse(lock.renewedAt ?? lock.acquiredAt ?? '');
  return Number.isFinite(lastBeat) && now - lastBeat < QUEUE_LOCK_SIBLING_STALE_MS;
}

const QUEUE_LOCK_UNREADABLE_GRACE_MS = 30 * 1000;
const QUEUE_LOCK_RECLAIM_STALE_MS = 10 * 1000;

// Decide whether an existing lock file still protects a runner. An unreadable
// lock is normal for a moment while its creator writes it, so it only counts
// as stale after a grace period.
async function queueLockState(root, queue, now) {
  const lockFile = path.join(queueDirFor(root, queue), 'queue.lock');
  let info;
  try { info = await stat(lockFile); } catch (error) {
    if (error?.code === 'ENOENT') return { present: false };
    throw error;
  }
  const lock = await readQueueLock(root, queue);
  if (!lock) return { present: true, lock: null, held: now - info.mtimeMs < QUEUE_LOCK_UNREADABLE_GRACE_MS, ownerAlive: false, reason: 'unreadable_lock' };
  const ownerAlive = queueLockOwnerAlive(lock, now);
  return { present: true, lock, held: Date.parse(lock.expiresAt) > now && ownerAlive, ownerAlive };
}

async function acquireQueueLock(root, queue, leaseMs) {
  const lockFile = path.join(queueDirFor(root, queue), 'queue.lock');
  const now = Date.now();
  const state = await queueLockState(root, queue, now);
  if (state.present && state.held) return { acquired: false, lock: state.lock };
  let reclaimedLock = null;
  if (state.present) {
    // Reclaiming means deleting someone else's lock file. Serialize it with
    // an atomic mkdir so two runners cannot both delete-and-create, and
    // re-check the lock inside the critical section.
    const mutex = `${lockFile}.reclaim`;
    try {
      await mkdir(mutex);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const info = await stat(mutex).catch(() => null);
      if (info && now - info.mtimeMs > QUEUE_LOCK_RECLAIM_STALE_MS) await rmdir(mutex).catch(() => {});
      return { acquired: false, lock: state.lock };
    }
    try {
      const current = await queueLockState(root, queue, Date.now());
      if (current.present && current.held) return { acquired: false, lock: current.lock };
      if (current.present) {
        if (current.lock?.acquiredAt !== state.lock?.acquiredAt || current.lock?.pid !== state.lock?.pid) {
          return { acquired: false, lock: current.lock };
        }
        await rm(lockFile, { force: true });
        reclaimedLock = {
          lock: current.lock,
          reason: current.reason ?? (current.ownerAlive ? 'expired_lease' : 'dead_owner_pid')
        };
      }
      return await createQueueLock(root, queue, leaseMs, reclaimedLock);
    } finally {
      await rmdir(mutex).catch(() => {});
    }
  }
  return createQueueLock(root, queue, leaseMs, null);
}

async function createQueueLock(root, queue, leaseMs, reclaimedLock) {
  const lockFile = path.join(queueDirFor(root, queue), 'queue.lock');
  const now = Date.now();
  const lock = {
    version: 1,
    queue,
    ...lockOwnerIdentity(),
    token: randomUUID(),
    acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + leaseMs).toISOString()
  };
  try {
    await writeJsonExclusive(lockFile, lock);
    return { acquired: true, lock, reclaimedLock };
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      return { acquired: false, lock: await readQueueLock(root, queue) };
    }
    throw err;
  }
}

function sameQueueLock(current, lock) {
  return Boolean(current && lock)
    && current.pid === lock.pid
    && current.acquiredAt === lock.acquiredAt
    && (current.token ?? null) === (lock.token ?? null);
}

// Extend a held lease while its runner is still working, so a long dispatch
// is not mistaken for an abandoned one. Returns false once the lock is lost,
// and null when the check could not run this time.
//
// The check and the rewrite happen inside the same reclaim mutex that
// acquireQueueLock holds while it replaces a stale lock, so a runner that
// takes the lock over cannot slip in between and have its lock overwritten.
// A lock that no longer exists is never recreated: creating a lock only
// happens through createQueueLock.
async function renewQueueLock(root, queue, lock, leaseMs) {
  const lockFile = path.join(queueDirFor(root, queue), 'queue.lock');
  const mutex = `${lockFile}.reclaim`;
  try {
    await mkdir(mutex);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    // A reclaim mutex left by a process that crashed inside it would make
    // every renewal skip until the lease expired and another runner took the
    // task over mid-run. Recover it the same way acquireQueueLock does.
    const info = await stat(mutex).catch(() => null);
    if (!info || Date.now() - info.mtimeMs <= QUEUE_LOCK_RECLAIM_STALE_MS) return null;
    await rmdir(mutex).catch(() => {});
    try {
      await mkdir(mutex);
    } catch (retryError) {
      if (retryError?.code === 'EEXIST') return null;
      throw retryError;
    }
  }
  try {
    const current = await readQueueLock(root, queue);
    if (!sameQueueLock(current, lock)) return false;
    await writeJson(lockFile, { ...current, expiresAt: new Date(Date.now() + leaseMs).toISOString(), renewedAt: new Date().toISOString() });
    return true;
  } finally {
    await rmdir(mutex).catch(() => {});
  }
}

// Release only a lock this holder still owns. The compare and the removal run
// inside the reclaim mutex, like renewal: otherwise another runner could
// replace an expired lock between the read and the rm, and this release would
// delete the new owner's lock. When the mutex stays busy (another runner is
// reclaiming), leave the lock alone: it is either being taken over already or
// expires on its own.
async function releaseQueueLock(root, queue, lock) {
  const lockFile = path.join(queueDirFor(root, queue), 'queue.lock');
  const mutex = `${lockFile}.reclaim`;
  // Wait at least until a crash-left mutex counts as stale and is removed
  // below; giving up sooner left this runner's own lock behind, so the next
  // run in the same process was refused as locked until the lease expired.
  const deadline = Date.now() + QUEUE_LOCK_RECLAIM_STALE_MS + 5000;
  while (true) {
    try {
      await mkdir(mutex);
      break;
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      if (error?.code !== 'EEXIST') throw error;
      const info = await stat(mutex).catch(() => null);
      if (info && Date.now() - info.mtimeMs > QUEUE_LOCK_RECLAIM_STALE_MS) await rmdir(mutex).catch(() => {});
      else if (Date.now() >= deadline) return;
      else await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  try {
    if (sameQueueLock(await readQueueLock(root, queue), lock)) await rm(lockFile, { force: true });
  } finally {
    await rmdir(mutex).catch(() => {});
  }
}

// Renew a third of the way through each lease. There is no fixed floor: a
// 250 ms floor let a lease shorter than about 750 ms expire between renewals
// while its runner was working. Configured leases are at least
// MIN_QUEUE_LEASE_MS. Configured queue leases (queue config, --lease-ms for
// queue runners) must be at least MIN_CONFIGURED_QUEUE_LEASE_MS: a 1000 ms
// lease could expire while a healthy runner was busy with synchronous work
// (about a second to classify 16 MB of output) and the task was dispatched
// again. Library callers may still use shorter leases (down to
// MIN_QUEUE_LEASE_MS) for tests.
const MIN_QUEUE_LEASE_MS = 1000;
const MIN_CONFIGURED_QUEUE_LEASE_MS = 10_000;
function leaseRenewalIntervalMs(leaseMs) {
  return Math.min(Math.max(10, Math.floor(leaseMs / 3)), QUEUE_LOCK_MAX_RENEWAL_INTERVAL_MS);
}

// Inbox file names are task ids and must not change, so fairness comes from
// the task's queue position: a continuation that runQueueOnce puts back in the
// inbox carries `queueOrderAt` (its requeue time) and waits behind tasks that
// were queued before it. Other tasks keep their enqueue order; unreadable or
// unstamped files sort first, as before, so they are quarantined promptly.
// queue-peek lists the inbox in this same order, so its first task is the one
// the runner takes next. The sort is stable: ties keep filename order.
async function orderedInboxEntries(root, queue) {
  const dir = queueSubdirFor(root, queue, 'inbox');
  const files = await listJson(dir);
  const entries = [];
  for (const file of files) {
    let task = null;
    let order = 0;
    try {
      task = await readJson(path.join(dir, file));
      order = Date.parse(task?.queueOrderAt ?? task?.enqueuedAt ?? '') || 0;
    } catch {
      task = null;
    }
    entries.push({ file, full: path.join(dir, file), task, order });
  }
  return entries.sort((a, b) => a.order - b.order);
}

async function nextQueuedTaskFile(root, queue) {
  const entries = await orderedInboxEntries(root, queue);
  for (const entry of entries) {
    if (entry.task?.verificationWait && await registeredVerificationWait(root, entry.task, { receipt: entry.task.verificationWait.receipt })) continue;
    return entry.full;
  }
  return null;
}

async function findTaskFile(root, queue, taskId, subdirs = ['inbox', 'active', 'waiting', 'failed', 'done', 'canceled']) {
  // Task ids reach here from CLI flags; never let one escape the queue.
  const id = safeTaskId(String(taskId ?? '').replace(/\.json$/, ''));
  const wanted = `${id}.json`;
  for (const subdir of subdirs) {
    const file = path.join(queueSubdirFor(root, queue, subdir), wanted);
    if (await exists(file)) return { file, subdir };
  }
  return null;
}

export async function queuePeek(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  await ensureQueueDirs(root, normalized);
  const limit = options.limit ?? 5;
  const entries = await orderedInboxEntries(root, normalized);
  const tasks = [];
  for (const entry of entries.slice(0, limit)) {
    const task = entry.task ?? {};
    tasks.push({
      id: task.id ?? entry.file.replace(/\.json$/, ''),
      title: task.title,
      status: task.status,
      attempts: task.attempts ?? 0,
      enqueuedAt: task.enqueuedAt,
      ...(task.queueOrderAt ? { queueOrderAt: task.queueOrderAt } : {}),
      ...(task.verificationWait ? { verification_wait: task.verificationWait } : {}),
      ...(entry.task ? {} : { unreadable: true }),
      file: path.relative(root, entry.full)
    });
  }
  return { queue: normalized, tasks };
}

// Ask a running dispatcher to stop: runCommand polls this marker and kills the
// process group. Used when an operator takes a task out of active/.
async function requestTaskStop(root, queue, taskId, reason, replacementTaskId = null) {
  await writeJson(path.join(taskRuntimeDirFor(root, queue, taskId), 'supersede_request.json'), {
    version: 1,
    requestedAt: new Date().toISOString(),
    activeTaskId: taskId,
    reason,
    // A stop with a replacement (a project item took over) is a supersede.
    kind: replacementTaskId ? 'replaced' : 'operator_stop',
    ...(replacementTaskId ? { replacementTaskId } : {}),
    status: 'requested'
  });
}

// A supersede marker only applies to the run it was written for. An operator
// requeue or verified resume records supersedeClearedAt, and older markers are
// discarded so the restarted task actually runs.
async function currentSupersedeRequest(root, queue, task) {
  const file = path.join(taskRuntimeDirFor(root, queue, task.id), 'supersede_request.json');
  if (!(await exists(file))) return null;
  const request = await readJson(file).catch(() => ({}));
  const clearedAt = Date.parse(task.supersedeClearedAt ?? '');
  const requestedAt = Date.parse(request.requestedAt ?? '');
  if (Number.isFinite(clearedAt) && (!Number.isFinite(requestedAt) || requestedAt <= clearedAt)) {
    await rm(file, { force: true });
    return null;
  }
  return { file, request };
}

export async function queueCancel(root, queue, taskId, options = {}) {
  const normalized = normalizeLoopId(queue);
  await ensureQueueDirs(root, normalized);
  return withGateLock(root, normalized, async () => {
    // Queued, waiting (on a person) and failed tasks can be canceled; a
    // running one only with includeActive. done/ and canceled/ are final.
    const found = await findTaskFile(root, normalized, taskId, ['inbox', 'waiting', 'failed', ...(options.includeActive ? ['active'] : [])]);
    if (options.protectWaiting && found?.subdir === 'waiting') return { status: 'waiting_for_human' };
    if (!found) {
      const running = !options.includeActive && await findTaskFile(root, normalized, taskId, ['active']);
      throw new Error(running
        ? `Task ${taskId} is running; pass --include-active to stop and cancel it.`
        : `Task not found in cancelable state: ${taskId} (only queued, waiting and stopped tasks can be canceled; done and canceled tasks are final).`);
    }
    const task = await readJson(found.file);
    const canceledFile = path.join(queueSubdirFor(root, normalized, 'canceled'), path.basename(found.file));
    const tx = options[routeTransaction];
    if (tx && !sameRouteGeneration(tx, task)) return { status: 'requeued' };
    // Keep the active target discoverable until the stop is durable. A
    // failed marker write must leave the relay intent retryable.
    if (found.subdir === 'active') await requestTaskStop(root, normalized, task.id, options.stopReason ?? 'operator_cancel', options.replacedBy?.taskId ?? null);
    // Move, then rewrite: the runner treats a missing active file as taken
    // over by an operator and will not write its own copy.
    await rename(found.file, canceledFile);
    const canceled = {
      ...task,
      status: 'canceled',
      canceledAt: new Date().toISOString(),
      canceledFrom: found.subdir,
      cancelReason: options.reason ?? null,
      ...(options.replacedBy ? { replacedBy: options.replacedBy } : {})
    };
    delete canceled.waitingGateId;
    delete canceled.waitKind;
    delete canceled.waitingSince;
    delete canceled.runtimeBlockedRetryAt;
    delete canceled.runtimeBlockedResumePending;
    await writeJson(canceledFile, canceled);
    // A late reply to a canceled task's gate must not revive the task.
    const closedGates = await closeWaitingGatesForTask(root, normalized, task.id, 'canceled', 'operator');
    return { queue: normalized, taskId: task.id, from: found.subdir, file: path.relative(root, canceledFile), ...(closedGates.length ? { closedGates } : {}) };
  });
}

export async function queueRequeue(root, queue, taskId, options = {}) {
  const normalized = normalizeLoopId(queue);
  await ensureQueueDirs(root, normalized);
  // done/ only when asked for by name (an amended finished task runs again).
  const allowedSources = ['failed', 'active', 'waiting', 'canceled', ...(options.from === 'done' ? ['done'] : [])];
  if (options.from && !allowedSources.includes(options.from)) throw new Error(`Unsupported requeue source: ${options.from}`);
  return withGateLock(root, normalized, async () => {
    const found = await findTaskFile(root, normalized, taskId, options.from ? [options.from] : allowedSources);
    if (!found) throw new Error(`Task not found in requeueable state: ${taskId}`);
    const task = await readJson(found.file);
    // Stopped because a confirmed change drops its item: it would run on an
    // item about to be dropped. Cancel the change first (that requeues it).
    if (found.subdir === 'canceled' && !options.changeUndo && task.projectId && String(task.cancelReason ?? '').startsWith('dropped_by_change_')) {
      const project = normalizeProjectId(task.projectId);
      const pending = (await listChangeRecords(root, project).catch(() => [])).filter((change) => ['confirmed', 'applying'].includes(change.status));
      let holder = pending.find((change) => (change.stoppedTasks ?? []).some((entry) => entry.taskId === task.id));
      // Or a pending change drops the task's item (it holds no stopped task).
      for (const change of holder ? [] : pending) {
        const proposal = change.proposalFile ? await readJson(path.join(root, ...String(change.proposalFile).split('/'))).catch(() => null) : null;
        if ((Array.isArray(proposal?.cancel) ? proposal.cancel : []).some((entry) => String(entry?.id) === String(task.backlogItemId))) { holder = change; break; }
      }
      const holds = holder && (holder.stoppedTasks ?? []).some((entry) => entry.taskId === task.id);
      if (holder) throw new Error(`Task ${task.id} was stopped because change ${holder.id} drops its item ${task.backlogItemId}; that change is ${holder.status}. ${holds ? `Cancel the change (LOOP CR ${task.projectId}:${holder.id} cancel) to run it again.` : `Cancel the change (LOOP CR ${task.projectId}:${holder.id} cancel), then requeue it.`}`);
    }
    const inboxFile = path.join(queueSubdirFor(root, normalized, 'inbox'), path.basename(found.file));
    if (found.subdir === 'active') await requestTaskStop(root, normalized, task.id, 'operator_requeue');
    await rename(found.file, inboxFile);
    const requeuedAt = new Date().toISOString();
    const requeued = {
      ...task,
      status: 'queued',
      requeuedAt,
      requeuedFrom: found.subdir,
      supersedeClearedAt: requeuedAt,
      requeueGeneration: randomUUID(),
      // An operator's requeue (or an amendment) starts with fresh recovery
      // and continuation budgets.
      runtimeRecoveryCount: 0,
      runtimeBlockedRetries: 0,
      idleContinuationCount: 0,
      continuationsSinceReview: 0,
      batchContinuationCount: 0,
      usageLimitWaits: 0
    };
    // Stopped because a change dropped its item, and now run again (by hand,
    // or because the change was undone): ordinary work, not a stopped task.
    if (found.subdir === 'canceled' && String(task.cancelReason ?? '').startsWith('dropped_by_change_')) {
      delete requeued.cancelReason;
      delete requeued.canceledAt;
      delete requeued.canceledFrom;
    }
    delete requeued.runtimeBlockedRetryAt;
    delete requeued.usageLimitResetAt;
    delete requeued.usageLimitResetReported;
    delete requeued.usageLimitReportedResetAt;
    delete requeued.usageLimitCappedChecks;
    delete requeued.workerUnavailable;
    // The operator chose to run it now: a queue hold this task's limit
    // started ends too (queue-resume ends any hold).
    const hold = await readProviderHold(root, normalized).catch(() => null);
    const providerHoldCleared = hold?.taskId === task.id ? hold.until : null;
    if (providerHoldCleared) await rm(providerHoldPath(root, normalized), { force: true });
    // The operator chose to run the task again instead of waiting: close its
    // gates (a gate can be open while the task is in failed/ or active/ too)
    // so the next notify pass does not park it again and a late reply is
    // refused (gate_not_waiting).
    const closedGates = await closeWaitingGatesForTask(root, normalized, task.id, 'superseded', 'operator_requeue');
    // A decision on the previous result is history, not a decision on the
    // run this requeue starts.
    await archiveHumanReviewDecision(root, normalized, task.id, requeuedAt);
    delete requeued.waitingGateId;
    delete requeued.waitKind;
    delete requeued.waitingSince;
    await writeJson(inboxFile, requeued);
    return { queue: normalized, taskId: task.id, from: found.subdir, file: path.relative(root, inboxFile), ...(closedGates.length ? { closedGates } : {}), ...(providerHoldCleared ? { providerHoldCleared } : {}) };
  });
}

function renderRevisionTaskBody(task, run, revisionRequest, amendments = []) {
  const lines = [];
  lines.push('Revision round for a loop-managed task.');
  lines.push('');
  lines.push(`Original task id: ${task.id}`);
  lines.push(`Original title: ${task.title}`);
  lines.push(`Source run: ${task.runPath ?? run.runPath ?? 'unknown'}`);
  lines.push(`Revision request: ${run.revisionRequest?.path ?? 'unknown'}`);
  lines.push(`Final judgement: ${run.finalJudgement?.outcome ?? 'unknown'}`);
  lines.push('');
  lines.push('Original task body:');
  lines.push(task.body ?? '');
  lines.push('');
  // A revision is a new task with its own (empty) amendments: carry the
  // previous round's amendments into its body so they are not lost.
  if (amendments.length) {
    lines.push('Amendments to the original task (part of the task):');
    for (const item of amendments) lines.push(`- ${item}`);
    lines.push('');
  }
  lines.push('Revision goals:');
  for (const goal of revisionRequest.revision_goals ?? []) {
    lines.push(`- checkpoint=${goal.checkpoint_id ?? 'none'} check=${goal.check ?? 'unknown'}`);
    if (goal.critic) lines.push(`  critic: ${goal.critic}`);
    if (goal.critic_focus) lines.push(`  focus: ${goal.critic_focus}`);
    if (Array.isArray(goal.missing_evidence) && goal.missing_evidence.length > 0) {
      lines.push(`  missing_evidence: ${goal.missing_evidence.join(', ')}`);
    }
    if (goal.evidence) lines.push(`  evidence: ${goal.evidence}`);
    if (goal.suggested_fix) lines.push(`  suggested_fix: ${goal.suggested_fix}`);
    if (Array.isArray(goal.next_development_goals) && goal.next_development_goals.length > 0) {
      lines.push('  next_development_goals:');
      for (const nextGoal of goal.next_development_goals) lines.push(`  - ${nextGoal}`);
    }
  }
  lines.push('');
  lines.push('Next checkpoint requirements:');
  lines.push(`- suggested_id: ${revisionRequest.next_checkpoint?.suggested_id ?? 'cp_next'}`);
  lines.push(`- required_status: ${revisionRequest.next_checkpoint?.required_status ?? 'ready_for_acceptance'}`);
  lines.push(`- required_fields: ${(revisionRequest.next_checkpoint?.required_fields ?? []).join(', ')}`);
  lines.push('');
  lines.push('Carry forward the task contract, acceptance plan, blocked actions, and human gate constraints from the previous round.');
  lines.push('');
  lines.push('Anti-loop requirements:');
  lines.push('- Do not repeat the same failed approach unchanged.');
  lines.push('- State what new evidence, diagnosis, implementation tactic, or verification step makes this round different.');
  lines.push('- If no meaningful strategy change is available, stop and mark the task blocked for human judgement.');
  return lines.join('\n').trim();
}

function appendRevisionStrategy(body, strategy) {
  if (strategy === undefined || strategy === null) return String(body ?? '').trim();
  const text = String(strategy).trim();
  if (!text) throw new Error('Revision strategy must be a non-empty string.');
  const strategyLines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return [
    String(body ?? '').trim(),
    '',
    'Changed strategy:',
    ...strategyLines.map((line) => `strategy: ${line}`)
  ].join('\n').trim();
}

const DEFAULT_REVISION_POLICY = {
  enabled: true,
  maxRevisionRounds: 3,
  sameFailureThreshold: 2,
  requireStrategyChange: true,
  strategyChangeFailureThreshold: 2
};

function resolveRevisionPolicy(options = {}) {
  return {
    ...DEFAULT_REVISION_POLICY,
    ...(options.revisionPolicy ?? {})
  };
}

function compactRevisionText(value) {
  return String(value ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function revisionRequestSignature(request) {
  const goals = request?.revision_goals ?? [];
  if (!Array.isArray(goals) || goals.length === 0) return null;
  return goals.map((goal) => [
    compactRevisionText(goal.source),
    compactRevisionText(goal.check),
    compactRevisionText(goal.evidence),
    compactRevisionText(goal.suggested_fix)
  ].join('|')).sort().join('\n');
}

const STRATEGY_DIFF_STOPWORDS = new Set([
  'this',
  'that',
  'with',
  'from',
  'into',
  'until',
  'before',
  'after',
  'next',
  'task',
  'body',
  'round',
  'revision',
  'checkpoint',
  'required',
  'evidence',
  'suggested',
  'unknown',
  'development',
  'acceptance',
  'review',
  'status',
  'ready',
  'none'
]);

const STRATEGY_SIGNAL_PATTERNS = [
  /\bchanged?\s+strategy\b/i,
  /\bnew\s+(?:evidence|diagnosis|implementation|tactic|verification|approach|artifact)\b/i,
  /\bstrategy\s*:/i,
  /\bapproach\s*:/i,
  /\bdiagnosis\s*:/i,
  /\btactic\s*:/i,
  /\bverification\s*:/i,
  /\bdifferent\b/i,
  /\binstead of\b/i,
  /策略/,
  /差异/,
  /新的/,
  /不同/
];

const GENERATED_REVISION_BODY_LINES = new Set([
  'Revision round for a loop-managed task.',
  'Original task body:',
  'Revision goals:',
  'Next checkpoint requirements:',
  'Carry forward the task contract, acceptance plan, blocked actions, and human gate constraints from the previous round.',
  'Anti-loop requirements:',
  '- Do not repeat the same failed approach unchanged.',
  '- State what new evidence, diagnosis, implementation tactic, or verification step makes this round different.',
  '- If no meaningful strategy change is available, stop and mark the task blocked for human judgement.'
]);

function uniqueStrings(values, limit = 20) {
  const seen = new Set();
  const result = [];
  for (const value of values ?? []) {
    const text = String(value ?? '').trim();
    if (!text || seen.has(text)) continue;
    seen.add(text);
    result.push(text);
    if (result.length >= limit) break;
  }
  return result;
}

function goalSummary(goal) {
  const parts = [
    goal.critic ? `critic=${goal.critic}` : null,
    goal.check ? `check=${goal.check}` : null,
    Array.isArray(goal.missing_evidence) && goal.missing_evidence.length > 0
      ? `missing=${goal.missing_evidence.join(',')}`
      : null
  ].filter(Boolean);
  return parts.join(' ') || goal.suggested_fix || goal.evidence || 'revision goal';
}

function goalTextForDiff(goal) {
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

function strategyKeywords(value, limit = 12) {
  return uniqueStrings(tokenizePatternText(value)
    .filter((token) => token.length >= 3 && !STRATEGY_DIFF_STOPWORDS.has(token)), limit);
}

function lineHasStrategySignal(line) {
  return STRATEGY_SIGNAL_PATTERNS.some((pattern) => pattern.test(line));
}

function extractStrategySignalLines(body) {
  const lines = String(body ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => !GENERATED_REVISION_BODY_LINES.has(line));
  return uniqueStrings(lines.filter(lineHasStrategySignal), 12);
}

function buildRevisionStrategyDiff(task, run, revisionRequest, body) {
  const bodyText = String(body ?? '');
  const bodyTokens = new Set(tokenizePatternText(bodyText));
  const strategySignalLines = extractStrategySignalLines(bodyText);
  const explicitStrategy = strategySignalLines.length > 0;
  const previousTargets = (revisionRequest.revision_goals ?? []).map((goal, index) => {
    const keywords = strategyKeywords(goalTextForDiff(goal));
    return {
      index,
      checkpoint_id: goal.checkpoint_id ?? null,
      check: goal.check ?? null,
      critic: goal.critic ?? null,
      missing_evidence: goal.missing_evidence ?? [],
      keywords,
      summary: goalSummary(goal)
    };
  });
  const targetDeltas = previousTargets.map((target) => {
    const matchedKeywords = target.keywords.filter((keyword) => bodyTokens.has(keyword));
    const hasTargetCoverage = target.keywords.length === 0 || matchedKeywords.length > 0;
    const hasGoalSpecificStrategy = strategySignalLines.some((line) => {
      const lineTokens = new Set(tokenizePatternText(line));
      return target.keywords.some((keyword) => lineTokens.has(keyword));
    });
    return {
      target_index: target.index,
      checkpoint_id: target.checkpoint_id,
      check: target.check,
      critic: target.critic,
      carried_forward: hasTargetCoverage,
      matched_keywords: matchedKeywords,
      changed_strategy_detected: hasGoalSpecificStrategy,
      assessment: hasGoalSpecificStrategy
        ? 'strategy_changed'
        : hasTargetCoverage
          ? 'target_carried_forward_strategy_needed'
          : 'target_not_visible_in_next_body'
    };
  });
  const uncoveredTargets = targetDeltas.filter((item) => !item.carried_forward);
  const needsStrategy = targetDeltas.filter((item) => !item.changed_strategy_detected);
  const recommendations = [
    ...(uncoveredTargets.length > 0 ? ['Bring every failed revision target into the next task body before dispatch.'] : []),
    ...(needsStrategy.length > 0 ? ['Add a concrete changed strategy line for each carried-forward target: new diagnosis, tactic, evidence source, or verification step.'] : [])
  ];
  return {
    generated_by: 'revision_strategy_diff_v1',
    source_task_id: task.id,
    source_run: task.runPath ?? run.runPath ?? null,
    revision_request: run.revisionRequest?.path ?? null,
    next_task_body_mode: body === (task.body ?? '') ? 'source_body' : 'generated_or_override',
    previous_failure_targets: previousTargets,
    next_task_body: {
      line_count: bodyText.split(/\r?\n/).filter((line) => line.trim()).length,
      explicit_strategy_lines: strategySignalLines,
      has_explicit_strategy_signal: explicitStrategy
    },
    target_deltas: targetDeltas,
    summary: {
      total_targets: previousTargets.length,
      carried_forward_targets: targetDeltas.filter((item) => item.carried_forward).length,
      targets_with_changed_strategy: targetDeltas.filter((item) => item.changed_strategy_detected).length,
      targets_needing_strategy_detail: needsStrategy.length,
      uncovered_targets: uncoveredTargets.length
    },
    recommendations
  };
}

async function revisionSignatureForAttempt(root, attempt) {
  const rel = attempt?.run?.revisionRequest?.path;
  if (!rel) return null;
  try {
    return revisionRequestSignature(await readJson(path.join(root, safeRelativePath(rel, 'lineage revision request path'))));
  } catch {
    return null;
  }
}

function revisionStrategyNeedsDetail(diff) {
  return (diff?.summary?.targets_needing_strategy_detail ?? 0) > 0
    || (diff?.summary?.uncovered_targets ?? 0) > 0;
}

async function assessRevisionPolicy(root, queue, task, revisionRequest, revisionStrategyDiff, policy, options = {}) {
  const nextRound = (task.revisionRound ?? 0) + 1;
  const guard = {
    enabled: policy.enabled !== false,
    maxRevisionRounds: policy.maxRevisionRounds ?? null,
    sameFailureThreshold: policy.sameFailureThreshold ?? null,
    requireStrategyChange: policy.requireStrategyChange !== false,
    strategyChangeFailureThreshold: policy.strategyChangeFailureThreshold ?? null,
    nextRound,
    allowed: true,
    bypassed: Boolean(options.force),
    repeatedFailureSignatureCount: 0,
    repeatedMissingStrategyCount: 0,
    reasons: [],
    strategyChangeRequired: policy.requireStrategyChange !== false,
    strategyChangeSummary: revisionStrategyDiff?.summary ?? null
  };

  if (!guard.enabled) return guard;

  let lineage = null;
  const getLineage = async () => {
    lineage ??= await queueLineage(root, queue, task.id);
    return lineage;
  };

  if (policy.maxRevisionRounds && nextRound > policy.maxRevisionRounds) {
    guard.allowed = false;
    guard.reasons.push(`revision round ${nextRound} exceeds maxRevisionRounds ${policy.maxRevisionRounds}`);
  }

  const currentSignature = revisionRequestSignature(revisionRequest);
  if (currentSignature && policy.sameFailureThreshold) {
    const lineageForSignature = await getLineage();
    let contiguous = 1;
    const previousAttempts = lineageForSignature.attempts
      .filter((attempt) => attempt.taskId !== task.id)
      .sort((a, b) => (b.revisionRound ?? 0) - (a.revisionRound ?? 0));
    for (const attempt of previousAttempts) {
      const signature = await revisionSignatureForAttempt(root, attempt);
      if (signature !== currentSignature) break;
      contiguous += 1;
    }
    guard.repeatedFailureSignatureCount = contiguous;
    if (contiguous >= policy.sameFailureThreshold) {
      guard.allowed = false;
      guard.reasons.push(`same revision failure signature repeated ${contiguous} time(s)`);
    }
  }

  const strategyThreshold = policy.strategyChangeFailureThreshold ?? policy.sameFailureThreshold ?? 2;
  if (policy.requireStrategyChange !== false && revisionStrategyNeedsDetail(revisionStrategyDiff) && strategyThreshold) {
    let contiguous = 1;
    if ((task.revisionRound ?? 0) > 0 && revisionStrategyNeedsDetail(task.revisionStrategyDiff)) {
      contiguous += 1;
    }
    const lineageForStrategy = await getLineage();
    const olderAttempts = lineageForStrategy.attempts
      .filter((attempt) => attempt.taskId !== task.id && (attempt.revisionRound ?? 0) < (task.revisionRound ?? 0))
      .sort((a, b) => (b.revisionRound ?? 0) - (a.revisionRound ?? 0));
    for (const attempt of olderAttempts) {
      if (!revisionStrategyNeedsDetail(attempt.revisionStrategyDiff)) break;
      contiguous += 1;
    }
    guard.repeatedMissingStrategyCount = contiguous;
    if (contiguous >= strategyThreshold) {
      guard.allowed = false;
      guard.reasons.push(`changed strategy missing for ${contiguous} consecutive revision task(s)`);
    }
  } else if (policy.requireStrategyChange !== false) {
    guard.repeatedMissingStrategyCount = 0;
  }

  if (!guard.allowed && options.force) {
    guard.allowed = true;
    guard.reasons.push('guard bypassed by --force');
  }
  return guard;
}

const HUMAN_DECISIONS = new Set(['approve', 'request_changes', 'reject']);

function normalizeHumanDecision(decision) {
  if (typeof decision !== 'string' || !HUMAN_DECISIONS.has(decision)) {
    throw new Error('Human decision must be approve, request_changes, or reject.');
  }
  return decision;
}

async function latestHumanDecision(root, queue, taskId) {
  const file = path.join(taskRuntimeDirFor(root, queue, taskId), 'human_review_decision.json');
  if (!(await exists(file))) return null;
  return {
    file: path.relative(root, file),
    decision: await readJson(file)
  };
}

function buildHumanRevisionRequest(task, decision, lineage) {
  const latestAttempt = lineage.attempts[lineage.attempts.length - 1] ?? null;
  const nextRound = (latestAttempt?.revisionRound ?? task.revisionRound ?? 0) + 1;
  const nextCheckpoint = `cp${Math.max(nextRound + 1, 2)}`;
  return {
    version: 1,
    task_id: task.id,
    generated_by: 'human_gate_revision_request_v1',
    source_human_review_decision: 'human_review_decision.json',
    status: 'requested',
    summary: 'Human reviewer requested changes before approval.',
    revision_goals: [
      {
        checkpoint_id: latestAttempt?.revisionNextCheckpoint ?? latestAttempt?.run?.revisionRequest?.nextCheckpoint ?? null,
        source: 'human_review_decision',
        check: 'human_requested_changes',
        evidence: decision.comment ?? decision.reason ?? 'Human reviewer requested changes.',
        suggested_fix: decision.comment ?? decision.reason ?? 'Revise the output according to the human review decision.'
      }
    ],
    carry_forward: {
      root_task_id: lineage.rootTaskId,
      current_path: lineage.currentPath,
      previous_attempts: lineage.totalKnownAttempts
    },
    next_checkpoint: {
      suggested_id: nextCheckpoint,
      required_status: 'ready_for_acceptance',
      required_fields: ['summary', 'files_changed', 'verification', 'blockers', 'risks', 'next_action']
    },
    created_at: decision.created_at
  };
}

// A task moved by a concurrent requeue or runner while its decision was
// being recorded is reported as moved, at whichever step noticed it.
export async function queueHumanDecision(root, queue, taskId, options = {}) {
  try {
    return await recordQueueHumanDecision(root, queue, taskId, options);
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`Task ${taskId} moved while the decision was being recorded (queued to run again, or claimed); check queue-status and decide on its current result.`);
    throw error;
  }
}

async function recordQueueHumanDecision(root, queue, taskId, options = {}) {
  const normalized = normalizeLoopId(queue);
  await ensureQueueDirs(root, normalized);
  const found = await findTaskFile(root, normalized, taskId);
  if (!found) throw new Error(`Task not found for human decision: ${taskId}`);
  // Moved between the lookup and the read (a requeue or runner took it).
  const task = await readJson(found.file).catch((error) => {
    if (error?.code === 'ENOENT') throw new Error(`Task ${taskId} moved while the decision was being recorded (queued to run again, or claimed); check queue-status and decide on its current result.`);
    throw error;
  });
  const decision = normalizeHumanDecision(options.decision);
  const lineage = await queueLineage(root, normalized, task.id);
  const latestAttempt = lineage.attempts[lineage.attempts.length - 1] ?? null;
  const latestOutcome = latestAttempt?.run?.finalJudgement?.outcome ?? null;
  // An amendment or requeue after the review queued the task to run again:
  // deciding on the old result would drop that work (and write files for a
  // task that is not waiting for a decision).
  if (['inbox', 'active'].includes(found.subdir) && !options.force) {
    throw new Error(`Task ${task.id} was queued to run again after its review (an amendment or requeue); decide on the new result when it is ready.`);
  }
  const dir = taskRuntimeDirFor(root, normalized, task.id);
  const file = path.join(dir, 'human_review_decision.json');
  const artifact = {
    version: 1,
    task_id: task.id,
    queue: normalized,
    generated_by: 'human_gate_decision_v1',
    decision,
    comment: options.comment ?? options.reason ?? null,
    reviewer: options.reviewer ?? 'human',
    task_state: {
      location: found.subdir,
      status: task.status ?? null,
      file: path.relative(root, found.file)
    },
    lineage: {
      rootTaskId: lineage.rootTaskId,
      requestedTaskId: lineage.requestedTaskId,
      currentPath: lineage.currentPath,
      totalKnownAttempts: lineage.totalKnownAttempts,
      latestOutcome
    },
    effects: {
      approved: decision === 'approve',
      requestChanges: decision === 'request_changes',
      rejected: decision === 'reject',
      externalWrite: false,
      autoApply: false
    },
    created_at: new Date().toISOString()
  };
  // Checked and written under the gate lock (as queueRequeue archives the
  // decision under it): a requeue or amendment that lands between the check
  // above and this write must not get a decision on the old result.
  let transitionedTask = null;
  const transition = await withGateLock(root, normalized, async () => {
    let current = await findTaskFile(root, normalized, task.id);
    if (current && ['inbox', 'active'].includes(current.subdir) && !options.force) {
      throw new Error(`Task ${task.id} was queued to run again after its review (an amendment or requeue); decide on the new result when it is ready.`);
    }
    if (decision === 'approve' && !options.force) {
      if (!current || current.subdir === 'canceled' || latestAttempt?.taskId !== task.id) {
        throw new Error('Cannot approve a canceled, missing or superseded task without --force.');
      }
      // The run summary is historical. Recheck live files and use the
      // current judgement, including any operator refresh since that run.
      const check = await refreshTaskAcceptanceLocked(root, normalized, task.id);
      const judgement = check.judgement ? await readJson(path.join(root, check.judgement)) : null;
      if (!['already_current', 'refreshed'].includes(check.outcome) ||
          !['completed', 'ready_for_human_review'].includes(check.status) ||
          !['ready_for_human_review', 'ready_to_apply'].includes(judgement?.outcome)) {
        throw new Error(`Cannot approve latest outcome ${judgement?.outcome ?? check.outcome} without --force.`);
      }
      artifact.lineage.latestOutcome = judgement.outcome;
      current = await findTaskFile(root, normalized, task.id);
      if (!current || !['failed', 'done'].includes(current.subdir)) throw new Error('Cannot approve a task that moved during review.');
      artifact.task_state = { location: current.subdir, status: check.status, file: path.relative(root, current.file) };
    }
    if ((await exists(file)) && !options.force) {
      throw new Error(`Human review decision already exists: ${path.relative(root, file)}. Use --force to overwrite.`);
    }
    await writeJson(file, artifact);
    if (decision !== 'approve' || current?.subdir === 'done') return null;
    // Move re-reading where the task is now (a reply or operator action may
    // have moved it), and close any gate still waiting on it: the approved
    // task needs nothing more from the person.
    if (!current) return null;
    const completedAt = artifact.created_at;
    const currentTask = await readJson(current.file);
    const completedFile = path.join(queueSubdirFor(root, normalized, 'done'), path.basename(current.file));
    const completed = {
      ...currentTask,
      status: 'completed',
      humanApprovedAt: completedAt,
      humanReviewDecision: path.relative(root, file)
    };
    delete completed.waitingGateId;
    delete completed.waitKind;
    delete completed.waitingSince;
    if (current.file !== completedFile) await rename(current.file, completedFile);
    await writeJson(completedFile, completed);
    const closedGates = await closeWaitingGatesForTask(root, normalized, task.id, 'superseded', 'human_approved');
    const queueTransition = {
      from: current.subdir,
      to: 'done',
      status: 'completed',
      file: path.relative(root, completedFile),
      ...(closedGates.length ? { closedGates } : {})
    };
    artifact.effects.queueTransition = queueTransition;
    await writeJson(file, artifact);
    return { completed };
  });
  if (transition) transitionedTask = transition.completed;

  let revisionRequest = null;
  if (decision === 'request_changes') {
    const revisionFile = path.join(dir, 'human_revision_request.json');
    const request = buildHumanRevisionRequest(task, artifact, lineage);
    await writeJson(revisionFile, request);
    revisionRequest = {
      path: path.relative(root, revisionFile),
      request
    };
  }

  let revisionNext = null;
  if (options.enqueueRevision) {
    if (decision !== 'request_changes') throw new Error('--enqueue-revision requires --decision request_changes.');
    revisionNext = await queueRevisionNext(root, normalized, task.id, {
      title: options.title,
      task: options.task,
      strategy: options.strategy,
      force: options.force,
      // A human request_changes must respect the queue's maxRevisionRounds.
      revisionPolicy: options.revisionPolicy
    });
  }

  return {
    queue: normalized,
    taskId: task.id,
    decision,
    decisionFile: path.relative(root, file),
    revisionRequestFile: revisionRequest?.path ?? null,
    revisionNext,
    transitionedTask,
    artifact
  };
}

export async function queueRevisionPlan(root, queue, taskId, options = {}) {
  const normalized = normalizeLoopId(queue);
  const found = await findTaskFile(root, normalized, taskId, ['failed', 'done']);
  if (!found) throw new Error(`Task not found for revision: ${taskId}`);
  const task = await readJson(found.file);
  assertRevisionRoutingSource(task);
  if (!task.runPath) throw new Error(`Task has no runPath for revision: ${task.id}`);
  const run = await readJson(path.join(root, safeRelativePath(task.runPath, 'task runPath')));
  const humanDecision = await latestHumanDecision(root, normalized, task.id);
  const humanRevisionPath = humanDecision?.decision?.decision === 'request_changes'
    ? path.join(taskRuntimeDirFor(root, normalized, task.id), 'human_revision_request.json')
    : null;
  const canUseHumanRevision = humanRevisionPath && await exists(humanRevisionPath);
  if (run.finalJudgement?.outcome !== 'needs_revision' && !canUseHumanRevision) {
    throw new Error(`Task final judgement is not needs_revision and no human request_changes revision exists: ${run.finalJudgement?.outcome ?? 'missing'}`);
  }
  const revisionRequestPath = canUseHumanRevision ? path.relative(root, humanRevisionPath) : run.revisionRequest?.path;
  if (!revisionRequestPath) {
    throw new Error(`Task has no revision request: ${task.id}`);
  }
  const revisionRequest = await readJson(path.join(root, safeRelativePath(revisionRequestPath, 'revision request path')));
  const revisionPolicy = resolveRevisionPolicy(options);
  const title = options.title ?? `${task.title} revision ${revisionRequest.next_checkpoint?.suggested_id ?? 'next'}`;
  const previousContract = await readJson(path.join(taskRuntimeDirFor(root, normalized, task.id), 'task_contract.json')).catch(() => null);
  const amendments = Array.isArray(previousContract?.supplemental_requirements) ? previousContract.supplemental_requirements.map(String) : [];
  const body = appendRevisionStrategy(options.task ?? renderRevisionTaskBody(task, run, revisionRequest, amendments), options.strategy);
  const revisionStrategyDiff = buildRevisionStrategyDiff(task, run, revisionRequest, body);
  const revisionGuard = await assessRevisionPolicy(root, normalized, task, revisionRequest, revisionStrategyDiff, revisionPolicy, options);
  const plannedTask = {
    title,
    body,
    source: task.source ?? null,
    // A revision keeps how its task's risk was judged: a routed request was
    // assessed by the chat model, and its revision is the same work.
    riskAssessment: task.riskAssessment ?? null,
    projectId: task.projectId ?? task.project_id ?? null,
    backlogItemId: task.backlogItemId ?? null,
    revisionOf: task.id,
    revisionSourceRun: task.runPath,
    revisionRequestPath,
    revisionNextCheckpoint: revisionRequest.next_checkpoint?.suggested_id ?? null,
    revisionGoals: (revisionRequest.revision_goals ?? []).length,
    revisionRound: (task.revisionRound ?? 0) + 1,
    revisionStrategy: options.strategy ? String(options.strategy).trim() : null,
    revisionStrategyDiff,
    revisionPolicyGuard: revisionGuard
  };
  return {
    queue: normalized,
    generatedAt: new Date().toISOString(),
    sourceTaskId: task.id,
    sourceTaskFile: path.relative(root, found.file),
    sourceRun: task.runPath,
    revisionRequest: revisionRequestPath,
    revisionSource: canUseHumanRevision ? 'human' : 'acceptance',
    canEnqueue: revisionGuard.allowed,
    revisionPolicyGuard: revisionGuard,
    revisionStrategyDiff,
    plannedTask
  };
}

// A source task gets one live revision child. Re-running next/apply-plan
// (for example after a timeout) must not enqueue the same revision twice;
// a canceled child does not count.
async function assertNoRevisionChild(root, queue, sourceTaskId, options = {}) {
  if (!sourceTaskId || options.force) return;
  for (const subdir of ['inbox', 'active', 'waiting', 'done', 'failed']) {
    for (const file of await listJson(queueSubdirFor(root, queue, subdir))) {
      const task = await readJson(path.join(queueSubdirFor(root, queue, subdir), file)).catch(() => null);
      if (task?.revisionOf === sourceTaskId) {
        throw new Error(`Revision of ${sourceTaskId} is already enqueued as ${task.id} (${subdir}). Use --force to enqueue another.`);
      }
    }
  }
}

export async function queueRevisionNext(root, queue, taskId, options = {}) {
  const plan = await queueRevisionPlan(root, queue, taskId, options);
  if (!plan.revisionPolicyGuard.allowed) {
    throw new Error(`Revision guard blocked next round for ${taskId}: ${plan.revisionPolicyGuard.reasons.join('; ')}`);
  }
  await assertNoRevisionChild(root, plan.queue, plan.plannedTask.revisionOf, options);
  const enqueued = await enqueueTask(root, {
    queue: plan.queue,
    title: plan.plannedTask.title,
    task: plan.plannedTask.body,
    projectId: plan.plannedTask.projectId ?? undefined,
    backlogItemId: plan.plannedTask.backlogItemId ?? undefined,
    ...(plan.plannedTask.riskAssessment ? { riskAssessment: plan.plannedTask.riskAssessment } : {}),
    ...taskSourceOptions(plan.plannedTask.source)
  });
  const nextTask = {
    ...enqueued.task,
    revisionOf: plan.plannedTask.revisionOf,
    revisionSourceRun: plan.plannedTask.revisionSourceRun,
    revisionRequestPath: plan.plannedTask.revisionRequestPath,
    revisionNextCheckpoint: plan.plannedTask.revisionNextCheckpoint,
    revisionGoals: plan.plannedTask.revisionGoals,
    revisionRound: plan.plannedTask.revisionRound,
    revisionStrategy: plan.plannedTask.revisionStrategy,
    revisionStrategyDiff: plan.revisionStrategyDiff,
    revisionPolicyGuard: plan.revisionPolicyGuard
  };
  await writeJson(path.join(root, enqueued.file), nextTask);
  return {
    queue: plan.queue,
    sourceTaskId: plan.sourceTaskId,
    sourceTaskFile: plan.sourceTaskFile,
    sourceRun: plan.sourceRun,
    revisionRequest: plan.revisionRequest,
    revisionSource: plan.revisionSource,
    revisionPolicyGuard: plan.revisionPolicyGuard,
    revisionStrategyDiff: plan.revisionStrategyDiff,
    nextTask,
    file: enqueued.file
  };
}

export async function queueRevisionApplyPlan(root, planPath, options = {}) {
  const planFile = path.resolve(root, safeRelativePath(planPath, 'revision plan'));
  const plan = await readJson(planFile);
  if (!plan || typeof plan !== 'object') throw new Error('Revision plan must be a JSON object.');
  if (typeof plan.queue !== 'string' || !plan.queue.trim()) throw new Error('Revision plan is missing queue.');
  if (!plan.plannedTask || typeof plan.plannedTask !== 'object') throw new Error('Revision plan is missing plannedTask.');
  if (typeof plan.plannedTask.title !== 'string' || !plan.plannedTask.title.trim()) throw new Error('Revision plan plannedTask is missing title.');
  if (typeof plan.plannedTask.body !== 'string' || !plan.plannedTask.body.trim()) throw new Error('Revision plan plannedTask is missing body.');

  const normalized = normalizeLoopId(plan.queue);
  if (options.queue !== undefined && normalizeLoopId(options.queue) !== normalized) {
    throw new Error(`Revision plan queue ${normalized} does not match requested queue ${normalizeLoopId(options.queue)}.`);
  }

  const allowedByPlan = plan.canEnqueue !== false && plan.revisionPolicyGuard?.allowed !== false;
  if (!allowedByPlan && !options.force) {
    const reasons = plan.revisionPolicyGuard?.reasons?.join('; ') || 'plan canEnqueue=false';
    throw new Error(`Revision plan is blocked for ${plan.sourceTaskId ?? 'unknown source task'}: ${reasons}. Use --force to override.`);
  }
  await assertNoRevisionChild(root, normalized, plan.plannedTask.revisionOf ?? plan.sourceTaskId, options);

  const enqueued = await enqueueTask(root, {
    queue: normalized,
    title: plan.plannedTask.title,
    task: plan.plannedTask.body,
    projectId: plan.plannedTask.projectId ?? undefined,
    backlogItemId: plan.plannedTask.backlogItemId ?? undefined,
    ...(plan.plannedTask.riskAssessment ? { riskAssessment: plan.plannedTask.riskAssessment } : {}),
    ...taskSourceOptions(plan.plannedTask.source)
  });
  const guard = plan.revisionPolicyGuard ?? plan.plannedTask.revisionPolicyGuard ?? null;
  const nextTask = {
    ...enqueued.task,
    revisionOf: plan.plannedTask.revisionOf ?? plan.sourceTaskId ?? null,
    revisionSourceRun: plan.plannedTask.revisionSourceRun ?? plan.sourceRun ?? null,
    revisionRequestPath: plan.plannedTask.revisionRequestPath ?? plan.revisionRequest ?? null,
    revisionNextCheckpoint: plan.plannedTask.revisionNextCheckpoint ?? null,
    revisionGoals: plan.plannedTask.revisionGoals ?? 0,
    revisionRound: plan.plannedTask.revisionRound ?? null,
    revisionStrategy: plan.plannedTask.revisionStrategy ?? null,
    revisionStrategyDiff: plan.revisionStrategyDiff ?? plan.plannedTask.revisionStrategyDiff ?? null,
    revisionPolicyGuard: allowedByPlan
      ? guard
      : {
        ...(guard ?? {}),
        bypassed: true,
        allowed: true,
        reasons: [...(guard?.reasons ?? []), 'guard bypassed by --force while applying saved plan']
      },
    revisionPlanPath: path.relative(root, planFile)
  };
  await writeJson(path.join(root, enqueued.file), nextTask);
  return {
    queue: normalized,
    sourceTaskId: plan.sourceTaskId ?? nextTask.revisionOf,
    sourceTaskFile: plan.sourceTaskFile ?? null,
    sourceRun: plan.sourceRun ?? nextTask.revisionSourceRun,
    revisionRequest: plan.revisionRequest ?? nextTask.revisionRequestPath,
    revisionSource: plan.revisionSource ?? null,
    revisionPolicyGuard: nextTask.revisionPolicyGuard,
    revisionStrategyDiff: nextTask.revisionStrategyDiff,
    revisionPlan: path.relative(root, planFile),
    nextTask,
    file: enqueued.file
  };
}

function classifyRevisionPlanAction(plan) {
  if (!plan.readable) {
    return {
      recommendedAction: 'review_unreadable',
      needsAction: true,
      actionReason: 'plan JSON could not be read'
    };
  }
  if (plan.applied) {
    return {
      recommendedAction: 'ignore_applied',
      needsAction: false,
      actionReason: 'plan has already been applied'
    };
  }
  if (!plan.queueMatches) {
    return {
      recommendedAction: 'review_queue_mismatch',
      needsAction: true,
      actionReason: 'plan queue does not match the reviewed queue'
    };
  }
  if (!plan.canEnqueue || !plan.guardAllowed) {
    return {
      recommendedAction: 'review_blocked',
      needsAction: true,
      actionReason: 'revision guard blocks automatic enqueue'
    };
  }
  if (plan.stale) {
    return {
      recommendedAction: 'apply_or_refresh_stale',
      needsAction: true,
      actionReason: 'plan is enqueueable but older than the stale threshold'
    };
  }
  return {
    recommendedAction: 'apply_ready',
    needsAction: true,
    actionReason: 'plan is enqueueable and has not been applied'
  };
}

async function loadRevisionApplyReportIndex(root, reportPath, expectedQueue) {
  if (!reportPath) return null;
  const reportFile = path.resolve(root, safeRelativePath(reportPath, 'revision apply report'));
  const report = await readJson(reportFile);
  if (!report || typeof report !== 'object') throw new Error('Revision apply report must be a JSON object.');
  if (typeof report.queue !== 'string' || !report.queue.trim()) throw new Error('Revision apply report is missing queue.');
  if (report.queue !== expectedQueue) {
    throw new Error(`Revision apply report queue ${report.queue} does not match reviewed queue ${expectedQueue}.`);
  }
  if (!Array.isArray(report.applied)) throw new Error('Revision apply report is missing applied array.');
  if (!Array.isArray(report.skipped)) throw new Error('Revision apply report is missing skipped array.');

  const rel = path.relative(root, reportFile);
  const byPlan = new Map();
  const add = (plan, entry) => {
    if (!plan) return;
    if (!byPlan.has(plan)) byPlan.set(plan, []);
    byPlan.get(plan).push(entry);
  };
  for (const item of report.applied) {
    add(item.plan, {
      report: rel,
      generatedAt: report.generatedAt ?? null,
      status: 'applied',
      action: item.action ?? null,
      sourceTaskId: item.sourceTaskId ?? null,
      nextTaskId: item.nextTaskId ?? null,
      file: item.file ?? null,
      reason: null
    });
  }
  for (const item of report.skipped) {
    add(item.plan, {
      report: rel,
      generatedAt: report.generatedAt ?? null,
      status: 'skipped',
      action: item.action ?? null,
      sourceTaskId: null,
      nextTaskId: null,
      file: null,
      reason: item.reason ?? null
    });
  }
  return {
    file: rel,
    generatedAt: report.generatedAt ?? null,
    queue: report.queue,
    actions: Array.isArray(report.actions) ? report.actions : [],
    reviewedPlans: report.reviewedPlans ?? null,
    appliedCount: report.appliedCount ?? report.applied.length,
    skippedCount: report.skippedCount ?? report.skipped.length,
    byPlan
  };
}

export async function queueRevisionReview(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const defaultDir = path.join('runtime', 'loops', normalized, 'revision-plans');
  const plansDirRel = safeRelativePath(options.dir ?? defaultDir, 'revision plans dir');
  const plansDir = path.resolve(root, plansDirRel);
  const nowMs = Number.isFinite(options.nowMs) ? options.nowMs : Date.now();
  const staleAfterMs = Number.isFinite(options.staleAfterMs) && options.staleAfterMs >= 0
    ? options.staleAfterMs
    : null;
  const applyReportIndex = await loadRevisionApplyReportIndex(root, options.appliedReport, normalized);
  const appliedByPlan = new Map();
  for (const entry of await listQueueTasks(root, normalized)) {
    const rel = entry.task.revisionPlanPath;
    if (!rel) continue;
    if (!appliedByPlan.has(rel)) appliedByPlan.set(rel, []);
    appliedByPlan.get(rel).push({
      taskId: entry.task.id,
      title: entry.task.title,
      status: entry.task.status,
      subdir: entry.subdir,
      file: entry.file,
      enqueuedAt: entry.task.enqueuedAt ?? null
    });
  }

  const files = [];
  for (const file of await listJson(plansDir)) {
    const full = path.join(plansDir, file);
    let mtimeMs = 0;
    try {
      mtimeMs = (await stat(full)).mtimeMs;
    } catch {
      mtimeMs = 0;
    }
    files.push({ file, full, rel: path.relative(root, full), mtimeMs });
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs || a.file.localeCompare(b.file));

  const plans = [];
  for (const item of files) {
    let plan;
    try {
      plan = await readJson(item.full);
    } catch (error) {
      const planAgeMs = item.mtimeMs > 0 ? Math.max(0, nowMs - item.mtimeMs) : null;
      const reviewPlan = {
        file: item.rel,
        readable: false,
        error: error.message,
        generatedAt: null,
        fileModifiedAt: item.mtimeMs > 0 ? new Date(item.mtimeMs).toISOString() : null,
        planAgeMs,
        stale: Boolean(staleAfterMs !== null && planAgeMs !== null && planAgeMs >= staleAfterMs),
        applied: false,
        appliedCount: 0,
        appliedTasks: [],
        applyReportEntries: applyReportIndex?.byPlan.get(item.rel) ?? []
      };
      plans.push({
        ...reviewPlan,
        ...classifyRevisionPlanAction(reviewPlan)
      });
      continue;
    }
    const appliedTasks = appliedByPlan.get(item.rel) ?? [];
    const summary = plan.revisionStrategyDiff?.summary ?? plan.plannedTask?.revisionStrategyDiff?.summary ?? null;
    const generatedAt = typeof plan.generatedAt === 'string' ? plan.generatedAt : null;
    const generatedAtMs = generatedAt ? Date.parse(generatedAt) : NaN;
    const planTimeMs = Number.isFinite(generatedAtMs) ? generatedAtMs : item.mtimeMs;
    const planAgeMs = Number.isFinite(planTimeMs) && planTimeMs > 0 ? Math.max(0, nowMs - planTimeMs) : null;
    const reviewPlan = {
      file: item.rel,
      readable: true,
      queue: plan.queue ?? null,
      queueMatches: plan.queue === normalized,
      generatedAt,
      fileModifiedAt: item.mtimeMs > 0 ? new Date(item.mtimeMs).toISOString() : null,
      planAgeMs,
      sourceTaskId: plan.sourceTaskId ?? plan.plannedTask?.revisionOf ?? null,
      title: plan.plannedTask?.title ?? null,
      canEnqueue: plan.canEnqueue !== false,
      guardAllowed: plan.revisionPolicyGuard?.allowed !== false,
      guardReasons: plan.revisionPolicyGuard?.reasons ?? [],
      revisionRound: plan.plannedTask?.revisionRound ?? null,
      revisionRequest: plan.revisionRequest ?? plan.plannedTask?.revisionRequestPath ?? null,
      strategyDiffSummary: summary,
      applied: appliedTasks.length > 0,
      appliedCount: appliedTasks.length,
      appliedTasks,
      applyReportEntries: applyReportIndex?.byPlan.get(item.rel) ?? []
    };
    reviewPlan.stale = Boolean(!reviewPlan.applied && staleAfterMs !== null && planAgeMs !== null && planAgeMs >= staleAfterMs);
    plans.push({
      ...reviewPlan,
      ...classifyRevisionPlanAction(reviewPlan)
    });
  }

  const filteredPlans = options.needsAction
    ? plans.filter((plan) => plan.needsAction)
    : plans;
  const limit = options.limit && Number.isInteger(options.limit) && options.limit > 0 ? options.limit : null;
  const visiblePlans = limit ? filteredPlans.slice(0, limit) : filteredPlans;
  return {
    queue: normalized,
    generatedAt: new Date(nowMs).toISOString(),
    plansDir: path.relative(root, plansDir),
    filters: {
      needsAction: Boolean(options.needsAction),
      staleAfterMs,
      appliedReport: applyReportIndex ? applyReportIndex.file : null
    },
    appliedReport: applyReportIndex ? {
      file: applyReportIndex.file,
      generatedAt: applyReportIndex.generatedAt,
      queue: applyReportIndex.queue,
      actions: applyReportIndex.actions,
      reviewedPlans: applyReportIndex.reviewedPlans,
      appliedCount: applyReportIndex.appliedCount,
      skippedCount: applyReportIndex.skippedCount
    } : null,
    totalPlanFiles: plans.length,
    matchedPlans: filteredPlans.length,
    shownPlans: visiblePlans.length,
    appliedPlans: plans.filter((plan) => plan.applied).length,
    unappliedPlans: plans.filter((plan) => !plan.applied).length,
    blockedPlans: plans.filter((plan) => plan.readable && (!plan.canEnqueue || !plan.guardAllowed)).length,
    stalePlans: plans.filter((plan) => plan.stale).length,
    needsActionPlans: plans.filter((plan) => plan.needsAction).length,
    unreadablePlans: plans.filter((plan) => !plan.readable).length,
    applyReportMatchedPlans: plans.filter((plan) => plan.applyReportEntries.length > 0).length,
    applyReportAppliedPlans: plans.filter((plan) => plan.applyReportEntries.some((entry) => entry.status === 'applied')).length,
    applyReportSkippedPlans: plans.filter((plan) => plan.applyReportEntries.some((entry) => entry.status === 'skipped')).length,
    plans: visiblePlans
  };
}

const TASK_STATE_DIRS = ['inbox', 'active', 'waiting', 'failed', 'done', 'canceled'];

async function listQueueTasks(root, queue) {
  const tasks = [];
  for (const subdir of TASK_STATE_DIRS) {
    const dir = queueSubdirFor(root, queue, subdir);
    for (const file of await listJson(dir)) {
      const full = path.join(dir, file);
      const task = await readJson(full);
      tasks.push({
        task,
        file: path.relative(root, full),
        subdir
      });
    }
  }
  return tasks;
}

function sortLineageTasks(a, b) {
  const roundA = a.task.revisionRound ?? 0;
  const roundB = b.task.revisionRound ?? 0;
  if (roundA !== roundB) return roundA - roundB;
  const timeA = Date.parse(a.task.enqueuedAt ?? a.task.startedAt ?? a.task.finishedAt ?? '') || 0;
  const timeB = Date.parse(b.task.enqueuedAt ?? b.task.startedAt ?? b.task.finishedAt ?? '') || 0;
  if (timeA !== timeB) return timeA - timeB;
  return String(a.task.id).localeCompare(String(b.task.id));
}

async function summarizeLineageRun(root, task, currentRun = null) {
  const rel = task.runPath;
  if (!rel) return null;
  let run = currentRun;
  if (!run) {
    try {
      run = await readJson(path.join(root, safeRelativePath(rel, 'lineage run path')));
    } catch {
      return {
        path: rel,
        readable: false
      };
    }
  }
  return {
    path: rel,
    readable: true,
    runId: run.runId ?? null,
    status: run.status ?? null,
    startedAt: run.startedAt ?? null,
    finishedAt: run.finishedAt ?? null,
    checkpoints: run.checkpoints ? {
      count: run.checkpoints.count ?? 0,
      files: run.checkpoints.files ?? []
    } : null,
    acceptanceReviews: run.acceptanceReviews ? {
      count: run.acceptanceReviews.count ?? 0,
      accepted: run.acceptanceReviews.accepted ?? 0,
      revise: run.acceptanceReviews.revise ?? 0,
      blocked: run.acceptanceReviews.blocked ?? 0,
      files: run.acceptanceReviews.files ?? []
    } : null,
    finalJudgement: run.finalJudgement ? {
      outcome: run.finalJudgement.outcome ?? null,
      requiresHumanGate: run.finalJudgement.requiresHumanGate ?? null,
      reasons: run.finalJudgement.reasons ?? [],
      nextActions: run.finalJudgement.nextActions ?? []
    } : null,
    revisionRequest: run.revisionRequest ? {
      path: run.revisionRequest.path ?? null,
      status: run.revisionRequest.status ?? null,
      goals: run.revisionRequest.goals ?? 0,
      nextCheckpoint: run.revisionRequest.nextCheckpoint ?? null
    } : null
  };
}

async function summarizeLineageTask(root, entry, currentRun = null) {
  const task = entry.task;
  return {
    taskId: task.id,
    title: task.title ?? null,
    status: task.status ?? null,
    location: entry.subdir,
    file: entry.file,
    revisionOf: task.revisionOf ?? null,
    revisionRound: task.revisionRound ?? 0,
    revisionSourceRun: task.revisionSourceRun ?? null,
    revisionRequestPath: task.revisionRequestPath ?? null,
    revisionNextCheckpoint: task.revisionNextCheckpoint ?? null,
    revisionGoals: task.revisionGoals ?? 0,
    revisionStrategyDiff: task.revisionStrategyDiff ?? null,
    enqueuedAt: task.enqueuedAt ?? null,
    startedAt: task.startedAt ?? null,
    finishedAt: task.finishedAt ?? null,
    attempts: task.attempts ?? 0,
    run: await summarizeLineageRun(root, task, currentRun)
  };
}

function lineageRootFor(taskById, taskId) {
  let current = taskById.get(taskId);
  if (!current) return null;
  const seen = new Set();
  while (current?.task?.revisionOf && taskById.has(current.task.revisionOf) && !seen.has(current.task.id)) {
    seen.add(current.task.id);
    current = taskById.get(current.task.revisionOf);
  }
  return current;
}

function lineagePathToTask(taskById, taskId) {
  const pathEntries = [];
  let current = taskById.get(taskId);
  const seen = new Set();
  while (current && !seen.has(current.task.id)) {
    pathEntries.push(current);
    seen.add(current.task.id);
    current = current.task.revisionOf ? taskById.get(current.task.revisionOf) : null;
  }
  return pathEntries.reverse();
}

function lineageDescendants(rootEntry, childrenByParent) {
  const result = [];
  const stack = [rootEntry];
  const seen = new Set();
  while (stack.length > 0) {
    const entry = stack.shift();
    if (!entry || seen.has(entry.task.id)) continue;
    seen.add(entry.task.id);
    result.push(entry);
    const children = [...(childrenByParent.get(entry.task.id) ?? [])].sort(sortLineageTasks);
    stack.push(...children);
  }
  return result;
}

export async function queueLineage(root, queue, taskId, options = {}) {
  const normalized = normalizeLoopId(queue);
  await ensureQueueDirs(root, normalized);
  const tasks = await listQueueTasks(root, normalized);
  const taskById = new Map(tasks.map((entry) => [entry.task.id, entry]));
  const requested = taskById.get(taskId);
  if (!requested) throw new Error(`Task not found for lineage: ${taskId}`);

  const rootEntry = lineageRootFor(taskById, requested.task.id);
  const childrenByParent = new Map();
  for (const entry of tasks) {
    const parent = entry.task.revisionOf;
    if (!parent) continue;
    if (!childrenByParent.has(parent)) childrenByParent.set(parent, []);
    childrenByParent.get(parent).push(entry);
  }

  const lineageEntries = lineageDescendants(rootEntry, childrenByParent).sort(sortLineageTasks);
  const currentRun = options.currentRun ?? null;
  const attempts = [];
  for (const entry of lineageEntries) {
    attempts.push(await summarizeLineageTask(
      root,
      entry,
      currentRun && entry.task.id === currentRun.taskId ? currentRun : null
    ));
  }
  const currentPath = lineagePathToTask(taskById, requested.task.id);
  return {
    queue: normalized,
    requestedTaskId: requested.task.id,
    rootTaskId: rootEntry?.task?.id ?? requested.task.id,
    revisionRound: requested.task.revisionRound ?? 0,
    totalKnownAttempts: attempts.length,
    currentPath: currentPath.map((entry) => entry.task.id),
    edges: lineageEntries
      .filter((entry) => entry.task.revisionOf)
      .map((entry) => ({
        from: entry.task.revisionOf,
        to: entry.task.id,
        revisionRound: entry.task.revisionRound ?? 0,
        nextCheckpoint: entry.task.revisionNextCheckpoint ?? null
      })),
    attempts
  };
}

async function readRelativeJson(root, rel, label) {
  if (!rel) return null;
  try {
    return await readJson(path.join(root, safeRelativePath(rel, label)));
  } catch {
    return null;
  }
}

async function hydrateLineageAttempt(root, attempt) {
  const checkpoints = [];
  for (const file of attempt.run?.checkpoints?.files ?? []) {
    const checkpoint = await readRelativeJson(root, file, 'lineage checkpoint path');
    checkpoints.push({
      file,
      checkpointId: checkpoint?.checkpoint_id ?? checkpoint?.id ?? null,
      status: checkpoint?.status ?? null,
      summary: checkpoint?.summary ?? null,
      filesChanged: checkpoint?.files_changed ?? checkpoint?.filesChanged ?? [],
      verification: checkpoint?.verification ?? [],
      blockers: checkpoint?.blockers ?? [],
      risks: checkpoint?.risks ?? [],
      nextAction: checkpoint?.next_action ?? checkpoint?.nextAction ?? null
    });
  }

  const reviews = [];
  for (const file of attempt.run?.acceptanceReviews?.files ?? []) {
    const review = await readRelativeJson(root, file, 'lineage review path');
    reviews.push({
      file,
      checkpointId: review?.checkpoint_id ?? review?.checkpointId ?? null,
      status: review?.status ?? null,
      summary: review?.summary ?? null,
      failedChecks: review?.failed_checks ?? review?.failedChecks ?? [],
      evidence: review?.evidence ?? [],
      suggestedFix: review?.suggested_fix ?? review?.suggestedFix ?? null,
      nextAction: review?.next_action ?? review?.nextAction ?? null
    });
  }

  const revisionRequest = await readRelativeJson(root, attempt.run?.revisionRequest?.path, 'lineage revision request path');
  return {
    ...attempt,
    details: {
      checkpoints,
      reviews,
      revisionRequest: revisionRequest ? {
        path: attempt.run?.revisionRequest?.path ?? null,
        status: revisionRequest.status ?? null,
        goals: (revisionRequest.revision_goals ?? []).map((goal) => ({
          checkpointId: goal.checkpoint_id ?? null,
          check: goal.check ?? null,
          critic: goal.critic ?? null,
          criticFocus: goal.critic_focus ?? null,
          missingEvidence: goal.missing_evidence ?? [],
          nextDevelopmentGoals: goal.next_development_goals ?? [],
          evidence: goal.evidence ?? null,
          suggestedFix: goal.suggested_fix ?? null
        })),
        nextCheckpoint: revisionRequest.next_checkpoint ?? null
      } : null
    }
  };
}

function formatList(values, fallback = 'none') {
  const list = Array.isArray(values) ? values.filter((v) => v !== null && v !== undefined && String(v).trim()) : [];
  if (list.length === 0) return fallback;
  return list.map((v) => `\`${String(v)}\``).join(', ');
}

function formatPlainList(values, fallback = 'none') {
  const list = Array.isArray(values) ? values.filter((v) => v !== null && v !== undefined && String(v).trim()) : [];
  return list.length === 0 ? fallback : list.map((value) => typeof value === 'object' ? describeBlocker(value) : String(value)).join('; ');
}

function lineageBundleVerdict(lineage) {
  const latest = lineage.attempts[lineage.attempts.length - 1];
  const outcome = latest?.run?.finalJudgement?.outcome ?? null;
  if (outcome === 'ready_for_human_review') return 'Ready for human review.';
  if (outcome === 'ready_to_apply') return 'Ready to apply.';
  if (outcome === 'needs_revision') return 'Needs another revision round.';
  if (outcome === 'blocked') return 'Blocked before acceptance.';
  return 'No final acceptance verdict yet.';
}

function renderLineageBundleMarkdown(bundle) {
  const lines = [];
  lines.push(`# Loop Lineage Review: ${bundle.rootTaskId}`);
  lines.push('');
  lines.push(`- Queue: \`${bundle.queue}\``);
  lines.push(`- Requested task: \`${bundle.requestedTaskId}\``);
  lines.push(`- Root task: \`${bundle.rootTaskId}\``);
  lines.push(`- Attempts: ${bundle.totalKnownAttempts}`);
  lines.push(`- Current path: ${bundle.currentPath.map((id) => `\`${id}\``).join(' -> ')}`);
  lines.push(`- Verdict: ${bundle.verdict}`);
  lines.push(`- Generated: ${bundle.generatedAt}`);
  lines.push('');

  if (bundle.edges.length > 0) {
    lines.push('## Revision Edges');
    lines.push('');
    for (const edge of bundle.edges) {
      lines.push(`- \`${edge.from}\` -> \`${edge.to}\` (round ${edge.revisionRound}, next checkpoint: \`${edge.nextCheckpoint ?? 'none'}\`)`);
    }
    lines.push('');
  }

  lines.push('## Attempts');
  lines.push('');
  for (const attempt of bundle.attempts) {
    const outcome = attempt.run?.finalJudgement?.outcome ?? 'no final judgement';
    lines.push(`### Round ${attempt.revisionRound}: ${attempt.title ?? attempt.taskId}`);
    lines.push('');
    lines.push(`- Task: \`${attempt.taskId}\``);
    lines.push(`- State: \`${attempt.location}/${attempt.status ?? 'unknown'}\``);
    lines.push(`- Run: ${attempt.run?.path ? `\`${attempt.run.path}\`` : 'none'}`);
    lines.push(`- Final judgement: \`${outcome}\``);
    if (attempt.revisionStrategyDiff) {
      const diff = attempt.revisionStrategyDiff;
      lines.push(`- Strategy diff: carried ${diff.summary?.carried_forward_targets ?? 0}/${diff.summary?.total_targets ?? 0}, changed ${diff.summary?.targets_with_changed_strategy ?? 0}/${diff.summary?.total_targets ?? 0}, needs detail ${diff.summary?.targets_needing_strategy_detail ?? 0}`);
      if (diff.next_task_body?.explicit_strategy_lines?.length) {
        lines.push(`- Strategy signals: ${formatPlainList(diff.next_task_body.explicit_strategy_lines)}`);
      }
      if (diff.recommendations?.length) {
        lines.push(`- Strategy recommendations: ${formatPlainList(diff.recommendations)}`);
      }
    }
    if (attempt.run?.finalJudgement?.reasons?.length) {
      lines.push(`- Why: ${formatPlainList(attempt.run.finalJudgement.reasons)}`);
    }
    if (attempt.run?.finalJudgement?.nextActions?.length) {
      lines.push(`- Next action: ${formatPlainList(attempt.run.finalJudgement.nextActions)}`);
    }
    lines.push('');

    lines.push('Checkpoint output:');
    if (attempt.details.checkpoints.length === 0) {
      lines.push('- none');
    } else {
      for (const cp of attempt.details.checkpoints) {
        lines.push(`- \`${cp.checkpointId ?? 'checkpoint'}\` ${cp.status ?? 'unknown'}: ${cp.summary ?? 'no summary'}`);
        lines.push(`  - Files changed: ${formatList(cp.filesChanged)}`);
        lines.push(`  - Verification: ${formatPlainList(cp.verification)}`);
        if (cp.blockers.length > 0) lines.push(`  - Blockers: ${formatPlainList(cp.blockers)}`);
        if (cp.risks.length > 0) lines.push(`  - Risks: ${formatPlainList(cp.risks)}`);
      }
    }
    lines.push('');

    lines.push('Acceptance review:');
    if (attempt.details.reviews.length === 0) {
      lines.push('- none');
    } else {
      for (const review of attempt.details.reviews) {
        lines.push(`- \`${review.checkpointId ?? 'checkpoint'}\` -> \`${review.status ?? 'unknown'}\`: ${review.summary ?? 'no summary'}`);
        if (review.failedChecks.length > 0) lines.push(`  - Failed checks: ${formatPlainList(review.failedChecks)}`);
        if (review.evidence.length > 0) lines.push(`  - Evidence: ${formatPlainList(review.evidence)}`);
        if (review.suggestedFix) lines.push(`  - Suggested fix: ${review.suggestedFix}`);
        if (review.nextAction) lines.push(`  - Next action: ${review.nextAction}`);
      }
    }
    lines.push('');

    if (attempt.details.revisionRequest) {
      lines.push('Revision request:');
      lines.push(`- File: \`${attempt.details.revisionRequest.path}\``);
      lines.push(`- Next checkpoint: \`${attempt.details.revisionRequest.nextCheckpoint?.suggested_id ?? 'none'}\``);
      for (const goal of attempt.details.revisionRequest.goals) {
        lines.push(`- Goal: ${goal.check ?? 'unknown'} for \`${goal.checkpointId ?? 'unknown'}\``);
        if (goal.critic) lines.push(`  - Critic: \`${goal.critic}\``);
        if (goal.criticFocus) lines.push(`  - Focus: ${goal.criticFocus}`);
        if (goal.missingEvidence.length > 0) lines.push(`  - Missing evidence: ${formatPlainList(goal.missingEvidence)}`);
        if (goal.evidence) lines.push(`  - Evidence: ${goal.evidence}`);
        if (goal.suggestedFix) lines.push(`  - Suggested fix: ${goal.suggestedFix}`);
        if (goal.nextDevelopmentGoals.length > 0) {
          lines.push('  - Next development goals:');
          for (const nextGoal of goal.nextDevelopmentGoals) lines.push(`    - ${nextGoal}`);
        }
      }
      lines.push('');
    }
  }

  lines.push('## Human Review Checklist');
  lines.push('');
  lines.push('- Confirm the latest final judgement matches the checkpoint evidence.');
  lines.push('- Inspect files changed in the latest accepted checkpoint.');
  lines.push('- If the verdict is `needs_revision`, enqueue the next round with `queue-revision-next`.');
  lines.push('- If the verdict is `ready_for_human_review`, decide whether to approve, apply, or request another round.');
  lines.push('');
  return lines.join('\n');
}

function resolveLineageBundleOutputPath(root, queue, lineage, output) {
  if (output) {
    return path.resolve(root, safeRelativePath(output, 'lineage bundle output'));
  }
  const fileBase = `${sanitizeFileSegment(lineage.rootTaskId ?? lineage.requestedTaskId ?? 'lineage')}.md`;
  return path.join(queueSubdirFor(root, queue, 'lineage-bundles'), fileBase);
}

export async function queueLineageBundle(root, queue, taskId, options = {}) {
  const normalized = normalizeLoopId(queue);
  const lineage = await queueLineage(root, normalized, taskId);
  const attempts = [];
  for (const attempt of lineage.attempts) {
    attempts.push(await hydrateLineageAttempt(root, attempt));
  }
  const bundle = {
    version: 1,
    generatedAt: new Date().toISOString(),
    ...lineage,
    attempts,
    verdict: lineageBundleVerdict({ ...lineage, attempts })
  };
  const markdown = renderLineageBundleMarkdown(bundle);
  const outputFile = resolveLineageBundleOutputPath(root, normalized, lineage, options.output);
  if ((await exists(outputFile)) && !options.force) {
    throw new Error(`Lineage bundle already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  await writeFile(outputFile, markdown);
  const jsonFile = `${outputFile}.json`;
  await writeJson(jsonFile, bundle);
  return {
    ...bundle,
    bundleFile: path.relative(root, outputFile),
    jsonFile: path.relative(root, jsonFile),
    markdown
  };
}

function codeWorktreeSummary(entry) {
  const run = entry.run;
  const verifyResults = Array.isArray(run.verification)
    ? run.verification.map((item) => ({
      cmd: item.cmd,
      exitCode: item.result?.exitCode ?? null,
      timedOut: item.result?.timedOut ?? false
    }))
    : [];
  return {
    file: entry.file,
    runId: run.runId ?? null,
    queue: run.queue ?? null,
    taskId: run.taskId ?? null,
    title: run.title ?? null,
    status: run.status ?? null,
    startedAt: run.startedAt ?? null,
    finishedAt: run.finishedAt ?? null,
    taskPath: run.taskPath ?? null,
    worktree: run.worktree ? {
      path: run.worktree.path ?? null,
      branch: run.worktree.branch ?? null,
      head: run.worktree.head ?? null,
      // Runs recorded before baseHead existed: the head at worktree setup.
      baseHead: run.worktree.baseHead ?? run.worktree.head ?? null,
      dirty: Boolean(run.worktree.inspection?.dirty),
      setupExitCode: run.worktree.setup?.exitCode ?? null,
      statusShort: run.worktree.inspection?.status?.stdout ?? '',
      diffStat: run.worktree.inspection?.diffStat ?? '',
      diffNameStatus: run.worktree.inspection?.diffNameStatus ?? '',
      untracked: run.worktree.inspection?.untracked ?? ''
    } : null,
    verification: verifyResults,
    verifyOk: verifyResults.every((item) => item.exitCode === 0 && !item.timedOut)
  };
}

export async function codeWorktreeList(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const limit = options.limit ?? 20;
  const entries = (await recentRuns(root, normalized, { limit }))
    .filter((entry) => entry.run?.queue === normalized && entry.run?.worktree);
  return {
    queue: normalized,
    inspectedRuns: entries.length,
    worktrees: entries.map(codeWorktreeSummary).reverse()
  };
}

export async function codeWorktreeInspect(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const found = await findCodeWorktreeRun(root, normalized, options);
  return {
    ...codeWorktreeSummary(found),
    raw: found.run
  };
}

// Options pinned on every diff an export or the finish safety net reads, so
// the user's git config cannot change the output they rely on: external diff
// drivers, textconv and colour off; paths always from the top level
// (diff.relative) with a/ and b/ prefixes (diff.noprefix,
// diff.mnemonicPrefix), which the path parser and `git apply` expect; and a
// submodule change always shown, as a plain gitlink diff (diff.submodule,
// diff.ignoreSubmodules), so it can be refused rather than silently dropped.
// Rename and copy detection is left to config: `git apply` and the path
// parser handle every form, and exports must hash the same as before.
const PINNED_DIFF_OPTIONS = '--no-ext-diff --no-textconv --no-color --no-relative --src-prefix=a/ --dst-prefix=b/ --submodule=short --ignore-submodules=dirty';

// Run `git diff` with git writing its output straight to a file and return
// the raw bytes. runCommand decodes stdout as UTF-8 and keeps only the tail of
// very large output; either would silently corrupt a patch export.
async function gitDiffBytes(cwd, args, { okExitCodes = [0], timeoutMs = 120000, what = 'diff' } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'loop-engineering-diff-'));
  const out = path.join(dir, 'diff.out');
  try {
    const result = await runCommand(`git diff ${PINNED_DIFF_OPTIONS} --output=${shellQuote(out)} ${args}`, { cwd, timeoutMs });
    if (!okExitCodes.includes(result.exitCode) || result.timedOut || result.stdoutTruncated) {
      throw new Error(`Unable to read ${what}: ${result.timedOut ? 'timed out' : trimTail(result.stderr || result.stdout, 1200)}`);
    }
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const DIFF_HEADER = Buffer.from('diff --git ');

// The complete pending change of a worktree as raw bytes (never a decoded
// string, so non-UTF-8 text survives): tracked edits plus every untracked
// file as a real new-file diff, so an export can be applied and a cleanup can
// prove nothing was left behind. Fails closed when the diff does not cover
// every changed path.
async function worktreePendingPatch(worktreePath, base) {
  const baseArg = shellQuote(base || 'HEAD');
  // Diff from the base commit, so work the agent committed is included.
  const tracked = await gitDiffBytes(worktreePath, `--binary ${baseArg}`, { what: 'worktree patch' });
  const names = await gitDiffBytes(worktreePath, `--name-only -z ${baseArg}`, { what: 'worktree changed paths' });
  const covered = new Set(diffFilesFromPatch(tracked.toString('utf8')).flatMap((file) => [file.oldPath, file.newPath]));
  const missing = names.toString('utf8').split('\0').filter(Boolean).filter((name) => !covered.has(name));
  if (missing.length > 0) {
    throw new Error(`Unable to read worktree patch: it is missing ${missing.length} changed path(s), e.g. ${missing[0]}; refusing to export an incomplete patch.`);
  }
  const listing = await runCommand('git ls-files -z --others --exclude-standard', { cwd: worktreePath, timeoutMs: 30000 });
  if (listing.exitCode !== 0 || listing.stdoutTruncated) throw new Error(`Unable to list untracked files: ${trimTail(listing.stderr || listing.stdout, 1200)}`);
  const untrackedFiles = listing.stdout.split('\0').filter(Boolean);
  const parts = [tracked];
  for (const file of untrackedFiles) {
    // --no-index exits 1 when the files differ, which is always the case here.
    const added = await gitDiffBytes(worktreePath, `--binary --no-index -- /dev/null ${shellQuote(file)}`, { okExitCodes: [1], what: `untracked file ${file}` });
    if (!added.subarray(0, DIFF_HEADER.length).equals(DIFF_HEADER)) {
      throw new Error(`Unable to export untracked file ${file}: unexpected diff output.`);
    }
    parts.push(added);
    if (added[added.length - 1] !== 0x0a) parts.push(Buffer.from('\n'));
  }
  const patch = Buffer.concat(parts);
  return { patch, untrackedFiles, contentSha256: createHash('sha256').update(patch).digest('hex') };
}

export async function codeWorktreeDiff(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const found = await findCodeWorktreeRun(root, normalized, options);
  const summary = codeWorktreeSummary(found);
  const worktreePath = resolveWorktreePath(root, found.run.worktree?.path);
  if (!(await exists(worktreePath))) {
    throw new Error(`Worktree path no longer exists: ${summary.worktree?.path ?? 'unknown'}`);
  }
  const base = shellQuote(summary.worktree?.baseHead || 'HEAD');
  const [diffStat, diffNameStatus, patch, untracked] = await Promise.all([
    runCommand(`git diff --stat ${base}`, { cwd: worktreePath, timeoutMs: 30000 }),
    runCommand(`git diff --name-status ${base}`, { cwd: worktreePath, timeoutMs: 30000 }),
    runCommand(`git diff --binary ${base}`, { cwd: worktreePath, timeoutMs: 30000 }),
    runCommand('git ls-files --others --exclude-standard', { cwd: worktreePath, timeoutMs: 30000 })
  ]);
  for (const [label, result] of Object.entries({ diffStat, diffNameStatus, patch, untracked })) {
    if (result.exitCode !== 0) {
      throw new Error(`Unable to read worktree ${label}: ${trimTail(result.stderr || result.stdout, 1200)}`);
    }
  }
  return {
    ...summary,
    worktreePath,
    diffStat: trimTail(diffStat.stdout, 12000),
    diffNameStatus: trimTail(diffNameStatus.stdout, 12000),
    untracked: trimTail(untracked.stdout, 12000),
    patch: trimTail(patch.stdout, 60000),
    patchTruncated: patch.stdout.length > 60000
  };
}

export async function codeWorktreeExport(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const diff = await codeWorktreeDiff(root, normalized, options);
  const patchFile = resolvePatchOutputPath(root, normalized, diff, options.output);
  if ((await exists(patchFile)) && !options.force) {
    throw new Error(`Patch export already exists: ${path.relative(root, patchFile)}. Use --force to overwrite.`);
  }
  const manifestFile = `${patchFile}.json`;
  // The display diff above is truncated for readability; the export must be
  // the complete change, including untracked files, or cleanup would lose work.
  const pending = await worktreePendingPatch(diff.worktreePath, diff.worktree?.baseHead);
  const header = [
    `# loop-engineering patch export`,
    `# queue: ${normalized}`,
    `# task: ${diff.taskId ?? 'unknown'}`,
    `# run: ${diff.runId ?? 'unknown'}`,
    `# branch: ${diff.worktree?.branch ?? 'unknown'}`,
    `# worktree: ${diff.worktree?.path ?? 'unknown'}`,
    `# exportedAt: ${new Date().toISOString()}`,
    ''
  ].join('\n');
  const untrackedBlock = pending.untrackedFiles.length
    ? `\n# Untracked files from worktree (included above as new-file diffs):\n${pending.untrackedFiles.map((line) => `#   ${line}`).join('\n')}\n`
    : '';
  // Raw bytes throughout: the file, its size and its hashes all describe
  // exactly what git produced, whatever the text encoding of the files.
  const patchContent = Buffer.concat([Buffer.from(header), pending.patch, Buffer.from(untrackedBlock)]);
  await mkdir(path.dirname(patchFile), { recursive: true });
  // Flush the patch before publishing it and before the manifest that vouches
  // for it, so a crash cannot leave a truncated patch behind a valid manifest.
  const temporaryPatch = `${patchFile}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFileSynced(temporaryPatch, patchContent);
    await renameSynced(temporaryPatch, patchFile);
  } catch (error) {
    await rm(temporaryPatch, { force: true });
    throw error;
  }
  const manifest = {
    version: 1,
    exportedAt: new Date().toISOString(),
    queue: normalized,
    taskId: diff.taskId,
    runId: diff.runId,
    title: diff.title,
    status: diff.status,
    sourceRunFile: diff.file,
    worktree: diff.worktree,
    patchFile: path.relative(root, patchFile),
    patchBytes: patchContent.length,
    patchSha256: createHash('sha256').update(patchContent).digest('hex'),
    complete: true,
    contentSha256: pending.contentSha256,
    untrackedIncluded: pending.untrackedFiles.length,
    diffStat: diff.diffStat,
    diffNameStatus: diff.diffNameStatus,
    untracked: diff.untracked
  };
  await writeJson(manifestFile, manifest);
  return {
    ...manifest,
    manifestFile: path.relative(root, manifestFile)
  };
}

export async function codePatchVerify(root, options = {}) {
  if (!options.patch) throw new Error('code-patch-verify requires --patch.');
  const { patchFile, rawPatch, patch, diffFiles } = await loadNormalizedPatch(root, options.patch);
  if (patch.length === 0) {
    return {
      patchFile: path.relative(root, patchFile),
      patchBytes: Buffer.byteLength(rawPatch),
      status: 'empty',
      ok: true,
      diffFiles,
      applyCheck: null
    };
  }

  const applyCheck = await runPatchApplyCheck(root, patch, options.timeoutMs ?? 60000);
  return {
    patchFile: path.relative(root, patchFile),
    patchBytes: Buffer.byteLength(rawPatch),
    normalizedPatchBytes: Buffer.byteLength(patch),
    status: applyCheck.exitCode === 0 ? 'applies' : 'rejected',
    ok: applyCheck.exitCode === 0,
    diffFiles,
    applyCheck: compactCommandResult(applyCheck)
  };
}

export async function codePatchApplyPlan(root, options = {}) {
  if (!options.patch) throw new Error('code-patch-apply-plan requires --patch.');
  const { patchFile, rawPatch, patch, diffFiles } = await loadNormalizedPatch(root, options.patch);
  const affectedPaths = affectedPathsFromDiffFiles(diffFiles);
  const affectedStatus = affectedPaths.length > 0
    ? await gitStatusForPaths(root, affectedPaths, options.timeoutMs ?? 60000)
    : { exitCode: 0, timedOut: false, stdout: '', stderr: '' };
  const dirtyAffected = Boolean(affectedStatus.stdout.trim());
  if (patch.length === 0) {
    return {
      patchFile: path.relative(root, patchFile),
      patchBytes: Buffer.byteLength(rawPatch),
      status: 'empty',
      ok: true,
      canApply: false,
      diffFiles,
      affectedPaths,
      dirtyAffected,
      affectedStatus: compactCommandResult(affectedStatus),
      applyCheck: null
    };
  }

  const applyCheck = await runPatchApplyCheck(root, patch, options.timeoutMs ?? 60000);
  const checkOk = applyCheck.exitCode === 0;
  const canApply = checkOk && (!dirtyAffected || Boolean(options.allowDirty));
  const status = checkOk
    ? dirtyAffected && !options.allowDirty ? 'dirty_affected_files' : 'ready'
    : applyCheck.timedOut ? 'apply_check_timed_out' : 'rejected';
  return {
    patchFile: path.relative(root, patchFile),
    patchBytes: Buffer.byteLength(rawPatch),
    normalizedPatchBytes: Buffer.byteLength(patch),
    status,
    ok: canApply,
    canApply,
    allowDirty: Boolean(options.allowDirty),
    diffFiles,
    affectedPaths,
    dirtyAffected,
    affectedStatus: compactCommandResult(affectedStatus),
    applyCheck: compactCommandResult(applyCheck)
  };
}

export async function codePatchApply(root, options = {}) {
  if (!options.confirmApply) {
    throw new Error('code-patch-apply requires --confirm-apply.');
  }
  const { patchFile, rawPatch, patch, diffFiles } = await loadNormalizedPatch(root, options.patch);
  if (patch.length === 0) {
    return {
      patchFile: path.relative(root, patchFile),
      patchBytes: Buffer.byteLength(rawPatch),
      status: 'empty',
      ok: true,
      applied: false,
      diffFiles
    };
  }

  const plan = await codePatchApplyPlan(root, {
    patch: options.patch,
    timeoutMs: options.timeoutMs,
    allowDirty: options.allowDirty
  });
  if (!plan.canApply) {
    return {
      ...plan,
      applied: false,
      status: `not_applied_${plan.status}`
    };
  }

  const tempDir = await mkdtemp(path.join(tmpdir(), 'loop-engineering-patch-'));
  const tempPatch = path.join(tempDir, 'review.patch');
  try {
    await writeFile(tempPatch, patch);
    const apply = await runCommand(`git apply --binary ${shellQuote(tempPatch)}`, {
      cwd: await patchCwd(root),
      timeoutMs: options.timeoutMs ?? 60000
    });
    return {
      ...plan,
      status: apply.exitCode === 0 ? 'applied' : 'apply_failed',
      ok: apply.exitCode === 0,
      applied: apply.exitCode === 0,
      appliedAt: apply.exitCode === 0 ? new Date().toISOString() : null,
      apply: compactCommandResult(apply)
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

export async function codeReviewBundle(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const inspected = await codeWorktreeInspect(root, normalized, options);
  const generatedAt = new Date().toISOString();
  const errors = [];
  let diff = null;
  try {
    diff = await codeWorktreeDiff(root, normalized, options);
  } catch (err) {
    errors.push({
      step: 'code-worktree-diff',
      message: err instanceof Error ? err.message : String(err)
    });
  }

  const patchFile = resolvePatchOutputPath(root, normalized, inspected, options.patch);
  const patchRel = path.relative(root, patchFile);
  const patchExists = await exists(patchFile);
  let patchManifest = null;
  let patchVerify = null;
  let applyPlan = null;
  if (patchExists) {
    const manifestFile = `${patchFile}.json`;
    if (await exists(manifestFile)) {
      try {
        patchManifest = await readJson(manifestFile);
      } catch (err) {
        errors.push({
          step: 'read-patch-manifest',
          message: err instanceof Error ? err.message : String(err)
        });
      }
    }
    try {
      patchVerify = await codePatchVerify(root, { patch: patchRel, timeoutMs: options.timeoutMs });
    } catch (err) {
      errors.push({
        step: 'code-patch-verify',
        message: err instanceof Error ? err.message : String(err)
      });
    }
    try {
      applyPlan = await codePatchApplyPlan(root, {
        patch: patchRel,
        timeoutMs: options.timeoutMs,
        allowDirty: options.allowDirty
      });
    } catch (err) {
      errors.push({
        step: 'code-patch-apply-plan',
        message: err instanceof Error ? err.message : String(err)
      });
    }
  }

  const bundle = {
    version: 1,
    generatedAt,
    queue: normalized,
    taskId: inspected.taskId,
    runId: inspected.runId,
    title: inspected.title,
    status: inspected.status,
    sourceRunFile: inspected.file,
    taskPath: inspected.taskPath,
    worktree: inspected.worktree,
    verification: inspected.verification,
    verifyOk: inspected.verifyOk,
    diff: diff ? {
      diffStat: diff.diffStat,
      diffNameStatus: diff.diffNameStatus,
      untracked: diff.untracked,
      patch: options.includePatch === false ? null : diff.patch
    } : null,
    patchExport: {
      patchFile: patchRel,
      exists: patchExists,
      manifest: patchManifest
    },
    patchVerify,
    applyPlan,
    errors
  };
  const markdown = renderCodeReviewBundleMarkdown(bundle);
  const outputFile = resolveReviewBundleOutputPath(root, normalized, inspected, options.output);
  if ((await exists(outputFile)) && !options.force) {
    throw new Error(`Review bundle already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  await writeFile(outputFile, markdown);
  const jsonFile = `${outputFile}.json`;
  await writeJson(jsonFile, bundle);
  return {
    ...bundle,
    reviewFile: path.relative(root, outputFile),
    jsonFile: path.relative(root, jsonFile),
    markdown
  };
}

export async function codeTaskCloseout(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const inspected = await codeWorktreeInspect(root, normalized, options);
  const closedAt = new Date().toISOString();
  const errors = [];

  let worktreeFullPath = null;
  let worktreeExists = false;
  try {
    worktreeFullPath = resolveWorktreePath(root, inspected.worktree?.path);
    worktreeExists = await exists(worktreeFullPath);
  } catch (err) {
    errors.push({
      step: 'resolve-worktree',
      message: err instanceof Error ? err.message : String(err)
    });
  }

  let diff = null;
  if (worktreeExists) {
    try {
      diff = await codeWorktreeDiff(root, normalized, options);
    } catch (err) {
      errors.push({
        step: 'code-worktree-diff',
        message: err instanceof Error ? err.message : String(err)
      });
    }
  }

  const patchFile = resolvePatchOutputPath(root, normalized, inspected, options.patch);
  const patchRel = path.relative(root, patchFile);
  const patchExists = await exists(patchFile);
  const patchManifestFile = `${patchFile}.json`;
  const patchManifestExists = await exists(patchManifestFile);
  let patchManifest = null;
  let patchVerify = null;
  let applyPlan = null;
  if (patchManifestExists) {
    try {
      patchManifest = await readJson(patchManifestFile);
    } catch (err) {
      errors.push({
        step: 'read-patch-manifest',
        message: err instanceof Error ? err.message : String(err)
      });
    }
  }
  if (patchExists) {
    try {
      patchVerify = await codePatchVerify(root, { patch: patchRel, timeoutMs: options.timeoutMs });
    } catch (err) {
      patchVerify = {
        status: 'error',
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      };
    }
    try {
      applyPlan = await codePatchApplyPlan(root, {
        patch: patchRel,
        timeoutMs: options.timeoutMs,
        allowDirty: options.allowDirty
      });
    } catch (err) {
      applyPlan = {
        status: 'error',
        ok: false,
        canApply: false,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  const reviewFile = resolveReviewBundleOutputPath(root, normalized, inspected, options.review);
  const reviewRel = path.relative(root, reviewFile);
  const reviewJsonFile = `${reviewFile}.json`;
  const reviewExists = await exists(reviewFile);
  const reviewJsonExists = await exists(reviewJsonFile);
  let reviewJson = null;
  if (reviewJsonExists) {
    try {
      reviewJson = await readJson(reviewJsonFile);
    } catch (err) {
      errors.push({
        step: 'read-review-json',
        message: err instanceof Error ? err.message : String(err)
      });
    }
  }

  let cleanupPlan = null;
  let cleanupItem = null;
  try {
    cleanupPlan = await codeWorktreeCleanupPlan(root, normalized, {
      config: options.config,
      limit: Math.max(options.limit ?? 50, 100)
    });
    cleanupItem = cleanupPlan.worktrees.find((item) => {
      if (inspected.taskId && item.taskId === inspected.taskId) return true;
      if (inspected.runId && item.runId === inspected.runId) return true;
      return false;
    }) ?? null;
  } catch (err) {
    errors.push({
      step: 'code-worktree-cleanup-plan',
      message: err instanceof Error ? err.message : String(err)
    });
  }

  const actions = closeoutActions({
    inspected,
    worktreeExists,
    patchExists,
    patchVerify,
    reviewExists,
    reviewJsonExists,
    cleanupItem
  });
  const closeoutStatus = closeoutStatusFor({
    errors,
    actions,
    worktreeExists,
    patchExists,
    patchVerify,
    reviewExists,
    reviewJsonExists,
    cleanupItem
  });
  const closeout = {
    version: 1,
    closedAt,
    closeoutStatus,
    queue: normalized,
    taskId: inspected.taskId,
    runId: inspected.runId,
    title: inspected.title,
    status: inspected.status,
    sourceRunFile: inspected.file,
    taskPath: inspected.taskPath,
    worktree: inspected.worktree,
    worktreeState: {
      path: inspected.worktree?.path ?? null,
      exists: worktreeExists,
      dirty: Boolean(inspected.worktree?.dirty),
      currentDiffStat: diff?.diffStat ?? null,
      currentDiffNameStatus: diff?.diffNameStatus ?? null,
      currentUntracked: diff?.untracked ?? null
    },
    verification: inspected.verification,
    verifyOk: inspected.verifyOk,
    patchExport: {
      patchFile: patchRel,
      exists: patchExists,
      manifestFile: path.relative(root, patchManifestFile),
      manifestExists: patchManifestExists,
      manifest: patchManifest
    },
    patchVerify,
    applyPlan,
    review: {
      reviewFile: reviewRel,
      exists: reviewExists,
      jsonFile: path.relative(root, reviewJsonFile),
      jsonExists: reviewJsonExists,
      json: reviewJson
    },
    cleanup: {
      recommendation: cleanupItem?.recommendation ?? null,
      exists: cleanupItem?.exists ?? worktreeExists,
      patchStatus: cleanupItem?.patchVerify?.status ?? null,
      commands: cleanupItem?.recommendedCommands ?? [],
      skippedReason: cleanupItem ? null : 'not_found_in_cleanup_plan'
    },
    actions,
    errors
  };

  const markdown = renderCodeTaskCloseoutMarkdown(closeout);
  const outputFile = resolveCloseoutOutputPath(root, normalized, inspected, options.output);
  if ((await exists(outputFile)) && !options.force) {
    throw new Error(`Closeout artifact already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  await writeFile(outputFile, markdown);
  const jsonFile = `${outputFile}.json`;
  await writeJson(jsonFile, closeout);
  return {
    ...closeout,
    closeoutFile: path.relative(root, outputFile),
    jsonFile: path.relative(root, jsonFile),
    markdown
  };
}

export async function codeTaskAutoflow(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const until = normalizeAutoflowUntil(options.until ?? 'review');
  const inspected = await codeWorktreeInspect(root, normalized, options);
  const startedAt = new Date().toISOString();
  const idOptions = {
    taskId: options.taskId,
    runId: options.runId,
    limit: options.limit
  };
  const steps = [];
  const errors = [];

  const patchFile = resolvePatchOutputPath(root, normalized, inspected, options.patch);
  const patchRel = path.relative(root, patchFile);
  const patchManifestRel = path.relative(root, `${patchFile}.json`);
  const reviewFile = resolveReviewBundleOutputPath(root, normalized, inspected, options.review);
  const reviewRel = path.relative(root, reviewFile);
  const reviewJsonRel = path.relative(root, `${reviewFile}.json`);
  const closeoutFile = resolveCloseoutOutputPath(root, normalized, inspected, options.closeout);
  const closeoutRel = path.relative(root, closeoutFile);
  const closeoutJsonRel = path.relative(root, `${closeoutFile}.json`);

  let patchExport = null;
  let patchVerify = null;
  let applyPlan = null;
  let review = null;
  let closeout = null;

  if (stageAtLeast(until, 'export')) {
    try {
      if ((await exists(patchFile)) && (await exists(`${patchFile}.json`)) && !options.force) {
        patchExport = {
          status: 'skipped_exists',
          patchFile: patchRel,
          manifestFile: patchManifestRel
        };
      } else {
        patchExport = await codeWorktreeExport(root, normalized, {
          ...idOptions,
          output: options.patch,
          force: options.force
        });
      }
      steps.push({
        name: 'export',
        status: patchExport.status ?? 'created',
        artifact: patchExport.patchFile,
        sidecar: patchExport.manifestFile
      });
    } catch (err) {
      errors.push(stepError('export', err));
      steps.push({ name: 'export', status: 'error' });
    }
  }

  if (stageAtLeast(until, 'verify') && await exists(patchFile)) {
    try {
      patchVerify = await codePatchVerify(root, {
        patch: patchRel,
        timeoutMs: options.timeoutMs
      });
      steps.push({
        name: 'verify',
        status: patchVerify.status,
        ok: patchVerify.ok,
        artifact: patchVerify.patchFile
      });
    } catch (err) {
      errors.push(stepError('verify', err));
      steps.push({ name: 'verify', status: 'error' });
    }
  }

  if (stageAtLeast(until, 'plan') && await exists(patchFile)) {
    try {
      applyPlan = await codePatchApplyPlan(root, {
        patch: patchRel,
        timeoutMs: options.timeoutMs,
        allowDirty: options.allowDirty
      });
      steps.push({
        name: 'apply-plan',
        status: applyPlan.status,
        ok: applyPlan.ok,
        canApply: applyPlan.canApply,
        artifact: applyPlan.patchFile
      });
    } catch (err) {
      errors.push(stepError('apply-plan', err));
      steps.push({ name: 'apply-plan', status: 'error' });
    }
  }

  if (stageAtLeast(until, 'review')) {
    try {
      if ((await exists(reviewFile)) && (await exists(`${reviewFile}.json`)) && !options.force) {
        review = {
          status: 'skipped_exists',
          reviewFile: reviewRel,
          jsonFile: reviewJsonRel
        };
      } else {
        review = await codeReviewBundle(root, normalized, {
          ...idOptions,
          output: options.review,
          force: options.force,
          timeoutMs: options.timeoutMs,
          allowDirty: options.allowDirty
        });
      }
      steps.push({
        name: 'review',
        status: review.status ?? 'created',
        artifact: review.reviewFile,
        sidecar: review.jsonFile
      });
    } catch (err) {
      errors.push(stepError('review', err));
      steps.push({ name: 'review', status: 'error' });
    }
  }

  if (stageAtLeast(until, 'closeout')) {
    try {
      if ((await exists(closeoutFile)) && (await exists(`${closeoutFile}.json`)) && !options.force) {
        closeout = {
          closeoutStatus: 'skipped_exists',
          closeoutFile: closeoutRel,
          jsonFile: closeoutJsonRel
        };
      } else {
        closeout = await codeTaskCloseout(root, normalized, {
          ...idOptions,
          config: options.config,
          output: options.closeout,
          force: options.force,
          timeoutMs: options.timeoutMs,
          allowDirty: options.allowDirty
        });
      }
      steps.push({
        name: 'closeout',
        status: closeout.closeoutStatus ?? closeout.status ?? 'created',
        artifact: closeout.closeoutFile,
        sidecar: closeout.jsonFile
      });
    } catch (err) {
      errors.push(stepError('closeout', err));
      steps.push({ name: 'closeout', status: 'error' });
    }
  }

  return {
    version: 1,
    queue: normalized,
    taskId: inspected.taskId,
    runId: inspected.runId,
    title: inspected.title,
    sourceRunFile: inspected.file,
    startedAt,
    finishedAt: new Date().toISOString(),
    until,
    ok: errors.length === 0,
    status: errors.length === 0 ? 'completed' : 'needs_attention',
    safety: {
      appliedPatch: false,
      cleanedWorktree: false,
      changedQueueState: false,
      stagedCommittedPushedOrMerged: false
    },
    artifacts: {
      patchFile: patchRel,
      patchManifestFile: patchManifestRel,
      reviewFile: reviewRel,
      reviewJsonFile: reviewJsonRel,
      closeoutFile: closeoutRel,
      closeoutJsonFile: closeoutJsonRel
    },
    patchExport,
    patchVerify,
    applyPlan,
    review: review ? stripLargeMarkdown(review) : null,
    closeout: closeout ? stripLargeMarkdown(closeout) : null,
    steps,
    errors
  };
}

export async function codeTaskFinish(root, queue, options = {}) {
  if (!options.confirmApply) {
    throw new Error('code-task-finish requires --confirm-apply.');
  }
  if (!options.confirmCleanup) {
    throw new Error('code-task-finish requires --confirm-cleanup.');
  }
  const normalized = normalizeLoopId(queue);
  const inspected = await codeWorktreeInspect(root, normalized, options);
  const startedAt = new Date().toISOString();
  const errors = [];
  const steps = [];

  // Checked before anything is applied or removed, so an existing record can
  // never stop a finish halfway. The record of a finish that stopped with
  // needs_attention is this command's own and is replaced by a rerun; a
  // finished (or unreadable) record needs --force.
  const outputFile = resolveFinishOutputPath(root, normalized, inspected, options.output);
  let previous = (await exists(outputFile)) ? await readJson(`${outputFile}.json`).catch(() => null) : null;
  // A requeued task's earlier finish is history, not this run's record: keep
  // it beside the new one under its run id.
  if (previous?.status === 'finished' && previous.runId && inspected.runId && previous.runId !== inspected.runId && !options.output) {
    const kept = outputFile.replace(/\.md$/, `.${sanitizeFileSegment(previous.runId)}.md`);
    await rename(`${outputFile}.json`, `${kept}.json`);
    await rename(outputFile, kept);
    previous = null;
  }
  if ((await exists(outputFile)) && !options.force && previous?.status !== 'needs_attention') {
    throw new Error(`Finish artifact already exists: ${path.relative(root, outputFile)}${previous?.status === 'finished' ? ' (the task already finished)' : ''}. Use --force to overwrite.`);
  }
  const timeoutMs = options.timeoutMs ?? 120000;

  const patchFile = resolvePatchOutputPath(root, normalized, inspected, options.patch);
  const patchRel = path.relative(root, patchFile);
  const patchExists = await exists(patchFile);
  const patchManifestExists = await exists(`${patchFile}.json`);
  const reviewFile = resolveReviewBundleOutputPath(root, normalized, inspected, options.review);
  const reviewRel = path.relative(root, reviewFile);
  const reviewExists = await exists(reviewFile);
  const reviewJsonExists = await exists(`${reviewFile}.json`);
  const closeoutFile = resolveCloseoutOutputPath(root, normalized, inspected, options.closeout);
  const closeoutRel = path.relative(root, closeoutFile);
  const closeoutExists = await exists(closeoutFile);
  const closeoutJsonExists = await exists(`${closeoutFile}.json`);

  if (!patchExists) errors.push({ step: 'gate', message: `Default patch export is missing: ${patchRel}` });
  if (!patchManifestExists) errors.push({ step: 'gate', message: `Default patch manifest is missing: ${patchRel}.json` });
  if (!reviewExists || !reviewJsonExists) errors.push({ step: 'gate', message: `Review bundle is incomplete: ${reviewRel}` });
  if (!closeoutExists || !closeoutJsonExists) errors.push({ step: 'gate', message: `Closeout artifact is incomplete: ${closeoutRel}` });
  // Land only work the final judge (or a person) accepted: a task that is
  // waiting for a revision, a review or an answer is not finished.
  const taskId = inspected.raw?.taskId;
  const located = taskId ? await findTaskFile(root, normalized, taskId).catch(() => null) : null;
  const taskState = located ? (await readJson(located.file).catch(() => null))?.status ?? located.subdir : null;
  if (located && taskState !== 'completed' && !options.allowUnaccepted) {
    errors.push({ step: 'gate', message: `Task ${taskId} is ${taskState} (in ${located.subdir}/), not completed; nothing was applied. Finish it once it is accepted, or pass --allow-unaccepted to land it anyway.` });
  }

  // The patch file must be exactly what was exported: a trimmed or truncated
  // file would apply partially, and the hunks it lost would be removed with
  // the worktree below.
  let patchIntegrity = null;
  if (patchExists && patchManifestExists) {
    patchIntegrity = await verifyPatchExportIntegrity(root, patchRel).catch((err) => ({ ok: false, reason: err instanceof Error ? err.message : String(err) }));
    steps.push({ name: 'patch-integrity', status: patchIntegrity.ok ? 'matches_manifest' : 'mismatch', ok: patchIntegrity.ok, reason: patchIntegrity.reason });
    if (!patchIntegrity.ok) {
      errors.push({
        step: 'patch-integrity',
        message: `${patchIntegrity.reason}: ${patchRel} does not match its export manifest; nothing was applied and the worktree was kept. Re-export it with \`${patchReexportCommand(root, normalized, inspected)}\`, refresh the review bundle and closeout, then run code-task-finish again.`
      });
    }
  }

  // The safety net, checked before anything is applied: the export must
  // reproduce the worktree exactly (and hold no submodule change), so a
  // lossy export is refused while nothing has changed yet.
  let exportCheck = null;
  let worktreeFull = null;
  let patchSha256 = null;
  let exportPatch = null;
  if (patchIntegrity?.ok) {
    try { worktreeFull = resolveWorktreePath(root, inspected.worktree?.path); } catch { worktreeFull = null; }
    exportPatch = (await loadNormalizedPatch(root, patchRel)).patch;
    patchSha256 = createHash('sha256').update(exportPatch).digest('hex');
    if (worktreeFull && (await exists(worktreeFull))) {
      exportCheck = await verifyExportReproducesWorktree(worktreeFull, inspected.worktree?.baseHead, exportPatch, { timeoutMs });
      steps.push({ name: 'export-check', status: exportCheck.ok ? 'reproduces_worktree' : exportCheck.reason, ok: exportCheck.ok });
      if (!exportCheck.ok) {
        errors.push({ step: 'export-check', message: `${exportCheck.reason}: ${exportCheck.detail}; nothing was applied and the worktree was kept` });
      }
    }
  }

  // The patch counts as already applied only when an earlier finish of this
  // task recorded applying this exact export and the checkout still holds
  // exactly the state that apply produced; a rerun then only verifies and
  // cleans up. The checkout's content alone never counts: a patch can
  // reverse-apply (or apply again) against an identical block elsewhere.
  // The record is a plain runtime file, so it is accepted only when it lists
  // exactly the paths the export changes, each in a changed state, and is
  // bound to this task's run, worktree and base as the export manifest
  // records them; any other record claiming this export refuses.
  let alreadyApplied = false;
  let priorApply = null;
  let recorded = null;
  if (exportCheck?.ok && previous?.appliedExport?.patchSha256 === patchSha256
    && (previous.safety?.appliedPatch || previous.safety?.patchAlreadyApplied)) {
    const manifest = await readJson(path.resolve(root, `${patchRel}.json`)).catch(() => null);
    const checked = checkAppliedExportRecord(previous.appliedExport, exportCheck.changes, manifest, inspected);
    if (!checked.ok) {
      steps.push({ name: 'applied-record', status: 'unverifiable', ok: false, reason: checked.reason });
      errors.push({ step: 'applied-record', message: `recorded_apply_unverifiable: ${path.relative(root, `${outputFile}.json`)} says an earlier code-task-finish applied this export, but ${checked.reason}; nothing was applied and the worktree was kept. Check the checkout: if it holds the task's change, remove the worktree with \`git worktree remove --force ${shellQuote(worktreeFull ?? inspected.worktree?.path ?? 'the worktree')}\`; otherwise delete that record and run code-task-finish again.` });
    } else {
      recorded = { ...previous.appliedExport, expected: checked.expected };
      priorApply = await verifyCheckoutMatches(root, recorded.expected, { timeoutMs });
      alreadyApplied = priorApply.ok;
    }
  }

  let applyPlan = null;
  if (patchExists) {
    try {
      applyPlan = await codePatchApplyPlan(root, {
        patch: patchRel,
        timeoutMs,
        allowDirty: options.allowDirty
      });
      steps.push({
        name: 'apply-plan',
        status: alreadyApplied ? 'already_applied' : applyPlan.status,
        ok: applyPlan.ok || alreadyApplied,
        canApply: applyPlan.canApply
      });
      if (!applyPlan.canApply && !alreadyApplied) {
        const earlier = priorApply && !priorApply.ok
          ? ` (an earlier code-task-finish applied this export, but the checkout no longer holds what it applied: ${priorApply.reason})`
          : '';
        errors.push({ step: 'apply-plan', message: `Patch is not ready to apply: ${applyPlan.status}${earlier}` });
      }
    } catch (err) {
      errors.push(stepError('apply-plan', err));
      steps.push({ name: 'apply-plan', status: 'error' });
    }
  }

  // Everything that can refuse runs before applying: the exact state the
  // checkout must hold afterwards is worked out now (see planExactApply).
  let applyCheck = null;
  if (exportCheck?.ok && !alreadyApplied) {
    applyCheck = await planExactApply(root, exportCheck, exportPatch, { timeoutMs });
    steps.push({ name: 'apply-check', status: applyCheck.ok ? (applyCheck.mergedPaths > 0 ? 'merges_cleanly' : 'clean') : applyCheck.reason, ok: applyCheck.ok });
    if (!applyCheck.ok) {
      const worktreeRel = inspected.worktree?.path ?? 'the worktree';
      const hint = applyCheck.reason === 'checkout_already_has_change'
        ? ` If you applied this export yourself, check the checkout, then remove the worktree with \`git worktree remove --force ${shellQuote(worktreeFull ?? worktreeRel)}\`.`
        : applyCheck.reason === 'apply_check_timed_out' ? ''
          : ` Merge the change by hand (for example \`git apply --3way ${patchRel}\` from the top of the checkout), then remove the worktree with \`git worktree remove --force ${shellQuote(worktreeFull ?? worktreeRel)}\`; or rebase the task's work and export it again.`;
      errors.push({ step: 'apply-check', message: `${applyCheck.reason}: ${applyCheck.detail} and the worktree was kept.${hint}` });
    }
  }
  const expectedState = alreadyApplied ? recorded.expected : applyCheck?.ok ? applyCheck.expected : null;

  let cleanupItem = null;
  let cleanupGateResult = null;
  try {
    const cleanupPlan = await codeWorktreeCleanupPlan(root, normalized, {
      config: options.config,
      limit: Math.max(options.limit ?? 50, 100),
      timeoutMs
    });
    cleanupItem = cleanupPlan.worktrees.find((item) => {
      if (inspected.taskId && item.taskId === inspected.taskId) return true;
      if (inspected.runId && item.runId === inspected.runId) return true;
      return false;
    }) ?? null;
    // The plan calls an already-applied patch rejected; it is reviewed and
    // in the checkout, so the worktree is a cleanup candidate after all.
    if (alreadyApplied && cleanupItem?.recommendation === 'patch_rejected_review_worktree') {
      cleanupItem = { ...cleanupItem, recommendation: 'review_then_cleanup' };
    }
    if (!cleanupItem) {
      errors.push({ step: 'cleanup-gate', message: 'Task was not found in cleanup plan.' });
      cleanupGateResult = { ok: false, reason: 'not_found_in_cleanup_plan' };
    } else {
      // The export check above just proved the export reproduces the
      // worktree, so the gate need not re-read the whole pending patch.
      cleanupGateResult = await cleanupGate(root, normalized, cleanupItem, {
        patchApplied: alreadyApplied,
        unchangedSinceExport: exportCheck?.ok ? async () => true : null
      });
      // Refuse before applying anything while the task is running, queued or
      // waiting for human input (it would continue in this worktree); the
      // removal below re-checks under the queue lock.
      if (cleanupGateResult.ok && cleanupItem.worktree?.path) {
        const inUse = await inUseWorktreeNames(root, normalized, WORKTREE_IN_USE_SUBDIRS);
        if (inUse.has(path.basename(cleanupItem.worktree.path))) cleanupGateResult = { ok: false, reason: 'task_in_progress' };
      }
      steps.push({
        name: 'cleanup-gate',
        status: cleanupGateResult.ok ? 'ready' : 'blocked',
        ok: cleanupGateResult.ok,
        reason: cleanupGateResult.reason
      });
      if (!cleanupGateResult.ok) {
        errors.push({ step: 'cleanup-gate', message: cleanupGateResult.reason });
      }
    }
  } catch (err) {
    errors.push(stepError('cleanup-gate', err));
    steps.push({ name: 'cleanup-gate', status: 'error' });
  }
  if (errors.length === 0 && !expectedState) {
    errors.push({ step: 'apply-check', message: 'apply_check_missing: the export could not be checked against the worktree and the checkout; nothing was applied and the worktree was kept' });
  }

  let patchApply = null;
  let cleanup = null;
  let appliedExport = null;
  const finishRecord = () => ({
    version: 1,
    queue: normalized,
    taskId: inspected.taskId,
    runId: inspected.runId,
    title: inspected.title,
    sourceRunFile: inspected.file,
    startedAt,
    finishedAt: new Date().toISOString(),
    status: errors.length === 0 ? 'finished' : 'needs_attention',
    ok: errors.length === 0,
    artifacts: {
      patchFile: patchRel,
      patchManifestFile: `${patchRel}.json`,
      reviewFile: reviewRel,
      reviewJsonFile: `${reviewRel}.json`,
      closeoutFile: closeoutRel,
      closeoutJsonFile: `${closeoutRel}.json`
    },
    gates: {
      patchExists,
      patchManifestExists,
      reviewExists,
      reviewJsonExists,
      closeoutExists,
      closeoutJsonExists,
      patchIntegrity,
      applyPlan,
      cleanupGate: cleanupGateResult,
      exportCheck: exportCheck ? { ok: exportCheck.ok, reason: exportCheck.reason, detail: exportCheck.detail ?? null, changedPaths: exportCheck.changes?.length ?? null } : null,
      applyCheck: applyCheck ? { ok: applyCheck.ok, reason: applyCheck.reason, detail: applyCheck.detail ?? null, mergedPaths: applyCheck.mergedPaths ?? null } : null
    },
    patchApply,
    cleanup,
    // What this task's finish applied, and the exact state of each changed
    // path right after that apply: the only proof a rerun accepts that the
    // patch is already in the checkout.
    appliedExport,
    steps,
    errors,
    safety: {
      requiredConfirmApply: true,
      requiredConfirmCleanup: true,
      appliedPatch: Boolean(patchApply?.applied),
      patchAlreadyApplied: alreadyApplied,
      cleanedWorktree: Boolean(cleanup?.removed),
      changedQueueState: false,
      stagedCommittedPushedOrMerged: false,
      deletedBranch: false
    }
  });
  const jsonFile = `${outputFile}.json`;
  const writeRecord = async (finish) => {
    await mkdir(path.dirname(outputFile), { recursive: true });
    await writeFile(outputFile, renderCodeTaskFinishMarkdown(finish));
    await writeJson(jsonFile, finish);
  };

  if (errors.length === 0 && alreadyApplied) {
    patchApply = { status: 'already_applied', ok: true, applied: false, alreadyApplied: true };
    steps.push({ name: 'apply', status: 'already_applied', ok: true, applied: false });
    appliedExport = recorded;
  } else if (errors.length === 0) {
    patchApply = await codePatchApply(root, {
      patch: patchRel,
      timeoutMs,
      allowDirty: options.allowDirty,
      confirmApply: true
    });
    steps.push({
      name: 'apply',
      status: patchApply.status,
      ok: patchApply.ok,
      applied: patchApply.applied
    });
    if (!patchApply.applied) {
      errors.push({ step: 'apply', message: `Patch was not applied: ${patchApply.status}` });
    } else {
      appliedExport = {
        patchFile: patchRel,
        patchSha256,
        appliedAt: patchApply.appliedAt,
        runId: inspected.runId ?? null,
        worktreePath: inspected.worktree?.path ?? null,
        baseHead: inspected.worktree?.baseHead ?? null,
        expected: expectedState
      };
      // Recorded at once, so a finish that stops (or dies) from here on can
      // be rerun: the rerun sees this record and only verifies and cleans up.
      await writeRecord({ ...finishRecord(), status: 'needs_attention', ok: false, errors: [...errors, { step: 'cleanup', message: 'stopped after applying the patch, before the worktree was removed; rerun code-task-finish' }] });
    }
  }

  if (errors.length === 0 && cleanupItem) {
    // Same rule as code-worktree-cleanup: take the queue lock (renewed while
    // held) so no runner is mid-task, never remove the worktree of a task that
    // is active, queued or waiting, and re-run the cleanup gate right before
    // the removal, since the worktree or the export may have changed while
    // the patch was being applied.
    const held = await holdCleanupQueueLock(root, normalized, options.lockLeaseMs ?? 10 * 60 * 1000);
    const blocked = (reason, message) => {
      cleanup = {
        worktree: cleanupItem.worktree?.path ?? null,
        branch: cleanupItem.worktree?.branch ?? null,
        recommendation: cleanupItem.recommendation,
        removed: false,
        reason
      };
      steps.push({ name: 'cleanup', status: 'blocked', ok: false, reason });
      errors.push({ step: 'cleanup', message });
    };
    let appliedCheck = null;
    try {
      const inUse = await inUseWorktreeNames(root, normalized, WORKTREE_IN_USE_SUBDIRS);
      const recheck = inUse.has(path.basename(cleanupItem.worktree.path))
        ? null
        : await refreshedCleanupGate(root, normalized, cleanupItem, {
          patchApplied: true,
          unchangedSinceExport: worktreeFull && exportCheck?.worktreeTree
            ? async () => (await currentWorktreeTree(worktreeFull, timeoutMs).catch(() => null)) === exportCheck.worktreeTree
            : null
        });
      const recovery = `inspect the checkout with \`git status\` and \`git diff\`; rerun code-task-finish once the checkout holds exactly what this finish applied (it then only verifies and cleans up), or undo the change with \`git apply -R ${patchRel}\` from the top of the checkout`;
      if (!recheck) {
        blocked('task_in_progress', 'task_in_progress: the task is active, queued or waiting for input; worktree kept');
      } else if (!recheck.gate.ok) {
        blocked(recheck.gate.reason, `${recheck.gate.reason}: the cleanup gate failed right before removal; the patch was applied but the worktree was kept for review. To recover, ${recovery}`);
      } else if (!(appliedCheck = await verifyCheckoutMatches(root, expectedState, { timeoutMs })).ok) {
        // Last line of defence: the worktree is only removed when every path
        // the export changes is exactly in the state worked out before
        // applying.
        const reason = appliedCheck.timedOut ? 'applied_changes_check_timed_out' : 'applied_changes_mismatch';
        blocked(reason, `${reason}: ${appliedCheck.reason}; the patch was applied but the worktree was kept. To recover, ${appliedCheck.timedOut ? 'rerun code-task-finish with a larger --timeout-ms' : recovery}`);
      } else if (!(await held.stillOwned())) {
        blocked('queue_lock_lost', `queue_lock_lost: the queue lock was taken over during finish; the patch was applied but the worktree was kept. To recover, ${recovery}`);
      } else {
        const full = resolveWorktreePath(root, recheck.item.worktree.path);
        const forceFlag = recheck.item.worktree?.dirty ? ' --force' : '';
        const remove = await runCommand(`git worktree remove${forceFlag} ${shellQuote(full)}`, {
          cwd: root,
          timeoutMs: options.timeoutMs ?? 120000
        });
        cleanup = {
          worktree: cleanupItem.worktree?.path ?? null,
          branch: cleanupItem.worktree?.branch ?? null,
          recommendation: cleanupItem.recommendation,
          removed: remove.exitCode === 0,
          remove: compactCommandResult(remove)
        };
        steps.push({
          name: 'cleanup',
          status: cleanup.removed ? 'removed' : 'remove_failed',
          ok: cleanup.removed
        });
        if (!cleanup.removed) {
          errors.push({ step: 'cleanup', message: 'git worktree remove failed' });
        }
      }
    } finally {
      await held.release();
    }
  }

  const finish = finishRecord();
  await writeRecord(finish);
  return {
    ...finish,
    finishFile: path.relative(root, outputFile),
    jsonFile: path.relative(root, jsonFile)
  };
}

export async function codeTaskRun(root, queue, options = {}) {
  if (!options.confirmApply) {
    throw new Error('code-task-run requires --confirm-apply.');
  }
  if (!options.confirmCleanup) {
    throw new Error('code-task-run requires --confirm-cleanup.');
  }
  const normalized = normalizeLoopId(queue);
  const startedAt = new Date().toISOString();
  const errors = [];
  const steps = [];
  const progress = createProgressRecorder(options.onProgress);
  progress.emit('code-task-run', 'starting', `Starting code task run for queue ${normalized}`, {
    queue: normalized,
    title: options.title ?? null
  });

  const enqueued = await enqueueTask(root, {
    queue: normalized,
    title: options.title,
    task: options.task,
    file: options.file
  });
  const taskId = enqueued.task.id;
  progress.emit('enqueue', 'queued', `Queued task ${taskId}`, {
    taskId,
    artifact: enqueued.file
  });
  steps.push({
    name: 'enqueue',
    status: 'queued',
    ok: true,
    artifact: enqueued.file
  });

  let queueRun = null;
  try {
    queueRun = await runQueueOnce(root, {
      ...options.config,
      queue: normalized,
      timeoutMs: options.timeoutMs ?? options.config?.timeoutMs,
      leaseMs: options.config?.leaseMs,
      staleActiveMs: options.config?.staleActiveMs,
      retry: options.config?.retry,
      dispatcher: options.config?.dispatcher,
      preflightConfig: options.config?.preflightConfig,
      notifyCommand: options.config?.notifyCommand,
      worktree: options.config?.worktree,
      onProgress: (event) => progress.emit(event.phase, event.status, event.message, {
        ...event,
        source: 'run-queue'
      })
    });
    steps.push({
      name: 'run-queue',
      status: queueRun.status,
      ok: queueRun.processed && queueRun.status === 'completed',
      artifact: queueRun.runPath ?? null
    });
    if (!queueRun.processed || queueRun.status !== 'completed') {
      errors.push({
        step: 'run-queue',
        message: `Queue run did not complete successfully: ${queueRun.status}`
      });
    }
  } catch (err) {
    errors.push(stepError('run-queue', err));
    steps.push({ name: 'run-queue', status: 'error', ok: false });
  }

  let autoflow = null;
  if (errors.length === 0) {
    try {
      progress.emit('autoflow', 'running', `Preparing review artifacts for task ${taskId}`, {
        taskId,
        until: 'closeout'
      });
      autoflow = await codeTaskAutoflow(root, normalized, {
        config: options.config,
        taskId,
        until: 'closeout',
        force: options.force,
        timeoutMs: options.timeoutMs,
        allowDirty: options.allowDirty
      });
      steps.push({
        name: 'autoflow',
        status: autoflow.status,
        ok: autoflow.ok,
        artifacts: autoflow.artifacts
      });
      if (!autoflow.ok) {
        errors.push({ step: 'autoflow', message: `Autoflow did not complete successfully: ${autoflow.status}` });
      }
      progress.emit('autoflow', autoflow.ok ? 'passed' : 'failed', `Autoflow finished ${autoflow.status}`, {
        taskId,
        status: autoflow.status,
        artifacts: autoflow.artifacts
      });
    } catch (err) {
      errors.push(stepError('autoflow', err));
      steps.push({ name: 'autoflow', status: 'error', ok: false });
      progress.emit('autoflow', 'failed', err instanceof Error ? err.message : String(err), {
        taskId
      });
    }
  }

  let finish = null;
  if (errors.length === 0) {
    try {
      progress.emit('finish', 'running', `Applying reviewed patch and cleaning task ${taskId}`, {
        taskId
      });
      finish = await codeTaskFinish(root, normalized, {
        config: options.config,
        taskId,
        force: options.force,
        timeoutMs: options.timeoutMs,
        allowDirty: options.allowDirty,
        confirmApply: true,
        confirmCleanup: true
      });
      steps.push({
        name: 'finish',
        status: finish.status,
        ok: finish.ok,
        artifact: finish.finishFile
      });
      if (!finish.ok) {
        errors.push({ step: 'finish', message: `Finish did not complete successfully: ${finish.status}` });
      }
      progress.emit('finish', finish.ok ? 'passed' : 'failed', `Finish completed ${finish.status}`, {
        taskId,
        status: finish.status,
        artifact: finish.finishFile
      });
    } catch (err) {
      errors.push(stepError('finish', err));
      steps.push({ name: 'finish', status: 'error', ok: false });
      progress.emit('finish', 'failed', err instanceof Error ? err.message : String(err), {
        taskId
      });
    }
  }

  const verifyCommands = options.config?.worktree?.verifyCommands ?? [];
  const finalVerification = {
    status: 'skipped',
    ok: true,
    cwd: root,
    commands: []
  };
  if (errors.length === 0 && verifyCommands.length > 0) {
    finalVerification.status = 'running';
    finalVerification.commands = await runVerifyCommands(
      verifyCommands,
      root,
      options.timeoutMs ?? options.config?.timeoutMs,
      progress,
      'final-verification',
      options.config?.worktree?.isolatedVerification ? {
        ...options.config.worktree.isolatedVerification,
        evidenceBase: path.join(path.dirname(root), '.loop-isolation-evidence', taskId)
      } : null
    );
    finalVerification.ok = finalVerification.commands.every((entry) => entry.result.exitCode === 0);
    finalVerification.status = finalVerification.ok ? 'passed' : 'failed';
    steps.push({
      name: 'final-verification',
      status: finalVerification.status,
      ok: finalVerification.ok
    });
    if (!finalVerification.ok) {
      errors.push({ step: 'final-verification', message: 'At least one root verification command failed after finish.' });
    }
  } else if (errors.length === 0) {
    progress.emit('final-verification', 'skipped', 'No final verification commands configured', {
      commandCount: 0
    });
    steps.push({
      name: 'final-verification',
      status: 'skipped_no_verify_commands',
      ok: true
    });
  }

  progress.emit('code-task-run', errors.length === 0 ? 'passed' : 'failed', `Code task run ${errors.length === 0 ? 'completed' : 'needs attention'}`, {
    queue: normalized,
    taskId,
    errors: errors.length
  });

  return {
    version: 1,
    queue: normalized,
    taskId,
    title: enqueued.task.title,
    startedAt,
    finishedAt: new Date().toISOString(),
    status: errors.length === 0 ? 'completed' : 'needs_attention',
    ok: errors.length === 0,
    enqueue: enqueued,
    queueRun: queueRun ? {
      processed: queueRun.processed,
      status: queueRun.status,
      exitCode: queueRun.exitCode,
      taskPath: queueRun.taskPath ?? null,
      runPath: queueRun.runPath ?? null
    } : null,
    autoflow,
    finish: finish ? {
      status: finish.status,
      ok: finish.ok,
      finishFile: finish.finishFile,
      jsonFile: finish.jsonFile,
      patchApplied: Boolean(finish.patchApply?.applied),
      worktreeCleaned: Boolean(finish.cleanup?.removed)
    } : null,
    finalVerification,
    steps,
    errors,
    progress: progress.events,
    safety: {
      requiredConfirmApply: true,
      requiredConfirmCleanup: true,
      appliedPatch: Boolean(finish?.patchApply?.applied),
      cleanedWorktree: Boolean(finish?.cleanup?.removed),
      changedQueueState: true,
      stagedCommittedPushedOrMerged: false,
      deletedBranch: false
    }
  };
}

export async function codeTaskAutoflowBatch(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  if (options.patch || options.review || options.closeout) {
    throw new Error('code-task-autoflow --all-actionable does not support custom output paths.');
  }
  const until = normalizeAutoflowUntil(options.until ?? 'review');
  const status = await codeTaskStatus(root, normalized, {
    config: options.config,
    limit: options.limit ?? 20
  });
  const candidates = status.tasks.filter((task) => taskAutoflowActionable(task, until));
  const results = [];
  for (const task of candidates) {
    try {
      results.push(await codeTaskAutoflow(root, normalized, {
        config: options.config,
        taskId: task.taskId,
        runId: task.taskId ? undefined : task.runId,
        limit: options.lookupLimit,
        until,
        force: options.force,
        timeoutMs: options.timeoutMs,
        allowDirty: options.allowDirty
      }));
    } catch (err) {
      results.push({
        version: 1,
        queue: normalized,
        taskId: task.taskId,
        runId: task.runId,
        title: task.title,
        until,
        ok: false,
        status: 'needs_attention',
        steps: [],
        errors: [stepError('autoflow', err)]
      });
    }
  }
  const counts = {};
  for (const result of results) counts[result.status] = (counts[result.status] ?? 0) + 1;
  return {
    version: 1,
    queue: normalized,
    generatedAt: new Date().toISOString(),
    until,
    inspectedTasks: status.tasks.length,
    candidateTasks: candidates.length,
    ok: results.every((result) => result.ok),
    status: results.every((result) => result.ok) ? 'completed' : 'needs_attention',
    counts,
    safety: {
      appliedPatch: false,
      cleanedWorktree: false,
      changedQueueState: false,
      stagedCommittedPushedOrMerged: false
    },
    skipped: status.tasks
      .filter((task) => !candidates.includes(task))
      .map((task) => ({
        taskId: task.taskId,
        runId: task.runId,
        overallStatus: task.overallStatus,
        reason: 'not_actionable_for_autoflow'
      })),
    results
  };
}

function percentile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function countBy(items, fn) {
  const counts = {};
  for (const item of items) {
    const key = fn(item) ?? 'unknown';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

function metricsRecommendation(metrics) {
  const recommendations = [];
  const failureRate = metrics.inspected_runs > 0 ? metrics.failed_runs / metrics.inspected_runs : 0;
  if (failureRate >= 0.25) {
    recommendations.push('Failure rate is high; inspect common failure signatures and add preflight or acceptance checks before dispatch.');
  }
  if ((metrics.final_judgement_counts.needs_revision ?? 0) > 0) {
    recommendations.push('Revision demand is present; consider stronger task-specific rubrics or multi-critic acceptance before final judgement.');
  }
  if ((metrics.final_judgement_counts.blocked ?? 0) > 0 || metrics.human_gate.blocked_or_required > 0) {
    recommendations.push('Human gates or blockers are recurring; make blocker patterns explicit in retry.requiresHumanActionPatterns.');
  }
  if (metrics.duration_ms.p95 !== null && metrics.duration_ms.p95 > 10 * 60 * 1000) {
    recommendations.push('P95 duration is high; consider splitting the task, parallelizing independent checks, or narrowing verification commands.');
  }
  if (recommendations.length === 0) {
    recommendations.push('No obvious workflow optimization pressure found in the inspected window.');
  }
  return recommendations;
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function hasRetryHumanPatterns(config) {
  return Array.isArray(config.retry?.requiresHumanActionPatterns) && config.retry.requiresHumanActionPatterns.length > 0;
}

function hasConfiguredAcceptanceCritics(config) {
  return Array.isArray(config.acceptanceCritics) && config.acceptanceCritics.length > 0;
}

function stripQueueConfigRuntimeFields(config) {
  const copy = cloneJson(config) ?? {};
  delete copy.configPath;
  return copy;
}

function defaultHumanActionPatternsFromMetrics(metrics) {
  const signatures = metrics.common_failure_signatures.map((item) => item.signature).join('\n').toLowerCase();
  const patterns = [];
  if (/permission|authorize|approval|confirm|user restricted|install_failed_user_restricted/.test(signatures)) {
    patterns.push('permission denied', 'authorization required', 'INSTALL_FAILED_USER_RESTRICTED');
  }
  if (/credential|token|login|oauth|secret/.test(signatures)) {
    patterns.push('credential required', 'login required', 'token expired', 'oauth required');
  }
  if (/production|deploy|publish|external/.test(signatures)) {
    patterns.push('production change requires approval', 'external write requires confirmation');
  }
  if (patterns.length === 0) {
    patterns.push('requires human action', 'manual approval required', 'permission prompt');
  }
  return Array.from(new Set(patterns));
}

function buildWorkflowTuningActions(metrics, config) {
  const actions = [];
  const overlay = {};
  const failureRate = metrics.inspected_runs > 0 ? metrics.failed_runs / metrics.inspected_runs : 0;
  const revisionCount = metrics.final_judgement_counts.needs_revision ?? 0;
  const blockedCount = metrics.final_judgement_counts.blocked ?? 0;

  if (config.revisionPolicy === undefined) {
    overlay.revisionPolicy = {
      enabled: true,
      maxRevisionRounds: 3,
      sameFailureThreshold: 2,
      requireStrategyChange: true,
      strategyChangeFailureThreshold: 2
    };
    actions.push({
      id: 'add_revision_policy',
      priority: 'high',
      category: 'planning_loop',
      reason: 'Queue has no explicit revisionPolicy; repeated revision rounds need a stop rule.',
      recommendation: 'Add a conservative revisionPolicy with max rounds, same-failure threshold, and required strategy change.',
      config_overlay: { revisionPolicy: overlay.revisionPolicy },
      requires_human_review: true
    });
  }

  if ((blockedCount > 0 || metrics.human_gate.blocked_or_required > 0) && !hasRetryHumanPatterns(config)) {
    overlay.retry = {
      ...(cloneJson(config.retry) ?? {}),
      requiresHumanActionPatterns: defaultHumanActionPatternsFromMetrics(metrics)
    };
    actions.push({
      id: 'add_human_action_blocker_patterns',
      priority: 'high',
      category: 'safety_loop',
      reason: 'Recent runs reached blocked or human-review outcomes, but retry.requiresHumanActionPatterns is not explicit.',
      recommendation: 'Add blocker patterns so permission prompts and approval waits stop instead of retrying.',
      config_overlay: { retry: overlay.retry },
      requires_human_review: true
    });
  }

  if (failureRate >= 0.25) {
    actions.push({
      id: 'harden_preflight_or_acceptance',
      priority: 'medium',
      category: 'quality_loop',
      reason: `Failure rate is ${Math.round(failureRate * 100)}% in the inspected window.`,
      recommendation: 'Inspect common failure signatures and add task-specific preflight checks or acceptance rubric items before dispatch.',
      evidence: metrics.common_failure_signatures.slice(0, 5),
      requires_human_review: true
    });
  }

  if (revisionCount > 0) {
    if (!hasConfiguredAcceptanceCritics(config)) {
      overlay.acceptanceCritics = [
        {
          id: 'artifact_traceability',
          focus: 'Tasks that need revision must leave enough evidence for review, replay, and handoff.',
          requiredEvidence: ['summary', 'verification', 'files_changed'],
          failureStatus: 'revise'
        }
      ];
    }
    actions.push({
      id: 'strengthen_critics_for_revision_pressure',
      priority: 'medium',
      category: 'quality_loop',
      reason: `${revisionCount} recent final judgement(s) requested revision.`,
      recommendation: 'Add domain-specific rubric language or model/tool-backed critics for tasks that pass generic checks but miss intent.',
      config_overlay: overlay.acceptanceCritics ? { acceptanceCritics: overlay.acceptanceCritics } : undefined,
      requires_human_review: true
    });
  }

  if (metrics.duration_ms.p95 !== null && metrics.duration_ms.p95 > 10 * 60 * 1000) {
    actions.push({
      id: 'reduce_or_parallelize_slow_steps',
      priority: 'medium',
      category: 'system_optimization_loop',
      reason: `P95 run duration is ${metrics.duration_ms.p95}ms.`,
      recommendation: 'Split broad tasks, parallelize independent verification commands, or narrow slow checks into targeted acceptance gates.',
      requires_human_review: true
    });
  }

  if (actions.length === 0) {
    actions.push({
      id: 'keep_current_workflow',
      priority: 'low',
      category: 'system_optimization_loop',
      reason: 'No strong optimization pressure was found in the inspected window.',
      recommendation: 'Keep the current queue configuration and rerun metrics after more tasks complete.',
      requires_human_review: false
    });
  }

  return { actions, overlay };
}

export async function workflowMetrics(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const limit = options.limit ?? 100;
  const entries = (await recentRuns(root, normalized, { limit }))
    .filter((entry) => entry.run?.queue === normalized || entry.run?.loopId === normalized);
  const runs = entries.map((entry) => entry.run);
  const durations = runs
    .map((run) => Number.isFinite(run.durationMs)
      ? run.durationMs
      : Date.parse(run.finishedAt ?? '') - Date.parse(run.startedAt ?? ''))
    .filter((value) => Number.isFinite(value) && value >= 0);
  const failedRuns = runs.filter((run) => isFailureRun(run));
  const finalJudgements = runs.map((run) => run.finalJudgement?.outcome).filter(Boolean);
  const revisionRequests = runs.filter((run) => run.revisionRequest).length;
  const verificationCommands = runs.flatMap((run) => run.verification ?? []);
  const verificationFailures = verificationCommands.filter((item) => item.result?.exitCode !== 0).length;
  const progressPhaseCounts = {};
  for (const run of runs) {
    for (const event of run.progress ?? []) {
      progressPhaseCounts[event.phase] = (progressPhaseCounts[event.phase] ?? 0) + 1;
    }
  }
  const metrics = {
    version: 1,
    queue: normalized,
    generatedAt: new Date().toISOString(),
    inspected_runs: runs.length,
    failed_runs: failedRuns.length,
    status_counts: countBy(runs, (run) => run.status ?? run.outcome),
    final_judgement_counts: countBy(finalJudgements, (item) => item),
    duration_ms: {
      average: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
      p50: percentile(durations, 50),
      p95: percentile(durations, 95),
      max: durations.length ? Math.max(...durations) : null
    },
    verification: {
      commands: verificationCommands.length,
      failures: verificationFailures
    },
    revision: {
      requests: revisionRequests,
      runs_with_revision_round: runs.filter((run) => Number.isInteger(run.revisionRound) && run.revisionRound > 0).length
    },
    human_gate: {
      required: runs.filter((run) => run.finalJudgement?.requiresHumanGate === true || run.taskContract?.requiresHumanGate === true).length,
      blocked_or_required: runs.filter((run) => ['ready_for_human_review', 'blocked'].includes(run.finalJudgement?.outcome)).length
    },
    common_failure_signatures: Object.entries(countBy(failedRuns, (run) => run.failureSignature ?? run.dispatchFailureClassification?.reason ?? run.finalJudgement?.reasons?.[0] ?? run.status ?? run.outcome))
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([signature, count]) => ({ signature, count })),
    progress_phase_counts: progressPhaseCounts,
    recommendations: []
  };
  metrics.recommendations = metricsRecommendation(metrics);
  return metrics;
}

export async function workflowTuningPlan(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const loadedConfig = options.config ? cloneJson(options.config) : {};
  const config = stripQueueConfigRuntimeFields(loadedConfig);
  const metrics = await workflowMetrics(root, normalized, { limit: options.limit ?? 100 });
  const { actions, overlay } = buildWorkflowTuningActions(metrics, config);
  const proposedConfig = {
    ...cloneJson(config),
    ...overlay
  };
  if (overlay.retry && config.retry) {
    proposedConfig.retry = {
      ...cloneJson(config.retry),
      ...overlay.retry
    };
  }
  return {
    version: 1,
    queue: normalized,
    generatedAt: new Date().toISOString(),
    mode: 'read_only_plan',
    config_path: loadedConfig.configPath ?? null,
    inspected_runs: metrics.inspected_runs,
    metrics,
    actions,
    config_overlay: overlay,
    proposed_config: proposedConfig,
    apply_instructions: [
      'Review this plan and the cited run artifacts before editing queue configuration.',
      'Apply only the config_overlay fields that match the operator decision.',
      'Run loop-engineering doctor and workflow-metrics again after changing configuration.'
    ]
  };
}

export async function codeTaskStatus(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const limit = options.limit ?? 20;
  const entries = (await recentRuns(root, normalized, { limit: Math.max(limit, 100) }))
    .filter((entry) => entry.run?.queue === normalized && entry.run?.worktree)
    .reverse()
    .filter((entry) => {
      if (options.runId && entry.run.runId !== options.runId) return false;
      if (options.taskId && entry.run.taskId !== options.taskId) return false;
      return true;
    })
    .slice(0, limit);

  let cleanupPlan = null;
  let cleanupError = null;
  try {
    cleanupPlan = await codeWorktreeCleanupPlan(root, normalized, {
      config: options.config,
      limit: Math.max(limit, 100)
    });
  } catch (err) {
    cleanupError = err instanceof Error ? err.message : String(err);
  }

  const tasks = [];
  for (const entry of entries) {
    const summary = codeWorktreeSummary(entry);
    const cleanupItem = cleanupPlan?.worktrees.find((item) => {
      if (summary.taskId && item.taskId === summary.taskId) return true;
      if (summary.runId && item.runId === summary.runId) return true;
      return false;
    }) ?? null;
    tasks.push(await codeTaskLedgerItem(root, normalized, summary, cleanupItem));
  }

  const counts = {};
  for (const task of tasks) counts[task.overallStatus] = (counts[task.overallStatus] ?? 0) + 1;
  return {
    version: 1,
    queue: normalized,
    generatedAt: new Date().toISOString(),
    inspectedRuns: entries.length,
    cleanupPlanError: cleanupError,
    counts,
    tasks
  };
}

export async function codeTaskDashboard(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const limit = options.limit ?? 20;
  const [queueSummary, taskStatus, cleanupPlan] = await Promise.all([
    queueStatus(root, normalized),
    codeTaskStatus(root, normalized, {
      config: options.config,
      limit
    }),
    codeWorktreeCleanupPlan(root, normalized, {
      config: options.config,
      limit: Math.max(limit, 50)
    })
  ]);

  const buckets = {
    needsPatchExport: [],
    needsReview: [],
    needsCloseout: [],
    readyToFinish: [],
    needsCleanup: [],
    blocked: [],
    ready: [],
    closed: [],
    landed: []
  };
  const actionCounts = {
    patchExport: 0,
    reviewBundle: 0,
    closeout: 0,
    finish: 0,
    cleanup: 0,
    manualReview: 0
  };

  for (const task of taskStatus.tasks) {
    const compact = compactDashboardTask(task);
    if (task.overallStatus === 'needs_patch_export') buckets.needsPatchExport.push(compact);
    else if (task.overallStatus === 'needs_review') buckets.needsReview.push(compact);
    else if (task.overallStatus === 'needs_closeout') buckets.needsCloseout.push(compact);
    else if (task.overallStatus === 'ready_to_finish') buckets.readyToFinish.push(compact);
    else if (task.overallStatus === 'needs_cleanup') buckets.needsCleanup.push(compact);
    else if (String(task.overallStatus ?? '').startsWith('blocked_')) buckets.blocked.push(compact);
    else if (task.overallStatus === 'landed') buckets.landed.push(compact);
    else if (task.overallStatus === 'closed') buckets.closed.push(compact);
    else buckets.ready.push(compact);

    for (const action of task.nextActions ?? []) {
      if (action.includes('code-worktree-export')) actionCounts.patchExport += 1;
      else if (action.includes('code-review-bundle')) actionCounts.reviewBundle += 1;
      else if (action.includes('code-task-closeout')) actionCounts.closeout += 1;
      else if (action.includes('code-task-finish')) actionCounts.finish += 1;
      else if (action.includes('code-worktree-cleanup')) actionCounts.cleanup += 1;
      else actionCounts.manualReview += 1;
    }
  }

  const priority = [
    ...buckets.blocked,
    ...buckets.needsPatchExport,
    ...buckets.needsReview,
    ...buckets.needsCloseout,
    ...buckets.readyToFinish,
    ...buckets.needsCleanup
  ];
  const recommendedCommands = [];
  if (buckets.needsPatchExport.length > 0 || buckets.needsReview.length > 0) {
    recommendedCommands.push(`loop-engineering code-task-autoflow --queue ${normalized} --all-actionable`);
  }
  if (buckets.needsCloseout.length > 0) {
    recommendedCommands.push(`loop-engineering code-task-autoflow --queue ${normalized} --all-actionable --until closeout`);
  }
  if (buckets.readyToFinish.length > 0) {
    recommendedCommands.push('Review ready_to_finish tasks individually, then run code-task-finish with --confirm-apply --confirm-cleanup for one task at a time.');
  }
  if (buckets.needsCleanup.length > 0 || cleanupPlan.orphanWorktrees.length > 0) {
    recommendedCommands.push(`loop-engineering code-worktree-cleanup-plan --queue ${normalized}`);
  }

  return {
    version: 1,
    queue: normalized,
    generatedAt: new Date().toISOString(),
    queueSummary,
    taskSummary: {
      inspectedRuns: taskStatus.inspectedRuns,
      counts: taskStatus.counts,
      cleanupPlanError: taskStatus.cleanupPlanError
    },
    actionCounts,
    cleanupSummary: {
      cleanupCandidates: cleanupPlan.cleanupCandidates.length,
      unexportedDirty: cleanupPlan.unexportedDirty.length,
      rejectedPatches: cleanupPlan.rejectedPatches.length,
      missingWorktrees: cleanupPlan.missingWorktrees.length,
      orphanWorktrees: cleanupPlan.orphanWorktrees.length
    },
    buckets,
    priority,
    recommendedCommands,
    safety: {
      readOnly: true,
      appliedPatch: false,
      cleanedWorktree: false,
      changedQueueState: false,
      stagedCommittedPushedOrMerged: false
    }
  };
}

export async function codeWorktreeCleanupPlan(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const limit = options.limit ?? 50;
  const allEntries = (await recentRuns(root, normalized, { limit: Math.max(limit, 1000) }))
    .filter((entry) => entry.run?.queue === normalized && entry.run?.worktree)
    .reverse();
  const entries = allEntries.slice(0, limit);
  const worktrees = [];
  const referencedRelPaths = new Set();
  for (const entry of allEntries) {
    try {
      referencedRelPaths.add(path.relative(root, resolveWorktreePath(root, entry.run.worktree?.path)));
    } catch {
      // Unsafe recorded paths are reported on inspected entries; they should not
      // suppress orphan detection for real directories.
    }
  }
  for (const entry of entries) {
    const summary = codeWorktreeSummary(entry);
    const recordedPath = entry.run.worktree?.path ?? null;
    const item = {
      file: entry.file,
      runId: summary.runId,
      taskId: summary.taskId,
      title: summary.title,
      status: summary.status,
      finishedAt: summary.finishedAt,
      worktree: summary.worktree,
      exists: false,
      pathSafe: false,
      exportedPatchFile: null,
      exportedManifestFile: null,
      patchVerify: null,
      recommendation: 'inspect',
      recommendedCommands: []
    };
    try {
      const full = resolveWorktreePath(root, recordedPath);
      const rel = path.relative(root, full);
      item.pathSafe = true;
      item.exists = await exists(full);
      // The recorded inspection is from the end of the run; edits or commits
      // made since then must still keep the worktree from looking clean.
      if (item.exists && summary.worktree && !summary.worktree.dirty) {
        summary.worktree.dirty = await worktreeHasPendingWork(full, summary.worktree.baseHead);
      }
    } catch (err) {
      item.recommendation = 'unsafe_path';
      item.pathError = err instanceof Error ? err.message : String(err);
      worktrees.push(item);
      continue;
    }

    const patchFile = resolvePatchOutputPath(root, normalized, summary, null);
    const manifestFile = `${patchFile}.json`;
    if (await exists(patchFile)) item.exportedPatchFile = path.relative(root, patchFile);
    if (await exists(manifestFile)) item.exportedManifestFile = path.relative(root, manifestFile);
    if (item.exportedPatchFile) {
      try {
        item.patchVerify = await codePatchVerify(root, { patch: item.exportedPatchFile, timeoutMs: options.timeoutMs });
      } catch (err) {
        item.patchVerify = {
          status: 'error',
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }

    if (!item.exists) {
      item.recommendation = 'missing_worktree';
    } else if (summary.worktree?.dirty && !item.exportedPatchFile) {
      item.recommendation = 'export_before_cleanup';
      item.recommendedCommands.push(`loop-engineering code-worktree-export --root ${shellQuote(root)} --queue ${normalized} --task-id ${summary.taskId}`);
    } else if (summary.worktree?.dirty && item.patchVerify?.ok) {
      item.recommendation = 'review_then_cleanup';
      item.recommendedCommands.push(`git -C ${shellQuote(root)} worktree remove --force ${shellQuote(resolveWorktreePath(root, recordedPath))}`);
    } else if (summary.worktree?.dirty && item.patchVerify && !item.patchVerify.ok) {
      item.recommendation = 'patch_rejected_review_worktree';
    } else {
      item.recommendation = 'cleanup_candidate';
      item.recommendedCommands.push(`git -C ${shellQuote(root)} worktree remove ${shellQuote(resolveWorktreePath(root, recordedPath))}`);
    }
    worktrees.push(item);
  }

  const orphanWorktrees = await listOrphanWorktrees(root, normalized, options.config, referencedRelPaths);
  const missingWorktrees = worktrees
    .filter((item) => item.recommendation === 'missing_worktree')
    .map(compactCleanupItem);
  const unexportedDirty = worktrees
    .filter((item) => item.recommendation === 'export_before_cleanup')
    .map(compactCleanupItem);
  const rejectedPatches = worktrees
    .filter((item) => item.recommendation === 'patch_rejected_review_worktree')
    .map(compactCleanupItem);
  const cleanupCandidates = worktrees
    .filter((item) => ['cleanup_candidate', 'review_then_cleanup'].includes(item.recommendation))
    .map(compactCleanupItem);
  return {
    version: 1,
    queue: normalized,
    generatedAt: new Date().toISOString(),
    inspectedRuns: entries.length,
    cleanupCandidates,
    missingWorktrees,
    unexportedDirty,
    rejectedPatches,
    orphanWorktrees,
    worktrees
  };
}

function compactDashboardTask(task) {
  return {
    taskId: task.taskId,
    runId: task.runId,
    title: task.title,
    overallStatus: task.overallStatus,
    taskState: task.taskState,
    finishedAt: task.finishedAt,
    verifyOk: task.verifyOk,
    worktree: {
      exists: task.worktree?.exists ?? false,
      dirty: task.worktree?.dirty ?? false,
      path: task.worktree?.path ?? null
    },
    patch: {
      exists: task.patch?.exists ?? false,
      verifyStatus: task.patch?.verifyStatus ?? null
    },
    review: {
      exists: task.review?.exists ?? false
    },
    closeout: {
      exists: task.closeout?.exists ?? false,
      status: task.closeout?.status ?? null
    },
    finish: {
      exists: task.finish?.exists ?? false,
      status: task.finish?.status ?? null
    },
    cleanup: {
      recommendation: task.cleanup?.recommendation ?? null
    },
    nextActions: task.nextActions ?? []
  };
}

// Take the queue lock for a worktree cleanup and keep its lease renewed while
// the cleanup runs, the same way runQueueOnce does, so a slow cleanup is not
// mistaken for an abandoned one and overlapped by a runner. `stillOwned()`
// renews once more and answers whether the lock is still ours; call it right
// before each destructive git command. When another runner holds the lock
// (`queueLocked`) there is nothing to renew and the caller must leave that
// runner's tasks alone instead.
async function holdCleanupQueueLock(root, queue, leaseMs) {
  const lockResult = await exists(queueDirFor(root, queue)) ? await acquireQueueLock(root, queue, leaseMs) : null;
  const owned = Boolean(lockResult?.acquired);
  let lost = false;
  let validUntil = owned ? Date.parse(lockResult.lock.expiresAt) : 0;
  let renewalInFlight = null;
  const renew = () => {
    if (!renewalInFlight) {
      const startedAt = Date.now();
      renewalInFlight = renewQueueLock(root, queue, lockResult.lock, leaseMs).then((held) => {
        if (held === false) lost = true;
        else if (held === true) validUntil = startedAt + leaseMs;
      }).catch(() => {}).finally(() => { renewalInFlight = null; });
    }
    return renewalInFlight;
  };
  const timer = owned ? setInterval(renew, leaseRenewalIntervalMs(leaseMs)) : null;
  timer?.unref();
  return {
    queueLocked: Boolean(lockResult && !lockResult.acquired),
    async stillOwned() {
      if (!owned) return true;
      if (renewalInFlight) await renewalInFlight;
      if (!lost) await renew();
      // A renewal that could not run (reclaim mutex busy) leaves the last
      // known lease in force; once it has expired the lock may be taken over.
      return !lost && Date.now() < validUntil;
    },
    async release() {
      if (timer) clearInterval(timer);
      if (renewalInFlight) await renewalInFlight;
      if (owned) await releaseQueueLock(root, queue, lockResult.lock);
    }
  };
}

// Tasks whose worktree must survive a cleanup: running (active), queued to
// run or continue (inbox), and parked for human input (waiting), which resume
// in the same worktree with its uncommitted work.
const WORKTREE_IN_USE_SUBDIRS = ['active', 'inbox', 'waiting'];

export async function codeWorktreeCleanup(root, queue, options = {}) {
  if (!options.confirmCleanup) {
    throw new Error('code-worktree-cleanup requires --confirm-cleanup.');
  }
  const normalized = normalizeLoopId(queue);
  // A runner creates a task's worktree when the task starts but records the
  // run that references it only when the task ends, so an in-flight worktree
  // looks like an orphan. Hold the queue lock while cleaning so no runner is
  // mid-task; if a runner holds it, leave its worktrees alone.
  const held = await holdCleanupQueueLock(root, normalized, options.lockLeaseMs ?? 10 * 60 * 1000);
  try {
    return await cleanupWorktreesLocked(root, normalized, options, held.queueLocked, held.stillOwned);
  } finally {
    await held.release();
  }
}

// Worktree directory names of tasks a runner is working on or may pick up next.
async function inUseWorktreeNames(root, queue, subdirs) {
  const names = new Set();
  for (const subdir of subdirs) {
    for (const file of await listJson(queueSubdirFor(root, queue, subdir))) {
      const task = await readJson(path.join(queueSubdirFor(root, queue, subdir), file)).catch(() => null);
      for (const id of [task?.id, file.replace(/\.json$/, '')]) {
        if (typeof id === 'string' && id) names.add(sanitizeBranchSegment(id).replace(/\//g, '-'));
      }
    }
  }
  return names;
}

async function cleanupWorktreesLocked(root, normalized, options, queueLocked, stillOwned = async () => true) {
  const plan = await codeWorktreeCleanupPlan(root, normalized, options);
  const removedWorktrees = [];
  const removedOrphans = [];
  const skipped = [];
  // Active tasks are in use (their runner may have died mid-task and will be
  // resumed), and so are queued tasks and tasks waiting for human input: they
  // continue in the same worktree, and removing it would drop their
  // uncommitted work. The list is read again before each removal, since tasks
  // can be queued or parked without the queue lock.
  const inUseNow = () => inUseWorktreeNames(root, normalized, WORKTREE_IN_USE_SUBDIRS);
  let inUse = await inUseNow();
  let lockLost = false;

  for (const item of plan.worktrees) {
    if (lockLost) {
      skipped.push({ taskId: item.taskId, runId: item.runId, worktree: item.worktree?.path ?? null, recommendation: item.recommendation, reason: 'queue_lock_lost' });
      continue;
    }
    const inUseGate = item.worktree?.path && inUse.has(path.basename(item.worktree.path))
      ? { ok: false, reason: 'task_in_progress' }
      : null;
    let gate = inUseGate ?? await cleanupGate(root, normalized, item);
    if (gate.ok) {
      // Re-check right before the destructive command: the lock is still
      // ours, the task has not been queued or parked meanwhile, and the
      // worktree has not changed since its export.
      if (!(await stillOwned())) {
        lockLost = true;
        gate = { ok: false, reason: 'queue_lock_lost' };
      } else {
        inUse = await inUseNow();
        if (inUse.has(path.basename(item.worktree.path))) gate = { ok: false, reason: 'task_in_progress' };
      }
    }
    if (!gate.ok) {
      skipped.push({
        taskId: item.taskId,
        runId: item.runId,
        worktree: item.worktree?.path ?? null,
        recommendation: item.recommendation,
        reason: gate.reason
      });
      continue;
    }
    const full = resolveWorktreePath(root, item.worktree.path);
    const forceFlag = item.worktree?.dirty ? ' --force' : '';
    const remove = await runCommand(`git worktree remove${forceFlag} ${shellQuote(full)}`, {
      cwd: root,
      timeoutMs: options.timeoutMs ?? 120000
    });
    const removed = remove.exitCode === 0;
    if (!removed) {
      skipped.push({
        taskId: item.taskId,
        runId: item.runId,
        worktree: item.worktree?.path ?? null,
        recommendation: item.recommendation,
        reason: 'git_worktree_remove_failed',
        remove: compactCommandResult(remove)
      });
      continue;
    }
    removedWorktrees.push({
      taskId: item.taskId,
      runId: item.runId,
      worktree: item.worktree?.path ?? null,
      branch: item.worktree?.branch ?? null,
      recommendation: item.recommendation,
      remove: compactCommandResult(remove)
    });
  }

  if (options.includeOrphans) {
    for (const orphan of plan.orphanWorktrees) {
      if (!queueLocked && !lockLost && !inUse.has(path.basename(orphan.path))) {
        if (!(await stillOwned())) lockLost = true;
        else inUse = await inUseNow();
      }
      if (queueLocked || lockLost || inUse.has(path.basename(orphan.path))) {
        skipped.push({
          path: orphan.path,
          recommendation: 'orphan_worktree',
          reason: queueLocked ? 'queue_locked' : lockLost ? 'queue_lock_lost' : 'task_in_progress'
        });
        continue;
      }
      const full = path.join(root, safeRelativePath(orphan.path, 'orphan worktree path'));
      const remove = await runCommand(`git worktree remove ${shellQuote(full)}`, {
        cwd: root,
        timeoutMs: options.timeoutMs ?? 120000
      });
      if (remove.exitCode === 0) {
        removedOrphans.push({
          path: orphan.path,
          remove: compactCommandResult(remove)
        });
      } else {
        skipped.push({
          path: orphan.path,
          recommendation: 'orphan_worktree',
          reason: 'git_worktree_remove_failed',
          remove: compactCommandResult(remove)
        });
      }
    }
  } else {
    for (const orphan of plan.orphanWorktrees) {
      skipped.push({
        path: orphan.path,
        recommendation: 'orphan_worktree',
        reason: 'include_orphans_not_set'
      });
    }
  }

  const failedSkips = skipped.filter((item) => ['git_worktree_remove_failed', 'queue_lock_lost'].includes(item.reason));
  return {
    version: 1,
    queue: normalized,
    cleanedAt: new Date().toISOString(),
    status: failedSkips.length > 0 ? 'partial' : 'completed',
    ok: failedSkips.length === 0,
    planGeneratedAt: plan.generatedAt,
    removedWorktrees,
    removedOrphans,
    skipped
  };
}

// Body of a code-worktree-export patch file: the export header (seven lines)
// and the trailing untracked-files comment block removed, which is exactly
// the text the manifest's contentSha256 was computed over.
function patchExportBody(content) {
  let start = 0;
  for (let line = 0; line < 7; line++) {
    const next = content.indexOf('\n', start);
    if (next === -1) return null;
    start = next + 1;
  }
  let body = content.slice(start);
  const untracked = body.lastIndexOf('\n# Untracked files from worktree (included above as new-file diffs):\n');
  if (untracked !== -1) body = body.slice(0, untracked);
  return body;
}

// Check an exported patch file against the manifest written with it, so a
// patch that was trimmed, truncated or edited after export is never applied
// or trusted as the copy of a worktree that is about to be removed.
async function verifyPatchExportIntegrity(root, patchRel) {
  const patchFile = path.resolve(root, safeRelativePath(patchRel, 'patch file'));
  const manifestFile = `${patchFile}.json`;
  const manifest = await exists(manifestFile) ? await readJson(manifestFile).catch(() => null) : null;
  if (manifest?.complete !== true || typeof manifest.contentSha256 !== 'string') {
    return { ok: false, reason: 'dirty_export_incomplete_reexport_required' };
  }
  let content;
  try { content = await readFile(patchFile); } catch { return { ok: false, reason: 'patch_export_missing_reexport_required' }; }
  if (typeof manifest.patchBytes === 'number' && content.length !== manifest.patchBytes) {
    return { ok: false, reason: 'patch_file_changed_since_export' };
  }
  if (typeof manifest.patchSha256 === 'string') {
    if (createHash('sha256').update(content).digest('hex') !== manifest.patchSha256) {
      return { ok: false, reason: 'patch_file_changed_since_export' };
    }
  } else {
    // Manifests written before patchSha256 existed: hash the patch body.
    const body = patchExportBody(content.toString('utf8'));
    if (body === null || createHash('sha256').update(body).digest('hex') !== manifest.contentSha256) {
      return { ok: false, reason: 'patch_file_changed_since_export' };
    }
  }
  return { ok: true, reason: null };
}

function patchReexportCommand(root, queue, item) {
  const id = item.taskId ? `--task-id ${shellQuote(item.taskId)}` : `--run-id ${shellQuote(item.runId ?? '')}`;
  return `loop-engineering code-worktree-export --root ${shellQuote(root)} --queue ${queue} ${id} --force`;
}

// Run git with an argument vector (no shell) and keep stdout as raw bytes:
// paths in -z output need not be UTF-8.
function gitBytes(cwd, args, { env = null, input, timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('git', args, { cwd, env: env ? { ...process.env, ...env } : process.env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ exitCode: 127, stdout: Buffer.alloc(0), stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => { clearTimeout(timer); resolve({ exitCode: 127, stdout: Buffer.alloc(0), stderr: error.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: timedOut ? 124 : code ?? 128, timedOut, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') });
    });
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

async function gitBytesOk(cwd, args, what, options) {
  const result = await gitBytes(cwd, args, options);
  if (result.timedOut) {
    const error = new Error(`${what} timed out after ${options?.timeoutMs ?? 120000} ms`);
    error.timedOut = true;
    throw error;
  }
  if (result.exitCode !== 0) throw new Error(`${what} failed: ${trimTail(result.stderr, 600) || `exit ${result.exitCode}`}`);
  return result.stdout;
}

// Global options for every git command that reads or writes a scratch index
// (GIT_INDEX_FILE in a temporary directory): nothing may be written into the
// repository's own gitdir (a split index writes sharedindex files there; the
// untracked cache and fsmonitor are index extensions tied to the real
// index), and sparse-checkout rules must not drop paths outside the cone.
const SCRATCH_INDEX_CONFIG = [
  '-c', 'core.splitIndex=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'core.fsmonitor=false',
  '-c', 'index.sparse=false',
  '-c', 'core.sparseCheckout=false'
];

// `git add --sparse` (git >= 2.35) also stages paths outside a sparse cone;
// older git has no such flag and needs only core.sparseCheckout=false.
let gitAddSparseFlag = null;
async function scratchAddArgs() {
  if (gitAddSparseFlag === null) {
    const version = await gitBytes(tmpdir(), ['version'], { timeoutMs: 30000 });
    const match = /git version (\d+)\.(\d+)/.exec(version.stdout.toString('utf8'));
    gitAddSparseFlag = match && (Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 35)) ? ['--sparse'] : [];
  }
  return gitAddSparseFlag;
}

function scratchGit(cwd, indexFile, args, what, timeoutMs) {
  return gitBytesOk(cwd, [...SCRATCH_INDEX_CONFIG, ...args], what, { env: { GIT_INDEX_FILE: indexFile }, timeoutMs });
}

// `git diff-tree -r -z --raw --no-renames` output as
// [{ path (raw bytes), oldMode, newMode, oldOid, newOid }].
function parseRawDiff(raw) {
  const fields = [];
  let from = 0;
  for (let at = raw.indexOf(0); at !== -1; at = raw.indexOf(0, from)) {
    fields.push(raw.subarray(from, at));
    from = at + 1;
  }
  const entries = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, oldOid, newOid] = fields[i].toString('latin1').replace(/^:/, '').split(' ');
    entries.push({ path: fields[i + 1], oldMode, newMode, oldOid, newOid });
  }
  return entries;
}

// `git ls-files -s -z` output as a Map from the raw path (latin1 key) to { mode, oid }.
function parseStagedEntries(raw) {
  const entries = new Map();
  let from = 0;
  for (let at = raw.indexOf(0); at !== -1; at = raw.indexOf(0, from)) {
    const record = raw.subarray(from, at);
    from = at + 1;
    const tab = record.indexOf(0x09);
    if (tab === -1) continue;
    const [mode, oid] = record.subarray(0, tab).toString('latin1').split(' ');
    entries.set(record.subarray(tab + 1).toString('latin1'), { mode, oid });
  }
  return entries;
}

const displayGitPath = (bytes) => bytes.toString('utf8');

// The worktree's state as git stores it, as a tree: a scratch copy of its
// own index (so unchanged files keep their stat data and are not all
// re-hashed) plus `git add -A`, so tracked and untracked changes, deletions,
// renames, modes, symlinks and file/directory swaps all count, in git's
// normalized form (eol conversion and clean filters cannot cause a false
// mismatch).
async function worktreeStateTree(worktreePath, scratch, timeoutMs) {
  const worktreeIndex = path.join(scratch, `worktree-${randomUUID()}.index`);
  const ownIndex = (await gitBytesOk(worktreePath, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], 'locating the worktree index', { timeoutMs })).toString('utf8').trim();
  try {
    await copyFile(ownIndex, worktreeIndex);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    await scratchGit(worktreePath, worktreeIndex, ['read-tree', 'HEAD'], 'reading the worktree HEAD', timeoutMs);
  }
  await scratchGit(worktreePath, worktreeIndex, ['add', '-A', ...(await scratchAddArgs()), '--', '.'], 'staging the worktree state', timeoutMs);
  return (await scratchGit(worktreePath, worktreeIndex, ['write-tree'], 'writing the worktree tree', timeoutMs)).toString('utf8').trim();
}

async function currentWorktreeTree(worktreePath, timeoutMs) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'loop-engineering-verify-'));
  try {
    return await worktreeStateTree(worktreePath, scratch, timeoutMs);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const verificationFailure = (err, what) => ({
  timedOut: Boolean(err?.timedOut),
  message: err?.timedOut
    ? `${err.message}; rerun with a larger --timeout-ms`
    : `unable to ${what}: ${err instanceof Error ? err.message : String(err)}`
});

// The finish safety net, part one, run BEFORE anything is applied: prove the
// export reproduces the worktree exactly, without trusting the export code.
// The base commit with the patch applied (`git apply --cached` into a
// scratch index) must give the same tree as the worktree's own state (see
// worktreeStateTree). A submodule (gitlink) change is refused: `git apply`
// does not move a submodule, so it would be lost with the worktree. Returns
// the changed entries (base -> worktree) for the checkout checks and the
// worktree's tree, so later checks can tell whether the worktree changed.
async function verifyExportReproducesWorktree(worktreePath, base, patch, { timeoutMs = 120000 } = {}) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'loop-engineering-verify-'));
  try {
    const baseRev = `${base || 'HEAD'}^{tree}`;
    const patchFile = path.join(scratch, 'export.patch');
    await writeFile(patchFile, patch);
    const worktreeTree = await worktreeStateTree(worktreePath, scratch, timeoutMs);
    const rawDiff = (from, to) => gitBytesOk(worktreePath, ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', from, to], 'comparing trees', { timeoutMs }).then(parseRawDiff);
    const changes = await rawDiff(baseRev, worktreeTree);
    const gitlink = changes.find((entry) => entry.oldMode === '160000' || entry.newMode === '160000');
    if (gitlink) {
      return { ok: false, reason: 'submodule_change_unsupported', detail: `${displayGitPath(gitlink.path)} is a submodule (gitlink) change, which a patch cannot apply to the checkout; move the submodule in the checkout yourself, then remove the worktree by hand` };
    }
    const patchedIndex = path.join(scratch, 'patched.index');
    await scratchGit(worktreePath, patchedIndex, ['read-tree', baseRev], 'reading the base tree', timeoutMs);
    const applied = await gitBytes(worktreePath, [...SCRATCH_INDEX_CONFIG, 'apply', '--cached', '--binary', patchFile], { env: { GIT_INDEX_FILE: patchedIndex }, timeoutMs });
    if (applied.timedOut) throw Object.assign(new Error(`applying the export to the base commit timed out after ${timeoutMs} ms`), { timedOut: true });
    if (applied.exitCode !== 0) {
      return { ok: false, reason: 'export_does_not_apply_to_base', detail: `the export does not apply to the worktree's base commit: ${trimTail(applied.stderr, 600)}` };
    }
    const patchedTree = (await scratchGit(worktreePath, patchedIndex, ['write-tree'], 'writing the patched tree', timeoutMs)).toString('utf8').trim();
    if (patchedTree !== worktreeTree) {
      const differing = await rawDiff(patchedTree, worktreeTree);
      const first = differing[0] ? displayGitPath(differing[0].path) : 'a path';
      return { ok: false, reason: 'export_does_not_match_worktree', detail: `the export does not reproduce the worktree: ${differing.length} path(s) differ, e.g. ${first}` };
    }
    return { ok: true, reason: null, changes, worktreeTree };
  } catch (err) {
    const failure = verificationFailure(err, 'verify the export against the worktree');
    return { ok: false, reason: failure.timedOut ? 'export_verification_timed_out' : 'export_verification_failed', detail: failure.message };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// Where the executable bit cannot be trusted (core.fileMode=false, Windows),
// git treats 100644 and 100755 as the same file state.
async function checkoutIgnoresExecBit(top, timeoutMs) {
  if (process.platform === 'win32') return true;
  const result = await gitBytes(top, ['config', '--bool', 'core.fileMode'], { timeoutMs });
  return result.stdout.toString('utf8').trim() === 'false';
}

const comparableMode = (mode, ignoreExec) => (ignoreExec && mode.startsWith('100') ? '100644' : mode);
const sameEntry = (a, b, ignoreExec) => (!a || !b
  ? !a && !b
  : a.oid === b.oid && comparableMode(a.mode, ignoreExec) === comparableMode(b.mode, ignoreExec));
const describeEntry = (entry) => (!entry ? 'absent' : `mode ${entry.mode} blob ${entry.oid.slice(0, 12)}`);

// The checkout's current state of `paths` (raw bytes, relative to its top),
// as git would store it: each file or symlink is staged into a scratch index
// (`git add --force`, so eol conversion and clean filters apply exactly as
// for a commit, and ignored or out-of-cone paths are read too), then listed.
// The scratch index is first seeded with the checkout's own index entries
// for those paths, read from a copy of its index (mode, blob and stage only:
// no stat data and no assume-unchanged or skip-worktree bit, so every file
// is re-hashed): under core.autocrlf or `text=auto` git keeps a file
// committed with CRLF as CRLF only because its index entry holds CR, so
// without the seed such a file would read as changed. A missing path, or a
// directory standing where a file was, is absent. The checkout's real index
// is never written. Returns a Map from the latin1 path key to { mode, oid }.
async function readCheckoutEntries(top, paths, indexFile, timeoutMs) {
  const present = [];
  for (const rel of paths) {
    const info = await lstat(Buffer.concat([Buffer.from(`${top}${path.sep}`), rel]))
      .catch((err) => (['ENOENT', 'ENOTDIR'].includes(err?.code) ? null : Promise.reject(err)));
    if (info && (info.isFile() || info.isSymbolicLink())) present.push(rel);
  }
  if (present.length === 0) return new Map();
  const wanted = new Set(present.map((rel) => rel.toString('latin1')));
  const realIndex = (await gitBytesOk(top, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], 'locating the checkout index', { timeoutMs })).toString('utf8').trim();
  const indexCopy = `${indexFile}.checkout`;
  const copied = await copyFile(realIndex, indexCopy).then(() => true, (err) => (err?.code === 'ENOENT' ? false : Promise.reject(err)));
  if (copied) {
    const listed = await scratchGit(top, indexCopy, ['ls-files', '-s', '-z'], 'reading the checkout index', timeoutMs);
    await rm(indexCopy, { force: true });
    const seed = [];
    let from = 0;
    for (let at = listed.indexOf(0); at !== -1; at = listed.indexOf(0, from)) {
      const record = listed.subarray(from, at);
      from = at + 1;
      const tab = record.indexOf(0x09);
      if (tab === -1 || record.subarray(0, tab).toString('latin1').split(' ')[2] !== '0') continue;
      if (wanted.has(record.subarray(tab + 1).toString('latin1'))) seed.push(record, Buffer.from([0]));
    }
    if (seed.length > 0) {
      await gitBytesOk(top, [...SCRATCH_INDEX_CONFIG, 'update-index', '-z', '--index-info'], 'seeding the checkout state', { env: { GIT_INDEX_FILE: indexFile }, input: Buffer.concat(seed), timeoutMs });
    }
  }
  const specFile = `${indexFile}.paths`;
  await writeFile(specFile, Buffer.concat(present.flatMap((rel) => [rel, Buffer.from([0])])));
  await scratchGit(top, indexFile, ['--literal-pathspecs', 'add', '--force', ...(await scratchAddArgs()), `--pathspec-from-file=${specFile}`, '--pathspec-file-nul'], 'reading the checkout', timeoutMs);
  const entries = parseStagedEntries(await scratchGit(top, indexFile, ['ls-files', '-s', '-z'], 'listing the checkout state', timeoutMs));
  for (const key of [...entries.keys()]) if (!wanted.has(key)) entries.delete(key);
  return entries;
}

// The clean 3-way merge of a text file (checkout version, base, agent's
// version) as a blob id, or null when it conflicts or cannot be merged
// (binary content).
async function mergeBlobs(top, scratch, ours, base, theirs, timeoutMs) {
  if (ours === base || ours === theirs) return theirs;
  if (theirs === base) return ours;
  const files = [];
  for (const [name, oid] of [['ours', ours], ['base', base], ['theirs', theirs]]) {
    const file = path.join(scratch, `${name}-${randomUUID()}`);
    await writeFile(file, await gitBytesOk(top, ['cat-file', 'blob', oid], 'reading a blob', { timeoutMs }));
    files.push(file);
  }
  const merged = await gitBytes(top, ['merge-file', '-p', ...files], { timeoutMs });
  if (merged.timedOut) throw Object.assign(new Error(`merging a file timed out after ${timeoutMs} ms`), { timedOut: true });
  if (merged.exitCode !== 0) return null;
  return (await gitBytesOk(top, ['hash-object', '-t', 'blob', '--no-filters', '--stdin'], 'hashing a merged file', { input: merged.stdout, timeoutMs })).toString('utf8').trim();
}

const serializeExpected = (pathBytes, entry) => ({
  path: displayGitPath(pathBytes),
  pathBase64: pathBytes.toString('base64'),
  mode: entry?.mode ?? null,
  oid: entry?.oid ?? null
});

// The finish safety net, part two, run BEFORE anything is applied: work out
// exactly what the checkout must hold afterwards, and refuse what cannot
// land cleanly. Each path the export changes is read from the checkout. A
// path still as in the worktree's base must end up exactly as in the
// worktree. A text file the checkout changed since must end up as the clean
// 3-way merge (`git merge-file`) of the checkout's version, the base and
// the worktree's version; a conflict refuses, and so does any other path the
// checkout changed (binary, symlink, mode, added or deleted paths). When a
// merge is involved, `git apply` is first run against a scratch index of the
// checkout's state: a hunk it would place elsewhere (an identical block at an
// offset) differs from the merge and refuses. Returns the expected state of
// every path, which the post-apply check and a later rerun compare exactly.
async function planExactApply(root, { changes }, patch, { timeoutMs = 120000 } = {}) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'loop-engineering-apply-'));
  try {
    const top = await patchCwd(root, timeoutMs);
    const ignoreExec = await checkoutIgnoresExecBit(top, timeoutMs);
    const checkoutIndex = path.join(scratch, 'checkout.index');
    const current = await readCheckoutEntries(top, changes.map((change) => change.path), checkoutIndex, timeoutMs);
    const expected = [];
    const conflicts = [];
    let merged = 0;
    const regular = (entry) => Boolean(entry?.mode?.startsWith('100'));
    const entryOf = (mode, oid) => (mode === '000000' ? null : { mode, oid });
    // Checked before any merge: when the checkout already holds the
    // worktree's version of every changed path (the export was applied by
    // hand), applying it again would fail or apply twice.
    if (changes.length > 0 && changes.every((change) => sameEntry(current.get(change.path.toString('latin1')) ?? null, entryOf(change.newMode, change.newOid), ignoreExec))) {
      return { ok: false, reason: 'checkout_already_has_change', detail: `every path the export changes already holds the worktree's version in the checkout, but no earlier code-task-finish of this task recorded applying this export, so nothing was applied` };
    }
    for (const change of changes) {
      const base = entryOf(change.oldMode, change.oldOid);
      const wanted = entryOf(change.newMode, change.newOid);
      const now = current.get(change.path.toString('latin1')) ?? null;
      if (sameEntry(now, base, ignoreExec)) {
        expected.push({ path: change.path, entry: wanted });
        continue;
      }
      if (regular(base) && regular(wanted) && regular(now)) {
        const mode = ignoreExec || now.mode === base.mode ? wanted.mode
          : base.mode === wanted.mode || now.mode === wanted.mode ? now.mode : null;
        const oid = mode ? await mergeBlobs(top, scratch, now.oid, base.oid, wanted.oid, timeoutMs) : null;
        if (oid) {
          expected.push({ path: change.path, entry: { mode, oid } });
          merged += 1;
          continue;
        }
      }
      conflicts.push(change.path);
    }
    if (conflicts.length > 0) {
      return { ok: false, reason: 'checkout_conflicts_with_export', detail: `${conflicts.length} path(s) changed in the checkout in a way that conflicts with the export, e.g. ${displayGitPath(conflicts[0])}; nothing was applied` };
    }
    if (merged > 0) {
      // Predict exactly what `git apply` will do to the checkout.
      const simulated = path.join(scratch, 'simulated.index');
      await copyFile(checkoutIndex, simulated).catch((err) => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
      const patchFile = path.join(scratch, 'export.patch');
      await writeFile(patchFile, patch);
      const applied = await gitBytes(top, [...SCRATCH_INDEX_CONFIG, 'apply', '--cached', '--binary', patchFile], { env: { GIT_INDEX_FILE: simulated }, timeoutMs });
      if (applied.timedOut) throw Object.assign(new Error(`checking the patch against the checkout timed out after ${timeoutMs} ms`), { timedOut: true });
      if (applied.exitCode !== 0) {
        return { ok: false, reason: 'checkout_conflicts_with_export', detail: `the export does not apply to the checkout: ${trimTail(applied.stderr, 400).trim()}; nothing was applied` };
      }
      const result = parseStagedEntries(await scratchGit(top, simulated, ['ls-files', '-s', '-z'], 'listing the simulated apply', timeoutMs));
      for (const item of expected) {
        const got = result.get(item.path.toString('latin1')) ?? null;
        if (!sameEntry(got, item.entry, ignoreExec)) {
          return { ok: false, reason: 'patch_would_misplace_change', detail: `git apply would not leave ${displayGitPath(item.path)} as the clean 3-way merge of the checkout's version and the agent's change (the checkout changed lines next to the agent's, or the file holds an identical block elsewhere where a hunk would land); nothing was applied` };
        }
      }
    }
    return { ok: true, reason: null, mergedPaths: merged, expected: expected.map((item) => serializeExpected(item.path, item.entry)) };
  } catch (err) {
    const failure = verificationFailure(err, 'check the export against the checkout');
    return { ok: false, reason: failure.timedOut ? 'apply_check_timed_out' : 'apply_check_failed', detail: failure.message };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// A finish record's claim that an earlier finish applied this export
// (`appliedExport`) is a plain runtime file anyone can write, so only what
// can be checked again is accepted: it must be bound to this task's run,
// worktree and base commit as the export manifest records them, and list
// exactly the paths the export changes (the export check's `changes`), each
// in a state other than its base state. Returns the expected list rebuilt
// from the checked fields, or the reason it was refused.
function checkAppliedExportRecord(record, changes, manifest, inspected) {
  const bound = { runId: inspected.runId ?? null, worktreePath: inspected.worktree?.path ?? null, baseHead: inspected.worktree?.baseHead ?? null };
  if (!bound.baseHead || (!bound.runId && !bound.worktreePath)) return { ok: false, reason: 'the task has no recorded run and base commit to check it against' };
  if (!manifest || (manifest.runId ?? null) !== bound.runId || (manifest.worktree?.path ?? null) !== bound.worktreePath || (manifest.worktree?.baseHead ?? null) !== bound.baseHead) {
    return { ok: false, reason: 'the export manifest does not belong to this task\'s run, worktree and base commit' };
  }
  if (record.runId !== bound.runId || record.worktreePath !== bound.worktreePath || record.baseHead !== bound.baseHead) {
    return { ok: false, reason: 'the record is not bound to this task\'s run, worktree and base commit' };
  }
  const byPath = new Map(changes.map((change) => [change.path.toString('latin1'), change]));
  if (!Array.isArray(record.expected) || record.expected.length !== byPath.size) {
    return { ok: false, reason: `the record lists ${Array.isArray(record.expected) ? record.expected.length : 'no'} path(s), but the export changes ${byPath.size}` };
  }
  const expected = [];
  const seen = new Set();
  for (const item of record.expected) {
    const bytes = typeof item?.pathBase64 === 'string' ? Buffer.from(item.pathBase64, 'base64') : null;
    const change = bytes ? byPath.get(bytes.toString('latin1')) : null;
    if (!change || seen.has(bytes.toString('latin1'))) return { ok: false, reason: 'the record lists a path the export does not change, or lists one twice' };
    seen.add(bytes.toString('latin1'));
    const absent = item.mode === null && item.oid === null;
    if (!absent && !(/^(100644|100755|120000)$/.test(item.mode ?? '') && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(item.oid ?? ''))) {
      return { ok: false, reason: `the record holds an invalid state for ${displayGitPath(bytes)}` };
    }
    const entry = absent ? null : { mode: item.mode, oid: item.oid };
    if (sameEntry(entry, change.oldMode === '000000' ? null : { mode: change.oldMode, oid: change.oldOid }, false)) {
      return { ok: false, reason: `the record lists ${displayGitPath(bytes)} in its base state, which the export changes` };
    }
    expected.push(serializeExpected(bytes, entry));
  }
  return { ok: true, expected };
}

// The finish safety net, part three, run after the patch was applied (and by
// a rerun, to confirm an earlier finish's apply): every path the export
// changes must be exactly in the expected state worked out before applying
// (same blob and mode, or absent), so a hunk that landed elsewhere, a
// partial apply or a second apply of the same change is caught.
async function verifyCheckoutMatches(root, expected, { timeoutMs = 120000 } = {}) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'loop-engineering-apply-'));
  try {
    const top = await patchCwd(root, timeoutMs);
    const ignoreExec = await checkoutIgnoresExecBit(top, timeoutMs);
    const paths = expected.map((item) => Buffer.from(item.pathBase64, 'base64'));
    const current = await readCheckoutEntries(top, paths, path.join(scratch, 'checkout.index'), timeoutMs);
    for (const [index, item] of expected.entries()) {
      const want = item.mode ? { mode: item.mode, oid: item.oid } : null;
      const now = current.get(paths[index].toString('latin1')) ?? null;
      if (!sameEntry(now, want, ignoreExec)) {
        return { ok: false, reason: `${item.path} in the checkout is ${describeEntry(now)}, expected ${describeEntry(want)}` };
      }
    }
    return { ok: true, reason: null, verifiedPaths: expected.length };
  } catch (err) {
    const failure = verificationFailure(err, 'verify the applied changes');
    return { ok: false, timedOut: failure.timedOut, reason: failure.message };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// The cleanup gate re-checked right before a worktree is removed: existence
// and pending work are read again, since the worktree may have changed since
// the plan was made. After code-task-finish applied the patch it no longer
// applies to the checkout, so the apply check is skipped then (`patchApplied`).
async function refreshedCleanupGate(root, queue, item, gateOptions = {}) {
  if (!item.worktree?.path) return { gate: { ok: false, reason: 'missing_worktree_path' }, item };
  let full;
  try { full = resolveWorktreePath(root, item.worktree.path); } catch { return { gate: { ok: false, reason: 'unsafe_worktree_path' }, item }; }
  const exists_ = await exists(full);
  const dirty = Boolean(item.worktree?.dirty) || (exists_ && await worktreeHasPendingWork(full, item.worktree?.baseHead));
  const refreshed = { ...item, exists: exists_, worktree: { ...item.worktree, dirty } };
  return { gate: await cleanupGate(root, queue, refreshed, gateOptions), item: refreshed };
}

// A submodule pointer change in a patch: `git apply` does not move a
// submodule in the checkout, so the change would be lost with the worktree.
// Header lines only: hunk content starts with ' ', '+' or '-', and binary
// patch data has no spaces or dots.
const GITLINK_PATCH_LINE = /^(?:(?:old|new|new file|deleted file) mode 160000|index [0-9a-f]+\.\.[0-9a-f]+ 160000)$/m;

// `unchangedSinceExport` (code-task-finish) replaces re-reading the whole
// pending patch: finish has already proved the export reproduces the
// worktree, so a cheaper check that the worktree's state is still the same
// tree is enough.
async function cleanupGate(root, queue, item, { patchApplied = false, unchangedSinceExport = null } = {}) {
  if (!['cleanup_candidate', 'review_then_cleanup'].includes(item.recommendation)) {
    return { ok: false, reason: `not_cleanup_candidate:${item.recommendation}` };
  }
  if (!item.exists) return { ok: false, reason: 'worktree_missing' };
  if (!item.pathSafe) return { ok: false, reason: 'unsafe_worktree_path' };
  if (!item.worktree?.path) return { ok: false, reason: 'missing_worktree_path' };
  if (item.worktree?.dirty) {
    if (!item.exportedPatchFile) return { ok: false, reason: 'dirty_without_exported_patch' };
    if (!patchApplied && !item.patchVerify?.ok) return { ok: false, reason: 'dirty_patch_not_verified' };
    const reviewFile = resolveReviewBundleOutputPath(root, queue, item, null);
    if (!(await exists(reviewFile))) return { ok: false, reason: 'dirty_without_review_bundle' };
    const reviewJson = `${reviewFile}.json`;
    if (!(await exists(reviewJson))) return { ok: false, reason: 'dirty_without_review_json' };
    // A dirty worktree is force-removed only when its export is known to be
    // complete and the worktree has not changed since that export.
    const manifestFile = path.resolve(root, safeRelativePath(`${item.exportedPatchFile}.json`, 'patch manifest'));
    const manifest = await exists(manifestFile) ? await readJson(manifestFile).catch(() => null) : null;
    if (manifest?.complete !== true || typeof manifest.contentSha256 !== 'string') return { ok: false, reason: 'dirty_export_incomplete_reexport_required' };
    // The exported file is the only copy left once the worktree is gone.
    const integrity = await verifyPatchExportIntegrity(root, item.exportedPatchFile);
    if (!integrity.ok) return integrity;
    const { patch } = await loadNormalizedPatch(root, item.exportedPatchFile);
    if (GITLINK_PATCH_LINE.test(patch.toString('latin1'))) return { ok: false, reason: 'submodule_change_unsupported' };
    if (unchangedSinceExport) {
      if (!(await unchangedSinceExport())) return { ok: false, reason: 'dirty_worktree_changed_since_export' };
    } else {
      const current = await worktreePendingPatch(resolveWorktreePath(root, item.worktree.path), item.worktree?.baseHead);
      if (current.contentSha256 !== manifest.contentSha256) return { ok: false, reason: 'dirty_worktree_changed_since_export' };
    }
  }
  return { ok: true, reason: null };
}

function compactCleanupItem(item) {
  return {
    taskId: item.taskId,
    runId: item.runId,
    status: item.status,
    worktree: item.worktree?.path ?? null,
    exportedPatchFile: item.exportedPatchFile,
    patchStatus: item.patchVerify?.status ?? null,
    recommendation: item.recommendation,
    commands: item.recommendedCommands
  };
}

async function listOrphanWorktrees(root, queue, config = {}, referencedRelPaths = new Set()) {
  const baseRel = safeRelativePath(config.worktree?.baseDir ?? path.join('runtime', 'loops', queue, 'worktrees'), 'worktree baseDir');
  const baseDir = path.join(root, baseRel);
  try {
    const entries = await readdir(baseDir, { withFileTypes: true });
    const orphans = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(baseDir, entry.name);
      const rel = path.relative(root, full);
      if (!referencedRelPaths.has(rel)) {
        orphans.push({
          path: rel,
          command: `git -C ${shellQuote(root)} worktree remove ${shellQuote(full)}`
        });
      }
    }
    return orphans;
  } catch {
    return [];
  }
}

function extractGitPatch(rawPatch) {
  const raw = Buffer.isBuffer(rawPatch) ? rawPatch : Buffer.from(rawPatch);
  const lineStart = (needle, from) => {
    const marker = Buffer.from(needle);
    if (from === 0 && raw.subarray(0, marker.length).equals(marker)) return 0;
    const found = raw.indexOf(Buffer.from(`\n${needle}`), Math.max(from - 1, 0));
    return found === -1 ? -1 : found + 1;
  };
  const start = lineStart('diff --git ', 0);
  if (start === -1) return Buffer.alloc(0);
  const block = lineStart('# Untracked files from worktree', start);
  let end = block === -1 ? raw.length : block;
  // Drop only the one blank separator line the export writes before the
  // untracked-files block. Anything else is patch content: a hunk may end in
  // context lines that are a single space, which trimming would destroy.
  if (block !== -1 && end - start >= 2 && raw[end - 1] === 0x0a && raw[end - 2] === 0x0a) end -= 1;
  const body = raw.subarray(start, end);
  return body.length > 0 && body[body.length - 1] !== 0x0a ? Buffer.concat([body, Buffer.from('\n')]) : body;
}

// Patch files are read and applied as raw bytes, never decoded: a decoded
// string would replace non-UTF-8 text with U+FFFD.
async function loadNormalizedPatch(root, patch) {
  const patchFile = path.resolve(root, safeRelativePath(patch, 'patch file'));
  if (!(await exists(patchFile))) {
    throw new Error(`Patch file does not exist: ${path.relative(root, patchFile)}`);
  }
  const rawPatch = await readFile(patchFile);
  const normalizedPatch = extractGitPatch(rawPatch);
  return {
    patchFile,
    rawPatch,
    patch: normalizedPatch,
    diffFiles: diffFilesFromPatch(normalizedPatch.toString('utf8'))
  };
}

// Worktree patches name paths from the repository top level. Run from a
// subdirectory, `git apply` silently skips every path outside it and still
// exits 0, and `git status -- <path>` reads paths relative to it; so patch
// commands run from the top level of the repository that contains root.
async function patchCwd(root, timeoutMs = 30000) {
  const top = await runCommand('git rev-parse --show-toplevel', { cwd: root, timeoutMs });
  return top.exitCode === 0 && top.stdout.trim() ? top.stdout.trim() : root;
}

async function runPatchApplyCheck(root, patch, timeoutMs) {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'loop-engineering-patch-'));
  const tempPatch = path.join(tempDir, 'review.patch');
  try {
    await writeFile(tempPatch, patch);
    return await runCommand(`git apply --check --binary ${shellQuote(tempPatch)}`, {
      cwd: await patchCwd(root),
      timeoutMs
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// git C-quotes paths with non-ASCII or special characters, e.g.
// "a/\351\241\271.txt"; decode the escapes (octal bytes are UTF-8).
function unquoteGitPath(quoted) {
  const bytes = [];
  const simple = { n: 10, t: 9, r: 13, b: 8, f: 12, a: 7, v: 11, '"': 34, '\\': 92 };
  for (let i = 1; i < quoted.length - 1; i++) {
    const char = quoted[i];
    if (char !== '\\') { bytes.push(...Buffer.from(char)); continue; }
    const next = quoted[i + 1];
    if (/[0-7]/.test(next)) { bytes.push(Number.parseInt(quoted.slice(i + 1, i + 4), 8)); i += 3; }
    else { bytes.push(simple[next] ?? next.charCodeAt(0)); i += 1; }
  }
  return Buffer.from(bytes).toString('utf8');
}

// The old and new path of every file diff in a patch. The `diff --git`
// header alone is ambiguous when an unquoted name contains " b/", so the
// names come from the lines git writes for exactly this purpose: `rename
// from/to` and `copy from/to`, then `--- a/<old>` and `+++ b/<new>` (read
// only before the first hunk, where a removed line could look the same).
// Only a binary or mode-only diff of an unrenamed path has none of these;
// its header then names the same path twice, so it is split in the middle.
function diffFilesFromPatch(patch) {
  const files = [];
  const token = '("(?:[^"\\\\]|\\\\.)*"|\\S+)';
  const quotedHeader = new RegExp(`^diff --git ${token} ${token}$`);
  const unquote = (value) => (value.startsWith('"') ? unquoteGitPath(value) : value);
  const strip = (value) => unquote(value).replace(/^[ab]\//, '');
  // `---`/`+++` names that contain a space end in a tab git adds for patch(1).
  const marker = (value) => (value.endsWith('\t') ? value.slice(0, -1) : value);
  const fromHeader = (rest) => {
    const quoted = quotedHeader.exec(`diff --git ${rest}`);
    if (quoted && (quoted[1].startsWith('"') || quoted[2].startsWith('"'))) return { oldPath: strip(quoted[1]), newPath: strip(quoted[2]) };
    const half = (rest.length - 1) / 2;
    if (Number.isInteger(half) && rest[half] === ' ' && rest.startsWith('a/') && rest.slice(half + 1).startsWith('b/')
      && rest.slice(2, half) === rest.slice(half + 3)) {
      return { oldPath: rest.slice(2, half), newPath: rest.slice(half + 3) };
    }
    const match = /^a\/(.+?) b\/(.+)$/.exec(rest);
    return match ? { oldPath: match[1], newPath: match[2] } : null;
  };
  let current = null;
  let inHeader = false;
  const close = () => {
    if (!current) return;
    const oldPath = current.oldPath ?? current.newPath;
    const newPath = current.newPath ?? current.oldPath;
    if (oldPath && newPath) files.push({ oldPath, newPath });
    current = null;
  };
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      close();
      const header = fromHeader(line.slice('diff --git '.length));
      current = { oldPath: header?.oldPath ?? null, newPath: header?.newPath ?? null };
      inHeader = true;
      continue;
    }
    if (!current || !inHeader) continue;
    if (line.startsWith('@@') || line.startsWith('GIT binary patch') || line.startsWith('Binary files ')) { inHeader = false; continue; }
    const named = /^(rename|copy) (from|to) (.+)$/.exec(line);
    if (named) {
      current[named[2] === 'from' ? 'oldPath' : 'newPath'] = unquote(named[3]);
      continue;
    }
    if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      const value = marker(line.slice(4));
      if (value !== '/dev/null') current[line[0] === '-' ? 'oldPath' : 'newPath'] = strip(value);
    }
  }
  close();
  return files;
}

function affectedPathsFromDiffFiles(diffFiles) {
  const paths = new Set();
  for (const file of diffFiles) {
    for (const candidate of [file.oldPath, file.newPath]) {
      if (!candidate || candidate === '/dev/null') continue;
      paths.add(candidate);
    }
  }
  return [...paths].sort();
}

async function gitStatusForPaths(root, paths, timeoutMs) {
  const args = paths.map((p) => safeRelativePath(p, 'patch path')).map(shellQuote).join(' ');
  return runCommand(`git status --short -- ${args}`, {
    cwd: await patchCwd(root),
    timeoutMs
  });
}

function resolvePatchOutputPath(root, queue, diff, output) {
  if (output) {
    return path.resolve(root, safeRelativePath(output, 'patch output'));
  }
  const fileBase = `${sanitizeFileSegment(diff.taskId ?? diff.runId ?? 'worktree')}.patch`;
  return path.join(queueSubdirFor(root, queue, 'patches'), fileBase);
}

function resolveReviewBundleOutputPath(root, queue, summary, output) {
  if (output) {
    return path.resolve(root, safeRelativePath(output, 'review output'));
  }
  const fileBase = `${sanitizeFileSegment(summary.taskId ?? summary.runId ?? 'worktree')}.md`;
  return path.join(queueSubdirFor(root, queue, 'reviews'), fileBase);
}

function resolveCloseoutOutputPath(root, queue, summary, output) {
  if (output) {
    return path.resolve(root, safeRelativePath(output, 'closeout output'));
  }
  const fileBase = `${sanitizeFileSegment(summary.taskId ?? summary.runId ?? 'worktree')}.md`;
  return path.join(queueSubdirFor(root, queue, 'closeouts'), fileBase);
}

function resolveFinishOutputPath(root, queue, summary, output) {
  if (output) {
    return path.resolve(root, safeRelativePath(output, 'finish output'));
  }
  const fileBase = `${sanitizeFileSegment(summary.taskId ?? summary.runId ?? 'worktree')}.md`;
  return path.join(queueSubdirFor(root, queue, 'finishes'), fileBase);
}

function renderCodeReviewBundleMarkdown(bundle) {
  const lines = [];
  lines.push(`# Loop Code Review: ${bundle.title ?? bundle.taskId ?? bundle.runId}`);
  lines.push('');
  lines.push(`- Queue: \`${bundle.queue}\``);
  lines.push(`- Task: \`${bundle.taskId ?? 'unknown'}\``);
  lines.push(`- Run: \`${bundle.runId ?? 'unknown'}\``);
  lines.push(`- Status: \`${bundle.status ?? 'unknown'}\``);
  lines.push(`- Generated: \`${bundle.generatedAt}\``);
  lines.push(`- Source run: \`${bundle.sourceRunFile ?? 'unknown'}\``);
  if (bundle.taskPath) lines.push(`- Task artifact: \`${bundle.taskPath}\``);
  lines.push('');

  lines.push('## Worktree');
  if (bundle.worktree) {
    lines.push(`- Branch: \`${bundle.worktree.branch ?? 'unknown'}\``);
    lines.push(`- Path: \`${bundle.worktree.path ?? 'unknown'}\``);
    lines.push(`- Dirty: \`${bundle.worktree.dirty ? 'yes' : 'no'}\``);
    if (bundle.worktree.head) lines.push(`- Head: \`${bundle.worktree.head}\``);
  } else {
    lines.push('- None recorded.');
  }
  lines.push('');

  lines.push('## Verification');
  lines.push(`- Overall: \`${bundle.verifyOk ? 'ok' : 'failed'}\``);
  if (bundle.verification?.length) {
    for (const item of bundle.verification) {
      lines.push(`- \`${item.cmd}\`: exit \`${item.exitCode}\`${item.timedOut ? ' (timed out)' : ''}`);
    }
  } else {
    lines.push('- No verification commands recorded.');
  }
  lines.push('');

  lines.push('## Patch Export');
  lines.push(`- Patch file: \`${bundle.patchExport.patchFile}\``);
  lines.push(`- Exists: \`${bundle.patchExport.exists ? 'yes' : 'no'}\``);
  if (bundle.patchVerify) {
    lines.push(`- Verify: \`${bundle.patchVerify.status}\` ok=\`${bundle.patchVerify.ok ? 'yes' : 'no'}\``);
  }
  if (bundle.applyPlan) {
    lines.push(`- Apply plan: \`${bundle.applyPlan.status}\` canApply=\`${bundle.applyPlan.canApply ? 'yes' : 'no'}\``);
    if (bundle.applyPlan.dirtyAffected) {
      lines.push('');
      lines.push('Dirty affected files:');
      lines.push('');
      lines.push('```text');
      lines.push(trimTail(bundle.applyPlan.affectedStatus?.stdout ?? '', 4000).trimEnd());
      lines.push('```');
    }
  }
  lines.push('');

  lines.push('## Diff Summary');
  if (bundle.diff?.diffStat) {
    lines.push('');
    lines.push('```text');
    lines.push(bundle.diff.diffStat.trimEnd());
    lines.push('```');
  } else {
    lines.push('- No diff stat recorded.');
  }
  if (bundle.diff?.diffNameStatus) {
    lines.push('');
    lines.push('Changed files:');
    lines.push('');
    lines.push('```text');
    lines.push(bundle.diff.diffNameStatus.trimEnd());
    lines.push('```');
  }
  if (bundle.diff?.untracked) {
    lines.push('');
    lines.push('Untracked files:');
    lines.push('');
    lines.push('```text');
    lines.push(bundle.diff.untracked.trimEnd());
    lines.push('```');
  }
  lines.push('');

  if (bundle.errors.length > 0) {
    lines.push('## Collection Errors');
    for (const error of bundle.errors) {
      lines.push(`- \`${error.step}\`: ${error.message}`);
    }
    lines.push('');
  }

  if (bundle.diff?.patch) {
    lines.push('## Patch');
    lines.push('');
    lines.push('```diff');
    lines.push(bundle.diff.patch.trimEnd());
    lines.push('```');
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function closeoutActions({ inspected, worktreeExists, patchExists, patchVerify, reviewExists, reviewJsonExists, cleanupItem }) {
  const actions = [];
  const dirty = Boolean(inspected.worktree?.dirty);
  if (dirty && !patchExists) {
    actions.push(`Export patch: loop-engineering code-worktree-export --queue ${inspected.queue} --task-id ${inspected.taskId}`);
  }
  if (patchExists && patchVerify && !patchVerify.ok) {
    actions.push('Review rejected patch before applying or cleaning up.');
  }
  if (patchExists && (!reviewExists || !reviewJsonExists)) {
    actions.push(`Generate review bundle: loop-engineering code-review-bundle --queue ${inspected.queue} --task-id ${inspected.taskId}`);
  }
  if (worktreeExists && ['cleanup_candidate', 'review_then_cleanup'].includes(cleanupItem?.recommendation)) {
    actions.push(`Clean worktree: loop-engineering code-worktree-cleanup --queue ${inspected.queue} --task-id ${inspected.taskId} --confirm-cleanup`);
  }
  if (worktreeExists && cleanupItem?.recommendation === 'export_before_cleanup') {
    actions.push('Export and review the worktree before cleanup.');
  }
  if (worktreeExists && cleanupItem?.recommendation === 'patch_rejected_review_worktree') {
    actions.push('Resolve rejected patch or inspect the worktree manually before cleanup.');
  }
  return actions;
}

function closeoutStatusFor({ errors, actions, worktreeExists, patchExists, patchVerify, reviewExists, reviewJsonExists, cleanupItem }) {
  if (errors.length > 0) return 'needs_attention';
  if (patchExists && patchVerify && !patchVerify.ok) return 'blocked_patch_rejected';
  if (patchExists && (!reviewExists || !reviewJsonExists)) return 'needs_review';
  if (cleanupItem?.recommendation === 'export_before_cleanup') return 'needs_patch_export';
  if (cleanupItem?.recommendation === 'patch_rejected_review_worktree') return 'blocked_patch_rejected';
  if (worktreeExists && ['cleanup_candidate', 'review_then_cleanup'].includes(cleanupItem?.recommendation)) return 'needs_cleanup';
  if (!worktreeExists || cleanupItem?.recommendation === 'missing_worktree') return actions.length === 0 ? 'closed' : 'closed_with_notes';
  return actions.length === 0 ? 'ready' : 'needs_attention';
}

const AUTOFLOW_STAGES = ['export', 'verify', 'plan', 'review', 'closeout'];

function normalizeAutoflowUntil(value) {
  const normalized = String(value ?? 'review').trim().toLowerCase();
  if (!AUTOFLOW_STAGES.includes(normalized)) {
    throw new Error(`Unsupported autoflow stage: ${value}. Expected one of: ${AUTOFLOW_STAGES.join(', ')}.`);
  }
  return normalized;
}

function stageAtLeast(until, stage) {
  return AUTOFLOW_STAGES.indexOf(until) >= AUTOFLOW_STAGES.indexOf(stage);
}

function stepError(step, err) {
  return {
    step,
    message: err instanceof Error ? err.message : String(err)
  };
}

function stripLargeMarkdown(value) {
  if (!value || typeof value !== 'object') return value;
  const { markdown: _markdown, ...rest } = value;
  return rest;
}

function taskAutoflowActionable(task, until) {
  if (['blocked_patch_rejected', 'closed'].includes(task.overallStatus)) return false;
  const actions = Array.isArray(task.nextActions) ? task.nextActions : [];
  if (actions.some((action) => action.includes('code-worktree-export'))) return true;
  if (actions.some((action) => action.includes('code-review-bundle'))) return true;
  if (stageAtLeast(until, 'closeout') && actions.some((action) => action.includes('code-task-closeout'))) return true;
  return false;
}

async function codeTaskLedgerItem(root, queue, summary, cleanupItem) {
  const taskInfo = summary.taskId
    ? await taskStateFor(root, queue, summary.taskId)
    : { state: null, file: null };
  const patchFile = resolvePatchOutputPath(root, queue, summary, null);
  const patchRel = path.relative(root, patchFile);
  const patchManifestFile = `${patchFile}.json`;
  const patchExists = await exists(patchFile);
  const patchManifestExists = await exists(patchManifestFile);
  const reviewFile = resolveReviewBundleOutputPath(root, queue, summary, null);
  const reviewJsonFile = `${reviewFile}.json`;
  const reviewExists = await exists(reviewFile);
  const reviewJsonExists = await exists(reviewJsonFile);
  const closeoutFile = resolveCloseoutOutputPath(root, queue, summary, null);
  const closeoutJsonFile = `${closeoutFile}.json`;
  const closeoutExists = await exists(closeoutFile);
  const closeoutJsonExists = await exists(closeoutJsonFile);
  let closeoutJson = null;
  if (closeoutJsonExists) {
    try {
      closeoutJson = await readJson(closeoutJsonFile);
    } catch {
      closeoutJson = { closeoutStatus: 'unreadable' };
    }
  }
  const finishFile = resolveFinishOutputPath(root, queue, summary, null);
  const finishJsonFile = `${finishFile}.json`;
  const finishExists = await exists(finishFile);
  const finishJsonExists = await exists(finishJsonFile);
  let finishJson = null;
  if (finishJsonExists) {
    try {
      finishJson = await readJson(finishJsonFile);
    } catch {
      finishJson = { status: 'unreadable', ok: false };
    }
  }

  const worktreeExists = cleanupItem?.exists ?? await recordedWorktreeExists(root, summary.worktree?.path);
  const patchVerifyStatus = cleanupItem?.patchVerify?.status ?? closeoutJson?.patchVerify?.status ?? null;
  const patchVerifyOk = cleanupItem?.patchVerify?.ok ?? closeoutJson?.patchVerify?.ok ?? null;
  const cleanupRecommendation = cleanupItem?.recommendation ?? (worktreeExists ? 'inspect' : 'missing_worktree');
  const closeoutStatus = closeoutJson?.closeoutStatus ?? null;
  const finishStatus = finishJson?.status ?? null;
  const finishOk = finishJson?.ok ?? null;
  const nextActions = statusNextActions({
    queue,
    summary,
    finishExists,
    finishStatus,
    finishOk,
    worktreeExists,
    patchExists,
    patchVerifyOk,
    reviewExists,
    reviewJsonExists,
    closeoutExists,
    closeoutStatus,
    cleanupRecommendation
  });
  const overallStatus = codeTaskOverallStatus({
    finishExists,
    finishStatus,
    finishOk,
    worktreeExists,
    patchExists,
    patchVerifyOk,
    reviewExists,
    reviewJsonExists,
    closeoutExists,
    closeoutStatus,
    cleanupRecommendation
  });

  return {
    taskId: summary.taskId,
    runId: summary.runId,
    title: summary.title,
    runStatus: summary.status,
    taskState: taskInfo.state,
    taskFile: taskInfo.file,
    sourceRunFile: summary.file,
    finishedAt: summary.finishedAt,
    verifyOk: summary.verifyOk,
    worktree: {
      path: summary.worktree?.path ?? null,
      branch: summary.worktree?.branch ?? null,
      dirty: Boolean(summary.worktree?.dirty),
      exists: Boolean(worktreeExists)
    },
    patch: {
      patchFile: patchRel,
      exists: patchExists,
      manifestFile: path.relative(root, patchManifestFile),
      manifestExists: patchManifestExists,
      verifyStatus: patchVerifyStatus,
      verifyOk: patchVerifyOk
    },
    review: {
      reviewFile: path.relative(root, reviewFile),
      exists: reviewExists,
      jsonFile: path.relative(root, reviewJsonFile),
      jsonExists: reviewJsonExists
    },
    closeout: {
      closeoutFile: path.relative(root, closeoutFile),
      exists: closeoutExists,
      jsonFile: path.relative(root, closeoutJsonFile),
      jsonExists: closeoutJsonExists,
      status: closeoutStatus
    },
    finish: {
      finishFile: path.relative(root, finishFile),
      exists: finishExists,
      jsonFile: path.relative(root, finishJsonFile),
      jsonExists: finishJsonExists,
      status: finishStatus,
      ok: finishOk,
      finishedAt: finishJson?.finishedAt ?? null,
      patchApplied: finishJson?.patchApply?.applied ?? null,
      worktreeCleaned: finishJson?.cleanup?.removed ?? null
    },
    cleanup: {
      recommendation: cleanupRecommendation,
      patchStatus: cleanupItem?.patchVerify?.status ?? null
    },
    overallStatus,
    nextActions
  };
}

async function taskStateFor(root, queue, taskId) {
  const found = await findTaskFile(root, queue, taskId);
  if (!found) return { state: null, file: null };
  return {
    state: found.subdir,
    file: path.relative(root, found.file)
  };
}

async function recordedWorktreeExists(root, recordedPath) {
  try {
    return await exists(resolveWorktreePath(root, recordedPath));
  } catch {
    return false;
  }
}

function codeTaskOverallStatus({ finishExists, finishStatus, finishOk, worktreeExists, patchExists, patchVerifyOk, reviewExists, reviewJsonExists, closeoutExists, closeoutStatus, cleanupRecommendation }) {
  if (finishExists && finishOk === true && finishStatus === 'finished') return 'landed';
  if (finishExists && finishOk === false) return 'blocked_finish_attention';
  if (closeoutStatus === 'closed') return 'closed';
  if (closeoutStatus === 'blocked_patch_rejected') return 'blocked_patch_rejected';
  if (patchExists && patchVerifyOk === false) return 'blocked_patch_rejected';
  if (cleanupRecommendation === 'patch_rejected_review_worktree') return 'blocked_patch_rejected';
  if (cleanupRecommendation === 'export_before_cleanup') return 'needs_patch_export';
  if (patchExists && (!reviewExists || !reviewJsonExists)) return 'needs_review';
  if (patchExists && reviewExists && reviewJsonExists && closeoutExists && worktreeExists && ['cleanup_candidate', 'review_then_cleanup'].includes(cleanupRecommendation)) return 'ready_to_finish';
  if (worktreeExists && ['cleanup_candidate', 'review_then_cleanup'].includes(cleanupRecommendation)) return 'needs_cleanup';
  if (!closeoutExists) return 'needs_closeout';
  if (!worktreeExists) return closeoutStatus ?? 'closed_with_notes';
  return closeoutStatus ?? 'ready';
}

function statusNextActions({ queue, summary, finishExists, finishStatus, finishOk, worktreeExists, patchExists, patchVerifyOk, reviewExists, reviewJsonExists, closeoutExists, closeoutStatus, cleanupRecommendation }) {
  const id = summary.taskId ? `--task-id ${summary.taskId}` : `--run-id ${summary.runId}`;
  const actions = [];
  if (finishExists && finishOk === true && finishStatus === 'finished') return actions;
  if (finishExists && finishOk === false) {
    actions.push('Inspect the finish artifact; previous finish attempt needs attention.');
    return actions;
  }
  if (cleanupRecommendation === 'export_before_cleanup') {
    actions.push(`loop-engineering code-worktree-export --queue ${queue} ${id}`);
  }
  if (patchExists && patchVerifyOk === false) {
    actions.push('Inspect the worktree or exported patch; current patch verification is rejected.');
  }
  if (patchExists && (!reviewExists || !reviewJsonExists)) {
    actions.push(`loop-engineering code-review-bundle --queue ${queue} ${id}`);
  }
  const canFinish = patchExists && reviewExists && reviewJsonExists && closeoutExists && worktreeExists && ['cleanup_candidate', 'review_then_cleanup'].includes(cleanupRecommendation);
  if (!closeoutExists) {
    actions.push(`loop-engineering code-task-closeout --queue ${queue} ${id}`);
  } else if (!canFinish && closeoutStatus !== 'closed') {
    const force = closeoutExists ? ' --force' : '';
    actions.push(`loop-engineering code-task-closeout --queue ${queue} ${id}${force}`);
  }
  if (canFinish) {
    actions.push(`loop-engineering code-task-finish --queue ${queue} ${id} --confirm-apply --confirm-cleanup`);
    return actions;
  }
  if (worktreeExists && ['cleanup_candidate', 'review_then_cleanup'].includes(cleanupRecommendation)) {
    actions.push(`loop-engineering code-worktree-cleanup --queue ${queue} --confirm-cleanup`);
  }
  return actions;
}

function renderCodeTaskCloseoutMarkdown(closeout) {
  const lines = [];
  lines.push(`# Loop Code Task Closeout: ${closeout.title ?? closeout.taskId ?? closeout.runId}`);
  lines.push('');
  lines.push(`- Queue: \`${closeout.queue}\``);
  lines.push(`- Task: \`${closeout.taskId ?? 'unknown'}\``);
  lines.push(`- Run: \`${closeout.runId ?? 'unknown'}\``);
  lines.push(`- Task status: \`${closeout.status ?? 'unknown'}\``);
  lines.push(`- Closeout status: \`${closeout.closeoutStatus}\``);
  lines.push(`- Closed at: \`${closeout.closedAt}\``);
  lines.push(`- Source run: \`${closeout.sourceRunFile ?? 'unknown'}\``);
  lines.push('');

  lines.push('## State');
  lines.push(`- Worktree: \`${closeout.worktreeState.exists ? 'exists' : 'missing'}\` ${closeout.worktreeState.path ? `\`${closeout.worktreeState.path}\`` : ''}`.trimEnd());
  lines.push(`- Recorded dirty: \`${closeout.worktreeState.dirty ? 'yes' : 'no'}\``);
  lines.push(`- Verification: \`${closeout.verifyOk ? 'ok' : 'failed'}\``);
  lines.push(`- Patch export: \`${closeout.patchExport.exists ? 'exists' : 'missing'}\` \`${closeout.patchExport.patchFile}\``);
  lines.push(`- Patch verify: \`${closeout.patchVerify?.status ?? 'not_run'}\``);
  lines.push(`- Apply plan: \`${closeout.applyPlan?.status ?? 'not_run'}\``);
  lines.push(`- Review bundle: \`${closeout.review.exists ? 'exists' : 'missing'}\` \`${closeout.review.reviewFile}\``);
  lines.push(`- Cleanup recommendation: \`${closeout.cleanup.recommendation ?? 'unknown'}\``);
  lines.push('');

  if (closeout.actions.length > 0) {
    lines.push('## Next Actions');
    for (const action of closeout.actions) lines.push(`- ${action}`);
    lines.push('');
  }

  if (closeout.worktreeState.currentDiffStat) {
    lines.push('## Current Diff Stat');
    lines.push('');
    lines.push('```text');
    lines.push(closeout.worktreeState.currentDiffStat.trimEnd());
    lines.push('```');
    lines.push('');
  }

  if (closeout.errors.length > 0) {
    lines.push('## Errors');
    for (const error of closeout.errors) lines.push(`- \`${error.step}\`: ${error.message}`);
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

function renderCodeTaskFinishMarkdown(finish) {
  const lines = [];
  lines.push(`# Loop Code Task Finish: ${finish.title ?? finish.taskId ?? finish.runId}`);
  lines.push('');
  lines.push(`- Queue: \`${finish.queue}\``);
  lines.push(`- Task: \`${finish.taskId ?? 'unknown'}\``);
  lines.push(`- Run: \`${finish.runId ?? 'unknown'}\``);
  lines.push(`- Status: \`${finish.status}\``);
  lines.push(`- Started: \`${finish.startedAt}\``);
  lines.push(`- Finished: \`${finish.finishedAt}\``);
  lines.push(`- Source run: \`${finish.sourceRunFile ?? 'unknown'}\``);
  lines.push('');

  lines.push('## Gates');
  lines.push(`- Patch export: \`${finish.gates.patchExists && finish.gates.patchManifestExists ? 'ready' : 'incomplete'}\` \`${finish.artifacts.patchFile}\``);
  lines.push(`- Review bundle: \`${finish.gates.reviewExists && finish.gates.reviewJsonExists ? 'ready' : 'incomplete'}\` \`${finish.artifacts.reviewFile}\``);
  lines.push(`- Closeout: \`${finish.gates.closeoutExists && finish.gates.closeoutJsonExists ? 'ready' : 'incomplete'}\` \`${finish.artifacts.closeoutFile}\``);
  lines.push(`- Apply plan: \`${finish.gates.applyPlan?.status ?? 'not_run'}\``);
  lines.push(`- Cleanup gate: \`${finish.gates.cleanupGate?.ok ? 'ready' : finish.gates.cleanupGate?.reason ?? 'not_run'}\``);
  lines.push('');

  lines.push('## Actions');
  lines.push(`- Patch applied: \`${finish.patchApply?.applied ? 'yes' : 'no'}\``);
  lines.push(`- Worktree cleaned: \`${finish.cleanup?.removed ? 'yes' : 'no'}\``);
  if (finish.cleanup?.worktree) lines.push(`- Worktree: \`${finish.cleanup.worktree}\``);
  if (finish.cleanup?.branch) lines.push(`- Branch retained: \`${finish.cleanup.branch}\``);
  lines.push('');

  if (finish.steps.length > 0) {
    lines.push('## Steps');
    for (const step of finish.steps) {
      const detail = step.reason ? ` (${step.reason})` : '';
      lines.push(`- \`${step.name}\`: \`${step.status}\`${detail}`);
    }
    lines.push('');
  }

  if (finish.errors.length > 0) {
    lines.push('## Errors');
    for (const error of finish.errors) lines.push(`- \`${error.step}\`: ${error.message}`);
    lines.push('');
  }

  lines.push('## Safety');
  lines.push('- Required `--confirm-apply` and `--confirm-cleanup`.');
  lines.push('- Did not stage, commit, push, merge, delete branches, or change queue state.');
  lines.push('');
  return `${lines.join('\n').trimEnd()}\n`;
}

function sanitizeFileSegment(value) {
  return String(value)
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120) || 'worktree';
}

async function findCodeWorktreeRun(root, queue, options = {}) {
  const entries = (await recentRuns(root, queue, { limit: options.limit ?? 100 }))
    .filter((entry) => entry.run?.queue === queue && entry.run?.worktree)
    .reverse();
  const found = entries.find((entry) => {
    if (options.runId && entry.run.runId === options.runId) return true;
    if (options.taskId && entry.run.taskId === options.taskId) return true;
    return !options.runId && !options.taskId;
  });
  if (!found) {
    const target = options.runId ? `run ${options.runId}` : options.taskId ? `task ${options.taskId}` : 'latest worktree run';
    throw new Error(`No code worktree artifact found for ${target}.`);
  }
  return found;
}

function resolveWorktreePath(root, recordedPath) {
  if (typeof recordedPath !== 'string' || !recordedPath.trim()) {
    throw new Error('Code worktree artifact is missing worktree.path.');
  }
  const full = path.isAbsolute(recordedPath)
    ? path.resolve(recordedPath)
    : path.resolve(root, safeRelativePath(recordedPath, 'worktree path'));
  const rel = path.relative(root, full);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new Error(`Unsafe worktree path outside root: ${recordedPath}`);
  }
  return full;
}

const DEFAULT_ORPHAN_RECOVERY_MAX_ATTEMPTS = 3;

// Orphan recovery moves tasks between directories, so it runs under the gate
// lock like every other task move: a reply or notify that looks the task up
// meanwhile (inbox, then active) could otherwise miss it in both places and
// close its gate as task_missing while the task is alive in inbox/.
async function recoverOrphanActive(root, queue, recoveryReason = 'queue_lock_reacquired_with_active_task', options = {}) {
  if ((await listJson(queueSubdirFor(root, queue, 'active'))).length === 0) return [];
  return withGateLock(root, queue, () => recoverOrphanActiveLocked(root, queue, recoveryReason, options), { timeoutMs: RUNNER_GATE_LOCK_TIMEOUT_MS });
}

async function recoverOrphanActiveLocked(root, queue, recoveryReason, options) {
  const activeDir = queueSubdirFor(root, queue, 'active');
  const inboxDir = queueSubdirFor(root, queue, 'inbox');
  const files = await listJson(activeDir);
  const recovered = [];
  // A malformed limit (NaN never compares >=) would recover forever; fall
  // back to the default rather than lift the bound.
  const configuredMax = Number(options.retry?.orphanRecoveryMaxAttempts ?? DEFAULT_ORPHAN_RECOVERY_MAX_ATTEMPTS);
  const maxAttempts = Number.isSafeInteger(configuredMax) && configuredMax >= 0 ? configuredMax : DEFAULT_ORPHAN_RECOVERY_MAX_ATTEMPTS;
  for (const file of files) {
    const activeFile = path.join(activeDir, file);
    let task;
    try {
      task = await readJson(activeFile);
    } catch (error) {
      const quarantined = await quarantineQueueFile(root, queue, activeFile, `unreadable active task: ${error instanceof Error ? error.message : String(error)}`);
      recovered.push({ taskId: null, from: path.relative(root, activeFile), quarantined, outcome: 'quarantined_unreadable' });
      continue;
    }
    // A copy that already reached a terminal or waiting state was re-created
    // by a late writer; running it again would repeat finished work.
    let settledElsewhere = null;
    for (const subdir of ['done', 'failed', 'canceled', 'waiting']) {
      if (await exists(path.join(queueSubdirFor(root, queue, subdir), file))) { settledElsewhere = subdir; break; }
    }
    if (settledElsewhere) {
      const quarantined = await quarantineQueueFile(root, queue, activeFile, `stale active copy; task already in ${settledElsewhere}/`);
      recovered.push({ taskId: task.id, from: path.relative(root, activeFile), quarantined, outcome: 'quarantined_duplicate', settledIn: settledElsewhere });
      continue;
    }
    const recoveredAt = new Date().toISOString();
    // A runner that was stopped on purpose (an unloaded job, Ctrl+C) marked
    // its task: that is not a task taking its runner down, so it does not
    // count toward the limit.
    const stoppedOnPurpose = typeof task.stoppedAt === 'string';
    // A task that keeps taking its runner down must not be replayed forever.
    if (!stoppedOnPurpose && Number(task.orphanRecoveryCount ?? 0) >= maxAttempts) {
      const failedFile = path.join(queueSubdirFor(root, queue, 'failed'), file);
      await rename(activeFile, failedFile);
      const exhausted = { ...task, status: 'orphan_recovery_exhausted', orphanRecoveryExhaustedAt: recoveredAt, recoveryReason };
      // Not a runtime cooldown: nothing retries it on its own.
      delete exhausted.runtimeBlockedRetryAt; delete exhausted.runtimeBlockedResumePending;
      await writeJson(failedFile, exhausted);
      recovered.push({ taskId: task.id, from: path.relative(root, activeFile), file: path.relative(root, failedFile), recoveredAt, outcome: 'orphan_recovery_exhausted' });
      continue;
    }
    const inboxFile = path.join(inboxDir, file);
    // Move first so a crash cannot leave duplicate active/inbox copies.
    await rename(activeFile, inboxFile);
    const { stoppedAt: _stoppedAt, ...unmarked } = task;
    await writeJson(inboxFile, {
      ...unmarked,
      status: 'queued',
      orphanRecoveredAt: recoveredAt,
      orphanRecoveryCount: Number(task.orphanRecoveryCount ?? 0) + (stoppedOnPurpose ? 0 : 1),
      requeuedAt: recoveredAt,
      requeuedFrom: 'active',
      recoveryReason
    });
    recovered.push({
      taskId: task.id,
      from: path.relative(root, activeFile),
      file: path.relative(root, inboxFile),
      recoveredAt
    });
  }
  return recovered;
}

function compactCommandResult(result) {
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

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

// Linux limits the size of a single argv/env string (commonly 128 KiB). Revision
// tasks can legitimately exceed that after many checkpoints, so keep the
// legacy inline body only for bounded tasks. The authoritative task body is
// always available through LOOP_TASK_FILE.
const MAX_INLINE_TASK_BODY_BYTES = 32 * 1024;

function buildQueueEnv(root, queue, task, taskFile, runId, extra = {}) {
  const taskBody = String(task.body ?? '');
  const inlineTaskBody = Buffer.byteLength(taskBody, 'utf8') <= MAX_INLINE_TASK_BODY_BYTES;
  return {
    ...process.env,
    LOOP_QUEUE_ID: queue,
    LOOP_TASK_ID: task.id,
    LOOP_TASK_TITLE: task.title,
    ...(inlineTaskBody ? { LOOP_TASK_BODY: taskBody } : {}),
    LOOP_TASK_BODY_MODE: inlineTaskBody ? 'inline' : 'task_file',
    LOOP_TASK_FILE: taskFile,
    LOOP_TASK_FILE_REL: path.relative(root, taskFile),
    LOOP_RUN_ID: runId,
    ...extra
  };
}

function shouldRetryDispatch(result, retry, attempt) {
  const maxAttempts = retry?.maxAttempts ?? 1;
  if (attempt >= maxAttempts) return false;
  if (!result || result.exitCode === 0) return false;
  if (result.canceled) return false;
  const classification = dispatchFailureClassification(result, retry);
  if (classification.requiresHumanAction || classification.recoverableRuntime) return false;
  const retryExitCodes = retry?.retryExitCodes;
  return !retryExitCodes || retryExitCodes.includes(result.exitCode);
}

function delay(ms, signal) {
  if (!ms || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

function taskPlanningEnv(root, taskContract, acceptancePlan, devPlan) {
  const env = {};
  if (taskContract?.file) {
    env.LOOP_TASK_CONTRACT_FILE = path.join(root, taskContract.file);
    env.LOOP_TASK_CONTRACT_FILE_REL = taskContract.file;
    const runtimeDir = taskRuntimeDirFor(root, taskContract.contract.queue, taskContract.contract.task_id);
    const runtimeDirRel = path.relative(root, runtimeDir);
    env.LOOP_TASK_RUNTIME_DIR = runtimeDir;
    env.LOOP_TASK_RUNTIME_DIR_REL = runtimeDirRel;
    env.LOOP_HUMAN_REVIEW_DECISION_FILE = path.join(runtimeDir, 'human_review_decision.json');
    env.LOOP_HUMAN_REVIEW_DECISION_FILE_REL = path.join(runtimeDirRel, 'human_review_decision.json');
    env.LOOP_HUMAN_REVISION_REQUEST_FILE = path.join(runtimeDir, 'human_revision_request.json');
    env.LOOP_HUMAN_REVISION_REQUEST_FILE_REL = path.join(runtimeDirRel, 'human_revision_request.json');
    env.LOOP_AMENDMENTS_DIR = path.join(runtimeDir, 'amendments');
    env.LOOP_AMENDMENTS_DIR_REL = path.join(runtimeDirRel, 'amendments');
    env.LOOP_LATEST_AMENDMENT_FILE = path.join(runtimeDir, 'amendments', 'latest.json');
    env.LOOP_LATEST_AMENDMENT_FILE_REL = path.join(runtimeDirRel, 'amendments', 'latest.json');
  }
  if (acceptancePlan?.file) {
    env.LOOP_ACCEPTANCE_PLAN_FILE = path.join(root, acceptancePlan.file);
    env.LOOP_ACCEPTANCE_PLAN_FILE_REL = acceptancePlan.file;
  }
  if (devPlan?.file) {
    env.LOOP_DEV_PLAN_FILE = path.join(root, devPlan.file);
    env.LOOP_DEV_PLAN_FILE_REL = devPlan.file;
  }
  if (devPlan?.checkpointsDir) {
    env.LOOP_CHECKPOINTS_DIR = path.join(root, devPlan.checkpointsDir);
    env.LOOP_CHECKPOINTS_DIR_REL = devPlan.checkpointsDir;
  }
  if (devPlan?.reviewsDir) {
    env.LOOP_REVIEWS_DIR = path.join(root, devPlan.reviewsDir);
    env.LOOP_REVIEWS_DIR_REL = devPlan.reviewsDir;
  }
  return env;
}

async function runDispatchWithRetry(root, options, queue, task, activeFile, runId, timeoutMs, runContext = {}) {
  const attempts = [];
  const retry = options.retry ?? {};
  const maxAttempts = retry.maxAttempts ?? 1;
  const retryDelayMs = retry.retryDelayMs ?? 0;
  // runContext.leaseHeld() proves the queue lease before anything that starts
  // a worker or writes task state; a paused runner whose lease expired used to
  // start its next attempt while another runner was taking the task over.
  const leaseHeld = async () => !runContext.leaseHeld || await runContext.leaseHeld();
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (!await leaseHeld()) break;
    runContext.progress?.emit('dispatch', 'running', `Running dispatcher attempt ${attempt}/${maxAttempts}`, {
      attempt,
      maxAttempts,
      dispatcher: options.dispatcher
    });
    const startedAt = new Date().toISOString();
    // Clamped as well as validated: library callers bypass loadQueueConfig.
    const heartbeatMs = Math.min(options.progressHeartbeatMs ?? 5 * 60 * 1000, MAX_TIMER_MS);
    const checkpointPollMs = Math.min(options.checkpointPollMs ?? 2000, MAX_TIMER_MS);
    let heartbeat = 0;
    let checkpointPollRunning = false;
    // Checkpoints already on disk when this attempt starts are history, not
    // progress: announcing them sent every earlier checkpoint again on each
    // run. A file is announced when it appears, or when its status changes
    // (a worker updating its own checkpoint until the batch is ready).
    const checkpointsDirForPoll = runContext.env?.LOOP_CHECKPOINTS_DIR;
    const knownCheckpoints = new Map();
    if (checkpointsDirForPoll) {
      for (const file of await listJson(checkpointsDirForPoll).catch(() => [])) {
        const info = await stat(path.join(checkpointsDirForPoll, file)).catch(() => null);
        knownCheckpoints.set(file, { mtimeMs: info?.mtimeMs ?? null, size: info?.size ?? null, status: undefined, preexisting: true });
      }
    }
    const heartbeatTimer = heartbeatMs > 0 ? setInterval(() => {
      heartbeat += 1;
      runContext.progress?.emit('dispatch', 'heartbeat', `Worker is still running (attempt ${attempt})`, {
        attempt,
        heartbeat,
        elapsedMs: Date.now() - Date.parse(startedAt)
      });
    }, heartbeatMs) : null;
    const checkpointsDir = runContext.env?.LOOP_CHECKPOINTS_DIR;
    const checkpointTimer = checkpointsDir && checkpointPollMs > 0 ? setInterval(async () => {
      if (checkpointPollRunning) return;
      checkpointPollRunning = true;
      try {
        for (const checkpointFile of await listJson(checkpointsDir)) {
          const info = await stat(path.join(checkpointsDir, checkpointFile)).catch(() => null);
          if (!info) continue;
          const known = knownCheckpoints.get(checkpointFile);
          if (known && known.mtimeMs === info.mtimeMs && known.size === info.size) continue;
          let checkpoint = null;
          try { checkpoint = await readJson(path.join(checkpointsDir, checkpointFile)); } catch { /* wait for the next valid checkpoint */ }
          if (!checkpoint) continue;
          const status = checkpoint?.status ?? null;
          knownCheckpoints.set(checkpointFile, { mtimeMs: info.mtimeMs, size: info.size, status, preexisting: known?.preexisting ?? false });
          // History touched during the attempt (the fence restores late
          // rewrites) is not progress; an unchanged status is not news.
          if (known?.preexisting || (known && known.status === status)) continue;
          runContext.progress?.emit('acceptance', 'checkpoint_update', checkpoint?.summary || `Worker wrote checkpoint ${checkpointFile}`, {
            attempt,
            checkpointFile,
            checkpointId: checkpoint?.checkpoint_id ?? null,
            checkpointStatus: checkpoint?.status ?? null,
            amendmentVersion: checkpoint?.amendment_version ?? null
          });
        }
      } finally {
        checkpointPollRunning = false;
      }
    }, checkpointPollMs) : null;
    let result;
    try {
      result = await runCommand(options.dispatcher, {
        cwd: runContext.cwd ?? root,
        env: {
          ...buildQueueEnv(root, queue, task, activeFile, runId, runContext.env ?? {}),
          ...(runContext.env?.LOOP_WORKER_OUTPUT_PREFIX ? { LOOP_WORKER_OUTPUT_PREFIX: runContext.env.LOOP_WORKER_OUTPUT_PREFIX + '.attempt' + attempt } : {}),
          LOOP_DISPATCH_RETRY_JSON: JSON.stringify(retry),
          LOOP_ATTEMPT: String(attempt),
          LOOP_MAX_ATTEMPTS: String(maxAttempts)
        },
        timeoutMs,
        signal: runContext.signal,
        cancelFile: path.join(taskRuntimeDirFor(root, queue, task.id), 'supersede_request.json')
      });
    } finally {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (checkpointTimer) clearInterval(checkpointTimer);
    }
    const failureClassification = dispatchFailureClassification(result, retry);
    attempts.push({
      attempt,
      startedAt,
      finishedAt: new Date().toISOString(),
      result,
      failureClassification
    });
    // After the lease is lost nothing else may be written for this task.
    if (runContext.signal?.aborted || !await leaseHeld()) break;
    // Observers run before any retry can change the workspace again.
    await runContext.afterAttempt?.(attempt, result);
    const dispatchStatus = failureClassification.recoverableRuntime
      ? 'interrupted'
      : result.exitCode === 0
        ? 'passed'
        : failureClassification.requiresHumanAction ? 'needs_human_action' : 'failed';
    runContext.progress?.emit('dispatch', dispatchStatus, `Dispatcher attempt ${attempt} exited ${result.exitCode}`, {
      attempt,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      failureCategory: failureClassification.category,
      matchedPattern: failureClassification.matchedPattern
    });
    if (runContext.signal?.aborted) break;
    // A handoff must be adjudicated before any retry, including nonzero exits.
    if (await exists(runContext.env?.LOOP_CONTEXT_HANDOFF_FILE ?? '') || !shouldRetryDispatch(result, retry, attempt)) break;
    // A checkpoint may precede its handoff. Reuse final judgement's effective
    // review selection so resolved historical blockers do not veto retries.
    if (!await leaseHeld() || await runContext.hasBlockingCheckpoints?.()) break;
    runContext.progress?.emit('dispatch', 'retry_wait', `Waiting ${retryDelayMs}ms before retry`, {
      attempt,
      retryDelayMs
    });
    await delay(retryDelayMs, runContext.signal);
    if (runContext.signal?.aborted) break;
  }
  return attempts;
}

function worktreeEnabled(options) {
  return Boolean(options.worktree?.enabled);
}

function sanitizeBranchSegment(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, '-')
    .replace(/\/+/g, '/')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'task';
}

async function prepareWorktree(root, queue, task, runId, config = {}) {
  const baseRel = safeRelativePath(config.baseDir ?? path.join('runtime', 'loops', queue, 'worktrees'), 'worktree baseDir');
  const baseDir = path.join(root, baseRel);
  await mkdir(baseDir, { recursive: true });
  const shortTask = sanitizeBranchSegment(task.id).replace(/\//g, '-');
  const worktreeDir = path.join(baseDir, shortTask);
  const prefix = sanitizeBranchSegment(config.branchPrefix ?? `loop/${queue}`);
  const branch = `${prefix}/${shortTask}`;
  const setupTimeoutMs = config.setupTimeoutMs ?? 120000;
  // A requeued task (runtime recovery, project continuation, operator
  // requeue) keeps its id, so its branch and worktree may already exist.
  // Continue in them instead of failing on `git worktree add -b`.
  let add;
  let reused = false;
  let branchExisted = false;
  if (await exists(worktreeDir)) {
    const current = await runCommand('git rev-parse --abbrev-ref HEAD', { cwd: worktreeDir, timeoutMs: 30000 });
    if (current.exitCode === 0 && current.stdout.trim() === branch) {
      add = current;
      reused = true;
    } else {
      add = { ...current, exitCode: current.exitCode || 1, stderr: `${current.stderr}Existing ${path.relative(root, worktreeDir)} is not a worktree of ${branch}; refusing to reuse it.` };
    }
  } else {
    await runCommand('git worktree prune', { cwd: root, timeoutMs: 30000 });
    const branchExists = (await runCommand(`git rev-parse --verify --quiet ${shellQuote(`refs/heads/${branch}`)}`, { cwd: root, timeoutMs: 30000 })).exitCode === 0;
    branchExisted = branchExists;
    // A finished task's branch holds work that already landed: a requeued
    // run of it starts from the workspace HEAD (the old branch is kept under
    // another name), or its export would carry the landed change again.
    if (branchExists) {
      const finished = await readJson(path.join(queueSubdirFor(root, queue, 'finishes'), `${sanitizeFileSegment(task.id)}.md.json`)).catch(() => null);
      if (finished?.status === 'finished') {
        const landed = `${branch}-landed-${sanitizeBranchSegment(String(finished.runId ?? Date.now()))}`;
        const moved = await runCommand(`git branch -m ${shellQuote(branch)} ${shellQuote(landed)}`, { cwd: root, timeoutMs: 30000 });
        if (moved.exitCode === 0) branchExisted = false;
      }
    }
    add = branchExisted
      ? await runCommand(`git worktree add ${shellQuote(worktreeDir)} ${shellQuote(branch)}`, { cwd: root, timeoutMs: setupTimeoutMs })
      : await runCommand(`git worktree add -b ${shellQuote(branch)} ${shellQuote(worktreeDir)} HEAD`, { cwd: root, timeoutMs: setupTimeoutMs });
  }
  const head = add.exitCode === 0
    ? await runCommand('git rev-parse HEAD', { cwd: worktreeDir, timeoutMs: 30000 })
    : null;
  const headSha = head?.exitCode === 0 ? head.stdout.trim() : null;
  // The commit the task's change is measured from. A fresh worktree starts at
  // it; a reused branch may already carry the agent's earlier commits, so its
  // base is where it forked from the workspace HEAD.
  let baseHead = headSha;
  if (headSha && (reused || branchExisted)) {
    const fork = await runCommand(`git merge-base ${shellQuote(headSha)} HEAD`, { cwd: root, timeoutMs: 30000 });
    if (fork.exitCode === 0 && fork.stdout.trim()) baseHead = fork.stdout.trim();
  }
  return {
    enabled: true,
    path: worktreeDir,
    pathRel: path.relative(root, worktreeDir),
    branch,
    setup: compactCommandResult(add),
    reused,
    head: headSha,
    baseHead,
    runId
  };
}

async function inspectWorktree(worktree) {
  if (!worktree?.path || worktree.setup?.exitCode !== 0) return null;
  const base = worktree.baseHead ?? worktree.head ?? 'HEAD';
  const status = await runCommand('git status --short', { cwd: worktree.path, timeoutMs: 30000 });
  const diffStat = await runCommand(`git diff --stat ${shellQuote(base)}`, { cwd: worktree.path, timeoutMs: 30000 });
  const diffNameStatus = await runCommand(`git diff --name-status ${shellQuote(base)}`, { cwd: worktree.path, timeoutMs: 30000 });
  const untracked = await runCommand('git ls-files --others --exclude-standard', { cwd: worktree.path, timeoutMs: 30000 });
  const committed = await worktreeHeadMoved(worktree.path, base);
  return {
    status: compactCommandResult(status),
    diffStat: trimTail(diffStat.stdout, 4000),
    diffNameStatus: trimTail(diffNameStatus.stdout, 4000),
    untracked: trimTail(untracked.stdout, 4000),
    committed,
    dirty: Boolean(status.stdout.trim()) || committed
  };
}

// True when the worktree HEAD is no longer its base commit: the agent (or an
// operator) committed there, so the worktree holds work even with a clean status.
async function worktreeHeadMoved(worktreePath, base) {
  if (!base || base === 'HEAD') return false;
  const head = await runCommand('git rev-parse HEAD', { cwd: worktreePath, timeoutMs: 30000 });
  return head.exitCode !== 0 || head.stdout.trim() !== base;
}

// Live dirtiness of an existing worktree, measured against its base commit.
// Anything that cannot be read counts as dirty so cleanup keeps the worktree.
async function worktreeHasPendingWork(worktreePath, base) {
  const status = await runCommand('git status --porcelain', { cwd: worktreePath, timeoutMs: 30000 });
  if (status.exitCode !== 0 || status.stdout.trim()) return true;
  return worktreeHeadMoved(worktreePath, base);
}

async function runVerifyCommands(commands, cwd, timeoutMs, progress = null, phase = 'verification', isolation = null) {
  const results = [];
  const list = commands ?? [];
  let sharedInputDigest = null;
  for (let index = 0; index < list.length; index++) {
    const cmd = list[index];
    progress?.emit(phase, 'running', `Running verification ${index + 1}/${list.length}`, {
      commandIndex: index + 1,
      commandCount: list.length,
      cmd
    });
    const startedAt = new Date().toISOString();
    const result = isolation ? await runIsolatedVerification({ cwd, command: cmd,
      inputs: isolation.inputs, runtimeFiles: isolation.runtimeFiles,
      evidenceDir: isolatedEvidenceDir(isolation.evidenceBase, index),
      timeoutMs, runCommand, shellQuote }) : await runCommand(cmd, { cwd, timeoutMs });
    // A verification command killed at its timeout must not pass because its
    // shell exited 0 on SIGTERM. 124 matches timeout(1).
    if (result.timedOut && result.exitCode === 0) {
      result.exitCode = 124;
      result.stderr = `${result.stderr ?? ''}\n[runner] verification command timed out; treating its exit 0 as a failure.\n`;
    }
    if (isolation && result.exitCode === 0) {
      if (sharedInputDigest !== null && sharedInputDigest !== result.isolation.inputDigest) {
        result.exitCode = 1;
        result.isolation.status = 'failed_or_unknown';
        result.isolation.reason = 'verification input digest changed between commands';
      } else {
        sharedInputDigest = result.isolation.inputDigest;
      }
    }
    results.push({
      cmd,
      startedAt,
      finishedAt: new Date().toISOString(),
      result: { ...compactCommandResult(result), ...(result.isolation ? { isolation: result.isolation } : {}) }
    });
    progress?.emit(phase, result.exitCode === 0 ? 'passed' : 'failed', `Verification ${index + 1}/${list.length} exited ${result.exitCode}`, {
      commandIndex: index + 1,
      commandCount: list.length,
      cmd,
      exitCode: result.exitCode,
      timedOut: result.timedOut
    });
    if (result.exitCode !== 0) break;
  }
  return results;
}

async function runPreflight(root, config, timeoutMs) {
  if (!config) return null;
  const cli = path.join(PACKAGE_ROOT, 'bin', 'loop-engineering.mjs');
  return runCommand(`${shellQuote(process.execPath)} ${shellQuote(cli)} run --config ${shellQuote(config)} --root ${shellQuote(root)} --json`, {
    cwd: root,
    timeoutMs
  });
}

// Content/mode identity for Git-managed source paths (never mtimes). Bounded
// observation returns unknown when it cannot complete, not a fabricated diff.
async function registeredVerificationWait(root, task, ticket) {
  if (!ticket || verificationWaitErrors(ticket).length) return null;
  try { return verifiedWait(ticket, await supervisedStatus(root, task.id)); } catch { return null; }
}

// Continuation progress requires observed content changes, exact-path changes
// against a runner baseline, newly accepted bound milestones, or a finite
// verified native local-job wait. Worker prose and mtimes are not proof.
// A run that only re-checked finished work changes nothing. After
// maxIdleContinuations such runs in a row the task stops for a human review
// instead of running (and paying for) another round of the same tests. An
// optional maxProjectContinuations (off by default) also stops a task after
// that many continuations since its last review.
async function judgeContinuationProgress(root, task, devPlan, priorFiles, retry = {}, workChanged = null, runStartedMs = 0, proofs = {}) {
  const limit = (value, fallback) => Number.isSafeInteger(value) && value >= 0 ? value : fallback;
  const maxIdle = limit(retry?.maxIdleContinuations, 3);
  const maxContinuations = limit(retry?.maxProjectContinuations, 0);
  let written = [];
  const filesChanged = new Set();
  let waitingVerification = null;
  if (priorFiles && devPlan?.checkpointsDir) {
    written = (await checkpointSummary(root, devPlan)).files.filter(file => !priorFiles.has(file));
    for (const file of written) {
      const checkpoint = await readJson(path.join(root, file)).catch(() => null);
      for (const name of await claimedChanges(proofs.workRoot ?? root, Array.isArray(checkpoint?.files_changed) ? checkpoint.files_changed : [],
        proofs.before, proofs.after, { runStartedMs: proofs.observedFromMs ?? runStartedMs, runtimeDir: path.join(root, 'runtime'), workRoot: proofs.workRoot ?? root })) filesChanged.add(name);
      if (checkpoint?.status === 'in_progress' && proofs.allowWait !== false) waitingVerification = await registeredVerificationWait(root, task, checkpoint.verification_wait);
    }
  }
  const acceptedMilestones = proofs.acceptedMilestones ?? [];
  const observedSourceChange = proofs.observeAll === true && proofs.before?.complete && proofs.after?.complete && proofs.before.digest !== proofs.after.digest;
  // A run without a checkpoint of its own is judged by the no-progress rule.
  // It made progress if the workspace measurably changed (git) or a file it
  // claims was modified during the run.
  const idle = written.length > 0 && workChanged !== true && !observedSourceChange && filesChanged.size === 0 && acceptedMilestones.length === 0 && !waitingVerification;
  const idleContinuations = idle ? Number(task.idleContinuationCount ?? 0) + 1 : written.length > 0 ? 0 : Number(task.idleContinuationCount ?? 0);
  const continuations = Number(task.continuationsSinceReview ?? 0) + 1;
  let stopReason = null;
  if (proofs.configured === true && (!proofs.before?.complete || !proofs.after?.complete) && workChanged === null && !waitingVerification && !acceptedMilestones.length) {
    stopReason = 'Content observation is incomplete; do not infer no changes. Register narrower progress.paths or resolve the observation error before continuing.';
  } else if (maxIdle > 0 && idleContinuations >= maxIdle) {
    stopReason = `The last ${idleContinuations} runs changed no files (their checkpoints only re-checked the work), but none marked the task complete: it looks finished, or stuck on something the worker cannot do.`;
  } else if (maxContinuations > 0 && continuations >= maxContinuations) {
    stopReason = `The task continued ${continuations} times since its last review without being marked complete.`;
  }
  return { checkpoints: written, filesChanged: [...filesChanged], workChanged, observedSourceChange, acceptedMilestones, waitingVerification, observationComplete: Boolean(proofs.before?.complete && proofs.after?.complete), idle, idleContinuations, continuations, stopReason };
}

export async function runQueueOnce(root, options) {
  const queue = normalizeLoopId(options.queue);
  const budgetPolicy = contextPolicy(options.retry);
  await ensureQueueDirs(root, queue);
  await reconcileProjectGates(root, { queue });
  let progressTask = null;
  let progressRunId = null;
  let stopSummaryTimer = null;
  const liveProgressNotifications = [];
  let liveProgressChain = Promise.resolve();
  // Time spent sending live progress notifications (they run in order, and
  // the run waits for them before it ends).
  const liveProgressStats = { count: 0, sent: 0, ms: 0 };
  const progress = createProgressRecorder((event) => {
    if (typeof options.onProgress === 'function') options.onProgress(event);
    if (progressTask && options.progressNotifyCommand) {
      liveProgressChain = liveProgressChain.then(async () => {
        const started = Date.now();
        const result = await notifyLiveQueueProgress(root, queue, progressTask, event, options, progressRunId).catch((err) => ({
          outcome: 'error',
          error: err instanceof Error ? err.message : String(err)
        }));
        if (result?.outcome !== 'not_a_milestone' && result?.outcome !== 'not_configured') {
          liveProgressStats.count += 1;
          if (result?.outcome === 'sent') liveProgressStats.sent += 1;
          liveProgressStats.ms += Date.now() - started;
        }
        return result;
      });
      liveProgressNotifications.push(liveProgressChain);
    }
  });
  if (!options.dispatcher || typeof options.dispatcher !== 'string') {
    throw new Error('run-queue requires --dispatcher.');
  }
  // A dispatcher script that does not exist would fail the task it takes;
  // say so before taking one (queue-init's default names a script to write).
  // The first word after node (and its flags) is the script.
  const dispatcherScript = options.dispatcher.match(/^\s*node(?:\s+(?:-[^\s]+|'-[^']*'|"-[^"]*"))*\s+(?:'([^-'][^']*)'|"([^-"][^"]*)"|([^\s'"-][^\s'"]*\.(?:mjs|cjs|js)))(?:\s|$)/);
  // A flag that takes a separate value (-e code, -r module, --import x) makes
  // the script ambiguous: leave such a dispatcher to run as written.
  const ambiguousFlags = /\s(?:-[epr]|--(?:eval|print|require|import|loader|experimental-loader|input-type))(?:\s|$)/.test(options.dispatcher);
  const scriptPath = dispatcherScript && !ambiguousFlags ? (dispatcherScript[1] ?? dispatcherScript[2] ?? dispatcherScript[3]) : null;
  // Only a plain path, checked where it runs: a path built by the shell ($VAR,
  // ~) or run inside a task worktree is left to the dispatcher itself.
  if (scriptPath && !/[$~%`]/.test(scriptPath) && !worktreeEnabled(options) && !(await exists(path.resolve(root, scriptPath)))) {
    throw new Error(`Dispatcher script ${scriptPath} does not exist: write it (it runs one task with the LOOP_TASK_FILE and related environment described in README "Queue Runner") or set "dispatcher" in the queue config. No task was taken.`);
  }
  // Library callers bypass loadQueueConfig and the CLI checks, and a lease
  // derived from a short timeoutMs used to slip under the minimum.
  const leaseMs = Math.min(Math.max(options.leaseMs ?? options.timeoutMs ?? 30 * 60 * 1000, MIN_QUEUE_LEASE_MS), MAX_TIMER_MS);
  const pause = await readQueuePause(root, queue);
  if (pause) {
    progress.emit('queue', 'paused', `Queue ${queue} is paused${pause.pausedAt ? ` since ${pause.pausedAt}` : ''}; no task was taken (queue-resume continues it)`, { queue });
    return { processed: false, queue, status: 'paused', exitCode: 0, pausedAt: pause.pausedAt ?? null, progress: progress.events };
  }
  const providerHold = await readProviderHold(root, queue);
  if (providerHold) {
    progress.emit('queue', 'provider_hold', `Queue ${queue} waits for the worker's usage limit until ${providerHold.until}; no task was taken`, { queue, until: providerHold.until });
    return { processed: false, queue, status: 'provider_hold', exitCode: 0, holdUntil: providerHold.until, progress: progress.events };
  }
  progress.emit('queue', 'locking', `Acquiring queue lock for ${queue}`, {
    queue,
    leaseMs
  });
  const lockResult = await acquireQueueLock(root, queue, leaseMs);
  if (!lockResult.acquired) {
    progress.emit('queue', 'locked', `Queue ${queue} is already locked`, {
      queue,
      expiresAt: lockResult.lock?.expiresAt ?? null
    });
    return {
      processed: false,
      queue,
      status: 'locked',
      exitCode: 2,
      lock: lockResult.lock ?? null,
      progress: progress.events
    };
  }
  // queue-pause may have landed between the check above and the lock:
  // check again now that no other runner can start, and take nothing.
  const pausedSinceCheck = await readQueuePause(root, queue);
  if (pausedSinceCheck) {
    await releaseQueueLock(root, queue, lockResult.lock);
    progress.emit('queue', 'paused', `Queue ${queue} is paused${pausedSinceCheck.pausedAt ? ` since ${pausedSinceCheck.pausedAt}` : ''}; no task was taken (queue-resume continues it)`, { queue });
    return { processed: false, queue, status: 'paused', exitCode: 0, pausedAt: pausedSinceCheck.pausedAt ?? null, progress: progress.events };
  }
  // So may a hold from the run that held the lock before.
  const heldSinceCheck = await readProviderHold(root, queue);
  if (heldSinceCheck) {
    await releaseQueueLock(root, queue, lockResult.lock);
    progress.emit('queue', 'provider_hold', `Queue ${queue} waits for the worker's usage limit until ${heldSinceCheck.until}; no task was taken`, { queue, until: heldSinceCheck.until });
    return { processed: false, queue, status: 'provider_hold', exitCode: 0, holdUntil: heldSinceCheck.until, progress: progress.events };
  }
  // Operator-configured progress paths that cannot be observed would fail
  // every task taken: take none until the configuration is fixed.
  // (With worktrees the task runs in a fresh checkout, observed at dispatch.)
  if (options.progress && !worktreeEnabled(options)) {
    const probe = await snapshotWork(root, options.progress);
    if (!probe.complete) {
      await releaseQueueLock(root, queue, lockResult.lock);
      const reason = `progress.paths cannot be observed (${probe.error}); narrow them or raise maxFiles/maxBytes in the queue config`;
      progress.emit('queue', 'progress_unobservable', `Queue ${queue}: ${reason}; no task was taken`, { queue });
      return { processed: false, queue, status: 'progress_unobservable', exitCode: 2, reason, progress: progress.events };
    }
  }

  // Renew the lease while this runner works, so preflight, retries and
  // verification that outlast leaseMs are not reclaimed and re-executed.
  // If another runner has taken the lock (our lease expired or was reclaimed),
  // stop the worker: the other runner now owns this queue and will recover
  // the task, so continuing would run the same task twice at once.
  // Only one renewal runs at a time, and the lock is released only after the
  // in-flight one has finished, so a renewal can never write the lock back
  // after it was released.
  const leaseAbort = new AbortController();
  const loseLease = () => {
    if (leaseAbort.signal.aborted) return;
    leaseAbort.abort();
    progress.emit('queue', 'lease_lost', stopSignal.aborted
      ? `Queue ${queue} runner is stopping; the task stays active for the next run to recover`
      : `Queue ${queue} lock was taken by another runner; stopping this run`, { queue });
  };
  // A stop signal (an unloaded scheduled job, Ctrl+C) ends this run like a
  // lost lease: no retry, no judgement, the task stays in active/ and the
  // next runner recovers it, instead of judging the killed worker as failed.
  const onStop = () => loseLease();
  if (stopSignal.aborted) loseLease();
  else stopSignal.addEventListener('abort', onStop, { once: true });
  let renewalInFlight = null;
  // The lease this runner can prove: the expiry it wrote last. A renewal that
  // could not run (the reclaim mutex is busy: another runner is judging this
  // lease, or a filesystem error) proves nothing, so once validUntil has
  // passed the lease counts as lost even though the lock file still names
  // this runner; another runner may be removing it right now.
  let validUntil = Date.parse(lockResult.lock.expiresAt);
  const renewLease = () => {
    const startedAt = Date.now();
    renewalInFlight = renewQueueLock(root, queue, lockResult.lock, leaseMs).then((held) => {
      if (held === false) loseLease();
      else if (held === true) validUntil = startedAt + leaseMs;
      // A renewal that could not run proves nothing: once the last proven
      // expiry has passed, stop the worker instead of waiting for a later
      // tick that might find the lock taken over.
      else if (Date.now() >= validUntil) loseLease();
      return held;
    }).catch(() => {
      if (Date.now() >= validUntil) loseLease();
      return null;
    }).finally(() => { renewalInFlight = null; });
    return renewalInFlight;
  };
  const leaseRenewal = setInterval(() => {
    if (!renewalInFlight) renewLease();
  }, leaseRenewalIntervalMs(leaseMs));
  leaseRenewal.unref();
  // Every write to the task's shared state after dispatch (secrets, source
  // impact, reviews, judgement, revision request, the final move) first
  // checks that this runner still owns the queue. assertLease is a read-only
  // check; confirmLease renews the lease under the reclaim mutex, so the
  // irreversible move that follows it happens inside a fresh lease.
  const leaseLostError = () => Object.assign(new Error(`Queue ${queue} lock was lost to another runner`), { code: 'queue_lease_lost' });
  const assertLease = async () => {
    if (!leaseAbort.signal.aborted && (Date.now() >= validUntil || !sameQueueLock(await readQueueLock(root, queue), lockResult.lock))) loseLease();
    if (leaseAbort.signal.aborted) throw leaseLostError();
  };
  const confirmLease = async () => {
    while (renewalInFlight) await renewalInFlight;
    if (!leaseAbort.signal.aborted && await renewLease() === null) await assertLease();
    if (leaseAbort.signal.aborted) throw leaseLostError();
  };

  try {
    // Holding this newly acquired lock proves no previous runner owns a valid
    // queue lease. Any task left in active/ is therefore an orphan from an
    // interrupted parent runner. Requeue it immediately so existing
    // checkpoints can be reviewed and execution can resume in this tick.
    const recoveryReason = lockResult.reclaimedLock?.reason === 'dead_owner_pid'
      ? 'dead_queue_lock_owner_pid'
      : 'queue_lock_reacquired_with_active_task';
    const orphanRecovered = await withRouteLock(root, queue, () => recoverOrphanActive(root, queue, recoveryReason, options));
    if (orphanRecovered.length > 0) {
      progress.emit('queue', 'orphan_recovered', `Recovered ${orphanRecovered.length} orphan active task(s)`, {
        queue,
        count: orphanRecovered.length,
        tasks: orphanRecovered.map((entry) => entry.taskId)
      });
    }
    // `staleActiveMs` is accepted for compatibility but no longer acts: the
    // orphan recovery above already moved every active/ task (requeued with
    // a bounded orphanRecoveryCount, or failed as orphan_recovery_exhausted),
    // so an age-based pass would never find anything. Kept in results as [].
    const staleRecovered = [];
    let inboxFile = await nextQueuedTaskFile(root, queue);
    let task = null;
    const quarantined = [];
    while (inboxFile) {
      try {
        task = await readJson(inboxFile);
        // A readable file that is not a task would throw after it is moved to
        // active/ and be recovered as an orphan again and again.
        if (!task || typeof task !== 'object' || Array.isArray(task)) throw new Error('queued task is not a JSON object');
        safeTaskId(task.id);
        break;
      } catch (error) {
        task = null;
        quarantined.push(await quarantineQueueFile(root, queue, inboxFile, `unreadable queued task: ${error instanceof Error ? error.message : String(error)}`));
        inboxFile = await nextQueuedTaskFile(root, queue);
      }
    }
    if (quarantined.length) {
      progress.emit('queue', 'quarantined', `Quarantined ${quarantined.length} unreadable queued task file(s)`, { queue, files: quarantined });
    }
    if (!inboxFile) {
      const localWait = (await orderedInboxEntries(root, queue)).some(entry => entry.task?.verificationWait);
      progress.emit('queue', localWait ? 'verification_wait' : 'empty', localWait ? `Queue ${queue} waits for registered local verification; no worker dispatched` : `Queue ${queue} has no queued tasks`, {
        queue
      });
      return {
        processed: false,
        queue,
        status: localWait ? 'verification_wait' : 'empty',
        exitCode: 0,
        staleRecovered,
        orphanRecovered,
        progress: progress.events
      };
    }

    const runId = `${isoStamp()}_${task.id}`;
    // Continuing work, not a new start: a continuation, a recovery from an
    // interruption, or a cooldown retry.
    const taskIsContinuation = ['project_continued', 'recovered'].includes(lastTaskTransition(task))
      || (lastTaskTransition(task) === 'requeued' && Boolean(task.runtimeBlockedRetriedAt) && task.runtimeBlockedRetriedAt === task.requeuedAt);
    progressTask = task;
    progressRunId = runId;
    const activeFile = path.join(queueSubdirFor(root, queue, 'active'), path.basename(inboxFile));
    const claimed = await withRouteLock(root, queue, async () => {
      if (!(await exists(inboxFile))) return false;
      await rename(inboxFile, activeFile);
      return true;
    });
    if (!claimed) return { processed: false, queue, status: 'empty', exitCode: 0, progress: progress.events };
    progress.emit('queue', 'activated', `Activated task ${task.id}: ${task.title}`, {
      queue,
      taskId: task.id,
      title: task.title,
      continuation: taskIsContinuation,
      taskPath: path.relative(root, activeFile)
    });

    // Progress summaries while the task runs (checked every minute, sent per
    // progressSummaryIntervalMs; the window survives continuation runs).
    let summaryChecking = null;
    const checkSummary = (flags = {}) => {
      if (summaryChecking) return summaryChecking;
      summaryChecking = maybeSendProgressSummary(root, queue, task, options, flags).catch(() => null).finally(() => { summaryChecking = null; });
      return summaryChecking;
    };
    const summaryIntervalMs = progressSummaryIntervalMs(options);
    const summaryTimer = summaryIntervalMs && options.progressNotifyCommand ? setInterval(() => checkSummary({ inRun: true }), Math.min(60_000, summaryIntervalMs)) : null;
    summaryTimer?.unref?.();
    // A task that starts again (not a continuation) starts a new window.
    void checkSummary({ reset: !taskIsContinuation });
    // Called after the queue lock is released: a run shorter than the check
    // timer still counts, but only for a task that goes on (a finished or
    // waiting task is reported by its terminal notification).
    stopSummaryTimer = async () => {
      if (summaryTimer) clearInterval(summaryTimer);
      // Not awaited: a slow notify command must not hold up the end of the
      // run (or the next one); the summary lock keeps sends one at a time.
      if (!summaryChecking && await findTaskFile(root, queue, task.id, ['inbox']).catch(() => null)) void checkSummary();
    };

    const startedAt = new Date().toISOString();
    const runPath = path.join(queueSubdirFor(root, queue, 'runs'), `${runId}.json`);
    const timeoutMs = options.timeoutMs ?? 30 * 60 * 1000;
    let finalStatus = 'unknown';
    let destination = queueSubdirFor(root, queue, 'failed');
    let exitCode = 1;
    let preflight = null;
    let dispatch = null;
    let dispatchAttempts = [];
    let businessReplanFailure = null;
    let worktree = null;
    let worktreeInspection = null;
    let verification = [];
    let taskContract = null;
    let acceptancePlan = null;
    let devPlan = null;
    let integrityProject = null;
    let integrityBefore = null;
    let launchCheckpointId = null;
    let queueSettingsBefore = null;
    let recoveryExhausted = false;
    let providerResetAt = null;
    let providerResetReported = false;
    let providerResetCapped = null;
    let providerResetFar = null;
    let workerUnavailable = null;
    // Where the run's time goes (milliseconds per phase, summed over repeats).
    const runStartedMs = Date.now();
    const phaseMs = {};
    const timed = async (name, work) => {
      const started = Date.now();
      try { return await work(); } finally { phaseMs[name] = (phaseMs[name] ?? 0) + (Date.now() - started); }
    };
    const runTimings = () => ({
      totalMs: Date.now() - runStartedMs,
      phases: { ...phaseMs },
      checkpoints: checkpoints?.count ?? null,
      reviewedCheckpoints: acceptanceReviews?.count ?? null,
      progressNotifications: { ...liveProgressStats }
    });
    // What the judgement needs to know about the project after the run.
    const projectRunContext = async () => {
      const after = integrityBefore ? await projectIntegritySnapshots(root, integrityProject).catch(() => null) : null;
      let reviewVerdictMissing = false;
      if (task.itemReview?.project) {
        const state = await readItemReview(root, normalizeProjectId(task.itemReview.project), task.itemReview.item).catch(() => null);
        reviewVerdictMissing = state?.state === 'pending_review' && state.submissions?.at(-1)?.reviewTask?.taskId === task.id;
      }
      const projectItemSubmission = task.projectId && task.backlogItemId && !task.itemReview
        ? (await projectItemReviews(root, task.projectId).catch(() => [])).find((entry) => entry.item === String(task.backlogItemId)) ?? null
        : null;
      // The queue's own settings (limits, retries, time per run) are the
      // operator's: a change during the run is reported like project records.
      const settingsAfter = queueSettingsBefore ? await queueSettingsDigests(root, queue) : null;
      const settingsIssues = queueSettingsBefore ? Object.keys({ ...queueSettingsBefore, ...settingsAfter }).filter((file) => queueSettingsBefore[file] !== settingsAfter[file]).map((file) => `the retry or continuation limits in ${file} were changed (if you changed them yourself, approve)`) : [];
      return { integrityIssues: [...settingsIssues, ...await projectIntegrityIssuesAll(root, integrityBefore, after, task).catch((error) => [`the project records could not be compared (${error instanceof Error ? error.message : String(error)})`])], pendingReconciliation: (integrityProject ? after?.projects?.[integrityProject]?.reconciliation?.pending : 0) ?? 0, reviewVerdictMissing, projectItemSubmission: projectItemSubmission ? { project: task.projectId, item: projectItemSubmission.item, state: projectItemSubmission.state, submittedByTaskId: projectItemSubmission.submittedByTaskId, submittedAt: projectItemSubmission.submittedAt ?? null } : null };
    };
    let checkpoints = null;
    let acceptanceReviews = null;
    let finalJudgement = null;
    let revisionRequest = null;
    let contextUsage = null;
    let priorAcceptedMilestoneIds = null;
    let priorKnownMilestoneIds = [];
    let invalidCheckpointBaseline = false;
    let priorCheckpointCount = null;
    let priorCheckpointFiles = null;
    let continuationProgress = null;
    let workBefore = null;
    let sourceBefore = null;
    let sourceSnapshotFile = null;
    let observedFromMs = null;
    let progressPauseReason = null;
    let priorPlannedCheckpointCount = null;
    let businessPolicy = null;
    let businessSelection = null;
    let businessImpact = null;
    let sourceImpactRecorded = false;
    let sourceImpactObserveError = null;
    let verificationPolicy = null;
    let contextHandoff = null;
    let handoffProgressFingerprint = null;
    const contextPrefix = path.join(taskRuntimeDirFor(root, queue, task.id), runId);

    try {
      const planningStarted = Date.now();
      taskContract = await writeTaskContract(root, queue, task, {
        riskLevel: options.riskLevel,
        riskReasons: options.riskReasons,
        requiresHumanGate: options.requiresHumanGate
      });
      progress.emit('planning', 'task_contract', `Wrote task contract (${taskContract.contract.risk_level})`, {
        taskId: task.id,
        artifact: taskContract.file,
        riskLevel: taskContract.contract.risk_level,
        requiresHumanGate: taskContract.contract.requires_human_gate
      });
      acceptancePlan = await writeAcceptancePlan(root, queue, task, taskContract, {
        acceptanceCritics: options.acceptanceCritics
      });
      progress.emit('planning', 'acceptance_plan', 'Wrote acceptance plan', {
        taskId: task.id,
        artifact: acceptancePlan.file,
        critics: acceptancePlan.plan.critic_profile?.critics?.length ?? 0,
        automationChecks: acceptancePlan.plan.automation.length,
        manualChecks: acceptancePlan.plan.manual_review.length
      });
      devPlan = await writeDevPlan(root, queue, task, taskContract, acceptancePlan);
      // The id this run is dispatched with is never handed out again, even if
      // the run ends without a judgement (see lib/checkpoint-fence.mjs).
      phaseMs.planning = Date.now() - planningStarted;
      launchCheckpointId = devPlan.plan.checkpoint_schema?.checkpoint_id ?? null;
      if (devPlan.plan.checkpoint_schema?.checkpoint_id) await reserveCheckpointId(taskRuntimeDirFor(root, queue, task.id), `${devPlan.plan.checkpoint_schema.checkpoint_id}.json`, { runId });
      integrityProject = task.itemReview?.project ?? (await gateProjectMetadata(root, task, null).catch(() => null))?.project_id ?? null;
      // A run bound to a project is checked against it; any other run
      // against every configured project (its worker can reach them all).
      integrityBefore = await projectIntegritySnapshots(root, integrityProject).catch(() => null);
      queueSettingsBefore = await queueSettingsDigests(root, queue);
      // Load the outcome policy once, before the pre-dispatch review, and act
      // on that copy: the review opens or closes the grandfathering epoch
      // from it, and the post-dispatch check below compares its digest.
      businessPolicy = await loadOutcomeConfig(root, task.id);
      const priorReviews = await timed('preDispatchReview', () => writeAcceptanceReviews(root, queue, task, taskContract, acceptancePlan, devPlan,
        { persist: false, beforeDispatch: true, outcomePolicy: businessPolicy, fence: { runStartedAt: startedAt, runId } }));
      invalidCheckpointBaseline = priorReviews.reviews.some(review => review.invalidCheckpoint === true);
      // What the worker reads first instead of the checkpoint history.
      const currentStateFile = await writeCurrentState(root, queue, task, taskContract, acceptancePlan, devPlan, priorReviews);
      if (businessPolicy?.config.mode === 'enforce') {
        // Outcome verification, input digests and source impact read the main
        // workspace; a worktree worker's edits would never be verified.
        if (worktreeEnabled(options)) {
          const error = new Error('business_outcome_unsupported: business outcome enforcement does not support worktree queues; disable the worktree or set the outcome mode to shadow');
          error.code = 'business_outcome_unsupported';
          error.reason = 'worktree_queue';
          throw error;
        }
        validateCommittedBusinessPlan(devPlan.plan);
        verificationPolicy = await loadSupervisedConfig(root, task.id);
        const effective = selectEffectiveAcceptanceReviews(devPlan.plan, priorReviews, taskContract.contract);
        const accepted = [];
        for (const r of effective.filter(r => r.status === 'accepted')) {
          accepted.push(await readJson(path.join(root, r.checkpointFile)));
        }
        businessSelection = selectOutcomeBatch(businessPolicy.config, accepted);
        businessImpact = await beginSourceImpact(root, task.id, businessSelection.batch.id, runId, businessPolicy.config.verification_scopes);
      }

      // A recovered run resumes work whose checkpoints were never judged: what
      // the interrupted run wrote is this run's progress, not its baseline.
      // Recovery is bounded by retry.runtimeRecoveryMaxAttempts.
      const resumingUnjudgedRun = lastTaskTransition(task) === 'recovered';
      priorKnownMilestoneIds = (priorReviews?.reviews ?? []).filter(r => !r.invalidCheckpoint).map(r => r.milestoneId ?? r.checkpointId).filter(Boolean);
      priorAcceptedMilestoneIds = invalidCheckpointBaseline || resumingUnjudgedRun ? null
        : acceptedMilestoneIds(devPlan.plan, priorReviews, taskContract.contract);
      priorCheckpointCount = resumingUnjudgedRun ? null : (await checkpointSummary(root, devPlan)).count;
      priorCheckpointFiles = new Map(priorReviews.reviews.map(review =>
        [review.checkpointFile ?? review.file, review.checkpointDigest]));
      priorPlannedCheckpointCount = devPlan.plan.checkpoints?.length ?? null;
      progress.emit('planning', 'dev_plan', 'Wrote development plan', {
        taskId: task.id,
        artifact: devPlan.file,
        checkpointsDir: devPlan.checkpointsDir,
        plannedCheckpoints: devPlan.plan.checkpoints.length
      });
      if (options.preflightConfig) {
        progress.emit('preflight', 'running', `Running preflight ${options.preflightConfig}`, {
          config: options.preflightConfig
        });
      }
      preflight = await runPreflight(root, options.preflightConfig, Math.min(timeoutMs, 3 * 60 * 1000));
      if (preflight) {
        progress.emit('preflight', preflight.exitCode === 0 ? 'passed' : 'failed', `Preflight exited ${preflight.exitCode}`, {
          exitCode: preflight.exitCode,
          timedOut: preflight.timedOut
        });
      } else {
        progress.emit('preflight', 'skipped', 'No preflight configured');
      }
      const supersede = await currentSupersedeRequest(root, queue, task);
      const supersedeFile = path.join(taskRuntimeDirFor(root, queue, task.id), 'supersede_request.json');
      if (supersede) {
        finalStatus = 'superseded';
        progress.emit('queue', 'superseded', 'A newer loop request replaced this task at a safe checkpoint', {
          taskId: task.id,
          artifact: path.relative(root, supersedeFile)
        });
      } else if (preflight && preflight.exitCode !== 0) {
        finalStatus = 'blocked_preflight';
        exitCode = 2;
      } else {
        const humanInputContextFile = await prepareHumanInputContext(root, queue, task.id);
        const resumeFile = contextPrefix + '.resume.json';
        await writeJson(resumeFile, { version: 1, workspaceRoot: root, taskId: task.id, generation: task.runtimeSessionGeneration ?? 0, previousRun: task.runPath ?? null, previousHandoff: task.contextHandoffFile ?? null, contract: taskContract.file, devPlan: devPlan.file, acceptancePlan: acceptancePlan.file, checkpointsDir: devPlan.checkpointsDir, currentState: currentStateFile, instruction: currentStateFile ? 'Read currentState first (current plan, open items, pending amendments, latest evidence index), then the handoff; open older checkpoints only for a specific detail. Verify pending external action outcomes before replay; preserve authority and amendments.' : 'Read only the latest relevant checkpoint and handoff. Verify pending external action outcomes before replay; preserve authority and amendments.' });
        const runContext = {
          env: {
            ...taskPlanningEnv(root, taskContract, acceptancePlan, devPlan),
            // The workspace root, in every mode (not one inherited from an
            // outer run): the handoff writer resolves paths from it, as the runner does.
            LOOP_ROOT: root,
            ...(currentStateFile ? { LOOP_CURRENT_STATE_FILE: path.join(root, currentStateFile), LOOP_CURRENT_STATE_FILE_REL: currentStateFile } : {}),
            // A project item review run proves itself with a one-time token.
            ...(task.itemReview ? { LOOP_ITEM_REVIEW_TOKEN: (await issueItemReviewToken(root, task, runId).catch(() => null)) ?? '' } : {}),
            LOOP_BUSINESS_OUTCOME_INSTRUCTIONS: businessSelection ? outcomeInstructions(businessPolicy, { ...businessSelection.batch, kind: 'business' }) : '',
            LOOP_BUSINESS_BATCH_JSON: businessSelection ? JSON.stringify(businessSelection.batch) : '',
            LOOP_SOURCE_IMPACT_JSON: businessImpact ? JSON.stringify({scopes: businessImpact.state.scopes, required: businessImpact.state.required}) : '',
            LOOP_SESSION_GENERATION: String(task.runtimeSessionGeneration ?? 0),
            LOOP_CONTEXT_POLICY: JSON.stringify(budgetPolicy),
            LOOP_TURN_TIMEOUT_MS: String(timeoutMs),
            LOOP_RESUME_FILE: resumeFile,
            LOOP_CONTEXT_HANDOFF_FILE: contextPrefix + '.handoff.json',
            LOOP_CONTEXT_USAGE_FILE: contextPrefix + '.usage.json',
            LOOP_WORKER_OUTPUT_PREFIX: contextPrefix,
            LOOP_EXECUTION_TARGET_JSON: options.executionTarget
              ? JSON.stringify(options.executionTarget)
              : '',
            LOOP_HUMAN_INPUT_CONTEXT_FILE: humanInputContextFile,
            LOOP_HUMAN_INPUT_CONTEXT_FILE_REL: path.relative(root, humanInputContextFile)
          },
          progress
        };
        // Preflight can take minutes; prove the lease before creating the
        // worktree or starting a worker.
        await assertLease();
        if (finalStatus === 'unknown' && worktreeEnabled(options)) {
          progress.emit('worktree', 'creating', 'Creating task worktree', {
            taskId: task.id
          });
          worktree = await prepareWorktree(root, queue, task, runId, options.worktree);
          if (worktree.setup.exitCode !== 0) {
            finalStatus = 'worktree_failed';
            exitCode = 1;
            progress.emit('worktree', 'failed', 'Worktree setup failed', {
              taskId: task.id,
              exitCode: worktree.setup.exitCode
            });
          } else {
            progress.emit('worktree', 'ready', `Prepared worktree ${worktree.pathRel}`, {
              taskId: task.id,
              path: worktree.pathRel,
              branch: worktree.branch
            });
            runContext.cwd = worktree.path;
            runContext.env = {
              ...runContext.env,
              LOOP_ROOT: root,
              LOOP_WORKTREE_PATH: worktree.path,
              LOOP_WORKTREE_PATH_REL: worktree.pathRel,
              LOOP_WORKTREE_BRANCH: worktree.branch
            };
          }
        }
        if (finalStatus === 'unknown' && await exists(supersedeFile)) {
          finalStatus = 'superseded';
        }
        if (finalStatus === 'unknown') {
          const workRoot = worktree?.path ?? root;
          // Operator-configured paths must be observable (a config error stops
          // before a paid run); otherwise an unobservable workspace is unknown.
          // Files modified before this point (a fresh worktree's checkout) are
          // not the worker's changes.
          observedFromMs = Date.now();
          const outputs = [task.body, ...(taskContract.contract.amendments ?? []).map(item => item.instruction)]
            .flatMap(instruction => requestedFiles(instruction).map(file => file.name));
          sourceBefore = await observeWork(workRoot, options.progress ?? null, null, outputs);
          if (options.progress && !sourceBefore.complete) {
            // A configuration fault every task would hit (limits, invalid
            // paths): pause the queue (an operator's own pause stands) so the
            // other tasks wait. A passing glitch fails only this task.
            if (/limit exceeded|invalid bounded|progress\.paths must/.test(String(sourceBefore.error))) {
              progressPauseReason = `progress.paths cannot be observed (${sourceBefore.error}); narrow them or raise maxFiles/maxBytes, then queue-resume`;
              await writeJsonExclusive(queuePauseFile(root, queue), { version: 1, pausedAt: new Date().toISOString(), reason: progressPauseReason }).catch(() => {});
            }
            throw new Error('Progress observation incomplete; register narrower operator-owned progress.paths before dispatch' + (progressPauseReason ? ' (the queue is paused)' : '') + ': ' + sourceBefore.error);
          }
          // Whole-work change is measured in git (HEAD plus changed files);
          // elsewhere the snapshot only checks the files a checkpoint claims.
          workBefore = sourceBefore.complete && sourceBefore.git ? sourceBefore.digest : null;
          sourceSnapshotFile = path.join(taskRuntimeDirFor(root, queue, task.id), runId + '.work-before.json');
          await writeJson(sourceSnapshotFile, sourceBefore);
          // LOOP_ROOT stays the workspace root (handoff paths resolve from it);
          // the observed work folder (a worktree) is LOOP_WORK_ROOT.
          runContext.env = { ...runContext.env, LOOP_WORK_ROOT: workRoot, LOOP_WORK_SNAPSHOT_FILE: sourceSnapshotFile };
          const dispatchStarted = Date.now();
          const retryReviewBefore = phaseMs.retryReview ?? 0;
          dispatchAttempts = await runDispatchWithRetry(root, options, queue, task, activeFile, runId, timeoutMs, {
            ...runContext,
            signal: leaseAbort.signal,
            leaseHeld: async () => {
              try { await assertLease(); return true; } catch (error) { if (error?.code === 'queue_lease_lost') return false; throw error; }
            },
            afterAttempt: async (attempt) => {
              if (!businessImpact) return;
              try {
                await observeSourceImpact(root, businessImpact, attempt);
              } catch (error) {
                sourceImpactObserveError ??= error;
                progress.emit('verification', 'source_impact_failed', error.message, { taskId: task.id, attempt });
              }
            },
            hasBlockingCheckpoints: async () => {
              const reviews = await timed('retryReview', () => writeAcceptanceReviews(root, queue, task, taskContract, acceptancePlan, devPlan, { fence: { runStartedAt: startedAt, runId, workRoot: worktree?.path ?? root, sourceBefore, progress: options.progress, priorFiles: priorCheckpointFiles } }));
              return selectEffectiveAcceptanceReviews(devPlan.plan, reviews, taskContract.contract)
                .some((review) => review.status === 'blocked');
            }
          });
          // The worker's own time, without the reviews between retries.
          phaseMs.dispatch = (phaseMs.dispatch ?? 0) + (Date.now() - dispatchStarted) - ((phaseMs.retryReview ?? 0) - retryReviewBefore);
          dispatch = dispatchAttempts[dispatchAttempts.length - 1]?.result ?? null;
          await assertLease();
          await destroyConsumedHumanInputSecrets(root, queue, task.id);
          let dispatchClassification = dispatchAttempts[dispatchAttempts.length - 1]?.failureClassification ?? null;
          const usageReport = await readBoundedJson(contextPrefix + '.usage.json');
          if (usageReport?.taskId === task.id && usageReport.runId === runId && usageReport.generation === (task.runtimeSessionGeneration ?? 0) && usageReport.attempt === dispatchAttempts.at(-1)?.attempt) contextUsage = usageReport.usage;
          const handoff = await readBoundedJson(contextPrefix + '.handoff.json');
          if (!dispatch?.canceled && await exists(contextPrefix + '.handoff.json')) {
            const handoffValid = validHandoff(handoff, { taskId: task.id, runId, generation: task.runtimeSessionGeneration ?? 0, attempt: dispatchAttempts.at(-1)?.attempt });
            const proof = handoffValid ? await handoffCheckpoint(handoff, { root, checkpointsDir: path.join(root, devPlan.checkpointsDir), taskId: task.id, runId }) : { valid: false };
            if (!handoffValid || !proof.valid) {
              const errors = handoffValid ? ['checkpoint is missing, outside the checkpoint directory, or not bound to this task/run']
                : handoffErrors(handoff, { taskId: task.id, runId, generation: task.runtimeSessionGeneration ?? 0, attempt: dispatchAttempts.at(-1)?.attempt });
              dispatchClassification = { category: 'handoff_invalid', recoverableRuntime: false, requiresHumanAction: false, errors,
                message: 'Handoff validation failed: ' + errors.join('; ') };
              dispatchAttempts[dispatchAttempts.length - 1].failureClassification = dispatchClassification;
              progress.emit('worker', 'handoff_invalid', dispatchClassification.message, { taskId: task.id });
              finalStatus = 'runtime_blocked';
            } else {
              contextHandoff = handoff;
              if (proof.blocked || handoff.blockers.length || handoff.pendingActions.length) finalStatus = 'needs_human_input';
              else if (dispatch?.exitCode === 0 && !dispatchClassification?.requiresHumanAction) {
                handoffProgressFingerprint = proof.progressFingerprint;
                // The fingerprint only catches exact repeats; a worker that
                // varies a log path or timestamp each turn would otherwise
                // start a new paid session every tick forever.
                const maxHandoffs = Number(options.retry?.maxContextHandoffs ?? 10);
                const projectSpec = task.projectId && !task.backlogItemId && !task.itemReview
                  ? await readJson(projectConfigPathFor(root, task.projectId)).catch(() => null) : null;
                // Only where relay can carry the project on (an in-progress
                // acceptance ledger): elsewhere no bound task could advance it either.
                // ...and only for a task from a full conversation source: one
                // from elsewhere (CLI, a source without a message id) could
                // not be given a bound item from its conversation either.
                const fullSource = Boolean(task.source?.channel && task.source?.target && task.source?.account && task.source?.message_id);
                const relayRuns = projectSpec && fullSource ? await projectRelayRuns(root, projectSpec, queue) : false;
                const unboundLimit = relayRuns ? unboundProjectHandoffLimit(task, projectSpec, queue, options.retry) : null;
                if (!handoffProgressFingerprint || (task.contextHandoffProgress ?? []).includes(handoffProgressFingerprint)
                  || unboundLimit !== null || Number(task.contextHandoffCount ?? 0) >= maxHandoffs) {
                  finalStatus = 'runtime_blocked';
                  const limitReached = Number(task.contextHandoffCount ?? 0) >= maxHandoffs;
                  dispatchClassification = { category: limitReached ? 'handoff_limit_reached' : unboundLimit !== null ? 'handoff_scope_required' : 'handoff_progress_invalid', recoverableRuntime: false, requiresHumanAction: false,
                    message: limitReached ? 'Context handoff limit reached (' + maxHandoffs + '); review progress before continuing.'
                      : unboundLimit !== null ? `Project task has handed off ${unboundLimit} times without a backlog item binding; split it into a bounded item with independent acceptance before continuing.`
                      : 'Context handoff has empty or already-used verification; no new progress was proven.' };
                } else dispatchClassification = { category: 'context_handoff', recoverableRuntime: true, requiresHumanAction: false };
                dispatchAttempts[dispatchAttempts.length - 1].failureClassification = dispatchClassification;
              }
            }
          }
          if (dispatch?.canceled) {
            finalStatus = 'superseded';
          } else if (finalStatus !== 'unknown') {
            // Invalid handoffs or unresolved authority/actions fail closed.
          } else if (dispatchClassification?.requiresHumanAction) {
            finalStatus = 'needs_human_input';
            // The worker program cannot start: every queued task would stop
            // the same way, so the queue pauses until a person fixes it.
            const unavailable = ['ENOENT', 'EACCES'].includes(claudeWorkerSummary(dispatch?.stdout)?.loopWorkerUnavailable) ? claudeWorkerSummary(dispatch?.stdout).loopWorkerUnavailable : null;
            if (unavailable) {
              workerUnavailable = unavailable;
              // Only when not already paused: an operator's pause and reason stand.
              await writeJsonExclusive(queuePauseFile(root, queue), { version: 1, pausedAt: new Date().toISOString(), reason: `Claude Code cannot start (${unavailable}); fix it, then queue-resume` }).catch(() => {});
            }
          } else if (dispatchClassification?.recoverableRuntime) {
            const recoveryCount = Number(task.runtimeRecoveryCount ?? 0);
            const recoveryMax = Number(options.retry?.runtimeRecoveryMaxAttempts ?? 2);
            finalStatus = dispatchClassification.category === 'context_handoff' || recoveryCount < recoveryMax ? 'runtime_interrupted' : 'runtime_blocked';
            recoveryExhausted = finalStatus === 'runtime_blocked';
            // A usage limit does not lift with a quick retry: wait for its
            // reset (from the worker's report, else an hour), and hold the
            // queue so other tasks do not hit it in turn.
            // Only the Claude worker's structured report counts (plain text
            // such as a test printing "usage limit reached" does not hold a
            // queue); the reset is bounded to a day.
            const workerSummary = claudeWorkerSummary(dispatch?.stdout);
            if (dispatchClassification.category === 'provider_usage_limit' && workerSummary?.loopProviderInterruption === 'usage_limit') {
              const reported = Date.parse(String(workerSummary.loopProviderResetAt ?? ''));
              const latest = Date.now() + 24 * 60 * 60 * 1000;
              providerResetReported = Number.isFinite(reported) && reported > Date.now();
              // A reset beyond a day (a weekly limit) is checked again after a
              // day; those checks do not use up the 6 waits.
              // (Within a week: a later time counts as a normal wait.)
              providerResetFar = providerResetReported && reported > latest ? new Date(reported).toISOString() : null;
              // At most 8 such checks in a row (a reset that keeps moving away,
              // such as a rolling window, then counts as a normal wait).
              providerResetCapped = providerResetFar && reported <= Date.now() + 8 * 24 * 60 * 60 * 1000 && Number(task.usageLimitCappedChecks ?? 0) < 8 ? providerResetFar : null;
              providerResetAt = new Date(Number.isFinite(reported) && reported > Date.now() ? Math.min(reported, latest) : Date.now() + 60 * 60 * 1000).toISOString();
              finalStatus = 'runtime_blocked';
              recoveryExhausted = true;
              await writeJson(providerHoldPath(root, queue), { version: 1, until: providerResetAt, reason: 'provider_usage_limit', taskId: task.id, at: new Date().toISOString() }).catch(() => {});
            }
          } else if (dispatch?.exitCode === 0 && worktreeEnabled(options)) {
            verification = await timed('verification', () => runVerifyCommands(options.worktree?.verifyCommands ?? [], worktree.path, timeoutMs, progress,
              'verification', options.worktree?.isolatedVerification ? {
                ...options.worktree.isolatedVerification,
                evidenceBase: path.join(taskRuntimeDirFor(root, queue, task.id), 'verification-evidence')
              } : null));
            const verifyOk = verification.every((entry) => entry.result.exitCode === 0);
            finalStatus = verifyOk ? 'completed' : 'verify_failed';
          } else {
            if (dispatch?.exitCode === 0) {
              finalStatus = 'completed';
            } else if (dispatchClassification?.requiresHumanAction) {
              finalStatus = 'needs_human_input';
            } else {
              finalStatus = 'failed';
            }
          }
        }
        worktreeInspection = await inspectWorktree(worktree);
        if (worktreeInspection) {
          progress.emit('worktree', worktreeInspection.dirty ? 'dirty' : 'clean', `Inspected worktree (${worktreeInspection.dirty ? 'changes present' : 'no changes'})`, {
            taskId: task.id,
            dirty: worktreeInspection.dirty
          });
        }
      }
      // Record source-impact obligations for every dispatched turn, including
      // failed, interrupted and timed-out ones, so a later revert cannot drop them.
      let sourceImpactError = null;
      await assertLease();
      if (businessImpact && dispatchAttempts.length > 0) {
        try {
          sourceImpactRecorded = true;
          // Record the final state even if a per-attempt observation failed.
          await finishSourceImpact(root, businessImpact).catch((error) => { sourceImpactObserveError ??= error; });
          if (sourceImpactObserveError) throw sourceImpactObserveError;
        } catch (error) {
          sourceImpactError = error;
          if (finalStatus !== 'completed') {
            verification.push({ result: { exitCode: 1 }, businessOutcomeError: error.message });
            progress.emit('verification', 'source_impact_failed', error.message, { taskId: task.id });
          }
        }
      }
      if (finalStatus === 'completed') {
        // The run was planned, instructed and (not) grandfathered under the
        // outcome policy loaded before dispatch. If the policy changed during
        // the turn (including none or shadow -> enforce), this run's evidence
        // was produced under different rules: fail it closed and let the next
        // run start from the new policy.
        let policyAfter;
        try {
          policyAfter = (await loadOutcomeConfig(root, task.id))?.sha256 ?? null;
        } catch (error) {
          policyAfter = `invalid (${error.message})`;
        }
        const policyBefore = businessPolicy?.sha256 ?? null;
        if (policyAfter !== policyBefore) {
          const message = `business_outcome_policy_changed: the outcome policy changed during the worker turn (before dispatch: ${policyBefore ?? 'none'}, after: ${policyAfter ?? 'none'}); the next run uses the new policy`;
          finalStatus = 'verify_failed';
          verification.push({ result: { exitCode: 1 }, businessOutcomeError: message });
          progress.emit('verification', 'business_outcome_failed', message, { taskId: task.id });
        }
      }
      if (businessSelection && finalStatus === 'completed') {
        try {
          if (sourceImpactError) throw sourceImpactError;
          await verifyOutcomeBoundary(root, taskRuntimeDirFor(root, queue, task.id), task.id, runId,
            businessSelection.batch, businessPolicy.sha256, verificationPolicy?.sha256 ?? null);
        } catch (error) {
          finalStatus = 'verify_failed';
          verification.push({ result: { exitCode: 1 }, businessOutcomeError: error.message });
          progress.emit('verification', 'business_outcome_failed', error.message, { taskId: task.id });
        }
      }
      // Judge durable post-dispatch plans, not cached launch-time objects.
      await assertLease();
      taskContract = { ...taskContract, contract: await readJson(path.join(root, taskContract.file)) };
      acceptancePlan = { ...acceptancePlan, plan: await readJson(path.join(root, acceptancePlan.file)) };
      devPlan = { ...devPlan, plan: await readJson(path.join(root, devPlan.file)) };
      checkpoints = await checkpointSummary(root, devPlan);
      await reconcileHumanInputGates(root, queue, task.id);
      progress.emit('acceptance', 'checkpoint_summary', `Collected ${checkpoints.count} checkpoint(s)`, {
        taskId: task.id,
        count: checkpoints.count,
        files: checkpoints.files
      });
      if (finalStatus === 'superseded') {
        const requestFile = path.join(taskRuntimeDirFor(root, queue, task.id), 'supersede_request.json');
        const request = await readJson(requestFile).catch(() => ({}));
        acceptanceReviews = { count: 0, accepted: 0, revise: 0, blocked: 0, reviews: [] };
        const judgementFile = path.join(taskRuntimeDirFor(root, queue, task.id), 'final_judgement.json');
        const judgement = {
          version: 1,
          task_id: task.id,
          outcome: 'superseded',
          requires_human_gate: false,
          // An operator cancel stops the task without a replacement.
          reasons: [String(request.reason ?? '').startsWith('dropped_by_change_') ? `Change ${String(request.reason).slice('dropped_by_change_'.length)} dropped this task's item; the client no longer wants it.`
            : request.kind === 'operator_stop' ? `An operator stopped this task${request.reason ? ` (${request.reason})` : ''}.`
            : request.reason === 'replaced_by_project_item' ? 'A project backlog item took over this task\'s work.' : 'A newer loop request replaced this active task.'],
          next_actions: String(request.reason ?? '').startsWith('dropped_by_change_')
            ? ['Nothing to continue: the item was dropped by the change request.']
            : request.kind === 'operator_stop'
            ? ['Nothing to continue: requeue the task to run it again.']
            : [`Continue with replacement task ${request.replacementTaskId ?? 'recorded in supersede_request.json'}.`],
          supersede_request: path.relative(root, requestFile),
          replacement_task_id: request.replacementTaskId ?? null
        };
        // What the stopped worker changed in project records still gets
        // reported (the replacement would take it as its baseline).
        const { integrityIssues } = await projectRunContext().catch(() => ({ integrityIssues: [] }));
        if (integrityIssues.length) {
          judgement.integrity_issues = integrityIssues;
          judgement.reasons.push(...integrityIssues.map((issue) => `During this run ${issue}, outside the review and decision path.`));
          judgement.next_actions.unshift('Check these project record changes; undo any that were not legitimate.');
        }
        await writeJson(judgementFile, judgement);
        finalJudgement = { judgement, file: path.relative(root, judgementFile) };
      } else {
        acceptanceReviews = await timed('acceptanceReview', () => writeAcceptanceReviews(root, queue, task, taskContract, acceptancePlan, devPlan, { fence: { runStartedAt: startedAt, runId, workRoot: worktree?.path ?? root, sourceBefore, progress: options.progress, priorFiles: priorCheckpointFiles } }));
      }
      progress.emit('acceptance', 'reviewed', `Acceptance reviewed ${acceptanceReviews.count} checkpoint(s)`, {
        taskId: task.id,
        count: acceptanceReviews.count,
        accepted: acceptanceReviews.accepted,
        revise: acceptanceReviews.revise,
        blocked: acceptanceReviews.blocked
      });
      await assertLease();
      const judgementStarted = Date.now();
      if (!finalJudgement) finalJudgement = await writeFinalJudgement(root, queue, task, taskContract, acceptancePlan, devPlan, checkpoints, acceptanceReviews, {
          fence: true,
          runId,
          assignedCheckpointId: launchCheckpointId,
          itemReview: Boolean(task.itemReview),
          ...(await projectRunContext()),
        dispatchStatus: finalStatus,
        priorAcceptedMilestoneIds,
        invalidCheckpointBaseline,
        priorCheckpointCount,
        priorPlannedCheckpointCount,
        dispatchFailureClassification: dispatchAttempts[dispatchAttempts.length - 1]?.failureClassification ?? businessReplanFailure,
        verificationFailed: verification.some((entry) => entry.result.exitCode !== 0)
      });
      phaseMs.finalJudgement = (phaseMs.finalJudgement ?? 0) + (Date.now() - judgementStarted);
      progress.emit('final-judge', finalJudgement.judgement.outcome, `Final judgement: ${finalJudgement.judgement.outcome}`, {
        taskId: task.id,
        artifact: finalJudgement.file,
        requiresHumanGate: finalJudgement.judgement.requires_human_gate
      });
      await assertLease();
      revisionRequest = finalStatus === 'superseded' ? null : await writeRevisionRequest(root, queue, task, taskContract, acceptancePlan, devPlan, finalJudgement, acceptanceReviews);
      if (revisionRequest) {
        progress.emit('revision', 'requested', `Revision request created with ${revisionRequest.request.revision_goals.length} goal(s)`, {
          taskId: task.id,
          artifact: revisionRequest.file,
          goals: revisionRequest.request.revision_goals.length,
          nextCheckpoint: revisionRequest.request.next_checkpoint?.suggested_id ?? null
        });
      }
      if (finalStatus !== 'superseded') finalStatus = queueStatusFromFinalJudgement(finalStatus, finalJudgement);
      if (finalStatus === 'project_in_progress') {
        const sourceAfter = sourceBefore ? await observeWork(worktree?.path ?? root, options.progress ?? null, sourceBefore) : null;
        const workAfter = sourceAfter?.complete && sourceAfter.git ? sourceAfter.digest : null;
        continuationProgress = await judgeContinuationProgress(root, task, devPlan, priorCheckpointFiles, options.retry,
          workBefore === null || workAfter === null ? null : workAfter !== workBefore, Date.parse(startedAt), {
            workRoot: worktree?.path ?? root, before: sourceBefore, after: sourceAfter, observedFromMs, observeAll: Boolean(options.progress), configured: Boolean(options.progress), allowWait: finalJudgement.judgement.coverage?.deferred_gates === 0,
            acceptedMilestones: finalJudgement.judgement.coverage?.deferred_gates === 0 && Array.isArray(priorAcceptedMilestoneIds) ? acceptedMilestoneIds(devPlan.plan, acceptanceReviews, taskContract.contract).filter(id => !priorAcceptedMilestoneIds.includes(id) && priorKnownMilestoneIds.includes(id)) : []
          });
        // An unfinished batch continues a bounded number of times
        // (retry.maxBatchContinuations, 12 by default) before a person looks.
        if (finalJudgement.judgement.batch_in_progress && !continuationProgress.stopReason) {
          const maxBatch = Number.isSafeInteger(options.retry?.maxBatchContinuations) && options.retry.maxBatchContinuations >= 0 ? options.retry.maxBatchContinuations : 12;
          const batchRuns = Number(task.batchContinuationCount ?? 0) + 1;
          continuationProgress.batchContinuations = batchRuns;
          if (maxBatch > 0 && batchRuns > maxBatch) continuationProgress.stopReason = `The batch stayed in_progress for ${batchRuns} runs without being marked ready_for_acceptance.`;
        }
        if (continuationProgress.stopReason) {
          const judgement = finalJudgement.judgement;
          // Waiting on an authorization needed now is not finished work: an
          // approval must not settle it. Stop as blocked so the gate pass asks
          // for the authorization instead of the task idling on.
          const waitingOnAuthorization = Number(judgement.coverage?.deferred_gates ?? 0) > 0;
          finalStatus = waitingOnAuthorization ? 'needs_human_input' : 'ready_for_human_review';
          judgement.outcome = waitingOnAuthorization ? 'blocked' : 'ready_for_human_review';
          judgement.stopped_continuation = continuationProgress;
          judgement.reasons = [...(judgement.reasons ?? []), continuationProgress.stopReason];
          judgement.next_actions = [waitingOnAuthorization
            ? 'Grant or refuse the authorization the latest checkpoint is waiting for; the task resumes once it is answered.'
            : 'Review the latest checkpoint: approve the task if it is done, or requeue it with the work that remains.', ...(judgement.next_actions ?? [])];
          await assertLease();
          await writeJson(path.join(root, finalJudgement.file), judgement);
          progress.emit('final-judge', 'continuation_stopped', continuationProgress.stopReason, { taskId: task.id, artifact: finalJudgement.file });
        }
      }
    } catch (err) {
      exitCode = 1;
      // A runner failure after dispatch must not lose the worker's source edits.
      // After a lost lease the task belongs to another runner: write nothing.
      if (err?.code === 'queue_lease_lost') {
        // Handled below.
      } else if (businessImpact && !sourceImpactRecorded) {
        sourceImpactRecorded = true;
        await finishSourceImpact(root, businessImpact).catch((error) => {
          progress.emit('verification', 'source_impact_failed', error.message, { taskId: task.id });
        });
      }
      if (err?.code === 'business_replan_required' || err?.code === 'business_outcome_unsupported' || err?.code === 'source_impact_record_missing') {
        // No child was dispatched: do not invent a failed attempt or consume a retry.
        finalStatus = 'needs_human_input';
        businessReplanFailure = { category: err.code, reason: err.reason, message: err.message, requiresHumanAction: true, recoverableRuntime: false };
        progress.emit('planning', 'waiting_operator_selection', err.message, { taskId: task.id, projectCompleted: false });
      } else {
        finalStatus = 'runtime_error';
        progress.emit('runtime', 'failed', err instanceof Error ? err.message : String(err), { taskId: task.id });
        dispatch = { exitCode: 1, timedOut: false, stdout: '', stderr: err instanceof Error ? err.stack || err.message : String(err) };
      }
    }

    // Another runner owns the queue now and has recovered (or will recover)
    // this task. Do not write reviews or judgements, and do not move its
    // files: record only this run and stop.
    const leaseLostResult = async () => {
      const run = {
        version: 2, runId, queue, taskId: task.id, title: task.title, startedAt,
        finishedAt: new Date().toISOString(), status: stopSignal.aborted ? 'stopped' : 'lease_lost', leaseLost: true,
        dispatchAttempts: dispatchAttempts.map((attempt) => ({ attempt: attempt.attempt, startedAt: attempt.startedAt, finishedAt: attempt.finishedAt, result: compactCommandResult(attempt.result), failureClassification: attempt.failureClassification ?? null }))
      };
      await writeJson(runPath, run);
      if (stopSignal.aborted) {
        // This runner still owns the task: mark it, so recovering it does not
        // count as a crash (see recoverOrphanActive).
        const current = await readJson(activeFile).catch(() => null);
        if (current?.id === task.id) await writeJson(activeFile, { ...current, stoppedAt: run.finishedAt });
        progress.emit('queue', 'stopped', `Stopped task ${task.id}: the runner is stopping; the next run recovers it`, { queue, taskId: task.id });
        return { processed: true, queue, status: 'stopped', exitCode: 1, run, runPath: path.relative(root, runPath), progress: progress.events };
      }
      progress.emit('queue', 'lease_lost', `Stopped task ${task.id}: queue lock lost to another runner`, { queue, taskId: task.id });
      return { processed: true, queue, status: 'lease_lost', exitCode: 1, run, runPath: path.relative(root, runPath), progress: progress.events };
    };
    if (leaseAbort.signal.aborted) return await leaseLostResult();
    // Evidence written after dispatch must not escape runQueueOnce: that would
    // strand the task in active/, write no run record, and let orphan recovery
    // dispatch the worker again. Fail the task with its run recorded instead.
    let evidenceError = null;
    try {
      await assertLease();
      if (!checkpoints) checkpoints = await checkpointSummary(root, devPlan);
      if (!acceptanceReviews) acceptanceReviews = await timed('acceptanceReview', () => writeAcceptanceReviews(root, queue, task, taskContract, acceptancePlan, devPlan, { fence: { runStartedAt: startedAt, runId, workRoot: worktree?.path ?? root, sourceBefore, progress: options.progress, priorFiles: priorCheckpointFiles } }));
      if (!finalJudgement) {
        finalJudgement = await writeFinalJudgement(root, queue, task, taskContract, acceptancePlan, devPlan, checkpoints, acceptanceReviews, {
          fence: true,
          runId,
          assignedCheckpointId: launchCheckpointId,
          itemReview: Boolean(task.itemReview),
          ...(await projectRunContext()),
          dispatchStatus: finalStatus,
          priorAcceptedMilestoneIds,
          invalidCheckpointBaseline,
          priorCheckpointCount,
          priorPlannedCheckpointCount,
          dispatchFailureClassification: dispatchAttempts[dispatchAttempts.length - 1]?.failureClassification ?? businessReplanFailure,
          verificationFailed: verification.some((entry) => entry.result.exitCode !== 0)
        });
        finalStatus = queueStatusFromFinalJudgement(finalStatus, finalJudgement);
      }
      // Blockers and uncertain external actions reported only in a handoff
      // must reach the person who has to resolve them.
      if (finalJudgement?.judgement && contextHandoff && (contextHandoff.blockers?.length || contextHandoff.pendingActions?.length)) {
        const judgement = finalJudgement.judgement;
        judgement.handoff_blockers = contextHandoff.blockers;
        judgement.handoff_pending_actions = contextHandoff.pendingActions;
        judgement.reasons = [...(judgement.reasons ?? []),
          ...contextHandoff.blockers.map((item) => `Context handoff blocker: ${item}`),
          ...contextHandoff.pendingActions.map((item) => `External action with unknown outcome: ${item}`)];
        judgement.next_actions = [
          ...(contextHandoff.pendingActions.length ? [`Verify the outcome of ${contextHandoff.pendingActions.join('; ')} before any retry; never replay it blindly.`] : []),
          ...(contextHandoff.blockers.length ? [`Resolve: ${contextHandoff.blockers.join('; ')}.`] : []),
          ...(judgement.next_actions ?? [])];
        await writeJson(path.join(root, finalJudgement.file), judgement);
      }
      if (!revisionRequest) {
        await assertLease();
        revisionRequest = await writeRevisionRequest(root, queue, task, taskContract, acceptancePlan, devPlan, finalJudgement, acceptanceReviews);
      }
    } catch (error) {
      if (error?.code === 'queue_lease_lost') return await leaseLostResult();
      evidenceError = error instanceof Error ? error.message : String(error);
      finalStatus = 'runtime_error';
      progress.emit('runtime', 'failed', `Post-dispatch evidence failed: ${evidenceError}`, { taskId: task.id });
    }

    destination = ['project_in_progress', 'runtime_interrupted'].includes(finalStatus)
      ? queueSubdirFor(root, queue, 'inbox')
      : finalStatus === 'completed'
      ? queueSubdirFor(root, queue, 'done')
      : finalStatus === 'superseded' ? queueSubdirFor(root, queue, 'canceled')
      : queueSubdirFor(root, queue, 'failed');
    exitCode = ['completed', 'superseded', 'project_in_progress', 'runtime_interrupted'].includes(finalStatus) ? 0 : 1;

    const finishedAt = new Date().toISOString();
    const completedTask = {
      ...task,
      status: ['project_in_progress', 'runtime_interrupted'].includes(finalStatus) ? 'queued' : finalStatus,
      startedAt,
      finishedAt,
      attempts: (task.attempts ?? 0) + Math.max(dispatchAttempts.length, dispatch ? 1 : 0),
      runPath: path.relative(root, runPath)
    };
    const delivered = acceptanceReviews?.reviews?.flatMap(review => review.deliveries ?? []) ?? [];
    if (delivered.length) completedTask.deliveredFileKeys = [...new Set([...(task.deliveredFileKeys ?? []), ...delivered])];
    // The submission closeout is used up once its run really ends: not when
    // the run was only interrupted or held by a usage limit (the runner tries
    // the same closeout again).
    if (task.itemSubmissionRecovery && !task.itemSubmissionRecovery.closedAt && !['runtime_interrupted', 'runtime_blocked'].includes(finalStatus)) {
      completedTask.itemSubmissionRecovery = { ...task.itemSubmissionRecovery, closedAt: finishedAt, closedByRun: path.relative(root, runPath) };
    }
    // A continuation goes behind tasks already waiting instead of running
    // again ahead of them on every tick (see nextQueuedTaskFile).
    if (['project_in_progress', 'runtime_interrupted'].includes(finalStatus)) completedTask.queueOrderAt = finishedAt;
    if (continuationProgress?.stopReason && finalStatus === 'needs_human_input') completedTask.waitingOnAuthorization = true;
    else delete completedTask.waitingOnAuthorization;
    // The before-snapshot served this run's preflight and judgement only.
    if (sourceSnapshotFile) await rm(sourceSnapshotFile, { force: true }).catch(() => {});
    if (continuationProgress?.waitingVerification && !continuationProgress.stopReason) completedTask.verificationWait = continuationProgress.waitingVerification;
    else delete completedTask.verificationWait;
    if (continuationProgress && !continuationProgress.stopReason) {
      completedTask.idleContinuationCount = continuationProgress.idleContinuations;
      completedTask.continuationsSinceReview = continuationProgress.continuations;
    } else if (finalStatus !== 'runtime_interrupted' && !(finalStatus === 'runtime_blocked' && recoveryExhausted)) {
      // Any other outcome (a stop, a question, a revision, completion) ends the
      // run of continuations: whatever resumes the task starts counting afresh.
      // A runtime interruption, or a block the scheduler retries after a
      // cooldown, resumes the same continuation and keeps them (otherwise a
      // worker that stalls and crashes in turn would never stop for a person).
      completedTask.idleContinuationCount = 0;
      completedTask.continuationsSinceReview = 0;
      completedTask.batchContinuationCount = 0;
    }
    if (finalStatus === 'project_in_progress') {
      completedTask.projectContinuedAt = finishedAt;
      // A batch continuation keeps its milestone (see writeDevPlan) and
      // counts toward retry.maxBatchContinuations.
      const batch = Boolean(finalJudgement?.judgement?.batch_in_progress);
      completedTask.continuationKind = batch ? 'batch' : 'project';
      completedTask.batchContinuationCount = batch ? Number(task.batchContinuationCount ?? 0) + 1 : 0;
      completedTask.projectContinuationCount = (task.projectContinuationCount ?? 0) + 1;
      completedTask.runtimeRecoveryCount = 0;
      completedTask.orphanRecoveryCount = 0;
      completedTask.contextHandoffCount = 0;
      completedTask.contextHandoffProgress = [];
      completedTask.sessionTickCount = Number(task.sessionTickCount ?? 0) + 1;
      const rotation = contextRotation(contextUsage, completedTask.sessionTickCount, budgetPolicy);
      completedTask.contextBudget = rotation;
      if (rotation.rotate) {
        completedTask.runtimeSessionGeneration = Number(task.runtimeSessionGeneration ?? 0) + 1;
        completedTask.sessionTickCount = 0;
        completedTask.sessionRotatedAt = finishedAt;
        completedTask.sessionRotationReason = rotation.reason;
      }
    }
    // The cause and the usage-limit streak describe this stop only: any other
    // outcome clears them, so a later stop is not labelled with an old cause.
    if (finalStatus !== 'runtime_interrupted' && !(finalStatus === 'runtime_blocked' && recoveryExhausted)) delete completedTask.runtimeInterruption;
    if (progressPauseReason) completedTask.queuePausedReason = progressPauseReason;
    else delete completedTask.queuePausedReason;
    if (workerUnavailable) completedTask.workerUnavailable = workerUnavailable;
    else delete completedTask.workerUnavailable;
    if (!providerResetAt || finalStatus !== 'runtime_blocked') { delete completedTask.usageLimitWaits; delete completedTask.usageLimitResetAt; delete completedTask.usageLimitResetReported; delete completedTask.usageLimitReportedResetAt; delete completedTask.usageLimitCappedChecks; }
    if (finalStatus === 'runtime_interrupted') {
      const normalHandoff = dispatchAttempts.at(-1)?.failureClassification?.category === 'context_handoff';
      completedTask.runtimeRecoveryCount = Number(task.runtimeRecoveryCount ?? 0) + (normalHandoff ? 0 : 1);
      if (normalHandoff) {
        completedTask.contextHandoffCount = Number(task.contextHandoffCount ?? 0) + 1;
        completedTask.contextHandoffProgress = [...(task.contextHandoffProgress ?? []), handoffProgressFingerprint];
      }
      completedTask.runtimeSessionGeneration = Number(task.runtimeSessionGeneration ?? 0) + 1;
      completedTask.sessionTickCount = 0;
      completedTask.runtimeInterruptedAt = finishedAt;
      completedTask.runtimeInterruption = dispatchAttempts[dispatchAttempts.length - 1]?.failureClassification ?? null;
    }
    // Interruptions that outlast their quick recoveries (an outage, a rate
    // limit) are tried again after a cooldown (retry.runtimeBlockedRetryDelaysMs,
    // 30 minutes then 2 hours by default) before the task waits for a person.
    if (finalStatus === 'runtime_blocked' && recoveryExhausted) {
      const delays = Array.isArray(options.retry?.runtimeBlockedRetryDelaysMs)
        ? options.retry.runtimeBlockedRetryDelaysMs.filter((value) => Number.isSafeInteger(value) && value > 0 && value <= 30 * 24 * 60 * 60 * 1000)
        : [30 * 60 * 1000, 2 * 60 * 60 * 1000];
      const retries = Number(task.runtimeBlockedRetries ?? 0);
      delete completedTask.runtimeBlockedResumePending;
      completedTask.runtimeBlockedReason = 'recovery_exhausted';
      completedTask.runtimeInterruption = dispatchAttempts[dispatchAttempts.length - 1]?.failureClassification ?? completedTask.runtimeInterruption ?? null;
      // A usage limit waits for its reset without using the outage budget
      // (up to 6 waits in a row, then a person looks).
      const usageWaits = providerResetAt ? Number(task.usageLimitWaits ?? 0) + (providerResetCapped ? 0 : 1) : 0;
      if (providerResetAt) completedTask.usageLimitWaits = usageWaits;
      if (providerResetAt && usageWaits <= 6) {
        completedTask.usageLimitResetAt = providerResetAt;
        completedTask.usageLimitResetReported = providerResetReported;
        if (providerResetFar) completedTask.usageLimitReportedResetAt = providerResetFar;
        else delete completedTask.usageLimitReportedResetAt;
        completedTask.usageLimitCappedChecks = Number(task.usageLimitCappedChecks ?? 0) + (providerResetCapped ? 1 : 0);
        completedTask.runtimeBlockedRetryAt = new Date(Date.parse(providerResetAt) + 60 * 1000).toISOString();
        await updateRuntimeRetryIndex(root, queue, (tasks) => { tasks[task.id] = completedTask.runtimeBlockedRetryAt; }).catch(() => {});
      } else if (!providerResetAt && retries < delays.length) {
        completedTask.runtimeBlockedRetries = retries + 1;
        completedTask.runtimeBlockedRetryAt = new Date(Date.parse(finishedAt) + delays[retries]).toISOString();
        await updateRuntimeRetryIndex(root, queue, (tasks) => { tasks[task.id] = completedTask.runtimeBlockedRetryAt; }).catch(() => {});
      } else {
        // No retry left: a stop like any other, so whatever resumes the task
        // (a person) starts counting afresh.
        delete completedTask.runtimeBlockedRetryAt;
        completedTask.idleContinuationCount = 0;
        completedTask.continuationsSinceReview = 0;
        completedTask.batchContinuationCount = 0;
      }
    } else {
      delete completedTask.runtimeBlockedRetryAt;
      delete completedTask.runtimeBlockedResumePending;
      delete completedTask.runtimeBlockedReason;
      // Progress resets the cooldown schedule.
      if (finalStatus === 'completed' || (finalStatus === 'project_in_progress' && continuationProgress && continuationProgress.idle === false)) { completedTask.runtimeBlockedRetries = 0; completedTask.usageLimitWaits = 0; }
    }
    // A handoff only describes the run that wrote it. Clear it otherwise, so
    // a later session is never pointed at an out-of-date nextAction.
    if (contextHandoff) completedTask.contextHandoffFile = path.relative(root, contextPrefix + '.handoff.json');
    else delete completedTask.contextHandoffFile;
    let completedFile = path.join(destination, path.basename(activeFile));
    // Claim the active file by moving it. If an operator canceled or parked
    // the task meanwhile, the file is gone and their copy stays authoritative
    // instead of a second copy being written to done/ or failed/.
    try {
      await confirmLease();
    } catch (error) {
      if (error?.code === 'queue_lease_lost') return await leaseLostResult();
      throw error;
    }
    // The move runs under the gate lock (queue lock -> gate lock), like every
    // operator move (cancel, requeue, park, resume, reply): none can land
    // between the claim and the final content. The content is staged first and
    // renamed over the claimed file, so nothing is written after the claim.
    // A task the run settled (done/) or continues (inbox/) no longer needs a
    // person: close its open gates, as queue-requeue and refresh do.
    // Only a settled task (done/) closes its gates. A task that continues
    // (inbox/) may still need the person: a gate raised during the run for
    // an authorization needed now must stay open so the next notify pass
    // parks the task and the reply is accepted; reconciliation supersedes
    // gates that are no longer valid.
    let closesGates = finalStatus === 'completed';
    if (closesGates) {
      delete completedTask.waitingGateId;
      delete completedTask.waitKind;
      delete completedTask.waitingSince;
    }
    let movedByOperator = false;
    let leaseLostAtMove = false;
    const finalMove = async () => {
      // Waiting for the gate lock can take a while; prove the lease again
      // right before the irreversible rename.
      try {
        await assertLease();
      } catch (error) {
        if (error?.code !== 'queue_lease_lost') throw error;
        leaseLostAtMove = true;
        return;
      }
      const staged = `${completedFile}.${process.pid}.${randomUUID()}.tmp`;
      await writeFileSynced(staged, `${JSON.stringify(completedTask, null, 2)}\n`);
      try {
        await rename(activeFile, completedFile);
      } catch (error) {
        await rm(staged, { force: true });
        if (error?.code !== 'ENOENT') throw error;
        movedByOperator = true;
        return;
      }
      await renameSynced(staged, completedFile);
      if (closesGates) {
        await closeWaitingGatesForTask(root, queue, task.id, 'superseded', 'task_completed');
      }
    };
    let gateLockUnavailable = false;
    // Keep the completion decision and move on the same side of every
    // delivery. Recover an interrupted append before reading its version.
    await withRouteLock(root, queue, async () => {
      if (await exists(activeFile)) {
        const live = await readJson(activeFile);
        const required = Number(live.amendmentCount ?? 0);
        if (required > Number(task.amendmentCount ?? 0)) {
          const checkpoint = acceptanceReviews?.reviews?.find(r => r.checkpointId === launchCheckpointId);
          const applied = checkpoint?.amendmentVersion ?? 0;
          completedTask.amendmentCount = required;
          completedTask.lastAmendmentAt = live.lastAmendmentAt;
          completedTask.lastAmendmentFile = live.lastAmendmentFile;
          const pending = finalJudgement?.judgement?.pending_amendment;
          const amendmentReview = finalStatus === 'ready_for_human_review' &&
            pending > Number(task.amendmentCount ?? 0) && applied >= Number(task.amendmentCount ?? 0);
          if ((finalStatus === 'completed' || amendmentReview) && applied !== required) {
            exitCode = 0;
            // Exactly one continuation per newly arrived version. A worker
            // still not confirming it next turn follows normal review rules.
            finalStatus = 'project_in_progress';
            if (finalJudgement?.judgement) {
              Object.assign(finalJudgement.judgement, {
                outcome: finalStatus,
                reasons: [`Checkpoint confirms version ${applied}; amendment ${required} still needs execution.`],
                next_actions: [`Apply amendment ${required} and confirm its version in the next checkpoint.`]
              });
              await assertLease();
              await writeJson(path.join(root, finalJudgement.file), finalJudgement.judgement);
            }
            closesGates = false;
            completedFile = path.join(queueSubdirFor(root, queue, 'inbox'), path.basename(activeFile));
            Object.assign(completedTask, { status: 'queued', continuationKind: 'project',
              projectContinuedAt: finishedAt, queueOrderAt: finishedAt });
            progress.emit('queue', 'amendment_pending', 'Continue with unconfirmed amendment ' + required,
              { queue, taskId: task.id, required, applied });
          }
        }
      }
      try {
        await withGateLock(root, queue, finalMove, { timeoutMs: RUNNER_GATE_LOCK_TIMEOUT_MS });
      } catch (error) {
        if (!isGateLockTimeout(error)) throw error;
        // A gate lock held by a live process for longer than the wait: move
        // anyway (the staged rename is still atomic) rather than throw and
        // leave the task in active/ to be dispatched a second time.
        gateLockUnavailable = true;
        progress.emit('queue', 'gate_lock_unavailable', `Gate lock still held after ${RUNNER_GATE_LOCK_TIMEOUT_MS} ms; finishing task ${task.id} without it`, { queue, taskId: task.id });
        await finalMove();
      }
    });
    progress.emit('queue', finalStatus === 'completed' ? 'completed' : finalStatus === 'project_in_progress' ? 'continued' : 'needs_attention', `Task finished with status ${finalStatus}`, {
      queue,
      taskId: task.id,
      status: finalStatus
    });
    if (leaseLostAtMove) return await leaseLostResult();

    const run = {
      version: 2,
      runId,
      queue,
      taskId: task.id,
      title: task.title,
      startedAt,
      finishedAt,
      status: finalStatus,
      ...(movedByOperator ? { movedByOperator: true } : {}),
      ...(gateLockUnavailable ? { gateLockUnavailable: true } : {}),
      ...(evidenceError ? { evidenceError } : {}),
      retry: options.retry ?? null,
      contextBudget: { policy: budgetPolicy, usage: contextUsage, handoff: contextHandoff ? path.relative(root, contextPrefix + '.handoff.json') : null },
      taskContract: taskContract ? {
        path: taskContract.file,
        riskLevel: taskContract.contract.risk_level,
        requiresHumanGate: taskContract.contract.requires_human_gate
      } : null,
      acceptancePlan: acceptancePlan ? {
        path: acceptancePlan.file,
        generatedBy: acceptancePlan.plan.generated_by,
        checks: {
          functional: acceptancePlan.plan.functional_checks.length,
          regression: acceptancePlan.plan.regression_checks.length,
          edgeCases: acceptancePlan.plan.edge_cases.length,
          negative: acceptancePlan.plan.negative_tests.length,
          manual: acceptancePlan.plan.manual_review.length,
          automation: acceptancePlan.plan.automation.length
        }
      } : null,
      devPlan: devPlan ? {
        path: devPlan.file,
        generatedBy: devPlan.plan.generated_by,
        checkpointsDir: devPlan.checkpointsDir,
        reviewsDir: devPlan.reviewsDir,
        plannedCheckpoints: devPlan.plan.checkpoints.length
      } : null,
      checkpoints,
      acceptanceReviews,
      finalJudgement: finalJudgement ? {
        path: finalJudgement.file,
        generatedBy: finalJudgement.judgement.generated_by,
        outcome: finalJudgement.judgement.outcome,
        requiresHumanGate: finalJudgement.judgement.requires_human_gate,
        reasons: finalJudgement.judgement.reasons,
        nextActions: finalJudgement.judgement.next_actions
      } : null,
      revisionRequest: revisionRequest ? {
        path: revisionRequest.file,
        generatedBy: revisionRequest.request.generated_by,
        status: revisionRequest.request.status,
        goals: revisionRequest.request.revision_goals.length,
        nextCheckpoint: revisionRequest.request.next_checkpoint?.suggested_id ?? null
      } : null,
      dispatchAttempts: dispatchAttempts.map((attempt) => ({
        attempt: attempt.attempt,
        failureClassification: attempt.failureClassification ?? null,
        result: compactCommandResult(attempt.result)
      })),
      dispatchFailureClassification: dispatchAttempts[dispatchAttempts.length - 1]?.failureClassification ?? businessReplanFailure,
      preflight: preflight ? compactCommandResult(preflight) : null,
      dispatch: dispatch ? compactCommandResult(dispatch) : null,
      worktree: worktree ? {
        enabled: true,
        path: worktree.pathRel,
        branch: worktree.branch,
        head: worktree.head,
        baseHead: worktree.baseHead ?? null,
        setup: worktree.setup,
        reused: Boolean(worktree.reused),
        inspection: worktreeInspection
      } : null,
      verification,
      staleRecovered,
      orphanRecovered,
      progress: progress.events,
      timings: runTimings(),
      taskPath: path.relative(root, completedFile),
      runPath: path.relative(root, runPath)
    };
    await writeJson(runPath, run);
    try {
      run.lineage = await queueLineage(root, queue, task.id, { currentRun: run });
    } catch (err) {
      run.lineage = {
        error: err instanceof Error ? err.message : String(err)
      };
    }
    await writeJson(runPath, run);

    if (options.notifyCommand && !movedByOperator) {
      const detail = dispatch?.stdout || dispatch?.stderr || preflight?.stdout || preflight?.stderr || '';
      // NUL cannot travel in a command line; drop it rather than lose the
      // notification and everything after it.
      const message = [
        `Loop queue task ${finalStatus}: ${task.title}`,
        `queue: ${queue}`,
        `run: ${run.runPath}`,
        trimTail(detail, 1200)
      ].filter(Boolean).join('\n').replace(/\0/g, '');
      run.notification = compactCommandResult(await runCommand(`${options.notifyCommand} ${shellQuote(message)}`, {
        cwd: root,
        timeoutMs: 60 * 1000
      }));
      await writeJson(runPath, run);
    }

    if (finalStatus === 'completed' && !movedByOperator) {
      try {
        run.projectRelay = await projectRelayNext(root, { queue, task, finalJudgement: finalJudgement?.judgement });
      } catch (error) {
        run.projectRelay = { error: error instanceof Error ? error.message : String(error) };
      }
      await writeJson(runPath, run);
    }

    const progressNotifications = await Promise.all(liveProgressNotifications);
    // The notifications finish last: record the run's full timings.
    run.timings = runTimings();
    // Merge into the file as it is now: queue-terminal-notify may have added
    // its record since this run wrote it.
    await (async () => {
      const current = await readJson(runPath).catch(() => null);
      await writeJson(runPath, current && typeof current === 'object' ? { ...current, timings: run.timings } : run);
    })().catch(() => {});
    return {
      processed: true,
      queue,
      status: finalStatus,
      exitCode,
      taskPath: path.relative(root, completedFile),
      runPath: path.relative(root, runPath),
      run,
      progress: progress.events,
      progressNotifications
    };
  } finally {
    stopSignal.removeEventListener('abort', onStop);
    clearInterval(leaseRenewal);
    await renewalInFlight;
    await releaseQueueLock(root, queue, lockResult.lock);
    if (stopSummaryTimer) await stopSummaryTimer().catch(() => {});
  }
}

export async function runQueueDrain(root, options) {
  const queue = normalizeLoopId(options.queue);
  const maxTasks = options.maxTasks ?? 100;
  if (!Number.isInteger(maxTasks) || maxTasks <= 0) {
    throw new Error('run-queue-drain maxTasks must be a positive integer.');
  }

  const runs = [];
  let stopReason = 'max_tasks';
  for (let index = 0; index < maxTasks && !stopSignal.aborted; index += 1) {
    const result = await runQueueOnce(root, options);
    if (result.status === 'locked') {
      stopReason = 'locked';
      return {
        queue,
        processed: runs.length,
        status: runs.length > 0 ? 'partial' : 'locked',
        stopReason,
        maxTasks,
        remaining: (await queueStatus(root, queue)).queued,
        exitCode: runs.some((run) => run.exitCode !== 0) ? 1 : 0,
        lock: result.lock ?? null,
        runs
      };
    }
    if (!result.processed) {
      stopReason = ['paused', 'provider_hold', 'verification_wait', 'progress_unobservable'].includes(result.status) ? result.status : 'empty';
      break;
    }
    runs.push(result);
  }

  const status = await queueStatus(root, queue);
  if (status.queued === 0 && !['paused', 'provider_hold', 'progress_unobservable'].includes(stopReason)) stopReason = 'empty';
  return {
    queue,
    processed: runs.length,
    status: stopReason === 'empty' ? 'drained' : ['paused', 'provider_hold', 'verification_wait', 'progress_unobservable'].includes(stopReason) ? stopReason : 'partial',
    stopReason,
    maxTasks,
    remaining: status.queued,
    exitCode: runs.some((run) => run.exitCode !== 0) || stopReason === 'progress_unobservable' ? 1 : 0,
    runs
  };
}
