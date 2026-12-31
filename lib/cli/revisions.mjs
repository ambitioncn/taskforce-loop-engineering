// Revision rounds and task lineage.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  loadQueueConfig, mergeQueueOptions, queueLineage, queueLineageBundle, queueRevisionApplyPlan,
  queueRevisionNext, queueRevisionPlan, queueRevisionReview, safeRelativePath, writeJson
} from '../core.mjs';
import { fileExists, formatDurationApprox, indent, sanitizeRevisionPlanFileSegment } from './output.mjs';
import { parseCsvSet, parseDurationMs, queueConfigPathFromArgs, revisionStrategyFromArgs } from './args.mjs';

export function formatRevisionPlanList(items) {
  return (items ?? []).length ? items.join('; ') : 'none';
}

function renderRevisionPlanMarkdown(plan) {
  const guardReasons = plan.revisionPolicyGuard?.reasons ?? [];
  const summary = plan.revisionStrategyDiff?.summary ?? null;
  const recommendations = plan.revisionStrategyDiff?.recommendations ?? [];
  const lines = [];
  lines.push(`# Revision Plan: ${plan.plannedTask.title}`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- Queue: \`${plan.queue}\``);
  lines.push(`- Source task: \`${plan.sourceTaskId}\``);
  lines.push(`- Source run: \`${plan.sourceRun}\``);
  lines.push(`- Revision request: \`${plan.revisionRequest}\``);
  lines.push(`- Revision source: \`${plan.revisionSource}\``);
  lines.push(`- Can enqueue: ${plan.canEnqueue ? 'yes' : 'no'}`);
  lines.push(`- Revision round: ${plan.plannedTask.revisionRound}`);
  lines.push(`- Guard reasons: ${formatRevisionPlanList(guardReasons)}`);
  lines.push('');
  if (summary) {
    lines.push('## Strategy Diff');
    lines.push('');
    lines.push(`- Total targets: ${summary.total_targets}`);
    lines.push(`- Carried forward targets: ${summary.carried_forward_targets}`);
    lines.push(`- Targets with changed strategy: ${summary.targets_with_changed_strategy}`);
    lines.push(`- Targets needing strategy detail: ${summary.targets_needing_strategy_detail}`);
    if (recommendations.length) {
      lines.push('');
      lines.push('## Recommendations');
      lines.push('');
      for (const item of recommendations) lines.push(`- ${item}`);
    }
    lines.push('');
  }
  if (plan.plannedTask.revisionStrategy) {
    lines.push('## Changed Strategy');
    lines.push('');
    lines.push('```text');
    lines.push(plan.plannedTask.revisionStrategy);
    lines.push('```');
    lines.push('');
  }
  lines.push('## Planned Task Body');
  lines.push('');
  lines.push('```text');
  lines.push(plan.plannedTask.body);
  lines.push('```');
  lines.push('');
  return lines.join('\n');
}

async function writeRevisionPlanOutput(root, plan, output, options = {}) {
  if (!output) return null;
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision plan output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision plan output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  const ext = path.extname(outputFile).toLowerCase();
  if (ext === '.json') {
    await writeJson(outputFile, plan);
    return { file: path.relative(root, outputFile), format: 'json' };
  }
  if (ext === '.md') {
    await writeFile(outputFile, renderRevisionPlanMarkdown(plan));
    return { file: path.relative(root, outputFile), format: 'markdown' };
  }
  throw new Error('Revision plan --output must end with .json or .md.');
}

