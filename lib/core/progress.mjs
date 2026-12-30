// Progress messages while a task runs.
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { withFileMutex } from '../file-mutex.mjs';
import {
  listJson, MAX_TIMER_MS, readJson, runCommand, safeRelativePath, shellQuote, trimTail, writeJson
} from './base.mjs';
import { findTaskFile, queueSubdirFor, sanitizeFileSegment, taskRuntimeDirFor } from './queue-files.mjs';
import { gateProjectMetadata, installedQueueLanguage, progressNumber, projectConfigPathFor } from './project-store.mjs';
import { inferTaskScope } from './contract.mjs';
import { compactNotificationText } from './notifications.mjs';

export function createProgressRecorder(onProgress) {
  const events = [];
  return {
    events,
    emit(phase, status, message, details = {}) {
      const event = {
        at: new Date().toISOString(),
        phase,
        status,
        message,
        ...details
      };
      events.push(event);
      if (typeof onProgress === 'function') {
        try {
          onProgress(event);
        } catch {
          // Progress callbacks are observational and must not break task execution.
        }
      }
      return event;
    }
  };
}

// What reaches the conversation while a task runs: its start, a question for
// a person, a supersede, and a summary every progressSummaryIntervalMs (30
// minutes by default). Every step and checkpoint (progressDetail: true in
// the queue config) is a lot of messages for a long task, and says little.
const LIVE_PROGRESS_ESSENTIAL = new Set(['queue:activated', 'queue:superseded', 'dispatch:needs_human_action']);
const DEFAULT_PROGRESS_SUMMARY_INTERVAL_MS = 30 * 60 * 1000;

const LIVE_PROGRESS_MILESTONES = new Set([
  'queue:activated',
  'queue:superseded',
  'planning:dev_plan',
  'preflight:passed',
  'preflight:failed',
  'preflight:skipped',
  'dispatch:running',
  'dispatch:heartbeat',
  'dispatch:passed',
  'dispatch:failed',
  'dispatch:needs_human_action',
  'worktree:ready',
  'worktree:failed',
  'verification:passed',
  'verification:failed',
  'acceptance:reviewed',
  'acceptance:checkpoint_update',
  'final-judge:ready_to_apply',
  'final-judge:ready_for_human_review',
  'final-judge:needs_revision',
  'final-judge:blocked',
  'final-judge:superseded'
]);

function liveProgressMessage(queue, task, event, language = 'zh') {
  const zh = language === 'zh';
  const phaseLabels = zh ? {
    planning: '计划完成', preflight: '环境检查', dispatch: 'Worker 执行', worktree: '隔离工作区',
    verification: '自动验证', acceptance: '独立验收', 'final-judge': '最终裁判'
  } : {
    planning: 'Planned', preflight: 'Preflight', dispatch: 'Worker', worktree: 'Worktree',
    verification: 'Verification', acceptance: 'Acceptance', 'final-judge': 'Final judgement'
  };
  // The queue phase covers the whole task: label what happened, not "started".
  const queueLabels = zh
    ? { activated: '任务启动', completed: '任务完成', continued: '继续下一轮', needs_attention: '需要处理', stopped: '已停止', lease_lost: '已停止' }
    : { activated: 'Task started', completed: 'Task finished', continued: 'Continuing', needs_attention: 'Needs attention', stopped: 'Stopped', lease_lost: 'Stopped' };
  const label = event.phase === 'queue' ? (queueLabels[event.status] ?? (zh ? '队列' : 'Queue')) : (phaseLabels[event.phase] ?? event.phase);
  return (zh ? [
    `Loop 进度｜${label}`, `任务：${task.title}`, `状态：${event.status}`, `说明：${event.message}`, `task id：${task.id}`, `queue：${queue}`
  ] : [
    `Loop progress | ${label}`, `Task: ${task.title}`, `Status: ${event.status}`, `Detail: ${event.message}`, `Task id: ${task.id}`, `Queue: ${queue}`
  ]).join('\n');
}

export function progressSummaryIntervalMs(options = {}) {
  const value = options.progressSummaryIntervalMs;
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_PROGRESS_SUMMARY_INTERVAL_MS;
}

