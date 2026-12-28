import fs from 'node:fs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import path from 'node:path';
process.chdir(fs.mkdtempSync('/tmp/nested-loop-'));
const a = await import('./isolated.mjs'),
  o = await import('./observe.mjs'),
  c = await import('./changes.mjs');
const write = (f, v) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(v), { mode: 0o600 });
};
const reg = {};
for (const name of ['alpha', 'beta']) {
  const dir = 'projects/' + name,
    q = a.key(dir),
    git = (...args) =>
      execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  write(dir + '/README.md', 'ok');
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
  write(a.registry + '/' + q + '.json', { dir });
  const backlogSource = 'runtime/loops/projects/' + name + '/backlog/test.json';
  write(backlogSource, {
    items: [{ id: 'test', scope: 'local_only', externalActionsAllowed: false }],
  });
  const file = 'configs/loops/projects/' + name + '.json';
  write(file, {
    project: name,
    itemReview: 'required',
    checks: ['npm test'],
    queues: [{ queue: q, kind: 'code', autostart: true }],
    backlogSource,
  });
  reg[name] = {
    dir,
    head: git('rev-parse', 'HEAD'),
    specHash: createHash('sha256').update(fs.readFileSync(file)).digest('hex'),
  };
  write(a.base + q + '/active/task.json', {
    queue: q,
    id: 'task',
    projectId: name,
    backlogItemId: 'test',
  });
}
write('configs/isolated-projects.json', reg);
for (const [name, { dir }] of Object.entries(reg)) {
  const q = a.key(dir);
  assert.equal(a.identify('继续项目 ' + name), dir);
  assert.equal(a.identify(dir), dir);
  assert.equal(
    a.choose(
      `[project-relay:${name}/test] ${dir}； runtime/loops/x`,
      [],
      false,
      true,
    ),
    q,
  );
  const b = a.binding(q, 'task', true);
  // project-plan writes the same items under `tasks`.
  const backlog = 'runtime/loops/projects/' + name + '/backlog/test.json',
    saved = fs.readFileSync(backlog);
  write(backlog, { tasks: JSON.parse(saved).items });
  assert.deepEqual(a.binding(q, 'task'), b);
  write(backlog, {});
  assert.throws(() => a.binding(q, 'task'), /invalid backlog/);
  fs.writeFileSync(backlog, saved);
  assert.equal(b.work, a.location(q, 'task'));
  assert.throws(() => a.binding(q, '../task'));
  const folder = a.base + q + '/tasks/task';
  write(folder + '/checkpoint-fence/fence.json', {
    reserved: { 'cp.json': { runId: 'run' } },
  });
  const before = await o.begin(b.work, q, null, [], 'task', 'run', {
    task_id: 'task',
    checkpoint_schema: { checkpoint_id: 'cp', task_id: 'task' },
    project_scope: { queue: q, dir },
  });
  assert.equal(await o.verifyRoots(before, q, 'task'), b.work);
  await assert.rejects(
    o.verifyRoots({ ...before, binding: { ...b, item: 'wrong' } }, q, 'task'),
  );
  write(b.work + '/file.js', 1);
  const delta = c.compare(b.work, null, before, await o.scan(b.work, null));
  assert.deepEqual(delta.files_changed, ['file.js']);
  assert.ok(
    c.claims(b.work, null, path.resolve(folder), delta, {
      files_changed: ['../file.js'],
    }).length,
  );
  write(b.work + '/runtime/x', 1);
  await assert.rejects(o.verifyRoots(before, q, 'task'), /runtime evidence/);
  fs.renameSync(b.work + '/runtime', b.work + '/saved');
  write(dir + '/README.md', 'bad');
  await assert.rejects(o.verifyRoots(before, q, 'task'));
  await assert.rejects(o.begin(b.repo, q, null, [], 'task', 'run', {}));
}
assert.throws(() => a.identify('项目 alpha projects/beta'));
assert.throws(() => a.identify('projects/alpha/../beta'));
// Drift in one project stops that project, not ordinary queues or its siblings.
const alpha = a.key('projects/alpha'),
  beta = a.key('projects/beta');
fs.appendFileSync('configs/loops/projects/alpha.json', '\n');
assert.throws(() => a.project(alpha), /project policy drift: alpha/);
assert.throws(() => a.identify('项目 alpha'), /project policy drift/);
assert.equal(a.registered(alpha), true);
assert.equal(a.project(beta).name, 'beta');
assert.equal(a.project(a.shared), undefined);
assert.equal(a.identify('summarize the notes'), null);
assert.equal(a.identify('项目 beta'), 'projects/beta');
console.log(
  'two nested repos: routing, binding, delta, escape, task, control guards passed',
);
