import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { classify, lifecycleHint } from '../lib/task-lifecycle.mjs';
import { EMPTY_TURN_TRAILER, checkpointBaseline, emptyLoopTurn, contextPolicy, contextRotation, openClawContextUsage, readBoundedJson, unboundProjectHandoffLimit } from '../lib/context-budget.mjs';
import { dispatchFailureClassification, enqueueTask, runQueueOnce, queueCancel, loadQueueConfig } from '../lib/core.mjs';

for (const [adapter, args] of [
  ['openclaw-install', { workerAgent:'test', openclawBin:'openclaw' }],
  ['hermes-sources', { hermesBin:'hermes' }],
  ['workbuddy-sources', { codebuddyCommand:['codebuddy'], permissionMode:'default' }]
]) {
  const { dispatcherSource } = await import(`./${adapter}.mjs`);
  for (const language of ['en', 'zh']) {
    const source = dispatcherSource({ ...args, language });
    assert.match(source, /amendment_version/);
    assert.match(source, /amendment_ack/);
  }
}

const policy = contextPolicy();
assert.equal(contextRotation(null, 2, policy).rotate, false);
assert.equal(contextRotation(null, 3, policy).reason, 'bounded_tick_limit');
for (const [usedTokens, reason] of [[59, null], [60, 'context_soft_limit'], [75, 'context_hard_limit'], [110, 'context_hard_limit']]) {
  assert.equal(contextRotation({ usedTokens, windowTokens: 100 }, 1, policy).reason, reason);
}
assert.equal(contextRotation({ usedTokens: NaN, windowTokens: 100 }, 3, policy).reason, 'bounded_tick_limit');
assert.throws(() => contextPolicy({ contextBudget: { softRatio: 0.8, hardRatio: 0.7 } }));
assert.throws(() => contextPolicy({ sessionMaxTicks: 0 }));
assert.equal(openClawContextUsage({ result: { meta: { agentMeta: { contextTokens: 100, usage: { input: 90 } } } } }), null, 'aggregate usage is not context occupancy');
const usage = openClawContextUsage({ result: { meta: { agentMeta: { contextTokens: 100, lastCallUsage: { input: 20, cacheRead: 40, cacheWrite: 15 } } } } });
assert.equal(usage.usedTokens, 60, 'cache reads count once; writes are not added again');
assert.equal(dispatchFailureClassification({ exitCode: 0, stdout: 'Implemented context_length_exceeded handling' }).category, 'ok');
assert.equal(dispatchFailureClassification({ exitCode: 1, stderr: 'context_length_exceeded' }).category, 'context_overflow');
assert.equal(dispatchFailureClassification({ exitCode: 1, stderr: 'Permission denied; context_length_exceeded' }).requiresHumanAction, true);
const relaySpec = { backlogSource: 'state/backlog.json', queues: [{ queue: 'test', autostart: true }] };
assert.equal(unboundProjectHandoffLimit({ projectId: 'p', contextHandoffCount: 2 }, relaySpec, 'test'), null);
assert.equal(unboundProjectHandoffLimit({ projectId: 'p', contextHandoffCount: 3 }, relaySpec, 'test'), 3);
assert.equal(unboundProjectHandoffLimit({ projectId: 'p', backlogItemId: 'A', contextHandoffCount: 9 }, relaySpec, 'test'), null);
assert.equal(unboundProjectHandoffLimit({ projectId: 'p', contextHandoffCount: 9 }, { ...relaySpec, queues: [{ queue: 'test', autostart: false }] }, 'test'), null);

const measure = (lastCallUsage, extra = {}) => openClawContextUsage({ meta: { agentMeta: { contextTokens: 100, lastCallUsage, ...extra } } });
// Explicit prompt telemetry wins over the other (possibly whole-run) counters.
assert.equal(measure({ input: 900, contextUsage: { state: 'available', promptTokens: 42 } }).usedTokens, 42);
assert.equal(measure({ input: 900 }, { promptTokens: 37 }).usedTokens, 37);
assert.equal(measure({ input: 900 }, { promptTokens: 37 }).source, 'openclaw.agentMeta.promptTokens');
// Explicit telemetry that is unavailable: unknown, never the other counters.
assert.equal(measure({ input: 60, contextUsage: { state: 'unavailable' } }), null);
// Legacy envelopes: a prompt reported over the window is a full context.
assert.equal(measure({ input: 900 }).usedTokens, 100);
assert.equal(contextRotation(measure({ input: 900 }), 1, policy).reason, 'context_hard_limit');
assert.equal(measure({ input: 50, cacheRead: 10 }).usedTokens, 60);