// A summary of what a task did since the last one, sent at most every
// progressSummaryIntervalMs while it runs (across its continuation runs: the
// time is kept in the task's runtime directory).
// The project picture for a summary: each backlog item (module) with its
// completion, overall counts, and what changed since the last summary.
// Completion is the item's own number when it has one (progress, percent,
// completion, percentComplete: 0-100), else the share of its sub-items done
// (subtasks, steps, checklist, acceptance criteria with a status or done
// flag), else its status.
const ITEM_DONE = new Set(['done', 'completed', 'complete', 'accepted', 'satisfied', 'local_done', 'phase_complete']);

// Done by the worker's own account, without the project's acceptance.
const ITEM_SELF_REPORTED = new Set(['local_done', 'phase_complete']);
const ITEM_PARTIAL = new Set(['partial', 'local_done_backend', 'local_done_frontend', 'review', 'in_review', 'pending_review']);
const ITEM_ACTIVE = new Set(['in_progress', 'active', 'running', 'doing', 'started']);
const ITEM_BLOCKED = new Set(['blocked', 'needs_human_input', 'waiting']);

function itemCompletion(item) {
  for (const key of ['progress', 'percent', 'completion', 'percentComplete']) {
    const value = progressNumber(item?.[key]);
    if (value !== null) return Math.round(Math.min(100, value));
  }
  for (const key of ['subtasks', 'steps', 'checklist', 'acceptanceCriteria', 'acceptance']) {
    const list = Array.isArray(item?.[key]) ? item[key].filter((entry) => entry && typeof entry === 'object') : [];
    if (list.length < 2) continue;
    const done = list.filter((entry) => entry.done === true || entry.checked === true || ITEM_DONE.has(String(entry.status ?? '').toLowerCase())).length;
    return Math.round((done / list.length) * 100);
  }
  return null;
}
function itemStatusLabel(status, zh) {
  const value = String(status ?? '').toLowerCase();
  if (ITEM_SELF_REPORTED.has(value)) return zh ? '本地完成（未验收）' : 'done locally (not accepted)';
  if (ITEM_DONE.has(value)) return zh ? '已完成' : 'done';
  if (value === 'local_done_backend') return zh ? '后端完成' : 'backend done';
  if (ITEM_PARTIAL.has(value)) return zh ? '部分完成' : 'partly done';
  if (ITEM_ACTIVE.has(value)) return zh ? '进行中' : 'in progress';
  if (ITEM_BLOCKED.has(value)) return zh ? '阻塞' : 'blocked';
  if (['', 'ready', 'todo', 'pending', 'planned', 'not_started', 'open'].includes(value)) return zh ? '未开始' : 'not started';
  return value;
}
async function projectProgressForSummary(root, task, zh, previous = {}) {
  // Only a project task (not an item review, not a task that mentions one).
  if (task.itemReview || inferTaskScope(task) !== 'project') return null;
  const projectId = task.projectId ?? (await gateProjectMetadata(root, task, null).catch(() => null))?.project_id ?? null;
  if (!projectId) return null;
  const spec = await readJson(projectConfigPathFor(root, projectId)).catch(() => null);
  const source = spec?.backlogSource ?? spec?.authoritativeBacklog;
  if (!source) return null;
  const backlog = await readJson(path.resolve(root, safeRelativePath(source, 'project backlog source'))).catch(() => null);
  const items = (Array.isArray(backlog?.items) ? backlog.items : Array.isArray(backlog?.tasks) ? backlog.tasks : []).filter((item) => item && typeof item === 'object' && item.id != null);
  if (!items.length) return null;
  const counts = { done: 0, selfDone: 0, partial: 0, active: 0, blocked: 0, other: 0 };
  const statuses = {};
  const lines = [];
  for (const item of items) {
    const status = String(item.status ?? '');
    const value = status.toLowerCase();
    statuses[String(item.id)] = status;
    counts[ITEM_SELF_REPORTED.has(value) ? 'selfDone' : ITEM_DONE.has(value) ? 'done' : ITEM_PARTIAL.has(value) ? 'partial' : ITEM_ACTIVE.has(value) ? 'active' : ITEM_BLOCKED.has(value) ? 'blocked' : 'other'] += 1;
    // A done item is done, whatever its sub-items say.
    const percent = ITEM_DONE.has(value) ? null : itemCompletion(item);
    const was = previous[String(item.id)];
    const changed = was !== undefined && was !== status ? (zh ? `（本期：${itemStatusLabel(was, zh)}→${itemStatusLabel(status, zh)}）` : ` (this period: ${itemStatusLabel(was, zh)} → ${itemStatusLabel(status, zh)})`) : '';
    lines.push(`- ${item.id} ${compactNotificationText(item.title ?? item.name ?? '', 40)}${zh ? '：' : ': '}${itemStatusLabel(status, zh)}${percent !== null ? ` ${percent}%` : ''}${changed}`);
  }
  const total = items.length;
  const known = items.map((item) => ITEM_DONE.has(String(item.status ?? '').toLowerCase()) ? 100 : itemCompletion(item)).filter((value) => value !== null);
  // An overall percentage only when every module has a number; otherwise the
  // share of modules done (partial work is not guessed).
  const overall = known.length === total ? Math.round(known.reduce((a, b) => a + b, 0) / total) : null;
  const doneShare = Math.round(((counts.done + counts.selfDone) / total) * 100);
  // Statuses and numbers are the worker's own account unless accepted.
  const head = zh
    ? `项目进度（${projectId}，状态和百分比由 worker 填写）：共 ${total} 个模块，已完成 ${counts.done}${counts.selfDone ? `、本地完成待验收 ${counts.selfDone}` : ''}、部分完成 ${counts.partial}、进行中 ${counts.active}${counts.blocked ? `、阻塞 ${counts.blocked}` : ''}${counts.other ? `、未开始或其他 ${counts.other}` : ''}；${overall !== null ? `整体约 ${overall}%` : `已完成模块占 ${doneShare}%`}`
    : `Project progress (${projectId}, statuses and numbers as the worker reports them): ${total} modules, ${counts.done} done${counts.selfDone ? `, ${counts.selfDone} done locally awaiting acceptance` : ''}, ${counts.partial} partly done, ${counts.active} in progress${counts.blocked ? `, ${counts.blocked} blocked` : ''}${counts.other ? `, ${counts.other} not started or other` : ''}; ${overall !== null ? `about ${overall}% overall` : `${doneShare}% of modules done`}`;
  const shown = lines.slice(0, 25);
  if (lines.length > shown.length) shown.push(zh ? `……另有 ${lines.length - shown.length} 个模块` : `… ${lines.length - shown.length} more modules`);
  return { lines: [head, ...shown], statuses };
}

