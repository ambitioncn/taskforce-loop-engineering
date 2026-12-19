// Checkpoint fence: a worker whose run has ended cannot change the evidence
// the queue judged.
//
// Some workers outlive their run: a dispatcher that hands the task to an
// agent session (OpenClaw, Hermes background) can time out or lose its lease
// while the agent keeps going, and that agent may write its checkpoint after
// the next run started. Workers still write checkpoints/*.json directly (no
// new protocol, nothing to reinstall); instead the runner records:
//
// - when a run dispatches, the checkpoint id it was assigned (reserved: never
//   handed out again, even if the run ends without a judgement);
// - when a run is judged, the checkpoints that judgement reviewed (sealed, with
//   a digest and a copy) and the assigned id if the run did not write it
//   (sealed as absent). A run that ended without a judgement (lease lost,
//   orphan recovery) is sealed as it stands when the next run starts.
//
// Before reviews are built in a later run, a sealed file changed before that
// run started is restored from its copy, and a file that appeared under an
// absent id is moved aside to checkpoint-fence/stale/. A change made while
// the current run is going is kept and reported (a worker may rewrite its own
// file, or name its own ids). The pass before a run dispatches has no worker
// of that run yet, so every change it finds is late; it also moves aside a
// checkpoint under a name the fence never knew that was written after the
// last seal (a late writer naming its own id between runs). A reviewed file
// rewritten between its review and the seal is sealed as reviewed (or, with
// no copy of the reviewed bytes, as absent), so it never ends up unfenced.
// Every change is recorded in fence.json and reported by the next final
// judgement.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { withFileMutex } from './file-mutex.mjs';

const FENCE_DIR = 'checkpoint-fence';
const MAX_EVENTS = 50;

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
// The same files the reviews read (every *.json in checkpoints/).
const isCheckpointName = (name) => typeof name === 'string' && name.endsWith('.json') && path.basename(name) === name && !name.includes('/') && !name.includes('\\');
const recorded = (file) => file.split(path.sep).join('/');

async function atomicWrite(file, bytes) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, bytes);
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    throw error;
  }
}

// Checkpoint names the fence once knew, recovered from its sealed copies and
// stale files when the record itself is gone or unreadable (so their ids are
// not handed out again).
async function namesFromFenceFiles(taskRuntimeDir) {
  const names = new Set();
  for (const file of await readdir(path.join(taskRuntimeDir, FENCE_DIR, 'sealed')).catch(() => [])) {
    const match = file.match(/^(.+?)(?:\.[0-9a-f]{64})?\.json$/);
    if (match) names.add(`${match[1]}.json`);
  }
  // Every id ever handed out leaves a marker (written when it is reserved).
  for (const file of await readdir(path.join(taskRuntimeDir, FENCE_DIR, 'ids')).catch(() => [])) if (isCheckpointName(file)) names.add(file);
  for (const file of await readdir(path.join(taskRuntimeDir, FENCE_DIR, 'stale')).catch(() => [])) {
    const match = file.match(/^(.+?)\.\d{4}-\d{2}-\d{2}T[^.]+\.[0-9a-f]{8}\.json$/);
    if (match) names.add(`${match[1]}.json`);
  }
  return [...names];
}

// The fence record. A record that is unreadable, or missing while sealed
// copies exist, is never silently treated as no fence: read-only callers get a
// marker (nothing is moved); a caller holding the fence lock (mutate) moves an
// unreadable file aside and starts a new record that reports the reset.
async function readFence(taskRuntimeDir, { mutate = false } = {}) {
  const file = path.join(taskRuntimeDir, FENCE_DIR, 'fence.json');
  let raw = null;
  try { raw = await readFile(file, 'utf8'); } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  if (raw !== null) {
    try {
      const fence = JSON.parse(raw);
      if (fence && typeof fence === 'object' && fence.sealed && typeof fence.sealed === 'object') return { reserved: {}, events: [], ...fence };
    } catch {}
  }
  const known = await namesFromFenceFiles(taskRuntimeDir);
  if (raw === null && !known.length) return null;
  const at = new Date().toISOString();
  const reason = raw === null ? 'the fence record was removed; earlier seals cannot be checked' : 'the fence record could not be read and was moved aside; earlier seals cannot be checked';
  if (mutate && raw !== null) await rename(file, `${file}.corrupt-${Date.now()}`).catch(() => {});
  // Known names stay used (reserved), so none is handed out again.
  const reserved = Object.fromEntries(known.map((name) => [name, { runId: null, at, recovered: true }]));
  return { version: 1, sealed: {}, reserved, events: [{ file: 'fence.json', action: 'fence_reset', reason, at }], reset: true };
}

