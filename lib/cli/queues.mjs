// Adding, routing, running and steering queued tasks.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  classifyLoopMessage, enqueueTask, initCodeQueueConfig, initQueueConfig, loadQueueConfig, mergeQueueOptions,
  notifyTerminalTasks, projectRelayAdvice, queueCancel, queuePause, queuePeek, queueRequeue, queueResume,
  queueSchedulerTick, queueStatus, readQueuePause, refreshTaskAcceptance, routeLoopMessage, runQueueDrain,
  runQueueOnce
} from '../core.mjs';
import { formatDurationApprox, printProgressEvent } from './output.mjs';
import { buildRetryArgs, queueConfigPath, queueConfigPathFromArgs } from './args.mjs';

export async function queueInitCommand(args) {
  if (!args.queue) throw new Error('queue-init requires --queue.');
  const config = await initQueueConfig(args.root, args.queue, { force: args.force });
  console.log(`initialized queue ${args.queue} at ${args.root}`);
  console.log(`config: ${config}`);
  return 0;
}

export async function codeQueueInitCommand(args) {
  if (!args.queue) throw new Error('code-queue-init requires --queue.');
  const config = await initCodeQueueConfig(args.root, args.queue, { force: args.force });
  console.log(`initialized code worktree queue ${args.queue} at ${args.root}`);
  console.log(`config: ${config}`);
  return 0;
}

export async function enqueueCommand(args) {
  if (!args.queue) throw new Error('enqueue requires --queue.');
  const result = await enqueueTask(args.root, args);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`queued: ${result.file}`);
  }
  return 0;
}

