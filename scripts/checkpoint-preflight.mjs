#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { checkCheckpointClocks } from '../lib/checkpoint-clocks.mjs';
import { validVerification } from '../lib/core/evidence.mjs';
const [dir = process.env.LOOP_CHECKPOINTS_DIR, runId = process.env.LOOP_RUN_ID] = process.argv.slice(2);
if (!dir || !runId) {
  console.error('Usage: node scripts/checkpoint-preflight.mjs <checkpoints-dir> <current-run-id>');
  process.exitCode = 2;
} else {
  try {
    // The plan is optional (a worker can edit it): unreadable, the ID check
    // is skipped and the clock and coverage checks still run.
    const planFile = process.env.LOOP_DEV_PLAN_FILE;
    const plan = planFile ? await readFile(planFile, 'utf8').then(JSON.parse).catch(() => null) : null;
    const checkpointSchema = plan && typeof plan === 'object' && plan.checkpoint_schema && typeof plan.checkpoint_schema === 'object' ? plan.checkpoint_schema : null;
    const plannedIds = Array.isArray(plan?.checkpoints) ? plan.checkpoints.map((entry) => entry?.id) : [];
    // Optional too: without the runner's snapshot, deletions are not proven.
    const before = process.env.LOOP_WORK_SNAPSHOT_FILE ? await readFile(process.env.LOOP_WORK_SNAPSHOT_FILE, 'utf8').then(JSON.parse).catch(() => null) : null;
    // Set by the runner when acceptance checks claims against the snapshot.
    const progress = process.env.LOOP_WORK_PROGRESS_JSON ? JSON.parse(process.env.LOOP_WORK_PROGRESS_JSON) : undefined;
    const result = await checkCheckpointClocks(dir, runId, { checkpointSchema, plannedIds, before, progress, validVerification });
    console.log(JSON.stringify(result, null, 2));
    // 1: fix your own new records; 3: an earlier record needs human repair.
    process.exitCode = result.needsHuman.length ? 3 : result.ok ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
