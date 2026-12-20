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

async function sharedFixture(t) {
  const { chmod, rm } = await import("node:fs/promises");
  const { startSupervisedVerification } = await import("../lib/supervised-verification.mjs");
  const root = await mkdtemp(path.join(os.tmpdir(), "shared-suite-"));
  const previous = process.env.PATH;
  t.after(async () => {
    process.env.PATH = previous;
    await rm(root, { recursive: true, force: true });
  });
  const cfg = id => path.join(root, "configs/loops/verifications", id + ".json");
  await mkdir(path.dirname(cfg("one")), { recursive: true });
  await mkdir(path.join(root, "bin"));
  for (const cmd of ["systemctl", "systemd-run"]) {
    const file = path.join(root, "bin", cmd);
    await writeFile(file, cmd === "systemctl" ? "#!/bin/sh\necho active\n" :
      '#!/bin/sh\necho launch >> "' + root + '/launches"\n');
    await chmod(file, 0o755);
  }
  process.env.PATH = path.join(root, "bin") + path.delimiter + previous;
  const script = `import fs from "node:fs";
    fs.writeFileSync(process.env.LOOP_VERIFICATION_DIR+"/proof", "verified");
    fs.writeFileSync(process.env.LOOP_VERIFICATION_OUTPUT, JSON.stringify({
      artifacts:["proof"], checks:{ ok: fs.readFileSync(process.argv[2],"utf8") !== "bad" }
    }));`;
  await writeFile(path.join(root, "check.mjs"), script);
  const refs = [];
  for (const id of ["one", "two"]) {
    await writeFile(path.join(root, id), "good");
    const bytes = JSON.stringify({ task_id:id, shareable:true, cwd:".",
      argv:["$NODE","check.mjs",id], inputs:[id], script:"check.mjs",
      script_sha256:sha(script), batches:["flow"], criteria:["ok"], timeout_ms:5000 });
    await writeFile(cfg(id), bytes);
    refs.push({ id, policy_sha256:sha(bytes) });
  }
  const plan = (task_id, required_suites = refs) =>
    writeFile(cfg(task_id), JSON.stringify({ task_id, batches:["flow"], required_suites }));
  await plan("A"); await plan("B");
  return { root, cfg, plan, refs,
    count: async () => (await readFile(path.join(root,"launches"),"utf8")).trim().split("\n").length,
    start: id => startSupervisedVerification(root,id),
    run: state => executeSupervisedVerification(path.join(root,state.receipt)) };
}

test("two tasks share one running suite, reuse both proofs and rerun only changed inputs", async t => {
  const f = await sharedFixture(t);
  const a = await f.start("A");
  assert.equal(a.next_suite,"one");
  assert.equal(a.wait_verified,true);
  assert.equal((await f.start("B")).receipt,a.receipt);
  assert.equal(await f.count(),1);
  await f.run(a);
  const b = await f.start("B");
  assert.equal(b.next_suite,"two");
  assert.equal(b.ok,false);
  await f.run(b);
  for (const task of ["A","B"]) {
    const state = await f.start(task);
    assert.equal(state.ok,true);
    assert.deepEqual(state.suites.map(s => s.receipt),[a.receipt,b.receipt]);
  }
  assert.equal(await f.count(),2);
  await writeFile(path.join(f.root,"two"),"edit");
  const changed = await f.start("A");
  assert.equal(changed.next_suite,"two");
  assert.equal(changed.suites[0].receipt,a.receipt);
  await f.run(changed);
  assert.equal((await f.start("B")).ok,true);
  assert.equal(await f.count(),3);
  await writeFile(path.join(f.root,path.dirname(a.receipt),"proof"),"changed");
  assert.equal((await f.start("A")).status,"failed_or_stale");
  assert.equal(await f.count(),3);
});

test("failed evidence never starts a retry via another plan",async t => {
  const f = await sharedFixture(t);
  await writeFile(path.join(f.root,"one"),"bad");
  assert.equal((await f.run(await f.start("A"))).status,"failed");
  assert.equal((await f.start("B")).status,"failed_or_stale");
  assert.equal(await f.count(),1);
});