async function writeRevisionPlanOutputDir(root, plan, outputDir, options = {}) {
  if (!outputDir) return null;
  const dirRel = outputDir === true
    ? path.join('runtime', 'loops', plan.queue, 'revision-plans')
    : outputDir;
  const outputDirPath = path.resolve(root, safeRelativePath(dirRel, 'revision plan output dir'));
  const fileBase = sanitizeRevisionPlanFileSegment(plan.sourceTaskId ?? plan.plannedTask?.revisionOf ?? plan.plannedTask?.title);
  const jsonFile = path.join(outputDirPath, `${fileBase}.json`);
  const markdownFile = path.join(outputDirPath, `${fileBase}.md`);
  const existing = [];
  if (await fileExists(jsonFile)) existing.push(jsonFile);
  if (await fileExists(markdownFile)) existing.push(markdownFile);
  if (existing.length > 0 && !options.force) {
    throw new Error(`Revision plan output already exists: ${existing.map((file) => path.relative(root, file)).join(', ')}. Use --force to overwrite.`);
  }
  await mkdir(outputDirPath, { recursive: true });
  await writeJson(jsonFile, plan);
  await writeFile(markdownFile, renderRevisionPlanMarkdown(plan));
  return {
    dir: path.relative(root, outputDirPath),
    files: [
      { file: path.relative(root, jsonFile), format: 'json' },
      { file: path.relative(root, markdownFile), format: 'markdown' }
    ]
  };
}

function renderRevisionReviewMarkdown(review) {
  const lines = [];
  lines.push(`# Revision Review Action List: ${review.queue}`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- Generated: ${review.generatedAt}`);
  lines.push(`- Plans dir: \`${review.plansDir}\``);
  lines.push(`- Total plan files: ${review.totalPlanFiles}`);
  lines.push(`- Shown plans: ${review.shownPlans}`);
  lines.push(`- Matched plans: ${review.matchedPlans}`);
  lines.push(`- Needs action: ${review.needsActionPlans}`);
  lines.push(`- Applied: ${review.appliedPlans}`);
  lines.push(`- Unapplied: ${review.unappliedPlans}`);
  lines.push(`- Blocked: ${review.blockedPlans}`);
  lines.push(`- Stale: ${review.stalePlans}`);
  lines.push(`- Unreadable: ${review.unreadablePlans}`);
  lines.push(`- Apply report matched: ${review.applyReportMatchedPlans ?? 0}`);
  lines.push(`- Apply report applied: ${review.applyReportAppliedPlans ?? 0}`);
  lines.push(`- Apply report skipped: ${review.applyReportSkippedPlans ?? 0}`);
  lines.push(`- Filter needs action: ${review.filters.needsAction ? 'yes' : 'no'}`);
  lines.push(`- Stale threshold: ${review.filters.staleAfterMs === null ? 'none' : formatDurationApprox(review.filters.staleAfterMs)}`);
  lines.push(`- Applied report: ${review.appliedReport ? `\`${review.appliedReport.file}\`` : 'none'}`);
  if (review.appliedReport) {
    lines.push(`- Applied report generated: ${review.appliedReport.generatedAt ?? 'unknown'}`);
    lines.push(`- Applied report result: applied ${review.appliedReport.appliedCount}, skipped ${review.appliedReport.skippedCount}`);
  }
  lines.push('');
  lines.push('## Plans');
  lines.push('');
  if (review.plans.length === 0) {
    lines.push('No plans matched this review.');
    lines.push('');
    return lines.join('\n');
  }
  for (const plan of review.plans) {
    const age = plan.planAgeMs === null ? 'n/a' : formatDurationApprox(plan.planAgeMs);
    lines.push(`### ${plan.recommendedAction}: ${plan.sourceTaskId ?? plan.file}`);
    lines.push('');
    lines.push(`- File: \`${plan.file}\``);
    lines.push(`- Needs action: ${plan.needsAction ? 'yes' : 'no'}`);
    lines.push(`- Reason: ${plan.actionReason}`);
    lines.push(`- Stale: ${plan.stale ? 'yes' : 'no'}`);
    lines.push(`- Age: ${age}`);
    if (!plan.readable) {
      lines.push(`- Error: ${plan.error}`);
      lines.push('');
      continue;
    }
    lines.push(`- Title: ${plan.title ?? 'n/a'}`);
    lines.push(`- Queue: ${plan.queue ?? 'unknown'}${plan.queueMatches ? '' : ' (mismatch)'}`);
    lines.push(`- Can enqueue: ${plan.canEnqueue ? 'yes' : 'no'}`);
    lines.push(`- Guard allowed: ${plan.guardAllowed ? 'yes' : 'no'}`);
    lines.push(`- Guard reasons: ${formatRevisionPlanList(plan.guardReasons)}`);
    lines.push(`- Revision round: ${plan.revisionRound ?? 'n/a'}`);
    lines.push(`- Revision request: ${plan.revisionRequest ? `\`${plan.revisionRequest}\`` : 'none'}`);
    if (plan.strategyDiffSummary) {
      const s = plan.strategyDiffSummary;
      lines.push(`- Strategy diff: carried ${s.carried_forward_targets}/${s.total_targets}, changed ${s.targets_with_changed_strategy}/${s.total_targets}, needs detail ${s.targets_needing_strategy_detail}`);
    }
    const applyReportEntries = plan.applyReportEntries ?? [];
    if (applyReportEntries.length > 0) {
      lines.push(`- Apply report entries: ${applyReportEntries.map((entry) => {
        if (entry.status === 'applied') return `${entry.status}:${entry.nextTaskId ?? 'unknown'}`;
        return `${entry.status}:${entry.reason ?? 'unknown'}`;
      }).join(', ')}`);
    }
    if (plan.appliedTasks.length > 0) {
      lines.push(`- Applied tasks: ${plan.appliedTasks.map((task) => `${task.taskId}(${task.subdir})`).join(', ')}`);
    } else if (plan.recommendedAction === 'apply_ready' || plan.recommendedAction === 'apply_or_refresh_stale') {
      lines.push(`- Suggested command: \`loop-engineering queue-revision-apply-plan --queue ${review.queue} --plan ${plan.file}\``);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export async function writeRevisionReviewOutput(root, review, output, options = {}) {
  if (!output) return null;
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision review output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision review output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  const ext = path.extname(outputFile).toLowerCase();
  if (ext === '.json') {
    await writeJson(outputFile, review);
    return { file: path.relative(root, outputFile), format: 'json' };
  }
  if (ext === '.md') {
    await writeFile(outputFile, renderRevisionReviewMarkdown(review));
    return { file: path.relative(root, outputFile), format: 'markdown' };
  }
  throw new Error('Revision review --output must end with .json or .md.');
}

