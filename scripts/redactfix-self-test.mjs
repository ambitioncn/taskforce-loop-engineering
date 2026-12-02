import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { redact, redactString, sensitiveKey } from '../lib/redaction.mjs';
import { buildOperatorProjection } from '../lib/operator-dashboard.mjs';
import { recordLegacyCheckpoints } from '../lib/business-outcomes.mjs';
import { summarizeLoopRuns } from '../lib/core.mjs';
import * as shared from './install-shared.mjs';

const temp = (prefix) => mkdtemp(path.join(os.tmpdir(), prefix));
const SECRET = ['hunter2', 'Secret', '99'].join('');

// Adversarial object keys. Before the fix sensitiveKey compared every
// "key" word with every word before it, so a 400 KB key of "key_" repeats
// took minutes (and so did redact() and the dashboard projection on it).
const KEY_SHAPES = {
  'key_ repeats (400 KB)': ['key_', 100_000],
  'keys- repeats': ['keys-', 80_000],
  'camel Key repeats': ['xKey', 100_000],
  'token_ repeats': ['token_', 66_000],
  'qualifier then keys': ['api_key_', 50_000],
  'glued keys': ['KEYKEY', 66_000],
  'words without key': ['a_', 200_000]
};
const WORKER = `
import { parentPort } from 'node:worker_threads';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os'; import path from 'node:path';
const { redact, sensitiveKey } = await import(${JSON.stringify(new URL('../lib/redaction.mjs', import.meta.url).href)});
const { buildOperatorProjection } = await import(${JSON.stringify(new URL('../lib/operator-dashboard.mjs', import.meta.url).href)});
for (const [name, [unit, count]] of Object.entries(${JSON.stringify(KEY_SHAPES)})) {
  const key = unit.repeat(count);
  let started = performance.now(); sensitiveKey(key); const direct = performance.now() - started;
  started = performance.now(); redact({ outer: { [key]: 'v', nested: [{ [key]: 1 }] } }); const viaRedact = performance.now() - started;
  const root = await mkdtemp(path.join(os.tmpdir(), 'redactfix-key-'));
  await mkdir(path.join(root, 'runtime/loops/control-plane'), { recursive: true });
  await writeFile(path.join(root, 'runtime/loops/control-plane/state.json'), JSON.stringify({ todos: { t1: { id: 't1', title: 'x', evidence: [{ [key]: 1 }] } } }));
  started = performance.now(); await buildOperatorProjection(root); const viaDashboard = performance.now() - started;
  parentPort.postMessage({ name, direct, viaRedact, viaDashboard });
}
parentPort.postMessage({ done: true });
`;

test('sensitiveKey is linear: adversarial object keys redact quickly directly, through redact() and in the dashboard', { timeout: 120_000 }, async () => {
  const worker = new Worker(WORKER, { eval: true, type: 'module' });
  const seen = [];
  try {
    await new Promise((resolve, reject) => {
      let timer;
      const arm = () => { clearTimeout(timer); timer = setTimeout(() => reject(new Error(`key shape after ${seen.at(-1)?.name ?? 'start'} did not finish within 10 s`)), 10_000); };
      arm();
      worker.on('message', (message) => { if (message.done) { clearTimeout(timer); resolve(); } else { seen.push(message); arm(); } });
      worker.on('error', (error) => { clearTimeout(timer); reject(error); });
    });
  } finally { await worker.terminate(); }
  assert.equal(seen.length, Object.keys(KEY_SHAPES).length);
  for (const { name, direct, viaRedact, viaDashboard } of seen) {
    assert.ok(direct < 100, `${name}: sensitiveKey ${direct.toFixed(0)} ms`);
    assert.ok(viaRedact < 500, `${name}: redact ${viaRedact.toFixed(0)} ms`);
    assert.ok(viaDashboard < 1500, `${name}: dashboard ${viaDashboard.toFixed(0)} ms`);
  }
  // The single pass still finds a qualifier anywhere before "key".
  assert.equal(sensitiveKey('api_x_y_z_key'), true);
  assert.equal(sensitiveKey('privateKeyPem'), true);
  assert.equal(sensitiveKey('idempotency_key'), false);
  assert.equal(sensitiveKey('key_api'), false);
});

test('a bare number under a credential key in embedded JSON is masked with a quoted mask, so the JSON still parses', () => {
  const text = redactString('{"otp": 123456, "password_min_length": 12, "user": "bob", "pin": -5}');
  const parsed = JSON.parse(text);
  assert.equal(parsed.otp, '[REDACTED]');
  assert.equal(parsed.password_min_length, '[REDACTED]');
  assert.equal(parsed.user, 'bob');
  assert.deepEqual(JSON.parse(redactString('{"pin": 1234, "password": 12345678}')), { pin: 1234, password: '[REDACTED]' });
  // Quoted values keep their own quotes.
  assert.equal(redactString(`{"password":"${SECRET}"}`), '{"password":"[REDACTED]"}');
  assert.equal(redactString(`{'api_key': '${SECRET}'}`), "{'api_key': '[REDACTED]'}");
});

