// Change requests: draft, confirm and apply.
import { createHash, randomUUID } from 'node:crypto';
import { chmod, copyFile, lstat, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { renameSynced, writeFileSynced } from '../durable-file.mjs';
import { withFileMutex } from '../file-mutex.mjs';
import { exists, listJson, normalizeLoopId, readJson, safeRelativePath, writeJson } from './base.mjs';
import { ensureQueueDirs, findQueueTask, queueSubdirFor } from './queue-files.mjs';
import { acquireQueueLock, releaseQueueLock } from './queue-lock.mjs';
import {
  CHANGE_PROPOSAL_FILE, changeDir, changeFilePath, changeView, listChangeRecords, normalizeProjectId,
  projectConfigPathFor, readChangeRecord, readProjectReconciliation, recordedPath, RELAY_TASK_SUBDIRS
} from './project-store.mjs';
import { queueStatus, targetRuntimeIds } from './queue-status.mjs';
import { enqueueTask, taskSourceFromOptions, taskSourceOptions } from './queue-store.mjs';
import { queueCancel, queueRequeue } from './queue-ops.mjs';
import { appendActiveTaskAmendment, sameConversation } from './amendments.mjs';
import { loopWorkerEnvironment, projectReconcile, validateProjectSpec } from './project.mjs';

// Read each queue task file once so the relay checks of one scheduler pass
// can share it instead of rescanning every directory.
export async function relayTaskSnapshot(root, queue, subdirs = RELAY_TASK_SUBDIRS, { tolerant = false } = {}) {
  // tolerant: an unreadable file is skipped, and a task that moved during the
  // listing restarts it (skipping a moving task would hide it from every
  // folder: a running item task could then be started again).
  if (tolerant) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      // The last attempt skips a file that is still missing (a dangling link):
      // it is not a task in transit.
      const lastAttempt = attempt === 4;
      const snapshot = {};
      let moved = false;
      for (const subdir of subdirs) {
        const dir = queueSubdirFor(root, queue, subdir);
        snapshot[subdir] = [];
        for (const file of await listJson(dir)) {
          try {
            snapshot[subdir].push(await readJson(path.join(dir, file)));
          } catch (error) {
            if (error?.code === 'ENOENT' && !lastAttempt) { moved = true; break; }
          }
        }
        if (moved) break;
      }
      if (!moved) return snapshot;
    }
  }
  const snapshot = {};
  for (const subdir of subdirs) {
    const dir = queueSubdirFor(root, queue, subdir);
    snapshot[subdir] = [];
    for (const file of await listJson(dir)) snapshot[subdir].push(await readJson(path.join(dir, file)));
  }
  return snapshot;
}

export const RELAY_COMPLETE_STATUSES = new Set(['accepted', 'complete', 'completed', 'done', 'phase_complete']);

const CHANGE_MODIFIABLE_FIELDS = new Set(['title', 'task', 'acceptance', 'dependsOn', 'goal', 'remaining', 'notes']);
const CHANGE_DONE_STATUSES = new Set(['accepted', 'complete', 'completed', 'done', 'phase_complete', 'satisfied']);

const changeMarker = (project, id) => `[change-request:${project}/${id}]`;

async function writeChangeRecord(root, record) {
  await writeJson(changeFilePath(root, record.project, record.id), { ...record, updatedAt: new Date().toISOString() });
}

// The project and the queue its change work runs on (the relay queue, else
// the project's only queue, else --queue).
async function changeProjectContext(root, project, queue, { recovering = false } = {}) {
  project = normalizeProjectId(project);
  const spec = await readJson(projectConfigPathFor(root, project));
  validateProjectSpec(spec);
  const queues = spec.queues.map((entry) => entry.queue);
  const relay = spec.queues.filter((entry) => entry.autostart === true).map((entry) => entry.queue);
  // A queue that is not the project's (a chat's own queue) is not meant.
  const named = queue ? normalizeLoopId(queue) : null;
  const chosen = named && queues.includes(named) ? named : relay.length === 1 ? relay[0] : queues.length === 1 ? queues[0] : named;
  if (!chosen || !queues.includes(chosen)) {
    if (recovering) return { project, spec, queue: null };
    throw new Error(`Project ${project} runs on several queues (${queues.join(', ')}): name one with --queue.`);
  }
  return { project, spec, queue: chosen };
}

// Tasks working on the project's items now (queued, running or waiting).
async function projectItemTasksGoing(root, project, spec) {
  const going = [];
  for (const queue of spec.queues.map((entry) => entry.queue)) {
    for (const subdir of ['inbox', 'active', 'waiting']) {
      for (const file of await listJson(queueSubdirFor(root, queue, subdir)).catch(() => [])) {
        const task = await readJson(path.join(queueSubdirFor(root, queue, subdir), file)).catch(() => null);
        if (task?.projectId === project && typeof task.backlogItemId === 'string' && !task.itemReview) going.push({ queue, subdir, task });
      }
    }
  }
  return going;
}

function changeDraftRules(project, record, spec, going) {
  const prd = typeof spec.prdFile === 'string' && spec.prdFile.trim() ? spec.prdFile : null;
  return [
    `# Change request ${record.id}: ${project}`,
    '',
    'A person asked to change the project (the request is in the change record). Turn it into a proposal that a person confirms before anything changes. Read the request, the PRD, the backlog and the acceptance record; change none of them.',
    '',
    `- PRD: ${prd ?? 'the project\'s PRD (a Markdown or text document in the project; name it in prd.file)'}`,
    `- Backlog: ${spec.backlogSource ?? spec.authoritativeBacklog ?? '(the project config\'s embedded backlog)'}`,
    `- Acceptance record: ${spec.acceptanceLedger ?? spec.ledger ?? spec.terminalContract ?? '(none)'}`,
    `- Items a task is working on now: ${going.length ? [...new Set(going.map(({ task }) => task.backlogItemId))].join(', ') : 'none'}`,
    '',
    'Write one JSON file:',
    '',
    '```json',
    `{ "version": 1, "project": "${project}", "changeId": "${record.id}", "summary": "<one paragraph: what changes and why>",`,
    '  "prd": { "file": "<path of the PRD>", "content": "<the whole PRD after the change>" },',
    '  "add": [ <new backlog items> ],',
    '  "modify": [ { "id": "<existing item>", "set": { "task": "...", "acceptance": ["..."] } } ],',
    '  "cancel": [ { "id": "<existing item>", "reason": "..." } ],',
    '  "running": [ { "id": "<item a task is working on>", "amendment": "<the extra requirement for that task>" } ],',
    '  "notes": [ "<open questions for the person>" ] }',
    '```',
    '',
    'Rules:',
    '',
    '- `prd.content` is the full new text, not a patch: keep everything the change does not touch. Use `"prd": null` when the PRD does not change.',
    '- New items: ids that are not in the backlog yet; `title`, `task` (what to do and what done means), `acceptance` (checks) and `dependsOn`.',
    '  - Work that can be done and checked inside this workspace alone: `"status": "ready", "autoRun": true, "scope": "local_only", "externalActionsAllowed": false, "humanGateRequired": false`.',
    '  - Work that needs accounts, keys, a live system, a release or a decision outside the workspace: `"status": "blocked", "autoRun": false, "humanGateRequired": true`, and say in `task` what is needed.',
    '- `modify` changes only items that are not done yet, and only `title`, `task`, `acceptance`, `dependsOn`, `goal`, `remaining` or `notes`; never `status` or the flags (`scope`, `autoRun`, `externalActionsAllowed`, `humanGateRequired`). To change those, cancel the item and add a new one.',
    '- A change to an item that is already done is a new item that depends on it (for example `<id>-CR1`), not a modification.',
    '- `cancel` only items that are not done yet.',
    '- `running`: for each item a task is working on now that the change affects, the extra requirement that task receives.',
    '- When the request is unclear, propose what is clear and put the questions in `notes`.',
    ''
  ].join('\n');
}

