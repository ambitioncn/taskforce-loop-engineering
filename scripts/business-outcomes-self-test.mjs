import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, unlink } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";
import {
  inputDigest,
  verifyOutcomes,
  outcomeStatus,
  projectLedger,
  requireOutcomeReceipt,
  checkOutcomeRun,
  loadOutcomeConfig,
} from "../lib/business-outcomes.mjs";
import { checkpointSnapshot, checkpointTransaction, admitCheckpointAuthority, publishCheckpointFile } from "../lib/checkpoint-transaction.mjs";
async function publishFixture(file, checkpoint) {
  const dir = path.dirname(file);
  const before = await checkpointSnapshot(dir);
  // A fixture replacement models a new admission, not an uncontrolled overwrite.
  const authority = { generation: (before?.value?.authority?.generation ?? 0) + 1, attempt: 1, checkpointId: checkpoint.checkpoint_id ?? "current" };
  const cleared = await checkpointTransaction(dir, before?.revision ?? null, current => ({ ...current, publications: {} }));
  const admitted = await admitCheckpointAuthority(dir, cleared.revision, authority);
  await publishCheckpointFile(file, { ...authority, revision: admitted.revision }, { ...checkpoint, checkpoint_id: authority.checkpointId, generation: authority.generation, attempt: authority.attempt });
}
const workerPublisher = `import {publishCheckpointFile} from ${JSON.stringify(new URL("../lib/checkpoint-transaction.mjs", import.meta.url).href)};
async function publishWorker(file, bytes) { const e=process.env; const authority={revision:e.LOOP_CHECKPOINT_REVISION,generation:Number(e.LOOP_CHECKPOINT_GENERATION),attempt:Number(e.LOOP_CHECKPOINT_ATTEMPT),checkpointId:e.LOOP_CHECKPOINT_ID}; await publishCheckpointFile(file,authority,{...JSON.parse(bytes),checkpoint_id:authority.checkpointId,generation:authority.generation,attempt:authority.attempt}); }
`;
const id = "fixture";
async function fixture(script) {
  const root = await mkdtemp(path.join(os.tmpdir(), "outcomes-"));
  for (const d of ["configs/loops/outcomes", "sources", "src"])
    await mkdir(path.join(root, d), { recursive: true });
  await writeFile(
    path.join(root, "sources/terminal.json"),
    JSON.stringify({ terminalState: { accepted: false } }),
  );
  await writeFile(
    path.join(root, "sources/backlog.json"),
    JSON.stringify({
      items: [{ id: "original-required", required: true, status: "planned" }],
    }),
  );
  await writeFile(
    path.join(root, "sources/increment.json"),
    JSON.stringify({ acceptance: [{ id: "AC-original", status: "partial" }] }),
  );
  await writeFile(path.join(root, "src/app.js"), "version1");
  await writeFile(
    path.join(root, "validator.mjs"),
    script ??
      `import {writeFile} from 'node:fs/promises';await writeFile(process.env.LOOP_OUTCOME_DIR+'/artifact.bin','actual output');await writeFile(process.env.LOOP_OUTCOME_OUTPUT,JSON.stringify({checks:{'criterion.pdf':true},artifacts:['artifact.bin']}));`,
  );
  const config = {
    task_id: id,
    inputs: ["src"],
    source_refs: {
      terminal: "sources/terminal.json",
      backlog: "sources/backlog.json",
      increment: "sources/increment.json",
    },
    batches: [
      {
        id: "flow",
        criteria: ["criterion.pdf"],
        steps: [
          {
            id: "real",
            script: "validator.mjs",
            script_sha256: createHash("sha256")
              .update(await readFile(path.join(root, "validator.mjs")))
              .digest("hex"),
            argv: ["$NODE", path.join(root, "validator.mjs")],
            cwd: "src",
            timeout_ms: 2000,
          },
        ],
      },
    ],
  };
  await writeFile(
    path.join(root, "configs/loops/outcomes/fixture.json"),
    JSON.stringify(config),
  );
  return { root, config };
}
test("arbitrary nonempty evidence and renamed milestone cannot close a criterion without executed receipt", async () => {
  const { root } = await fixture();
  await assert.rejects(requireOutcomeReceipt(root, id, "flow"), /unverified/);
  assert.equal((await outcomeStatus(root, id, "flow")).ok, false);
});
test("actual command, artifact digest and criterion receipt generated; exact same inputs reusable", async () => {
  const { root } = await fixture();
  const first = await verifyOutcomes(root, id, "flow");
  assert.equal(first.ok, true);
  const receipt = JSON.parse(
    await readFile(path.join(root, first.receipt), "utf8"),
  );
  assert.equal(receipt.steps[0].exit_code, 0);
  assert.equal(receipt.checks["criterion.pdf"], true);
  assert.ok(receipt.artifacts[0].sha256);
  assert.equal((await verifyOutcomes(root, id, "flow")).reused, true);
});
test("changed input invalidates receipt; same business criterion not new completion from rename", async () => {
  const { root } = await fixture();
  await verifyOutcomes(root, id, "flow");
  await writeFile(path.join(root, "src/app.js"), "version2");
  assert.equal((await outcomeStatus(root, id, "flow")).ok, false);
  assert.equal((await verifyOutcomes(root, id, "flow")).ok, true);
  const state = JSON.parse(
    await readFile(
      path.join(root, "runtime/loops/business-outcomes/fixture/ledger.json"),
      "utf8",
    ),
  );
  assert.deepEqual(Object.keys(state.criteria), ["criterion.pdf"]);
});
test("exit failure cannot be repaired by forged EXIT=0 stdout", async () => {
  const { root } = await fixture(`console.log('EXIT=0');process.exit(7);`);
  assert.equal((await verifyOutcomes(root, id, "flow")).ok, false);
});
test("exit zero without actual criterion result or artifacts fails closed", async () => {
  for (const code of [
    "console.log('done')",
    `import {writeFile} from 'node:fs/promises';await writeFile(process.env.LOOP_OUTCOME_OUTPUT,JSON.stringify({checks:{'criterion.pdf':true},artifacts:[]}));`,
  ]) {
    const { root } = await fixture(code);
    assert.equal((await verifyOutcomes(root, id, "flow")).ok, false);
  }
});
test("artifact tampering invalidates receipt", async () => {
  const { root } = await fixture();
  const r = await verifyOutcomes(root, id, "flow");
  const receipt = JSON.parse(
    await readFile(path.join(root, r.receipt), "utf8"),
  );
  await writeFile(path.join(root, receipt.artifacts[0].path), "tampered");
  assert.equal((await outcomeStatus(root, id, "flow")).ok, false);
});
test("validator edits cannot self-approve against old registration", async () => {
  const { root } = await fixture();
  await writeFile(path.join(root, "validator.mjs"), "console.log('fake')");
  await assert.rejects(verifyOutcomes(root, id, "flow"), /validator changed/);
});
test("zero product edits can close registered necessary verification; original full scope stays unmet", async () => {
  const { root, config } = await fixture();
  assert.equal((await verifyOutcomes(root, id, "flow")).ok, true);
  const state = JSON.parse(
    await readFile(
      path.join(root, "runtime/loops/business-outcomes/fixture/ledger.json"),
      "utf8",
    ),
  );
  assert.equal(state.status, "in_progress");
  assert.ok(state.unmet.includes("original-required"));
  assert.ok(state.unmet.includes("AC-original"));
  assert.equal(state.criteria["criterion.pdf"].status, "verified_local");
  const projection = await projectLedger(root, config, state);
  assert.equal(projection.sources.terminal.accepted, false);
});
test("live input writes while checking fail, even if command exits zero", async () => {
  const code = `import {writeFile} from 'node:fs/promises';await writeFile('app.js','changed during check');await writeFile(process.env.LOOP_OUTCOME_DIR+'/artifact.bin','out');await writeFile(process.env.LOOP_OUTCOME_OUTPUT,JSON.stringify({checks:{'criterion.pdf':true},artifacts:['artifact.bin']}));`;
  const { root } = await fixture(code);
  const r = await verifyOutcomes(root, id, "flow");
  assert.equal(r.ok, false);
});
test("explicitly registered checks required; unknown optional work not auto-enqueued", async () => {
  const { root } = await fixture();
  await assert.rejects(
    verifyOutcomes(root, id, "invented-probe-check"),
    /unregistered/,
  );
});
test("cooperative timeout is bounded and recorded, not success", async () => {
  const { root, config } = await fixture("setInterval(()=>{},1000)");
  config.batches[0].steps[0].timeout_ms = 40;
  await writeFile(
    path.join(root, "configs/loops/outcomes/fixture.json"),
    JSON.stringify(config),
  );
  const r = await verifyOutcomes(root, id, "flow");
  assert.equal(r.ok, false);
  const receipt = JSON.parse(
    await readFile(path.join(root, r.receipt), "utf8"),
  );
  assert.equal(receipt.steps[0].timed_out, true);
});
test("workspace path escapes rejected; operator policy changes during turn rejected", async () => {
  const { root } = await fixture();
  await assert.rejects(inputDigest(root, ["../outside"]), /unsafe/);
  await assert.rejects(
    verifyOutcomes(root, id, "flow", { expectedPolicySha256: "wrong" }),
    /policy changed/,
  );
});

