// Data integrity and redaction: values handed back for reuse round-trip
// exactly, while what is displayed, logged or published stays masked.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { redact, redactString } from '../lib/redaction.mjs';
import { checkpointStep, claimStep, completeStep, inspectStep, markStepUnknown, reconcileStep, registerStep, replayDecision, stepInputFingerprint } from '../lib/execution-ledger.mjs';
import { defineRuntimeAdapter } from '../lib/runtime-adapter-sdk.mjs';
import { publicEvidenceSummary, sealEvidence, verifyEvidence, writeEvidenceBundle } from '../lib/production-evidence.mjs';
import { outcomeCheckpointGate } from '../lib/business-outcomes.mjs';
import { enqueueTask, runQueueOnce, writeAcceptanceReviews } from '../lib/core.mjs';
import { executeSupervisedVerification, supervisedStatus } from '../lib/supervised-verification.mjs';
import { beginSourceImpact, finishSourceImpact } from '../lib/source-impact.mjs';

const temp = (prefix) => mkdtemp(path.join(os.tmpdir(), prefix));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const PRESIGNED = 'https://bucket.s3.amazonaws.com/report.pdf?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20261202&X-Amz-Signature=0123456789abcdef&X-Amz-Security-Token=FwoGZXIvYXdzEJr';

// 1. Execution ledger
test('ledger: a reused step output and checkpoint state round-trip exactly; the record stays redacted', async () => {
  const root = await temp('data-ledger-');
  const output = { download_url: PRESIGNED, nextPageToken: 'CgVhYmNkZRIFZmdoaWo', note: `fetched with Authorization: Bearer ${'x'.repeat(24)}`, api_key: 'sk-live-0123456789abcdefghij' };
  await registerStep(root, { stepId: 'tool:list', kind: 'tool', input: { page: 1 } });
  const claim = await claimStep(root, { stepId: 'tool:list', owner: 'worker' });
  await completeStep(root, { stepId: 'tool:list', fencingToken: claim.fencingToken, output });
  const decision = await replayDecision(root, { stepId: 'tool:list', kind: 'tool', input: { page: 1 } });
  assert.equal(decision.action, 'reuse');
  assert.deepEqual(decision.output, output);
  assert.equal(stepInputFingerprint(decision.output), decision.record.outcome.output_fingerprint);
  // The record (projected by the dashboard) is still masked.
  const record = await inspectStep(root, 'tool:list');
  const text = JSON.stringify(record);
  for (const secret of ['0123456789abcdef', 'CgVhYmNkZRIFZmdoaWo', 'x'.repeat(24), 'sk-live-0123']) assert.ok(!text.includes(secret), `${secret} in record`);
  // The exact copy is owner-only.
  const payloads = path.join(root, 'runtime/loops/execution-ledger/payloads');
  assert.equal((await stat(payloads)).mode & 0o077, 0);
  const [stepDir] = await readdir(payloads);
  const [file] = await readdir(path.join(payloads, stepDir));
  assert.equal((await stat(path.join(payloads, stepDir, file))).mode & 0o077, 0);

  // Checkpoint state handed back for resume is exact too.
  const state = { cursor: 7, resumeToken: 'rt_live_abcdefghijklmnop', url: PRESIGNED };
  await registerStep(root, { stepId: 'tool:resume', kind: 'tool', input: { job: 2 } });
  const second = await claimStep(root, { stepId: 'tool:resume', owner: 'worker' });
  await checkpointStep(root, { stepId: 'tool:resume', fencingToken: second.fencingToken, state });
  await markStepUnknown(root, { stepId: 'tool:resume', fencingToken: second.fencingToken });
  await reconcileStep(root, { stepId: 'tool:resume', outcome: 'not_accepted', evidence: { checked: true } });
  const resume = await replayDecision(root, { stepId: 'tool:resume', kind: 'tool', input: { job: 2 } });
  assert.equal(resume.action, 'execute');
  assert.deepEqual(resume.checkpoint.state, state);
  assert.equal((await inspectStep(root, 'tool:resume')).checkpoints[0].state.resumeToken, '[REDACTED]');
});

