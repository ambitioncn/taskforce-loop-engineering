// lib/core.mjs only re-exports, and bin/loop-engineering.mjs only picks a
// command. The parts in lib/core/ and lib/cli/ form layers: each may import
// only parts listed before it, so there are no import cycles.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import * as core from '../lib/core.mjs';

const layers = [
  'base.mjs', 'queue-files.mjs', 'queue-lock.mjs', 'config.mjs', 'project-store.mjs', 'evidence.mjs',
  'contract.mjs', 'gate-store.mjs', 'queue-status.mjs', 'queue-store.mjs', 'judging.mjs', 'refresh.mjs',
  'revision.mjs', 'queue-ops.mjs', 'amendments.mjs', 'human-input.mjs', 'notifications.mjs',
  'project.mjs', 'project-change.mjs', 'relay.mjs', 'project-plan.mjs', 'routing.mjs', 'progress.mjs',
  'code-git.mjs', 'code-worktree.mjs', 'code-cleanup.mjs', 'code-task.mjs', 'diagnostics.mjs',
  'runner.mjs', 'code-run.mjs', 'scheduler.mjs'
];
const commandLayers = [
  'output.mjs', 'args.mjs', 'help.mjs', 'loops.mjs', 'projects.mjs', 'queues.mjs', 'people.mjs',
  'revisions.mjs', 'revision-audit.mjs', 'revision-ci-setup.mjs', 'revision-ci-repair.mjs',
  'revision-ci-health.mjs', 'revision-ci-self-test.mjs', 'code.mjs', 'reports.mjs', 'control-plane.mjs'
];
// The names other code relies on. Removing one breaks callers of lib/core.mjs.
const names = `
  applyBreaker applyConfirmedProjectChanges buildFinalJudgement changeReplyMessage changeRequestMessage
  classifyLoopMessage codePatchApply codePatchApplyPlan codePatchVerify codeReviewBundle codeTaskAutoflow
  codeTaskAutoflowBatch codeTaskCloseout codeTaskDashboard codeTaskFinish codeTaskRun codeTaskStatus
  codeWorktreeCleanup codeWorktreeCleanupPlan codeWorktreeDiff codeWorktreeExport codeWorktreeInspect
  codeWorktreeList configFilesFromArgs continueProjectRequest dispatchFailureClassification doctorReport
  enqueueTask ensureQueueDirs exists failureSignature goalLoopTransition goalStrategyFingerprint
  inferTaskScope initCodeQueueConfig initQueueConfig initWorkspace isoStamp issueItemReviewToken
  latestRun loadQueueConfig loadSpec loadState loopRepairPlan loopWorkerEnvironment MAX_TIMER_MS
  mergeQueueOptions nextState normalizeGoalDecision normalizeLoopId notifyHumanInputRequests
  notifyTerminalTasks PACKAGE_ROOT packageFileSizeSummary parkQueueTask projectChangeCancel
  projectChangeConfirm projectChangeRequest projectChangeRevise projectChangeShow projectIntake
  projectItemDecide projectItemReview projectItemReviews projectItemSubmissionResume projectItemSubmit
  projectPlan projectReconcile projectRelayAdvice projectRelayNext projectRelayReconcile
  projectRelayResume projectRelaySetup projectStatus queueCancel queueDirFor queueHumanDecision
  queueLineage queueLineageBundle queuePause queuePeek queueRequeue queueResume queueRevisionApplyPlan
  queueRevisionNext queueRevisionPlan queueRevisionReview queueSchedulerTick queueStatus queueSubdirFor
  readJson readQueuePause recentRuns reconcileProjectGates refreshTaskAcceptance resolveHumanInput
  resumeParkedTask routeLoopMessage runCheck runCommand runQueueDrain runQueueOnce runsDirFor
  runtimeDirFor safeRelativePath selectEffectiveAcceptanceReviews statePathFor summarizeLoopRuns
  taskIdForTitle taskRuntimeDirFor tickParkedTasks validateSpec workflowMetrics workflowTuningPlan
  writeAcceptancePlan writeAcceptanceReviews writeCurrentState writeDevPlan writeFinalJudgement writeJson
  writeRevisionRequest writeTaskContract
`.trim().split(/\s+/);

