// A read-only snapshot of how a workspace's loops actually run: where each
// run's time goes, how long queues sit idle between runs, how many runs and
// checkpoints each task takes, how finely project backlogs are cut, and how
// many notifications go out. It reads run records, task folders, scheduler
// state and project files; it never reads code, checkpoint bodies or
// conversation text, and every value passes through redaction.
import { readdir, readFile, stat } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redact } from './redaction.mjs';
import { runtimeQueueDir } from './runtime-layout.mjs';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const readJson = (file) => readFile(file, 'utf8').then((text) => JSON.parse(text)).catch(() => null);
const listDir = (dir) => readdir(dir).catch(() => []);
const listJson = async (dir) => (await listDir(dir)).filter((name) => name.endsWith('.json')).sort();
const ms = (value) => { const parsed = Date.parse(value ?? ''); return Number.isFinite(parsed) ? parsed : null; };
const seconds = (value) => (value == null ? null : Math.round(value / 100) / 10);

function stats(values) {
  const list = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (!list.length) return null;
  // Nearest rank: the smallest value with at least p% of values at or below it.
  const at = (p) => list[Math.min(list.length - 1, Math.max(0, Math.ceil((p / 100) * list.length) - 1))];
  return { n: list.length, avg: seconds(list.reduce((a, b) => a + b, 0) / list.length), p50: seconds(at(50)), p90: seconds(at(90)), max: seconds(list.at(-1)), total: seconds(list.reduce((a, b) => a + b, 0)) };
}

function countBy(items, key) {
  const out = {};
  for (const item of items) { const value = key(item) ?? 'unknown'; out[value] = (out[value] ?? 0) + 1; }
  return out;
}

const clip = (value, max) => {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
};

// Where a run's time went: from its recorded timings when present (0.16.20+),
// otherwise from its progress events.
function runPhases(run) {
  const start = ms(run.startedAt);
  const end = ms(run.finishedAt);
  const events = Array.isArray(run.progress) ? run.progress.filter((event) => event && typeof event === 'object') : [];
  const first = (predicate) => events.find(predicate);
  const last = (predicate) => [...events].reverse().find(predicate);
  const dispatchStart = ms(first((event) => event.phase === 'dispatch' && event.status === 'running')?.at);
  const dispatchEnd = ms(last((event) => event.phase === 'dispatch' && ['passed', 'failed', 'needs_human_action', 'interrupted'].includes(event.status))?.at);
  const planned = ms(last((event) => event.phase === 'planning')?.at);
  const reviewed = ms(last((event) => event.phase === 'acceptance' && event.status === 'reviewed')?.at);
  const phases = {
    total: start !== null && end !== null ? end - start : null,
    beforeWorker: start !== null && dispatchStart !== null ? dispatchStart - start : null,
    worker: dispatchStart !== null && dispatchEnd !== null ? dispatchEnd - dispatchStart : null,
    afterWorker: dispatchEnd !== null && end !== null ? end - dispatchEnd : null,
    // A run that never reached the worker (lease lost, preflight, superseded)
    // is all runner time.
    ...(dispatchStart === null && start !== null && end !== null ? { beforeWorker: end - start } : {}),
    planning: start !== null && planned !== null ? planned - start : null,
    acceptance: dispatchEnd !== null && reviewed !== null ? reviewed - dispatchEnd : null,
    // Work the runner did after recording the run's end (notifications,
    // relay): timings.totalMs is taken after it (0.16.20+).
    afterRecord: Number.isFinite(run.timings?.totalMs) && start !== null && end !== null ? Math.max(0, run.timings.totalMs - (end - start)) : null
  };
  if (run.timings?.phases && typeof run.timings.phases === 'object') {
    for (const [name, value] of Object.entries(run.timings.phases)) if (Number.isFinite(value)) phases[`timed_${name}`] = value;
    // The worker's own time, without retry waits and the reviews between
    // retries (which the events span); the rest of the run is the runner's.
    if (Number.isFinite(run.timings.phases.dispatch) && phases.total !== null) {
      phases.worker = run.timings.phases.dispatch;
      phases.afterWorker = Math.max(0, phases.total - (phases.beforeWorker ?? 0) - phases.worker);
    }
    if (Number.isFinite(run.timings.progressNotifications?.ms)) phases.timed_notifications = run.timings.progressNotifications.ms;
  }
  return phases;
}

