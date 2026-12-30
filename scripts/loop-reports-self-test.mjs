// What an operator reads after runs: lineage bundles, run summaries, workflow
// metrics and tuning plans, and doctor's view of loop specs. Also the checks on
// acceptanceCritics, and project integrity when relay finishes an item.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  doctorReport, enqueueTask, loadQueueConfig, packageFileSizeSummary, queueLineageBundle, queueRevisionNext,
  runQueueOnce, summarizeLoopRuns, workflowMetrics, workflowTuningPlan
} from '../lib/core.mjs';
import { reviewFindings } from '../lib/acceptance-state.mjs';
import { buildOperatorProjection } from '../lib/operator-dashboard.mjs';
import { projectIntegrityIssuesAll, projectIntegritySnapshots } from '../lib/core/project.mjs';
import { withGateLock } from '../lib/core/gate-store.mjs';

const roots = [];
after(() => Promise.all(roots.map((root) => rm(root, { recursive: true, force: true }))));
async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-reports-'));
  roots.push(root);
  const write = async (file, value) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
  };
  return { root, write };
}
// Writes out.txt and a checkpoint; `ok` decides whether its test passed.
async function queue(ok) {
  const { root, write } = await workspace();
  await write('worker.mjs', `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const schema = JSON.parse(readFileSync(process.env.LOOP_DEV_PLAN_FILE, 'utf8')).checkpoint_schema;
const ok = existsSync('ok');
writeFileSync('out.txt', String(Date.now()) + Math.random());
writeFileSync(path.join(process.env.LOOP_CHECKPOINTS_DIR, schema.checkpoint_id + '.json'), JSON.stringify({
  ...schema, created_at: new Date().toISOString(), status: 'ready_for_acceptance', summary: ok ? 'Export works.' : 'Export is slow.',
  files_changed: ['out.txt'], verification: [{ command: 'npm test', outcome: ok ? 'passed' : 'failed', exitCode: ok ? 0 : 1 }],
  blockers: [], deferred_gates: [], risks: ok ? [] : ['large files'], next_action: 'complete'
}));`);
  const pass = () => write('ok', '');
  if (ok) await pass();
  const options = { queue: 'q', dispatcher: 'node worker.mjs', requiresHumanGate: false, checkpointPollMs: 0, progressHeartbeatMs: 0 };
  const run = () => runQueueOnce(root, options);
  const add = async (title) => (await enqueueTask(root, { queue: 'q', title, task: 'Describe the export.' })).task.id;
  return { root, write, run, add, pass };
}
const strategy = 'Strategy change: verification_evidence for cp1 will stream the rows instead of loading them, and record a passing command.';

test('a lineage bundle tells the story of each round, in Markdown and JSON', async () => {
  const { root, run, add, pass } = await queue(false);
  const first = await add('Export');
  assert.equal((await run()).status, 'needs_revision');
  assert.equal((await queueLineageBundle(root, 'q', first)).verdict, 'Needs another revision round.');
  const second = (await queueRevisionNext(root, 'q', first, { strategy })).nextTask?.id
    ?? (await queueLineageBundle(root, 'q', first, { force: true })).currentPath.at(-1);
  await pass();
  await run();

  await assert.rejects(queueLineageBundle(root, 'q', second), /already exists.*Use --force/);
  const bundle = await queueLineageBundle(root, 'q', second, { force: true });
  assert.equal(bundle.rootTaskId, first);
  assert.deepEqual(bundle.currentPath, [first, second]);
  assert.equal(bundle.verdict, 'Ready to apply.');
  const [before, now] = bundle.attempts;
  assert.deepEqual([before.details.checkpoints[0].summary, now.details.checkpoints[0].summary], ['Export is slow.', 'Export works.']);
  assert.ok(before.details.revisionRequest.goals.some((goal) => goal.check === 'verification_evidence' && goal.suggestedFix));
  assert.equal(now.details.revisionRequest, null);

  const markdown = await readFile(path.join(root, bundle.bundleFile), 'utf8');
  assert.equal(markdown, bundle.markdown);
  for (const line of [`- Current path: \`${first}\` -> \`${second}\``, `- \`${first}\` -> \`${second}\` (round 1, next checkpoint: \`cp2\`)`,
    '- `cp1` ready_for_acceptance: Export is slow.', '  - Files changed: `out.txt`', '  - Risks: large files',
    '- Goal: verification_evidence for `cp1`', '- `cp1` ready_for_acceptance: Export works.'])
    assert.ok(markdown.split('\n').includes(line), line);
  assert.equal(JSON.parse(await readFile(path.join(root, bundle.jsonFile), 'utf8')).verdict, bundle.verdict);
});