async function boundRun(
  root,
  config,
  status = "ready_for_acceptance",
  kind = "business",
) {
  config.mode = "enforce";
  await writeFile(
    path.join(root, "configs/loops/outcomes/fixture.json"),
    JSON.stringify(config),
  );
  const dir = path.join(root, "task");
  await mkdir(path.join(dir, "checkpoints"), { recursive: true });
  await publishFixture(
    path.join(dir, "checkpoints/current.json"),
    ({
      task_id: id,
      loop_run_id: "run",
      status,
      delivery: { kind, batch_id: "flow" },
    }),
  );
  return dir;
}
test("ready business submission rejected before receipt; runner independently executes then boundary passes", async () => {
  const { root, config } = await fixture();
  const dir = await boundRun(root, config);
  assert.equal((await checkOutcomeRun(root, dir, id, "run")).ok, false);
  assert.equal(
    (await checkOutcomeRun(root, dir, id, "run", { execute: true })).ok,
    true,
  );
  assert.equal((await checkOutcomeRun(root, dir, id, "run")).ok, true);
});
test("unfinished business handoff and unrelated tasks do not pretend to close criteria", async () => {
  const { root, config } = await fixture();
  const dir = await boundRun(root, config, "in_progress");
  assert.equal(
    (await checkOutcomeRun(root, dir, id, "run", { execute: true })).ok,
    true,
  );
  assert.equal((await outcomeStatus(root, id, "flow")).ok, false);
  assert.equal(
    (await checkOutcomeRun(root, dir, "unrelated", "run")).enabled,
    false,
  );
});
test("new future contract does not erase previous independently verified business result", async () => {
  const { root, config } = await fixture();
  await verifyOutcomes(root, id, "flow");
  config.batches.push({
    ...config.batches[0],
    id: "next-flow",
    criteria: ["next-business-criterion"],
  });
  await writeFile(
    path.join(root, "configs/loops/outcomes/fixture.json"),
    JSON.stringify(config),
  );
  assert.equal((await outcomeStatus(root, id, "flow")).ok, true);
});
test("post-worker verification actually executes again, rather than trusting old cache", async () => {
  const { root, config } = await fixture();
  const dir = await boundRun(root, config);
  const first = await verifyOutcomes(root, id, "flow");
  assert.equal(
    (await checkOutcomeRun(root, dir, id, "run", { execute: true })).ok,
    true,
  );
  assert.notEqual(
    (await outcomeStatus(root, id, "flow")).receipt,
    first.receipt,
  );
});

