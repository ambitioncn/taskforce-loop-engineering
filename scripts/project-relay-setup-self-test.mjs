// New projects advance item by item (relay) by default; an existing project
// switches with project-relay-setup; doctor and queue-status say when a
// project does not advance item by item.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm, rename } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { projectIntake, projectPlan, projectRelaySetup, projectRelayAdvice, routeLoopMessage, doctorReport, writeTaskContract } from '../lib/core.mjs';

const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'loop-engineering.mjs');
const run = promisify(execFile);
const source = { sourceChannel: 'feishu', sourceTarget: 'chat:1', sourceAccount: 'main', sourceMessageId: 'm1' };
const ready = { status: 'ready', autoRun: true, scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false };
const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));

async function workspace(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'relay-setup-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'configs/loops/projects'), { recursive: true });
  return root;
}
const specFile = (root, project) => path.join(root, `configs/loops/projects/${project}.json`);
const writeSpec = (root, spec) => writeFile(specFile(root, spec.project), JSON.stringify({ schemaVersion: 1, type: 'web_app', goal: 'g', ...spec }, null, 2));
const route = (root, queue, message, extra = {}) => routeLoopMessage(root, { queue, route: true, confirmExecute: true, supersedeActive: true, message, ...source, ...extra });
async function putTask(root, queue, subdir, task) {
  const dir = path.join(root, 'runtime/loops', queue, subdir);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, `${task.id}.json`), JSON.stringify({ queue, status: subdir === 'active' ? 'running' : 'queued', ...source, source: { channel: 'feishu', target: 'chat:1', account: 'main', message_id: 'm0' }, ...task }));
}

test('a new project is planned for relay: backlog file, in-progress ledger, autostart; "continue the project" starts its first item', async (t) => {
  const root = await workspace(t);
  const intake = await projectIntake(root, { name: 'site', brief: 'Build a small website' });
  assert.equal(intake.spec.relay, true);
  assert.equal(intake.spec.queues[0].autostart, true);
  const plan = await projectPlan(root, { project: 'site' });
  assert.equal(plan.relay, true);
  assert.equal(plan.startMessage, '走 loop：继续项目 site');
  const spec = await readJson(specFile(root, 'site'));
  assert.equal(spec.backlog, undefined, 'the backlog file is the only copy');
  assert.equal(spec.backlogSource, 'runtime/loops/projects/site/backlog/initial.json');
  assert.equal(spec.acceptanceLedger, 'runtime/loops/projects/site/acceptance-ledger.json');
  assert.equal(spec.relayStatusReconciliation, true);
  assert.equal((await readJson(path.join(root, spec.acceptanceLedger))).status, 'in_progress');
  const backlog = await readJson(path.join(root, spec.backlogSource));
  assert.ok(backlog.tasks.every((item) => item.status === 'ready' && item.autoRun === true && item.scope === 'local_only' && item.humanGateRequired === false));
  assert.deepEqual(backlog.tasks[1].dependsOn, [backlog.tasks[0].id]);
  assert.deepEqual(await projectRelayAdvice(root), [], 'nothing to warn about');

  const started = await route(root, spec.queues[0].queue, '走 loop：继续项目 site');
  assert.equal(started.action, 'project_item_started', JSON.stringify(started));
  assert.equal(started.itemId, 'task-01');

  // A rerun keeps the backlog's progress and the ledger.
  backlog.tasks[0].status = 'completed';
  await writeFile(path.join(root, spec.backlogSource), JSON.stringify(backlog));
  const again = await projectPlan(root, { project: 'site', force: true });
  assert.equal(again.backlogKept, true);
  assert.equal(again.ledgerKept, true);
  assert.equal((await readJson(path.join(root, spec.backlogSource))).tasks[0].status, 'completed');
});

