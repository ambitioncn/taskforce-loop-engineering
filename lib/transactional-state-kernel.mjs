import { mkdir, open, readFile, rm, rmdir, stat, utimes, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { renameSynced, writeFileSynced } from './durable-file.mjs';
import { lockOwnerIdentity, ownerLiveness } from './lock-owner.mjs';

export const EFFECT_TYPES = Object.freeze([
  'state_transition', 'human_gate', 'revision', 'action_reservation',
  'external_action', 'evidence', 'completion'
]);

const allowedTypes = new Set(EFFECT_TYPES);
const EMPTY_LEASE_GRACE_MS = 5_000;
// A lease held from another host cannot be probed. Its holder touches the
// lock file every LEASE_HEARTBEAT_MS; one silent for LEASE_SILENT_STALE_MS is
// reclaimed. Reclaiming a live holder is still safe for state: its fencing
// token is superseded, so it can no longer commit (an external effect it
// started stays pending until reconcileEffect settles it).
const LEASE_HEARTBEAT_MS = 10_000;
const LEASE_SILENT_STALE_MS = 2 * 60_000;
const canonical = (value) => JSON.stringify(sort(value));
const hash = (value) => createHash('sha256').update(value).digest('hex');
function sort(value) {
  if (Array.isArray(value)) return value.map(sort);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sort(value[key])]));
  return value;
}

// Effect keys are caller-chosen strings, so the effect maps are dictionaries:
// null-prototype objects read with Object.hasOwn. With plain objects, keys
// such as "constructor", "toString" or "__proto__" resolved to
// Object.prototype members and counted as already applied (or pending).
function effectMap(value) {
  const map = Object.create(null);
  if (value && typeof value === 'object') for (const [key, entry] of Object.entries(value)) map[key] = entry;
  return map;
}
const hasEffect = (map, key) => map != null && Object.hasOwn(map, key);

async function readJson(file, fallback = null) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw error; }
}