function renderRevisionApplyReportMarkdown(report) {
  const lines = [];
  lines.push(`# Revision Apply Report: ${report.queue}`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- Generated: ${report.generatedAt}`);
  lines.push(`- Review: \`${report.review}\``);
  lines.push(`- Actions: ${report.actions.join(', ')}`);
  lines.push(`- Reviewed plans: ${report.reviewedPlans}`);
  lines.push(`- Applied: ${report.appliedCount}`);
  lines.push(`- Skipped: ${report.skippedCount}`);
  lines.push('');
  lines.push('## Applied');
  lines.push('');
  if (report.applied.length === 0) {
    lines.push('No plans were applied.');
  } else {
    for (const item of report.applied) {
      lines.push(`- \`${item.plan}\` -> \`${item.nextTaskId}\` (${item.file})`);
      lines.push(`  - Source task: \`${item.sourceTaskId ?? 'unknown'}\``);
      lines.push(`  - Action: ${item.action}`);
    }
  }
  lines.push('');
  lines.push('## Skipped');
  lines.push('');
  if (report.skipped.length === 0) {
    lines.push('No plans were skipped.');
  } else {
    for (const item of report.skipped) {
      lines.push(`- \`${item.plan ?? 'unknown'}\`: ${item.reason}`);
      if (item.action) lines.push(`  - Action: ${item.action}`);
    }
  }
  lines.push('');
  return lines.join('\n');
}

export async function writeRevisionApplyReportOutput(root, report, output, options = {}) {
  if (!output) return null;
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision apply report output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision apply report output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  const info = { file: path.relative(root, outputFile), format: null };
  const ext = path.extname(outputFile).toLowerCase();
  if (ext === '.json') {
    info.format = 'json';
    await writeJson(outputFile, { ...report, output: info });
    return info;
  }
  if (ext === '.md') {
    info.format = 'markdown';
    await writeFile(outputFile, renderRevisionApplyReportMarkdown({ ...report, output: info }));
    return info;
  }
  throw new Error('Revision apply report --output must end with .json or .md.');
}

