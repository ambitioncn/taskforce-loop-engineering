// Regression tests for library-module safety: redaction coverage, runtime
// adapter continuation tokens, prototype-safe control-plane maps, source-impact
// re-baselining, outcome-step process groups and supervised-verification
// deadlines.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, chmod } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { redact } from '../lib/redaction.mjs';
import { defineRuntimeAdapter } from '../lib/runtime-adapter-sdk.mjs';
import { registerAgent, createTodo, inspectTodo, resolveOwnershipConflict, sendPeerMessage, claimTodo } from '../lib/todo-control-plane.mjs';
import { beginSourceImpact, finishSourceImpact } from '../lib/source-impact.mjs';
import { verifyOutcomes } from '../lib/business-outcomes.mjs';
import { startSupervisedVerification, supervisedStatus } from '../lib/supervised-verification.mjs';

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const temp = (prefix) => mkdtemp(path.join(os.tmpdir(), prefix));
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A reparented process may linger as an unreaped zombie in containers; it can
// no longer run, so it counts as dead.
async function processAlive(pid) {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !/^\d+ \(.*\) Z/.test(await readFile(`/proc/${pid}/stat`, 'utf8')); } catch { return true; }
}
async function waitFor(check, ms = 5000) {
  for (const until = Date.now() + ms; Date.now() < until; await delay(50)) if (await check()) return true;
  return check();
}

test('redaction masks credential keys and secret-shaped string values', () => {
  const ghp = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8';
  const out = redact({
    pwd: 'hunter2', auth: 'Bearer abc', key: 'sk-live-4eC39HqLyjWDarjtT1zdp7dc', openAIKey: 'opaque-value',
    token_value: 'opaque-value', refreshTokens: ['r1', 'r2'], github_pat: 'opaque-value',
    url: 'https://u:pass@h.example.com/path?access_token=abc&page=2',
    stderr: `curl failed: Authorization: Bearer ${ghp}`,
    endpoint: 'postgres://u:pw@h.example.com:5432/db',
    slack: 'posted with xoxb-123456789012-abcdefABCDEF', aws: 'used AKIAIOSFODNN7EXAMPLE'
  }, { sortKeys: true });
  const text = JSON.stringify(out);
  for (const secret of ['hunter2', 'abc"', 'sk-live', 'opaque-value', 'r1', 'pass@', 'access_token=abc', ghp, 'u:pw', 'xoxb-', 'AKIAIOSFODNN7EXAMPLE']) assert.ok(!text.includes(secret), `${secret} leaked: ${text}`);
  for (const key of ['pwd', 'auth', 'openAIKey', 'token_value', 'refreshTokens', 'github_pat']) assert.equal(out[key], '[REDACTED]', key);
  assert.match(out.url, /^https:\/\/\[REDACTED\]@h\.example\.com\/path\?access_token=\[REDACTED\]&page=2$/);
  assert.match(out.stderr, /^curl failed: Authorization: Bearer \[REDACTED\]$/);
  assert.equal(out.endpoint, 'postgres://[REDACTED]@h.example.com:5432/db');
  // Ordinary text, hashes and counters stay readable.
  const plain = {
    note: 'the token expired; refresh the token and retry', commit: 'f8eadc9a1b2c3d4e5f60718293a4b5c6d7e8f901',
    checksum: `sha256:${'ab'.repeat(32)}`, repo: 'https://github.com/example/repo', ssh: 'git@github.com:example/repo.git',
    max_tokens: 5, token_count: 3, fencing_token: 4, idempotency_key: 'effect-1', auth_mode: 'operator', task: 'task-sk-12345'
  };
  assert.deepEqual(redact(plain), plain);
});