async function enqueueChangeDraft(root, { project, spec, queue, record, feedback = null, previousProposal = null, recover = false }) {
  // Recover against the original queue, including a queue since removed
  // from the project. Older records did not persist the destination.
  let published = null;
  if (recover) {
    const queues = record.draftQueue ? [normalizeLoopId(record.draftQueue)] : await targetRuntimeIds(root, {});
    for (const name of queues) {
      const snapshot = await relayTaskSnapshot(root, name);
      for (const task of Object.values(snapshot).flat()) {
        if (task.changeRequest?.project !== project || task.changeRequest.id !== record.id) continue;
        if (published || task.queue !== name) throw new Error('Conflicting draft registration for ' + record.id + '.');
        published = task;
      }
    }
    // Generate the expected body with the queue used at publication.
    // Without a publication, persist the chosen queue before retrying.
    if (published) queue = published.queue;
    else {
      if (spec.queues.some(entry => entry.queue === record.draftQueue)) queue = record.draftQueue;
      if (!queue) throw new Error(`Project ${project} needs a queue for ${record.id}: name one with --queue.`);
      if (record.draftQueue !== queue) {
        record.draftQueue = queue;
        await writeChangeRecord(root, record);
      }
    }
  }
  const rulesFile = path.join(changeDir(root, project), `${record.id}.rules.md`);
  await mkdir(path.dirname(rulesFile), { recursive: true });
  const relative = (file) => recordedPath(path.relative(root, file));
  const body = [
    changeMarker(project, record.id),
    `Draft change request ${record.id} for project ${project}, for a person to confirm.`,
    `Read the request in ${relative(changeFilePath(root, project, record.id))} and the rules in ${relative(rulesFile)}.`,
    ...(feedback ? [`This is a revision: start from the earlier proposal ${previousProposal ?? '(see the change record)'} and apply the person's feedback in the change record's last revision.`] : []),
    `Write the proposal only to ${CHANGE_PROPOSAL_FILE} in this task's runtime folder (LOOP_TASK_RUNTIME_DIR, that is runtime/loops/${queue}/tasks/<this task id>/ under the workspace). Leave every project file as it is.`,
    `In the final summary, list what the proposal adds, modifies and drops, the running items it affects and any open questions. Then say how to answer: reply LOOP CR ${project}:${record.id} confirm to apply it, LOOP CR ${project}:${record.id} revise <what to change> to redraft it, or LOOP CR ${project}:${record.id} cancel to drop it.`
  ].join('\n');
  const registration = task => ({
    taskId: task.id, queue: task.queue, bodySha256: createHash('sha256').update(body).digest('hex'),
    at: task.enqueuedAt, rules: relative(rulesFile)
  });
  if (published) {
    if (published.body !== body || published.source?.message_id !== record.source.message_id ||
        !sameConversation(published, taskSourceOptions(record.source))) {
      throw new Error('Conflicting draft registration for ' + record.id + '. Check its change record before retrying.');
    }
    return registration(published);
  }
  const going = await projectItemTasksGoing(root, project, spec);
  await writeFile(rulesFile, changeDraftRules(project, record, spec, going));
  const { task } = await enqueueTask(root, {
    queue,
    title: `Draft change ${record.id} for ${project}`,
    task: body,
    taskScope: 'scoped_task',
    changeRequest: { project, id: record.id },
    ...(record.source ? taskSourceOptions(record.source) : {})
  });
  return registration(task);
}

async function changeLocked(root, project, fn) {
  await mkdir(changeDir(root, project), { recursive: true });
  return withFileMutex(path.join(changeDir(root, project), '.lock'), { label: 'project change', timeoutMs: 30_000 }, fn);
}

export async function projectChangeRequest(root, options = {}) {
  const request = String(options.request ?? '').trim();
  if (!request) throw new Error('project-change needs --request "<what the client asks for>".');
  if (loopWorkerEnvironment()) throw new Error('Change requests come from a person, not from a loop worker.');
  const project = normalizeProjectId(options.project);
  const source = taskSourceFromOptions(options);
  return changeLocked(root, project, async () => {
    const existing = await listChangeRecords(root, project);
    // Change requests route before ordinary queue receipts. The project
    // lock serializes retries even when the chat and project queues differ.
    const prior = source?.message_id?.trim() && source.channel?.trim() && source.target?.trim() && source.account?.trim()
      ? existing.find(item => item.source?.message_id === source.message_id && sameConversation(item, options)) : null;
    if (prior?.draftTask) {
      return { project, id: prior.id, status: prior.status, queue: prior.draftTask.queue, draftTaskId: prior.draftTask.taskId, duplicate: true };
    }
    if (prior && (prior.status !== 'drafting' || prior.revisions?.length)) {
      throw new Error('Incomplete draft registration for ' + prior.id + '. Check its change record before retrying.');
    }
    // A receipt identifies an existing request independently of today's
    // routing. An incomplete registration may also have a published draft.
    const { spec, queue } = await changeProjectContext(root, project, options.queue, { recovering: Boolean(prior) });
    const next = existing.reduce((max, record) => Math.max(max, Number(record.id.slice(3)) || 0), 0) + 1;
    const record = prior ?? {
      version: 1, project, id: `CR-${String(next).padStart(3, '0')}`, request, requestedAt: new Date().toISOString(),
      source: source?.channel ? source : null, status: 'drafting', draftQueue: queue, revisions: [], amendments: []
    };
    if (!prior) await writeChangeRecord(root, record);
    record.draftTask = await enqueueChangeDraft(root, { project, spec, queue, record, recover: Boolean(prior) });
    await writeChangeRecord(root, record);
    return { project, id: record.id, status: 'drafting', queue: record.draftTask.queue, draftTaskId: record.draftTask.taskId, file: recordedPath(path.relative(root, changeFilePath(root, project, record.id))) };
  });
}

// The change's own conversation decides it; the CLI is the owner. A loop
// worker never does (as with item decisions): it would be deciding its own
// project's scope.
function changeDecisionRefusal(record, options) {
  if (loopWorkerEnvironment()) return 'Change requests are decided by a person, not from a loop worker.';
  if (!options.sourceChannel) return null;
  if (!record.source) return 'This change was requested at the terminal; decide it there (project-change).';
  if (!sameConversation({ source: record.source }, options)) return 'This change was requested in another conversation; answer it there.';
  return null;
}