test("shared suite policy drift, opt-out and plan nesting cannot grant a pass", async t => {
  const f = await sharedFixture(t);
  const bytes = await readFile(f.cfg("one"),"utf8");
  await writeFile(f.cfg("one"),bytes+" ");
  assert.equal((await f.start("A")).status,"policy_changed");
  const privateBytes = JSON.stringify({...JSON.parse(bytes),shareable:false});
  await writeFile(f.cfg("one"),privateBytes);
  await f.plan("A",[{id:"one",policy_sha256:sha(privateBytes)}]);
  assert.equal((await f.start("A")).status,"policy_changed");
  await f.plan("B",[{id:"A",policy_sha256:sha(await readFile(f.cfg("A")))}]);
  assert.equal((await f.start("B")).status,"policy_changed");
  await f.plan("B",[]);
  await assert.rejects(f.start("B"),/invalid verification plan/);
});

test("concurrent plans cannot double launch",async t => {
  const f = await sharedFixture(t);
  const results = await Promise.allSettled([f.start("A"),f.start("B")]);
  assert.ok(results.some(r => r.value?.status === "running"));
  for (const r of results) if (r.status === "rejected") assert.match(r.reason.message,/launch already in progress/);
  assert.equal(await f.count(),1);
});

test("lost latest pointer recovers one native attempt without another launch", async t => {
  const { rename } = await import("node:fs/promises");
  const f = await sharedFixture(t);
  const a = await f.start("A");
  const pointer = path.join(f.root, "runtime/loops/verifications/one/latest.json");
  await rename(pointer, pointer + ".lost");
  const b = await f.start("B");
  assert.equal(b.receipt, a.receipt);
  assert.equal(b.wait_verified, true);
  assert.equal((await f.start("one")).unit, a.unit);
  assert.equal(await f.count(), 1);
  await f.run(a);
  assert.equal((await supervisedStatus(f.root, "one")).ok, true);
  await writeFile(pointer, "{broken");
  assert.equal((await f.start("one")).ok, false);
  assert.equal(await f.count(), 1);
});

test("ambiguous history cannot replay an earlier pass or launch a duplicate", async t => {
  const { rename } = await import("node:fs/promises");
  const f = await sharedFixture(t);
  await f.run(await f.start("one"));
  await writeFile(path.join(f.root, "one"), "changed");
  await f.start("one");
  const pointer = path.join(f.root, "runtime/loops/verifications/one/latest.json");
  await rename(pointer, pointer + ".lost");
  for (const id of ["A", "one"]) {
    const state = await f.start(id);
    assert.equal(state.status, "failed_or_stale");
    assert.equal(state.ok, false);
  }
  assert.equal(await f.count(), 2);
});

test("source-impact accepts a pinned union with all receipts and rejects unrelated inputs", async t => {
  const { beginSourceImpact, finishSourceImpact, requireSourceVerification } =
    await import("../lib/source-impact.mjs");
  const f = await sharedFixture(t);
  const scopes = { ui: { inputs: ["one", "two"], verification_task_id: "A" } };
  const unrelated = { ui: { inputs: ["other"], verification_task_id: "A" } };
  await writeFile(path.join(f.root, "other"), "old");
  const begin = (id, s) => beginSourceImpact(f.root, id, "flow", "run", s);
  const check = (id, s) => requireSourceVerification(f.root, id, "flow", s);
  const a = await begin("covered", scopes);
  const b = await begin("unrelated", unrelated);
  for (const name of ["one", "two", "other"]) await writeFile(path.join(f.root, name), "edit");
  await finishSourceImpact(f.root, a);
  await finishSourceImpact(f.root, b);
  const first = await f.start("A");
  await f.run(first);
  await assert.rejects(check("covered", scopes), /verification required/);
  const second = await f.start("A");
  await f.run(second);
  const rows = await check("covered", scopes);
  assert.deepEqual(rows.map(r => r.receipt), [first.receipt, second.receipt]);
  await assert.rejects(check("unrelated", unrelated), /does not cover/);
  await writeFile(path.join(f.root, "two"), "modified again");
  await assert.rejects(check("covered", scopes), /verification required/);
});

for (const newer of ["running", "failed"]) {
  test("index rollback cannot hide a newer " + newer + " attempt", async t => {
    const f = await sharedFixture(t);
    const index = path.join(f.root, "runtime/loops/verifications/one/latest.json");
    const src = path.join(f.root, "one");
    await f.run(await f.start("A"));
    await f.run(await f.start("B"));
    const old = await readFile(index);
    await writeFile(src, "bad");
    const next = await f.start("B");
    assert.equal(next.wait_verified, true);
    if (newer === "failed") {
      assert.equal((await f.run(next)).status, "failed");
      await writeFile(src, "good");
    }
    await writeFile(index, old);
    for (const id of ["A", "one"]) {
      const state = await f.start(id);
      assert.equal(state.ok, false);
      assert.equal(state.status, "failed_or_stale");
    }
    assert.equal(await f.count(), 3);
  });
}