export async function routeMessageCommand(args) {
  if (!args.message) throw new Error('route-message requires --message.');
  const result = args.route
    ? await routeLoopMessage(args.root, { ...args, localOperator: args.supersedeActive === true })
    : classifyLoopMessage(args.message);
  // A request queued while the queue is paused waits for queue-resume: say so.
  if (args.route && args.queue && ['enqueued', 'supersede_requested', 'finished_task_amended', 'project_item_started'].includes(result.action)) {
    const pause = await readQueuePause(args.root, args.queue).catch(() => null);
    if (pause) result.queuePaused = { pausedAt: pause.pausedAt ?? null, reason: pause.reason ?? null };
  }
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`intent: ${result.intent}`);
    if (result.risk !== undefined) console.log(`risk: ${result.risk}`);
    if (result.intent !== 'reply') console.log(`enqueue: ${result.enqueue ? 'yes' : 'no'}`);
    if (result.action) console.log(`action: ${result.action}`);
    if (result.file) console.log(`task: ${result.file}`);
    // One line a person (or the chat agent relaying it) can read, in the
    // queue's language.
    let language = args.language;
    if (!language && args.queue) language = await readFile(path.join(args.root, 'configs', 'loops', 'queues', `${args.queue}.json`), 'utf8').then((raw) => JSON.parse(raw).language, () => undefined);
    const zh = language === 'zh';
    const notes = {
      enqueued: zh ? '已入队。' : 'Queued.',
      duplicate_message: zh ? '这条消息已处理，没有重复入队。' : 'This message was already processed; no duplicate task was queued.',
      replacement_pending: zh ? '已有替换任务在处理，未重复替换。' : 'A replacement is already pending. No new replacement was queued.',
      ambiguous_replacement: zh ? '存在多个匹配任务，未停止任何任务。请先确认目标。' : 'Multiple tasks match. No task was stopped; select the intended task first.',
      supersede_requested: zh ? '已入队；已请求停止当前任务。' : 'Queued; the running task was asked to stop.',
      active_task_amended: zh ? '已补充到任务，执行时会读取这条补充要求。' : 'Added to the task as an amendment; its worker reads it.',
      item_decided: zh ? '已记录对条目的决定。' : 'Item decision recorded.',
      item_decision_refused: zh ? '没有记录这个决定（原因见下）。' : 'The item decision was not recorded (reason below).',
      finished_task_amended: zh ? '已补充到上一个已结束的任务，并重新排队执行。' : 'Added to the last finished task as an amendment; it is queued to run again.',
      summarize: zh ? '这是状态查询，没有入队。' : 'A status question: nothing was queued.',
      project_item_started: (zh ? `已开始项目 ${result.project} 的条目 ${result.itemId}（${result.title ?? result.task?.title ?? ''}）；做完验收后会自动接下一个条目。` : `Started item ${result.itemId} (${result.title ?? result.task?.title ?? ''}) of project ${result.project}; the next item follows on its own once it is accepted.`)
        + (result.replacedTaskIds?.length ? (zh ? `这个会话原来没有绑定条目的任务（${result.replacedTaskIds.join('、')}）已停止，由这个条目接手。` : ` This conversation's tasks without an item (${result.replacedTaskIds.join(', ')}) were stopped; the item takes over.`) : ''),
      project_already_running: zh ? `项目 ${result.project} 已经在进行${result.itemId ? `（条目 ${result.itemId}）` : ''}${result.retryAt ? `，会在 ${result.retryAt} 重试` : ''}，没有新建任务。` : `Project ${result.project} already has work going${result.itemId ? ` (item ${result.itemId})` : ''}${result.retryAt ? `; it retries at ${result.retryAt}` : ''}; nothing new was queued.`,
      project_waiting_for_answer: zh ? `项目 ${result.project} 有任务在等你回答问题（${result.gateId}），回答后会继续；没有新建任务。` : `Project ${result.project} has a task waiting for your answer (${result.gateId}); it continues once answered. Nothing new was queued.`,
      project_complete: zh ? `项目 ${result.project} 已经验收完成，没有新建任务。` : `Project ${result.project} is already accepted; nothing was queued.`,
      project_all_items_complete: zh ? `项目 ${result.project} 的 backlog 条目都已完成，没有新建任务。` : `All backlog items of project ${result.project} are complete; nothing was queued.`,
      project_item_ambiguous: zh ? '消息里提到了不止一个条目，请只说一个。' : 'The message names more than one backlog item; name one.',
      project_item_not_startable: zh ? `条目 ${result.itemId} 现在不能自动开始（${({ has_task: `已有任务 ${result.taskId ?? ''}，要重做请用 queue-requeue`, needs_person: '需要人工处理或审批', not_local_only: '涉及对外操作', not_ready: '还没标记为 ready/autoRun', cancelled: '已取消', host_review_required: '需要重新提交宿主评审', under_review: '正在评审', dependencies_pending: '依赖的条目还没完成', pending_amendment: '有未同步的补充要求', already_complete: '已经完成', incomplete_item: '缺少标题或任务说明', ambiguous_id: '条目 ID 重复' })[result.reason] ?? result.reason}）。` : `Item ${result.itemId} cannot start automatically (${({ has_task: `it already has task ${result.taskId ?? ''}; requeue it to run again`, needs_person: 'it needs a person', not_local_only: 'it involves external actions', not_ready: 'it is not marked ready/autoRun', cancelled: 'it is cancelled', host_review_required: 'resubmit for host review', under_review: 'under review', dependencies_pending: 'its dependencies are not complete', pending_amendment: 'an amendment is not yet reconciled', already_complete: 'it is complete', incomplete_item: 'it has no title or task text', ambiguous_id: 'its id is duplicated' })[result.reason] ?? result.reason}).`,
      project_no_startable_item: zh ? `项目 ${result.project} 现在没有可以自动开始的条目：${Object.entries(result.waiting ?? {}).map(([reason, ids]) => `${({ has_task: '已有任务', needs_person: '需要人处理', not_local_only: '涉及对外操作', not_ready: '未标记 ready/autoRun', host_review_required: '需要重新提交宿主评审', under_review: '正在评审', dependencies_pending: '等待依赖', pending_amendment: '等待补充同步', incomplete_item: '缺少说明', ambiguous_id: 'ID 重复' })[reason] ?? reason} ${ids.join('、')}`).join('；')}。` : `Project ${result.project} has no item that can start automatically: ${Object.entries(result.waiting ?? {}).map(([reason, ids]) => `${reason.replace(/_/g, ' ')}: ${ids.join(', ')}`).join('; ')}.`,
      handle_directly: zh ? '没有入队：这不是明确的 Loop 请求。仅当用户明确要求交给 Loop 执行（而非仅提及产品名）时，请以"走 loop："开头重新路由。' : 'Not queued: not an explicit Loop Engineering request. Only if the user explicitly asked Loop to execute the work (not merely named it), route again starting with "Use Loop Engineering:".',
      gate_answered: zh ? '已记录回答，任务会继续。' : 'Answer recorded; the task resumes.',
      gate_not_found: zh ? '没有等待这个回答的问题。' : 'No such question is waiting.',
      gate_reply_refused: zh ? '这个问题是在另一个会话里提出的，请在那里回答。' : 'This question was asked in another conversation; answer it there.',
      amendment_refused: result.code === 'newest_task_waiting_for_answer'
        ? (zh ? '没有补充：这个会话最新的任务正在等待回答，请先回答它的问题，或者发一个新的请求。' : 'Not amended: the newest task from this conversation is waiting for an answer; answer its question, or send a new request.')
        : result.code === 'task_moved'
          ? (zh ? '补充已记录，但任务在重新排队前状态变了，不会带着这条补充执行。如果它在等待回答，请先回答；否则请发一个新的请求。' : 'The amendment was recorded, but the task moved before it could be queued again and will not run with it. Answer its question if it is waiting, or send a new request.')
          : (zh ? '没有补充：这个会话最新的任务已被取消或替换，请发一个新的请求。' : 'Not amended: the newest task from this conversation was canceled or replaced; send a new request.')
    };
    const note = result.action ? notes[result.action] : null;
    if (note) console.log(`${zh ? '说明' : 'note'}: ${note}`);
    if (result.action === 'item_decided') console.log(`${zh ? '条目' : 'item'}: ${result.project}:${result.item} ${result.state}${result.applied ? (zh ? '，已写入项目文件' : '; applied to the project files') : ''}${result.applied?.manualUpdates?.length ? (zh ? `（需手动更新：${result.applied.manualUpdates.join(', ')}）` : ` (update by hand: ${result.applied.manualUpdates.join(', ')})`) : ''}`);
    if (result.action === 'item_decision_refused') {
      const zhReasons = [
        [/another conversation or by another account/, '这个条目是在另一个会话（或由另一个账号）提交的，请在那里决定。'],
        [/no account to check a reply against|submitted from the CLI/, '这个条目只能在命令行决定（project-item-decide）。'],
        [/needs --reason/, `拒绝需要写原因：LOOP ITEM ${result.project}:${result.item} reject <哪条不满足、缺什么>`],
        [/nothing to decide/, '这个条目现在没有需要决定的提交。'],
        [/Evidence changed/, '提交后证据文件被改过了，需要重新提交（--replace）。'],
        [/changed in .* since submission/, '提交后条目本身被改过了，需要重新提交。'],
        [/An amendment to item/, '提交之后又有针对这个条目的补充要求还没同步，请先同步项目文件，再重新提交。'],
        [/not from a loop worker/, '条目只能由负责人决定，不能由 loop worker 决定。']
      ];
      const localized = zh ? zhReasons.find(([pattern]) => pattern.test(String(result.reason)))?.[1] : null;
      console.log(`${zh ? '原因' : 'reason'}: ${localized ?? result.reason}`);
    }
    if (result.queuedBehind?.length) console.log(`${zh ? '说明' : 'note'}: ${zh ? `另一个任务正在运行（${result.queuedBehind.map((entry) => entry.title ?? entry.taskId).join('、')}），这个请求排在它后面，它结束后才开始。` : `another task is running (${result.queuedBehind.map((entry) => entry.title ?? entry.taskId).join(', ')}); this request starts after it.`}`);
    if (result.queuePaused) console.log(`${zh ? '说明' : 'note'}: ${zh ? `队列已暂停（${result.queuePaused.reason ?? '通常是在升级'}），任务会在恢复后执行。` : `The queue is paused (${result.queuePaused.reason ?? 'usually for an upgrade'}); the task runs once it is resumed.`}`);
  }
  return 0;
}

