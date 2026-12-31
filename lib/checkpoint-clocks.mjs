import { filesChangedErrors, observeWork, progressInstructions, unchangedClaims, verificationWaitErrors } from './continuation-progress.mjs';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { revisionCoverageErrors, revisionCoverageInstructions, checkpointBindingErrors } from './checkpoint-protocol.mjs';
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
    // A historical record dated in the future (for example clock skew on
    // another host) can never be exceeded by a truthful clock. It is reported
    // once as needing human repair by checkCheckpointClocks; ordering against
    // its timestamp is skipped so new records are not failed forever.
    const parsedOtherAt = Date.parse(other.created_at);
    const otherAt = other.loop_run_id !== checkpoint.loop_run_id && parsedOtherAt > nowMs + 1000 ? NaN : parsedOtherAt;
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

// progress: what the runner observes (null: the whole work folder), or undefined
// when acceptance does not check claims against the snapshot in `before`.
export async function checkCheckpointClocks(dir, runId, { nowMs = Date.now(), checkpointSchema = null, plannedIds = [], root = process.env.LOOP_WORK_ROOT ?? process.env.LOOP_ROOT ?? process.cwd(), before = null, progress, validVerification } = {}) {
  if (typeof runId !== 'string' || !runId.trim()) throw new Error('A current run id is required');
  const records = [];
  const errors = [];
  let names;
  try {
    names = await readdir(dir);
  } catch (error) {
    // No checkpoints written yet: nothing to validate, which is not progress.
    if (error?.code === 'ENOENT') return { ok: true, checked: 0, errors, needsHuman: [] };
    throw error;
  }
  for (const file of names.filter(name => name.endsWith('.json'))) {
    try {
      const value = JSON.parse(await readFile(path.join(dir, file), 'utf8'));
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not an object');
      records.push({ file, value });
    } catch {
      errors.push({ file, errors: ['unreadable or invalid checkpoint; preserve evidence and repair explicitly'] });
    }
  }
  let after;
  let checked = 0;
  const history = records.map(record => record.value);
  const needsHuman = records
    .filter(({ value }) => value.loop_run_id !== runId && Date.parse(value.created_at) > nowMs + 1000)
    .map(({ file, value }) => ({ file, checkpoint_id: value.checkpoint_id, created_at: value.created_at,
      error: 'historical created_at is in the future; a human must repair the clock or the record' }));
  for (const { file, value } of records) {
    if (value.loop_run_id !== runId) continue;
    checked++;
    const found = [...checkpointClockErrors(value, history, nowMs), ...revisionCoverageErrors(value.revision_coverage, value.verification), ...checkpointBindingErrors(value, checkpointSchema, plannedIds, path.basename(file, '.json')), ...await filesChangedErrors(value, { root, before }), ...verificationWaitErrors(value.verification_wait)];
    if (value.status === 'ready_for_acceptance') {
      // Acceptance makes the same two checks. An adapter's snapshot (it has a
      // version) follows rules of its own.
      if (!found.length && value.files_changed?.length && progress !== undefined && before && !Object.hasOwn(before, 'version')) {
        after ??= await observeWork(root, progress, before);
        found.push(...await unchangedClaims(root, value.files_changed, before, after));
      }
      if (validVerification && value.verification !== undefined && !validVerification(value.verification)) {
        found.push('verification: not a record of successful checks; record the checks that passed, and put failures in the summary, blockers or risks');
      }
    }
    if (found.length) errors.push({ file, errors: found });
  }
  return { ok: errors.length === 0 && needsHuman.length === 0, checked, errors, needsHuman };
}

export function checkpointClockInstructions(env = process.env) {
  const instructions = ['CHECKPOINT CLOCKS: At write time get created_at from the actual machine clock (for example new Date().toISOString()), never guess or copy a timestamp. Choose sequence above this task\'s historical maximum' + (env.LOOP_CURRENT_STATE_FILE ? ' (max_sequence in the current state file)' : '') + '. Both clocks must order a new revision after its predecessors. Preserve old bytes; repair conflicting history with a new same-milestone revision and fresh evidence, not by editing timestamps or acceptance.'];
  if (env.LOOP_CHECKPOINTS_DIR && env.LOOP_RUN_ID) {
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    const script = fileURLToPath(new URL('../scripts/checkpoint-preflight.mjs', import.meta.url));
    instructions.push('Before returning run the read-only checkpoint clock/protocol preflight and fix errors in your own new records: '
      // The plan path travels with the command: the worker may not see the runner's environment.
      + ['LOOP_DEV_PLAN_FILE', 'LOOP_WORK_ROOT', 'LOOP_ROOT', 'LOOP_WORK_SNAPSHOT_FILE', 'LOOP_WORK_PROGRESS_JSON'].filter((key) => env[key]).map((key) => key + '=' + quote(env[key]) + ' ').join('')
      + [process.execPath, script, env.LOOP_CHECKPOINTS_DIR, env.LOOP_RUN_ID].map(quote).join(' ')
      + '. This validates clocks, assigned IDs (when the runner plan is available), revision_coverage structure, exact file paths, the verification format and, when the runner supplies its snapshot, that each claimed file changed: zero checked records is not progress and passing is not business acceptance. Never rewrite historical files to make it pass. If it reports needsHuman, an earlier record has a future clock: do not retry or edit it; stop and report it as a blocker needing human repair.');
  }
  instructions.push('FILES CHANGED: claim only changes to the project. Logs, reports and test harnesses made for the task belong in verification. Use [] only when nothing in the project changed, and never omit a real change.');
  instructions.push(revisionCoverageInstructions(), progressInstructions());
  return instructions.join('\n');
}
