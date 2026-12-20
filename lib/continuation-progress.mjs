// Content evidence and submission checks; neither grants business acceptance.
import { lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
// A claim's path with symlinked folders resolved, so a workspace reached
// through a symlink matches the snapshot's keys (git reports resolved paths).
// A deleted file or folder resolves through its nearest existing ancestor.
async function resolveClaim(root, name) {
  const full = path.resolve(root, name);
  let dir = path.dirname(full), rest = [path.basename(full)];
  for (;;) {
    const real = await realpath(dir).catch(() => null);
    if (real) return path.join(real, ...rest);
    const parent = path.dirname(dir);
    if (parent === dir) return full;
    rest = [path.basename(dir), ...rest]; dir = parent;
  }
}
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const ignored = new Set(['.git', 'node_modules', 'runtime', 'dist', '.next', '.cache', 'evidence']);

export function progressConfigErrors(value) {
  if (value == null) return [];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['progress must be an operator-owned object'];
  const errors = [];
  if (!Array.isArray(value.paths) || !value.paths.length || value.paths.some(p => typeof p !== 'string' || !p.trim() || /[\u0000\r\n]/.test(p))) errors.push('progress.paths must be a nonempty array of exact managed roots');
  if (Object.keys(value).some(k => !['paths', 'maxFiles', 'maxBytes'].includes(k))) errors.push('unsupported progress observation setting');
  for (const [k, max] of [['maxFiles', 20000], ['maxBytes', 128 * 1024 * 1024]]) if (value[k] !== undefined && (!Number.isSafeInteger(value[k]) || value[k] < 1 || value[k] > max)) errors.push('invalid bounded progress.' + k);
  return errors;
}

export async function snapshotWork(root, options = {}) {
  return snapshotFiles(root, options, null);
}

async function snapshotFiles(root, options, blobFormat, outputs = []) {
  const files = Object.create(null), paths = options.paths ?? ['.'];
  const maxFiles = options.maxFiles ?? 20000, maxBytes = options.maxBytes ?? 128 * 1024 * 1024;
  const base = await realpath(root).catch(() => path.resolve(root));
  let bytes = 0, count = 0;
  const visit = async (file, recursive = true) => {
    let info;
    try { info = await lstat(file); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    if (info.isDirectory()) {
      if (!recursive) return;
      for (const name of (await readdir(file)).sort()) if (!ignored.has(name)) await visit(path.join(file, name));
      return;
    }
    if (!info.isFile() && !info.isSymbolicLink()) return;
    if (Object.hasOwn(files, file)) return;
    if (count >= maxFiles || bytes + info.size > maxBytes) {
      if (options.skipOversize) { if (blobFormat) files[file] = null; return; }
      throw Error('content observation limit exceeded');
    }
    const content = info.isSymbolicLink() ? Buffer.from(await readlink(file)) : await readFile(file);
    bytes += content.length; count++;
    const afterRead = await lstat(file);
    if (afterRead.ino !== info.ino || afterRead.size !== info.size || afterRead.mtimeMs !== info.mtimeMs) throw Error('source changed during content observation');
    // Like Git blobs, delivery evidence ignores permission-only changes.
    files[file] = blobFormat
      ? gitBlob(blobFormat, content)
      : hash(Buffer.concat([Buffer.from(`${info.isSymbolicLink() ? 'link' : 'file'}:`), content]));
  };
  try {
    if (!Array.isArray(paths) || !paths.length || paths.some(x => typeof x !== 'string' || !x.trim())) throw Error('progress.paths must be a nonempty array of paths');
    if (!Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > 20000 || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 128 * 1024 * 1024) throw Error('invalid bounded content observation limits');
    for (const item of paths) {
      const unresolved = path.resolve(base, item);
      if (!path.isAbsolute(item) && unresolved !== base && !unresolved.startsWith(base + path.sep)) throw Error('relative progress path escapes work root');
      // Keys use resolved folders, as claims do (an operator path may sit
      // under a symlink too).
      await visit(await resolveClaim(base, item));
    }
    // Explicit generated files count within the same limits. Do not crawl
    // build directories, follow parent links outside the workspace, or
    // let a request opt protected runtime/dependency directories back in.
    for (const name of outputs) {
      const file = await resolveClaim(base, name);
      const dirs = path.relative(base, file).split(path.sep).slice(0, -1);
      if (!file.startsWith(base + path.sep) || !dirs.includes('dist') ||
          dirs.some(dir => dir !== 'dist' && ignored.has(dir))) continue;
      await visit(file, false);
    }
    const digest = hash(Buffer.from(JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)))));
    return { complete: true, digest, files };
  } catch (error) { return { complete: false, digest: null, files: {}, error: error.message }; }
}

