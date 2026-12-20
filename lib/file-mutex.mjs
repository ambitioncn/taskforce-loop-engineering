import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, rmdir, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { lockOwnerIdentity, ownerLiveness } from './lock-owner.mjs';

// A directory mutex shared by the control-plane modules.
//
// Holding the lock means owning the directory created by mkdir. Each holder
// records its identity (lib/lock-owner.mjs: host, pid, boot id, process start
// time) and a random token, and release only removes a lock that still
// carries that token. A lock is reclaimed only when its owner is provably
// gone: the owner process on this host no longer exists (including a pid that
// was reused by another process or a lock from before a reboot), or the owner
// file never appeared. A live owner keeps its lock however long it holds it,
// because a takeover mid-write would fork the hash chains guarded by this
// mutex. A lock held from another host cannot be probed; there the holder
// refreshes the lock's mtime as a heartbeat and staleMs bounds a silent
// holder. Reclaim happens only inside a second, short-lived reclaim mutex
// that re-checks the token, so two waiters can never both delete a lock and
// both enter the critical section.

const RECLAIM_GUARD_STALE_MS = 10_000;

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
  const liveness = ownerLiveness(owner);
  if (liveness === 'dead') return { stale: true, owner };
  if (liveness === 'alive') return { stale: false, owner };
  // Another host, or no usable pid: only the heartbeat can tell.
  return { stale: age > staleMs, owner };
}

// Observation only. Reclamation still requires acquireFileMutex and its guard.
export async function fileMutexHeld(lock, { staleMs, ownerlessStaleMs }) {
  const state = await isStale(lock, staleMs, ownerlessStaleMs);
  return !state.gone && !state.stale;
}

// Returns true when the caller should retry mkdir right away: the stale lock
// was removed, or it is already gone. Returns false when another waiter is
// reclaiming or the lock turned out to be live, so the caller waits.
async function reclaim(lock, observedOwner, staleMs, ownerlessStaleMs) {
  const guard = `${lock}.reclaim`;
  try {
    await mkdir(guard);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    const age = await lockAgeMs(guard);
    if (age !== null && age > RECLAIM_GUARD_STALE_MS) await rmdir(guard).catch(() => {});
    return false;
  }
  try {
    const current = await isStale(lock, staleMs, ownerlessStaleMs);
    if (current.gone) return true;
    if (!current.stale) return false;
    if ((current.owner?.token ?? null) !== (observedOwner?.token ?? null)) return false;
    await rm(lock, { recursive: true, force: true });
    return true;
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
      await writeFile(path.join(lock, 'owner.json'), JSON.stringify({ ...lockOwnerIdentity(), token, created_at: new Date().toISOString() }));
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
    if (state.gone) continue;
    // Only retry at once after this waiter removed the stale lock; while
    // another waiter holds the reclaim guard, wait like for a live lock
    // instead of spinning past the deadline.
    if (state.stale && await reclaim(lock, state.owner, staleMs, ownerlessStaleMs)) continue;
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