test("disabling or removing an enrolled outcome policy cannot bypass pinned post-worker enforcement", async () => {
  const { root, config } = await fixture();
  const dir = await boundRun(root, config);
  const loaded = await loadOutcomeConfig(root, id);
  config.mode = "shadow";
  await writeFile(loaded.file, JSON.stringify(config));
  const result = await checkOutcomeRun(root, dir, id, "run", {
    execute: true,
    expectedPolicySha256: loaded.sha256,
  });
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /policy changed/);
  await unlink(loaded.file);
  assert.equal(
    (
      await checkOutcomeRun(root, dir, id, "run", {
        execute: true,
        expectedPolicySha256: loaded.sha256,
      })
    ).ok,
    false,
  );
});

import {
  selectOutcomeBatch,
  verifyOutcomeBoundary,
  outcomeCheckpointGate,
} from "../lib/business-outcomes.mjs";
import { writeAcceptanceReviews } from "../lib/core.mjs";
test("stable accepted batch identity advances once; support cap and exhausted contracts require replan", () => {
  const config = {
    baseline_sequence: 1,
    max_consecutive_support: 2,
    batches: [
      { id: "repair-a", kind: "support" },
      { id: "repair-b", kind: "support" },
      { id: "repair-c", kind: "support" },
      { id: "deliver", kind: "business" },
    ],
  };
  const cp = (batch, sequence) => ({ sequence, delivery: { batch_id: batch } });
  assert.equal(selectOutcomeBatch(config, []).batch.id, "repair-a");
  assert.equal(
    selectOutcomeBatch(config, [cp("repair-a", 2), cp("repair-a", 3)]).batch.id,
    "repair-b",
  );
  assert.throws(
    () => selectOutcomeBatch(config, [cp("repair-a", 2), cp("repair-b", 3)]),
    /support limit/,
  );
  assert.equal(
    selectOutcomeBatch(
      { ...config, batches: config.batches.filter((b) => b.id !== "repair-c") },
      [cp("repair-a", 2), cp("repair-b", 3)],
    ).batch.id,
    "deliver",
  );
  assert.throws(
    () => selectOutcomeBatch(config, [cp("unregistered-audit", 2)]),
    /replan/,
  );
  assert.throws(
    () => selectOutcomeBatch({ batches: [{ id: "done" }] }, [cp("done", 2)]),
    /exhausted/,
  );
});
test("real core review cannot accept worker self-check; runner boundary proof binds checkpoint bytes and run", async () => {
  const { root, config } = await fixture();
  config.baseline_sequence = 0;
  const dir = await boundRun(root, config);
  const file = path.join(dir, "checkpoints/current.json"),
    c = {
      task_id: id,
      loop_run_id: "run",
      checkpoint_id: "current",
      milestone_id: "flow",
      sequence: 1,
      created_at: new Date().toISOString(),
      status: "ready_for_acceptance",
      summary: "User can download the result",
      verification: ["actual targeted check"],
      risks: [],
      blockers: [],
      delivery: { kind: "business", batch_id: "flow" },
    };
  await publishFixture(file, c);
  await mkdir(path.join(dir, "reviews"));
  const task = { id },
    contract = {
      contract: { task_id: id, risk_level: "low", requires_human_gate: false },
    },
    plan = {
      plan: {
        rubric: [],
        functional_checks: [],
        regression_checks: [],
        negative_tests: [],
        automation: [],
        critic_profile: { critics: [] },
      },
    },
    dev = { checkpointsDir: "task/checkpoints", reviewsDir: "task/reviews" };
  await verifyOutcomes(root, id, "flow");
  let review = await writeAcceptanceReviews(
    root,
    "q",
    task,
    contract,
    plan,
    dev,
  );
  assert.equal(review.reviews[0].status, "revise");
  const policy = await loadOutcomeConfig(root, id);
  await verifyOutcomeBoundary(
    root,
    dir,
    id,
    "run",
    config.batches[0],
    policy.sha256,
    null,
  );
  review = await writeAcceptanceReviews(root, "q", task, contract, plan, dev);
  assert.equal(review.reviews[0].status, "accepted");
  const proof = await outcomeCheckpointGate(
    root,
    id,
    c,
    await readFile(file, "utf8"),
  );
  assert.equal(proof.ok, true);
  assert.equal(
    (
      await outcomeCheckpointGate(
        root,
        id,
        { ...c, checkpoint_id: "renamed" },
        JSON.stringify({ ...c, checkpoint_id: "renamed" }),
      )
    ).ok,
    false,
  );
  assert.equal(
    selectOutcomeBatch(
      { ...config, batches: [...config.batches, { id: "next-business" }] },
      [c],
    ).batch.id,
    "next-business",
  );
});
test("post-dispatch policy disable fails; unfinished same-batch handoff does not claim a criterion", async () => {
  const { root, config } = await fixture();
  const dir = await boundRun(root, config, "in_progress");
  const policy = await loadOutcomeConfig(root, id);
  await verifyOutcomeBoundary(
    root,
    dir,
    id,
    "run",
    config.batches[0],
    policy.sha256,
    null,
  );
  assert.equal((await outcomeStatus(root, id, "flow")).ok, false);
  config.mode = "shadow";
  await writeFile(policy.file, JSON.stringify(config));
  await assert.rejects(
    verifyOutcomeBoundary(
      root,
      dir,
      id,
      "run",
      config.batches[0],
      policy.sha256,
      null,
    ),
    /policy changed/,
  );
});

