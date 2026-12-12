import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, chmod } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runClaudeWorker, terminalCode } from '../lib/claude-code-worker.mjs';

test('terminal boundary fails closed for malformed, error, denied and signaled results', () => {
  const success = { type: 'result', subtype: 'success', is_error: false, permission_denials: [] };
  assert.equal(terminalCode(0, success), 0);
  for (const value of [null, {}, { ...success, subtype: 'error_max_turns' }, { ...success, is_error: true }, { ...success, permission_denials: undefined }]) assert.notEqual(terminalCode(0, value), 0);
  assert.equal(terminalCode(0, { ...success, permission_denials: [{}] }), 3);
  assert.notEqual(terminalCode(null, success), 0);
  assert.equal(terminalCode(7, success), 7);
});

test('real process transport sends prompt on stdin, preserves env, records unknown context', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loop-claude-'));
  const binary = path.join(dir, 'mock-claude');
  await writeFile(binary, '#!/usr/bin/env node\nlet s="";for await(const x of process.stdin)s+=x;(await import("node:fs")).writeFileSync(process.env.PROBE,JSON.stringify({args:process.argv.slice(2),prompt:s,run:process.env.LOOP_RUN_ID}));console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,permission_denials:[],result:"ok"}));\n');
  await chmod(binary, 0o700);
  const env = { ...process.env, PROBE: path.join(dir, 'probe'), LOOP_RUN_ID: 'run1', LOOP_TASK_ID: 'task1', LOOP_CLAUDE_MODEL: 'opus', LOOP_CONTEXT_USAGE_FILE: path.join(dir, 'usage'), LOOP_WORKER_OUTPUT_PREFIX: path.join(dir, 'output') };
  assert.equal(await runClaudeWorker({ binary, prompt: 'task $(not-shell)', cwd: dir, env }), 0);
  const probe = JSON.parse(await readFile(env.PROBE));
  assert.equal(probe.prompt, 'task $(not-shell)');
  assert.equal(probe.run, 'run1');
  assert.ok(!probe.args.includes(probe.prompt));
  assert.ok(probe.args.includes('--no-session-persistence'));
  assert.ok(!probe.args.includes('--dangerously-skip-permissions'));
  // Only the worker's tools are shown, and only the operator's user settings load.
  assert.equal(probe.args[probe.args.indexOf('--tools') + 1], 'Read,Edit,Write,Glob,Grep,Bash');
  assert.equal(probe.args[probe.args.indexOf('--setting-sources') + 1], 'user');
  assert.equal(JSON.parse(await readFile(env.LOOP_CONTEXT_USAGE_FILE)).usage, null);
  // A program that cannot start asks a person: every task would fail the same way.
  const error = console.error; const log = console.log; const err = [];
  console.error = (line) => err.push(String(line)); console.log = () => {};
  try { assert.equal(await runClaudeWorker({ binary: path.join(dir, 'missing'), prompt: 'x', cwd: dir, env: {} }), 1); }
  finally { console.error = error; console.log = log; }
  assert.match(err.join('\n'), /requires human: cannot start Claude Code .*ENOENT/);
});

test('stream parser: many bounded events, a later turn\'s result, stray non-JSON lines, a BOM and a single oversized event are fine', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loop-claude-stream-'));
  const binary = path.join(dir, 'mock.mjs');
  await writeFile(binary, `#!/usr/bin/env node
for await(const _ of process.stdin){}
const r=JSON.stringify({type:'result',subtype:'success',is_error:false,permission_denials:[],result:'完成'});
if(process.env.MODE==='events')for(let i=0;i<500;i++)console.log(JSON.stringify({type:'assistant',text:'x'.repeat(5000)}));
if(process.env.MODE==='large')console.log(JSON.stringify({type:'assistant',text:'x'.repeat(2100000)}));
if(process.env.MODE==='duplicate')console.log(r);
if(process.env.MODE==='noise')console.log('\\uFEFFwarning: not json');
process.stdout.write(r.slice(0,-2));setTimeout(()=>process.stdout.write(r.slice(-2)+'\\n'),5);
`);
  await chmod(binary,0o700);
  for (const [MODE, expected] of [['events', 0], ['duplicate', 0], ['noise', 0], ['large', 0]]) assert.equal(await runClaudeWorker({binary,prompt:'fixture',cwd:dir,env:{...process.env,MODE}}),expected);
});