const sandbox = await mkdtemp(path.join(tmpdir(), 'loop-turn-'));
try {
  const task = { id: 'sample' };
  const checkpoints = path.join(sandbox, 'checkpoints');
  await mkdir(checkpoints);
  const env = { LOOP_TASK_ID: task.id, LOOP_RUN_ID: 'current', LOOP_CHECKPOINTS_DIR: checkpoints, LOOP_DEV_PLAN_FILE: path.join(sandbox, 'plan.json') };
  const envelope = { status: 'ok', result: { payloads: [] } };
  await writeFile(env.LOOP_DEV_PLAN_FILE, JSON.stringify({ checkpoint_schema: { checkpoint_id: 'cp2' } }));
  // An older checkpoint of an earlier run is no work of this turn.
  await writeFile(path.join(checkpoints, 'cp1.json'), JSON.stringify({ task_id: task.id }));
  const baseline = await checkpointBaseline(env);
  assert.equal(await emptyLoopTurn(envelope, env, { baseline }), true);
  await writeFile(path.join(checkpoints, 'cp1.json'), JSON.stringify({ task_id: task.id, loop_run_id: 'previous' }));
  assert.equal(await emptyLoopTurn(envelope, env, { baseline }), true);
  const startedAtMs = Date.now() + 5000;
  assert.equal(await emptyLoopTurn(envelope, env, { startedAtMs }), true);
  assert.equal(await emptyLoopTurn({ status: 'ok', result: { payloads: [{ text: 'done' }] } }, env, { startedAtMs }), false);
  assert.equal(await emptyLoopTurn(envelope, { ...env, LOOP_ITEM_REVIEW_TOKEN: 'test' }, { startedAtMs }), false);
  assert.equal(await emptyLoopTurn(envelope, { ...env, LOOP_CONTEXT_HANDOFF_FILE: env.LOOP_DEV_PLAN_FILE }, { startedAtMs }), false);
  // The assigned checkpoint, written as the schema says (no loop_run_id), is work.
  await writeFile(path.join(checkpoints, 'cp2.json'), JSON.stringify({ version: 1, task_id: task.id, checkpoint_id: 'cp2', status: 'ready_for_acceptance' }));
  assert.equal(await emptyLoopTurn(envelope, env, { startedAtMs }), false);
  assert.equal(await emptyLoopTurn(envelope, env, { baseline }), false);
  await rm(path.join(checkpoints, 'cp2.json'));
  // So is a checkpoint written under another name during the turn.
  await writeFile(path.join(checkpoints, 'other-name.json'), JSON.stringify({ task_id: task.id }));
  assert.equal(await emptyLoopTurn(envelope, env, { startedAtMs: 0 }), false);
  await rm(path.join(checkpoints, 'other-name.json'));
  // The trailer is a recoverable incomplete turn even with exit code 0, and a
  // human-action word elsewhere in the output does not turn it into a gate.
  const { dispatchFailureClassification: classifyDispatch } = await import('../lib/dispatch-classification.mjs');
  const trailer = classifyDispatch({ exitCode: 0, stdout: '', stderr: `401 Unauthorized (a test fixture)\n${EMPTY_TURN_TRAILER}\n` });
  assert.equal(trailer.category, 'incomplete_turn');
  assert.equal(trailer.requiresHumanAction, false);
  // A queue's own list (even an empty one) still reads the structured trailers.
  assert.equal(classifyDispatch({ exitCode: 0, stdout: '', stderr: EMPTY_TURN_TRAILER }, { recoverableRuntimePatterns: [] }).category, 'incomplete_turn');

  // Gates by round: answered after the last finished run, before it, waiting.
  const gate = (id, status, resolved_at) => ({ gate_id: `sample:${id}`, checkpoint_id: id, status, ...(resolved_at ? { resolved_at } : {}) });
  const ctx = { task_id: task.id, gates: [gate('cp1', 'consumed', '2025-01-01T00:00:00Z'), gate('M2-deploy', 'resolved', '2025-01-03T00:00:00Z'), gate('cp4', 'waiting_for_human'), { gate_id: 'other:cp9', checkpoint_id: 'cp9', status: 'consumed' }] };
  const runs = [{ taskId: task.id, status: 'needs_revision', finishedAt: '2025-01-02T00:00:00Z' }, { taskId: 'x_sample', status: 'completed', finishedAt: '2026-01-01T00:00:00Z' }, { taskId: task.id, status: 'completed', finishedAt: 'bad' }];
  assert.deepEqual(classify(task, ctx, runs), { historical: ['cp1'], pending: ['cp4'], current: ['M2-deploy'] });
  assert.deepEqual(classify(task, ctx, []).current, ['cp1', 'M2-deploy']);
  assert.throws(() => classify(task, { ...ctx, task_id: 'other' }, runs));
  // Rounds by when an answer was taken up (consumed), against the last run
  // that finished its turn, whatever its outcome.
  const taken = (id, consumed_at, resolved_at = '2025-01-01T00:00:00Z') => ({ gate_id: `sample:${id}`, checkpoint_id: id, status: 'consumed', resolved_at, consumed_at });
  const run = (status, finishedAt) => ({ taskId: task.id, status, finishedAt });
  // Run B used G1 and asked G2; run C takes up G2.
  assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z'), taken('G2', '2025-02-03T00:00:00Z', '2025-02-02T12:00:00Z')] }, [run('needs_human_input', '2025-02-01T01:00:00Z'), run('needs_human_input', '2025-02-02T00:00:00Z')]), { historical: ['G1'], pending: [], current: ['G2'] });
  // Used by a project continuation or a review stop: an earlier round's.
  for (const status of ['project_in_progress', 'ready_for_human_review']) assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [run(status, '2025-02-01T01:00:00Z')]).historical, ['G1']);
  // Answered while a run was active, first taken up by the next run: current.
  assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-02T00:00:00Z', '2025-02-01T00:30:00Z')] }, [run('needs_human_input', '2025-02-01T01:00:00Z')]).current, ['G1']);
  // Taken up by a run that was interrupted before finishing its turn: still current.
  assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [run('runtime_interrupted', '2025-02-01T01:00:00Z')]).current, ['G1']);
  assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [
    run('runtime_interrupted', '2025-02-01T01:00:00Z'), run('blocked_preflight', '2025-02-01T02:00:00Z')
  ]).current, ['G1']);
  // Cut off by a runner stop or a lost lease: the answer was never acted on.
  const stoppedRun = (status, result) => ({ ...run(status, '2025-02-01T01:00:00Z'), leaseLost: true, ...(result ? { dispatchAttempts: [{ result }] } : {}) });
  for (const status of ['stopped', 'lease_lost']) {
    // Cut off while the worker ran (or no attempt recorded): not acted on.
    assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [stoppedRun(status, { exitCode: 128, aborted: true })]).current, ['G1']);
    assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [stoppedRun(status)]).current, ['G1']);
    // Stopped after the worker ended its turn: the answer was used.
    assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [stoppedRun(status, { exitCode: 0 })]).historical, ['G1']);
    // ...unless that exit was itself an interrupted turn.
    assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [stoppedRun(status, { exitCode: 0, stderr: EMPTY_TURN_TRAILER })]).current, ['G1']);
    assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [stoppedRun(status, { exitCode: 1, stderr: 'read ECONNRESET: connection reset' })]).current, ['G1']);
    // Stopped after a validated handoff: the handoff finished the turn.
    assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [{ ...stoppedRun(status), dispatchAttempts: [{ result: { exitCode: 0 }, failureClassification: { category: 'context_handoff', recoverableRuntime: true } }] }]).historical, ['G1']);
    // The runner's verdict on the full output wins over the record's short tail.
    assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [{ ...stoppedRun(status), dispatchAttempts: [{ result: { exitCode: 0, stderr: 'later output only' }, failureClassification: { category: 'incomplete_turn', recoverableRuntime: true } }] }]).current, ['G1']);
  }
  // The runner's evidence step failed after the worker ended its turn: used.
  assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [{ ...run('runtime_error', '2025-02-01T01:00:00Z'), evidenceError: 'x', dispatchAttempts: [{ result: { exitCode: 0 } }] }]).historical, ['G1']);
  // A validated handoff finished the turn even if the worker then timed out.
  assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [{ ...run('runtime_interrupted', '2025-02-01T01:00:00Z'), dispatchFailureClassification: { category: 'context_handoff', recoverableRuntime: true }, dispatchAttempts: [{ result: { exitCode: 0, timedOut: true } }] }]).historical, ['G1']);
  // A queue pattern named handoff_* for a recoverable interruption is no handoff.
  assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [{ ...run('runtime_interrupted', '2025-02-01T01:00:00Z'), dispatchFailureClassification: { category: 'handoff_custom', recoverableRuntime: true }, dispatchAttempts: [{ result: { exitCode: 1 } }] }]).current, ['G1']);
  // The runner failed after a clean worker exit (no evidenceError): used; with
  // no attempt at all (failed before dispatch): not used.
  assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [{ ...run('runtime_error', '2025-02-01T01:00:00Z'), dispatchAttempts: [{ result: { exitCode: 0 }, failureClassification: { category: 'ok', recoverableRuntime: false } }] }]).historical, ['G1']);
  assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [run('runtime_error', '2025-02-01T01:00:00Z')]).current, ['G1']);
  // A handoff left by a worker killed at its timeout did not finish the turn.
  assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [{ ...run('runtime_blocked', '2025-02-01T01:00:00Z'), dispatchFailureClassification: { category: 'handoff_invalid' }, dispatchAttempts: [{ result: { exitCode: 128, timedOut: true } }] }]).current, ['G1']);
  // A context handoff finished its turn, whatever its status.
  for (const [status, category] of [['runtime_interrupted', 'context_handoff'], ['runtime_blocked', 'handoff_limit_reached']]) {
    assert.deepEqual(classify(task, { gates: [taken('G1', '2025-02-01T00:00:00Z')] }, [{ ...run(status, '2025-02-01T01:00:00Z'), dispatchFailureClassification: { category } }]).historical, ['G1']);
  }
  // Satisfied by a later checkpoint: already acted on.
  assert.deepEqual(classify(task, { gates: [{ ...taken('G1', '2025-02-01T00:00:00Z'), status: 'satisfied' }] }, [run('runtime_interrupted', '2025-02-01T01:00:00Z')]).historical, ['G1']);
  const dir = path.join(sandbox, 'tasks', task.id);
  await mkdir(dir, { recursive: true });
  await mkdir(path.join(sandbox, 'runs'));
  await writeFile(path.join(sandbox, 'runs', `2025-01-02_${task.id}.json`), JSON.stringify(runs[0]));
  await writeFile(path.join(sandbox, 'runs', '2026-01-01_x_sample.json'), JSON.stringify(runs[1]));
  const file = path.join(dir, 'human_input_context.json');
  await writeFile(file, JSON.stringify(ctx));
  const hint = await lifecycleHint(task, file);
  assert.match(hint, /answered for this round: M2-deploy; act on them/);
  assert.match(hint, /earlier rounds: cp1; already used/);
  assert.match(hint, /still waiting for a person: cp4/);
  assert.doesNotMatch(hint, /NOT permission|grant no action/);
  assert.match(await lifecycleHint(task, file, 'zh'), /本轮的回答：M2-deploy/);
  assert.equal(await lifecycleHint({ ...task, runPath:'runs/missing_sample.json' }, file), null);
  await rm(path.join(sandbox, 'runs'), { recursive: true });
  assert.equal(await lifecycleHint(task, file), null, 'unreadable run history cannot grant a current hint');
  // No gates, or no readable context: no note at all.
  await writeFile(file, JSON.stringify({ task_id: task.id, gates: [] }));
  assert.equal(await lifecycleHint(task, file), null);
  assert.equal(await lifecycleHint(task, path.join(dir, 'missing.json')), null);
} finally {
  await rm(sandbox, { recursive: true, force: true });
}

