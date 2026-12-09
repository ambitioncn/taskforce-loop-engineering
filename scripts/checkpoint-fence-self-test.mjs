#!/usr/bin/env node
// A worker that outlives its run (a dispatcher that timed out while its agent
// session keeps going) cannot change the evidence of a judged run. Workers
// keep writing checkpoints/*.json directly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, queueHumanDecision, queueRequeue, refreshTaskAcceptance, routeLoopMessage, runQueueOnce } from '../lib/core.mjs';
import { reserveCheckpointId } from '../lib/checkpoint-fence.mjs';

// The worker writes the assigned checkpoint (status from STATUS, or nothing
// when SKIP=1) and remembers where, so the test can play the late writer.
const WORKER = `import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
const plan = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE, 'utf8')); const s = plan.checkpoint_schema;
const file = path.join(process.env.LOOP_CHECKPOINTS_DIR, s.checkpoint_id + '.json');
await writeFile(path.join(process.env.LOOP_CHECKPOINTS_DIR, '..', 'last-assigned.txt'), file);
if (process.env.SKIP !== '1') await writeFile(file, JSON.stringify({ task_id: plan.task_id, checkpoint_id: s.checkpoint_id, milestone_id: s.milestone_id, revises_checkpoint_id: s.revises_checkpoint_id, sequence: Number(s.checkpoint_id.slice(2)), created_at: new Date().toISOString(), status: process.env.STATUS ?? 'blocked', summary: 'run', files_changed: [], verification: ['checked'], blockers: process.env.STATUS === 'ready_for_acceptance' ? [] : ['needs a person'], risks: [], next_action: 'complete' }));`;

async function setup(prefix) {
  const root = await mkdtemp(path.join(tmpdir(), prefix));
  const worker = path.join(root, 'w.mjs');
  await writeFile(worker, WORKER);
  const { task } = await enqueueTask(root, { queue: 'q', title: 'inspect', task: 'Inspect a local file, then verify.' });
  const taskDir = path.join(root, 'runtime/loops/q/tasks', task.id);
  const options = { queue: 'q', dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 };
  return { root, task, taskDir, options };
}
const lateCheckpoint = (file, extra = {}) => writeFile(file, JSON.stringify({ checkpoint_id: path.basename(file, '.json'), created_at: new Date(Date.now() + 60000).toISOString(), status: 'ready_for_acceptance', summary: 'late', files_changed: [], verification: ['late'], blockers: [], risks: [], next_action: 'complete', ...extra }));

test('a checkpoint rewritten after its run was judged is put back', async () => {
  const { root, task, taskDir, options } = await setup('loop-fence-rewrite-');
  const first = await runQueueOnce(root, options);
  assert.notEqual(first.status, 'completed', 'the run ended blocked');
  const assigned = (await readFile(path.join(taskDir, 'last-assigned.txt'), 'utf8')).trim();
  const original = await readFile(assigned, 'utf8');
  await lateCheckpoint(assigned, { task_id: task.id });
  await queueRequeue(root, 'q', task.id);
  process.env.SKIP = '1';
  try { await runQueueOnce(root, options); } finally { delete process.env.SKIP; }
  assert.equal(await readFile(assigned, 'utf8'), original, 'the sealed checkpoint is restored');
  const judgement = JSON.parse(await readFile(path.join(taskDir, 'final_judgement.json'), 'utf8'));
  assert.notEqual(judgement.outcome, 'ready_to_apply', 'the late write did not finish the task');
  assert.equal(judgement.fenced_checkpoints?.[0]?.action, 'restored');
  assert.equal((await readdir(path.join(taskDir, 'checkpoint-fence/stale'))).length, 1, 'the late write is kept for inspection');
});

