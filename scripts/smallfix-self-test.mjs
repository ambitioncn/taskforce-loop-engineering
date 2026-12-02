#!/usr/bin/env node
// Regression tests for the round-5 smaller fixes: duplicate effect keys in
// one kernel transaction, absent (undefined) values and leftover payload
// files in the execution ledger, stray positional or dash-mangled CLI
// arguments, and shared-queue advice from the Hermes doctor and the OpenClaw
// manager. Installer runs use a temporary HOME/XDG_CONFIG_HOME and mock
// openclaw/hermes/systemctl binaries first on PATH.
import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TransactionalStateKernel } from '../lib/transactional-state-kernel.mjs';
import { checkpointStep, claimStep, completeStep, markStepUnknown, reconcileStep, registerStep, replayDecision, stepInputFingerprint } from '../lib/execution-ledger.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'bin', 'loop-engineering.mjs');
const temp = (prefix) => mkdtemp(path.join(tmpdir(), prefix));

function run(command, args, { env, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ code: 127, stdout, stderr: error.message }));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// 1. Kernel: one effect key is applied once, also within a single batch.
test('transact applies a duplicate effect key in one batch once and counts the rest as replayed', async () => {
  const kernel = new TransactionalStateKernel(path.join(await temp('smallfix-kernel-'), 'kernel'));
  const result = await kernel.transact({
    owner: 'o',
    effects: [
      { type: 'evidence', key: 'dup', payload: { n: 1 } },
      { type: 'evidence', key: 'dup', payload: { n: 2 } },
      { type: 'evidence', key: 'other', payload: {} }
    ],
    reduce: (state, fresh) => ({ ...state, count: (state.count ?? 0) + fresh.length })
  });
  assert.equal(result.receipts.length, 2);
  assert.equal(result.replayed, 1);
  assert.equal(result.state.state.count, 2);
  assert.deepEqual(result.state.applied_effects.dup.effect.payload, { n: 1 }, 'first occurrence wins');
  assert.equal(result.state.applied_effects.dup.receipt, result.receipts[0].receipt);
  assert.equal((await kernel.verifyReceiptChain()).count, 2);
});

// 2. Ledger: undefined values.
test('ledger steps accept an undefined input, checkpoint state and output, and replay undefined', async () => {
  const root = await temp('smallfix-ledger-');
  await registerStep(root, { stepId: 'a', kind: 'tool' });
  const again = await registerStep(root, { stepId: 'a', kind: 'tool' });
  assert.equal(again.created, false);
  await assert.rejects(registerStep(root, { stepId: 'a', kind: 'tool', input: null }), /Replay divergence/, 'undefined and null inputs differ');
  const claim = await claimStep(root, { stepId: 'a', owner: 'w' });
  await checkpointStep(root, { stepId: 'a', fencingToken: claim.fencingToken });
  const pending = await replayDecision(root, { stepId: 'a', kind: 'tool' });
  assert.equal(pending.action, 'reconcile');
  await completeStep(root, { stepId: 'a', fencingToken: claim.fencingToken });
  const decision = await replayDecision(root, { stepId: 'a', kind: 'tool' });
  assert.equal(decision.action, 'reuse');
  assert.equal(Object.hasOwn(decision, 'output'), true);
  assert.equal(decision.output, undefined);
  // Fingerprints of defined values are unchanged.
  assert.equal(stepInputFingerprint({ b: 1, a: [1, 2] }), '94a786c3662bc7beeb598efa7d8cb58d7bea25d6c275ea9785a0230ff1f8c2ba');
  assert.equal(stepInputFingerprint(null), createHash('sha256').update('null').digest('hex'));
  assert.notEqual(stepInputFingerprint(undefined), stepInputFingerprint(null));

  await registerStep(root, { stepId: 'b', kind: 'effect', input: { x: 1 } });
  const second = await claimStep(root, { stepId: 'b', owner: 'w' });
  await markStepUnknown(root, { stepId: 'b', fencingToken: second.fencingToken });
  await reconcileStep(root, { stepId: 'b', outcome: 'accepted', evidence: { checked: true } });
  const reconciled = await replayDecision(root, { stepId: 'b', kind: 'effect', input: { x: 1 } });
  assert.equal(reconciled.action, 'reuse');
  assert.equal(reconciled.output, undefined);
});