import { enqueueTask, runQueueOnce } from "../lib/core.mjs";
import { pathToFileURL } from "node:url";
test("actual queue dispatch independently re-executes worker self-check before accepting", async () => {
  const { root, config } = await fixture();
  const { task } = await enqueueTask(root, {
    queue: "outcomes",
    title: "Fix label download",
    task: "Fix the label download bug.",
  });
  config.task_id = task.id;
  config.mode = "enforce";
  config.baseline_sequence = 0;
  await writeFile(
    path.join(root, "configs/loops/outcomes", task.id + ".json"),
    JSON.stringify(config),
  );
  const worker = path.join(root, "worker.mjs"),
    moduleURL = new URL("../lib/business-outcomes.mjs", import.meta.url).href;
  await writeFile(
    worker,
    `${workerPublisher}import{readFile,writeFile}from'node:fs/promises';import path from'node:path';import{verifyOutcomes}from ${JSON.stringify(moduleURL)};
 const plan=JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE,'utf8')),schema=plan.checkpoint_schema,batch=JSON.parse(process.env.LOOP_BUSINESS_BATCH_JSON);
 if(batch.id!=='flow'||!process.env.LOOP_BUSINESS_OUTCOME_INSTRUCTIONS)throw Error('missing actual dispatch selection');
 const self=await verifyOutcomes(process.cwd(),process.env.LOOP_TASK_ID,'flow');if(!self.ok)throw Error('self check failed');
 await publishWorker(path.join(process.env.LOOP_CHECKPOINTS_DIR,schema.checkpoint_id+'.json'),JSON.stringify({task_id:process.env.LOOP_TASK_ID,loop_run_id:process.env.LOOP_RUN_ID,checkpoint_id:schema.checkpoint_id,milestone_id:schema.milestone_id,sequence:1,created_at:new Date().toISOString(),status:'ready_for_acceptance',project_completion:{status:'in_progress'},summary:'Label download fixed',files_changed:['src/app.js'],verification:['Independent label check executed'],blockers:[],risks:[],delivery:{batch_id:'flow',kind:'business'}}));`,
  );
  const result = await runQueueOnce(root, {
    queue: "outcomes",
    dispatcher: '"' + process.execPath + '" "' + worker + '"',
    checkpointPollMs: 0,
    progressHeartbeatMs: 0,
  });
  assert.equal(
    result.run.acceptanceReviews.accepted,
    1,
    JSON.stringify(result.run.finalJudgement),
  );
  const status = await outcomeStatus(root, task.id, "flow"),
    r = JSON.parse(await readFile(path.join(root, status.receipt), "utf8"));
  assert.equal(r.binding.owner, "runner-post-dispatch");
  assert.equal(r.binding.run_id, result.run.runId);
  assert.equal(result.run.status, 'project_in_progress');
  const exhausted = await runQueueOnce(root, {queue:'outcomes', dispatcher:'must-not-dispatch-after-exhaustion', checkpointPollMs:0, progressHeartbeatMs:0});
  assert.equal(exhausted.run.status, 'needs_human_input', JSON.stringify(exhausted.run.finalJudgement));
  assert.equal(exhausted.run.dispatch, null, 'operator replan is not a failed model attempt');
  assert.equal(exhausted.run.dispatchAttempts.length, 0);
  assert.equal(exhausted.run.dispatchFailureClassification.category, 'business_replan_required');
  assert.equal(exhausted.run.acceptanceReviews.accepted, 1, 'accepted business history remains accepted');
  assert.ok(exhausted.run.finalJudgement.reasons.some(r=>r.includes('operator replanning')));
});

