#!/usr/bin/env node
// A gate asks about one checkpoint. Once the worker revises that checkpoint
// (revises_checkpoint_id, or a newer sequence on the same milestone), the gate
// is stale: reconciliation supersedes it and a late reply is refused instead
// of requeueing the task. A gate whose checkpoint was not revised keeps the
// round-5 behaviour: it stays open on a failed task so the person can answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, notifyHumanInputRequests, resolveHumanInput, runQueueOnce } from '../lib/core.mjs';

const core = new URL('../lib/core.mjs', import.meta.url).href;

async function scenario({ revise }) {
  const root = await mkdtemp(path.join(tmpdir(), 'gatecurrent-'));
  const queue = 'q';
  await enqueueTask(root, { queue, title: 'fix bug', task: 'Fix the login redirect bug in the auth module.', sourceChannel: 'test', sourceTarget: 'owner', sourceAccount: 'main' });
  const worker = path.join(root, 'worker.mjs');
  await writeFile(worker, `import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { notifyHumanInputRequests } from ${JSON.stringify(core)};
import { publishCheckpointFile } from ${JSON.stringify(new URL('../lib/checkpoint-transaction.mjs', import.meta.url).href)};
const e = process.env;
const authority = { revision: e.LOOP_CHECKPOINT_REVISION, generation: Number(e.LOOP_CHECKPOINT_GENERATION), attempt: Number(e.LOOP_CHECKPOINT_ATTEMPT), checkpointId: e.LOOP_CHECKPOINT_ID };
const plan = JSON.parse(await readFile(path.join(process.env.LOOP_CHECKPOINTS_DIR, '..', 'dev_plan.json'), 'utf8'));
const schema = plan.checkpoint_schema;
const second = process.env.PHASE === '2';
const previous = second && ${revise}
  ? JSON.parse(await readFile(path.join(process.env.LOOP_CHECKPOINTS_DIR, 'cp1.json'), 'utf8'))
  : null;
await publishCheckpointFile(path.join(process.env.LOOP_CHECKPOINTS_DIR, schema.checkpoint_id + '.json'), authority, {
  generation: authority.generation, attempt: authority.attempt,
  task_id: plan.task_id, checkpoint_id: authority.checkpointId, milestone_id: schema.milestone_id,
  revises_checkpoint_id: previous ? previous.checkpoint_id : schema.revises_checkpoint_id, sequence: Number(schema.checkpoint_id.slice(2)),
  created_at: new Date().toISOString(), summary: second ? 'dropped the deploy step' : 'work', files_changed: [],
  verification: ['npm test passed'], blockers: [], risks: [], status: 'ready_for_acceptance',
  ...(second ? {} : { deferred_gates: [{ id: 'prod', action: 'production_deploy', required_authority: 'Owner authorization for the production deploy.', authorization_state: 'missing', needed_when: 'now', materialize: true }] }) });
if (!second) await notifyHumanInputRequests(${JSON.stringify(root)}, { queue: ${JSON.stringify(queue)}, notifyCommand: '/bin/true' });
if (second) process.exit(1);
`);
  const options = (phase) => ({ queue, dispatcher: `PHASE=${phase} "${process.execPath}" "${worker}"`, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  await runQueueOnce(root, options(1));
  await runQueueOnce(root, options(2));
  await notifyHumanInputRequests(root, { queue, notifyCommand: '/bin/true' });
  const gatesDir = path.join(root, 'runtime/loops', queue, 'human-input/gates');
  const [file] = await readdir(gatesDir);
  const gate = JSON.parse(await readFile(path.join(gatesDir, file), 'utf8'));
  const reply = await resolveHumanInput(root, { queue, gateId: gate.gate_id, input: 'approved, deploy to production', nonSecretInput: true });
  const failed = await readdir(path.join(root, 'runtime/loops', queue, 'failed'));
  return { gate, reply, failed };
}

test('a gate whose checkpoint was revised is superseded and a late reply does not revive the task', async () => {
  const { gate, reply, failed } = await scenario({ revise: true });
  assert.equal(gate.status, 'superseded');
  assert.equal(gate.reconciliation.code, 'checkpoint_superseded');
  assert.equal(reply.outcome, 'gate_not_waiting');
  assert.equal(failed.length, 1, 'the failed task stays failed');
});

test('a gate whose checkpoint was not revised stays open on a failed task and the reply is accepted', async () => {
  const { gate, reply } = await scenario({ revise: false });
  assert.equal(gate.status, 'waiting_for_human');
  assert.equal(reply.outcome, 'resolved_and_requeued');
});
