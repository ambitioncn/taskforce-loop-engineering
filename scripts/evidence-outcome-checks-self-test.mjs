#!/usr/bin/env node
// Production evidence seal and business-outcome gate regressions: seal
// downgrades, malformed digests and shapes, and non-integer sequences.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { sealEvidence, verifyEvidence } from '../lib/production-evidence.mjs';
import { outcomeCheckpointGate } from '../lib/business-outcomes.mjs';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const key = 'test-evidence-key';
const canonical = (value) => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((k) => [k, canonical(value[k])])) : value;
const sha = (value) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const draft = () => ({ generated_at: '2026-01-01T00:00:00.000Z', scenarios: [{ name: 's1', status: 'passed' }], compatibility: [{ runtime: 'openclaw', status: 'passed' }], metrics: { errors: 0 }, thresholds: { errors: { max: 0 } } });

test('with a key available, a report relabelled as plain sha256 is rejected', () => {
  const sealed = sealEvidence(draft(), { key });
  assert.equal(verifyEvidence(sealed, { key }).valid, true);
  const forged = structuredClone(sealed);
  forged.metrics.errors = 999;
  const unsigned = { ...forged }; delete unsigned.integrity;
  forged.integrity = { algorithm: 'sha256', digest: sha(unsigned) };
  const verdict = verifyEvidence(forged, { key });
  assert.equal(verdict.valid, false);
  assert.equal(verdict.reason, 'hmac_required');
});

test('without a key, an unkeyed seal still verifies and an unknown algorithm does not', () => {
  const sealed = sealEvidence(draft());
  assert.equal(sealed.integrity.algorithm, 'sha256');
  assert.equal(verifyEvidence(sealed).valid, true);
  assert.equal(verifyEvidence({ ...sealed, integrity: { algorithm: 'none', digest: sealed.integrity.digest } }).valid, false);
});

test('a malformed digest is reported invalid instead of throwing', () => {
  const sealed = sealEvidence(draft(), { key });
  const bad = { ...sealed, integrity: { algorithm: 'hmac-sha256', digest: 'z'.repeat(64) } };
  assert.doesNotThrow(() => verifyEvidence(bad, { key }));
  assert.equal(verifyEvidence(bad, { key }).valid, false);
});

test('scenario lists of the wrong shape cannot be sealed as passed', () => {
  const sealed = sealEvidence({ ...draft(), scenarios: { name: 's1', status: 'passed' }, passed: true });
  assert.equal(sealed.passed, false);
  const failingMetrics = sealEvidence({ ...draft(), compatibility: 'all good', metrics: { errors: 5 }, passed: true });
  assert.equal(failingMetrics.passed, false);
  assert.equal(failingMetrics.evaluation.checks.find((c) => c.metric === 'errors').passed, false);
});

test('a business checkpoint with a non-integer sequence fails the outcome gate', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'outcome-seq-'));
  await mkdir(path.join(root, 'configs/loops/outcomes'), { recursive: true });
  await mkdir(path.join(root, 'src'), { recursive: true });
  await writeFile(path.join(root, 'check.mjs'), 'export {};');
  const scriptSha = createHash('sha256').update('export {};').digest('hex');
  await writeFile(path.join(root, 'configs/loops/outcomes/t1.json'), JSON.stringify({
    task_id: 't1', mode: 'enforce', baseline_sequence: 0, inputs: ['src'],
    source_refs: { terminal: 'terminal.json', backlog: 'backlog.json' },
    batches: [{ id: 'flow', criteria: ['c'], steps: [{ id: 's', cwd: '.', script: 'check.mjs', script_sha256: scriptSha, argv: ['$NODE', 'check.mjs'] }] }]
  }));
  for (const sequence of [null, '0', [], false, -1, 1.5, '5']) {
    const checkpoint = { task_id: 't1', checkpoint_id: 'cp', status: 'ready_for_acceptance', sequence, delivery: { batch_id: 'flow', kind: 'business' } };
    const gate = await outcomeCheckpointGate(root, 't1', checkpoint, JSON.stringify(checkpoint));
    assert.equal(gate.enabled, true, `sequence ${JSON.stringify(sequence)} is checked`);
    assert.equal(gate.ok, false, `sequence ${JSON.stringify(sequence)} is rejected`);
  }
  // A checkpoint at or below the baseline is still historical and skipped.
  const historical = { task_id: 't1', checkpoint_id: 'old', status: 'ready_for_acceptance', sequence: 0 };
  assert.deepEqual(await outcomeCheckpointGate(root, 't1', historical, JSON.stringify(historical)), { enabled: false, ok: true });
});
