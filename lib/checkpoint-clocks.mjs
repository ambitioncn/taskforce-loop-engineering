import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// This is a submission preflight, not an acceptance reviewer or history repair.
// Validate only this run; old incomplete clocks must remain repairable by a new
// truthful revision instead of being normalized in place.
export function checkpointClockErrors(checkpoint, history, nowMs = Date.now()) {
  const errors = [];
  for (const key of ['task_id', 'checkpoint_id']) {
    if (typeof checkpoint[key] !== 'string' || !checkpoint[key].trim()) errors.push(`${key} is required to scope clock validation`);
  }
  const sequence = checkpoint.sequence;
  const at = typeof checkpoint.created_at === 'string'
    && /(?:Z|[+-]\d{2}:\d{2})$/.test(checkpoint.created_at)
    ? Date.parse(checkpoint.created_at) : NaN;
  if (!Number.isSafeInteger(sequence) || sequence < 0) errors.push('sequence must be a nonnegative safe integer');
  if (!Number.isFinite(at)) errors.push('created_at must be an actual ISO timestamp with timezone');
  else if (at > nowMs + 1000) errors.push('created_at is in the future; use the actual machine clock');
  for (const other of history) {
    if (other === checkpoint || other.task_id !== checkpoint.task_id) continue;
    if (other.checkpoint_id === checkpoint.checkpoint_id) errors.push(`duplicate checkpoint_id: ${checkpoint.checkpoint_id}`);
    const otherAt = Date.parse(other.created_at);
    if (other.loop_run_id !== checkpoint.loop_run_id && Number.isFinite(at) && Number.isFinite(otherAt) && at <= otherAt)
      errors.push(`created_at must exceed historical checkpoint ${other.checkpoint_id}`);
    if (!Number.isSafeInteger(sequence) || !Number.isSafeInteger(other.sequence)) continue;
    if (sequence === other.sequence) errors.push(`sequence duplicates checkpoint ${other.checkpoint_id}`);
    if (other.loop_run_id !== checkpoint.loop_run_id && sequence <= other.sequence)
      errors.push(`sequence must exceed historical checkpoint ${other.checkpoint_id} (${other.sequence})`);
    if (!Number.isFinite(at) || !Number.isFinite(otherAt)) continue;
    if ((sequence > other.sequence && at <= otherAt)
      || (other.loop_run_id === checkpoint.loop_run_id && sequence < other.sequence && at >= otherAt))
      errors.push(`created_at and sequence disagree with checkpoint ${other.checkpoint_id}`);
  }
  return errors;
}

export async function checkCheckpointClocks(dir, runId, { nowMs = Date.now() } = {}) {
  if (typeof runId !== 'string' || !runId.trim()) throw new Error('A current run id is required');
  const records = [];
  const errors = [];
  for (const file of (await readdir(dir)).filter(name => name.endsWith('.json'))) {
    try {
      const value = JSON.parse(await readFile(path.join(dir, file), 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
      records.push({ file, value });
    } catch {
      errors.push({ file, errors: ['unreadable or invalid checkpoint; preserve evidence and repair explicitly'] });
    }
  }
  let checked = 0;
  const history = records.map(record => record.value);
  for (const { file, value } of records) {
    if (value.loop_run_id !== runId) continue;
    checked++;
    const found = checkpointClockErrors(value, history, nowMs);
    if (found.length) errors.push({ file, errors: found });
  }
  return { ok: errors.length === 0, checked, errors };
}

export function checkpointClockInstructions(env = process.env) {
  const instructions = ['CHECKPOINT CLOCKS: At write time get created_at from the actual machine clock (for example new Date().toISOString()), never guess or copy a timestamp. Choose sequence above this task\'s historical maximum. Both clocks must order a new revision after its predecessors. Preserve old bytes; repair conflicting history with a new same-milestone revision and fresh evidence, not by editing timestamps or acceptance.'];
  if (env.LOOP_CHECKPOINTS_DIR && env.LOOP_RUN_ID) {
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    const script = fileURLToPath(new URL('../scripts/checkpoint-preflight.mjs', import.meta.url));
    instructions.push('Before returning run the read-only clock preflight and fix errors in your own new records: '
      + [process.execPath, script, env.LOOP_CHECKPOINTS_DIR, env.LOOP_RUN_ID].map(quote).join(' ')
      + '. This validates clocks only: zero checked records is not progress and passing is not business acceptance. Never rewrite historical files to make it pass.');
  }
  return instructions.join('\n');
}
