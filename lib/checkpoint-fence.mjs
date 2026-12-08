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
// file, or name its own ids). Every change is recorded in fence.json and
// reported by the next final judgement.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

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

async function readFence(taskRuntimeDir) {
  try {
    const fence = JSON.parse(await readFile(path.join(taskRuntimeDir, FENCE_DIR, 'fence.json'), 'utf8'));
    if (fence && typeof fence === 'object' && fence.sealed && typeof fence.sealed === 'object') return { reserved: {}, events: [], ...fence };
  } catch (error) {
    if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return null;
}

const writeFence = (taskRuntimeDir, fence) => atomicWrite(path.join(taskRuntimeDir, FENCE_DIR, 'fence.json'), `${JSON.stringify(fence, null, 2)}\n`);

async function checkpointNames(checkpointsDir) {
  try {
    return (await readdir(checkpointsDir)).filter(isCheckpointName).sort();
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

async function sealPresent(taskRuntimeDir, fence, name, bytes, sealedAt, runId) {
  const sha256 = digest(bytes);
  if (fence.sealed[name]?.sha256 === sha256) return;
  await atomicWrite(path.join(taskRuntimeDir, FENCE_DIR, 'sealed', name), bytes);
  fence.sealed[name] = { sha256, sealedAt, runId };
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
  const fence = (await readFence(taskRuntimeDir)) ?? { version: 1, sealed: {}, reserved: {}, events: [] };
  fence.reserved[assignedFile] = { runId, at: now.toISOString() };
  await writeFence(taskRuntimeDir, fence);
}

// Seal the run's evidence when it is judged. reviewed maps each checkpoint
// file the judgement read to the digest it read (null for unparsable files):
// a file written or changed after the review is not sealed as this run's.
export async function sealCheckpoints(taskRuntimeDir, checkpointsDir, { assignedFile = null, runId = null, reviewed = null, now = new Date() } = {}) {
  const fence = (await readFence(taskRuntimeDir)) ?? { version: 1, sealed: {}, reserved: {}, events: [] };
  const sealedAt = now.toISOString();
  for (const name of await checkpointNames(checkpointsDir)) {
    if (reviewed && !reviewed.has(name)) continue;
    let bytes;
    try { bytes = await readFile(path.join(checkpointsDir, name)); } catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
    const read = reviewed?.get(name);
    if (read && digest(bytes) !== read) continue;
    await sealPresent(taskRuntimeDir, fence, name, bytes, sealedAt, runId);
  }
  if (isCheckpointName(assignedFile) && !fence.sealed[assignedFile] && !(reviewed?.has(assignedFile))) {
    fence.sealed[assignedFile] = { absent: true, sealedAt, runId };
  }
  if (assignedFile) delete fence.reserved[assignedFile];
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
// runStartedAt is kept and reported rather than undone.
export async function enforceCheckpointFence(taskRuntimeDir, checkpointsDir, { now = new Date(), runStartedAt = null, runId = null } = {}) {
  const fence = await readFence(taskRuntimeDir);
  if (!fence) return [];
  const at = now.toISOString();
  const runStartedMs = Date.parse(runStartedAt ?? '');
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
  const present = new Set(await checkpointNames(checkpointsDir));
  for (const [name, seal] of Object.entries(fence.sealed)) {
    if (!isCheckpointName(name) || !present.has(name)) continue;
    const file = path.join(checkpointsDir, name);
    try {
      const bytes = await readFile(file);
      if (!seal.absent && digest(bytes) === seal.sha256) continue;
      if (Number.isFinite(runStartedMs) && (await stat(file)).mtimeMs >= runStartedMs) {
        const reported = fence.events.some((event) => event.file === name && event.action === 'kept' && Date.parse(event.at) >= Date.parse(fence.lastSealedAt ?? ''));
        if (!reported) changes.push({ file: name, action: 'kept', reason: seal.absent ? 'written during this run under an id assigned to an earlier run' : 'rewritten during this run after an earlier run was judged on it', at });
        continue;
      }
      const stale = path.join(taskRuntimeDir, FENCE_DIR, 'stale', `${path.basename(name, '.json')}.${at.replace(/[:.]/g, '-')}.${randomUUID().slice(0, 8)}.json`);
      const staleRel = recorded(path.relative(taskRuntimeDir, stale));
      const sealedCopy = seal.absent ? null : await readFile(path.join(taskRuntimeDir, FENCE_DIR, 'sealed', name)).catch(() => null);
      // Keep what the late writer wrote, then put the sealed bytes back in one
      // step: the checkpoint is never missing in between.
      await atomicWrite(stale, bytes);
      if (sealedCopy && digest(sealedCopy) === seal.sha256) {
        await atomicWrite(file, sealedCopy);
        changes.push({ file: name, action: 'restored', reason: 'changed after its run had ended', stale: staleRel, at });
      } else {
        await rm(file, { force: true });
        changes.push({ file: name, action: 'quarantined', reason: seal.absent ? 'written after the run it was assigned to had ended' : 'changed after its run had ended (sealed copy unavailable)', stale: staleRel, at });
      }
    } catch (error) {
      // A file a late writer still holds open (Windows) is retried next pass.
      changes.push({ file: name, action: 'fence_failed', reason: error instanceof Error ? error.message : String(error), at });
    }
  }
  if (changes.length || dirty) {
    fence.events = [...fence.events, ...changes].slice(-MAX_EVENTS);
    fence.updatedAt = at;
    await writeFence(taskRuntimeDir, fence);
  }
  return changes;
}