test('--no-relay keeps the previous plan, and doctor leaves it alone', async (t) => {
  const root = await workspace(t);
  await projectIntake(root, { name: 'memo', brief: 'Research the market', relay: false });
  const plan = await projectPlan(root, { project: 'memo' });
  assert.equal(plan.relay, false);
  const spec = await readJson(specFile(root, 'memo'));
  assert.equal(spec.queues[0].autostart, false);
  assert.ok(Array.isArray(spec.backlog) && spec.backlog.every((item) => item.status === 'planned' && item.autoRun === undefined));
  assert.equal(spec.backlogSource, undefined);
  assert.deepEqual(await projectRelayAdvice(root), []);
});

test('a project planned before relay: doctor warns, setup reports without writing, then switches it', async (t) => {
  const root = await workspace(t);
  const items = [
    { id: 'a', title: 'A', task: 'Do A.', status: 'planned' },
    { id: 'b', title: 'B', task: 'Do B.', status: 'planned' }
  ];
  await writeSpec(root, { project: 'old', queues: [{ queue: 'old-dev', kind: 'code', autostart: false }], backlog: items });
  const doctor = await doctorReport(root);
  const warning = doctor.checks.find((check) => check.id === 'project:old:relay_off');
  assert.ok(warning && warning.level === 'warn' && warning.ok === false);
  assert.match(warning.detail.command, /project-relay-setup .*--project old/);

  const before = await readFile(specFile(root, 'old'), 'utf8');
  const dry = await projectRelaySetup(root, { project: 'old' });
  assert.equal(dry.applied, false);
  assert.equal(dry.ok, true);
  assert.equal(await readFile(specFile(root, 'old'), 'utf8'), before, 'a dry run writes nothing');
  assert.deepEqual(dry.startable, []);
  assert.deepEqual(dry.waiting, { not_ready: ['a', 'b'] });
  assert.ok(dry.draft, 'no item can start: a draft request is offered');
  assert.match(dry.draft.command, /--project old --draft-backlog$/);

  const applied = await projectRelaySetup(root, { project: 'old', apply: true });
  assert.equal(applied.applied, true);
  assert.ok(applied.backup);
  const spec = await readJson(specFile(root, 'old'));
  assert.equal(spec.backlog, undefined);
  assert.equal(spec.backlogSource, 'runtime/loops/projects/old/backlog/initial.json');
  assert.deepEqual((await readJson(path.join(root, spec.backlogSource))).tasks, items);
  assert.equal((await readJson(path.join(root, spec.acceptanceLedger))).status, 'in_progress');
  assert.equal(spec.queues[0].autostart, true);
  assert.equal(spec.relayStatusReconciliation, true);
  assert.deepEqual((await projectRelayAdvice(root)).map((entry) => entry.code), ['relay_stalled'], 'relay is on, but these items were not written for it');

  // The reviewed draft becomes the backlog; the old one stays as history.
  await writeFile(path.join(root, 'runtime/loops/projects/old/backlog/relay-backlog.json'), JSON.stringify({ items: items.map((item) => ({ ...item, ...ready, ...(item.id === 'b' ? { dependsOn: ['a'] } : {}) })) }));
  const switched = await projectRelaySetup(root, { project: 'old', backlog: 'runtime/loops/projects/old/backlog/relay-backlog.json', apply: true });
  assert.deepEqual(switched.startable, ['a']);
  assert.equal(switched.draft, undefined);
  const after = await readJson(specFile(root, 'old'));
  assert.equal(after.backlogSource, 'runtime/loops/projects/old/backlog/relay-backlog.json');
  assert.equal(after.historyBacklog, 'runtime/loops/projects/old/backlog/initial.json');

  // An embedded backlog already written by project-plan is not exported again;
  // passing --backlog at once keeps it as history.
  await writeSpec(root, { project: 'old2', queues: [{ queue: 'old-dev', kind: 'code' }], backlog: items });
  const initial = path.join(root, 'runtime/loops/projects/old2/backlog/initial.json');
  await mkdir(path.dirname(initial), { recursive: true });
  await writeFile(initial, JSON.stringify({ tasks: items }));
  await writeFile(path.join(root, 'runtime/loops/projects/old2/backlog/relay-backlog.json'), JSON.stringify({ items: items.map((item) => ({ ...item, ...ready })) }));
  await projectRelaySetup(root, { project: 'old2', backlog: 'runtime/loops/projects/old2/backlog/relay-backlog.json', apply: true });
  const old2 = await readJson(specFile(root, 'old2'));
  assert.equal(old2.backlog, undefined);
  assert.equal(old2.historyBacklog, 'runtime/loops/projects/old2/backlog/initial.json');
  assert.deepEqual(await readJson(initial), { tasks: items });
  const rerun = await projectRelaySetup(root, { project: 'old', apply: true });
  assert.deepEqual(rerun.changes, []);
  assert.equal(rerun.backup, undefined, 'nothing changed, nothing rewritten');
});

