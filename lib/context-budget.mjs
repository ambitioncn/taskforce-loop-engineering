import { checkpointClockInstructions } from './checkpoint-clocks.mjs';
import { StringDecoder } from 'node:string_decoder';
import { compactJson, DEFAULT_REQUIRES_HUMAN_ACTION_PATTERNS, recoverableRuntimePatternsFor } from './dispatch-classification.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import { access, open, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';

export const DEFAULT_CONTEXT_POLICY = Object.freeze({ softRatio: 0.60, hardRatio: 0.75, maxTicks: 3, maxHandoffBytes: 16384 });
export function contextPolicy(retry = {}) {
  const c = retry.contextBudget ?? {};
  const softRatio = c.softRatio ?? DEFAULT_CONTEXT_POLICY.softRatio;
  const hardRatio = c.hardRatio ?? DEFAULT_CONTEXT_POLICY.hardRatio;
  const maxTicks = retry.sessionMaxTicks ?? DEFAULT_CONTEXT_POLICY.maxTicks;
  if (![softRatio, hardRatio].every(x => typeof x === 'number' && Number.isFinite(x)) || !(0 < softRatio && softRatio < hardRatio && hardRatio < 1)) throw new Error('Invalid context budget ratios');
  if (!Number.isSafeInteger(maxTicks) || maxTicks < 1) throw new Error('Invalid sessionMaxTicks');
  return { ...DEFAULT_CONTEXT_POLICY, softRatio, hardRatio, maxTicks };
}

// The final prompt's size against the context window. Newer OpenClaw reports
// it explicitly (lastCallUsage.contextUsage.promptTokens, or
// agentMeta.promptTokens) and may report whole-run counters in the other
// lastCallUsage fields, so those are read only from envelopes without the
// explicit field: input + cacheRead (cacheWrite may overlap input).
export function openClawContextUsage(envelope) {
  const meta = envelope?.result?.meta?.agentMeta ?? envelope?.meta?.agentMeta;
  const last = meta?.lastCallUsage;
  const windowTokens = meta?.contextTokens;
  const positive = x => Number.isSafeInteger(x) && x > 0;
  if (!positive(windowTokens)) return null;
  const result = (usedTokens, source) => ({ usedTokens, windowTokens, source, measurement: 'last_prompt' });
  const ctx = last?.contextUsage;
  if (ctx?.state === 'available' && positive(ctx.promptTokens))
    return result(ctx.promptTokens, 'openclaw.lastCallUsage.contextUsage.promptTokens');
  if (positive(meta?.promptTokens))
    return result(meta.promptTokens, 'openclaw.agentMeta.promptTokens');
  // Only legacy envelopes lack explicit context telemetry.
  if (ctx != null) return null;
  const input = last?.input;
  const cache = last?.cacheRead ?? 0;
  if (![input, cache].every(x => Number.isSafeInteger(x) && x >= 0) || !positive(input + cache)) return null;
  // A prompt reported larger than the window is still a full context:
  // rotate (hard limit) rather than treat it as unknown.
  return result(Math.min(input + cache, windowTokens), 'openclaw.lastCallUsage.input+cacheRead');
}
export function contextRotation(usage, ticks, policy) {
  const known = usage && Number.isSafeInteger(usage.usedTokens) && usage.usedTokens > 0 && Number.isSafeInteger(usage.windowTokens) && usage.windowTokens > 0;
  const ratio = known ? usage.usedTokens / usage.windowTokens : null;
  const reason = ratio !== null && ratio >= policy.hardRatio ? 'context_hard_limit'
    : ratio !== null && ratio >= policy.softRatio ? 'context_soft_limit'
    : ticks >= policy.maxTicks ? 'bounded_tick_limit' : null;
  return { rotate: reason !== null, reason, ratio, telemetry: known ? 'last_prompt' : 'unavailable' };
}

