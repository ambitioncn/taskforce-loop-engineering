// Called under the wrapper writer flock. Only enroll new conversational failures;
// never sweep historical failed tasks. The official runner owns all dispatch.
import fs from 'node:fs';
import path from 'node:path';
import { atomic, base, registry } from './router.mjs';
const read = (f) => {
  if (fs.realpathSync(f) !== path.resolve(f) || !fs.lstatSync(f).isFile())
    throw Error('unsafe revision input');
  try {
    return JSON.parse(fs.readFileSync(f));
  } catch (e) {
    throw Error('unreadable revision input ' + f + ': ' + e.message);
  }
};
const list = (d) =>
  fs.existsSync(d)
    ? fs.readdirSync(d).filter((n) => /^[\w][\w.-]*\.json$/.test(n))
    : [];
const start = fs.statSync(new URL(import.meta.url)).mtimeMs;
const strategies = [
  'Reproduce the failed acceptance checks first. Compare the observed source delta with every declared file, fix omissions and verify the corrected checkpoint against the original contract.',
  'Build an independent minimal regression case for each unresolved goal. Isolate the failing assumption, change the implementation, and record before/after evidence with exact paths.',
  'Audit each requirement against fresh source-bound evidence. Replace the failed approach with a smaller independently checked change; report unresolved blockers without claiming success.',
];
export function eligible(t, j, r, q) {
  return (
    t.queue === q &&
    t.status === 'needs_revision' &&
    Date.parse(t.enqueuedAt) >= start &&
    !t.runtimeBlockedRetryAt &&
    !t.projectId &&
    !t.project_id &&
    !t.backlogItemId &&
    !t.itemReview &&
    !t.waitingGateId &&
    !t.supersededBy &&
    !/\[project-(relay|scout):/.test(t.body ?? '') &&
    ['channel', 'target', 'account', 'message_id'].every(
      (k) => typeof t.source?.[k] === 'string' && t.source[k].trim(),
    ) &&
    j.task_id === t.id &&
    j.outcome === 'needs_revision' &&
    j.requires_human_gate === false &&
    j.dispatch_status === 'completed' &&
    !j.invalid_checkpoint_baseline &&
    r.task_id === t.id &&
    r.requires_human_gate === false &&
    r.status === 'requested' &&
    Array.isArray(r.revision_goals) &&
    r.revision_goals.length > 0
  );
}
export function snapshot(q) {
  return list(base + q + '/inbox');
}
export async function reconcile(q, before, scheduled, config, api) {
  const dir = base + q + '/',
    file = registry + '/' + q + '.revisions-v1',
    policy = read(config).revisionPolicy;
  if (policy?.enabled !== true || !Number.isInteger(policy.maxRevisionRounds))
    return;
  const pending = fs.existsSync(file) ? read(file) : {};
  const load = (n) => {
    const t = read(dir + 'failed/' + n),
      p = dir + 'tasks/' + t.id + '/';
    if (
      t.id + '.json' !== n ||
      !/^\w[\w.-]*$/.test(t.id) ||
      t.status !== 'needs_revision' ||
      t.projectId ||
      t.backlogItemId ||
      t.itemReview
    )
      return;
    const j = read(p + 'final_judgement.json'),
      r = read(p + 'revision_request.json');
    if (
      j.generated_by === 'deterministic_final_judge_v1' &&
      r.generated_by === 'deterministic_revision_request_v1' &&
      eligible(t, j, r, q)
    )
      return t;
  };
  // One task's damaged records stop that task only, never the ones after it.
  const loadOrStop = (n) => {
    try {
      return load(n);
    } catch (e) {
      console.error(
        JSON.stringify({
          queue: q,
          revisionOf: n.slice(0, -5),
          status: 'revision_stopped',
          reasons: [e.message],
        }),
      );
      return null;
    }
  };
  for (const n of before) {
    if (!fs.existsSync(dir + 'failed/' + n) || pending[n]) continue;
    const t = loadOrStop(n);
    if (!t) continue;
    const round = t.revisionRound ?? 0;
    if (
      !Number.isInteger(round) ||
      round < 0 ||
      round >= Math.min(3, policy.maxRevisionRounds)
    )
      continue;
    const delay =
      Math.max(
        1000,
        (fs.existsSync(dir + 'scheduler/state.json') &&
          read(dir + 'scheduler/state.json').policy?.minIntervalMs) ||
          60000,
      ) *
      2 ** round;
    pending[n] = { run: t.runPath, due: Date.now() + delay, round };
    atomic(file, pending);
  }
  if (
    !scheduled ||
    !Object.keys(pending).length ||
    fs.existsSync(dir + 'paused.json')
  )
    return;
  const hold = dir + 'scheduler/provider-hold.json';
  if (fs.existsSync(hold) && !(Date.parse(read(hold).until) <= Date.now()))
    return;
  if (fs.existsSync(dir + 'scheduler/state.json')) {
    const s = read(dir + 'scheduler/state.json');
    if (
      s.queue !== q ||
      (s.nextRunAt && !(Date.parse(s.nextRunAt) <= Date.now()))
    )
      return;
  }
  for (const [n, x] of Object.entries(pending)) {
    if (x.due > Date.now() || !/^\w[\w.-]*\.json$/.test(n)) continue;
    const t = fs.existsSync(dir + 'failed/' + n) && loadOrStop(n);
    if (t === null) {
      delete pending[n];
      atomic(file, pending);
      continue;
    }
    if (
      t &&
      t.runPath === x.run &&
      (t.revisionRound ?? 0) === x.round &&
      x.round < Math.min(3, policy.maxRevisionRounds)
    ) {
      const status = await api.queueStatus(process.cwd(), q);
      if (
        status.paused ||
        status.locked ||
        status.queued ||
        status.active ||
        status.waiting
      )
        return;
      const options = { revisionPolicy: policy, strategy: strategies[x.round] };
      const plan = await api.queueRevisionPlan(process.cwd(), q, t.id, options);
      const child = [
        'inbox',
        'active',
        'waiting',
        'failed',
        'done',
        'canceled',
      ].some((d) =>
        list(dir + d).some((f) => read(dir + d + '/' + f).revisionOf === t.id),
      );
      if (
        !child &&
        plan.canEnqueue &&
        plan.revisionSource === 'acceptance' &&
        !fs.existsSync(dir + 'paused.json')
      ) {
        await api.queueRevisionNext(process.cwd(), q, t.id, options);
        console.error(
          JSON.stringify({
            queue: q,
            revisionOf: t.id,
            status: 'revision_queued',
          }),
        );
      } else
        console.error(
          JSON.stringify({
            queue: q,
            revisionOf: t.id,
            status: 'revision_stopped',
            child,
            reasons: plan.revisionPolicyGuard.reasons,
          }),
        );
    }
    delete pending[n];
    atomic(file, pending);
    break;
  }
}