// A nonexistent entry that carries a description ("a.js (new)", "b.ts （note）").
const annotated = name => /\s[（(][^/\\]*[)）]\s*$/.test(name) || name.includes('（');
// strict (the worker's own preflight): every entry must be an existing file or
// a proven deletion. Not strict (acceptance review): only malformed entries
// and annotated paths fail; a plain path that does not resolve (a path
// relative to a project folder, say) is not proof of change, but not a
// protocol violation either.
// The work's state without operator-configured paths: in a git checkout, HEAD
// plus the content of every changed or untracked file (bounded); elsewhere a
// small bounded snapshot. Incomplete means unknown, never a failed run.
const gitOut = (dir, args) => new Promise(resolve => execFile('git', ['-C', dir, ...args], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 20000, windowsHide: true }, (error, stdout) => resolve(error ? null : stdout)));
// Ignored outputs are claim evidence only. Do not include them in the
// workspace digest: unrelated generated files must not reset idle counters.
const gitBlob = (format, bytes) => createHash(format).update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
const excludedClaimDirs = ['runtime', 'node_modules', '.git', '.cache', '.next', 'venv', '.venv'];
async function ignoredClaimFiles(root, format) {
  const names = await gitOut(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', '.',
    ...excludedClaimDirs.map(d => ':(exclude,glob)**/' + d + '/**')]);
  if (!names || names.length > 1024 * 1024) return null;
  const paths = names.toString().split('\0').filter(Boolean);
  if (!paths.length) return {};
  if (paths.length > 5000) return null;
  const snapshot = await snapshotFiles(root, { paths, skipOversize: true, maxFiles: 5000, maxBytes: 32 * 1024 * 1024 }, format);
  return snapshot.complete ? snapshot.files : null;
}

