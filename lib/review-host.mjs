// Trusted writer only. Never load adapters from project paths, env or options.
import { lstat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
const adapter = '/etc/taskforce-loop/review-host.mjs';
function infrastructure(reason) {
  return Object.assign(new Error('Trusted review host unavailable: ' + reason), {
    code: 'review_infrastructure', reason, needsHumanDecision: false
  });
}
async function host(event) {
  for (const file of ['/', '/etc', '/etc/taskforce-loop', adapter]) {
    const s = await lstat(file).catch(() => null);
    if (!s || s.uid !== 0 || (s.mode & 0o022) || !(file === adapter ? s.isFile() : s.isDirectory()))
      throw infrastructure('adapter_unavailable');
  }
  const service = await import(adapter);
  if (event.binding.purpose && service.executionScopeVersion !== 1)
    throw infrastructure('scope_unsupported');
  return service.consume(structuredClone(event));
}

export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const isReviewDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const id = x => typeof x === 'string' && x.length && !/\s/.test(x);
export async function authorize(event) {
  let a;
  try { a = await host(event); }
  catch (err) {
    if (['EACCES','ENOENT','ECONNREFUSED','ETIMEDOUT'].includes(err.code))
      throw infrastructure(err.code);
    throw err;
  }
  const { phase, binding, runId, verdict, assignment } = event;
  const { developer, reviewer } = a ?? {};
  if ((binding.purpose && (binding.purpose !== 'execution_scope' ||
      (binding.replacesScope && a?.replacedReceipt !== binding.replacesScope.receipt) ||
      a?.purpose !== binding.purpose || a.formalAcceptance !== false ||
      !isReviewDigest(a.scopeSha256) || (assignment && assignment.scopeSha256 !== a.scopeSha256) ||
      (event.prepared && event.prepared.scopeSha256 !== a.scopeSha256))) ||
      (!binding.purpose && a?.purpose) || a?.consumed !== true || !id(a.receipt) ||
      [assignment?.receipt, event.prepared?.receipt, event.dispatch?.receipt, event.review?.hostProof?.receipt].includes(a.receipt) ||
      (phase === 'review' && (!event.dispatch || event.dispatch.developer !== developer ||
        event.dispatch.reviewer !== reviewer || event.dispatch.bindingSha256 !== assignment?.bindingSha256)) ||
      (phase === 'owner' && verdict === 'accept' && a.verificationSha256 !== event.review?.hostProof?.verificationSha256) ||
      a.eventSha256 !== digest(event) || !id(developer) || !id(reviewer) ||
      developer === reviewer || !id(binding.submittedBy.taskId) || !id(binding.submittedBy.queue) ||
      (assignment && (developer !== assignment.developer || reviewer !== assignment.reviewer)) ||
      a.actor !== ({ prepare: developer, submit: developer, dispatch: 'runner', review: reviewer, owner: 'owner' })[phase] ||
      ['runner','owner'].some(x => [developer, reviewer].includes(x)) ||
      (!['prepare','submit'].includes(phase) && (!assignment || !id(runId))) ||
      (verdict === 'accept' && (a.result !== 'PASS' || a.verification !== 'PASS' ||
       !isReviewDigest(a.verificationSha256) ||
       (binding.tier === 'auto' && a.localTechnical !== true))) ||
      (verdict === 'reject' && a.result !== 'REJECT'))
    throw new Error('Trusted review binding refused');
  return { ...(binding.purpose ? { purpose: binding.purpose, scopeSha256: a.scopeSha256 } : {}), developer, reviewer, receipt: a.receipt, eventSha256: a.eventSha256,
    ...(verdict ? { result: a.result, verificationSha256: a.verificationSha256 } : {}) };
}
