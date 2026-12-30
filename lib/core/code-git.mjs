// Exact git diffs, patches and tree comparisons.
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFile, lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { compactCommandResult, exists, readJson, runCommand, safeRelativePath, shellQuote, trimTail } from './base.mjs';

// Options pinned on every diff an export or the finish safety net reads, so
// the user's git config cannot change the output they rely on: external diff
// drivers, textconv and colour off; paths always from the top level
// (diff.relative) with a/ and b/ prefixes (diff.noprefix,
// diff.mnemonicPrefix), which the path parser and `git apply` expect; and a
// submodule change always shown, as a plain gitlink diff (diff.submodule,
// diff.ignoreSubmodules), so it can be refused rather than silently dropped.
// Rename and copy detection is left to config: `git apply` and the path
// parser handle every form, and exports must hash the same as before.
const PINNED_DIFF_OPTIONS = '--no-ext-diff --no-textconv --no-color --no-relative --src-prefix=a/ --dst-prefix=b/ --submodule=short --ignore-submodules=dirty';

// Run `git diff` with git writing its output straight to a file and return
// the raw bytes. runCommand decodes stdout as UTF-8 and keeps only the tail of
// very large output; either would silently corrupt a patch export.
async function gitDiffBytes(cwd, args, { okExitCodes = [0], timeoutMs = 120000, what = 'diff' } = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'loop-engineering-diff-'));
  const out = path.join(dir, 'diff.out');
  try {
    const result = await runCommand(`git diff ${PINNED_DIFF_OPTIONS} --output=${shellQuote(out)} ${args}`, { cwd, timeoutMs });
    if (!okExitCodes.includes(result.exitCode) || result.timedOut || result.stdoutTruncated) {
      throw new Error(`Unable to read ${what}: ${result.timedOut ? 'timed out' : trimTail(result.stderr || result.stdout, 1200)}`);
    }
    return await readFile(out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const DIFF_HEADER = Buffer.from('diff --git ');

// The complete pending change of a worktree as raw bytes (never a decoded
// string, so non-UTF-8 text survives): tracked edits plus every untracked
// file as a real new-file diff, so an export can be applied and a cleanup can
// prove nothing was left behind. Fails closed when the diff does not cover
// every changed path.
export async function worktreePendingPatch(worktreePath, base) {
  const baseArg = shellQuote(base || 'HEAD');
  // Diff from the base commit, so work the agent committed is included.
  const tracked = await gitDiffBytes(worktreePath, `--binary ${baseArg}`, { what: 'worktree patch' });
  const names = await gitDiffBytes(worktreePath, `--name-only -z ${baseArg}`, { what: 'worktree changed paths' });
  const covered = new Set(diffFilesFromPatch(tracked.toString('utf8')).flatMap((file) => [file.oldPath, file.newPath]));
  const missing = names.toString('utf8').split('\0').filter(Boolean).filter((name) => !covered.has(name));
  if (missing.length > 0) {
    throw new Error(`Unable to read worktree patch: it is missing ${missing.length} changed path(s), e.g. ${missing[0]}; refusing to export an incomplete patch.`);
  }
  const listing = await runCommand('git ls-files -z --others --exclude-standard', { cwd: worktreePath, timeoutMs: 30000 });
  if (listing.exitCode !== 0 || listing.stdoutTruncated) throw new Error(`Unable to list untracked files: ${trimTail(listing.stderr || listing.stdout, 1200)}`);
  const untrackedFiles = listing.stdout.split('\0').filter(Boolean);
  const parts = [tracked];
  for (const file of untrackedFiles) {
    // --no-index exits 1 when the files differ, which is always the case here.
    const added = await gitDiffBytes(worktreePath, `--binary --no-index -- /dev/null ${shellQuote(file)}`, { okExitCodes: [1], what: `untracked file ${file}` });
    if (!added.subarray(0, DIFF_HEADER.length).equals(DIFF_HEADER)) {
      throw new Error(`Unable to export untracked file ${file}: unexpected diff output.`);
    }
    parts.push(added);
    if (added[added.length - 1] !== 0x0a) parts.push(Buffer.from('\n'));
  }
  const patch = Buffer.concat(parts);
  return { patch, untrackedFiles, contentSha256: createHash('sha256').update(patch).digest('hex') };
}

export async function codePatchVerify(root, options = {}) {
  if (!options.patch) throw new Error('code-patch-verify requires --patch.');
  const { patchFile, rawPatch, patch, diffFiles } = await loadNormalizedPatch(root, options.patch);
  if (patch.length === 0) {
    return {
      patchFile: path.relative(root, patchFile),
      patchBytes: Buffer.byteLength(rawPatch),
      status: 'empty',
      ok: true,
      diffFiles,
      applyCheck: null
    };
  }

  const applyCheck = await runPatchApplyCheck(root, patch, options.timeoutMs ?? 60000);
  return {
    patchFile: path.relative(root, patchFile),
    patchBytes: Buffer.byteLength(rawPatch),
    normalizedPatchBytes: Buffer.byteLength(patch),
    status: applyCheck.exitCode === 0 ? 'applies' : 'rejected',
    ok: applyCheck.exitCode === 0,
    diffFiles,
    applyCheck: compactCommandResult(applyCheck)
  };
}

export async function codePatchApplyPlan(root, options = {}) {
  if (!options.patch) throw new Error('code-patch-apply-plan requires --patch.');
  const { patchFile, rawPatch, patch, diffFiles } = await loadNormalizedPatch(root, options.patch);
  const affectedPaths = affectedPathsFromDiffFiles(diffFiles);
  const affectedStatus = affectedPaths.length > 0
    ? await gitStatusForPaths(root, affectedPaths, options.timeoutMs ?? 60000)
    : { exitCode: 0, timedOut: false, stdout: '', stderr: '' };
  const dirtyAffected = Boolean(affectedStatus.stdout.trim());
  if (patch.length === 0) {
    return {
      patchFile: path.relative(root, patchFile),
      patchBytes: Buffer.byteLength(rawPatch),
      status: 'empty',
      ok: true,
      canApply: false,
      diffFiles,
      affectedPaths,
      dirtyAffected,
      affectedStatus: compactCommandResult(affectedStatus),
      applyCheck: null
    };
  }

  const applyCheck = await runPatchApplyCheck(root, patch, options.timeoutMs ?? 60000);
  const checkOk = applyCheck.exitCode === 0;
  const canApply = checkOk && (!dirtyAffected || Boolean(options.allowDirty));
  const status = checkOk
    ? dirtyAffected && !options.allowDirty ? 'dirty_affected_files' : 'ready'
    : applyCheck.timedOut ? 'apply_check_timed_out' : 'rejected';
  return {
    patchFile: path.relative(root, patchFile),
    patchBytes: Buffer.byteLength(rawPatch),
    normalizedPatchBytes: Buffer.byteLength(patch),
    status,
    ok: canApply,
    canApply,
    allowDirty: Boolean(options.allowDirty),
    diffFiles,
    affectedPaths,
    dirtyAffected,
    affectedStatus: compactCommandResult(affectedStatus),
    applyCheck: compactCommandResult(applyCheck)
  };
}

export async function codePatchApply(root, options = {}) {
  if (!options.confirmApply) {
    throw new Error('code-patch-apply requires --confirm-apply.');
  }
  const { patchFile, rawPatch, patch, diffFiles } = await loadNormalizedPatch(root, options.patch);
  if (patch.length === 0) {
    return {
      patchFile: path.relative(root, patchFile),
      patchBytes: Buffer.byteLength(rawPatch),
      status: 'empty',
      ok: true,
      applied: false,
      diffFiles
    };
  }

  const plan = await codePatchApplyPlan(root, {
    patch: options.patch,
    timeoutMs: options.timeoutMs,
    allowDirty: options.allowDirty
  });
  if (!plan.canApply) {
    return {
      ...plan,
      applied: false,
      status: `not_applied_${plan.status}`
    };
  }

  const tempDir = await mkdtemp(path.join(tmpdir(), 'loop-engineering-patch-'));
  const tempPatch = path.join(tempDir, 'review.patch');
  try {
    await writeFile(tempPatch, patch);
    const apply = await runCommand(`git apply --binary ${shellQuote(tempPatch)}`, {
      cwd: await patchCwd(root),
      timeoutMs: options.timeoutMs ?? 60000
    });
    return {
      ...plan,
      status: apply.exitCode === 0 ? 'applied' : 'apply_failed',
      ok: apply.exitCode === 0,
      applied: apply.exitCode === 0,
      appliedAt: apply.exitCode === 0 ? new Date().toISOString() : null,
      apply: compactCommandResult(apply)
    };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// Body of a code-worktree-export patch file: the export header (seven lines)
// and the trailing untracked-files comment block removed, which is exactly
// the text the manifest's contentSha256 was computed over.
function patchExportBody(content) {
  let start = 0;
  for (let line = 0; line < 7; line++) {
    const next = content.indexOf('\n', start);
    if (next === -1) return null;
    start = next + 1;
  }
  let body = content.slice(start);
  const untracked = body.lastIndexOf('\n# Untracked files from worktree (included above as new-file diffs):\n');
  if (untracked !== -1) body = body.slice(0, untracked);
  return body;
}

// Check an exported patch file against the manifest written with it, so a
// patch that was trimmed, truncated or edited after export is never applied
// or trusted as the copy of a worktree that is about to be removed.
export async function verifyPatchExportIntegrity(root, patchRel) {
  const patchFile = path.resolve(root, safeRelativePath(patchRel, 'patch file'));
  const manifestFile = `${patchFile}.json`;
  const manifest = await exists(manifestFile) ? await readJson(manifestFile).catch(() => null) : null;
  if (manifest?.complete !== true || typeof manifest.contentSha256 !== 'string') {
    return { ok: false, reason: 'dirty_export_incomplete_reexport_required' };
  }
  let content;
  try { content = await readFile(patchFile); } catch { return { ok: false, reason: 'patch_export_missing_reexport_required' }; }
  if (typeof manifest.patchBytes === 'number' && content.length !== manifest.patchBytes) {
    return { ok: false, reason: 'patch_file_changed_since_export' };
  }
  if (typeof manifest.patchSha256 === 'string') {
    if (createHash('sha256').update(content).digest('hex') !== manifest.patchSha256) {
      return { ok: false, reason: 'patch_file_changed_since_export' };
    }
  } else {
    // Manifests written before patchSha256 existed: hash the patch body.
    const body = patchExportBody(content.toString('utf8'));
    if (body === null || createHash('sha256').update(body).digest('hex') !== manifest.contentSha256) {
      return { ok: false, reason: 'patch_file_changed_since_export' };
    }
  }
  return { ok: true, reason: null };
}

// Run git with an argument vector (no shell) and keep stdout as raw bytes:
// paths in -z output need not be UTF-8.
function gitBytes(cwd, args, { env = null, input, timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn('git', args, { cwd, env: env ? { ...process.env, ...env } : process.env, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ exitCode: 127, stdout: Buffer.alloc(0), stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
    child.stdout.on('data', (chunk) => out.push(chunk));
    child.stderr.on('data', (chunk) => err.push(chunk));
    child.on('error', (error) => { clearTimeout(timer); resolve({ exitCode: 127, stdout: Buffer.alloc(0), stderr: error.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: timedOut ? 124 : code ?? 128, timedOut, stdout: Buffer.concat(out), stderr: Buffer.concat(err).toString('utf8') });
    });
    if (input !== undefined) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

async function gitBytesOk(cwd, args, what, options) {
  const result = await gitBytes(cwd, args, options);
  if (result.timedOut) {
    const error = new Error(`${what} timed out after ${options?.timeoutMs ?? 120000} ms`);
    error.timedOut = true;
    throw error;
  }
  if (result.exitCode !== 0) throw new Error(`${what} failed: ${trimTail(result.stderr, 600) || `exit ${result.exitCode}`}`);
  return result.stdout;
}

// Global options for every git command that reads or writes a scratch index
// (GIT_INDEX_FILE in a temporary directory): nothing may be written into the
// repository's own gitdir (a split index writes sharedindex files there; the
// untracked cache and fsmonitor are index extensions tied to the real
// index), and sparse-checkout rules must not drop paths outside the cone.
const SCRATCH_INDEX_CONFIG = [
  '-c', 'core.splitIndex=false',
  '-c', 'core.untrackedCache=false',
  '-c', 'core.fsmonitor=false',
  '-c', 'index.sparse=false',
  '-c', 'core.sparseCheckout=false'
];

// `git add --sparse` (git >= 2.35) also stages paths outside a sparse cone;
// older git has no such flag and needs only core.sparseCheckout=false.
let gitAddSparseFlag = null;
async function scratchAddArgs() {
  if (gitAddSparseFlag === null) {
    const version = await gitBytes(tmpdir(), ['version'], { timeoutMs: 30000 });
    const match = /git version (\d+)\.(\d+)/.exec(version.stdout.toString('utf8'));
    gitAddSparseFlag = match && (Number(match[1]) > 2 || (Number(match[1]) === 2 && Number(match[2]) >= 35)) ? ['--sparse'] : [];
  }
  return gitAddSparseFlag;
}

function scratchGit(cwd, indexFile, args, what, timeoutMs) {
  return gitBytesOk(cwd, [...SCRATCH_INDEX_CONFIG, ...args], what, { env: { GIT_INDEX_FILE: indexFile }, timeoutMs });
}

// `git diff-tree -r -z --raw --no-renames` output as
// [{ path (raw bytes), oldMode, newMode, oldOid, newOid }].
function parseRawDiff(raw) {
  const fields = [];
  let from = 0;
  for (let at = raw.indexOf(0); at !== -1; at = raw.indexOf(0, from)) {
    fields.push(raw.subarray(from, at));
    from = at + 1;
  }
  const entries = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [oldMode, newMode, oldOid, newOid] = fields[i].toString('latin1').replace(/^:/, '').split(' ');
    entries.push({ path: fields[i + 1], oldMode, newMode, oldOid, newOid });
  }
  return entries;
}

// `git ls-files -s -z` output as a Map from the raw path (latin1 key) to { mode, oid }.
function parseStagedEntries(raw) {
  const entries = new Map();
  let from = 0;
  for (let at = raw.indexOf(0); at !== -1; at = raw.indexOf(0, from)) {
    const record = raw.subarray(from, at);
    from = at + 1;
    const tab = record.indexOf(0x09);
    if (tab === -1) continue;
    const [mode, oid] = record.subarray(0, tab).toString('latin1').split(' ');
    entries.set(record.subarray(tab + 1).toString('latin1'), { mode, oid });
  }
  return entries;
}

const displayGitPath = (bytes) => bytes.toString('utf8');

// The worktree's state as git stores it, as a tree: a scratch copy of its
// own index (so unchanged files keep their stat data and are not all
// re-hashed) plus `git add -A`, so tracked and untracked changes, deletions,
// renames, modes, symlinks and file/directory swaps all count, in git's
// normalized form (eol conversion and clean filters cannot cause a false
// mismatch).
async function worktreeStateTree(worktreePath, scratch, timeoutMs) {
  const worktreeIndex = path.join(scratch, `worktree-${randomUUID()}.index`);
  const ownIndex = (await gitBytesOk(worktreePath, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], 'locating the worktree index', { timeoutMs })).toString('utf8').trim();
  try {
    await copyFile(ownIndex, worktreeIndex);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
    await scratchGit(worktreePath, worktreeIndex, ['read-tree', 'HEAD'], 'reading the worktree HEAD', timeoutMs);
  }
  await scratchGit(worktreePath, worktreeIndex, ['add', '-A', ...(await scratchAddArgs()), '--', '.'], 'staging the worktree state', timeoutMs);
  return (await scratchGit(worktreePath, worktreeIndex, ['write-tree'], 'writing the worktree tree', timeoutMs)).toString('utf8').trim();
}

export async function currentWorktreeTree(worktreePath, timeoutMs) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'loop-engineering-verify-'));
  try {
    return await worktreeStateTree(worktreePath, scratch, timeoutMs);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

const verificationFailure = (err, what) => ({
  timedOut: Boolean(err?.timedOut),
  message: err?.timedOut
    ? `${err.message}; rerun with a larger --timeout-ms`
    : `unable to ${what}: ${err instanceof Error ? err.message : String(err)}`
});

// The finish safety net, part one, run BEFORE anything is applied: prove the
// export reproduces the worktree exactly, without trusting the export code.
// The base commit with the patch applied (`git apply --cached` into a
// scratch index) must give the same tree as the worktree's own state (see
// worktreeStateTree). A submodule (gitlink) change is refused: `git apply`
// does not move a submodule, so it would be lost with the worktree. Returns
// the changed entries (base -> worktree) for the checkout checks and the
// worktree's tree, so later checks can tell whether the worktree changed.
export async function verifyExportReproducesWorktree(worktreePath, base, patch, { timeoutMs = 120000 } = {}) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'loop-engineering-verify-'));
  try {
    const baseRev = `${base || 'HEAD'}^{tree}`;
    const patchFile = path.join(scratch, 'export.patch');
    await writeFile(patchFile, patch);
    const worktreeTree = await worktreeStateTree(worktreePath, scratch, timeoutMs);
    const rawDiff = (from, to) => gitBytesOk(worktreePath, ['diff-tree', '-r', '-z', '--raw', '--no-renames', '--no-ext-diff', '--ignore-submodules=none', from, to], 'comparing trees', { timeoutMs }).then(parseRawDiff);
    const changes = await rawDiff(baseRev, worktreeTree);
    const gitlink = changes.find((entry) => entry.oldMode === '160000' || entry.newMode === '160000');
    if (gitlink) {
      return { ok: false, reason: 'submodule_change_unsupported', detail: `${displayGitPath(gitlink.path)} is a submodule (gitlink) change, which a patch cannot apply to the checkout; move the submodule in the checkout yourself, then remove the worktree by hand` };
    }
    const patchedIndex = path.join(scratch, 'patched.index');
    await scratchGit(worktreePath, patchedIndex, ['read-tree', baseRev], 'reading the base tree', timeoutMs);
    const applied = await gitBytes(worktreePath, [...SCRATCH_INDEX_CONFIG, 'apply', '--cached', '--binary', patchFile], { env: { GIT_INDEX_FILE: patchedIndex }, timeoutMs });
    if (applied.timedOut) throw Object.assign(new Error(`applying the export to the base commit timed out after ${timeoutMs} ms`), { timedOut: true });
    if (applied.exitCode !== 0) {
      return { ok: false, reason: 'export_does_not_apply_to_base', detail: `the export does not apply to the worktree's base commit: ${trimTail(applied.stderr, 600)}` };
    }
    const patchedTree = (await scratchGit(worktreePath, patchedIndex, ['write-tree'], 'writing the patched tree', timeoutMs)).toString('utf8').trim();
    if (patchedTree !== worktreeTree) {
      const differing = await rawDiff(patchedTree, worktreeTree);
      const first = differing[0] ? displayGitPath(differing[0].path) : 'a path';
      return { ok: false, reason: 'export_does_not_match_worktree', detail: `the export does not reproduce the worktree: ${differing.length} path(s) differ, e.g. ${first}` };
    }
    return { ok: true, reason: null, changes, worktreeTree };
  } catch (err) {
    const failure = verificationFailure(err, 'verify the export against the worktree');
    return { ok: false, reason: failure.timedOut ? 'export_verification_timed_out' : 'export_verification_failed', detail: failure.message };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// Where the executable bit cannot be trusted (core.fileMode=false, Windows),
// git treats 100644 and 100755 as the same file state.
async function checkoutIgnoresExecBit(top, timeoutMs) {
  if (process.platform === 'win32') return true;
  const result = await gitBytes(top, ['config', '--bool', 'core.fileMode'], { timeoutMs });
  return result.stdout.toString('utf8').trim() === 'false';
}

const comparableMode = (mode, ignoreExec) => (ignoreExec && mode.startsWith('100') ? '100644' : mode);
const sameEntry = (a, b, ignoreExec) => (!a || !b
  ? !a && !b
  : a.oid === b.oid && comparableMode(a.mode, ignoreExec) === comparableMode(b.mode, ignoreExec));
const describeEntry = (entry) => (!entry ? 'absent' : `mode ${entry.mode} blob ${entry.oid.slice(0, 12)}`);

// The checkout's current state of `paths` (raw bytes, relative to its top),
// as git would store it: each file or symlink is staged into a scratch index
// (`git add --force`, so eol conversion and clean filters apply exactly as
// for a commit, and ignored or out-of-cone paths are read too), then listed.
// The scratch index is first seeded with the checkout's own index entries
// for those paths, read from a copy of its index (mode, blob and stage only:
// no stat data and no assume-unchanged or skip-worktree bit, so every file
// is re-hashed): under core.autocrlf or `text=auto` git keeps a file
// committed with CRLF as CRLF only because its index entry holds CR, so
// without the seed such a file would read as changed. A missing path, or a
// directory standing where a file was, is absent. The checkout's real index
// is never written. Returns a Map from the latin1 path key to { mode, oid }.
async function readCheckoutEntries(top, paths, indexFile, timeoutMs) {
  const present = [];
  for (const rel of paths) {
    const info = await lstat(Buffer.concat([Buffer.from(`${top}${path.sep}`), rel]))
      .catch((err) => (['ENOENT', 'ENOTDIR'].includes(err?.code) ? null : Promise.reject(err)));
    if (info && (info.isFile() || info.isSymbolicLink())) present.push(rel);
  }
  if (present.length === 0) return new Map();
  const wanted = new Set(present.map((rel) => rel.toString('latin1')));
  const realIndex = (await gitBytesOk(top, ['rev-parse', '--path-format=absolute', '--git-path', 'index'], 'locating the checkout index', { timeoutMs })).toString('utf8').trim();
  const indexCopy = `${indexFile}.checkout`;
  const copied = await copyFile(realIndex, indexCopy).then(() => true, (err) => (err?.code === 'ENOENT' ? false : Promise.reject(err)));
  if (copied) {
    const listed = await scratchGit(top, indexCopy, ['ls-files', '-s', '-z'], 'reading the checkout index', timeoutMs);
    await rm(indexCopy, { force: true });
    const seed = [];
    let from = 0;
    for (let at = listed.indexOf(0); at !== -1; at = listed.indexOf(0, from)) {
      const record = listed.subarray(from, at);
      from = at + 1;
      const tab = record.indexOf(0x09);
      if (tab === -1 || record.subarray(0, tab).toString('latin1').split(' ')[2] !== '0') continue;
      if (wanted.has(record.subarray(tab + 1).toString('latin1'))) seed.push(record, Buffer.from([0]));
    }
    if (seed.length > 0) {
      await gitBytesOk(top, [...SCRATCH_INDEX_CONFIG, 'update-index', '-z', '--index-info'], 'seeding the checkout state', { env: { GIT_INDEX_FILE: indexFile }, input: Buffer.concat(seed), timeoutMs });
    }
  }
  const specFile = `${indexFile}.paths`;
  await writeFile(specFile, Buffer.concat(present.flatMap((rel) => [rel, Buffer.from([0])])));
  await scratchGit(top, indexFile, ['--literal-pathspecs', 'add', '--force', ...(await scratchAddArgs()), `--pathspec-from-file=${specFile}`, '--pathspec-file-nul'], 'reading the checkout', timeoutMs);
  const entries = parseStagedEntries(await scratchGit(top, indexFile, ['ls-files', '-s', '-z'], 'listing the checkout state', timeoutMs));
  for (const key of [...entries.keys()]) if (!wanted.has(key)) entries.delete(key);
  return entries;
}

// The clean 3-way merge of a text file (checkout version, base, agent's
// version) as a blob id, or null when it conflicts or cannot be merged
// (binary content).
async function mergeBlobs(top, scratch, ours, base, theirs, timeoutMs) {
  if (ours === base || ours === theirs) return theirs;
  if (theirs === base) return ours;
  const files = [];
  for (const [name, oid] of [['ours', ours], ['base', base], ['theirs', theirs]]) {
    const file = path.join(scratch, `${name}-${randomUUID()}`);
    await writeFile(file, await gitBytesOk(top, ['cat-file', 'blob', oid], 'reading a blob', { timeoutMs }));
    files.push(file);
  }
  const merged = await gitBytes(top, ['merge-file', '-p', ...files], { timeoutMs });
  if (merged.timedOut) throw Object.assign(new Error(`merging a file timed out after ${timeoutMs} ms`), { timedOut: true });
  if (merged.exitCode !== 0) return null;
  return (await gitBytesOk(top, ['hash-object', '-t', 'blob', '--no-filters', '--stdin'], 'hashing a merged file', { input: merged.stdout, timeoutMs })).toString('utf8').trim();
}

const serializeExpected = (pathBytes, entry) => ({
  path: displayGitPath(pathBytes),
  pathBase64: pathBytes.toString('base64'),
  mode: entry?.mode ?? null,
  oid: entry?.oid ?? null
});

// The finish safety net, part two, run BEFORE anything is applied: work out
// exactly what the checkout must hold afterwards, and refuse what cannot
// land cleanly. Each path the export changes is read from the checkout. A
// path still as in the worktree's base must end up exactly as in the
// worktree. A text file the checkout changed since must end up as the clean
// 3-way merge (`git merge-file`) of the checkout's version, the base and
// the worktree's version; a conflict refuses, and so does any other path the
// checkout changed (binary, symlink, mode, added or deleted paths). When a
// merge is involved, `git apply` is first run against a scratch index of the
// checkout's state: a hunk it would place elsewhere (an identical block at an
// offset) differs from the merge and refuses. Returns the expected state of
// every path, which the post-apply check and a later rerun compare exactly.
export async function planExactApply(root, { changes }, patch, { timeoutMs = 120000 } = {}) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'loop-engineering-apply-'));
  try {
    const top = await patchCwd(root, timeoutMs);
    const ignoreExec = await checkoutIgnoresExecBit(top, timeoutMs);
    const checkoutIndex = path.join(scratch, 'checkout.index');
    const current = await readCheckoutEntries(top, changes.map((change) => change.path), checkoutIndex, timeoutMs);
    const expected = [];
    const conflicts = [];
    let merged = 0;
    const regular = (entry) => Boolean(entry?.mode?.startsWith('100'));
    const entryOf = (mode, oid) => (mode === '000000' ? null : { mode, oid });
    // Checked before any merge: when the checkout already holds the
    // worktree's version of every changed path (the export was applied by
    // hand), applying it again would fail or apply twice.
    if (changes.length > 0 && changes.every((change) => sameEntry(current.get(change.path.toString('latin1')) ?? null, entryOf(change.newMode, change.newOid), ignoreExec))) {
      return { ok: false, reason: 'checkout_already_has_change', detail: `every path the export changes already holds the worktree's version in the checkout, but no earlier code-task-finish of this task recorded applying this export, so nothing was applied` };
    }
    for (const change of changes) {
      const base = entryOf(change.oldMode, change.oldOid);
      const wanted = entryOf(change.newMode, change.newOid);
      const now = current.get(change.path.toString('latin1')) ?? null;
      if (sameEntry(now, base, ignoreExec)) {
        expected.push({ path: change.path, entry: wanted });
        continue;
      }
      if (regular(base) && regular(wanted) && regular(now)) {
        const mode = ignoreExec || now.mode === base.mode ? wanted.mode
          : base.mode === wanted.mode || now.mode === wanted.mode ? now.mode : null;
        const oid = mode ? await mergeBlobs(top, scratch, now.oid, base.oid, wanted.oid, timeoutMs) : null;
        if (oid) {
          expected.push({ path: change.path, entry: { mode, oid } });
          merged += 1;
          continue;
        }
      }
      conflicts.push(change.path);
    }
    if (conflicts.length > 0) {
      return { ok: false, reason: 'checkout_conflicts_with_export', detail: `${conflicts.length} path(s) changed in the checkout in a way that conflicts with the export, e.g. ${displayGitPath(conflicts[0])}; nothing was applied` };
    }
    if (merged > 0) {
      // Predict exactly what `git apply` will do to the checkout.
      const simulated = path.join(scratch, 'simulated.index');
      await copyFile(checkoutIndex, simulated).catch((err) => (err?.code === 'ENOENT' ? null : Promise.reject(err)));
      const patchFile = path.join(scratch, 'export.patch');
      await writeFile(patchFile, patch);
      const applied = await gitBytes(top, [...SCRATCH_INDEX_CONFIG, 'apply', '--cached', '--binary', patchFile], { env: { GIT_INDEX_FILE: simulated }, timeoutMs });
      if (applied.timedOut) throw Object.assign(new Error(`checking the patch against the checkout timed out after ${timeoutMs} ms`), { timedOut: true });
      if (applied.exitCode !== 0) {
        return { ok: false, reason: 'checkout_conflicts_with_export', detail: `the export does not apply to the checkout: ${trimTail(applied.stderr, 400).trim()}; nothing was applied` };
      }
      const result = parseStagedEntries(await scratchGit(top, simulated, ['ls-files', '-s', '-z'], 'listing the simulated apply', timeoutMs));
      for (const item of expected) {
        const got = result.get(item.path.toString('latin1')) ?? null;
        if (!sameEntry(got, item.entry, ignoreExec)) {
          return { ok: false, reason: 'patch_would_misplace_change', detail: `git apply would not leave ${displayGitPath(item.path)} as the clean 3-way merge of the checkout's version and the agent's change (the checkout changed lines next to the agent's, or the file holds an identical block elsewhere where a hunk would land); nothing was applied` };
        }
      }
    }
    return { ok: true, reason: null, mergedPaths: merged, expected: expected.map((item) => serializeExpected(item.path, item.entry)) };
  } catch (err) {
    const failure = verificationFailure(err, 'check the export against the checkout');
    return { ok: false, reason: failure.timedOut ? 'apply_check_timed_out' : 'apply_check_failed', detail: failure.message };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

// A finish record's claim that an earlier finish applied this export
// (`appliedExport`) is a plain runtime file anyone can write, so only what
// can be checked again is accepted: it must be bound to this task's run,
// worktree and base commit as the export manifest records them, and list
// exactly the paths the export changes (the export check's `changes`), each
// in a state other than its base state. Returns the expected list rebuilt
// from the checked fields, or the reason it was refused.
export function checkAppliedExportRecord(record, changes, manifest, inspected) {
  const bound = { runId: inspected.runId ?? null, worktreePath: inspected.worktree?.path ?? null, baseHead: inspected.worktree?.baseHead ?? null };
  if (!bound.baseHead || (!bound.runId && !bound.worktreePath)) return { ok: false, reason: 'the task has no recorded run and base commit to check it against' };
  if (!manifest || (manifest.runId ?? null) !== bound.runId || (manifest.worktree?.path ?? null) !== bound.worktreePath || (manifest.worktree?.baseHead ?? null) !== bound.baseHead) {
    return { ok: false, reason: 'the export manifest does not belong to this task\'s run, worktree and base commit' };
  }
  if (record.runId !== bound.runId || record.worktreePath !== bound.worktreePath || record.baseHead !== bound.baseHead) {
    return { ok: false, reason: 'the record is not bound to this task\'s run, worktree and base commit' };
  }
  const byPath = new Map(changes.map((change) => [change.path.toString('latin1'), change]));
  if (!Array.isArray(record.expected) || record.expected.length !== byPath.size) {
    return { ok: false, reason: `the record lists ${Array.isArray(record.expected) ? record.expected.length : 'no'} path(s), but the export changes ${byPath.size}` };
  }
  const expected = [];
  const seen = new Set();
  for (const item of record.expected) {
    const bytes = typeof item?.pathBase64 === 'string' ? Buffer.from(item.pathBase64, 'base64') : null;
    const change = bytes ? byPath.get(bytes.toString('latin1')) : null;
    if (!change || seen.has(bytes.toString('latin1'))) return { ok: false, reason: 'the record lists a path the export does not change, or lists one twice' };
    seen.add(bytes.toString('latin1'));
    const absent = item.mode === null && item.oid === null;
    if (!absent && !(/^(100644|100755|120000)$/.test(item.mode ?? '') && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(item.oid ?? ''))) {
      return { ok: false, reason: `the record holds an invalid state for ${displayGitPath(bytes)}` };
    }
    const entry = absent ? null : { mode: item.mode, oid: item.oid };
    if (sameEntry(entry, change.oldMode === '000000' ? null : { mode: change.oldMode, oid: change.oldOid }, false)) {
      return { ok: false, reason: `the record lists ${displayGitPath(bytes)} in its base state, which the export changes` };
    }
    expected.push(serializeExpected(bytes, entry));
  }
  return { ok: true, expected };
}

// The finish safety net, part three, run after the patch was applied (and by
// a rerun, to confirm an earlier finish's apply): every path the export
// changes must be exactly in the expected state worked out before applying
// (same blob and mode, or absent), so a hunk that landed elsewhere, a
// partial apply or a second apply of the same change is caught.
export async function verifyCheckoutMatches(root, expected, { timeoutMs = 120000 } = {}) {
  const scratch = await mkdtemp(path.join(tmpdir(), 'loop-engineering-apply-'));
  try {
    const top = await patchCwd(root, timeoutMs);
    const ignoreExec = await checkoutIgnoresExecBit(top, timeoutMs);
    const paths = expected.map((item) => Buffer.from(item.pathBase64, 'base64'));
    const current = await readCheckoutEntries(top, paths, path.join(scratch, 'checkout.index'), timeoutMs);
    for (const [index, item] of expected.entries()) {
      const want = item.mode ? { mode: item.mode, oid: item.oid } : null;
      const now = current.get(paths[index].toString('latin1')) ?? null;
      if (!sameEntry(now, want, ignoreExec)) {
        return { ok: false, reason: `${item.path} in the checkout is ${describeEntry(now)}, expected ${describeEntry(want)}` };
      }
    }
    return { ok: true, reason: null, verifiedPaths: expected.length };
  } catch (err) {
    const failure = verificationFailure(err, 'verify the applied changes');
    return { ok: false, timedOut: failure.timedOut, reason: failure.message };
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function extractGitPatch(rawPatch) {
  const raw = Buffer.isBuffer(rawPatch) ? rawPatch : Buffer.from(rawPatch);
  const lineStart = (needle, from) => {
    const marker = Buffer.from(needle);
    if (from === 0 && raw.subarray(0, marker.length).equals(marker)) return 0;
    const found = raw.indexOf(Buffer.from(`\n${needle}`), Math.max(from - 1, 0));
    return found === -1 ? -1 : found + 1;
  };
  const start = lineStart('diff --git ', 0);
  if (start === -1) return Buffer.alloc(0);
  const block = lineStart('# Untracked files from worktree', start);
  let end = block === -1 ? raw.length : block;
  // Drop only the one blank separator line the export writes before the
  // untracked-files block. Anything else is patch content: a hunk may end in
  // context lines that are a single space, which trimming would destroy.
  if (block !== -1 && end - start >= 2 && raw[end - 1] === 0x0a && raw[end - 2] === 0x0a) end -= 1;
  const body = raw.subarray(start, end);
  return body.length > 0 && body[body.length - 1] !== 0x0a ? Buffer.concat([body, Buffer.from('\n')]) : body;
}

// Patch files are read and applied as raw bytes, never decoded: a decoded
// string would replace non-UTF-8 text with U+FFFD.
export async function loadNormalizedPatch(root, patch) {
  const patchFile = path.resolve(root, safeRelativePath(patch, 'patch file'));
  if (!(await exists(patchFile))) {
    throw new Error(`Patch file does not exist: ${path.relative(root, patchFile)}`);
  }
  const rawPatch = await readFile(patchFile);
  const normalizedPatch = extractGitPatch(rawPatch);
  return {
    patchFile,
    rawPatch,
    patch: normalizedPatch,
    diffFiles: diffFilesFromPatch(normalizedPatch.toString('utf8'))
  };
}

// Worktree patches name paths from the repository top level. Run from a
// subdirectory, `git apply` silently skips every path outside it and still
// exits 0, and `git status -- <path>` reads paths relative to it; so patch
// commands run from the top level of the repository that contains root.
async function patchCwd(root, timeoutMs = 30000) {
  const top = await runCommand('git rev-parse --show-toplevel', { cwd: root, timeoutMs });
  return top.exitCode === 0 && top.stdout.trim() ? top.stdout.trim() : root;
}

async function runPatchApplyCheck(root, patch, timeoutMs) {
  const tempDir = await mkdtemp(path.join(tmpdir(), 'loop-engineering-patch-'));
  const tempPatch = path.join(tempDir, 'review.patch');
  try {
    await writeFile(tempPatch, patch);
    return await runCommand(`git apply --check --binary ${shellQuote(tempPatch)}`, {
      cwd: await patchCwd(root),
      timeoutMs
    });
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

// git C-quotes paths with non-ASCII or special characters, e.g.
// "a/\351\241\271.txt"; decode the escapes (octal bytes are UTF-8).
function unquoteGitPath(quoted) {
  const bytes = [];
  const simple = { n: 10, t: 9, r: 13, b: 8, f: 12, a: 7, v: 11, '"': 34, '\\': 92 };
  for (let i = 1; i < quoted.length - 1; i++) {
    const char = quoted[i];
    if (char !== '\\') { bytes.push(...Buffer.from(char)); continue; }
    const next = quoted[i + 1];
    if (/[0-7]/.test(next)) { bytes.push(Number.parseInt(quoted.slice(i + 1, i + 4), 8)); i += 3; }
    else { bytes.push(simple[next] ?? next.charCodeAt(0)); i += 1; }
  }
  return Buffer.from(bytes).toString('utf8');
}

// The old and new path of every file diff in a patch. The `diff --git`
// header alone is ambiguous when an unquoted name contains " b/", so the
// names come from the lines git writes for exactly this purpose: `rename
// from/to` and `copy from/to`, then `--- a/<old>` and `+++ b/<new>` (read
// only before the first hunk, where a removed line could look the same).
// Only a binary or mode-only diff of an unrenamed path has none of these;
// its header then names the same path twice, so it is split in the middle.
function diffFilesFromPatch(patch) {
  const files = [];
  const token = '("(?:[^"\\\\]|\\\\.)*"|\\S+)';
  const quotedHeader = new RegExp(`^diff --git ${token} ${token}$`);
  const unquote = (value) => (value.startsWith('"') ? unquoteGitPath(value) : value);
  const strip = (value) => unquote(value).replace(/^[ab]\//, '');
  // `---`/`+++` names that contain a space end in a tab git adds for patch(1).
  const marker = (value) => (value.endsWith('\t') ? value.slice(0, -1) : value);
  const fromHeader = (rest) => {
    const quoted = quotedHeader.exec(`diff --git ${rest}`);
    if (quoted && (quoted[1].startsWith('"') || quoted[2].startsWith('"'))) return { oldPath: strip(quoted[1]), newPath: strip(quoted[2]) };
    const half = (rest.length - 1) / 2;
    if (Number.isInteger(half) && rest[half] === ' ' && rest.startsWith('a/') && rest.slice(half + 1).startsWith('b/')
      && rest.slice(2, half) === rest.slice(half + 3)) {
      return { oldPath: rest.slice(2, half), newPath: rest.slice(half + 3) };
    }
    const match = /^a\/(.+?) b\/(.+)$/.exec(rest);
    return match ? { oldPath: match[1], newPath: match[2] } : null;
  };
  let current = null;
  let inHeader = false;
  const close = () => {
    if (!current) return;
    const oldPath = current.oldPath ?? current.newPath;
    const newPath = current.newPath ?? current.oldPath;
    if (oldPath && newPath) files.push({ oldPath, newPath });
    current = null;
  };
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      close();
      const header = fromHeader(line.slice('diff --git '.length));
      current = { oldPath: header?.oldPath ?? null, newPath: header?.newPath ?? null };
      inHeader = true;
      continue;
    }
    if (!current || !inHeader) continue;
    if (line.startsWith('@@') || line.startsWith('GIT binary patch') || line.startsWith('Binary files ')) { inHeader = false; continue; }
    const named = /^(rename|copy) (from|to) (.+)$/.exec(line);
    if (named) {
      current[named[2] === 'from' ? 'oldPath' : 'newPath'] = unquote(named[3]);
      continue;
    }
    if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      const value = marker(line.slice(4));
      if (value !== '/dev/null') current[line[0] === '-' ? 'oldPath' : 'newPath'] = strip(value);
    }
  }
  close();
  return files;
}

function affectedPathsFromDiffFiles(diffFiles) {
  const paths = new Set();
  for (const file of diffFiles) {
    for (const candidate of [file.oldPath, file.newPath]) {
      if (!candidate || candidate === '/dev/null') continue;
      paths.add(candidate);
    }
  }
  return [...paths].sort();
}

async function gitStatusForPaths(root, paths, timeoutMs) {
  const args = paths.map((p) => safeRelativePath(p, 'patch path')).map(shellQuote).join(' ');
  return runCommand(`git status --short -- ${args}`, {
    cwd: await patchCwd(root),
    timeoutMs
  });
}

export function sanitizeBranchSegment(value) {
  return String(value)
    .toLowerCase()
    .replace(/[^a-z0-9._/-]+/g, '-')
    .replace(/\/+/g, '/')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'task';
}

// True when the worktree HEAD is no longer its base commit: the agent (or an
// operator) committed there, so the worktree holds work even with a clean status.
export async function worktreeHeadMoved(worktreePath, base) {
  if (!base || base === 'HEAD') return false;
  const head = await runCommand('git rev-parse HEAD', { cwd: worktreePath, timeoutMs: 30000 });
  return head.exitCode !== 0 || head.stdout.trim() !== base;
}

// Live dirtiness of an existing worktree, measured against its base commit.
// Anything that cannot be read counts as dirty so cleanup keeps the worktree.
export async function worktreeHasPendingWork(worktreePath, base) {
  const status = await runCommand('git status --porcelain', { cwd: worktreePath, timeoutMs: 30000 });
  if (status.exitCode !== 0 || status.stdout.trim()) return true;
  return worktreeHeadMoved(worktreePath, base);
}
