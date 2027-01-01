import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {transition,waiting,fromProof,read,hash} from './review-stage.mjs';
const root=fs.mkdtempSync(path.join(os.tmpdir(),'stage-test-')),base=root+'/runtime/loops/',q=base+'scope/',p=base+'projects/test/item-reviews/';
const put=(f,j)=>{fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,JSON.stringify(j))};
const task={id:'producer',queue:'agent-tasks',projectId:'test',contextHandoffCount:10,startedAt:'2025-01-01T00:00:00Z'};
const now=Date.parse(task.startedAt),iso=n=>new Date(now+n).toISOString();
function fixture(item,n,accepted=false){
 const id='review-'+item+n,runId='run-'+id;
 const s={sequence:n,submittedAt:iso(1),reviewTask:{queue:'scope',taskId:id},reviews:[],decisions:[]};
 const frozen=p+'evidence/'+id+'.json';put(frozen,{item,n});
 s.evidence=[{sourcePath:'runtime/loops/agent-tasks/tasks/producer/rows.json',path:path.relative(root,frozen),sha256:hash(fs.readFileSync(frozen))}];
 const d={project:'test',item,state:'pending_review',submissions:[s],receipts:[]};
 const t={id,queue:'scope',projectId:'test',status:'queued',itemReview:{project:'test',item,sequence:n}};
 if(accepted){
  t.status='completed';d.state='accepted';
  s.reviews.push({reviewerTaskId:id,reviewRunId:runId,reviewedAt:iso(3),verdict:'accept'});
  s.decisions.push({decision:'accept',by:{reviewerTaskId:id},at:iso(4)});
  d.receipts.push({submission:n,decision:'accept',by:'reviewer',appliedAt:iso(4)});
  put(q+'runs/'+runId+'.json',{queue:'scope',taskId:id,runId,status:'completed',startedAt:iso(2),finishedAt:iso(5)});
 }
 put(p+item+'-12345678.json',d);put(q+(accepted?'done':'inbox')+'/'+id+'.json',t);
}
fixture('a',1);fixture('b',1);fixture('c',1,true);
const change=items=>transition(root,task,items,task.startedAt,now+10);
const a=change(['a','b']);assert.equal(a.count,10);
const parked={...task,reviewStage:a.stage};
assert(waiting(root,parked,now+11));assert(!waiting(root,parked,a.stage.wait.until));
assert(!waiting(root,task,now+11));
assert.throws(()=>transition(root,parked,['b','a'],task.startedAt));
assert.throws(()=>change(['a','a']));assert.throws(()=>change(['../bad']));
const x=change(['a','c']);assert.equal(x.count,0);assert.equal(x.stage.history[0].previousCount,10);
assert.throws(()=>transition(root,{...task,reviewStage:x.stage},['c'],task.startedAt));
assert.throws(()=>transition(root,task,['c'],iso(5)));
assert.throws(()=>transition(root,{...task,reviewStage:{seen:[],history:Array(3).fill({event:{item:'z'},at:now})}},['c'],task.startedAt));
const checkpoint=root+'/proof.json';put(checkpoint,{review_wait:['a']});
assert.equal(fromProof(root,task,{checkpoint}).count,10);
assert.equal(fromProof(root,{...task,itemReview:{}},{checkpoint}),null);
assert.throws(()=>transition(root,{...task,id:'other'},['c'],task.startedAt));
put(p+'evidence/review-a1.json',{changed:true});assert(!waiting(root,parked,now+11));
fixture('a',1);assert(waiting(root,parked,now+11));
fixture('a',2);assert(!waiting(root,parked,now+11));
const f=p+'b-12345678.json';put(f,{...read(f),state:'rejected'});assert.throws(()=>change(['b']));
const run=q+'runs/run-review-c1.json';put(run,{...read(run),status:'needs_revision'});assert.throws(()=>change(['c']));
console.log('PASS isolated wait, expiry, duplicate, unbound traversal, independent acceptance, stale event, cap, supersession, rejection and failed reviewer');