test('expressions and references after a credential name stay readable; literal secrets stay masked', () => {
  const readable = [
    '  GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}',
    '        token: ${{ secrets.NPM_TOKEN }}',
    'token: "${{ secrets.NPM_TOKEN }}"',
    'export API_KEY=${VAULT_API_KEY:-}',
    '+  const token = await getToken(req);',
    'client = Client(api_key=os.environ["API_KEY"])',
    '  password: process.env.DB_PASSWORD,',
    'permissions:\n  id-token: write\n  contents: read',
    '  id-token: read',
    'secret: rotated successfully',
    'password: changed by admin',
    'otp: sent via sms'
  ];
  for (const text of readable) assert.equal(redactString(text), text, text);
  const masked = [
    [`password = ${SECRET}`, 'password = [REDACTED]'],
    [`DB_PASSWORD=${SECRET}`, 'DB_PASSWORD=[REDACTED]'],
    [`DB_PASSWORD=Hunter2(${SECRET})`, 'DB_PASSWORD=[REDACTED]'],
    [`token: ${SECRET}`, 'token: [REDACTED]'],
    [`password: ${SECRET} please`, 'password: [REDACTED] please'],
    [`id-token: ${SECRET}`, 'id-token: [REDACTED]'],
    [`token: ${SECRET} write`, 'token: [REDACTED] write'],
    [`password = await`, 'password = [REDACTED]'],
    // Only a bare reference is exempt: a command substitution, a call or a
    // dotted name may hold the secret itself.
    ['PASSWORD=$(cat /run/secrets/db)', 'PASSWORD=[REDACTED]'],
    ['-  const token = getToken();', '-  const token = [REDACTED];'],
    ['api_key: secrets.API_KEY', 'api_key: [REDACTED]'],
    // A value that only starts with the mask is not a mask.
    [`PASSWORD=[REDACTED]${SECRET}`, 'PASSWORD=[REDACTED]']
  ];
  for (const [text, expected] of masked) assert.equal(redactString(text), expected, text);
  // Already masked values are kept as they are.
  for (const text of ['password=[REDACTED]', '(password=[REDACTED])', 'password: [REDACTED]', '"password": "[REDACTED]"']) assert.equal(redactString(text), text);
});

test('token cost and budget metrics stay readable', () => {
  const cost = { currency: 'USD', max_tokens: 200000, token_budget_remaining: 50000, input_token_price: 0.003, output_token_cost: 0.015, token_cost_usd: 1.2, tokens_spent: 9, cost_per_token: 0.01, token_rate_limit: 5 };
  assert.deepEqual(redact(cost), cost);
  assert.equal(redactString('output_token_cost: 0.015 cost_per_token=0.01'), 'output_token_cost: 0.015 cost_per_token=0.01');
  assert.deepEqual(redact({ access_token: SECRET, token: SECRET, api_token_id: SECRET }), { access_token: '[REDACTED]', token: '[REDACTED]', api_token_id: '[REDACTED]' });
});

test('the dashboard keeps cost metrics and code evidence readable', async () => {
  const root = await temp('redactfix-dash-');
  await mkdir(path.join(root, 'runtime/loops/control-plane'), { recursive: true });
  const cost_envelope = { currency: 'USD', max_tokens: 200000, token_budget_remaining: 50000, input_token_price: 0.003, output_token_cost: 0.015, token_cost_usd: 1.2 };
  const diff = '+  const token = await getToken(req);\n+  id-token: write';
  await writeFile(path.join(root, 'runtime/loops/control-plane/state.json'), JSON.stringify({ todos: { t1: { id: 't1', title: 'x', cost_envelope, evidence: [{ diff }] } } }));
  const projection = await buildOperatorProjection(root);
  const todo = projection.todos[0];
  for (const [name, value] of Object.entries(cost_envelope)) assert.equal(todo.cost[name], value, name);
  assert.equal(todo.evidence[0].diff, diff);
});

test('a bracketed IPv6 host is not URL userinfo', () => {
  for (const text of ['http://[::1]:8080/a@b', 'http://[2001:db8::1]/users/@me', 'see https://[fe80::1%25eth0]:443/x@y']) assert.equal(redactString(text), text);
  assert.equal(redactString(`amqp://guest:${SECRET}@[::1]:5672/`), 'amqp://[REDACTED]@[::1]:5672/');
});

test('mysql -p followed by a space prompts for the password: only an attached value is masked', () => {
  for (const text of ['mysql -u root -p mydb < dump.sql', 'mysqldump --single-transaction -p mydb > out.sql', 'mariadb -p mydb', 'mysqladmin -u root -p status']) assert.equal(redactString(text), text);
  assert.equal(redactString(`mysql -u root -p${SECRET} db`), 'mysql -u root -p[REDACTED] db');
  assert.equal(redactString(`mysqldump -p"${SECRET}" db`), 'mysqldump -p"[REDACTED]" db');
  assert.equal(redactString(`docker login -u me -p ${SECRET} reg`), 'docker login -u me -p [REDACTED] reg');
  assert.equal(redactString(`sshpass -p ${SECRET} ssh host`), 'sshpass -p [REDACTED] ssh host');
});

