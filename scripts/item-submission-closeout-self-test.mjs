import {test} from 'node:test';import assert from 'node:assert/strict';
import{mkdtemp,mkdir,writeFile,readFile,readdir,rename,rm}from'node:fs/promises';import path from'node:path';import{tmpdir}from'node:os';
const core=await import(process.env.LOOP_TEST_CORE||'../lib/core.mjs');
async function fixture(t){
 const root=await mkdtemp(path.join(tmpdir(),'loop-submit-closeout-'));t.after(()=>rm(root,{recursive:true,force:true}));
 const put=async(f,v)=>{await mkdir(path.dirname(path.join(root,f)),{recursive:true});await writeFile(path.join(root,f),typeof v==='string'?v:JSON.stringify(v))};const get=async f=>JSON.parse(await readFile(path.join(root,f),'utf8'));
 await core.ensureQueueDirs(root,'q');await put('configs/loops/projects/p.json',{schemaVersion:1,project:'p',goal:'p',type:'web_app',backlogSource:'backlog.json',terminalContract:'ledger.json',queues:[{queue:'q',kind:'standard',autostart:true}]});await put('configs/loops/queues/q.json',{queue:'q'});
 await put('backlog.json',{items:[{id:'A',title:'Local work',task:'Inspect local page',status:'ready',scope:'local_only',autoRun:true,externalActionsAllowed:false,humanGateRequired:false,dependsOn:[]}]});await put('ledger.json',{status:'in_progress'});
 const task={id:'producer',status:'needs_revision',projectId:'p',backlogItemId:'A',title:'Local work',body:'[project-relay:p/A]\nInspect local page',source:{channel:'feishu',target:'owner',account:'default',message_id:'original'},enqueuedAt:'2026-01-01T00:00:00Z',runPath:'run.json',runtimeRecoveryCount:2,idleContinuationCount:3,revisionRound:2};await put('runtime/loops/q/failed/producer.json',task);await put('run.json',{taskId:'producer',finalJudgement:{outcome:'needs_revision'}});
 await core.writeTaskContract(root,'q',task);const dir='runtime/loops/q/tasks/producer';
 const judgement={outcome:'needs_revision',requires_human_gate:false,reasons:['Bound item A has no current independent review submission from this task.'],coverage:{effective_review_ids:['cp1'],produced_checkpoints:1,accepted:1,revise:0,blocked:0,deferred_gates:0,explicit_continuations:0}};
 await put(`${dir}/final_judgement.json`,judgement);await put(`${dir}/checkpoints/cp1.json`,{task_id:'producer',checkpoint_id:'cp1',status:'ready_for_acceptance',verification:['Full browser log actual EXIT0'],blockers:[]});await put(`${dir}/reviews/cp1.json`,{task_id:'producer',checkpoint_id:'cp1',status:'accepted',failed:[],blocked:[]});await put('evidence.log','EXIT=0\nReal clause evidence');return {root,queue:'q',project:'p',task,dir,put,get,judgement};
}
const inbox=async f=>readdir(path.join(f.root,'runtime/loops/q/inbox'));
test('missing submission gets one same-task closeout without clearing counters or changing CPs',async t=>{const f=await fixture(t);const before=await readFile(path.join(f.root,f.dir,'checkpoints/cp1.json'));const r=await core.projectRelayResume(f.root,f);assert.equal(r.status,'item_submission_closeout_queued');assert.equal(r.taskId,'producer');const task=await f.get('runtime/loops/q/inbox/producer.json');assert.equal(task.runtimeRecoveryCount,2);assert.equal(task.idleContinuationCount,3);assert.equal(task.revisionRound,2);assert.deepEqual(task.source,f.task.source);assert.equal(task.itemSubmissionRecovery.attempts,1);assert.deepEqual(await readFile(path.join(f.root,f.dir,'checkpoints/cp1.json')),before);assert.equal(await core.projectRelayResume(f.root,f),null)});
test('native submit after closeout retains source/task and starts independent review, not acceptance',async t=>{const f=await fixture(t);await core.projectRelayResume(f.root,f);const s=await core.projectItemSubmit(f.root,{project:'p',item:'A',queue:'q',taskId:'producer',evidence:'evidence.log'});assert.equal(s.state,'pending_review');const state=await f.get(s.file);assert.equal(state.submissions[0].submittedBy.taskId,'producer');assert.equal(state.submissions[0].ownerBinding.target,'owner');assert.equal((await f.get('backlog.json')).items[0].status,'ready')});
test('a second omission does not auto-retry again',async t=>{const f=await fixture(t);await core.projectRelayResume(f.root,f);const task=await f.get('runtime/loops/q/inbox/producer.json');task.status='needs_revision';await f.put('runtime/loops/q/inbox/producer.json',task);await rename(path.join(f.root,'runtime/loops/q/inbox/producer.json'),path.join(f.root,'runtime/loops/q/failed/producer.json'));assert.equal(await core.projectRelayResume(f.root,f),null);assert.equal((await inbox(f)).length,0)});
for(const mode of ['real-test-failure','human-gate','external-item','owner-decision','new-amendment','already-submitted','invalid-checkpoint','newer-task','paused','deferred-gate','missing-source','changed-history']){
 test(mode+' refuses automatic closeout',async t=>{const f=await fixture(t);
 if(mode==='real-test-failure'){f.judgement.reasons.push('Product test failed');await f.put(`${f.dir}/final_judgement.json`,f.judgement)}
 if(mode==='human-gate'){f.judgement.requires_human_gate=true;await f.put(`${f.dir}/final_judgement.json`,f.judgement)}
 if(mode==='external-item'){const b=await f.get('backlog.json');b.items[0].scope='external';await f.put('backlog.json',b)}
 if(mode==='owner-decision')await f.put(`${f.dir}/human_review_decision.json`,{decision:'reject'});
 if(mode==='new-amendment')await f.put(`${f.dir}/amendments/0001.json`,{instruction:'Deploy production'});
 if(mode==='already-submitted')await core.projectItemSubmit(f.root,{project:'p',item:'A',queue:'q',taskId:'producer',evidence:'evidence.log'});
 if(mode==='invalid-checkpoint')await f.put(`${f.dir}/checkpoints/cp1.json`,'invalid');
 if(mode==='newer-task')await f.put('runtime/loops/q/canceled/new.json',{...f.task,id:'new',enqueuedAt:'2026-02-01T00:00:00Z',status:'canceled'});
 if(mode==='paused')await core.queuePause(f.root,'q',{reason:'owner'});
 if(mode==='deferred-gate'){f.judgement.coverage.deferred_gates=1;await f.put(`${f.dir}/final_judgement.json`,f.judgement)}
 if(mode==='missing-source'){f.task.source.account=null;await f.put('runtime/loops/q/failed/producer.json',f.task)}
 if(mode==='changed-history')await f.put(`${f.dir}/checkpoints/cp2.json`,{task_id:'producer',status:'blocked'});
 // An unreadable record refuses the closeout without breaking relay resume.
 assert.equal(await core.projectRelayResume(f.root,f),null);
 assert.equal((await inbox(f)).length,mode==='already-submitted'?1:0);
 });
}
test('submission closeout plan explicitly forbids replay and binds submit to original task',async t=>{const f=await fixture(t);await core.projectRelayResume(f.root,f);const task=await f.get('runtime/loops/q/inbox/producer.json');const c=await core.writeTaskContract(f.root,'q',task);const a=await core.writeAcceptancePlan(f.root,'q',task,c);const d=await core.writeDevPlan(f.root,'q',task,c,a);assert.match(d.plan.supplemental_instructions.join('\n'),/ONE-SHOT SUBMISSION CLOSEOUT ONLY/);assert.match(d.plan.supplemental_instructions.join('\n'),/--task-id producer/)});
test('submission-only continuation is due despite stale idle backoff',async t=>{const f=await fixture(t);await core.projectRelayResume(f.root,f);await f.put('runtime/loops/q/scheduler/state.json',{nextRunAt:new Date(Date.now()+4*3600000).toISOString(),currentIntervalMs:4*3600000});const tick=await core.queueSchedulerTick(f.root,{queue:'q',planOnly:true,nowMs:Date.now()+61000,scheduler:{minIntervalMs:60000}});assert.equal(tick.due,true)});