export async function maybeSendProgressSummary(root, queue, task, options = {}, { reset = false, inRun = false } = {}) {
  const intervalMs = progressSummaryIntervalMs(options);
  if (!intervalMs || !options.progressNotifyCommand || !task?.source?.channel || !task?.source?.target) return { outcome: 'not_configured' };
  const ledgerFile = path.join(taskRuntimeDirFor(root, queue, task.id), 'progress_summary.json');
  // One sender at a time: the end of one run and the start of the next can
  // both find a summary due.
  return withFileMutex(`${ledgerFile}.lock`, { label: 'progress summary', timeoutMs: Math.min((options.progressNotifyTimeoutMs ?? 60_000) + 30_000, MAX_TIMER_MS) }, () => sendProgressSummaryIfDue(root, queue, task, options, intervalMs, ledgerFile, { reset, inRun })).catch(() => ({ outcome: 'busy' }));
}

async function sendProgressSummaryIfDue(root, queue, task, options, intervalMs, ledgerFile, { reset = false, inRun = false } = {}) {
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const ledger = await readJson(ledgerFile).catch(() => null);
  const now = Date.now();
  const lastMs = Date.parse(ledger?.lastSentAt ?? '');
  // The window starts when the task starts (again: a requeued, answered or
  // amended task's earlier runs were reported when they ended).
  if (reset || !Number.isFinite(lastMs)) {
    const started = await projectProgressForSummary(root, task, false).catch(() => null);
    await writeJson(ledgerFile, { version: 1, taskId: task.id, lastSentAt: new Date(now).toISOString(), sent: Number(ledger?.sent ?? 0) || 0, ...(started ? { itemStatuses: started.statuses } : {}) });
    return { outcome: 'started' };
  }
  if (now - lastMs < intervalMs) return { outcome: 'not_due' };
  // A failed send waits a few minutes before it is tried again (the command
  // may have delivered it and then failed).
  const lastAttemptMs = Date.parse(ledger?.lastFailedAt ?? '');
  if (Number.isFinite(lastAttemptMs) && now - lastAttemptMs < Math.min(intervalMs, 5 * 60 * 1000)) return { outcome: 'retry_later' };
  // Only while the task goes on (it is running or queued to continue).
  if (!await findTaskFile(root, queue, task.id, ['active', 'inbox']).catch(() => null)) return { outcome: 'task_finished' };
  const language = await installedQueueLanguage(root, queue, options.language ?? 'zh');
  const zh = language === 'zh';
  // Checkpoints written or updated in the window (newest first, at most 5).
  const checkpointsDir = path.join(dir, 'checkpoints');
  const recent = [];
  for (const file of await listJson(checkpointsDir).catch(() => [])) {
    const info = await stat(path.join(checkpointsDir, file)).catch(() => null);
    if (info && info.mtimeMs > lastMs) recent.push({ file, mtimeMs: info.mtimeMs });
  }
  recent.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const lines = [];
  for (const { file } of recent.slice(0, 5)) {
    const checkpoint = await readJson(path.join(checkpointsDir, file)).catch(() => null);
    if (!checkpoint) continue;
    const label = compactNotificationText(checkpoint.summary ?? '', 160) || (zh ? '（无摘要）' : '(no summary)');
    lines.push(`- ${checkpoint.checkpoint_id ?? path.basename(file, '.json')} ${checkpoint.status ?? ''}: ${label}`);
  }
  // Runs of this task that ended in the window (a run file is written when
  // its run ends), plus the one going on now.
  let runs = 0;
  for (const file of await listJson(queueSubdirFor(root, queue, 'runs')).catch(() => [])) {
    // Run files are <24-char stamp>_<task id>.json.
    if (file.slice(25, -5) !== task.id) continue;
    const info = await stat(path.join(queueSubdirFor(root, queue, 'runs'), file)).catch(() => null);
    if (info && info.mtimeMs > lastMs) runs += 1;
  }
  const state = await readJson(path.join(dir, 'current_state.json')).catch(() => null);
  // The milestone's goal says more than its id (cp7) to a person.
  const currentId = state?.plan?.current_milestone ?? null;
  const currentEntry = Array.isArray(state?.plan?.milestones) ? state.plan.milestones.find((entry) => entry?.id === currentId) : null;
  const milestone = compactNotificationText(currentEntry?.goal ?? '', 80) || null;
  const openItems = Array.isArray(state?.open_items)
    ? state.open_items.reduce((sum, entry) => sum + (Array.isArray(entry?.items) ? entry.items.length : 1) + (Number(entry?.more_items) || 0), 0) + (Number(state.more_open_reviews) || 0)
    : null;
  const minutes = Math.round((now - lastMs) / 60000);
  const project = await projectProgressForSummary(root, task, zh, ledger?.itemStatuses ?? {}).catch(() => null);
  const message = (zh ? [
    `Loop 进度汇报（过去 ${minutes} 分钟）`,
    `任务：${task.title}`,
    `完成 ${runs} 轮${inRun ? '（当前一轮进行中）' : ''}，更新 checkpoint ${recent.length} 个${milestone ? `；当前目标：${milestone}` : ''}${openItems !== null ? `；本轮开始时待处理意见 ${openItems} 条` : ''}`,
    ...(project ? project.lines : []),
    ...(lines.length ? ['最近进展：', ...lines] : ['这段时间没有新的 checkpoint。']),
    `task id：${task.id}`, `queue：${queue}`
  ] : [
    `Loop progress (last ${minutes} min)`,
    `Task: ${task.title}`,
    `${runs} run(s) finished${inRun ? ' (one in progress)' : ''}, ${recent.length} checkpoint(s) updated${milestone ? `; current goal: ${milestone}` : ''}${openItems !== null ? `; ${openItems} open finding(s) when this run started` : ''}`,
    ...(project ? project.lines : []),
    ...(lines.length ? ['Latest progress:', ...lines] : ['No new checkpoint in this period.']),
    `Task id: ${task.id}`, `Queue: ${queue}`
  ]).join('\n');
  const result = await runCommand(`${options.progressNotifyCommand} ${shellQuote(message)}`, {
    cwd: root,
    timeoutMs: Math.min(options.progressNotifyTimeoutMs ?? 60 * 1000, MAX_TIMER_MS),
    env: { ...process.env, LOOP_NOTIFICATION_SOURCE: JSON.stringify(task.source), LOOP_PROGRESS_EVENT: JSON.stringify({ phase: 'summary', status: 'progress_summary' }), LOOP_PROGRESS_TASK_ID: task.id, LOOP_PROGRESS_QUEUE: queue }
  });
  const sent = result.exitCode === 0;
  await writeJson(ledgerFile, sent
    ? { version: 1, taskId: task.id, lastSentAt: new Date(now).toISOString(), sent: Number(ledger?.sent ?? 0) + 1, lastMessage: message, ...(project ? { itemStatuses: project.statuses } : ledger?.itemStatuses ? { itemStatuses: ledger.itemStatuses } : {}) }
    : { ...ledger, lastFailedAt: new Date(now).toISOString(), lastFailure: result.exitCode });
  return { outcome: sent ? 'sent' : 'failed', exitCode: result.exitCode };
}