test('ledger: a reusable output that can no longer be recovered exactly fails closed', async () => {
  const root = await temp('data-ledger-legacy-');
  await registerStep(root, { stepId: 'tool:legacy', kind: 'tool', input: { a: 1 } });
  const claim = await claimStep(root, { stepId: 'tool:legacy', owner: 'worker' });
  await completeStep(root, { stepId: 'tool:legacy', fencingToken: claim.fencingToken, output: { nextPageToken: 'abc123' } });
  // A record written before payload files existed: only the redacted copy.
  await rm(path.join(root, 'runtime/loops/execution-ledger/payloads'), { recursive: true, force: true });
  const decision = await replayDecision(root, { stepId: 'tool:legacy', kind: 'tool', input: { a: 1 } });
  assert.equal(decision.action, 'divergence');
  assert.equal(decision.reason, 'reusable_output_unrecoverable');
  assert.equal(decision.output, undefined);
});

// 2. Runtime adapter SDK
test('adapter: the transport payload is sent unchanged; telemetry stays masked with the shared key rules', async () => {
  const calls = [], telemetry = [];
  const transport = { async invoke(operation, payload) { calls.push({ operation, payload }); return { status: 'running', resumeToken: 'rt-1' }; }, telemetry: (event) => telemetry.push(event) };
  const adapter = defineRuntimeAdapter({ runtime: 'openclaw', transport });
  const input = { max_tokens: 512, tokenizer: 'cl100k', resumeToken: 'rt_9f8e7d', nextPageToken: 'CgVhYmNk', prompt: 'hello' };
  await adapter.startRun({ sessionId: 'ses-1', runId: 'run-1', input });
  assert.deepEqual(calls[0].payload.input, input);
  await adapter.createSession({ key: 'k', metadata: { apiKey: 'must-not-leak', max_tokens: 5, tokenizer: 'cl100k', dsn: 'postgres://u:hunter22@db/x' } });
  const created = telemetry.find((event) => event.type === 'session.created');
  assert.equal(created.metadata.apiKey, '[REDACTED]');
  assert.equal(created.metadata.max_tokens, 5);
  assert.equal(created.metadata.tokenizer, 'cl100k');
  assert.ok(!JSON.stringify(telemetry).includes('must-not-leak'));
  assert.ok(!JSON.stringify(telemetry).includes('hunter22'));
});

// 3. Production evidence
const evidence = () => ({
  generated_at: '2026-12-02T00:00:00.000Z',
  metrics: { secret_leaks: 0, token_refresh_errors: 1, p95_ms: 120 },
  thresholds: { secret_leaks: { max: 0 }, token_refresh_errors: { max: 2 }, p95_ms: { max: 500 } },
  scenarios: [{ name: 'soak', status: 'passed' }],
  compatibility: [{ runtime: 'openclaw', contract_version: '1.0.0', status: 'passed' }],
  limitations: ['ran with DB_PASSWORD=hunter22 in the environment'],
  environment: { api_key: 'sk-live-0123456789abcdefghij' }
});
test('evidence: a metric named like a secret is evaluated on its real value', () => {
  const sealed = sealEvidence(evidence());
  assert.equal(sealed.evaluation.passed, true, JSON.stringify(sealed.evaluation));
  assert.equal(sealed.passed, true);
  assert.equal(sealed.metrics.secret_leaks, 0);
  assert.equal(verifyEvidence(sealed).valid, true);
  assert.equal(publicEvidenceSummary(sealed).passed, true);
  // A failing secret-named metric still fails.
  assert.equal(sealEvidence({ ...evidence(), metrics: { ...evidence().metrics, secret_leaks: 3 } }).passed, false);
  // Credentials elsewhere are still masked in the stored report.
  const text = JSON.stringify(sealed);
  assert.ok(!text.includes('hunter22') && !text.includes('sk-live-0123'), text);
});
test('evidence: a keyed bundle publishes a summary verified with the same key', async () => {
  const dir = await temp('data-evidence-');
  const { summary } = await writeEvidenceBundle(dir, evidence(), { key: 'operator-key' });
  assert.equal(summary.integrity_algorithm, 'hmac-sha256');
  assert.equal(summary.passed, true);
  assert.equal(JSON.parse(await readFile(path.join(dir, 'public-summary.json'), 'utf8')).passed, true);
  assert.ok(!JSON.stringify(summary).includes('hunter22'));
});

