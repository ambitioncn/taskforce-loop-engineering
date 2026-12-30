// Goals, loop specs, doctor and summaries.
import path from 'node:path';
import {
  applyBreaker, configFilesFromArgs, doctorReport, failureSignature, initWorkspace, isoStamp, latestRun,
  loadSpec, loadState, loopRepairPlan, nextState, runCheck, runsDirFor, safeRelativePath, statePathFor,
  summarizeLoopRuns, writeJson
} from '../core.mjs';
import { doctorGoal, initGoal, reviewGoal, runGoal, statusGoal } from '../goal-api.mjs';
import { fileExists } from './output.mjs';

export async function runCommand(args) {
  if (args.id && !args.config) {
    const result = await runGoal(args.root, args.id, { triggerId: args.sourceMessageId ?? 'manual' });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }
  if (!args.config) throw new Error('run requires --config.');
  const root = args.root;
  const { spec, file: specPath } = await loadSpec(root, args.config);
  const state = await loadState(root, spec);
  if (state.paused) {
    const reason = typeof state.pauseReason === 'string' ? state.pauseReason : 'state.paused=true';
    console.error(`Loop ${spec.id} is paused: ${reason}`);
    return 2;
  }

  const runId = `${isoStamp()}_${spec.id}`;
  const startedAt = new Date();
  const results = [];
  let runtimeError = null;

  for (const check of spec.checks) {
    if (Date.now() - startedAt.getTime() > (spec.maxRuntimeMs ?? 120000)) {
      runtimeError = `maxRuntimeMs exceeded before check ${check.id}`;
      break;
    }
    results.push(await runCheck(root, check));
  }

  const checksOk = runtimeError === null && results.every((r) => r.ok);
  const outcome = checksOk ? 'success' : 'failure';
  const signature = runtimeError ? `runtime:${runtimeError}` : failureSignature(results);
  const breaker = applyBreaker(spec, state, outcome, signature);
  const finishedAt = new Date().toISOString();
  const runPath = path.join(runsDirFor(root, spec.id), `${runId}.json`);
  const run = {
    version: 1,
    runId,
    loopId: spec.id,
    goal: spec.goal,
    level: spec.level,
    mode: spec.mode,
    specPath: path.relative(root, specPath),
    startedAt: startedAt.toISOString(),
    finishedAt,
    durationMs: Date.parse(finishedAt) - startedAt.getTime(),
    outcome,
    failureSignature: signature,
    breaker,
    runtimeError,
    checks: results,
    runPath: path.relative(root, runPath)
  };

  await writeJson(runPath, run);
  await writeJson(statePathFor(root, spec.id), nextState(state, run));

  if (args.json) {
    console.log(JSON.stringify(run, null, 2));
  } else {
    console.log(`${spec.id}: ${outcome}${breaker.escalated ? ' (ESCALATED)' : ''}`);
    console.log(`run: ${path.relative(root, runPath)}`);
    if (breaker.escalated || outcome === 'failure') console.log(`reason: ${breaker.reason}`);
  }

  return breaker.escalated ? 2 : 0;
}

export async function verifyCommand(args) {
  const files = await configFilesFromArgs(args.root, args.config ? ['--config', args.config] : []);
  if (files.length === 0) throw new Error('No loop configs found.');
  const reports = [];
  for (const file of files) {
    const { spec } = await loadSpec(args.root, file);
    const state = await loadState(args.root, spec);
    const latest = await latestRun(args.root, spec.id);
    reports.push({
      config: file,
      loopId: spec.id,
      level: spec.level,
      mode: spec.mode,
      checks: spec.checks.length,
      stateOk: state.version === 1 && state.loopId === spec.id,
      latestRun: latest?.run?.runId ?? null,
      latestOutcome: latest?.run?.outcome ?? null
    });
  }
  if (args.json) {
    console.log(JSON.stringify(reports, null, 2));
  } else {
    for (const r of reports) {
      const status = r.stateOk ? 'ok' : 'fail';
      console.log(`${status} ${r.loopId} (${r.level}/${r.mode}) checks=${r.checks} latest=${r.latestOutcome ?? 'none'}`);
    }
  }
  return reports.every((r) => r.stateOk) ? 0 : 1;
}

export async function statusCommand(args) {
  if (args.id && !args.config) {
    console.log(JSON.stringify(await statusGoal(args.root, args.id), null, 2));
    return 0;
  }
  const files = await configFilesFromArgs(args.root, args.config ? ['--config', args.config] : []);
  if (files.length === 0) throw new Error('No loop configs found.');
  const reports = [];
  for (const file of files) {
    const { spec } = await loadSpec(args.root, file);
    const state = await loadState(args.root, spec);
    const latest = await latestRun(args.root, spec.id);
    reports.push({
      loopId: spec.id,
      goal: spec.goal,
      level: spec.level,
      mode: spec.mode,
      paused: Boolean(state.paused),
      runs: state.runs,
      lastOutcome: state.lastOutcome,
      consecutiveFailures: state.consecutiveFailures,
      latestRun: latest?.file ?? null
    });
  }
  if (args.json) {
    console.log(JSON.stringify(reports, null, 2));
  } else {
    for (const r of reports) {
      console.log(r.loopId);
      console.log(`  goal: ${r.goal}`);
      console.log(`  level/mode: ${r.level}/${r.mode}`);
      console.log(`  paused: ${r.paused ? 'yes' : 'no'}`);
      console.log(`  runs: ${r.runs}`);
      console.log(`  last outcome: ${r.lastOutcome ?? 'none'}`);
      console.log(`  consecutive failures: ${r.consecutiveFailures}`);
      console.log(`  latest run: ${r.latestRun ?? 'none'}`);
    }
  }
  return 0;
}