export async function observeWork(root, progress = null, before = null, outputs = before?.outputs ?? []) {
  if (progress) return snapshotWork(root, progress);
  // Keep both sides in the same format even if the worker runs git init.
  const plain = async () => {
    const snapshot = await snapshotFiles(root, { maxFiles: 5000, maxBytes: 32 * 1024 * 1024 }, null, outputs);
    return outputs.length ? { ...snapshot, outputs } : snapshot;
  };
  if (before?.complete && !before.git) return plain();
  const top = (await gitOut(root, ['rev-parse', '--show-toplevel']))?.toString().trim();
  // A parent repo can ignore the whole workspace. Its empty status
  // cannot distinguish actual edits from recently created, unchanged files.
  if (!top || (path.resolve(root) !== top && await gitOut(root, ['check-ignore', '-q', '--', '.']))) return plain();
  try {
    const head = (await gitOut(root, ['rev-parse', '--verify', '-q', 'HEAD']))?.toString().trim() ?? 'none';
    const status = await gitOut(root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', '.', ':(exclude)runtime']);
    if (!status) throw Error('git status failed');
    const tokens = status.toString('utf8').split('\0').filter(Boolean);
    const files = Object.create(null), entries = [], blobs = Object.create(null);
    const format = (await gitOut(root, ['rev-parse', '--show-object-format']))?.toString().trim();
    if (!['sha1', 'sha256'].includes(format)) throw Error('unknown git object format');
    let bytes = 0;
    for (let i = 0; i < tokens.length; i++) {
      const code = tokens[i].slice(0, 2), name = tokens[i].slice(3);
      if (/[RC]/.test(code)) {
        const original = tokens[++i];
        if (code.includes('R')) blobs[path.join(top, original)] = null;
      }
      if (entries.length >= 5000) throw Error('content observation limit exceeded');
      const full = path.join(top, name);
      let info = null;
      try { info = await lstat(full); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      let digest = 'missing';
      if (info?.isFile() || info?.isSymbolicLink()) {
        if ((bytes += info.size) > 128 * 1024 * 1024) throw Error('content observation limit exceeded');
        const bytesRead = info.isSymbolicLink() ? Buffer.from(await readlink(full)) : await readFile(full);
        digest = hash(Buffer.concat([Buffer.from(`${info.mode & 0o777}:`), bytesRead]));
        // Match the Git blob identity without staging or writing an object.
        blobs[full] = gitBlob(format, bytesRead);
      } else blobs[full] = null;
      if (digest !== 'missing') files[full] = digest;
      entries.push(code + ' ' + name + ' ' + digest);
    }
    return { complete: true, digest: hash(Buffer.from(head + '\0' + entries.sort().join('\0'))), files, blobs, git: true, top, head, ignoredClaims: await ignoredClaimFiles(root, format) };
  } catch (error) { return { complete: false, digest: null, files: {}, error: error.message }; }
}

export async function filesChangedErrors(checkpoint, { root = process.cwd(), before = null, strict = true } = {}) {
  if (checkpoint.files_changed === undefined) return [];
  if (!Array.isArray(checkpoint.files_changed)) return ['files_changed must be an array of exact file paths; put descriptions in summary'];
  const errors = [], seen = new Set();
  for (const [i, name] of checkpoint.files_changed.entries()) {
    const at = `files_changed[${i}]`;
    if (typeof name !== 'string' || !name.trim() || /[\u0000\r\n]/.test(name)) { errors.push(at + ' must be an exact nonempty file path'); continue; }
    if (seen.has(name)) { errors.push(at + ' is duplicated'); continue; } seen.add(name);
    const full = await resolveClaim(root, name);
    let info;
    try { info = await lstat(full); } catch (e) { if (e.code !== 'ENOENT') { errors.push(at + ': cannot inspect exact path (' + e.code + ')'); continue; } }
    if (info?.isFile() || info?.isSymbolicLink()) continue;
    // Deletions need a runner-observed prior file, not a worker assertion.
    if (!info && before?.complete && (Object.hasOwn(before.files, full) || before.ignoredClaims?.[full] != null)) continue;
    if (!info && before?.git && await trackedAt(before, full)) continue;
    if (!strict && !annotated(name)) continue;
    errors.push(at + ': exact file path does not resolve to a file or proven deletion: ' + JSON.stringify(name) + '; put annotations in summary, never strip them from historical evidence');
  }
  return errors;
}

// A commit can move unchanged bytes from dirty status to the clean tree.
// null = absent; undefined = not observed. Never credit an unknown comparison.
async function gitContentChanged(full, before, after) {
  if (!before?.git && !after?.git) return null;
  // A missing or different repository has no comparable Git baseline.
  if (!before?.blobs || !after?.blobs || before.top !== after.top) return false;
  const rel = path.relative(before.top, full).split(path.sep).join('/');
  if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) return null;
  const entry = async snapshot => {
    if (Object.hasOwn(snapshot.blobs, full)) return snapshot.blobs[full];
    if (Object.hasOwn(snapshot.ignoredClaims ?? {}, full)) return snapshot.ignoredClaims[full] ?? undefined;
    // A skipped directory was never enumerated; a later force-add is not
    // evidence that the path used to be absent.
    const absent = snapshot.ignoredClaims === null || rel.split('/').slice(0, -1).some(dir => excludedClaimDirs.includes(dir))
      ? undefined : null;
    if (snapshot.head === 'none') return absent;
    const raw = await gitOut(snapshot.top, ['--literal-pathspecs', 'ls-tree', '-z', snapshot.head, '--', rel]);
    if (!raw) return undefined;
    if (!raw.length) return absent;
    return /^\d+ blob ([a-f0-9]+)\t/.exec(raw.toString())?.[1];
  };
  const a = await entry(before), b = await entry(after);
  return a !== undefined && b !== undefined && a !== b;
}

// Compare the runner's bounded observations, not worker timestamps. A clean
// tracked file is absent from status; compare its tree entry on HEAD changes.
export async function unchangedClaims(root, names, before, after) {
  if (!before?.complete || !after?.complete) return ['files_changed: incomplete workspace observation; provide independent verification'];
  const errors = [];
  for (const name of names) {
    const full = await resolveClaim(root, name);
    const a = before.files[full] ?? before.ignoredClaims?.[full];
    const b = after.files[full] ?? after.ignoredClaims?.[full];
    const changed = await gitContentChanged(full, before, after);
    if (changed ?? (a !== b)) continue;
    errors.push('files_changed: no observed change for ' + JSON.stringify(name) + '; report only changed files within the observation scope');
  }
  return errors;
}

// Whether git knew the path at the observed HEAD (a clean tracked file).
async function trackedAt(snapshot, full) {
  if (!snapshot?.git || !snapshot.top || !snapshot.head || snapshot.head === 'none') return false;
  const rel = path.relative(snapshot.top, full);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return (await gitOut(snapshot.top, ['cat-file', '-e', snapshot.head + ':' + rel.split(path.sep).join('/')])) !== null;
}

// The claimed files a run changed. A claim the observation covers counts only
// when its content changed (a touch does not). A claim it cannot cover (output
// outside the bounded ignored-output snapshot, another repository, a folder the snapshot
// skips, a path outside the observed roots) counts as before: a file outside
// runtime/ that was modified during the run.
export async function claimedChanges(root, names, before, after, { runStartedMs = 0, runtimeDir = null, workRoot = root } = {}) {
  const changed = new Set();
  const complete = before?.complete && after?.complete;
  const under = (file, dir) => Boolean(dir) && (file === dir || file.startsWith(dir + path.sep));
  const runtimeReal = runtimeDir ? await realpath(runtimeDir).catch(() => runtimeDir) : null;
  // A worktree lives under runtime/: its files are work, except its own runtime/.
  const workReal = await realpath(workRoot).catch(() => path.resolve(workRoot));
  const workInRuntime = under(workReal, runtimeReal);
  for (const claim of Array.isArray(names) ? names : []) {
    const name = String(claim ?? '').trim();
    if (!name) continue;
    const full = await resolveClaim(root, name);
    const inWork = workInRuntime && under(full, workReal) && !under(full, path.join(workReal, 'runtime'));
    if (!inWork && (under(full, runtimeReal) || under(full, runtimeDir))) continue;
    if (complete) {
      const seen = Object.hasOwn(before.files, full) || Object.hasOwn(after.files, full);
      if (seen) {
        if ((await gitContentChanged(full, before, after)) ?? (before.files[full] !== after.files[full])) changed.add(name);
        continue;
      }
      if (before.ignoredClaims && after.ignoredClaims &&
          (Object.hasOwn(before.ignoredClaims, full) || Object.hasOwn(after.ignoredClaims, full))) {
        if (await gitContentChanged(full, before, after)) changed.add(name);
        continue;
      }
      if (await trackedAt(before, full) || await trackedAt(after, full)) continue;
    }
    // An unobserved ignored file is not evidence of progress. A timestamp
    // alone cannot distinguish an identical rewrite from an actual edit.
    if ((before?.git || after?.git) && under(full, workReal) &&
        await gitOut(workReal, ['check-ignore', '-q', '--', path.relative(workReal, full)])) continue;
    const info = await stat(full).catch(() => null);
    if (info?.isFile() && info.mtimeMs >= runStartedMs) changed.add(name);
  }
  return [...changed];
}

export function changedClaimedFiles(root, names, before, after) {
  if (!before?.complete || !after?.complete) return [];
  return [...new Set(names.filter(x => typeof x === 'string').filter(name => {
    const full = path.resolve(root, name);
    return before.files[full] !== after.files[full] && (Object.hasOwn(before.files, full) || Object.hasOwn(after.files, full));
  }))];
}

export function verificationWaitErrors(value) {
  if (value == null) return [];
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === 1 && typeof value.receipt === 'string' && value.receipt.trim()
    ? [] : ['verification_wait must be null or {receipt: exact registered native verification receipt path}; worker deadlines or process claims are not proof'];
}
export function verifiedWait(ticket, status, nowMs = Date.now()) {
  if (verificationWaitErrors(ticket).length || !ticket) return null;
  if (status?.status !== 'running') return null;
  // A plan advertises the first running suite, which may change while the
  // worker's original receipt is still active. Never switch its deadline.
  const entry = status.suites ? status.suites.find(s => s.receipt === ticket.receipt) : status;
  const deadline = Date.parse(entry?.deadline_at ?? '');
  if (entry?.status !== 'running' || entry.wait_verified !== true || entry.receipt !== ticket.receipt
    || !Number.isFinite(deadline) || deadline <= nowMs) return null;
  return { receipt: entry.receipt, deadline_at: entry.deadline_at, policy_sha256: status.policy_sha256 };
}
export function progressInstructions() {
  return 'CHANGE EVIDENCE: files_changed is an array of exact standalone file paths (or []), never add descriptions, hashes, counts or parentheses to a path; put all explanations in summary/verification. Run checkpoint-preflight and fix your own current submission before returning. Content fingerprints ignore touches and repeated evidence; a genuinely newly accepted bound milestone is progress even without source edits. LOCAL VERIFICATION WAIT: do not repeatedly launch workers/tests while a test is running. Only an already registered native supervised-verification receipt may be declared as verification_wait:{receipt:<exact receipt path>}; the runner checks task/policy/input identity, a live unit and its original finite deadline, schedules receipt polling without an LLM, and wakes the same task once terminal or stale. An unregistered background process or self-reported deadline gets no exemption: collect it within the current bounded turn or use a valid native context handoff; never disguise local verification as human/external pendingActions. No wait is acceptance and no wait may extend its deadline.';
}