// Every read-modify-write of fence.json (runner, refresh, reservations).
const withFence = (taskRuntimeDir, operation) => withFileMutex(path.join(taskRuntimeDir, FENCE_DIR, 'fence.lock'), { label: 'checkpoint fence', timeoutMs: 30_000 }, operation);

const writeFence = (taskRuntimeDir, fence) => atomicWrite(path.join(taskRuntimeDir, FENCE_DIR, 'fence.json'), `${JSON.stringify(fence, null, 2)}\n`);

const staleFile = (taskRuntimeDir, name, at) => path.join(taskRuntimeDir, FENCE_DIR, 'stale', `${path.basename(name, '.json')}.${at.replace(/[:.]/g, '-')}.${randomUUID().slice(0, 8)}.json`);

async function checkpointNames(checkpointsDir) {
  try {
    return (await readdir(checkpointsDir)).filter(isCheckpointName).sort();
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

// Sealed copies are kept under their digest, so a crash between writing a
// copy and recording it never leaves a record pointing at other bytes.
const sealedCopyPath = (taskRuntimeDir, name, sha256) => path.join(taskRuntimeDir, FENCE_DIR, 'sealed', `${path.basename(name, '.json')}.${sha256}.json`);

async function readSealedCopy(taskRuntimeDir, name, sha256) {
  for (const file of [sealedCopyPath(taskRuntimeDir, name, sha256), path.join(taskRuntimeDir, FENCE_DIR, 'sealed', name)]) {
    const bytes = await readFile(file).catch(() => null);
    if (bytes && digest(bytes) === sha256) return bytes;
  }
  return null;
}

async function sealPresent(taskRuntimeDir, fence, name, bytes, sealedAt, runId) {
  const sha256 = digest(bytes);
  if (fence.sealed[name]?.sha256 === sha256) return;
  await atomicWrite(sealedCopyPath(taskRuntimeDir, name, sha256), bytes);
  fence.sealed[name] = { sha256, sealedAt, runId };
}

// A legacy authorization wait only recorded a flag. Recover the original
// requests from the last verified seal before refresh replaces it.
export async function* sealedCheckpointCopies(taskRuntimeDir, { history = false } = {}) {
  const fence = await readFence(taskRuntimeDir);
  if (history) {
    // A legacy refresh may already have sealed the correction over the
    // request. Only read digest-checked copies for names known to this fence.
    const files = await readdir(path.join(taskRuntimeDir, FENCE_DIR, 'sealed')).catch(() => []);
    for (const file of files) {
      const match = file.match(/^(.+)\.([0-9a-f]{64})\.json$/);
      if (!match) continue;
      const name = match[1] + '.json';
      if (!isCheckpointName(name) || !fence?.sealed?.[name]) continue;
      const bytes = await readSealedCopy(taskRuntimeDir, name, match[2]);
      if (bytes) yield bytes;
    }
    return;
  }
  for (const [name, seal] of Object.entries(fence?.sealed ?? {})) {
    if (!isCheckpointName(name) || !/^[0-9a-f]{64}$/.test(seal?.sha256)) continue;
    const bytes = await readSealedCopy(taskRuntimeDir, name, seal.sha256);
    if (bytes) yield bytes;
  }
}

// Checkpoint file names the dev planner must not hand out again: sealed
// (present or absent) and reserved by a dispatched run.
export async function sealedCheckpointNames(taskRuntimeDir) {
  const fence = await readFence(taskRuntimeDir);
  return [...Object.keys(fence?.sealed ?? {}), ...Object.keys(fence?.reserved ?? {})];
}

// Record the id a run is about to be dispatched with.
export async function reserveCheckpointId(taskRuntimeDir, assignedFile, { runId = null, now = new Date() } = {}) {
  if (!isCheckpointName(assignedFile)) return;
  await withFence(taskRuntimeDir, async () => {
    const fence = (await readFence(taskRuntimeDir, { mutate: true })) ?? { version: 1, sealed: {}, reserved: {}, events: [] };
    delete fence.reset;
    fence.reserved[assignedFile] = { runId, at: now.toISOString() };
    await atomicWrite(path.join(taskRuntimeDir, FENCE_DIR, 'ids', assignedFile), '');
    await writeFence(taskRuntimeDir, fence);
  });
}

// Seal the run's evidence when it is judged. reviewed maps each checkpoint
// file the judgement read to the digest it read (null for unparsable files):
// a file written or changed after the review is not sealed as this run's.
// reviewedBytes (optional) maps a file to the bytes the judgement read, so a
// file rewritten between the review and the seal is sealed as it was judged.
export async function sealCheckpoints(taskRuntimeDir, checkpointsDir, options = {}) {
  return withFence(taskRuntimeDir, () => sealCheckpointsLocked(taskRuntimeDir, checkpointsDir, options));
}

async function sealCheckpointsLocked(taskRuntimeDir, checkpointsDir, { assignedFile = null, runId = null, reviewed = null, reviewedBytes = null, now = new Date() } = {}) {
  const fence = (await readFence(taskRuntimeDir, { mutate: true })) ?? { version: 1, sealed: {}, reserved: {}, events: [] };
  delete fence.reset;
  const sealedAt = now.toISOString();
  const events = [];
  for (const name of await checkpointNames(checkpointsDir)) {
    if (reviewed && !reviewed.has(name)) continue;
    let bytes;
    try { bytes = await readFile(path.join(checkpointsDir, name)); } catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
    const read = reviewed?.get(name);
    if (read && digest(bytes) !== read) {
      // Rewritten after the review (a late writer): seal what was judged, so
      // the next run puts it back. Without those bytes, seal the name as
      // absent so the next run moves the rewrite aside; never leave it
      // unfenced.
      const judged = reviewedBytes?.get(name);
      const judgedBytes = judged && digest(judged) === read ? judged : await readSealedCopy(taskRuntimeDir, name, read);
      if (judgedBytes) await sealPresent(taskRuntimeDir, fence, name, judgedBytes, sealedAt, runId);
      else fence.sealed[name] = { absent: true, sealedAt, runId, rewrittenAfterReview: true };
      events.push({ file: name, action: 'rewritten_after_review', reason: judgedBytes ? 'changed between its review and the seal; the reviewed bytes are sealed' : 'changed between its review and the seal; the reviewed bytes are unavailable, so it is sealed as absent', at: sealedAt });
      continue;
    }
    await sealPresent(taskRuntimeDir, fence, name, bytes, sealedAt, runId);
  }
  if (isCheckpointName(assignedFile) && !fence.sealed[assignedFile] && !(reviewed?.has(assignedFile))) {
    fence.sealed[assignedFile] = { absent: true, sealedAt, runId };
  }
  if (assignedFile) delete fence.reserved[assignedFile];
  if (events.length) fence.events = [...(fence.events ?? []), ...events].slice(-MAX_EVENTS);
  fence.updatedAt = sealedAt;
  fence.lastSealedAt = sealedAt;
  await writeFence(taskRuntimeDir, fence);
  return fence;
}

// Changes the fence made since the last seal: what the run being judged had
// to undo (reported in its final judgement).
export async function checkpointFenceEventsSinceSeal(taskRuntimeDir) {
  const fence = await readFence(taskRuntimeDir);
  const since = Date.parse(fence?.lastSealedAt ?? '');
  return (Array.isArray(fence?.events) ? fence.events : []).filter((event) => !Number.isFinite(since) || Date.parse(event.at) >= since);
}

// Undo what a late writer did to sealed evidence. Returns the changes made.
// runId/runStartedAt identify the run in progress: reservations of other runs
// (ended without a judgement) are sealed first, and a change made after
// runStartedAt is kept and reported rather than undone. beforeDispatch marks
// the pass before the run's worker is dispatched: no change is this run's
// yet, and a checkpoint the fence never knew, written after the last seal,
// is moved aside.
export async function enforceCheckpointFence(taskRuntimeDir, checkpointsDir, options = {}) {
  return withFence(taskRuntimeDir, () => enforceCheckpointFenceLocked(taskRuntimeDir, checkpointsDir, options));
}

async function enforceCheckpointFenceLocked(taskRuntimeDir, checkpointsDir, { now = new Date(), runStartedAt = null, runId = null, beforeDispatch = false } = {}) {
  const fence = await readFence(taskRuntimeDir, { mutate: true });
  if (!fence) return [];
  const at = now.toISOString();
  if (fence.reset) {
    // Report the reset once and keep the recovered names reserved.
    delete fence.reset;
    fence.updatedAt = at;
    await writeFence(taskRuntimeDir, fence);
    return [...fence.events];
  }
  const runStartedMs = Date.parse(runStartedAt ?? '');
  // Before dispatch no worker of this run exists: any change is late.
  const keepFromMs = beforeDispatch ? Number.NaN : runStartedMs;
  let dirty = false;
  // A run that ended without a judgement: seal what it left as it stands.
  for (const [name, reservation] of Object.entries(fence.reserved ?? {})) {
    if (runId && reservation?.runId === runId) continue;
    if (!runId && !Number.isFinite(runStartedMs)) continue;
    const bytes = await readFile(path.join(checkpointsDir, name)).catch(() => null);
    if (!fence.sealed[name]) {
      if (bytes) await sealPresent(taskRuntimeDir, fence, name, bytes, at, reservation?.runId ?? null);
      else fence.sealed[name] = { absent: true, sealedAt: at, runId: reservation?.runId ?? null };
    }
    delete fence.reserved[name];
    dirty = true;
  }
  const changes = [];
  const blocked = new Set();
  const present = new Set(await checkpointNames(checkpointsDir));
  const reportedSinceSeal = (name, action) => fence.events.some((event) => event.file === name && event.action === action && Date.parse(event.at) >= Date.parse(fence.lastSealedAt ?? ''));
  for (const [name, seal] of Object.entries(fence.sealed)) {
    if (!isCheckpointName(name)) continue;
    if (!present.has(name)) {
      // A sealed checkpoint was deleted (by an operator, or a late writer
      // removing evidence): reported, not undone.
      if (!seal.absent && !reportedSinceSeal(name, 'missing')) changes.push({ file: name, action: 'missing', reason: 'a sealed checkpoint was deleted', at });
      continue;
    }
    const file = path.join(checkpointsDir, name);
    try {
      const bytes = await readFile(file);
      if (!seal.absent && digest(bytes) === seal.sha256) continue;
      const mtimeMs = (await stat(file)).mtimeMs;
      // A modification time in the future is not evidence of a write during
      // this run.
      if (Number.isFinite(keepFromMs) && mtimeMs >= keepFromMs && mtimeMs <= now.getTime() + 60_000) {
        if (!reportedSinceSeal(name, 'kept')) changes.push({ file: name, action: 'kept', reason: seal.absent ? 'written during this run under an id assigned to an earlier run' : 'rewritten during this run after an earlier run was judged on it', at });
        continue;
      }
      const stale = staleFile(taskRuntimeDir, name, at);
      const staleRel = recorded(path.relative(taskRuntimeDir, stale));
      const sealedCopy = seal.absent ? null : await readSealedCopy(taskRuntimeDir, name, seal.sha256);
      // Keep what the late writer wrote first (a failing write loses
      // nothing), then put the sealed bytes back in one step (the checkpoint
      // is never missing in between).
      if (sealedCopy) {
        await atomicWrite(stale, bytes);
        await atomicWrite(file, sealedCopy);
        changes.push({ file: name, action: 'restored', reason: 'changed after its run had ended', stale: staleRel, at });
      } else if (seal.absent) {
        await atomicWrite(stale, bytes);
        await rm(file);
        changes.push({ file: name, action: 'quarantined', reason: 'written after the run it was assigned to had ended', stale: staleRel, at });
      } else {
        // No copy of the sealed bytes: never delete evidence; leave it out of
        // this run and say so.
        changes.push({ file: name, action: 'fence_failed', reason: 'changed after its run had ended, and the sealed copy is unavailable', at });
        blocked.add(name);
      }
    } catch (error) {
      // A file a late writer still holds open (Windows) is retried next pass.
      changes.push({ file: name, action: 'fence_failed', reason: error instanceof Error ? error.message : String(error), at });
      blocked.add(name);
    }
  }
  // A name the fence never knew, written after the last seal and before this
  // run (a late writer naming its own id between runs): moved aside, as an
  // absent id would be. Without a seal there is nothing to compare against
  // (checkpoints from before the fence stay).
  const lastSealedMs = Date.parse(fence.lastSealedAt ?? '');
  const unknownBeforeMs = beforeDispatch ? now.getTime() + 60_000 : runStartedMs;
  if (Number.isFinite(lastSealedMs) && Number.isFinite(unknownBeforeMs) && (beforeDispatch || runId)) {
    for (const name of present) {
      if (fence.sealed[name] || fence.reserved?.[name]) continue;
      const file = path.join(checkpointsDir, name);
      try {
        const mtimeMs = (await stat(file)).mtimeMs;
        if (!(mtimeMs > lastSealedMs && mtimeMs < unknownBeforeMs)) continue;
        const bytes = await readFile(file);
        const stale = staleFile(taskRuntimeDir, name, at);
        await atomicWrite(stale, bytes);
        await rm(file);
        // Known from now on, so the id is not handed out again.
        fence.sealed[name] = { absent: true, sealedAt: at, runId: null, unknown: true };
        changes.push({ file: name, action: 'quarantined', reason: 'written under an id no run was assigned, after the last run was judged', stale: recorded(path.relative(taskRuntimeDir, stale)), at });
      } catch (error) {
        if (error?.code === 'ENOENT') continue;
        changes.push({ file: name, action: 'fence_failed', reason: error instanceof Error ? error.message : String(error), at });
        blocked.add(name);
      }
    }
  }
  if (changes.length || dirty) {
    fence.events = [...fence.events, ...changes].slice(-MAX_EVENTS);
    fence.updatedAt = at;
    await writeFence(taskRuntimeDir, fence);
  }
  // Files the fence could not put back (held open on Windows) must not be
  // judged or sealed as they are: the caller leaves them out of this run.
  Object.defineProperty(changes, 'unfenced', { value: [...blocked], enumerable: false });
  return changes;
}