export async function queueRevisionNextCommand(args) {
  if (!args.taskId) throw new Error('queue-revision-next requires --task-id.');
  const config = await loadQueueConfig(args.root, await queueConfigPathFromArgs(args));
  const options = mergeQueueOptions(config, args);
  const strategy = await revisionStrategyFromArgs(args);
  const result = await queueRevisionNext(args.root, options.queue, args.taskId, {
    title: args.title,
    task: args.task,
    strategy,
    force: args.force,
    revisionPolicy: options.revisionPolicy
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`queued revision ${result.nextTask.id}: ${result.file}`);
    console.log(`  source task: ${result.sourceTaskId}`);
    console.log(`  revision request: ${result.revisionRequest}`);
    if (result.revisionStrategyDiff?.summary) {
      const s = result.revisionStrategyDiff.summary;
      console.log(`  strategy diff: carried ${s.carried_forward_targets}/${s.total_targets}, changed ${s.targets_with_changed_strategy}/${s.total_targets}, needs detail ${s.targets_needing_strategy_detail}`);
      if (result.revisionStrategyDiff.recommendations?.length) {
        console.log(`  strategy recommendation: ${result.revisionStrategyDiff.recommendations[0]}`);
      }
    }
    if (result.revisionPolicyGuard?.reasons?.length) {
      console.log(`  revision guard: ${result.revisionPolicyGuard.reasons.join('; ')}`);
    }
  }
  return 0;
}

export async function queueRevisionPlanCommand(args) {
  if (!args.taskId) throw new Error('queue-revision-plan requires --task-id.');
  if (args.output !== undefined && args.outputDir !== undefined) {
    throw new Error('Use either --output or --output-dir, not both.');
  }
  const config = await loadQueueConfig(args.root, await queueConfigPathFromArgs(args));
  const options = mergeQueueOptions(config, args);
  const strategy = await revisionStrategyFromArgs(args);
  const result = await queueRevisionPlan(args.root, options.queue, args.taskId, {
    title: args.title,
    task: args.task,
    strategy,
    force: args.force,
    revisionPolicy: options.revisionPolicy
  });
  const output = await writeRevisionPlanOutput(args.root, result, args.output, { force: args.force });
  const outputDir = await writeRevisionPlanOutputDir(args.root, result, args.outputDir, { force: args.force });
  if (args.json) {
    console.log(JSON.stringify({
      ...result,
      ...(output ? { outputFile: output.file, outputFormat: output.format } : {}),
      ...(outputDir ? { outputDir: outputDir.dir, outputFiles: outputDir.files } : {})
    }, null, 2));
  } else {
    console.log(`${result.queue}: revision plan for ${result.sourceTaskId}`);
    console.log(`  can enqueue: ${result.canEnqueue ? 'yes' : 'no'}`);
    console.log(`  revision request: ${result.revisionRequest}`);
    console.log(`  title: ${result.plannedTask.title}`);
    if (output) console.log(`  output: ${output.file}`);
    if (outputDir) {
      console.log(`  output dir: ${outputDir.dir}`);
      for (const item of outputDir.files) console.log(`    - ${item.file}`);
    }
    if (result.revisionPolicyGuard?.reasons?.length) {
      console.log(`  revision guard: ${result.revisionPolicyGuard.reasons.join('; ')}`);
    }
    if (result.revisionStrategyDiff?.summary) {
      const s = result.revisionStrategyDiff.summary;
      console.log(`  strategy diff: carried ${s.carried_forward_targets}/${s.total_targets}, changed ${s.targets_with_changed_strategy}/${s.total_targets}, needs detail ${s.targets_needing_strategy_detail}`);
      if (result.revisionStrategyDiff.recommendations?.length) {
        console.log(`  strategy recommendation: ${result.revisionStrategyDiff.recommendations[0]}`);
      }
    }
    console.log('  planned task body:');
    console.log(indent(result.plannedTask.body));
  }
  return result.canEnqueue ? 0 : 2;
}

