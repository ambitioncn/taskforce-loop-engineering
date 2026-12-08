// Business outcomes and state kernel: grandfathering of unsequenced
// checkpoints follows enforcement epochs observed before a dispatch, and
// effect keys are dictionary keys, never Object.prototype members.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { outcomeCheckpointGate } from '../lib/business-outcomes.mjs';
import { enqueueTask, runQueueOnce, writeAcceptanceReviews } from '../lib/core.mjs';
import { TransactionalStateKernel } from '../lib/transactional-state-kernel.mjs';

const temp = (prefix) => mkdtemp(path.join(os.tmpdir(), prefix));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const owner = `pid:${process.pid}`;

// 1. Grandfathered (legacy unsequenced) checkpoints
async function outcomeFixture() {
  const root = await temp('outcomes-epoch-');
  for (const d of ['configs/loops/outcomes', 'sources', 'src', 'task/checkpoints', 'task/reviews']) await mkdir(path.join(root, d), { recursive: true });
  await writeFile(path.join(root, 'sources/terminal.json'), JSON.stringify({ terminalState: { accepted: false } }));
  await writeFile(path.join(root, 'sources/backlog.json'), JSON.stringify({ items: [{ id: 'req', required: true, status: 'planned' }] }));
  await writeFile(path.join(root, 'src/app.js'), 'v1');
  await writeFile(path.join(root, 'validator.mjs'), 'export{}');
  const setMode = (mode) => writeFile(path.join(root, 'configs/loops/outcomes/fixture.json'), JSON.stringify({
    task_id: 'fixture', mode, baseline_sequence: 0, inputs: ['src'],
    source_refs: { terminal: 'sources/terminal.json', backlog: 'sources/backlog.json' },
    batches: [{ id: 'flow', criteria: ['c.ok'], steps: [{ id: 'real', script: 'validator.mjs', script_sha256: sha('export{}'), argv: ['$NODE', path.join(root, 'validator.mjs')], cwd: 'src', timeout_ms: 2000 }] }]
  }));
  const checkpoint = (id, extra = {}) => ({ task_id: 'fixture', loop_run_id: 'run', checkpoint_id: id, milestone_id: 'flow', created_at: new Date().toISOString(), status: 'ready_for_acceptance', summary: 'done', verification: ['checked'], risks: [], blockers: [], delivery: { kind: 'business', batch_id: 'flow' }, ...extra });
  const write = (value) => writeFile(path.join(root, 'task/checkpoints', value.checkpoint_id + '.json'), JSON.stringify(value));
  // beforeDispatch marks the pass a run makes before dispatching a worker.
  const review = (options = {}) => writeAcceptanceReviews(root, 'q', { id: 'fixture' },
    { contract: { task_id: 'fixture', risk_level: 'low', requires_human_gate: false } },
    { plan: { rubric: [], functional_checks: [], regression_checks: [], negative_tests: [], automation: [], critic_profile: { critics: [] } } },
    { checkpointsDir: 'task/checkpoints', reviewsDir: 'task/reviews' }, options);
  const statuses = (result) => Object.fromEntries(result.reviews.map((item) => [item.checkpointId, item.status]));
  return { root, setMode, checkpoint, write, review, statuses };
}

test('outcomes: a checkpoint written while the policy turns to enforce mid-turn is not grandfathered', async () => {
  const { root, setMode, checkpoint, write, review, statuses } = await outcomeFixture();
  await setMode('shadow');
  await review({ persist: false, beforeDispatch: true });
  await setMode('enforce'); // operator switches during the worker turn
  const late = checkpoint('late', { project_completion: 'accepted' });
  await write(late);
  const after = await review(); // post-dispatch pass: the first one under enforce
  assert.equal(statuses(after).late, 'revise');
  const gate = await outcomeCheckpointGate(root, 'fixture', late, JSON.stringify(late));
  assert.equal(gate.ok, false);
  assert.notEqual(gate.grandfathered, true);
  assert.match(gate.error, /nonnegative integer sequence/);
});

test('outcomes: enforce -> shadow -> enforce keeps checkpoints accepted during the shadow period', async () => {
  const { setMode, checkpoint, write, review, statuses } = await outcomeFixture();
  await setMode('enforce');
  await review({ beforeDispatch: true }); // first epoch: nothing legacy yet
  await setMode('shadow');
  await review({ beforeDispatch: true }); // a run under shadow closes the epoch
  await write(checkpoint('shadow-era'));
  assert.equal(statuses(await review())['shadow-era'], 'accepted');
  await setMode('enforce');
  for (let pass = 0; pass < 2; pass += 1) {
    assert.equal(statuses(await review({ beforeDispatch: pass === 0 }))['shadow-era'], 'accepted');
  }
  // Still nothing written after the new epoch opened is grandfathered.
  await write(checkpoint('later'));
  assert.equal(statuses(await review({ beforeDispatch: true })).later, 'revise');
});