// 2. Ledger: leftover payload files.
test('claim and complete sweep payload files the step record does not retain', async () => {
  const root = await temp('smallfix-sweep-');
  await registerStep(root, { stepId: 's', kind: 'llm', input: { q: 1 } });
  const claim = await claimStep(root, { stepId: 's', owner: 'w', leaseMs: 60_000 });
  await checkpointStep(root, { stepId: 's', fencingToken: claim.fencingToken, state: { cursor: 1 } });
  const dir = path.join(root, 'runtime/loops/execution-ledger/payloads');
  const sub = path.join(dir, (await readdir(dir))[0]);
  const kept = `${stepInputFingerprint({ cursor: 1 })}.json`;
  const orphan = `${'a'.repeat(64)}.json`; const tmp = `${'b'.repeat(64)}.json.123.x.tmp`; const foreign = 'notes.txt';
  for (const name of [orphan, tmp, foreign]) await writeFile(path.join(sub, name), '{}');
  // A claim refused because the lease is active still sweeps, but keeps the
  // checkpoint the record references.
  const refused = await claimStep(root, { stepId: 's', owner: 'w2' });
  assert.equal(refused.reason, 'lease_active');
  assert.deepEqual((await readdir(sub)).sort(), [kept, foreign].sort());
  const resumed = await replayDecision(root, { stepId: 's', kind: 'llm', input: { q: 1 } });
  assert.equal(resumed.action, 'reconcile');
  await writeFile(path.join(sub, orphan), '{}');
  await completeStep(root, { stepId: 's', fencingToken: claim.fencingToken, output: { text: 'done' } });
  assert.deepEqual((await readdir(sub)).sort(), [`${stepInputFingerprint({ text: 'done' })}.json`, foreign].sort());
  const decision = await replayDecision(root, { stepId: 's', kind: 'llm', input: { q: 1 } });
  assert.deepEqual(decision.output, { text: 'done' });
});

// 3. CLI arguments.
test('the CLI rejects stray positionals and dash-mangled flags instead of ignoring them', async () => {
  const root = await temp('smallfix-cli-');
  const cases = [
    [['run-queue-drain', '--queue', 'q', '—max-tasks', '1'], /Unknown flag: —max-tasks\. .*not an ASCII hyphen.*--max-tasks/],
    [['run-queue-drain', '--queue', 'q', '–max-tasks', '1'], /Unknown flag: –max-tasks\. .*--max-tasks/],
    [['run-queue-drain', '--queue', 'q', '-max-tasks', '1'], /Unknown flag: -max-tasks\. Did you mean --max-tasks\?/],
    [['queue-status', '--queue', 'q', 'extra'], /Unexpected argument: "extra"/]
  ];
  for (const [args, pattern] of cases) {
    const result = await run(process.execPath, [cli, ...args, '--root', root], { cwd: root });
    assert.notEqual(result.code, 0, args.join(' '));
    assert.match(result.stderr, pattern);
  }
  const ok = await run(process.execPath, [cli, 'queue-status', '--queue', 'q', '--root', root, '--json'], { cwd: root });
  assert.doesNotMatch(ok.stderr, /Unexpected argument|Unknown flag/);
  const help = await run(process.execPath, [cli, 'status', '-h'], { cwd: root });
  assert.equal(help.code, 0);
});

