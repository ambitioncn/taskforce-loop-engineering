// Code worktrees, patches and code tasks.
import {
  codePatchApply, codePatchApplyPlan, codePatchVerify, codeReviewBundle, codeTaskAutoflow,
  codeTaskAutoflowBatch, codeTaskCloseout, codeTaskDashboard, codeTaskFinish, codeTaskRun, codeTaskStatus,
  codeWorktreeCleanup, codeWorktreeCleanupPlan, codeWorktreeDiff, codeWorktreeExport, codeWorktreeInspect,
  codeWorktreeList, loadQueueConfig, mergeQueueOptions
} from '../core.mjs';
import { indent, printProgressEvent } from './output.mjs';
import { queueConfigPath } from './args.mjs';

export async function codeWorktreeListCommand(args) {
  const config = await loadQueueConfig(args.root, await queueConfigPath(args));
  const options = mergeQueueOptions(config, args);
  const result = await codeWorktreeList(args.root, options.queue, { limit: args.limit });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.worktrees.length === 0) {
    console.log(`${result.queue}: no code worktree artifacts found`);
  } else {
    for (const item of result.worktrees) {
      console.log(`${item.status} ${item.taskId}`);
      console.log(`  branch: ${item.worktree?.branch ?? 'none'}`);
      console.log(`  path: ${item.worktree?.path ?? 'none'}`);
      console.log(`  dirty: ${item.worktree?.dirty ? 'yes' : 'no'}`);
      console.log(`  verify: ${item.verifyOk ? 'ok' : 'fail'}`);
      console.log(`  run: ${item.file}`);
    }
  }
  return 0;
}

export async function codeWorktreeInspectCommand(args) {
  const config = await loadQueueConfig(args.root, await queueConfigPath(args));
  const options = mergeQueueOptions(config, args);
  const result = await codeWorktreeInspect(args.root, options.queue, {
    taskId: args.taskId,
    runId: args.runId,
    limit: args.limit
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.status} ${result.taskId}`);
    console.log(`  title: ${result.title ?? ''}`);
    console.log(`  branch: ${result.worktree?.branch ?? 'none'}`);
    console.log(`  path: ${result.worktree?.path ?? 'none'}`);
    console.log(`  head: ${result.worktree?.head ?? 'none'}`);
    console.log(`  dirty: ${result.worktree?.dirty ? 'yes' : 'no'}`);
    console.log(`  verify: ${result.verifyOk ? 'ok' : 'fail'}`);
    if (result.worktree?.statusShort) console.log(`  status:\n${indent(result.worktree.statusShort)}`);
    if (result.worktree?.diffStat) console.log(`  diff stat:\n${indent(result.worktree.diffStat)}`);
    if (result.worktree?.diffNameStatus) console.log(`  diff names:\n${indent(result.worktree.diffNameStatus)}`);
    if (result.worktree?.untracked) console.log(`  untracked:\n${indent(result.worktree.untracked)}`);
    console.log(`  run: ${result.file}`);
  }
  return 0;
}

export async function codeWorktreeDiffCommand(args) {
  const config = await loadQueueConfig(args.root, await queueConfigPath(args));
  const options = mergeQueueOptions(config, args);
  const result = await codeWorktreeDiff(args.root, options.queue, {
    taskId: args.taskId,
    runId: args.runId,
    limit: args.limit
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.status} ${result.taskId}`);
    console.log(`  branch: ${result.worktree?.branch ?? 'none'}`);
    console.log(`  path: ${result.worktree?.path ?? 'none'}`);
    console.log(`  run: ${result.file}`);
    if (result.diffStat) console.log(`\nDiff stat:\n${result.diffStat}`);
    if (result.diffNameStatus) console.log(`\nDiff names:\n${result.diffNameStatus}`);
    if (result.untracked) console.log(`\nUntracked files:\n${result.untracked}`);
    if (result.patch) console.log(`\nPatch:\n${result.patch}`);
    else console.log('\nPatch: (empty)');
  }
  return 0;
}

