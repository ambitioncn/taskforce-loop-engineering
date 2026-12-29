import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { key, routeControls } from './router.mjs';
import { installation } from './installation.mjs';

const a = key('projects/a'), b = key('projects/b');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
function checked(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  return result.stdout;
}
function fixture(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), 'routing-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['scripts', 'configs']) fs.cpSync(dir, path.join(root, dir), { recursive: true, filter: f => path.basename(f) !== 'isolated-projects.json' });
  const write = (file, data) => fs.writeFileSync(path.join(root, file), data);
  for (const dir of ['projects/a', 'projects/b']) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    write(dir + '/README.md', 'original');
  }
  write('scripts/loops/openclaw-loop-notify.mjs', "process.stdin.resume(); console.log('ok')");
  write('scripts/loops/openclaw-loop-dispatch.mjs', "throw Error('unexpected launch')");
  const run = (...args) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 60000 });
  const entry = (...args) => run('scripts/loops/openclaw-loop.mjs', ...args);
  let counter = 0;
  const route = message => entry('route', '--message', message, '--source-channel', 'test',
    '--source-target', 'chat', '--source-account', 'test', '--source-message-id', String(++counter), '--json');
  const dir = queue => path.join(root, 'runtime/loops', queue);
  const inbox = queue => fs.readdirSync(path.join(dir(queue), 'inbox'));
  const enqueue = project => checked(route('Use Loop Engineering: Queue this only. Update projects/' + project));
  return { root, write, run, entry, route, dir, inbox, enqueue };
}

test('Chinese queue-only controls do not launch a worker', t => {
  const f = fixture(t);
  for (const cue of ['只入队', '只排队', '暂不执行', '不立即执行']) {
    assert.doesNotMatch(checked(f.route('走 loop：' + cue + '。修改 projects/a 的 README.md')), /worker_started/);
  }
  assert.equal(f.inbox(a).length, 4);
  assert.equal(fs.existsSync(path.join(f.dir(a), 'launches')), false);
});
test('English queue-only controls and internal relay still defer launch', t => {
  const f = fixture(t);
  assert.doesNotMatch(checked(f.route('Use Loop Engineering: Do not execute it yet. Update projects/b')), /worker_started/);
  assert.equal(f.inbox(b).length, 1);
  assert.equal(routeControls('ordinary message', true).queueOnly, true);
  assert.equal(routeControls('走 loop：修改 projects/b', false).queueOnly, false);
});
for (const message of ['继续当前 loop，修改 projects/a，只入队', 'Use Loop Engineering: Amend current loop: projects/a; Queue this only']) {
  test('amend instead of duplicating: ' + message, t => {
    const f = fixture(t);
    f.enqueue('a');
    const before = f.inbox(a);
    assert.match(checked(f.route(message)), /active_task_amended/);
    assert.deepEqual(f.inbox(a), before);
    const amendment = read(path.join(f.dir(a), 'tasks', before[0].slice(0, -5), 'amendments/0001.json'));
    assert.equal(amendment.instruction, message);
    for (const cue of ['继续这个 loop', '给当前 loop 补充', '补充当前 loop', 'Continue the current loop'])
      assert.equal(routeControls(cue, false).amendment, true);
  });
}
for (const cue of ['Amend current loop', 'Replace current loop']) {
  test(cue + ' cannot redirect B to A', t => {
    const f = fixture(t);
    f.enqueue('a');
    const before = f.inbox(a);
    const r = f.route('Use Loop Engineering: ' + cue + ': Queue this only. Update projects/b');
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /project does not match/);
    assert.deepEqual(f.inbox(a), before);
    assert.equal(fs.existsSync(path.join(f.dir(a), 'tasks', before[0].slice(0, -5), 'amendments')), false);
    assert.equal(fs.existsSync(f.dir(b)), false);
  });
}
test('multiple queues require an unambiguous matching project', t => {
  const f = fixture(t);
  f.enqueue('a');
  f.enqueue('b');
  assert.match(f.route('继续当前 loop，只入队').stderr, /ambiguous queue/);
  assert.match(f.route('继续当前 loop，projects/a projects/b，只入队').stderr, /ambiguous or untrusted/);
  const reply = checked(f.route('继续当前 loop，修改 projects/b，只入队'));
  assert.match(reply, /active_task_amended/);
  assert.ok(reply.includes(b));
  assert.ok(fs.existsSync(path.join(f.dir(b), 'tasks', f.inbox(b)[0].slice(0, -5), 'amendments/0001.json')));
});