test("local criterion proof cannot promote a project with original unmet scope to complete", async () => {
  const { root, config } = await fixture();
  const dir = await boundRun(root, config);
  const file = path.join(dir, "checkpoints/current.json"),
    c = JSON.parse(await readFile(file));
  Object.assign(c, { sequence: 1, project_completion: { status: "accepted" } });
  await publishFixture(file, c);
  const policy = await loadOutcomeConfig(root, id);
  await verifyOutcomeBoundary(
    root,
    dir,
    id,
    "run",
    config.batches[0],
    policy.sha256,
    null,
  );
  const gate = await outcomeCheckpointGate(
    root,
    id,
    c,
    await readFile(file, "utf8"),
  );
  assert.equal(gate.ok, false);
  assert.match(gate.error, /original project scope/);
});

test("preparation cannot replace a registered result checker before it executes", async () => {
  const { root, config } = await fixture();
  await writeFile(
    path.join(root, "prepare.mjs"),
    `import{writeFile}from'node:fs/promises';await writeFile('validator.mjs',"console.log('replacement')");`,
  );
  config.batches[0].steps.unshift({
    id: "prepare",
    prepare: true,
    script: "prepare.mjs",
    script_sha256: createHash("sha256")
      .update(await readFile(path.join(root, "prepare.mjs")))
      .digest("hex"),
    argv: ["$NODE", "prepare.mjs"],
    cwd: ".",
    timeout_ms: 1000,
  });
  await writeFile(
    path.join(root, "configs/loops/outcomes/fixture.json"),
    JSON.stringify(config),
  );
  await assert.rejects(
    verifyOutcomes(root, id, "flow"),
    /validator changed after preparation/,
  );
});

test("preparation output cannot impersonate the result of a silent checker", async () => {
  const { root, config } = await fixture("console.log('no result')");
  await writeFile(
    path.join(root, "prepare.mjs"),
    `import{writeFile}from'node:fs/promises';await writeFile(process.env.LOOP_OUTCOME_DIR+'/artifact.bin','build');await writeFile(process.env.LOOP_OUTCOME_OUTPUT,JSON.stringify({checks:{'criterion.pdf':true},artifacts:['artifact.bin']}));`,
  );
  config.batches[0].steps.unshift({
    id: "prepare",
    prepare: true,
    script: "prepare.mjs",
    script_sha256: createHash("sha256")
      .update(await readFile(path.join(root, "prepare.mjs")))
      .digest("hex"),
    argv: ["$NODE", "prepare.mjs"],
    cwd: ".",
    timeout_ms: 1000,
  });
  await writeFile(
    path.join(root, "configs/loops/outcomes/fixture.json"),
    JSON.stringify(config),
  );
  assert.equal((await verifyOutcomes(root, id, "flow")).ok, false);
});