export async function codeWorktreeExportCommand(args) {
  const config = await loadQueueConfig(args.root, await queueConfigPath(args));
  const options = mergeQueueOptions(config, args);
  const result = await codeWorktreeExport(args.root, options.queue, {
    taskId: args.taskId,
    runId: args.runId,
    limit: args.limit,
    output: args.output,
    force: args.force
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.status} ${result.taskId}`);
    console.log(`  patch: ${result.patchFile}`);
    console.log(`  manifest: ${result.manifestFile}`);
    console.log(`  bytes: ${result.patchBytes}`);
    if (result.untracked) console.log(`  untracked:\n${indent(result.untracked)}`);
  }
  return 0;
}

export async function codePatchVerifyCommand(args) {
  const result = await codePatchVerify(args.root, {
    patch: args.patch,
    timeoutMs: args.timeoutMs
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.status}: ${result.patchFile}`);
    console.log(`  ok: ${result.ok ? 'yes' : 'no'}`);
    console.log(`  files: ${result.diffFiles.length}`);
    if (result.applyCheck) {
      console.log(`  git apply --check: exit ${result.applyCheck.exitCode}`);
      if (result.applyCheck.stderr) console.log(`  stderr:\n${indent(result.applyCheck.stderr)}`);
      if (result.applyCheck.stdout) console.log(`  stdout:\n${indent(result.applyCheck.stdout)}`);
    }
  }
  return result.ok ? 0 : 1;
}

export async function codePatchApplyPlanCommand(args) {
  const result = await codePatchApplyPlan(args.root, {
    patch: args.patch,
    timeoutMs: args.timeoutMs,
    allowDirty: args.allowDirty
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.status}: ${result.patchFile}`);
    console.log(`  can apply: ${result.canApply ? 'yes' : 'no'}`);
    console.log(`  files: ${result.diffFiles.length}`);
    if (result.affectedPaths.length > 0) console.log(`  affected:\n${indent(result.affectedPaths.join('\n'))}`);
    if (result.dirtyAffected) console.log(`  dirty affected files:\n${indent(result.affectedStatus.stdout)}`);
    if (result.applyCheck) {
      console.log(`  git apply --check: exit ${result.applyCheck.exitCode}`);
      if (result.applyCheck.stderr) console.log(`  stderr:\n${indent(result.applyCheck.stderr)}`);
      if (result.applyCheck.stdout) console.log(`  stdout:\n${indent(result.applyCheck.stdout)}`);
    }
  }
  return result.ok ? 0 : 1;
}

export async function codePatchApplyCommand(args) {
  const result = await codePatchApply(args.root, {
    patch: args.patch,
    timeoutMs: args.timeoutMs,
    allowDirty: args.allowDirty,
    confirmApply: args.confirmApply
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.status}: ${result.patchFile}`);
    console.log(`  applied: ${result.applied ? 'yes' : 'no'}`);
    console.log(`  files: ${result.diffFiles.length}`);
    if (result.affectedPaths?.length > 0) console.log(`  affected:\n${indent(result.affectedPaths.join('\n'))}`);
    if (result.apply) {
      console.log(`  git apply: exit ${result.apply.exitCode}`);
      if (result.apply.stderr) console.log(`  stderr:\n${indent(result.apply.stderr)}`);
      if (result.apply.stdout) console.log(`  stdout:\n${indent(result.apply.stdout)}`);
    }
    if (result.applyCheck) console.log(`  prior git apply --check: exit ${result.applyCheck.exitCode}`);
  }
  return result.ok ? 0 : 1;
}

export async function codeReviewBundleCommand(args) {
  const config = await loadQueueConfig(args.root, await queueConfigPath(args));
  const options = mergeQueueOptions(config, args);
  const result = await codeReviewBundle(args.root, options.queue, {
    taskId: args.taskId,
    runId: args.runId,
    limit: args.limit,
    output: args.output,
    force: args.force,
    timeoutMs: args.timeoutMs,
    allowDirty: args.allowDirty
  });
  if (args.json) {
    const { markdown: _markdown, ...json } = result;
    console.log(JSON.stringify(json, null, 2));
  } else {
    console.log(`${result.status} ${result.taskId}`);
    console.log(`  review: ${result.reviewFile}`);
    console.log(`  json: ${result.jsonFile}`);
    console.log(`  patch: ${result.patchExport.patchFile} (${result.patchExport.exists ? 'exists' : 'missing'})`);
    if (result.patchVerify) console.log(`  patch verify: ${result.patchVerify.status}`);
    if (result.applyPlan) console.log(`  apply plan: ${result.applyPlan.status} canApply=${result.applyPlan.canApply ? 'yes' : 'no'}`);
    if (result.errors.length > 0) {
      console.log(`  errors: ${result.errors.length}`);
      for (const error of result.errors) console.log(`    ${error.step}: ${error.message}`);
    }
  }
  return 0;
}

