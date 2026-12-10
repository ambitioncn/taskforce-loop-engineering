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
  if (status === 529 || status === 503 || status === 502 || status === 500) return 'overloaded';
  if (status === 429) return 'rate_limited';
  if (value?.is_error === true && rateLimited) return 'usage_limit';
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
  let pending = '', value, terminals = 0, overflow = false, rateLimited = false, errorTail = Buffer.alloc(0);
  const decoder = new StringDecoder('utf8');
  const parseLine = (raw) => {
    const line = raw.replace(/^﻿/, '').trim();
    if (!line) return;
    // A line that is not an event (a warning) is not fatal: only events count.
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event?.type === 'result') { value = event; terminals++; }
    if (event?.type === 'rate_limit_event' && /reject|exceed|limit/i.test(JSON.stringify(event.rate_limit_info ?? event))) rateLimited = true;
  };
  // Logs are a convenience: a log that cannot be written never fails the run.
  for (const [name, stream] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
    if (!env.LOOP_WORKER_OUTPUT_PREFIX) continue;
    const log = createWriteStream(env.LOOP_WORKER_OUTPUT_PREFIX + '.' + name + '.log', { mode: 0o600, flags: 'a' });
    log.on('error', () => stream.unpipe(log));
    stream.pipe(log);
  }
  child.stdout.on('data', chunk => {
    if (overflow) return;
    pending += decoder.write(chunk);
    let end;
    while ((end = pending.indexOf('\n')) !== -1) {
      if (end > 2 * 1024 * 1024) { overflow = true; pending = ''; return; }
      parseLine(pending.slice(0, end)); pending = pending.slice(end + 1);
    }
    if (pending.length > 2 * 1024 * 1024) { pending = ''; overflow = true; }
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
  if (!overflow) parseLine(pending + decoder.end());
  // A background command finishing starts another turn with its own result:
  // the last result is the run's outcome.
  let exitCode = terminalCode(code, !overflow && terminals >= 1 ? value : null);
  const provider = !overflow ? providerInterruption(value, rateLimited) : null;
  if (provider && exitCode === 0) exitCode = 1;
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
    overflow, apiErrorStatus: value?.api_error_status ?? null,
    ...(provider ? { loopProviderInterruption: provider } : {}), result: resultText }));
  if (exitCode === 3) console.error('requires human: Claude Code denied a tool permission; do not retry or bypass permissions.');
  if (exitCode && errorTail.length) console.error(errorTail.toString('utf8'));
  return exitCode;
}