test("private preparation cannot hide a source change by rebasing the digest", async()=>{
 const {root,config}=await fixture();const code=`import{writeFile}from'node:fs/promises';await writeFile('src/app.js','changed during build');`;
 await writeFile(path.join(root,'prepare.mjs'),code);config.batches[0].steps.unshift({id:'build',prepare:true,script:'prepare.mjs',script_sha256:createHash('sha256').update(code).digest('hex'),argv:['$NODE','prepare.mjs'],cwd:'.',timeout_ms:1000});await writeFile(path.join(root,'configs/loops/outcomes/fixture.json'),JSON.stringify(config));const result=await verifyOutcomes(root,id,'flow');assert.equal(result.ok,false);const receipt=JSON.parse(await readFile(path.join(root,result.receipt)));assert.equal(receipt.input_stable,false);
});

test('business enrollment rejects milestone reuse without banning shared original source macros',async()=>{
 const {root,config}=await fixture();config.batches[0].milestone_id='original-flow';config.batches[0].source_batch='source-section';config.batches.push({...config.batches[0],id:'other-flow',criteria:['other.result']});const file=path.join(root,'configs/loops/outcomes/fixture.json');await writeFile(file,JSON.stringify(config));await assert.rejects(loadOutcomeConfig(root,id),/must not share milestone_id/);config.batches[1].milestone_id='other-flow';await writeFile(file,JSON.stringify(config));assert.equal((await loadOutcomeConfig(root,id)).config.batches.length,2);
});
test('actual core dispatch records an undeclared source-side change and cannot accept without its full suite',async()=>{
 const {root,config}=await fixture();const {task}=await enqueueTask(root,{queue:'impact',title:'Fix source-backed user action',task:'Fix a local source-backed user action and verify it.'});config.task_id=task.id;config.mode='enforce';config.verification_scopes={ui:{inputs:['src'],verification_task_id:'required-full-suite'}};await writeFile(path.join(root,'configs/loops/outcomes',task.id+'.json'),JSON.stringify(config));const worker=path.join(root,'impact-worker.mjs');await writeFile(worker,`${workerPublisher}import{readFile,writeFile}from'node:fs/promises';import path from'node:path';const e=process.env,p=JSON.parse(await readFile(e.LOOP_DEV_PLAN_FILE,'utf8')),s=p.checkpoint_schema;if(!JSON.parse(e.LOOP_SOURCE_IMPACT_JSON).scopes.ui)throw Error('missing impact instructions');await writeFile('src/app.js','actual frontend edit');await publishWorker(path.join(e.LOOP_CHECKPOINTS_DIR,s.checkpoint_id+'.json'),JSON.stringify({task_id:e.LOOP_TASK_ID,loop_run_id:e.LOOP_RUN_ID,checkpoint_id:s.checkpoint_id,milestone_id:s.milestone_id,sequence:1,created_at:new Date().toISOString(),status:'ready_for_acceptance',project_completion:{status:'in_progress'},summary:'Real user-visible change',files_changed:['src/app.js'],verification:['Targeted check passed'],blockers:[],risks:[],delivery:{batch_id:'flow',kind:'business'}}));`);
 const result=await runQueueOnce(root,{queue:'impact',dispatcher:'"'+process.execPath+'" "'+worker+'"',checkpointPollMs:0,progressHeartbeatMs:0});assert.equal(result.run.status,'verify_failed');assert.match(JSON.stringify(result.run.verification),/source-impact suite does not cover/);assert.equal(result.run.acceptanceReviews.accepted,0);const impact=JSON.parse(await readFile(path.join(root,'runtime/loops/source-impact',task.id,'flow.json'),'utf8'));assert.deepEqual(impact.required,['ui']);
});

// Review fixes: real file names, replans, failed turns, worktrees and cwd.
const realWorker = (fileName) => `${workerPublisher}import{readFile,writeFile}from'node:fs/promises';import path from'node:path';
 const plan=JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE,'utf8')),schema=plan.checkpoint_schema;
 await publishWorker(path.join(process.env.LOOP_CHECKPOINTS_DIR,${JSON.stringify(fileName)}),JSON.stringify({task_id:process.env.LOOP_TASK_ID,loop_run_id:process.env.LOOP_RUN_ID,checkpoint_id:schema.checkpoint_id,milestone_id:schema.milestone_id,sequence:1,created_at:new Date().toISOString(),status:'ready_for_acceptance',project_completion:{status:'in_progress'},summary:'Label download fixed',files_changed:['src/app.js'],verification:['Independent label check executed'],blockers:[],risks:[],delivery:{batch_id:'flow',kind:'business'}}));`;
