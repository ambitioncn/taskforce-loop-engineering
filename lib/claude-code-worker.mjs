import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { createWriteStream } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { finished } from 'node:stream/promises';

// A zero CLI exit is insufficient: Claude can return is_error or permission
// denials with exit 0. Do not parse prose to infer successful execution.
export function terminalCode(code, value) {
  if (code !== 0) return code || 1;
  if (value?.type !== 'result' || value.subtype !== 'success' || value.is_error !== false) return 1;
  if (!Array.isArray(value.permission_denials)) return 1;
  return value.permission_denials.length ? 3 : 0;
}

export async function runClaudeWorker({ prompt, cwd, env = process.env, binary = env.LOOP_CLAUDE_BIN || 'claude' }) {
  const args = ['--print', '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
    '--permission-mode', 'dontAsk', '--allowedTools', 'Read,Edit,Write,Glob,Grep,Bash',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'];
  // No implicit model fallback, permission bypass, or credential overrides.
  if (env.LOOP_CLAUDE_MODEL) args.push('--model', env.LOOP_CLAUDE_MODEL);
  const child = spawn(binary, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
  let pending = '', value, terminals = 0, overflow = false, errorTail = Buffer.alloc(0);
  const decoder = new StringDecoder('utf8');
  const parseLine = line => {
    if (!line.trim()) return;
    try { const event = JSON.parse(line); if (event.type === 'result') { value = event; terminals++; } } catch { overflow = true; }
  };
  const logs = [];
  for (const [name, stream] of [['stdout', child.stdout], ['stderr', child.stderr]]) {
    if (env.LOOP_WORKER_OUTPUT_PREFIX) {
      const log = createWriteStream(env.LOOP_WORKER_OUTPUT_PREFIX + '.' + name + '.log', { mode: 0o600, flags: 'wx' });
      stream.pipe(log);
      logs.push(finished(log).catch(error => error));
    }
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
  const logErrors = (await Promise.all(logs)).filter(Boolean);
  if (logErrors.length) throw logErrors[0];
  if (!overflow) parseLine(pending + decoder.end());
  const exitCode = terminalCode(code, !overflow && terminals === 1 ? value : null);
  // Claude cumulative token usage is not last-prompt context consumption.
  // Unknown is preferable to inventing a window size or triggering rotation.
  if (env.LOOP_CONTEXT_USAGE_FILE) await writeFile(env.LOOP_CONTEXT_USAGE_FILE, JSON.stringify({
    version: 1, taskId: env.LOOP_TASK_ID, runId: env.LOOP_RUN_ID,
    generation: Number(env.LOOP_SESSION_GENERATION || 0), attempt: Number(env.LOOP_ATTEMPT || 1), usage: null
  }) + '\n', { mode: 0o600 });
  console.log(JSON.stringify({ runtime: 'claude-code', exitCode, cliExitCode: code,
    subtype: value?.subtype ?? null, is_error: value?.is_error ?? null,
    permissionDenials: value?.permission_denials?.length ?? null, spawnError: spawnError ?? null,
    overflow, result: typeof value?.result === 'string' ? value.result.slice(-8192) : null }));
  if (exitCode === 3) console.error('requires human: Claude Code denied a tool permission; do not retry or bypass permissions.');
  if (exitCode && errorTail.length) console.error(errorTail.toString('utf8'));
  return exitCode;
}
