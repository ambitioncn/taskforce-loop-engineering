// Removing worktrees that are safe to remove.
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import {
  compactCommandResult, exists, listJson, normalizeLoopId, readJson, recentRuns, runCommand, safeRelativePath,
  shellQuote
} from './base.mjs';
import { queueDirFor, queueSubdirFor, sanitizeFileSegment } from './queue-files.mjs';
import { acquireQueueLock, leaseRenewalIntervalMs, releaseQueueLock, renewQueueLock } from './queue-lock.mjs';
import { resolveWorktreePath } from './evidence.mjs';
import {
  codePatchVerify, loadNormalizedPatch, sanitizeBranchSegment, verifyPatchExportIntegrity,
  worktreeHasPendingWork, worktreePendingPatch
} from './code-git.mjs';
import { codeWorktreeSummary, resolvePatchOutputPath } from './code-worktree.mjs';

export async function codeWorktreeCleanupPlan(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const limit = options.limit ?? 50;
  const allEntries = (await recentRuns(root, normalized, { limit: Math.max(limit, 1000) }))
    .filter((entry) => entry.run?.queue === normalized && entry.run?.worktree)
    .reverse();
  const entries = allEntries.slice(0, limit);
  const worktrees = [];
  const referencedRelPaths = new Set();
  for (const entry of allEntries) {
    try {
      referencedRelPaths.add(path.relative(root, resolveWorktreePath(root, entry.run.worktree?.path)));
    } catch {
      // Unsafe recorded paths are reported on inspected entries; they should not
      // suppress orphan detection for real directories.
    }
  }
  for (const entry of entries) {
    const summary = codeWorktreeSummary(entry);
    const recordedPath = entry.run.worktree?.path ?? null;
    const item = {
      file: entry.file,
      runId: summary.runId,
      taskId: summary.taskId,
      title: summary.title,
      status: summary.status,
      finishedAt: summary.finishedAt,
      worktree: summary.worktree,
      exists: false,
      pathSafe: false,
      exportedPatchFile: null,
      exportedManifestFile: null,
      patchVerify: null,
      recommendation: 'inspect',
      recommendedCommands: []
    };
    try {
      const full = resolveWorktreePath(root, recordedPath);
      const rel = path.relative(root, full);
      item.pathSafe = true;
      item.exists = await exists(full);
      // The recorded inspection is from the end of the run; edits or commits
      // made since then must still keep the worktree from looking clean.
      if (item.exists && summary.worktree && !summary.worktree.dirty) {
        summary.worktree.dirty = await worktreeHasPendingWork(full, summary.worktree.baseHead);
      }
    } catch (err) {
      item.recommendation = 'unsafe_path';
      item.pathError = err instanceof Error ? err.message : String(err);
      worktrees.push(item);
      continue;
    }

    const patchFile = resolvePatchOutputPath(root, normalized, summary, null);
    const manifestFile = `${patchFile}.json`;
    if (await exists(patchFile)) item.exportedPatchFile = path.relative(root, patchFile);
    if (await exists(manifestFile)) item.exportedManifestFile = path.relative(root, manifestFile);
    if (item.exportedPatchFile) {
      try {
        item.patchVerify = await codePatchVerify(root, { patch: item.exportedPatchFile, timeoutMs: options.timeoutMs });
      } catch (err) {
        item.patchVerify = {
          status: 'error',
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        };
      }
    }

    if (!item.exists) {
      item.recommendation = 'missing_worktree';
    } else if (summary.worktree?.dirty && !item.exportedPatchFile) {
      item.recommendation = 'export_before_cleanup';
      item.recommendedCommands.push(`loop-engineering code-worktree-export --root ${shellQuote(root)} --queue ${normalized} --task-id ${summary.taskId}`);
    } else if (summary.worktree?.dirty && item.patchVerify?.ok) {
      item.recommendation = 'review_then_cleanup';
      item.recommendedCommands.push(`git -C ${shellQuote(root)} worktree remove --force ${shellQuote(resolveWorktreePath(root, recordedPath))}`);
    } else if (summary.worktree?.dirty && item.patchVerify && !item.patchVerify.ok) {
      item.recommendation = 'patch_rejected_review_worktree';
    } else {
      item.recommendation = 'cleanup_candidate';
      item.recommendedCommands.push(`git -C ${shellQuote(root)} worktree remove ${shellQuote(resolveWorktreePath(root, recordedPath))}`);
    }
    worktrees.push(item);
  }

  const orphanWorktrees = await listOrphanWorktrees(root, normalized, options.config, referencedRelPaths);
  const missingWorktrees = worktrees
    .filter((item) => item.recommendation === 'missing_worktree')
    .map(compactCleanupItem);
  const unexportedDirty = worktrees
    .filter((item) => item.recommendation === 'export_before_cleanup')
    .map(compactCleanupItem);
  const rejectedPatches = worktrees
    .filter((item) => item.recommendation === 'patch_rejected_review_worktree')
    .map(compactCleanupItem);
  const cleanupCandidates = worktrees
    .filter((item) => ['cleanup_candidate', 'review_then_cleanup'].includes(item.recommendation))
    .map(compactCleanupItem);
  return {
    version: 1,
    queue: normalized,
    generatedAt: new Date().toISOString(),
    inspectedRuns: entries.length,
    cleanupCandidates,
    missingWorktrees,
    unexportedDirty,
    rejectedPatches,
    orphanWorktrees,
    worktrees
  };
}

