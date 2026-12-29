// The lock and lease that let one runner own a queue.
import { randomUUID } from 'node:crypto';
import { mkdir, rm, rmdir, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import { currentBootId, lockOwnerIdentity, ownerLiveness } from '../lock-owner.mjs';
import { readJson, writeJson, writeJsonExclusive } from './base.mjs';
import { queueDirFor } from './queue-files.mjs';

export async function readQueueLock(root, queue) {
  const lockFile = path.join(queueDirFor(root, queue), 'queue.lock');
  try {
    return await readJson(lockFile);
  } catch {
    return null;
  }
}

// A queue lock records its holder's identity (lib/lock-owner.mjs). A holder on
// this host is judged by its process: a missing pid, a pid now used by another
// process, or a lock from before a reboot is dead. A holder on another host
// cannot be probed, so only its lease expiry (which it renews while working)
// decides; such a lock counts as owned until it expires.
//
// A holder on this same machine (same hostname and boot) but in another PID
// namespace, typically a container that was restarted, cannot be probed
// either, but it shares this clock: it renews at least every
// QUEUE_LOCK_MAX_RENEWAL_INTERVAL_MS, so a lock whose last renewal is older
// than QUEUE_LOCK_SIBLING_STALE_MS belongs to a holder that is gone. Waiting
// for the whole lease instead (30 minutes by default) stalled the queue after
// every container restart.
const QUEUE_LOCK_MAX_RENEWAL_INTERVAL_MS = 30 * 1000;
const QUEUE_LOCK_SIBLING_STALE_MS = 2 * 60 * 1000;
export function queueLockOwnerAlive(lock, now = Date.now()) {
  if (!lock) return false;
  const liveness = ownerLiveness(lock);
  if (liveness === 'alive') return true;
  if (liveness !== 'foreign') return false;
  const sameMachine = lock.host === hostname() && typeof lock.boot_id === 'string' && lock.boot_id === currentBootId();
  if (!sameMachine) return true;
  const lastBeat = Date.parse(lock.renewedAt ?? lock.acquiredAt ?? '');
  return Number.isFinite(lastBeat) && now - lastBeat < QUEUE_LOCK_SIBLING_STALE_MS;
}

const QUEUE_LOCK_UNREADABLE_GRACE_MS = 30 * 1000;
const QUEUE_LOCK_RECLAIM_STALE_MS = 10 * 1000;

// Decide whether an existing lock file still protects a runner. An unreadable
// lock is normal for a moment while its creator writes it, so it only counts
// as stale after a grace period.
export async function queueLockState(root, queue, now) {
  const lockFile = path.join(queueDirFor(root, queue), 'queue.lock');
  let info;
  try { info = await stat(lockFile); } catch (error) {
    if (error?.code === 'ENOENT') return { present: false };
    throw error;
  }
  const lock = await readQueueLock(root, queue);
  if (!lock) return { present: true, lock: null, held: now - info.mtimeMs < QUEUE_LOCK_UNREADABLE_GRACE_MS, ownerAlive: false, reason: 'unreadable_lock' };
  const ownerAlive = queueLockOwnerAlive(lock, now);
  return { present: true, lock, held: Date.parse(lock.expiresAt) > now && ownerAlive, ownerAlive };
}

export async function acquireQueueLock(root, queue, leaseMs) {
  const lockFile = path.join(queueDirFor(root, queue), 'queue.lock');
  const now = Date.now();
  const state = await queueLockState(root, queue, now);
  if (state.present && state.held) return { acquired: false, lock: state.lock };
  let reclaimedLock = null;
  if (state.present) {
    // Reclaiming means deleting someone else's lock file. Serialize it with
    // an atomic mkdir so two runners cannot both delete-and-create, and
    // re-check the lock inside the critical section.
    const mutex = `${lockFile}.reclaim`;
    try {
      await mkdir(mutex);
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      const info = await stat(mutex).catch(() => null);
      if (info && now - info.mtimeMs > QUEUE_LOCK_RECLAIM_STALE_MS) await rmdir(mutex).catch(() => {});
      return { acquired: false, lock: state.lock };
    }
    try {
      const current = await queueLockState(root, queue, Date.now());
      if (current.present && current.held) return { acquired: false, lock: current.lock };
      if (current.present) {
        if (current.lock?.acquiredAt !== state.lock?.acquiredAt || current.lock?.pid !== state.lock?.pid) {
          return { acquired: false, lock: current.lock };
        }
        await rm(lockFile, { force: true });
        reclaimedLock = {
          lock: current.lock,
          reason: current.reason ?? (current.ownerAlive ? 'expired_lease' : 'dead_owner_pid')
        };
      }
      return await createQueueLock(root, queue, leaseMs, reclaimedLock);
    } finally {
      await rmdir(mutex).catch(() => {});
    }
  }
  return createQueueLock(root, queue, leaseMs, null);
}

async function createQueueLock(root, queue, leaseMs, reclaimedLock) {
  const lockFile = path.join(queueDirFor(root, queue), 'queue.lock');
  const now = Date.now();
  const lock = {
    version: 1,
    queue,
    ...lockOwnerIdentity(),
    token: randomUUID(),
    acquiredAt: new Date(now).toISOString(),
    expiresAt: new Date(now + leaseMs).toISOString()
  };
  try {
    await writeJsonExclusive(lockFile, lock);
    return { acquired: true, lock, reclaimedLock };
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      return { acquired: false, lock: await readQueueLock(root, queue) };
    }
    throw err;
  }
}