test('an existing terminal contract is used as is; a broad task is reported and replaced from its conversation', async (t) => {
  const root = await workspace(t);
  await mkdir(path.join(root, 'docs'), { recursive: true });
  await writeFile(path.join(root, 'docs/backlog.json'), JSON.stringify({ items: [{ id: 'x1', title: 'X1', task: 'Do X1.', ...ready }] }));
  await writeFile(path.join(root, 'docs/contract.json'), JSON.stringify({ status: 'in_progress' }));
  await writeSpec(root, { project: 'cw', queues: [{ queue: 'agent-tasks', kind: 'standard' }], backlogSource: 'docs/backlog.json', terminalContract: 'docs/contract.json' });
  await putTask(root, 'agent-tasks', 'inbox', { id: 'broad-1', title: 'Continue cw', body: 'continue the whole project', projectId: 'cw' });

  const advice = await projectRelayAdvice(root, { queue: 'agent-tasks' });
  assert.deepEqual(advice.map((entry) => entry.code), ['relay_off', 'unbound_project_task']);
  const dry = await projectRelaySetup(root, { project: 'cw' });
  assert.deepEqual(dry.unboundTasks.map((task) => task.taskId), ['broad-1']);
  assert.ok(!dry.changes.some((change) => change.startsWith('acceptanceLedger')), 'the terminal contract is the acceptance record');
  await projectRelaySetup(root, { project: 'cw', apply: true });
  const spec = await readJson(specFile(root, 'cw'));
  assert.equal(spec.acceptanceLedger, undefined);
  assert.equal(spec.terminalContract, 'docs/contract.json');

  const relayOn = await projectRelayAdvice(root);
  assert.deepEqual(relayOn.map((entry) => entry.code), ['unbound_project_task']);
  assert.equal(relayOn[0].message, '走 loop：继续项目 cw');
  const started = await route(root, 'agent-tasks', '走 loop：替换当前任务：继续项目 cw');
  assert.equal(started.action, 'project_item_started', JSON.stringify(started));
  assert.deepEqual(started.replacedTaskIds, ['broad-1']);
  assert.deepEqual(await projectRelayAdvice(root), []);
});

