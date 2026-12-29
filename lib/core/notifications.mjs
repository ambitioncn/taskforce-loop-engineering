// Reporting finished tasks to the conversation that asked.
import { createHash } from 'node:crypto';
import { mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { acquireFileMutex, releaseFileMutex } from '../file-mutex.mjs';
import {
  compactCommandResult, exists, listJson, normalizeLoopId, readJson, runCommand, shellQuote, workspaceRunFile,
  writeJson
} from './base.mjs';
import { ensureQueueDirs, queueDirFor, queueSubdirFor, safeTaskId, taskRuntimeDirFor } from './queue-files.mjs';
import { installedQueueLanguage, isFormalSubmission, ITEM_REVIEW_OPEN, projectItemReviews } from './project-store.mjs';
import { validVerification } from './evidence.mjs';
import { reconcileProjectGates } from './gate-store.mjs';
import { describeBlocker } from './revision.mjs';

async function terminalNotificationContext(root, queue, task) {
  const taskDir = taskRuntimeDirFor(root, queue, task.id);
  const judgementFile = path.join(taskDir, 'final_judgement.json');
  const checkpointsDir = path.join(taskDir, 'checkpoints');
  const judgement = await exists(judgementFile) ? await readJson(judgementFile) : null;
  if (judgement?.checkpoint_protocol_error) return { judgement, checkpoint: null };
  let checkpoint = null;
  const checkpointFiles = await listJson(checkpointsDir);
  if (checkpointFiles.length > 0) {
    const candidates = await Promise.all(checkpointFiles.map(async (file) => ({
      file,
      value: await readJson(path.join(checkpointsDir, file)),
      mtimeMs: (await stat(path.join(checkpointsDir, file))).mtimeMs
    })));
    candidates.sort((a, b) => {
      const sequenceDelta = Number(a.value?.sequence ?? -1) - Number(b.value?.sequence ?? -1);
      return sequenceDelta || a.mtimeMs - b.mtimeMs;
    });
    checkpoint = candidates.at(-1)?.value ?? null;
  }
  return { judgement, checkpoint };
}

export function compactNotificationText(value, max = 500) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

// 2026-12-10 18:44 (UTC+08:00): unambiguous in any locale.
function localTimeLabel(iso) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return String(iso);
  const pad = (value) => String(Math.abs(value)).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())} (UTC${offset >= 0 ? '+' : '-'}${pad(Math.trunc(offset / 60))}:${pad(offset % 60)})`;
}

async function terminalNotificationMessage(root, queue, task, language = 'en') {
  // Replaced by the person's own newer request: nothing to inspect.
  if (task.status === 'canceled' && task.cancelReason === 'superseded_by_new_request') {
    return language === 'zh'
      ? ['Loop 任务已被你的新请求取代', `任务：${task.title}`, `队列：${queue}`, '它原本在等待中断后的自动重试，现在不会再运行；新请求已排队。'].join('\n')
      : ['Loop task replaced by your newer request', `task: ${task.title}`, `queue: ${queue}`, 'It was waiting to retry after interruptions and will not run again; the new request is queued.'].join('\n');
  }
  // Replaced by a backlog item this conversation's "continue" started.
  if (task.status === 'canceled' && task.cancelReason === 'replaced_by_project_item') {
    const item = task.replacedBy?.itemId ?? '';
    return language === 'zh'
      ? ['Loop 任务已由项目条目接手', `任务：${task.title}`, `队列：${queue}`, `这个任务没有绑定 backlog 条目，现在由条目 ${item} 的任务${task.replacedBy?.taskId ? `（${task.replacedBy.taskId}）` : ''}接手，不需要重新入队。`].join('\n')
      : ['Loop task handed over to a project item', `task: ${task.title}`, `queue: ${queue}`, `This task had no backlog item; item ${item}'s task${task.replacedBy?.taskId ? ` (${task.replacedBy.taskId})` : ''} takes over its work. Do not requeue it.`].join('\n');
  }
  const { judgement, checkpoint } = await terminalNotificationContext(root, queue, task);
  if (judgement?.checkpoint_protocol_error && task.status === 'runtime_blocked') {
    const { expected_file, category } = judgement.checkpoint_protocol_error;
    return (language === 'zh'
      ? [`Loop 检查点协议错误：${task.title}（${task.id}）`, `本轮缺交或无效：${expected_file} (${category})。已停止，不自动重试。`,
         '先核实已执行动作及副作用，修复交接后再人工恢复；按新计划提交真实验证，不补造证据或重放动作。']
      : [`Loop checkpoint protocol error: ${task.title} (${task.id})`, ...judgement.reasons, ...judgement.next_actions]).join('\n');
  }
  const needsReview = task.status === 'ready_for_human_review';
  const needsHuman = ['needs_human_input', 'blocked', 'ready_for_human_review'].includes(task.status);
  const runtimeBlocked = task.status === 'runtime_blocked';
  // A cooldown retry is scheduled (see resumeRuntimeBlockedTasks).
  const autoRetryAt = runtimeBlocked && typeof task.runtimeBlockedRetryAt === 'string' ? task.runtimeBlockedRetryAt : null;
  const autoRetryLocal = autoRetryAt ? localTimeLabel(autoRetryAt) : null;
  // Why the worker was interrupted, when it is known.
  const interruptionCategory = runtimeBlocked ? task.runtimeInterruption?.category ?? null : null;
  // Waiting for a reported reset (not a cooldown after a text-only match).
  const resetWait = Boolean(autoRetryAt && interruptionCategory === 'provider_usage_limit' && task.usageLimitResetAt);
  // The worker reported no reset time: the retry time is an estimate.
  const resetGuessed = resetWait && task.usageLimitResetReported === false;
  // The reset is more than a day away: the scheduler checks again after a day.
  const resetFar = resetWait && typeof task.usageLimitReportedResetAt === 'string' ? localTimeLabel(task.usageLimitReportedResetAt) : null;
  // The 6 waits for a reset are used up.
  const usageWaitsSpent = runtimeBlocked && !autoRetryAt && interruptionCategory === 'provider_usage_limit' && Number(task.usageLimitWaits ?? 0) > 6;
  const interruptionLabel = interruptionCategory ? ({
    provider_usage_limit: resetWait ? ['worker 的额度已用完，重置后继续', "the worker's usage limit was reached; it continues after the reset"] : ['worker 的额度已用完', "the worker's usage limit was reached"],
    provider_overloaded: ['worker 的服务过载', "the worker's provider was overloaded"],
    provider_unavailable: ['worker 的服务暂时不可用', "the worker's provider was unavailable"],
    provider_rate_limited: ['worker 被限流', 'the worker was rate limited'],
    timeout: ['worker 运行超时', 'the worker ran out of time'],
    gateway_restart: ['网关正在重启', 'the gateway was restarting'],
    incomplete_turn: ['worker 的会话中途中断', "the worker's session stopped mid-turn"]
  })[interruptionCategory] ?? null : null;
  const usageLimited = runtimeBlocked && task.runtimeInterruption?.category === 'provider_usage_limit';
  // Claude Code could not start and the queue paused itself.
  const workerUnavailable = task.status === 'needs_human_input' && typeof task.workerUnavailable === 'string' ? task.workerUnavailable : null;
  // This run paused the queue: its progress.paths could not be observed.
  const queuePausedReason = typeof task.queuePausedReason === 'string' ? task.queuePausedReason : null;
  const summary = usageLimited ? null : compactNotificationText(runtimeBlocked ? judgement?.reasons?.join('; ') : checkpoint?.summary);
  const verificationCount = !runtimeBlocked && validVerification(checkpoint?.verification) ? checkpoint.verification.length : 0;
  const blockers = [
    ...(Array.isArray(checkpoint?.blockers) ? checkpoint.blockers.filter(Boolean) : []),
    ...(Array.isArray(judgement?.handoff_blockers) ? judgement.handoff_blockers : []),
    ...(Array.isArray(judgement?.handoff_pending_actions) ? judgement.handoff_pending_actions.map((item) => (language === 'zh' ? '结果未知的外部操作：' : 'unknown external outcome: ') + item) : [])
  ];
  const outcome = judgement?.outcome;
  const nextAction = compactNotificationText(judgement?.next_actions?.[0] ?? checkpoint?.next_action, 300);
  // A review task: say where the item stands and how the owner decides.
  const itemLines = [];
  let itemDecisionNeeded = false;
  if (task.itemReview?.project && task.itemReview?.item) {
    const { project, item } = task.itemReview;
    const review = (await projectItemReviews(root, project).catch(() => [])).find((entry) => entry.item === String(item));
    const reason = compactNotificationText(review?.recommendation?.reason ?? '', 240);
    itemDecisionNeeded = review?.state === 'awaiting_owner_decision';
    if (review?.state === 'awaiting_owner_decision') itemLines.push(language === 'zh'
      ? `条目 ${item}：评审建议${review.recommendation?.verdict === 'accept' ? '接受' : '拒绝'}${reason ? `（${reason}）` : ''}。请决定：LOOP ITEM ${project}:${item} accept（或 reject <原因>）`
      : `item ${item}: the reviewer recommends ${review.recommendation?.verdict}${reason ? ` (${reason})` : ''}. Decide: LOOP ITEM ${project}:${item} accept (or reject <reason>)`);
    else if (review?.state === 'accepted') {
      const byReviewer = Boolean(review.decision?.by?.reviewerTaskId);
      itemLines.push(language === 'zh' ? `条目 ${item}：已验收（${byReviewer ? '本地条目，评审通过即生效' : '由你决定'}）` : `item ${item}: accepted (${byReviewer ? 'local item, applied on the review' : 'decided by the owner'})`);
    } else if (review?.state === 'rejected') {
      const rejection = compactNotificationText(review.decision?.reason ?? review.recommendation?.reason ?? '', 240);
      itemLines.push(language === 'zh'
        ? `条目 ${item}：未通过${rejection ? `：${rejection}` : ''}。项目的下一轮开发会带着这个原因修复，修好后重新提交评审。`
        : `item ${item}: rejected${rejection ? `: ${rejection}` : ''}. The project's next development run fixes that, then submits it again.`);
    }
    else if (review?.state === 'pending_review') itemLines.push(language === 'zh' ? `条目 ${item}：评审任务结束了但没有给出结论，请检查评审任务或重新提交。` : `item ${item}: the review task ended without a verdict; check it or resubmit.`);
  }
  // What this task sent to independent review, and what it left for later.
  const projectForTask = task.projectId ?? task.itemReview?.project ?? null;
  const submittedItems = projectForTask && !task.itemReview
    ? (await projectItemReviews(root, projectForTask).catch(() => [])).filter((entry) => isFormalSubmission(entry) && entry.submittedByTaskId === task.id && ITEM_REVIEW_OPEN.has(entry.state)).map((entry) => entry.item)
    : [];
  const submittedLine = submittedItems.length ? (language === 'zh' ? `已提交独立评审：${submittedItems.join('、')}（评审结束后会通知你）` : `sent to independent review: ${submittedItems.join(', ')} (you are told when the review ends)`) : null;
  const integrity = Array.isArray(judgement?.integrity_issues) ? judgement.integrity_issues : [];
  const integrityLine = integrity.length ? (language === 'zh' ? `需要你确认的项目记录改动：${integrity.map((item) => compactNotificationText(item, 200)).join('；')}` : `project record changes to confirm: ${integrity.map((item) => compactNotificationText(item, 200)).join('; ')}`) : null;
  const later = Array.isArray(judgement?.later_boundaries) ? judgement.later_boundaries : [];
  const laterLine = later.length ? (language === 'zh' ? `以后需要（这次验收没有授权）：${later.map((item) => compactNotificationText(item, 160)).join('；')}` : `needed later (not authorized by this acceptance): ${later.map((item) => compactNotificationText(item, 160)).join('; ')}`) : null;
  // Late writes the checkpoint fence undid in this run.
  const fenced = Array.isArray(judgement?.fenced_checkpoints) ? judgement.fenced_checkpoints : [];
  const fenceLine = fenced.length ? (language === 'zh'
    ? `检查点围栏：${fenced.map((entry) => `${entry.file} ${({ restored: '已恢复原样', quarantined: '已移走', kept: '保留', fence_failed: '处理失败' })[entry.action] ?? entry.action}`).join('；')}（上一轮的 worker 可能还在运行）`
    : `checkpoint fence: ${fenced.map((entry) => `${entry.file} ${entry.action}`).join('; ')} (an earlier run's worker may still be running)`) : null;
  if (task.itemReview) {
    // A review task's own next action (often English, about applying work)
    // is not the user's: the item line says what to do.
    return (language === 'zh'
      ? [itemDecisionNeeded ? 'Loop 项目条目等你决定' : 'Loop 条目评审已结束', `任务：${task.title}`, `队列：${queue}`, ...itemLines, ...(integrityLine ? [integrityLine] : []), ...(fenceLine ? [fenceLine] : [])]
      : [itemDecisionNeeded ? 'Loop project item needs your decision' : 'Loop item review finished', `task: ${task.title}`, `queue: ${queue}`, ...itemLines, ...(integrityLine ? [integrityLine] : []), ...(fenceLine ? [fenceLine] : [])]).join('\n');
  }
  if (language === 'zh') return [
    resetFar ? `Loop worker 的额度已用完，要到 ${resetFar} 才重置，调度器会在 ${autoRetryLocal} 先再检查一次`
      : resetGuessed ? `Loop worker 的额度已用完，没有报告重置时间，调度器会在 ${autoRetryLocal} 再试`
      : resetWait ? `Loop worker 的额度已用完，调度器会在额度重置后（${autoRetryLocal}）自动继续`
      : autoRetryAt ? `Loop 运行被反复中断，调度器会在 ${autoRetryLocal} 自动重试（第 ${task.runtimeBlockedRetries} 次）`
      : runtimeBlocked ? 'Loop 已停止自动推进，需要处理运行阻塞'
      : needsReview ? 'Loop 任务已准备好接受人工验收'
      : needsHuman ? 'Loop 任务需要人工输入'
        : 'Loop 任务已到达终态',
    `任务：${task.title}`,
    `队列：${queue}`,
    `状态：${task.status}`,
    ...(interruptionLabel ? [`原因：${interruptionLabel[0]}`] : []),
    ...(outcome ? [`最终判定：${outcome}`] : []),
    ...(summary ? [`结果：${summary}`] : []),
    ...(verificationCount ? [`验收：${verificationCount} 项验证证据已记录`] : []),
    ...(blockers.length ? [`阻塞：${blockers.map((item) => compactNotificationText(describeBlocker(item), 180)).join('；')}`] : []),
    ...(fenceLine ? [fenceLine] : []),
    ...(integrityLine ? [integrityLine] : []),
    ...(submittedLine ? [submittedLine] : []),
    ...(laterLine ? [laterLine] : []),
    // The judgement's own next action is English; the localized line below
    // already says what to do when a person is needed.
    ...(autoRetryAt ? [`下一步：一般无需处理，重试仍然失败会再通知你。如果到时任务没有重新开始，说明调度器没在运行（运行 doctor 检查定时器和 linger），可以手动重新入队：loop-engineering queue-requeue --queue ${queue} --task-id ${task.id}`]
      // Retries are used up: say so, and what to do, in Chinese.
      : runtimeBlocked && task.runtimeBlockedReason === 'recovery_exhausted' ? [`下一步：${usageWaitsSpent ? `已经连续 ${Number(task.usageLimitWaits) - 1} 次等到额度重置后仍然受限。` : Number(task.runtimeBlockedRetries ?? 0) > 0 ? `已经自动重试 ${task.runtimeBlockedRetries} 次仍然中断。` : ''}检查 worker 会话或网络、额度等运行问题，处理后重新入队：loop-engineering queue-requeue --queue ${queue} --task-id ${task.id}`]
      : nextAction && !needsReview && !needsHuman && !queuePausedReason ? [`下一步：${nextAction}`] : []),
    ...(needsReview
      ? [`下一步：检查最终判定，然后批准或要求修改：loop-engineering queue-human-decision --queue ${queue} --task-id ${task.id} --decision approve（或 request_changes --comment "…"）`]
      : queuePausedReason
        ? [`原因：${queuePausedReason}；队列已暂停，其他任务在等待`, `下一步：修正队列配置里的 progress.paths（或 maxFiles/maxBytes），然后 loop-engineering queue-resume --queue ${queue}，再 loop-engineering queue-requeue --queue ${queue} --task-id ${task.id}`]
      : workerUnavailable
        ? [`原因：Claude Code 无法启动（${workerUnavailable}），队列已暂停，其他任务在等待`, `下一步：重装 Claude Code，或用 --claude-bin 重新运行 loop-engineering-openclaw-manage --action upgrade；然后 loop-engineering queue-resume --queue ${queue}，再 loop-engineering queue-requeue --queue ${queue} --task-id ${task.id}`]
      : needsHuman
        ? ['下一步：检查任务的最终判定和检查点，解决阻塞，然后明确继续或重新入队。']
        : [])
  ].join('\n');
  return [
    resetFar ? `Loop worker's usage limit was reached and resets at ${resetFar}; the scheduler checks again at ${autoRetryLocal}`
      : resetGuessed ? `Loop worker's usage limit was reached; no reset time was reported, so the scheduler tries again at ${autoRetryLocal}`
      : resetWait ? `Loop worker's usage limit was reached; the scheduler continues after the reset (${autoRetryLocal})`
      : autoRetryAt ? `Loop run kept being interrupted; the scheduler retries it automatically at ${autoRetryLocal} (retry ${task.runtimeBlockedRetries})`
      : runtimeBlocked ? 'Loop automatic progress stopped: runtime blocked'
      : needsReview ? 'Loop task is ready for human acceptance'
      : needsHuman ? 'Loop task needs human input'
        : 'Loop task reached a terminal state',
    `task: ${task.title}`,
    `queue: ${queue}`,
    `status: ${task.status}`,
    ...(interruptionLabel ? [`cause: ${interruptionLabel[1]}`] : []),
    ...(outcome ? [`final judgement: ${outcome}`] : []),
    ...(summary ? [`result: ${summary}`] : []),
    ...(verificationCount ? [`acceptance: ${verificationCount} verification evidence item(s) recorded`] : []),
    ...(blockers.length ? [`blockers: ${blockers.map((item) => compactNotificationText(describeBlocker(item), 180)).join('; ')}`] : []),
    ...(fenceLine ? [fenceLine] : []),
    ...(integrityLine ? [integrityLine] : []),
    ...(submittedLine ? [submittedLine] : []),
    ...(laterLine ? [laterLine] : []),
    ...(autoRetryAt ? [`next: usually nothing; you are told again if the retry fails too. If the task has not restarted by then, the scheduler is not running (run the doctor: timer and lingering); requeue it by hand: loop-engineering queue-requeue --queue ${queue} --task-id ${task.id}`]
      : runtimeBlocked && task.runtimeBlockedReason === 'recovery_exhausted' ? [`next: ${usageWaitsSpent ? `it waited for ${Number(task.usageLimitWaits) - 1} usage-limit resets in a row and was still limited. ` : Number(task.runtimeBlockedRetries ?? 0) > 0 ? `it was retried automatically ${task.runtimeBlockedRetries} time(s) and still got interrupted. ` : ''}Check the worker session, network or quota, then requeue: loop-engineering queue-requeue --queue ${queue} --task-id ${task.id}`]
      : nextAction && !workerUnavailable && !queuePausedReason ? [`next: ${nextAction}`] : []),
    ...(needsReview
      ? [`next: review the final judgement, then approve or request changes: loop-engineering queue-human-decision --queue ${queue} --task-id ${task.id} --decision approve (or request_changes --comment "…")`]
      : queuePausedReason
        ? [`cause: ${queuePausedReason}; the queue is paused and the other tasks wait`, `next: fix progress.paths (or maxFiles/maxBytes) in the queue config; then loop-engineering queue-resume --queue ${queue}, and loop-engineering queue-requeue --queue ${queue} --task-id ${task.id}`]
      : workerUnavailable
        ? [`cause: Claude Code cannot start (${workerUnavailable}); the queue is paused and the other tasks wait`, `next: reinstall Claude Code or rerun loop-engineering-openclaw-manage --action upgrade with --claude-bin; then loop-engineering queue-resume --queue ${queue}, and loop-engineering queue-requeue --queue ${queue} --task-id ${task.id}`]
      : needsHuman
        ? ['next: inspect the task final judgement and checkpoints, resolve the blocker, then explicitly continue or requeue.']
        : [])
  ].join('\n');
}

