// Task worktrees: preparing, inspecting and exporting.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { renameSynced, writeFileSynced } from '../durable-file.mjs';
import { isolatedEvidenceDir, runIsolatedVerification } from '../isolated-verification.mjs';
import {
  compactCommandResult, exists, normalizeLoopId, readJson, recentRuns, runCommand, safeRelativePath,
  shellQuote, trimTail, writeJson
} from './base.mjs';
import { queueSubdirFor, sanitizeFileSegment } from './queue-files.mjs';
import { resolveWorktreePath } from './evidence.mjs';
import { sanitizeBranchSegment, worktreeHeadMoved, worktreePendingPatch } from './code-git.mjs';

export function codeWorktreeSummary(entry) {
  const run = entry.run;
  const verifyResults = Array.isArray(run.verification)
    ? run.verification.map((item) => ({
      cmd: item.cmd,
      exitCode: item.result?.exitCode ?? null,
      timedOut: item.result?.timedOut ?? false
    }))
    : [];
  return {
    file: entry.file,
    runId: run.runId ?? null,
    queue: run.queue ?? null,
    taskId: run.taskId ?? null,
    title: run.title ?? null,
    status: run.status ?? null,
    startedAt: run.startedAt ?? null,
    finishedAt: run.finishedAt ?? null,
    taskPath: run.taskPath ?? null,
    worktree: run.worktree ? {
      path: run.worktree.path ?? null,
      branch: run.worktree.branch ?? null,
      head: run.worktree.head ?? null,
      // Runs recorded before baseHead existed: the head at worktree setup.
      baseHead: run.worktree.baseHead ?? run.worktree.head ?? null,
      dirty: Boolean(run.worktree.inspection?.dirty),
      setupExitCode: run.worktree.setup?.exitCode ?? null,
      statusShort: run.worktree.inspection?.status?.stdout ?? '',
      diffStat: run.worktree.inspection?.diffStat ?? '',
      diffNameStatus: run.worktree.inspection?.diffNameStatus ?? '',
      untracked: run.worktree.inspection?.untracked ?? ''
    } : null,
    verification: verifyResults,
    verifyOk: verifyResults.every((item) => item.exitCode === 0 && !item.timedOut)
  };
}

export async function codeWorktreeList(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const limit = options.limit ?? 20;
  const entries = (await recentRuns(root, normalized, { limit }))
    .filter((entry) => entry.run?.queue === normalized && entry.run?.worktree);
  return {
    queue: normalized,
    inspectedRuns: entries.length,
    worktrees: entries.map(codeWorktreeSummary).reverse()
  };
}

export async function codeWorktreeInspect(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const found = await findCodeWorktreeRun(root, normalized, options);
  return {
    ...codeWorktreeSummary(found),
    raw: found.run
  };
}

export async function codeWorktreeDiff(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const found = await findCodeWorktreeRun(root, normalized, options);
  const summary = codeWorktreeSummary(found);
  const worktreePath = resolveWorktreePath(root, found.run.worktree?.path);
  if (!(await exists(worktreePath))) {
    throw new Error(`Worktree path no longer exists: ${summary.worktree?.path ?? 'unknown'}`);
  }
  const base = shellQuote(summary.worktree?.baseHead || 'HEAD');
  const [diffStat, diffNameStatus, patch, untracked] = await Promise.all([
    runCommand(`git diff --stat ${base}`, { cwd: worktreePath, timeoutMs: 30000 }),
    runCommand(`git diff --name-status ${base}`, { cwd: worktreePath, timeoutMs: 30000 }),
    runCommand(`git diff --binary ${base}`, { cwd: worktreePath, timeoutMs: 30000 }),
    runCommand('git ls-files --others --exclude-standard', { cwd: worktreePath, timeoutMs: 30000 })
  ]);
  for (const [label, result] of Object.entries({ diffStat, diffNameStatus, patch, untracked })) {
    if (result.exitCode !== 0) {
      throw new Error(`Unable to read worktree ${label}: ${trimTail(result.stderr || result.stdout, 1200)}`);
    }
  }
  return {
    ...summary,
    worktreePath,
    diffStat: trimTail(diffStat.stdout, 12000),
    diffNameStatus: trimTail(diffNameStatus.stdout, 12000),
    untracked: trimTail(untracked.stdout, 12000),
    patch: trimTail(patch.stdout, 60000),
    patchTruncated: patch.stdout.length > 60000
  };
}