test('setup refuses what it must not decide, and the CLI says so', async (t) => {
  const root = await workspace(t);
  await mkdir(path.join(root, 'docs'), { recursive: true });
  await writeFile(path.join(root, 'docs/backlog.json'), JSON.stringify({ items: [{ id: 'x1', title: 'X1', task: 'Do X1.', ...ready }] }));
  await writeFile(path.join(root, 'docs/ledger.json'), JSON.stringify({ status: 'blocked' }));
  await writeSpec(root, { project: 'p1', queues: [{ queue: 'q', kind: 'standard' }], backlogSource: 'docs/backlog.json', acceptanceLedger: 'docs/ledger.json' });
  const before = await readFile(specFile(root, 'p1'), 'utf8');
  const blocked = await projectRelaySetup(root, { project: 'p1', apply: true });
  assert.equal(blocked.applied, false);
  assert.deepEqual(blocked.problems.map((problem) => problem.code), ['acceptance_status']);
  assert.equal(await readFile(specFile(root, 'p1'), 'utf8'), before);
  await assert.rejects(run(process.execPath, [cli, 'project-relay-setup', '--root', root, '--project', 'p1', '--apply']), (error) => error.code === 1 && /problem: .*"blocked"/.test(error.stdout));

  // An accepted project is done: no warning, no switch.
  await writeFile(path.join(root, 'docs/ledger.json'), JSON.stringify({ status: 'accepted' }));
  assert.deepEqual(await projectRelayAdvice(root), []);
  assert.deepEqual((await projectRelaySetup(root, { project: 'p1' })).problems.map((problem) => problem.code), ['project_accepted']);

  // Two queues: which one relay runs on is the person's choice.
  await writeSpec(root, { project: 'p2', queues: [{ queue: 'a', kind: 'standard' }, { queue: 'b', kind: 'code' }], backlogSource: 'docs/backlog.json' });
  assert.deepEqual((await projectRelaySetup(root, { project: 'p2' })).problems.map((problem) => problem.code), ['queue_required']);
  const chosen = await projectRelaySetup(root, { project: 'p2', queue: 'b', apply: true });
  assert.equal(chosen.applied, true);
  const spec = await readJson(specFile(root, 'p2'));
  assert.deepEqual(spec.queues.map((entry) => Boolean(entry.autostart)), [false, true]);
  const { stdout } = await run(process.execPath, [cli, 'project-relay-setup', '--root', root, '--project', 'p2', '--queue', 'b']);
  assert.match(stdout, /change: none \(already set up\)/);
  assert.match(stdout, /startable now: x1/);
  assert.deepEqual((await readdir(path.join(root, 'configs/loops/projects'))).filter((file) => file.includes('.bak-')).length, 1);
});