async function linkTerminalNotificationToRun(root, task, ledgerFile, ledger, outcome = 'sent') {
  const runFile = workspaceRunFile(root, task.runPath);
  if (!runFile) return false;
  if (!await exists(runFile)) return false;
  // Never overwrite a damaged run record; the ledger file remains the receipt.
  const run = await readJson(runFile).catch(() => null);
  if (!run) return false;
  await writeJson(runFile, {
    ...run,
    terminalNotification: {
      outcome,
      ledger: path.relative(root, ledgerFile),
      notifiedAt: ledger.notified_at
    }
  });
  return true;
}

// Receipts are written after delivery, so two overlapping passes would both
// send. Only one non-dry-run pass per queue runs at a time; a pass that finds
// another one running leaves the work to it and reports busy.
export async function notifyTerminalTasks(root, options = {}) {
  if (options.dryRun) return notifyTerminalTasksLocked(root, options);
  const queue = normalizeLoopId(options.queue);
  let lock;
  try {
    lock = await acquireFileMutex(path.join(queueDirFor(root, queue), 'notifications.lock'), {
      timeoutMs: options.lockTimeoutMs ?? 2000,
      label: 'terminal notification lock'
    });
  } catch (error) {
    if (!/^Timed out acquiring/.test(String(error?.message))) throw error;
    return { queue, dryRun: false, busy: true, inspected: 0, sent: 0, failed: 0, results: [] };
  }
  try {
    return await notifyTerminalTasksLocked(root, options);
  } finally {
    await releaseFileMutex(lock);
  }
}