function dispatchFixture(f, fault, source = 'projects/b/README.md') {
    f.write('scripts/loops/openclaw-loop-dispatch.mjs', `
      import fs from 'node:fs';
      import { spawnSync } from 'node:child_process';
      const env = process.env, fault = ${JSON.stringify(fault)};
      const schema = JSON.parse(fs.readFileSync(env.LOOP_DEV_PLAN_FILE)).checkpoint_schema;
      const source = ${JSON.stringify(source)};
      fs.appendFileSync(source, ' changed');
      const cp = {...schema, loop_run_id:env.LOOP_RUN_ID, created_at:new Date().toISOString(), sequence:1,
        status:'ready_for_acceptance', summary:'Updated fixture documentation.', files_changed:[source],
        verification:['Checked the fixture documentation.'], blockers:[], risks:[], next_action:'complete'};
      if (fault==='task') cp.task_id='other';
      if (fault==='id') cp.checkpoint_id='cp99';
      if (fault==='run') cp.loop_run_id='other';
      if (fault==='missing-run') delete cp.loop_run_id;
      if (fault.endsWith('-block') || fault==='block') {
        Object.assign(cp, {status:'needs_human_input', blockers:['Owner to confirm this specific change'], next_action:'Wait for owner'});
        if (fault==='foreign-block') cp.task_id='other-task';
        if (fault==='stale-block') cp.loop_run_id='previous-run';
        if (fault==='otherid-block') cp.checkpoint_id='cp9';
      }
      if (fault==='edge' || fault==='over') {
        cp.details='';
        cp.details='x'.repeat(1024*1024 + Number(fault==='over') - Buffer.byteLength(JSON.stringify(cp)));
      }
      const file=env.LOOP_CHECKPOINTS_DIR+'/'+(fault==='filename'?'cp99':schema.checkpoint_id)+'.json';
      fs.writeFileSync(file,JSON.stringify(cp));
      const probe=spawnSync(process.execPath,['scripts/loop-scope/evidence-preflight.mjs',file,env.LOOP_RUN_ID],{encoding:'utf8'});
      fs.writeFileSync(file+'.probe',JSON.stringify({status:probe.status,stderr:probe.stderr}));
    `);
}

for (const fault of ['task', 'id', 'filename', 'run', 'missing-run', 'none']) {
  test('preflight, receipt and formal verdict agree: ' + fault, t => {
    const f = fixture(t);
    dispatchFixture(f, fault);
    f.enqueue('b');
    const task = path.join(f.dir(b), 'tasks', f.inbox(b)[0].slice(0, -5));
    const result = f.entry('run-background', b, '--json');
    const ok = fault === 'none';
    const probe = read(path.join(task, 'checkpoints', (fault === 'filename' ? 'cp99' : 'cp1') + '.json.probe'));
    assert.equal(probe.status, ok ? 0 : 2, probe.stderr);
    const receipt = read(path.join(task, fs.readdirSync(task).find(x => x.endsWith('.preflight.json'))));
    assert.equal(receipt.checks.length, 1);
    assert.equal(receipt.checks[0].valid, ok);
    const judgement = read(path.join(task, 'final_judgement.json'));
    assert.equal(judgement.outcome, ok ? 'ready_to_apply' : 'needs_revision', result.stderr);
    if (!ok) {
      assert.match(probe.stderr, /assignment mismatch/);
      assert.match(receipt.checks[0].errors.join(), /assignment mismatch/);
      const reviews = fs.readdirSync(path.join(task, 'reviews')).filter(name => name.endsWith('.json'));
      assert.ok(reviews.length);
      for (const review of reviews) assert.equal(read(path.join(task, 'reviews', review)).status, 'revise');
    }
  });
}

