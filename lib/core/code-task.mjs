// Review bundles, closeouts, landing and code task views.
import { createHash } from 'node:crypto';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  compactCommandResult, exists, normalizeLoopId, readJson, recentRuns, runCommand, safeRelativePath,
  shellQuote, trimTail, writeJson
} from './base.mjs';
import { findTaskFile, queueSubdirFor, sanitizeFileSegment } from './queue-files.mjs';
import { resolveWorktreePath } from './evidence.mjs';
import { queueStatus } from './queue-status.mjs';
import {
  checkAppliedExportRecord, codePatchApply, codePatchApplyPlan, codePatchVerify, currentWorktreeTree,
  loadNormalizedPatch, planExactApply, verifyCheckoutMatches, verifyExportReproducesWorktree,
  verifyPatchExportIntegrity
} from './code-git.mjs';
import {
  codeWorktreeDiff, codeWorktreeExport, codeWorktreeInspect, codeWorktreeSummary, resolvePatchOutputPath
} from './code-worktree.mjs';
import {
  cleanupGate, codeWorktreeCleanupPlan, holdCleanupQueueLock, inUseWorktreeNames, refreshedCleanupGate,
  resolveReviewBundleOutputPath, WORKTREE_IN_USE_SUBDIRS
} from './code-cleanup.mjs';

