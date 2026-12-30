#!/usr/bin/env node
// CLI behaviour regressions: queue config inference for revision commands,
// fresh goal review revisions, unknown-flag rejection, exit codes for refused
// todo/action operations, --now parsing, the generated revision CI command and
// reading a human-input secret without putting it in argv.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/loop-engineering.mjs', import.meta.url));
const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

function run(args, options = {}) {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', input: options.input ?? '', timeout: 60_000 });
  return { code: result.status, stdout: result.stdout, stderr: result.stderr };
}
function json(result) {
  assert.equal(result.code, 0, `expected exit 0, got ${result.code}: ${result.stderr}`);
  return JSON.parse(result.stdout);
}
const tempRoot = (label) => mkdtemp(path.join(tmpdir(), `cli-behaviour-${label}-`));
const writeJsonFile = async (file, value) => { await mkdir(path.dirname(file), { recursive: true }); await writeFile(file, `${JSON.stringify(value)}\n`); };

// A failed task that already used one revision round, in a queue whose own
// config allows only one.
async function revisionFixture() {
  const root = await tempRoot('revision');
  const queueDir = path.join(root, 'runtime', 'loops', 'q1');
  await writeJsonFile(path.join(root, 'configs', 'loops', 'queues', 'q1.json'), { queue: 'q1', revisionPolicy: { maxRevisionRounds: 1 } });
  await writeJsonFile(path.join(queueDir, 'failed', 't1.json'), { id: 't1', title: 'T', body: 'do it', revisionRound: 1, runPath: 'runtime/loops/q1/runs/r1.json' });
  await writeJsonFile(path.join(queueDir, 'runs', 'r1.json'), { finalJudgement: { outcome: 'needs_revision' }, revisionRequest: { path: 'runtime/loops/q1/runs/rr.json' } });
  await writeJsonFile(path.join(queueDir, 'runs', 'rr.json'), { revision_goals: [{ checkpoint_id: 'c1', check: 'npm test' }] });
  return root;
}

test('queue-revision-plan without --config applies configs/loops/queues/<queue>.json', async () => {
  const root = await revisionFixture();
  const result = run(['queue-revision-plan', '--root', root, '--queue', 'q1', '--task-id', 't1', '--json']);
  assert.equal(result.code, 2, result.stderr);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.revisionPolicyGuard.allowed, false);
  assert.match(plan.revisionPolicyGuard.reasons.join(';'), /exceeds maxRevisionRounds 1/);
});

test('queue-revision-next without --config is blocked by the queue revisionPolicy', async () => {
  const root = await revisionFixture();
  const result = run(['queue-revision-next', '--root', root, '--queue', 'q1', '--task-id', 't1', '--strategy', 'Strategy: change approach', '--json']);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /exceeds maxRevisionRounds 1/);
  assert.deepEqual(await readdir(path.join(root, 'runtime', 'loops', 'q1', 'inbox')).catch(() => []), []);
});

test('review records a new decision after a different one; an exact repeat stays idempotent', async () => {
  const root = await tempRoot('review');
  json(run(['init', '--root', root, '--id', 'g1', '--goal', 'demo goal for review']));
  const review = (decision, reason) => json(run(['review', '--root', root, '--id', 'g1', '--decision', decision, '--reason', reason]));
  assert.equal(review('revise', 'first').receipts.length, 1);
  assert.equal(review('accept', 'ok').receipts.length, 1);
  const second = review('revise', 'second');
  assert.equal(second.receipts.length, 1, 'revise after accept must be recorded, not replayed');
  assert.equal(second.state.status, 'revision_pending');
  const reasons = Object.values(second.state.applied_effects).map((entry) => entry.effect.payload.reason);
  assert.ok(reasons.includes('second'), `new reason lost: ${reasons}`);
  const repeat = review('revise', 'second');
  assert.equal(repeat.receipts.length, 0);
  assert.equal(repeat.replayed, 1);
  const explicit = json(run(['review', '--root', root, '--id', 'g1', '--decision', 'accept', '--reason', 'ok', '--revision', '7']));
  assert.ok(explicit.state.applied_effects['review:accept:7']);
  assert.notEqual(run(['review', '--root', root, '--id', 'g1', '--decision', 'accept', '--revision', '-1']).code, 0);
});

