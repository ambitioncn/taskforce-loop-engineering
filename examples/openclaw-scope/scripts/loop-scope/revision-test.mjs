import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { eligible, reconcile, snapshot } from './revision.mjs';
import { base, registry } from './router.mjs';
const hash = (LANG) =>
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import {digest} from '${new URL('./changes.mjs', import.meta.url).href}';console.log(digest({'中文':1,'alpha':2,'测试':3}))`,
    ],
    { env: { LANG }, encoding: 'utf8' },
  );
assert.equal(hash('en_US.UTF-8'), hash('zh_CN.UTF-8'));
const cwd = process.cwd(),
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'revision-'));
try {
  process.chdir(root);
  fs.mkdirSync(registry, { recursive: true });
  const put = (f, data) => {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, JSON.stringify(data));
  };
  const q = 'demo',
    dir = base + q + '/',
    t = {
      queue: q,
      id: 'example',
      status: 'needs_revision',
      enqueuedAt: new Date(Date.now() + 1000).toISOString(),
      runPath: 'run',
      source: {
        channel: 'mock',
        account: 'demo',
        target: 'test',
        message_id: 'one',
      },
    },
    j = {
      task_id: t.id,
      outcome: t.status,
      requires_human_gate: false,
      dispatch_status: 'completed',
      generated_by: 'deterministic_final_judge_v1',
    },
    r = {
      task_id: t.id,
      status: 'requested',
      requires_human_gate: false,
      revision_goals: ['fix'],
      generated_by: 'deterministic_revision_request_v1',
    };
  for (const patch of [
    { projectId: 'demo' },
    { waitingGateId: 'gate' },
    { source: {} },
    { revisionRound: 3, backlogItemId: 'item' },
  ])
    assert(!eligible({ ...t, ...patch }, j, r, q));
  assert(!eligible(t, { ...j, requires_human_gate: true }, r, q));
  put('policy.json', {
    revisionPolicy: { enabled: true, maxRevisionRounds: 2 },
  });
  put(dir + 'inbox/example.json', t);
  const before = snapshot(q);
  fs.renameSync(dir + 'inbox', dir + 'failed');
  put(dir + 'tasks/example/final_judgement.json', j);
  put(dir + 'tasks/example/revision_request.json', r);
  let count = 0,
    paused = true;
  const api = {
    queueStatus: async () => ({ paused }),
    queueRevisionPlan: async () => ({
      canEnqueue: true,
      revisionSource: 'acceptance',
    }),
    queueRevisionNext: async () => count++,
  };
  const tick = () => reconcile(q, [], true, 'policy.json', api);
  await reconcile(q, before, false, 'policy.json', api);
  await tick();
  assert.equal(count, 0);
  const now = Date.now();
  Date.now = () => now + 120000;
  await tick();
  assert.equal(count, 0);
  paused = false;
  await tick();
  await tick();
  assert.equal(count, 1);

  // A task with damaged records is stopped and the next one still proceeds.
  const names = ['a-damaged', 'b-healthy'];
  for (const id of names) {
    put(dir + 'failed/' + id + '.json', { ...t, id });
    put(dir + 'tasks/' + id + '/final_judgement.json', { ...j, task_id: id });
    put(dir + 'tasks/' + id + '/revision_request.json', { ...r, task_id: id });
  }
  const revised = [];
  api.queueRevisionNext = async (_root, _q, id) => revised.push(id);
  await reconcile(q, names.map((id) => id + '.json'), false, 'policy.json', api);
  fs.writeFileSync(dir + 'tasks/a-damaged/final_judgement.json', '{bad');
  Date.now = () => now + 240000;
  await tick();
  assert.deepEqual(revised, ['b-healthy']);
  await tick();
  assert.deepEqual(revised, ['b-healthy']);
  // Damage found while enrolling does not stop later tasks either.
  await reconcile(q, names.map((id) => id + '.json'), false, 'policy.json', api);
  const enrolled = JSON.parse(fs.readFileSync(registry + '/' + q + '.revisions-v1'));
  assert.deepEqual(Object.keys(enrolled), ['b-healthy.json']);
  // An unreadable task could be an existing revision: never risk a duplicate.
  Date.now = () => now + 480000;
  fs.writeFileSync(dir + 'failed/unrelated.json', '{bad');
  await assert.rejects(tick(), /unreadable revision input .*unrelated\.json/);
  assert.deepEqual(revised, ['b-healthy']);
} finally {
  process.chdir(cwd);
  fs.rmSync(root, { recursive: true, force: true });
}
