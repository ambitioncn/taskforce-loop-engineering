import { appendFile, copyFile, mkdir, open, readFile, rm } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { withFileMutex } from './file-mutex.mjs';
import { renameSynced, writeFileSynced } from './durable-file.mjs';

const digest = (value) => createHash('sha256').update(value).digest('hex');
const canonical = (value) => JSON.stringify(sortValue(value));
function sortValue(value) {
  if (Array.isArray(value)) return value.map(sortValue);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortValue(value[key])]));
  return value;
}

export class DurableJournal {
  constructor(directory) {
    this.directory = directory;
    this.logFile = path.join(directory, 'events.jsonl');
    this.snapshotFile = path.join(directory, 'snapshot.json');
  }

  // Appends are serialized so each event chains to the true previous head. A
  // torn final line is an event whose write never completed (append only
  // returns after fsync), so it is cut off before the next event is written;
  // otherwise it would end up mid-file and break every later replay.
  async append(type, payload, transactionId = randomUUID()) {
    await mkdir(this.directory, { recursive: true });
    return withFileMutex(`${this.logFile}.lock`, { label: 'journal append mutex' }, async () => {
      await this.#truncateTornTail();
      const previous = (await this.replay()).lastChecksum ?? null;
      const event = { version: 1, transactionId, type, payload, previous };
      event.checksum = digest(canonical(event));
      const handle = await open(this.logFile, 'a');
      try { await handle.write(`${JSON.stringify(event)}\n`); await handle.sync(); } finally { await handle.close(); }
      return event;
    });
  }

  async #truncateTornTail() {
    let raw;
    try { raw = await readFile(this.logFile); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (!raw.length || raw[raw.length - 1] === 0x0a) return;
    const keep = raw.lastIndexOf(0x0a) + 1;
    const handle = await open(this.logFile, 'r+');
    try { await handle.truncate(keep); await handle.sync(); } finally { await handle.close(); }
  }

  async replay(reducer = (state, event) => ({ ...state, [event.type]: event.payload }), initial = {}) {
    let raw = '';
    try { raw = await readFile(this.logFile, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    let state = initial; let lastChecksum = null; let count = 0;
    const lines = raw.split('\n');
    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      if (!line) continue;
      let event;
      try { event = JSON.parse(line); } catch (error) {
        if (index === lines.length - 1) break;
        throw new Error(`journal corruption at line ${index + 1}: ${error.message}`);
      }
      const checksum = event.checksum; const unsigned = { ...event }; delete unsigned.checksum;
      if (digest(canonical(unsigned)) !== checksum || event.previous !== lastChecksum) throw new Error(`journal checksum chain invalid at line ${index + 1}`);
      state = reducer(state, event); lastChecksum = checksum; count++;
    }
    return { state, count, lastChecksum };
  }

  // A snapshot pairs a state with the event count and head checksum it was
  // computed from. It is written under the append mutex, so no event can land
  // between reading the head and publishing the snapshot. Pass the
  // lastChecksum of the replay the state came from; if events were appended
  // since, the checkpoint is refused rather than recording a state that is
  // older than its eventCount claims.
  async checkpoint(state, { lastChecksum } = {}) {
    await mkdir(this.directory, { recursive: true });
    return withFileMutex(`${this.logFile}.lock`, { label: 'journal append mutex' }, async () => {
      const replay = await this.replay();
      if (lastChecksum !== undefined && lastChecksum !== replay.lastChecksum) {
        throw new Error('journal checkpoint is stale: events were appended after the state was replayed');
      }
      const snapshot = { version: 1, eventCount: replay.count, lastChecksum: replay.lastChecksum, state };
      const temporary = `${this.snapshotFile}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await writeFileSynced(temporary, `${JSON.stringify(snapshot, null, 2)}\n`);
        await renameSynced(temporary, this.snapshotFile);
      } catch (error) {
        await rm(temporary, { force: true });
        throw error;
      }
      return snapshot;
    });
  }

  async backup(destination) {
    await mkdir(destination, { recursive: true });
    for (const name of ['events.jsonl', 'snapshot.json']) {
      try { await copyFile(path.join(this.directory, name), path.join(destination, name)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }

  // The destination mirrors the backup: a file the backup lacks is removed,
  // so an old snapshot cannot describe events that are no longer there.
  static async restore(backup, destination) {
    await mkdir(destination, { recursive: true });
    const journal = new DurableJournal(destination);
    await withFileMutex(`${journal.logFile}.lock`, { label: 'journal append mutex' }, async () => {
      for (const name of ['events.jsonl', 'snapshot.json']) {
        const target = path.join(destination, name);
        try { await copyFile(path.join(backup, name), target); } catch (error) {
          if (error.code !== 'ENOENT') throw error;
          await rm(target, { force: true });
        }
      }
    });
    return journal.replay();
  }

  static async migrateV1(stateFile, directory) {
    const journal = new DurableJournal(directory);
    if ((await journal.replay()).count) return journal;
    const state = JSON.parse(await readFile(stateFile, 'utf8'));
    const event = await journal.append('legacy_state_imported', { sourceVersion: state.version, state }, 'migration-v1');
    await journal.checkpoint(state, { lastChecksum: event.checksum }); return journal;
  }
}

export function externalEffectBoundary({ status, idempotencyKey, upstreamEvidence }) {
  if (!idempotencyKey) throw new Error('external side effect requires idempotencyKey');
  if (status === 'accepted' && !upstreamEvidence) throw new Error('accepted side effect requires upstreamEvidence');
  if (!['reserved', 'in_flight', 'unknown', 'accepted', 'not_accepted'].includes(status)) throw new Error('invalid side effect status');
  return { status, idempotencyKey, upstreamEvidence: upstreamEvidence ?? null, replayable: ['reserved', 'not_accepted'].includes(status) };
}
