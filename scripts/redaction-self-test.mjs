import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { redact, redactString, sensitiveKey } from '../lib/redaction.mjs';
import { defineRuntimeAdapter, createMemoryTransport } from '../lib/runtime-adapter-sdk.mjs';
import { buildOperatorProjection, exportDashboard } from '../lib/operator-dashboard.mjs';
import { registerStep, claimStep, checkpointStep, completeStep, markStepUnknown, reconcileStep, replayDecision } from '../lib/execution-ledger.mjs';

const temp = (prefix) => mkdtemp(path.join(os.tmpdir(), prefix));

test('redaction keys: credential words before a suffix, plurals and new credential names are masked', () => {
  const masked = [
    // masked by v0.16.9, regressed in 0.17
    'private_key_pem', 'privateKeyPem', 'PRIVATE_KEY_BASE64', 'privateKeyData', 'privateKeyFile', 'api_key_value', 'apiKeyValue', 'api_key_header', 'apiKeyHeader', 'x-api-key-value', 'api_key_id',
    // plural and suffixed forms
    'api_keys', 'apiKeys', 'signing_key_pem', 'hmac_key', 'LOOP_EVIDENCE_HMAC_KEY', 'stripe_key', 'refresh_token_jwt', 'id_token_hint', 'access_token_encrypted', 'accessTokenEncrypted', 'tokenId', 'GITHUB_TOKEN_VALUE',
    // credential-bearing names
    'dsn', 'database_url', 'DATABASE_URL', 'connectionString', 'slack_webhook_url', 'jwt', 'passcode', 'otp', 'totp_seed'
  ];
  for (const key of masked) assert.equal(sensitiveKey(key), true, key);
  const clear = ['max_tokens', 'tokenizer', 'token_count', 'tokens_used', 'prompt_tokens', 'token_type', 'token_refresh_errors', 'fencing_token', 'stale_fencing_tokens_accepted', 'idempotency_key', 'cache_key', 'key_id', 'auth_mode', 'session_id', 'signature'];
  for (const key of clear) assert.equal(sensitiveKey(key), false, key);
  const out = redact({ api_keys: ['sk_test_shortish', 'internal-key-7f3a9c'], private_key_pem: 'MHcCAQEEIBdW', max_tokens: 512, tokens_used: 9, signature: 'sha256=0123456789abcdef0123456789abcdef', failure: { signature: 'Same failure repeated 3 times' } });
  assert.deepEqual(out, { api_keys: '[REDACTED]', private_key_pem: '[REDACTED]', max_tokens: 512, tokens_used: 9, signature: '[REDACTED]', failure: { signature: 'Same failure repeated 3 times' } });
});

test('runtime adapter telemetry masks suffixed credential keys', async () => {
  const seen = [];
  const transport = createMemoryTransport();
  const adapter = defineRuntimeAdapter({ runtime: 'openclaw', transport: { ...transport, telemetry: (event) => seen.push(event) } });
  await adapter.createSession({ key: 'k', metadata: { privateKeyPem: 'opaque-pem-body', apiKeyValue: 'abc123def456ghi789', id_token_hint: 'opaque-hint', max_tokens: 5 } });
  const metadata = seen.find((event) => event.type === 'session.created').metadata;
  assert.deepEqual(metadata, { privateKeyPem: '[REDACTED]', apiKeyValue: '[REDACTED]', id_token_hint: '[REDACTED]', max_tokens: 5 });
});