async function taskSummary(root, queue, taskId, { text, handoffLimit, unboundProjectHandoffLimit }) {
  const dir = path.join(root, 'runtime/loops', queue, 'tasks', taskId);
  const checkpoints = (await listJson(path.join(dir, 'checkpoints'))).length;
  const reviews = (await listJson(path.join(dir, 'reviews'))).length;
  // Ledger files (one per notification attempted). Older workspaces can hold
  // hundreds of thousands: only the first 500 are opened to count sends.
  const ledgers = await listJson(path.join(dir, 'progress_notifications'));
  let notifications = 0;
  for (const name of ledgers.slice(0, 500)) {
    if ((await readJson(path.join(dir, 'progress_notifications', name)))?.outcome === 'sent') notifications += 1;
  }
  if (ledgers.length > 500) notifications += ledgers.length - 500;
  const summaries = Number((await readJson(path.join(dir, 'progress_summary.json')))?.sent ?? 0) || 0;
  const amendments = (await listJson(path.join(dir, 'amendments'))).length;
  let location = null; let task = null;
  for (const subdir of ['active', 'inbox', 'waiting', 'done', 'failed', 'canceled']) {
    task = await readJson(path.join(root, 'runtime/loops', queue, subdir, `${taskId}.json`));
    if (task) { location = subdir; break; }
  }
  const currentState = await stat(path.join(dir, 'current_state.json')).catch(() => null);
  const handoffs = Number.isSafeInteger(task?.contextHandoffCount) && task.contextHandoffCount >= 0 ? task.contextHandoffCount : 0;
  // Only where the runner applies the unbound limit: a project whose backlog
  // relay runs on this queue (autostart, with a backlog file).
  // (and only for a task from a full conversation source, as in the runner)
  const fullSource = Boolean(task?.source?.channel && task.source.target && task.source.account && task.source.message_id);
  const spec = fullSource && task?.projectId && !task?.backlogItemId && !task?.itemReview && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(String(task.projectId))
    ? await readJson(path.join(root, 'configs', 'loops', 'projects', `${task.projectId}.json`)) : null;
  // ...and an in-progress acceptance ledger (a relative path in the workspace).
  const ledgerPath = spec?.acceptanceLedger ?? spec?.ledger ?? spec?.terminalContract;
  const ledger = typeof ledgerPath === 'string' && !path.isAbsolute(ledgerPath) && !ledgerPath.split(/[\\/]/).includes('..')
    ? await readJson(path.join(root, ledgerPath)) : null;
  const relayProject = Boolean(spec && (spec.backlogSource ?? spec.authoritativeBacklog)
    && Array.isArray(spec.queues) && spec.queues.some((entry) => entry?.queue === queue && entry.autostart === true)
    && ['in_progress', 'ongoing'].includes(ledger?.status) && ledger?.terminalState?.accepted !== true && ledger?.terminalAccepted !== true);
  const handoffSignal = relayProject && handoffs >= Math.max(1, unboundProjectHandoffLimit - 1)
    ? 'unbound_project_handoffs'
    : handoffs >= Math.max(2, Math.ceil(handoffLimit * 0.7)) ? 'approaching_handoff_limit' : null;
  return {
    taskId,
    ...(text ? { title: clip(task?.title, 80) } : {}),
    location,
    status: task?.status ?? null,
    scope: task?.taskScope ?? null,
    projectId: task?.projectId ?? null,
    backlogItemId: task?.backlogItemId ?? null,
    itemReview: task?.itemReview ? { project: task.itemReview.project, item: task.itemReview.item } : null,
    relay: /^\[project-relay:/.test(String(task?.body ?? '')),
    revisionOf: task?.revisionOf ?? null,
    projectContinuationCount: task?.projectContinuationCount ?? 0,
    contextHandoffCount: handoffs,
    contextHandoffLimit: handoffLimit,
    unboundProjectHandoffLimit,
    handoffSignal,
    checkpoints,
    reviews,
    amendments,
    progressNotificationsSent: notifications,
    progressSummariesSent: summaries,
    currentStateBytes: currentState?.size ?? null
  };
}

async function queueSnapshot(root, queue, { runs: runLimit, text }) {
  const base = path.join(root, 'runtime/loops', queue);
  const config = await readJson(path.join(root, 'configs/loops/queues', `${queue}.json`));
  const local = await readJson(path.join(root, 'configs/loops/queues', `${queue}.local.json`));
  const configuredHandoffs = config?.retry?.maxContextHandoffs;
  const handoffLimit = Number.isSafeInteger(configuredHandoffs) && configuredHandoffs > 0 ? configuredHandoffs : 10;
  const configuredUnbound = local?.retry?.maxUnboundProjectHandoffs ?? config?.retry?.maxUnboundProjectHandoffs;
  const unboundProjectHandoffLimit = Number.isSafeInteger(configuredUnbound) && configuredUnbound > 0 ? configuredUnbound : 3;
  const counts = {};
  for (const subdir of ['inbox', 'active', 'waiting', 'done', 'failed', 'canceled']) counts[subdir] = (await listJson(path.join(base, subdir))).length;
  const runFiles = (await listJson(path.join(base, 'runs'))).slice(-runLimit);
  const runs = [];
  let skippedRuns = 0;
  for (const file of runFiles) {
    const run = await readJson(path.join(base, 'runs', file));
    if (!run || typeof run !== 'object' || Array.isArray(run)) { skippedRuns += 1; continue; }
    try {
    runs.push({
      runId: run.runId ?? file.replace(/\.json$/, ''),
      taskId: typeof run.taskId === 'string' && /^[^/\\]+$/.test(run.taskId) && run.taskId !== '..' ? run.taskId : null,
      startedAt: run.startedAt ?? null,
      finishedAt: run.finishedAt ?? null,
      status: run.status ?? null,
      outcome: run.finalJudgement?.outcome ?? null,
      dispatchAttempts: Array.isArray(run.dispatchAttempts) ? run.dispatchAttempts.length : null,
      exitCode: run.dispatch?.exitCode ?? null,
      checkpointCount: run.checkpoints?.count ?? run.timings?.checkpoints ?? null,
      reviewedCheckpoints: run.acceptanceReviews?.count ?? null,
      progressEvents: Array.isArray(run.progress) ? run.progress.length : null,
      progressNotifications: run.timings?.progressNotifications ?? null,
      hasTimings: Boolean(run.timings && typeof run.timings === 'object'),
      phasesMs: runPhases(run),
      ...(text ? { reason: clip(run.finalJudgement?.reasons?.[0], 160) } : {})
    });
    } catch { skippedRuns += 1; }
  }
  runs.sort((a, b) => (ms(a.startedAt) ?? 0) - (ms(b.startedAt) ?? 0));
  // Idle time between one run's end and the next run's start.
  const gaps = [];
  for (let i = 1; i < runs.length; i += 1) {
    const finished = ms(runs[i - 1].finishedAt);
    const end = finished === null ? null : finished + (runs[i - 1].phasesMs.afterRecord ?? 0);
    const start = ms(runs[i].startedAt);
    const prev = runs[i - 1];
    // Before 0.16.20 the runner sent every live progress event (one per
    // checkpoint the task had, each run) after recording the run, while it
    // still held the queue: that time shows up here as a gap. A run without
    // recorded timings and with many events is counted as notification time.
    // Only after a run that went on by itself (a waiting, blocked or failed
    // run's gap is a wait for a person or a backoff), and only at 1-30 s per
    // event (faster sends hid nothing), minus the scheduler's minute.
    const gapMs = end !== null && start !== null ? Math.max(0, start - end) : null;
    const perEvent = gapMs !== null && prev.progressEvents ? gapMs / 1000 / prev.progressEvents : null;
    const wentOn = ['project_in_progress', 'runtime_interrupted', 'completed', 'ready_to_apply'].includes(prev.outcome ?? prev.status);
    const notificationBacklog = !prev.hasTimings && wentOn && (prev.progressEvents ?? 0) >= 100 && perEvent !== null && perEvent >= 1 && perEvent <= 30;
    if (gapMs !== null) gaps.push({ ms: gapMs, after: prev.outcome ?? prev.status, sameTask: prev.taskId === runs[i].taskId, notificationBacklog, notificationMs: notificationBacklog ? Math.max(0, gapMs - 90_000) : 0, prevEvents: prev.progressEvents ?? null });
  }
  const phaseNames = [...new Set(runs.flatMap((run) => Object.keys(run.phasesMs)))];
  const phaseStats = Object.fromEntries(phaseNames.map((name) => [name, stats(runs.map((run) => run.phasesMs[name]))]));
  const byTask = new Map();
  for (const run of runs) { if (!run.taskId) continue; const entry = byTask.get(run.taskId) ?? []; entry.push(run); byTask.set(run.taskId, entry); }
  const tasks = [];
  for (const [taskId, list] of byTask) {
    const summary = await taskSummary(root, queue, taskId, { text, handoffLimit, unboundProjectHandoffLimit });
    tasks.push({
      ...summary,
      runsInWindow: list.length,
      firstRunAt: list[0].startedAt,
      lastRunAt: list.at(-1).finishedAt,
      spanSec: ms(list.at(-1).finishedAt) !== null && ms(list[0].startedAt) !== null ? seconds(ms(list.at(-1).finishedAt) - ms(list[0].startedAt)) : null,
      workerSec: seconds(list.reduce((sum, run) => sum + (run.phasesMs.worker ?? 0), 0)),
      overheadSec: seconds(list.reduce((sum, run) => sum + (run.phasesMs.beforeWorker ?? 0) + (run.phasesMs.afterWorker ?? 0) + (run.phasesMs.afterRecord ?? 0), 0)),
      outcomes: countBy(list, (run) => run.outcome ?? run.status)
    });
  }
  const workerTotal = runs.reduce((sum, run) => sum + (run.phasesMs.worker ?? 0), 0);
  const overheadTotal = runs.reduce((sum, run) => sum + (run.phasesMs.beforeWorker ?? 0) + (run.phasesMs.afterWorker ?? 0) + (run.phasesMs.afterRecord ?? 0), 0);
  const gapTotal = gaps.reduce((sum, gap) => sum + gap.ms, 0);
  const backlogGaps = gaps.filter((gap) => gap.notificationBacklog);
  const backlogTotal = backlogGaps.reduce((sum, gap) => sum + gap.notificationMs, 0);
  return {
    queue,
    counts,
    config: config ? redact(config) : null,
    scheduler: await readJson(path.join(base, 'scheduler', 'state.json')),
    // How long ago the scheduler last finished a tick. It is written after a
    // tick's run, so it also grows while a long run is going (and stops while
    // the queue is paused); much longer than a run means the timer stopped.
    schedulerHeartbeatAgeSec: await readJson(path.join(base, 'scheduler', 'state.json')).then((state) => ms(state?.generatedAt) === null ? null : seconds(Date.now() - ms(state.generatedAt))),
    pause: await readJson(path.join(base, 'pause.json')),
    summary: {
      runs: runs.length,
      skippedRuns,
      tasks: tasks.length,
      window: runs.length ? { from: runs[0].startedAt, to: runs.at(-1).finishedAt } : null,
      runsPerTask: stats(tasks.map((task) => task.runsInWindow * 1000)),
      checkpointsPerTask: stats(tasks.map((task) => task.checkpoints * 1000)),
      phasesSec: phaseStats,
      idleGapsSec: stats(gaps.map((gap) => gap.ms)),
      // Gaps after a pre-0.16.20 run with many progress events, and the time
      // per event they imply (a steady value points at notification sends).
      gapsAfterProgressBacklogSec: stats(backlogGaps.map((gap) => gap.ms)),
      secondsPerProgressEventInThoseGaps: stats(backlogGaps.filter((gap) => gap.prevEvents).map((gap) => gap.ms / gap.prevEvents)),
      idleGapsByPreviousOutcome: Object.fromEntries(Object.entries(countBy(gaps, (gap) => gap.after)).map(([outcome]) => [outcome, stats(gaps.filter((gap) => (gap.after ?? 'unknown') === outcome).map((gap) => gap.ms))])),
      // Of the wall-clock time from the first run to the last: the worker's
      // own time, the runner's fixed work around it, and idle time between runs.
      share: (() => {
        const all = workerTotal + overheadTotal + gapTotal;
        return all ? {
          worker: Math.round((workerTotal / all) * 100),
          runnerOverhead: Math.round((overheadTotal / all) * 100),
          likelyProgressNotifications: Math.round((backlogTotal / all) * 100),
          idleBetweenRuns: Math.round(((gapTotal - backlogTotal) / all) * 100)
        } : null;
      })(),
      outcomes: countBy(runs, (run) => run.outcome ?? run.status),
      progressNotificationsSent: tasks.reduce((sum, task) => sum + task.progressNotificationsSent, 0),
      progressSummariesSent: tasks.reduce((sum, task) => sum + task.progressSummariesSent, 0)
    },
    tasks,
    runs
  };
}

async function projectSnapshot(root, file, { text }) {
  const spec = await readJson(path.join(root, 'configs/loops/projects', file));
  if (!spec) return null;
  const project = spec.project ?? file.replace(/\.json$/, '');
  const backlogPath = spec.backlogSource ?? spec.authoritativeBacklog ?? null;
  const backlog = backlogPath ? await readJson(path.resolve(root, backlogPath)) : null;
  const items = Array.isArray(backlog?.items) ? backlog.items : Array.isArray(backlog?.tasks) ? backlog.tasks : [];
  const runtime = path.join(root, 'runtime/loops/projects', String(project));
  const reviews = [];
  for (const name of await listJson(path.join(runtime, 'item-reviews'))) {
    const state = await readJson(path.join(runtime, 'item-reviews', name));
    if (state?.item) reviews.push({ item: state.item, state: state.state ?? null, submissions: Array.isArray(state.submissions) ? state.submissions.length : 0 });
  }
  const reconciliation = await readJson(path.join(runtime, 'reconciliation.json'));
  return {
    project,
    queues: (Array.isArray(spec.queues) ? spec.queues : []).map((entry) => entry?.queue).filter(Boolean),
    relay: { statusReconciliation: spec.relayStatusReconciliation === true },
    backlog: backlogPath ? {
      file: backlogPath,
      items: items.length,
      byStatus: countBy(items, (item) => String(item?.status ?? 'none')),
      autoRun: items.filter((item) => item?.autoRun === true).length,
      localOnly: items.filter((item) => item?.scope === 'local_only').length,
      // How big items are written: a rough sense of granularity.
      taskTextChars: stats(items.map((item) => String(item?.task ?? item?.goal ?? item?.title ?? '').length * 1000)),
      ...(text ? { sample: items.slice(0, 15).map((item) => ({ id: item?.id ?? null, status: item?.status ?? null, title: clip(item?.title, 80) })) } : {})
    } : null,
    itemReviews: { count: reviews.length, byState: countBy(reviews, (review) => review.state), submissions: reviews.reduce((sum, review) => sum + review.submissions, 0) },
    reconciliation: reconciliation ? { pending: Array.isArray(reconciliation.pending) ? reconciliation.pending.length : 0, receipts: Array.isArray(reconciliation.receipts) ? reconciliation.receipts.length : 0 } : null
  };
}

// Whether this user's systemd manager outlives their login (Linux): the
// scheduler's user timer stops after a reboot or logout without it.
async function userLinger() {
  if (process.platform !== 'linux') return null;
  const { execFile } = await import('node:child_process');
  let user; try { user = os.userInfo().username; } catch { return null; }
  return new Promise((resolve) => {
    // Without --value (older systemd prints "Linger=yes"); logind does not
    // know a user who is neither logged in nor lingering (lingering off).
    execFile('loginctl', ['show-user', user, '--property=Linger'], { timeout: 5000 }, (error, stdout, stderr) => {
      if (error) { resolve(/not logged in or lingering/i.test(String(stderr ?? '')) ? 'no' : null); return; }
      const value = String(stdout ?? '').trim().replace(/^Linger=/, '');
      resolve(value === 'yes' || value === 'no' ? value : null);
    });
  });
}

export async function diagnosticSnapshot(root, options = {}) {
  const runs = Number.isInteger(options.runs) && options.runs > 0 ? options.runs : 300;
  const text = options.text !== false;
  const loopsDir = path.join(root, 'runtime/loops');
  const queueNames = options.queue ? [options.queue] : (await listDir(loopsDir)).filter((name) => !name.startsWith('.') && runtimeQueueDir(name, loopsDir)).sort();
  const queues = [];
  for (const queue of queueNames) {
    const info = await stat(path.join(root, 'runtime/loops', queue)).catch(() => null);
    if (!info?.isDirectory()) continue;
    // A queue folder whose records cannot be read is reported, not fatal.
    queues.push(await queueSnapshot(root, queue, { runs, text }).catch((error) => ({ queue, error: String(error?.message ?? error) })));
  }
  const projects = [];
  for (const file of await listJson(path.join(root, 'configs/loops/projects'))) {
    const project = await projectSnapshot(root, file, { text }).catch(() => null);
    if (project) projects.push(project);
  }
  return redact({
    version: 1,
    kind: 'loop-engineering-diagnostic-snapshot',
    generatedAt: new Date().toISOString(),
    loopEngineering: pkg.version,
    node: process.version,
    platform: `${process.platform} ${os.release()} ${process.arch}`,
    cpus: os.cpus().length,
    linger: await userLinger().catch(() => null),
    options: { runs, text, queue: options.queue ?? null },
    note: 'Times are in seconds. share = worker time / runner overhead around it (including notifications after a run is recorded, from 0.16.20) / likely progress notifications (before 0.16.20: gaps after a run that went on by itself with many progress events, at 1-30 s per event) / other idle time between runs (waits for a person, backoff, nothing queued, the queue paused). No code, checkpoint bodies or conversation text are included.',
    queues,
    projects
  });
}