test('a provider error is reported as an interruption; an existing log file does not fail the run', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loop-claude-provider-'));
  const binary = path.join(dir, 'mock.mjs');
  await writeFile(binary, `#!/usr/bin/env node
for await (const _ of process.stdin) {}
if (process.env.MODE === 'overloaded') {
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, api_error_status: 529, permission_denials: [], result: 'API Error: Repeated 529 Overloaded errors' }));
  process.exit(1);
}
if (process.env.MODE === 'limit') {
  console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, permission_denials: [], result: "You've hit your limit" }));
  process.exit(1);
}
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, permission_denials: [], result: 'ok' }));
`);
  await chmod(binary, 0o700);
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    assert.equal(await runClaudeWorker({ binary, prompt: 'x', cwd: dir, env: { ...process.env, MODE: 'overloaded' } }), 1);
    assert.equal(await runClaudeWorker({ binary, prompt: 'x', cwd: dir, env: { ...process.env, MODE: 'limit' } }), 1);
    const prefix = path.join(dir, 'out');
    await writeFile(prefix + '.stdout.log', 'earlier\n');
    assert.equal(await runClaudeWorker({ binary, prompt: 'x', cwd: dir, env: { ...process.env, MODE: 'ok', LOOP_WORKER_OUTPUT_PREFIX: prefix } }), 0);
  } finally { console.log = original; }
  assert.equal(JSON.parse(lines[0]).loopProviderInterruption, 'overloaded');
  assert.equal(JSON.parse(lines[1]).loopProviderInterruption, 'usage_limit');
  const { dispatchFailureClassification } = await import('../lib/dispatch-classification.mjs');
  const classification = dispatchFailureClassification({ exitCode: 1, stdout: lines[0], stderr: '' }, {});
  assert.equal(classification.recoverableRuntime, true);
  assert.equal(classification.category, 'provider_overloaded');
});

test('routine rate-limit events and other API errors are not usage limits; an earlier refusal counts; a log that cannot open does not stall', async () => {
  const { providerInterruption } = await import('../lib/claude-code-worker.mjs');
  // Only a rejected rate limit with an error result and no other API status.
  assert.equal(providerInterruption({ is_error: true, subtype: 'error_max_turns' }, false), null);
  assert.equal(providerInterruption({ is_error: true, api_error_status: 404 }, true), null);
  assert.equal(providerInterruption({ is_error: true, subtype: 'success' }, true), 'usage_limit');
  // Without the usage-limit shape, a rejected rate limit is not a usage limit.
  assert.equal(providerInterruption({ is_error: true }, true), null);
  assert.equal(providerInterruption({ is_error: true, subtype: 'error_max_turns' }, true), null);
  assert.equal(providerInterruption({ is_error: true, subtype: 'error_during_execution' }, true), null);
  assert.equal(providerInterruption({ is_error: true, api_error_status: 529 }, false), 'overloaded');
  assert.equal(providerInterruption({ is_error: true, api_error_status: 502 }, false), 'unavailable');
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loop-claude-events-'));
  const binary = path.join(dir, 'mock.mjs');
  await writeFile(binary, `#!/usr/bin/env node
for await (const _ of process.stdin) {}
const ok = { type: 'result', subtype: 'success', is_error: false, permission_denials: [], result: 'ok' };
if (process.env.MODE === 'allowed') {
  console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour' } }));
  console.log(JSON.stringify({ type: 'result', subtype: 'error_max_turns', is_error: true, permission_denials: [], result: 'max turns' }));
  process.exit(1);
}
if (process.env.MODE === 'denied-then-ok') console.log(JSON.stringify({ ...ok, permission_denials: [{ tool_name: 'Bash' }] }));
if (process.env.MODE === 'big') process.stdout.write('x'.repeat(4 * 1024 * 1024) + '\\n');
console.log(JSON.stringify(ok));
`);
  await chmod(binary, 0o700);
  const lines = [];
  const original = console.log;
  console.log = (line) => lines.push(String(line));
  try {
    assert.equal(await runClaudeWorker({ binary, prompt: 'x', cwd: dir, env: { ...process.env, MODE: 'allowed' } }), 1);
    assert.equal(await runClaudeWorker({ binary, prompt: 'x', cwd: dir, env: { ...process.env, MODE: 'denied-then-ok' } }), 3);
    const started = Date.now();
    await runClaudeWorker({ binary, prompt: 'x', cwd: dir, env: { ...process.env, MODE: 'big', LOOP_WORKER_OUTPUT_PREFIX: path.join(dir, 'missing-dir', 'out') } });
    assert.ok(Date.now() - started < 10_000, 'a log that cannot open does not stall the worker');
  } finally { console.log = original; }
  assert.equal(JSON.parse(lines[0]).loopProviderInterruption, undefined, 'an allowed rate-limit event is routine');
});

