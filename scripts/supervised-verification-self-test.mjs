import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import {
  supervisedStatus,
  loadSupervisedConfig,
  executeSupervisedVerification,
} from "../lib/supervised-verification.mjs";
const sha = (b) => createHash("sha256").update(b).digest("hex");
async function fixture(exit = 0) {
  const root = await mkdtemp(path.join(os.tmpdir(), "owned-suite-"));
  for (const d of [
    "configs/loops/verifications",
    "app",
    "runtime/loops/verifications/fixture/attempt",
  ])
    await mkdir(path.join(root, d), { recursive: true });
  await writeFile(path.join(root, "app/source.js"), "input");
  await writeFile(
    path.join(root, "app/check.mjs"),
    `import{writeFile}from'node:fs/promises';await writeFile(process.env.LOOP_VERIFICATION_DIR+'/artifact.txt','real artifact');await writeFile(process.env.LOOP_VERIFICATION_OUTPUT,JSON.stringify({checks:{'suite.full':true},artifacts:['artifact.txt']}));console.log('EXIT=0');process.exit(${exit});`,
  );
  const config = {
    task_id: "fixture",
    cwd: "app",
    argv: ["$NODE", "check.mjs"],
    script: "app/check.mjs",
    script_sha256: sha(await readFile(path.join(root, "app/check.mjs"))),
    inputs: ["app"],
    batches: ["flow"],
    criteria: ["suite.full"],
    timeout_ms: 1000,
  };
  const cfg = path.join(root, "configs/loops/verifications/fixture.json");
  await writeFile(cfg, JSON.stringify(config));
  const receipt = path.join(
    root,
    "runtime/loops/verifications/fixture/attempt/receipt.json",
  );
  await writeFile(
    receipt,
    JSON.stringify({
      root,
      task_id: "fixture",
      unit: null, // No live unit is claimed by this non-launching fixture.
      started_at: new Date().toISOString(),
      deadline_at: new Date(Date.now() + 60000).toISOString(),
      config,
      config_sha256: sha(await readFile(cfg)),
      dir: path.dirname(receipt),
      receipt,
      status: "running",
    }),
  );
  await writeFile(
    path.join(root, "runtime/loops/verifications/fixture/latest.json"),
    JSON.stringify({ receipt: path.relative(root, receipt) }),
  );
  return { root, receipt };
}
test("missing/running is never success; unrelated tasks opt out", async () => {
  const { root } = await fixture();
  assert.equal((await supervisedStatus(root, "fixture")).ok, false);
  assert.equal((await supervisedStatus(root, "fixture")).status, "running");
  assert.equal((await supervisedStatus(root, "fixture")).wait_verified, false, "unknown process state never grants a continuation wait exemption");
  assert.equal((await supervisedStatus(root, "other")).enabled, false);
});
test("actual nonzero exit defeats printed green output", async () => {
  const { root, receipt } = await fixture(7);
  const r = await executeSupervisedVerification(receipt);
  assert.equal(r.exit_code, 7);
  assert.equal(r.status, "failed");
  assert.equal((await supervisedStatus(root, "fixture")).ok, false);
  assert.match(
    await readFile(path.join(path.dirname(receipt), "stdout.log"), "utf8"),
    /EXIT=7\s*$/,
  );
});
test("real successful execution bound to source and artifacts", async () => {
  const { root, receipt } = await fixture();
  const r = await executeSupervisedVerification(receipt);
  assert.equal(r.exit_code, 0);
  assert.equal(r.argv[0], process.execPath);
  assert.equal((await supervisedStatus(root, "fixture")).ok, true);
  await writeFile(path.join(root, "app/source.js"), "new input");
  assert.equal((await supervisedStatus(root, "fixture")).ok, false);
});
test("artifact mutation and policy changes invalidate pass", async () => {
  const { root, receipt } = await fixture();
  assert.ok((await loadSupervisedConfig(root, "fixture")).sha256);
  const r = await executeSupervisedVerification(receipt);
  await writeFile(path.join(root, r.artifacts[0].path), "EXIT=0");
  assert.equal((await supervisedStatus(root, "fixture")).ok, false);
  assert.equal(
    (await supervisedStatus(root, "fixture", { expectedPolicySha256: "wrong" }))
      .status,
    "policy_changed",
  );
});
async function repin(root, receipt) {
  const cfile = path.join(root, "configs/loops/verifications/fixture.json"),
    req = JSON.parse(await readFile(receipt));
  req.config.script_sha256 = sha(
    await readFile(path.join(root, req.config.script)),
  );
  await writeFile(cfile, JSON.stringify(req.config));
  req.config_sha256 = sha(await readFile(cfile));
  await writeFile(receipt, JSON.stringify(req));
}
test("zero exit without report fails and keeps actual exit code", async () => {
  const { root, receipt } = await fixture();
  await writeFile(path.join(root, "app/check.mjs"), "console.log('passed')");
  await repin(root, receipt);
  const r = await executeSupervisedVerification(receipt);
  assert.equal(r.status, "failed");
  assert.equal(r.exit_code, 0);
  assert.equal((await supervisedStatus(root, "fixture")).ok, false);
});
test("bounded timeout is not success", async () => {
  const { receipt } = await fixture();
  const req = JSON.parse(await readFile(receipt));
  await writeFile(
    path.join(req.root, "app/check.mjs"),
    "setInterval(()=>{},1000)",
  );
  const cfile = path.join(req.root, "configs/loops/verifications/fixture.json");
  req.config.timeout_ms = 50;
  await writeFile(cfile, JSON.stringify(req.config));
  req.config_sha256 = sha(await readFile(cfile));
  await writeFile(receipt, JSON.stringify(req));
  await repin(req.root, receipt);
  const r = await executeSupervisedVerification(receipt);
  assert.equal(r.status, "failed");
  assert.equal(r.timed_out, true);
});