test('outcomes: a grandfathered checkpoint claiming project completion still needs the original scope', async () => {
  const { root, setMode, checkpoint, write, review, statuses } = await outcomeFixture();
  const old = checkpoint('old', { project_completion: 'accepted' });
  await write(old);
  await setMode('enforce');
  assert.equal(statuses(await review({ beforeDispatch: true })).old, 'revise');
  const gate = await outcomeCheckpointGate(root, 'fixture', old, JSON.stringify(old));
  assert.equal(gate.ok, false);
  assert.equal(gate.grandfathered, true);
  assert.match(gate.error, /original project scope still unmet/);
});

test('outcomes: a run fails closed when the outcome policy appears during the worker turn', async () => {
  const root = await temp('outcomes-midturn-');
  for (const d of ['configs/loops/outcomes', 'sources', 'src']) await mkdir(path.join(root, d), { recursive: true });
  await writeFile(path.join(root, 'sources/terminal.json'), JSON.stringify({ terminalState: { accepted: false } }));
  await writeFile(path.join(root, 'sources/backlog.json'), JSON.stringify({ items: [{ id: 'req', required: true, status: 'planned' }] }));
  await writeFile(path.join(root, 'src/app.js'), 'v1');
  await writeFile(path.join(root, 'validator.mjs'), 'export{}');
  const { task } = await enqueueTask(root, { queue: 'midturn', title: 'Fix label download', task: 'Fix the label download bug.' });
  const policy = {
    task_id: task.id, mode: 'enforce', baseline_sequence: 0, inputs: ['src'],
    source_refs: { terminal: 'sources/terminal.json', backlog: 'sources/backlog.json' },
    batches: [{ id: 'flow', criteria: ['c.ok'], steps: [{ id: 'real', script: 'validator.mjs', script_sha256: sha('export{}'), argv: ['$NODE', path.join(root, 'validator.mjs')], cwd: 'src', timeout_ms: 2000 }] }]
  };
  // The worker turn is when the operator enables enforcement; the worker
  // writes an unsequenced ready checkpoint claiming the project is done.
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import{readFile,writeFile}from'node:fs/promises';import{publishCheckpointFile}from ${JSON.stringify(new URL('../lib/checkpoint-transaction.mjs',import.meta.url).href)};const e=process.env;async function publishWorker(file,bytes){const a={revision:e.LOOP_CHECKPOINT_REVISION,generation:Number(e.LOOP_CHECKPOINT_GENERATION),attempt:Number(e.LOOP_CHECKPOINT_ATTEMPT),checkpointId:e.LOOP_CHECKPOINT_ID};await publishCheckpointFile(file,a,{...JSON.parse(bytes),checkpoint_id:a.checkpointId,generation:a.generation,attempt:a.attempt});}import path from'node:path';
const plan=JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE,'utf8')),schema=plan.checkpoint_schema;
await writeFile(path.join('configs/loops/outcomes',process.env.LOOP_TASK_ID+'.json'),${JSON.stringify(JSON.stringify(policy))});
await publishWorker(path.join(process.env.LOOP_CHECKPOINTS_DIR,schema.checkpoint_id+'.json'),JSON.stringify({task_id:process.env.LOOP_TASK_ID,loop_run_id:process.env.LOOP_RUN_ID,checkpoint_id:schema.checkpoint_id,milestone_id:schema.milestone_id,created_at:new Date().toISOString(),status:'ready_for_acceptance',project_completion:'accepted',summary:'done',files_changed:['src/app.js'],verification:['checked'],blockers:[],risks:[],delivery:{batch_id:'flow',kind:'business'}}));`);
  const result = await runQueueOnce(root, { queue: 'midturn', dispatcher: '"' + process.execPath + '" "' + worker + '"', checkpointPollMs: 0, progressHeartbeatMs: 0 });
  assert.equal(result.run.status, 'verify_failed', JSON.stringify(result.run.finalJudgement));
  assert.match(JSON.stringify(result.run.verification), /business_outcome_policy_changed/);
  assert.equal(result.run.acceptanceReviews.accepted, 0);
  const legacy = await readFile(path.join(root, 'runtime/loops/business-outcomes', task.id, 'legacy-unsequenced-checkpoints.json'), 'utf8').catch(() => null);
  assert.equal(legacy, null, 'a run that started without enforcement opens no epoch');
});

// 2. Transactional state kernel effect bookkeeping
const PROTO_KEYS = ['constructor', 'toString', 'hasOwnProperty', '__proto__', 'valueOf'];

test('kernel: effect keys named after Object.prototype members are applied, not treated as replays', async () => {
  const kernel = new TransactionalStateKernel(path.join(await temp('kernel-proto-'), 'kernel'));
  const first = await kernel.transact({ owner, effects: PROTO_KEYS.map((key) => ({ type: 'evidence', key, payload: { key } })) });
  assert.equal(first.replayed, 0);
  assert.equal(first.receipts.length, PROTO_KEYS.length);
  const state = await kernel.inspect();
  for (const key of PROTO_KEYS) assert.ok(Object.hasOwn(state.applied_effects, key), key);
  assert.equal(Object.getPrototypeOf(state.applied_effects), null);
  const again = await kernel.transact({ owner, effects: PROTO_KEYS.map((key) => ({ type: 'evidence', key, payload: { key } })) });
  assert.equal(again.replayed, PROTO_KEYS.length);
  assert.equal((await kernel.verifyReceiptChain()).count, PROTO_KEYS.length);
});

test('kernel: replayEffect executes a prototype-named effect once and then replays it', async () => {
  const kernel = new TransactionalStateKernel(path.join(await temp('kernel-proto-replay-'), 'kernel'));
  for (const key of PROTO_KEYS) {
    let runs = 0;
    const effect = { type: 'external_action', key, payload: { key } };
    const first = await kernel.replayEffect(effect, async () => { runs += 1; return { ok: key }; }, { owner });
    assert.equal(first.executed, true, key);
    const second = await kernel.replayEffect(effect, async () => { runs += 1; return {}; }, { owner });
    assert.equal(second.replayed, true, key);
    assert.equal(runs, 1, key);
  }
  const state = await kernel.inspect();
  assert.deepEqual(Object.keys(state.state.effect_outcomes).sort(), [...PROTO_KEYS].sort());
  assert.deepEqual(state.state.effect_outcomes.__proto__, { ok: '__proto__' });
});

test('kernel: a prototype-named pending effect left by a crash is reported and reconcilable', async () => {
  const kernel = new TransactionalStateKernel(path.join(await temp('kernel-proto-pending-'), 'kernel'));
  const effect = { type: 'external_action', key: 'constructor', payload: { n: 1 } };
  await assert.rejects(kernel.replayEffect(effect, async () => { throw new Error('crash'); }, { owner }), /crash/);
  const pending = await kernel.replayEffect(effect, async () => assert.fail('must not re-run'), { owner });
  assert.equal(pending.reconcileRequired, true);
  await assert.rejects(kernel.reconcileEffect({ type: 'external_action', key: 'toString', payload: { n: 1 } }, { executed: false, owner }), /No pending effect/);
  assert.deepEqual(await kernel.reconcileEffect(effect, { executed: false, owner }), { reconciled: 'cleared' });
  assert.equal((await kernel.replayEffect(effect, async () => ({}), { owner })).executed, true);
});

test('kernel: state.json written by an older version is read as a dictionary', async () => {
  const dir = path.join(await temp('kernel-proto-old-'), 'kernel');
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'state.json'), JSON.stringify({
    version: 1, generation: 1, fencing_token: 1, status: 'initialized', state: {},
    applied_effects: { known: { receipt: 'r', generation: 1 } }, pending_effects: {}, receipts: [], last_receipt: null, completion: null
  }));
  const kernel = new TransactionalStateKernel(dir);
  const state = await kernel.inspect();
  assert.equal(Object.getPrototypeOf(state.applied_effects), null);
  assert.equal(Object.getPrototypeOf(state.pending_effects), null);
  let ran = false;
  assert.equal((await kernel.replayEffect({ type: 'evidence', key: 'hasOwnProperty', payload: {} }, async () => { ran = true; return {}; }, { owner })).executed, true);
  assert.equal(ran, true);
  assert.equal((await kernel.replayEffect({ type: 'evidence', key: 'known', payload: {} }, async () => assert.fail('replayed'), { owner })).replayed, true);
});