// 4. Redaction value patterns
test('redaction: JSON headers, env and flag assignments, empty-user and @ passwords are masked', () => {
  const cases = [
    ['headers {"authorization":"Basic dXNlcjpwYXNzd29yZA=="}', 'dXNlcjpwYXNzd29yZA'],
    [`{'Proxy-Authorization': 'Bearer abcdefghijklmnopqrst'}`, 'abcdefghijklmnopqrst'],
    ['body {"password":"hunter22","user":"bob"}', 'hunter22'],
    ['DB_PASSWORD=hunter22 npm start', 'hunter22'],
    ['env: OPENAI_API_KEY=opaque-value-123', 'opaque-value-123'],
    ['export GITHUB_TOKEN="quoted value 1"', 'quoted value 1'],
    ['--password=hunter22', 'hunter22'],
    ['psql --db-password=hunter22 -h db', 'hunter22'],
    ['redis://:hunter22@cache.internal:6379/0', 'hunter22'],
    ['https://user:p@ss@host.example/path', 'ss@host'],
    ['key sk-0123456789abcdefghij', 'sk-0123456789']
  ];
  for (const [input, secret] of cases) {
    const out = redactString(input);
    assert.ok(!out.includes(secret), `${input} -> ${out}`);
    assert.match(out, /\[REDACTED\]/, input);
  }
  assert.equal(redactString('https://user:p@ss@host.example/path'), 'https://[REDACTED]@host.example/path');
  assert.equal(redactString('redis://:hunter22@cache.internal:6379/0'), 'redis://[REDACTED]@cache.internal:6379/0');
  assert.equal(redactString('{"user":"bob","password":"hunter22"}'), '{"user":"bob","password":"[REDACTED]"}');
});
test('redaction: prose, hashes, ids, paths and ordinary settings are left alone', () => {
  const plain = [
    'loop/task-sk-0123456789abcdefghij', 'branch feature/sk-0123456789abcdefghij', 'file ./sk-0123456789abcdefghij.json',
    'the password=reset flow is documented', 'PATH=/usr/bin:/bin NODE_ENV=production', '--max-tokens=512 --auth-mode=operator --tokenizer=cl100k',
    'MAX_TOKENS=512 idempotency_key=effect-1', 'commit f8eadc9a1b2c3d4e5f60718293a4b5c6d7e8f901', `sha256:${'ab'.repeat(32)}`,
    '{"max_tokens":"512","tokenizer":"cl100k"}', 'https://example.com:8080/a@b', 'ssh://git@github.com:22/example/repo.git',
    'git@github.com:example/repo.git', 'mail bob@example.com about ratio 3:4', 'refresh the token and retry'
  ];
  for (const text of plain) assert.equal(redactString(text), text);
  assert.deepEqual(redact({ notes: plain }), { notes: plain });
});

