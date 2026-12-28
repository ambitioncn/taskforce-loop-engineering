// Rehearse a release in a copy of the packed tree. Never edit the checkout
// or replace any of the hashes for published versions.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const temp = mkdtempSync(path.join(tmpdir(), 'scope-release-'));
const root = path.join(temp, 'fixture');
const pack = cwd => path.join(temp, execFileSync('npm', ['pack', '--silent', '--ignore-scripts',
  '--pack-destination', temp], { cwd, encoding: 'utf8' }).trim());
const read = name => readFileSync(path.join(root, name));
const save = (name, value) => writeFileSync(path.join(root, name), JSON.stringify(value));
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const verifier = path.resolve('examples/openclaw-scope/ci.mjs');
const check = archive => [verifier, 'release', archive];

try {
  mkdirSync(root);
  execFileSync('tar', ['-xzf', pack(process.cwd()), '--strip-components=1', '-C', root]);
  const version = '0.0.0-test';
  save('package.json', { ...JSON.parse(read('package.json')), version });
  const name = 'examples/openclaw-scope/scripts/loop-scope/pins.json';
  const pins = JSON.parse(read(name));
  const digest = file => hash(path.join(root, file));
  const core = digest('lib/core.mjs');
  const cli = digest('bin/loop-engineering.mjs');
  const taskRisk = digest('lib/task-risk.mjs');
  function reject(entry, key) {
    pins[version] = entry;
    save(name, pins);
    const bad = spawnSync(process.execPath, check(pack(root)), { cwd: root, encoding: 'utf8' });
    assert.equal(bad.status, 1, bad.stderr);
    assert.ok(bad.stderr.includes('Missing or stale release pin for ' + version + ': ' + key), bad.stderr);
  }
  reject({ core, cli }, 'taskRisk');
  reject({ core: '0'.repeat(64), cli, taskRisk }, 'core');
  pins[version] = { core, cli, taskRisk };
  save(name, pins);
  const archive = pack(root);
  const before = hash(archive);
  execFileSync(process.execPath, check(archive), { cwd: root, stdio: 'inherit' });
  assert.equal(hash(archive), before);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