export async function codeTaskCloseoutCommand(args) {
  const config = await loadQueueConfig(args.root, await queueConfigPath(args));
  const options = mergeQueueOptions(config, args);
  const result = await codeTaskCloseout(args.root, options.queue, {
    config: options,
    taskId: args.taskId,
    runId: args.runId,
    limit: args.limit,
    output: args.output,
    force: args.force,
    timeoutMs: args.timeoutMs,
    allowDirty: args.allowDirty
  });
  if (args.json) {
    const { markdown: _markdown, ...json } = result;
    console.log(JSON.stringify(json, null, 2));
  } else {
    console.log(`${result.closeoutStatus} ${result.taskId ?? result.runId}`);
    console.log(`  closeout: ${result.closeoutFile}`);
    console.log(`  json: ${result.jsonFile}`);
    console.log(`  review: ${result.review.exists ? 'exists' : 'missing'} ${result.review.reviewFile}`);
    console.log(`  patch: ${result.patchExport.exists ? 'exists' : 'missing'} ${result.patchExport.patchFile}`);
    console.log(`  worktree: ${result.worktreeState.exists ? 'exists' : 'missing'} ${result.worktreeState.path ?? 'none'}`);
    console.log(`  cleanup: ${result.cleanup.recommendation ?? 'unknown'}`);
    if (result.actions.length > 0) {
      console.log('  next actions:');
      for (const action of result.actions) console.log(`    - ${action}`);
    }
    if (result.errors.length > 0) {
      console.log(`  errors: ${result.errors.length}`);
      for (const error of result.errors) console.log(`    ${error.step}: ${error.message}`);
    }
  }
  return 0;
}

export async function codeTaskAutoflowCommand(args) {
  const config = await loadQueueConfig(args.root, await queueConfigPath(args));
  const options = mergeQueueOptions(config, args);
  const flowOptions = {
    config: options,
    taskId: args.taskId,
    runId: args.runId,
    limit: args.limit,
    until: args.until,
    patch: args.patchOutput,
    review: args.reviewOutput,
    closeout: args.closeoutOutput,
    force: args.force,
    timeoutMs: args.timeoutMs,
    allowDirty: args.allowDirty
  };
  const result = args.allActionable
    ? await codeTaskAutoflowBatch(args.root, options.queue, flowOptions)
    : await codeTaskAutoflow(args.root, options.queue, flowOptions);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (args.allActionable) {
    console.log(`${result.queue}: autoflow ${result.status}`);
    console.log(`  until: ${result.until}`);
    console.log(`  inspected tasks: ${result.inspectedTasks}`);
    console.log(`  actionable tasks: ${result.candidateTasks}`);
    console.log(`  safety: no apply, no cleanup, no queue state changes`);
    console.log(`  counts: ${Object.entries(result.counts).map(([key, value]) => `${key}=${value}`).join(', ') || 'none'}`);
    for (const item of result.results) {
      console.log(`${item.status} ${item.taskId ?? item.runId}`);
      for (const step of item.steps ?? []) {
        const detail = step.artifact ? ` ${step.artifact}` : '';
        console.log(`  ${step.name}: ${step.status}${detail}`);
      }
      if (item.errors?.length > 0) {
        for (const error of item.errors) console.log(`  error ${error.step}: ${error.message}`);
      }
    }
  } else {
    console.log(`${result.queue}: autoflow ${result.status}`);
    console.log(`  task: ${result.taskId ?? result.runId}`);
    console.log(`  until: ${result.until}`);
    console.log(`  patch: ${result.artifacts.patchFile}`);
    console.log(`  review: ${result.artifacts.reviewFile}`);
    if (result.until === 'closeout') console.log(`  closeout: ${result.artifacts.closeoutFile}`);
    console.log('  safety: no apply, no cleanup, no queue state changes');
    for (const step of result.steps) {
      const detail = step.artifact ? ` ${step.artifact}` : '';
      console.log(`  ${step.name}: ${step.status}${detail}`);
    }
    if (result.errors.length > 0) {
      console.log(`  errors: ${result.errors.length}`);
      for (const error of result.errors) console.log(`    ${error.step}: ${error.message}`);
    }
  }
  return result.ok ? 0 : 1;
}