const read = (file) => readFile(new URL(`../lib/${file}`, import.meta.url), 'utf8');
const imports = (source) => [...source.matchAll(/^(?:import|export)\b[^;]*?\bfrom '([^']+)';/gm), ...source.matchAll(/\bimport\(\s*'([^']+)'/g)].map((match) => match[1]);

test('every part of the core has a place in the layers', async () => {
  assert.deepEqual((await readdir(new URL('../lib/core/', import.meta.url))).sort(), [...layers].sort());
});

test('a part imports only earlier parts, never lib/core.mjs', async () => {
  for (const [index, file] of layers.entries()) {
    const earlier = new Set(layers.slice(0, index).map((name) => `./${name}`));
    for (const from of imports(await read(`core/${file}`))) {
      if (from.startsWith('./')) assert.ok(earlier.has(from), `core/${file} may not import ${from}`);
      assert.notEqual(from, '../core.mjs', `core/${file} must import the part it needs`);
    }
  }
});

// A path taken from a part's own location breaks when the code moves.
test('only base.mjs works out where the package is', async () => {
  for (const file of layers) {
    if (file !== 'base.mjs') assert.doesNotMatch(await read(`core/${file}`), /import\.meta/, `core/${file}: use PACKAGE_ROOT`);
  }
  assert.equal(JSON.parse(await readFile(path.join(core.PACKAGE_ROOT, 'package.json'), 'utf8')).name, 'taskforce-loop-engineering');
});

test('the CLI command given to workers runs', async () => {
  const { workerCli } = await import('../lib/core/contract.mjs');
  const { cmd, root } = workerCli(core.PACKAGE_ROOT);
  const { stdout } = await promisify(execFile)(process.platform === 'win32' ? 'cmd' : 'sh', [process.platform === 'win32' ? '/c' : '-c', `${cmd} --help ${root}`]);
  assert.match(stdout, /project-item-submit/);
});

test('modules the core uses do not import the core back', async () => {
  const seen = new Set();
  const visit = async (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const from of imports(await read(file))) {
      assert.doesNotMatch(from, /(?:^\.\/core\.mjs$|^\.\/core\/)/, `${file} imports ${from}`);
      if (from.startsWith('./')) await visit(from.slice(2));
    }
  };
  for (const file of layers) for (const from of imports(await read(`core/${file}`))) if (from.startsWith('../')) await visit(from.slice(3));
  assert.ok(seen.size > 0);
});

test('command parts are listed, import only earlier ones, and reach the core through lib/core.mjs', async () => {
  assert.deepEqual((await readdir(new URL('../lib/cli/', import.meta.url))).sort(), [...commandLayers].sort());
  for (const [index, file] of commandLayers.entries()) {
    const source = await read(`cli/${file}`);
    const earlier = new Set(commandLayers.slice(0, index).map((name) => `./${name}`));
    for (const from of imports(source)) {
      if (from.startsWith('./')) assert.ok(earlier.has(from), `cli/${file} may not import ${from}`);
      assert.doesNotMatch(from, /^\.\.\/core\/|\/bin\//, `cli/${file} imports ${from}`);
    }
    assert.doesNotMatch(source, /import\.meta/, `cli/${file}: use PACKAGE_ROOT`);
  }
});

test('every command in the help is picked by the CLI, and the CLI file holds no command', async () => {
  const bin = await read('../bin/loop-engineering.mjs');
  const { HELP } = await import('../lib/cli/help.mjs');
  const commands = new Set([...HELP.matchAll(/^ {2}loop-engineering ([a-z][a-z-]+)/gm)].map((match) => match[1]));
  assert.ok(commands.size > 60);
  const picked = [...commands].filter((name) => bin.includes(`'${name}'`) || /^(?:todo|agent|action|dashboard|peer|team)-/.test(name));
  assert.deepEqual([...commands].filter((name) => !picked.includes(name)), []);
  assert.deepEqual([...bin.matchAll(/^(?:async )?function (\w+)/gm)].map((match) => match[1]), ['main']);
});

test('lib/core.mjs only re-exports, and keeps its public names', async () => {
  const code = (await read('core.mjs')).replace(/^\/\/.*$/gm, '').replace(/export \{[^}]*\} from '[^']+';/g, '').trim();
  assert.equal(code, '');
  assert.deepEqual(Object.keys(core).sort(), [...names].sort());
});
