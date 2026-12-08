// Fail-closed publication primitive. All cooperating writers must use this API.
import { readFile, open, rename, mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { withFileMutex } from './file-mutex.mjs';

export async function checkpointSnapshot(dir) {
  try { return JSON.parse(await readFile(path.join(dir, '.checkpoint-state'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

// One atomic envelope, not a collection of individually renamed files. A unique
// revision on every transition prevents equal-content ABA from passing CAS.
export async function checkpointTransaction(dir, expectedRevision, operation) {
  await mkdir(dir, { recursive: true });
  return withFileMutex(path.join(dir, '.checkpoint-mutex'), { label: 'checkpoint transaction' }, async () => {
    const before = await checkpointSnapshot(dir);
    if (expectedRevision !== undefined && (before?.revision ?? null) !== expectedRevision) throw new Error('Stale checkpoint revision');
    const next = await operation(structuredClone(before?.value ?? null));
    const state = { version: 1, revision: randomUUID(), value: next };
    const temporary = path.join(dir, `.checkpoint-${state.revision}.tmp`);
    const handle = await open(temporary, 'wx');
    try {
      await handle.writeFile(JSON.stringify(state));
      await handle.sync();
    } finally { await handle.close(); }
    await rename(temporary, path.join(dir, '.checkpoint-state'));
    // Fail closed if durability cannot be confirmed on this filesystem.
    try {
      const directory = await open(dir, 'r');
      try { await directory.sync(); } finally { await directory.close(); }
    } catch (cause) {
      throw Object.assign(new Error('Checkpoint committed; durability unconfirmed', { cause }), { code: 'CHECKPOINT_COMMIT_UNCERTAIN', committedRevision: state.revision });
    }
    return state;
  });
}

// Worker publication requires an exact authority tuple; no defaulting future
// checkpoints, generations or attempts into an older admission.
export async function publishCheckpoint(dir, expected, checkpoint) {
  if (typeof expected?.revision !== "string" || !expected.revision) throw new Error("Missing checkpoint revision");
  if (!expected || !Number.isSafeInteger(expected.generation) || !Number.isSafeInteger(expected.attempt)
      || typeof expected.checkpointId !== 'string') throw new Error('Missing checkpoint fences');
  return checkpointTransaction(dir, expected.revision, (current) => {
    for (const key of ['generation', 'attempt', 'checkpointId']) {
      if (current?.authority?.[key] !== expected[key]) throw new Error(`Stale checkpoint ${key}`);
    }
    if (checkpoint.checkpoint_id !== expected.checkpointId
        || checkpoint.generation !== expected.generation || checkpoint.attempt !== expected.attempt)
      throw new Error('Checkpoint publication fence mismatch');
    return { ...current, checkpoint: structuredClone(checkpoint) };
  });
}

// Readers accept only the immutable value committed by the authority envelope.
// A raw filesystem overwrite (including equal-content ABA) has no publication.
export async function readPublishedCheckpoint(file, expectedAuthority) {
  const dir = path.dirname(file);
  return withFileMutex(path.join(dir, '.checkpoint-mutex'), { label: 'checkpoint read' }, async () => {
    const state = await checkpointSnapshot(dir);
    const record = state?.value?.publications?.[path.basename(file)];
    const handle = await open(file, 'r');
    let bytes, metadata;
    try {
      const before = await handle.stat({ bigint: true });
      bytes = await handle.readFile('utf8');
      metadata = await handle.stat({ bigint: true });
      const named = await (await import('node:fs/promises')).stat(file, { bigint: true });
      if (before.ino !== metadata.ino || before.ctimeNs !== metadata.ctimeNs || before.size !== metadata.size
          || named.ino !== metadata.ino || named.ctimeNs !== metadata.ctimeNs) throw new Error('Uncontrolled checkpoint publication');
    } finally { await handle.close(); }
    if (!record || record.bytes !== bytes || record.inode !== String(metadata.ino)
        || record.ctime !== String(metadata.ctimeNs)) throw new Error('Uncontrolled checkpoint publication');
    const checkpoint = JSON.parse(bytes);
    if (expectedAuthority) {
      const identity = record.authority ?? {
        generation: checkpoint.generation, attempt: checkpoint.attempt,
        checkpointId: checkpoint.checkpoint_id
      };
      for (const key of ['generation', 'attempt', 'checkpointId']) {
        if (identity[key] !== expectedAuthority[key]) throw new Error(`Stale checkpoint publication ${key}`);
      }
    }
    return checkpoint;
  });
}

export async function publishCheckpointFile(file, expected, checkpoint) {
  const dir = path.dirname(file);
  validateAuthority(expected);
  if (typeof expected.revision !== 'string' || !expected.revision) throw new Error('Missing checkpoint revision');
  return checkpointTransaction(dir, expected.revision, async current => {
    for (const key of ['generation', 'attempt', 'checkpointId']) {
      if (current?.authority?.[key] !== expected[key]) throw new Error(`Stale checkpoint ${key}`);
    }
    if (checkpoint.checkpoint_id !== expected.checkpointId || checkpoint.generation !== expected.generation
        || checkpoint.attempt !== expected.attempt) throw new Error('Checkpoint publication fence mismatch');
    const bytes = JSON.stringify(checkpoint) + '\n';
    if (current?.publications?.[path.basename(file)]) throw new Error('Checkpoint already published');
    const temporary = `${file}.${randomUUID()}.tmp`;
    const handle = await open(temporary, 'wx');
    try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
    await rename(temporary, file); // replace only uncommitted crash debris under the mutex
    const metadata = await (await import('node:fs/promises')).stat(file, { bigint: true });
    return { ...current, publications: { ...current.publications, [path.basename(file)]: {
      bytes, authority: { generation: expected.generation, attempt: expected.attempt, checkpointId: expected.checkpointId }, inode: String(metadata.ino), ctime: String(metadata.ctimeNs)
    } } };
  });
}

function validateAuthority(authority) {
  if (!authority || !Number.isSafeInteger(authority.generation) || authority.generation < 0
      || !Number.isSafeInteger(authority.attempt) || authority.attempt < 1
      || typeof authority.checkpointId !== 'string' || !authority.checkpointId.trim())
    throw new Error('Missing checkpoint fences');
}

export async function admitCheckpointAuthority(dir, expectedRevision, authority) {
  validateAuthority(authority);
  return checkpointTransaction(dir, expectedRevision, current => {
    const previous = current?.authority ?? current?.lastAuthority;
    if (authority.generation < (current?.generation ?? previous?.generation ?? 0)
        || (previous && authority.generation === previous.generation && authority.attempt <= previous.attempt))
      throw new Error('Checkpoint authority lifecycle rollback');
    return ({ ...current, generation: authority.generation, lastAuthority: structuredClone(authority), authority: {
    generation: authority.generation, attempt: authority.attempt, checkpointId: authority.checkpointId
  } });
  });
}

// Resolve the authority predicate inside the same lock as publication.
export async function revokeCheckpointAuthority(dir, own) {
  return checkpointTransaction(dir, undefined, current => {
    if (!['generation', 'attempt', 'checkpointId'].every(key => current?.authority?.[key] === own[key])) return current;
    return { ...current, authority: null };
  });
}

export async function allocateCheckpointAuthority(dir, authority, controllerHeld = async () => true) {
  validateAuthority(authority);
  return checkpointTransaction(dir, undefined, async current => {
    if (!await controllerHeld()) throw new Error('Stale checkpoint controller lease');
    const previous = current?.authority ?? current?.lastAuthority;
    if (authority.generation < (current?.generation ?? previous?.generation ?? 0))
      throw new Error('Checkpoint authority lifecycle rollback');
    const attempt = previous?.generation === authority.generation ? Math.max(authority.attempt, previous.attempt + 1) : authority.attempt;
    const own = { ...authority, attempt };
    return { ...current, generation: own.generation, lastAuthority: own, authority: own };
  });
}