test('a backlog not written for relay: the loop drafts one, a person reviews it, --use-draft switches to it', async (t) => {
  const root = await workspace(t);
  await mkdir(path.join(root, 'docs'), { recursive: true });
  const messy = { tasks: [{ id: 'CW-01', title: 'Store', status: 'partial', units: [{ id: 'CW-01.1', status: 'planned' }] }, { id: 'CW-02', title: 'Admin', status: 'local_done' }] };
  await writeFile(path.join(root, 'docs/BACKLOG.json'), JSON.stringify(messy));
  await writeFile(path.join(root, 'docs/contract.json'), JSON.stringify({ status: 'in_progress' }));
  await writeSpec(root, { project: 'cw', queues: [{ queue: 'agent-tasks', kind: 'standard' }], backlogSource: 'docs/BACKLOG.json', terminalContract: 'docs/contract.json' });
  const inbox = async () => (await readdir(path.join(root, 'runtime/loops/agent-tasks/inbox')).catch(() => [])).filter((file) => file.endsWith('.json'));

  const report = await projectRelaySetup(root, { project: 'cw' });
  assert.match(report.draft.command, /--project cw --draft-backlog$/);
  assert.ok(report.nextSteps.some((step) => step.includes('--draft-backlog')));

  const dry = await projectRelaySetup(root, { project: 'cw', draftBacklog: true });
  assert.equal(dry.applied, false);
  assert.deepEqual(await inbox(), [], 'a dry run queues nothing');
  assert.equal(dry.draftDestination, 'docs/relay-backlog.json');
  // The task reads and writes a local draft: nothing in it reads as a risky action.
  for (const word of ['send', 'publish', 'deploy', 'prod', 'credential', 'secret', 'token', 'delete', 'remove', 'drop', 'kill', 'external', 'migration']) {
    assert.ok(!`${dry.task.title}\n${dry.task.body}`.toLowerCase().includes(word), word);
  }

  const queued = await projectRelaySetup(root, { project: 'cw', draftBacklog: true, apply: true, ...source });
  assert.equal(queued.applied, true);
  assert.equal(queued.announced, true);
  const [file] = await inbox();
  const task = await readJson(path.join(root, 'runtime/loops/agent-tasks/inbox', file));
  assert.equal(task.id, queued.taskId);
  assert.ok(task.body.startsWith('[relay-backlog-draft:cw]'));
  assert.equal(task.projectId, undefined, 'not a project task: no relay, no unbound warning');
  assert.equal(task.taskScope, 'scoped_task');
  assert.equal(task.source.message_id, 'm1');
  assert.match(await readFile(path.join(root, queued.rules), 'utf8'), /"humanGateRequired": false/);
  assert.equal(JSON.stringify(await readJson(specFile(root, 'cw'))).includes('autostart'), false, 'the project is not changed');
  assert.ok(!(await projectRelayAdvice(root)).some((entry) => entry.code === 'unbound_project_task'));
  assert.deepEqual((await projectRelaySetup(root, { project: 'cw', draftBacklog: true, apply: true })).problems.map((problem) => problem.code), ['draft_running']);
  assert.deepEqual((await projectRelaySetup(root, { project: 'cw', useDraft: true })).problems.map((problem) => problem.code), ['draft_not_finished']);

  // The task finished and wrote its draft.
  await mkdir(path.join(root, 'runtime/loops/agent-tasks/done'), { recursive: true });
  await writeFile(path.join(root, 'runtime/loops/agent-tasks/done', file), JSON.stringify({ ...task, status: 'completed' }));
  await rm(path.join(root, 'runtime/loops/agent-tasks/inbox', file));
  const draftItems = [{ id: 'D-01', title: 'Store unit', task: 'Finish CW-01.1.', ...ready }, { id: 'X-01', title: 'Payment account', task: 'Needs the account.', status: 'blocked', autoRun: false, humanGateRequired: true }];
  const draftFile = path.join(root, queued.draftFile);
  await mkdir(path.dirname(draftFile), { recursive: true });
  await writeFile(draftFile, JSON.stringify({ version: 1, project: 'cw', items: draftItems }));
  const ready_ = await projectRelaySetup(root, { project: 'cw' });
  assert.equal(ready_.draftTask.written, true);
  assert.ok(ready_.nextSteps.some((step) => step.startsWith('A draft is ready')));

  const preview = await projectRelaySetup(root, { project: 'cw', useDraft: true });
  assert.deepEqual(preview.startable, ['D-01']);
  assert.deepEqual(preview.waiting, { not_ready: ['X-01'] });
  assert.ok(preview.changes.some((change) => change.startsWith('backlog: copy the draft')));
  await assert.rejects(readFile(path.join(root, 'docs/relay-backlog.json')), 'a dry run copies nothing');

  const switched = await projectRelaySetup(root, { project: 'cw', useDraft: true, apply: true });
  assert.equal(switched.applied, true);
  assert.equal(await readFile(path.join(root, 'docs/relay-backlog.json'), 'utf8'), await readFile(draftFile, 'utf8'));
  const spec = await readJson(specFile(root, 'cw'));
  assert.equal(spec.backlogSource, 'docs/relay-backlog.json');
  assert.equal(spec.historyBacklog, 'docs/BACKLOG.json');
  assert.deepEqual(await readJson(path.join(root, 'docs/BACKLOG.json')), messy, 'the old backlog is untouched');
  const started = await route(root, 'agent-tasks', '走 loop：继续项目 cw');
  assert.equal(started.action, 'project_item_started', JSON.stringify(started));
  assert.equal(started.itemId, 'D-01');

  // A used draft is not offered again, nor switched to twice.
  assert.ok(!(await projectRelaySetup(root, { project: 'cw' })).nextSteps.some((step) => step.startsWith('A draft is ready')));
  assert.deepEqual((await projectRelaySetup(root, { project: 'cw', useDraft: true })).problems.map((problem) => problem.code), ['draft_already_used']);

  // A new draft does not silently replace the backlog relay records progress in.
  const live = path.join(root, 'docs/relay-backlog.json');
  await writeFile(live, JSON.stringify({ version: 1, project: 'cw', items: [{ ...draftItems[0], status: 'completed' }, draftItems[1]] }));
  const second = await projectRelaySetup(root, { project: 'cw', draftBacklog: true, apply: true });
  assert.equal(second.applied, true, JSON.stringify(second.problems));
  const secondFile = (await readdir(path.join(root, 'runtime/loops/agent-tasks/inbox'))).find((name) => name.startsWith(second.taskId));
  await rename(path.join(root, 'runtime/loops/agent-tasks/inbox', secondFile), path.join(root, 'runtime/loops/agent-tasks/done', secondFile));
  const secondDraft = path.join(root, second.draftFile);
  await mkdir(path.dirname(secondDraft), { recursive: true });
  await writeFile(secondDraft, JSON.stringify({ version: 1, project: 'cw', items: [draftItems[0]] }));
  const refused = await projectRelaySetup(root, { project: 'cw', useDraft: true, apply: true });
  assert.deepEqual(refused.problems.map((problem) => problem.code), ['draft_destination_exists']);
  assert.match(refused.problems[0].detail, /project's backlog, where relay records progress/);
  const before = await readFile(live, 'utf8');
  const forced = await projectRelaySetup(root, { project: 'cw', useDraft: true, apply: true, force: true });
  assert.equal(forced.applied, true);
  const backups = (await readdir(path.join(root, 'docs'))).filter((name) => name.startsWith('relay-backlog.json.bak-'));
  assert.equal(backups.length, 1);
  assert.equal(await readFile(path.join(root, 'docs', backups[0]), 'utf8'), before, 'the replaced backlog is backed up');
});

test('the draft task gets its low-risk contract from its registration, whatever the project is called', async (t) => {
  const root = await workspace(t);
  await mkdir(path.join(root, 'docs'), { recursive: true });
  await writeFile(path.join(root, 'docs/backlog.json'), JSON.stringify({ tasks: [{ id: 'a', status: 'partial' }] }));
  // "product-site" contains "prod": a keyword reading of the text would gate it.
  await writeSpec(root, { project: 'product-site', queues: [{ queue: 'q', kind: 'standard' }], backlogSource: 'docs/backlog.json' });
  const queued = await projectRelaySetup(root, { project: 'product-site', draftBacklog: true, apply: true });
  const [file] = await readdir(path.join(root, 'runtime/loops/q/inbox'));
  const task = await readJson(path.join(root, 'runtime/loops/q/inbox', file));
  assert.equal(task.id, queued.taskId);
  assert.equal((await writeTaskContract(root, 'q', task)).contract.risk_level, 'L1');
  // A task that only carries the marker (not the registered one) is judged by its words.
  const forged = { ...task, id: `${task.id}-copy`, body: `${task.body}\nAlso deploy it.` };
  assert.equal((await writeTaskContract(root, 'q', forged)).contract.risk_level, 'L3');
  // One draft task per project, whichever queue is named.
  await writeSpec(root, { project: 'product-site', queues: [{ queue: 'q', kind: 'standard' }, { queue: 'q2', kind: 'standard' }], backlogSource: 'docs/backlog.json' });
  assert.deepEqual((await projectRelaySetup(root, { project: 'product-site', queue: 'q2', draftBacklog: true, apply: true })).problems.map((problem) => problem.code), ['draft_running']);
});

test('project-plan --force keeps the relay setup the project relies on', async (t) => {
  const root = await workspace(t);
  await projectIntake(root, { name: 'site', brief: 'Build a small website' });
  await projectPlan(root, { project: 'site' });
  await mkdir(path.join(root, 'docs'), { recursive: true });
  await writeFile(path.join(root, 'docs/backlog.json'), JSON.stringify({ items: [{ id: 'x', title: 'X', task: 'Do X.', ...ready }] }));
  await writeFile(path.join(root, 'docs/ledger.json'), JSON.stringify({ status: 'accepted' }));
  const spec = await readJson(specFile(root, 'site'));
  await writeFile(specFile(root, 'site'), JSON.stringify({ ...spec, backlogSource: 'docs/backlog.json', historyBacklog: spec.backlogSource, acceptanceLedger: 'docs/ledger.json' }));
  const rerun = await projectPlan(root, { project: 'site', force: true });
  const after = await readJson(specFile(root, 'site'));
  assert.equal(after.backlogSource, 'docs/backlog.json');
  assert.equal(after.historyBacklog, 'runtime/loops/projects/site/backlog/initial.json');
  assert.equal(after.acceptanceLedger, 'docs/ledger.json', 'an accepted project stays accepted');
  assert.equal(rerun.backlogKept, true);

  // An intake made before relay planning (no relay field) does not turn relay off.
  const intake = path.join(root, 'runtime/loops/projects/site/intake/latest.json');
  const artifact = await readJson(intake);
  delete artifact.project.relay;
  artifact.project.queues = artifact.project.queues.map((entry) => ({ ...entry, autostart: false }));
  await writeFile(intake, JSON.stringify(artifact));
  await projectPlan(root, { project: 'site', force: true });
  const kept = await readJson(specFile(root, 'site'));
  assert.equal(kept.backlogSource, 'docs/backlog.json');
  assert.equal(kept.queues[0].autostart, true);
  assert.equal(kept.backlog, undefined);
});

test('a kept backlog relay cannot start is reported by project-plan and doctor', async (t) => {
  const root = await workspace(t);
  await projectIntake(root, { name: 'old', brief: 'Build a small website' });
  const initial = path.join(root, 'runtime/loops/projects/old/backlog/initial.json');
  await mkdir(path.dirname(initial), { recursive: true });
  await writeFile(initial, JSON.stringify({ tasks: [{ id: 'task-01', title: 'A', task: 'Do A.', status: 'planned' }] }));
  const plan = await projectPlan(root, { project: 'old' });
  assert.deepEqual(plan.relayStartable, []);
  assert.match(plan.relayWarning, /No backlog item can start \(not_ready: task-01\)/);
  const advice = await projectRelayAdvice(root);
  assert.deepEqual(advice.map((entry) => entry.code), ['relay_stalled']);
  assert.deepEqual(advice[0].waiting, { not_ready: ['task-01'] });
});

test('an embedded backlog that diverged from its file is the person\'s call; --no-relay projects get no warnings', async (t) => {
  const root = await workspace(t);
  const items = [{ id: 'task-01', title: 'A', task: 'Do A.', status: 'completed' }, { id: 'task-99', title: 'Z', task: 'Do Z.', status: 'planned' }];
  await writeSpec(root, { project: 'emb', queues: [{ queue: 'q', kind: 'standard' }], backlog: items });
  const initial = path.join(root, 'runtime/loops/projects/emb/backlog/initial.json');
  await mkdir(path.dirname(initial), { recursive: true });
  await writeFile(initial, JSON.stringify({ tasks: [{ ...items[0], status: 'planned' }] }));
  const report = await projectRelaySetup(root, { project: 'emb', apply: true });
  assert.equal(report.applied, false);
  assert.equal(report.problems[0].code, 'embedded_backlog_differs');
  assert.match(report.problems[0].detail, /task-01, task-99/);
  assert.ok(Array.isArray((await readJson(specFile(root, 'emb'))).backlog), 'nothing written');

  await writeSpec(root, { project: 'manual', relay: false, queues: [{ queue: 'm', kind: 'standard' }], backlog: items });
  await putTask(root, 'm', 'inbox', { id: 'm-1', title: 'Work on manual', body: 'work', projectId: 'manual' });
  assert.ok(!(await projectRelayAdvice(root)).some((entry) => entry.project === 'manual'));

  const { stdout } = await run(process.execPath, [cli, 'project-relay-setup', '--root', root, '--project', 'emb']).catch((error) => error);
  assert.match(stdout, /problem: The config's embedded backlog/);
  assert.doesNotMatch(stdout, /Run again with --apply/, 'nothing to apply while a problem stands');
});

test('planning a project again keeps relayAfterQueueApproval', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'relay-approval-'));
  try {
    await projectIntake(root, { name: 'site', brief: 'Build a web app', type: 'web_app' });
    await projectPlan(root, { project: 'site' });
    const file = path.join(root, 'configs/loops/projects/site.json');
    const spec = async () => JSON.parse(await readFile(file, 'utf8'));
    assert.equal('relayAfterQueueApproval' in await spec(), false);
    await writeFile(file, JSON.stringify({ ...await spec(), relayAfterQueueApproval: true }));
    await projectPlan(root, { project: 'site', force: true });
    assert.equal((await spec()).relayAfterQueueApproval, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