test('runtime adapter continuation token round-trips to a transport that requires it', async () => {
  const issued = 'ct_live_7f3a9c1e5b';
  const transport = { async invoke(operation, payload) {
    if (operation === 'run.heartbeat') return { alive: true, continuationToken: issued };
    if (operation === 'run.continue' && payload.continuationToken !== issued) throw new Error('unknown continuation token');
    return { status: 'running' };
  } };
  const telemetry = []; transport.telemetry = (event) => telemetry.push(event);
  const adapter = defineRuntimeAdapter({ runtime: 'openclaw', capabilities: ['continuation'], transport });
  const beat = await adapter.heartbeat({ runId: 'run-1' });
  assert.equal(beat.continuationToken, issued);
  assert.equal((await adapter.continueRun({ runId: 'run-1', continuationToken: beat.continuationToken })).status, 'running');
  // Telemetry is a log: the token stays masked there.
  assert.ok(!JSON.stringify(telemetry).includes(issued));
  assert.equal(telemetry.find((event) => event.type === 'run.heartbeat').continuationToken, '[REDACTED]');
});

test('control-plane ids named after Object.prototype members are ordinary ids', async () => {
  const root = await temp('module-safety-cp-');
  const todo = (id) => ({ id, title: id, acceptance_contract: { checks: [] }, evidence_requirements: ['proof'] });
  await registerAgent(root, { id: 'worker', capabilities: [], authority_grants: ['*'], quota_grants: { default: 100 } });
  assert.equal(await inspectTodo(root, 'hasOwnProperty'), null);
  assert.equal((await createTodo(root, todo('constructor'))).id, 'constructor');
  assert.equal((await inspectTodo(root, 'constructor')).id, 'constructor');
  await createTodo(root, todo('task-1'));
  await assert.rejects(resolveOwnershipConflict(root, { todo_id: 'task-1', winner_agent_id: 'constructor', reason: 'test' }), /not registered/);
  await assert.rejects(sendPeerMessage(root, { from_agent_id: 'toString', to_agent_id: 'valueOf', todo_id: 'task-1', body: 'hello' }), /must be registered/);
  await assert.rejects(claimTodo(root, { agent_id: 'valueOf', todo_id: 'task-1' }), /Agent not registered/);
  assert.equal((await inspectTodo(root, 'task-1')).claim, null);
});

test('deleting a source-impact record cannot re-baseline an enrolled batch', async () => {
  const root = await temp('module-safety-si-');
  await mkdir(path.join(root, 'app')); await writeFile(path.join(root, 'app/source.js'), 'before');
  const scopes = { ui: { inputs: ['app'], verification_task_id: 'example-ui' } };
  const first = await beginSourceImpact(root, 'example', 'flow', 'run1', scopes);
  assert.deepEqual(first.state.required, []);
  await writeFile(path.join(root, 'app/source.js'), 'edited');
  await finishSourceImpact(root, first);
  await rm(path.join(root, 'runtime/loops/source-impact/example/flow.json'));
  await assert.rejects(beginSourceImpact(root, 'example', 'flow', 'run2', scopes), /previously enrolled.*re-baseline/);
  // First enrollment of a different batch still works.
  assert.deepEqual((await beginSourceImpact(root, 'example', 'other', 'run3', scopes)).state.required, []);
});

