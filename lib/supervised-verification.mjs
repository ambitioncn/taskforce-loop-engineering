// Runner-owned finite verification, independent of a worker/tool process lifetime.
import {
  readFile,
  readdir,
  lstat,
  mkdir,
  open,
  realpath,
  stat,
  unlink,
} from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { killProcessTree, spawnGroup } from "./process-tree.mjs";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { renameSynced, writeFileSynced } from "./durable-file.mjs";
import { acquireFileMutex, fileMutexHeld, releaseFileMutex } from "./file-mutex.mjs";
import { inputDigest } from "./business-outcomes.mjs";
const exec = promisify(execFile),
  hash = (b) => createHash("sha256").update(b).digest("hex"),
  read = (p) => readFile(p, "utf8").then(JSON.parse);
const idOK = (id) => {
  if (typeof id !== "string" || !/^[\w-][\w.-]*$/.test(id))
    throw Error("invalid task identity");
  return id;
};
const argvOK = (a) =>
  Array.isArray(a) &&
  a.length > 0 &&
  a.every((s) => typeof s === "string" && s.length > 0);
async function inside(root, relative) {
  if (
    typeof relative !== "string" ||
    path.isAbsolute(relative) ||
    relative.split(/[\\/]/).includes("..")
  )
    throw Error("unsafe verification path");
  const base = await realpath(root),
    p = await realpath(path.join(root, relative));
  if (p !== base && !p.startsWith(base + path.sep))
    throw Error("verification path escapes workspace");
  return p;
}
async function atomic(file, value) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + "." + randomUUID() + ".tmp";
  await writeFileSynced(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await renameSynced(tmp, file);
}
export async function loadSupervisedConfig(root, id) {
  idOK(id);
  const file = path.join(root, "configs/loops/verifications", id + ".json");
  let bytes;
  try {
    bytes = await readFile(file);
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  const config = JSON.parse(bytes);
  if (Object.hasOwn(config, "required_suites")) {
    const refs = config.required_suites;
    if (config.task_id !== id || !argvOK(config.batches) ||
        !Array.isArray(refs) || !refs.length ||
        Object.keys(config).some(k => !["task_id","batches","required_suites"].includes(k)) ||
        refs.some(r => !r || idOK(r.id) === id || !/^[a-f0-9]{64}$/.test(r.policy_sha256) ||
          Object.keys(r).length !== 2) ||
        new Set(refs.map(r => r.id)).size !== refs.length)
      throw Error("invalid verification plan");
    return { file, config, sha256: hash(bytes) };
  }
  if (config.source_inputs !== undefined && (!Array.isArray(config.source_inputs) || !config.source_inputs.length || config.source_inputs.some(p => !config.inputs?.includes(p))))
    throw Error("source_inputs must be a nonempty subset of declared inputs");
  if (
    config.task_id !== id ||
    !argvOK(config.argv) ||
    !config.batches?.length ||
    !config.inputs?.length ||
    !config.criteria?.length ||
    !Number.isSafeInteger(config.timeout_ms) ||
    config.timeout_ms < 1 ||
    config.timeout_ms > 86400000 ||
    (config.prepare_argv && !argvOK(config.prepare_argv))
  )
    throw Error("invalid registered suite");
  await inside(root, config.cwd);
  if (
    !config.script ||
    !/^[a-f0-9]{64}$/.test(config.script_sha256 ?? "") ||
    !config.argv
      .slice(1)
      .some(
        (a) =>
          path.resolve(root, config.cwd, a) ===
          path.resolve(root, config.script),
      ) ||
    hash(await readFile(await inside(root, config.script))) !==
      config.script_sha256
  )
    throw Error("registered suite validator missing or changed");
  await inputDigest(root, config.inputs);
  return { file, config, sha256: hash(bytes) };
}
// Launching takes seconds; a lock this old without a provably live owner on
// this host was left by a crashed launcher.
const LAUNCH_LOCK_STALE_MS = 10 * 60 * 1000;
const launchLockPolicy = {
  staleMs: LAUNCH_LOCK_STALE_MS,
  ownerlessStaleMs: LAUNCH_LOCK_STALE_MS,
};
const base = (root, id) =>
  path.join(root, "runtime/loops/verifications", idOK(id));
// Worst case inside the unit: preparation (120s + 2s kill grace), the suite
// (timeout + 2s kill grace), plus node startup, input hashing before and
// after each phase, artifact hashing and receipt writes. Systemd kills the
// executor at RuntimeMaxSec, so leave real headroom for the work outside
// command(); a receipt left "running" past this deadline is stale.
const PREPARE_TIMEOUT_MS = 120000,
  KILL_GRACE_MS = 2000,
  EXECUTOR_HEADROOM_MS = 300000;
const runtimeMaxSec = (config) =>
  Math.ceil(
    (PREPARE_TIMEOUT_MS +
      KILL_GRACE_MS +
      config.timeout_ms +
      KILL_GRACE_MS +
      EXECUTOR_HEADROOM_MS) /
      1000,
  );
// Slack for systemd to deliver the stop and for a final receipt write.
const STALE_SLACK_MS = 120000;
function receiptDeadline(receipt) {
  if (receipt.deadline_at) return Date.parse(receipt.deadline_at);
  const started = Date.parse(receipt.started_at ?? "");
  if (!Number.isFinite(started) || !Number.isSafeInteger(receipt.config?.timeout_ms)) return NaN;
  return started + runtimeMaxSec(receipt.config) * 1000 + STALE_SLACK_MS;
}
// "inactive" or "failed" from systemd means the unit is gone; any other
// answer (including no reachable user manager) is not proof either way.
async function unitState(unit) {
  if (typeof unit !== "string" || !unit) return "unknown";
  try {
    await exec("systemctl", ["--user", "is-active", unit]);
    return "active";
  } catch (error) {
    const answer = String(error.stdout ?? "").trim();
    return ["inactive", "failed"].includes(answer) ? "gone" : "unknown";
  }
}
async function launchInProgress(root, id) {
  // A crashed launcher may have published a running receipt before starting
  // the unit. Only a held lock should suppress the systemd exit probe.
  return fileMutexHeld(path.join(base(root, id), "launch.lock"), launchLockPolicy);
}
// A receipt still saying "running" after its unit ended (systemd killed the
// executor outside command()) or after its deadline can never finish.
async function runningIsStale(root, id, receipt) {
  if (Date.now() > receiptDeadline(receipt)) return "deadline_passed";
  if (await launchInProgress(root, id)) return null;
  return (await unitState(receipt.unit)) === "gone" ? "unit_not_active" : null;
}
// The launch lock serializes creation of attempt directories. Bind every
// new receipt to the complete set at launch; timestamps and latest.json
// alone cannot establish ordering. A legacy singleton remains readable.
async function attemptHistory(root, id) {
  const dir = base(root, id);
  const entries = await readdir(dir, { withFileTypes: true }).catch(e => {
    if (e.code === "ENOENT") return [];
    throw e;
  });
  const files = [];
  for (const e of entries) {
    if (e.isSymbolicLink()) throw Error("invalid verification history link");
    if (e.name === "launch.lock" || e.name === "launch.lock.reclaim") continue;
    if (e.isDirectory()) files.push(path.relative(root, path.join(dir, e.name, "receipt.json")));
    else if (e.name === "receipt.json") files.push(path.relative(root, path.join(dir, e.name)));
  }
  return files.sort();
}
const historyDigest = files => hash(JSON.stringify(files));

async function resolveAttempt(root, id) {
  const index = path.join(base(root, id), "latest.json");
  let pointer;
  try {
    pointer = await read(index);
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
    pointer = undefined;
  }
  const files = await attemptHistory(root, id);
  if (pointer === undefined) {
    if (!files.length) return null;
    if (files.length !== 1) throw Error("ambiguous verification history");
    pointer = { receipt: files[0], recovered: true };
  }
  if (!files.includes(pointer.receipt) ||
      !(await lstat(path.join(root, pointer.receipt))).isFile())
    throw Error("invalid verification attempt");
  const receipt = await read(await inside(root, pointer.receipt));
  if (receipt.history_sha256 !== undefined
      ? receipt.history_sha256 !== historyDigest(files)
      : files.length !== 1)
    throw Error("verification index does not match history");
  return { pointer, receipt };
}
async function readLatestReceipt(root, id, c) {
  let pointer, receipt;
  try {
    const attempt = await resolveAttempt(root, id);
    if (!attempt) return null;
    ({ pointer, receipt } = attempt);
    if (receipt.task_id !== id || (pointer.recovered &&
        (receipt.receipt !== path.join(root, pointer.receipt) ||
         receipt.root !== root || receipt.dir !== path.dirname(receipt.receipt) ||
         receipt.config_sha256 !== c.sha256 || !receipt.unit)))
      throw Error("unbound verification receipt");
  } catch {
    return { indexError: true };
  }
  let valid =
    receipt.task_id === id &&
    receipt.status === "passed" &&
    receipt.exit_code === 0 &&
    !receipt.signal &&
    !receipt.timed_out &&
    receipt.input_stable &&
    receipt.config_sha256 === c.sha256 &&
    receipt.input_digest ===
      (await inputDigest(root, [...c.config.inputs, c.config.script])) &&
    c.config.criteria.every((k) => receipt.checks?.[k] === true) &&
    receipt.artifacts?.length > 0;
  if (valid)
    for (const a of receipt.artifacts)
      try {
        if (hash(await readFile(await inside(root, a.path))) !== a.sha256)
          valid = false;
      } catch {
        valid = false;
      }
  return { pointer, receipt, valid };
}
export async function supervisedStatus(
  root,
  id,
  { batchId, expectedPolicySha256 } = {},
) {
  const c = await loadSupervisedConfig(root, id);
  if (
    expectedPolicySha256 !== undefined &&
    (c?.sha256 ?? null) !== expectedPolicySha256
  )
    return { enabled: true, ok: false, status: "policy_changed" };
  if (!c || (batchId && !c.config.batches.includes(batchId)))
    return { enabled: false, ok: true };
  if (c.config.required_suites) return planStatus(root, id, c);
  let current = await readLatestReceipt(root, id, c);
  const indexError = { enabled: true, ok: false, status: "failed_or_stale",
    runnable: false, stale_reason: "unresolved_receipt_index" };
  if (current?.indexError) return indexError;
  if (!current) return { enabled: true, ok: false, status: "missing", runnable: true };
  let stale =
    !current.valid && current.receipt.status === "running"
      ? await runningIsStale(root, id, current.receipt)
      : null;
  // The unit may have finished between reading the receipt and asking
  // systemd: it writes its final receipt, then --collect removes the unit, so
  // "inactive" no longer proves the receipt we read is abandoned. Read the
  // latest receipt again after the probe and judge that one instead.
  if (stale === "unit_not_active") {
    const again = await readLatestReceipt(root, id, c);
    if (!again || again.indexError) return indexError;
    if (again.pointer.receipt !== current.pointer.receipt || again.receipt.status !== "running") {
      current = again;
      stale = !current.valid && current.receipt.status === "running" ? await runningIsStale(root, id, current.receipt) : null;
    }
  }
  const { pointer, receipt, valid } = current;
  return {
    enabled: true,
    ok: !!valid,
    // Only changed inputs on a previously successful attempt justify
    // automatic re-execution. Failed/abandoned attempts need explicit review.
    runnable: !valid && receipt.task_id === id && receipt.status === "passed" &&
      receipt.config_sha256 === c.sha256 && receipt.input_stable === true &&
      typeof receipt.input_digest === "string" &&
      receipt.input_digest !== await inputDigest(root, [...c.config.inputs, c.config.script]),
    status: valid
      ? "passed"
      : receipt.status === "running" && !stale
        ? "running"
        : "failed_or_stale",
    attempt_status: receipt.status,
    ...(stale ? { stale_reason: stale } : {}),
    deadline_at: Number.isFinite(receiptDeadline(receipt)) ? new Date(receiptDeadline(receipt)).toISOString() : null,
    policy_sha256: c.sha256,
    wait_verified: receipt.status === 'running' && receipt.task_id === id && receipt.config_sha256 === c.sha256
      && Number.isFinite(receiptDeadline(receipt)) && receiptDeadline(receipt) > Date.now()
      && (receipt.input_digest !== undefined
        ? receipt.input_digest === await inputDigest(root, [...c.config.inputs, c.config.script])
        : receipt.launch_input_digest === await inputDigest(root, [...(c.config.source_inputs ?? c.config.inputs), c.config.script]))
      && await unitState(receipt.unit) === 'active',
    receipt: pointer.receipt,
    unit: receipt.unit,
    log: receipt.log,
    checks: receipt.checks,
    exit_code: receipt.exit_code,
  };
}
async function command(argv, cwd, env, stdoutFile, stderrFile, timeout) {
  const out = await open(stdoutFile, "wx", 0o600),
    err = await open(stderrFile, "wx", 0o600);
  let timedOut = false;
  try {
    const actual = [
        argv[0] === "$NODE" ? process.execPath : argv[0],
        ...argv.slice(1),
      ],
      child = spawnGroup(actual[0], actual.slice(1), {
        cwd,
        env,
        stdio: ["ignore", out.fd, err.fd],
      });
    const ended = new Promise((resolve) => {
      child.once("error", (e) =>
        resolve({ exit_code: null, signal: null, error: e.code ?? e.message }),
      );
      child.once("close", (code, signal) =>
        resolve({ exit_code: code, signal }),
      );
    });
    let killer;
    const stop = () => {
      killProcessTree(child.pid, "SIGTERM");
      killer = setTimeout(() => {
        killProcessTree(child.pid, "SIGKILL");
      }, KILL_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeout);
    process.once("SIGTERM", stop);
    let result;
    try {
      result = await ended;
    } finally {
      clearTimeout(timer);
      clearTimeout(killer);
      process.removeListener("SIGTERM", stop);
    }
    await out.write(
      `\nEXIT=${result.exit_code ?? "SIGNAL_" + result.signal}\n`,
    );
    return { argv: actual, ...result, timed_out: timedOut };
  } finally {
    await out.close();
    await err.close();
  }
}
// A plan names canonical, explicitly shared suites. Never copy or re-sign
// their receipts. Each publisher has exactly one launch lock and latest pointer.
async function planStatus(root, id, plan) {
  const result = { enabled: true, ok: false, policy_sha256: plan.sha256, suites: [] };
  const blocked = (status) => ({ ...result, status });
  const inputs = new Set();
  for (const ref of plan.config.required_suites) {
    const leaf = await loadSupervisedConfig(root, ref.id);
    if (!leaf || leaf.sha256 !== ref.policy_sha256 ||
        leaf.config.shareable !== true || leaf.config.required_suites || !argvOK(leaf.config.batches) ||
        !plan.config.batches.every(b => leaf.config.batches.includes(b)))
      return blocked("policy_changed");
    for (const name of [...leaf.config.inputs, leaf.config.script]) inputs.add(name);
  }
  const before = await inputDigest(root, [...inputs]);
  for (const ref of plan.config.required_suites) {
    const state = await supervisedStatus(root, ref.id, { expectedPolicySha256: ref.policy_sha256 });
    if (!state.enabled || state.status === "policy_changed") return blocked("policy_changed");
    result.suites.push({ id: ref.id, ...state });
  }
  if ((await loadSupervisedConfig(root, id))?.sha256 !== plan.sha256)
    return blocked("policy_changed");
  // A newer attempt may have failed and the inputs reverted while we read
  // another suite. Before passing, revalidate the same attempts and artifacts.
  const passing = result.suites.every(s => s.ok);
  for (const [i, ref] of plan.config.required_suites.entries()) {
    const leaf = await loadSupervisedConfig(root, ref.id);
    if (leaf?.sha256 !== ref.policy_sha256) return blocked("policy_changed");
    if (passing) {
      const latest = await readLatestReceipt(root, ref.id, leaf);
      if (!latest?.valid || latest.pointer.receipt !== result.suites[i].receipt)
        return { ...blocked("failed_or_stale"), stale_reason: "evidence_changed", runnable: false };
    }
  }
  if (before !== await inputDigest(root, [...inputs])) return blocked("inputs_changed");
  const pending = result.suites.find(s => s.status === "running") ??
    result.suites.find(s => !s.ok && !s.runnable) ?? result.suites.find(s => !s.ok);
  if (!pending) return { ...result, status: "passed", ok: true };
  return { ...result, status: pending.status, next_suite: pending.id,
    runnable: pending.runnable === true, receipt: pending.receipt, unit: pending.unit,
    deadline_at: pending.deadline_at, wait_verified: pending.wait_verified === true };
}

export async function startSupervisedVerification(root, id) {
  const loaded = await loadSupervisedConfig(root, id);
  if (!loaded) throw Error("suite not configured");
  if (!loaded.config.required_suites) return startLeaf(root, id, loaded);
  const state = await planStatus(root, id, loaded);
  if (!state.runnable) return { ...state, reused: state.ok || state.status === "running" };
  const ref = loaded.config.required_suites.find(r => r.id === state.next_suite);
  const leaf = await loadSupervisedConfig(root, ref.id);
  if (leaf?.sha256 !== ref.policy_sha256) return { enabled:true, ok:false, status:"policy_changed" };
  const launch = await startLeaf(root, ref.id, leaf, { id, loaded });
  return { ...await planStatus(root, id, loaded), launched_suite: launch.reused ? null : ref.id };
}

// Only the explicit launcher, under the suite lock, can finish an interrupted
// publication. The prepared index is consumed by rename before systemd can
// start. A missing marker, an unrelated pointer or a changed history never
// authorizes guessing the newest attempt.
async function recoverPublication(root, id) {
  const dir = base(root, id);
  const stagedIndex = path.join(dir, "pending-index.json");
  const index = path.join(dir, "latest.json");
  let pending;
  try {
    if (!(await lstat(stagedIndex)).isFile()) return null;
    pending = await read(stagedIndex);
    const files = await attemptHistory(root, id);
    if (!files.includes(pending.receipt) || !files.includes(pending.previous) ||
        pending.receipt === pending.previous) return null;
    const prior = await read(index).catch(error => {
      // The predecessor may have been recovered from a legacy singleton.
      if (error.code === "ENOENT" && files.length === 2) return { receipt: pending.previous };
      throw error;
    });
    if (prior.receipt !== pending.previous) return null;
    const file = path.join(root, pending.receipt);
    if (!(await lstat(file)).isFile()) return null;
    const attempt = await read(await inside(root, pending.receipt));
    if (attempt.status !== "publishing" || attempt.task_id !== id ||
        attempt.root !== root || attempt.receipt !== file || attempt.dir !== path.dirname(file) ||
        attempt.history_sha256 !== historyDigest(files) ||
        hash(JSON.stringify(attempt)) !== pending.request_sha256) return null;
  } catch {
    return null;
  }
  await renameSynced(stagedIndex, index);
  return pending.receipt;
}

async function startLeaf(root, id, loaded, parent) {
  const prior = await supervisedStatus(root, id, { expectedPolicySha256: loaded.sha256 });
  if (!prior.enabled || prior.ok || prior.status === "running" || prior.status === "policy_changed")
    return { ...prior, reused: true };
  // A short launch lock, not an execution lease; released after publishing
  // the unit. It records its owner, so a lock left by a launcher that crashed
  // is recovered: a same-host owner whose process is gone, or a lock whose
  // owner cannot be read (or lives on another host) that is older than
  // LAUNCH_LOCK_STALE_MS. A live same-host owner is never robbed.
  const lock = path.join(base(root, id), "launch.lock");
  await mkdir(base(root, id), { recursive: true });
  let launchLock;
  try {
    launchLock = await acquireFileMutex(lock, {
      timeoutMs: 0,
      ...launchLockPolicy,
      label: "verification launch lock",
    });
  } catch (e) {
    if (/^Timed out acquiring/.test(e.message))
      throw Error(
        "verification launch already in progress; inspect launch.lock before recovery",
      );
    throw e;
  }
  let request;
  try {
    // Recheck under the canonical lock: another task may have launched or
    // finished between our first observation and acquisition.
    if (parent) {
      const latest = await planStatus(root, parent.id, parent.loaded);
      if (!latest.runnable || latest.next_suite !== id) return { ...latest, reused:true };
    }
    const readFresh = () => supervisedStatus(root, id, { expectedPolicySha256: loaded.sha256 });
    let fresh = await readFresh();
    let expectedReceipt = prior.receipt;
    if (!parent && prior.stale_reason === "unresolved_receipt_index" &&
        fresh.stale_reason === "unresolved_receipt_index") {
      const recovered = await recoverPublication(root, id);
      if (!recovered) return { ...fresh, reused: true };
      expectedReceipt = recovered;
      fresh = await readFresh();
    }
    if (!fresh.enabled || fresh.ok || fresh.status === "policy_changed" ||
        fresh.stale_reason === "unresolved_receipt_index" ||
        (parent && !fresh.runnable) || fresh.receipt !== expectedReceipt)
      return { ...fresh, reused: true };
    // Expiry revokes the wait exemption, not ownership of the process.
    // Check inside the lock even if the launch lock masks an inactive unit.
    if (fresh.attempt_status === "running") {
      if (prior.status !== "failed_or_stale" || await unitState(fresh.unit) !== "gone")
        return { ...fresh, reused: true };
      const final = await readLatestReceipt(root, id, loaded);
      if (!final || final.indexError || final.pointer.receipt !== fresh.receipt ||
          final.receipt.status !== "running" || final.receipt.unit !== fresh.unit)
        return { ...await supervisedStatus(root, id), reused: true };
    }
    const stamp = new Date().toISOString().replace(/[:.]/g, "-"),
      unit =
        "loop-verify-" +
        hash(root + "\0" + id).slice(0, 12) +
        "-" +
        randomUUID().slice(0, 8);
    const dir = path.join(
        base(root, id),
        stamp + "-" + randomUUID().slice(0, 8),
      ),
      receipt = path.join(dir, "receipt.json"),
      relativeReceipt = path.relative(root, receipt);
    // Stage inside the launch lock so a failed input read or receipt write
    // cannot leave an empty attempt in history. Lock recovery also removes it.
    const staged = path.join(lock, path.basename(dir));
    await mkdir(staged);
    const history = await attemptHistory(root, id);
    const pending = {
      history_sha256: historyDigest([...history, relativeReceipt].sort()),
      root,
      task_id: id,
      unit,
      config_sha256: loaded.sha256,
      config: loaded.config,
      dir,
      receipt,
      started_at: new Date().toISOString(),
      status: "publishing",
      // The inputs as launched: a wait on this run is valid only while they
      // are unchanged (input_digest is recorded when the suite executes).
      // Only the source inputs: a build step (prepare_argv) rewrites built
      // inputs while the unit runs.
      launch_input_digest: await inputDigest(root, [...(loaded.config.source_inputs ?? loaded.config.inputs), loaded.config.script]),
    };
    pending.deadline_at = new Date(
      Date.parse(pending.started_at) +
        runtimeMaxSec(loaded.config) * 1000 +
        STALE_SLACK_MS,
    ).toISOString();
    await atomic(path.join(staged, "receipt.json"), pending);
    const stagedIndex = path.join(base(root, id), "pending-index.json");
    await atomic(stagedIndex, {
      receipt: relativeReceipt,
      previous: fresh.receipt ?? null,
      request_sha256: hash(JSON.stringify(pending)),
    });
    await renameSynced(staged, dir);
    await renameSynced(stagedIndex, path.join(base(root, id), "latest.json"));
    request = { ...pending, status: "running" };
    await atomic(receipt, request);
    await exec("systemd-run", [
      "--user",
      "--unit=" + unit,
      "--collect",
      "--property=RuntimeMaxSec=" + runtimeMaxSec(loaded.config),
      "--property=KillMode=control-group",
      process.execPath,
      fileURLToPath(
        new URL("../scripts/supervised-verification.mjs", import.meta.url),
      ),
      "execute",
      receipt,
    ]);
    return {
      enabled: true,
      ok: false,
      status: "running",
      unit,
      receipt: relativeReceipt,
    };
  } catch (e) {
    if (request)
      await atomic(request.receipt, {
        ...request,
        status: "failed",
        error: e.message,
        finished_at: new Date().toISOString(),
      });
    throw e;
  } finally {
    await releaseFileMutex(launchLock);
  }
}
export async function executeSupervisedVerification(receiptFile) {
  const request = await read(receiptFile),
    { root, config: c, dir } = request;
  if (request.status === "publishing") throw Error("verification launch was not committed");
  let receipt = { ...request };
  try {
    const registered = await loadSupervisedConfig(root, request.task_id);
    if (registered?.sha256 !== request.config_sha256)
      throw Error("policy changed before execution");
    const c = registered.config;
    if (c.required_suites) throw Error("plans cannot execute as leaf suites");
    receipt.config = c;
    const cwd = await inside(root, c.cwd),
      output = path.join(dir, "result.json"),
      env = {
        ...process.env,
        PATH:
          path.dirname(process.execPath) +
          path.delimiter +
          (process.env.PATH ?? "/usr/bin:/bin"),
      };
    for (const key of c.unset_env ?? []) delete env[key];
    Object.assign(env, c.env ?? {}, {
      LOOP_VERIFICATION_DIR: dir,
      LOOP_VERIFICATION_OUTPUT: output,
    });
    const preparationInputs = [...(c.source_inputs ?? c.inputs), c.script];
    const preparationBefore = await inputDigest(root, preparationInputs);
    if (c.prepare_argv) {
      receipt.build = await command(
        c.prepare_argv,
        cwd,
        env,
        path.join(dir, "prepare.stdout.log"),
        path.join(dir, "prepare.stderr.log"),
        PREPARE_TIMEOUT_MS,
      );
      if (
        receipt.build.exit_code !== 0 ||
        receipt.build.timed_out ||
        receipt.build.signal
      )
        throw Error("verification preparation failed");
    }
    receipt.preparation_input_digest = preparationBefore;
    receipt.preparation_input_stable = preparationBefore === await inputDigest(root, preparationInputs);
    if (!receipt.preparation_input_stable) throw Error("source inputs changed during verification preparation; suite not executed");
    await unlink(output).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    const before = await inputDigest(root, [...c.inputs, c.script]),
      log = path.join(dir, "stdout.log"),
      stderr = path.join(dir, "stderr.log");
    const result = await command(c.argv, cwd, env, log, stderr, c.timeout_ms);
    const after = await inputDigest(root, [...c.inputs, c.script]);
    receipt = {
      ...receipt,
      ...result,
      input_digest: before,
      input_stable: before === after,
    };
    let report = {};
    try {
      report = await read(output);
    } catch {}
    const artifacts = [];
    for (const p of [log, stderr, output])
      artifacts.push({
        path: path.relative(root, p),
        sha256: hash(await readFile(p)),
      });
    if (!report.artifacts?.length)
      throw Error("verification requires result artifacts");
    for (const relative of report.artifacts) {
      const p = await realpath(path.resolve(dir, relative));
      if (
        !p.startsWith((await realpath(dir)) + path.sep) ||
        !(await stat(p)).isFile()
      )
        throw Error("verification artifact escapes execution directory");
      const bytes = await readFile(p);
      if (!bytes.length) throw Error("empty verification artifact");
      artifacts.push({ path: path.relative(root, p), sha256: hash(bytes) });
    }
    const current = await loadSupervisedConfig(root, request.task_id),
      passed =
        result.exit_code === 0 &&
        !result.signal &&
        !result.timed_out &&
        before === after &&
        c.criteria.every((k) => report.checks?.[k] === true) &&
        current?.sha256 === request.config_sha256;
    receipt = {
      ...receipt,
      status: passed ? "passed" : "failed",
      ...result,
      input_digest: before,
      input_stable: before === after,
      checks: report.checks ?? {},
      log: path.relative(root, log),
      artifacts,
      finished_at: new Date().toISOString(),
    };
  } catch (e) {
    receipt = {
      ...receipt,
      status: "failed",
      error: e.message,
      finished_at: new Date().toISOString(),
    };
  }
  await atomic(receiptFile, receipt);
  return receipt;
}
