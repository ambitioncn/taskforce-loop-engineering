#!/usr/bin/env node
import { validateSourceScopes, requireSourceVerification } from './source-impact.mjs';
// Runner-owned finite validation receipts. Opt-in; does not replace the full terminal contract.
import {
  readFile,
  readdir,
  mkdir,
  realpath,
  stat,
  open,
  unlink,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { renameSynced, writeFileSynced } from "./durable-file.mjs";
import { withFileMutex } from "./file-mutex.mjs";
import { killProcessTree, processTreeAlive, spawnGroup } from "./process-tree.mjs";
const digest = (b) => createHash("sha256").update(b).digest("hex");
const json = (f) => readFile(f, "utf8").then(JSON.parse);
async function atomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + "." + randomUUID() + ".tmp";
  await writeFileSynced(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await renameSynced(tmp, file);
}
function safeId(s) {
  if (
    typeof s !== "string" ||
    ["__proto__", "constructor", "prototype"].includes(s) ||
    !/^(?!\.{1,2}$)[\w.-]+$/.test(s)
  )
    throw Error("invalid outcome identity");
  return s;
}
async function inside(root, relative) {
  if (
    typeof relative !== "string" ||
    path.isAbsolute(relative) ||
    relative.split("/").includes("..")
  )
    throw Error("unsafe outcome path");
  const p = await realpath(path.join(root, relative));
  if (
    p !== (await realpath(root)) &&
    !p.startsWith((await realpath(root)) + path.sep)
  )
    throw Error("outcome input escapes workspace");
  return p;
}
export async function inputDigest(root, inputs) {
  const rows = [];
  async function visit(relative) {
    const p = await inside(root, relative),
      s = await stat(p);
    if (s.isDirectory()) {
      for (const n of (await readdir(p)).sort())
        await visit(path.posix.join(relative, n));
    } else if (s.isFile())
      rows.push([relative, digest(await readFile(p)), s.mode & 0o777]);
    else throw Error("unsupported outcome input");
  }
  for (const f of [...inputs].sort()) await visit(f);
  return digest(JSON.stringify(rows));
}
export async function loadOutcomeConfig(root, taskId) {
  safeId(taskId);
  const file = path.join(root, "configs/loops/outcomes", taskId + ".json");
  let bytes;
  try {
    bytes = await readFile(file);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  const config = JSON.parse(bytes);
  if (
    config.task_id !== taskId ||
    !["enforce", "shadow"].includes(config.mode ?? "shadow") ||
    !Number.isSafeInteger(config.baseline_sequence ?? 0) ||
    (config.baseline_sequence ?? 0) < 0 ||
    !Number.isSafeInteger(config.max_consecutive_support ?? 2) ||
    (config.max_consecutive_support ?? 2) < 1 ||
    !Array.isArray(config.inputs) ||
    !Array.isArray(config.batches) ||
    !config.batches.length ||
    !config.source_refs?.terminal ||
    !config.source_refs?.backlog
  )
    throw Error("invalid full-scope outcome config");
  validateSourceScopes(config.verification_scopes);
  const milestones = new Set();
  for (const batch of config.batches) {
    if (batch.milestone_id !== undefined) {
      safeId(batch.milestone_id);
      if (milestones.has(batch.milestone_id)) throw Error("distinct business batches must not share milestone_id; use source_batch for the original macro");
      milestones.add(batch.milestone_id);
    }
  }
  const ids = new Set(),
    criteria = new Set();
  for (const b of config.batches) {
    safeId(b.id);
    if (
      ids.has(b.id) ||
      !["business", "support"].includes(b.kind ?? "business") ||
      !Array.isArray(b.criteria) ||
      !b.criteria.length ||
      !Array.isArray(b.steps) ||
      !b.steps?.some((s) => !s.prepare && s.script && s.script_sha256)
    )
      throw Error("invalid outcome batch registration");
    ids.add(b.id);
    for (const id of b.criteria) {
      safeId(id);
      if (criteria.has(id))
        throw Error("business criterion identity must be unique");
      criteria.add(id);
    }
    const steps = new Set();
    for (const step of b.steps) {
      safeId(step.id);
      if (
        typeof step.cwd !== "string" ||
        !step.cwd ||
        !Array.isArray(step.argv) ||
        !step.argv.length ||
        !step.argv.every((x) => typeof x === "string" && x.length > 0) ||
        !Number.isSafeInteger(step.timeout_ms ?? 120000) ||
        (step.timeout_ms ?? 120000) < 1 ||
        (step.timeout_ms ?? 120000) > 86400000
      )
        throw Error("invalid outcome command, cwd or timeout");
      if (step.script && !/^[a-f0-9]{64}$/.test(step.script_sha256 ?? ""))
        throw Error("validator digest required");
      if (
        step.script &&
        !step.argv
          .slice(1)
          .some(
            (a) =>
              path.resolve(root, step.cwd, a) ===
              path.resolve(root, step.script),
          )
      )
        throw Error("registered validator must be present in executed argv");
      if (steps.has(step.id)) throw Error("duplicate verification step");
      steps.add(step.id);
    }
  }
  return { file, config, sha256: digest(bytes) };
}
function batchOf(c, id) {
  const b = c.batches.find((x) => x.id === id);
  if (
    !b ||
    !Array.isArray(b.criteria) ||
    !b.criteria.length ||
    !b.steps?.length
  )
    throw Error("unregistered outcome batch: " + id);
  return b;
}
// Bind receipts to the batch registration only. Shared inputs are already
// covered by input_digest on fresh checks; folding the input list or
// source_refs in here would revoke every earlier accepted batch whenever an
// operator replans (adds an input or source reference), and the selector
// would then redeliver batches that were already accepted.
const receiptConfigDigest = (config, batch) =>
  digest(
    JSON.stringify({
      task_id: config.task_id,
      batch,
    }),
  );
// Receipts written before this change also hashed the shared inputs and
// source_refs. Keep accepting them while that registration is unchanged, so
// upgrading does not revoke every accepted batch. The legacy form still
// covers the full batch registration, so it is not weaker.
const legacyReceiptConfigDigest = (config, batch) =>
  digest(
    JSON.stringify({
      task_id: config.task_id,
      source_refs: config.source_refs,
      inputs: config.inputs,
      batch,
    }),
  );
const stateFile = (root, id) =>
  path.join(root, "runtime/loops/business-outcomes", safeId(id), "ledger.json");
async function sourceView(root, refs) {
  const terminal = await json(await inside(root, refs.terminal)),
    backlog = await json(await inside(root, refs.backlog)),
    increment = refs.increment
      ? await json(await inside(root, refs.increment))
      : {};
  if (
    typeof terminal.terminalState?.accepted !== "boolean" ||
    !Array.isArray(backlog.items ?? backlog.tasks) ||
    (refs.increment && !Array.isArray(increment.acceptance))
  )
    throw Error(
      "unsupported full-scope source schema; explicit adapter required",
    );
  for (const value of [
    terminal.unmet,
    terminal.blockers,
    terminal.unresolved_inputs,
    increment.blockers,
  ])
    if (value !== undefined && !Array.isArray(value))
      throw Error("full-scope conditions must be arrays");
  return {
    terminal: {
      file: refs.terminal,
      status: terminal.status ?? null,
      accepted: terminal.terminalState?.accepted === true,
      development_acceptance: terminal.development_acceptance ?? null,
      production_acceptance: terminal.production_acceptance ?? null,
      unmet: terminal.unmet ?? [],
      blockers: terminal.blockers ?? [],
      unresolved_inputs: terminal.unresolved_inputs ?? [],
    },
    backlog: {
      file: refs.backlog,
      items: backlog.items ?? backlog.tasks ?? [],
    },
    increment: {
      file: refs.increment,
      blockers: increment.blockers ?? [],
      acceptance: (increment.acceptance ?? []).map((x) => ({
        id: x.id,
        status: x.status,
      })),
    },
  };
}
export async function projectLedger(root, config, existing = {}) {
  const sources = await sourceView(root, config.source_refs);
  const criteria = existing.criteria ?? {};
  const baselineUnmet = [
    ...sources.terminal.unmet.map((x) =>
      typeof x === "string" ? x : (x.id ?? JSON.stringify(x)),
    ),
    ...sources.backlog.items
      .filter(
        (x) =>
          x.required !== false &&
          !["done", "accepted", "complete", "completed", "passed"].includes(
            x.status,
          ),
      )
      .map((x) => x.id),
    ...sources.increment.acceptance
      .filter((x) => x.status !== "passed")
      .map((x) => x.id),
  ];
  const tracked = config.batches.flatMap((b) =>
    b.criteria.map((id) => ({
      id,
      batch_id: b.id,
      status: criteria[id]?.status ?? "unverified",
      receipt: criteria[id]?.receipt ?? null,
    })),
  );
  const unmet = [
    ...new Set([
      ...baselineUnmet,
      ...tracked.filter((x) => x.status !== "verified_local").map((x) => x.id),
    ]),
  ];
  return {
    version: 1,
    task_id: config.task_id,
    status:
      sources.terminal.accepted &&
      unmet.length === 0 &&
      sources.terminal.blockers.length === 0 &&
      sources.increment.blockers.length === 0 &&
      sources.terminal.unresolved_inputs.length === 0
        ? "accepted"
        : "in_progress",
    updatedAt: new Date().toISOString(),
    scope:
      "full_original_terminal_and_backlog_plus_increment; local receipts never approve external acceptance",
    sources,
    unmet,
    blockers: [
      ...new Map(
        [
          ...(existing.blockers ?? []),
          ...sources.terminal.blockers,
          ...sources.increment.blockers,
        ].map((x) => [JSON.stringify(x), x]),
      ).values(),
    ],
    criteria,
    tracked,
  };
}
async function readState(root, id) {
  try {
    return await json(stateFile(root, id));
  } catch (e) {
    if (e.code === "ENOENT") return {};
    throw e;
  }
}
export async function receiptValid(
  root,
  config,
  batch,
  receipt,
  { fresh = true } = {},
) {
  try {
    if (
      !receipt ||
      receipt.task_id !== config.task_id ||
      receipt.batch_id !== batch.id ||
      receipt.status !== "verified_local" ||
      ![
        receiptConfigDigest(config, batch),
        legacyReceiptConfigDigest(config, batch),
      ].includes(receipt.config_digest)
    )
      return false;
    if (
      fresh &&
      receipt.input_digest !==
        (await inputDigest(root, [
          ...config.inputs,
          ...(batch.inputs ?? []),
          ...batch.steps.map((x) => x.script).filter(Boolean),
        ]))
    )
      return false;
    if (
      !Array.isArray(receipt.steps) ||
      receipt.steps.length !== batch.steps.length ||
      !Array.isArray(receipt.artifacts) ||
      !receipt.artifacts.length ||
      batch.criteria.some((id) => receipt.checks?.[id] !== true) ||
      receipt.steps.some((s) => s.exit_code !== 0 || s.signal || s.timed_out)
    )
      return false;
    for (const a of receipt.artifacts) {
      const p = await inside(root, a.path);
      if (digest(await readFile(p)) !== a.sha256) return false;
    }
    return true;
  } catch {
    return false;
  }
}
export async function outcomeStatus(
  root,
  taskId,
  batchId,
  { fresh = true } = {},
) {
  const loaded = await loadOutcomeConfig(root, taskId);
  if (!loaded) return { enabled: false, ok: true };
  const batch = batchOf(loaded.config, batchId),
    state = await readState(root, taskId);
  const ref = state.batches?.[batchId]?.receipt;
  let receipt;
  try {
    receipt = ref ? await json(await inside(root, ref)) : null;
  } catch {}
  return {
    enabled: true,
    ok: await receiptValid(root, loaded.config, batch, receipt, { fresh }),
    batchId,
    receipt: ref ?? null,
    criteria: batch.criteria,
  };
}
const groupAlive = (pgid) => processTreeAlive(pgid);
// SIGTERM the whole process group, then SIGKILL whatever is left after a
// grace period. Returns at once when the group is already empty.
async function killProcessGroup(pgid, graceMs = 2000) {
  if (!killProcessTree(pgid, "SIGTERM")) return;
  // taskkill /F is already forceful, and a Windows PID can be reused as soon
  // as its process is gone: never kill by it a second time.
  if (process.platform === "win32") return;
  for (const until = Date.now() + graceMs; Date.now() < until && groupAlive(pgid); )
    await new Promise((resolve) => setTimeout(resolve, 50));
  killProcessTree(pgid, "SIGKILL");
}
async function executeStep(root, step, dir, env) {
  if (
    !Array.isArray(step.argv) ||
    !step.argv.length ||
    !step.argv.every((x) => typeof x === "string")
  )
    throw Error("invalid runner argv");
  const out = await open(path.join(dir, step.id + ".stdout.log"), "wx", 0o600),
    err = await open(path.join(dir, step.id + ".stderr.log"), "wx", 0o600);
  const start = new Date().toISOString();
  let timed = false;
  try {
    const child = spawnGroup(
      step.argv[0] === "$NODE" ? process.execPath : step.argv[0],
      step.argv.slice(1),
      {
        cwd: await inside(root, step.cwd),
        env: { ...process.env, ...step.env, ...env },
        stdio: ["ignore", out.fd, err.fd],
      },
    );
    const ended = new Promise((resolve, reject) => {
      child.once("error", (e) =>
        resolve({
          exit_code: null,
          signal: null,
          spawn_error: e.code ?? e.message,
        }),
      );
      child.once("close", (code, signal) =>
        resolve({ exit_code: code, signal }),
      );
    });
    let killer;
    const timer = setTimeout(() => {
      timed = true;
      killProcessTree(child.pid, "SIGTERM");
      killer = setTimeout(() => {
        killProcessTree(child.pid, "SIGKILL");
      }, 2000);
    }, step.timeout_ms ?? 120000);
    // If the runner exits or is stopped while the step runs, the detached
    // group would outlive it; take the group down first.
    const killGroupNow = () => {
      killProcessTree(child.pid, "SIGKILL");
    };
    const onSignal = (signal) => {
      detach();
      killGroupNow();
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };
    const detach = () => {
      process.removeListener("exit", killGroupNow);
      process.removeListener("SIGTERM", onSignal);
      process.removeListener("SIGINT", onSignal);
    };
    if (child.pid) {
      process.once("exit", killGroupNow);
      process.once("SIGTERM", onSignal);
      process.once("SIGINT", onSignal);
    }
    let result;
    try {
      result = await ended;
    } finally {
      clearTimeout(timer);
      clearTimeout(killer);
      // The step is over once its direct child ends (normally or by
      // timeout): no descendant may survive to change inputs after the
      // `after` digest. On Windows the tree is found by the parent's PID,
      // which is not reserved once it exits, so only a live child is killed
      // there (descendants of an exited one cannot be found by taskkill).
      if (child.pid && (process.platform !== "win32" || (child.exitCode === null && child.signalCode === null)))
        await killProcessGroup(child.pid);
      detach();
    }
    return {
      id: step.id,
      argv: step.argv,
      resolved_argv: [
        step.argv[0] === "$NODE" ? process.execPath : step.argv[0],
        ...step.argv.slice(1),
      ],
      cwd: step.cwd,
      started_at: start,
      ended_at: new Date().toISOString(),
      ...result,
      timed_out: timed,
    };
  } finally {
    await out.close();
    await err.close();
  }
}
export async function verifyOutcomes(
  root,
  taskId,
  batchId,
  { force = false, expectedPolicySha256, binding = null } = {},
) {
  const loaded = await loadOutcomeConfig(root, taskId);
  if (!loaded) throw Error("outcome verification not configured");
  if (expectedPolicySha256 && loaded.sha256 !== expectedPolicySha256)
    throw Error("outcome policy changed during worker turn");
  const c = loaded.config,
    b = batchOf(c, batchId);
  for (const step of b.steps) {
    if (
      step.script_sha256 &&
      digest(await readFile(await inside(root, step.script))) !==
        step.script_sha256
    )
      throw Error("outcome validator changed without operator registration");
  }
  const prior = await outcomeStatus(root, taskId, batchId);
  if (prior.ok && !force) return { ...prior, reused: true };
  let before = await inputDigest(root, [
    ...c.inputs,
    ...(b.inputs ?? []),
    ...b.steps.map((x) => x.script).filter(Boolean),
  ]);
  const dir = path.join(
    root,
    "runtime/loops/business-outcomes",
    taskId,
    "receipts",
    new Date().toISOString().replace(/[:.]/g, "-") +
      "-" +
      randomUUID().slice(0, 8),
  );
  await mkdir(dir, { recursive: true });
  const output = path.join(dir, "result.json");
  const steps = [];
  let verificationStarted = false;
  for (const s of b.steps) {
    if (
      s.script &&
      digest(await readFile(await inside(root, s.script))) !== s.script_sha256
    )
      throw Error("outcome validator changed after preparation");
    if (!s.prepare && !verificationStarted) {
      // Private preparation must not silently rebase changed source inputs.
      await unlink(output).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      verificationStarted = true;
    }
    const r = await executeStep(root, s, dir, {
      LOOP_OUTCOME_ROOT: root,
      LOOP_OUTCOME_DIR: dir,
      LOOP_OUTCOME_OUTPUT: output,
    });
    steps.push(r);
    if (r.exit_code !== 0 || r.signal || r.timed_out) break;
  }
  let result = {};
  try {
    result = await json(output);
  } catch {}
  const artifacts = [];
  let artifactError = null;
  try {
    for (const relative of result.artifacts ?? []) {
      const p = await realpath(path.resolve(dir, relative));
      if (
        !p.startsWith((await realpath(dir)) + path.sep) ||
        !(await stat(p)).isFile()
      )
        throw Error("artifact escapes receipt dir or is not file");
      const bytes = await readFile(p);
      if (!bytes.length) throw Error("empty artifact");
      artifacts.push({
        path: path.relative(root, p),
        sha256: digest(bytes),
        bytes: bytes.length,
      });
    }
  } catch (e) {
    artifactError = e.message;
  }
  const after = await inputDigest(root, [
    ...c.inputs,
    ...(b.inputs ?? []),
    ...b.steps.map((x) => x.script).filter(Boolean),
  ]);
  const policyStable = digest(await readFile(loaded.file)) === loaded.sha256;
  const ok =
    steps.length === b.steps.length &&
    steps.every((x) => x.exit_code === 0 && !x.signal && !x.timed_out) &&
    b.criteria.every((id) => result.checks?.[id] === true) &&
    artifacts.length > 0 &&
    !artifactError &&
    before === after &&
    policyStable;
  const receipt = {
    version: 1,
    binding,
    runtime: {
      node: process.version,
      executable: process.execPath,
      platform: process.platform,
      arch: process.arch,
    },
    task_id: taskId,
    batch_id: batchId,
    status: ok ? "verified_local" : "failed",
    input_digest: before,
    input_stable: before === after,
    config_digest: receiptConfigDigest(c, b),
    policy_stable: policyStable,
    steps,
    checks: result.checks ?? {},
    artifacts,
    artifact_error: artifactError,
    created_at: new Date().toISOString(),
    scope: "local_non_production_only",
  };
  const file = path.join(dir, "receipt.json");
  await atomic(file, receipt);
  // Verifications of different batches may finish together; serialize the
  // ledger read-modify-write so neither loses the other's entry.
  await withFileMutex(
    stateFile(root, taskId) + ".lock",
    { timeoutMs: 30_000, label: "business outcome ledger lock" },
    async () => {
      const state = await readState(root, taskId);
      state.batches ??= {};
      state.criteria ??= {};
      state.batches[batchId] = {
        status: receipt.status,
        receipt: path.relative(root, file),
      };
      for (const id of b.criteria)
        state.criteria[id] = {
          status: ok ? "verified_local" : "failed",
          receipt: path.relative(root, file),
          batch_id: batchId,
        };
      const view = await projectLedger(root, c, state);
      view.batches = state.batches;
      await atomic(stateFile(root, taskId), view);
    },
  );
  return {
    enabled: true,
    ok,
    batchId,
    receipt: path.relative(root, file),
    reused: false,
  };
}
export async function requireOutcomeReceipt(root, taskId, batchId) {
  const s = await outcomeStatus(root, taskId, batchId);
  if (!s.ok)
    throw Error(
      `business_outcome_unverified: ${batchId}; run loop-engineering-outcomes verify ${taskId} ${batchId}`,
    );
  return s;
}

export function outcomeInstructions(loaded, batch) {
  if (!loaded || loaded.config.mode !== "enforce" || batch?.kind !== "business")
    return "";
  const contract = loaded.config.batches.find((b) => b.id === batch.id);
  return [
    "RUNNER BUSINESS OUTCOME CONTRACT — result verification is required in addition to existing product checks.",
    JSON.stringify({
      file: loaded.file,
      policySha256: loaded.sha256,
      batch: contract ?? { id: batch.id, status: "operator_contract_required" },
    }),
    "Selection overrides historical next_action. Each distinct business has its own milestone_id; source_batch is only an original-scope macro. Keep exactly one committed dev_plan.checkpoints entry per milestone_id; revise that entry and retain revision checkpoint files rather than appending aliases. Actual edits to registered verification_scopes add persistent full-suite obligations, including earlier failed turns; read LOOP_SOURCE_IMPACT_JSON and use each registered verification_task_id. Never edit source-impact records. Running is not passed. Every new checkpoint binds delivery={batch_id,kind}; preserve the same milestone across truthful handoffs. Do not edit operator config or validators. If a registered long suite is required, use loop-engineering-verification start|status TASK; running is not passed, and a handoff must preserve its receipt/unit rather than launch a duplicate. Criteria identities are stable user outcomes, not milestone names, test totals or new risks. Do not edit operator validators/config. Do not expand them into a new meta-testing project. Keep working on the selected complete business flow. Before ready_for_acceptance run loop-engineering-outcomes verify " +
      loaded.config.task_id +
      " " +
      batch.id +
      ". Runner independently re-executes after return; prose EXIT markers never substitute for actual process receipts. Missing contract requires an explicit operator replan, not arbitrary support work. Full original scope and external blockers remain unchanged.",
  ].join("\n");
}
export async function checkOutcomeRun(
  root,
  taskDir,
  taskId,
  runId,
  { execute = false, expectedPolicySha256, expectedVerificationSha256 } = {},
) {
  const loaded = await loadOutcomeConfig(root, taskId);
  if (
    expectedPolicySha256 !== undefined &&
    (loaded?.sha256 ?? null) !== expectedPolicySha256
  )
    return {
      enabled: true,
      ok: false,
      errors: ["outcome operator policy changed during turn"],
    };
  if (!loaded || loaded.config.mode !== "enforce")
    return { enabled: false, ok: true, errors: [] };
  const errors = [],
    batches = new Set();
  for (const name of await readdir(path.join(taskDir, "checkpoints"))) {
    if (!name.endsWith(".json")) continue;
    const c = await json(path.join(taskDir, "checkpoints", name));
    if (
      c.task_id === taskId &&
      c.loop_run_id === runId &&
      c.status === "ready_for_acceptance" &&
      c.delivery?.kind === "business"
    )
      batches.add(c.delivery.batch_id);
  }
  if (expectedPolicySha256 && loaded.sha256 !== expectedPolicySha256)
    return {
      enabled: true,
      ok: false,
      errors: ["outcome operator policy changed during turn"],
    };
  // At a business boundary refresh earlier finite registered outcomes only when their actual inputs changed.
  if (execute && batches.size) {
    const state = await readState(root, taskId);
    for (const [id, b] of Object.entries(state.batches ?? {}))
      if (
        b.status === "verified_local" &&
        loaded.config.batches.some((x) => x.id === id) &&
        !(await outcomeStatus(root, taskId, id)).ok
      )
        batches.add(id);
  }
  for (const id of batches)
    try {
      const result = execute
        ? await verifyOutcomes(root, taskId, id, {
            force: true,
            expectedPolicySha256,
          })
        : await requireOutcomeReceipt(root, taskId, id);
      if (!result.ok)
        errors.push(
          "business outcome failed: " + id + "; receipt=" + result.receipt,
        );
    } catch (e) {
      errors.push(e.message);
    }
  for (const id of batches) {
    const { supervisedStatus } = await import("./supervised-verification.mjs");
    const suite = await supervisedStatus(root, taskId, {
      batchId: id,
      expectedPolicySha256: expectedVerificationSha256,
    });
    if (!suite.ok)
      errors.push(
        "runner_owned_verification_required: " + JSON.stringify(suite),
      );
  }
  return { enabled: true, ok: !errors.length, errors, batches: [...batches] };
}

// Exhausted local contracts need operator selection from the unchanged original scope,
// not another worker retry or an invented development revision.
function businessReplanRequired(reason, message) {
  const error = new Error('business_replan_required: ' + message);
  error.code = 'business_replan_required';
  error.reason = reason;
  return error;
}
// Selection uses accepted stable batch identities, never risks/next_action prose.
export function selectOutcomeBatch(config, accepted = []) {
  const done = new Set();
  let support = 0;
  for (const c of [...accepted]
    .filter((c) => c.sequence > (config.baseline_sequence ?? 0))
    .sort((a, b) => a.sequence - b.sequence)) {
    const b = config.batches.find((b) => b.id === c.delivery?.batch_id);
    if (!b)
      throw businessReplanRequired("unknown_accepted_batch", "accepted checkpoint has no registered outcome batch");
    if (done.has(b.id)) continue;
    done.add(b.id);
    support = b.kind === "support" ? support + 1 : 0;
  }
  const batch = config.batches.find((b) => !done.has(b.id));
  if (!batch)
    throw businessReplanRequired("exhausted", "registered outcomes exhausted; return to original business scope");
  if (
    support >= (config.max_consecutive_support ?? 2) &&
    batch.kind === "support"
  )
    throw businessReplanRequired("support_limit", "support limit reached without business closure");
  return { batch, consecutiveSupport: support };
}
const proofFile = (root, id, sha) =>
  path.join(
    root,
    "runtime/loops/business-outcomes",
    safeId(id),
    "acceptance",
    sha + ".json",
  );
export async function verifyOutcomeBoundary(
  root,
  taskDir,
  taskId,
  runId,
  selected,
  expectedPolicySha256,
  expectedVerificationSha256,
) {
  const loaded = await loadOutcomeConfig(root, taskId);
  if ((loaded?.sha256 ?? null) !== expectedPolicySha256)
    throw Error("outcome policy changed during worker turn");
  if (!loaded || loaded.config.mode !== "enforce") return;
  for (const name of await readdir(path.join(taskDir, "checkpoints"))) {
    if (!name.endsWith(".json")) continue;
    const bytes = await readFile(
        path.join(taskDir, "checkpoints", name),
        "utf8",
      ),
      c = JSON.parse(bytes);
    if (c.task_id !== taskId || c.loop_run_id !== runId) continue;
    const baseline = loaded.config.baseline_sequence ?? 0;
    if (c.status === "ready_for_acceptance") {
      // Validate before comparing: null, [], false, "0" and negatives all
      // compare as "<= baseline" and would skip this run's submission.
      if (!Number.isSafeInteger(c.sequence) || c.sequence < 0)
        throw Error("business checkpoint " + name + " requires a nonnegative integer sequence");
      if (c.sequence <= baseline) continue;
    } else if (c.sequence <= baseline) continue;
    if (
      c.delivery?.batch_id !== selected.id ||
      c.delivery?.kind !== (selected.kind ?? "business")
    )
      throw Error("checkpoint must preserve selected business batch and kind");
    if (selected.milestone_id !== undefined && c.milestone_id !== selected.milestone_id) throw Error("checkpoint must preserve registered business milestone_id");
    if (c.status !== "ready_for_acceptance") continue;
    const verifySources = () => requireSourceVerification(root, taskId, selected.id, loaded.config.verification_scopes);
    await verifySources();
    const checkpoint_digest = digest(bytes),
      binding = {
        run_id: runId,
        checkpoint_digest,
        owner: "runner-post-dispatch",
      };
    const r = await verifyOutcomes(root, taskId, selected.id, {
      force: true,
      expectedPolicySha256,
      binding,
    });
    if (!r.ok) throw Error("business outcome failed; receipt=" + r.receipt);
    const { supervisedStatus } = await import("./supervised-verification.mjs");
    // A task and its source scopes can pass at disjoint times. Validate two
    // complete snapshots in the same order, including the bound outcome.
    // Each new attempt gets a distinct path even if its input bytes revert.
    const readEvidence = async () => {
      const current = await outcomeStatus(root, taskId, selected.id);
      if (!current.ok || current.receipt !== r.receipt ||
          (await loadOutcomeConfig(root, taskId))?.sha256 !== loaded.sha256)
        throw Error("business outcome evidence changed");
      const suite = await supervisedStatus(root, taskId, {
        batchId: selected.id,
        expectedPolicySha256: expectedVerificationSha256,
      });
      if (!suite.ok)
        throw Error("runner_owned_verification_required: " + JSON.stringify(suite));
      return { suite, sourceVerification: await verifySources() };
    };
    const snapshot = await readEvidence();
    if (!isDeepStrictEqual(snapshot, await readEvidence()))
      throw Error("verification evidence changed during acceptance");
    const { suite, sourceVerification } = snapshot;
    await atomic(proofFile(root, taskId, checkpoint_digest), {
      task_id: taskId,
      batch_id: selected.id,
      checkpoint_digest,
      receipt: r.receipt,
      supervised_receipt: suite.receipt ?? null,
      ...(suite.suites ? { supervised_suites: suite.suites.map(({ id, receipt, policy_sha256 }) =>
        ({ id, receipt, policy_sha256 })) } : {}),
      source_verification: sourceVerification,
      created_at: new Date().toISOString(),
    });
  }
}
// Ready checkpoints must carry an integer sequence (PR #21): otherwise null,
// "0" or [] compare as "<= baseline" and skip the gate. Checkpoints written
// while no enforce policy applied may lack one, and acceptance is re-reviewed
// on every pass, so they would flip to revise and shrink the accepted set.
// They are grandfathered by digest through an "enforcement epoch" record:
//
// - Only a pass that runs with no worker in flight for the task opens or
//   closes an epoch: runQueueOnce's pre-dispatch pass and the acceptance
//   refresh (which refuses active tasks). They call recordLegacyCheckpoints
//   with the policy they loaded. Passes during or after a dispatch never do,
//   so a checkpoint written by a running worker is never snapshotted by its
//   own run, whatever the policy turned into meanwhile (runQueueOnce also
//   fails that run closed when the policy changed during the turn).
// - Opening an epoch (enforce observed while the record is absent or closed)
//   snapshots the digests of the unsequenced ready checkpoints on disk and
//   adds them to those of earlier epochs. Within an open epoch the set is
//   never refreshed, even when the enforce policy is edited: a checkpoint
//   written under enforcement must not become legacy by a later policy edit.
// - Observing a shadow or absent policy closes the epoch, so enforce ->
//   shadow -> enforce opens a new one that covers what was accepted during
//   the shadow period instead of flipping it to revise.
// - The gate grandfathers only while an epoch is open, so the post-dispatch
//   pass of a run that started without enforcement grandfathers nothing new.
// Exactly the recorded bytes stay grandfathered; anything written or edited
// later needs a valid sequence, whatever loop_run_id it claims.
// Grandfathering skips the sequence and proof checks only: a grandfathered
// checkpoint claiming project completion still needs the original scope met.
const legacyCheckpointsFile = (root, taskId) =>
  path.join(root, "runtime/loops/business-outcomes", safeId(taskId), "legacy-unsequenced-checkpoints.json");
const validSequence = (value) => Number.isSafeInteger(value) && value >= 0;
async function readLegacyRecord(root, taskId) {
  let record;
  try { record = await json(legacyCheckpointsFile(root, taskId)); } catch (e) { if (e.code === "ENOENT") return null; throw e; }
  if (!record || typeof record !== "object" || !Array.isArray(record.checkpoint_sha256))
    throw Error("invalid legacy checkpoint record");
  // Version 1 records were written once, by the first enforce pass, and never
  // closed: read them as an open first epoch.
  return { ...record, enforcing: record.enforcing ?? true, epoch: record.epoch ?? 1 };
}
async function unsequencedReadyDigests(checkpointsDir) {
  const digests = [];
  const names = await readdir(checkpointsDir).catch((e) => e.code === "ENOENT" ? [] : Promise.reject(e));
  for (const name of names.filter((n) => n.endsWith(".json")).sort()) {
    const bytes = await readFile(path.join(checkpointsDir, name), "utf8");
    let c; try { c = JSON.parse(bytes); } catch { continue; }
    if (c && typeof c === "object" && c.status === "ready_for_acceptance" && !validSequence(c.sequence)) digests.push(digest(bytes));
  }
  return digests;
}
// Call only while no worker for the task is in flight (see above). `loaded`
// is the outcome policy the caller acts on (loadOutcomeConfig's result, null
// when there is none); it is loaded here when omitted.
export async function recordLegacyCheckpoints(root, taskId, checkpointsDir, loaded) {
  if (loaded === undefined) loaded = await loadOutcomeConfig(root, taskId);
  const enforce = loaded?.config.mode === "enforce";
  const file = legacyCheckpointsFile(root, taskId);
  // Without enforcement there is nothing to record and only an open epoch to
  // close: return before the lock, whose directory would otherwise appear
  // under runtime/loops for every task of every workspace.
  if (!enforce && !(await readLegacyRecord(root, taskId))?.enforcing) return null;
  return withFileMutex(file + ".lock", { timeoutMs: 30_000, label: "legacy checkpoint record lock" }, async () => {
    const record = await readLegacyRecord(root, taskId);
    if (!enforce) {
      if (record?.enforcing) await atomic(file, { ...record, version: 2, enforcing: false, closed_at: new Date().toISOString() });
      return null;
    }
    if (record?.enforcing) return record;
    const digests = new Set([...(record?.checkpoint_sha256 ?? []), ...(await unsequencedReadyDigests(checkpointsDir))]);
    const next = {
      version: 2, task_id: taskId, enforcing: true, epoch: (record?.epoch ?? 0) + 1,
      policy_sha256: loaded.sha256 ?? null, opened_at: new Date().toISOString(),
      checkpoint_sha256: [...digests].sort(),
    };
    await atomic(file, next);
    return next;
  });
}
async function legacyCheckpoint(root, taskId, bytes) {
  const record = await readLegacyRecord(root, taskId);
  return record?.enforcing === true && record.checkpoint_sha256.includes(digest(bytes));
}
// A checkpoint claiming the whole project is complete needs the original
// full-scope ledger accepted, whatever local proof it carries.
async function assertProjectScope(root, taskId, config, checkpoint) {
  const completion =
    typeof checkpoint.project_completion === "string"
      ? checkpoint.project_completion
      : checkpoint.project_completion?.status;
  if (!["accepted", "complete", "completed"].includes(completion)) return;
  const projection = await projectLedger(root, config, await readState(root, taskId));
  if (projection.status !== "accepted")
    throw Error(
      "original project scope still unmet; local outcome cannot approve full project",
    );
}
export async function outcomeCheckpointGate(root, taskId, checkpoint, bytes) {
  const loaded = await loadOutcomeConfig(root, taskId);
  if (
    !loaded ||
    loaded.config.mode !== "enforce" ||
    checkpoint.status !== "ready_for_acceptance"
  )
    return { enabled: false, ok: true };
  // Validate before comparing with the baseline: null, [], false, "0" and
  // negative numbers all compare as "<= baseline" and used to skip the gate.
  if (!validSequence(checkpoint.sequence)) {
    if (await legacyCheckpoint(root, taskId, bytes)) {
      try {
        await assertProjectScope(root, taskId, loaded.config, checkpoint);
      } catch (e) {
        return { enabled: true, ok: false, grandfathered: true, error: e.message };
      }
      return { enabled: false, ok: true, grandfathered: true };
    }
    return { enabled: true, ok: false, error: "outcome checkpoint requires a nonnegative integer sequence" };
  }
  if (checkpoint.sequence <= (loaded.config.baseline_sequence ?? 0))
    return { enabled: false, ok: true };
  try {
    const b = batchOf(loaded.config, checkpoint.delivery?.batch_id),
      sha = digest(bytes),
      proof = await json(proofFile(root, taskId, sha)),
      receipt = await json(await inside(root, proof.receipt));
    if (
      proof.task_id !== taskId ||
      proof.batch_id !== b.id ||
      proof.checkpoint_digest !== sha ||
      receipt.binding?.owner !== "runner-post-dispatch" ||
      receipt.binding?.run_id !== checkpoint.loop_run_id ||
      receipt.binding?.checkpoint_digest !== sha ||
      !(await receiptValid(root, loaded.config, b, receipt, { fresh: false }))
    )
      throw Error("independent post-dispatch outcome proof missing or stale");
    await assertProjectScope(root, taskId, loaded.config, checkpoint);
    return { enabled: true, ok: true, receipt: proof.receipt };
  } catch (e) {
    return { enabled: true, ok: false, error: e.message };
  }
}

// One committed acceptance unit per stable milestone; checkpoint revisions remain history.
export function validateCommittedBusinessPlan(plan) {
  const seen = new Set();
  for (const cp of plan.checkpoints ?? []) {
    const key = cp.milestone_id ?? cp.id;
    safeId(key);
    if (seen.has(key)) throw Error("duplicate committed milestone identity; retain revisions as checkpoint history, not extra planned units");
    seen.add(key);
  }
}
