// Amendments to a task that is already queued or running.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { withFileMutex } from '../file-mutex.mjs';
import { exists, listJson, readJson, writeJson } from './base.mjs';
import { queueSubdirFor, taskRuntimeDirFor } from './queue-files.mjs';
import {
  gateProjectMetadata, mentionedItemIds, projectAuthorityFiles, projectConfigPathFor, projectItemIds,
  projectReconciliationPath, readProjectReconciliation
} from './project-store.mjs';
import { routeJournal, routeTransaction, taskSourceFromOptions } from './queue-store.mjs';

export async function projectAuthorityDigests(root, spec) {
  const digests = {};
  for (const file of projectAuthorityFiles(root, spec)) {
    digests[file] = await readFile(path.join(root, ...file.split('/'))).then((bytes) => createHash('sha256').update(bytes).digest('hex'), () => null);
  }
  return digests;
}

// Record an amendment of a project task as pending reconciliation; returns
// what the amendment should carry about the project (or null).
async function recordProjectAmendment(root, queue, task, amendment, options = {}) {
  const projectId = (await gateProjectMetadata(root, task, null).catch(() => null))?.project_id;
  if (!projectId) return null;
  const spec = await readJson(projectConfigPathFor(root, projectId)).catch(() => null);
  if (!spec) return null;
  const known = await projectItemIds(root, spec);
  const explicit = Array.isArray(options.items) ? options.items.map(String).filter(Boolean)
    : typeof options.items === 'string' ? options.items.split(',').map((item) => item.trim()).filter(Boolean) : [];
  const items = explicit.length ? explicit : mentionedItemIds(amendment.instruction, known);
  const project = { id: projectId, items, itemsFrom: explicit.length ? 'explicit' : 'mentioned', authorityDigests: await projectAuthorityDigests(root, spec) };
  if (!Object.keys(project.authorityDigests).length) return { ...project, reconciliation: 'not_applicable' };
  await withFileMutex(`${projectReconciliationPath(root, projectId)}.lock`, { label: 'project reconciliation' }, async () => {
    const state = await readProjectReconciliation(root, projectId);
    if (state.pending.some(entry => entry.queue === queue && entry.taskId === task.id && entry.sequence === amendment.sequence)) return;
    state.pending.push({ queue, taskId: task.id, sequence: amendment.sequence, instruction: amendment.instruction, requestedAt: amendment.requestedAt, source: amendment.source ?? null, items, authorityDigests: project.authorityDigests });
    state.updatedAt = new Date().toISOString();
    await writeJson(projectReconciliationPath(root, projectId), state);
  });
  return { ...project, reconciliation: 'required' };
}

export function sameConversation(task, options) {
  return (options.sourceChannel ?? null) === (task.source?.channel ?? null)
    && (options.sourceTarget ?? null) === (task.source?.target ?? null)
    && Boolean(task.source?.account?.trim()) && options.sourceAccount === task.source.account;
}

// Two amendments to the same task are numbered and written one at a time
// (otherwise both take the same sequence and one overwrites the other).
export async function appendActiveTaskAmendment(root, queue, activeTask, options = {}) {
  const amendmentsDir = path.join(taskRuntimeDirFor(root, queue, activeTask.id), 'amendments');
  await mkdir(amendmentsDir, { recursive: true });
  return withFileMutex(path.join(amendmentsDir, '.append.lock'), { label: 'task amendment', timeoutMs: 30_000 }, () => appendActiveTaskAmendmentLocked(root, queue, activeTask, options));
}

