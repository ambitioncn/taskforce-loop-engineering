#!/usr/bin/env node
// The acceptance judge must apply blocker scope at the real review entry
// point (writeAcceptanceReviews), not only at gate raising.
//
// Recurrence under test (openreel-p0-p2 cp228): a worker copied another
// project's historical owner-only acknowledgement (openreel-libtv-parity)
// into a checkpoint of a task bound to openreel-production with
// authorization_state=missing / needed_when=now / materialize=true. The judge
// turned it into a current blocker for a project it has nothing to do with.
// It must now be mechanically rejected AND returned as a diagnosable
// revision finding - never silently dropped, and never accepted as written.
// Everything genuinely blocking still fails closed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { writeAcceptanceReviews } from '../lib/core.mjs';

const taskId = 'scope-task';
const queue = 'scopeq';
const contract = { task_id: taskId, task_scope: 'project', requires_human_gate: false, constraints: { blocked_actions: [] } };
const acceptance = { functional_checks: [], regression_checks: [], negative_tests: [], edge_cases: [], manual_review: [], automation: [], rubric: [{ id: 'works', required: true }] };
const devPlan = { plan: { checkpoints: [{ id: 'm' }] }, checkpointsDir: 'checkpoints', reviewsDir: 'reviews' };

// The verbatim shape of the cp228 foreign blocker.
const LIBTV = {
  action: 'Run project-reconcile --no-change for openreel-libtv-parity to acknowledge the historical amendment.',
  required_authority: 'Owner-only: a worker cannot run project-reconcile --no-change.',
  authorization_state: 'missing',
  needed_when: 'now',
  materialize: true
};
// A real, current, same-project owner gate.
const OWN_GATE = {
  action: 'Publish the openreel-production release build.',
  required_authority: 'Owner authorization for a production deploy of openreel-production.',
  authorization_state: 'missing',
  needed_when: 'now',
  materialize: true
};

const checkpoint = (blockers, extra = {}) => ({
  task_id: taskId, checkpoint_id: 'cp1', milestone_id: 'm',
  status: blockers.length ? 'blocked' : 'ready_for_acceptance',
  summary: 'Work done.', verification: ['npm test: passed'], risks: [], files_changed: ['a.txt'],
  blockers, ...extra
});

async function workspace() {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-blocker-scope-judge-'));
  const write = async (file, value) => {
    await mkdir(path.dirname(path.join(root, file)), { recursive: true });
    await writeFile(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value));
  };
  for (const project of ['openreel-production', 'openreel-libtv-parity', 'other-product']) {
    await write(`configs/loops/projects/${project}.json`, { schemaVersion: 1, project, type: 'web_app', goal: 'g', queues: [{ queue, kind: 'standard' }], backlogSource: `state/${project}.json` });
  }
  await write('docs/libtv-dependency.md', 'the parity build blocks the production cut\n');
  await mkdir(path.join(root, 'checkpoints'), { recursive: true });
  return { root, write };
}

const judge = async (root, blockers, { projectId = 'openreel-production', extra = {} } = {}) => {
  await writeFile(path.join(root, 'checkpoints', 'cp1.json'), JSON.stringify(checkpoint(blockers, extra)));
  await rm(path.join(root, 'reviews'), { recursive: true, force: true });
  const result = await writeAcceptanceReviews(root, queue, { id: taskId, ...(projectId ? { projectId } : {}) }, { contract }, { plan: acceptance }, devPlan, {});
  const entry = result.reviews.find((review) => review.checkpointId === 'cp1');
  // The written review artifact is what the judge and the worker's compact
  // state are built from; the summary entry is the dispatch-side view.
  const artifact = JSON.parse(await readFile(path.join(root, 'reviews', 'cp1.json'), 'utf8'));
  return { ...artifact, entry, failed: artifact.failed, blocked: artifact.blocked };
};
const texts = (entries) => (entries ?? []).map((entry) => typeof entry === 'string' ? entry : `${entry.check ?? ''} ${entry.evidence ?? ''}`).join('\n');

