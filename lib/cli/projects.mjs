// Projects, their items and change requests.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  projectChangeCancel, projectChangeConfirm, projectChangeRequest, projectChangeRevise, projectChangeShow,
  projectIntake, projectItemDecide, projectItemReview, projectItemSubmit, projectPlan, projectReconcile,
  projectRelaySetup, projectStatus, readQueuePause, safeRelativePath
} from '../core.mjs';

export async function projectIntakeCommand(args) {
  if (!args.name) throw new Error('project-intake requires --name.');
  if (!args.brief) throw new Error('project-intake requires --brief.');
  const result = await projectIntake(args.root, args);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`project intake: ${result.project}`);
    console.log(`  type: ${result.type}`);
    console.log(`  status: ${result.status}`);
    console.log(`  queue: ${result.queue.queue} (${result.queue.kind})`);
    console.log(`  backlog: ${result.backlogCount}`);
    console.log(`  intake: ${result.intakeFile}`);
    console.log(`  plan: ${result.planFile}`);
  }
  return 0;
}

export async function projectPlanCommand(args) {
  if (!args.name && !args.project) throw new Error('project-plan requires --project or --name.');
  const result = await projectPlan(args.root, args);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`project plan: ${result.project}`);
    console.log(`  type: ${result.type}`);
    console.log(`  config: ${result.projectConfig}`);
    for (const config of result.queueConfigs) console.log(`  queue config: ${config}`);
    console.log(`  backlog: ${result.backlogFile} (${result.backlogCount} tasks)${result.backlogKept ? ' (kept: it holds the project\'s progress)' : ''}`);
    if (result.relay) {
      console.log(`  acceptance ledger: ${result.acceptanceLedger}${result.ledgerKept ? ' (kept)' : ''}`);
      if (result.relayWarning) console.log(`  relay: on, but ${result.relayWarning}`);
      else console.log(`  relay: on. To start, send in the conversation that should hear about it: ${result.startMessage}`);
    }
    console.log(`  plan: ${result.planFile}`);
  }
  return 0;
}

export async function projectRelaySetupCommand(args) {
  if (!args.project && !args.name) throw new Error('project-relay-setup requires --project.');
  const result = await projectRelaySetup(args.root, args);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }
  console.log(`project relay setup: ${result.project} (queue ${result.queue ?? '?'})${result.applied ? ' - applied' : result.apply ? ' - NOT applied' : ' - dry run'}`);
  if (result.mode === 'draft_backlog') {
    for (const change of result.changes) console.log(`  change: ${change}`);
    for (const problem of result.problems) console.log(`  problem: ${problem.detail}`);
    console.log(`  rules: ${result.rules}`);
    console.log(`  task: ${result.task.title}${result.taskId ? ` (${result.taskId})` : ''}`);
    for (const line of result.task.body.split('\n')) console.log(`    ${line}`);
    if (result.draftFile) console.log(`  draft: ${result.draftFile}`);
    for (const step of result.nextSteps) console.log(`  next: ${step}`);
    return result.ok ? 0 : 1;
  }
  for (const change of result.changes) console.log(`  change: ${change}`);
  if (!result.changes.length) console.log('  change: none (already set up)');
  if (result.backup) console.log(`  backup: ${result.backup}`);
  for (const problem of result.problems) console.log(`  problem: ${problem.detail}`);
  if (result.backlog) {
    console.log(`  backlog: ${result.backlog} (${result.items.length} items; startable now: ${result.startable.length ? result.startable.join(', ') : 'none'})`);
    for (const [reason, ids] of Object.entries(result.waiting)) console.log(`    waiting (${reason}): ${ids.join(', ')}`);
  }
  for (const task of result.unboundTasks) console.log(`  task bound to no item: ${task.taskId} (${task.subdir})`);
  if (result.draftTask) console.log(`  draft task: ${result.draftTask.taskId} (${result.draftTask.subdir})${result.draftTask.written ? `, draft ${result.draftTask.file}` : ''}`);
  for (const step of result.nextSteps) console.log(`  next: ${step}`);
  return result.ok ? 0 : 1;
}

