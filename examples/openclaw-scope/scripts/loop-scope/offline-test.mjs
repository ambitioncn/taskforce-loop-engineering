import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const root = fs.mkdtempSync('/tmp/fixtures-');
fs.cpSync(
  fileURLToPath(new URL('.', import.meta.url)),
  root + '/scripts/loop-scope',
  { recursive: true },
);
process.chdir(root);
const a = await import(root + '/scripts/loop-scope/isolated.mjs'),
  o = await import(root + '/scripts/loop-scope/observe.mjs');
const write = (file, data) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data), { mode: 0o600 });
};
const hash = (data) => createHash('sha256').update(data).digest('hex');
const reg = {},
  registry = 'configs/isolated-projects.json';
for (const name of ['orchid', 'cedar']) {
  const dir = 'projects/' + name,
    q = a.key(dir),
    git = (...args) =>
      execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const file = name + '/nested/data',
    manifest = 'configs/fixtures/' + name + '.json';
  write(dir + '/package.json', {
    name,
    scripts: {
      test: `node -e "if(require('fs').readFileSync('${file}','utf8')!=='${name}'||process.env.npm_config_offline!=='true')process.exit(2)"`,
    },
  });
  git('init', '-q');
  git('add', '.');
  git(
    '-c',
    'user.name=Test',
    '-c',
    'user.email=test@example.invalid',
    'commit',
    '-qm',
    'fixture',
  );
  write(dir + '/' + file, 0);
  fs.writeFileSync(dir + '/' + file, name);
  write(a.registry + '/' + q + '.json', { dir });
  const backlogSource = 'runtime/loops/projects/' + name + '/backlog/test.json';
  write(backlogSource, {
    items: [{ id: 'test', scope: 'local_only', externalActionsAllowed: false }],
  });
  const spec = 'configs/loops/projects/' + name + '.json';
  write(spec, {
    project: name,
    itemReview: 'required',
    checks: ['npm test'],
    queues: [{ queue: q, kind: 'code', autostart: true }],
    backlogSource,
  });
  reg[name] = {
    dir,
    head: git('rev-parse', 'HEAD'),
    specHash: hash(fs.readFileSync(spec)),
  };
  write(a.base + q + '/active/Test.json', {
    queue: q,
    id: 'Test',
    projectId: name,
    backlogItemId: 'test',
  });
  const m = {
    version: 1,
    roots: [name],
    files: [file],
    trees: [],
    sha256: hash(
      Buffer.concat([Buffer.from(file + '\0'), Buffer.from(hash(name), 'hex')]),
    ),
  };
  if (name === 'cedar') {
    m.files = [];
    m.trees = [name + '/nested'];
  }
  const pin = (value) => {
    write(manifest, value);
    reg[name].fixtureHash = hash(fs.readFileSync(manifest));
    write(registry, reg);
  };
  pin(m);
  const b = a.binding(q, 'Test', true),
    cmd = a.verification(b);
  assert(
    o
      .annotate({ task_id: 'Test' }, q)
      .supplemental_instructions.some((x) => x.includes(cmd)),
  );
  const run = (success = false, queue = q) => {
    const r = spawnSync(
      'python3',
      ['-I', root + '/scripts/loop-scope/offline.py', queue],
      { cwd: b.work, encoding: 'utf8' },
    );
    assert.equal(r.status === 0, success, r.stderr);
  };
  run(true);
  run(false, a.key('projects/elsewhere'));
  write(manifest, {});
  run();
  for (const bad of [
    '../x',
    '/tmp/x',
    'other/x',
    name + '/../x',
    name + '/.git/x',
  ]) {
    pin({ ...m, files: [bad], trees: [] });
    run();
  }
  pin({ ...m, sha256: '0'.repeat(64) });
  run();
  assert(!fs.existsSync(b.work + '/' + name));
  pin(m);
  fs.renameSync(dir + '/' + file, dir + '/saved');
  fs.symlinkSync('../../saved', dir + '/' + file);
  run();
  fs.unlinkSync(dir + '/' + file);
  fs.linkSync(dir + '/saved', dir + '/' + file);
  run();
  fs.unlinkSync(dir + '/saved');
  write(b.work + '/' + name + '/keep', 123);
  run();
  assert.equal(fs.readFileSync(b.work + '/' + name + '/keep', 'utf8'), '123');
  fs.renameSync(b.work + '/' + name, b.work + '/saved');
  write(b.work + '/package.json', { scripts: { test: 'exit 7' } });
  run();
  assert(!fs.existsSync(b.work + '/' + name));
  console.log(
    name,
    'passed: dispatch instruction, npm, queue, manifest, traversal, allowlist, digest, links, collision, failure cleanup',
  );
}