const roots = [];
try {
  for (const scenario of ['writer-yield', 'writer-pending', 'wrong-reason', 'yield', 'repeat-yield', 'empty-yield', 'stale', 'malformed', 'missing-checkpoint', 'checkpoint-gate', 'pending-action', 'overflow', 'human-error', 'oversized', 'project-soft', 'project-hard', 'project-no-usage', 'terminal', 'pending-action-overflow', 'checkpoint-gate-overflow', 'stale-overflow', 'malformed-overflow', 'yield-overflow', 'yield-human-error', 'pending-action-failure']) {
    const root = await mkdtemp(path.join(tmpdir(), 'loop-context-'));
    roots.push(root);
    const worker = path.join(root, 'worker.mjs');
    await writeFile(worker, `import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
const e = process.env;
const original = ${JSON.stringify(scenario)};
const scenario = original.replace(/-(overflow|human-error|failure)$/, '');
if (scenario === 'overflow' || scenario === 'human-error') {
  console.error(scenario === 'human-error' ? 'Permission denied; context_length_exceeded' : 'context_length_exceeded');
  process.exit(1);
}
await mkdir(e.LOOP_CHECKPOINTS_DIR, { recursive: true });
const checkpoint = path.join(e.LOOP_CHECKPOINTS_DIR, e.LOOP_RUN_ID + '.json');
if (scenario.startsWith('project-') || scenario === 'terminal') {
  const plan = JSON.parse(await readFile(e.LOOP_DEV_PLAN_FILE, 'utf8'));
  await mkdir('notes', { recursive: true }); await writeFile('notes/inspection.md', 'inspected ' + e.LOOP_RUN_ID);
  for (const cp of plan.checkpoints) await writeFile(path.join(e.LOOP_CHECKPOINTS_DIR, cp.id + '.json'), JSON.stringify({ version: 1, task_id: e.LOOP_TASK_ID, checkpoint_id: cp.id, status: 'ready_for_acceptance', summary: 'Read-only inspection verified', files_changed: ['notes/inspection.md'], verification: [{ command: 'read-only inspection', outcome: 'passed' }], blockers: [], risks: [], next_action: 'continue local inspection', ...(scenario === 'terminal' ? {} : { project_completion: { status: 'in_progress' } }) }));
  if (scenario !== 'project-no-usage') await writeFile(e.LOOP_CONTEXT_USAGE_FILE, JSON.stringify({ version: 1, taskId: e.LOOP_TASK_ID, runId: e.LOOP_RUN_ID, generation: Number(e.LOOP_SESSION_GENERATION), attempt: Number(e.LOOP_ATTEMPT), usage: { usedTokens: scenario === 'project-soft' ? 60 : 80, windowTokens: 100 } }));
  process.exit(0);
}

if (scenario !== 'missing-checkpoint') await writeFile(checkpoint, JSON.stringify({ task_id: e.LOOP_TASK_ID, loop_run_id: e.LOOP_RUN_ID, checkpoint_id: e.LOOP_RUN_ID, status: scenario === 'checkpoint-gate' ? 'needs_human_input' : 'in_progress', summary: 'bounded progress', blockers: scenario === 'checkpoint-gate' ? ['Need approval'] : [], verification: scenario === 'empty-yield' ? [] : ['verified unit ' + (scenario === 'repeat-yield' ? 'same' : e.LOOP_SESSION_GENERATION)], risks: [], next_action: 'continue' }));
const handoff = { version: 1, taskId: e.LOOP_TASK_ID, runId: scenario === 'stale' ? 'old-run' : e.LOOP_RUN_ID, generation: Number(e.LOOP_SESSION_GENERATION), attempt: Number(e.LOOP_ATTEMPT), reason: scenario === 'wrong-reason' ? 'time_budget' : 'context_budget', checkpoint, summary: 'progress', completed: ['read source'], remaining: ['verify changes'], evidence: [checkpoint], nextAction: 'inspect test', authority: 'local only', pendingActions: ['pending-action', 'writer-pending'].includes(scenario) ? ['unknown payment outcome'] : [], blockers: [] };
if (scenario.startsWith('writer-')) {
  const draft = { ...handoff }; for (const k of ['version', 'taskId', 'runId', 'generation', 'attempt', 'reason']) delete draft[k];
  const draftFile = e.LOOP_CONTEXT_HANDOFF_FILE + '.draft'; await writeFile(draftFile, JSON.stringify(draft));
  const { main } = await import(${JSON.stringify(new URL('./context-handoff.mjs', import.meta.url).href)});
  await main(['--draft', draftFile, '--write', ...(scenario === 'writer-pending' ? ['--external-pending'] : [])]);
} else await writeFile(e.LOOP_CONTEXT_HANDOFF_FILE, scenario === 'malformed' ? '{' : scenario === 'oversized' ? ' '.repeat(17000) : JSON.stringify(handoff));
if (original !== scenario) { console.error(original.endsWith('-human-error') ? 'Permission denied; context_length_exceeded' : original.endsWith('-failure') ? 'generic failure' : 'context_length_exceeded'); process.exitCode = 1; }
`);
    await enqueueTask(root, { queue: 'test', title: scenario, task: 'Inspect a local file, then continue verification.' });
    const options = { queue: 'test', dispatcher: `node '${worker}'`, retry: { maxAttempts: 3, runtimeRecoveryMaxAttempts: 2 }, checkpointPollMs: 0, progressHeartbeatMs: 0 };
    const first = await runQueueOnce(root, options);
    assert.equal(first.run.dispatchAttempts.length, 1, 'context failures must not retry the old session');
    if (scenario.startsWith('project-')) {
      assert.equal(first.status, 'project_in_progress', JSON.stringify(first.run.finalJudgement));
      const task = JSON.parse(await readFile(path.join(root, first.taskPath), 'utf8'));
      if (scenario === 'project-no-usage') {
        assert.equal(task.runtimeSessionGeneration ?? 0, 0);
        await runQueueOnce(root, options);
        const third = await runQueueOnce(root, options);
        const rotated = JSON.parse(await readFile(path.join(root, third.taskPath), 'utf8'));
        assert.equal(rotated.runtimeSessionGeneration, 1);
        assert.equal(rotated.sessionRotationReason, 'bounded_tick_limit');
      } else {
        assert.equal(task.runtimeSessionGeneration, 1);
        assert.equal(task.sessionRotationReason, scenario === 'project-soft' ? 'context_soft_limit' : 'context_hard_limit');
      }
    } else if (scenario === 'terminal') {
      assert.equal(first.status, 'completed');
      assert.equal((await runQueueOnce(root, options)).processed, false, 'high token usage cannot replay completed work');
    } else if (['writer-yield', 'yield', 'repeat-yield', 'overflow', 'yield-overflow'].includes(scenario)) {
      assert.equal(first.status, 'runtime_interrupted', scenario);
      const task = JSON.parse(await readFile(path.join(root, first.taskPath), 'utf8'));
      assert.equal(task.runtimeSessionGeneration, 1);
      assert.equal(task.sessionTickCount, 0);
      if (scenario === 'yield') assert.ok(task.contextHandoffFile);
      if (['writer-yield', 'yield'].includes(scenario)) {
        // Normal progress can rotate beyond the exception budget, even with
        // an already exhausted exception counter. It must not reset it either.
        task.runtimeRecoveryCount = 2;
        await writeFile(path.join(root, first.taskPath), JSON.stringify(task));
        for (let tick = 0; tick < 4; tick++) {
          const next = await runQueueOnce(root, options);
          assert.equal(next.status, 'runtime_interrupted');
          const saved = JSON.parse(await readFile(path.join(root, next.taskPath), 'utf8'));
          assert.equal(saved.runtimeRecoveryCount, 2);
          assert.equal(saved.contextHandoffCount, tick + 2);
          assert.equal(saved.runtimeSessionGeneration, tick + 2);
        }
      } else if (scenario === 'repeat-yield') {
        const repeated = await runQueueOnce(root, options);
        assert.equal(repeated.status, 'runtime_blocked');
        assert.equal(repeated.run.dispatchFailureClassification.category, 'handoff_progress_invalid');
        assert.match(repeated.run.finalJudgement.reasons.join(' '), /already-used verification/);
        assert.equal((await runQueueOnce(root, options)).processed, false);
      } else {
        const second = await runQueueOnce(root, options);
        assert.equal(second.status, 'runtime_interrupted');
        const third = await runQueueOnce(root, options);
        assert.equal(third.status, 'runtime_blocked', 'exception recovery is bounded');
      }
    } else if (['writer-pending', 'pending-action', 'checkpoint-gate', 'human-error', 'pending-action-overflow', 'checkpoint-gate-overflow', 'yield-human-error', 'pending-action-failure'].includes(scenario)) {
      assert.equal(first.status, 'needs_human_input', scenario);
      assert.equal((await runQueueOnce(root, options)).processed, false, 'blocked work cannot auto-replay');
    } else assert.equal(first.status, 'runtime_blocked', scenario);
    if (scenario === 'wrong-reason') {
      assert.equal(first.run.dispatchFailureClassification.category, 'handoff_invalid');
      assert.match(first.run.finalJudgement.reasons.join(' '), /reason must equal .*context_budget/);
      assert.doesNotMatch(first.run.finalJudgement.reasons.join(' '), /retries were exhausted/);
      assert.equal((await runQueueOnce(root, options)).processed, false, 'invalid handoff must not silently retry');
    }
    if (scenario !== 'terminal') assert.notEqual(first.status, 'completed');
    if (scenario === 'oversized') assert.equal(await readBoundedJson(path.join(root, 'nonexistent')), null);
  }
  // An auto-relay project task with no item binding cannot advance the backlog.
  // Stop it before the generic cap, while a bound task keeps its normal budget.
  {
    const root = await mkdtemp(path.join(tmpdir(), 'loop-unbound-handoff-'));
    roots.push(root);
    await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
    // Relay runs (an in-progress acceptance ledger): the unbound limit applies.
    await writeFile(path.join(root, 'configs/loops/projects/p.json'), JSON.stringify({ project: 'p', ...relaySpec, acceptanceLedger: 'state/ledger.json' }));
    await mkdir(path.join(root, 'state'), { recursive: true });
    await writeFile(path.join(root, 'state/ledger.json'), JSON.stringify({ status: 'in_progress' }));
    await mkdir(path.join(root, 'configs/loops/queues'), { recursive: true });
    await writeFile(path.join(root, 'configs/loops/queues/test.json'), JSON.stringify({ queue: 'test', retry: { maxUnboundProjectHandoffs: 4 } }));
    const localConfig = path.join(root, 'configs/loops/queues/test.local.json');
    await writeFile(localConfig, JSON.stringify({ retry: { maxUnboundProjectHandoffs: 2 } }));
    assert.equal((await loadQueueConfig(root, 'configs/loops/queues/test.json')).retry.maxUnboundProjectHandoffs, 2);
    await writeFile(localConfig, JSON.stringify({ retry: { maxUnboundProjectHandoffs: 0 } }));
    await assert.rejects(loadQueueConfig(root, 'configs/loops/queues/test.json'), /positive integer/);
    await writeFile(localConfig, JSON.stringify({ retry: { maxUnboundProjectHandoffs: 2 } }));
    const worker = path.join(root, 'worker.mjs');
    await writeFile(worker, `import { writeFile } from 'node:fs/promises';
const e = process.env;
const checkpoint = e.LOOP_CHECKPOINTS_DIR + '/' + e.LOOP_RUN_ID + '.json';
await writeFile(checkpoint, JSON.stringify({ task_id:e.LOOP_TASK_ID, loop_run_id:e.LOOP_RUN_ID, checkpoint_id:e.LOOP_RUN_ID, status:'in_progress', summary:'local step', blockers:[], verification:['check ' + e.LOOP_SESSION_GENERATION] }));
await writeFile(e.LOOP_CONTEXT_HANDOFF_FILE, JSON.stringify({ version:1, taskId:e.LOOP_TASK_ID, runId:e.LOOP_RUN_ID, generation:Number(e.LOOP_SESSION_GENERATION), attempt:Number(e.LOOP_ATTEMPT), reason:'context_budget', checkpoint, summary:'next step', completed:['local check'], remaining:['more work'], evidence:[checkpoint], nextAction:'continue local work', authority:'local only', pendingActions:[], blockers:[] }));`);
    const options = { queue: 'test', dispatcher: `node '${worker}'`, retry: { maxContextHandoffs: 10 }, checkpointPollMs: 0, progressHeartbeatMs: 0 };
    const chat = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main', sourceMessageId: 'm1' };
    await enqueueTask(root, { queue: 'test', title: 'unbound', task: 'Continue local project work', projectId: 'p', ...chat });
    for (let i = 0; i < 3; i++) assert.equal((await runQueueOnce(root, options)).status, 'runtime_interrupted');
    const blocked = await runQueueOnce(root, options);
    assert.equal(blocked.status, 'runtime_blocked');
    assert.equal(blocked.run.dispatchFailureClassification.category, 'handoff_scope_required');
    assert.match(blocked.run.finalJudgement.reasons.join(' '), /backlog item binding/);
    await enqueueTask(root, { queue: 'test', title: 'bound', task: 'Continue bounded item', projectId: 'p', backlogItemId: 'A' });
    for (let i = 0; i < 4; i++) assert.equal((await runQueueOnce(root, options)).status, 'runtime_interrupted');
    // Without an in-progress ledger relay cannot carry the project on (no bound
    // task could either): the generic budget applies, as before.
    await writeFile(path.join(root, 'state/ledger.json'), JSON.stringify({ status: 'planned' }));
    const { readdir } = await import('node:fs/promises');
    for (const file of await readdir(path.join(root, 'runtime/loops/test/inbox'))) await queueCancel(root, 'test', file.replace(/\.json$/, ''));
    await enqueueTask(root, { queue: 'test', title: 'unbound again', task: 'Continue local project work', projectId: 'p', ...chat });
    for (let i = 0; i < 4; i++) {
      const result = await runQueueOnce(root, options);
      assert.equal(result.status, 'runtime_interrupted', JSON.stringify(result.run?.dispatchFailureClassification));
    }
    // A task from the CLI (no conversation source) is not limited either: no
    // bound item could be started from its conversation.
    await writeFile(path.join(root, 'state/ledger.json'), JSON.stringify({ status: 'in_progress' }));
    for (const file of await readdir(path.join(root, 'runtime/loops/test/inbox'))) await queueCancel(root, 'test', file.replace(/\.json$/, ''));
    await enqueueTask(root, { queue: 'test', title: 'cli', task: 'Continue local project work', projectId: 'p' });
    for (let i = 0; i < 4; i++) assert.equal((await runQueueOnce(root, options)).status, 'runtime_interrupted');
    // An item review task is the system's own, never limited as unbound.
    assert.equal(unboundProjectHandoffLimit({ projectId: 'p', itemReview: { project: 'p', item: 'A' }, contextHandoffCount: 9 }, relaySpec, 'test'), null);
  }
  // A durable blocker must survive the window before handoff creation.
  for (const chronology of ['single', 'arbitrary-id', 'id-restart', 'missing', 'conflict', 'terminal']) {
  for (const failure of ['overflow', 'abandoned', 'exhausted', 'ordinary', 'ordinary-single']) {
    const root = await mkdtemp(path.join(tmpdir(), 'loop-context-no-handoff-'));
    roots.push(root);
    const worker = path.join(root, 'worker.mjs');
    await writeFile(worker, `import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
const e = process.env;
await mkdir(e.LOOP_CHECKPOINTS_DIR, { recursive: true });
const plan = JSON.parse(await readFile(e.LOOP_DEV_PLAN_FILE, 'utf8'));
const chronology = ${JSON.stringify(chronology)};
const oldId = chronology === 'id-restart' ? 'cp99' : 'cp1';
const newId = chronology === 'id-restart' ? 'cp1' : 'progress-latest';
if (chronology !== 'single') await writeFile(path.join(e.LOOP_CHECKPOINTS_DIR, oldId + '.json'), JSON.stringify({ task_id: e.LOOP_TASK_ID, checkpoint_id: oldId, sequence: chronology === 'missing' ? undefined : chronology === 'conflict' ? 3 : 1, created_at: chronology === 'missing' ? undefined : '2026-10-23T00:00:00Z', status: chronology === 'terminal' ? 'ready_for_acceptance' : 'in_progress', project_completion: chronology === 'terminal' ? { status: 'complete' } : undefined, summary: 'Old progress', blockers: [], risks: [], verification: chronology === 'terminal' ? [{ command: 'mock check', outcome: 'passed' }] : [] }));
for (const cp of plan.checkpoints) await writeFile(path.join(e.LOOP_CHECKPOINTS_DIR, (chronology === 'single' ? cp.id : newId) + '.json'), JSON.stringify({ version: 1, task_id: e.LOOP_TASK_ID, loop_run_id: e.LOOP_RUN_ID, checkpoint_id: chronology === 'single' ? cp.id : newId, sequence: chronology === 'missing' ? undefined : 2, created_at: chronology === 'missing' ? undefined : '2026-10-23T00:01:00Z', project_completion: chronology === 'terminal' ? { status: 'needs_human_acceptance' } : undefined, status: 'needs_human_input', summary: 'External outcome unknown', files_changed: [], verification: [], blockers: ['Payment outcome unknown; reconcile before replay'], risks: [], next_action: 'Wait for human confirmation' }));
console.error(${JSON.stringify(failure === 'abandoned' ? '"kind": "incomplete_turn"' : failure.startsWith('ordinary') ? 'generic worker failure' : 'context_length_exceeded')});
process.exitCode = ${failure === 'abandoned' ? 0 : 1};`);
    await enqueueTask(root, { queue: 'test', title: 'blocker before handoff', task: 'Inspect local mocked data' });
    const options = { queue: 'test', dispatcher: `node '${worker}'`, retry: { maxAttempts: failure === 'ordinary-single' ? 1 : 3, runtimeRecoveryMaxAttempts: failure === 'exhausted' ? 0 : 2 }, checkpointPollMs: 0, progressHeartbeatMs: 0 };
    const result = await runQueueOnce(root, options);
    assert.equal(result.run.acceptanceReviews.blocked, 1);
    assert.equal(result.run.finalJudgement.outcome, 'blocked');
    assert.equal(result.status, 'needs_human_input', failure);
    assert.equal(result.run.revisionRequest, null, 'human blockers must not create development revisions');
    assert.equal(result.run.dispatchAttempts.length, 1);
    const task = JSON.parse(await readFile(path.join(root, result.taskPath), 'utf8'));
    assert.equal(task.runtimeSessionGeneration ?? 0, 0, 'blocked work must not rotate');
    assert.equal(task.runtimeRecoveryCount ?? 0, 0, 'blocked work must not consume recovery');
    assert.equal((await runQueueOnce(root, options)).processed, false, 'no replay without a handoff either');
  }
  }
  // After one legitimate recovery, newly durable blockers stop the next run.
  for (const failure of ['ordinary', 'overflow']) {
    const root = await mkdtemp(path.join(tmpdir(), 'loop-recovered-blocker-'));
    roots.push(root);
    const worker = path.join(root, 'worker.mjs');
    await writeFile(worker, `import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
const e = process.env;
if (Number(e.LOOP_SESSION_GENERATION) > 0) {
  await mkdir(e.LOOP_CHECKPOINTS_DIR, { recursive: true });
  for (const [id, sequence, blockers] of [['cp99', 1, []], ['progress-latest', 2, ['Unknown payment outcome']]]) await writeFile(path.join(e.LOOP_CHECKPOINTS_DIR, id + '.json'), JSON.stringify({task_id:e.LOOP_TASK_ID, checkpoint_id:id, sequence, status:blockers.length ? 'needs_human_input' : 'in_progress', blockers, risks:[], verification:[]}));
}
console.error(Number(e.LOOP_SESSION_GENERATION) > 0 && ${JSON.stringify(failure)} === 'ordinary' ? 'generic failure' : 'context_length_exceeded');
process.exitCode = 1;`);
    await enqueueTask(root, { queue: 'test', title: 'recovered blocker', task: 'Inspect mocked local data' });
    const options = { queue: 'test', dispatcher: `node '${worker}'`, retry: { maxAttempts: 3 }, checkpointPollMs: 0, progressHeartbeatMs: 0 };
    assert.equal((await runQueueOnce(root, options)).status, 'runtime_interrupted');
    const result = await runQueueOnce(root, options);
    assert.equal(result.status, 'needs_human_input');
    assert.equal(result.run.dispatchAttempts.length, 1);
    assert.equal(result.run.revisionRequest, null);
    const task = JSON.parse(await readFile(path.join(root, result.taskPath), 'utf8'));
    assert.equal(task.runtimeSessionGeneration, 1);
    assert.equal(task.runtimeRecoveryCount, 1);
    assert.equal((await runQueueOnce(root, options)).processed, false);
  }
  // Cancellation takes precedence even with a blocker and invalid handoff.
  {
    const root = await mkdtemp(path.join(tmpdir(), 'loop-cancel-blocker-'));
    roots.push(root);
    const worker = path.join(root, 'worker.mjs');
    const marker = path.join(root, 'ready');
    await writeFile(worker, `import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
const e = process.env;
await mkdir(e.LOOP_CHECKPOINTS_DIR, {recursive:true});
await writeFile(path.join(e.LOOP_CHECKPOINTS_DIR, 'pending.json'), JSON.stringify({ task_id:e.LOOP_TASK_ID, checkpoint_id:'pending', status:'needs_human_input', blockers:['Unknown outcome'] }));
await writeFile(e.LOOP_CONTEXT_HANDOFF_FILE, '{}');
await writeFile(${JSON.stringify(marker)}, 'ready');
setInterval(() => {}, 1000);`);
    const queued = await enqueueTask(root, { queue: 'test', title: 'cancel blocker', task: 'Inspect mocked local data' });
    const options = { queue: 'test', dispatcher: `node '${worker}'`, retry: { maxAttempts: 3 }, timeoutMs: 5000, checkpointPollMs: 0, progressHeartbeatMs: 0 };
    const running = runQueueOnce(root, options);
    let ready = false;
    for (let i = 0; i < 200 && !ready; i++) {
      ready = await readFile(marker, 'utf8').then(() => true, () => false);
      if (!ready) await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(ready, true);
    await queueCancel(root, 'test', queued.task.id, { includeActive: true, reason: 'cancel regression' });
    const result = await running;
    assert.equal(result.status, 'superseded');
    assert.equal(result.run.dispatchAttempts.length, 1);
    assert.equal(result.run.revisionRequest, null);
    assert.equal((await runQueueOnce(root, options)).processed, false);
  }
  // Ordinary failures still retry without blockers, or after a later snapshot
  // resolves a historical blocker. Test through the real dispatch loop.
  for (const scenario of ['absent', 'resolved']) {
    const root = await mkdtemp(path.join(tmpdir(), 'loop-retry-control-'));
    roots.push(root);
    const worker = path.join(root, 'worker.mjs');
    await writeFile(worker, `import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
const e = process.env;
await mkdir(e.LOOP_CHECKPOINTS_DIR, { recursive: true });
if (${JSON.stringify(scenario)} === 'resolved') {
  for (const [id, blockers] of [['cp1', ['Await approval']], ['cp2', []]]) {
    await writeFile(path.join(e.LOOP_CHECKPOINTS_DIR, id + '.json'), JSON.stringify({ task_id: e.LOOP_TASK_ID, loop_run_id: e.LOOP_RUN_ID, checkpoint_id: id, sequence: id === 'cp1' ? 1 : 2, status: blockers.length ? 'needs_human_input' : 'in_progress', summary: 'Local progress', blockers, verification: [], risks: [], next_action: 'Continue local verification' }));
  }
}
console.error('generic worker failure');
process.exitCode = 1;`);
    await enqueueTask(root, { queue: 'test', title: scenario, task: 'Inspect local mocked data' });
    const result = await runQueueOnce(root, { queue: 'test', dispatcher: `node '${worker}'`, retry: { maxAttempts: 3 }, checkpointPollMs: 0, progressHeartbeatMs: 0 });
    assert.equal(result.run.dispatchAttempts.length, 3, scenario);
    assert.equal(result.status, 'failed', scenario);
    assert.equal(result.run.finalJudgement.outcome, 'needs_revision', scenario);
  }
  // Exercise the real output observer in a subprocess: no unbounded parse
  // buffer, byte-for-byte full logs, bound usage report and clipped runner tail.
  for (const scenario of ['json', 'oversized-output']) {
    const root = await mkdtemp(path.join(tmpdir(), 'loop-context-output-'));
    roots.push(root);
    const observer = path.join(root, 'observer.mjs');
    const output = scenario === 'json' ? JSON.stringify({ result: { meta: { agentMeta: { contextTokens: 100, lastCallUsage: { input: 20, cacheRead: 40 } } } } }) : 'x'.repeat(2 * 1024 * 1024 + 1);
    const outputFile = path.join(root, 'output.txt');
    await writeFile(outputFile, output);
    await writeFile(observer, `import { spawn } from 'node:child_process';
import { observeOpenClawWorker } from ${JSON.stringify(new URL('../lib/context-budget.mjs', import.meta.url).href)};
const child = spawn(process.execPath, ['-e', 'process.stdout.write(require("node:fs").readFileSync(process.argv[1]))', ${JSON.stringify(outputFile)}], { stdio: ['ignore', 'pipe', 'pipe'] });
process.exitCode = await observeOpenClawWorker(child);`);
    const usageFile = path.join(root, 'usage.json');
    const result = spawnSync(process.execPath, [observer], { encoding: 'utf8', env: { ...process.env, LOOP_CONTEXT_USAGE_FILE: usageFile, LOOP_WORKER_OUTPUT_PREFIX: path.join(root, 'worker'), LOOP_TASK_ID: 't', LOOP_RUN_ID: 'r', LOOP_SESSION_GENERATION: '2', LOOP_ATTEMPT: '1' } });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(path.join(root, 'worker.stdout.log'), 'utf8'), output);
    assert.ok(Buffer.byteLength(result.stdout) <= 16384);
    const report = JSON.parse(await readFile(usageFile, 'utf8'));
    assert.equal(report.generation, 2);
    assert.equal(report.attempt, 1);
    assert.equal(report.usage?.usedTokens ?? null, scenario === 'json' ? 60 : null);
  }
  // Real observer + real queue: early human signals cannot be lost to tail
  // clipping, even across chunks/UTF-8 boundaries or with custom retry policy.
  for (const [signal, channel, retry] of [
    ['Permission denied', 'stderr', {}],
    ['需要用户确认', 'stdout', {}],
    ['CUSTOM_APPROVAL', 'stderr', { requiresHumanActionPatterns: ['CUSTOM_APPROVAL'] }],
    ['context_length_exceeded', 'stderr', {}],
    ['{"kind":"incomplete_turn"}', 'stderr', { recoverableRuntimePatterns: [] }],
    ['{"livenessState" : "abandoned"}', 'stdout', { recoverableRuntimePatterns: [] }]
  ]) {
    const root = await mkdtemp(path.join(tmpdir(), 'loop-context-signals-'));
    roots.push(root);
    const worker = path.join(root, 'worker.mjs');
    await writeFile(worker, `import { spawn } from 'node:child_process';
import { observeOpenClawWorker } from ${JSON.stringify(new URL('../lib/context-budget.mjs', import.meta.url).href)};
const child = spawn(process.execPath, ['-e', ${JSON.stringify(`const bytes = Buffer.from(${JSON.stringify(signal)}); (async () => { for (const byte of bytes) { process.${channel}.write(Buffer.from([byte])); await new Promise(r => setTimeout(r, 2)); } process.${channel}.write('x'.repeat(100000)); process.stderr.write('context_length_exceeded'); process.exitCode = ${signal.startsWith('{') ? 0 : 1}; })();`)}], { stdio: ['ignore', 'pipe', 'pipe'] });
process.exitCode = await observeOpenClawWorker(child);`);
    await enqueueTask(root, { queue: 'test', title: 'signal preservation', task: 'Inspect local source' });
    const options = { queue: 'test', dispatcher: `node '${worker}'`, retry: { maxAttempts: 3, ...retry }, checkpointPollMs: 0, progressHeartbeatMs: 0 };
    const result = await runQueueOnce(root, options);
    const interrupted = signal.startsWith('{') || signal === 'context_length_exceeded';
    assert.equal(result.status, interrupted ? 'runtime_interrupted' : 'needs_human_input');
    assert.equal(result.run.dispatchAttempts.length, 1);
    if (!interrupted) assert.equal((await runQueueOnce(root, options)).processed, false);
  }
  console.log('Context budget: thresholds, telemetry, handoff binding, gates, overflow and bounded recovery passed.');
} finally { await Promise.all(roots.map(root => rm(root, { recursive: true, force: true }))); }
