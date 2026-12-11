import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { revisionCoverageErrors, checkpointBindingErrors } from '../lib/checkpoint-protocol.mjs';
import { checkCheckpointClocks, checkpointClockInstructions } from '../lib/checkpoint-clocks.mjs';
import { writeAcceptanceReviews, buildFinalJudgement } from '../lib/core.mjs';
const valid = [{ checkpoint_id: 'cp1', checkpoint_sha256: 'a'.repeat(64), resolution: 'Integrated existing phase after full regression', verification: ['full suite passed'] }];
test('coverage is optional, never prose; typed entries bind real checkpoint verification', () => {
  assert.deepEqual(revisionCoverageErrors(null, []), []);
  assert.deepEqual(revisionCoverageErrors(undefined, []), []);
  assert.deepEqual(revisionCoverageErrors(valid, ['full suite passed']), []);
  for (const bad of ['phase completed', {}, [], [null], [{ ...valid[0], checkpoint_sha256: 'guess' }], [{ ...valid[0], resolution: '' }], [{ ...valid[0], verification: [] }], [...valid, ...valid]]) {
    assert.ok(revisionCoverageErrors(bad, ['full suite passed']).length, JSON.stringify(bad));
  }
  assert.match(revisionCoverageErrors(valid, ['different test']).join(';'), /verbatim/);
});
test('current-run preflight fails prose before submission; ordered revision leaves historical bytes untouched', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'checkpoint-protocol-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const current = { task_id: 'task', checkpoint_id: 'cp2', milestone_id: 'unit', loop_run_id: 'run', sequence: 2, created_at: new Date().toISOString(), verification: ['full suite passed'], revision_coverage: 'prose' };
  const file = path.join(dir, 'cp2.json'); await writeFile(file, JSON.stringify(current));
  const before = await readFile(file);
  const red = await checkCheckpointClocks(dir, 'run'); assert.equal(red.ok, false);
  assert.match(red.errors.flatMap(x => x.errors).join(';'), /revision_coverage must be null/);
  const cli = fileURLToPath(new URL('./checkpoint-preflight.mjs', import.meta.url));
  assert.equal(spawnSync(process.execPath, [cli, dir, 'run'], { encoding: 'utf8' }).status, 1);
  const later = { ...current, checkpoint_id: 'cp3', loop_run_id: 'new-run', sequence: 3, created_at: new Date(Date.parse(current.created_at) + 10).toISOString(), revision_coverage: null };
  await writeFile(path.join(dir, 'cp3.json'), JSON.stringify(later));
  assert.equal((await checkCheckpointClocks(dir, 'new-run', { nowMs: Date.parse(later.created_at) })).ok, true);
  assert.deepEqual(await readFile(file), before);
});
test('single review, final judgement and revision diagnosis agree on malformed coverage', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'coverage-review-')); t.after(() => rm(root, { recursive: true, force: true }));
  const { mkdir } = await import('node:fs/promises'); await mkdir(path.join(root, 'checkpoints'));
  const cp = { task_id: 'task', checkpoint_id: 'cp2', milestone_id: 'unit', status: 'ready_for_acceptance', summary: 'Business verified', verification: ['full suite passed'], blockers: [], risks: [], revision_coverage: 'phase completion prose' };
  await writeFile(path.join(root, 'checkpoints/cp2.json'), JSON.stringify(cp));
  const contract = { task_id: 'task', requires_human_gate: false };
  const acceptance = { functional_checks: [], regression_checks: [], negative_tests: [], edge_cases: [], manual_review: [], automation: [], rubric: [] };
  const plan = { checkpoints: [{ id: 'unit' }] };
  const reviews = await writeAcceptanceReviews(root, 'probe', { id: 'task' }, { contract }, { plan: acceptance }, { plan, checkpointsDir: 'checkpoints', reviewsDir: 'reviews' }, { persist: false });
  assert.equal(reviews.reviews[0].status, 'revise', 'not a misleading accepted single review');
  assert.ok(reviews.reviews[0].findings.failed.some(x => x.check === 'revision_coverage_structure'));
  const final = buildFinalJudgement(contract, acceptance, plan, { count: 1 }, reviews, { dispatchStatus: 'completed' });
  assert.equal(final.outcome, 'needs_revision'); assert.match(final.reasons.join(';'), /revision_coverage must be null/);
});
test('worker instructions describe null default and typed coverage without encouraging history edits', () => {
  const s = checkpointClockInstructions({ LOOP_CHECKPOINTS_DIR: '/tmp/checkpoints', LOOP_RUN_ID: 'run' });
  assert.match(s, /NEVER write prose/); assert.match(s, /checkpoint_sha256/); assert.match(s, /not business acceptance/);
});

test('assigned checkpoint/task/milestone identities cannot be silently renamed', () => {
  const schema = { task_id: 'task', checkpoint_id: 'cp3', milestone_id: 'business-unit' };
  assert.deepEqual(checkpointBindingErrors(schema, schema), []);
  for (const field of Object.keys(schema)) assert.match(checkpointBindingErrors({ ...schema, [field]: 'wrong' }, schema).join(';'), new RegExp(field));
});

