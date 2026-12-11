// Regression: duplicate scheduling of the same loop task must not replay a
// one-shot external action, and an unknown outcome must stop a dispatch
// instead of authorizing a second send.
//
// Everything here runs through the real CLI entry point
// (bin/loop-engineering.mjs action-*) in separate processes, because that is
// what a dispatcher wrapper actually calls and branches on: the granted claim
// is the only permission to perform the effect, and the exit code is the only
// signal a shell wrapper sees. The "external action" is a local append-only
// ledger standing in for one paid/outbound send; the assertion is on how many
// times it was appended.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, '..', 'bin', 'loop-engineering.mjs');
// Cross-version safety is checked against a *previously released* CLI when one
// is pointed at: set LOOP_CROSS_VERSION_CLI to that bin/loop-engineering.mjs.
// Unset (the default in CI and on a clean checkout) the section is skipped
// rather than silently passing, so no machine-specific path is baked in.
const installedCli = process.env.LOOP_CROSS_VERSION_CLI || null;
const root = await mkdtemp(path.join(tmpdir(), 'loop-action-replay-'));
const effectLog = path.join(root, 'external-effect.log');
await writeFile(effectLog, '');

// Workers never inherit this run's LOOP_* variables: the dispatch under test
// is a fresh scheduling of the task, not this worker's own session.
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('LOOP_')));

async function cliRun(bin, argv) {
  try {
    const { stdout } = await run(process.execPath, [bin, ...argv, '--root', root], { env: cleanEnv });
    return { code: 0, json: stdout.trim() ? JSON.parse(stdout) : null, stderr: '' };
  } catch (error) {
    return { code: error.code ?? 1, json: (() => { try { return JSON.parse(String(error.stdout || '').trim()); } catch { return null; } })(), stderr: String(error.stderr || '') };
  }
}
const cp = (argv) => cliRun(cli, argv);

async function effectCount() {
  return (await readFile(effectLog, 'utf8')).split('\n').filter((line) => line.trim() !== '').length;
}

// One dispatch of the task: reserve (idempotent), claim, and only on a granted
// claim perform the one-shot effect and settle it.
async function dispatch(key, { owner, leaseMs = 60_000, crashBeforeSettle = false, request = { target: 'mock-chat', body: 'terminal confirmation' } } = {}) {
  const reserved = await cp(['action-reserve', '--idempotency-key', key, '--kind', 'external_message', '--authorization-scope', 'approval:task:one-shot-send', '--request-json', JSON.stringify(request)]);
  assert.equal(reserved.code, 0, 'reserve must stay idempotent across duplicate schedules');
  const claim = await cp(['action-claim', '--idempotency-key', key, '--owner', owner, '--lease-ms', String(leaseMs)]);
  assert.notEqual(claim.code, 1, `claim failed for an unexpected reason: ${claim.stderr}`);
  if (!claim.json?.claimed) return { performed: false, exitCode: claim.code, reason: claim.json?.reason, state: claim.json?.record?.state };
  await writeFile(effectLog, `${owner} sent ${key}\n`, { flag: 'a' });
  if (crashBeforeSettle) return { performed: true, crashed: true, fencingToken: claim.json.fencingToken };
  const settled = await cp(['action-settle', '--idempotency-key', key, '--fencing-token', String(claim.json.fencingToken), '--evidence', 'upstream-id-mock']);
  return { performed: true, exitCode: settled.code, settled: settled.json?.settled === true || settled.json?.duplicate === true };
}

// 1. Sequential duplicate scheduling: the task is dispatched twice (loop
//    re-queue, scheduler double fire). The send happens exactly once and the
//    replayed dispatch is refused with a non-zero exit code.
const key = 'notify:task-replay:terminal';
const first = await dispatch(key, { owner: 'dispatch-1' });
assert.equal(first.performed, true);
assert.equal(first.settled, true);
const second = await dispatch(key, { owner: 'dispatch-2' });
assert.equal(second.performed, false, 'a duplicate schedule must not perform the external action again');
assert.equal(second.reason, 'settled');
assert.equal(second.exitCode, 2, 'a refused claim must exit 2 so a wrapper cannot read it as success');
assert.equal(await effectCount(), 1, 'exactly one external send after a duplicate schedule');

// 2. Concurrent duplicate scheduling: eight dispatches race. One effect.
const raceKey = 'notify:task-replay:race';
const racers = await Promise.all(Array.from({ length: 8 }, (_, i) => dispatch(raceKey, { owner: `race-${i}` })));
assert.equal(racers.filter((item) => item.performed).length, 1, 'concurrent duplicate schedules must grant one claim');
assert.deepEqual([...new Set(racers.filter((item) => !item.performed).map((item) => item.exitCode))], [2]);
assert.equal(await effectCount(), 2, 'one more send in total, from the single winning racer');