export async function readBoundedJson(file, maxBytes = 16384) {
  if (!file) return null;
  let handle;
  try {
    handle = await open(file, 'r');
    if (!(await handle.stat()).isFile()) return null;
    const buffer = Buffer.alloc(maxBytes + 1);
    let bytes = 0;
    while (bytes < buffer.length) {
      const { bytesRead } = await handle.read(buffer, bytes, buffer.length - bytes, bytes);
      if (!bytesRead) break;
      bytes += bytesRead;
    }
    return bytes <= maxBytes ? JSON.parse(buffer.subarray(0, bytes).toString('utf8')) : null;
  } catch { return null; }
  finally { await handle?.close(); }
}
export function handoffErrors(value, { taskId, runId, generation, attempt }) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['handoff must be a bounded JSON object'];
  const errors = [];
  for (const [key, expected] of Object.entries({ version: 1, taskId, runId, generation, attempt, reason: 'context_budget' })) {
    if (value[key] !== expected) errors.push(key + ' must equal ' + JSON.stringify(expected));
  }
  for (const key of ['summary', 'nextAction', 'authority', 'checkpoint']) {
    if (typeof value[key] !== 'string' || !value[key].trim()) errors.push(key + ' must be a nonempty string');
  }
  for (const key of ['completed', 'remaining', 'evidence', 'pendingActions', 'blockers']) {
    if (!Array.isArray(value[key]) || !value[key].every(x => typeof x === 'string')) errors.push(key + ' must be an array of strings');
  }
  for (const key of ['remaining', 'evidence']) if (Array.isArray(value[key]) && !value[key].length) errors.push(key + ' must not be empty');
  return errors;
}
export function validHandoff(value, binding) {
  return handoffErrors(value, binding).length === 0;
}
// Larger turns must not run into the dispatch timeout: a killed turn loses
// its unsaved work and counts against runtime recovery attempts, while a
// handoff does not.
function turnTimeoutInstruction(value) {
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return [];
  const minutes = (x) => Math.max(1, Math.floor(x / 60000));
  return ['TIME BUDGET: This turn is stopped after about ' + minutes(ms) + ' minutes. By about ' + minutes(ms * 0.8) + ' minutes in, stop starting new sub-steps, save a checkpoint and hand off any remaining work instead of running into the limit.'];
}
// The worker may run where the runner's environment is not visible (an
// OpenClaw agent runs its tools in the gateway): the command carries the
// values it needs.
const shellArg = value => "'" + String(value).replaceAll("'", "'\\''") + "'";
export function handoffWriterCommand(env, args) {
  const vars = ['LOOP_ROOT', 'LOOP_TASK_ID', 'LOOP_RUN_ID', 'LOOP_SESSION_GENERATION', 'LOOP_ATTEMPT', 'LOOP_CHECKPOINTS_DIR', 'LOOP_CONTEXT_HANDOFF_FILE']
    .filter(key => env[key] !== undefined && env[key] !== '').map(key => key + '=' + shellArg(env[key]));
  return [...vars, shellArg(process.execPath), shellArg(fileURLToPath(new URL('../scripts/context-handoff.mjs', import.meta.url))), args].join(' ');
}
export function contextWorkerInstructions(env = process.env) {
  const policy = JSON.parse(env.LOOP_CONTEXT_POLICY || JSON.stringify(DEFAULT_CONTEXT_POLICY));
  return [
    'CONTEXT BUDGET: Complete as much of the current milestone as this turn allows; do not stop after one small step, because every extra turn repeats planning, acceptance and scheduling. Update this run\'s assigned checkpoint at natural boundaries (after each verified sub-step) so progress survives a handoff; rewrite that one file instead of writing a new checkpoint per small fix. Read only necessary file ranges. Keep each tool response around 8 KiB or less; put full logs in task artifacts and return paths plus short excerpts. This is a cooperative tool-output budget, not runtime enforcement.',
    'Read the resume manifest at ' + (env.LOOP_RESUME_FILE || '(unavailable)') + (env.LOOP_CURRENT_STATE_FILE ? ' and the current state at ' + env.LOOP_CURRENT_STATE_FILE + ' (open items and latest evidence index)' : ' and only the latest relevant checkpoint') + '; never reload entire session transcripts or all historical checkpoints.',
    'At approximately ' + Math.round(policy.softRatio * 100) + '% of the model context window, save a checkpoint and prepare handoff. At ' + Math.round(policy.hardRatio * 100) + '% stop new work and hand off. If live usage is unavailable, keep working through the milestone, checkpoint after each verified sub-step, and hand off only when the remaining work clearly will not fit this turn; do not invent token measurements.',
    ...turnTimeoutInstruction(env.LOOP_TURN_TIMEOUT_MS),
    checkpointClockInstructions(env),
    ...(env.LOOP_BUSINESS_OUTCOME_INSTRUCTIONS ? [env.LOOP_BUSINESS_OUTCOME_INSTRUCTIONS] : []),
    'Before repeating an external/paid/destructive operation, verify its previous outcome using durable receipts/reservations; an uncertain outcome is a blocker, never permission to replay. Preserve existing human gates and amendment versions.',
    'If unfinished work needs a fresh session, first write a normal progress checkpoint (not ready_for_acceptance) with task_id and loop_run_id matching this run, then write JSON to ' + (env.LOOP_CONTEXT_HANDOFF_FILE || '(unavailable)') + ' and finish the turn. Never claim completion merely because you handed off.',
    'HANDOFF PROTOCOL: Time-budget and context-budget exits use the SAME fixed reason=context_budget; never invent time_budget or turn_timebox. Prepare a draft (checkpoint as an absolute path), then run the checked writer: ' + handoffWriterCommand(env, '--draft <draft.json> --write') + ' . Fix any reported errors before finishing. It fills the reserved identity/reason fields and verifies the current checkpoint; read-only check of the written handoff: ' + handoffWriterCommand(env, '--check') + ' . Only if that command cannot run at all in your environment, write the complete schema below directly to the handoff file; the runner validates it the same way.',
    'LOCAL VERIFICATION: Running local tests belong in remaining/evidence/nextAction, NEVER pendingActions. pendingActions is ONLY uncertain external/paid/destructive action receipts; preserve them and use --external-pending when writing such a handoff, which intentionally stops for human review. Use empty arrays when there are no pending external actions or blockers.',
    'Handoff schema (max 16 KiB): ' + JSON.stringify({ version: 1, taskId: env.LOOP_TASK_ID, runId: env.LOOP_RUN_ID, generation: Number(env.LOOP_SESSION_GENERATION || 0), attempt: Number(env.LOOP_ATTEMPT || 1), reason: 'context_budget', checkpoint: 'absolute path to the current progress checkpoint', summary: 'brief current state', completed: ['completed work'], remaining: ['remaining work'], evidence: ['checkpoint and verification paths'], nextAction: 'one concrete next step', authority: 'authorized scope and gates', pendingActions: [], blockers: [] }),
    'Use blockers for missing authority or unresolved external actions; these must stop automatic continuation. Do not put secrets or full logs in handoff files.'
  ].join('\n');
}