export async function summarizeCommand(args) {
  const summaries = await summarizeLoopRuns(args.root, {
    id: args.id,
    queue: args.queue,
    limit: args.limit ?? 20
  });
  if (args.json) {
    console.log(JSON.stringify(summaries, null, 2));
  } else if (summaries.length === 0) {
    console.log('no run artifacts found');
  } else {
    for (const summary of summaries) {
      console.log(summary.id);
      console.log(`  inspected/readable: ${summary.inspectedRuns}/${summary.readableRuns}`);
      console.log(`  latest: ${summary.latestStatus ?? 'none'} ${summary.latestRun ?? ''}`.trimEnd());
      console.log(`  success rate: ${summary.successRate === null ? 'n/a' : `${summary.successRate}%`}`);
      console.log(`  avg duration: ${summary.averageDurationMs === null ? 'n/a' : `${summary.averageDurationMs}ms`}`);
      console.log(`  counts: ${Object.entries(summary.counts).map(([k, v]) => `${k}=${v}`).join(', ') || 'none'}`);
      if (summary.recentFailures.length > 0) {
        console.log('  recent failures:');
        for (const failure of summary.recentFailures) {
          console.log(`    - ${failure.status} ${failure.file}`);
          if (failure.reason) console.log(`      reason: ${failure.reason}`);
        }
      }
    }
  }
  return 0;
}

export async function doctorCommand(args) {
  if (args.id) {
    const report = await doctorGoal(args.root, args.id);
    console.log(JSON.stringify(report, null, 2));
    return report.ok ? 0 : 1;
  }
  const report = await doctorReport(args.root, { limit: args.limit ?? 10 });
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`loop-engineering doctor: ${report.ok ? 'ok' : 'fail'} (${report.failCount} fail, ${report.warnCount} warn)`);
    for (const check of report.checks) {
      const status = check.ok ? 'ok' : check.level;
      console.log(`${status} ${check.id}`);
      if (!check.ok && check.detail) {
        const detail = typeof check.detail === 'string' ? check.detail : JSON.stringify(check.detail);
        console.log(`  ${detail}`);
      }
    }
  }
  return report.failCount > 0 ? 1 : 0;
}

export async function repairPlanCommand(args) {
  if (!args.id) throw new Error('repair-plan requires --id.');
  const latest = await latestRun(args.root, args.id);
  if (!latest?.run) throw new Error(`No run artifacts found for loop ${args.id}.`);
  const plan = loopRepairPlan(latest.run);
  if (args.output) {
    const output = path.resolve(args.root, safeRelativePath(args.output, 'repair plan output'));
    if (await fileExists(output) && !args.force) throw new Error(`Repair plan output already exists: ${args.output}. Use --force to overwrite.`);
    if (!output.endsWith('.json')) throw new Error('repair-plan --output must end with .json.');
    await writeJson(output, plan);
    plan.output = path.relative(args.root, output);
  }
  if (args.json) console.log(JSON.stringify(plan, null, 2));
  else {
    console.log(`${plan.loopId}: repair plan ${plan.status} (read-only)`);
    if (plan.output) console.log(`output: ${plan.output}`);
    for (const finding of plan.findings) {
      console.log(`  ${finding.checkId}: ${finding.kind}`);
      if (Object.hasOwn(finding, 'expected')) console.log(`    expected: ${JSON.stringify(finding.expected)}`);
      if (Object.hasOwn(finding, 'actual')) console.log(`    actual: ${JSON.stringify(finding.actual)}`);
    }
  }
  return 0;
}

export async function initCommand(args) {
  if (args.id || args.goal) {
    if (!args.id || !args.goal) throw new Error('Goal init requires both --id and --goal.');
    console.log(JSON.stringify(await initGoal(args.root, { id: args.id, goal: args.goal }), null, 2));
    return 0;
  }
  const config = await initWorkspace(args.root, { force: args.force });
  console.log(`initialized loop engineering at ${args.root}`);
  console.log(`config: ${config}`);
  return 0;
}

export async function reviewCommand(args) {
  if (!args.id) throw new Error('review requires --id.');
  const result = await reviewGoal(args.root, args.id, {
    decision: args.decision,
    reason: args.reason ?? args.comment ?? '',
    revision: args.revision
  });
  console.log(JSON.stringify(result, null, 2));
  return 0;
}
