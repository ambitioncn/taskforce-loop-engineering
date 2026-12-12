// Runner-owned finite verification, independent of a worker/tool process lifetime.
import {
  readFile,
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
import { acquireFileMutex, releaseFileMutex } from "./file-mutex.mjs";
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
  try {
    return (await stat(path.join(base(root, id), "launch.lock"))).isDirectory();
  } catch {
    return false;
  }
}
// A receipt still saying "running" after its unit ended (systemd killed the
// executor outside command()) or after its deadline can never finish.
async function runningIsStale(root, id, receipt) {
  if (Date.now() > receiptDeadline(receipt)) return "deadline_passed";
  if (await launchInProgress(root, id)) return null;
  return (await unitState(receipt.unit)) === "gone" ? "unit_not_active" : null;
}
async function readLatestReceipt(root, id, c) {
  let pointer, receipt;
  try {
    pointer = await read(path.join(base(root, id), "latest.json"));
    receipt = await read(await inside(root, pointer.receipt));
  } catch {
    return null;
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
  let current = await readLatestReceipt(root, id, c);
  if (!current) return { enabled: true, ok: false, status: "missing" };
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
    if (!again) return { enabled: true, ok: false, status: "missing" };
    if (again.pointer.receipt !== current.pointer.receipt || again.receipt.status !== "running") {
      current = again;
      stale = !current.valid && current.receipt.status === "running" ? await runningIsStale(root, id, current.receipt) : null;
    }
  }
  const { pointer, receipt, valid } = current;
  return {
    enabled: true,
    ok: !!valid,
    status: valid
      ? "passed"
      : receipt.status === "running" && !stale
        ? "running"
        : "failed_or_stale",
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
export async function startSupervisedVerification(root, id) {
  const loaded = await loadSupervisedConfig(root, id);
  if (!loaded) throw Error("suite not configured");
  const prior = await supervisedStatus(root, id);
  if (prior.ok) return { ...prior, reused: true };
  if (prior.status === "running") {
    try {
      await exec("systemctl", ["--user", "is-active", "--quiet", prior.unit]);
      return { ...prior, reused: true };
    } catch {}
  }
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
      staleMs: LAUNCH_LOCK_STALE_MS,
      ownerlessStaleMs: LAUNCH_LOCK_STALE_MS,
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
      receipt = path.join(dir, "receipt.json");
    await mkdir(dir, { recursive: true });
    request = {
      root,
      task_id: id,
      unit,
      config_sha256: loaded.sha256,
      config: loaded.config,
      dir,
      receipt,
      started_at: new Date().toISOString(),
      status: "running",
      // The inputs as launched: a wait on this run is valid only while they
      // are unchanged (input_digest is recorded when the suite executes).
      // Only the source inputs: a build step (prepare_argv) rewrites built
      // inputs while the unit runs.
      launch_input_digest: await inputDigest(root, [...(loaded.config.source_inputs ?? loaded.config.inputs), loaded.config.script]),
    };
    request.deadline_at = new Date(
      Date.parse(request.started_at) +
        runtimeMaxSec(loaded.config) * 1000 +
        STALE_SLACK_MS,
    ).toISOString();
    await atomic(receipt, request);
    await atomic(path.join(base(root, id), "latest.json"), {
      receipt: path.relative(root, receipt),
    });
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
      receipt: path.relative(root, receipt),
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
  let receipt = { ...request };
  try {
    const registered = await loadSupervisedConfig(root, request.task_id);
    if (registered?.sha256 !== request.config_sha256)
      throw Error("policy changed before execution");
    const c = registered.config;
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