export async function notifyLiveQueueProgress(root, queue, task, event, options = {}, runId = null) {
  if (!options.progressNotifyCommand || !task?.source?.channel || !task?.source?.target) {
    return { outcome: 'not_configured' };
  }
  const key = `${event.phase}:${event.status}`;
  if (!LIVE_PROGRESS_MILESTONES.has(key)) return { outcome: 'not_a_milestone' };
  if (options.progressDetail !== true) {
    if (!LIVE_PROGRESS_ESSENTIAL.has(key)) return { outcome: 'not_a_milestone' };
    // A continuation run of the same task is not news; the summary covers it.
    if (key === 'queue:activated' && event.continuation === true) return { outcome: 'not_a_milestone' };
  }
  // Heartbeats restart at 1 for every dispatch attempt, so the attempt is
  // part of their key; otherwise a retry's heartbeats count as already sent.
  const detail = event.heartbeat !== undefined
    ? `${event.attempt ?? 0}-${event.heartbeat}`
    : event.checkpointFile !== undefined ? `${event.checkpointFile}${event.checkpointStatus ? `-${event.checkpointStatus}` : ''}`
      : event.attempt ?? event.commandIndex ?? event.checkpointId ?? '';
  const safeKey = sanitizeFileSegment(`${event.phase}-${event.status}-${detail}`);
  // Milestones are deduplicated per run: a requeued or continued task starts
  // a new run whose progress must be sent again.
  const ledgerDir = path.join(taskRuntimeDirFor(root, queue, task.id), 'progress_notifications');
  const runSuffix = runId ? `--run-${sanitizeFileSegment(runId).slice(0, 80)}` : '';
  const ledgerFile = path.join(ledgerDir, `${safeKey}${runSuffix}.json`);
  // Only a successful delivery suppresses a resend; a failed attempt is
  // recorded in the same file but leaves the milestone retryable.
  const previous = await readJson(ledgerFile).catch(() => null);
  if (previous?.outcome === 'sent') return { outcome: 'already_notified', file: path.relative(root, ledgerFile) };
  const message = liveProgressMessage(queue, task, event, await installedQueueLanguage(root, queue, options.language ?? 'zh'));
  const result = await runCommand(`${options.progressNotifyCommand} ${shellQuote(message)}`, {
    cwd: root,
    timeoutMs: Math.min(options.progressNotifyTimeoutMs ?? 60 * 1000, MAX_TIMER_MS),
    env: {
      ...process.env,
      LOOP_NOTIFICATION_SOURCE: JSON.stringify(task.source),
      LOOP_PROGRESS_EVENT: JSON.stringify(event),
      LOOP_PROGRESS_TASK_ID: task.id,
      LOOP_PROGRESS_QUEUE: queue
    }
  });
  await writeJson(ledgerFile, {
    version: 1,
    taskId: task.id,
    queue,
    event,
    message,
    attemptedAt: new Date().toISOString(),
    outcome: result.exitCode === 0 ? 'sent' : 'failed',
    exitCode: result.exitCode,
    stderr: trimTail(result.stderr, 1000)
  });
  return { outcome: result.exitCode === 0 ? 'sent' : 'failed', file: path.relative(root, ledgerFile) };
}