test('a checkpoint written under an id whose run ended without it is moved aside, and the id is not reused', async () => {
  const { root, task, taskDir, options } = await setup('loop-fence-absent-');
  process.env.SKIP = '1';
  try { await runQueueOnce(root, options); } finally { delete process.env.SKIP; }
  const assigned = (await readFile(path.join(taskDir, 'last-assigned.txt'), 'utf8')).trim();
  await lateCheckpoint(assigned, { task_id: task.id });
  await queueRequeue(root, 'q', task.id);
  process.env.STATUS = 'ready_for_acceptance';
  let second;
  try { second = await runQueueOnce(root, options); } finally { delete process.env.STATUS; }
  const reassigned = (await readFile(path.join(taskDir, 'last-assigned.txt'), 'utf8')).trim();
  assert.notEqual(reassigned, assigned, 'the next run gets a new id');
  assert.equal(await readFile(assigned, 'utf8').catch(() => null), null, 'the late file is gone from checkpoints/');
  assert.equal(second.status, 'completed', 'the real run is judged on its own checkpoint');
  const judgement = JSON.parse(await readFile(path.join(taskDir, 'final_judgement.json'), 'utf8'));
  assert.equal(judgement.fenced_checkpoints?.[0]?.action, 'quarantined');
});

test('a run judges the checkpoints its own worker writes, and checkpoints from before the fence are kept', async () => {
  const { root, taskDir, options } = await setup('loop-fence-normal-');
  process.env.STATUS = 'ready_for_acceptance';
  try { assert.equal((await runQueueOnce(root, options)).status, 'completed'); } finally { delete process.env.STATUS; }
  const fence = JSON.parse(await readFile(path.join(taskDir, 'checkpoint-fence/fence.json'), 'utf8'));
  assert.ok(Object.values(fence.sealed).some((seal) => seal.sha256), 'the run is sealed');
  assert.equal(fence.events.length, 0);
});

test('a worker that writes an old id during its own run is kept, and the judgement says so', async () => {
  const { root, task, taskDir, options } = await setup('loop-fence-kept-');
  process.env.SKIP = '1';
  try { await runQueueOnce(root, options); } finally { delete process.env.SKIP; }
  const oldId = (await readFile(path.join(taskDir, 'last-assigned.txt'), 'utf8')).trim();
  await queueRequeue(root, 'q', task.id);
  // This worker ignores the assigned id and writes the earlier one.
  const custom = path.join(root, 'custom.mjs');
  await writeFile(custom, `import { writeFile } from 'node:fs/promises';
await writeFile(${JSON.stringify(oldId)}, JSON.stringify({ task_id: ${JSON.stringify(task.id)}, checkpoint_id: ${JSON.stringify(path.basename(oldId, '.json'))}, created_at: new Date().toISOString(), status: 'ready_for_acceptance', summary: 'own id', files_changed: [], verification: ['checked'], blockers: [], risks: [], next_action: 'complete' }));`);
  await runQueueOnce(root, { ...options, dispatcher: `node '${custom}'` });
  assert.ok(await readFile(oldId, 'utf8'), 'the checkpoint stays');
  const judgement = JSON.parse(await readFile(path.join(taskDir, 'final_judgement.json'), 'utf8'));
  assert.equal(judgement.fenced_checkpoints?.[0]?.action, 'kept');
  assert.match(judgement.residual_risks.join(' '), /Checkpoint fence: .* kept/);
});

test('a worker that rewrites the same checkpoint file every run is judged on its new content', async () => {
  const { root, task, taskDir, options } = await setup('loop-fence-fixed-file-');
  assert.notEqual((await runQueueOnce(root, options)).status, 'completed', 'run 1 blocked');
  const first = (await readFile(path.join(taskDir, 'last-assigned.txt'), 'utf8')).trim();
  await queueRequeue(root, 'q', task.id);
  const rewriter = path.join(root, 'rewrite.mjs');
  await writeFile(rewriter, `import { readFile, writeFile } from 'node:fs/promises';
const cp = JSON.parse(await readFile(${JSON.stringify(first)}, 'utf8'));
await writeFile(${JSON.stringify(first)}, JSON.stringify({ ...cp, status: 'ready_for_acceptance', blockers: [], created_at: new Date().toISOString(), sequence: 99 }));`);
  const second = await runQueueOnce(root, { ...options, dispatcher: `node '${rewriter}'` });
  assert.equal(second.status, 'completed', 'its own rewrite during the run counts');
  const judgement = JSON.parse(await readFile(path.join(taskDir, 'final_judgement.json'), 'utf8'));
  assert.equal(judgement.fenced_checkpoints?.[0]?.action, 'kept');
});