export async function runQueueCommand(args) {
  const config = await loadQueueConfig(args.root, args.config);
  const options = mergeQueueOptions(config, {
    ...args,
    retry: buildRetryArgs(args, config.retry),
    onProgress: args.json ? undefined : printProgressEvent
  });
  const result = await runQueueOnce(args.root, options);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.status === 'locked') {
    console.log(`${result.queue}: locked until ${result.lock?.expiresAt ?? 'unknown'}`);
  } else if (result.status === 'paused') {
    console.log(`${result.queue}: paused since ${result.pausedAt ?? 'unknown'}; run queue-resume to continue`);
  } else if (result.status === 'provider_hold') {
    console.log(`${result.queue}: waiting for the worker's usage limit until ${result.holdUntil}; no task was taken (queue-resume clears the wait)`);
  } else if (result.status === 'verification_wait') {
    console.log(`${result.queue}: queued tasks are waiting for their registered local verification; no worker was started`);
  } else if (result.status === 'progress_unobservable') {
    console.log(`${result.queue}: ${result.reason}; no task was taken`);
  } else if (!result.processed) {
    console.log(`${result.queue}: no queued tasks`);
  } else {
    console.log(`${result.queue}: ${result.status}`);
    console.log(`task: ${result.taskPath}`);
    console.log(`run: ${result.runPath}`);
  }
  return result.exitCode;
}