export async function projectChangeCommand(args) {
  if (!args.project && !args.name) throw new Error('project-change requires --project.');
  const project = args.project ?? args.name;
  let result;
  if (args.request) result = await projectChangeRequest(args.root, { project, request: args.request, queue: args.queue });
  else if (!args.id) result = await projectChangeShow(args.root, { project });
  else if (args.confirm) {
    // Applying a change is the owner's decision: at an interactive terminal,
    // or from the requesting conversation (LOOP CR <project>:<id> confirm).
    if (!process.stdin.isTTY) throw new Error(`project-change --confirm needs an interactive terminal (the owner); from chat, reply LOOP CR ${project}:${args.id} confirm.`);
    result = await projectChangeConfirm(args.root, { project, id: args.id });
  } else if (args.cancel) result = await projectChangeCancel(args.root, { project, id: args.id });
  else if (args.revise) result = await projectChangeRevise(args.root, { project, id: args.id, feedback: args.revise, queue: args.queue });
  else result = await projectChangeShow(args.root, { project, id: args.id });
  if (args.json) { console.log(JSON.stringify(result, null, 2)); return 0; }
  if (result.changes) {
    console.log(`changes of ${result.project}: ${result.changes.length ? '' : 'none'}`);
    for (const change of result.changes) console.log(`  ${change.id} ${change.phase}: ${change.request.replace(/\s+/g, ' ').slice(0, 100)}`);
    return 0;
  }
  console.log(`change ${result.project}:${result.id}: ${result.phase ?? result.status}`);
  if (result.request) console.log(`  request: ${result.request.replace(/\s+/g, ' ')}`);
  for (const line of result.summary ?? []) console.log(`  ${line}`);
  if (result.prdDiff) console.log(`  PRD ${result.prdDiff.file}: +${result.prdDiff.added}/-${result.prdDiff.removed} lines${result.prdDiff.headings.length ? `; new or changed headings: ${result.prdDiff.headings.join(' | ')}` : ''}`);
  for (const problem of result.problems ?? []) console.log(`  problem: ${problem}`);
  if (result.failure) console.log(`  failure: ${result.failure}`);
  if (result.waiting) console.log(`  ${result.waiting}`);
  if (result.draftTaskId) console.log(`  drafting task: ${result.draftTaskId}`);
  const resumedTasks = result.resumedTasks ?? [];
  if (resumedTasks.length) console.log(`  stopped tasks running again: ${resumedTasks.join(', ')}`);
  for (const entry of result.notResumed ?? []) console.log(`  not restarted: ${entry.taskId} (item ${entry.itemId}: ${entry.reason.replace(/_/g, ' ')}${entry.change ? ` ${entry.change}` : ''})`);
  if (result.withdrawnFrom?.length) console.log(`  told the change is withdrawn: ${result.withdrawnFrom.join(', ')}`);
  for (const entry of result.finishedWithChange ?? []) console.log(`  not told (${entry.state}): ${entry.taskId} (item ${entry.itemId}); check its work against the item as it stands`);
  if (result.filesNotRestored?.length) console.log(`  not restored (a backup is missing or a file changed since): ${result.filesNotRestored.join(', ')}`);
  if (result.note) console.log(`  note: ${result.note}`);
  if (result.phase === 'proposed') console.log(`  answer: ${result.answer.confirm} | ${result.answer.revise} | ${result.answer.cancel} (or project-change --id ${result.id} --confirm at a terminal)`);
  return 0;
}