export function sameQueueLock(current, lock) {
  return Boolean(current && lock)
    && current.pid === lock.pid
    && current.acquiredAt === lock.acquiredAt
    && (current.token ?? null) === (lock.token ?? null);
}

// Extend a held lease while its runner is still working, so a long dispatch
// is not mistaken for an abandoned one. Returns false once the lock is lost,
// and null when the check could not run this time.
//
// The check and the rewrite happen inside the same reclaim mutex that
// acquireQueueLock holds while it replaces a stale lock, so a runner that
// takes the lock over cannot slip in between and have its lock overwritten.
// A lock that no longer exists is never recreated: creating a lock only
// happens through createQueueLock.
export async function renewQueueLock(root, queue, lock, leaseMs) {
  const lockFile = path.join(queueDirFor(root, queue), 'queue.lock');
  const mutex = `${lockFile}.reclaim`;
  try {
    await mkdir(mutex);
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
    // A reclaim mutex left by a process that crashed inside it would make
    // every renewal skip until the lease expired and another runner took the
    // task over mid-run. Recover it the same way acquireQueueLock does.
    const info = await stat(mutex).catch(() => null);
    if (!info || Date.now() - info.mtimeMs <= QUEUE_LOCK_RECLAIM_STALE_MS) return null;
    await rmdir(mutex).catch(() => {});
    try {
      await mkdir(mutex);
    } catch (retryError) {
      if (retryError?.code === 'EEXIST') return null;
      throw retryError;
    }
  }
  try {
    const current = await readQueueLock(root, queue);
    if (!sameQueueLock(current, lock)) return false;
    await writeJson(lockFile, { ...current, expiresAt: new Date(Date.now() + leaseMs).toISOString(), renewedAt: new Date().toISOString() });
    return true;
  } finally {
    await rmdir(mutex).catch(() => {});
  }
}

// Release only a lock this holder still owns. The compare and the removal run
// inside the reclaim mutex, like renewal: otherwise another runner could
// replace an expired lock between the read and the rm, and this release would
// delete the new owner's lock. When the mutex stays busy (another runner is
// reclaiming), leave the lock alone: it is either being taken over already or
// expires on its own.
export async function releaseQueueLock(root, queue, lock) {
  const lockFile = path.join(queueDirFor(root, queue), 'queue.lock');
  const mutex = `${lockFile}.reclaim`;
  // Wait at least until a crash-left mutex counts as stale and is removed
  // below; giving up sooner left this runner's own lock behind, so the next
  // run in the same process was refused as locked until the lease expired.
  const deadline = Date.now() + QUEUE_LOCK_RECLAIM_STALE_MS + 5000;
  while (true) {
    try {
      await mkdir(mutex);
      break;
    } catch (error) {
      if (error?.code === 'ENOENT') return;
      if (error?.code !== 'EEXIST') throw error;
      const info = await stat(mutex).catch(() => null);
      if (info && Date.now() - info.mtimeMs > QUEUE_LOCK_RECLAIM_STALE_MS) await rmdir(mutex).catch(() => {});
      else if (Date.now() >= deadline) return;
      else await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  try {
    if (sameQueueLock(await readQueueLock(root, queue), lock)) await rm(lockFile, { force: true });
  } finally {
    await rmdir(mutex).catch(() => {});
  }
}

// Renew a third of the way through each lease. There is no fixed floor: a
// 250 ms floor let a lease shorter than about 750 ms expire between renewals
// while its runner was working. Configured leases are at least
// MIN_QUEUE_LEASE_MS. Configured queue leases (queue config, --lease-ms for
// queue runners) must be at least MIN_CONFIGURED_QUEUE_LEASE_MS: a 1000 ms
// lease could expire while a healthy runner was busy with synchronous work
// (about a second to classify 16 MB of output) and the task was dispatched
// again. Library callers may still use shorter leases (down to
// MIN_QUEUE_LEASE_MS) for tests.
export const MIN_QUEUE_LEASE_MS = 1000;

export function leaseRenewalIntervalMs(leaseMs) {
  return Math.min(Math.max(10, Math.floor(leaseMs / 3)), QUEUE_LOCK_MAX_RENEWAL_INTERVAL_MS);
}
