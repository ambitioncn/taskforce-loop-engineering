// Lets a broad task of the shared queue hand off while independent reviews of
// the items it submitted are open. Its checkpoint names them in review_wait;
// it is then skipped until a review ends, so that the reviews can run, and the
// wait does not use up its handoffs. Only real review records count. Nothing
// here locks, writes or sets a timer.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
// One path segment, like the ids the runner accepts.
const safe=s=>{assert(typeof s==='string'&&/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,220}$/.test(s),'not a plain id: '+s);return s};
const one=a=>{assert.equal(a.length,1);return a[0]};
export const hash=b=>createHash('sha256').update(b).digest('hex');
// The runner's own file name (itemFileName): lowercase ids as they are, others
// lowercased with a digest.
export const recordName=item=>(/^[a-z0-9][a-z0-9._-]*$/.test(safe(item))?item:item.toLowerCase()+'-'+hash(item).slice(0,8))+'.json';
export function read(file){
 assert.equal(fs.realpathSync(file),file);
 assert(fs.statSync(file).isFile());
 return JSON.parse(fs.readFileSync(file));
}
export function review(root,task,item){
 const base=path.join(root,'runtime/loops'), project=safe(task.projectId);
 const dir=path.join(base,'projects',project,'item-reviews');
 const record=path.join(dir,recordName(item));
 assert(fs.existsSync(record),'item '+item+' has no submission');
 const d=read(record),s=d.submissions.at(-1),{queue,taskId}=s.reviewTask;
 assert(d.project===project&&d.item===item&&Number.isSafeInteger(s.sequence)&&s.sequence>0);
 // Only the task that submitted the item waits for its review.
 assert(s.submittedBy?.taskId===task.id&&s.submittedBy.queue===task.queue,'item '+item+' was submitted by another task');
 const evidence='runtime/loops/projects/'+project+'/item-reviews/evidence/';
 assert(s.evidence?.length,'item '+item+' has no frozen evidence');
 for(const e of s.evidence){
  const frozen=path.join(root,e.path);
  assert(e.path.startsWith(evidence)&&path.normalize(e.path)===e.path&&fs.realpathSync(frozen)===frozen&&fs.statSync(frozen).isFile()&&hash(fs.readFileSync(frozen))===e.sha256,'frozen evidence of item '+item+' changed');
 }
 const q=path.join(base,safe(queue)),file=safe(taskId)+'.json';
 const k=one(['inbox','active','waiting','failed','done','canceled'].filter(x=>fs.existsSync(path.join(q,x,file))));
 const t=read(path.join(q,k,file)),b=t.itemReview;
 assert(t.id===taskId&&taskId!==task.id&&t.queue===queue&&t.projectId===project&&b.project===project&&b.item===item&&b.sequence===s.sequence);
 const key=[project,item,s.sequence,queue,taskId].join(':');
 if(d.state==='pending_review'){
  assert(['inbox','active'].includes(k)&&['queued','running','active'].includes(t.status)&&!s.decisions?.length&&!s.reviews?.length);
  return {item,key};
 }
 const v=s.reviews.at(-1),a=s.decisions.at(-1),c=d.receipts.at(-1);
 const r=read(path.join(q,'runs',safe(v.reviewRunId)+'.json'));
 assert(d.state==='accepted'&&k==='done'&&t.status==='completed'&&r.status==='completed'&&r.queue===queue&&r.taskId===taskId&&r.runId===v.reviewRunId);
 assert(v.reviewerTaskId===taskId&&a.by.reviewerTaskId===taskId&&v.verdict==='accept'&&a.decision==='accept'&&c.decision==='accept'&&c.submission===s.sequence&&c.by==='reviewer'&&c.appliedAt===a.at);
 const times=[s.submittedAt,r.startedAt,v.reviewedAt,a.at,r.finishedAt].map(Date.parse);
 assert(times.every((n,i)=>Number.isFinite(n)&&(!i||n>=times[i-1]))&&times.at(-1)<=Date.now());
 return {item,key,accepted:a.at,run:r.runId};
}
export function transition(root,task,items,after,now=Date.now()){
 assert(task.queue==='agent-tasks'&&!task.itemReview&&!task.backlogItemId,'only a task of the shared queue that is not bound to one item can wait for reviews');
 assert(Array.isArray(items)&&items.length>0&&items.length<=16&&new Set(items).size===items.length,'review_wait must list 1 to 16 different item ids');
 const old=task.reviewStage??{history:[],seen:[]};
 const events=items.map(i=>review(root,task,i)),pending=events.filter(e=>!e.accepted);
 const accepted=events.filter(e=>e.accepted&&Date.parse(e.accepted)>Math.max(Date.parse(after),old.history.at(-1)?.at??0)&&!old.history.some(h=>h.event.item===e.item)).sort((a,b)=>b.accepted.localeCompare(a.accepted))[0];
 const history=[...old.history],seen=[...old.seen];
 if(accepted&&history.length<3)history.push({at:now,event:accepted,previousCount:task.contextHandoffCount??0,generation:task.runtimeSessionGeneration??0});
 const advanced=history.length>old.history.length;
 assert(advanced||pending.length,'no open review and no newly accepted item');
 const stage={history,seen};
 if(pending.length){
  assert(seen.length<32&&pending.some(e=>!seen.includes(e.key)),'these reviews were waited for already');
  for(const e of pending)if(!seen.includes(e.key))seen.push(e.key);
  assert(seen.length<=32);
  stage.wait={pending,since:new Date(now).toISOString(),until:now+6*3600000};
 }
 return {stage,count:(advanced?0:Number(task.contextHandoffCount??0))+(pending.length?0:1)};
}
export function fromProof(root,task,handoff){
 try{
  const items=read(handoff.checkpoint).review_wait;
  if(!items)return null;
  return transition(root,task,items,task.reviewStage?.wait?.since??task.startedAt);
 }catch(error){
  // Ineligible: the runner's own limits apply. Say why, or nobody would know.
  console.error('review_wait ignored: '+String(error.message).split('\n')[0]);
  return null;
 }
}
export function waiting(root,task,now=Date.now()){
 try{
  const w=task.reviewStage?.wait;
  if(!w||!w.pending.length||now>=w.until||w.until>now+6*3600000)return false;
  if(fs.existsSync(path.join(root,'runtime/loops/agent-tasks/tasks',safe(task.id),'amendments/latest.json')))return false;
  let open=false;
  for(const e of w.pending){
   const current=review(root,task,e.item);
   if(current.key!==e.key)return false;
   if(!current.accepted)open=true;
  }
  return open;
 }catch{return false} // reject, superseded, missing or inconsistent: return to native runner
}