// 5. Business outcome checkpoints
async function outcomeFixture() {
  const root = await temp('data-outcomes-');
  for (const d of ['configs/loops/outcomes', 'sources', 'src', 'task/checkpoints', 'task/reviews']) await mkdir(path.join(root, d), { recursive: true });
  await writeFile(path.join(root, 'sources/terminal.json'), JSON.stringify({ terminalState: { accepted: false } }));
  await writeFile(path.join(root, 'sources/backlog.json'), JSON.stringify({ items: [{ id: 'req', required: true, status: 'planned' }] }));
  await writeFile(path.join(root, 'src/app.js'), 'v1');
  await writeFile(path.join(root, 'validator.mjs'), `import {writeFile} from 'node:fs/promises';await writeFile(process.env.LOOP_OUTCOME_DIR+'/a.bin','x');await writeFile(process.env.LOOP_OUTCOME_OUTPUT,JSON.stringify({checks:{'c.ok':true},artifacts:['a.bin']}));`);
  const config = {
    task_id: 'fixture', mode: 'enforce', baseline_sequence: 0, inputs: ['src'],
    source_refs: { terminal: 'sources/terminal.json', backlog: 'sources/backlog.json' },
    batches: [{ id: 'flow', criteria: ['c.ok'], steps: [{ id: 'real', script: 'validator.mjs', script_sha256: sha(await readFile(path.join(root, 'validator.mjs'))), argv: ['$NODE', path.join(root, 'validator.mjs')], cwd: 'src', timeout_ms: 2000 }] }]
  };
  await writeFile(path.join(root, 'configs/loops/outcomes/fixture.json'), JSON.stringify(config));
  const checkpoint = (id, extra = {}) => ({ task_id: 'fixture', loop_run_id: 'old-run', checkpoint_id: id, milestone_id: 'flow', created_at: '2026-11-01T00:00:00.000Z', status: 'ready_for_acceptance', summary: 'done', verification: ['checked'], risks: [], blockers: [], delivery: { kind: 'business', batch_id: 'flow' }, ...extra });
  const review = (options) => writeAcceptanceReviews(root, 'q', { id: 'fixture' },
    { contract: { task_id: 'fixture', risk_level: 'low', requires_human_gate: false } },
    { plan: { rubric: [], functional_checks: [], regression_checks: [], negative_tests: [], automation: [], critic_profile: { critics: [] } } },
    { checkpointsDir: 'task/checkpoints', reviewsDir: 'task/reviews' }, options);
  return { root, checkpoint, review };
}
test('outcomes: an unsequenced ready checkpoint that predates enforcement stays accepted on every pass', async () => {
  const { root, checkpoint, review } = await outcomeFixture();
  await writeFile(path.join(root, 'task/checkpoints/old-missing.json'), JSON.stringify(checkpoint('old-missing')));
  await writeFile(path.join(root, 'task/checkpoints/old-string.json'), JSON.stringify(checkpoint('old-string', { sequence: '3' })));
  for (let pass = 0; pass < 2; pass += 1) {
    const result = await review({ beforeDispatch: pass === 0 });
    assert.deepEqual(result.reviews.map((item) => item.status), ['accepted', 'accepted'], JSON.stringify(result.reviews));
  }
});
test('outcomes: an unsequenced ready checkpoint written or edited after enforcement still fails the gate', async () => {
  const { root, checkpoint, review } = await outcomeFixture();
  await writeFile(path.join(root, 'task/checkpoints/old.json'), JSON.stringify(checkpoint('old')));
  await review({ beforeDispatch: true }); // the pre-dispatch pass under enforcement
  // A later worker writes an unsequenced checkpoint, claiming an old run id.
  const late = checkpoint('late', { sequence: null });
  await writeFile(path.join(root, 'task/checkpoints/late.json'), JSON.stringify(late));
  // ...and edits the grandfathered one.
  await writeFile(path.join(root, 'task/checkpoints/old.json'), JSON.stringify(checkpoint('old', { summary: 'edited' })));
  const result = await review();
  assert.deepEqual(Object.fromEntries(result.reviews.map((item) => [item.checkpointId, item.status])), { late: 'revise', old: 'revise' });
  const gate = await outcomeCheckpointGate(root, 'fixture', late, JSON.stringify(late));
  assert.equal(gate.ok, false);
  assert.match(gate.error, /nonnegative integer sequence/);
});

// 6. Supervised verification
test('verification: a unit that finishes between the receipt read and the systemd probe is not reported stale', async () => {
  const root = await temp('data-verify-');
  for (const d of ['configs/loops/verifications', 'app', 'runtime/loops/verifications/fixture/attempt', 'bin']) await mkdir(path.join(root, d), { recursive: true });
  await writeFile(path.join(root, 'app/source.js'), 'input');
  await writeFile(path.join(root, 'app/check.mjs'), `import{writeFile}from'node:fs/promises';await writeFile(process.env.LOOP_VERIFICATION_DIR+'/artifact.txt','real');await writeFile(process.env.LOOP_VERIFICATION_OUTPUT,JSON.stringify({checks:{'suite.full':true},artifacts:['artifact.txt']}));`);
  const config = { task_id: 'fixture', cwd: 'app', argv: ['$NODE', 'check.mjs'], script: 'app/check.mjs', script_sha256: sha(await readFile(path.join(root, 'app/check.mjs'))), inputs: ['app'], batches: ['flow'], criteria: ['suite.full'], timeout_ms: 1000 };
  const cfg = path.join(root, 'configs/loops/verifications/fixture.json');
  await writeFile(cfg, JSON.stringify(config));
  const receipt = path.join(root, 'runtime/loops/verifications/fixture/attempt/receipt.json');
  const running = { root, task_id: 'fixture', unit: 'loop-verify-fixture', config, config_sha256: sha(await readFile(cfg)), dir: path.dirname(receipt), receipt, status: 'running', started_at: new Date().toISOString() };
  await writeFile(receipt, JSON.stringify(running));
  await writeFile(path.join(root, 'runtime/loops/verifications/fixture/latest.json'), JSON.stringify({ receipt: path.relative(root, receipt) }));
  await executeSupervisedVerification(receipt);
  const passed = path.join(root, 'passed-receipt.json');
  await writeFile(passed, await readFile(receipt));
  await writeFile(receipt, JSON.stringify({ ...JSON.parse(await readFile(passed, 'utf8')), status: 'running' }));
  // Mock systemctl: the unit finishes (writes its passed receipt, then
  // --collect removes it) just before systemd is asked about it.
  const systemctl = path.join(root, 'bin/systemctl');
  await writeFile(systemctl, `#!/bin/sh\ncp "${passed}" "${receipt}"\necho inactive\nexit 3\n`);
  await chmod(systemctl, 0o755);
  const savedPath = process.env.PATH;
  process.env.PATH = `${path.join(root, 'bin')}${path.delimiter}${savedPath}`;
  try {
    const status = await supervisedStatus(root, 'fixture');
    assert.equal(status.status, 'passed', JSON.stringify(status));
    assert.equal(status.ok, true);
  } finally { process.env.PATH = savedPath; }
});