async function outcomeFixture(validator, timeoutMs) {
  const root = await temp('module-safety-bo-');
  for (const d of ['configs/loops/outcomes', 'sources', 'src']) await mkdir(path.join(root, d), { recursive: true });
  await writeFile(path.join(root, 'sources/terminal.json'), JSON.stringify({ terminalState: { accepted: false } }));
  await writeFile(path.join(root, 'sources/backlog.json'), JSON.stringify({ items: [{ id: 'req', required: true, status: 'planned' }] }));
  await writeFile(path.join(root, 'src/app.js'), 'v1');
  await writeFile(path.join(root, 'validator.mjs'), validator);
  const config = { task_id: 'fixture', inputs: ['src'], source_refs: { terminal: 'sources/terminal.json', backlog: 'sources/backlog.json' }, batches: [{ id: 'flow', criteria: ['c'], steps: [{ id: 'real', script: 'validator.mjs', script_sha256: sha(validator), argv: ['$NODE', path.join(root, 'validator.mjs')], cwd: 'src', timeout_ms: timeoutMs }] }] };
  await writeFile(path.join(root, 'configs/loops/outcomes/fixture.json'), JSON.stringify(config));
  return root;
}
// The validator leaves a grandchild in its process group that ignores SIGTERM.
const grandchildValidator = (afterSpawn) => `import {spawn} from 'node:child_process';import {writeFile} from 'node:fs/promises';
const g=spawn(process.execPath,['-e',"process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:'ignore'});
await writeFile(process.env.LOOP_OUTCOME_DIR+'/../../grandchild.pid',String(g.pid));await new Promise(r=>setTimeout(r,300));
${afterSpawn}`;
const validatorOutput = `await writeFile(process.env.LOOP_OUTCOME_DIR+'/a.bin','x');await writeFile(process.env.LOOP_OUTCOME_OUTPUT,JSON.stringify({checks:{c:true},artifacts:['a.bin']}));process.exit(0);`;
const grandchildPid = async (root) => Number(await readFile(path.join(root, 'runtime/loops/business-outcomes/fixture/grandchild.pid'), 'utf8'));

test('outcome step kills its process group after a normal exit', async () => {
  const root = await outcomeFixture(grandchildValidator(validatorOutput), 10000);
  await verifyOutcomes(root, 'fixture', 'flow');
  const pid = await grandchildPid(root);
  try { assert.equal(await processAlive(pid), false, 'validator grandchild survived the step'); } finally { try { process.kill(pid, 'SIGKILL'); } catch {} }
});

test('outcome step kills a SIGTERM-ignoring grandchild after a timeout', async () => {
  const root = await outcomeFixture(grandchildValidator('setInterval(()=>{},1000);'), 800);
  const result = await verifyOutcomes(root, 'fixture', 'flow');
  assert.equal(result.ok, false);
  const pid = await grandchildPid(root);
  try { assert.equal(await waitFor(async () => !(await processAlive(pid)), 3000), true, 'validator grandchild survived the timeout'); } finally { try { process.kill(pid, 'SIGKILL'); } catch {} }
});

test('outcome step process group does not survive the runner being stopped', async () => {
  const root = await outcomeFixture(grandchildValidator('setInterval(()=>{},1000);'), 60000);
  const lib = new URL('../lib/business-outcomes.mjs', import.meta.url).href;
  const runner = spawn(process.execPath, ['--input-type=module', '-e', `const {verifyOutcomes}=await import(${JSON.stringify(lib)});await verifyOutcomes(${JSON.stringify(root)},'fixture','flow');`], { stdio: 'ignore' });
  const pidFile = path.join(root, 'runtime/loops/business-outcomes/fixture/grandchild.pid');
  assert.ok(await waitFor(async () => { try { return Boolean(await readFile(pidFile, 'utf8')); } catch { return false; } }, 10000), 'step never started');
  const pid = await grandchildPid(root);
  const exited = new Promise((resolve) => runner.once('exit', resolve));
  runner.kill('SIGTERM'); await exited;
  try { assert.equal(await waitFor(async () => !(await processAlive(pid)), 3000), true, 'validator grandchild outlived the runner'); } finally { try { process.kill(pid, 'SIGKILL'); } catch {} }
});

