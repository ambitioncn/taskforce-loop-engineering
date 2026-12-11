#!/usr/bin/env node
import { readFile } from 'node:fs/promises';
import { checkCheckpointClocks } from '../lib/checkpoint-clocks.mjs';
const [dir = process.env.LOOP_CHECKPOINTS_DIR, runId = process.env.LOOP_RUN_ID] = process.argv.slice(2);
if (!dir || !runId) {
  console.error('Usage: node scripts/checkpoint-preflight.mjs <checkpoints-dir> <current-run-id>');
  process.exitCode = 2;
} else {
  try {
    const planFile = process.env.LOOP_DEV_PLAN_FILE;
    const checkpointSchema = planFile ? JSON.parse(await readFile(planFile, 'utf8')).checkpoint_schema : null;
    const result = await checkCheckpointClocks(dir, runId, { checkpointSchema });
    console.log(JSON.stringify(result, null, 2));
    // 1: fix your own new records; 3: an earlier record needs human repair.
    process.exitCode = result.needsHuman.length ? 3 : result.ok ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
