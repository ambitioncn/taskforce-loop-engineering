import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, chmod, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { executionScopeBroker, reapExecutionScopes } from '../lib/review-session-broker.mjs';
import { digest } from '../lib/review-host.mjs';
import { createReviewIdentityHost } from '../lib/review-identity-provider.mjs';
import { args, connectHost, running, setup } from './review-host-fixture.mjs';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import tls from 'node:tls';
import http from 'node:http';
import { X509Certificate, createHash } from 'node:crypto';

function provider() {
  return {
    async authorize(event) {
      return {
        eventSha256: digest(event),
        principal: 'dev',
        localTechnical: true,
        external: false,
        scopeSha256: digest('scope'),
        expires: Date.now() + 60000
      };
    },
    async reserve({ scopeSha256 }) {
      return {
        session: 'reviewer',
        scopeSha256,
        isolated: true,
        independent: true,
        readOnly: true,
        tools: false
      };
    },
    async release() {}
  };
}
const opts = { ...args, executionScope: true, summary: 'Only local evidence' };
for (const mode of ['missing evidence', 'submit interrupted'])
  test(mode, async (t) => {
    const { root, write } = await setup(t);
    await write('runtime/loops/opsq/active/dev.json', { id: 'dev', projectId: 'ops', backlogItemId: 'A' });
    const host = await connectHost(root),
      dir = path.join(root, 'ledger');
    await mkdir(dir, { mode: 0o700 });
    const p = provider(),
      broker = executionScopeBroker(dir, p);
    let interrupted = mode === 'submit interrupted';
    host.response = (event) => {
      if (interrupted && event.phase === 'submit') throw Error('interrupted');
      return broker(event);
    };
    await assert.rejects(
      host.api.projectItemSubmit(root, { ...opts, evidence: interrupted ? args.evidence : 'missing.txt' }),
      /does not exist|interrupted/
    );
    interrupted = false;
    assert.deepEqual(await host.api.projectItemReviews(root, 'ops'), []);
    const file = path.join(dir, digest([root, 'ops', 'A', 1]) + '.json');
    const state = await readFile(file, 'utf8').then(JSON.parse, () => null);
    assert.equal(Boolean(state), mode === 'submit interrupted');
    if (state) {
      await writeFile(file, JSON.stringify({ ...state, expires: 1 }));
      await reapExecutionScopes(dir, p);
    }
    const restarted = await connectHost(root);
    restarted.response = executionScopeBroker(dir, p);
    const res = await restarted.api.projectItemSubmit(root, opts);
    assert.equal(res.state, 'pending_review');
    assert.equal(res.submission.sequence, mode === 'submit interrupted' ? 2 : 1);
  });
for (const scope of [true, false])
  test('developer closeout with pending ' + (scope ? 'scope' : 'final') + ' review', async (t) => {
    const { root, write, read } = await setup(t);
    const { api } = await connectHost(root);
    const { task } = await api.enqueueTask(root, {
      queue: 'opsq',
      title: 'Inspect local evidence',
      projectId: 'ops',
      backlogItemId: 'A',
      taskScope: 'scoped_task',
      task: '[project-relay:ops/A]\nInspect local evidence'
    });
    await write(
      'worker.mjs',
      `import fs from 'node:fs/promises';
 import {connect,digest} from './lib/review-host.mjs';
 import {executionScopeBroker} from './lib/review-session-broker.mjs';
 import {projectItemSubmit} from './lib/core.mjs';
 import {randomUUID} from 'node:crypto';
 ${provider.toString()}
 await fs.mkdir('ledger',{mode:0o700});
 connect(${scope} ? executionScopeBroker(process.cwd()+'/ledger',provider()) : e=>({actor:'dev',developer:'dev',reviewer:'rev',receipt:randomUUID(),consumed:true,eventSha256:digest(e)}));
 const e=process.env;
 const schema=JSON.parse(await fs.readFile(e.LOOP_DEV_PLAN_FILE)).checkpoint_schema;
 await projectItemSubmit(process.cwd(),{project:'ops',item:'A',summary:'Read local files',executionScope:${scope},evidence:'evidence/metrics.txt',taskId:e.LOOP_TASK_ID,queue:'opsq'});
 await fs.writeFile('report.txt','ready');
 await fs.writeFile(e.LOOP_CHECKPOINTS_DIR+'/cp1.json',JSON.stringify({...schema,sequence:1,created_at:new Date().toISOString(),status:'ready_for_acceptance',summary:'Reviewed local report',files_changed:['report.txt'],verification:['report exists'],blockers:[],risks:[],deferred_gates:[],next_action:'complete',project_completion:'in_progress'}));`
    );
    const result = await api.runQueueOnce(root, {
      queue: 'opsq',
      dispatcher: 'node worker.mjs',
      checkpointPollMs: 0,
      progressHeartbeatMs: 0
    });
    const j = await read('runtime/loops/opsq/tasks/' + task.id + '/final_judgement.json');
    const [entry] = await api.projectItemReviews(root, 'ops');
    const refresh = await api.refreshTaskAcceptance(root, { queue: 'opsq', taskId: task.id, revalidate: true });
    assert.equal(j.missing_item_submission === true, scope);
    assert.equal(j.outcome, scope ? 'needs_revision' : 'ready_to_apply');
    const refreshed = await read('runtime/loops/opsq/tasks/' + task.id + '/final_judgement.json');
    assert.equal(refreshed.outcome, j.outcome);
    assert.equal(entry?.state, 'pending_review');
    assert.equal(result.status, scope ? 'needs_revision' : 'completed');
    assert.equal(refresh.status, scope ? 'needs_revision' : 'completed');
  });