export async function runQueueDrainCommand(args) {
  const config = await loadQueueConfig(args.root, args.config);
  const options = mergeQueueOptions(config, {
    ...args,
    retry: buildRetryArgs(args, config.retry),
    onProgress: args.json ? undefined : printProgressEvent
  });
  const result = await runQueueDrain(args.root, options);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.status === 'locked') {
    console.log(`${result.queue}: busy; ${result.remaining} task(s) queued for the active drain`);
  } else {
    console.log(`${result.queue}: ${result.status}`);
    console.log(`processed: ${result.processed}`);
    console.log(`remaining: ${result.remaining}`);
    console.log(`stop: ${result.stopReason}`);
  }
  return result.exitCode;
}

export async function queueStatusCommand(args) {
  const config = await loadQueueConfig(args.root, args.config);
  const options = mergeQueueOptions(config, args);
  const result = await queueStatus(args.root, options.queue, { details: true });
  // Projects on this queue not advancing item by item.
  const projectRelay = await projectRelayAdvice(args.root, { queue: options.queue }).catch(() => []);
  if (projectRelay.length) result.projectRelay = projectRelay;
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(result.queue);
    for (const [key, value] of Object.entries(result)) {
      if (key === 'queue' || key === 'projectRelay') continue;
      if (Array.isArray(value)) {
        console.log(`  ${key}: ${value.length}`);
        for (const item of value) console.log(`    - ${item.taskId ?? item.file ?? JSON.stringify(item)}${item.displayState ? ` (${item.displayState})` : ''}${item.retryAt ? ` (retries at ${item.retryAt})` : ''}`);
      } else if (value && typeof value === 'object') {
        const entries = Object.entries(value);
        console.log(`  ${key}: ${entries.length ? entries.map(([name, count]) => `${name} ${count}`).join(', ') : 'none'}`);
      } else console.log(`  ${key}: ${value}`);
    }
    for (const entry of result.projectRelay ?? []) {
      console.log(`  warning: project ${entry.project}: ${entry.detail}`);
      if (entry.tasks) for (const task of entry.tasks) console.log(`    - ${task.taskId} (${task.subdir})`);
      if (entry.command) console.log(`    run: ${entry.command}`);
      if (entry.message) console.log(`    send in the project's conversation: ${entry.message}`);
    }
  }
  return 0;
}

