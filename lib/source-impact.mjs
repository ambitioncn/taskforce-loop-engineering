// Opt-in, runner-owned source-impact obligations; no project-specific paths or commands.
import { readFile, mkdir, link, unlink } from 'node:fs/promises';
import { renameSynced, syncDirectory, writeFileSynced } from './durable-file.mjs';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { inputDigest } from './business-outcomes.mjs';
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function id(value) {
  if (typeof value !== 'string' || !/^[\w-][\w.-]*$/.test(value) || ['__proto__', 'constructor', 'prototype'].includes(value)) throw Error('invalid source-impact identity');
  return value;
}
export function validateSourceScopes(scopes = {}) {
  if (!scopes || typeof scopes !== 'object' || Array.isArray(scopes)) throw Error('invalid source-impact scopes');
  for (const [name, scope] of Object.entries(scopes)) {
    id(name); id(scope.verification_task_id);
    if (!Array.isArray(scope.inputs) || !scope.inputs.length || scope.inputs.some(p => typeof p !== 'string' || !p || path.isAbsolute(p) || p.split(/[\\/]/).some(s => s === '..' || s === '.'))) throw Error('invalid source-impact inputs');
  }
  return scopes;
}
const file = (root, taskId, batchId) => path.join(root, 'runtime/loops/source-impact', id(taskId), id(batchId) + '.json');
// Written once at first enrollment, outside the record's directory. A record
// that disappears after enrollment must not be re-created from already-edited
// sources, which would silently drop the full-suite obligation.
const enrollmentFile = (root, taskId, batchId) => path.join(root, 'runtime/loops/source-impact-enrollments', id(taskId), id(batchId) + '.json');
async function enrolled(root, taskId, batchId) {
  try { await readFile(enrollmentFile(root, taskId, batchId)); return true; } catch (e) { if (e.code === 'ENOENT') return false; throw e; }
}
// The marker is written only after the record is durably on disk (see save),
// and is itself created once from a synced temporary file, so a power loss
// cannot leave a marker for a record that never reached the disk.
async function markEnrolled(root, state) {
  const p = enrollmentFile(root, state.task_id, state.batch_id); await mkdir(path.dirname(p), { recursive: true });
  const tmp = p + '.' + randomUUID() + '.tmp';
  await writeFileSynced(tmp, JSON.stringify({ version: 1, task_id: state.task_id, batch_id: state.batch_id, scope_digest: state.scope_digest, baseline: state.baseline, origin_run_id: state.origin_run_id, enrolled_at: new Date().toISOString() }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  try { await link(tmp, p); await syncDirectory(path.dirname(p)); }
  catch (e) { if (e.code !== 'EEXIST') throw e; }
  finally { await unlink(tmp).catch(() => {}); }
}
// The record exists but its enrollment marker says it was lost. Fail closed:
// re-creating it from the current sources would treat edits made since
// enrollment as the baseline and drop their full-suite obligation. The
// operator decides, so the error names what to check and what to remove.
export class SourceImpactRecordMissingError extends Error {
  constructor(root, taskId, batchId) {
    const marker = path.relative(root, enrollmentFile(root, taskId, batchId)), record = path.relative(root, file(root, taskId, batchId));
    super('source_impact_record_missing: the source-impact record ' + record + ' for ' + taskId + '/' + batchId + ' is missing, but enrollment marker ' + marker + ' shows it was previously enrolled (the record was deleted, or lost in a crash). Refusing to re-baseline from current sources, which would drop the full-suite obligation for edits made since enrollment. Operator action: restore ' + record + ' from backup; or review the sources changed since enrollment (the marker holds the original baseline digests), run the registered verification suites they need, then delete ' + marker + ' so the next run re-baselines from the current sources.');
    this.name = 'SourceImpactRecordMissingError';
    this.code = 'source_impact_record_missing';
    this.reason = 'record_missing_after_enrollment';
    this.marker = marker; this.record = record;
  }
}
async function read(root, taskId, batchId) {
  let bytes;
  try { bytes = await readFile(file(root, taskId, batchId)); } catch (e) { if (e.code === 'ENOENT') return null; throw e; }
  const state = JSON.parse(bytes);
  if (state.version !== 1 || state.task_id !== taskId || state.batch_id !== batchId || !Array.isArray(state.required) || !Array.isArray(state.observations)) throw Error('invalid source-impact record');
  validateSourceScopes(state.scopes);
  if (hash(JSON.stringify(state.scopes)) !== state.scope_digest || state.required.some(k => !Object.hasOwn(state.scopes, k)) || Object.keys(state.scopes).some(k => !/^[a-f0-9]{64}$/.test(state.baseline?.[k]))) throw Error('invalid source-impact record');
  return { state, sha256: hash(bytes) };
}
async function save(root, state) {
  const p = file(root, state.task_id, state.batch_id); await mkdir(path.dirname(p), { recursive: true });
  const tmp = p + '.' + randomUUID() + '.tmp'; await writeFileSynced(tmp, JSON.stringify(state, null, 2) + '\n', { flag: 'wx', mode: 0o600 }); await renameSynced(tmp, p);
}
async function snapshot(root, scopes) {
  return Object.fromEntries(await Promise.all(Object.entries(scopes).map(async ([name, scope]) => [name, await inputDigest(root, scope.inputs)])));
}
export async function beginSourceImpact(root, taskId, batchId, runId, scopes = {}) {
  validateSourceScopes(scopes); id(taskId); id(batchId);
  if (typeof runId !== 'string' || !runId.trim()) throw Error('source impact requires bound run id');
  if (!Object.keys(scopes).length) return null;
  const scopeDigest = hash(JSON.stringify(scopes)); let previous = await read(root, taskId, batchId);
  if (!previous) {
    if (await enrolled(root, taskId, batchId)) throw new SourceImpactRecordMissingError(root, taskId, batchId);
    const state = { version: 1, task_id: taskId, batch_id: batchId, scopes, scope_digest: scopeDigest, baseline: await snapshot(root, scopes), required: [], origin_run_id: runId, observations: [] };
    await save(root, state); await markEnrolled(root, state);
    previous = await read(root, taskId, batchId);
  } else await markEnrolled(root, previous.state); // backfill records enrolled before the marker existed
  if (previous.state.scope_digest !== scopeDigest) throw Error('source-impact scopes changed; explicit operator migration required');
  const now = await snapshot(root, scopes), required = Object.keys(scopes).filter(k => previous.state.required.includes(k) || now[k] !== previous.state.baseline[k]);
  const { loadSupervisedConfig } = await import('./supervised-verification.mjs');
  const verificationPolicies = Object.fromEntries(await Promise.all(Object.entries(scopes).map(async ([name, scope]) => [name, (await loadSupervisedConfig(root, scope.verification_task_id))?.sha256 ?? null])));
  return { ...previous, state: { ...previous.state, required }, taskId, batchId, runId, verificationPolicies };
}
// Record scopes changed by one dispatch attempt as soon as it ends. A retry in
// the same run may revert an edit; the obligation must survive that revert and
// a runner crash before the run finishes. The bound record digest is advanced
// so finishSourceImpact still detects foreign edits to the record.
export async function observeSourceImpact(root, bound, attempt) {
  if (!bound) return [];
  const current = await read(root, bound.taskId, bound.batchId);
  if (!current || current.sha256 !== bound.sha256) throw Error('source-impact record changed during worker turn');
  const after = await snapshot(root, current.state.scopes), changed = Object.keys(after).filter(k => after[k] !== current.state.baseline[k]);
  await save(root, { ...current.state, verification_policies: bound.verificationPolicies, required: [...new Set([...current.state.required, ...changed])], observations: [...current.state.observations, { run_id: bound.runId, attempt, changed, after, at: new Date().toISOString() }] });
  bound.sha256 = (await read(root, bound.taskId, bound.batchId)).sha256;
  return changed;
}
export async function finishSourceImpact(root, bound) {
  if (!bound) return;
  const current = await read(root, bound.taskId, bound.batchId);
  if (!current || current.sha256 !== bound.sha256) throw Error('source-impact record changed during worker turn');
  const after = await snapshot(root, current.state.scopes), changed = Object.keys(after).filter(k => after[k] !== current.state.baseline[k]);
  await save(root, { ...current.state, verification_policies: bound.verificationPolicies, required: [...new Set([...current.state.required, ...changed])], observations: [...current.state.observations, { run_id: bound.runId, changed, after, at: new Date().toISOString() }] });
}
export async function requireSourceVerification(root, taskId, batchId, scopes = {}) {
  validateSourceScopes(scopes); const record = await read(root, taskId, batchId);
  if (!Object.keys(scopes).length) { if (record) throw Error('source-impact enrollment removed; explicit operator migration required'); return []; }
  if (!record || record.state.scope_digest !== hash(JSON.stringify(scopes))) throw Error('runner source-impact record missing or changed');
  const now = await snapshot(root, scopes), required = Object.keys(scopes).filter(k => record.state.required.includes(k) || now[k] !== record.state.baseline[k]);
  const { loadSupervisedConfig, supervisedStatus } = await import('./supervised-verification.mjs'); const receipts = [];
  for (const name of required) {
    const scope = scopes[name], registered = await loadSupervisedConfig(root, scope.verification_task_id);
    // Only pinned suites that the plan actually requires may contribute
    // coverage. supervisedStatus rechecks every pin, input and artifact.
    const inputs = [];
    if (registered?.config.required_suites) {
      for (const ref of registered.config.required_suites) {
        const leaf = await loadSupervisedConfig(root, ref.id);
        if (!leaf || leaf.sha256 !== ref.policy_sha256 || !leaf.config.shareable ||
            !Array.isArray(leaf.config.inputs))
          throw Error('source-impact verification required: policy_changed');
        inputs.push(...leaf.config.inputs);
      }
    } else if (registered) inputs.push(...registered.config.inputs);
    if (scope.inputs.some(p => !inputs.some(q => p === q || p.startsWith(q.replace(/\/$/, '') + '/'))))
      throw Error('source-impact suite does not cover ' + name);
    const result = await supervisedStatus(root, scope.verification_task_id, { expectedPolicySha256: record.state.verification_policies?.[name] ?? null });
    if (!result.enabled || !result.ok) throw Error('source-impact verification required: ' + name + '; ' + JSON.stringify(result));
    for (const entry of result.suites ?? [result]) {
      if (!entry.ok || !entry.receipt) throw Error('missing source-impact receipt: ' + name);
      receipts.push({ scope: name, verification_task_id: scope.verification_task_id,
        ...(result.suites ? { suite_id: entry.id, policy_sha256: entry.policy_sha256 } : {}),
        receipt: entry.receipt });
    }
  }
  return receipts;
}
