#!/usr/bin/env node
// Checked writer: the model supplies prose, never transport identities or enums.
import { readBoundedJson, handoffErrors, handoffCheckpoint, DEFAULT_CONTEXT_POLICY } from '../lib/context-budget.mjs';
import { writeFile, rename, unlink, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export async function prepareHandoff({ draft, env = process.env, root = process.cwd(), externalPending = false }) {
  const missing = ['LOOP_TASK_ID', 'LOOP_RUN_ID', 'LOOP_SESSION_GENERATION', 'LOOP_ATTEMPT', 'LOOP_CHECKPOINTS_DIR', 'LOOP_CONTEXT_HANDOFF_FILE']
    .filter(key => typeof env[key] !== 'string' || !env[key].trim());
  if (missing.length) throw new Error('Missing runner environment: ' + missing.join(', '));
  const generation = Number(env.LOOP_SESSION_GENERATION), attempt = Number(env.LOOP_ATTEMPT);
  if (!Number.isSafeInteger(generation) || generation < 0 || !Number.isSafeInteger(attempt) || attempt < 1) throw new Error('Invalid runner generation/attempt');
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) throw new Error('Draft must be a bounded JSON object');
  const fixed = { version: 1, taskId: env.LOOP_TASK_ID, runId: env.LOOP_RUN_ID, generation, attempt, reason: 'context_budget' };
  for (const [key, expected] of Object.entries(fixed)) {
    if (Object.hasOwn(draft, key) && draft[key] !== expected) throw new Error('Conflicting reserved field ' + key + '; omit it from the draft');
  }
  const value = { ...draft, ...fixed };
  const errors = handoffErrors(value, fixed);
  if (errors.length) throw new Error(errors.join('; '));
  if (value.pendingActions.length && !externalPending) throw new Error('pendingActions requires --external-pending for uncertain EXTERNAL actions. Put running local tests in remaining/evidence/nextAction; never discard a genuine external receipt.');
  // Resolved like the runner: from the workspace root (LOOP_ROOT), not this cwd.
  const workspaceRoot = typeof env.LOOP_ROOT === 'string' && env.LOOP_ROOT.trim() ? env.LOOP_ROOT : null;
  if (!path.isAbsolute(value.checkpoint) && !workspaceRoot) throw new Error('checkpoint must be an absolute path (no workspace root is known to resolve it from)');
  const proof = await handoffCheckpoint(value, { root: workspaceRoot ?? root, checkpointsDir: env.LOOP_CHECKPOINTS_DIR, taskId: fixed.taskId, runId: fixed.runId });
  if (!proof.valid) throw new Error('Checkpoint missing/outside directory or task/run binding mismatch');
  // A handoff that stops for a person (blockers, uncertain external actions,
  // a blocked checkpoint) needs no new verification, as in the runner.
  const blocked = proof.blocked || !!value.blockers.length || !!value.pendingActions.length;
  if (!blocked && !proof.progressFingerprint) throw new Error('Checkpoint must contain nonempty verification; no-progress handoffs cannot continue');
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  if (bytes.length > DEFAULT_CONTEXT_POLICY.maxHandoffBytes) throw new Error('Handoff exceeds 16 KiB');
  return { value, bytes, blocked };
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  let draftFile, write = false, check = false, externalPending = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--draft' && argv[i + 1]) draftFile = argv[++i];
    else if (arg === '--write') write = true;
    else if (arg === '--check') check = true;
    else if (arg === '--external-pending') externalPending = true;
    else throw new Error('Unknown/incomplete option: ' + arg);
  }
  if (write === check || (write && !draftFile) || (check && draftFile)) throw new Error('Use --draft <file> --write [--external-pending], or --check');
  const input = draftFile || env.LOOP_CONTEXT_HANDOFF_FILE;
  const draft = await readBoundedJson(input);
  if (check) {
    const errors = handoffErrors(draft, { taskId: env.LOOP_TASK_ID, runId: env.LOOP_RUN_ID,
      generation: Number(env.LOOP_SESSION_GENERATION), attempt: Number(env.LOOP_ATTEMPT) });
    if (errors.length) throw new Error(errors.join('; '));
  }
  const prepared = await prepareHandoff({ draft, env, externalPending: check || externalPending });
  if (write) {
    // Stage beside the destination; rename publishes complete JSON atomically.
    const temp = env.LOOP_CONTEXT_HANDOFF_FILE + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temp, prepared.bytes, { mode: 0o600, flag: 'wx' });
      await rename(temp, env.LOOP_CONTEXT_HANDOFF_FILE);
    } finally { await unlink(temp).catch(() => {}); }
  }
  console.log(JSON.stringify({ valid: true, written: write, status: prepared.blocked ? 'needs_human_input' : 'handoff_ready', file: env.LOOP_CONTEXT_HANDOFF_FILE }));
}
if (process.argv[1] && await realpath(process.argv[1]).catch(() => '') === fileURLToPath(import.meta.url)) {
  try { await main(); }
  catch (error) { console.error(JSON.stringify({ valid: false, error: error.message })); process.exitCode = 1; }
}
