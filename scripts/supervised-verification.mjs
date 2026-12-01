#!/usr/bin/env node
import {
  executeSupervisedVerification,
  startSupervisedVerification,
  supervisedStatus,
} from "../lib/supervised-verification.mjs";
const [command, id] = process.argv.slice(2);
if (command === "execute") {
  const r = await executeSupervisedVerification(id);
  console.log(
    JSON.stringify({ status: r.status, exit_code: r.exit_code, receipt: id }),
  );
  process.exitCode = r.status === "passed" ? 0 : 1;
} else if (["start", "status"].includes(command)) {
  const r =
    command === "start"
      ? await startSupervisedVerification(process.cwd(), id)
      : await supervisedStatus(process.cwd(), id);
  console.log(JSON.stringify(r, null, 2));
  process.exitCode = r.ok ? 0 : r.status === "running" ? 2 : 1;
} else
  throw Error(
    "Usage: node scripts/supervised-verification.mjs start|status TASK",
  );
