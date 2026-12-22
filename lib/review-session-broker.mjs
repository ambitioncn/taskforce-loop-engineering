// Import only from the protected host. Never load a backend from a project,
// environment variable or request. The provider authenticates the peer and
// controls sessions; the broker owns reservation and one-use phase receipts.
import { randomUUID } from 'node:crypto';
import { readFile, lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { digest, isReviewDigest } from './review-host.mjs';
import { withFileMutex } from './file-mutex.mjs';
import { writeFileSynced, renameSynced } from './durable-file.mjs';

function requireBound(ok, reason = 'binding refused') {
  if (!ok) throw Object.assign(new Error('Review host: '+reason),
    {code:'review_infrastructure',reason,needsHumanDecision:false});
}
const valid = s => typeof s === 'string' && !!s && !/[\s\0]/.test(s);
const validRoot = root => typeof root === 'string' && !root.includes('\0') &&
  path.isAbsolute(root) && path.resolve(root) === root;
const next = {prepare:'submit',submit:'dispatch',dispatch:'review'};
async function privateDirectory(directory) {
  const meta=await lstat(directory);
  requireBound(path.isAbsolute(directory) && path.resolve(directory)===await realpath(directory) &&
    meta.isDirectory() && meta.uid===process.getuid() && !(meta.mode & 0o077),'unsafe ledger');
}
async function persist(file,state) {
  const tmp=file+'.'+randomUUID();
  await writeFileSynced(tmp,JSON.stringify(state),{flag:'wx',mode:0o600});
  await renameSynced(tmp,file);
}
async function persistReservation(file,key,state,provider) {
  try { await persist(file,state); }
  catch (error) {
    await provider.release({key,session:state.reviewer});
    throw error;
  }
}
async function release(file,key,state,provider) {
  // Release must be idempotent. A crash after release but before this save
  // will reconcile the same session, never grant a replacement.
  await provider.release({key,session:state.reviewer});
  state.releasedAt=Date.now();
  await persist(file,state);
}
export async function reapExecutionScopes(directory,provider) {
  await privateDirectory(directory);
  const released=[], errors=[];
  for(const name of await readdir(directory)) {
    if(!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const file=path.join(directory,name), key=name.slice(0,-5);
    try {
      await withFileMutex(file+'.lock',{label:'review cleanup'},async()=>{
        const state=JSON.parse(await readFile(file,'utf8'));
        if(state.releasedAt || (state.next!=='closed' && state.expires>Date.now())) return;
        if(state.next!=='closed') {
          state.next='closed';
          state.expiredAt=Date.now();
          await persist(file,state);
        }
        await release(file,key,state,provider);
        released.push(key);
      });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length===1) throw errors[0];
  if (errors.length) throw new AggregateError(errors,'Review host: cleanup failed');
  return released;
}
export function executionScopeBroker(directory, provider) {
  return async function consume(input) {
    const event=structuredClone(input);
    const {phase,binding:b}=event;
    requireBound(b?.purpose==='execution_scope' && ['prepare','submit','dispatch','review'].includes(phase));
    requireBound(validRoot(b.root) && [b.project,b.item,b.submittedBy?.taskId,b.submittedBy?.queue].every(valid) &&
      Number.isSafeInteger(b.sequence) && b.sequence>0 && isReviewDigest(b.specSha256) && isReviewDigest(b.itemSha256));
    await privateDirectory(directory);
    const key=digest([b.root,b.project,b.item,b.sequence]);
    const file=path.join(directory,key+'.json');
    return withFileMutex(file+'.lock',{label:'review reservation'},async()=>{
      const old=await readFile(file,'utf8').then(JSON.parse,e=>{if(e.code!=='ENOENT')throw e;return null});
      requireBound((old ? old.next : 'prepare')===phase,'duplicate or out-of-order phase');
      requireBound(!old || old.expires>Date.now(),'reservation expired');
      const hash=digest(event);
      // authorize must authenticate live origin and validate all bytes against
      // immutable state, not merely hash the caller's event.
      requireBound(typeof provider?.authorize==='function' && typeof provider.reserve==='function' &&
        typeof provider.release==='function','identity provider unavailable');
      const auth=await provider.authorize(structuredClone(event),structuredClone(old));
      const now=Date.now();
      requireBound(auth?.eventSha256===hash && auth.localTechnical===true &&
        auth.external===false && isReviewDigest(auth.scopeSha256) &&
        Number.isSafeInteger(auth.expires) && auth.expires>now && auth.expires<=now+300000,
        'missing or stale host authorization');
      const {principal,scopeSha256}=auth;
      requireBound(valid(principal) && !['runner','owner'].includes(principal));
      const receipt=randomUUID();
      const base=digest([b.specSha256,b.itemSha256,b.submittedBy.taskId,b.submittedBy.queue]);
      let state;
      if (phase==='prepare') {
        requireBound(b.queue===b.submittedBy.queue && event.verdict===undefined);
        if (b.replacesScope !== undefined) {
          const prior=b.replacesScope;
          requireBound(Number.isSafeInteger(prior?.sequence) && prior.sequence>0 && prior.sequence<b.sequence &&
            valid(prior.receipt));
          const priorKey=digest([b.root,b.project,b.item,prior.sequence]);
          // Only a final, durably released record is eligible. A concurrent
          // cleanup can only cause a refusal until its atomic rename completes.
          const previous=JSON.parse(await readFile(path.join(directory,priorKey+'.json'),'utf8'));
          requireBound(previous.next==='closed' && previous.expiredAt && previous.releasedAt &&
            !previous.decision && previous.developer===principal && previous.base===base &&
            previous.receipts?.[1]?.receipt===prior.receipt,'previous scope not reconciled');
        }
        const reservation=await provider.reserve({key,developer:principal,scopeSha256,expires:auth.expires});
        const session=reservation?.session;
        state={base,scopeSha256,developer:principal,reviewer:session,receipts:[],expires:auth.expires};
        if (!valid(session) || [principal,'runner','owner'].includes(session) ||
            reservation.isolated!==true || reservation.readOnly!==true || reservation.independent!==true ||
            reservation.tools!==false || reservation.scopeSha256!==scopeSha256 || Date.now()>=auth.expires) {
          // Never grant a phase receipt for a refused reservation. Record a
          // cleanup obligation first so a failed release can be retried.
          if (typeof session==='string' && session.length) {
            state.next='closed';
            await persistReservation(file,key,state,provider);
            await release(file,key,state,provider);
          }
          requireBound(false,Date.now()>=auth.expires?'reservation expired':'independent session unavailable');
        }
      } else {
        requireBound(old.expires>now && old.scopeSha256===scopeSha256 && old.base===base &&
          b.tier==='auto' && b.reviewTask?.queue===b.submittedBy.queue &&
          valid(b.reviewTask.taskId) && b.reviewTask.taskId!==b.submittedBy.taskId);
        state=old;
        if (phase==='submit') {
          requireBound(principal===old.developer && event.prepared?.receipt===old.receipts[0].receipt);
          state.binding=digest(b);
        } else {
          requireBound(digest(b)===old.binding && event.assignment?.receipt===old.receipts[1].receipt &&
            event.assignment.bindingSha256===old.binding && valid(event.runId));
          if (phase==='dispatch') {
            requireBound(auth.runner===true && ![old.developer,old.reviewer].includes(principal) &&
              auth.targetSession===old.reviewer,'runner or reserved session mismatch');
            state.run=event.runId;
          } else {
            requireBound(principal===old.reviewer && event.runId===old.run &&
              event.dispatch?.receipt===old.receipts[2].receipt && typeof event.reason==='string' && !!event.reason.trim());
            requireBound((event.verdict==='accept' && auth.result==='PASS' &&
              auth.verification==='PASS' && isReviewDigest(auth.verificationSha256)) ||
              (event.verdict==='reject' && auth.result==='REJECT'),'verification refused');
          }
        }
      }
      if (phase!=='prepare') requireBound(Date.now()<Math.min(state.expires,auth.expires),'reservation expired');
      state.receipts.push({phase,receipt,eventSha256:hash,principal,at:Date.now()});
      state.next=next[phase]??'closed';
      const response={actor:phase==='dispatch'?'runner':principal,developer:state.developer,
        reviewer:state.reviewer,consumed:true,receipt,eventSha256:hash,purpose:b.purpose,
        scopeSha256,formalAcceptance:false};
      if (phase==='prepare' && b.replacesScope) response.replacedReceipt=b.replacesScope.receipt;
      if (phase==='review') {
        Object.assign(response,{result:auth.result,verification:auth.verification,
          verificationSha256:auth.verificationSha256,localTechnical:true});
        state.decision={event,response};
      }
      if (phase==='prepare') await persistReservation(file,key,state,provider);
      else await persist(file,state);
      if (phase==='review') await release(file,key,state,provider);
      return response;
    });
  };
}