test("deadline ends waiting, not ownership: retry only after confirmed exit", async t => {
  const f = await sharedFixture(t);
  const a = await f.start("A");
  const file = path.join(f.root, a.receipt);
  const r = JSON.parse(await readFile(file));
  r.deadline_at = new Date(Date.now() - 5000).toISOString();
  await writeFile(file, JSON.stringify(r));
  const ctl = path.join(f.root, "bin/systemctl");
  for (const command of ["echo active", "exit 1"]) {
    await writeFile(ctl, "#!/bin/sh\n" + command + "\n");
    for (const id of ["B", "one"]) {
      const status = await f.start(id);
      assert.equal(status.status, "failed_or_stale");
      assert.equal(status.wait_verified, false);
      assert.equal(await f.count(), 1);
    }
  }
  await writeFile(ctl, "#!/bin/sh\necho inactive\nexit 3\n");
  assert.equal((await f.start("A")).status, "failed_or_stale");
  assert.equal((await f.start("one")).status, "running");
  assert.equal(await f.count(), 2);
});

for (const boundary of ["plan", "source-impact"]) {
  test(boundary + " cannot combine an obsolete pass with a later success", async t => {
    const { default: fs } = await import("node:fs/promises");
    const { syncBuiltinESMExports } = await import("node:module");
    const { beginSourceImpact, finishSourceImpact, requireSourceVerification } =
      await import("../lib/source-impact.mjs");
    const f = await sharedFixture(t);
    const scopes = { web: { inputs: ["one", "two"], verification_task_id: "A" } };
    const source = path.join(f.root, "one");
    if (boundary === "source-impact") {
      await writeFile(source, "baseline");
      const record = await beginSourceImpact(f.root, "covered", "flow", "run", scopes);
      await writeFile(source, "good");
      await finishSourceImpact(f.root, record);
    }
    assert.equal((await f.run(await f.start("one"))).status, "passed");
    const second = await f.start("two");

    // Interleave real attempts at the second index read, without timing sleeps.
    // Restore the input bytes so only the first suite's new failure exposes the race.
    const original = fs.readFile;
    const index = path.join(f.root, "runtime/loops/verifications/two/latest.json");
    let fired = false;
    try {
      fs.readFile = async (file, ...args) => {
        if (!fired && file === index) {
          fired = true;
          await writeFile(source, "bad");
          assert.equal((await f.run(await f.start("one"))).status, "failed");
          await writeFile(source, "good");
          assert.equal((await f.run(second)).status, "passed");
        }
        return original(file, ...args);
      };
      syncBuiltinESMExports();
      if (boundary === "plan") {
        assert.equal((await supervisedStatus(f.root, "A")).ok, false);
      } else {
        await assert.rejects(
          requireSourceVerification(f.root, "covered", "flow", scopes),
          /verification required/,
        );
      }
    } finally {
      fs.readFile = original;
      syncBuiltinESMExports();
    }
    assert.equal(fired, true);
    assert.equal((await supervisedStatus(f.root, "one")).attempt_status, "failed");
    assert.equal((await supervisedStatus(f.root, "two")).ok, true);
  });
}

test("explicit retry recovers a dead launcher after publishing the running receipt", async t => {
  const f = await sharedFixture(t);
  const old = await f.start("one");
  const lock = path.join(f.root, "runtime/loops/verifications/one/launch.lock");
  await mkdir(lock);
  const owner = pid => writeFile(path.join(lock, "owner.json"), JSON.stringify({ pid, host: os.hostname() }));
  await writeFile(path.join(f.root, "bin/systemctl"), "#!/bin/sh\necho inactive\nexit 3\n");
  await owner(process.pid);
  assert.equal((await f.start("one")).receipt, old.receipt);
  await owner(99999999);
  const next = await f.start("one");
  assert.notEqual(next.receipt, old.receipt);
  assert.equal(await f.count(), 2);

  // A reclaimer can die after removing launch.lock but before releasing its guard.
  await mkdir(lock + ".reclaim");
  const recovered = await f.start("one");
  assert.equal(recovered.status, "running");
  assert.notEqual(recovered.receipt, next.receipt);
  assert.equal(await f.count(), 3);
});