test('a project worker may repair or rewrite a planned milestone; the preflight survives a broken plan file', async t => {
  const schema = { task_id: 'task', checkpoint_id: 'cp3', milestone_id: 'cp3' };
  assert.deepEqual(checkpointBindingErrors({ task_id: 'task', checkpoint_id: 'cp3', milestone_id: 'cp2' }, schema, ['cp1', 'cp2']), []);
  // A rewrite in place keeps its own file's ID...
  assert.deepEqual(checkpointBindingErrors({ task_id: 'task', checkpoint_id: 'cp2', milestone_id: 'cp2' }, schema, ['cp1', 'cp2'], 'cp2'), []);
  // ...but the assigned file cannot take another planned milestone's ID.
  assert.match(checkpointBindingErrors({ task_id: 'task', checkpoint_id: 'cp1', milestone_id: 'cp1' }, schema, ['cp1', 'cp2'], 'cp3').join(';'), /checkpoint_id/);
  assert.match(checkpointBindingErrors({ task_id: 'task', checkpoint_id: 'cp3', milestone_id: 'invented' }, schema, ['cp1', 'cp2']).join(';'), /milestone_id/);
  assert.match(checkpointBindingErrors({ task_id: 'other', checkpoint_id: 'cp3', milestone_id: 'cp3' }, schema, ['cp3']).join(';'), /task_id/);
  const root = await mkdtemp(path.join(tmpdir(), 'preflight-plan-')); t.after(() => rm(root, { recursive: true, force: true }));
  const { mkdir } = await import('node:fs/promises'); await mkdir(path.join(root, 'checkpoints'));
  await writeFile(path.join(root, 'checkpoints/cp1.json'), JSON.stringify({ task_id: 'task', checkpoint_id: 'cp1', loop_run_id: 'run', created_at: '2999-01-01T00:00:00.000Z', sequence: 1 }));
  await writeFile(path.join(root, 'plan.json'), '{');
  const out = spawnSync(process.execPath, [fileURLToPath(new URL('./checkpoint-preflight.mjs', import.meta.url)), path.join(root, 'checkpoints'), 'run'], { env: { ...process.env, LOOP_DEV_PLAN_FILE: path.join(root, 'plan.json') }, encoding: 'utf8' });
  assert.equal(out.status, 1, out.stderr);
  assert.match(out.stdout, /created_at/);
});

test('prose coverage on an in-progress record keeps it a phase record', async () => {
  const contract = { task_id: 'task', task_scope: 'project', requires_human_gate: false };
  const acceptance = { functional_checks: [], regression_checks: [], negative_tests: [], edge_cases: [], manual_review: [], automation: [], rubric: [] };
  const root = await mkdtemp(path.join(tmpdir(), 'phase-prose-'));
  const { mkdir } = await import('node:fs/promises'); await mkdir(path.join(root, 'checkpoints'));
  const cp = { task_id: 'task', checkpoint_id: 'cp1', milestone_id: 'cp1', status: 'in_progress', summary: 'midway', verification: ['unit tests passed'], blockers: [], risks: [], revision_coverage: 'phase completed' };
  await writeFile(path.join(root, 'checkpoints/cp1.json'), JSON.stringify(cp));
  const reviews = await writeAcceptanceReviews(root, 'probe', { id: 'task' }, { contract }, { plan: acceptance }, { plan: { checkpoints: [{ id: 'cp1' }] }, checkpointsDir: 'checkpoints', reviewsDir: 'reviews' }, { persist: false });
  assert.ok(!JSON.stringify(reviews).includes('revision_coverage_structure'), JSON.stringify(reviews));
  await rm(root, { recursive: true, force: true });
});

test('a new ordered native revision repairs protocol metadata without editing failed history or claiming project completion', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'coverage-repair-')); t.after(() => rm(root, { recursive: true, force: true }));
  const { mkdir } = await import('node:fs/promises'); await mkdir(path.join(root, 'checkpoints'));
  const base = { task_id: 'task', milestone_id: 'unit', status: 'ready_for_acceptance', summary: 'Business verified', verification: ['existing full suite passed'], blockers: [], risks: [], project_completion: { status: 'in_progress', remaining: ['next original business item'] } };
  const old = { ...base, checkpoint_id: 'cp2', sequence: 2, revision_coverage: 'prose' };
  const bytes = JSON.stringify(old); await writeFile(path.join(root, 'checkpoints/cp2.json'), bytes);
  await writeFile(path.join(root, 'checkpoints/cp3.json'), JSON.stringify({ ...base, checkpoint_id: 'cp3', sequence: 3, revises_checkpoint_id: 'cp2', revision_coverage: null }));
  const contract = { task_id: 'task', task_scope: 'project', requires_human_gate: false };
  const acceptance = { functional_checks: [], regression_checks: [], negative_tests: [], edge_cases: [], manual_review: [], automation: [], rubric: [] };
  const plan = { checkpoints: [{ id: 'unit' }] };
  const reviews = await writeAcceptanceReviews(root, 'probe', { id: 'task' }, { contract }, { plan: acceptance }, { plan, checkpointsDir: 'checkpoints', reviewsDir: 'reviews' }, { persist: false });
  assert.equal(buildFinalJudgement(contract, acceptance, plan, { count: 2 }, reviews, { dispatchStatus: 'completed' }).outcome, 'project_in_progress');
  assert.equal(await readFile(path.join(root, 'checkpoints/cp2.json'), 'utf8'), bytes);
});