export async function projectItemCommand(args, action) {
  // A review names its submission by the request file it was given (no item
  // text on the command line).
  if (args.request) {
    const request = JSON.parse(await readFile(path.join(args.root, safeRelativePath(args.request, 'review request')), 'utf8'));
    args.project = args.project ?? request.project;
    args.item = args.item ?? String(request.item?.id ?? '');
  }
  if (!args.project || !args.item) throw new Error(`project-item-${action} requires --project and --item${action === 'review' ? ' (or --request)' : ''}.`);
  // Owner decisions at the CLI come from a person at a terminal; scripts and
  // workers decide nothing (the owner can also reply LOOP ITEM in chat).
  if (action === 'decide' && !process.stdin.isTTY) throw new Error('project-item-decide needs an interactive terminal (the owner); from chat, reply LOOP ITEM <project>:<item> accept|reject <reason>.');
  const result = action === 'submit' ? await projectItemSubmit(args.root, args)
    : action === 'review' ? await projectItemReview(args.root, args)
      : await projectItemDecide(args.root, args);
  if (args.json) { console.log(JSON.stringify(result, null, 2)); return 0; }
  if (action === 'submit') {
    console.log(`${result.project} ${result.item}: submission ${result.submission.sequence} is pending review (${result.submission.purpose ? 'execution scope only; no item acceptance' : result.tier === 'auto' ? 'local item: the reviewer decides' : 'the owner decides after the review'}); review task ${result.reviewTaskId}.`);
    const pause = await readQueuePause(args.root, result.submission.reviewTask.queue).catch(() => null);
    if (pause) console.log(`note: queue ${result.submission.reviewTask.queue} is paused; the review runs after queue-resume.`);
  }
  else console.log(`${result.project} ${result.item}: ${result.state}${result.applied ? `; applied to the project files${result.applied.manualUpdates.length ? ` (update by hand: ${result.applied.manualUpdates.join(', ')})` : ''}` : ''}.`);
  return 0;
}

export async function projectReconcileCommand(args) {
  if (!args.project) throw new Error('project-reconcile requires --project.');
  if (args.noChange && !process.stdin.isTTY) throw new Error('project-reconcile --no-change needs an interactive terminal (the owner confirms an amendment needs no project change).');
  const result = await projectReconcile(args.root, { project: args.project, note: args.note, noChange: args.noChange, by: args.sourceAccount ?? null });
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else if (!result.reconciled) console.log(`${result.project}: ${result.message}`);
  else console.log(`${result.project}: reconciled ${result.reconciled} amendment(s)${result.receipt.noChange ? ' (no project change needed)' : `; changed: ${result.receipt.changedFiles.join(', ')}`}. Receipt in ${result.file}.`);
  return 0;
}

export async function projectStatusCommand(args) {
  if (!args.name && !args.project) throw new Error('project-status requires --project or --name.');
  const result = await projectStatus(args.root, args);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`project: ${result.project}`);
    console.log(`  type: ${result.type}`);
    console.log(`  config: ${result.projectConfig}`);
    console.log(`  goal: ${result.goal}`);
    console.log(`  queues: ${result.queues.length}`);
    console.log(`  totals: queued=${result.totals.queued}, active=${result.totals.active}, done=${result.totals.done}, failed=${result.totals.failed}, runs=${result.totals.runs}`);
    if (result.backlog) console.log(`  backlog: ${result.backlog.file} (${result.backlog.count} tasks)`);
    if (result.consistency?.reconciliation?.required) {
      console.log(`  reconciliation: required (${result.consistency.reconciliation.pending.length} amendment(s) not yet reflected in the project files)`);
      for (const entry of result.consistency.reconciliation.pending) console.log(`    - ${entry.taskId} #${entry.sequence}${entry.items?.length ? ` [${entry.items.join(', ')}]` : ''}: ${entry.instruction}`);
    }
    for (const conflict of result.consistency?.conflicts ?? []) console.log(`  conflict: ${conflict.id} is ${conflict.backlogStatus} in the backlog but unmet in ${conflict.completionRecord}`);
    for (const entry of result.itemReviews ?? []) console.log(`  item ${entry.item}: ${entry.state} (${entry.tier === 'auto' ? 'local item' : 'owner decides'}, submission ${entry.submission}${entry.state === 'pending_review' ? `, review task ${entry.reviewTaskId}` : ''}${entry.recommendation ? `, reviewer: ${entry.recommendation.verdict}` : ''})`);
    if (result.needsAttention.length) console.log(`  needs attention: ${result.needsAttention.join(', ')}`);
    for (const action of result.nextActions) console.log(`  next: ${action}`);
  }
  return 0;
}
