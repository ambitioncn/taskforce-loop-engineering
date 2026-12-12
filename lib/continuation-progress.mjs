// Content evidence and submission checks; neither grants business acceptance.
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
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
  const files = Object.create(null), paths = options.paths ?? ['.'];
  const maxFiles = options.maxFiles ?? 20000, maxBytes = options.maxBytes ?? 128 * 1024 * 1024;
  const base = path.resolve(root);
  let bytes = 0, count = 0;
  const visit = async file => {
    let info;
    try { info = await lstat(file); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
    if (info.isDirectory()) {
      for (const name of (await readdir(file)).sort()) if (!ignored.has(name)) await visit(path.join(file, name));
      return;
    }
    if (!info.isFile() && !info.isSymbolicLink()) return;
    if (Object.hasOwn(files, file)) return;
    if (count >= maxFiles || bytes + info.size > maxBytes) throw Error('content observation limit exceeded');
    const content = info.isSymbolicLink() ? Buffer.from(await readlink(file)) : await readFile(file);
    bytes += content.length; count++;
    const afterRead = await lstat(file);
    if (afterRead.ino !== info.ino || afterRead.size !== info.size || afterRead.mtimeMs !== info.mtimeMs) throw Error('source changed during content observation');
    files[file] = hash(Buffer.concat([Buffer.from(`${info.mode & 0o777}:${info.isSymbolicLink() ? 'link' : 'file'}:`), content]));
  };
  try {
    if (!Array.isArray(paths) || !paths.length || paths.some(x => typeof x !== 'string' || !x.trim())) throw Error('progress.paths must be a nonempty array of paths');
    if (!Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > 20000 || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 128 * 1024 * 1024) throw Error('invalid bounded content observation limits');
    for (const item of paths) {
      const full = path.resolve(base, item);
      if (!path.isAbsolute(item) && full !== base && !full.startsWith(base + path.sep)) throw Error('relative progress path escapes work root');
      await visit(full);
    }
    const digest = hash(Buffer.from(JSON.stringify(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)))));
    return { complete: true, digest, files };
  } catch (error) { return { complete: false, digest: null, files: {}, error: error.message }; }
}

export async function filesChangedErrors(checkpoint, { root = process.cwd(), before = null } = {}) {
  if (checkpoint.files_changed === undefined) return [];
  if (!Array.isArray(checkpoint.files_changed)) return ['files_changed must be an array of exact file paths; put descriptions in summary'];
  const errors = [], seen = new Set();
  for (const [i, name] of checkpoint.files_changed.entries()) {
    const at = `files_changed[${i}]`;
    if (typeof name !== 'string' || !name.trim() || /[\u0000\r\n]/.test(name)) { errors.push(at + ' must be an exact nonempty file path'); continue; }
    if (seen.has(name)) { errors.push(at + ' is duplicated'); continue; } seen.add(name);
    const full = path.resolve(root, name);
    let info;
    try { info = await lstat(full); } catch (e) { if (e.code !== 'ENOENT') { errors.push(at + ': cannot inspect exact path (' + e.code + ')'); continue; } }
    if (info?.isFile() || info?.isSymbolicLink()) continue;
    // Deletions need a runner-observed prior file, not a worker assertion.
    if (!info && before?.complete && Object.hasOwn(before.files, full)) continue;
    errors.push(at + ': exact file path does not resolve to a file or proven deletion: ' + JSON.stringify(name) + '; put annotations in summary, never strip them from historical evidence');
  }
  return errors;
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
  const deadline = Date.parse(status?.deadline_at ?? '');
  if (status?.status !== 'running' || status.wait_verified !== true || status.receipt !== ticket.receipt
    || !Number.isFinite(deadline) || deadline <= nowMs) return null;
  return { receipt: status.receipt, deadline_at: status.deadline_at, policy_sha256: status.policy_sha256 };
}
export function progressInstructions() {
  return 'CHANGE EVIDENCE: files_changed is an array of exact standalone file paths (or []), never add descriptions, hashes, counts or parentheses to a path; put all explanations in summary/verification. Run checkpoint-preflight and fix your own current submission before returning. Content fingerprints ignore touches and repeated evidence; a genuinely newly accepted bound milestone is progress even without source edits. LOCAL VERIFICATION WAIT: do not repeatedly launch workers/tests while a test is running. Only an already registered native supervised-verification receipt may be declared as verification_wait:{receipt:<exact receipt path>}; the runner checks task/policy/input identity, a live unit and its original finite deadline, schedules receipt polling without an LLM, and wakes the same task once terminal or stale. An unregistered background process or self-reported deadline gets no exemption: collect it within the current bounded turn or use a valid native context handoff; never disguise local verification as human/external pendingActions. No wait is acceptance and no wait may extend its deadline.';
}