test('a lineage bundle and the dashboard say why a review did not pass', async () => {
  const { root, run, add } = await queue(false);
  const id = await add('Export');
  await run();
  const bundle = await queueLineageBundle(root, 'q', id);
  const [review] = bundle.attempts[0].details.reviews;
  assert.match(review.failedChecks[0], /^verification_evidence: .*invalid entries/);
  assert.equal(review.summary, `${review.failedChecks.length} check(s) not passed`);
  assert.match(bundle.markdown, /^ {2}- Failed checks: verification_evidence: .*critic_correctness: /m);
  assert.doesNotMatch(bundle.markdown, /no summary|\[object Object\]/);
  const { task_workspaces: tasks } = await buildOperatorProjection(root);
  const entry = tasks.find((task) => task.id === id).timeline.find((item) => item.type === 'acceptance_review');
  assert.equal(entry.summary, review.failedChecks.join('; '));
});

test('review findings cover blocked checks and older, plainer records', () => {
  assert.deepEqual(reviewFindings({ failed: [{ check: 'a', evidence: 'x' }], blocked: [{ check: 'b' }], passed: ['ok'] }), { failed: ['a: x', 'b'], passed: ['ok'] });
  assert.deepEqual(reviewFindings({ failed: 'plain', passed: null }), { failed: ['plain'], passed: [] });
  assert.deepEqual(reviewFindings({ failed: [{ other: 1 }] }).failed, ['{"other":1}']);
  assert.deepEqual(reviewFindings(null), { failed: [], passed: [] });
});

test('a lineage bundle copes with a task that never ran, and stays inside the workspace', async () => {
  const { root, add } = await queue(true);
  const id = await add('Waiting');
  const bundle = await queueLineageBundle(root, 'q', id, { output: 'reports/waiting.md' });
  assert.equal(bundle.bundleFile, path.join('reports', 'waiting.md'));
  assert.equal(bundle.verdict, 'No final acceptance verdict yet.');
  assert.match(bundle.markdown, /Checkpoint output:\n- none/);
  await assert.rejects(queueLineageBundle(root, 'q', id, { output: '../outside.md' }));
});

test('summaries and metrics count the same runs, and unreadable ones apart', async () => {
  const { root, write, run, add, pass } = await queue(false);
  await add('Slow');
  await run();
  await pass();
  await add('Good');
  await run();
  await write('runtime/loops/q/runs/2020-broken.json', '{');
  const [summary] = await summarizeLoopRuns(root, { queue: 'q' });
  assert.deepEqual([summary.id, summary.inspectedRuns, summary.readableRuns, summary.unreadableRuns], ['q', 3, 2, 1]);
  assert.deepEqual(summary.counts, { needs_revision: 1, completed: 1 });
  assert.deepEqual([summary.successRate, summary.latestStatus, summary.recentFailures.length], [50, 'completed', 1]);
  assert.equal(summary.recentFailures[0].status, 'needs_revision');

  const metrics = await workflowMetrics(root, 'q');
  assert.deepEqual([metrics.inspected_runs, metrics.failed_runs], [2, 1]);
  assert.deepEqual(metrics.final_judgement_counts, { needs_revision: 1, ready_to_apply: 1 });
  assert.equal(metrics.revision.requests, 1);
  assert.ok(metrics.duration_ms.average > 0 && metrics.duration_ms.max >= metrics.duration_ms.p50);
});