test('a run that ended without a judgement keeps its id reserved; a late write under it is moved aside', async () => {
  const { root, task, taskDir, options } = await setup('loop-fence-lease-');
  // As if a run was dispatched with cp1 and lost its lease (no judgement).
  await reserveCheckpointId(taskDir, 'cp1.json', { runId: 'lost-run' });
  process.env.SKIP = '1';
  try { await runQueueOnce(root, options); } finally { delete process.env.SKIP; }
  const assigned = path.basename((await readFile(path.join(taskDir, 'last-assigned.txt'), 'utf8')).trim());
  assert.notEqual(assigned, 'cp1.json', 'the lost run\'s id is not handed out again');
  const fence = JSON.parse(await readFile(path.join(taskDir, 'checkpoint-fence/fence.json'), 'utf8'));
  assert.equal(fence.sealed['cp1.json']?.absent, true, 'sealed as absent when the next run started');
  assert.equal(fence.reserved['cp1.json'], undefined);
  await lateCheckpoint(path.join(taskDir, 'checkpoints/cp1.json'), { task_id: task.id });
  await queueRequeue(root, 'q', task.id);
  process.env.SKIP = '1';
  try { await runQueueOnce(root, options); } finally { delete process.env.SKIP; }
  assert.equal(await readFile(path.join(taskDir, 'checkpoints/cp1.json')).catch(() => null), null, 'moved aside');
});

test("an operator's hand edit judged by queue-acceptance-refresh is not undone by the next run", async () => {
  const { root, task, taskDir, options } = await setup('loop-fence-operator-');
  await runQueueOnce(root, options);
  const assigned = (await readFile(path.join(taskDir, 'last-assigned.txt'), 'utf8')).trim();
  const fixed = { ...JSON.parse(await readFile(assigned, 'utf8')), status: 'ready_for_acceptance', blockers: [] };
  await writeFile(assigned, JSON.stringify(fixed));
  await refreshTaskAcceptance(root, { queue: 'q', taskId: task.id });
  // The refresh sealed the edited bytes: a later enforcement keeps them.
  const { createHash } = await import('node:crypto');
  const fence = JSON.parse(await readFile(path.join(taskDir, 'checkpoint-fence/fence.json'), 'utf8'));
  assert.equal(fence.sealed[path.basename(assigned)].sha256, createHash('sha256').update(await readFile(assigned)).digest('hex'));
  const { enforceCheckpointFence } = await import('../lib/checkpoint-fence.mjs');
  assert.deepEqual(await enforceCheckpointFence(taskDir, path.dirname(assigned)), []);
  assert.equal(JSON.parse(await readFile(assigned, 'utf8')).status, 'ready_for_acceptance', 'the edit stays');
  void options;
});

test('approving a review is refused once an amendment queued the task again', async () => {
  const { root, task, options } = await setup('loop-fence-approve-');
  const source = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main' };
  void source;
  process.env.STATUS = 'ready_for_acceptance';
  try { await runQueueOnce(root, options); } finally { delete process.env.STATUS; }
  const amended = await routeLoopMessage(root, { route: true, confirmExecute: true, amendActive: true, queue: 'q', message: 'continue the current loop: also cover Windows' });
  assert.equal(amended.action, 'finished_task_amended');
  await assert.rejects(queueHumanDecision(root, 'q', task.id, { decision: 'approve' }), /queued to run again after its review/);
});