async function notifyTerminalTasksLocked(root, options) {
  const queue = normalizeLoopId(options.queue);
  const language = await installedQueueLanguage(root, queue, options.language);
  if (!options.notifyCommand && !options.dryRun) {
    throw new Error('queue-terminal-notify requires --notify-command unless --dry-run is used.');
  }
  await ensureQueueDirs(root, queue);
  await reconcileProjectGates(root, { queue });
  const queueConfigFile = path.join(root, 'configs', 'loops', 'queues', `${queue}.json`);
  let terminalNotificationArchive = { tasks: {} };
  if (await exists(queueConfigFile)) {
    const queueConfig = await readJson(queueConfigFile);
    if (queueConfig.terminalNotificationArchive) {
      const archiveFile = path.resolve(root, queueConfig.terminalNotificationArchive);
      if (await exists(archiveFile)) terminalNotificationArchive = await readJson(archiveFile);
    }
  }
  const notificationDir = path.join(queueDirFor(root, queue), 'notifications');
  await mkdir(notificationDir, { recursive: true });
  const results = [];
  for (const subdir of ['done', 'failed', 'canceled']) {
    const dir = queueSubdirFor(root, queue, subdir);
    for (const file of await listJson(dir)) {
      let task;
      try {
        task = await readJson(path.join(dir, file));
      } catch (error) {
        // One damaged task file must not stop notifications for every other task.
        results.push({ file: path.relative(root, path.join(dir, file)), outcome: 'failed', error: `unreadable task file: ${error instanceof Error ? error.message : String(error)}` });
        continue;
      }
      if (!task?.id || !task?.status) continue;
      let prefix;
      try {
        prefix = `${safeTaskId(task.id)}.${normalizeLoopId(task.status)}`;
      } catch (error) {
        results.push({ taskId: typeof task.id === 'string' ? task.id : null, status: task.status, file: path.relative(root, path.join(dir, file)), outcome: 'failed', error: error instanceof Error ? error.message : String(error) });
        continue;
      }
      const archived = terminalNotificationArchive?.tasks?.[task.id];
      if (archived) {
        results.push({
          taskId: task.id,
          status: task.status,
          outcome: 'archived_unroutable',
          reason: archived.reason,
          archive: path.relative(root, path.resolve(root, terminalNotificationArchive.archiveFile ?? queueConfigFile))
        });
        continue;
      }
      if (!task?.source?.channel || !task?.source?.target) {
        results.push({
          taskId: task.id,
          status: task.status,
          outcome: 'failed',
          error: 'missing source.channel/source.target; refusing unscoped terminal delivery'
        });
        continue;
      }
      // A durable task may recover and stop with the same status again.
      // Deduplicate the terminal occurrence, never the task's entire lifetime.
      const runFile = workspaceRunFile(root, task.runPath);
      // A damaged run file must not block notifications for every other task.
      const terminalRun = runFile && await exists(runFile) ? await readJson(runFile).catch(() => null) : null;
      const terminalAt = task.finishedAt ?? task.canceledAt ?? terminalRun?.finishedAt ?? null;
      const eventIdentity = task.runPath
        ? `run:${path.normalize(task.runPath)}`
        : task.runId ? `run-id:${task.runId}`
          : terminalAt ? `terminal:${terminalAt}` : 'legacy-singleton';
      const eventId = createHash('sha256').update(eventIdentity).digest('hex');
      const ledgerFile = path.join(notificationDir, `${prefix}.${eventId}.json`);
      const legacyFile = path.join(notificationDir, `${prefix}.json`);
      let existingFile = await exists(ledgerFile) ? ledgerFile : null;
      // Preserve old receipts. Migrate only a successful receipt proven to cover
      // this occurrence; a historical receipt must not silence a later stop.
      if (!existingFile && await exists(legacyFile)) {
        const legacy = await readJson(legacyFile);
        const notifiedAt = Date.parse(legacy.notified_at);
        const finishedAt = Date.parse(terminalAt);
        // A run file that links this receipt proves coverage only when the stop
        // has no recorded time: 0.16.9 also linked an older receipt into a
        // later run it never notified, and that link must not silence it.
        const linkedToRun = Boolean(terminalRun?.terminalNotification?.ledger)
          && terminalRun.terminalNotification.ledger === path.relative(root, legacyFile);
        const coversEvent = legacy.event_id === eventId ||
          (!legacy.event_id && (eventIdentity === 'legacy-singleton' || (linkedToRun && !Number.isFinite(finishedAt)) ||
            (Number.isFinite(notifiedAt) && Number.isFinite(finishedAt) && notifiedAt >= finishedAt)));
        if (legacy.result?.exitCode === 0 && coversEvent) existingFile = legacyFile;
      }
      if (existingFile) {
        if (!options.dryRun) {
          const ledger = await readJson(existingFile);
          await linkTerminalNotificationToRun(root, task, existingFile, ledger);
        }
        results.push({ taskId: task.id, status: task.status, outcome: 'already_notified', ledger: path.relative(root, existingFile) });
        continue;
      }
      const message = await terminalNotificationMessage(root, queue, task, language);
      if (options.dryRun) {
        results.push({ taskId: task.id, status: task.status, outcome: 'dry_run', message, source: task.source });
        continue;
      }
      const result = await runCommand(`${options.notifyCommand} ${shellQuote(message)}`, {
        cwd: root,
        timeoutMs: options.timeoutMs ?? 60_000,
        env: {
          ...process.env,
          LOOP_NOTIFICATION_QUEUE: queue,
          LOOP_NOTIFICATION_TASK_ID: task.id,
          LOOP_NOTIFICATION_TASK_STATUS: task.status,
          LOOP_NOTIFICATION_MESSAGE: message,
          LOOP_NOTIFICATION_SOURCE: JSON.stringify(task.source)
        }
      });
      if (result.exitCode !== 0) {
        results.push({ taskId: task.id, status: task.status, outcome: 'failed', result: compactCommandResult(result) });
        continue;
      }
      const ledger = {
        version: 1,
        queue,
        task_id: task.id,
        task_status: task.status,
        event_id: eventId,
        event_identity: eventIdentity,
        run_path: task.runPath ?? null,
        terminal_at: terminalAt,
        source: task.source,
        notified_at: new Date().toISOString(),
        result: compactCommandResult(result)
      };
      await writeJson(ledgerFile, ledger);
      await linkTerminalNotificationToRun(root, task, ledgerFile, ledger);
      results.push({ taskId: task.id, status: task.status, outcome: 'sent', ledger: path.relative(root, ledgerFile) });
    }
  }
  return {
    queue,
    dryRun: Boolean(options.dryRun),
    inspected: results.length,
    sent: results.filter((item) => item.outcome === 'sent').length,
    failed: results.filter((item) => item.outcome === 'failed').length,
    results
  };
}
