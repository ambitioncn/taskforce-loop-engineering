import assert from 'node:assert/strict';
import { test } from 'node:test';
import { redactString } from '../lib/redaction.mjs';

// Secret-bearing lines from the round 6 leak corpus. Before the fix any value
// that merely started with "${", "$(", "secrets." or "process.env.", or looked
// like Word(...), was treated as a reference and shown in clear.
const SECRET = /hunter2|S3cr3t|Sup3r|amazing|Summer|Spring|changeme_pw|wJalrXUtnFEMI|Pass\(word/;
const leaks = (text) => SECRET.test(redactString(text));

test('a value that only starts like a reference is masked', () => {
  for (const text of [
    'DB_PASSWORD=${DB_PASSWORD:-hunter2Secret}',
    'export DB_PASSWORD=${DB_PASSWORD:-hunter2Secret}',
    'POSTGRES_PASSWORD: ${POSTGRES_PASSWORD:-changeme_pw77}',
    '  password: "${DB_PASS:-S3cr3tPass}"',
    'AWS_SECRET_ACCESS_KEY=${AWS_SECRET_ACCESS_KEY-wJalrXUtnFEMIK7MDENGbPxRfiCYEXAMPLEKEY}',
    'PASSWORD=${DB_PASSWORD:=hunter2Secret}',
    'PASSWORD=${DB_PASSWORD:+hunter2Secret}',
    'PASSWORD="$(echo hunter2Secret)"',
    'PASSWORD=$(echo hunter2Secret)',
    "API_TOKEN=\"$(printf '%s' Sup3rS3cretTok)\"",
    'password: "$(openssl enc -d -k hunter2Secret)"',
    'token: "secrets.hunter2Secret"',
    'TOKEN=${{ secrets.A }}hunter2Secret',
    "api_key: \"process.env.KEY || 'S3cr3tFallback'\"",
    'api_key: os.getenv("API_KEY","S3cr3tFallback")'
  ]) assert.equal(leaks(text), false, `${text} -> ${redactString(text)}`);
});

test('a password shaped like a function call is masked', () => {
  assert.equal(redactString('password: Summer(2024)!'), 'password: [REDACTED]');
  assert.equal(redactString('PASSWORD=Pass(word)99'), 'PASSWORD=[REDACTED]');
  assert.equal(redactString('db_password = Spring(Time)#1'), 'db_password = [REDACTED]');
});

test('a value consisting only of a reference stays readable', () => {
  for (const text of [
    '  GITHUB_TOKEN: ${{ secrets.GITHUB_TOKEN }}',
    'token: "${{ secrets.NPM_TOKEN }}"',
    'password: ${DB_PASSWORD}',
    'password: $DB_PASSWORD',
    "password: '${DB_PASSWORD}'",
    'api_key = os.environ["API_KEY"]',
    'api_key = os.environ.get("API_KEY")',
    'client = Client(api_key=os.environ["API_KEY"])',
    '+  password: process.env.DB_PASSWORD,',
    '+  const token = await getToken(req);',
    '  id-token: write'
  ]) assert.equal(redactString(text), text);
});

test('a weak password ending in -ed or -ing is not taken for status prose', () => {
  assert.equal(redactString('password: amazing user bob'), 'password: [REDACTED] user bob');
  assert.equal(redactString('secret: qwerting the api'), 'secret: [REDACTED] the api');
  for (const text of ['secret: rotated successfully', 'password: changed by admin', 'token: expired at 12:00', 'otp: sent via sms']) assert.equal(redactString(text), text);
});

test('credentials later in a URL with a bracketed IPv6 host are masked', () => {
  assert.equal(redactString('http://[::1]:8080/x?u=admin:hunter2Secret@y'), 'http://[::1]:8080/x?u=[REDACTED]@y');
  assert.equal(redactString('see http://[::1]/x/admin:hunter2Secret@y now'), 'see http://[::1]/[REDACTED]@y now');
  for (const text of ['http://[::1]:8080/a@b', 'http://[2001:db8::1]/users/@me']) assert.equal(redactString(text), text);
  assert.equal(redactString('postgres://admin:hunter2Secret@[::1]:5432/db'), 'postgres://[REDACTED]@[::1]:5432/db');
});

test('"await" is left readable only before a function call', async () => {
  const { redactString } = await import('../lib/redaction.mjs');
  for (const line of ['token = await S3cretToken123', 'PASSWORD=await hunter2Secret', 'password: await Hunter2(x)']) {
    const out = redactString(line);
    assert.ok(!/S3cretToken123|hunter2Secret|Hunter2/.test(out), `${line} -> ${out}`);
  }
  assert.equal(redactString('const token = await getToken(req);'), 'const token = await getToken(req);');
});