export async function queueRevisionApplyPlanCommand(args) {
  if (args.plan && args.fromReview) throw new Error('queue-revision-apply-plan accepts either --plan or --from-review, not both.');
  if (!args.plan && !args.fromReview) throw new Error('queue-revision-apply-plan requires --plan or --from-review.');
  const config = await loadQueueConfig(args.root, args.config);
  if (args.fromReview) {
    const result = await queueRevisionApplyFromReview(args.root, args.fromReview, {
      queue: args.queue ?? config.queue,
      action: args.action,
      revisionPolicy: config.revisionPolicy
    });
    const output = await writeRevisionApplyReportOutput(args.root, result, args.output, {
      force: args.force
    });
    if (output) result.output = output;
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`applied revision plans from review: ${result.review}`);
      console.log(`  queue: ${result.queue}`);
      if (output) console.log(`  output: ${output.file}`);
      console.log(`  actions: ${result.actions.join(', ')}`);
      console.log(`  applied: ${result.appliedCount}`);
      console.log(`  skipped: ${result.skippedCount}`);
      for (const item of result.applied) {
        console.log(`  - applied ${item.plan}: ${item.nextTaskId} -> ${item.file}`);
      }
      for (const item of result.skipped) {
        console.log(`  - skipped ${item.plan ?? 'unknown'}: ${item.reason}`);
      }
    }
    return 0;
  }
  const result = await queueRevisionApplyPlan(args.root, args.plan, {
    queue: args.queue ?? config.queue,
    force: args.force,
    revisionPolicy: config.revisionPolicy
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`queued revision from plan ${result.nextTask.id}: ${result.file}`);
    console.log(`  plan: ${result.revisionPlan}`);
    console.log(`  source task: ${result.sourceTaskId}`);
    console.log(`  revision request: ${result.revisionRequest}`);
    if (result.revisionStrategyDiff?.summary) {
      const s = result.revisionStrategyDiff.summary;
      console.log(`  strategy diff: carried ${s.carried_forward_targets}/${s.total_targets}, changed ${s.targets_with_changed_strategy}/${s.total_targets}, needs detail ${s.targets_needing_strategy_detail}`);
    }
    if (result.revisionPolicyGuard?.reasons?.length) {
      console.log(`  revision guard: ${result.revisionPolicyGuard.reasons.join('; ')}`);
    }
  }
  return 0;
}

