import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rename,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os'; import path from 'node:path';
const core=await import(process.env.LOOP_TEST_CORE || '../lib/core.mjs');
async function fixture(t){
 const root=await mkdtemp(path.join(tmpdir(),'loop-rejected-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const put=async(f,v)=>{await mkdir(path.dirname(path.join(root,f)),{recursive:true});await writeFile(path.join(root,f),typeof v==='string'?v:JSON.stringify(v));};
 const get=async(f)=>JSON.parse(await readFile(path.join(root,f),'utf8'));
 await core.ensureQueueDirs(root,'q');
 const spec={schemaVersion:1,project:'p',type:'web_app',goal:'Local project',queues:[{queue:'q',kind:'standard',autostart:true}],backlogSource:'backlog.json',terminalContract:'ledger.json'};
 await put('configs/loops/projects/p.json',spec);
 await put('configs/loops/queues/q.json',{queue:'q',revisionPolicy:{enabled:true,maxRevisionRounds:3,sameFailureThreshold:2,requireStrategyChange:true}});
 const item={id:'A',title:'Local page',task:'Verify page API interactions',acceptance:['All page flows covered'],status:'ready',autoRun:true,scope:'local_only',externalActionsAllowed:false,humanGateRequired:false,dependsOn:[]};
 await put('backlog.json',{items:[item,{...item,id:'B',dependsOn:['A']}]});await put('ledger.json',{status:'in_progress'});await put('evidence.txt','original evidence');
 const task={id:'producer',title:'Local page',body:'[project-relay:p/A]\nVerify page API interactions',status:'completed',projectId:'p',backlogItemId:'A',source:{channel:'feishu',target:'owner',account:'default',message_id:'original-message'},runPath:'run.json',enqueuedAt:'2026-01-01T00:00:00Z'};
 await put('runtime/loops/q/done/producer.json',task);await put('run.json',{taskId:task.id,runPath:task.runPath,finalJudgement:{outcome:'ready_to_apply'}});
 await core.writeTaskContract(root,'q',task);
 await put('runtime/loops/q/tasks/producer/final_judgement.json',{outcome:'ready_to_apply',requires_human_gate:false});
 const sub=await core.projectItemSubmit(root,{project:'p',item:'A',queue:'q',taskId:'producer',evidence:'evidence.txt'});
 const reviewFile=`runtime/loops/q/inbox/${sub.reviewTaskId}.json`;const reviewer=await get(reviewFile);
 await rename(path.join(root,reviewFile),path.join(root,`runtime/loops/q/active/${sub.reviewTaskId}.json`));
 const token=await core.issueItemReviewToken(root,reviewer,'review-run');
 await core.projectItemReview(root,{project:'p',item:'A',verdict:'reject',reason:'Missing browser POST media upload evidence; publish/token/prod are quoted local fixture facts, not external operations.',reviewToken:token});
 reviewer.status='completed';await put(`runtime/loops/q/active/${sub.reviewTaskId}.json`,reviewer);
 await rename(path.join(root,`runtime/loops/q/active/${sub.reviewTaskId}.json`),path.join(root,`runtime/loops/q/done/${sub.reviewTaskId}.json`));
 return {root,queue:'q',project:'p',put,get,task,spec,item,sub,reviewer,state:sub.file};
}
const inbox=async(f)=>readdir(path.join(f.root,'runtime/loops/q/inbox'));
test('native rejected review resumes same item with bounded revision, source and original bytes retained',async(t)=>{
 const f=await fixture(t); const before=await readFile(path.join(f.root,'runtime/loops/q/done/producer.json'));
 const result=await core.projectRelayResume(f.root,f);assert.equal(result.status,'item_revision_queued');assert.equal(result.itemId,'A');
 const child=await f.get(`runtime/loops/q/inbox/${result.taskId}.json`);
 assert.equal(child.revisionOf,'producer');assert.equal(child.revisionRound,1);assert.equal(child.backlogItemId,'A');assert.deepEqual(child.source,{...f.task.source,reply_to:null});
 assert.match(child.body,/POST media upload/);assert.match(child.body,/project-item-revision:p\/A\/1/);assert.equal(child.revisionPolicyGuard.allowed,true);
 assert.deepEqual(await readFile(path.join(f.root,'runtime/loops/q/done/producer.json')),before);
 assert.equal((await f.get(f.state)).state,'rejected');assert.equal((await f.get('backlog.json')).items[0].status,'ready');
 assert.equal(await core.projectRelayResume(f.root,f),null);assert.equal((await inbox(f)).length,1);
});
test('concurrent recovery creates exactly one child',async(t)=>{const f=await fixture(t);await Promise.all([core.projectRelayResume(f.root,f),core.projectRelayResume(f.root,f)]);assert.equal((await inbox(f)).length,1)});
for(const mode of ['paused','busy','external','gate','disabled','accepted-project','changed-item','changed-evidence','owner-decision','foreign-submitter','unfinished-review','missing-source','cancelled-child','pending-review','amendment']){
 test(mode+' never auto-revises',async(t)=>{
 const f=await fixture(t);
 if(mode==='paused')await core.queuePause(f.root,'q',{reason:'operator'});
 if(mode==='busy')await f.put('runtime/loops/q/inbox/other.json',{id:'other',body:'Other task',status:'queued'});
 if(mode==='external'||mode==='changed-item'){const b=await f.get('backlog.json');b.items[0][mode==='external'?'scope':'title']=mode==='external'?'external':'Changed requirement';await f.put('backlog.json',b)}
 if(mode==='gate')await f.put('runtime/loops/q/tasks/producer/final_judgement.json',{outcome:'ready_for_human_review',requires_human_gate:true});
 if(mode==='disabled')await f.put('configs/loops/queues/q.json',{queue:'q',revisionPolicy:{enabled:false}});
 if(mode==='accepted-project')await f.put('ledger.json',{status:'accepted'});
 if(mode==='changed-evidence')await f.put('evidence.txt','altered');
 if(['owner-decision','foreign-submitter','pending-review'].includes(mode)){const s=await f.get(f.state);if(mode==='owner-decision')s.submissions[0].decisions=[{decision:'reject'}];else if(mode==='foreign-submitter')s.submissions[0].submittedBy.taskId='other';else s.state='pending_review';await f.put(f.state,s)}
 if(mode==='unfinished-review')await rename(path.join(f.root,`runtime/loops/q/done/${f.reviewer.id}.json`),path.join(f.root,`runtime/loops/q/active/${f.reviewer.id}.json`));
 if(mode==='missing-source'){f.task.source.account=null;await f.put('runtime/loops/q/done/producer.json',f.task)}
 if(mode==='cancelled-child')await f.put('runtime/loops/q/canceled/child.json',{id:'child',revisionOf:'producer',status:'canceled'});
 if(mode==='amendment'){const b=await f.get('backlog.json');b.items[0].humanGateRequired=true;await f.put('backlog.json',b)}
 assert.equal(await core.projectRelayResume(f.root,f),null);assert.equal((await inbox(f)).length,mode==='busy'?1:0);
 });
}
test('round limit blocks visibly without resetting budgets',async(t)=>{const f=await fixture(t);f.task.revisionRound=3;await f.put('runtime/loops/q/done/producer.json',f.task);const r=await core.projectRelayResume(f.root,f);assert.equal(r.status,'item_revision_blocked');assert.match(r.reasons.join(),/maxRevisionRounds/);assert.equal((await f.get(f.state)).submissions[0].revisionRecovery.status,'blocked');assert.equal((await inbox(f)).length,0)});
test('same rejection signature across lineage blocks next attempt',async(t)=>{const f=await fixture(t);f.task.revisionOf='old';f.task.revisionRound=1;await f.put('runtime/loops/q/done/producer.json',f.task);
 const plan=await core.queueRevisionPlan(f.root,'q','producer');await f.put('runtime/loops/q/done/old.json',{...f.task,id:'old',revisionOf:null,revisionRound:0,runPath:'old-run.json'});await f.put('old-run.json',{revisionRequest:{path:plan.revisionRequest}});
 const r=await core.projectRelayResume(f.root,f);assert.equal(r.status,'item_revision_blocked');assert.match(r.reasons.join(),/same revision failure/);
});
test('enqueue crash marker prevents duplicate without revision metadata',async(t)=>{const f=await fixture(t);await f.put('runtime/loops/q/done/orphan.json',{id:'orphan',body:'[project-item-revision:p/A/1]',status:'completed'});assert.equal(await core.projectRelayResume(f.root,f),null);assert.equal((await inbox(f)).length,0)});
async function revisedSubmission(f, verdict){
 const r=await core.projectRelayResume(f.root,f);
 const child=await f.get(`runtime/loops/q/inbox/${r.taskId}.json`);
 child.status='completed';child.runPath='child-run.json';
 await f.put(`runtime/loops/q/inbox/${r.taskId}.json`,child);
 await rename(path.join(f.root,`runtime/loops/q/inbox/${r.taskId}.json`),path.join(f.root,`runtime/loops/q/done/${r.taskId}.json`));
 await f.put('child-run.json',{taskId:child.id,finalJudgement:{outcome:'ready_to_apply'},revisionRequest:{path:child.revisionRequestPath}});
 await f.put(`runtime/loops/q/tasks/${child.id}/final_judgement.json`,{outcome:'ready_to_apply',requires_human_gate:false});
 await f.put('evidence2.txt','revised browser evidence');
 const sub=await core.projectItemSubmit(f.root,{project:'p',item:'A',taskId:child.id,queue:'q',evidence:'evidence2.txt'});
 const rf=`runtime/loops/q/inbox/${sub.reviewTaskId}.json`;const reviewer=await f.get(rf);
 await rename(path.join(f.root,rf),path.join(f.root,`runtime/loops/q/active/${reviewer.id}.json`));
 const token=await core.issueItemReviewToken(f.root,reviewer,'second-review');
 await core.projectItemReview(f.root,{project:'p',item:'A',reviewToken:token,verdict,reason:verdict==='reject'?'Missing browser POST media upload evidence; publish/token/prod are quoted local fixture facts, not external operations.':'Browser upload and all interactions covered.'});
 reviewer.status='completed';await f.put(`runtime/loops/q/active/${reviewer.id}.json`,reviewer);
 await rename(path.join(f.root,`runtime/loops/q/active/${reviewer.id}.json`),path.join(f.root,`runtime/loops/q/done/${reviewer.id}.json`));
 return {child,sub};
}
test('real resubmission rejected for same clause hits existing repeat guard',async(t)=>{const f=await fixture(t);await revisedSubmission(f,'reject');const r=await core.projectRelayResume(f.root,f);assert.equal(r.status,'item_revision_blocked');assert.match(r.reasons.join(),/same revision failure/);assert.equal((await inbox(f)).length,0)});
test('only independent acceptance of repaired item advances to dependent item',async(t)=>{const f=await fixture(t);await revisedSubmission(f,'accept');const r=await core.projectRelayResume(f.root,f);assert.equal(r.itemId,'B');assert.equal((await f.get('backlog.json')).items[0].status,'accepted')});
test('scheduler idle maintenance discovers rejected producer and queues revision',async(t)=>{const f=await fixture(t);const r=await core.queueSchedulerTick(f.root,{queue:'q',dispatcher:'/bin/true'});assert.ok(r.projectRelay.some(x=>x.status==='item_revision_queued'));assert.equal((await inbox(f)).length,1)});
test('recorded revision is due within minimum interval despite old idle backoff',async(t)=>{const f=await fixture(t);await core.projectRelayResume(f.root,f);await f.put('runtime/loops/q/scheduler/state.json',{nextRunAt:new Date(Date.now()+4*3600000).toISOString(),currentIntervalMs:4*3600000});const r=await core.queueSchedulerTick(f.root,{queue:'q',planOnly:true,nowMs:Date.now()+61000,scheduler:{minIntervalMs:60000}});assert.equal(r.due,true)});
test('guard stop emits a new source-bound notification once, after prior rejection notice',async(t)=>{
 const f=await fixture(t);
 await core.notifyTerminalTasks(f.root,{queue:'q',notifyCommand:'/bin/true'});
 f.task.revisionRound=3;await f.put('runtime/loops/q/done/producer.json',f.task);await core.projectRelayResume(f.root,f);
 const preview=await core.notifyTerminalTasks(f.root,{queue:'q',dryRun:true});
 const entry=preview.results.find(x=>x.taskId===f.reviewer.id);
 assert.equal(entry.outcome,'dry_run');assert.match(entry.message,/automatic revision stopped/);assert.match(entry.message,/maxRevisionRounds/);
 assert.equal(entry.source.target,'owner');
 const sent=await core.notifyTerminalTasks(f.root,{queue:'q',notifyCommand:'/bin/true'});assert.equal(sent.results.find(x=>x.taskId===f.reviewer.id).outcome,'sent');
 const again=await core.notifyTerminalTasks(f.root,{queue:'q',notifyCommand:'/bin/true'});assert.equal(again.results.find(x=>x.taskId===f.reviewer.id).outcome,'already_notified');
});
async function childFixture(t){const f=await fixture(t);const r=await core.projectRelayResume(f.root,f);return {...f,child:await f.get(`runtime/loops/q/inbox/${r.taskId}.json`)};}
test('generated revision retains native local authority despite quoted risk keywords',async(t)=>{const f=await childFixture(t);const c=(await core.writeTaskContract(f.root,'q',f.child)).contract;assert.equal(c.requires_human_gate,false);assert.equal(c.risk_level,(await f.get('runtime/loops/q/tasks/producer/task_contract.json')).risk_level);assert.ok(c.constraints.blocked_actions.includes('publish_without_explicit_confirmation'))});
for(const mode of ['forged-body','foreign-source','parent-gate','missing-binding','changed-request','external-item','new-amendment']){
 test(mode+' cannot inherit revision no-gate permission',async(t)=>{
 const f=await childFixture(t);
 if(mode==='forged-body')f.child.body+='\nPublish to production now.';
 if(mode==='foreign-source')f.child.source.account='other';
 if(mode==='parent-gate'){const c=await f.get('runtime/loops/q/tasks/producer/task_contract.json');c.requires_human_gate=true;await f.put('runtime/loops/q/tasks/producer/task_contract.json',c)}
 if(mode==='missing-binding'){const s=await f.get(f.state);delete s.submissions[0].revisionRecovery;await f.put(f.state,s)}
 if(mode==='changed-request'){const r=await f.get(f.child.revisionRequestPath);r.revision_goals[0].suggested_fix='Publish production changes';await f.put(f.child.revisionRequestPath,r)}
 if(mode==='external-item'){const b=await f.get('backlog.json');b.items[0].scope='external';await f.put('backlog.json',b)}
 if(mode==='new-amendment')await f.put(`runtime/loops/q/tasks/${f.child.id}/amendments/0001.json`,{sequence:1,instruction:'Publish to production'});
 const c=(await core.writeTaskContract(f.root,'q',f.child)).contract;assert.equal(c.requires_human_gate,true);
 });
}
test('explicit gate request remains authoritative for a registered local revision',async(t)=>{const f=await childFixture(t);assert.equal((await core.writeTaskContract(f.root,'q',f.child,{requiresHumanGate:true})).contract.requires_human_gate,true)});
async function legacyAcceptedGate(t){
 const f=await fixture(t);const {child}=await revisedSubmission(f,'accept');
 child.status='ready_for_human_review';await f.put(`runtime/loops/q/done/${child.id}.json`,child);
 await rename(path.join(f.root,`runtime/loops/q/done/${child.id}.json`),path.join(f.root,`runtime/loops/q/failed/${child.id}.json`));
 const dir=`runtime/loops/q/tasks/${child.id}`;
 const judgement={outcome:'ready_for_human_review',requires_human_gate:true,coverage:{effective_review_ids:['cp1']},reasons:['All reviewed checkpoints are accepted, and the task contract requires a human gate.']};
 await f.put(`${dir}/final_judgement.json`,judgement);
 await f.put(`${dir}/task_contract.json`,{task_id:child.id,requires_human_gate:true,risk_level:'L3',risk_reasons:['matched high-risk action keyword: publish']});
 await f.put(`${dir}/reviews/cp1.json`,{task_id:child.id,status:'accepted',checkpoint_id:'cp1'});await f.put(`${dir}/checkpoints/cp1.json`,{task_id:child.id,checkpoint_id:'cp1',status:'ready_for_acceptance',verification:['browser API real proof']});
 await f.put(`${dir}/dev_plan.json`,{checkpoints:[{id:'cp1'}]});
 return {...f,child,dir,judgement};
}
test('legacy keyword-only gate relays accepted exact revision without rewriting history',async(t)=>{const f=await legacyAcceptedGate(t);const before=await readFile(path.join(f.root,f.dir,'final_judgement.json'));const r=await core.projectRelayResume(f.root,f);assert.equal(r.itemId,'B');assert.deepEqual(await readFile(path.join(f.root,f.dir,'final_judgement.json')),before)});
for(const mode of ['real-parent-gate','extra-blocker','unaccepted-checkpoint','changed-evidence','foreign-acceptance','new-authority','owner-decision']){
 test(mode+' never bypasses an old human gate',async(t)=>{const f=await legacyAcceptedGate(t);
 if(mode==='real-parent-gate'){const c=await f.get('runtime/loops/q/tasks/producer/task_contract.json');c.requires_human_gate=true;await f.put('runtime/loops/q/tasks/producer/task_contract.json',c)}
 if(mode==='extra-blocker'){f.judgement.reasons.push('External action needs confirmation');await f.put(`${f.dir}/final_judgement.json`,f.judgement)}
 if(mode==='unaccepted-checkpoint')await f.put(`${f.dir}/reviews/cp1.json`,{status:'blocked',checkpoint_id:'cp1',blocked:['external authority']});
 if(mode==='changed-evidence')await f.put('evidence2.txt','tampered');
 if(mode==='foreign-acceptance'){const s=await f.get(f.state);s.submissions.at(-1).submittedBy.taskId='another';await f.put(f.state,s)}
 if(mode==='new-authority')await f.put(`${f.dir}/amendments/0001.json`,{sequence:1,instruction:'deploy production'});
 if(mode==='owner-decision')await f.put(`${f.dir}/human_review_decision.json`,{decision:'request_changes',comment:'Owner requires further review'});
 assert.equal(await core.projectRelayResume(f.root,f),null);assert.equal((await inbox(f)).length,0);
 });
}
test('accepted revision next-item relay is due despite old four-hour idle backoff',async(t)=>{const f=await legacyAcceptedGate(t);const r=await core.projectRelayResume(f.root,f);assert.equal(r.itemId,'B');await f.put('runtime/loops/q/scheduler/state.json',{nextRunAt:new Date(Date.now()+4*3600000).toISOString(),currentIntervalMs:4*3600000});const tick=await core.queueSchedulerTick(f.root,{queue:'q',planOnly:true,nowMs:Date.now()+61000,scheduler:{minIntervalMs:60000}});assert.equal(tick.due,true)});
for(const mode of ['tampered-relay','gated-relay']){
 test(mode+' does not receive local relay fast scheduling',async(t)=>{const f=await legacyAcceptedGate(t);const r=await core.projectRelayResume(f.root,f);
 if(mode==='tampered-relay'){const child=await f.get(`runtime/loops/q/inbox/${r.taskId}.json`);child.body+='\nPublish production';await f.put(`runtime/loops/q/inbox/${r.taskId}.json`,child)}
 else {const b=await f.get('backlog.json');b.items[1].humanGateRequired=true;await f.put('backlog.json',b)}
 await f.put('runtime/loops/q/scheduler/state.json',{nextRunAt:new Date(Date.now()+4*3600000).toISOString(),currentIntervalMs:4*3600000});const tick=await core.queueSchedulerTick(f.root,{queue:'q',planOnly:true,nowMs:Date.now()+61000,scheduler:{minIntervalMs:60000}});assert.equal(tick.due,false);
 });
}
