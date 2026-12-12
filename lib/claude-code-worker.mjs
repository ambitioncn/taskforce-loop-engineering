import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { createWriteStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';

// The tools the worker gets. Only these are shown to the model (--tools), so
// it does not try others (WebFetch, WebSearch) and record a denial for them.
export const CLAUDE_WORKER_TOOLS = 'Read,Edit,Write,Glob,Grep,Bash';

// A zero CLI exit is insufficient: Claude can return is_error or permission
// denials with exit 0. Do not parse prose to infer successful execution.
export function terminalCode(code, value) {
  if (code !== 0) return code || 1;
  if (value?.type !== 'result' || value.subtype !== 'success' || value.is_error !== false) return 1;
  if (!Array.isArray(value.permission_denials)) return 1;
  return value.permission_denials.length ? 3 : 0;
}

// The provider could not serve the run (overloaded, rate limited, a usage
// limit): a runtime interruption for the runner, not a failed task. Read from
// the structured result (api_error_status) and rate-limit events, not prose.
export function providerInterruption(value, rateLimited) {
  const status = Number(value?.api_error_status);
  if (status === 529) return 'overloaded';
  if (status === 500 || status === 502 || status === 503) return 'unavailable';
  // A rejected rate limit is a usage limit only for an error result of the
  // usage-limit shape (subtype success, no other API status): a 401, 404,
  // max-turns or execution error is not one.
  if (value?.is_error === true && value.subtype === 'success' && rateLimited && (!value.api_error_status || status === 429)) return 'usage_limit';
  if (status === 429) return 'rate_limited';
  return null;
}

export async function runClaudeWorker({ prompt, cwd, env = process.env, binary = env.LOOP_CLAUDE_BIN || 'claude' }) {
  const args = ['--print', '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
    '--permission-mode', 'dontAsk', '--tools', CLAUDE_WORKER_TOOLS, '--allowedTools', CLAUDE_WORKER_TOOLS,
    // The workspace's own .claude/settings*.json (hooks, permissions, env)
    // is task data a worker can write: only the operator's user settings load.
    '--setting-sources', 'user',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'];
  // No implicit model fallback, permission bypass, or credential overrides.
  if (env.LOOP_CLAUDE_MODEL) args.push('--model', env.LOOP_CLAUDE_MODEL);
  const child = spawn(binary, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let pending = '', value, terminals = 0, overflow = false, skipping = false, rateLimited = false, resetsAt = null, deniedEarlier = 0, errorTail = Buffer.alloc(0);
  const denials = [];
  const decoder = new StringDecoder('utf8');
  const parseLine = (raw) => {
    const line = raw.replace(/^﻿/, '').trim();
    if (!line) return;
    // A line that is not an event (a warning) is not fatal: only events count.
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event?.type === 'result') {
      // A refusal in an earlier turn still counts when a later turn ends well.
      if (value && Array.isArray(value.permission_denials)) deniedEarlier += value.permission_denials.length;
      for (const denial of Array.isArray(event.permission_denials) ? event.permission_denials : []) if (denials.length < 5) denials.push(denial);
      value = event; terminals++;
    }
    // Only a rejected request (status "rejected"); "allowed" and
    // "allowed_warning" events are routine. Its reset time is kept.
    if (event?.type === 'rate_limit_event' && String(event.rate_limit_info?.status ?? event.status ?? '').toLowerCase() === 'rejected') {
      rateLimited = true;
      const reset = Number(event.rate_limit_info?.resetsAt ?? event.resetsAt);
      if (Number.isFinite(reset) && reset > 0) resetsAt = new Date(reset < 1e12 ? reset * 1000 : reset).toISOString();
    }
  };
  // Logs are a convenience: a log that cannot be written never fails the run.
  for (const [name, stream] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
    if (!env.LOOP_WORKER_OUTPUT_PREFIX) continue;
    const log = createWriteStream(env.LOOP_WORKER_OUTPUT_PREFIX + '.' + name + '.log', { mode: 0o600, flags: 'a' });
    // On a log error, stop piping and keep the stream flowing (a paused
    // stream would block the worker on a full pipe until the timeout).
    log.on('error', () => { stream.unpipe(log); stream.resume(); });
    stream.pipe(log);
  }
  // A single event over 2 MB (a large tool result) is skipped, not fatal:
  // the final result that follows is still read. Too many of them is.
  let skipped = 0;
  child.stdout.on('data', chunk => {
    if (overflow) return;
    pending += decoder.write(chunk);
    let end;
    while ((end = pending.indexOf('\n')) !== -1) {
      if (!skipping && end <= 2 * 1024 * 1024) parseLine(pending.slice(0, end));
      else if (!skipping) skipped += 1;
      skipping = false;
      pending = pending.slice(end + 1);
    }
    if (pending.length > 2 * 1024 * 1024) { pending = ''; if (!skipping) skipped += 1; skipping = true; }
    if (skipped > 100) overflow = true;
  });
  child.stderr.on('data', chunk => { errorTail = Buffer.concat([errorTail, chunk]).subarray(-4096); });
  // stdin keeps task text out of process arguments. No shell interpolation.
  child.stdin.on('error', () => {});
  child.stdin.end(prompt);
  let spawnError;
  const code = await new Promise(resolve => {
    child.once('error', error => { spawnError = error.code; resolve(1); });
    child.once('close', (exitCode) => resolve(exitCode ?? 1));
  });
  if (!overflow && !skipping) parseLine(pending + decoder.end());
  // The program is missing or not executable: the runner pauses the queue.
  const workerUnavailable = spawnError === 'ENOENT' || spawnError === 'EACCES' ? spawnError : null;
  // A background command finishing starts another turn with its own result:
  // the last result is the run's outcome.
  let exitCode = terminalCode(code, !overflow && terminals >= 1 ? value : null);
  if (exitCode === 0 && deniedEarlier > 0) exitCode = 3;
  const provider = !overflow ? providerInterruption(value, rateLimited) : null;
  if (provider && exitCode === 0) exitCode = 1;
  // A 401 or an explicit login instruction needs authentication. A generic
  // 403 proves access was rejected, not that the locally stored login expired.
  const status = Number(value?.api_error_status);
  const loginNeeded = !provider && value?.is_error === true && (status === 401
    || /please run \/login|oauth token has expired|invalid api key|not logged in/i.test(String(value?.result ?? '')));
  const accessRejected = !provider && !loginNeeded && value?.is_error === true && status === 403;
  if ((loginNeeded || accessRejected) && exitCode === 0) exitCode = 1;
  // Claude cumulative token usage is not last-prompt context consumption.
  // Unknown is preferable to inventing a window size or triggering rotation.
  if (env.LOOP_CONTEXT_USAGE_FILE) await writeFile(env.LOOP_CONTEXT_USAGE_FILE, JSON.stringify({
    version: 1, taskId: env.LOOP_TASK_ID, runId: env.LOOP_RUN_ID,
    generation: Number(env.LOOP_SESSION_GENERATION || 0), attempt: Number(env.LOOP_ATTEMPT || 1), usage: null
  }) + '\n', { mode: 0o600 });
  // The model's own text is shown only for a success or an error result (the
  // error message): on other failures its prose (which may mention words the
  // runner reads as "needs a person") is left out.
  const resultText = typeof value?.result === 'string' && (exitCode === 0 || value.is_error === true) ? value.result.slice(-8192) : null;
  console.log(JSON.stringify({ runtime: 'claude-code', exitCode, cliExitCode: code,
    subtype: value?.subtype ?? null, is_error: value?.is_error ?? null, results: terminals,
    permissionDenials: value?.permission_denials?.length ?? null, spawnError: spawnError ?? null,
    overflow, skippedLargeEvents: skipped, apiErrorStatus: value?.api_error_status ?? null,
    ...(workerUnavailable ? { loopWorkerUnavailable: workerUnavailable } : {}),
    ...(accessRejected ? { apiAccessRejected: true } : {}),
    ...(provider ? { loopProviderInterruption: provider, ...(resetsAt ? { loopProviderResetAt: resetsAt } : {}) } : {}), result: resultText }));
  if (exitCode === 3) {
    // Which tools were refused, so the person knows what to allow or do.
    const named = denials.map((denial) => `${denial?.tool_name ?? 'tool'}${denial?.tool_input?.command ? `(${String(denial.tool_input.command).slice(0, 120)})` : ''}`).join(', ');
    console.error(`requires human: Claude Code denied a tool permission${named ? `: ${named}` : ''}; do not retry or bypass permissions.`);
  }
  // The recorded program is gone or cannot run: every task would fail the same way.
  // A transient failure (EAGAIN, EMFILE, ENOMEM) is retried as usual.
  if (workerUnavailable) console.error(`requires human: cannot start Claude Code at ${binary} (${spawnError}); reinstall it or rerun loop-engineering-openclaw-manage --action upgrade with --claude-bin, then queue-resume and requeue.`);
  if (accessRejected) console.error('requires human: Claude Code API access was rejected (403); verify account or service access before requeueing. A locally logged-in status does not prove API access; this response alone does not prove an expired login.');
  if (loginNeeded) console.error('requires human: Claude Code is not logged in or its login expired; run claude as the service user and log in, then requeue.');
  if (exitCode && errorTail.length) console.error(errorTail.toString('utf8'));
  return exitCode;
}