export async function queueRevisionApplyFromReview(root, reviewPath, options = {}) {
  const reviewFile = path.resolve(root, safeRelativePath(reviewPath, 'revision review'));
  const review = JSON.parse(await readFile(reviewFile, 'utf8'));
  if (!review || typeof review !== 'object') throw new Error('Revision review must be a JSON object.');
  if (typeof review.queue !== 'string' || !review.queue.trim()) throw new Error('Revision review is missing queue.');
  if (!Array.isArray(review.plans)) throw new Error('Revision review is missing plans array.');

  const allowedApplyActions = new Set(['apply_ready', 'apply_or_refresh_stale']);
  const actions = parseCsvSet(options.action, [...allowedApplyActions]);
  const unsupported = [...actions].filter((action) => !allowedApplyActions.has(action));
  if (unsupported.length > 0) {
    throw new Error(`--from-review only supports apply actions: ${[...allowedApplyActions].join(', ')}. Unsupported: ${unsupported.join(', ')}`);
  }

  const queue = options.queue ?? review.queue;
  if (queue !== review.queue) {
    throw new Error(`Revision review queue ${review.queue} does not match requested queue ${queue}.`);
  }

  const fresh = await queueRevisionReview(root, queue, {
    dir: review.plansDir
  });
  const freshByFile = new Map(fresh.plans.map((plan) => [plan.file, plan]));
  const applied = [];
  const skipped = [];

  for (const originalPlan of review.plans) {
    const freshPlan = freshByFile.get(originalPlan.file);
    const plan = freshPlan ?? originalPlan;
    if (!actions.has(originalPlan.recommendedAction)) {
      skipped.push({
        plan: originalPlan.file,
        action: originalPlan.recommendedAction ?? null,
        reason: 'action not selected'
      });
      continue;
    }
    if (!freshPlan) {
      skipped.push({
        plan: originalPlan.file,
        action: originalPlan.recommendedAction ?? null,
        reason: 'plan no longer exists in current review'
      });
      continue;
    }
    if (!plan.readable) {
      skipped.push({ plan: plan.file, action: plan.recommendedAction, reason: 'plan is unreadable' });
      continue;
    }
    if (plan.applied) {
      skipped.push({ plan: plan.file, action: plan.recommendedAction, reason: 'plan is already applied' });
      continue;
    }
    if (!plan.queueMatches) {
      skipped.push({ plan: plan.file, action: plan.recommendedAction, reason: 'plan queue mismatch' });
      continue;
    }
    if (!plan.canEnqueue || !plan.guardAllowed) {
      skipped.push({ plan: plan.file, action: plan.recommendedAction, reason: plan.staleReason ?? 'plan is blocked by revision guard' });
      continue;
    }
    let result;
    try {
      result = await queueRevisionApplyPlan(root, plan.file, { queue, revisionPolicy: options.revisionPolicy });
    } catch (error) {
      if (!['STALE_REVISION_PLAN', 'REVISION_PLAN_BLOCKED'].includes(error.code)) throw error;
      skipped.push({ plan: plan.file, action: plan.recommendedAction, reason: error.message });
      continue;
    }
    applied.push({
      plan: plan.file,
      action: plan.recommendedAction,
      sourceTaskId: result.sourceTaskId,
      nextTaskId: result.nextTask.id,
      file: result.file
    });
  }

  return {
    mode: 'from_review',
    generatedAt: new Date().toISOString(),
    review: path.relative(root, reviewFile),
    queue,
    actions: [...actions],
    reviewedPlans: review.plans.length,
    appliedCount: applied.length,
    skippedCount: skipped.length,
    applied,
    skipped
  };
}