test("execution uses pinned registered policy rather than a changed request copy", async () => {
  const { root, receipt } = await fixture();
  const req = JSON.parse(await readFile(receipt));
  req.config.argv = ["$NODE", "-e", "process.exit(7)"];
  await writeFile(receipt, JSON.stringify(req));
  const r = await executeSupervisedVerification(receipt);
  assert.equal(r.status, "passed");
  assert.equal(r.argv[1], "check.mjs");
  assert.equal((await supervisedStatus(root, "fixture")).ok, true);
});


test("source changes during preparation abort before any suite execution",async()=>{
 const {root,receipt}=await fixture();const request=JSON.parse(await readFile(receipt)),cfg=path.join(root,'configs/loops/verifications/fixture.json');request.config.prepare_argv=['$NODE','-e',"require('fs').writeFileSync('source.js','changed during preparation')"];await writeFile(cfg,JSON.stringify(request.config));request.config_sha256=sha(await readFile(cfg));await writeFile(receipt,JSON.stringify(request));const r=await executeSupervisedVerification(receipt);assert.equal(r.status,'failed');assert.equal(r.preparation_input_stable,false);assert.match(r.error,/source inputs changed/);await assert.rejects(readFile(path.join(path.dirname(receipt),'stdout.log')));
});
test("explicit generated outputs do not excuse writes to declared source inputs",async()=>{
 const {root,receipt}=await fixture();const request=JSON.parse(await readFile(receipt)),cfg=path.join(root,'configs/loops/verifications/fixture.json');await writeFile(path.join(root,'app/dist.js'),'old build');request.config.inputs=['app/source.js','app/check.mjs','app/dist.js'];request.config.source_inputs=['app/source.js','app/check.mjs'];request.config.prepare_argv=['$NODE','-e',"require('fs').writeFileSync('dist.js','fresh build')"];await writeFile(cfg,JSON.stringify(request.config));request.config_sha256=sha(await readFile(cfg));await writeFile(receipt,JSON.stringify(request));const r=await executeSupervisedVerification(receipt);assert.equal(r.status,'passed');assert.equal(r.preparation_input_stable,true);request.config.source_inputs=['not-declared'];await writeFile(cfg,JSON.stringify(request.config));await assert.rejects(loadSupervisedConfig(root,'fixture'),/subset/);
});
test("a run launched by startSupervisedVerification can be waited on while its inputs are unchanged", async (t) => {
  const { chmod, rm } = await import("node:fs/promises");
  const { startSupervisedVerification } = await import("../lib/supervised-verification.mjs");
  const root = await mkdtemp(path.join(os.tmpdir(), "owned-launch-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const d of ["configs/loops/verifications", "app", "bin"]) await mkdir(path.join(root, d), { recursive: true });
  await writeFile(path.join(root, "app/source.js"), "input");
  await writeFile(path.join(root, "app/check.mjs"), "process.exit(0)");
  const config = { task_id: "launched", cwd: "app", argv: ["$NODE", "check.mjs"], script: "app/check.mjs", script_sha256: sha(await readFile(path.join(root, "app/check.mjs"))), inputs: ["app"], batches: ["flow"], criteria: ["suite.full"], timeout_ms: 60000 };
  await writeFile(path.join(root, "configs/loops/verifications/launched.json"), JSON.stringify(config));
  // systemd stand-ins: the unit starts and stays active.
  await writeFile(path.join(root, "bin/systemd-run"), "#!/bin/sh\nexit 0\n");
  await writeFile(path.join(root, "bin/systemctl"), "#!/bin/sh\necho active\nexit 0\n");
  await chmod(path.join(root, "bin/systemd-run"), 0o755); await chmod(path.join(root, "bin/systemctl"), 0o755);
  const previous = process.env.PATH; process.env.PATH = path.join(root, "bin") + path.delimiter + previous;
  t.after(() => { process.env.PATH = previous; });
  const started = await startSupervisedVerification(root, "launched");
  assert.equal(started.status, "running");
  const status = await supervisedStatus(root, "launched");
  assert.equal(status.wait_verified, true, JSON.stringify(status));
  await writeFile(path.join(root, "app/source.js"), "changed");
  assert.equal((await supervisedStatus(root, "launched")).wait_verified, false, "changed inputs end the wait");
});
test("a build step that rewrites built inputs does not end the wait; a source change does", async (t) => {
  const { chmod, rm } = await import("node:fs/promises");
  const { startSupervisedVerification } = await import("../lib/supervised-verification.mjs");
  const root = await mkdtemp(path.join(os.tmpdir(), "owned-build-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const d of ["configs/loops/verifications", "app/src", "app/dist", "bin"]) await mkdir(path.join(root, d), { recursive: true });
  await writeFile(path.join(root, "app/src/a.js"), "source");
  await writeFile(path.join(root, "app/dist/a.js"), "old build");
  await writeFile(path.join(root, "app/check.mjs"), "process.exit(0)");
  const config = { task_id: "built", cwd: "app", argv: ["$NODE", "check.mjs"], prepare_argv: ["$NODE", "check.mjs"], script: "app/check.mjs", script_sha256: sha(await readFile(path.join(root, "app/check.mjs"))), inputs: ["app/src", "app/dist"], source_inputs: ["app/src"], batches: ["flow"], criteria: ["suite.full"], timeout_ms: 60000 };
  await writeFile(path.join(root, "configs/loops/verifications/built.json"), JSON.stringify(config));
  await writeFile(path.join(root, "bin/systemd-run"), "#!/bin/sh\nexit 0\n");
  await writeFile(path.join(root, "bin/systemctl"), "#!/bin/sh\necho active\nexit 0\n");
  await chmod(path.join(root, "bin/systemd-run"), 0o755); await chmod(path.join(root, "bin/systemctl"), 0o755);
  const previous = process.env.PATH; process.env.PATH = path.join(root, "bin") + path.delimiter + previous;
  t.after(() => { process.env.PATH = previous; });
  await startSupervisedVerification(root, "built");
  await writeFile(path.join(root, "app/dist/a.js"), "new build");
  assert.equal((await supervisedStatus(root, "built")).wait_verified, true, "the build rewriting dist keeps the wait");
  await writeFile(path.join(root, "app/src/a.js"), "edited source");
  assert.equal((await supervisedStatus(root, "built")).wait_verified, false);
});