// Run records as the runner writes them, for outcomes that are slow to produce.
const record = (fields) => ({ version: 2, queue: 'q', taskId: 't', startedAt: '2026-01-01T00:00:00.000Z', finishedAt: '2026-01-01T00:00:10.000Z', status: 'completed', finalJudgement: { outcome: 'ready_to_apply' }, ...fields });

test('a tuning plan proposes only what the runs call for, and changes nothing', async () => {
  const { root, write } = await workspace();
  const runs = 'runtime/loops/q/runs';
  await write(`${runs}/a.json`, record({}));
  const configured = { queue: 'q', revisionPolicy: { enabled: true }, retry: { maxAttempts: 2 } };
  const ids = async (config) => (await workflowTuningPlan(root, 'q', { config })).actions.map((action) => action.id);
  assert.deepEqual(await ids(configured), ['keep_current_workflow']);
  assert.deepEqual(await ids({ queue: 'q' }), ['add_revision_policy']);

  await write(`${runs}/b.json`, record({ status: 'blocked', failureSignature: 'login required: token expired', finalJudgement: { outcome: 'blocked' } }));
  await write(`${runs}/c.json`, record({ status: 'needs_revision', finalJudgement: { outcome: 'needs_revision' }, finishedAt: '2026-01-01T01:00:00.000Z' }));
  const plan = await workflowTuningPlan(root, 'q', { config: { ...configured, configPath: 'configs/loops/queues/q.json' } });
  assert.deepEqual(plan.actions.map((action) => action.id), ['add_human_action_blocker_patterns', 'harden_preflight_or_acceptance', 'strengthen_critics_for_revision_pressure', 'reduce_or_parallelize_slow_steps']);
  // Patterns follow the failures seen; other retry settings are kept.
  assert.deepEqual(plan.proposed_config.retry, { maxAttempts: 2, requiresHumanActionPatterns: ['credential required', 'login required', 'token expired', 'oauth required'] });
  assert.equal(plan.proposed_config.acceptanceCritics[0].id, 'artifact_traceability');
  assert.equal(plan.config_path, 'configs/loops/queues/q.json');
  assert.equal('configPath' in plan.proposed_config, false);
  assert.deepEqual(configured, { queue: 'q', revisionPolicy: { enabled: true }, retry: { maxAttempts: 2 } });

  // Settings that are already there are not proposed again.
  const own = { ...configured, retry: { requiresHumanActionPatterns: ['stop'] }, acceptanceCritics: [{ id: 'mine' }] };
  const kept = await workflowTuningPlan(root, 'q', { config: own });
  assert.deepEqual(kept.config_overlay, {});
  assert.deepEqual(kept.proposed_config, own);
  await assert.rejects(access(path.join(root, 'configs')), /ENOENT/);
});

test('acceptanceCritics are checked when the queue config loads', async () => {
  const { root, write } = await workspace();
  const load = async (acceptanceCritics) => {
    await write('configs/loops/queues/q.json', { queue: 'q', dispatcher: 'true', acceptanceCritics });
    return loadQueueConfig(root, 'configs/loops/queues/q.json');
  };
  const good = { id: 'trace', focus: 'Evidence.', requiredEvidence: ['summary'], failureStatus: 'blocked', revisionHint: 'Say more.', evidenceHints: { summary: 'One line.' } };
  assert.deepEqual((await load([good])).acceptanceCritics, [good]);
  for (const [critics, message] of [
    ['trace', /must be an array/], [Array(21).fill(good), /at most 20/], [[null], /must be objects/], [[{ id: 'a b' }], /stable identifier/],
    [[{ ...good, focus: ' ' }], /focus/], [[{ ...good, revisionHint: 1 }], /revisionHint/], [[{ ...good, evidenceHints: [] }], /evidenceHints must be an object/],
    [[{ ...good, evidenceHints: { summary: '' } }], /evidenceHints values/], [[{ ...good, requiredEvidence: [1] }], /requiredEvidence/],
    [[{ ...good, failureStatus: 'fail' }], /failureStatus/], [[{ ...good, minStatus: 'fail' }], /minStatus/]
  ]) await assert.rejects(load(critics), message);
});

