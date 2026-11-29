#!/usr/bin/env node
import { checkCheckpointClocks } from '../lib/checkpoint-clocks.mjs';
const [dir = process.env.LOOP_CHECKPOINTS_DIR, runId = process.env.LOOP_RUN_ID] = process.argv.slice(2);
if (!dir || !runId) {
  console.error('Usage: node scripts/checkpoint-preflight.mjs <checkpoints-dir> <current-run-id>');
  process.exitCode = 2;
} else {
  try {
    const result = await checkCheckpointClocks(dir, runId);
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = result.ok ? 0 : 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