export async function codeTaskFinishCommand(args) {
  const config = await loadQueueConfig(args.root, await queueConfigPath(args));
  const options = mergeQueueOptions(config, args);
  const result = await codeTaskFinish(args.root, options.queue, {
    config: options,
    taskId: args.taskId,
    runId: args.runId,
    limit: args.limit,
    output: args.output,
    force: args.force,
    timeoutMs: args.timeoutMs,
    allowDirty: args.allowDirty,
    allowUnaccepted: args.allowUnaccepted,
    confirmApply: args.confirmApply,
    confirmCleanup: args.confirmCleanup
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.queue}: finish ${result.status}`);
    console.log(`  task: ${result.taskId ?? result.runId}`);
    console.log(`  finish: ${result.finishFile}`);
    console.log(`  json: ${result.jsonFile}`);
    console.log(`  patch applied: ${result.patchApply?.applied ? 'yes' : 'no'}`);
    console.log(`  worktree cleaned: ${result.cleanup?.removed ? 'yes' : 'no'}`);
    if (result.cleanup?.branch) console.log(`  branch retained: ${result.cleanup.branch}`);
    console.log('  safety: no stage, commit, push, merge, branch delete, or queue state changes');
    for (const step of result.steps) {
      const reason = step.reason ? ` (${step.reason})` : '';
      console.log(`  ${step.name}: ${step.status}${reason}`);
    }
    if (result.errors.length > 0) {
      console.log(`  errors: ${result.errors.length}`);
      for (const error of result.errors) console.log(`    ${error.step}: ${error.message}`);
    }
  }
  return result.ok ? 0 : 1;
}

export async function codeTaskRunCommand(args) {
  const configPath = args.config ?? (args.queue ? `configs/loops/queues/${args.queue}.json` : undefined);
  const config = await loadQueueConfig(args.root, configPath);
  const options = mergeQueueOptions(config, args);
  const result = await codeTaskRun(args.root, options.queue, {
    config: options,
    title: args.title,
    task: args.task,
    file: args.file,
    force: args.force,
    timeoutMs: args.timeoutMs,
    allowDirty: args.allowDirty,
    confirmApply: args.confirmApply,
    confirmCleanup: args.confirmCleanup,
    onProgress: args.json ? undefined : printProgressEvent
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.queue}: task run ${result.status}`);
    console.log(`  task: ${result.taskId}`);
    console.log(`  title: ${result.title}`);
    console.log(`  queue run: ${result.queueRun?.status ?? 'not_run'} ${result.queueRun?.runPath ?? ''}`.trimEnd());
    console.log(`  autoflow: ${result.autoflow?.status ?? 'not_run'}`);
    console.log(`  finish: ${result.finish?.status ?? 'not_run'}`);
    console.log(`  final verification: ${result.finalVerification.status}`);
    if (result.finalVerification.commands.length > 0) {
      for (const item of result.finalVerification.commands) {
        console.log(`    ${item.result.exitCode === 0 ? 'ok' : 'fail'} ${item.cmd}`);
      }
    }
    console.log('  safety: applied and cleaned only because confirmation flags were supplied; no stage, commit, push, merge, or branch delete');
    if (result.errors.length > 0) {
      console.log(`  errors: ${result.errors.length}`);
      for (const error of result.errors) console.log(`    ${error.step}: ${error.message}`);
    }
  }
  return result.ok ? 0 : 1;
}