test('an expired login and a refused tool say what a person should do; a usage limit carries its reset time', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loop-claude-human-'));
  const binary = path.join(dir, 'mock.mjs');
  await writeFile(binary, `#!/usr/bin/env node
for await (const _ of process.stdin) {}
if (process.env.MODE === 'login') { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, api_error_status: 401, permission_denials: [], result: 'Invalid API key · Please run /login' })); process.exit(1); }
if (process.env.MODE === 'denied') { console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, permission_denials: [{ tool_name: 'Bash', tool_input: { command: 'git push origin main' } }], result: 'done' })); process.exit(0); }
console.log(JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: 1900000000 } }));
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, permission_denials: [], result: "You've hit your limit" }));
process.exit(1);
`);
  await chmod(binary, 0o700);
  const out = []; const err = [];
  const [log, error] = [console.log, console.error];
  console.log = (line) => out.push(String(line)); console.error = (line) => err.push(String(line));
  try {
    assert.equal(await runClaudeWorker({ binary, prompt: 'x', cwd: dir, env: { ...process.env, MODE: 'login' } }), 1);
    assert.equal(await runClaudeWorker({ binary, prompt: 'x', cwd: dir, env: { ...process.env, MODE: 'denied' } }), 3);
    assert.equal(await runClaudeWorker({ binary, prompt: 'x', cwd: dir, env: { ...process.env, MODE: 'limit' } }), 1);
  } finally { console.log = log; console.error = error; }
  assert.match(err.join('\n'), /requires human: Claude Code is not logged in/);
  assert.match(err.join('\n'), /denied a tool permission: Bash\(git push origin main\)/);
  assert.equal(JSON.parse(out[2]).loopProviderResetAt, new Date(1900000000 * 1000).toISOString());
});


test('a generic 403 is access rejection, not proof of an expired login; an explicit login request stays gated', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'loop-claude-403-'));
  const binary = path.join(dir, 'mock.mjs');
  await writeFile(binary, `#!/usr/bin/env node
for await (const _ of process.stdin) {}
console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: true, api_error_status: 403, permission_denials: [], result: process.env.MODE === 'explicit-login' ? 'Please run /login' : 'Failed to authenticate. API Error: 403 Request not allowed' }));
process.exit(1);
`);
  await chmod(binary, 0o700);
  const out = []; const err = [];
  const [log, error] = [console.log, console.error];
  console.log = line => out.push(String(line)); console.error = line => err.push(String(line));
  try {
    assert.equal(await runClaudeWorker({ binary, prompt: 'x', cwd: dir, env: { ...process.env, MODE: 'generic' } }), 1);
    assert.equal(JSON.parse(out.at(-1)).apiAccessRejected, true);
    assert.equal(JSON.parse(out.at(-1)).apiErrorStatus, 403);
    assert.equal(JSON.parse(out.at(-1)).loopProviderInterruption, undefined);
    assert.match(err.join(' '), /requires human: Claude Code API access was rejected/);
    assert.doesNotMatch(err.join(' '), /is not logged in or its login expired/);
    err.length = 0;
    assert.equal(await runClaudeWorker({ binary, prompt: 'x', cwd: dir, env: { ...process.env, MODE: 'explicit-login' } }), 1);
    assert.match(err.join(' '), /requires human: Claude Code is not logged in/);
    assert.equal(JSON.parse(out.at(-1)).apiAccessRejected, undefined);
  } finally { console.log = log; console.error = error; }
});
