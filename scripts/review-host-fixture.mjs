import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rename, writeFile, cp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

// The review task records its verdict from its own run: move it to active/.
// ... and the runner gives that run its one-time token.
async function running(api, root, taskId, queue = 'opsq') {
  await mkdir(path.join(root, `runtime/loops/${queue}/active`), { recursive: true });
  const active = path.join(root, `runtime/loops/${queue}/active/${taskId}.json`);
  await rename(path.join(root, `runtime/loops/${queue}/inbox/${taskId}.json`), active);
  return api.issueItemReviewToken(root, JSON.parse(await readFile(active, 'utf8')), 'run-1');
}
const LOCAL = { scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false };
async function project(items) {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-item-review-'));
  const write = async (file, value) => { await mkdir(path.dirname(path.join(root, file)), { recursive: true }); await writeFile(path.join(root, file), typeof value === 'string' ? value : JSON.stringify(value)); };
  await write('configs/loops/projects/ops.json', { schemaVersion: 1, project: 'ops', type: 'web_app', goal: 'g', queues: [{ queue: 'opsq', kind: 'standard' }], backlogSource: 'state/backlog.json', terminalContract: 'state/terminal.json' });
  await write('state/backlog.json', { items });
  await write('state/terminal.json', { status: 'in_progress', unmet: items.map((item) => item.id), blockers: [] });
  await write('evidence/metrics.txt', 'metrics ok\n');
  const read = async (file) => JSON.parse(await readFile(path.join(root, file), 'utf8'));
  return { root, write, read };
}
const config = 'configs/loops/projects/ops.json';
const args = { project:'ops', item:'A', queue:'opsq', taskId:'dev', evidence:'evidence/metrics.txt' };
async function setup(t, humanGateRequired = false) {
  const f = await project([{ id:'A', title:'Check', status:'in_progress', ...LOCAL, humanGateRequired }]);
  t.after(() => rm(f.root, {recursive:true, force:true}));
  await f.write(config, { ...await f.read(config), itemReview:'required', reviewIdentity:'host-v1' });
  return f;
}
async function connectHost(root) {
  // Replace only transport in a disposable library; no test overrides in production.
  await cp(new URL('../lib',import.meta.url), path.join(root,'lib'), {recursive:true});
  const file = path.join(root,'lib/review-host.mjs');
  await writeFile(file,(await readFile(file,'utf8')).replace(/const adapter =[\s\S]*?export const digest/,
    'export let host; export function connect(fn){ host = fn; } export const digest'));
  const { connect, digest } = await import(file);
  const api = await import(path.join(root,'lib/core.mjs'));
  let response;
  connect(event => response?.(event));
  const grant = (actor, patch={}) => event => ({
    actor, consumed:true, developer:'D', reviewer:'R', receipt:randomUUID(), eventSha256:digest(event),
    result:'PASS', verification:'PASS', verificationSha256:digest('metrics ok'), localTechnical:true, ...patch
  });
  return { api, grant, set response(value) { response = value; } };
}

export { args, config, connectHost, LOCAL, running, setup };
