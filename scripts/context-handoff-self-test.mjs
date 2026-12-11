import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareHandoff } from './context-handoff.mjs';
import { contextWorkerInstructions, validHandoff } from '../lib/context-budget.mjs';
async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'handoff-writer-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, 'checkpoints'));
  const checkpoint = path.join(root, 'checkpoints/cp1.json');
  const cp = { task_id: 'task', loop_run_id: 'run', status: 'in_progress', blockers: [], verification: ['actual local test passed'] };
  await writeFile(checkpoint, JSON.stringify(cp));
  const env = { ...process.env, LOOP_TASK_ID: 'task', LOOP_RUN_ID: 'run', LOOP_SESSION_GENERATION: '0', LOOP_ATTEMPT: '1', LOOP_CHECKPOINTS_DIR: path.join(root, 'checkpoints'), LOOP_CONTEXT_HANDOFF_FILE: path.join(root, 'handoff.json') };
  const draft = { checkpoint, summary: 'local test continues under supervisor', completed: ['implemented'], remaining: ['collect local test'], evidence: [checkpoint], nextAction: 'collect existing receipt, do not replay', authority: 'local only', pendingActions: [], blockers: [] };
  const cli = (...args) => spawnSync(process.execPath, [fileURLToPath(new URL('./context-handoff.mjs', import.meta.url)), ...args], { cwd: root, env, encoding: 'utf8' });
  return { root, checkpoint, cp, env, draft, cli };
}
test('writer generates canonical fields; CLI checks published handoff', async t => {
  const f = await fixture(t), input = path.join(f.root, 'draft.json');
  await writeFile(input, JSON.stringify(f.draft));
  const out = f.cli('--draft', input, '--write'); assert.equal(out.status, 0, out.stderr);
  const h = JSON.parse(await readFile(f.env.LOOP_CONTEXT_HANDOFF_FILE));
  assert.equal(h.reason, 'context_budget'); assert.equal(h.runId, 'run');
  assert.equal(validHandoff(h, { taskId: 'task', runId: 'run', generation: 0, attempt: 1 }), true);
  assert.equal(JSON.parse(out.stdout).status, 'handoff_ready'); assert.deepEqual(h.pendingActions, []);
  assert.equal(f.cli('--check').status, 0);
});
test('wrong enum/IDs preserve previous artifact; check never fills missing fields', async t => {
  const f = await fixture(t), input = path.join(f.root, 'draft.json');
  await writeFile(f.env.LOOP_CONTEXT_HANDOFF_FILE, 'original preserved');
  for (const conflict of [{ reason: 'time_budget' }, { runId: 'old' }, { generation: 9 }]) {
    await writeFile(input, JSON.stringify({ ...f.draft, ...conflict }));
    assert.equal(f.cli('--draft', input, '--write').status, 1);
    assert.equal(await readFile(f.env.LOOP_CONTEXT_HANDOFF_FILE, 'utf8'), 'original preserved');
  }
  await writeFile(f.env.LOOP_CONTEXT_HANDOFF_FILE, JSON.stringify(f.draft));
  assert.equal(f.cli('--check').status, 1);
});
test('external receipts require explicit flag and always retain human gate', async t => {
  const f = await fixture(t); f.draft.pendingActions = ['uncertain payment receipt'];
  await assert.rejects(prepareHandoff(f), /external-pending/);
  const p = await prepareHandoff({ ...f, externalPending: true });
  assert.equal(p.blocked, true); assert.deepEqual(p.value.pendingActions, f.draft.pendingActions);
});
test('local tests in pendingActions fail with specific relocation guidance', async t => {
  const f = await fixture(t); f.draft.pendingActions = ['local browser service running'];
  await assert.rejects(prepareHandoff(f), /Put running local tests in remaining/);
});
test('checkpoint blockers cannot be hidden by empty handoff blockers', async t => {
  const f = await fixture(t); await writeFile(f.checkpoint, JSON.stringify({ ...f.cp, blockers: ['production approval needed'] }));
  assert.equal((await prepareHandoff(f)).blocked, true);
});
test('stale/outside checkpoint, empty verification, malformed/oversized data fail closed', async t => {
  const f = await fixture(t);
  await writeFile(f.checkpoint, JSON.stringify({ ...f.cp, loop_run_id: 'old' }));
  await assert.rejects(prepareHandoff(f), /binding mismatch/);
  await writeFile(f.checkpoint, JSON.stringify({ ...f.cp, verification: [] }));
  await assert.rejects(prepareHandoff(f), /nonempty verification/);
  await writeFile(f.checkpoint, JSON.stringify(f.cp));
  await writeFile(path.join(f.root, 'outside.json'), JSON.stringify(f.cp));
  await assert.rejects(prepareHandoff({ ...f, draft: { ...f.draft, checkpoint: path.join(f.root, 'outside.json') } }), /outside/);
  await assert.rejects(prepareHandoff({ ...f, draft: { ...f.draft, summary: 'x'.repeat(17000) } }), /16 KiB/);
  // A relative path resolves from the workspace root (LOOP_ROOT), as in the
  // runner, not from the writer's cwd; without a known root it must be absolute.
  await assert.rejects(prepareHandoff({ ...f, draft: { ...f.draft, checkpoint: 'checkpoints/cp1.json' } }), /absolute path/);
  const elsewhere = path.join(f.root, 'checkpoints');
  assert.equal((await prepareHandoff({ ...f, root: elsewhere, env: { ...f.env, LOOP_ROOT: f.root }, draft: { ...f.draft, checkpoint: 'checkpoints/cp1.json' } })).value.checkpoint, 'checkpoints/cp1.json');
  await assert.rejects(prepareHandoff({ ...f, root: f.root, env: { ...f.env, LOOP_ROOT: elsewhere }, draft: { ...f.draft, checkpoint: 'checkpoints/cp1.json' } }), /binding mismatch/);
  const input = path.join(f.root, 'bad.json'); await writeFile(input, '{');
  assert.equal(f.cli('--draft', input, '--write').status, 1);
  await assert.rejects(readFile(f.env.LOOP_CONTEXT_HANDOFF_FILE), /ENOENT/);
});
test('prompt specifies checked writer and both budget/local-external contracts', () => {
  const s = contextWorkerInstructions({ LOOP_TURN_TIMEOUT_MS: '1800000' });
  assert.match(s, /SAME fixed reason=context_budget/); assert.match(s, /context-handoff.mjs/);
  assert.match(s, /NEVER pendingActions/); assert.match(s, /--external-pending/);
});
test('a blocked handoff needs no new verification, as in the runner', async t => {
  const f = await fixture(t);
  await writeFile(f.checkpoint, JSON.stringify({ ...f.cp, verification: [] }));
  const prepared = await prepareHandoff({ ...f, draft: { ...f.draft, blockers: ['missing deploy authority'] } });
  assert.equal(prepared.blocked, true);
  await writeFile(f.checkpoint, JSON.stringify({ ...f.cp, verification: [], status: 'needs_human_input', blockers: ['ask owner'] }));
  assert.equal((await prepareHandoff(f)).blocked, true);
});
test('the prompt command works without the runner environment (an OpenClaw agent)', async t => {
  const f = await fixture(t), input = path.join(f.root, 'draft.json');
  await writeFile(input, JSON.stringify(f.draft));
  const s = contextWorkerInstructions(f.env);
  const command = s.match(/checked writer: (.*?) \. Fix/)[1].replace('<draft.json>', `'${input}'`);
  assert.match(command, /LOOP_RUN_ID='run'/);
  const bare = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('LOOP_')));
  const out = spawnSync('sh', ['-c', command], { cwd: f.root, env: bare, encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.equal(JSON.parse(await readFile(f.env.LOOP_CONTEXT_HANDOFF_FILE)).runId, 'run');
  const check = s.match(/written handoff: (.*?) \. Only if/)[1];
  assert.equal(spawnSync('sh', ['-c', check], { cwd: f.root, env: bare, encoding: 'utf8' }).status, 0);
  // A fallback stays available when the command cannot run at all.
  assert.match(s, /cannot run at all in your environment, write the complete schema/);
});
test('every run gives the worker the workspace root, not an inherited one', async t => {
  const { enqueueTask, runQueueOnce } = await import('../lib/core.mjs');
  const root = await mkdtemp(path.join(tmpdir(), 'handoff-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const probe = path.join(root, 'probe.txt');
  await enqueueTask(root, { queue: 'q', title: 'probe', task: 'Perform local fixture validation' });
  const before = process.env.LOOP_ROOT;
  process.env.LOOP_ROOT = '/somewhere/else';
  try {
    await runQueueOnce(root, { queue: 'q', dispatcher: `node -e "require('fs').writeFileSync(process.argv[1], process.env.LOOP_ROOT)" '${probe}'`, retry: { maxAttempts: 1 }, checkpointPollMs: 0, progressHeartbeatMs: 0 });
  } finally { if (before === undefined) delete process.env.LOOP_ROOT; else process.env.LOOP_ROOT = before; }
  assert.equal(await readFile(probe, 'utf8'), root);
});