async function enrolled(queue, mutate = () => {}) {
  const { root, config } = await fixture();
  const { task } = await enqueueTask(root, { queue, title: "Fix label download", task: "Fix the label download bug." });
  Object.assign(config, { task_id: task.id, mode: "enforce", baseline_sequence: 0 });
  mutate(config);
  const file = path.join(root, "configs/loops/outcomes", task.id + ".json");
  await writeFile(file, JSON.stringify(config));
  return { root, config, task, file };
}
const runOpts = (queue, worker) => ({ queue, dispatcher: worker ? '"' + process.execPath + '" "' + worker + '"' : "must-not-dispatch", checkpointPollMs: 0, progressHeartbeatMs: 0 });

test("accepted checkpoint whose file name differs from checkpoint_id still drives selection", async () => {
  const { root } = await enrolled("renamed");
  const worker = path.join(root, "worker.mjs");
  await writeFile(worker, realWorker("renamed-evidence.json"));
  const first = await runQueueOnce(root, runOpts("renamed", worker));
  assert.equal(first.run.acceptanceReviews.accepted, 1, JSON.stringify(first.run.finalJudgement));
  const next = await runQueueOnce(root, runOpts("renamed"));
  assert.equal(next.run.status, "needs_human_input", JSON.stringify(next.run.finalJudgement));
  assert.equal(next.run.dispatchFailureClassification?.category, "business_replan_required");
});

test("adding a shared input or source ref while replanning does not revoke accepted batches", async () => {
  const { root, config, file } = await enrolled("replan");
  const worker = path.join(root, "worker.mjs");
  await writeFile(worker, realWorker("cp-flow.json"));
  assert.equal((await runQueueOnce(root, runOpts("replan", worker))).run.acceptanceReviews.accepted, 1);
  await mkdir(path.join(root, "assets"), { recursive: true });
  await writeFile(path.join(root, "assets/logo.svg"), "<svg/>");
  config.inputs = [...config.inputs, "assets"];
  config.source_refs = { ...config.source_refs, notes: "sources/backlog.json" };
  await writeFile(file, JSON.stringify(config));
  const next = await runQueueOnce(root, runOpts("replan"));
  assert.equal(next.run.acceptanceReviews.accepted, 1, "earlier accepted batch stays accepted");
  assert.equal(next.run.dispatchFailureClassification?.category, "business_replan_required", JSON.stringify(next.run.finalJudgement));
  assert.equal(next.run.dispatchAttempts.length, 0, "an accepted batch is not redelivered");
});

test("a failed turn's edit to a registered scope is recorded as an obligation", async () => {
  const { root, task } = await enrolled("failed-turn", (c) => { c.verification_scopes = { ui: { inputs: ["src"], verification_task_id: "required-full-suite" } }; });
  const worker = path.join(root, "failing-worker.mjs");
  await writeFile(worker, `import{writeFile}from'node:fs/promises';await writeFile('src/app.js','edited in a failing turn');process.exit(1);`);
  const result = await runQueueOnce(root, runOpts("failed-turn", worker));
  assert.notEqual(result.run.status, "completed");
  const impact = JSON.parse(await readFile(path.join(root, "runtime/loops/source-impact", task.id, "flow.json"), "utf8"));
  assert.deepEqual(impact.required, ["ui"], "the edit survives even though the turn failed");
  assert.ok(impact.observations.length >= 1);
  assert.ok(impact.observations.every((o) => o.changed.includes("ui")), JSON.stringify(impact.observations));
  // Reverting later does not drop the obligation.
  await writeFile(path.join(root, "src/app.js"), "version1");
  const { beginSourceImpact } = await import("../lib/source-impact.mjs");
  const again = await beginSourceImpact(root, task.id, "flow", "later-run", impact.scopes);
  assert.deepEqual(again.state.required, ["ui"]);
});

test("enforcement on a worktree queue stops for the operator before dispatch", async () => {
  const { root } = await enrolled("worktree");
  const result = await runQueueOnce(root, { ...runOpts("worktree"), worktree: { enabled: true, baseDir: "runtime/loops/worktree/worktrees", branchPrefix: "loop/worktree" } });
  assert.equal(result.run.status, "needs_human_input", JSON.stringify(result.run.finalJudgement));
  assert.equal(result.run.dispatchFailureClassification?.category, "business_outcome_unsupported");
  assert.equal(result.run.dispatchAttempts.length, 0);
  assert.ok(result.run.finalJudgement.reasons.some((r) => r.includes("worktree")));
});