// Snapshot before spawn so even a fast worker on a coarse clock can be
// distinguished from a recent checkpoint left by the previous turn.
const checkpointStamp = info => [info.ino, info.size, info.mtimeMs, info.ctimeMs].join(':');
export async function checkpointBaseline(env = process.env) {
  const dir = env.LOOP_CHECKPOINTS_DIR;
  if (!dir) return null;
  const baseline = new Map();
  let names;
  try { names = await readdir(dir); } catch (error) { return error.code === 'ENOENT' ? baseline : null; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const info = await stat(path.join(dir, name)).catch(() => null);
    if (info) baseline.set(name, checkpointStamp(info));
  }
  return baseline;
}

// A turn that ends with an empty successful envelope (no answer payloads)
// and left nothing behind (no checkpoint written during the turn, no context
// handoff) did not do the turn: report it as an incomplete turn, so the
// runner rotates the session instead of judging an empty run. A checkpoint
// counts by its file: this run's assigned checkpoint for this task, or any
// checkpoint file written since the turn started.
export async function emptyLoopTurn(envelope, env, { startedAtMs = 0, baseline = null } = {}) {
  const payloads = envelope?.result?.payloads;
  if (envelope?.status !== 'ok' || !Array.isArray(payloads) || payloads.length
      || !env.LOOP_TASK_ID || !env.LOOP_CHECKPOINTS_DIR || !env.LOOP_DEV_PLAN_FILE
      || env.LOOP_ITEM_REVIEW_TOKEN) return false;
  if (env.LOOP_CONTEXT_HANDOFF_FILE) {
    try { await access(env.LOOP_CONTEXT_HANDOFF_FILE); return false; } catch (error) { if (error.code !== 'ENOENT') return false; }
  }
  let assigned;
  try { assigned = JSON.parse(await readFile(env.LOOP_DEV_PLAN_FILE, 'utf8')).checkpoint_schema.checkpoint_id; } catch { return false; }
  if (typeof assigned !== 'string' || !assigned || assigned.includes('/') || assigned.includes('\\')) return false;
  let names;
  try { names = await readdir(env.LOOP_CHECKPOINTS_DIR); } catch (error) { return error.code === 'ENOENT'; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const info = await stat(path.join(env.LOOP_CHECKPOINTS_DIR, name)).catch(() => null);
    if (!info?.isFile()) return false;
    // Older dispatchers rely on the per-run reservation for the assigned id.
    if (baseline ? baseline.get(name) === checkpointStamp(info) : name !== `${assigned}.json` && info.mtimeMs < startedAtMs) continue;
    // A late writer may still be finishing a previous run.
    try {
      const checkpoint = JSON.parse(await readFile(path.join(env.LOOP_CHECKPOINTS_DIR, name), 'utf8'));
      if (checkpoint?.loop_run_id && env.LOOP_RUN_ID && checkpoint.loop_run_id !== env.LOOP_RUN_ID) continue;
      if (checkpoint?.task_id && checkpoint.task_id !== env.LOOP_TASK_ID) continue;
    } catch { /* Send malformed submissions to normal checkpoint review. */ }
    return false;
  }
  return true;
}