async function appendActiveTaskAmendmentLocked(root, queue, activeTask, options = {}) {
  const runtimeDir = taskRuntimeDirFor(root, queue, activeTask.id);
  const amendmentsDir = path.join(runtimeDir, 'amendments');
  const existing = (await listJson(amendmentsDir)).filter((file) => /^\d{4}\.json$/.test(file));
  const tx = options[routeTransaction];
  const sequence = tx?.amendment?.sequence ?? existing.length + 1;
  const amendment = tx?.amendment ?? {
    version: 1,
    sequence,
    taskId: activeTask.id,
    queue,
    instruction: String(options.message).trim(),
    requestedAt: new Date().toISOString(),
    source: taskSourceFromOptions(options),
    status: 'active',
    semantics: 'continue_same_task'
  };
  if (tx && !tx.amendment) {
    Object.assign(tx, { kind: 'amend', taskId: activeTask.id, amendment, items: options.items,
      action: tx.reopenFrom ? 'finished_task_amended' : 'active_task_amended' });
    await writeJson(routeJournal(root, queue), tx);
  }
  const reserved = path.join(amendmentsDir, String(sequence).padStart(4, '0') + '.json');
  const saved = await readJson(reserved).catch(e => { if (e.code !== 'ENOENT') throw e; return null; });
  if (saved && (saved.requestedAt !== amendment.requestedAt || saved.instruction !== amendment.instruction ||
      saved.source?.message_id !== amendment.source?.message_id)) throw Error('Amendment sequence conflict');
  // A project task's amendment may change what the project's own files
  // should say: record it as pending reconciliation for the project.
  const project = saved ? saved.project : await recordProjectAmendment(root, queue, activeTask, amendment, options);
  if (project) amendment.project = project;
  const versionedFile = reserved;
  const latestFile = path.join(amendmentsDir, 'latest.json');
  // Issue the acknowledgement only on publication, not in the pending intent.
  // Recovery must preserve the value a live worker may already have seen.
  if (saved) Object.assign(amendment, saved);
  else {
    amendment.ack = randomUUID();
    await writeJson(versionedFile, amendment);
  }
  if (existing.length <= sequence) await writeJson(latestFile, amendment);

  const planFiles = [
    ['task_contract.json', 'supplemental_requirements'],
    ['acceptance_plan.json', 'supplemental_checks'],
    ['dev_plan.json', 'supplemental_instructions']
  ];
  const updatedPlans = [];
  for (const [name, field] of planFiles) {
    const file = path.join(runtimeDir, name);
    if (!(await exists(file))) continue;
    const plan = await readJson(file);
    if (Array.isArray(plan.amendments) && plan.amendments.some(a => a.sequence === sequence)) continue;
    const ref = {
      sequence,
      instruction: amendment.instruction,
      requested_at: amendment.requestedAt,
      ...(amendment.ack ? { ack: amendment.ack } : {}),
      artifact: path.relative(root, versionedFile)
    };
    await writeJson(file, {
      ...plan,
      amendment_version: sequence,
      amendments: [...(Array.isArray(plan.amendments) ? plan.amendments : []), ref],
      [field]: [...(Array.isArray(plan[field]) ? plan[field] : []), amendment.instruction],
      // A worker that copies the checkpoint template records the new version.
      ...(plan.checkpoint_schema && typeof plan.checkpoint_schema === 'object' ? { checkpoint_schema: { ...plan.checkpoint_schema, amendment_version: sequence, amendment_ack: amendment.ack } } : {}),
      updated_at: new Date().toISOString()
    });
    updatedPlans.push(path.relative(root, file));
  }
  const activeFile = path.join(queueSubdirFor(root, queue, 'active'), `${activeTask.id}.json`);
  // The runner may have finished meanwhile. Writing here would re-create the
  // task in active/ and get it re-executed; the amendment artifacts above
  // still record the instruction.
  if (!(await exists(activeFile)) || Number(activeTask.amendmentCount ?? 0) >= sequence) {
    return { amendment, file: path.relative(root, versionedFile), latestFile: path.relative(root, latestFile), updatedPlans, taskFinished: true };
  }
  await writeJson(activeFile, {
    ...activeTask,
    amendmentCount: sequence,
    lastAmendmentAt: amendment.requestedAt,
    lastAmendmentFile: path.relative(root, versionedFile)
  });
  return {
    amendment,
    file: path.relative(root, versionedFile),
    latestFile: path.relative(root, latestFile),
    updatedPlans
  };
}