export async function projectChangeRevise(root, options = {}) {
  const feedback = String(options.feedback ?? options.revise ?? '').trim();
  if (!feedback) throw new Error('Say what to change in the proposal.');
  const { project, spec } = await changeProjectContext(root, options.project, options.queue);
  return changeLocked(root, project, async () => {
    const record = await readChangeRecord(root, project, String(options.id));
    const refusal = changeDecisionRefusal(record, options);
    if (refusal) throw new Error(refusal);
    const view = await changeView(root, record);
    if (!['proposed', 'draft_failed'].includes(view.phase)) throw new Error(`${record.id} is ${view.phase}; only a drafted proposal can be revised.`);
    record.revisions = [...(record.revisions ?? []), { at: new Date().toISOString(), feedback, previousDraftTask: record.draftTask?.taskId ?? null, previousProposal: view.proposalFile }];
    await writeChangeRecord(root, record);
    record.draftTask = await enqueueChangeDraft(root, { project, spec, queue: record.draftTask?.queue ?? (await changeProjectContext(root, project, options.queue)).queue, record, feedback, previousProposal: view.proposalFile });
    await writeChangeRecord(root, record);
    return { project, id: record.id, status: 'drafting', draftTaskId: record.draftTask.taskId, revision: record.revisions.length };
  });
}

// Amendments sent (and withdrawn) by the project's resolved change requests:
// applied, or canceled/failed with the confirmation fully undone. They need
// no project change of their own. A change still waiting to apply, or one
// whose files were left part-written, keeps its amendments pending.
function changeResolved(record) {
  if (record.status === 'applied') return true;
  return ['canceled', 'failed'].includes(record.status) && Boolean(record.undone) && !record.undone.skipped && !record.filesNotRestored?.length;
}

async function changeAmendmentKeys(root, project, extra = []) {
  const keys = new Set(extra.map((entry) => `${entry.taskId}#${entry.sequence}`));
  for (const other of await listChangeRecords(root, project).catch(() => [])) {
    if (!changeResolved(other)) continue;
    for (const entry of [...(other.amendments ?? []), ...(other.withdrawnAmendments ?? [])]) keys.add(`${entry.taskId}#${entry.sequence}`);
  }
  return keys;
}

// The file a write to rel lands on, following links: refused outside the
// workspace or when the file has other names (a hard link).
async function changeWriteTarget(root, rel) {
  const realRoot = await realpath(root).catch(() => path.resolve(root));
  const file = path.join(root, ...rel.split('/'));
  let target = await realpath(file).catch(() => null);
  if (!target && (await lstat(file).catch(() => null))?.isSymbolicLink()) return { error: `${rel} is a link that leads nowhere` };
  if (!target) {
    // A new file: its nearest existing directory decides where it lands.
    let dir = path.dirname(file);
    const rest = [path.basename(file)];
    while (!(await lstat(dir).catch(() => null)) && dir !== path.dirname(dir)) { rest.unshift(path.basename(dir)); dir = path.dirname(dir); }
    const resolved = await realpath(dir).catch(() => null);
    if (!resolved) return { error: `${rel} is under ${path.relative(root, dir) || dir}, a link that leads nowhere` };
    target = path.join(resolved, ...rest);
  }
  const relative = path.relative(realRoot, target);
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return { error: `${rel} leads outside the workspace (${target})` };
  const info = await stat(target).catch(() => null);
  if (info?.nlink > 1) return { error: `${rel} is a hard link (the file has other names); a change does not write through it` };
  return { rel: relative.split(path.sep).join('/'), target };
}

export async function projectBacklogRows(root, spec) {
  const backlogSource = spec?.backlogSource ?? spec?.authoritativeBacklog;
  if (typeof backlogSource !== 'string') return [];
  const backlog = await readJson(path.resolve(root, safeRelativePath(backlogSource, 'project backlog source'))).catch(() => null);
  return Array.isArray(backlog?.items) ? backlog.items : Array.isArray(backlog?.tasks) ? backlog.tasks : [];
}

// Undo what confirming a change did, when it will not be applied (canceled,
// or its apply failed): a dropped item's stopped task runs again (unless the
// item is meanwhile cancelled, done or has other work), and the tasks that
// got the change, and their revisions, hear it is withdrawn. A task that
// already finished cannot hear it; it is listed so a person checks its work.
async function undoChangeConfirmation(root, project, record, why) {
  const resumed = [];
  const notResumed = [];
  const withdrawn = [];
  const finished = [];
  const spec = await readJson(projectConfigPathFor(root, project)).catch(() => null);
  const rows = await projectBacklogRows(root, spec).catch(() => []);
  const going = spec ? await projectItemTasksGoing(root, project, spec).catch(() => []) : [];
  // Another change still waiting to apply drops the same item: the stopped
  // task is handed to it (its cancel runs it again), not run now.
  const pendingDrops = new Map();
  for (const other of await listChangeRecords(root, project).catch(() => [])) {
    if (other.id === record.id || !['confirmed', 'applying'].includes(other.status) || !other.proposalFile) continue;
    const proposal = await readJson(path.join(root, ...String(other.proposalFile).split('/'))).catch(() => null);
    for (const entry of Array.isArray(proposal?.cancel) ? proposal.cancel : []) if (entry?.id != null && !pendingDrops.has(String(entry.id))) pendingDrops.set(String(entry.id), other);
  }
  for (const entry of record.stoppedTasks ?? []) {
    const row = rows.find((candidate) => String(candidate?.id) === String(entry.itemId));
    const status = String(row?.status ?? '').toLowerCase();
    const heir = pendingDrops.get(String(entry.itemId));
    if (heir) {
      heir.stoppedTasks = [...(heir.stoppedTasks ?? []).filter((stopped) => stopped.taskId !== entry.taskId), entry];
      await writeChangeRecord(root, heir);
      notResumed.push({ itemId: entry.itemId, taskId: entry.taskId, reason: 'dropped_by_pending_change', change: heir.id });
      continue;
    }
    const reason = !row ? 'item_missing'
      : status === 'cancelled' ? 'item_cancelled'
      : RELAY_COMPLETE_STATUSES.has(status) ? 'item_complete'
      : going.some(({ queue, task }) => queue === entry.queue && task.id === entry.taskId) ? 'already_requeued'
      : going.some(({ task }) => String(task.backlogItemId) === String(entry.itemId)) ? 'item_has_other_task'
      : null;
    if (reason) { notResumed.push({ itemId: entry.itemId, taskId: entry.taskId, reason }); continue; }
    // queueRequeue drops the change's stop marker under the gate lock.
    await queueRequeue(root, entry.queue, entry.taskId, { from: 'canceled', changeUndo: true }).then(() => {
      resumed.push(entry.taskId);
    }, () => notResumed.push({ itemId: entry.itemId, taskId: entry.taskId, reason: 'requeue_failed' }));
  }
  const message = why === 'canceled'
    ? `Change ${record.id} was canceled: disregard its earlier instruction; the item stays as it was.`
    : `Change ${record.id} could not be applied: disregard its earlier instruction; the item stays as it was.`;
  const withdraw = async (queue, task, itemId) => {
    const result = await appendActiveTaskAmendment(root, queue, task, { message, items: [itemId], ...(record.source ? taskSourceOptions(record.source) : {}) }).catch(() => null);
    return result ? result.amendment.sequence : null;
  };
  const amendedIds = new Set();
  for (const entry of record.amendments ?? []) {
    if (amendedIds.has(`${entry.queue}/${entry.taskId}`)) continue;
    amendedIds.add(`${entry.queue}/${entry.taskId}`);
    // A failed task may be revised and run again; a stopped one may be
    // requeued: both read the withdrawal.
    const target = await findQueueTask(root, entry.queue, entry.taskId, ['inbox', 'active', 'waiting', 'failed', 'canceled', 'done']);
    if (!target || target.subdir === 'done') {
      finished.push({ itemId: entry.itemId, queue: entry.queue, taskId: entry.taskId, state: target ? 'done' : 'missing' });
      continue;
    }
    const sequence = await withdraw(entry.queue, target.task, entry.itemId);
    if (sequence != null) withdrawn.push({ itemId: entry.itemId, queue: entry.queue, taskId: entry.taskId, sequence, state: target.subdir });
    else finished.push({ itemId: entry.itemId, queue: entry.queue, taskId: entry.taskId, state: target.subdir });
  }
  // A revision of an amended task carries the change in its own body.
  for (const { queue, task } of going) {
    if (amendedIds.has(`${queue}/${task.id}`) || !task.revisionOf) continue;
    let parent = task.revisionOf;
    let origin = null;
    for (let depth = 0; parent && depth < 20; depth += 1) {
      if (amendedIds.has(`${queue}/${parent}`)) { origin = parent; break; }
      parent = (await findQueueTask(root, queue, parent, ['done', 'failed', 'canceled', 'waiting', 'active', 'inbox']))?.task?.revisionOf ?? null;
    }
    if (!origin) continue;
    const itemId = (record.amendments ?? []).find((entry) => entry.queue === queue && entry.taskId === origin)?.itemId ?? String(task.backlogItemId);
    const sequence = await withdraw(queue, task, itemId);
    if (sequence != null) withdrawn.push({ itemId, queue, taskId: task.id, sequence, state: 'revision' });
  }
  // The change requests' amendments (and their withdrawal) need no project change.
  const ours = await changeAmendmentKeys(root, project, [...(record.amendments ?? []), ...withdrawn]);
  const recon = await readProjectReconciliation(root, project).catch(() => ({ pending: [] }));
  if (recon.pending.length && recon.pending.every((entry) => ours.has(`${entry.taskId}#${entry.sequence}`))) {
    await projectReconcile(root, { project, noChange: true, ownerAttested: true, note: `change ${record.id} ${why}`, by: `change-request ${record.id}` }).catch(() => {});
  }
  record.undone = { at: new Date().toISOString(), why };
  return { resumed, notResumed, withdrawn, finished };
}