// The structured trailer the runner reads as a recoverable incomplete turn
// (matched even with exit code 0, before any free-text pattern).
export const EMPTY_TURN_TRAILER = JSON.stringify({ kind: 'incomplete_turn', reason: 'empty_turn', detail: 'Loop worker did not produce a user-visible answer or a checkpoint.' });

export async function observeOpenClawWorker(child, env = process.env, baseline = null) {
  // Older generated dispatchers do not supply a pre-spawn snapshot.
  const startedAtMs = Date.now();
  const prefix = env.LOOP_WORKER_OUTPUT_PREFIX;
  let capture = Buffer.alloc(0), overflow = false;
  let outTail = Buffer.alloc(0), errTail = Buffer.alloc(0);
  const streams = [];
  let retry = {};
  try { retry = JSON.parse(env.LOOP_DISPATCH_RETRY_JSON || '{}') || {}; } catch { /* defaults */ }
  const patterns = [...(retry.requiresHumanActionPatterns ?? DEFAULT_REQUIRES_HUMAN_ACTION_PATTERNS),
    ...recoverableRuntimePatternsFor(retry).map(entry => typeof entry === 'string' ? entry : entry.pattern)]
    .map(String).filter(Boolean).map(pattern => ({ pattern, needle: compactJson(pattern.toLowerCase()) }));
  const matched = new Set();
  const overlap = Math.max(1, ...patterns.map(({ needle }) => needle.length));
  for (const [name, stream] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
    if (prefix) {
      const log = createWriteStream(prefix + '.' + name + '.log', { mode: 0o600 });
      stream.pipe(log);
      log.on('error', () => { stream.unpipe(log); stream.resume(); });
      streams.push(finished(log).catch(error => error));
    }
    const decoder = new StringDecoder('utf8');
    let scanTail = '';
    stream.on('data', chunk => {
      // Match the entire stream before clipping. Retain only enough overlap for
      // split signatures (including UTF-8), and emit each signature once. The
      // parent applies exit-code rules and configured human-before-runtime priority.
      const scan = compactJson(scanTail + decoder.write(chunk).toLowerCase());
      for (const { pattern, needle } of patterns) {
        if (!matched.has(pattern) && scan.includes(needle)) {
          matched.add(pattern);
          process.stderr.write('\n[worker diagnostic] ' + pattern + '\n');
        }
      }
      scanTail = scan.slice(-overlap);

      if (name === 'stdout') {
        outTail = Buffer.concat([outTail, chunk]).subarray(-16384);
        if (!overflow && capture.length + chunk.length <= 2 * 1024 * 1024) capture = Buffer.concat([capture, chunk]);
        else { overflow = true; capture = Buffer.alloc(0); }
      } else errTail = Buffer.concat([errTail, chunk]).subarray(-16384);
    });
  }
  const result = await new Promise(resolve => {
    child.on('error', error => resolve({ code: 1, error: error.message }));
    child.on('close', (code, signal) => resolve({ code: code ?? (signal ? 128 : 1) }));
  });
  const logErrors = (await Promise.all(streams)).filter(Boolean);
  if (logErrors.length) throw logErrors[0];
  let usage = null;
  if (!overflow) {
    try { usage = openClawContextUsage(JSON.parse(capture.toString('utf8'))); } catch { /* unknown */ }
  }
  if (env.LOOP_CONTEXT_USAGE_FILE) await writeFile(env.LOOP_CONTEXT_USAGE_FILE, JSON.stringify({
    version: 1, taskId: env.LOOP_TASK_ID, runId: env.LOOP_RUN_ID,
    generation: Number(env.LOOP_SESSION_GENERATION || 0), attempt: Number(env.LOOP_ATTEMPT || 1), usage
  }) + '\n', { mode: 0o600 });
  process.stdout.write(outTail);
  process.stderr.write(errTail);
  if (result.error) process.stderr.write(result.error + '\n');
  if (!overflow && result.code === 0) {
    let envelope;
    try { envelope = JSON.parse(capture.toString('utf8')); } catch {}
    if (await emptyLoopTurn(envelope, env, { startedAtMs, baseline })) {
      process.stderr.write(`\n${EMPTY_TURN_TRAILER}\n`);
    }
  }
  return result.code;
}