export async function queueTerminalNotifyCommand(args) {
  if (!args.queue) throw new Error('queue-terminal-notify requires --queue.');
  const result = await notifyTerminalTasks(args.root, args);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.queue}: inspected=${result.inspected} sent=${result.sent} failed=${result.failed}${result.busy ? ' (another notification pass is running)' : ''}`);
    // Tasks notified on an earlier pass are counted, not listed again.
    for (const item of result.results.filter((entry) => entry.outcome !== 'already_notified')) {
      console.log(`  ${item.taskId ?? item.file} ${item.status ?? ''}: ${item.outcome}${item.error ? ` (${item.error})` : ''}`);
    }
  }
  return result.failed > 0 ? 1 : 0;
}

export async function queueAcceptanceRefreshCommand(args) {
  if (!args.queue || !args.taskId) throw new Error('queue-acceptance-refresh requires --queue and --task-id.');
  const result = await refreshTaskAcceptance(args.root, args);
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`${result.queue}: ${result.taskId} ${result.outcome}${result.status ? ` (${result.status})` : ''}`);
  return 0;
}

export async function queueSchedulerTickCommand(args) {
  const configPath = await queueConfigPathFromArgs(args);
  const config = await loadQueueConfig(args.root, configPath);
  const options = mergeQueueOptions(config, {
    ...args,
    scheduler: config.scheduler,
    retry: buildRetryArgs(args, config.retry),
    onProgress: args.json || args.planOnly ? undefined : printProgressEvent
  });
  const result = await queueSchedulerTick(args.root, options);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.queue}: scheduler ${result.status}`);
    // A paused queue's tick runs nothing and has no progress report.
    if (result.status === 'paused') console.log('  paused: nothing runs until queue-resume');
    if (result.status === 'provider_hold') console.log(`  waiting: the worker's usage limit, until ${result.nextRunAt} (queue-resume clears the wait)`);
    console.log(`  due: ${result.due ? 'yes' : 'no'}`);
    console.log(`  executed: ${result.executed ? 'yes' : 'no'}`);
    console.log(`  next interval: ${Number.isFinite(result.currentIntervalMs) ? formatDurationApprox(result.currentIntervalMs) : 'unchanged'}`);
    console.log(`  next run: ${result.nextRunAt ?? 'unchanged'}`);
    console.log(`  state: ${result.statePath}`);
    console.log(`  progress report: ${result.progressReportPath}`);
    console.log(`  notify progress: ${result.progressReport?.shouldNotify ? 'yes' : 'no'}`);
    console.log(`  reasons: ${result.reasons.join(', ') || 'none'}`);
    if (result.run?.runPath) console.log(`  run: ${result.run.runPath}`);
  }
  if (args.failOnRunFailure && result.run?.exitCode) return result.run.exitCode;
  return 0;
}

export async function queuePeekCommand(args) {
  const config = await loadQueueConfig(args.root, args.config);
  const options = mergeQueueOptions(config, args);
  const result = await queuePeek(args.root, options.queue, { limit: args.limit });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.tasks.length === 0) {
    console.log(`${result.queue}: no queued tasks`);
  } else {
    for (const task of result.tasks) {
      console.log(`${task.id} ${task.title}`);
      console.log(`  attempts: ${task.attempts}`);
      console.log(`  file: ${task.file}`);
    }
  }
  return 0;
}

export async function queueCancelCommand(args) {
  if (!args.taskId) throw new Error('queue-cancel requires --task-id.');
  const config = await loadQueueConfig(args.root, args.config);
  const options = mergeQueueOptions(config, args);
  const result = await queueCancel(args.root, options.queue, args.taskId, {
    reason: args.reason,
    includeActive: args.includeActive
  });
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`canceled ${result.taskId}: ${result.file}`);
    if (result.leftoverWorker === 'stopped') console.log('  stopped the worker that a killed runner had left running');
    if (result.leftoverWorker === 'running') console.log('  warning: a worker that a killed runner left running could not be stopped');
  }
  return 0;
}