test('doctor shows the latest run of each loop spec, and warns when it failed', async () => {
  const { root, write } = await workspace();
  const spec = (id) => ({ version: 1, id, goal: 'Keep the workspace healthy', level: 'L1', mode: 'report-only', checks: [{ id: 'c', type: 'command', cmd: 'true' }] });
  await write('configs/loops/good.json', spec('good'));
  await write('configs/loops/bad.json', spec('bad'));
  await write('runtime/loops/good/runs/1.json', { loopId: 'good', runId: '1', outcome: 'failure', checks: [] });
  await write('runtime/loops/good/runs/2.json', { loopId: 'good', runId: '2', outcome: 'success', checks: [] });
  await write('runtime/loops/bad/runs/1.json', { loopId: 'bad', runId: '1', outcome: 'success', checks: [] });
  await write('runtime/loops/bad/runs/2.json', { loopId: 'bad', runId: '2', outcome: 'failure', checks: [{ id: 'c', ok: false, exitCode: 4 }] });
  await write('runtime/loops/bad/runs/3.json', { loopId: 'other', runId: '3', outcome: 'success' });
  const { checks } = await doctorReport(root);
  const detail = (id) => checks.find((check) => check.id === id)?.detail;
  assert.equal(detail('loop:good')?.latestOutcome, 'success', JSON.stringify(checks.filter((check) => check.id.startsWith('loop'))));
  assert.equal(detail('loop:good:latest'), undefined);
  assert.equal(detail('loop:bad').latestOutcome, 'failure', "another loop's run does not count");
  assert.deepEqual(detail('loop:bad:latest').failedChecks, [{ id: 'c', exitCode: 4, missing: null }]);
});

test('an item relay completed during another run is not reported as tampering', async () => {
  const { root, write } = await workspace();
  const item = { id: 'A-1', title: 'a', task: 'a', status: 'ready', autoRun: true, scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false };
  const backlog = (status) => write('state/backlog.json', { items: [{ ...item, status }] });
  await write('configs/loops/projects/site.json', { version: 1, project: 'site', goal: 'Build the whole site', queues: [{ queue: 'site-q' }], backlogSource: 'state/backlog.json' });
  await backlog('ready');
  const before = await projectIntegritySnapshots(root, 'site');
  await backlog('completed');
  const issues = async () => projectIntegrityIssuesAll(root, before, await projectIntegritySnapshots(root, 'site'), { id: 'mine', backlogItemId: 'B-9' });
  const tampered = ['backlog item A-1 was set to completed without a review receipt'];
  assert.deepEqual(await issues(), tampered);
  await write('runtime/loops/site-q/done/relay.json', { id: 'relay', status: 'completed', projectId: 'site', backlogItemId: 'A-1' });
  assert.deepEqual(await issues(), tampered, 'a finished task without a judgement proves nothing');
  const judged = (value) => write('runtime/loops/site-q/tasks/relay/final_judgement.json', { outcome: 'ready_to_apply', ...value });
  await judged({ requires_human_gate: true });
  assert.deepEqual(await issues(), tampered);
  await judged({ requires_human_gate: false });
  assert.deepEqual(await issues(), []);
});

test('a gate lock timeout carries the message the runner recognizes', async () => {
  // The runner finishes a task without the lock only for this error; it tells
  // by the message, after waiting 75 seconds.
  const source = await readFile(new URL('../lib/core/runner.mjs', import.meta.url), 'utf8');
  const pattern = new RegExp(/function isGateLockTimeout[^/]*\/(.+?)\/\.test/.exec(source)[1]);
  const { root } = await workspace();
  await withGateLock(root, 'q', async () => {
    await assert.rejects(withGateLock(root, 'q', async () => {}, { timeoutMs: 50 }), (error) => pattern.test(error.message));
  });
});

test('the package size summary lists the packaged files with their sizes', async () => {
  const files = await packageFileSizeSummary();
  const core = files.find((entry) => entry.file === path.join('lib', 'core.mjs'));
  assert.equal(core.bytes, (await readFile(new URL('../lib/core.mjs', import.meta.url))).length);
  assert.ok(files.some((entry) => entry.file === path.join('lib', 'core', 'runner.mjs')));
});