test("a shared wait follows its receipt when another plan starts an earlier suite", async t => {
  const { enqueueTask, runQueueOnce } = await import("../lib/core.mjs");
  const f = await sharedFixture(t);
  const { root } = f;
  const { task } = await enqueueTask(root, {
    queue: "q", title: "local stages", task: "Implement local stages", taskScope: "scoped_task",
  });
  const worker = path.join(root, "worker.mjs");
  await writeFile(worker, `
    import { readFile, writeFile } from "node:fs/promises";
    const s = JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE)).checkpoint_schema;
    await writeFile("calls", String(Number(await readFile("calls", "utf8").catch(() => 0)) + 1));
    await writeFile(process.env.LOOP_CHECKPOINTS_DIR + "/" + s.checkpoint_id + ".json", JSON.stringify({
      ...s, loop_run_id: process.env.LOOP_RUN_ID, sequence: Number(s.checkpoint_id.slice(2)),
      created_at: new Date().toISOString(), summary: "verified stage", verification: ["stage " + s.checkpoint_id],
      blockers: [], risks: [], status: "in_progress", files_changed: [],
      verification_wait: JSON.parse(await readFile("ticket.json")),
    }));`);
  const options = { queue: "q", dispatcher: `node '${worker}'`, checkpointPollMs: 0, progressHeartbeatMs: 0 };
  const tick = async () => (await runQueueOnce(root, options)).status;
  await f.plan(task.id);
  await f.plan("B", [f.refs[1]]);
  await f.plan("C", [f.refs[0]]);
  const second = await f.start("B");
  await writeFile(path.join(root, "ticket.json"), JSON.stringify({ receipt: second.receipt }));
  assert.equal(await tick(), "project_in_progress");
  assert.equal(await tick(), "verification_wait");
  await f.start("C");
  assert.equal((await supervisedStatus(root, task.id)).next_suite, "one");
  assert.equal(await tick(), "verification_wait");
  assert.equal(await readFile(path.join(root, "calls"), "utf8"), "1");
  await f.run(second);
  await tick();
  assert.equal(await readFile(path.join(root, "calls"), "utf8"), "2");
});

async function outcomeFixture(f, scopes, policy = null) {
  const { stat } = await import("node:fs/promises");
  const { setTimeout: sleep } = await import("node:timers/promises");
  const { verifyOutcomeBoundary, outcomeCheckpointGate } = await import("../lib/business-outcomes.mjs");
  const at = (...names) => path.join(f.root, ...names);
  // Keep the validator in flight while a real, newer attempt fails.
  const validator = `
    import { existsSync, writeFileSync } from "node:fs";
    import { setTimeout as sleep } from "node:timers/promises";
    writeFileSync("started", "1");
    while (!existsSync("resume")) await sleep(10);
    writeFileSync(process.env.LOOP_OUTCOME_DIR + "/out", "valid");
    writeFileSync(process.env.LOOP_OUTCOME_OUTPUT, JSON.stringify({ checks: { ok: true }, artifacts: ["out"] }));`;
  await writeFile(at("validator.mjs"), validator);
  await writeFile(at("terminal.json"), '{"terminalState":{"accepted":false}}');
  await writeFile(at("backlog.json"), '{"items":[]}');
  const batch = {
    id: "flow", criteria: ["ok"],
    steps: [{
      id: "check", script: "validator.mjs", script_sha256: sha(validator),
      argv: ["$NODE", "validator.mjs"], cwd: ".", timeout_ms: 15000,
    }],
  };
  const config = JSON.stringify({
    task_id: "covered", mode: "enforce", inputs: ["one", "two"], verification_scopes: scopes,
    source_refs: { terminal: "terminal.json", backlog: "backlog.json" }, batches: [batch],
  });
  await mkdir(at("configs/loops/outcomes"), { recursive: true });
  await writeFile(at("configs/loops/outcomes/covered.json"), config);
  const cp = {
    task_id: "covered", loop_run_id: "run", sequence: 1, status: "ready_for_acceptance",
    delivery: { kind: "business", batch_id: "flow" },
  };
  const bytes = JSON.stringify(cp);
  await mkdir(at("task/checkpoints"), { recursive: true });
  await writeFile(at("task/checkpoints/cp1.json"), bytes);
  const verify = () => verifyOutcomeBoundary(f.root, at("task"), "covered", "run", batch, sha(config), policy);
  const gate = () => outcomeCheckpointGate(f.root, "covered", cp, bytes);
  const proof = at("runtime/loops/business-outcomes/covered/acceptance", sha(bytes) + ".json");
  const waitForStart = async () => {
    const until = Date.now() + 10000;
    while (!await stat(at("started")).catch(() => null)) {
      if (Date.now() > until) throw Error("validator did not start");
      await sleep(10);
    }
  };
  return { verify, gate, proof, waitForStart, resume: () => writeFile(at("resume"), "1") };
}