export async function queueRevisionReviewCommand(args) {
  const config = await loadQueueConfig(args.root, args.config);
  const options = mergeQueueOptions(config, args);
  const result = await queueRevisionReview(args.root, options.queue, {
    dir: args.plansDir,
    limit: args.limit,
    needsAction: args.needsAction,
    staleAfterMs: parseDurationMs(args.staleAfter, 'stale-after'),
    appliedReport: args.appliedReport
  });
  const output = await writeRevisionReviewOutput(args.root, result, args.output, {
    force: args.force
  });
  if (output) result.output = output;
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.queue}: revision plan review`);
    console.log(`  plans dir: ${result.plansDir}`);
    if (output) console.log(`  output: ${output.file}`);
    if (result.appliedReport) {
      console.log(`  applied report: ${result.appliedReport.file} (applied ${result.appliedReport.appliedCount}, skipped ${result.appliedReport.skippedCount})`);
    }
    const filter = result.filters.needsAction ? `, matched ${result.matchedPlans} needs-action` : '';
    const stale = result.filters.staleAfterMs !== null ? `, stale ${result.stalePlans} after ${formatDurationApprox(result.filters.staleAfterMs)}` : '';
    const report = result.appliedReport ? `, report-matched ${result.applyReportMatchedPlans}` : '';
    console.log(`  plans: shown ${result.shownPlans}/${result.totalPlanFiles}${filter}, applied ${result.appliedPlans}, unapplied ${result.unappliedPlans}, blocked ${result.blockedPlans}, needs-action ${result.needsActionPlans}, unreadable ${result.unreadablePlans}${stale}${report}`);
    for (const plan of result.plans) {
      if (!plan.readable) {
        console.log(`  - ${plan.file}: action=${plan.recommendedAction} stale=${plan.stale ? 'yes' : 'no'} unreadable (${plan.error})`);
        continue;
      }
      const s = plan.strategyDiffSummary;
      const strategy = s
        ? `changed ${s.targets_with_changed_strategy}/${s.total_targets}, needs detail ${s.targets_needing_strategy_detail}`
        : 'strategy diff none';
      const guard = plan.guardReasons.length ? plan.guardReasons.join('; ') : 'ok';
      const queueNote = plan.queueMatches ? '' : ` queue=${plan.queue ?? 'unknown'}`;
      const age = plan.planAgeMs === null ? 'n/a' : formatDurationApprox(plan.planAgeMs);
      console.log(`  - ${plan.file}: action=${plan.recommendedAction} needs-action=${plan.needsAction ? 'yes' : 'no'} stale=${plan.stale ? 'yes' : 'no'} age=${age} can=${plan.canEnqueue ? 'yes' : 'no'} applied=${plan.applied ? 'yes' : 'no'} round=${plan.revisionRound ?? 'n/a'} ${strategy}${queueNote}`);
      console.log(`    reason: ${plan.actionReason}`);
      console.log(`    guard: ${guard}`);
      if (plan.appliedTasks.length > 0) {
        console.log(`    applied tasks: ${plan.appliedTasks.map((task) => `${task.taskId}(${task.subdir})`).join(', ')}`);
      }
      if ((plan.applyReportEntries ?? []).length > 0) {
        console.log(`    apply report: ${plan.applyReportEntries.map((entry) => {
          if (entry.status === 'applied') return `${entry.status}:${entry.nextTaskId ?? 'unknown'}`;
          return `${entry.status}:${entry.reason ?? 'unknown'}`;
        }).join(', ')}`);
      }
    }
  }
  return 0;
}

export async function queueLineageCommand(args) {
  if (!args.taskId) throw new Error('queue-lineage requires --task-id.');
  const config = await loadQueueConfig(args.root, args.config);
  const options = mergeQueueOptions(config, args);
  const result = await queueLineage(args.root, options.queue, args.taskId);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.queue}: lineage ${result.rootTaskId} (${result.totalKnownAttempts} attempt${result.totalKnownAttempts === 1 ? '' : 's'})`);
    console.log(`  requested: ${result.requestedTaskId}`);
    console.log(`  path: ${result.currentPath.join(' -> ')}`);
    for (const attempt of result.attempts) {
      const judgement = attempt.run?.finalJudgement?.outcome ?? 'no-judgement';
      const checkpoint = attempt.revisionNextCheckpoint ? ` next=${attempt.revisionNextCheckpoint}` : '';
      console.log(`  - r${attempt.revisionRound} ${attempt.taskId} [${attempt.location}/${attempt.status ?? 'unknown'}] ${judgement}${checkpoint}`);
      if (attempt.run?.revisionRequest?.path) {
        console.log(`    revision_request: ${attempt.run.revisionRequest.path}`);
      }
      if (attempt.run?.path) {
        console.log(`    run: ${attempt.run.path}`);
      }
    }
  }
  return 0;
}

export async function queueLineageBundleCommand(args) {
  if (!args.taskId) throw new Error('queue-lineage-bundle requires --task-id.');
  const config = await loadQueueConfig(args.root, args.config);
  const options = mergeQueueOptions(config, args);
  const result = await queueLineageBundle(args.root, options.queue, args.taskId, {
    output: args.output,
    force: args.force
  });
  if (args.json) {
    const { markdown: _markdown, ...json } = result;
    console.log(JSON.stringify(json, null, 2));
  } else {
    console.log(`${result.queue}: lineage review bundle`);
    console.log(`  root task: ${result.rootTaskId}`);
    console.log(`  requested: ${result.requestedTaskId}`);
    console.log(`  attempts: ${result.totalKnownAttempts}`);
    console.log(`  verdict: ${result.verdict}`);
    console.log(`  bundle: ${result.bundleFile}`);
    console.log(`  json: ${result.jsonFile}`);
  }
  return 0;
}
