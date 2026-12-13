import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, access, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { enqueueTask, runQueueOnce } from '../lib/core.mjs';

const guard = fileURLToPath(new URL('./worker-temp-health.py', import.meta.url));
const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";

async function fixture(t, healthy) {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-temp-preflight-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const marker = path.join(root, 'worker-started');
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'started'); process.exit(1);`);
  await writeFile(path.join(root, 'health.json'), JSON.stringify({
    id: 'worker-health', goal: 'Detect unusable temporary storage before starting the worker.',
    level: 'L1', mode: 'report-only',
    // Native report-only checks exit zero below the breaker threshold. A
    // required environmental preflight must reject the FIRST failure.
    breaker: { maxConsecutiveFailures: 1, sameFailureThreshold: 1 },
    checks: [{ id: 'temp-storage', type: 'command',
      cmd: `python3 ${quote(guard)} --temp-root ${quote(healthy ? root : path.join(root, 'absent'))}`,
      expectExitCode: 0, timeoutMs: 15000, allowNonEmptyOutput: true }]
  }));
  await enqueueTask(root, { queue: 'q', title: 'Local test', task: 'Inspect the local marker using a deterministic test worker.' });
  const result = await runQueueOnce(root, { queue: 'q', preflightConfig: 'health.json',
    dispatcher: `${quote(process.execPath)} ${quote(worker)}`,
    retry: { maxAttempts: 1 }, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  return { result, marker };
}

test('unusable temporary storage blocks the FIRST dispatch without calling a worker', async t => {
  const { result, marker } = await fixture(t, false);
  assert.equal(result.status, 'blocked_preflight');
  assert.notEqual(result.exitCode, 0);
  assert.equal(result.run.preflight.exitCode, 2);
  assert.match(result.run.preflight.stdout, /ENOENT/);
  await assert.rejects(access(marker), { code: 'ENOENT' });
});

test('healthy temporary write, fsync and SQLite transaction allow dispatch', async t => {
  const { result, marker } = await fixture(t, true);
  await access(marker);
  assert.equal(result.run.preflight.exitCode, 0);
  assert.match(result.run.preflight.stdout, /sqlite_wal_transaction/);
  assert.notEqual(result.status, 'blocked_preflight');
});