test('cleanup on refused reservation', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ledger-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const p = provider(),
    released = [];
  p.release = async (d) => released.push(d.session);
  const reserve = p.reserve;
  p.reserve = async (req) => ({ ...(await reserve(req)), readOnly: false });
  await assert.rejects(
    executionScopeBroker(
      dir,
      p
    )({
      phase: 'prepare',
      binding: {
        purpose: 'execution_scope',
        root: '/fixture',
        project: 'p',
        item: 'a',
        sequence: 1,
        submittedBy: { taskId: 'dev', queue: 'q' },
        queue: 'q',
        specSha256: digest('spec'),
        itemSha256: digest('item')
      }
    }),
    /independent session unavailable/
  );
  await reapExecutionScopes(dir, p);
  assert.deepEqual(released, ['reviewer']);
});
test('an independent expired reservation is cleaned despite a different release error', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'release-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const id of ['1', '2'])
    await writeFile(
      path.join(dir, id.repeat(64) + '.json'),
      JSON.stringify({ next: 'review', expires: 1, reviewer: id })
    );
  const tried = new Set();
  const p = provider();
  let first;
  p.release = async ({ session }) => {
    first ??= session;
    tried.add(session);
    if (session === first) throw Error('one backend unavailable');
  };
  await assert.rejects(reapExecutionScopes(dir, p), /one backend unavailable/);
  assert.equal(tried.size, 2);
  const retried = [];
  p.release = async ({ session }) => retried.push(session);
  await reapExecutionScopes(dir, p);
  assert.deepEqual(retried, [first]);
});
test('a workspace containing spaces can prepare', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'review ledger-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const broker = executionScopeBroker(dir, provider());
  const binding = {
    purpose: 'execution_scope',
    root: '/local files/work',
    project: 'p',
    item: 'a',
    sequence: 1,
    submittedBy: { taskId: 'dev', queue: 'q' },
    queue: 'q',
    specSha256: digest('spec'),
    itemSha256: digest('item')
  };
  for (const change of [
    { root: 'relative path' },
    { root: '/invalid\0path' },
    { project: 'invalid\0id' },
    { root: '/a/../b' },
    { item: 'bad id' },
    { project: 'bad id' },
    { submittedBy: { taskId: 'bad id', queue: 'q' } }
  ])
    await assert.rejects(broker({ phase: 'prepare', binding: { ...binding, ...change } }), /binding refused/);
  await broker({ phase: 'prepare', binding });
});
test('expired pending scope can get a fresh sequence after host reconciliation', async (t) => {
  const { root, write } = await setup(t);
  await write('runtime/loops/opsq/active/dev.json', { id: 'dev', projectId: 'ops', backlogItemId: 'A' });
  const host = await connectHost(root),
    dir = path.join(root, 'ledger');
  await mkdir(dir, { mode: 0o700 });
  const p = provider();
  host.response = executionScopeBroker(dir, p);
  const first = await host.api.projectItemSubmit(root, opts);
  const file = path.join(dir, digest([root, 'ops', 'A', 1]) + '.json');
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file, 'utf8')), expires: 1 }));
  await reapExecutionScopes(dir, p);
  await assert.rejects(running(host.api, root, first.reviewTaskId), /out-of-order/);
  await assert.rejects(host.api.projectItemSubmit(root, opts), /already has submission/);
  const second = await host.api.projectItemSubmit(root, { ...opts, replace: true });
  assert.equal(second.submission.sequence, 2);
  assert.notEqual(second.submission.hostAssignment.receipt, first.submission.hostAssignment.receipt);
  await assert.rejects(host.api.projectItemSubmit(root, { ...opts, replace: true }), /not reconciled/);
  assert.equal((await host.api.projectItemReviews(root, 'ops'))[0].submission, 2);
});