export async function codeWorktreeExport(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const diff = await codeWorktreeDiff(root, normalized, options);
  const patchFile = resolvePatchOutputPath(root, normalized, diff, options.output);
  if ((await exists(patchFile)) && !options.force) {
    throw new Error(`Patch export already exists: ${path.relative(root, patchFile)}. Use --force to overwrite.`);
  }
  const manifestFile = `${patchFile}.json`;
  // The display diff above is truncated for readability; the export must be
  // the complete change, including untracked files, or cleanup would lose work.
  const pending = await worktreePendingPatch(diff.worktreePath, diff.worktree?.baseHead);
  const header = [
    `# loop-engineering patch export`,
    `# queue: ${normalized}`,
    `# task: ${diff.taskId ?? 'unknown'}`,
    `# run: ${diff.runId ?? 'unknown'}`,
    `# branch: ${diff.worktree?.branch ?? 'unknown'}`,
    `# worktree: ${diff.worktree?.path ?? 'unknown'}`,
    `# exportedAt: ${new Date().toISOString()}`,
    ''
  ].join('\n');
  const untrackedBlock = pending.untrackedFiles.length
    ? `\n# Untracked files from worktree (included above as new-file diffs):\n${pending.untrackedFiles.map((line) => `#   ${line}`).join('\n')}\n`
    : '';
  // Raw bytes throughout: the file, its size and its hashes all describe
  // exactly what git produced, whatever the text encoding of the files.
  const patchContent = Buffer.concat([Buffer.from(header), pending.patch, Buffer.from(untrackedBlock)]);
  await mkdir(path.dirname(patchFile), { recursive: true });
  // Flush the patch before publishing it and before the manifest that vouches
  // for it, so a crash cannot leave a truncated patch behind a valid manifest.
  const temporaryPatch = `${patchFile}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFileSynced(temporaryPatch, patchContent);
    await renameSynced(temporaryPatch, patchFile);
  } catch (error) {
    await rm(temporaryPatch, { force: true });
    throw error;
  }
  const manifest = {
    version: 1,
    exportedAt: new Date().toISOString(),
    queue: normalized,
    taskId: diff.taskId,
    runId: diff.runId,
    title: diff.title,
    status: diff.status,
    sourceRunFile: diff.file,
    worktree: diff.worktree,
    patchFile: path.relative(root, patchFile),
    patchBytes: patchContent.length,
    patchSha256: createHash('sha256').update(patchContent).digest('hex'),
    complete: true,
    contentSha256: pending.contentSha256,
    untrackedIncluded: pending.untrackedFiles.length,
    diffStat: diff.diffStat,
    diffNameStatus: diff.diffNameStatus,
    untracked: diff.untracked
  };
  await writeJson(manifestFile, manifest);
  return {
    ...manifest,
    manifestFile: path.relative(root, manifestFile)
  };
}

export function resolvePatchOutputPath(root, queue, diff, output) {
  if (output) {
    return path.resolve(root, safeRelativePath(output, 'patch output'));
  }
  const fileBase = `${sanitizeFileSegment(diff.taskId ?? diff.runId ?? 'worktree')}.patch`;
  return path.join(queueSubdirFor(root, queue, 'patches'), fileBase);
}

async function findCodeWorktreeRun(root, queue, options = {}) {
  const entries = (await recentRuns(root, queue, { limit: options.limit ?? 100 }))
    .filter((entry) => entry.run?.queue === queue && entry.run?.worktree)
    .reverse();
  const found = entries.find((entry) => {
    if (options.runId && entry.run.runId === options.runId) return true;
    if (options.taskId && entry.run.taskId === options.taskId) return true;
    return !options.runId && !options.taskId;
  });
  if (!found) {
    const target = options.runId ? `run ${options.runId}` : options.taskId ? `task ${options.taskId}` : 'latest worktree run';
    throw new Error(`No code worktree artifact found for ${target}.`);
  }
  return found;
}

export async function prepareWorktree(root, queue, task, runId, config = {}) {
  const baseRel = safeRelativePath(config.baseDir ?? path.join('runtime', 'loops', queue, 'worktrees'), 'worktree baseDir');
  const baseDir = path.join(root, baseRel);
  await mkdir(baseDir, { recursive: true });
  const shortTask = sanitizeBranchSegment(task.id).replace(/\//g, '-');
  const worktreeDir = path.join(baseDir, shortTask);
  const prefix = sanitizeBranchSegment(config.branchPrefix ?? `loop/${queue}`);
  const branch = `${prefix}/${shortTask}`;
  const setupTimeoutMs = config.setupTimeoutMs ?? 120000;
  // A requeued task (runtime recovery, project continuation, operator
  // requeue) keeps its id, so its branch and worktree may already exist.
  // Continue in them instead of failing on `git worktree add -b`.
  let add;
  let reused = false;
  let branchExisted = false;
  if (await exists(worktreeDir)) {
    const current = await runCommand('git rev-parse --abbrev-ref HEAD', { cwd: worktreeDir, timeoutMs: 30000 });
    if (current.exitCode === 0 && current.stdout.trim() === branch) {
      add = current;
      reused = true;
    } else {
      add = { ...current, exitCode: current.exitCode || 1, stderr: `${current.stderr}Existing ${path.relative(root, worktreeDir)} is not a worktree of ${branch}; refusing to reuse it.` };
    }
  } else {
    await runCommand('git worktree prune', { cwd: root, timeoutMs: 30000 });
    const branchExists = (await runCommand(`git rev-parse --verify --quiet ${shellQuote(`refs/heads/${branch}`)}`, { cwd: root, timeoutMs: 30000 })).exitCode === 0;
    branchExisted = branchExists;
    // A finished task's branch holds work that already landed: a requeued
    // run of it starts from the workspace HEAD (the old branch is kept under
    // another name), or its export would carry the landed change again.
    if (branchExists) {
      const finished = await readJson(path.join(queueSubdirFor(root, queue, 'finishes'), `${sanitizeFileSegment(task.id)}.md.json`)).catch(() => null);
      if (finished?.status === 'finished') {
        const landed = `${branch}-landed-${sanitizeBranchSegment(String(finished.runId ?? Date.now()))}`;
        const moved = await runCommand(`git branch -m ${shellQuote(branch)} ${shellQuote(landed)}`, { cwd: root, timeoutMs: 30000 });
        if (moved.exitCode === 0) branchExisted = false;
      }
    }
    add = branchExisted
      ? await runCommand(`git worktree add ${shellQuote(worktreeDir)} ${shellQuote(branch)}`, { cwd: root, timeoutMs: setupTimeoutMs })
      : await runCommand(`git worktree add -b ${shellQuote(branch)} ${shellQuote(worktreeDir)} HEAD`, { cwd: root, timeoutMs: setupTimeoutMs });
  }
  const head = add.exitCode === 0
    ? await runCommand('git rev-parse HEAD', { cwd: worktreeDir, timeoutMs: 30000 })
    : null;
  const headSha = head?.exitCode === 0 ? head.stdout.trim() : null;
  // The commit the task's change is measured from. A fresh worktree starts at
  // it; a reused branch may already carry the agent's earlier commits, so its
  // base is where it forked from the workspace HEAD.
  let baseHead = headSha;
  if (headSha && (reused || branchExisted)) {
    const fork = await runCommand(`git merge-base ${shellQuote(headSha)} HEAD`, { cwd: root, timeoutMs: 30000 });
    if (fork.exitCode === 0 && fork.stdout.trim()) baseHead = fork.stdout.trim();
  }
  return {
    enabled: true,
    path: worktreeDir,
    pathRel: path.relative(root, worktreeDir),
    branch,
    setup: compactCommandResult(add),
    reused,
    head: headSha,
    baseHead,
    runId
  };
}

export async function inspectWorktree(worktree) {
  if (!worktree?.path || worktree.setup?.exitCode !== 0) return null;
  const base = worktree.baseHead ?? worktree.head ?? 'HEAD';
  const status = await runCommand('git status --short', { cwd: worktree.path, timeoutMs: 30000 });
  const diffStat = await runCommand(`git diff --stat ${shellQuote(base)}`, { cwd: worktree.path, timeoutMs: 30000 });
  const diffNameStatus = await runCommand(`git diff --name-status ${shellQuote(base)}`, { cwd: worktree.path, timeoutMs: 30000 });
  const untracked = await runCommand('git ls-files --others --exclude-standard', { cwd: worktree.path, timeoutMs: 30000 });
  const committed = await worktreeHeadMoved(worktree.path, base);
  return {
    status: compactCommandResult(status),
    diffStat: trimTail(diffStat.stdout, 4000),
    diffNameStatus: trimTail(diffNameStatus.stdout, 4000),
    untracked: trimTail(untracked.stdout, 4000),
    committed,
    dirty: Boolean(status.stdout.trim()) || committed
  };
}

export async function runVerifyCommands(commands, cwd, timeoutMs, progress = null, phase = 'verification', isolation = null) {
  const results = [];
  const list = commands ?? [];
  let sharedInputDigest = null;
  for (let index = 0; index < list.length; index++) {
    const cmd = list[index];
    progress?.emit(phase, 'running', `Running verification ${index + 1}/${list.length}`, {
      commandIndex: index + 1,
      commandCount: list.length,
      cmd
    });
    const startedAt = new Date().toISOString();
    const result = isolation ? await runIsolatedVerification({ cwd, command: cmd,
      inputs: isolation.inputs, runtimeFiles: isolation.runtimeFiles,
      evidenceDir: isolatedEvidenceDir(isolation.evidenceBase, index),
      timeoutMs, runCommand, shellQuote }) : await runCommand(cmd, { cwd, timeoutMs });
    // A verification command killed at its timeout must not pass because its
    // shell exited 0 on SIGTERM. 124 matches timeout(1).
    if (result.timedOut && result.exitCode === 0) {
      result.exitCode = 124;
      result.stderr = `${result.stderr ?? ''}\n[runner] verification command timed out; treating its exit 0 as a failure.\n`;
    }
    if (isolation && result.exitCode === 0) {
      if (sharedInputDigest !== null && sharedInputDigest !== result.isolation.inputDigest) {
        result.exitCode = 1;
        result.isolation.status = 'failed_or_unknown';
        result.isolation.reason = 'verification input digest changed between commands';
      } else {
        sharedInputDigest = result.isolation.inputDigest;
      }
    }
    results.push({
      cmd,
      startedAt,
      finishedAt: new Date().toISOString(),
      result: { ...compactCommandResult(result), ...(result.isolation ? { isolation: result.isolation } : {}) }
    });
    progress?.emit(phase, result.exitCode === 0 ? 'passed' : 'failed', `Verification ${index + 1}/${list.length} exited ${result.exitCode}`, {
      commandIndex: index + 1,
      commandCount: list.length,
      cmd,
      exitCode: result.exitCode,
      timedOut: result.timedOut
    });
    if (result.exitCode !== 0) break;
  }
  return results;
}