// Take the queue lock for a worktree cleanup and keep its lease renewed while
// the cleanup runs, the same way runQueueOnce does, so a slow cleanup is not
// mistaken for an abandoned one and overlapped by a runner. `stillOwned()`
// renews once more and answers whether the lock is still ours; call it right
// before each destructive git command. When another runner holds the lock
// (`queueLocked`) there is nothing to renew and the caller must leave that
// runner's tasks alone instead.
export async function holdCleanupQueueLock(root, queue, leaseMs) {
  const lockResult = await exists(queueDirFor(root, queue)) ? await acquireQueueLock(root, queue, leaseMs) : null;
  const owned = Boolean(lockResult?.acquired);
  let lost = false;
  let validUntil = owned ? Date.parse(lockResult.lock.expiresAt) : 0;
  let renewalInFlight = null;
  const renew = () => {
    if (!renewalInFlight) {
      const startedAt = Date.now();
      renewalInFlight = renewQueueLock(root, queue, lockResult.lock, leaseMs).then((held) => {
        if (held === false) lost = true;
        else if (held === true) validUntil = startedAt + leaseMs;
      }).catch(() => {}).finally(() => { renewalInFlight = null; });
    }
    return renewalInFlight;
  };
  const timer = owned ? setInterval(renew, leaseRenewalIntervalMs(leaseMs)) : null;
  timer?.unref();
  return {
    queueLocked: Boolean(lockResult && !lockResult.acquired),
    async stillOwned() {
      if (!owned) return true;
      if (renewalInFlight) await renewalInFlight;
      if (!lost) await renew();
      // A renewal that could not run (reclaim mutex busy) leaves the last
      // known lease in force; once it has expired the lock may be taken over.
      return !lost && Date.now() < validUntil;
    },
    async release() {
      if (timer) clearInterval(timer);
      if (renewalInFlight) await renewalInFlight;
      if (owned) await releaseQueueLock(root, queue, lockResult.lock);
    }
  };
}

// Tasks whose worktree must survive a cleanup: running (active), queued to
// run or continue (inbox), and parked for human input (waiting), which resume
// in the same worktree with its uncommitted work.
export const WORKTREE_IN_USE_SUBDIRS = ['active', 'inbox', 'waiting'];

