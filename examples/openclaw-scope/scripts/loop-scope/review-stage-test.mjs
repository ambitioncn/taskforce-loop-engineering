import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {transition,waiting,fromProof,read,hash,recordName} from './review-stage.mjs';
import {installation} from './installation.mjs';
// The runner's file names: lowercase ids as they are, others with a digest.
assert.deepEqual(['task-01','a.b','OPS-2'].map(recordName),['task-01.json','a.b.json','ops-2-3cfb1514.json']);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'stage-test-')),base=root+'/runtime/loops/',q=base+'scope/',p=base+'projects/test/item-reviews/';
const put=(f,j)=>{fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,JSON.stringify(j))};
const task={id:'producer',queue:'agent-tasks',projectId:'test',contextHandoffCount:10,startedAt:'2025-01-01T00:00:00Z'};
const now=Date.parse(task.startedAt),iso=n=>new Date(now+n).toISOString();
function fixture(item,n,accepted=false){
 const id='review-'+item+n,runId='run-'+id;
 const s={sequence:n,submittedAt:iso(1),submittedBy:{taskId:'producer',queue:'agent-tasks'},reviewTask:{queue:'scope',taskId:id},reviews:[],decisions:[]};
 const frozen=p+'evidence/'+id+'.json';put(frozen,{item,n});
 s.evidence=[{sourcePath:'reports/rows.json',path:path.relative(root,frozen),sha256:hash(fs.readFileSync(frozen))}];
 const d={project:'test',item,state:'pending_review',submissions:[s],receipts:[]};
 const t={id,queue:'scope',projectId:'test',status:'queued',itemReview:{project:'test',item,sequence:n}};
 if(accepted){
  t.status='completed';d.state='accepted';
  s.reviews.push({reviewerTaskId:id,reviewRunId:runId,reviewedAt:iso(3),verdict:'accept'});
  s.decisions.push({decision:'accept',by:{reviewerTaskId:id},at:iso(4)});
  d.receipts.push({submission:n,decision:'accept',by:'reviewer',appliedAt:iso(4)});
  put(q+'runs/'+runId+'.json',{queue:'scope',taskId:id,runId,status:'completed',startedAt:iso(2),finishedAt:iso(5)});
 }
 put(p+recordName(item),d);put(q+(accepted?'done':'inbox')+'/'+id+'.json',t);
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
const f=p+recordName('b');put(f,{...read(f),state:'rejected'});assert.throws(()=>change(['b']));
const run=q+'runs/run-review-c1.json';put(run,{...read(run),status:'needs_revision'});assert.throws(()=>change(['c']));
fs.rmSync(root,{recursive:true,force:true});
console.log('PASS isolated wait, expiry, duplicate, unbound traversal, independent acceptance, stale event, cap, supersession, rejection and failed reviewer');

// The whole way, with the installed runner: a broad task submits two items and
// waits, both reviews run first, and then it goes on. It has used up its
// handoffs, so without the wait it would stop.
const work=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'stage-flow-'))),from=process.cwd();
for(const f of ['configs/loops/queues/agent-tasks.json','configs/loops/workspace-health.json','scripts/loop-scope'])fs.cpSync(f,path.join(work,f),{recursive:true});
process.chdir(work);
const {cli}=installation(),queue='runtime/loops/agent-tasks/';
const text=(f,x)=>{fs.mkdirSync(path.dirname(f),{recursive:true});fs.writeFileSync(f,x)};
text('scripts/loops/openclaw-loop.mjs',"import '../loop-scope/entry.mjs';");
text('scripts/loops/openclaw-loop-notify.mjs',"process.stdin.resume();console.log('ok')");
text('scripts/loops/openclaw-loop-dispatch.mjs',`
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
const env=process.env,read=f=>JSON.parse(fs.readFileSync(f)),s=read(env.LOOP_DEV_PLAN_FILE).checkpoint_schema,task=read(env.LOOP_TASK_FILE);
const loop=(...a)=>execFileSync(process.execPath,[${JSON.stringify(cli)},...a,'--root',process.cwd()],{encoding:'utf8'});
const cp={...s,loop_run_id:env.LOOP_RUN_ID,sequence:Number(s.checkpoint_id.replace(/[^0-9]/g,''))||1,created_at:new Date().toISOString(),status:'ready_for_acceptance',summary:'Checked.',files_changed:[],verification:['npm test passed'],project_completion:null,blockers:[],deferred_gates:[],risks:[],next_action:'complete'};
const file=env.LOOP_CHECKPOINTS_DIR+'/'+s.checkpoint_id+'.json';
if(task.itemReview){
 loop('project-item-review','--request',task.body.match(/--request ["']?([^"' ]+)/)[1],'--verdict','accept','--reason','clause 1: the report');
 fs.appendFileSync('runtime/order.log','review '+task.itemReview.item+'\\n');
}else if(!fs.existsSync('runtime/submitted')){
 const items=['task-01','OPS-2'];
 fs.mkdirSync('reports',{recursive:true});
 for(const i of items){
  fs.writeFileSync('reports/'+i+'.txt','proof');
  loop('project-item-submit','--project','p','--item',i,'--queue',env.LOOP_QUEUE_ID,'--task-id',task.id,'--evidence','reports/'+i+'.txt','--summary','done');
 }
 fs.writeFileSync('runtime/submitted','');
 fs.appendFileSync('runtime/order.log','submit\\n');
 Object.assign(cp,{status:'in_progress',files_changed:items.map(i=>'reports/'+i+'.txt'),next_action:'wait for the reviews',...(task.body.includes('without waiting')?{}:{review_wait:items})});
 fs.writeFileSync(env.LOOP_CONTEXT_HANDOFF_FILE,JSON.stringify({version:1,taskId:task.id,runId:env.LOOP_RUN_ID,generation:Number(env.LOOP_SESSION_GENERATION),attempt:Number(env.LOOP_ATTEMPT),reason:'context_budget',summary:'submitted',completed:['submitted'],remaining:['collect the reviews'],evidence:[file],nextAction:'collect the reviews',authority:'local only',checkpoint:file,pendingActions:[],blockers:[]}));
}else fs.appendFileSync('runtime/order.log','finish\\n');
fs.writeFileSync(file,JSON.stringify(cp));
`);
const project={schemaVersion:1,project:'p',type:'web_app',goal:'g',queues:[{queue:'agent-tasks',kind:'standard',autostart:false}],backlogSource:'runtime/loops/projects/p/backlog/initial.json',acceptanceLedger:'runtime/loops/projects/p/acceptance-ledger.json'};
const local={status:'in_progress',scope:'local_only',externalActionsAllowed:false,humanGateRequired:false};
function flow(request){
 for(const f of ['runtime','reports'])fs.rmSync(f,{recursive:true,force:true});
 text('configs/loops/projects/p.json',JSON.stringify(project));
 text(project.backlogSource,JSON.stringify({items:['task-01','OPS-2'].map(id=>({...local,id,title:id,task:'Write the report.'}))}));
 text(project.acceptanceLedger,JSON.stringify({status:'in_progress',unmet:['task-01','OPS-2']}));
 const loop=(...a)=>spawnSync(process.execPath,a,{encoding:'utf8',timeout:60000});
 const added=loop(cli,'enqueue','--root',work,'--queue','agent-tasks','--title','Reports','--task',request,'--json');
 assert.equal(added.status,0,added.stderr);
 const {task}=JSON.parse(added.stdout),inbox=queue+'inbox/'+task.id+'.json';
 text(inbox,JSON.stringify({...task,projectId:'p',riskAssessment:'model_assessed',contextHandoffCount:10}));
 const tick=()=>{const r=loop('scripts/loops/openclaw-loop.mjs','run-once','--json');return r.stdout+r.stderr};
 const log=[tick()],parked=fs.existsSync(inbox)?read(path.join(work,inbox)):null;
 for(let i=0;i<4;i++)log.push(tick());
 const where=['inbox','done','failed'].find(d=>fs.existsSync(queue+d+'/'+task.id+'.json'));
 // What each run ended with, for a failure message.
 const runs=fs.readdirSync(queue+'runs').filter(f=>f.endsWith('.json')).sort().map(f=>{const r=JSON.parse(fs.readFileSync(queue+'runs/'+f));return [r.title,r.status,r.dispatchFailureClassification?.category,r.dispatchFailureClassification?.message,r.finalJudgement?.reasons,(r.dispatch?.stderr??'').slice(-400),(r.acceptanceReviews?.files??[]).flatMap(f=>JSON.parse(fs.readFileSync(f)).failed.map(x=>x.check+': '+x.evidence))]});
 return {parked,where,order:fs.existsSync('runtime/order.log')?fs.readFileSync('runtime/order.log','utf8').trim().split('\n'):[],log:JSON.stringify(runs,null,1)+(log.join('\n').match(/review_wait ignored.*/g)??[]).join('\n')};
}
const waited=flow('Write both reports.');
assert.deepEqual(waited.order,['submit','review task-01','review OPS-2','finish'],waited.log);
assert.equal(waited.parked.reviewStage.wait.pending.length,2);
assert.equal(waited.parked.contextHandoffCount,10,'the wait used a handoff');
assert.equal(waited.where,'done',waited.log);
// The same handoff without review_wait: the limit stops it.
const stopped=flow('Write both reports without waiting.');
assert(!stopped.order.includes('finish')&&stopped.where==='failed',JSON.stringify(stopped));
process.chdir(from);fs.rmSync(work,{recursive:true,force:true});
console.log('PASS a task waits for its real reviews, which run first, and then finishes');