export async function codeTaskStatusCommand(args) {
  const config = await loadQueueConfig(args.root, await queueConfigPath(args));
  const options = mergeQueueOptions(config, args);
  const result = await codeTaskStatus(args.root, options.queue, {
    config: options,
    taskId: args.taskId,
    runId: args.runId,
    limit: args.limit
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.tasks.length === 0) {
    console.log(`${result.queue}: no code task artifacts found`);
  } else {
    console.log(`${result.queue}: code task status`);
    console.log(`  tasks: ${result.tasks.length}`);
    console.log(`  counts: ${Object.entries(result.counts).map(([key, value]) => `${key}=${value}`).join(', ') || 'none'}`);
    for (const task of result.tasks) {
      console.log(`${task.overallStatus} ${task.taskId ?? task.runId}`);
      console.log(`  title: ${task.title ?? ''}`);
      console.log(`  task state: ${task.taskState ?? 'unknown'}`);
      console.log(`  worktree: ${task.worktree.exists ? 'exists' : 'missing'} ${task.worktree.path ?? 'none'}`);
      console.log(`  patch: ${task.patch.exists ? 'exists' : 'missing'} ${task.patch.verifyStatus ?? 'not_run'}`);
      console.log(`  review: ${task.review.exists ? 'exists' : 'missing'}`);
      console.log(`  closeout: ${task.closeout.exists ? task.closeout.status ?? 'exists' : 'missing'}`);
      console.log(`  finish: ${task.finish.exists ? task.finish.status ?? 'exists' : 'missing'}`);
      console.log(`  cleanup: ${task.cleanup.recommendation ?? 'unknown'}`);
      if (task.nextActions.length > 0) {
        console.log('  next actions:');
        for (const action of task.nextActions) console.log(`    - ${action}`);
      }
      console.log(`  run: ${task.sourceRunFile}`);
    }
  }
  return 0;
}

export async function codeTaskDashboardCommand(args) {
  const config = await loadQueueConfig(args.root, await queueConfigPath(args));
  const options = mergeQueueOptions(config, args);
  const result = await codeTaskDashboard(args.root, options.queue, {
    config: options,
    limit: args.limit
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.queue}: code task dashboard`);
    console.log(`  queued: ${result.queueSummary.queued}`);
    console.log(`  active: ${result.queueSummary.active}`);
    console.log(`  done: ${result.queueSummary.done}`);
    console.log(`  failed: ${result.queueSummary.failed}`);
    console.log(`  canceled: ${result.queueSummary.canceled}`);
    console.log(`  runs inspected: ${result.taskSummary.inspectedRuns}`);
    console.log(`  task counts: ${Object.entries(result.taskSummary.counts).map(([key, value]) => `${key}=${value}`).join(', ') || 'none'}`);
    console.log(`  actions: ${Object.entries(result.actionCounts).map(([key, value]) => `${key}=${value}`).join(', ')}`);
    console.log(`  cleanup: candidates=${result.cleanupSummary.cleanupCandidates}, unexported_dirty=${result.cleanupSummary.unexportedDirty}, rejected_patches=${result.cleanupSummary.rejectedPatches}, missing=${result.cleanupSummary.missingWorktrees}, orphans=${result.cleanupSummary.orphanWorktrees}`);
    if (result.priority.length > 0) {
      console.log('  priority:');
      for (const task of result.priority) {
        console.log(`    - ${task.overallStatus} ${task.taskId ?? task.runId} ${task.title ?? ''}`.trimEnd());
      }
    }
    if (result.recommendedCommands.length > 0) {
      console.log('  recommended commands:');
      for (const command of result.recommendedCommands) console.log(`    ${command}`);
    }
    console.log('  safety: read-only; no apply, cleanup, or queue state changes');
  }
  return 0;
}

export async function codeWorktreeCleanupPlanCommand(args) {
  const config = await loadQueueConfig(args.root, await queueConfigPath(args));
  const options = mergeQueueOptions(config, args);
  const result = await codeWorktreeCleanupPlan(args.root, options.queue, {
    config: options,
    limit: args.limit
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.queue}: cleanup plan`);
    console.log(`  inspected: ${result.inspectedRuns}`);
    console.log(`  cleanup candidates: ${result.cleanupCandidates.length}`);
    console.log(`  unexported dirty: ${result.unexportedDirty.length}`);
    console.log(`  rejected patches: ${result.rejectedPatches.length}`);
    console.log(`  missing worktrees: ${result.missingWorktrees.length}`);
    console.log(`  orphan worktrees: ${result.orphanWorktrees.length}`);
    for (const item of result.worktrees) {
      console.log(`${item.recommendation} ${item.taskId ?? item.runId}`);
      console.log(`  worktree: ${item.worktree?.path ?? 'none'}`);
      if (item.exportedPatchFile) console.log(`  patch: ${item.exportedPatchFile} (${item.patchVerify?.status ?? 'unknown'})`);
      for (const command of item.recommendedCommands) console.log(`  command: ${command}`);
    }
    for (const item of result.orphanWorktrees) {
      console.log(`orphan_worktree ${item.path}`);
      console.log(`  command: ${item.command}`);
    }
  }
  return 0;
}

export async function codeWorktreeCleanupCommand(args) {
  const config = await loadQueueConfig(args.root, await queueConfigPath(args));
  const options = mergeQueueOptions(config, args);
  const result = await codeWorktreeCleanup(args.root, options.queue, {
    config: options,
    limit: args.limit,
    confirmCleanup: args.confirmCleanup,
    includeOrphans: args.includeOrphans
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.queue}: cleanup ${result.status}`);
    console.log(`  removed worktrees: ${result.removedWorktrees.length}`);
    console.log(`  removed orphans: ${result.removedOrphans.length}`);
    console.log(`  skipped: ${result.skipped.length}`);
    for (const item of result.removedWorktrees) {
      console.log(`removed ${item.taskId ?? item.runId}`);
      console.log(`  worktree: ${item.worktree}`);
      console.log(`  git worktree remove: exit ${item.remove.exitCode}`);
      if (item.branch) console.log(`  branch retained: ${item.branch}`);
    }
    for (const item of result.removedOrphans) {
      console.log(`removed_orphan ${item.path}`);
      console.log(`  git worktree remove: exit ${item.remove.exitCode}`);
    }
    for (const item of result.skipped) {
      console.log(`skipped ${item.taskId ?? item.runId ?? item.path}`);
      console.log(`  reason: ${item.reason}`);
    }
  }
  return result.ok ? 0 : 1;
}