test('recording legacy checkpoints without an enforce policy creates nothing, and subsystem directories are not queues', async () => {
  const root = await temp('redactfix-bo-');
  await mkdir(path.join(root, 'runtime/loops'), { recursive: true });
  assert.equal(await recordLegacyCheckpoints(root, 'task-1', path.join(root, 'checkpoints'), null), null);
  assert.deepEqual(await readdir(path.join(root, 'runtime/loops')), []);
  // Workspaces that already have the directory (and the other subsystems)
  // do not show them as queues.
  for (const dir of ['business-outcomes/task-1', 'execution-ledger/steps', 'human-gates', 'verifications/v1', 'source-impact/t', 'control-plane', 'agent-tasks/inbox']) await mkdir(path.join(root, 'runtime/loops', dir), { recursive: true });
  const ids = (await summarizeLoopRuns(root)).map((item) => item.id);
  assert.deepEqual(ids, ['agent-tasks']);
  const projection = await buildOperatorProjection(root);
  assert.deepEqual(projection.queues.map((queue) => queue.id), ['agent-tasks']);
});

test('shared-queue recovery names the recorded programs and dashboard settings', async () => {
  const root = await temp('redactfix-sqa-');
  await mkdir(path.join(root, 'runtime'), { recursive: true }); await mkdir(path.join(root, 'configs/loops/queues'), { recursive: true });
  const hermesBin = path.join(root, 'opt hermes', 'hermes'); const systemctlBin = path.join(root, 'bin', 'systemctl-wrapper');
  await writeFile(path.join(root, 'runtime/loop-engineering-openclaw-install.json'), JSON.stringify({ queue: 'agent-tasks', workerAgent: 'builder', systemctlBin, openclawBin: path.join(root, 'bin', 'openclaw-x') }));
  await writeFile(path.join(root, 'runtime/loop-engineering-hermes-install.json'), JSON.stringify({ queue: 'agent-tasks', language: 'en', hermesBin, systemctlBin, dashboard: { listen: 'tailscale', allowedHosts: ['dash.example.com:4174'] } }));
  const queueConfig = (dispatcher) => writeFile(path.join(root, 'configs/loops/queues/agent-tasks.json'), JSON.stringify({ queue: 'agent-tasks', dispatcher }));
  await queueConfig('node scripts/loops/openclaw-loop-dispatch.mjs');
  let advice = await shared.sharedQueueAdvice({ root, platform: 'hermes', queue: 'agent-tasks' });
  const q = shared.shellQuote;
  assert.ok(advice.includes(`(1) loop-engineering-openclaw-manage --root ${q(root)} --action uninstall --confirm-uninstall --systemctl-bin ${q(systemctlBin)};`), advice);
  assert.ok(advice.includes(`--hermes-bin ${q(hermesBin)} --systemctl-bin ${q(systemctlBin)} --dashboard-listen tailscale --allowed-host dash.example.com:4174`), advice);
  await queueConfig('node scripts/loops/hermes-loop-dispatch.mjs');
  advice = await shared.sharedQueueAdvice({ root, platform: 'openclaw', queue: 'agent-tasks' });
  assert.ok(advice.includes(`(1) loop-engineering-hermes-manage --root ${q(root)} --action uninstall --confirm-uninstall --systemctl-bin ${q(systemctlBin)};`), advice);
  assert.ok(advice.includes(`(2) loop-engineering-openclaw-manage --root ${q(root)} --action upgrade --confirm-upgrade --systemctl-bin ${q(systemctlBin)} --openclaw-bin ${q(path.join(root, 'bin', 'openclaw-x'))} to restore`), advice);
  // The installers' queue-switch advice names the root and programs too.
  assert.equal(typeof shared.manageCommand, 'function');
  assert.equal(await shared.manageCommand({ root, platform: 'hermes', manifest: { systemctlBin }, action: 'uninstall' }), `loop-engineering-hermes-manage --root ${q(root)} --action uninstall --confirm-uninstall --systemctl-bin ${q(systemctlBin)}`);
  assert.equal(await shared.manageCommand({ root, platform: 'hermes', manifest: { systemctlBin: 'systemctl' }, action: 'uninstall' }), `loop-engineering-hermes-manage --root ${q(root)} --action uninstall --confirm-uninstall`);
});

test('a user queue named like a subsystem directory is still listed', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'redactfix-goals-'));
  const { enqueueTask } = await import('../lib/core.mjs');
  await enqueueTask(root, { queue: 'goals', title: 'task', task: 'Fix the login redirect bug in the auth module.' });
  await mkdir(path.join(root, 'runtime/loops/quota'), { recursive: true }); // a subsystem directory, not a queue
  const ids = (await summarizeLoopRuns(root, {})).map((entry) => entry.id);
  assert.ok(ids.includes('goals'), JSON.stringify(ids));
  assert.ok(!ids.includes('quota'), JSON.stringify(ids));
  const projection = await buildOperatorProjection(root);
  assert.ok(JSON.stringify(projection).includes('"goals"'), 'the dashboard lists the goals queue');
});
