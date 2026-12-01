import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, rmdir, stat, utimes, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';

// A directory mutex shared by the control-plane modules.
//
// Holding the lock means owning the directory created by mkdir. Each holder
// records a random token, and release only removes a lock that still carries
// that token. A lock is reclaimed only when its owner is provably gone: the
// owner process on this host no longer exists, or the owner file never
// appeared. A live owner keeps its lock however long it holds it, because a
// takeover mid-write would fork the hash chains guarded by this mutex. A
// lock held from another host cannot be probed; there the holder refreshes
// the lock's mtime as a heartbeat and staleMs bounds a silent holder.
// Reclaim happens only inside a second, short-lived reclaim mutex that
// re-checks the token, so two waiters can never both delete a lock and both
// enter the critical section.

function processAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function readOwner(lock) {
  try {
    return JSON.parse(await readFile(path.join(lock, 'owner.json'), 'utf8'));
  } catch {
    return null;
  }
}

async function lockAgeMs(lock) {
  const info = await stat(lock).catch(() => null);
  return info ? Date.now() - info.mtimeMs : null;
}

// The owner file is written right after mkdir; give it a moment to appear.
// Callers whose locks may predate owner files can ask for a longer bound.
async function isStale(lock, staleMs, ownerlessStaleMs = Math.min(staleMs, 5000)) {
  const age = await lockAgeMs(lock);
  if (age === null) return { stale: false, gone: true };
  const owner = await readOwner(lock);
  if (!owner) return { stale: age > ownerlessStaleMs, owner: null };
  const foreign = typeof owner.host === 'string' && owner.host !== hostname();
  return { stale: foreign ? age > staleMs : !processAlive(owner.pid), owner };
}

async function reclaim(lock, observedOwner, staleMs, ownerlessStaleMs) {
  const guard = `${lock}.reclaim`;
  try {
    await mkdir(guard);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const age = await lockAgeMs(guard);
    if (age !== null && age > 10_000) await rmdir(guard).catch(() => {});
    return;
  }
  try {
    const current = await isStale(lock, staleMs, ownerlessStaleMs);
    if (current.gone || !current.stale) return;
    if ((current.owner?.token ?? null) !== (observedOwner?.token ?? null)) return;
    await rm(lock, { recursive: true, force: true });
  } finally {
    await rmdir(guard).catch(() => {});
  }
}

export async function acquireFileMutex(lock, { timeoutMs = 5000, staleMs = 30_000, ownerlessStaleMs, label = 'mutex' } = {}) {
  await mkdir(path.dirname(lock), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  const token = randomUUID();
  while (true) {
    try {
      await mkdir(lock);
      await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, host: hostname(), token, created_at: new Date().toISOString() }));
      const heartbeat = setInterval(() => {
        const now = new Date();
        utimes(lock, now, now).catch(() => {});
      }, Math.max(1000, Math.floor(staleMs / 3)));
      heartbeat.unref?.();
      return { lock, token, heartbeat };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
    }
    const state = await isStale(lock, staleMs, ownerlessStaleMs);
    if (state.stale) {
      await reclaim(lock, state.owner, staleMs, ownerlessStaleMs);
      continue;
    }
    if (Date.now() >= deadline) throw new Error(`Timed out acquiring ${label}.`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export async function releaseFileMutex(handle) {
  if (!handle) return;
  if (handle.heartbeat) clearInterval(handle.heartbeat);
  const owner = await readOwner(handle.lock);
  if (owner?.token !== handle.token) return;
  await rm(handle.lock, { recursive: true, force: true });
}

export async function withFileMutex(lock, options, operation) {
  const handle = await acquireFileMutex(lock, options);
  try {
    return await operation();
  } finally {
    await releaseFileMutex(handle);
  }
}