for (const [kind, suite] of [["native suite", "one"], ["shared plan", "A"]]) {
  test("acceptance rejects source evidence superseded during outcome execution: " + kind, async t => {
    const { stat } = await import("node:fs/promises");
    const { beginSourceImpact, finishSourceImpact, requireSourceVerification } =
      await import("../lib/source-impact.mjs");
    const f = await sharedFixture(t);
    const at = (...names) => path.join(f.root, ...names);
    const scopes = { src: { inputs: ["one"], verification_task_id: suite } };
    const impact = await beginSourceImpact(f.root, "covered", "flow", "run", scopes);
    await writeFile(at("one"), "edited");
    await finishSourceImpact(f.root, impact);
    const old = await f.start("one");
    assert.equal((await f.run(old)).status, "passed");
    if (suite === "A") assert.equal((await f.run(await f.start("two"))).status, "passed");
    const sources = () => requireSourceVerification(f.root, "covered", "flow", scopes);
    assert.equal((await sources())[0].receipt, old.receipt);

    const { verify, gate, proof, waitForStart, resume } = await outcomeFixture(f, scopes);
    const result = verify().then(() => null, error => error);
    try {
      await waitForStart();
      await writeFile(at("one"), "bad");
      assert.equal((await f.run(await f.start("one"))).status, "failed");
      await writeFile(at("one"), "edited");
      await assert.rejects(sources(), /verification required/);
    } finally {
      await resume();
    }
    assert.match((await result)?.message ?? "", /source-impact verification required/);
    await assert.rejects(stat(proof), { code: "ENOENT" });
    assert.equal((await gate()).ok, false);

    const retry = await f.start("one");
    assert.equal((await f.run(retry)).status, "passed");
    await verify();
    assert.equal((await gate()).ok, true);
    assert.equal(JSON.parse(await readFile(proof)).source_verification[0].receipt, retry.receipt);
  });
}

test("an input lost before the first receipt is published permits an explicit retry", async t => {
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = await sharedFixture(t);
  const base = path.join(f.root, "runtime/loops/verifications/one");
  const original = fs.mkdir;
  let removed = false;
  try {
    // Drop the input after the launch checks and before the launch digest.
    fs.mkdir = async (dir, ...args) => {
      const result = await original(dir, ...args);
      if (!removed && dir.startsWith(base + path.sep) && /^\d{4}-/.test(path.basename(dir))) {
        removed = true;
        await fs.unlink(path.join(f.root, "one"));
      }
      return result;
    };
    syncBuiltinESMExports();
    await assert.rejects(f.start("one"), { code: "ENOENT" });
  } finally {
    fs.mkdir = original;
    syncBuiltinESMExports();
  }
  assert.equal(removed, true);
  await assert.rejects(fs.stat(path.join(f.root, "launches")), { code: "ENOENT" });
  await writeFile(path.join(f.root, "one"), "good");
  const retry = await f.start("one");
  assert.equal(retry.status, "running");
  assert.equal(await f.count(), 1);
  assert.equal((await f.run(retry)).status, "passed");
  assert.equal((await supervisedStatus(f.root, "one")).ok, true);
});