// Fake systemd tools on PATH: systemd-run records its argv; systemctl answers
// is-active with $FAKE_UNIT_STATE ("unreachable" mimics no user manager).
async function fakeSystemd() {
  const bin = await temp('module-safety-bin-');
  await writeFile(path.join(bin, 'systemd-run'), '#!/bin/sh\nprintf "%s\\n" "$@" > "$FAKE_SYSTEMD_ARGS"\n');
  await writeFile(path.join(bin, 'systemctl'), '#!/bin/sh\ncase "$FAKE_UNIT_STATE" in active) echo active; exit 0;; unreachable) echo "Failed to connect to bus" >&2; exit 1;; *) echo "$FAKE_UNIT_STATE"; exit 3;; esac\n');
  await chmod(path.join(bin, 'systemd-run'), 0o755); await chmod(path.join(bin, 'systemctl'), 0o755);
  return bin;
}
async function withFakeSystemd(state, fn) {
  const bin = await fakeSystemd(); const saved = { PATH: process.env.PATH, FAKE_UNIT_STATE: process.env.FAKE_UNIT_STATE, FAKE_SYSTEMD_ARGS: process.env.FAKE_SYSTEMD_ARGS };
  Object.assign(process.env, { PATH: `${bin}${path.delimiter}${process.env.PATH}`, FAKE_UNIT_STATE: state, FAKE_SYSTEMD_ARGS: path.join(bin, 'args.txt') });
  try { return await fn(path.join(bin, 'args.txt')); }
  finally { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}
async function suiteFixture(timeoutMs = 600000) {
  const root = await temp('module-safety-sv-');
  await mkdir(path.join(root, 'app')); await mkdir(path.join(root, 'configs/loops/verifications'), { recursive: true });
  const script = `import{writeFile}from'node:fs/promises';await writeFile(process.env.LOOP_VERIFICATION_OUTPUT,'{}');`;
  await writeFile(path.join(root, 'app/check.mjs'), script);
  const config = { task_id: 'suite', cwd: 'app', argv: ['$NODE', 'check.mjs'], script: 'app/check.mjs', script_sha256: sha(script), inputs: ['app'], batches: ['flow'], criteria: ['full'], timeout_ms: timeoutMs };
  await writeFile(path.join(root, 'configs/loops/verifications/suite.json'), JSON.stringify(config));
  return { root, config };
}
async function runningReceipt(root, config, extra = {}) {
  const dir = path.join(root, 'runtime/loops/verifications/suite/attempt'); await mkdir(dir, { recursive: true });
  const receipt = path.join(dir, 'receipt.json');
  await writeFile(receipt, JSON.stringify({ root, task_id: 'suite', unit: 'loop-verify-test', config, dir, receipt, started_at: new Date().toISOString(), status: 'running', ...extra }));
  await writeFile(path.join(root, 'runtime/loops/verifications/suite/latest.json'), JSON.stringify({ receipt: path.relative(root, receipt) }));
}

test('supervised verification RuntimeMaxSec leaves headroom beyond prepare and suite budgets', async () => {
  const { root, config } = await suiteFixture();
  await withFakeSystemd('active', async (argsFile) => {
    const started = await startSupervisedVerification(root, 'suite');
    assert.equal(started.status, 'running');
    const max = Number((await readFile(argsFile, 'utf8')).match(/RuntimeMaxSec=(\d+)/)[1]);
    const worstCommandSec = (120000 + 2000 + config.timeout_ms + 2000) / 1000;
    assert.ok(max - worstCommandSec >= 60, `RuntimeMaxSec ${max} leaves only ${max - worstCommandSec}s outside commands`);
  });
});

test('a running receipt whose unit ended or whose deadline passed is reported stale', async () => {
  const { root, config } = await suiteFixture();
  await runningReceipt(root, config);
  await withFakeSystemd('active', async () => assert.equal((await supervisedStatus(root, 'suite')).status, 'running'));
  await withFakeSystemd('unreachable', async () => assert.equal((await supervisedStatus(root, 'suite')).status, 'running'));
  await withFakeSystemd('inactive', async () => {
    const status = await supervisedStatus(root, 'suite');
    assert.equal(status.ok, false); assert.equal(status.status, 'failed_or_stale');
  });
  await runningReceipt(root, config, { started_at: new Date(Date.now() - 2 * 86400000).toISOString() });
  await withFakeSystemd('unreachable', async () => {
    const status = await supervisedStatus(root, 'suite');
    assert.equal(status.ok, false); assert.equal(status.status, 'failed_or_stale');
  });
});
