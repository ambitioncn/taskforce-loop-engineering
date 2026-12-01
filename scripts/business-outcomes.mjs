#!/usr/bin/env node
import { verifyOutcomes, outcomeStatus } from "../lib/business-outcomes.mjs";
const [command, taskId, batchId] = process.argv.slice(2);
if (!["verify", "status"].includes(command) || !taskId || !batchId)
  throw Error(
    "Usage: node scripts/business-outcomes.mjs verify|status TASK BATCH",
  );
const result =
  command === "verify"
    ? await verifyOutcomes(process.cwd(), taskId, batchId)
    : await outcomeStatus(process.cwd(), taskId, batchId);
console.log(JSON.stringify(result, null, 2));
process.exitCode = result.ok ? 0 : 1;