async function atomicWrite(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await writeFileSynced(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
  await renameSynced(temporary, file);
}

export function typedEffect(type, payload, options = {}) {
  if (!allowedTypes.has(type)) throw new Error(`Unsupported effect type: ${type}`);
  if (payload === undefined) throw new Error('Effect payload is required.');
  const effect = {
    version: 1,
    type,
    key: options.key ?? hash(canonical({ type, payload })),
    payload: sort(payload)
  };
  effect.digest = hash(canonical(effect));
  return Object.freeze(effect);
}

export class TransactionalStateKernel {
  constructor(directory) {
    this.directory = directory;
    this.stateFile = path.join(directory, 'state.json');
    this.receiptFile = path.join(directory, 'receipts.jsonl');
    this.lockFile = path.join(directory, 'writer.lock');
  }

  async inspect() {
    const current = await readJson(this.stateFile, {
      version: 1, generation: 0, fencing_token: 0, status: 'initialized',
      state: {}, applied_effects: {}, receipts: [], last_receipt: null, completion: null
    });
    // Also normalizes state.json written by older versions (plain objects).
    current.applied_effects = effectMap(current.applied_effects);
    if (current.pending_effects !== undefined) current.pending_effects = effectMap(current.pending_effects);
    return current;
  }

  // Take the single-writer lease. Each lease receives a fencing token that is
  // persisted immediately (fencing_issued), so two leases never share a token
  // and a released or superseded lease can no longer commit.
  async acquire(owner = `pid:${process.pid}`) {
    await mkdir(this.directory, { recursive: true });
    let handle;
    try { handle = await open(this.lockFile, 'wx'); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const busy = () => new Error('Transactional writer lease is active or has an unverifiable owner.');
      const observed = await this.#assessLease();
      if (!observed.reclaimable) throw busy();
      // Serialize reclaim so two writers cannot both delete the dead lease.
      const guard = `${this.lockFile}.reclaim`;
      try { await mkdir(guard); } catch (guardError) {
        if (guardError.code !== 'EEXIST') throw guardError;
        const info = await stat(guard).catch(() => null);
        if (info && Date.now() - info.mtimeMs > 10_000) await rmdir(guard).catch(() => {});
        throw busy();
      }
      try {
        const again = await this.#assessLease();
        if (!again.reclaimable || again.raw !== observed.raw) throw busy();
        await rm(this.lockFile, { force: true });
        handle = await open(this.lockFile, 'wx');
      } finally { await rmdir(guard).catch(() => {}); }
    }
    try {
      const current = await this.inspect();
      const fencingToken = Math.max(Number(current.fencing_token ?? 0), Number(current.fencing_issued ?? 0)) + 1;
      await handle.writeFile(JSON.stringify({ owner, ...lockOwnerIdentity(), fencing_token: fencingToken }));
      await atomicWrite(this.stateFile, { ...current, fencing_issued: fencingToken });
      const lockFile = this.lockFile;
      const heartbeat = setInterval(() => {
        const now = new Date();
        utimes(lockFile, now, now).catch(() => {});
      }, LEASE_HEARTBEAT_MS);
      heartbeat.unref?.();
      return { owner, fencingToken, generation: current.generation, handle, heartbeat, released: false };
    } catch (error) {
      await handle.close();
      await rm(this.lockFile, { force: true });
      throw error;
    }
  }

  // A lease may be reclaimed only when its holder is provably gone: the
  // recorded pid (or a legacy "pid:<n>" owner) on this host no longer exists
  // or now belongs to another process (lib/lock-owner.mjs), or the lock is
  // still empty/unparseable well after its creation (a crash between
  // open(wx) and the owner write). A holder on another host is reclaimed only
  // after its heartbeat has been silent for LEASE_SILENT_STALE_MS.
  async #assessLease() {
    let raw; let info;
    try { [raw, info] = await Promise.all([readFile(this.lockFile, 'utf8'), stat(this.lockFile)]); }
    catch (error) { if (error.code === 'ENOENT') return { reclaimable: false, raw: null }; throw error; }
    let holder = null;
    try { holder = JSON.parse(raw); } catch { holder = null; }
    if (!holder || typeof holder !== 'object') {
      return { reclaimable: Date.now() - info.mtimeMs > EMPTY_LEASE_GRACE_MS, raw };
    }
    const pid = Number.isSafeInteger(holder.pid) ? holder.pid : Number(String(holder.owner ?? '').match(/^pid:(\d+)$/)?.[1]);
    const liveness = ownerLiveness({ ...holder, pid });
    if (liveness === 'dead') return { reclaimable: true, raw };
    if (liveness === 'foreign') return { reclaimable: Date.now() - info.mtimeMs > LEASE_SILENT_STALE_MS, raw };
    return { reclaimable: false, raw };
  }

  async acquireWithin(owner, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (true) {
      try { return await this.acquire(owner); }
      catch (error) {
        if (!/lease is active/.test(String(error?.message)) || Date.now() >= deadline) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    }
  }

  async release(lease) {
    if (lease.released) return;
    lease.released = true;
    if (lease.heartbeat) clearInterval(lease.heartbeat);
    await lease.handle.close();
    const holder = await readJson(this.lockFile, null).catch(() => null);
    if (holder?.fencing_token === lease.fencingToken) await rm(this.lockFile, { force: true });
  }

  async transact(input) {
    const lease = input.lease ?? await this.acquire(input.owner);
    const owned = !input.lease;
    try {
      const current = await this.inspect();
      if (lease.released || lease.fencingToken <= current.fencing_token
        || (current.fencing_issued !== undefined && lease.fencingToken !== current.fencing_issued)) throw new Error('Stale fencing token.');
      if (input.expectedGeneration !== undefined && input.expectedGeneration !== current.generation) {
        throw new Error(`CAS generation mismatch: expected ${input.expectedGeneration}, actual ${current.generation}.`);
      }
      const effects = (input.effects ?? []).map((effect) => typedEffect(effect.type, effect.payload, { key: effect.key }));
      // An effect key is applied at most once, also within one batch: the
      // first occurrence wins and later duplicates count as replayed, exactly
      // as if they had arrived in a later transact() call.
      const batchKeys = new Set();
      const fresh = effects.filter((effect) => {
        if (hasEffect(current.applied_effects, effect.key) || batchKeys.has(effect.key)) return false;
        batchKeys.add(effect.key);
        return true;
      });
      const nextState = input.reduce ? await input.reduce(structuredClone(current.state), fresh) : current.state;
      const next = {
        ...current,
        generation: current.generation + 1,
        fencing_token: lease.fencingToken,
        status: input.status ?? current.status,
        state: nextState,
        applied_effects: effectMap(current.applied_effects),
        updated_at: new Date().toISOString()
      };
      if (input.clearPending !== undefined && hasEffect(next.pending_effects, input.clearPending)) {
        next.pending_effects = effectMap(next.pending_effects);
        delete next.pending_effects[input.clearPending];
      }
      const receipts = [];
      let previous = current.last_receipt;
      for (const effect of fresh) {
        const receipt = {
          version: 1, transaction_id: input.transactionId ?? randomUUID(),
          generation: next.generation, fencing_token: lease.fencingToken,
          effect_key: effect.key, effect_digest: effect.digest, effect_type: effect.type,
          previous, created_at: new Date().toISOString()
        };
        receipt.receipt = hash(canonical(receipt));
        previous = receipt.receipt;
        next.applied_effects[effect.key] = { receipt: receipt.receipt, generation: next.generation, effect };
        receipts.push(receipt);
      }
      next.last_receipt = previous;
      next.receipts = [...(current.receipts ?? []), ...receipts];
      if (input.complete) {
        const verdict = await input.complete.validate({ current, next, freshEffects: fresh });
        if (!verdict?.ok) throw new Error(`Completion fence rejected: ${verdict?.reason ?? 'validation failed'}`);
        next.status = 'completed';
        next.completion = { fenced_at_generation: next.generation, evidence: verdict.evidence ?? [], terminal_contract: input.complete.terminalContract ?? null };
      }
      await atomicWrite(this.stateFile, next);
      if (receipts.length) await writeFile(this.receiptFile, receipts.map((item) => JSON.stringify(item)).join('\n') + '\n', { flag: 'a' });
      return { state: next, receipts, replayed: effects.length - fresh.length };
    } finally { if (owned) await this.release(lease); }
  }

  // Execute an external effect zero or one times. The writer lease is held
  // from the applied-check through the commit, so concurrent callers wait and
  // then observe the receipt. An intent is persisted before execute(); if a
  // crash leaves it uncommitted, the effect is never re-run automatically and
  // must be settled with reconcileEffect().
  async replayEffect(effect, execute, options = {}) {
    const normalized = typedEffect(effect.type, effect.payload, { key: effect.key });
    const lease = await this.acquireWithin(options.owner, options.timeoutMs);
    try {
      const current = await this.inspect();
      if (hasEffect(current.applied_effects, normalized.key)) {
        return { executed: false, replayed: true, receipt: current.applied_effects[normalized.key].receipt };
      }
      if (hasEffect(current.pending_effects, normalized.key)) {
        return { executed: false, replayed: false, reconcileRequired: true, pending: current.pending_effects[normalized.key] };
      }
      const pendingEffects = effectMap(current.pending_effects);
      pendingEffects[normalized.key] = { effect: normalized, started_at: new Date().toISOString(), fencing_token: lease.fencingToken };
      await atomicWrite(this.stateFile, { ...current, pending_effects: pendingEffects });
      const outcome = await execute(normalized);
      const committed = await this.#commitEffect(lease, normalized, outcome);
      return { executed: true, replayed: false, outcome, receipt: committed.receipts[0]?.receipt };
    } finally { await this.release(lease); }
  }

  // Settle an effect left pending by a crash: executed=true records the
  // supplied outcome as applied; executed=false clears the intent so the
  // effect may be replayed.
  async reconcileEffect(effect, { executed, outcome = null, owner } = {}) {
    const normalized = typedEffect(effect.type, effect.payload, { key: effect.key });
    const lease = await this.acquireWithin(owner);
    try {
      const current = await this.inspect();
      if (!hasEffect(current.pending_effects, normalized.key)) throw new Error(`No pending effect to reconcile: ${normalized.key}`);
      if (executed === true) {
        const committed = await this.#commitEffect(lease, normalized, outcome);
        return { reconciled: 'applied', receipt: committed.receipts[0]?.receipt };
      }
      if (executed !== false) throw new Error('reconcileEffect requires executed: true or false.');
      const pending = effectMap(current.pending_effects);
      delete pending[normalized.key];
      await atomicWrite(this.stateFile, { ...current, pending_effects: pending });
      return { reconciled: 'cleared' };
    } finally { await this.release(lease); }
  }

  async #commitEffect(lease, normalized, outcome) {
    return this.transact({
      lease,
      effects: [normalized],
      reduce: (state) => {
        const outcomes = effectMap(state.effect_outcomes);
        outcomes[normalized.key] = outcome;
        return { ...state, effect_outcomes: outcomes };
      },
      clearPending: normalized.key
    });
  }

  async verifyReceiptChain() {
    const state = await this.inspect();
    let previous = null; let count = 0;
    for (const item of state.receipts ?? []) {
      const claimed = item.receipt; const unsigned = { ...item }; delete unsigned.receipt;
      if (item.previous !== previous || hash(canonical(unsigned)) !== claimed) throw new Error(`Receipt chain invalid at ${count + 1}.`);
      previous = claimed; count++;
    }
    if (state.last_receipt !== previous) throw new Error('Receipt head does not match state.');
    return { ok: true, count, head: previous };
  }
}