export async function codeWorktreeCleanup(root, queue, options = {}) {
  if (!options.confirmCleanup) {
    throw new Error('code-worktree-cleanup requires --confirm-cleanup.');
  }
  const normalized = normalizeLoopId(queue);
  // A runner creates a task's worktree when the task starts but records the
  // run that references it only when the task ends, so an in-flight worktree
  // looks like an orphan. Hold the queue lock while cleaning so no runner is
  // mid-task; if a runner holds it, leave its worktrees alone.
  const held = await holdCleanupQueueLock(root, normalized, options.lockLeaseMs ?? 10 * 60 * 1000);
  try {
    return await cleanupWorktreesLocked(root, normalized, options, held.queueLocked, held.stillOwned);
  } finally {
    await held.release();
  }
}

// Worktree directory names of tasks a runner is working on or may pick up next.
export async function inUseWorktreeNames(root, queue, subdirs) {
  const names = new Set();
  for (const subdir of subdirs) {
    for (const file of await listJson(queueSubdirFor(root, queue, subdir))) {
      const task = await readJson(path.join(queueSubdirFor(root, queue, subdir), file)).catch(() => null);
      for (const id of [task?.id, file.replace(/\.json$/, '')]) {
        if (typeof id === 'string' && id) names.add(sanitizeBranchSegment(id).replace(/\//g, '-'));
      }
    }
  }
  return names;
}

async function cleanupWorktreesLocked(root, normalized, options, queueLocked, stillOwned = async () => true) {
  const plan = await codeWorktreeCleanupPlan(root, normalized, options);
  const removedWorktrees = [];
  const removedOrphans = [];
  const skipped = [];
  // Active tasks are in use (their runner may have died mid-task and will be
  // resumed), and so are queued tasks and tasks waiting for human input: they
  // continue in the same worktree, and removing it would drop their
  // uncommitted work. The list is read again before each removal, since tasks
  // can be queued or parked without the queue lock.
  const inUseNow = () => inUseWorktreeNames(root, normalized, WORKTREE_IN_USE_SUBDIRS);
  let inUse = await inUseNow();
  let lockLost = false;

  for (const item of plan.worktrees) {
    if (lockLost) {
      skipped.push({ taskId: item.taskId, runId: item.runId, worktree: item.worktree?.path ?? null, recommendation: item.recommendation, reason: 'queue_lock_lost' });
      continue;
    }
    const inUseGate = item.worktree?.path && inUse.has(path.basename(item.worktree.path))
      ? { ok: false, reason: 'task_in_progress' }
      : null;
    let gate = inUseGate ?? await cleanupGate(root, normalized, item);
    if (gate.ok) {
      // Re-check right before the destructive command: the lock is still
      // ours, the task has not been queued or parked meanwhile, and the
      // worktree has not changed since its export.
      if (!(await stillOwned())) {
        lockLost = true;
        gate = { ok: false, reason: 'queue_lock_lost' };
      } else {
        inUse = await inUseNow();
        if (inUse.has(path.basename(item.worktree.path))) gate = { ok: false, reason: 'task_in_progress' };
      }
    }
    if (!gate.ok) {
      skipped.push({
        taskId: item.taskId,
        runId: item.runId,
        worktree: item.worktree?.path ?? null,
        recommendation: item.recommendation,
        reason: gate.reason
      });
      continue;
    }
    const full = resolveWorktreePath(root, item.worktree.path);
    const forceFlag = item.worktree?.dirty ? ' --force' : '';
    const remove = await runCommand(`git worktree remove${forceFlag} ${shellQuote(full)}`, {
      cwd: root,
      timeoutMs: options.timeoutMs ?? 120000
    });
    const removed = remove.exitCode === 0;
    if (!removed) {
      skipped.push({
        taskId: item.taskId,
        runId: item.runId,
        worktree: item.worktree?.path ?? null,
        recommendation: item.recommendation,
        reason: 'git_worktree_remove_failed',
        remove: compactCommandResult(remove)
      });
      continue;
    }
    removedWorktrees.push({
      taskId: item.taskId,
      runId: item.runId,
      worktree: item.worktree?.path ?? null,
      branch: item.worktree?.branch ?? null,
      recommendation: item.recommendation,
      remove: compactCommandResult(remove)
    });
  }

  if (options.includeOrphans) {
    for (const orphan of plan.orphanWorktrees) {
      if (!queueLocked && !lockLost && !inUse.has(path.basename(orphan.path))) {
        if (!(await stillOwned())) lockLost = true;
        else inUse = await inUseNow();
      }
      if (queueLocked || lockLost || inUse.has(path.basename(orphan.path))) {
        skipped.push({
          path: orphan.path,
          recommendation: 'orphan_worktree',
          reason: queueLocked ? 'queue_locked' : lockLost ? 'queue_lock_lost' : 'task_in_progress'
        });
        continue;
      }
      const full = path.join(root, safeRelativePath(orphan.path, 'orphan worktree path'));
      const remove = await runCommand(`git worktree remove ${shellQuote(full)}`, {
        cwd: root,
        timeoutMs: options.timeoutMs ?? 120000
      });
      if (remove.exitCode === 0) {
        removedOrphans.push({
          path: orphan.path,
          remove: compactCommandResult(remove)
        });
      } else {
        skipped.push({
          path: orphan.path,
          recommendation: 'orphan_worktree',
          reason: 'git_worktree_remove_failed',
          remove: compactCommandResult(remove)
        });
      }
    }
  } else {
    for (const orphan of plan.orphanWorktrees) {
      skipped.push({
        path: orphan.path,
        recommendation: 'orphan_worktree',
        reason: 'include_orphans_not_set'
      });
    }
  }

  const failedSkips = skipped.filter((item) => ['git_worktree_remove_failed', 'queue_lock_lost'].includes(item.reason));
  return {
    version: 1,
    queue: normalized,
    cleanedAt: new Date().toISOString(),
    status: failedSkips.length > 0 ? 'partial' : 'completed',
    ok: failedSkips.length === 0,
    planGeneratedAt: plan.generatedAt,
    removedWorktrees,
    removedOrphans,
    skipped
  };
}

// The cleanup gate re-checked right before a worktree is removed: existence
// and pending work are read again, since the worktree may have changed since
// the plan was made. After code-task-finish applied the patch it no longer
// applies to the checkout, so the apply check is skipped then (`patchApplied`).
export async function refreshedCleanupGate(root, queue, item, gateOptions = {}) {
  if (!item.worktree?.path) return { gate: { ok: false, reason: 'missing_worktree_path' }, item };
  let full;
  try { full = resolveWorktreePath(root, item.worktree.path); } catch { return { gate: { ok: false, reason: 'unsafe_worktree_path' }, item }; }
  const exists_ = await exists(full);
  const dirty = Boolean(item.worktree?.dirty) || (exists_ && await worktreeHasPendingWork(full, item.worktree?.baseHead));
  const refreshed = { ...item, exists: exists_, worktree: { ...item.worktree, dirty } };
  return { gate: await cleanupGate(root, queue, refreshed, gateOptions), item: refreshed };
}

// A submodule pointer change in a patch: `git apply` does not move a
// submodule in the checkout, so the change would be lost with the worktree.
// Header lines only: hunk content starts with ' ', '+' or '-', and binary
// patch data has no spaces or dots.
const GITLINK_PATCH_LINE = /^(?:(?:old|new|new file|deleted file) mode 160000|index [0-9a-f]+\.\.[0-9a-f]+ 160000)$/m;

// `unchangedSinceExport` (code-task-finish) replaces re-reading the whole
// pending patch: finish has already proved the export reproduces the
// worktree, so a cheaper check that the worktree's state is still the same
// tree is enough.
export async function cleanupGate(root, queue, item, { patchApplied = false, unchangedSinceExport = null } = {}) {
  if (!['cleanup_candidate', 'review_then_cleanup'].includes(item.recommendation)) {
    return { ok: false, reason: `not_cleanup_candidate:${item.recommendation}` };
  }
  if (!item.exists) return { ok: false, reason: 'worktree_missing' };
  if (!item.pathSafe) return { ok: false, reason: 'unsafe_worktree_path' };
  if (!item.worktree?.path) return { ok: false, reason: 'missing_worktree_path' };
  if (item.worktree?.dirty) {
    if (!item.exportedPatchFile) return { ok: false, reason: 'dirty_without_exported_patch' };
    if (!patchApplied && !item.patchVerify?.ok) return { ok: false, reason: 'dirty_patch_not_verified' };
    const reviewFile = resolveReviewBundleOutputPath(root, queue, item, null);
    if (!(await exists(reviewFile))) return { ok: false, reason: 'dirty_without_review_bundle' };
    const reviewJson = `${reviewFile}.json`;
    if (!(await exists(reviewJson))) return { ok: false, reason: 'dirty_without_review_json' };
    // A dirty worktree is force-removed only when its export is known to be
    // complete and the worktree has not changed since that export.
    const manifestFile = path.resolve(root, safeRelativePath(`${item.exportedPatchFile}.json`, 'patch manifest'));
    const manifest = await exists(manifestFile) ? await readJson(manifestFile).catch(() => null) : null;
    if (manifest?.complete !== true || typeof manifest.contentSha256 !== 'string') return { ok: false, reason: 'dirty_export_incomplete_reexport_required' };
    // The exported file is the only copy left once the worktree is gone.
    const integrity = await verifyPatchExportIntegrity(root, item.exportedPatchFile);
    if (!integrity.ok) return integrity;
    const { patch } = await loadNormalizedPatch(root, item.exportedPatchFile);
    if (GITLINK_PATCH_LINE.test(patch.toString('latin1'))) return { ok: false, reason: 'submodule_change_unsupported' };
    if (unchangedSinceExport) {
      if (!(await unchangedSinceExport())) return { ok: false, reason: 'dirty_worktree_changed_since_export' };
    } else {
      const current = await worktreePendingPatch(resolveWorktreePath(root, item.worktree.path), item.worktree?.baseHead);
      if (current.contentSha256 !== manifest.contentSha256) return { ok: false, reason: 'dirty_worktree_changed_since_export' };
    }
  }
  return { ok: true, reason: null };
}

function compactCleanupItem(item) {
  return {
    taskId: item.taskId,
    runId: item.runId,
    status: item.status,
    worktree: item.worktree?.path ?? null,
    exportedPatchFile: item.exportedPatchFile,
    patchStatus: item.patchVerify?.status ?? null,
    recommendation: item.recommendation,
    commands: item.recommendedCommands
  };
}

async function listOrphanWorktrees(root, queue, config = {}, referencedRelPaths = new Set()) {
  const baseRel = safeRelativePath(config.worktree?.baseDir ?? path.join('runtime', 'loops', queue, 'worktrees'), 'worktree baseDir');
  const baseDir = path.join(root, baseRel);
  try {
    const entries = await readdir(baseDir, { withFileTypes: true });
    const orphans = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const full = path.join(baseDir, entry.name);
      const rel = path.relative(root, full);
      if (!referencedRelPaths.has(rel)) {
        orphans.push({
          path: rel,
          command: `git -C ${shellQuote(root)} worktree remove ${shellQuote(full)}`
        });
      }
    }
    return orphans;
  } catch {
    return [];
  }
}

export function resolveReviewBundleOutputPath(root, queue, summary, output) {
  if (output) {
    return path.resolve(root, safeRelativePath(output, 'review output'));
  }
  const fileBase = `${sanitizeFileSegment(summary.taskId ?? summary.runId ?? 'worktree')}.md`;
  return path.join(queueSubdirFor(root, queue, 'reviews'), fileBase);
}