const changeTempPath = (file) => `${file}.change-${process.pid}-${randomUUID()}.tmp`;

// Temp files a killed apply or restore left next to the change's files.
async function removeChangeTemps(root, rels) {
  for (const rel of rels) {
    const file = path.join(root, ...rel.split('/'));
    const target = await realpath(file).catch(() => file);
    const base = path.basename(target);
    const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // This code's own temp names only (<file>.change-<pid>-<uuid>.tmp; every
    // change file is written that way), regular files, nothing else.
    const pattern = new RegExp(`^${escaped}\\.change-\\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.tmp$`);
    for (const name of await readdir(path.dirname(target)).catch(() => [])) {
      if (!pattern.test(name)) continue;
      const leftover = path.join(path.dirname(target), name);
      if ((await lstat(leftover).catch(() => null))?.isFile()) await rm(leftover, { force: true }).catch(() => {});
    }
  }
}

// Replace a file in one step (a crash leaves the old or the new bytes,
// never a mix), so a part-applied change's files always match a digest.
async function replaceFileAtomically(file, data) {
  // A linked file stays a link: the file it points to is replaced (a PRD is
  // checked to lead inside the workspace first). Its mode is kept.
  const target = await realpath(file).catch(() => file);
  const info = await stat(target).catch(() => null);
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = changeTempPath(target);
  try {
    await writeFileSynced(temporary, data);
    if (info) await chmod(temporary, info.mode & 0o7777);
    await renameSynced(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

// Put a part-applied change's files back from its backups, but only if
// each still holds what the backup or the apply wrote: a file changed since
// (or a missing backup) means nothing is restored, and the files are listed
// for a person to check.
async function restoreChangeBackups(root, applying) {
  const digest = async (rel) => {
    const bytes = await readFile(path.join(root, ...rel.split('/'))).catch(() => null);
    return bytes ? createHash('sha256').update(bytes).digest('hex') : null;
  };
  const backups = Object.entries(applying?.backups ?? {});
  const planned = applying?.planned ?? null;
  await removeChangeTemps(root, [...backups.map(([rel]) => rel), ...(applying?.created ?? [])]);
  const unsafe = [];
  for (const [rel, backupRel] of backups) {
    const backup = await digest(backupRel);
    if (!backup) { unsafe.push(rel); continue; }
    const current = await digest(rel);
    if (planned && current !== backup && current !== planned[rel]) unsafe.push(rel);
  }
  for (const rel of applying?.created ?? []) {
    const current = await digest(rel);
    if (planned && current && current !== planned[rel]) unsafe.push(rel);
  }
  if (unsafe.length) return { restored: false, files: [...new Set([...backups.map(([rel]) => rel), ...(applying?.created ?? [])])], unsafe };
  for (const [rel, backupRel] of backups) await replaceFileAtomically(path.join(root, ...rel.split('/')), await readFile(path.join(root, ...backupRel.split('/'))));
  for (const rel of applying?.created ?? []) await rm(path.join(root, ...rel.split('/')), { force: true });
  return { restored: true, files: [], unsafe: [] };
}

export async function projectChangeCancel(root, options = {}) {
  const project = normalizeProjectId(options.project);
  return changeLocked(root, project, async () => {
    const record = await readChangeRecord(root, project, String(options.id));
    const refusal = changeDecisionRefusal(record, options);
    if (refusal) throw new Error(refusal);
    if (['applied', 'canceled'].includes(record.status)) throw new Error(`${record.id} is already ${record.status}.`);
    const view = await changeView(root, record);
    if (view.phase === 'drafting') await queueCancel(root, record.draftTask.queue, record.draftTask.taskId, { includeActive: true, reason: 'change_request_canceled' }).catch(() => {});
    // An apply that stopped part-way: the files go back as they were. With
    // a backup missing nothing is restored and no task is touched: the
    // files are part-written, and a person checks them.
    let filesNotRestored = [];
    let restored = false;
    if (record.applying) {
      const outcome = await restoreChangeBackups(root, record.applying);
      if (!outcome.restored) filesNotRestored = outcome.files;
      else { delete record.applying; restored = true; }
    }
    // Undo what the confirmation did, unless a failed apply already did.
    const pendingUndo = record.status === 'confirmed' || record.status === 'applying' || (record.status === 'failed' && (!record.undone || (restored && record.undone.skipped)));
    const undone = pendingUndo && !filesNotRestored.length
      ? await undoChangeConfirmation(root, project, record, 'canceled')
      : { resumed: [], notResumed: [], withdrawn: [], finished: [] };
    const { resumed, notResumed, withdrawn, finished } = undone;
    record.status = 'canceled';
    record.canceledAt = new Date().toISOString();
    if (resumed.length) record.resumedTasks = resumed;
    if (notResumed.length) record.notResumed = notResumed;
    if (withdrawn.length) record.withdrawnAmendments = withdrawn;
    if (finished.length) record.finishedWithChange = finished;
    if (filesNotRestored.length) record.filesNotRestored = filesNotRestored;
    await writeChangeRecord(root, record);
    return {
      project, id: record.id, status: 'canceled',
      ...(resumed.length ? { resumedTasks: resumed } : {}),
      ...(notResumed.length ? { notResumed } : {}),
      ...(withdrawn.length ? { withdrawnFrom: withdrawn.map((entry) => entry.taskId) } : {}),
      ...(finished.length ? { finishedWithChange: finished } : {}),
      ...(filesNotRestored.length ? { filesNotRestored, note: `The change was applied part-way and its files could not be restored safely (a backup is missing, or a file changed since): ${filesNotRestored.join(', ')} may hold part of it, and its stopped or amended tasks were left as they are. Check those files and tasks by hand; then clear its pending amendments with project-reconcile (--no-change if the files are already right).` } : {})
    };
  });
}

// What applying the proposal would do now, or why it cannot.
async function changePlan(root, project, spec, proposal, changeId) {
  const errors = [];
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) return { errors: ['the proposal is not a JSON object'] };
  if (proposal.project !== project || proposal.changeId !== changeId) errors.push(`the proposal is for ${proposal.project}/${proposal.changeId}, not ${project}/${changeId}`);
  const backlogSource = spec.backlogSource ?? spec.authoritativeBacklog;
  if (typeof backlogSource !== 'string') return { errors: [...errors, 'the project has no backlog file'] };
  const backlogFile = path.resolve(root, safeRelativePath(backlogSource, 'project backlog source'));
  const backlog = await readJson(backlogFile).catch(() => null);
  const key = Array.isArray(backlog?.items) ? 'items' : Array.isArray(backlog?.tasks) ? 'tasks' : null;
  if (!key) return { errors: [...errors, `${backlogSource} is not readable`] };
  const rows = backlog[key];
  const byId = new Map(rows.filter((row) => row?.id != null).map((row) => [String(row.id), row]));
  const asList = (value, name) => {
    if (value == null) return [];
    if (!Array.isArray(value)) { errors.push(`${name} is not a list`); return []; }
    // An entry that is not an object is reported, not read.
    value.forEach((entry, index) => { if (!entry || typeof entry !== 'object' || Array.isArray(entry)) errors.push(`${name}[${index}] is not an object`); });
    return value.filter((entry) => entry && typeof entry === 'object' && !Array.isArray(entry));
  };
  const add = asList(proposal.add, 'add');
  const modify = asList(proposal.modify, 'modify');
  const cancel = asList(proposal.cancel, 'cancel');
  const running = asList(proposal.running, 'running');
  const addedIds = new Set();
  const isReady = (item) => item.status === 'ready' && item.autoRun === true && item.scope === 'local_only' && item.externalActionsAllowed === false && item.humanGateRequired === false;
  const isPerson = (item) => item.status === 'blocked' && item.autoRun === false && item.humanGateRequired === true;
  for (const item of add) {
    const id = String(item?.id ?? '');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(id)) { errors.push(`new item id ${JSON.stringify(item?.id)} is not valid`); continue; }
    if (byId.has(id) || addedIds.has(id)) errors.push(`new item ${id} already exists`);
    addedIds.add(id);
    if (typeof item.title !== 'string' || !item.title.trim() || typeof item.task !== 'string' || !item.task.trim()) errors.push(`new item ${id} needs a title and a task`);
    if (!isReady(item) && !isPerson(item)) errors.push(`new item ${id} must be either local work (ready, autoRun, local_only, no external actions, no human gate) or work for a person (blocked, no autoRun, human gate)`);
  }
  for (const item of add) {
    for (const dep of Array.isArray(item?.dependsOn) ? item.dependsOn : []) if (!byId.has(String(dep)) && !addedIds.has(String(dep))) errors.push(`new item ${item.id} depends on unknown item ${dep}`);
  }
  const done = (row) => CHANGE_DONE_STATUSES.has(String(row?.status ?? '').toLowerCase());
  for (const entry of modify) {
    const id = String(entry?.id ?? '');
    const row = byId.get(id);
    if (!row) { errors.push(`modify: item ${id} is not in the backlog`); continue; }
    if (done(row)) errors.push(`modify: item ${id} is already ${row.status}; add a new item that depends on it instead`);
    const set = entry?.set && typeof entry.set === 'object' && !Array.isArray(entry.set) ? entry.set : null;
    if (!set || !Object.keys(set).length) errors.push(`modify: item ${id} has nothing to set`);
    for (const field of Object.keys(set ?? {})) if (!CHANGE_MODIFIABLE_FIELDS.has(field)) errors.push(`modify: ${field} of item ${id} cannot be changed by a change request (cancel the item and add a new one)`);
    for (const dep of Array.isArray(set?.dependsOn) ? set.dependsOn : []) if (!byId.has(String(dep)) && !addedIds.has(String(dep))) errors.push(`modify: item ${id} depends on unknown item ${dep}`);
  }
  for (const entry of cancel) {
    const id = String(entry?.id ?? '');
    const row = byId.get(id);
    if (!row) errors.push(`cancel: item ${id} is not in the backlog`);
    else if (done(row)) errors.push(`cancel: item ${id} is already ${row.status}`);
  }
  for (const entry of running) {
    if (!byId.has(String(entry?.id ?? '')) || typeof entry?.amendment !== 'string' || !entry.amendment.trim()) errors.push(`running: ${JSON.stringify(entry?.id)} needs an existing item and an amendment`);
  }
  // A dropped item never completes: an item that is not done or dropped and
  // still depends on it (after this change) would wait forever.
  const dropped = new Set(cancel.map((entry) => String(entry?.id ?? '')));
  const depsAfter = (row) => {
    const modified = modify.find((entry) => String(entry?.id) === String(row.id));
    const deps = modified?.set && Object.hasOwn(modified.set, 'dependsOn') ? modified.set.dependsOn : row.dependsOn ?? row.depends_on;
    return Array.isArray(deps) ? deps.map(String) : [];
  };
  for (const row of [...rows, ...add]) {
    if (row?.id == null || dropped.has(String(row.id)) || done(row) || String(row.status ?? '').toLowerCase() === 'cancelled') continue;
    for (const dep of depsAfter(row)) if (dropped.has(dep)) errors.push(`item ${row.id} depends on dropped item ${dep}; drop ${row.id} too, or change its dependsOn`);
  }
  let prd = null;
  if (proposal.prd != null) {
    if (typeof proposal.prd?.file !== 'string' || typeof proposal.prd?.content !== 'string' || !proposal.prd.content.trim()) errors.push('prd needs a file and its full new content');
    else {
      let rel = null;
      try { rel = recordedPath(safeRelativePath(proposal.prd.file, 'PRD file')); } catch (error) { errors.push(error instanceof Error ? error.message : String(error)); }
      if (rel) {
        const configured = typeof spec.prdFile === 'string' && spec.prdFile.trim() ? recordedPath(safeRelativePath(spec.prdFile, 'PRD file')) : null;
        if (configured && rel !== configured) errors.push(`the project's PRD is ${configured}, not ${rel}`);
        else if (/^(?:configs|runtime|\.git|node_modules)\//.test(rel) || !/\.(?:md|markdown|txt)$/i.test(rel)) errors.push(`${rel} is not a PRD document (a Markdown or text file outside configs/ and runtime/)`);
        else if (!configured && !await exists(path.join(root, ...rel.split('/')))) errors.push(`${rel} does not exist; set prdFile in the project config for a new PRD`);
        // Without prdFile, only a document named as requirements (an agent's
        // instruction files are never a PRD).
        else if (!configured && (/^(?:claude|agents|skill|memory|readme|gemini|copilot-instructions)\.md$/i.test(path.posix.basename(rel)) || /^requirements[\w.-]*\.txt$/i.test(path.posix.basename(rel)) || !/prd|requirement|需求/i.test(rel))) errors.push(`${rel} is not named as a PRD; set prdFile in the project config to name the project's PRD`);
        else {
          // Where the write lands, through any link: inside the workspace,
          // a PRD document there too, and not a file with other names.
          const landing = await changeWriteTarget(root, rel);
          if (landing.error) errors.push(landing.error);
          else if (/^(?:configs|runtime|\.git|node_modules)\//.test(landing.rel) || !/\.(?:md|markdown|txt)$/i.test(landing.rel)) errors.push(`${rel} leads to ${landing.rel}, which is not a PRD document`);
          else prd = { file: rel, content: proposal.prd.content };
        }
      }
    }
  }
  const records = [spec.acceptanceLedger ?? spec.ledger, spec.terminalContract].filter((file) => typeof file === 'string' && file.endsWith('.json'));
  // The backlog and records are written through links too: inside the
  // workspace only.
  const dropping = new Set(cancel.map((entry) => String(entry?.id ?? '')));
  const adding = add.map((item) => String(item?.id ?? ''));
  for (const rel of [backlogSource, ...records]) {
    let safe = null;
    try { safe = recordedPath(safeRelativePath(rel, 'project file')); } catch { continue; }
    if (!await exists(path.join(root, ...safe.split('/')))) continue;
    // A record is checked only when this change rewrites its unmet list.
    if (rel !== backlogSource) {
      const value = await readJson(path.join(root, ...safe.split('/'))).catch(() => null);
      if (!Array.isArray(value?.unmet)) continue;
      const ids = value.unmet.map((entry) => String(typeof entry === 'object' && entry ? entry.id : entry));
      if (!ids.some((itemId) => dropping.has(itemId)) && adding.every((itemId) => ids.includes(itemId))) continue;
    }
    const landing = await changeWriteTarget(root, safe);
    if (landing.error) errors.push(landing.error);
  }
  return { errors, prd, add, modify, cancel, running, backlogSource, backlogFile, backlog, key, records, summary: typeof proposal.summary === 'string' ? proposal.summary : '', notes: Array.isArray(proposal.notes) ? proposal.notes.map(String) : [] };
}

function changeSummaryLines(id, plan) {
  const ids = (list) => list.map((entry) => String(entry?.id ?? '?')).join(', ');
  return [
    `Change ${id}${plan.summary ? `: ${plan.summary}` : ''}`,
    ...(plan.add?.length ? [`- adds: ${plan.add.map((item) => `${item.id} ${item.title}${item.humanGateRequired === true ? ' (needs a person)' : ''}`).join('; ')}`] : []),
    ...(plan.modify?.length ? [`- modifies: ${ids(plan.modify)}`] : []),
    ...(plan.cancel?.length ? [`- drops: ${ids(plan.cancel)}`] : []),
    ...(plan.running?.length ? [`- running items that get the change as an amendment: ${ids(plan.running)}`] : []),
    ...(plan.prd ? [`- PRD: ${plan.prd.file} is rewritten`] : []),
    ...(plan.notes?.length ? [`- open questions: ${plan.notes.join(' | ')}`] : [])
  ];
}

export async function projectChangeShow(root, options = {}) {
  const project = normalizeProjectId(options.project);
  if (!options.id) {
    const changes = [];
    for (const record of await listChangeRecords(root, project)) {
      const view = await changeView(root, record);
      changes.push({ id: view.id, phase: view.phase, request: view.request, requestedAt: view.requestedAt });
    }
    return { project, changes };
  }
  const spec = await readJson(projectConfigPathFor(root, project));
  const view = await changeView(root, await readChangeRecord(root, project, String(options.id)));
  const plan = view.proposal ? await changePlan(root, project, spec, view.proposal, view.id) : null;
  let prdDiff = null;
  if (plan?.prd && !['applied', 'canceled'].includes(view.phase)) {
    const before = (await readFile(path.join(root, ...plan.prd.file.split('/')), 'utf8').catch(() => '')).split('\n');
    const after = plan.prd.content.split('\n');
    const was = new Set(before);
    const now = new Set(after);
    prdDiff = { file: plan.prd.file, added: after.filter((line) => line.trim() && !was.has(line)).length, removed: before.filter((line) => line.trim() && !now.has(line)).length, headings: after.filter((line) => /^#{1,6}\s/.test(line) && !was.has(line)) };
  }
  return {
    project, id: view.id, phase: view.phase, request: view.request, revisions: view.revisions ?? [], failure: view.failure ?? null,
    proposalFile: view.proposalFile, proposalError: view.proposalError,
    ...(view.resumedTasks?.length ? { resumedTasks: view.resumedTasks } : {}),
    ...(view.notResumed?.length ? { notResumed: view.notResumed } : {}),
    ...(view.withdrawnAmendments?.length ? { withdrawnFrom: view.withdrawnAmendments.map((entry) => entry.taskId) } : {}),
    ...(view.filesNotRestored?.length ? { filesNotRestored: view.filesNotRestored } : {}),
    ...(view.finishedWithChange?.length ? { finishedWithChange: view.finishedWithChange, finishedNote: 'These tasks could not be told the change was withdrawn (finished, or no longer found); check any work they did against the item as it stands.' } : {}),
    ...(plan ? { problems: ['applied', 'canceled'].includes(view.phase) || view.undone?.skipped ? [] : plan.errors, summary: changeSummaryLines(view.id, plan), prdDiff } : {}),
    answer: { confirm: `LOOP CR ${project}:${view.id} confirm`, revise: `LOOP CR ${project}:${view.id} revise <what to change>`, cancel: `LOOP CR ${project}:${view.id} cancel` }
  };
}

// Confirm a drafted proposal: the tasks working on affected items get the
// change as an amendment now; the files change when the project's queues
// are idle (now, or at the next scheduler tick), never under a running
// worker that may be writing the same files.
export async function projectChangeConfirm(root, options = {}) {
  const project = normalizeProjectId(options.project);
  const spec = await readJson(projectConfigPathFor(root, project));
  const confirmed = await changeLocked(root, project, async () => {
    const record = await readChangeRecord(root, project, String(options.id));
    const refusal = changeDecisionRefusal(record, options);
    if (refusal) throw new Error(refusal);
    const view = await changeView(root, record);
    if (view.phase !== 'proposed') throw new Error(view.phase === 'drafting' ? `${record.id} is still being drafted.` : view.phase === 'draft_failed' ? `${record.id} has no proposal (${view.proposalError ?? 'its drafting task wrote none'}); revise it or cancel it.` : `${record.id} is ${view.phase}.`);
    const plan = await changePlan(root, project, spec, view.proposal, record.id);
    if (plan.errors.length) throw new Error(`${record.id} cannot be applied: ${plan.errors.join('; ')}. Revise it (LOOP CR ${project}:${record.id} revise ...).`);
    const going = await projectItemTasksGoing(root, project, spec);
    const amendments = [];
    const amend = async (queue, task, itemId, text) => {
      const result = await appendActiveTaskAmendment(root, queue, task, { message: `Change ${record.id}: ${text}`, items: [itemId], ...(record.source ? taskSourceOptions(record.source) : {}) });
      amendments.push({ itemId, queue, taskId: task.id, sequence: result.amendment.sequence });
    };
    for (const entry of plan.running) {
      for (const { queue, task } of going.filter(({ task }) => String(task.backlogItemId) === String(entry.id))) await amend(queue, task, String(entry.id), entry.amendment.trim());
    }
    // A modified item's queued or running task gets its new wording too.
    const amendedIds = new Set(plan.running.map((entry) => String(entry.id)));
    for (const entry of plan.modify) {
      const itemId = String(entry.id);
      if (amendedIds.has(itemId)) continue;
      const wording = Object.entries(entry.set).map(([field, value]) => `${field}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join('; ');
      for (const { queue, task } of going.filter(({ task }) => String(task.backlogItemId) === itemId)) await amend(queue, task, itemId, `item ${itemId} now reads ${wording}`);
    }
    // A dropped item's task stops now: the client no longer wants that work.
    const stopped = [];
    const droppedIds = new Set(plan.cancel.map((entry) => String(entry.id)));
    for (const { queue, task } of going.filter(({ task }) => droppedIds.has(String(task.backlogItemId)))) {
      await queueCancel(root, queue, task.id, { includeActive: true, reason: `dropped_by_change_${record.id}`, stopReason: `dropped_by_change_${record.id}` }).then(() => stopped.push({ itemId: String(task.backlogItemId), queue, taskId: task.id }), () => {});
    }
    record.stoppedTasks = stopped;
    record.status = 'confirmed';
    record.confirmedAt = new Date().toISOString();
    record.confirmedBy = options.sourceChannel ? { channel: options.sourceChannel, target: options.sourceTarget ?? null, account: options.sourceAccount ?? null } : { cli: true };
    record.proposalFile = view.proposalFile;
    record.proposalSha256 = createHash('sha256').update(await readFile(path.join(root, view.proposalFile))).digest('hex');
    record.amendments = amendments;
    await writeChangeRecord(root, record);
    return { record, plan };
  });
  const applied = await applyConfirmedProjectChanges(root, project).catch((error) => ({ error: error instanceof Error ? error.message : String(error) }));
  const now = await readChangeRecord(root, project, confirmed.record.id);
  return {
    project, id: now.id, status: now.status, summary: changeSummaryLines(now.id, confirmed.plan),
    amendedTasks: confirmed.record.amendments,
    stoppedTasks: confirmed.record.stoppedTasks ?? [],
    ...(now.status === 'confirmed' ? { waiting: 'A task of the project is running; the files change when the project\'s queues are idle (the next scheduler tick).' } : {}),
    ...(now.failure ? { failure: now.failure } : {}),
    ...(applied?.error ? { applyError: applied.error } : {})
  };
}

// Apply the project's confirmed changes, oldest first, when none of its
// queues has a running task (under each queue's lock).
export async function applyConfirmedProjectChanges(root, project) {
  project = normalizeProjectId(project);
  const spec = await readJson(projectConfigPathFor(root, project));
  const confirmed = (await listChangeRecords(root, project)).filter((record) => ['confirmed', 'applying'].includes(record.status));
  if (!confirmed.length) return { applied: [], waiting: false };
  const queues = [...new Set(spec.queues.map((entry) => normalizeLoopId(entry.queue)))];
  const locks = [];
  try {
    for (const queue of queues) {
      await ensureQueueDirs(root, queue);
      const lockResult = await acquireQueueLock(root, queue, 5 * 60 * 1000);
      if (!lockResult.acquired) return { applied: [], waiting: true };
      locks.push({ queue, lock: lockResult.lock });
      if ((await queueStatus(root, queue)).active > 0) return { applied: [], waiting: true };
    }
    const applied = [];
    for (const record of confirmed) {
      // An error is recorded on the change (doctor and project-status show
      // it) and the next tick tries again.
      applied.push(await changeLocked(root, project, () => applyChangeRecord(root, project, spec, record.id)).catch(async (error) => {
        const message = error instanceof Error ? error.message : String(error);
        const current = await readChangeRecord(root, project, record.id).catch(() => null);
        if (current) await writeChangeRecord(root, { ...current, lastApplyError: message, lastApplyAttemptAt: new Date().toISOString() });
        return { id: record.id, status: current?.status ?? 'confirmed', error: message };
      }));
    }
    return { applied, waiting: false };
  } finally {
    for (const { queue, lock } of locks.reverse()) await releaseQueueLock(root, queue, lock).catch(() => {});
  }
}

async function applyChangeRecord(root, project, spec, id) {
  const record = await readChangeRecord(root, project, id);
  if (!['confirmed', 'applying'].includes(record.status)) return { id, status: record.status };
  // An earlier apply stopped part-way (a crash): put the files back as they
  // were before it, then apply again from the start.
  if (record.status === 'applying') {
    const outcome = await restoreChangeBackups(root, record.applying);
    if (!outcome.restored) {
      record.status = 'failed';
      record.failure = `it was applied part-way and ${outcome.unsafe.join(', ')} cannot be restored safely (its backup is missing, or the file changed since); check ${outcome.files.join(', ')} by hand`;
      // The files may hold part of the change: tasks are left as they are.
      record.undone = { at: new Date().toISOString(), why: 'failed', skipped: 'files part-written' };
      await writeChangeRecord(root, record);
      return { id, status: 'failed', failure: record.failure };
    }
    record.status = 'confirmed';
    delete record.applying;
    await writeChangeRecord(root, record);
  }
  // Nothing was written: the confirmation is undone so the project carries
  // on as it was (a stopped item runs again) instead of stalling.
  const fail = async (failure) => {
    record.status = 'failed';
    record.failure = failure;
    const undone = await undoChangeConfirmation(root, project, record, 'failed');
    if (undone.resumed.length) record.resumedTasks = undone.resumed;
    if (undone.notResumed.length) record.notResumed = undone.notResumed;
    if (undone.withdrawn.length) record.withdrawnAmendments = undone.withdrawn;
    if (undone.finished.length) record.finishedWithChange = undone.finished;
    await writeChangeRecord(root, record);
    return { id, status: 'failed', failure };
  };
  const proposalPath = path.join(root, ...String(record.proposalFile ?? '').split('/'));
  const bytes = await readFile(proposalPath).catch(() => null);
  if (!bytes || createHash('sha256').update(bytes).digest('hex') !== record.proposalSha256) return fail('the confirmed proposal changed or disappeared after confirmation; request the change again');
  let proposal = null;
  try { proposal = JSON.parse(bytes.toString('utf8')); } catch { return fail('the confirmed proposal is not valid JSON'); }
  const plan = await changePlan(root, project, spec, proposal, id);
  if (plan.errors.length) return fail(`the project changed since confirmation: ${plan.errors.join('; ')}`);
  const stamp = new Date().toISOString();
  const backupDir = path.join(changeDir(root, project), `${id}-backup`);
  const backups = {};
  const backup = async (rel) => {
    const source = path.join(root, ...rel.split('/'));
    if (!await exists(source)) return;
    const target = path.join(backupDir, ...rel.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(source, target);
    backups[rel] = recordedPath(path.relative(root, target));
  };
  // Backlog: new items appended, modified fields set, dropped items marked.
  const rows = plan.backlog[plan.key].map((row) => {
    const id_ = String(row?.id ?? '');
    const modify = plan.modify.find((entry) => String(entry.id) === id_);
    const cancel = plan.cancel.find((entry) => String(entry.id) === id_);
    if (cancel) return { ...row, status: 'cancelled', cancelledBy: id, cancelReason: cancel.reason ? String(cancel.reason) : null };
    if (modify) return { ...row, ...modify.set, changedBy: [...(Array.isArray(row.changedBy) ? row.changedBy : []), id] };
    return row;
  });
  for (const item of plan.add) rows.push({ ...item, id: String(item.id), addedBy: id });
  const backlogRel = recordedPath(path.relative(root, plan.backlogFile));
  await backup(backlogRel);
  // Unmet lists: new items are unmet, dropped items are not.
  const cancelled = new Set(plan.cancel.map((entry) => String(entry.id)));
  const recordUpdates = [];
  for (const configured of plan.records) {
    const file = path.resolve(root, safeRelativePath(configured, 'project completion record'));
    const value = await readJson(file).catch(() => null);
    if (!value || !Array.isArray(value.unmet)) continue;
    const present = new Set(value.unmet.map((entry) => String(typeof entry === 'object' && entry ? entry.id : entry)));
    const unmet = [...value.unmet.filter((entry) => !cancelled.has(String(typeof entry === 'object' && entry ? entry.id : entry))),
      ...plan.add.map((item) => String(item.id)).filter((itemId) => !present.has(itemId))];
    if (JSON.stringify(unmet) === JSON.stringify(value.unmet)) continue;
    recordUpdates.push({ rel: recordedPath(path.relative(root, file)), file, value: { ...value, unmet } });
  }
  for (const update of recordUpdates) await backup(update.rel);
  let prdContent = null;
  if (plan.prd) {
    await backup(plan.prd.file);
    const chinese = /[一-鿿]/.test(plan.prd.content);
    const heading = chinese ? '## 变更记录' : '## Change log';
    const text = String(plan.summary || record.request).replace(/\s+/g, ' ').trim();
    const line = chinese ? `- ${id}（${stamp.slice(0, 10)}）：${text}` : `- ${id} (${stamp.slice(0, 10)}): ${text}`;
    const content = plan.prd.content.replace(/\s*$/, '');
    prdContent = content.includes(heading) ? `${content}\n${line}\n` : `${content}\n\n${heading}\n\n${line}\n`;
  }
  // From here on files change: a crash leaves the record 'applying', and the
  // next attempt restores these backups first.
  const created = plan.prd && !backups[plan.prd.file] ? [plan.prd.file] : [];
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  const planned = { [backlogRel]: sha(`${JSON.stringify({ ...plan.backlog, [plan.key]: rows }, null, 2)}\n`) };
  for (const update of recordUpdates) planned[update.rel] = sha(`${JSON.stringify(update.value, null, 2)}\n`);
  if (prdContent !== null) planned[plan.prd.file] = sha(prdContent);
  record.status = 'applying';
  record.applying = { at: stamp, backups, created, planned };
  await writeChangeRecord(root, record);
  // Write: backlog, records, PRD.
  // Each file replaced in one step; a linked backlog stays a link.
  await replaceFileAtomically(plan.backlogFile, `${JSON.stringify({ ...plan.backlog, [plan.key]: rows }, null, 2)}\n`);
  for (const update of recordUpdates) await replaceFileAtomically(update.file, `${JSON.stringify(update.value, null, 2)}\n`);
  if (prdContent !== null) {
    await replaceFileAtomically(path.join(root, ...plan.prd.file.split('/')), prdContent);
  }
  // The amendments this change sent are reconciled by these file changes;
  // another conversation's pending amendment is left for its own reconcile.
  let reconciled = null;
  const recon = await readProjectReconciliation(root, project).catch(() => ({ pending: [] }));
  const ours = await changeAmendmentKeys(root, project, record.amendments ?? []);
  if (recon.pending.length && recon.pending.every((entry) => ours.has(`${entry.taskId}#${entry.sequence}`))) {
    reconciled = await projectReconcile(root, { project, note: `change ${id} applied`, by: `change-request ${id}` })
      .catch(() => projectReconcile(root, { project, noChange: true, ownerAttested: true, note: `change ${id} applied`, by: `change-request ${id}` }))
      .then((result) => result.receipt?.reconciledAt ?? null, () => null);
  }
  // Any task of a dropped item queued since the confirmation does not run.
  for (const { queue, task } of (await projectItemTasksGoing(root, project, spec)).filter(({ task }) => cancelled.has(String(task.backlogItemId)))) {
    await queueCancel(root, queue, task.id, { includeActive: true, reason: `dropped_by_change_${id}`, stopReason: `dropped_by_change_${id}` }).catch(() => {});
  }
  record.status = 'applied';
  delete record.applying;
  delete record.lastApplyError;
  record.appliedAt = new Date().toISOString();
  record.receipt = {
    backups,
    added: plan.add.map((item) => String(item.id)),
    modified: plan.modify.map((entry) => String(entry.id)),
    cancelled: [...cancelled],
    prd: plan.prd?.file ?? null,
    records: recordUpdates.map((update) => update.rel),
    reconciledAt: reconciled
  };
  delete record.failure;
  await writeChangeRecord(root, record);
  return { id, status: 'applied', receipt: record.receipt };
}

// Feishu rich text escapes the punctuation of identifiers.
export const decodeFeishuIds = (ids) => ids.replace(/\\([._-])/g, '$1');

// Chat: "走 loop：需求变更 <project>：<text>" starts a change request. With
// escapedName (Feishu) the project name may be escaped; the text stays as sent.
export function changeRequestMessage(message, { escapedName = false } = {}) {
  // The request is kept exactly as written (no normalization).
  let text = String(message ?? '').trim();
  const order = text.match(/^(?:请\s*)?(?:走\s*loop|use\s+loop\s+engineering)\s*[:：,，]?\s*/i);
  if (!order) return null;
  text = text.slice(order[0].length);
  // The keyword is followed by a colon, or by a name and a colon: "需求变更后，
  // 跑一遍回归" or "change request handling is broken" are not change requests.
  const match = text.match(/^(?:需求变更|变更需求|change\s+request)(?:\s*[:：]\s*([\s\S]*)|\s+([A-Za-z0-9](?:[A-Za-z0-9._-]|\\[._-])*)\s*[:：]\s*([\s\S]*))$/i);
  if (!match || (!escapedName && match[2]?.includes('\\'))) return null;
  return match[1] !== undefined
    ? { project: null, request: match[1].trim(), named: null }
    : { project: decodeFeishuIds(match[2]), request: match[3].trim(), named: `${match[2]}：${match[3].trim()}` };
}

// Chat: "LOOP CR <project>:<CR-id> confirm|revise <text>|cancel|show".
export function changeReplyMessage(message) {
  const match = String(message ?? '').trim().match(/^LOOP\s+CR\s+([A-Za-z0-9][A-Za-z0-9._-]*)\s*[:：]\s*(CR-\d{3,})\s+(confirm|确认|revise|修改|cancel|取消|show|查看)(?:[\s:：,，]+([\s\S]*))?$/i);
  if (!match) return null;
  const verb = { 确认: 'confirm', 修改: 'revise', 取消: 'cancel', 查看: 'show' }[match[3]] ?? match[3].toLowerCase();
  return { project: match[1], id: match[2].toUpperCase(), verb, text: (match[4] ?? '').trim() };
}