test('the fence never deletes evidence it cannot restore, and reports deletions and a lost record', async () => {
  const { root, task, taskDir, options } = await setup('loop-fence-faults-');
  await runQueueOnce(root, options);
  const assigned = (await readFile(path.join(taskDir, 'last-assigned.txt'), 'utf8')).trim();
  const { enforceCheckpointFence } = await import('../lib/checkpoint-fence.mjs');
  const { rm, writeFile: write } = await import('node:fs/promises');
  // No sealed copy matches (as after a crash between copy and record).
  await rm(path.join(taskDir, 'checkpoint-fence/sealed'), { recursive: true, force: true });
  await lateCheckpoint(assigned, { task_id: task.id });
  const old = new Date(Date.now() - 3600_000);
  await (await import('node:fs/promises')).utimes(assigned, old, old);
  const failed = await enforceCheckpointFence(taskDir, path.dirname(assigned), { runStartedAt: new Date().toISOString(), runId: 'r2' });
  assert.equal(failed[0]?.action, 'fence_failed');
  assert.ok(await readFile(assigned, 'utf8'), 'the file is kept');
  assert.deepEqual(failed.unfenced, [path.basename(assigned)], 'and left out of the run');
  // A deleted sealed checkpoint is reported once.
  await rm(assigned);
  const missing = await enforceCheckpointFence(taskDir, path.dirname(assigned));
  assert.equal(missing.find((change) => change.action === 'missing')?.file, path.basename(assigned));
  assert.equal((await enforceCheckpointFence(taskDir, path.dirname(assigned))).filter((change) => change.action === 'missing').length, 0);
  // A corrupt fence record is moved aside and reported, not silently reset.
  await write(path.join(taskDir, 'checkpoint-fence/fence.json'), '{ broken');
  const reset = await enforceCheckpointFence(taskDir, path.dirname(assigned));
  assert.equal(reset[0]?.action, 'fence_reset');
  void options;
});

test('a lost or corrupt fence record is reported by the next real run, and its ids are not handed out again', async () => {
  for (const damage of ['corrupt', 'deleted']) {
    const { root, task, taskDir, options } = await setup(`loop-fence-reset-${damage}-`);
    process.env.SKIP = '1';
    try { await runQueueOnce(root, options); } finally { delete process.env.SKIP; }
    const first = path.basename((await readFile(path.join(taskDir, 'last-assigned.txt'), 'utf8')).trim());
    await runQueueOnce(root, { ...options });
    const { writeFile: write, rm } = await import('node:fs/promises');
    if (damage === 'corrupt') await write(path.join(taskDir, 'checkpoint-fence/fence.json'), '{ broken');
    else await rm(path.join(taskDir, 'checkpoint-fence/fence.json'));
    await queueRequeue(root, 'q', task.id).catch(() => {});
    process.env.SKIP = '1';
    try { await runQueueOnce(root, options); } finally { delete process.env.SKIP; }
    const assigned = path.basename((await readFile(path.join(taskDir, 'last-assigned.txt'), 'utf8')).trim());
    assert.notEqual(assigned, first, `${damage}: an earlier id is not reused`);
    const judgement = JSON.parse(await readFile(path.join(taskDir, 'final_judgement.json'), 'utf8'));
    assert.ok(judgement.fenced_checkpoints?.some((entry) => entry.action === 'fence_reset'), `${damage}: ${JSON.stringify(judgement.fenced_checkpoints)}`);
  }
});

