// Checkpoint fence: a worker whose run has ended cannot change the evidence
// the queue judges.
//
// Some workers outlive their run: a dispatcher that hands the task to an
// agent session (OpenClaw, Hermes background) can time out or lose its lease
// while the agent keeps going, and that agent may write its checkpoint after
// the next run started. Workers still write checkpoints/*.json directly (no
// new protocol, nothing to reinstall); instead the runner seals what a run
// left behind when it judges the run:
//
// - every checkpoint file present is recorded with its digest and a copy;
// - the checkpoint id the run was assigned but never written is recorded as
//   absent, and that id is never handed out again.
//
// Before reviews are built, a sealed file whose bytes changed is restored from
// its copy, and a file that appeared under an absent id is moved aside to
// checkpoint-fence/stale/. Files the fence never saw (the running dispatch's
// own checkpoints, or checkpoints written before the fence existed) are left
// alone. Every change is recorded in checkpoint-fence/fence.json.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const FENCE_DIR = 'checkpoint-fence';
const MAX_EVENTS = 50;

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const isCheckpointName = (name) => /^[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(name);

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
    if (fence && typeof fence === 'object' && fence.sealed && typeof fence.sealed === 'object') return fence;
  } catch (error) {
    if (error?.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
  }
  return null;
}

async function checkpointNames(checkpointsDir) {
  try {
    return (await readdir(checkpointsDir)).filter(isCheckpointName).sort();
  } catch (error) {
    if (error?.code === 'ENOENT') return [];
    throw error;
  }
}

// Checkpoint file names the fence has sealed, present or absent: the dev
// planner skips their ids so a late writer's id is never reassigned.
export async function sealedCheckpointNames(taskRuntimeDir) {
  return Object.keys((await readFence(taskRuntimeDir))?.sealed ?? {});
}

// Seal the run's evidence: called when the run is judged. assignedFile is the
// checkpoint file the run was told to write (checkpoint_schema.checkpoint_id).
export async function sealCheckpoints(taskRuntimeDir, checkpointsDir, { assignedFile = null, runId = null, now = new Date() } = {}) {
  const fence = (await readFence(taskRuntimeDir)) ?? { version: 1, sealed: {}, events: [] };
  const sealedAt = now.toISOString();
  const present = await checkpointNames(checkpointsDir);
  for (const name of present) {
    let bytes;
    try { bytes = await readFile(path.join(checkpointsDir, name)); } catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
    const sha256 = digest(bytes);
    if (fence.sealed[name]?.sha256 === sha256) continue;
    await atomicWrite(path.join(taskRuntimeDir, FENCE_DIR, 'sealed', name), bytes);
    fence.sealed[name] = { sha256, sealedAt, runId };
  }
  if (assignedFile && isCheckpointName(assignedFile) && !present.includes(assignedFile) && !fence.sealed[assignedFile]) {
    fence.sealed[assignedFile] = { absent: true, sealedAt, runId };
  }
  fence.updatedAt = sealedAt;
  fence.lastSealedAt = sealedAt;
  await atomicWrite(path.join(taskRuntimeDir, FENCE_DIR, 'fence.json'), `${JSON.stringify(fence, null, 2)}\n`);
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
// runStartedAt: a file under an id sealed as absent that was written after
// the current run started is kept (a worker that names its own checkpoint
// ids may reuse one) and only reported; one written before is moved aside.
export async function enforceCheckpointFence(taskRuntimeDir, checkpointsDir, { now = new Date(), runStartedAt = null } = {}) {
  const fence = await readFence(taskRuntimeDir);
  if (!fence) return [];
  const changes = [];
  const at = now.toISOString();
  const present = new Set(await checkpointNames(checkpointsDir));
  for (const [name, seal] of Object.entries(fence.sealed)) {
    if (!isCheckpointName(name) || !present.has(name)) continue;
    const file = path.join(checkpointsDir, name);
    let bytes;
    try { bytes = await readFile(file); } catch (error) { if (error?.code === 'ENOENT') continue; throw error; }
    if (!seal.absent && digest(bytes) === seal.sha256) continue;
    const runStartedMs = Date.parse(runStartedAt ?? '');
    if (seal.absent && Number.isFinite(runStartedMs) && (await stat(file)).mtimeMs >= runStartedMs) {
      const reported = (fence.events ?? []).some((event) => event.file === name && event.action === 'kept' && Date.parse(event.at) >= Date.parse(fence.lastSealedAt ?? ''));
      if (!reported) changes.push({ file: name, action: 'kept', reason: 'written during this run under an id assigned to an earlier run', at });
      continue;
    }
    const stale = path.join(taskRuntimeDir, FENCE_DIR, 'stale', `${path.basename(name, '.json')}.${at.replace(/[:.]/g, '-')}.${randomUUID().slice(0, 8)}.json`);
    await mkdir(path.dirname(stale), { recursive: true });
    await rename(file, stale);
    if (seal.absent) {
      changes.push({ file: name, action: 'quarantined', reason: 'written after the run it was assigned to had ended', stale, at });
      continue;
    }
    const sealedCopy = await readFile(path.join(taskRuntimeDir, FENCE_DIR, 'sealed', name)).catch(() => null);
    if (sealedCopy && digest(sealedCopy) === seal.sha256) {
      await atomicWrite(file, sealedCopy);
      changes.push({ file: name, action: 'restored', reason: 'changed after its run had ended', stale, at });
    } else {
      changes.push({ file: name, action: 'quarantined', reason: 'changed after its run had ended (sealed copy unavailable)', stale, at });
    }
  }
  if (changes.length) {
    fence.events = [...(Array.isArray(fence.events) ? fence.events : []), ...changes.map(({ stale, ...change }) => ({ ...change, ...(stale ? { stale: path.relative(taskRuntimeDir, stale) } : {}) }))].slice(-MAX_EVENTS);
    fence.updatedAt = at;
    await atomicWrite(path.join(taskRuntimeDir, FENCE_DIR, 'fence.json'), `${JSON.stringify(fence, null, 2)}\n`);
  }
  return changes.map(({ stale, ...change }) => ({ ...change, ...(stale ? { stale: path.relative(taskRuntimeDir, stale) } : {}) }));
}