// The submission-only instruction belongs to the closeout run itself: a later
// run of the task (after it ran, or after a person requeued or amended it)
// gets the ordinary plan.
test('the closeout instruction is only for the closeout run',async t=>{
 const f=await fixture(t);await core.projectRelayResume(f.root,f);
 const queued=await f.get('runtime/loops/q/inbox/producer.json');
 const plan=async(task)=>{const c=await core.writeTaskContract(f.root,'q',task);const a=await core.writeAcceptancePlan(f.root,'q',task,c);return (await core.writeDevPlan(f.root,'q',task,c,a)).plan.supplemental_instructions.join('\n');};
 assert.match(await plan(queued),/ONE-SHOT SUBMISSION CLOSEOUT ONLY/);
 assert.doesNotMatch(await plan({...queued,runPath:'runtime/loops/q/runs/later.json'}),/ONE-SHOT/,'after the closeout ran');
 assert.doesNotMatch(await plan({...queued,requeuedAt:new Date(Date.parse(queued.itemSubmissionRecovery.at)+60000).toISOString(),requeuedFrom:'done'}),/ONE-SHOT/,'a person requeued it');
 const later=new Date(Date.parse(queued.itemSubmissionRecovery.at)+60000).toISOString();
 // The runner's own retries keep the closeout going.
 assert.match(await plan({...queued,requeuedAt:later,requeuedFrom:'active',orphanRecoveredAt:later}),/ONE-SHOT/,'the runner recovered an interrupted closeout run');
 assert.match(await plan({...queued,requeuedAt:later,requeuedFrom:'failed',runtimeBlockedRetriedAt:later}),/ONE-SHOT/,'a retry after a usage limit');
 assert.match(await plan({...queued,runPath:'runtime/loops/q/runs/interrupted.json',runtimeInterruptedAt:later,finishedAt:later}),/ONE-SHOT/,'a run that was only interrupted');
 // A person's requeue of the running task (from active) ends it.
 assert.doesNotMatch(await plan({...queued,requeuedAt:later,requeuedFrom:'active',supersedeClearedAt:later}),/ONE-SHOT/,'a person requeued the running task');
 // Once the closeout run really ended, it is used up.
 assert.doesNotMatch(await plan({...queued,itemSubmissionRecovery:{...queued.itemSubmissionRecovery,closedAt:later}}),/ONE-SHOT/,'the closeout run ended');
 await f.put('runtime/loops/q/tasks/producer/amendments/0001.json',{instruction:'Also add the export button',requestedAt:new Date(Date.parse(queued.itemSubmissionRecovery.at)+60000).toISOString()});
 assert.doesNotMatch(await plan(queued),/ONE-SHOT/,'a person amended it');
});