for (const taskKind of ["native", "shared"]) for (const sourceKind of ["native", "shared"]) {
  test(`acceptance requires overlapping evidence (task=${taskKind}, source=${sourceKind})`, async t => {
    const { default: fs } = await import("node:fs/promises");
    const { syncBuiltinESMExports } = await import("node:module");
    const { beginSourceImpact, finishSourceImpact } = await import("../lib/source-impact.mjs");
    const f = await sharedFixture(t);
    const at = name => path.join(f.root, name);
    const taskLeaf = taskKind === "shared" ? "one" : "covered";
    if (taskKind === "shared") await f.plan("covered", [f.refs[0]]);
    else {
      const native = JSON.parse(await readFile(f.cfg("one")));
      await writeFile(f.cfg("covered"), JSON.stringify({ ...native, task_id: "covered" }));
    }
    if (sourceKind === "shared") await f.plan("B", [f.refs[1]]);
    const scopes = { src: { inputs: ["two"], verification_task_id: sourceKind === "shared" ? "B" : "two" } };
    const impact = await beginSourceImpact(f.root, "covered", "flow", "run", scopes);
    await writeFile(at("two"), "edited");
    await finishSourceImpact(f.root, impact);
    const run = async (id, status) => {
      const attempt = await f.start(id);
      assert.equal((await f.run(attempt)).status, status);
      return attempt.receipt;
    };
    await run("two", "passed");
    const policy = sha(await readFile(f.cfg("covered")));
    const { verify, gate, proof, waitForStart, resume } = await outcomeFixture(f, scopes, policy);
    const original = fs.readFile;
    let switched = false;
    const result = verify().then(() => null, error => error);
    try {
      await waitForStart();
      // Supersede the source pass before the task passes.
      await writeFile(at("two"), "bad");
      await run("two", "failed");
      await writeFile(at("two"), "edited");
      await run(taskLeaf, "passed");
      // Supersede the task pass before restoring the source pass. Neither
      // the inputs nor either suite in isolation reveal the mixed snapshot.
      fs.readFile = async (file, ...args) => {
        if (!switched && file === at("runtime/loops/verifications/two/latest.json")) {
          switched = true;
          await writeFile(at("one"), "bad");
          await run(taskLeaf, "failed");
          await writeFile(at("one"), "good");
          await run("two", "passed");
        }
        return original(file, ...args);
      };
      syncBuiltinESMExports();
      await resume();
      assert.match((await result)?.message ?? "", /verification_required|evidence changed/);
    } finally {
      fs.readFile = original;
      syncBuiltinESMExports();
    }
    assert.equal(switched, true);
    await assert.rejects(fs.stat(proof), { code: "ENOENT" });
    assert.equal((await gate()).ok, false);
    const retry = await run(taskLeaf, "passed");
    await verify();
    assert.equal((await gate()).ok, true);
    const saved = JSON.parse(await readFile(proof));
    assert.equal(saved.supervised_suites?.[0].receipt ?? saved.supervised_receipt, retry);
    assert.equal(saved.source_verification[0].receipt, (await supervisedStatus(f.root, "two")).receipt);
  });
}

test("explicit retry after an interrupted second index publication", async t => {
  const { default: fs } = await import("node:fs/promises");
  const { syncBuiltinESMExports } = await import("node:module");
  const f = await sharedFixture(t);
  const index = path.join(f.root, "runtime/loops/verifications/one/latest.json");
  assert.equal((await f.run(await f.start("one"))).status, "passed");
  const old = await readFile(index);
  await writeFile(path.join(f.root, "one"), "edit");
  const rename = fs.rename;
  try {
    fs.rename = async (from, to) => {
      if (to === index) throw Object.assign(Error("index update interrupted"), { code: "EIO" });
      return rename(from, to);
    };
    syncBuiltinESMExports();
    await assert.rejects(f.start("one"), { code: "EIO" });
  } finally {
    fs.rename = rename;
    syncBuiltinESMExports();
  }
  assert.deepEqual(await readFile(index), old);
  const marker = path.join(path.dirname(index), "pending-index.json");
  const pending = JSON.parse(await readFile(marker));
  await assert.rejects(f.run(pending), /launch was not committed/);
  await writeFile(marker, JSON.stringify({ ...pending, request_sha256: "0".repeat(64) }));
  assert.equal((await f.start("one")).stale_reason, "unresolved_receipt_index");
  await writeFile(marker, JSON.stringify(pending));
  await writeFile(path.join(f.root, "one"), "good");
  assert.equal((await f.start("A")).ok, false);
  assert.equal(await f.count(), 1);
  const retry = await f.start("one");
  assert.equal(retry.status, "running");
  assert.equal(await f.count(), 2);
  assert.equal((await f.run(retry)).status, "passed");
  assert.equal((await supervisedStatus(f.root, "one")).ok, true);
  await writeFile(index, old);
  assert.equal((await f.start("one")).stale_reason, "unresolved_receipt_index");
  assert.equal(await f.count(), 2);
});