test('installer preserves a custom wrapper and accepts an already installed entry', t => {
  const f = fixture(t);
  checked(f.run('scripts/loop-scope/install.mjs', '--apply'));
  const file = 'scripts/loops/openclaw-loop.mjs';
  const custom = '// local customization\n';
  f.write(file, custom);
  assert.match(f.run('scripts/loop-scope/install.mjs', '--apply').stderr, /wrapper drift/);
  assert.equal(fs.readFileSync(path.join(f.root, file), 'utf8'), custom);
});
test('Feishu escaped hyphens still find the queue that asked the question', t => {
  const f = fixture(t);
  f.enqueue('a');
  const id = f.inbox(a)[0].slice(0, -5);
  const gates = 'runtime/loops/' + a + '/human-input/gates/';
  fs.mkdirSync(path.join(f.root, gates), { recursive: true });
  f.write(gates + id + '.cp-1.json', '{}');
  const reply = (channel, n) => f.entry('route', '--message', 'LOOP ' + (id + ':cp-1').replaceAll('-', '\\-') + ' yes',
    '--source-channel', channel, '--source-target', 'chat', '--source-account', 'test', '--source-message-id', 'reply' + n, '--json');
  assert.match(reply('feishu', 1).stderr, new RegExp('"queue":"' + a + '"'));
  assert.doesNotMatch(reply('test', 2).stderr, new RegExp('"queue":"' + a + '"'));
});
test('a scheduled tick skips a drifted project and still reaches later queues', t => {
  const f = fixture(t);
  for (const name of ['a', 'b']) f.enqueue(name);
  // Drift the scope that is visited first, so the other one comes after it.
  const [drifted, later] = [a, b].sort();
  const name = drifted === a ? 'a' : 'b';
  fs.mkdirSync(path.join(f.root, 'configs/loops/projects'), { recursive: true });
  f.write('configs/loops/projects/' + name + '.json', '{}');
  fs.writeFileSync(path.join(f.root, 'configs/isolated-projects.json'), JSON.stringify({
    [name]: { dir: 'projects/' + name, head: '0'.repeat(40), specHash: '0'.repeat(64) }
  }), { mode: 0o600 });
  const result = f.entry('scheduler-tick', '--json');
  assert.equal(result.status, 1);
  assert.match(result.stderr, new RegExp(drifted + ' project policy drift: ' + name));
  const ticked = queue => fs.existsSync(path.join(f.dir(queue), 'scheduler/state.json'));
  assert.deepEqual([ticked('agent-tasks'), ticked(drifted), ticked(later)], [true, false, true], result.stderr);
  assert.equal(f.inbox(drifted).length, 1);
});
test('changed npm bytes stop the runner before queue mutation', t => {
  const f = fixture(t);
  const prefix = path.join(f.root, 'different prefix');
  const pkg = path.join(prefix, 'lib/node_modules/taskforce-loop-engineering');
  fs.cpSync(path.dirname(path.dirname(installation().cli)), pkg, { recursive: true });
  const files = ['lib/core.mjs', 'bin/loop-engineering.mjs', 'lib/continuation-progress.mjs'];
  if (fs.existsSync(path.join(pkg, 'lib/task-risk.mjs'))) files.push('lib/task-risk.mjs');
  const pinned = read(path.join(f.root, 'scripts/loop-scope/pins.json'))[installation().version].files;
  if (pinned) files.push('lib/file-mutex.mjs', ...Object.keys(pinned).filter(name => name.startsWith('lib/core/')).slice(0, 1));
  const stops = name => {
    const result = spawnSync(process.execPath, ['scripts/loops/openclaw-loop.mjs', 'run-once'], {
      cwd: f.root, env: { ...process.env, LOOP_SCOPE_NPM_PREFIX: prefix }, encoding: 'utf8'
    });
    assert.match(result.stderr, /installation drift/, name);
  };
  for (const name of files) {
    const file = path.join(pkg, name), data = fs.readFileSync(file);
    fs.appendFileSync(file, '\n// changed');
    stops(name);
    fs.rmSync(file);
    stops(name + ' removed');
    fs.writeFileSync(file, data);
  }
  // An unreviewed part of core, or any added module once all are pinned.
  for (const name of ['lib/core/added.mjs', ...(pinned ? ['lib/added.mjs'] : [])]) {
    const file = path.join(pkg, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
    stops(name);
    fs.rmSync(file);
  }
  assert.equal(fs.existsSync(path.join(f.root, 'runtime/loops')), false);
});
test('Doctor PATH symlink and observation resolve the same npm package', t => {
  const f = fixture(t);
  const receipt = f.root + '.receipt';
  t.after(() => fs.rmSync(receipt, { force: true }));
  checked(spawnSync('loop-engineering', ['doctor', '--root', f.root, '--json'], { cwd: f.root, encoding: 'utf8' }));
  const observe = (...args) => JSON.parse(checked(f.run('scripts/loops/observe-scope.mjs', ...args)));
  const before = observe('before', receipt, 'projects/a');
  assert.equal(before.version, installation().version);
  f.write('projects/a/README.md', 'changed');
  assert.deepEqual(observe('after', receipt, 'projects/a/README.md').verifiedClaims, ['projects/a/README.md']);
});

for (const scenario of ['control', 'plain', 'dot', 'absolute', 'edge', 'over',
  'block', 'foreign-block', 'stale-block', 'otherid-block']) {
  test('scope and checkpoint boundaries: ' + scenario, t => {
    const f = fixture(t);
    dispatchFixture(f, scenario, 'projects/a/README.md');
    const target = {
      plain: 'projects/b/README.md',
      dot: './projects/b/README.md',
      absolute: path.join(f.root, 'projects/b/README.md')
    }[scenario];
    const queue = target ? b : a;
    const routed = f.route('Use Loop Engineering: Queue this only. Update ' + (target ?? 'projects/a'));
    checked(routed);
    assert.equal(JSON.parse(routed.stderr.split('\n')[0]).queue, queue);
    const task = path.join(f.dir(queue), 'tasks', f.inbox(queue)[0].slice(0, -5));
    const result = f.entry('run-background', queue, '--json');
    const file = path.join(task, 'checkpoints/cp1.json');
    const probe = read(file + '.probe');
    const receipt = read(path.join(task, fs.readdirSync(task).find(x => x.endsWith('.preflight.json'))));
    const judgement = read(path.join(task, 'final_judgement.json'));
    const wait = scenario === 'block';
    const invalid = scenario === 'over' || scenario.endsWith('-block');
    if (['edge', 'over'].includes(scenario))
      assert.equal(fs.statSync(file).size, 1024 * 1024 + Number(invalid));
    assert.equal(probe.status, target ? 1 : invalid ? 2 : 0, probe.stderr);
    assert.equal(receipt.checks.length, 1);
    assert.equal(receipt.checks[0].valid, !target && !invalid);
    if (target || invalid) {
      const reason = target ? /out-of-scope/ : scenario === 'over' ? /bounded regular/ : /assignment mismatch/;
      assert.match(receipt.checks[0].errors.join(), reason);
      assert.match(JSON.stringify(read(path.join(task, 'reviews', scenario === 'otherid-block' ? 'cp9.json' : 'cp1.json')).failed), reason);
    }
    const files = dir => fs.existsSync(dir) ? fs.readdirSync(dir).filter(x => x.endsWith('.json')) : [];
    const gates = path.join(f.dir(queue), 'human-input/gates');
    assert.equal(files(gates).length, Number(wait));
    assert.equal(files(path.join(f.dir(queue), 'waiting')).length, Number(wait));
    if (wait) assert.equal(read(path.join(gates, files(gates)[0])).status, 'waiting_for_human');
    assert.equal(judgement.outcome, wait ? 'blocked' : target || invalid ? 'needs_revision' : 'ready_to_apply', result.stderr);
  });
}
