import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Worker } from 'node:worker_threads';
import { redact, redactString, sensitiveKey } from '../lib/redaction.mjs';
import { buildOperatorProjection, createDashboardServer } from '../lib/operator-dashboard.mjs';

const temp = (prefix) => mkdtemp(path.join(os.tmpdir(), prefix));
// Token-shaped test values are assembled at run time so the source holds no
// literal that secret scanners would flag.
const join = (...parts) => parts.join('');

// Adversarial 1 MB inputs. Before this fix several of them took minutes to
// hours (the URL userinfo, Cookie and curl rules rescanned the rest of a run
// from every start position).
const SHAPES = {
  'hyphen words': 'a-', 'long hyphen words': 'release-notes-for-the-big-update-', 'dot words': 'a.', 'long dot words': 'foo.bar.baz.',
  'scheme without @': 'x://y:z', 'scheme without @, spaced': 'x://y:z ', 'url-ish': 'a://b:c/', 'cookie headers without =': 'cookie:', 'cookie-like line': 'Cookie: a',
  'curl without -u': 'curl ', 'curl with -u and no password': 'curl -u ', 'key=value chain': 'a=b ', 'credential key=value chain': 'PASSWORD=x ', 'query chain': 'k=v&',
  'yaml credentials': 'password: x ', 'unterminated quotes': ' a="', 'authorization headers': 'authorization:', 'basic words': 'Basic ', 'bearer words': 'bearer ',
  'sk- chain': 'sk-', 'docker login chain': 'docker login ', 'mysql -p chain': 'mysql -p', 'prose': 'lorem ipsum dolor ', 'base64': null, 'minified json': null
};
const WORKER = `
import { parentPort } from 'node:worker_threads';
const { redactString } = await import(${JSON.stringify(new URL('../lib/redaction.mjs', import.meta.url).href)});
const N = 1_000_000;
const fill = (unit) => unit.repeat(Math.ceil(N / unit.length)).slice(0, N);
for (const [name, unit] of Object.entries(${JSON.stringify(SHAPES)})) {
  const text = name === 'base64' ? Buffer.alloc(N * 3 / 4, 7).toString('base64')
    : name === 'minified json' ? JSON.stringify(Array.from({ length: N / 20 }, (_, i) => ({ k: 'v' + i, password: 'p' + i }))).slice(0, N) : fill(unit);
  const started = performance.now();
  redactString(text);
  parentPort.postMessage({ name, ms: performance.now() - started });
}
parentPort.postMessage({ done: true });
`;

test('redaction is linear: every adversarial 1 MB input redacts quickly', { timeout: 120_000 }, async () => {
  // Generous bound (the fixed rules take tens of milliseconds); a worker is
  // used so a super-linear rule fails the test instead of hanging it.
  const bound = 1500;
  const worker = new Worker(WORKER, { eval: true, type: 'module' });
  const seen = [];
  try {
    await new Promise((resolve, reject) => {
      let timer;
      const arm = () => { clearTimeout(timer); timer = setTimeout(() => reject(new Error(`redactString did not finish the shape after ${seen.at(-1)?.name ?? 'start'} within ${bound * 4} ms`)), bound * 4); };
      arm();
      worker.on('message', (message) => { if (message.done) { clearTimeout(timer); resolve(); } else { seen.push(message); arm(); } });
      worker.on('error', (error) => { clearTimeout(timer); reject(error); });
    });
  } finally { await worker.terminate(); }
  assert.equal(seen.length, Object.keys(SHAPES).length);
  for (const { name, ms } of seen) assert.ok(ms < bound, `${name}: ${ms.toFixed(0)} ms`);
});