// 7. Source impact
test('source impact: a marker without its record stops the queue for the operator with an explicit error', async () => {
  const root = await temp('data-impact-');
  await mkdir(path.join(root, 'app')); await writeFile(path.join(root, 'app/source.js'), 'before');
  const scopes = { ui: { inputs: ['app'], verification_task_id: 'suite' } };
  const first = await beginSourceImpact(root, 'example', 'flow', 'run1', scopes);
  await finishSourceImpact(root, first);
  const record = path.join(root, 'runtime/loops/source-impact/example/flow.json');
  assert.equal((await stat(record)).mode & 0o077, 0);
  assert.deepEqual((await readdir(path.dirname(record))).filter((name) => name.endsWith('.tmp')), []);
  await rm(record);
  const error = await beginSourceImpact(root, 'example', 'flow', 'run2', scopes).then(() => null, (e) => e);
  assert.equal(error?.code, 'source_impact_record_missing');
  assert.match(error.message, /runtime\/loops\/source-impact-enrollments\/example\/flow\.json/);
  assert.match(error.message, /restore .*flow\.json/i);
});
test('source impact: the queue reports a lost record as an operator decision, not a runtime error', async () => {
  const root = await temp('data-impact-queue-');
  for (const d of ['configs/loops/outcomes', 'sources', 'src']) await mkdir(path.join(root, d), { recursive: true });
  await writeFile(path.join(root, 'sources/terminal.json'), JSON.stringify({ terminalState: { accepted: false } }));
  await writeFile(path.join(root, 'sources/backlog.json'), JSON.stringify({ items: [{ id: 'req', required: true, status: 'planned' }] }));
  await writeFile(path.join(root, 'src/app.js'), 'v1');
  await writeFile(path.join(root, 'validator.mjs'), 'process.exit(0)');
  const { task } = await enqueueTask(root, { queue: 'impact', title: 'Fix label download', task: 'Fix the label download bug.' });
  await writeFile(path.join(root, 'configs/loops/outcomes', `${task.id}.json`), JSON.stringify({
    task_id: task.id, mode: 'enforce', baseline_sequence: 0, inputs: ['src'], source_refs: { terminal: 'sources/terminal.json', backlog: 'sources/backlog.json' },
    verification_scopes: { ui: { inputs: ['src'], verification_task_id: 'suite' } },
    batches: [{ id: 'flow', criteria: ['c.ok'], steps: [{ id: 'real', script: 'validator.mjs', script_sha256: sha(await readFile(path.join(root, 'validator.mjs'))), argv: ['$NODE', 'validator.mjs'], cwd: '.', timeout_ms: 2000 }] }]
  }));
  const record = path.join(root, 'runtime/loops/source-impact', task.id, 'flow.json');
  await beginSourceImpact(root, task.id, 'flow', 'earlier-run', { ui: { inputs: ['src'], verification_task_id: 'suite' } });
  await rm(record); // e.g. lost in a power cut after the marker was written
  const result = await runQueueOnce(root, { queue: 'impact', dispatcher: 'must-not-dispatch', checkpointPollMs: 0, progressHeartbeatMs: 0 });
  assert.equal(result.run.status, 'needs_human_input', JSON.stringify(result.run.finalJudgement));
  assert.equal(result.run.dispatchFailureClassification?.category, 'source_impact_record_missing');
  assert.match(JSON.stringify(result.run.finalJudgement), /source-impact record/);
});