test('cp228 recurrence: a foreign-project blocker is rejected with a diagnosable revision, and a real blocker still blocks', async () => {
  const { root } = await workspace();
  try {
    // 1. Exactly cp228: one real own-project gate + the foreign libtv ack.
    const both = await judge(root, [OWN_GATE, LIBTV]);
    assert.equal(both.status, 'blocked', 'the real own-project gate still blocks');
    assert.match(texts(both.blocked), /openreel-production release build/);
    assert.doesNotMatch(texts(both.blocked), /openreel-libtv-parity/, 'the foreign ack is not a current blocker');
    const finding = (both.failed ?? []).find((entry) => entry.check === 'blocker_scope');
    assert.ok(finding, 'the rejected foreign blocker is reported as a revision finding, not dropped');
    assert.equal(finding.code, 'foreign_project_blocker_without_dependency_evidence');
    assert.deepEqual(finding.blocker_project, ['openreel-libtv-parity']);
    assert.equal(finding.task_project, 'openreel-production');
    assert.match(finding.suggested_fix, /cross_project_dependency/);
    // The compact worker view keeps the diagnosis (evidence is truncated).
    const compact = both.entry.findings.failed.find((item) => item.check === 'blocker_scope');
    assert.match(compact.evidence, /not current for this task \(foreign_project_blocker_without_dependency_evidence\)/);
    assert.match(compact.evidence, /openreel-libtv-parity, not the bound project openreel-production/);
    assert.equal(both.rejected_blockers.length, 1);
    assert.match(both.blocker_scope_hint, /openreel-production/);

    // 2. The foreign ack alone: the task is not blocked, and the checkpoint
    //    is still not accepted as written (the worker must restate it).
    const alone = await judge(root, [LIBTV]);
    assert.equal(alone.status, 'revise');
    assert.equal(alone.next_action, 'development_revision');
    assert.deepEqual(alone.blocked, []);
    assert.ok((alone.failed ?? []).some((entry) => entry.check === 'blocker_scope'));

    // 3. Same blocker, under the project it actually belongs to: blocks.
    const own = await judge(root, [LIBTV], { projectId: 'openreel-libtv-parity' });
    assert.equal(own.status, 'blocked');
    assert.equal(own.rejected_blockers, undefined);

    // 4. An incomplete dependency claim is rejected, and says what is missing.
    const incomplete = await judge(root, [{ ...LIBTV, cross_project_dependency: { project: 'openreel-libtv-parity' } }]);
    assert.equal(incomplete.status, 'revise');
    const partial = incomplete.failed.find((entry) => entry.check === 'blocker_scope');
    assert.equal(partial.code, 'incomplete_cross_project_dependency');
    assert.match(partial.evidence, /cross_project_dependency\.evidence/);

    // 5. A complete cross-project dependency with evidence that exists: blocks.
    const real = await judge(root, [{ ...LIBTV, cross_project_dependency: { project: 'openreel-libtv-parity', item_id: 'LIBTV-9', blocks_current: 'the production cut ships the parity build', evidence: ['docs/libtv-dependency.md'] } }]);
    assert.equal(real.status, 'blocked');
    assert.equal(real.rejected_blockers, undefined);

    // 6. Fail closed: mixed attribution, an unknown project, a plain-text
    //    legacy blocker and a global authority all keep blocking.
    for (const [name, blocker] of [
      ['mixed', { ...LIBTV, action: 'openreel-production cannot cut until openreel-libtv-parity is acknowledged' }],
      ['unknown', { ...LIBTV, project: 'some-unconfigured-project' }],
      ['legacy', 'Owner must acknowledge the openreel-libtv-parity amendment'],
      ['global', { action: 'npm publish the runtime', required_authority: 'Owner authorization for an npm publish', authorization_state: 'missing', needed_when: 'now', materialize: true }]
    ]) {
      const review = await judge(root, [blocker]);
      assert.equal(review.status, 'blocked', `${name} blocker must fail closed`);
      assert.equal(review.rejected_blockers, undefined, `${name} blocker must not be demoted`);
    }

    // 7. Historical compatibility: a task with no project binding keeps the
    //    pre-scope behaviour exactly - every unauthorized blocker is current.
    const unbound = await judge(root, [LIBTV], { projectId: null });
    assert.equal(unbound.status, 'blocked');
    assert.equal(unbound.rejected_blockers, undefined);

    // 8. A clean checkpoint is still accepted, with and without a binding.
    for (const projectId of ['openreel-production', null]) {
      const clean = await judge(root, [], { projectId });
      assert.equal(clean.status, 'accepted', 'scope validation does not disturb a clean checkpoint');
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