export async function handoffCheckpoint(value, { root, checkpointsDir, taskId, runId }) {
  try {
    const base = await realpath(checkpointsDir);
    const file = await realpath(path.resolve(root, value.checkpoint));
    const relative = path.relative(base, file);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return { valid: false };
    const cp = await readBoundedJson(file);
    if (!cp || cp.task_id !== taskId || cp.loop_run_id !== runId || !Array.isArray(cp.blockers)) return { valid: false };
    // Exclude transport IDs, prose and timestamps: rotating sessions or merely
    // renaming a checkpoint cannot constitute progress. Require recorded checks.
    const checks = Array.isArray(cp.verification) ? cp.verification.filter(x =>
      (typeof x === 'string' && x.trim()) || (x && typeof x === 'object' && Object.keys(x).length)) : [];
    const canonical = x => Array.isArray(x) ? x.map(canonical) : x && typeof x === 'object'
      ? Object.fromEntries(Object.keys(x).sort().map(k => [k, canonical(x[k])])) : x;
    const progressFingerprint = checks.length ? createHash('sha256').update(JSON.stringify(canonical(checks))).digest('hex') : null;
    return { valid: true, progressFingerprint, blocked: cp.blockers.length > 0 || ['blocked', 'needs_human_input'].includes(cp.status) };
  } catch { return { valid: false }; }
}

// A relay-enabled project cannot advance from an unbound task: no accepted
// backlog item can be attributed to it. Stop before the generic handoff limit
// instead of paying for more sessions that cannot trigger the next item.
export function unboundProjectHandoffLimit(task, projectSpec, queue, retry = {}) {
  const backlogSource = projectSpec?.backlogSource ?? projectSpec?.authoritativeBacklog;
  if (!task?.projectId || task.backlogItemId || task.itemReview || typeof backlogSource !== 'string' || !backlogSource.trim()
    || !Array.isArray(projectSpec.queues)
    || !projectSpec.queues.some((entry) => entry.queue === queue && entry.autostart === true)) return null;
  const configured = retry.maxUnboundProjectHandoffs;
  const limit = Number.isSafeInteger(configured) && configured > 0 ? configured : 3;
  return Number(task.contextHandoffCount ?? 0) >= limit ? limit : null;
}
