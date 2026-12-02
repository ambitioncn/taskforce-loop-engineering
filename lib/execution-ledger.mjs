import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { withFileMutex } from './file-mutex.mjs';
import { renameSynced, writeFileSynced } from './durable-file.mjs';
import { redact as redactShared } from './redaction.mjs';

export const EXECUTION_LEDGER_VERSION = 2;
const KINDS = new Set(['llm', 'tool', 'effect']);
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled']);
const canonicalValue = (value) => Array.isArray(value) ? value.map(canonicalValue) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalValue(value[key])])) : value;
const hash = (value) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(canonicalValue(value))).digest('hex');
// An absent input, output or checkpoint state (undefined) has no JSON form, so
// it gets a fingerprint of its own, distinct from null, and replays as
// undefined. Fingerprints of defined values are unchanged.
const UNDEFINED_FINGERPRINT = createHash('sha256').update('\u0000loop.execution_ledger:undefined').digest('hex');
export const stepInputFingerprint = (input) => input === undefined ? UNDEFINED_FINGERPRINT : hash(input);
function text(value, name) { if (typeof value !== 'string' || !value.trim()) throw new Error(`${name} must be a non-empty string.`); return value; }
function safeId(value, name = 'stepId') { text(value, name); if (!/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,299}$/.test(value)) throw new Error(`${name} contains unsafe characters or is too long.`); return value; }
function redact(value) { return redactShared(value, { sortKeys: true }); }
function locations(root, stepId) { const directory = path.join(path.resolve(root), 'runtime', 'loops', 'execution-ledger'); const key = hash(safeId(stepId)); return { file: path.join(directory, 'steps', `${key}.json`), lock: path.join(directory, 'locks', key), payloads: path.join(directory, 'payloads', key) }; }
async function atomicWrite(file, value) { await mkdir(path.dirname(file), { recursive: true }); const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`; await writeFileSynced(temporary, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx', mode: 0o600 }); await renameSynced(temporary, file); }
// The step record is a display and audit copy: it is redacted (credential
// keys and secret-shaped values) because the dashboard and doctor publish it.
// A step output or checkpoint state is also handed back for reuse, and that
// must round-trip exactly: a presigned URL, page token or resume token masked
// as [REDACTED] is useless to the caller and no longer matches its
// fingerprint. So the exact value is kept beside the record, content-addressed
// by its fingerprint, in an owner-only payload file (0600 in a 0700
// directory) that is never projected anywhere, and replay reads it from there.
const PAYLOAD_FINGERPRINT = /^[0-9a-f]{64}$/;
async function writePayload(loc, fingerprint, value) {
  await mkdir(path.dirname(loc.payloads), { recursive: true, mode: 0o700 }); await mkdir(loc.payloads, { recursive: true, mode: 0o700 });
  const body = value === undefined ? { schema: 'loop.execution_payload', fingerprint, undefined: true } : { schema: 'loop.execution_payload', fingerprint, value };
  await atomicWrite(path.join(loc.payloads, `${fingerprint}.json`), body);
}
// Payloads are kept only while replay can hand them back: the latest
// checkpoint of an unfinished step and the output of a reusable succeeded
// step. A superseded checkpoint, every checkpoint of a finished step and the
// output of a non-reusable step are not kept. Deletion runs only after the
// record that no longer references the payload is durably written, so a
// crash leaves at worst an unreferenced payload, never a record pointing at
// a deleted one.
async function deletePayloads(loc, fingerprints) {
  for (const fingerprint of new Set(fingerprints)) if (PAYLOAD_FINGERPRINT.test(fingerprint ?? '')) await rm(path.join(loc.payloads, `${fingerprint}.json`), { force: true });
}
function retained(record) {
  const keep = new Set();
  if (record.status === 'succeeded' && record.policy?.reusable) keep.add(record.outcome?.output_fingerprint);
  else if (record.status !== 'succeeded') keep.add(record.checkpoints?.at(-1)?.fingerprint);
  return keep;
}
function unreferenced(record, fingerprints) {
  const keep = retained(record);
  return fingerprints.filter((fingerprint) => !keep.has(fingerprint));
}
// A crash between writing a payload and writing the record (or between the
// record and deletePayloads, or inside atomicWrite) leaves files no record
// retains. claimStep and completeStep sweep that step's payload directory
// inside the step mutex, so no writer for this step runs concurrently; only
// the payload the current record retains for replay is kept.
async function sweepPayloads(loc, record) {
  const keep = retained(record);
  const names = await readdir(loc.payloads).catch((error) => error.code === 'ENOENT' ? [] : Promise.reject(error));
  for (const name of names) {
    const match = /^([0-9a-f]{64})\.json(?:\..+\.tmp)?$/.exec(name);
    if (!match || (name === `${match[1]}.json` && keep.has(match[1]))) continue;
    await rm(path.join(loc.payloads, name), { force: true });
  }
}
// Returns { found: true, value } only for a payload whose content still hashes
// to the fingerprint the record holds.
async function readPayload(root, stepId, fingerprint) {
  if (typeof fingerprint !== 'string' || !PAYLOAD_FINGERPRINT.test(fingerprint)) return { found: false };
  const file = path.join(locations(root, stepId).payloads, `${fingerprint}.json`);
  const stored = await readFile(file, 'utf8').then(JSON.parse).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error));
  if (stored?.undefined === true && fingerprint === UNDEFINED_FINGERPRINT) return { found: true, value: undefined };
  if (!stored || !Object.hasOwn(stored, 'value') || stepInputFingerprint(stored.value) !== fingerprint) return { found: false };
  return { found: true, value: stored.value };
}
// The exact value for reuse: the payload file, or for a record written before
// payload files existed, the stored copy when redaction did not change it.
async function exactValue(root, stepId, fingerprint, stored) {
  const payload = await readPayload(root, stepId, fingerprint);
  if (payload.found) return payload;
  if (stored !== undefined && stepInputFingerprint(stored) === fingerprint) return { found: true, value: stored };
  return { found: false };
}
async function mutate(root, stepId, operation) { const loc = locations(root, stepId); await mkdir(path.dirname(loc.file), { recursive: true }); return withFileMutex(loc.lock, { label: 'execution ledger mutex' }, async () => { const record = await readFile(loc.file, 'utf8').then(JSON.parse).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error)); const result = await operation(record); if (result.write) { for (const [fingerprint, value] of result.payloads ?? []) await writePayload(loc, fingerprint, value); await atomicWrite(loc.file, result.record); await deletePayloads(loc, unreferenced(result.record, result.release ?? [])); } const current = result.write ? result.record : record; if (result.sweep && current) await sweepPayloads(loc, current); return result.output ?? result.record; }); }
function event(record, type, data = {}) { const entry = { sequence: record.events.length + 1, type, at: new Date().toISOString(), ...redact(data), previous: record.events.at(-1)?.checksum ?? null }; entry.checksum = hash(entry); return entry; }
function assertFence(record, token) { if (record.status !== 'running' || record.lease?.fencing_token !== Number(token)) throw new Error('Stale or invalid fencing token.'); }

export async function registerStep(root, input) {
  const stepId = safeId(input.stepId); const kind = text(input.kind, 'kind'); if (!KINDS.has(kind)) throw new Error(`Unsupported step kind: ${kind}`); const fingerprint = stepInputFingerprint(input.input);
  return mutate(root, stepId, async (record) => {
    if (record) { if (record.kind !== kind || record.input_fingerprint !== fingerprint) throw new Error('Replay divergence: step identity is bound to a different kind or input fingerprint.'); return { write: false, output: { created: false, reusable: record.status === 'succeeded' && record.policy.reusable, record } }; }
    const now = new Date().toISOString(); const created = { schema: 'loop.execution_step', version: 2, step_id: stepId, kind, status: 'pending', input_fingerprint: fingerprint, input: redact(input.input), lineage: { run_id: input.runId ?? null, task_id: input.taskId ?? null, parent_step_id: input.parentStepId ?? null, replaces_step_id: input.replacesStepId ?? null }, policy: { reusable: input.reusable !== false, effect_key: kind === 'effect' ? safeId(input.effectKey ?? stepId, 'effectKey') : null, authorization_scope: input.authorizationScope ?? null }, attempt: 0, fencing_counter: 0, lease: null, checkpoints: [], outcome: null, evidence: [], reconciliation: null, created_at: now, updated_at: now, events: [] }; created.events.push(event(created, 'registered', { input_fingerprint: fingerprint })); return { write: true, record: created, output: { created: true, reusable: false, record: created } };
  });
}
export async function inspectStep(root, stepId) { const loc = locations(root, stepId); return readFile(loc.file, 'utf8').then(JSON.parse).catch((error) => error.code === 'ENOENT' ? null : Promise.reject(error)); }
export async function claimStep(root, input) {
  const leaseMs = Number(input.leaseMs ?? 60_000); if (!Number.isInteger(leaseMs) || leaseMs <= 0) throw new Error('leaseMs must be a positive integer.');
  return mutate(root, input.stepId, async (record) => { if (!record) throw new Error('Step must be registered before claim.'); if (record.status === 'succeeded') return { write: false, sweep: true, output: { claimed: false, reason: record.policy.reusable ? 'reusable_outcome' : 'terminal', record } }; if (TERMINAL.has(record.status)) return { write: false, sweep: true, output: { claimed: false, reason: 'terminal', record } }; if (record.status === 'unknown') return { write: false, sweep: true, output: { claimed: false, reason: 'reconcile_required', record } }; const nowMs = Date.now(); if (record.status === 'running' && Date.parse(record.lease.expires_at) > nowMs) return { write: false, sweep: true, output: { claimed: false, reason: 'lease_active', record } }; if (record.status === 'running') { const at = new Date().toISOString(); const next = { ...record, status: 'unknown', lease: null, reconciliation: { required: true, reason: 'lease_expired_after_claim', at }, updated_at: at }; next.events = [...record.events, event(record, 'outcome_unknown', { reason: 'lease_expired_after_claim' })]; return { write: true, sweep: true, record: next, output: { claimed: false, reason: 'reconcile_required', record: next } }; } const token = record.fencing_counter + 1; const at = new Date().toISOString(); const next = { ...record, status: 'running', attempt: record.attempt + 1, fencing_counter: token, lease: { owner: text(input.owner, 'owner'), fencing_token: token, claimed_at: at, expires_at: new Date(nowMs + leaseMs).toISOString() }, updated_at: at }; next.events = [...record.events, event(record, 'claimed', { attempt: next.attempt, fencing_token: token, owner: input.owner })]; return { write: true, sweep: true, record: next, output: { claimed: true, fencingToken: token, attempt: next.attempt, record: next } }; });
}
export async function checkpointStep(root, input) { return mutate(root, input.stepId, async (record) => { assertFence(record, input.fencingToken); const checkpoint = { sequence: record.checkpoints.length + 1, at: new Date().toISOString(), fingerprint: stepInputFingerprint(input.state), state: redact(input.state), evidence: redact(input.evidence ?? null) }; const next = { ...record, checkpoints: [...record.checkpoints, checkpoint], updated_at: checkpoint.at }; next.events = [...record.events, event(record, 'checkpointed', { sequence: checkpoint.sequence, fingerprint: checkpoint.fingerprint })]; return { write: true, record: next, payloads: [[checkpoint.fingerprint, input.state]], release: record.checkpoints.map((item) => item.fingerprint), output: checkpoint }; }); }
export async function completeStep(root, input) { return mutate(root, input.stepId, async (record) => { if (record?.status === 'succeeded') return { write: false, sweep: true, output: { completed: false, duplicate: true, record } }; assertFence(record, input.fencingToken); const at = new Date().toISOString(); const outcome = { status: 'succeeded', output_fingerprint: stepInputFingerprint(input.output), output: redact(input.output), at }; const next = { ...record, status: 'succeeded', lease: null, outcome, evidence: [...record.evidence, redact(input.evidence ?? {})], reconciliation: null, updated_at: at }; next.events = [...record.events, event(record, 'succeeded', { output_fingerprint: outcome.output_fingerprint })]; return { write: true, sweep: true, record: next, payloads: next.policy.reusable ? [[outcome.output_fingerprint, input.output]] : [], release: next.checkpoints.map((item) => item.fingerprint), output: { completed: true, duplicate: false, record: next } }; }); }
export async function markStepUnknown(root, input) { return mutate(root, input.stepId, async (record) => { assertFence(record, input.fencingToken); const at = new Date().toISOString(); const next = { ...record, status: 'unknown', lease: null, reconciliation: { required: true, reason: input.reason ?? 'submit_outcome_unknown', at }, evidence: [...record.evidence, redact(input.evidence ?? {})], updated_at: at }; next.events = [...record.events, event(record, 'outcome_unknown', { reason: next.reconciliation.reason })]; return { write: true, record: next }; }); }
export async function reconcileStep(root, input) { return mutate(root, input.stepId, async (record) => { if (!record || record.status !== 'unknown') throw new Error('Only an unknown step can be reconciled.'); if (!['accepted', 'not_accepted'].includes(input.outcome)) throw new Error('Reconciliation outcome must be accepted or not_accepted.'); if (!input.evidence) throw new Error('Reconciliation requires evidence.'); const at = new Date().toISOString(); const evidence = redact(input.evidence); if (input.outcome === 'accepted') { const outcome = { status: 'succeeded', output_fingerprint: stepInputFingerprint(input.output), output: redact(input.output), reconciled: true, at }; const next = { ...record, status: 'succeeded', outcome, evidence: [...record.evidence, evidence], reconciliation: { required: false, outcome: 'accepted', at }, updated_at: at }; next.events = [...record.events, event(record, 'reconciled_accepted', { output_fingerprint: outcome.output_fingerprint })]; return { write: true, record: next, payloads: next.policy.reusable ? [[outcome.output_fingerprint, input.output]] : [], release: next.checkpoints.map((item) => item.fingerprint) }; } const next = { ...record, status: 'pending', lease: null, evidence: [...record.evidence, evidence], reconciliation: { required: false, outcome: 'not_accepted', at }, updated_at: at }; next.events = [...record.events, event(record, 'reconciled_not_accepted')]; return { write: true, record: next }; }); }
// A reusable step hands back its exact output. When it cannot (a record from
// before payload files whose stored output was redacted, or a lost payload
// file) replay fails closed as a divergence rather than returning a masked
// value or re-running a step that already succeeded.
export async function replayDecision(root, input) {
  const record = await inspectStep(root, input.stepId); if (!record) return { action: 'register_and_execute', record: null };
  if (record.kind !== input.kind || record.input_fingerprint !== stepInputFingerprint(input.input)) return { action: 'divergence', reason: 'input_fingerprint_mismatch', record };
  if (record.status === 'succeeded' && record.policy.reusable) {
    const output = await exactValue(root, record.step_id, record.outcome?.output_fingerprint, record.outcome?.output);
    if (!output.found) return { action: 'divergence', reason: 'reusable_output_unrecoverable', record };
    return { action: 'reuse', output: output.value, evidence: record.evidence, record };
  }
  if (record.status === 'unknown' || record.status === 'running') return { action: 'reconcile', record };
  if (record.status === 'pending') {
    const last = record.checkpoints.at(-1) ?? null; if (!last) return { action: 'execute', checkpoint: null, record };
    const state = await exactValue(root, record.step_id, last.fingerprint, last.state);
    return { action: 'execute', checkpoint: state.found ? { ...last, state: state.value } : { ...last, state_exact: false }, record };
  }
  return { action: 'terminal', record };
}
export async function listSteps(root) { const dir = path.join(path.resolve(root), 'runtime', 'loops', 'execution-ledger', 'steps'); const result = []; for (const name of (await readdir(dir).catch(() => [])).filter((name) => name.endsWith('.json')).sort()) result.push(JSON.parse(await readFile(path.join(dir, name), 'utf8'))); return result.sort((a, b) => a.step_id.localeCompare(b.step_id)); }
export async function migrateLegacyJournalStep(root, legacy) { return registerStep(root, { stepId: legacy.step_id ?? legacy.stepId ?? `legacy:${legacy.transactionId ?? hash(legacy).slice(0, 24)}`, kind: KINDS.has(legacy.kind) ? legacy.kind : 'tool', input: legacy.input ?? legacy.payload ?? legacy, taskId: legacy.task_id, runId: legacy.run_id, reusable: legacy.reusable !== false }); }
export async function migrateActionReservation(root, reservation) { const registered = await registerStep(root, { stepId: `effect:${reservation.idempotency_key}`, kind: 'effect', effectKey: reservation.idempotency_key, input: reservation.request, authorizationScope: reservation.authorization?.scope, reusable: true }); return { ...registered, legacy_state: reservation.state, migration: 'action_reservation_to_effect_protocol_v2' }; }