// Fence-level cases: the late writer's timing is set by hand.
const sha = async (text) => (await import('node:crypto')).createHash('sha256').update(text).digest('hex');
async function fenceDir(prefix) {
  const { mkdir } = await import('node:fs/promises');
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  await mkdir(path.join(dir, 'checkpoints'));
  return { dir, cps: path.join(dir, 'checkpoints') };
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('a checkpoint rewritten between its review and the seal stays fenced', async () => {
  const fence = await import('../lib/checkpoint-fence.mjs');
  for (const withBytes of [true, false]) {
    const { dir, cps } = await fenceDir(`loop-fence-review-seal-${withBytes}-`);
    await reserveCheckpointId(dir, 'cp1.json', { runId: 'r1' });
    await writeFile(path.join(cps, 'cp1.json'), '{"v":1}');
    const reviewed = new Map([['cp1.json', await sha('{"v":1}')]]);
    // The dispatcher timed out; its agent rewrites the file after the review.
    await writeFile(path.join(cps, 'cp1.json'), '{"v":2}');
    await fence.sealCheckpoints(dir, cps, { assignedFile: 'cp1.json', runId: 'r1', reviewed, reviewedBytes: withBytes ? new Map([['cp1.json', Buffer.from('{"v":1}')]]) : null });
    const record = JSON.parse(await readFile(path.join(dir, 'checkpoint-fence/fence.json'), 'utf8'));
    assert.ok(record.sealed['cp1.json'], `${withBytes}: the name is sealed`);
    assert.equal(record.reserved['cp1.json'], undefined);
    assert.equal(record.events.at(-1)?.action, 'rewritten_after_review');
    // And again after the run ended.
    await writeFile(path.join(cps, 'cp1.json'), '{"v":3,"status":"ready_for_acceptance"}');
    await pause(20);
    const changes = await fence.enforceCheckpointFence(dir, cps, { runStartedAt: new Date().toISOString(), runId: 'r2', beforeDispatch: true });
    if (withBytes) {
      assert.equal(changes[0]?.action, 'restored');
      assert.equal(await readFile(path.join(cps, 'cp1.json'), 'utf8'), '{"v":1}', 'the judged bytes are back');
    } else {
      assert.equal(changes[0]?.action, 'quarantined');
      assert.equal(await readFile(path.join(cps, 'cp1.json'), 'utf8').catch(() => null), null, 'the late rewrite is moved aside');
    }
    assert.equal((await readdir(path.join(dir, 'checkpoint-fence/stale'))).length, 1, 'the late bytes are kept');
  }
});

test('a checkpoint under a name the fence never knew, written between runs, is moved aside before dispatch', async () => {
  const fence = await import('../lib/checkpoint-fence.mjs');
  const { dir, cps } = await fenceDir('loop-fence-unknown-');
  await reserveCheckpointId(dir, 'cp1.json', { runId: 'r1' });
  await writeFile(path.join(cps, 'cp1.json'), '{"v":1}');
  await fence.sealCheckpoints(dir, cps, { assignedFile: 'cp1.json', runId: 'r1', reviewed: new Map([['cp1.json', await sha('{"v":1}')]]) });
  // From before the last seal (an operator's file the fence never sealed): kept.
  await writeFile(path.join(cps, 'before.json'), '{"before":true}');
  const { utimes } = await import('node:fs/promises');
  const old = new Date(Date.now() - 3600_000);
  await utimes(path.join(cps, 'before.json'), old, old);
  await pause(20);
  await writeFile(path.join(cps, 'cp1-final.json'), '{"late":true}');
  await pause(20);
  // A caller with no run moves nothing of this kind.
  assert.deepEqual(await fence.enforceCheckpointFence(dir, cps), []);
  assert.ok(await readFile(path.join(cps, 'cp1-final.json'), 'utf8'));
  const changes = await fence.enforceCheckpointFence(dir, cps, { runStartedAt: new Date().toISOString(), runId: 'r2', beforeDispatch: true });
  assert.deepEqual(changes.map((change) => [change.file, change.action]), [['cp1-final.json', 'quarantined']]);
  assert.equal(await readFile(path.join(cps, 'cp1-final.json'), 'utf8').catch(() => null), null);
  assert.ok(await readFile(path.join(cps, 'before.json'), 'utf8'), 'a file from before the seal stays');
  assert.ok((await fence.sealedCheckpointNames(dir)).includes('cp1-final.json'), 'the name is not handed out again');
  // A file this run's worker writes after the run started is its own.
  await reserveCheckpointId(dir, 'cp2.json', { runId: 'r2' });
  const startedAt = new Date().toISOString();
  await pause(20);
  await writeFile(path.join(cps, 'own-name.json'), '{"own":true}');
  assert.deepEqual(await fence.enforceCheckpointFence(dir, cps, { runStartedAt: startedAt, runId: 'r2' }), []);
  assert.ok(await readFile(path.join(cps, 'own-name.json'), 'utf8'));
});

test("before dispatch, a change made after the run was claimed is late, not the run's own", async () => {
  const fence = await import('../lib/checkpoint-fence.mjs');
  const { dir, cps } = await fenceDir('loop-fence-claim-');
  await reserveCheckpointId(dir, 'cp1.json', { runId: 'r1' });
  await writeFile(path.join(cps, 'cp1.json'), '{"v":1}');
  await fence.sealCheckpoints(dir, cps, { assignedFile: 'cp1.json', runId: 'r1', reviewed: new Map([['cp1.json', await sha('{"v":1}')]]) });
  const claimedAt = new Date().toISOString();
  await pause(20);
  await writeFile(path.join(cps, 'cp1.json'), '{"v":2}');
  // The pre-dispatch pass has no worker of this run yet.
  const changes = await fence.enforceCheckpointFence(dir, cps, { runStartedAt: claimedAt, runId: 'r2', beforeDispatch: true });
  assert.equal(changes[0]?.action, 'restored');
  assert.equal(await readFile(path.join(cps, 'cp1.json'), 'utf8'), '{"v":1}');
});

test('a restore that cannot keep the late bytes does not overwrite them', async () => {
  const fence = await import('../lib/checkpoint-fence.mjs');
  const { dir, cps } = await fenceDir('loop-fence-stale-fail-');
  await reserveCheckpointId(dir, 'cp1.json', { runId: 'r1' });
  await writeFile(path.join(cps, 'cp1.json'), '{"v":1}');
  await fence.sealCheckpoints(dir, cps, { assignedFile: 'cp1.json', runId: 'r1', reviewed: new Map([['cp1.json', await sha('{"v":1}')]]) });
  await writeFile(path.join(cps, 'cp1.json'), '{"v":2}');
  // stale/ cannot be created (a file is in the way).
  await writeFile(path.join(dir, 'checkpoint-fence/stale'), 'not a directory');
  const changes = await fence.enforceCheckpointFence(dir, cps, { runStartedAt: new Date(Date.now() + 1000).toISOString(), runId: 'r2', beforeDispatch: true });
  assert.equal(changes[0]?.action, 'fence_failed');
  assert.equal(await readFile(path.join(cps, 'cp1.json'), 'utf8'), '{"v":2}', 'the late bytes are not lost');
  assert.deepEqual(changes.unfenced, ['cp1.json']);
});

test('a queue run moves aside a checkpoint a late writer created under its own name between runs', async () => {
  const { root, task, taskDir, options } = await setup('loop-fence-unknown-run-');
  assert.notEqual((await runQueueOnce(root, options)).status, 'completed', 'run 1 blocked');
  const assigned = (await readFile(path.join(taskDir, 'last-assigned.txt'), 'utf8')).trim();
  await pause(20);
  const late = path.join(path.dirname(assigned), 'late-final.json');
  await lateCheckpoint(late, { task_id: task.id });
  await queueRequeue(root, 'q', task.id);
  process.env.SKIP = '1';
  try { await runQueueOnce(root, options); } finally { delete process.env.SKIP; }
  assert.equal(await readFile(late, 'utf8').catch(() => null), null, 'moved aside');
  const judgement = JSON.parse(await readFile(path.join(taskDir, 'final_judgement.json'), 'utf8'));
  assert.notEqual(judgement.outcome, 'ready_to_apply', 'the late write did not finish the task');
  assert.ok(judgement.fenced_checkpoints?.some((entry) => entry.file === 'late-final.json' && entry.action === 'quarantined'), JSON.stringify(judgement.fenced_checkpoints));
});