export async function codeReviewBundle(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const inspected = await codeWorktreeInspect(root, normalized, options);
  const generatedAt = new Date().toISOString();
  const errors = [];
  let diff = null;
  try {
    diff = await codeWorktreeDiff(root, normalized, options);
  } catch (err) {
    errors.push({
      step: 'code-worktree-diff',
      message: err instanceof Error ? err.message : String(err)
    });
  }

  const patchFile = resolvePatchOutputPath(root, normalized, inspected, options.patch);
  const patchRel = path.relative(root, patchFile);
  const patchExists = await exists(patchFile);
  let patchManifest = null;
  let patchVerify = null;
  let applyPlan = null;
  if (patchExists) {
    const manifestFile = `${patchFile}.json`;
    if (await exists(manifestFile)) {
      try {
        patchManifest = await readJson(manifestFile);
      } catch (err) {
        errors.push({
          step: 'read-patch-manifest',
          message: err instanceof Error ? err.message : String(err)
        });
      }
    }
    try {
      patchVerify = await codePatchVerify(root, { patch: patchRel, timeoutMs: options.timeoutMs });
    } catch (err) {
      errors.push({
        step: 'code-patch-verify',
        message: err instanceof Error ? err.message : String(err)
      });
    }
    try {
      applyPlan = await codePatchApplyPlan(root, {
        patch: patchRel,
        timeoutMs: options.timeoutMs,
        allowDirty: options.allowDirty
      });
    } catch (err) {
      errors.push({
        step: 'code-patch-apply-plan',
        message: err instanceof Error ? err.message : String(err)
      });
    }
  }

  const bundle = {
    version: 1,
    generatedAt,
    queue: normalized,
    taskId: inspected.taskId,
    runId: inspected.runId,
    title: inspected.title,
    status: inspected.status,
    sourceRunFile: inspected.file,
    taskPath: inspected.taskPath,
    worktree: inspected.worktree,
    verification: inspected.verification,
    verifyOk: inspected.verifyOk,
    diff: diff ? {
      diffStat: diff.diffStat,
      diffNameStatus: diff.diffNameStatus,
      untracked: diff.untracked,
      patch: options.includePatch === false ? null : diff.patch
    } : null,
    patchExport: {
      patchFile: patchRel,
      exists: patchExists,
      manifest: patchManifest
    },
    patchVerify,
    applyPlan,
    errors
  };
  const markdown = renderCodeReviewBundleMarkdown(bundle);
  const outputFile = resolveReviewBundleOutputPath(root, normalized, inspected, options.output);
  if ((await exists(outputFile)) && !options.force) {
    throw new Error(`Review bundle already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  await writeFile(outputFile, markdown);
  const jsonFile = `${outputFile}.json`;
  await writeJson(jsonFile, bundle);
  return {
    ...bundle,
    reviewFile: path.relative(root, outputFile),
    jsonFile: path.relative(root, jsonFile),
    markdown
  };
}

export async function codeTaskCloseout(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const inspected = await codeWorktreeInspect(root, normalized, options);
  const closedAt = new Date().toISOString();
  const errors = [];

  let worktreeFullPath = null;
  let worktreeExists = false;
  try {
    worktreeFullPath = resolveWorktreePath(root, inspected.worktree?.path);
    worktreeExists = await exists(worktreeFullPath);
  } catch (err) {
    errors.push({
      step: 'resolve-worktree',
      message: err instanceof Error ? err.message : String(err)
    });
  }

  let diff = null;
  if (worktreeExists) {
    try {
      diff = await codeWorktreeDiff(root, normalized, options);
    } catch (err) {
      errors.push({
        step: 'code-worktree-diff',
        message: err instanceof Error ? err.message : String(err)
      });
    }
  }

  const patchFile = resolvePatchOutputPath(root, normalized, inspected, options.patch);
  const patchRel = path.relative(root, patchFile);
  const patchExists = await exists(patchFile);
  const patchManifestFile = `${patchFile}.json`;
  const patchManifestExists = await exists(patchManifestFile);
  let patchManifest = null;
  let patchVerify = null;
  let applyPlan = null;
  if (patchManifestExists) {
    try {
      patchManifest = await readJson(patchManifestFile);
    } catch (err) {
      errors.push({
        step: 'read-patch-manifest',
        message: err instanceof Error ? err.message : String(err)
      });
    }
  }
  if (patchExists) {
    try {
      patchVerify = await codePatchVerify(root, { patch: patchRel, timeoutMs: options.timeoutMs });
    } catch (err) {
      patchVerify = {
        status: 'error',
        ok: false,
        error: err instanceof Error ? err.message : String(err)
      };
    }
    try {
      applyPlan = await codePatchApplyPlan(root, {
        patch: patchRel,
        timeoutMs: options.timeoutMs,
        allowDirty: options.allowDirty
      });
    } catch (err) {
      applyPlan = {
        status: 'error',
        ok: false,
        canApply: false,
        error: err instanceof Error ? err.message : String(err)
      };
    }
  }

  const reviewFile = resolveReviewBundleOutputPath(root, normalized, inspected, options.review);
  const reviewRel = path.relative(root, reviewFile);
  const reviewJsonFile = `${reviewFile}.json`;
  const reviewExists = await exists(reviewFile);
  const reviewJsonExists = await exists(reviewJsonFile);
  let reviewJson = null;
  if (reviewJsonExists) {
    try {
      reviewJson = await readJson(reviewJsonFile);
    } catch (err) {
      errors.push({
        step: 'read-review-json',
        message: err instanceof Error ? err.message : String(err)
      });
    }
  }

  let cleanupPlan = null;
  let cleanupItem = null;
  try {
    cleanupPlan = await codeWorktreeCleanupPlan(root, normalized, {
      config: options.config,
      limit: Math.max(options.limit ?? 50, 100)
    });
    cleanupItem = cleanupPlan.worktrees.find((item) => {
      if (inspected.taskId && item.taskId === inspected.taskId) return true;
      if (inspected.runId && item.runId === inspected.runId) return true;
      return false;
    }) ?? null;
  } catch (err) {
    errors.push({
      step: 'code-worktree-cleanup-plan',
      message: err instanceof Error ? err.message : String(err)
    });
  }

  const actions = closeoutActions({
    inspected,
    worktreeExists,
    patchExists,
    patchVerify,
    reviewExists,
    reviewJsonExists,
    cleanupItem
  });
  const closeoutStatus = closeoutStatusFor({
    errors,
    actions,
    worktreeExists,
    patchExists,
    patchVerify,
    reviewExists,
    reviewJsonExists,
    cleanupItem
  });
  const closeout = {
    version: 1,
    closedAt,
    closeoutStatus,
    queue: normalized,
    taskId: inspected.taskId,
    runId: inspected.runId,
    title: inspected.title,
    status: inspected.status,
    sourceRunFile: inspected.file,
    taskPath: inspected.taskPath,
    worktree: inspected.worktree,
    worktreeState: {
      path: inspected.worktree?.path ?? null,
      exists: worktreeExists,
      dirty: Boolean(inspected.worktree?.dirty),
      currentDiffStat: diff?.diffStat ?? null,
      currentDiffNameStatus: diff?.diffNameStatus ?? null,
      currentUntracked: diff?.untracked ?? null
    },
    verification: inspected.verification,
    verifyOk: inspected.verifyOk,
    patchExport: {
      patchFile: patchRel,
      exists: patchExists,
      manifestFile: path.relative(root, patchManifestFile),
      manifestExists: patchManifestExists,
      manifest: patchManifest
    },
    patchVerify,
    applyPlan,
    review: {
      reviewFile: reviewRel,
      exists: reviewExists,
      jsonFile: path.relative(root, reviewJsonFile),
      jsonExists: reviewJsonExists,
      json: reviewJson
    },
    cleanup: {
      recommendation: cleanupItem?.recommendation ?? null,
      exists: cleanupItem?.exists ?? worktreeExists,
      patchStatus: cleanupItem?.patchVerify?.status ?? null,
      commands: cleanupItem?.recommendedCommands ?? [],
      skippedReason: cleanupItem ? null : 'not_found_in_cleanup_plan'
    },
    actions,
    errors
  };

  const markdown = renderCodeTaskCloseoutMarkdown(closeout);
  const outputFile = resolveCloseoutOutputPath(root, normalized, inspected, options.output);
  if ((await exists(outputFile)) && !options.force) {
    throw new Error(`Closeout artifact already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  await writeFile(outputFile, markdown);
  const jsonFile = `${outputFile}.json`;
  await writeJson(jsonFile, closeout);
  return {
    ...closeout,
    closeoutFile: path.relative(root, outputFile),
    jsonFile: path.relative(root, jsonFile),
    markdown
  };
}

export async function codeTaskAutoflow(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const until = normalizeAutoflowUntil(options.until ?? 'review');
  const inspected = await codeWorktreeInspect(root, normalized, options);
  const startedAt = new Date().toISOString();
  const idOptions = {
    taskId: options.taskId,
    runId: options.runId,
    limit: options.limit
  };
  const steps = [];
  const errors = [];

  const patchFile = resolvePatchOutputPath(root, normalized, inspected, options.patch);
  const patchRel = path.relative(root, patchFile);
  const patchManifestRel = path.relative(root, `${patchFile}.json`);
  const reviewFile = resolveReviewBundleOutputPath(root, normalized, inspected, options.review);
  const reviewRel = path.relative(root, reviewFile);
  const reviewJsonRel = path.relative(root, `${reviewFile}.json`);
  const closeoutFile = resolveCloseoutOutputPath(root, normalized, inspected, options.closeout);
  const closeoutRel = path.relative(root, closeoutFile);
  const closeoutJsonRel = path.relative(root, `${closeoutFile}.json`);

  let patchExport = null;
  let patchVerify = null;
  let applyPlan = null;
  let review = null;
  let closeout = null;

  if (stageAtLeast(until, 'export')) {
    try {
      if ((await exists(patchFile)) && (await exists(`${patchFile}.json`)) && !options.force) {
        patchExport = {
          status: 'skipped_exists',
          patchFile: patchRel,
          manifestFile: patchManifestRel
        };
      } else {
        patchExport = await codeWorktreeExport(root, normalized, {
          ...idOptions,
          output: options.patch,
          force: options.force
        });
      }
      steps.push({
        name: 'export',
        status: patchExport.status ?? 'created',
        artifact: patchExport.patchFile,
        sidecar: patchExport.manifestFile
      });
    } catch (err) {
      errors.push(stepError('export', err));
      steps.push({ name: 'export', status: 'error' });
    }
  }

  if (stageAtLeast(until, 'verify') && await exists(patchFile)) {
    try {
      patchVerify = await codePatchVerify(root, {
        patch: patchRel,
        timeoutMs: options.timeoutMs
      });
      steps.push({
        name: 'verify',
        status: patchVerify.status,
        ok: patchVerify.ok,
        artifact: patchVerify.patchFile
      });
    } catch (err) {
      errors.push(stepError('verify', err));
      steps.push({ name: 'verify', status: 'error' });
    }
  }

  if (stageAtLeast(until, 'plan') && await exists(patchFile)) {
    try {
      applyPlan = await codePatchApplyPlan(root, {
        patch: patchRel,
        timeoutMs: options.timeoutMs,
        allowDirty: options.allowDirty
      });
      steps.push({
        name: 'apply-plan',
        status: applyPlan.status,
        ok: applyPlan.ok,
        canApply: applyPlan.canApply,
        artifact: applyPlan.patchFile
      });
    } catch (err) {
      errors.push(stepError('apply-plan', err));
      steps.push({ name: 'apply-plan', status: 'error' });
    }
  }

  if (stageAtLeast(until, 'review')) {
    try {
      if ((await exists(reviewFile)) && (await exists(`${reviewFile}.json`)) && !options.force) {
        review = {
          status: 'skipped_exists',
          reviewFile: reviewRel,
          jsonFile: reviewJsonRel
        };
      } else {
        review = await codeReviewBundle(root, normalized, {
          ...idOptions,
          output: options.review,
          force: options.force,
          timeoutMs: options.timeoutMs,
          allowDirty: options.allowDirty
        });
      }
      steps.push({
        name: 'review',
        status: review.status ?? 'created',
        artifact: review.reviewFile,
        sidecar: review.jsonFile
      });
    } catch (err) {
      errors.push(stepError('review', err));
      steps.push({ name: 'review', status: 'error' });
    }
  }

  if (stageAtLeast(until, 'closeout')) {
    try {
      if ((await exists(closeoutFile)) && (await exists(`${closeoutFile}.json`)) && !options.force) {
        closeout = {
          closeoutStatus: 'skipped_exists',
          closeoutFile: closeoutRel,
          jsonFile: closeoutJsonRel
        };
      } else {
        closeout = await codeTaskCloseout(root, normalized, {
          ...idOptions,
          config: options.config,
          output: options.closeout,
          force: options.force,
          timeoutMs: options.timeoutMs,
          allowDirty: options.allowDirty
        });
      }
      steps.push({
        name: 'closeout',
        status: closeout.closeoutStatus ?? closeout.status ?? 'created',
        artifact: closeout.closeoutFile,
        sidecar: closeout.jsonFile
      });
    } catch (err) {
      errors.push(stepError('closeout', err));
      steps.push({ name: 'closeout', status: 'error' });
    }
  }

  return {
    version: 1,
    queue: normalized,
    taskId: inspected.taskId,
    runId: inspected.runId,
    title: inspected.title,
    sourceRunFile: inspected.file,
    startedAt,
    finishedAt: new Date().toISOString(),
    until,
    ok: errors.length === 0,
    status: errors.length === 0 ? 'completed' : 'needs_attention',
    safety: {
      appliedPatch: false,
      cleanedWorktree: false,
      changedQueueState: false,
      stagedCommittedPushedOrMerged: false
    },
    artifacts: {
      patchFile: patchRel,
      patchManifestFile: patchManifestRel,
      reviewFile: reviewRel,
      reviewJsonFile: reviewJsonRel,
      closeoutFile: closeoutRel,
      closeoutJsonFile: closeoutJsonRel
    },
    patchExport,
    patchVerify,
    applyPlan,
    review: review ? stripLargeMarkdown(review) : null,
    closeout: closeout ? stripLargeMarkdown(closeout) : null,
    steps,
    errors
  };
}

export async function codeTaskFinish(root, queue, options = {}) {
  if (!options.confirmApply) {
    throw new Error('code-task-finish requires --confirm-apply.');
  }
  if (!options.confirmCleanup) {
    throw new Error('code-task-finish requires --confirm-cleanup.');
  }
  const normalized = normalizeLoopId(queue);
  const inspected = await codeWorktreeInspect(root, normalized, options);
  const startedAt = new Date().toISOString();
  const errors = [];
  const steps = [];

  // Checked before anything is applied or removed, so an existing record can
  // never stop a finish halfway. The record of a finish that stopped with
  // needs_attention is this command's own and is replaced by a rerun; a
  // finished (or unreadable) record needs --force.
  const outputFile = resolveFinishOutputPath(root, normalized, inspected, options.output);
  let previous = (await exists(outputFile)) ? await readJson(`${outputFile}.json`).catch(() => null) : null;
  // A requeued task's earlier finish is history, not this run's record: keep
  // it beside the new one under its run id.
  if (previous?.status === 'finished' && previous.runId && inspected.runId && previous.runId !== inspected.runId && !options.output) {
    const kept = outputFile.replace(/\.md$/, `.${sanitizeFileSegment(previous.runId)}.md`);
    await rename(`${outputFile}.json`, `${kept}.json`);
    await rename(outputFile, kept);
    previous = null;
  }
  if ((await exists(outputFile)) && !options.force && previous?.status !== 'needs_attention') {
    throw new Error(`Finish artifact already exists: ${path.relative(root, outputFile)}${previous?.status === 'finished' ? ' (the task already finished)' : ''}. Use --force to overwrite.`);
  }
  const timeoutMs = options.timeoutMs ?? 120000;

  const patchFile = resolvePatchOutputPath(root, normalized, inspected, options.patch);
  const patchRel = path.relative(root, patchFile);
  const patchExists = await exists(patchFile);
  const patchManifestExists = await exists(`${patchFile}.json`);
  const reviewFile = resolveReviewBundleOutputPath(root, normalized, inspected, options.review);
  const reviewRel = path.relative(root, reviewFile);
  const reviewExists = await exists(reviewFile);
  const reviewJsonExists = await exists(`${reviewFile}.json`);
  const closeoutFile = resolveCloseoutOutputPath(root, normalized, inspected, options.closeout);
  const closeoutRel = path.relative(root, closeoutFile);
  const closeoutExists = await exists(closeoutFile);
  const closeoutJsonExists = await exists(`${closeoutFile}.json`);

  if (!patchExists) errors.push({ step: 'gate', message: `Default patch export is missing: ${patchRel}` });
  if (!patchManifestExists) errors.push({ step: 'gate', message: `Default patch manifest is missing: ${patchRel}.json` });
  if (!reviewExists || !reviewJsonExists) errors.push({ step: 'gate', message: `Review bundle is incomplete: ${reviewRel}` });
  if (!closeoutExists || !closeoutJsonExists) errors.push({ step: 'gate', message: `Closeout artifact is incomplete: ${closeoutRel}` });
  // Land only work the final judge (or a person) accepted: a task that is
  // waiting for a revision, a review or an answer is not finished.
  const taskId = inspected.raw?.taskId;
  const located = taskId ? await findTaskFile(root, normalized, taskId).catch(() => null) : null;
  const taskState = located ? (await readJson(located.file).catch(() => null))?.status ?? located.subdir : null;
  if (located && taskState !== 'completed' && !options.allowUnaccepted) {
    errors.push({ step: 'gate', message: `Task ${taskId} is ${taskState} (in ${located.subdir}/), not completed; nothing was applied. Finish it once it is accepted, or pass --allow-unaccepted to land it anyway.` });
  }

  // The patch file must be exactly what was exported: a trimmed or truncated
  // file would apply partially, and the hunks it lost would be removed with
  // the worktree below.
  let patchIntegrity = null;
  if (patchExists && patchManifestExists) {
    patchIntegrity = await verifyPatchExportIntegrity(root, patchRel).catch((err) => ({ ok: false, reason: err instanceof Error ? err.message : String(err) }));
    steps.push({ name: 'patch-integrity', status: patchIntegrity.ok ? 'matches_manifest' : 'mismatch', ok: patchIntegrity.ok, reason: patchIntegrity.reason });
    if (!patchIntegrity.ok) {
      errors.push({
        step: 'patch-integrity',
        message: `${patchIntegrity.reason}: ${patchRel} does not match its export manifest; nothing was applied and the worktree was kept. Re-export it with \`${patchReexportCommand(root, normalized, inspected)}\`, refresh the review bundle and closeout, then run code-task-finish again.`
      });
    }
  }

  // The safety net, checked before anything is applied: the export must
  // reproduce the worktree exactly (and hold no submodule change), so a
  // lossy export is refused while nothing has changed yet.
  let exportCheck = null;
  let worktreeFull = null;
  let patchSha256 = null;
  let exportPatch = null;
  if (patchIntegrity?.ok) {
    try { worktreeFull = resolveWorktreePath(root, inspected.worktree?.path); } catch { worktreeFull = null; }
    exportPatch = (await loadNormalizedPatch(root, patchRel)).patch;
    patchSha256 = createHash('sha256').update(exportPatch).digest('hex');
    if (worktreeFull && (await exists(worktreeFull))) {
      exportCheck = await verifyExportReproducesWorktree(worktreeFull, inspected.worktree?.baseHead, exportPatch, { timeoutMs });
      steps.push({ name: 'export-check', status: exportCheck.ok ? 'reproduces_worktree' : exportCheck.reason, ok: exportCheck.ok });
      if (!exportCheck.ok) {
        errors.push({ step: 'export-check', message: `${exportCheck.reason}: ${exportCheck.detail}; nothing was applied and the worktree was kept` });
      }
    }
  }

  // The patch counts as already applied only when an earlier finish of this
  // task recorded applying this exact export and the checkout still holds
  // exactly the state that apply produced; a rerun then only verifies and
  // cleans up. The checkout's content alone never counts: a patch can
  // reverse-apply (or apply again) against an identical block elsewhere.
  // The record is a plain runtime file, so it is accepted only when it lists
  // exactly the paths the export changes, each in a changed state, and is
  // bound to this task's run, worktree and base as the export manifest
  // records them; any other record claiming this export refuses.
  let alreadyApplied = false;
  let priorApply = null;
  let recorded = null;
  if (exportCheck?.ok && previous?.appliedExport?.patchSha256 === patchSha256
    && (previous.safety?.appliedPatch || previous.safety?.patchAlreadyApplied)) {
    const manifest = await readJson(path.resolve(root, `${patchRel}.json`)).catch(() => null);
    const checked = checkAppliedExportRecord(previous.appliedExport, exportCheck.changes, manifest, inspected);
    if (!checked.ok) {
      steps.push({ name: 'applied-record', status: 'unverifiable', ok: false, reason: checked.reason });
      errors.push({ step: 'applied-record', message: `recorded_apply_unverifiable: ${path.relative(root, `${outputFile}.json`)} says an earlier code-task-finish applied this export, but ${checked.reason}; nothing was applied and the worktree was kept. Check the checkout: if it holds the task's change, remove the worktree with \`git worktree remove --force ${shellQuote(worktreeFull ?? inspected.worktree?.path ?? 'the worktree')}\`; otherwise delete that record and run code-task-finish again.` });
    } else {
      recorded = { ...previous.appliedExport, expected: checked.expected };
      priorApply = await verifyCheckoutMatches(root, recorded.expected, { timeoutMs });
      alreadyApplied = priorApply.ok;
    }
  }

  let applyPlan = null;
  if (patchExists) {
    try {
      applyPlan = await codePatchApplyPlan(root, {
        patch: patchRel,
        timeoutMs,
        allowDirty: options.allowDirty
      });
      steps.push({
        name: 'apply-plan',
        status: alreadyApplied ? 'already_applied' : applyPlan.status,
        ok: applyPlan.ok || alreadyApplied,
        canApply: applyPlan.canApply
      });
      if (!applyPlan.canApply && !alreadyApplied) {
        const earlier = priorApply && !priorApply.ok
          ? ` (an earlier code-task-finish applied this export, but the checkout no longer holds what it applied: ${priorApply.reason})`
          : '';
        errors.push({ step: 'apply-plan', message: `Patch is not ready to apply: ${applyPlan.status}${earlier}` });
      }
    } catch (err) {
      errors.push(stepError('apply-plan', err));
      steps.push({ name: 'apply-plan', status: 'error' });
    }
  }

  // Everything that can refuse runs before applying: the exact state the
  // checkout must hold afterwards is worked out now (see planExactApply).
  let applyCheck = null;
  if (exportCheck?.ok && !alreadyApplied) {
    applyCheck = await planExactApply(root, exportCheck, exportPatch, { timeoutMs });
    steps.push({ name: 'apply-check', status: applyCheck.ok ? (applyCheck.mergedPaths > 0 ? 'merges_cleanly' : 'clean') : applyCheck.reason, ok: applyCheck.ok });
    if (!applyCheck.ok) {
      const worktreeRel = inspected.worktree?.path ?? 'the worktree';
      const hint = applyCheck.reason === 'checkout_already_has_change'
        ? ` If you applied this export yourself, check the checkout, then remove the worktree with \`git worktree remove --force ${shellQuote(worktreeFull ?? worktreeRel)}\`.`
        : applyCheck.reason === 'apply_check_timed_out' ? ''
          : ` Merge the change by hand (for example \`git apply --3way ${patchRel}\` from the top of the checkout), then remove the worktree with \`git worktree remove --force ${shellQuote(worktreeFull ?? worktreeRel)}\`; or rebase the task's work and export it again.`;
      errors.push({ step: 'apply-check', message: `${applyCheck.reason}: ${applyCheck.detail} and the worktree was kept.${hint}` });
    }
  }
  const expectedState = alreadyApplied ? recorded.expected : applyCheck?.ok ? applyCheck.expected : null;

  let cleanupItem = null;
  let cleanupGateResult = null;
  try {
    const cleanupPlan = await codeWorktreeCleanupPlan(root, normalized, {
      config: options.config,
      limit: Math.max(options.limit ?? 50, 100),
      timeoutMs
    });
    cleanupItem = cleanupPlan.worktrees.find((item) => {
      if (inspected.taskId && item.taskId === inspected.taskId) return true;
      if (inspected.runId && item.runId === inspected.runId) return true;
      return false;
    }) ?? null;
    // The plan calls an already-applied patch rejected; it is reviewed and
    // in the checkout, so the worktree is a cleanup candidate after all.
    if (alreadyApplied && cleanupItem?.recommendation === 'patch_rejected_review_worktree') {
      cleanupItem = { ...cleanupItem, recommendation: 'review_then_cleanup' };
    }
    if (!cleanupItem) {
      errors.push({ step: 'cleanup-gate', message: 'Task was not found in cleanup plan.' });
      cleanupGateResult = { ok: false, reason: 'not_found_in_cleanup_plan' };
    } else {
      // The export check above just proved the export reproduces the
      // worktree, so the gate need not re-read the whole pending patch.
      cleanupGateResult = await cleanupGate(root, normalized, cleanupItem, {
        patchApplied: alreadyApplied,
        unchangedSinceExport: exportCheck?.ok ? async () => true : null
      });
      // Refuse before applying anything while the task is running, queued or
      // waiting for human input (it would continue in this worktree); the
      // removal below re-checks under the queue lock.
      if (cleanupGateResult.ok && cleanupItem.worktree?.path) {
        const inUse = await inUseWorktreeNames(root, normalized, WORKTREE_IN_USE_SUBDIRS);
        if (inUse.has(path.basename(cleanupItem.worktree.path))) cleanupGateResult = { ok: false, reason: 'task_in_progress' };
      }
      steps.push({
        name: 'cleanup-gate',
        status: cleanupGateResult.ok ? 'ready' : 'blocked',
        ok: cleanupGateResult.ok,
        reason: cleanupGateResult.reason
      });
      if (!cleanupGateResult.ok) {
        errors.push({ step: 'cleanup-gate', message: cleanupGateResult.reason });
      }
    }
  } catch (err) {
    errors.push(stepError('cleanup-gate', err));
    steps.push({ name: 'cleanup-gate', status: 'error' });
  }
  if (errors.length === 0 && !expectedState) {
    errors.push({ step: 'apply-check', message: 'apply_check_missing: the export could not be checked against the worktree and the checkout; nothing was applied and the worktree was kept' });
  }

  let patchApply = null;
  let cleanup = null;
  let appliedExport = null;
  const finishRecord = () => ({
    version: 1,
    queue: normalized,
    taskId: inspected.taskId,
    runId: inspected.runId,
    title: inspected.title,
    sourceRunFile: inspected.file,
    startedAt,
    finishedAt: new Date().toISOString(),
    status: errors.length === 0 ? 'finished' : 'needs_attention',
    ok: errors.length === 0,
    artifacts: {
      patchFile: patchRel,
      patchManifestFile: `${patchRel}.json`,
      reviewFile: reviewRel,
      reviewJsonFile: `${reviewRel}.json`,
      closeoutFile: closeoutRel,
      closeoutJsonFile: `${closeoutRel}.json`
    },
    gates: {
      patchExists,
      patchManifestExists,
      reviewExists,
      reviewJsonExists,
      closeoutExists,
      closeoutJsonExists,
      patchIntegrity,
      applyPlan,
      cleanupGate: cleanupGateResult,
      exportCheck: exportCheck ? { ok: exportCheck.ok, reason: exportCheck.reason, detail: exportCheck.detail ?? null, changedPaths: exportCheck.changes?.length ?? null } : null,
      applyCheck: applyCheck ? { ok: applyCheck.ok, reason: applyCheck.reason, detail: applyCheck.detail ?? null, mergedPaths: applyCheck.mergedPaths ?? null } : null
    },
    patchApply,
    cleanup,
    // What this task's finish applied, and the exact state of each changed
    // path right after that apply: the only proof a rerun accepts that the
    // patch is already in the checkout.
    appliedExport,
    steps,
    errors,
    safety: {
      requiredConfirmApply: true,
      requiredConfirmCleanup: true,
      appliedPatch: Boolean(patchApply?.applied),
      patchAlreadyApplied: alreadyApplied,
      cleanedWorktree: Boolean(cleanup?.removed),
      changedQueueState: false,
      stagedCommittedPushedOrMerged: false,
      deletedBranch: false
    }
  });
  const jsonFile = `${outputFile}.json`;
  const writeRecord = async (finish) => {
    await mkdir(path.dirname(outputFile), { recursive: true });
    await writeFile(outputFile, renderCodeTaskFinishMarkdown(finish));
    await writeJson(jsonFile, finish);
  };

  if (errors.length === 0 && alreadyApplied) {
    patchApply = { status: 'already_applied', ok: true, applied: false, alreadyApplied: true };
    steps.push({ name: 'apply', status: 'already_applied', ok: true, applied: false });
    appliedExport = recorded;
  } else if (errors.length === 0) {
    patchApply = await codePatchApply(root, {
      patch: patchRel,
      timeoutMs,
      allowDirty: options.allowDirty,
      confirmApply: true
    });
    steps.push({
      name: 'apply',
      status: patchApply.status,
      ok: patchApply.ok,
      applied: patchApply.applied
    });
    if (!patchApply.applied) {
      errors.push({ step: 'apply', message: `Patch was not applied: ${patchApply.status}` });
    } else {
      appliedExport = {
        patchFile: patchRel,
        patchSha256,
        appliedAt: patchApply.appliedAt,
        runId: inspected.runId ?? null,
        worktreePath: inspected.worktree?.path ?? null,
        baseHead: inspected.worktree?.baseHead ?? null,
        expected: expectedState
      };
      // Recorded at once, so a finish that stops (or dies) from here on can
      // be rerun: the rerun sees this record and only verifies and cleans up.
      await writeRecord({ ...finishRecord(), status: 'needs_attention', ok: false, errors: [...errors, { step: 'cleanup', message: 'stopped after applying the patch, before the worktree was removed; rerun code-task-finish' }] });
    }
  }

  if (errors.length === 0 && cleanupItem) {
    // Same rule as code-worktree-cleanup: take the queue lock (renewed while
    // held) so no runner is mid-task, never remove the worktree of a task that
    // is active, queued or waiting, and re-run the cleanup gate right before
    // the removal, since the worktree or the export may have changed while
    // the patch was being applied.
    const held = await holdCleanupQueueLock(root, normalized, options.lockLeaseMs ?? 10 * 60 * 1000);
    const blocked = (reason, message) => {
      cleanup = {
        worktree: cleanupItem.worktree?.path ?? null,
        branch: cleanupItem.worktree?.branch ?? null,
        recommendation: cleanupItem.recommendation,
        removed: false,
        reason
      };
      steps.push({ name: 'cleanup', status: 'blocked', ok: false, reason });
      errors.push({ step: 'cleanup', message });
    };
    let appliedCheck = null;
    try {
      const inUse = await inUseWorktreeNames(root, normalized, WORKTREE_IN_USE_SUBDIRS);
      const recheck = inUse.has(path.basename(cleanupItem.worktree.path))
        ? null
        : await refreshedCleanupGate(root, normalized, cleanupItem, {
          patchApplied: true,
          unchangedSinceExport: worktreeFull && exportCheck?.worktreeTree
            ? async () => (await currentWorktreeTree(worktreeFull, timeoutMs).catch(() => null)) === exportCheck.worktreeTree
            : null
        });
      const recovery = `inspect the checkout with \`git status\` and \`git diff\`; rerun code-task-finish once the checkout holds exactly what this finish applied (it then only verifies and cleans up), or undo the change with \`git apply -R ${patchRel}\` from the top of the checkout`;
      if (!recheck) {
        blocked('task_in_progress', 'task_in_progress: the task is active, queued or waiting for input; worktree kept');
      } else if (!recheck.gate.ok) {
        blocked(recheck.gate.reason, `${recheck.gate.reason}: the cleanup gate failed right before removal; the patch was applied but the worktree was kept for review. To recover, ${recovery}`);
      } else if (!(appliedCheck = await verifyCheckoutMatches(root, expectedState, { timeoutMs })).ok) {
        // Last line of defence: the worktree is only removed when every path
        // the export changes is exactly in the state worked out before
        // applying.
        const reason = appliedCheck.timedOut ? 'applied_changes_check_timed_out' : 'applied_changes_mismatch';
        blocked(reason, `${reason}: ${appliedCheck.reason}; the patch was applied but the worktree was kept. To recover, ${appliedCheck.timedOut ? 'rerun code-task-finish with a larger --timeout-ms' : recovery}`);
      } else if (!(await held.stillOwned())) {
        blocked('queue_lock_lost', `queue_lock_lost: the queue lock was taken over during finish; the patch was applied but the worktree was kept. To recover, ${recovery}`);
      } else {
        const full = resolveWorktreePath(root, recheck.item.worktree.path);
        const forceFlag = recheck.item.worktree?.dirty ? ' --force' : '';
        const remove = await runCommand(`git worktree remove${forceFlag} ${shellQuote(full)}`, {
          cwd: root,
          timeoutMs: options.timeoutMs ?? 120000
        });
        cleanup = {
          worktree: cleanupItem.worktree?.path ?? null,
          branch: cleanupItem.worktree?.branch ?? null,
          recommendation: cleanupItem.recommendation,
          removed: remove.exitCode === 0,
          remove: compactCommandResult(remove)
        };
        steps.push({
          name: 'cleanup',
          status: cleanup.removed ? 'removed' : 'remove_failed',
          ok: cleanup.removed
        });
        if (!cleanup.removed) {
          errors.push({ step: 'cleanup', message: 'git worktree remove failed' });
        }
      }
    } finally {
      await held.release();
    }
  }

  const finish = finishRecord();
  await writeRecord(finish);
  return {
    ...finish,
    finishFile: path.relative(root, outputFile),
    jsonFile: path.relative(root, jsonFile)
  };
}

export async function codeTaskAutoflowBatch(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  if (options.patch || options.review || options.closeout) {
    throw new Error('code-task-autoflow --all-actionable does not support custom output paths.');
  }
  const until = normalizeAutoflowUntil(options.until ?? 'review');
  const status = await codeTaskStatus(root, normalized, {
    config: options.config,
    limit: options.limit ?? 20
  });
  const candidates = status.tasks.filter((task) => taskAutoflowActionable(task, until));
  const results = [];
  for (const task of candidates) {
    try {
      results.push(await codeTaskAutoflow(root, normalized, {
        config: options.config,
        taskId: task.taskId,
        runId: task.taskId ? undefined : task.runId,
        limit: options.lookupLimit,
        until,
        force: options.force,
        timeoutMs: options.timeoutMs,
        allowDirty: options.allowDirty
      }));
    } catch (err) {
      results.push({
        version: 1,
        queue: normalized,
        taskId: task.taskId,
        runId: task.runId,
        title: task.title,
        until,
        ok: false,
        status: 'needs_attention',
        steps: [],
        errors: [stepError('autoflow', err)]
      });
    }
  }
  const counts = {};
  for (const result of results) counts[result.status] = (counts[result.status] ?? 0) + 1;
  return {
    version: 1,
    queue: normalized,
    generatedAt: new Date().toISOString(),
    until,
    inspectedTasks: status.tasks.length,
    candidateTasks: candidates.length,
    ok: results.every((result) => result.ok),
    status: results.every((result) => result.ok) ? 'completed' : 'needs_attention',
    counts,
    safety: {
      appliedPatch: false,
      cleanedWorktree: false,
      changedQueueState: false,
      stagedCommittedPushedOrMerged: false
    },
    skipped: status.tasks
      .filter((task) => !candidates.includes(task))
      .map((task) => ({
        taskId: task.taskId,
        runId: task.runId,
        overallStatus: task.overallStatus,
        reason: 'not_actionable_for_autoflow'
      })),
    results
  };
}

export async function codeTaskStatus(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const limit = options.limit ?? 20;
  const entries = (await recentRuns(root, normalized, { limit: Math.max(limit, 100) }))
    .filter((entry) => entry.run?.queue === normalized && entry.run?.worktree)
    .reverse()
    .filter((entry) => {
      if (options.runId && entry.run.runId !== options.runId) return false;
      if (options.taskId && entry.run.taskId !== options.taskId) return false;
      return true;
    })
    .slice(0, limit);

  let cleanupPlan = null;
  let cleanupError = null;
  try {
    cleanupPlan = await codeWorktreeCleanupPlan(root, normalized, {
      config: options.config,
      limit: Math.max(limit, 100)
    });
  } catch (err) {
    cleanupError = err instanceof Error ? err.message : String(err);
  }

  const tasks = [];
  for (const entry of entries) {
    const summary = codeWorktreeSummary(entry);
    const cleanupItem = cleanupPlan?.worktrees.find((item) => {
      if (summary.taskId && item.taskId === summary.taskId) return true;
      if (summary.runId && item.runId === summary.runId) return true;
      return false;
    }) ?? null;
    tasks.push(await codeTaskLedgerItem(root, normalized, summary, cleanupItem));
  }

  const counts = {};
  for (const task of tasks) counts[task.overallStatus] = (counts[task.overallStatus] ?? 0) + 1;
  return {
    version: 1,
    queue: normalized,
    generatedAt: new Date().toISOString(),
    inspectedRuns: entries.length,
    cleanupPlanError: cleanupError,
    counts,
    tasks
  };
}

export async function codeTaskDashboard(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const limit = options.limit ?? 20;
  const [queueSummary, taskStatus, cleanupPlan] = await Promise.all([
    queueStatus(root, normalized),
    codeTaskStatus(root, normalized, {
      config: options.config,
      limit
    }),
    codeWorktreeCleanupPlan(root, normalized, {
      config: options.config,
      limit: Math.max(limit, 50)
    })
  ]);

  const buckets = {
    needsPatchExport: [],
    needsReview: [],
    needsCloseout: [],
    readyToFinish: [],
    needsCleanup: [],
    blocked: [],
    ready: [],
    closed: [],
    landed: []
  };
  const actionCounts = {
    patchExport: 0,
    reviewBundle: 0,
    closeout: 0,
    finish: 0,
    cleanup: 0,
    manualReview: 0
  };

  for (const task of taskStatus.tasks) {
    const compact = compactDashboardTask(task);
    if (task.overallStatus === 'needs_patch_export') buckets.needsPatchExport.push(compact);
    else if (task.overallStatus === 'needs_review') buckets.needsReview.push(compact);
    else if (task.overallStatus === 'needs_closeout') buckets.needsCloseout.push(compact);
    else if (task.overallStatus === 'ready_to_finish') buckets.readyToFinish.push(compact);
    else if (task.overallStatus === 'needs_cleanup') buckets.needsCleanup.push(compact);
    else if (String(task.overallStatus ?? '').startsWith('blocked_')) buckets.blocked.push(compact);
    else if (task.overallStatus === 'landed') buckets.landed.push(compact);
    else if (task.overallStatus === 'closed') buckets.closed.push(compact);
    else buckets.ready.push(compact);

    for (const action of task.nextActions ?? []) {
      if (action.includes('code-worktree-export')) actionCounts.patchExport += 1;
      else if (action.includes('code-review-bundle')) actionCounts.reviewBundle += 1;
      else if (action.includes('code-task-closeout')) actionCounts.closeout += 1;
      else if (action.includes('code-task-finish')) actionCounts.finish += 1;
      else if (action.includes('code-worktree-cleanup')) actionCounts.cleanup += 1;
      else actionCounts.manualReview += 1;
    }
  }

  const priority = [
    ...buckets.blocked,
    ...buckets.needsPatchExport,
    ...buckets.needsReview,
    ...buckets.needsCloseout,
    ...buckets.readyToFinish,
    ...buckets.needsCleanup
  ];
  const recommendedCommands = [];
  if (buckets.needsPatchExport.length > 0 || buckets.needsReview.length > 0) {
    recommendedCommands.push(`loop-engineering code-task-autoflow --queue ${normalized} --all-actionable`);
  }
  if (buckets.needsCloseout.length > 0) {
    recommendedCommands.push(`loop-engineering code-task-autoflow --queue ${normalized} --all-actionable --until closeout`);
  }
  if (buckets.readyToFinish.length > 0) {
    recommendedCommands.push('Review ready_to_finish tasks individually, then run code-task-finish with --confirm-apply --confirm-cleanup for one task at a time.');
  }
  if (buckets.needsCleanup.length > 0 || cleanupPlan.orphanWorktrees.length > 0) {
    recommendedCommands.push(`loop-engineering code-worktree-cleanup-plan --queue ${normalized}`);
  }

  return {
    version: 1,
    queue: normalized,
    generatedAt: new Date().toISOString(),
    queueSummary,
    taskSummary: {
      inspectedRuns: taskStatus.inspectedRuns,
      counts: taskStatus.counts,
      cleanupPlanError: taskStatus.cleanupPlanError
    },
    actionCounts,
    cleanupSummary: {
      cleanupCandidates: cleanupPlan.cleanupCandidates.length,
      unexportedDirty: cleanupPlan.unexportedDirty.length,
      rejectedPatches: cleanupPlan.rejectedPatches.length,
      missingWorktrees: cleanupPlan.missingWorktrees.length,
      orphanWorktrees: cleanupPlan.orphanWorktrees.length
    },
    buckets,
    priority,
    recommendedCommands,
    safety: {
      readOnly: true,
      appliedPatch: false,
      cleanedWorktree: false,
      changedQueueState: false,
      stagedCommittedPushedOrMerged: false
    }
  };
}

function compactDashboardTask(task) {
  return {
    taskId: task.taskId,
    runId: task.runId,
    title: task.title,
    overallStatus: task.overallStatus,
    taskState: task.taskState,
    finishedAt: task.finishedAt,
    verifyOk: task.verifyOk,
    worktree: {
      exists: task.worktree?.exists ?? false,
      dirty: task.worktree?.dirty ?? false,
      path: task.worktree?.path ?? null
    },
    patch: {
      exists: task.patch?.exists ?? false,
      verifyStatus: task.patch?.verifyStatus ?? null
    },
    review: {
      exists: task.review?.exists ?? false
    },
    closeout: {
      exists: task.closeout?.exists ?? false,
      status: task.closeout?.status ?? null
    },
    finish: {
      exists: task.finish?.exists ?? false,
      status: task.finish?.status ?? null
    },
    cleanup: {
      recommendation: task.cleanup?.recommendation ?? null
    },
    nextActions: task.nextActions ?? []
  };
}

function patchReexportCommand(root, queue, item) {
  const id = item.taskId ? `--task-id ${shellQuote(item.taskId)}` : `--run-id ${shellQuote(item.runId ?? '')}`;
  return `loop-engineering code-worktree-export --root ${shellQuote(root)} --queue ${queue} ${id} --force`;
}

function resolveCloseoutOutputPath(root, queue, summary, output) {
  if (output) {
    return path.resolve(root, safeRelativePath(output, 'closeout output'));
  }
  const fileBase = `${sanitizeFileSegment(summary.taskId ?? summary.runId ?? 'worktree')}.md`;
  return path.join(queueSubdirFor(root, queue, 'closeouts'), fileBase);
}

function resolveFinishOutputPath(root, queue, summary, output) {
  if (output) {
    return path.resolve(root, safeRelativePath(output, 'finish output'));
  }
  const fileBase = `${sanitizeFileSegment(summary.taskId ?? summary.runId ?? 'worktree')}.md`;
  return path.join(queueSubdirFor(root, queue, 'finishes'), fileBase);
}

function renderCodeReviewBundleMarkdown(bundle) {
  const lines = [];
  lines.push(`# Loop Code Review: ${bundle.title ?? bundle.taskId ?? bundle.runId}`);
  lines.push('');
  lines.push(`- Queue: \`${bundle.queue}\``);
  lines.push(`- Task: \`${bundle.taskId ?? 'unknown'}\``);
  lines.push(`- Run: \`${bundle.runId ?? 'unknown'}\``);
  lines.push(`- Status: \`${bundle.status ?? 'unknown'}\``);
  lines.push(`- Generated: \`${bundle.generatedAt}\``);
  lines.push(`- Source run: \`${bundle.sourceRunFile ?? 'unknown'}\``);
  if (bundle.taskPath) lines.push(`- Task artifact: \`${bundle.taskPath}\``);
  lines.push('');

  lines.push('## Worktree');
  if (bundle.worktree) {
    lines.push(`- Branch: \`${bundle.worktree.branch ?? 'unknown'}\``);
    lines.push(`- Path: \`${bundle.worktree.path ?? 'unknown'}\``);
    lines.push(`- Dirty: \`${bundle.worktree.dirty ? 'yes' : 'no'}\``);
    if (bundle.worktree.head) lines.push(`- Head: \`${bundle.worktree.head}\``);
  } else {
    lines.push('- None recorded.');
  }
  lines.push('');

  lines.push('## Verification');
  lines.push(`- Overall: \`${bundle.verifyOk ? 'ok' : 'failed'}\``);
  if (bundle.verification?.length) {
    for (const item of bundle.verification) {
      lines.push(`- \`${item.cmd}\`: exit \`${item.exitCode}\`${item.timedOut ? ' (timed out)' : ''}`);
    }
  } else {
    lines.push('- No verification commands recorded.');
  }
  lines.push('');

  lines.push('## Patch Export');
  lines.push(`- Patch file: \`${bundle.patchExport.patchFile}\``);
  lines.push(`- Exists: \`${bundle.patchExport.exists ? 'yes' : 'no'}\``);
  if (bundle.patchVerify) {
    lines.push(`- Verify: \`${bundle.patchVerify.status}\` ok=\`${bundle.patchVerify.ok ? 'yes' : 'no'}\``);
  }
  if (bundle.applyPlan) {
    lines.push(`- Apply plan: \`${bundle.applyPlan.status}\` canApply=\`${bundle.applyPlan.canApply ? 'yes' : 'no'}\``);
    if (bundle.applyPlan.dirtyAffected) {
      lines.push('');
      lines.push('Dirty affected files:');
      lines.push('');
      lines.push('```text');
      lines.push(trimTail(bundle.applyPlan.affectedStatus?.stdout ?? '', 4000).trimEnd());
      lines.push('```');
    }
  }
  lines.push('');

  lines.push('## Diff Summary');
  if (bundle.diff?.diffStat) {
    lines.push('');
    lines.push('```text');
    lines.push(bundle.diff.diffStat.trimEnd());
    lines.push('```');
  } else {
    lines.push('- No diff stat recorded.');
  }
  if (bundle.diff?.diffNameStatus) {
    lines.push('');
    lines.push('Changed files:');
    lines.push('');
    lines.push('```text');
    lines.push(bundle.diff.diffNameStatus.trimEnd());
    lines.push('```');
  }
  if (bundle.diff?.untracked) {
    lines.push('');
    lines.push('Untracked files:');
    lines.push('');
    lines.push('```text');
    lines.push(bundle.diff.untracked.trimEnd());
    lines.push('```');
  }
  lines.push('');

  if (bundle.errors.length > 0) {
    lines.push('## Collection Errors');
    for (const error of bundle.errors) {
      lines.push(`- \`${error.step}\`: ${error.message}`);
    }
    lines.push('');
  }

  if (bundle.diff?.patch) {
    lines.push('## Patch');
    lines.push('');
    lines.push('```diff');
    lines.push(bundle.diff.patch.trimEnd());
    lines.push('```');
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function closeoutActions({ inspected, worktreeExists, patchExists, patchVerify, reviewExists, reviewJsonExists, cleanupItem }) {
  const actions = [];
  const dirty = Boolean(inspected.worktree?.dirty);
  if (dirty && !patchExists) {
    actions.push(`Export patch: loop-engineering code-worktree-export --queue ${inspected.queue} --task-id ${inspected.taskId}`);
  }
  if (patchExists && patchVerify && !patchVerify.ok) {
    actions.push('Review rejected patch before applying or cleaning up.');
  }
  if (patchExists && (!reviewExists || !reviewJsonExists)) {
    actions.push(`Generate review bundle: loop-engineering code-review-bundle --queue ${inspected.queue} --task-id ${inspected.taskId}`);
  }
  if (worktreeExists && ['cleanup_candidate', 'review_then_cleanup'].includes(cleanupItem?.recommendation)) {
    actions.push(`Clean worktree: loop-engineering code-worktree-cleanup --queue ${inspected.queue} --task-id ${inspected.taskId} --confirm-cleanup`);
  }
  if (worktreeExists && cleanupItem?.recommendation === 'export_before_cleanup') {
    actions.push('Export and review the worktree before cleanup.');
  }
  if (worktreeExists && cleanupItem?.recommendation === 'patch_rejected_review_worktree') {
    actions.push('Resolve rejected patch or inspect the worktree manually before cleanup.');
  }
  return actions;
}

function closeoutStatusFor({ errors, actions, worktreeExists, patchExists, patchVerify, reviewExists, reviewJsonExists, cleanupItem }) {
  if (errors.length > 0) return 'needs_attention';
  if (patchExists && patchVerify && !patchVerify.ok) return 'blocked_patch_rejected';
  if (patchExists && (!reviewExists || !reviewJsonExists)) return 'needs_review';
  if (cleanupItem?.recommendation === 'export_before_cleanup') return 'needs_patch_export';
  if (cleanupItem?.recommendation === 'patch_rejected_review_worktree') return 'blocked_patch_rejected';
  if (worktreeExists && ['cleanup_candidate', 'review_then_cleanup'].includes(cleanupItem?.recommendation)) return 'needs_cleanup';
  if (!worktreeExists || cleanupItem?.recommendation === 'missing_worktree') return actions.length === 0 ? 'closed' : 'closed_with_notes';
  return actions.length === 0 ? 'ready' : 'needs_attention';
}

const AUTOFLOW_STAGES = ['export', 'verify', 'plan', 'review', 'closeout'];

function normalizeAutoflowUntil(value) {
  const normalized = String(value ?? 'review').trim().toLowerCase();
  if (!AUTOFLOW_STAGES.includes(normalized)) {
    throw new Error(`Unsupported autoflow stage: ${value}. Expected one of: ${AUTOFLOW_STAGES.join(', ')}.`);
  }
  return normalized;
}

function stageAtLeast(until, stage) {
  return AUTOFLOW_STAGES.indexOf(until) >= AUTOFLOW_STAGES.indexOf(stage);
}

export function stepError(step, err) {
  return {
    step,
    message: err instanceof Error ? err.message : String(err)
  };
}

function stripLargeMarkdown(value) {
  if (!value || typeof value !== 'object') return value;
  const { markdown: _markdown, ...rest } = value;
  return rest;
}

function taskAutoflowActionable(task, until) {
  if (['blocked_patch_rejected', 'closed'].includes(task.overallStatus)) return false;
  const actions = Array.isArray(task.nextActions) ? task.nextActions : [];
  if (actions.some((action) => action.includes('code-worktree-export'))) return true;
  if (actions.some((action) => action.includes('code-review-bundle'))) return true;
  if (stageAtLeast(until, 'closeout') && actions.some((action) => action.includes('code-task-closeout'))) return true;
  return false;
}

async function codeTaskLedgerItem(root, queue, summary, cleanupItem) {
  const taskInfo = summary.taskId
    ? await taskStateFor(root, queue, summary.taskId)
    : { state: null, file: null };
  const patchFile = resolvePatchOutputPath(root, queue, summary, null);
  const patchRel = path.relative(root, patchFile);
  const patchManifestFile = `${patchFile}.json`;
  const patchExists = await exists(patchFile);
  const patchManifestExists = await exists(patchManifestFile);
  const reviewFile = resolveReviewBundleOutputPath(root, queue, summary, null);
  const reviewJsonFile = `${reviewFile}.json`;
  const reviewExists = await exists(reviewFile);
  const reviewJsonExists = await exists(reviewJsonFile);
  const closeoutFile = resolveCloseoutOutputPath(root, queue, summary, null);
  const closeoutJsonFile = `${closeoutFile}.json`;
  const closeoutExists = await exists(closeoutFile);
  const closeoutJsonExists = await exists(closeoutJsonFile);
  let closeoutJson = null;
  if (closeoutJsonExists) {
    try {
      closeoutJson = await readJson(closeoutJsonFile);
    } catch {
      closeoutJson = { closeoutStatus: 'unreadable' };
    }
  }
  const finishFile = resolveFinishOutputPath(root, queue, summary, null);
  const finishJsonFile = `${finishFile}.json`;
  const finishExists = await exists(finishFile);
  const finishJsonExists = await exists(finishJsonFile);
  let finishJson = null;
  if (finishJsonExists) {
    try {
      finishJson = await readJson(finishJsonFile);
    } catch {
      finishJson = { status: 'unreadable', ok: false };
    }
  }

  const worktreeExists = cleanupItem?.exists ?? await recordedWorktreeExists(root, summary.worktree?.path);
  const patchVerifyStatus = cleanupItem?.patchVerify?.status ?? closeoutJson?.patchVerify?.status ?? null;
  const patchVerifyOk = cleanupItem?.patchVerify?.ok ?? closeoutJson?.patchVerify?.ok ?? null;
  const cleanupRecommendation = cleanupItem?.recommendation ?? (worktreeExists ? 'inspect' : 'missing_worktree');
  const closeoutStatus = closeoutJson?.closeoutStatus ?? null;
  const finishStatus = finishJson?.status ?? null;
  const finishOk = finishJson?.ok ?? null;
  const nextActions = statusNextActions({
    queue,
    summary,
    finishExists,
    finishStatus,
    finishOk,
    worktreeExists,
    patchExists,
    patchVerifyOk,
    reviewExists,
    reviewJsonExists,
    closeoutExists,
    closeoutStatus,
    cleanupRecommendation
  });
  const overallStatus = codeTaskOverallStatus({
    finishExists,
    finishStatus,
    finishOk,
    worktreeExists,
    patchExists,
    patchVerifyOk,
    reviewExists,
    reviewJsonExists,
    closeoutExists,
    closeoutStatus,
    cleanupRecommendation
  });

  return {
    taskId: summary.taskId,
    runId: summary.runId,
    title: summary.title,
    runStatus: summary.status,
    taskState: taskInfo.state,
    taskFile: taskInfo.file,
    sourceRunFile: summary.file,
    finishedAt: summary.finishedAt,
    verifyOk: summary.verifyOk,
    worktree: {
      path: summary.worktree?.path ?? null,
      branch: summary.worktree?.branch ?? null,
      dirty: Boolean(summary.worktree?.dirty),
      exists: Boolean(worktreeExists)
    },
    patch: {
      patchFile: patchRel,
      exists: patchExists,
      manifestFile: path.relative(root, patchManifestFile),
      manifestExists: patchManifestExists,
      verifyStatus: patchVerifyStatus,
      verifyOk: patchVerifyOk
    },
    review: {
      reviewFile: path.relative(root, reviewFile),
      exists: reviewExists,
      jsonFile: path.relative(root, reviewJsonFile),
      jsonExists: reviewJsonExists
    },
    closeout: {
      closeoutFile: path.relative(root, closeoutFile),
      exists: closeoutExists,
      jsonFile: path.relative(root, closeoutJsonFile),
      jsonExists: closeoutJsonExists,
      status: closeoutStatus
    },
    finish: {
      finishFile: path.relative(root, finishFile),
      exists: finishExists,
      jsonFile: path.relative(root, finishJsonFile),
      jsonExists: finishJsonExists,
      status: finishStatus,
      ok: finishOk,
      finishedAt: finishJson?.finishedAt ?? null,
      patchApplied: finishJson?.patchApply?.applied ?? null,
      worktreeCleaned: finishJson?.cleanup?.removed ?? null
    },
    cleanup: {
      recommendation: cleanupRecommendation,
      patchStatus: cleanupItem?.patchVerify?.status ?? null
    },
    overallStatus,
    nextActions
  };
}

async function taskStateFor(root, queue, taskId) {
  const found = await findTaskFile(root, queue, taskId);
  if (!found) return { state: null, file: null };
  return {
    state: found.subdir,
    file: path.relative(root, found.file)
  };
}

async function recordedWorktreeExists(root, recordedPath) {
  try {
    return await exists(resolveWorktreePath(root, recordedPath));
  } catch {
    return false;
  }
}

function codeTaskOverallStatus({ finishExists, finishStatus, finishOk, worktreeExists, patchExists, patchVerifyOk, reviewExists, reviewJsonExists, closeoutExists, closeoutStatus, cleanupRecommendation }) {
  if (finishExists && finishOk === true && finishStatus === 'finished') return 'landed';
  if (finishExists && finishOk === false) return 'blocked_finish_attention';
  if (closeoutStatus === 'closed') return 'closed';
  if (closeoutStatus === 'blocked_patch_rejected') return 'blocked_patch_rejected';
  if (patchExists && patchVerifyOk === false) return 'blocked_patch_rejected';
  if (cleanupRecommendation === 'patch_rejected_review_worktree') return 'blocked_patch_rejected';
  if (cleanupRecommendation === 'export_before_cleanup') return 'needs_patch_export';
  if (patchExists && (!reviewExists || !reviewJsonExists)) return 'needs_review';
  if (patchExists && reviewExists && reviewJsonExists && closeoutExists && worktreeExists && ['cleanup_candidate', 'review_then_cleanup'].includes(cleanupRecommendation)) return 'ready_to_finish';
  if (worktreeExists && ['cleanup_candidate', 'review_then_cleanup'].includes(cleanupRecommendation)) return 'needs_cleanup';
  if (!closeoutExists) return 'needs_closeout';
  if (!worktreeExists) return closeoutStatus ?? 'closed_with_notes';
  return closeoutStatus ?? 'ready';
}

function statusNextActions({ queue, summary, finishExists, finishStatus, finishOk, worktreeExists, patchExists, patchVerifyOk, reviewExists, reviewJsonExists, closeoutExists, closeoutStatus, cleanupRecommendation }) {
  const id = summary.taskId ? `--task-id ${summary.taskId}` : `--run-id ${summary.runId}`;
  const actions = [];
  if (finishExists && finishOk === true && finishStatus === 'finished') return actions;
  if (finishExists && finishOk === false) {
    actions.push('Inspect the finish artifact; previous finish attempt needs attention.');
    return actions;
  }
  if (cleanupRecommendation === 'export_before_cleanup') {
    actions.push(`loop-engineering code-worktree-export --queue ${queue} ${id}`);
  }
  if (patchExists && patchVerifyOk === false) {
    actions.push('Inspect the worktree or exported patch; current patch verification is rejected.');
  }
  if (patchExists && (!reviewExists || !reviewJsonExists)) {
    actions.push(`loop-engineering code-review-bundle --queue ${queue} ${id}`);
  }
  const canFinish = patchExists && reviewExists && reviewJsonExists && closeoutExists && worktreeExists && ['cleanup_candidate', 'review_then_cleanup'].includes(cleanupRecommendation);
  if (!closeoutExists) {
    actions.push(`loop-engineering code-task-closeout --queue ${queue} ${id}`);
  } else if (!canFinish && closeoutStatus !== 'closed') {
    const force = closeoutExists ? ' --force' : '';
    actions.push(`loop-engineering code-task-closeout --queue ${queue} ${id}${force}`);
  }
  if (canFinish) {
    actions.push(`loop-engineering code-task-finish --queue ${queue} ${id} --confirm-apply --confirm-cleanup`);
    return actions;
  }
  if (worktreeExists && ['cleanup_candidate', 'review_then_cleanup'].includes(cleanupRecommendation)) {
    actions.push(`loop-engineering code-worktree-cleanup --queue ${queue} --confirm-cleanup`);
  }
  return actions;
}

function renderCodeTaskCloseoutMarkdown(closeout) {
  const lines = [];
  lines.push(`# Loop Code Task Closeout: ${closeout.title ?? closeout.taskId ?? closeout.runId}`);
  lines.push('');
  lines.push(`- Queue: \`${closeout.queue}\``);
  lines.push(`- Task: \`${closeout.taskId ?? 'unknown'}\``);
  lines.push(`- Run: \`${closeout.runId ?? 'unknown'}\``);
  lines.push(`- Task status: \`${closeout.status ?? 'unknown'}\``);
  lines.push(`- Closeout status: \`${closeout.closeoutStatus}\``);
  lines.push(`- Closed at: \`${closeout.closedAt}\``);
  lines.push(`- Source run: \`${closeout.sourceRunFile ?? 'unknown'}\``);
  lines.push('');

  lines.push('## State');
  lines.push(`- Worktree: \`${closeout.worktreeState.exists ? 'exists' : 'missing'}\` ${closeout.worktreeState.path ? `\`${closeout.worktreeState.path}\`` : ''}`.trimEnd());
  lines.push(`- Recorded dirty: \`${closeout.worktreeState.dirty ? 'yes' : 'no'}\``);
  lines.push(`- Verification: \`${closeout.verifyOk ? 'ok' : 'failed'}\``);
  lines.push(`- Patch export: \`${closeout.patchExport.exists ? 'exists' : 'missing'}\` \`${closeout.patchExport.patchFile}\``);
  lines.push(`- Patch verify: \`${closeout.patchVerify?.status ?? 'not_run'}\``);
  lines.push(`- Apply plan: \`${closeout.applyPlan?.status ?? 'not_run'}\``);
  lines.push(`- Review bundle: \`${closeout.review.exists ? 'exists' : 'missing'}\` \`${closeout.review.reviewFile}\``);
  lines.push(`- Cleanup recommendation: \`${closeout.cleanup.recommendation ?? 'unknown'}\``);
  lines.push('');

  if (closeout.actions.length > 0) {
    lines.push('## Next Actions');
    for (const action of closeout.actions) lines.push(`- ${action}`);
    lines.push('');
  }

  if (closeout.worktreeState.currentDiffStat) {
    lines.push('## Current Diff Stat');
    lines.push('');
    lines.push('```text');
    lines.push(closeout.worktreeState.currentDiffStat.trimEnd());
    lines.push('```');
    lines.push('');
  }

  if (closeout.errors.length > 0) {
    lines.push('## Errors');
    for (const error of closeout.errors) lines.push(`- \`${error.step}\`: ${error.message}`);
    lines.push('');
  }

  return `${lines.join('\n').trimEnd()}\n`;
}

function renderCodeTaskFinishMarkdown(finish) {
  const lines = [];
  lines.push(`# Loop Code Task Finish: ${finish.title ?? finish.taskId ?? finish.runId}`);
  lines.push('');
  lines.push(`- Queue: \`${finish.queue}\``);
  lines.push(`- Task: \`${finish.taskId ?? 'unknown'}\``);
  lines.push(`- Run: \`${finish.runId ?? 'unknown'}\``);
  lines.push(`- Status: \`${finish.status}\``);
  lines.push(`- Started: \`${finish.startedAt}\``);
  lines.push(`- Finished: \`${finish.finishedAt}\``);
  lines.push(`- Source run: \`${finish.sourceRunFile ?? 'unknown'}\``);
  lines.push('');

  lines.push('## Gates');
  lines.push(`- Patch export: \`${finish.gates.patchExists && finish.gates.patchManifestExists ? 'ready' : 'incomplete'}\` \`${finish.artifacts.patchFile}\``);
  lines.push(`- Review bundle: \`${finish.gates.reviewExists && finish.gates.reviewJsonExists ? 'ready' : 'incomplete'}\` \`${finish.artifacts.reviewFile}\``);
  lines.push(`- Closeout: \`${finish.gates.closeoutExists && finish.gates.closeoutJsonExists ? 'ready' : 'incomplete'}\` \`${finish.artifacts.closeoutFile}\``);
  lines.push(`- Apply plan: \`${finish.gates.applyPlan?.status ?? 'not_run'}\``);
  lines.push(`- Cleanup gate: \`${finish.gates.cleanupGate?.ok ? 'ready' : finish.gates.cleanupGate?.reason ?? 'not_run'}\``);
  lines.push('');

  lines.push('## Actions');
  lines.push(`- Patch applied: \`${finish.patchApply?.applied ? 'yes' : 'no'}\``);
  lines.push(`- Worktree cleaned: \`${finish.cleanup?.removed ? 'yes' : 'no'}\``);
  if (finish.cleanup?.worktree) lines.push(`- Worktree: \`${finish.cleanup.worktree}\``);
  if (finish.cleanup?.branch) lines.push(`- Branch retained: \`${finish.cleanup.branch}\``);
  lines.push('');

  if (finish.steps.length > 0) {
    lines.push('## Steps');
    for (const step of finish.steps) {
      const detail = step.reason ? ` (${step.reason})` : '';
      lines.push(`- \`${step.name}\`: \`${step.status}\`${detail}`);
    }
    lines.push('');
  }

  if (finish.errors.length > 0) {
    lines.push('## Errors');
    for (const error of finish.errors) lines.push(`- \`${error.step}\`: ${error.message}`);
    lines.push('');
  }

  lines.push('## Safety');
  lines.push('- Required `--confirm-apply` and `--confirm-cleanup`.');
  lines.push('- Did not stage, commit, push, merge, delete branches, or change queue state.');
  lines.push('');
  return `${lines.join('\n').trimEnd()}\n`;
}