test('unknown flags are rejected instead of becoming ignored positionals', async () => {
  const root = await tempRoot('flags');
  for (const title of ['t1', 't2', 't3']) json(run(['enqueue', '--root', root, '--queue', 'q', '--title', title, '--task', `body ${title}`, '--json']));
  const typo = run(['run-queue-drain', '--root', root, '--queue', 'q', '--dispatcher', 'true', '--max-task', '1', '--json']);
  assert.equal(typo.code, 1);
  assert.match(typo.stderr, /Unknown flag: --max-task/);
  assert.equal((await readdir(path.join(root, 'runtime', 'loops', 'q', 'inbox'))).length, 3, 'no task may run on a mistyped flag');
  const inline = run(['queue-status', `--root=${root}`, '--queue', 'q']);
  assert.equal(inline.code, 1);
  assert.match(inline.stderr, /Unknown flag: --root=.*--root <value>/);
  // Known flags, -h and the command positional keep working.
  json(run(['queue-status', '--root', root, '--queue', 'q', '--json']));
  assert.equal(run(['-h']).code, 0);
});

test('every flag shown in HELP is accepted by the parser', async () => {
  const parser = await readFile(new URL('../lib/cli/args.mjs', import.meta.url), 'utf8');
  const known = new Set([...parser.matchAll(/a === '(--[a-z0-9-]+)'/g)].map((match) => match[1]));
  const help = run(['--help']).stdout;
  const shown = new Set([...help.matchAll(/(?<![\w-])(--[a-z][a-z0-9-]*)/g)].map((match) => match[1]));
  assert.ok(shown.size > 50);
  assert.deepEqual([...shown].filter((flag) => !known.has(flag)), []);
});

async function controlPlane() {
  const root = await tempRoot('todo');
  json(run(['agent-register', '--root', root, '--agent-json', JSON.stringify({ id: 'a1', capabilities: ['x'], authority_grants: ['local'], max_concurrent: 5 })]));
  return root;
}
const todoJson = (id) => JSON.stringify({ id, title: id, required_capabilities: ['x'], acceptance_contract: { checks: [] }, evidence_requirements: ['proof'] });

test('todo-claim exits nonzero when nothing is claimed; success and queries exit 0', async () => {
  const root = await controlPlane();
  const refused = run(['todo-claim', '--root', root, '--agent-id', 'a1']);
  assert.notEqual(refused.code, 0, 'a refused claim must not exit 0');
  assert.equal(JSON.parse(refused.stdout).claimed, false);
  json(run(['todo-create', '--root', root, '--todo-json', todoJson('t1')]));
  assert.equal(json(run(['todo-claim', '--root', root, '--agent-id', 'a1'])).claimed, true);
  json(run(['todo-list', '--root', root]));
  json(run(['todo-match', '--root', root]));
  json(run(['team-workbench', '--root', root]));
});

test('action-claim/settle exit nonzero when refused; duplicates of a done operation exit 0', async () => {
  const root = await tempRoot('action');
  const reserve = ['action-reserve', '--root', root, '--idempotency-key', 'k1', '--kind', 'paid_api', '--authorization-scope', 's', '--request-json', '{}'];
  assert.equal(json(run(reserve)).created, true);
  assert.equal(json(run(reserve)).duplicate, true);
  assert.equal(json(run(['action-claim', '--root', root, '--idempotency-key', 'k1', '--owner', 'w1'])).claimed, true);
  const busy = run(['action-claim', '--root', root, '--idempotency-key', 'k1', '--owner', 'w2']);
  assert.notEqual(busy.code, 0);
  assert.equal(JSON.parse(busy.stdout).reason, 'lease_active');
  assert.equal(json(run(['action-settle', '--root', root, '--idempotency-key', 'k1', '--fencing-token', '1'])).settled, true);
  assert.equal(json(run(['action-settle', '--root', root, '--idempotency-key', 'k1', '--fencing-token', '1'])).duplicate, true);
  const terminal = run(['action-claim', '--root', root, '--idempotency-key', 'k1', '--owner', 'w3']);
  assert.notEqual(terminal.code, 0);
  json(run(['action-inspect', '--root', root, '--idempotency-key', 'k1']));
});

test('--now accepts ISO timestamps and epoch milliseconds for todo-recover and team-workbench', async () => {
  const root = await controlPlane();
  json(run(['todo-create', '--root', root, '--todo-json', todoJson('t1')]));
  json(run(['todo-claim', '--root', root, '--agent-id', 'a1', '--lease-ms', '60000']));
  const workbench = json(run(['team-workbench', '--root', root, '--now', '2099-01-01T00:00:00Z']));
  assert.equal(workbench.generated_at, '2099-01-01T00:00:00.000Z');
  assert.deepEqual(workbench.governance.orphan_candidates, ['t1']);
  // Before the lease expires nothing is recovered (NaN used to recover everything).
  assert.equal(json(run(['todo-recover', '--root', root, '--now', new Date(Date.now() - 1000).toISOString()])).recovered, 0);
  const recovered = json(run(['todo-recover', '--root', root, '--now', '2099-01-01T00:00:00Z']));
  assert.equal(recovered.recovered, 1);
  assert.equal(recovered.results[0].outcome, 'runnable');
  assert.equal(json(run(['team-workbench', '--root', root, '--now', String(Date.parse('2099-01-01T00:00:00Z'))])).generated_at, '2099-01-01T00:00:00.000Z');
  const bad = run(['team-workbench', '--root', root, '--now', 'not-a-time']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /--now must be an ISO timestamp or epoch milliseconds/);
});