// 4. Shared-queue advice.
async function sandbox() {
  const base = await temp('smallfix-installers-');
  const root = path.join(base, 'workspace'); const bin = path.join(base, 'bin'); const xdg = path.join(base, 'xdg');
  await mkdir(root, { recursive: true }); await mkdir(bin, { recursive: true });
  await writeFile(path.join(root, 'AGENTS.md'), '# Test workspace\n');
  const mocks = {
    systemctl: '#!/bin/sh\nexit 0\n',
    openclaw: "#!/usr/bin/env node\nconst a = process.argv.slice(2);\nif (a[0] === '--version') console.log('OpenClaw mock 1.0');\nelse if (a[0] === 'agents') console.log(JSON.stringify([{ id: 'builder' }]));\nelse console.log(JSON.stringify({ ok: true }));\n",
    hermes: "#!/usr/bin/env node\nconst a = process.argv.slice(2);\nif (a[0] === '--version') console.log('Hermes Agent v0.20.0');\nelse if (a[0] === 'send') console.log('sent');\nelse process.exitCode = 2;\n"
  };
  for (const [name, source] of Object.entries(mocks)) { await writeFile(path.join(bin, name), source); await chmod(path.join(bin, name), 0o755); }
  const env = { ...process.env, HOME: base, XDG_CONFIG_HOME: xdg, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const node = (name, args) => run(process.execPath, [path.join(here, name), '--root', root, ...args], { env, cwd: root });
  return {
    root, bin,
    openclawInstall: (...args) => node('openclaw-install.mjs', ['--language', 'en', '--worker-agent', 'builder', ...args, '--json']),
    hermesInstall: (...args) => node('hermes-install.mjs', ['--language', 'en', ...args, '--json']),
    openclawManage: (...args) => node('openclaw-manage.mjs', [...args, '--json']),
    hermesDoctor: (...args) => node('hermes-doctor.mjs', [...args, '--json'])
  };
}
// Recreate what earlier versions allowed: `second` forced onto the queue of
// `first`, so both manifests record agent-tasks.
async function sharedQueue(box, first, second) {
  assert.equal((await box[`${first}Install`]('--confirm-install')).code, 0);
  const manifest = path.join(box.root, `runtime/loop-engineering-${first}-install.json`);
  await rename(manifest, `${manifest}.aside`);
  const forced = await box[`${second}Install`]('--confirm-install', '--force');
  assert.equal(forced.code, 0, forced.stderr);
  await rename(`${manifest}.aside`, manifest);
}

test('hermes doctor in the shared-queue state does not advise the install --force rerun the installer refuses', async () => {
  const box = await sandbox();
  await sharedQueue(box, 'openclaw', 'hermes');
  const wrapper = path.join(box.root, 'scripts/loops/hermes-loop.mjs');
  await writeFile(wrapper, `${await readFile(wrapper, 'utf8')}// local edit\n`);
  const doctor = JSON.parse((await box.hermesDoctor('--hermes-bin', path.join(box.bin, 'hermes'))).stdout);
  assert.ok(doctor.failed.includes('queue_not_shared'));
  const warning = doctor.warnings.find((item) => item.id === 'generated_file_edited:scripts/loops/hermes-loop.mjs');
  assert.ok(warning, JSON.stringify(doctor.warnings));
  assert.doesNotMatch(warning.detail, /hermes-install|--force/);
  assert.match(warning.detail, /queue_not_shared/);
  const text = await run(process.execPath, [path.join(here, 'hermes-doctor.mjs'), '--root', box.root, '--hermes-bin', path.join(box.bin, 'hermes')], { cwd: box.root, env: { ...process.env, HOME: path.dirname(box.root), XDG_CONFIG_HOME: path.join(path.dirname(box.root), 'xdg') } });
  assert.doesNotMatch(text.stdout.split('\n').filter((line) => line.startsWith('warning:')).join('\n'), /--confirm-install --force/);
});

test('openclaw-manage upgrade in the shared-queue state refuses with the separation steps before running the installer', async () => {
  const box = await sandbox();
  await sharedQueue(box, 'hermes', 'openclaw');
  const upgrade = await box.openclawManage('--action', 'upgrade', '--confirm-upgrade');
  assert.notEqual(upgrade.code, 0);
  assert.match(upgrade.stderr, /^Refusing upgrade: Both the OpenClaw and Hermes integrations/);
  assert.doesNotMatch(upgrade.stderr, /installer failed/);
});