test('redaction values: JWTs, credential headers, YAML and log assignments, CLI credentials, webhooks', () => {
  const cases = [
    ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c', 'SflKxw'],
    ['curl -H "X-Api-Key: 0123456789abcdef0123" https://api', '0123456789abcdef0123'],
    ['X-Auth-Token: opaque-auth-value', 'opaque-auth-value'],
    ['Cookie: session=abcdef0123456789abcdef', 'abcdef0123456789'],
    ['Set-Cookie: sid=s%3Aabcdef0123456789; Path=/', 's%3Aabcdef'],
    ['password: hunter2hunter2', 'hunter2'],
    ['  api_key: abcd1234abcd1234', 'abcd1234'],
    ['password = hunter2hunter2', 'hunter2'],
    ['aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'wJalrX'],
    ['export db_password=hunter2hunter2', 'hunter2'],
    ['spring.datasource.password=hunter2hunter2', 'hunter2'],
    ['curl -u admin:hunter2hunter2 https://x', 'hunter2'],
    ['mysql --password hunter2hunter2 -h db', 'hunter2'],
    ['deploy --api-key opaque-key-value', 'opaque-key-value'],
    ['postgres://user:p/ss@db.example:5432/db', 'p/ss'],
    ['postgres://user:p#ss@db.example:5432/db', 'p#ss'],
    ['postgres://user:p?ss@db.example:5432/db', 'p?ss'],
    // Assembled at run time so the source holds no webhook-shaped literal
    // (secret scanners rightly refuse to accept one).
    [['https://hooks', 'slack', 'com/services/T00000000/B00000000/' + 'X'.repeat(24)].join('.'), 'XXXXXXXX'],
    ['whsec_abcdefghijklmnopqrstuvwxyz012345', 'whsec_'],
    ['{"pin": 1234, "password": 12345678}', '12345678']
  ];
  for (const [input, secret] of cases) {
    const out = redactString(input);
    assert.ok(!out.includes(secret), `${input} -> ${out}`);
    assert.match(out, /\[REDACTED\]/, input);
  }
  assert.equal(redactString('postgres://user:p/ss@db.example:5432/db'), 'postgres://[REDACTED]@db.example:5432/db');
  assert.equal(redactString('X-Api-Key: 0123456789abcdef'), 'X-Api-Key: [REDACTED]');
  assert.equal(redactString('curl -u admin:hunter2hunter2 https://x'), 'curl -u admin:[REDACTED] https://x');
});

test('redaction values: placeholders, references to secrets and ordinary text are left alone', () => {
  const plain = [
    'Proxy-Authorization: not set', 'authorization: pending review', '{"auth":"none","token":"none"}', 'password: ********', '--token $GITHUB_TOKEN',
    '--secret-name=prod-db', 'SECRET_NAME=prod-db SECRET_ARN=arn:aws:x', 'PASSWORD_RESET_URL=https://x/reset', 'docker login --password-stdin ghcr.io',
    'the password=reset flow is documented', 'Reset your password: click the link below', 'TODO: rotate the password monthly', 'the token: it is stored in vault',
    'docker run -u 1000:1000 img', 'git push -u origin main', 'https://example.com:8080/a@b', 'see http://host/a:b@c for details', 'git@github.com:org/repo.git',
    'commit f8eadc9a1b2c3d4e5f60718293a4b5c6d7e8f901', `sha256:${'ab'.repeat(32)}`, 'mail bob@example.com about ratio 3:4', 'task-1234 owner: alice',
    'TOKENIZER=cl100k_base MAX_TOKENS=4000', 'Same failure signature repeated 3 times', 'see /home/user/.ssh/id_rsa.pub', 'eyJhbGciOi is a prefix only'
  ];
  for (const text of plain) assert.equal(redactString(text), text);
});

test('dashboard projection and export mask secrets in strings under ordinary keys', async () => {
  const root = await temp('redaction-dash-');
  const secretUrl = 'postgres://app:S3cretPassw0rd@db.internal:5432/prod';
  const ghp = 'ghp_' + 'A'.repeat(36);
  const checkpoints = path.join(root, 'runtime/loops/q/tasks/t1/checkpoints');
  await mkdir(checkpoints, { recursive: true });
  await mkdir(path.join(root, 'runtime/loops/q/inbox'), { recursive: true });
  await writeFile(path.join(checkpoints, 'cp1.json'), JSON.stringify({ checkpoint_id: 'cp1', status: 'ready_for_acceptance', summary: `migrated using ${secretUrl}`, verification: [`curl -H "Authorization: Bearer ${ghp}" https://api`] }));
  await writeFile(path.join(root, 'runtime/loops/q/tasks/t1/task_contract.json'), JSON.stringify({ title: 't1' }));
  await writeFile(path.join(root, 'runtime/loops/q/inbox/t2.json'), JSON.stringify({ id: 't2', title: `deploy with GITHUB_TOKEN=${ghp}` }));
  const projection = await buildOperatorProjection(root);
  const text = JSON.stringify(projection);
  assert.ok(!text.includes('S3cretPassw0rd'));
  assert.ok(!text.includes(ghp));
  assert.equal(projection.queues[0].tasks[0].title, 'deploy with GITHUB_TOKEN=[REDACTED]');
  const out = await temp('redaction-dash-out-');
  await exportDashboard(root, out);
  const exported = await readFile(path.join(out, 'projection.json'), 'utf8');
  assert.ok(!exported.includes('S3cretPassw0rd') && !exported.includes(ghp));
});

async function payloadFiles(root) {
  const dir = path.join(root, 'runtime/loops/execution-ledger/payloads');
  const steps = await readdir(dir).catch(() => []);
  const result = [];
  for (const step of steps) for (const file of await readdir(path.join(dir, step))) result.push(JSON.parse(await readFile(path.join(dir, step, file), 'utf8')).value);
  return result;
}

test('ledger keeps payloads only while replay can use them', async () => {
  // Non-reusable step: superseded checkpoints are deleted as new ones land,
  // and completion leaves no payload (not even the output).
  const root = await temp('redaction-ledger-');
  await registerStep(root, { stepId: 'tool:x', kind: 'tool', input: { a: 1 }, reusable: false });
  const claim = await claimStep(root, { stepId: 'tool:x', owner: 'w' });
  for (let i = 0; i < 3; i += 1) await checkpointStep(root, { stepId: 'tool:x', fencingToken: claim.fencingToken, state: { cursor: i, session_token: `sess-secret-${i}` } });
  assert.deepEqual(await payloadFiles(root), [{ cursor: 2, session_token: 'sess-secret-2' }]);
  await completeStep(root, { stepId: 'tool:x', fencingToken: claim.fencingToken, output: { access_token: 'tok-secret-final' } });
  assert.deepEqual(await payloadFiles(root), []);
  assert.equal((await replayDecision(root, { stepId: 'tool:x', kind: 'tool', input: { a: 1 } })).action, 'terminal');

  // Reusable step: the latest checkpoint still resumes exactly; on success only
  // the output payload is kept and it is reused exactly.
  const second = await temp('redaction-ledger-reuse-');
  await registerStep(second, { stepId: 'tool:y', kind: 'tool', input: { b: 1 } });
  const first = await claimStep(second, { stepId: 'tool:y', owner: 'w' });
  await checkpointStep(second, { stepId: 'tool:y', fencingToken: first.fencingToken, state: { cursor: 1, resumeToken: 'rt-1' } });
  await checkpointStep(second, { stepId: 'tool:y', fencingToken: first.fencingToken, state: { cursor: 2, resumeToken: 'rt-2' } });
  await markStepUnknown(second, { stepId: 'tool:y', fencingToken: first.fencingToken });
  await reconcileStep(second, { stepId: 'tool:y', outcome: 'not_accepted', evidence: { checked: true } });
  const resume = await replayDecision(second, { stepId: 'tool:y', kind: 'tool', input: { b: 1 } });
  assert.deepEqual(resume.checkpoint.state, { cursor: 2, resumeToken: 'rt-2' });
  const again = await claimStep(second, { stepId: 'tool:y', owner: 'w' });
  await completeStep(second, { stepId: 'tool:y', fencingToken: again.fencingToken, output: { nextPageToken: 'np-1' } });
  assert.deepEqual(await payloadFiles(second), [{ nextPageToken: 'np-1' }]);
  assert.deepEqual((await replayDecision(second, { stepId: 'tool:y', kind: 'tool', input: { b: 1 } })).output, { nextPageToken: 'np-1' });
});