export async function queueRequeueCommand(args) {
  if (!args.taskId) throw new Error('queue-requeue requires --task-id.');
  const config = await loadQueueConfig(args.root, args.config);
  const options = mergeQueueOptions(config, args);
  const result = await queueRequeue(args.root, options.queue, args.taskId, { from: args.from });
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`requeued ${result.taskId}: ${result.file}`);
    const after = await queueStatus(args.root, options.queue).catch(() => null);
    if (after?.paused) console.log(`note: the queue is paused${after.pauseReason ? ` (${after.pauseReason})` : ''}; the task runs after queue-resume`);
    if (result.providerHoldCleared) console.log(`also ended the queue's wait for the worker's usage limit (until ${result.providerHoldCleared}) that this task started`);
  }
  return 0;
}

export async function queuePauseCommand(args) {
  const config = await loadQueueConfig(args.root, await queueConfigPath(args));
  const options = mergeQueueOptions(config, args);
  const zh = config.language === 'zh';
  const result = await queuePause(args.root, options.queue, { reason: args.reason, wait: args.wait, timeoutMs: args.timeoutMs });
  if (args.json) { console.log(JSON.stringify(result, null, 2)); return result.timedOut ? 1 : 0; }
  console.log(zh
    ? `${result.queue}：${result.alreadyPaused ? '已经是暂停状态' : '已暂停'}（${result.pausedAt}）。新请求照常入队，不会执行；用 queue-resume 恢复。`
    : `${result.queue}: ${result.alreadyPaused ? 'already paused' : 'paused'} (${result.pausedAt}). New requests still queue but do not run; queue-resume continues.`);
  if (result.timedOut) console.log(zh ? `等待超时：还有 ${result.active} 个任务在运行。` : `Timed out waiting: ${result.active} task(s) still running.`);
  else if (result.orphaned > 0) console.log(zh ? `没有正在运行的任务，可以升级了；有 ${result.orphaned} 个任务的执行器已经退出，恢复队列后会重新接手。` : `Nothing is running: safe to upgrade. ${result.orphaned} task(s) were left by a runner that stopped; they are picked up again when the queue resumes.`);
  else if (result.active > 0) console.log(zh ? `还有 ${result.active} 个任务在运行，会继续跑完；加 --wait 等它结束。` : `${result.active} task(s) still running; they finish on their own. Add --wait to wait for them.`);
  else console.log(zh ? '没有正在运行的任务，可以升级了。' : 'Nothing is running: safe to upgrade.');
  return result.timedOut ? 1 : 0;
}

export async function queueResumeCommand(args) {
  const config = await loadQueueConfig(args.root, await queueConfigPath(args));
  const options = mergeQueueOptions(config, args);
  const zh = config.language === 'zh';
  const result = await queueResume(args.root, options.queue);
  if (args.json) { console.log(JSON.stringify(result, null, 2)); return 0; }
  console.log(zh
    ? `${result.queue}：${result.wasPaused ? '已恢复' : '本来就没有暂停'}；排队中 ${result.queued} 个任务，下一次调度会开始执行。`
    : `${result.queue}: ${result.wasPaused ? 'resumed' : 'was not paused'}; ${result.queued} queued task(s) run from the next scheduler tick.`);
  // It also ended a wait for the worker's usage limit: say so.
  if (result.providerHoldCleared) console.log(zh
    ? `说明：同时取消了等待 worker 额度重置的暂停（原定到 ${result.providerHoldCleared}）；如果额度还没恢复，任务会再次遇到限制。`
    : `note: this also ended the wait for the worker's usage limit (until ${result.providerHoldCleared}); if the limit has not reset, tasks will hit it again.`);
  if (String(result.limitedTaskRetry ?? '').startsWith('failed')) console.log(zh
    ? `注意：撞到额度限制的任务没能提前重试（${result.limitedTaskRetry}），它会在原定时间重试，或用 queue-requeue 重新入队。`
    : `warning: the task that hit the limit was not brought forward (${result.limitedTaskRetry}); it retries at its scheduled time, or requeue it with queue-requeue.`);
  return 0;
}