test('generated revision CI workflow invokes the published package, not a source checkout path', async () => {
  const root = await tempRoot('ci');
  json(run(['queue-revision-ci-workflow-template', '--root', root, '--queue', 'q', '--output', '.github/workflows/loop-revision-ci.yml', '--json']));
  const workflow = await readFile(path.join(root, '.github', 'workflows', 'loop-revision-ci.yml'), 'utf8');
  assert.doesNotMatch(workflow, /packages\/loop-engineering/);
  const invocations = workflow.split('\n').filter((line) => /queue-revision-ci-(bootstrap|check) \\$/.test(line));
  assert.equal(invocations.length, 3);
  for (const line of invocations) {
    assert.match(line, new RegExp(`npx --yes -p ${packageJson.name}@${packageJson.version.replaceAll('.', '\\.')} loop-engineering `));
  }
  assert.ok(packageJson.bin['loop-engineering']);
});

async function humanInputFixture(gates) {
  const root = await tempRoot('human-input');
  for (const gate of gates) {
    await writeJsonFile(path.join(root, 'runtime', 'loops', 'q', 'human-input', 'gates', `${gate}.cp1.json`), { gate_id: `${gate}:cp1`, status: 'waiting_for_human', request: 'Enter the OTP' });
    // A reply is only accepted for a task that still exists.
    await writeJsonFile(path.join(root, 'runtime', 'loops', 'q', 'waiting', `${gate}.json`), { id: gate, status: 'waiting_for_human', waitingGateId: `${gate}:cp1` });
  }
  return root;
}
async function storedSecret(root, gate) {
  const dir = path.join(root, 'runtime', 'loops', 'q', 'human-input', 'secrets');
  const file = (await readdir(dir)).find((name) => name.startsWith(`${gate}.cp1.`));
  return readFile(path.join(dir, file), 'utf8');
}

test('queue-human-input-resolve reads a secret from stdin or an owner-only file', async () => {
  const root = await humanInputFixture(['t1', 't2', 't3']);
  const fromStdin = json(run(['queue-human-input-resolve', '--root', root, '--queue', 'q', '--gate-id', 't1:cp1', '--input-stdin', '--secret-input', '--json'], { input: '424242\n' }));
  assert.equal(fromStdin.gate.secret_received, true);
  assert.equal(await storedSecret(root, 't1'), '424242');
  const secretFile = path.join(root, 'otp.txt');
  await writeFile(secretFile, '515151\n');
  await chmod(secretFile, 0o644);
  const exposed = run(['queue-human-input-resolve', '--root', root, '--queue', 'q', '--gate-id', 't2:cp1', '--input-file', secretFile, '--json']);
  assert.equal(exposed.code, 1);
  assert.match(exposed.stderr, /accessible by group or others/);
  await chmod(secretFile, 0o600);
  json(run(['queue-human-input-resolve', '--root', root, '--queue', 'q', '--gate-id', 't2:cp1', '--input-file', secretFile, '--json']));
  assert.equal(await storedSecret(root, 't2'), '515151');
  const both = run(['queue-human-input-resolve', '--root', root, '--queue', 'q', '--gate-id', 't3:cp1', '--input', 'x', '--input-stdin']);
  assert.equal(both.code, 1);
  assert.match(both.stderr, /only one of --input, --input-file and --input-stdin/);
  json(run(['queue-human-input-resolve', '--root', root, '--queue', 'q', '--gate-id', 't3:cp1', '--input', '999', '--json']));
  assert.match(run(['--help']).stdout, /--input-stdin/);
});

test('queue-revision-ci-bootstrap reports the files it wrote, and its CI command runs', async () => {
  const root = await tempRoot('bootstrap');
  const result = run(['queue-revision-ci-bootstrap', '--root', root, '--queue', 'q', '--output-dir', 'ci']);
  assert.equal(result.code, 0, result.stderr);
  for (const [label, file] of Object.entries({
    review: 'action-list.json', 'apply report': 'apply-report.json', 'audit chain': 'audit-chain.json',
    'drift report': 'drift-report.md', baseline: 'previous-audit.json', manifest: 'bootstrap.json'
  })) {
    assert.ok(result.stdout.includes(`  ${label}: ${path.join('ci', file)}\n`), `${label}\n${result.stdout}`);
    await readFile(path.join(root, 'ci', file));
  }
  const command = result.stdout.match(/ci command: loop-engineering (.*)/)[1].split(' ');
  // The report files exist already, so checking again needs --force.
  assert.equal(run([...command, '--root', root, '--force']).code, 0);
});