// 3. Unknown outcome is a blocker, never permission to replay. The worker
//    crashes after sending and before settling; its lease lapses.
const unknownKey = 'notify:task-replay:unknown';
// The CLI floors a lease at 1000 ms, so the lapse is observed at that floor
// rather than with an artificially short lease.
const crashed = await dispatch(unknownKey, { owner: 'dispatch-crash', leaseMs: 1000, crashBeforeSettle: true });
assert.equal(crashed.performed, true);
assert.equal(await effectCount(), 3);
await new Promise((resolve) => setTimeout(resolve, 1100));
const afterCrash = await dispatch(unknownKey, { owner: 'dispatch-retry' });
assert.equal(afterCrash.performed, false, 'an unresolved outcome must not authorize a second send');
assert.equal(afterCrash.reason, 'reconcile_required');
assert.equal(afterCrash.exitCode, 2);
assert.equal(afterCrash.state, 'unknown');
// The crashed worker's own late settle is refused too: its lease no longer
// proves exclusivity, and once the record is unknown its old fencing token is
// stale. It surfaces as a hard error (exit 1), not as a silent success.
const lateSettle = await cp(['action-settle', '--idempotency-key', unknownKey, '--fencing-token', String(crashed.fencingToken), '--evidence', 'late']);
assert.notEqual(lateSettle.code, 0);
assert.match(lateSettle.stderr, /Stale or invalid fencing token/);
assert.equal((await cp(['action-inspect', '--idempotency-key', unknownKey])).json.state, 'unknown');
// A release cannot launder an unknown outcome into a clean slate either.
assert.match((await cp(['action-release', '--idempotency-key', unknownKey, '--reason', 'give up'])).stderr, /must be reconciled/);
// Only an operator reconciliation closes it, and it still never re-sends.
await cp(['action-reconcile', '--idempotency-key', unknownKey, '--outcome', 'accepted', '--evidence', 'upstream-receipt-mock']);
const afterReconcile = await dispatch(unknownKey, { owner: 'dispatch-after-reconcile' });
assert.equal(afterReconcile.performed, false);
assert.equal(afterReconcile.reason, 'settled');
assert.equal(await effectCount(), 3, 'reconciliation must settle from the receipt, not by sending again');

// 4. The idempotency key cannot be reused to smuggle a different action
//    through an authorization that was granted for the first one.
const drift = await cp(['action-reserve', '--idempotency-key', key, '--kind', 'external_message', '--authorization-scope', 'approval:task:one-shot-send', '--request-json', JSON.stringify({ target: 'other-chat', body: 'different' })]);
assert.equal(drift.code, 1);
assert.match(drift.stderr, /different request or authorization scope/);
const scopeDrift = await cp(['action-reserve', '--idempotency-key', key, '--kind', 'external_message', '--authorization-scope', 'approval:task:something-else', '--request-json', JSON.stringify({ target: 'mock-chat', body: 'terminal confirmation' })]);
assert.equal(scopeDrift.code, 1);
assert.equal(await effectCount(), 3);

// 5. Cross-version compatibility: a reservation created and claimed by a
//    previously released runtime is still honoured by this tree, so a
//    partial rollout cannot double-send. That other CLI is only executed,
//    never modified, and the section only runs when one is pointed at.
let crossVersion = 'skipped';
if (installedCli) {
  const legacyKey = 'notify:task-replay:installed-runtime';
  const legacyReserve = await cliRun(installedCli, ['action-reserve', '--idempotency-key', legacyKey, '--kind', 'external_message', '--authorization-scope', 'approval:task:one-shot-send', '--request-json', JSON.stringify({ target: 'mock-chat', body: 'installed' })]);
  assert.equal(legacyReserve.code, 0, 'installed runtime must be able to write the reservation');
  const legacyClaim = await cliRun(installedCli, ['action-claim', '--idempotency-key', legacyKey, '--owner', 'installed-dispatch', '--lease-ms', '60000']);
  assert.equal(legacyClaim.json.claimed, true);
  await writeFile(effectLog, `installed-dispatch sent ${legacyKey}\n`, { flag: 'a' });
  const patchedSettle = await cp(['action-settle', '--idempotency-key', legacyKey, '--fencing-token', String(legacyClaim.json.fencingToken), '--evidence', 'installed-then-patched']);
  assert.equal(patchedSettle.code, 0);
  assert.equal(patchedSettle.json.settled, true);
  const patchedReplay = await dispatch(legacyKey, { owner: 'patched-dispatch', request: { target: 'mock-chat', body: 'installed' } });
  assert.equal(patchedReplay.performed, false, 'the patched tree must refuse to replay an action the installed runtime already sent');
  assert.equal(patchedReplay.reason, 'settled');
  assert.equal(await effectCount(), 4);
  crossVersion = 'checked';
}

console.log(JSON.stringify({ status: 'ok', root, external_sends: await effectCount(), cross_version: crossVersion, assertions: 'sequential duplicate schedule, concurrent duplicate schedule, unknown outcome blocks replay, late settle refused, release refused, reconciliation without re-send, request/scope drift refused, cross-version reservation honoured when LOOP_CROSS_VERSION_CLI is set' }));