// Outputs of the previous release for inputs taken from the existing tests
// and review probes: the linear rewrite must not change any of them.
const UNCHANGED = [
  ['export OPENAI_API_KEY=s' + 'k-proj-abcdefghijklmnop1234567890', 'export OPENAI_API_KEY=[REDACTED]'],
  ['ANTHROPIC_API_KEY=s' + 'k-ant-api03-abcdefghijklmnopqrstuvwxyz', 'ANTHROPIC_API_KEY=[REDACTED]'],
  ['postgres://admin:hunter2@db.example.com:5432/app', 'postgres://[REDACTED]@db.example.com:5432/app'],
  ['mongodb+srv://user:p%40ss@cluster0.mongodb.net', 'mongodb+srv://[REDACTED]@cluster0.mongodb.net'],
  ['Authorization: Bearer abcdefghijklmnopqrstuvwx', 'Authorization: Bearer [REDACTED]'],
  ['aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'aws_secret_access_key = [REDACTED]'],
  ['AWS_SECRET_ACCESS_KEY: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', 'AWS_SECRET_ACCESS_KEY: [REDACTED]'],
  ['GITHUB_TOKEN=gh' + 'p_abcdefghijklmnopqrstuvwxyz0123456789', 'GITHUB_TOKEN=[REDACTED]'],
  ['{"client_secret":"abc123def456"}', '{"client_secret":"[REDACTED]"}'],
  ['https://api.example.com/v1?access_token=abcdef123456&x=1', 'https://api.example.com/v1?access_token=[REDACTED]&x=1'],
  ['X-Api-Key: 9f8e7d6c5b4a', 'X-Api-Key: [REDACTED]'],
  ['token: abcdef0123456789abcdef', 'token: [REDACTED]'],
  ['MYSQL_PWD=hunter2', 'MYSQL_PWD=[REDACTED]'],
  ['HF_TOKEN=h' + 'f_abcdefghijklmnopqrstuvwxyzABCDEFGH', 'HF_TOKEN=[REDACTED]'],
  ['git clone https://x-access-token:gh' + 's_abcdefghijklmnopqrstuvwxyz0123@github.com/o/r.git', 'git clone https://[REDACTED]@github.com/o/r.git'],
  ['https://user:pass@host/path', 'https://[REDACTED]@host/path'],
  ['"apiKey": "AI' + 'zaSyA-abcdefghijklmnopqrstuvwxyz12345"', '"apiKey": "[REDACTED]"'],
  ['DATABASE_URL="postgresql://u:pw@h/db"', 'DATABASE_URL="[REDACTED]"'],
  ['gl' + 'pat-abcdefghijklmnopqrst', '[REDACTED]'],
  ['xo' + 'xb-1234567890-abcdefghij', '[REDACTED]'],
  ['cookie: session=abc123', 'cookie: [REDACTED]'],
  ['Set-Cookie: sid=s%3Aabcdef0123456789; Path=/', 'Set-Cookie: [REDACTED]'],
  ['redis://:pw@cache:6379/0', 'redis://[REDACTED]@cache:6379/0'],
  ['postgres://user:p/ss@db.example:5432/db', 'postgres://[REDACTED]@db.example:5432/db'],
  ['postgres://user:p#ss@db.example:5432/db', 'postgres://[REDACTED]@db.example:5432/db'],
  ['amqp://u:p@ss@host/vhost', 'amqp://[REDACTED]@host/vhost'],
  ['a://b:c@d,e://f:g@h end', 'a://[REDACTED]@h end'],
  ['http://host:8080/x?u=https://a:b@c', 'http://host:8080/x?u=https://[REDACTED]@c'],
  ['curl -u admin:hunter2hunter2 https://x', 'curl -u admin:[REDACTED] https://x'],
  ['curl -H "X-Api-Key: 0123456789abcdef0123" https://api', 'curl -H "X-Api-Key: [REDACTED]" https://api'],
  ['curl --user=bob:pw1 x', 'curl --user=bob:[REDACTED] x'],
  ['curl -u "bob:pw 2" x', 'curl -u "bob:pw 2" x'],
  ['mysql --password hunter2hunter2 -h db', 'mysql --password [REDACTED] -h db'],
  ['deploy --api-key opaque-key-value', 'deploy --api-key [REDACTED]'],
  ['spring.datasource.password=hunter2hunter2', 'spring.datasource.password=[REDACTED]'],
  ['export db_password=hunter2hunter2', 'export db_password=[REDACTED]'],
  ['password = hunter2hunter2', 'password = [REDACTED]'],
  ['  api_key: abcd1234abcd1234', '  api_key: [REDACTED]'],
  ['- password: hunter2', '- password: [REDACTED]'],
  ['X-Auth-Token: opaque-auth-value', 'X-Auth-Token: [REDACTED]'],
  ['{"pin": 1234, "password": 12345678}', '{"pin": 1234, "password": "[REDACTED]"}'],
  ['{\'api_key\': \'abc\'}', '{\'api_key\': \'[REDACTED]\'}'],
  ['wh' + 'sec_abcdefghijklmnopqrstuvwxyz012345', '[REDACTED]'],
  ['eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c', '[REDACTED]'],
  ['-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----', '[REDACTED]'],
  ['headers {"authorization":"Basic dXNlcjpwYXNzd29yZA=="}', 'headers {"authorization":"[REDACTED]"}'],
  ['key s' + 'k-0123456789abcdefghij', 'key [REDACTED]'],
  ['AK' + 'IAIOSFODNN7EXAMPLE', '[REDACTED]'],
  ['rk' + '_live_abcdefghijklmnop', '[REDACTED]'],
  ['np' + 'm_abcdefghijklmnopqrstuvwxyz0123456789', '[REDACTED]'],
  ['Fix the password reset flow', 'Fix the password reset flow'],
  ['token_count: 1234', 'token_count: 1234'],
  ['max_tokens=4096', 'max_tokens=4096'],
  ['commit 3f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f', 'commit 3f2a9c1d8e7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f'],
  ['see https://example.com:8080/path@v1', 'see https://example.com:8080/path@v1'],
  ['npm install @scope/pkg@1.2.3', 'npm install @scope/pkg@1.2.3'],
  ['user@example.com', 'user@example.com'],
  ['pnpm exec tsc --project tsconfig.json', 'pnpm exec tsc --project tsconfig.json'],
  ['Use --password-file /run/secrets/db', 'Use --password-file /run/secrets/db'],
  ['git@github.com:org/repo.git', 'git@github.com:org/repo.git'],
  ['ssh://git@github.com/org/repo.git', 'ssh://git@github.com/org/repo.git'],
  ['https://registry.npmjs.org/:_authToken', 'https://registry.npmjs.org/:_authToken'],
  ['The api key: rotation is scheduled', 'The api key: rotation is scheduled'],
  ['key=value pairs are parsed', 'key=value pairs are parsed'],
  ['auth: required', 'auth: required'],
  ['author: Jane Doe', 'author: Jane Doe'],
  ['secret: false', 'secret: false'],
  ['password: ${DB_PASSWORD}', 'password: ${DB_PASSWORD}'],
  ['jdbc:mysql://localhost:3306/db', 'jdbc:mysql://localhost:3306/db'],
  ['redis://localhost:6379/0', 'redis://localhost:6379/0'],
  ['Retry-After: 30', 'Retry-After: 30'],
  ['token: true', 'token: true'],
  ['Password: Required field', 'Password: Required field'],
  ['pin: 1234', 'pin: 1234'],
  ['evidence: https://github.com/org/repo/pull/12#discussion_r123', 'evidence: https://github.com/org/repo/pull/12#discussion_r123'],
  ['sha256: abababababababababababababababababababababababababababababababab', 'sha256: abababababababababababababababababababababababababababababababab'],
  ['signature: Same failure repeated 3 times', 'signature: Same failure repeated 3 times'],
  ['eyJhbGciOiJIUzI1NiJ9 is the base64 of a header', 'eyJhbGciOiJIUzI1NiJ9 is the base64 of a header'],
  ['Set-Cookie handling was fixed in PR #12', 'Set-Cookie handling was fixed in PR #12'],
  ['checkpoint secret-rotation-1 accepted', 'checkpoint secret-rotation-1 accepted'],
  ['auth=basic mode selected', 'auth=basic mode selected'],
  ['api_key_name=prod-key', 'api_key_name=prod-key'],
  ['SECRET_NAME=prod/db/password', 'SECRET_NAME=prod/db/password'],
  ['curl -u admin: https://x', 'curl -u admin: https://x'],
  ['session: 7f9c', 'session: 7f9c'],
  ['Bearer of bad news is here today friend', 'Bearer of bad news is here today friend'],
  ['Proxy-Authorization: not set', 'Proxy-Authorization: not set'],
  ['authorization: pending review', 'authorization: pending review'],
  ['{"auth":"none","token":"none"}', '{"auth":"none","token":"none"}'],
  ['password: ********', 'password: ********'],
  ['--token $GITHUB_TOKEN', '--token $GITHUB_TOKEN'],
  ['--secret-name=prod-db', '--secret-name=prod-db'],
  ['PASSWORD_RESET_URL=https://x/reset', 'PASSWORD_RESET_URL=https://x/reset'],
  ['docker login --password-stdin ghcr.io', 'docker login --password-stdin ghcr.io'],
  ['the password=reset flow is documented', 'the password=reset flow is documented'],
  ['Reset your password: click the link below', 'Reset your password: click the link below'],
  ['TODO: rotate the password monthly', 'TODO: rotate the password monthly'],
  ['the token: it is stored in vault', 'the token: it is stored in vault'],
  ['docker run -u 1000:1000 img', 'docker run -u 1000:1000 img'],
  ['git push -u origin main', 'git push -u origin main'],
  ['https://example.com:8080/a@b', 'https://example.com:8080/a@b'],
  ['see http://host/a:b@c for details', 'see http://host/a:b@c for details'],
  ['mail bob@example.com about ratio 3:4', 'mail bob@example.com about ratio 3:4'],
  ['task-1234 owner: alice', 'task-1234 owner: alice'],
  ['TOKENIZER=cl100k_base MAX_TOKENS=4000', 'TOKENIZER=cl100k_base MAX_TOKENS=4000'],
  ['see /home/user/.ssh/id_rsa.pub', 'see /home/user/.ssh/id_rsa.pub'],
  ['task-sk-0123456789abcdefghij', 'task-sk-0123456789abcdefghij'],
  ['AUTH_MODE=oauth', 'AUTH_MODE=oauth'],
  ['[docs](https://a.b/c:d@e)', '[docs](https://a.b/c:d@e)'],
  ['http://[::1]:8080/path', 'http://[::1]:8080/path'],
  ['the Bearer authentication scheme is described', 'the Bearer authentication scheme is described'],
  ['Authorization required for this flow', 'Authorization required for this flow'],
  ['https://example.com/search?key=foo&q=bar', 'https://example.com/search?key=[REDACTED]&q=bar'],
  ['webhook_url: https://example.com/hook', 'webhook_url: [REDACTED]'],
  ['password=hunter2', 'password=hunter2'],
  ['my password is hunter2', 'my password is hunter2']
];

test('redaction rewrite keeps the masking of existing cases unchanged', () => {
  for (const [input, expected] of UNCHANGED) assert.equal(redactString(input), expected, input);
});

test('compound credential names are split into words, in keys and in NAME=value text', () => {
  for (const key of ['PGPASSWORD', 'dbpassword', 'SECRETKEY', 'accesskey', 'apitoken', 'authtoken', 'privkey', 'clientsecret', 'MYSQLPASSWORD']) assert.equal(sensitiveKey(key), true, key);
  for (const key of ['passkey', 'monkey', 'hotkey', 'publickey', 'sortkey', 'cachekey', 'maxtokens', 'fencingtoken', 'authtoken_ttl', 'tokenizer', 'OLDPWD']) assert.equal(sensitiveKey(key), false, key);
  assert.deepEqual(redact({ PGPASSWORD: 'p1', dbpassword: 'p2', accesskey: 'p3', apitoken: 'p4', privkey: 'p5', max_tokens: 5 }), { PGPASSWORD: '[REDACTED]', dbpassword: '[REDACTED]', accesskey: '[REDACTED]', apitoken: '[REDACTED]', privkey: '[REDACTED]', max_tokens: 5 });
  assert.equal(redactString('export PGPASSWORD=hunter2'), 'export PGPASSWORD=[REDACTED]');
  assert.equal(redactString('SECRETKEY=abc123 AUTHTOKEN=tok456 ./run'), 'SECRETKEY=[REDACTED] AUTHTOKEN=[REDACTED] ./run');
  assert.equal(redactString('apitoken: abc123def'), 'apitoken: [REDACTED]');
});

test('client password flags are masked: docker login -p, mysql -pX, sshpass -p', () => {
  assert.equal(redactString('docker login -u me -p hunter2 registry.example.com'), 'docker login -u me -p [REDACTED] registry.example.com');
  assert.equal(redactString('mysql -uroot -phunter2 db'), 'mysql -uroot -p[REDACTED] db');
  // mysql -p followed by a space prompts; the next word is the database
  assert.equal(redactString('mysql -u root -p mydb'), 'mysql -u root -p mydb');
  assert.equal(redactString('sshpass -p hunter2 ssh host'), 'sshpass -p [REDACTED] ssh host');
  // other commands' -p flags, a port and placeholders stay readable
  for (const text of ['docker run -p 8080:80 img', 'mysql -h db -P 3306 -u app', 'sshpass -p $SSHPASS ssh host', 'mysql -uroot -p; ls -p dir', 'mkdir -p /tmp/x']) assert.equal(redactString(text), text);
  assert.equal(redactString('mysql -uroot -phunter2 db; ls -p dir'), 'mysql -uroot -p[REDACTED] db; ls -p dir');
});

test('bare Basic credentials and SendGrid keys are masked', () => {
  assert.equal(redactString('Basic dXNlcjpwYXNzd29yZA=='), 'Basic [REDACTED]');
  assert.equal(redactString('send it as Basic YWxhZGRpbjpvcGVuc2VzYW1l to the proxy'), 'send it as Basic [REDACTED] to the proxy');
  for (const text of ['Basic authentication is used', 'basic setup instructions', 'Basic abcdefghijkl and more']) assert.equal(redactString(text), text);
  const sendgrid = join('S', 'G.', 'abcdefghijklmnopqrstuv', '.', 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG');
  assert.equal(redactString(`SENDGRID: ${sendgrid}`), 'SENDGRID: [REDACTED]');
  assert.equal(redactString(`mail key ${sendgrid} rotated`), 'mail key [REDACTED] rotated');
});

test('ids, package names and mode values are not mistaken for credentials', () => {
  const plain = [
    join('step_id: tool:s', 'k-abcdefghijklmnopqrst'), join('Upgrade s', 'k-learn-upgrade-2024'), 'auth: oauth2', 'credentials: include', 'id_token: hint',
    'x === true', 'if secret == other', 'authorization: Bearer'
  ];
  for (const text of plain) assert.equal(redactString(text), text);
  // real keys keep being masked
  assert.equal(redactString(join('key s', 'k-proj-abcdefghijklmnop1234567890')), 'key [REDACTED]');
  assert.equal(redactString(join('use s', 'k-0123456789abcdefghij')), 'use [REDACTED]');
});

async function gcHeap() {
  setFlagsFromString('--expose-gc');
  const gc = runInNewContext('gc');
  // pending file handles and callbacks of the last build settle first
  await new Promise((resolve) => setTimeout(resolve, 50));
  gc(); gc();
  return process.memoryUsage().heapUsed;
}

test('dashboard projections keep no scanned strings after they return', { timeout: 120_000 }, async () => {
  const root = await temp('redactperf-memo-');
  const inbox = path.join(root, 'runtime/loops/q/inbox');
  await mkdir(inbox, { recursive: true });
  // 300 titles of 60 KB: each fits the previous module-level memo, which
  // kept them (and any secrets in them) for the life of the process.
  for (let i = 0; i < 300; i += 1) await writeFile(path.join(inbox, `t${i}.json`), JSON.stringify({ id: `t${i}`, title: `t${i} ` + 'lorem ipsum '.repeat(5000) }));
  const before = await gcHeap();
  const count = async () => (await buildOperatorProjection(root)).queues[0].tasks.length;
  assert.equal(await count(), 300);
  const after = await gcHeap();
  await rm(root, { recursive: true, force: true });
  assert.ok(after - before < 8e6, `heap grew by ${((after - before) / 1e6).toFixed(1)} MB after the projection was dropped`);
});

test('dashboard entity lookups match the raw id even when the id is masked in the output', async () => {
  const root = await temp('redactperf-ids-');
  // An id that looks like an AWS access key id: the projection masks it.
  const id = join('AK', 'IA', 'ABCDEFGHIJKLMNOP');
  await mkdir(path.join(root, 'runtime/loops/control-plane'), { recursive: true });
  await writeFile(path.join(root, 'runtime/loops/control-plane/state.json'), JSON.stringify({ version: 1, todos: { [id]: { id, title: 'masked id', state: 'runnable' }, plain: { id: 'plain', title: 'plain id', state: 'runnable' } } }));
  await mkdir(path.join(root, 'runtime/loops/projects', id, 'intake'), { recursive: true });
  await writeFile(path.join(root, 'runtime/loops/projects', id, 'intake/latest.json'), JSON.stringify({ goal: 'masked project' }));
  const server = await createDashboardServer(root, { host: '127.0.0.1', port: 0 });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const todo = await fetch(`${base}/api/v1/todos/${id}`);
    assert.equal(todo.status, 200);
    const body = await todo.json();
    assert.equal(body.title, 'masked id');
    assert.ok(!JSON.stringify(body).includes(id), 'the raw id is not shown');
    assert.equal((await fetch(`${base}/api/v1/todos/plain`).then((response) => response.json())).title, 'plain id');
    const project = await fetch(`${base}/api/v1/projects/${id}`);
    assert.equal(project.status, 200);
    assert.equal((await project.json()).goal, 'masked project');
    assert.equal((await fetch(`${base}/api/v1/projects/missing`)).status, 404);
  } finally { server.close(); await rm(root, { recursive: true, force: true }); }
});