const hash = (x) => createHash('sha256').update(x).digest('hex');
for (const expected of ['accept', 'reject'])
  test('local TLS integration ' + expected, async (t) => {
    const home = await mkdtemp(tmpdir() + '/identity-');
    t.after(() => rm(home, { recursive: true, force: true }));
    const write = (name, obj) => writeFile(home + '/' + name, JSON.stringify(obj), { mode: 0o600 });
    await mkdir(home + '/ledger', { mode: 0o700 });
    await write('model.json', { model: 'fixed' });
    async function certificate(name) {
      execFileSync(
        'openssl',
        [
          'req',
          '-x509',
          '-newkey',
          'ec',
          '-pkeyopt',
          'ec_paramgen_curve:P-256',
          '-nodes',
          '-subj',
          '/CN=localhost',
          '-days',
          '1',
          '-out',
          name + '.crt',
          '-keyout',
          name + '.key'
        ],
        { cwd: home, stdio: 'ignore' }
      );
      const cert = await readFile(home + '/' + name + '.crt');
      return { cert, key: await readFile(home + '/' + name + '.key'), id: hash(new X509Certificate(cert).raw) };
    }
    const a = await certificate('a'),
      b = await certificate('b'),
      server = await certificate('server');
    const listener = tls.createServer({
      ...server,
      ca: [a.cert, b.cert],
      requestCert: true,
      rejectUnauthorized: true
    });
    listener.listen(home + '/tls');
    await once(listener, 'listening');
    t.after(() => listener.close());
    async function connect(credentials) {
      const ready = once(listener, 'secureConnection');
      const client = tls.connect({
        ...credentials,
        path: home + '/tls',
        servername: 'localhost',
        ca: server.cert
      });
      const [socket] = await ready;
      t.after(() => {
        client.destroy();
        socket.destroy();
      });
      return socket;
    }
    const dev = await connect(a),
      runner = await connect(b);
    let calls = 0;
    const backend = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      const q = JSON.parse(body);
      assert.equal(q.model, 'fixed');
      assert.equal(q.tools, undefined);
      assert.equal(q.messages.length, 2);
      calls++;
      res.end(
        JSON.stringify({
          model: q.model,
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: JSON.stringify({ verdict: expected, reason: 'local evidence' })
              }
            }
          ]
        })
      );
    });
    backend.listen(home + '/model.sock');
    await once(backend, 'listening');
    await chmod(home + '/model.sock', 0o600);
    t.after(() => backend.close());
    const host = await createReviewIdentityHost(home);
    const { root, read, write: put } = await setup(t);
    await put('runtime/loops/opsq/active/dev.json', { id: 'dev', projectId: 'ops', backlogItemId: 'A' });
    const bridge = await connectHost(root);
    let grant, key;
    bridge.response = async (event) => {
      const { binding, phase } = event;
      if (phase === 'prepare') {
        key = digest([root, 'ops', 'A', binding.sequence]);
        const text = await readFile(path.join(root, args.evidence), 'utf8');
        const scope = { summary: opts.summary, localTechnical: true, external: false };
        const evidence = [{ text, sourcePath: args.evidence, sha256: hash(text) }];
        grant = {
          prepare: binding,
          scope,
          evidence,
          developer: a.id,
          runner: b.id,
          revoked: false,
          expires: Date.now() + 60000,
          verification: {
            status: 'PASS',
            inputs: digest({ prepare: binding, scope, evidence }),
            reportSha256: digest('report')
          }
        };
      } else if (phase === 'submit') grant.bindingSha256 = digest(binding);
      else if (phase === 'dispatch') grant.runId = event.runId;
      await write(key + '.json', grant);
      return host.consume(['prepare', 'submit'].includes(phase) ? dev : runner, event);
    };
    const { api } = bridge;
    let submitted = await api.projectItemSubmit(root, opts);
    if (expected === 'reject') {
      // Exercise the protected provider's exact prepare binding on recovery.
      const file = home + '/ledger/' + key + '.json';
      const original = JSON.parse(await readFile(file, 'utf8'));
      await writeFile(file, JSON.stringify({ ...original, expires: 1 }));
      assert.deepEqual(await host.reap(), [key]);
      submitted = await api.projectItemSubmit(root, { ...opts, replace: true });
      assert.equal(submitted.submission.sequence, 2);
    }
    const token = await running(api, root, submitted.reviewTaskId);
    const result = await host.infer(runner, key);
    const decision = await api.projectItemReview(root, { ...args, reviewToken: token, ...result });
    assert.equal(calls, 1);
    assert.equal(decision.state, expected === 'accept' ? 'scope_approved' : 'scope_rejected');
    assert.equal((await read('state/backlog.json')).items[0].status, 'in_progress');
    assert.deepEqual((await read('state/terminal.json')).unmet, ['A']);
    assert.ok(JSON.parse(await readFile(home + '/ledger/' + key + '.json', 'utf8')).releasedAt);
  });