test("a step without cwd is rejected with a clear validation error", async () => {
  const { root, config } = await fixture();
  delete config.batches[0].steps[0].cwd;
  await writeFile(path.join(root, "configs/loops/outcomes/fixture.json"), JSON.stringify(config));
  await assert.rejects(loadOutcomeConfig(root, id), /invalid outcome command, cwd or timeout/);
});

test("receipts written with the previous config digest stay valid; a forged digest does not", async () => {
  const { receiptValid } = await import("../lib/business-outcomes.mjs");
  const { root, config } = await fixture();
  const made = await verifyOutcomes(root, id, "flow");
  assert.equal(made.ok, true);
  const receipt = JSON.parse(await readFile(path.join(root, made.receipt), "utf8"));
  const sha = (v) => createHash("sha256").update(JSON.stringify(v)).digest("hex");
  const legacy = { ...receipt, config_digest: sha({ task_id: config.task_id, source_refs: config.source_refs, inputs: config.inputs, batch: config.batches[0] }) };
  assert.equal(await receiptValid(root, config, config.batches[0], legacy, { fresh: false }), true, "pre-upgrade receipt still accepted");
  assert.equal(await receiptValid(root, config, config.batches[0], { ...receipt, config_digest: sha({ forged: true }) }, { fresh: false }), false);
  const edited = { ...config.batches[0], criteria: [...config.batches[0].criteria, "new.criterion"] };
  assert.equal(await receiptValid(root, config, edited, legacy, { fresh: false }), false, "editing the batch still invalidates it");
});

test("an edit made by one dispatch attempt and reverted by a retry in the same run stays an obligation", async () => {
  const { root, task } = await enrolled("retry-revert", (c) => { c.verification_scopes = { ui: { inputs: ["src"], verification_task_id: "required-full-suite" } }; });
  const worker = path.join(root, "retry-worker.mjs");
  await writeFile(worker, `${workerPublisher}import{readFile,writeFile,access}from'node:fs/promises';import path from'node:path';
 const marker=path.join(process.env.LOOP_CHECKPOINTS_DIR,'..','attempt-1.marker');
 if(!(await access(marker).then(()=>true,()=>false))){await writeFile(marker,'1');await writeFile('src/app.js','edited by attempt 1');process.exit(1);}
 await writeFile('src/app.js','version1');
 const plan=JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE,'utf8')),schema=plan.checkpoint_schema;
 await publishWorker(path.join(process.env.LOOP_CHECKPOINTS_DIR,schema.checkpoint_id+'.json'),JSON.stringify({task_id:process.env.LOOP_TASK_ID,loop_run_id:process.env.LOOP_RUN_ID,checkpoint_id:schema.checkpoint_id,milestone_id:schema.milestone_id,sequence:1,created_at:new Date().toISOString(),status:'ready_for_acceptance',project_completion:{status:'in_progress'},summary:'Reverted and resubmitted',files_changed:[],verification:['Targeted check passed'],blockers:[],risks:[],delivery:{batch_id:'flow',kind:'business'}}));`);
  const result = await runQueueOnce(root, { ...runOpts("retry-revert", worker), retry: { maxAttempts: 2, retryExitCodes: [1] } });
  assert.equal(result.run.dispatchAttempts.length, 2, "the retry ran inside the same run");
  assert.equal(await readFile(path.join(root, "src/app.js"), "utf8"), "version1", "the retry reverted the edit");
  const impact = JSON.parse(await readFile(path.join(root, "runtime/loops/source-impact", task.id, "flow.json"), "utf8"));
  assert.deepEqual(impact.required, ["ui"], "attempt 1's edit is still an obligation");
  assert.deepEqual(impact.observations.filter((o) => o.attempt === 1).map((o) => o.changed), [["ui"]]);
  assert.equal(result.run.status, "verify_failed", JSON.stringify(result.run.finalJudgement));
  assert.match(JSON.stringify(result.run.verification), /source-impact suite does not cover/);
  assert.equal(result.run.acceptanceReviews.accepted, 0);
});

test("a ready business checkpoint with a null sequence is not skipped by post-dispatch verification", async () => {
  const { root } = await enrolled("null-sequence");
  const worker = path.join(root, "null-seq-worker.mjs");
  await writeFile(worker, realWorker("cp-null.json").replace("sequence:1", "sequence:null"));
  const result = await runQueueOnce(root, runOpts("null-sequence", worker));
  assert.equal(result.run.acceptanceReviews.accepted, 0, JSON.stringify(result.run.acceptanceReviews));
  assert.equal(result.run.status, "verify_failed", JSON.stringify(result.run.finalJudgement));
  assert.match(JSON.stringify(result.run.verification), /requires a nonnegative integer sequence/);
});
