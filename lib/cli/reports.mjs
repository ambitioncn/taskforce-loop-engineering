// Workflow metrics, tuning plans and diagnostic snapshots.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadQueueConfig, mergeQueueOptions, workflowMetrics, workflowTuningPlan } from '../core.mjs';
import { diagnosticSnapshot } from '../diagnostic-snapshot.mjs';

// A read-only snapshot of how this workspace's loops run (run phases, idle
// gaps, runs per task, backlog granularity, notifications) in one JSON file
// to share for diagnosis.
export async function diagnosticSnapshotCommand(args) {
  const snapshot = await diagnosticSnapshot(args.root, { queue: args.queue, runs: args.runs, text: !args.noText });
  const output = path.resolve(args.root, args.output ?? path.join('runtime/diagnostics', `snapshot-${new Date().toISOString().replace(/[:.]/g, '-')}.json`));
  await mkdir(path.dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(snapshot, null, 2)}\n`);
  if (args.json) { console.log(JSON.stringify({ file: output, queues: snapshot.queues.map((queue) => ({ queue: queue.queue, ...(queue.error ? { error: queue.error } : queue.summary) })) }, null, 2)); return; }
  const zh = (process.env.LANG ?? '').toLowerCase().startsWith('zh');
  console.log(zh ? `诊断快照已写入：${output}` : `Diagnostic snapshot written to: ${output}`);
  for (const queue of snapshot.queues) {
    const s = queue.summary;
    if (queue.error) { console.log(`  ${queue.queue}: ${queue.error}`); continue; }
    if (!s?.runs) continue;
    const share = s.share ? (zh ? `worker ${s.share.worker}% / 运行器开销 ${s.share.runnerOverhead}% / 两轮之间空闲 ${s.share.idleBetweenRuns}%` : `worker ${s.share.worker}% / runner overhead ${s.share.runnerOverhead}% / idle between runs ${s.share.idleBetweenRuns}%`) : 'n/a';
    console.log(zh
      ? `  ${queue.queue}：${s.runs} 轮，${s.tasks} 个任务；每轮平均 ${s.phasesSec.total?.avg ?? 'n/a'} 秒（worker ${s.phasesSec.worker?.avg ?? 'n/a'} 秒）；时间占比：${share}`
      : `  ${queue.queue}: ${s.runs} runs, ${s.tasks} tasks; avg run ${s.phasesSec.total?.avg ?? 'n/a'}s (worker ${s.phasesSec.worker?.avg ?? 'n/a'}s); time share: ${share}`);
  }
  console.log(zh ? '文件里没有代码、checkpoint 正文和对话内容，密钥已打码；任务标题已截短（--no-text 可去掉）。' : 'The file has no code, checkpoint bodies or conversation text; secrets are masked; task titles are clipped (--no-text drops them).');
}

export async function workflowMetricsCommand(args) {
  const config = await loadQueueConfig(args.root, args.config);
  const options = mergeQueueOptions(config, args);
  const result = await workflowMetrics(args.root, options.queue, { limit: args.limit });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.queue}: workflow metrics`);
    console.log(`  inspected runs: ${result.inspected_runs}`);
    console.log(`  failed runs: ${result.failed_runs}`);
    console.log(`  status counts: ${Object.entries(result.status_counts).map(([key, value]) => `${key}=${value}`).join(', ') || 'none'}`);
    console.log(`  final judgements: ${Object.entries(result.final_judgement_counts).map(([key, value]) => `${key}=${value}`).join(', ') || 'none'}`);
    console.log(`  duration ms: avg=${result.duration_ms.average ?? 'n/a'} p50=${result.duration_ms.p50 ?? 'n/a'} p95=${result.duration_ms.p95 ?? 'n/a'} max=${result.duration_ms.max ?? 'n/a'}`);
    console.log(`  verification: commands=${result.verification.commands}, failures=${result.verification.failures}`);
    console.log(`  revision: requests=${result.revision.requests}, revision_runs=${result.revision.runs_with_revision_round}`);
    console.log(`  human gate: required=${result.human_gate.required}, blocked_or_required=${result.human_gate.blocked_or_required}`);
    if (result.common_failure_signatures.length > 0) {
      console.log('  common failures:');
      for (const item of result.common_failure_signatures) console.log(`    - ${item.count} ${item.signature}`);
    }
    console.log('  recommendations:');
    for (const item of result.recommendations) console.log(`    - ${item}`);
  }
  return 0;
}

export async function workflowTunePlanCommand(args) {
  const config = await loadQueueConfig(args.root, args.config);
  const options = mergeQueueOptions(config, args);
  const result = await workflowTuningPlan(args.root, options.queue, {
    limit: args.limit,
    config
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.queue}: workflow tuning plan`);
    console.log(`  mode: ${result.mode}`);
    console.log(`  inspected runs: ${result.inspected_runs}`);
    console.log(`  config: ${result.config_path ?? 'none'}`);
    console.log('  actions:');
    for (const item of result.actions) {
      console.log(`    - ${item.priority} ${item.id}: ${item.recommendation}`);
    }
    const overlayKeys = Object.keys(result.config_overlay);
    console.log(`  config overlay: ${overlayKeys.length ? overlayKeys.join(', ') : 'none'}`);
    console.log('  apply: review plan, edit config manually, then run doctor and workflow-metrics');
  }
  return 0;
}
