import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, runQueueOnce, queueSchedulerTick, queuePause } from '../lib/core.mjs';
const minute = 60000;
async function fixture(t, handoff = false) {
  const root = await mkdtemp(path.join(tmpdir(), 'manual-continuation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { task } = await enqueueTask(root, { queue: 'test', title: 'Full project', task: '开发完整项目并完成整体目标' });
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import {readFile,writeFile,mkdir} from 'node:fs/promises'; import path from 'node:path';
const e=process.env, p=JSON.parse(await readFile(e.LOOP_DEV_PLAN_FILE,'utf8')); const s=p.checkpoint_schema;
await mkdir('notes',{recursive:true}); await writeFile('notes/result.txt','verified local deliverable '+s.checkpoint_id);
const checkpoint=path.join(e.LOOP_CHECKPOINTS_DIR,s.checkpoint_id+'.json');
await writeFile(checkpoint,JSON.stringify({task_id:e.LOOP_TASK_ID,loop_run_id:e.LOOP_RUN_ID,checkpoint_id:s.checkpoint_id,milestone_id:s.milestone_id,status:${JSON.stringify(handoff ? 'in_progress' : 'ready_for_acceptance')},summary:'Real local progress',files_changed:['notes/result.txt'],verification:['local deliverable verified'],blockers:[],risks:[],next_action:'complete',project_completion:{status:'in_progress',remaining:['next business item']}}));
if(${handoff}) await writeFile(e.LOOP_CONTEXT_HANDOFF_FILE,JSON.stringify({version:1,taskId:e.LOOP_TASK_ID,runId:e.LOOP_RUN_ID,generation:Number(e.LOOP_SESSION_GENERATION),attempt:Number(e.LOOP_ATTEMPT),reason:'context_budget',checkpoint,summary:'local progress',completed:['verified'],remaining:['next local step'],evidence:[checkpoint],nextAction:'continue',authority:'local only',pendingActions:[],blockers:[]}));`);
  const options = { queue: 'test', dispatcher: `${process.execPath} '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0, scheduler: { initialInterval: '1m', minInterval: '1m', maxInterval: '4h', jitterMs: 0 } };
  const run = await runQueueOnce(root, options);
  assert.equal(run.status, handoff ? 'runtime_interrupted' : 'project_in_progress');
  const finished = Date.parse(run.run.finishedAt), state = path.join(root, 'runtime/loops/test/scheduler/state.json');
  await mkdir(path.dirname(state), { recursive: true });
  const far = new Date(finished + 4 * 60 * minute).toISOString();
  await writeFile(state, JSON.stringify({ version: 1, queue: 'test', generatedAt: new Date(finished).toISOString(), currentIntervalMs: 4 * 60 * minute, nextRunAt: far }));
  return { root, task, options, run, finished, state, far };
}
for (const handoff of [false, true]) test(`manual ${handoff ? 'valid handoff' : 'accepted milestone'} shortens old idle deadline without sliding it`, async t => {
  const f = await fixture(t, handoff);
  const early = await queueSchedulerTick(f.root, { ...f.options, planOnly: true, nowMs: f.finished + 10000 });
  assert.equal(early.due, false);
  assert.equal(early.nextRunAt, new Date(f.finished + minute).toISOString());
  const again = await queueSchedulerTick(f.root, { ...f.options, planOnly: true, nowMs: f.finished + 20000 });
  assert.equal(again.nextRunAt, early.nextRunAt, 'early heartbeats do not postpone progress');
  const due = await queueSchedulerTick(f.root, { ...f.options, planOnly: true, nowMs: f.finished + minute });
  assert.equal(due.status, 'planned_due'); assert.equal(due.due, true);
  assert.equal(due.pendingContinuation.taskId, f.task.id);
});
test('pause takes precedence over a due accepted continuation', async t => {
  const f = await fixture(t);
  await queuePause(f.root, 'test');
  assert.equal((await queueSchedulerTick(f.root, { ...f.options, planOnly: true, nowMs: f.finished + 2 * minute })).status, 'paused');
  assert.equal(JSON.parse(await readFile(f.state)).nextRunAt, f.far);
});
test('ordinary runtime exceptions and unverified continuation metadata do not accelerate', async t => {
  const f = await fixture(t);
  const runPath = path.join(f.root, f.run.runPath);
  const original = JSON.parse(await readFile(runPath));
  await writeFile(runPath, JSON.stringify({ ...original, status: 'runtime_interrupted', dispatchFailureClassification: { category: 'runtime_timeout' } }));
  const blocked = await queueSchedulerTick(f.root, { ...f.options, planOnly: true, nowMs: f.finished + 2 * minute });
  assert.equal(blocked.due, false); assert.equal(blocked.nextRunAt, f.far);
});

test('provider hold survives even a forced scheduler kick', async t => {
  const f = await fixture(t);
  await writeFile(path.join(path.dirname(f.state), 'provider-hold.json'), JSON.stringify({ until: new Date(f.finished + 10 * minute).toISOString(), reason: 'provider_usage_limit', taskId: f.task.id }));
  const result = await queueSchedulerTick(f.root, { ...f.options, planOnly: true, forceDue: true, nowMs: f.finished + 2 * minute });
  assert.equal(result.status, 'provider_hold'); assert.equal(result.executed, false);
});
test('missing native run proof preserves the original deadline', async t => {
  const f = await fixture(t); await rm(path.join(f.root, f.run.runPath));
  const result = await queueSchedulerTick(f.root, { ...f.options, planOnly: true, nowMs: f.finished + 2 * minute });
  assert.equal(result.due, false); assert.equal(result.nextRunAt, f.far);
});
test('a normal tick actually dispatches the due continuation without force or a second enqueue', async t => {
  const f = await fixture(t);
  const tick = await queueSchedulerTick(f.root, { ...f.options, nowMs: f.finished + minute });
  assert.equal(tick.executed, true); assert.equal(tick.run.run.taskId, f.task.id);
  assert.equal(tick.status, 'project_in_progress');
});
