import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises';
import path from 'node:path';import {tmpdir} from 'node:os';
import {ensureQueueDirs,projectRelayReconcile,projectRelayNext} from '../lib/core.mjs';
async function setup(state,predecessorStatus='ready'){
 const root=await mkdtemp(path.join(tmpdir(),'loop-review-relay-')),queue='q',project='p';
 const put=async(f,x)=>{await mkdir(path.dirname(path.join(root,f)),{recursive:true});await writeFile(path.join(root,f),JSON.stringify(x));};
 await ensureQueueDirs(root,queue);
 await put('configs/loops/projects/p.json',{project,queues:[{queue,autostart:true}],backlogSource:'backlog.json',acceptanceLedger:'ledger.json',relayStatusReconciliation:true});
 const local={status:'ready',autoRun:true,scope:'local_only',externalActionsAllowed:false,humanGateRequired:false,dependsOn:[]};
 await put('backlog.json',{items:[{...local,id:'A',title:'Review',task:'Inspect evidence',status:predecessorStatus},{...local,id:'B',title:'Next',task:'Inspect next',dependsOn:['A']}]});
 await put('ledger.json',{status:'in_progress'});
 const task={id:'original',projectId:project,backlogItemId:'A',status:'completed',body:'[project-relay:p/A]\nInspect evidence',source:{channel:'feishu',target:'owner',account:'default',message_id:'m'},enqueuedAt:'2026-01-01T00:00:00Z'};
 await put('runtime/loops/q/done/original.json',task);
 await put('runtime/loops/q/tasks/original/final_judgement.json',{outcome:'ready_to_apply',requires_human_gate:false});
 // Discover the stable native item-review file naming via an empty record inventory.
 const {createHash}=await import('node:crypto');
 const key='a-'+createHash('sha256').update('A').digest('hex').slice(0,8);
 await put('runtime/loops/projects/p/item-reviews/'+key+'.json',{version:1,project,item:'A',state,submissions:[{sequence:1,submittedBy:{taskId:'original'}}]});
 return {root,queue,project,task};
}
for(const state of ['pending_review','rejected','awaiting_owner_decision','evidence_changed','resubmit_required']){
 test(state+' cannot be promoted by legacy reconciliation',async()=>{const f=await setup(state);assert.equal((await projectRelayReconcile(f.root,f)).changed,0)});
 test(state+' cannot relay even if a legacy completed status exists',async()=>{const f=await setup(state,'completed');assert.equal(await projectRelayNext(f.root,{...f,finalJudgement:{outcome:'ready_to_apply',requires_human_gate:false}}),null)});
}
test('an independently accepted predecessor can relay',async()=>{const f=await setup('accepted','accepted');assert.equal((await projectRelayNext(f.root,{...f,finalJudgement:{outcome:'ready_to_apply',requires_human_gate:false}})).itemId,'B')});

// A dependency whose review is not accepted is not done, whatever its row
// says: neither a conversation nor relay starts what depends on it.
import {routeLoopMessage} from '../lib/core.mjs';
import {rm} from 'node:fs/promises';
test('a conversation does not start an item whose dependency is still under review',async()=>{
 const f=await setup('pending_review','completed');
 await rm(path.join(f.root,'runtime/loops/q/done/original.json'));
 const r=await routeLoopMessage(f.root,{queue:'q',route:true,confirmExecute:true,supersedeActive:true,message:'走 loop：继续项目 p',sourceChannel:'feishu',sourceTarget:'owner',sourceAccount:'default',sourceMessageId:'m2'});
 assert.equal(r.action,'project_no_startable_item',JSON.stringify(r));
 assert.deepEqual(r.waiting.dependencies_pending,['B']);
});

// Sent back by its review, an item is started again (up to a limit); an item
// waiting for its review is not started twice; an unreadable record holds
// what depends on it.
import {projectRelayResume,writeTaskContract,writeAcceptancePlan,writeDevPlan} from '../lib/core.mjs';
import {readdir} from 'node:fs/promises';
test('a rejected item is started again by relay, up to three tasks for it',async()=>{
 const f=await setup('rejected');
 const again=await projectRelayResume(f.root,{queue:'q',project:'p'});
 assert.equal(again?.itemId,'A',JSON.stringify(again));
 assert.equal(again.rework,'rejected');
 // Two more finished rounds: the third task was the last one relay starts.
 const inbox=path.join(f.root,'runtime/loops/q/inbox');
 for(const file of await readdir(inbox))await rm(path.join(inbox,file));
 for(const [i,id] of ['second','third'].entries()){
  await mkdir(path.join(f.root,'runtime/loops/q/tasks',id),{recursive:true});
  await writeFile(path.join(f.root,'runtime/loops/q/done',id+'.json'),JSON.stringify({...f.task,id,enqueuedAt:`2026-01-0${i+2}T00:00:00Z`}));
  await writeFile(path.join(f.root,'runtime/loops/q/tasks',id,'final_judgement.json'),JSON.stringify({outcome:'ready_to_apply',requires_human_gate:false}));
 }
 assert.equal(await projectRelayResume(f.root,{queue:'q',project:'p'}),null,'a person looks at it now');
});
test('an item waiting for its review is not started, and says so',async()=>{
 const f=await setup('pending_review');
 await rm(path.join(f.root,'runtime/loops/q/done/original.json'));
 const r=await routeLoopMessage(f.root,{queue:'q',route:true,confirmExecute:true,supersedeActive:true,message:'走 loop：继续项目 p',sourceChannel:'feishu',sourceTarget:'owner',sourceAccount:'default',sourceMessageId:'m3'});
 assert.equal(r.action,'project_no_startable_item',JSON.stringify(r));
 assert.deepEqual(r.waiting,{under_review:['A'],dependencies_pending:['B']});
});
test('a completed dependency with an unreadable review record holds what depends on it',async()=>{
 const f=await setup('accepted','completed');
 await rm(path.join(f.root,'runtime/loops/q/done/original.json'));
 const dir=path.join(f.root,'runtime/loops/projects/p/item-reviews');
 for(const file of await readdir(dir))await writeFile(path.join(dir,file),'{not json');
 const r=await routeLoopMessage(f.root,{queue:'q',route:true,confirmExecute:true,supersedeActive:true,message:'走 loop：继续项目 p',sourceChannel:'feishu',sourceTarget:'owner',sourceAccount:'default',sourceMessageId:'m4'});
 assert.equal(r.action,'project_no_startable_item',JSON.stringify(r));
 assert.deepEqual(r.waiting.dependencies_pending,['B']);
});

import {projectRelayAdvice} from '../lib/core.mjs';
test('an item sent back by its review is started again even when its row says completed',async()=>{
 const f=await setup('rejected','completed');
 const again=await projectRelayResume(f.root,{queue:'q',project:'p'});
 assert.equal(again?.itemId,'A',JSON.stringify(again));
});
test('a sent-back item whose latest task a person stopped is not started again, and doctor says why',async()=>{
 const f=await setup('rejected');
 await mkdir(path.join(f.root,'runtime/loops/q/canceled'),{recursive:true});
 await writeFile(path.join(f.root,'runtime/loops/q/canceled/stopped.json'),JSON.stringify({...f.task,id:'stopped',status:'canceled',enqueuedAt:'2026-01-02T00:00:00Z'}));
 assert.equal(await projectRelayResume(f.root,{queue:'q',project:'p'}),null);
 const advice=await projectRelayAdvice(f.root);
 const stalled=advice.find((entry)=>entry.code==='relay_stalled');
 assert.deepEqual(stalled?.waiting,{has_task:['A'],dependencies_pending:['B']},JSON.stringify(advice));
});
test('an accepted review does not by itself make an item whose row was reset done',async()=>{
 const f=await setup('accepted','ready');
 const r=await routeLoopMessage(f.root,{queue:'q',route:true,confirmExecute:true,supersedeActive:true,message:'走 loop：继续项目 p',sourceChannel:'feishu',sourceTarget:'owner',sourceAccount:'default',sourceMessageId:'m5'});
 assert.equal(r.action,'project_no_startable_item',JSON.stringify(r));
 assert.deepEqual(r.waiting,{has_task:['A'],dependencies_pending:['B']});
});

const chat=(f,id)=>routeLoopMessage(f.root,{queue:'q',route:true,confirmExecute:true,supersedeActive:true,message:'走 loop：继续项目 p',sourceChannel:'feishu',sourceTarget:'owner',sourceAccount:'default',sourceMessageId:id});
test('a sent-back item the owner cancelled is not started again',async()=>{
 const f=await setup('rejected','cancelled');
 assert.equal(await projectRelayResume(f.root,{queue:'q',project:'p'}),null);
});
test('a revision round (no relay marker) counts as the item\'s latest task',async()=>{
 // The relay task failed; its revision finished, submitted and was rejected: rework.
 const f=await setup('rejected');
 await rm(path.join(f.root,'runtime/loops/q/done/original.json'));
 await mkdir(path.join(f.root,'runtime/loops/q/failed'),{recursive:true});
 await writeFile(path.join(f.root,'runtime/loops/q/failed/original.json'),JSON.stringify({...f.task,status:'needs_revision'}));
 await mkdir(path.join(f.root,'runtime/loops/q/tasks/rev'),{recursive:true});
 await writeFile(path.join(f.root,'runtime/loops/q/done/rev.json'),JSON.stringify({...f.task,id:'rev',revisionOf:'original',body:'Revise: inspect evidence',enqueuedAt:'2026-01-02T00:00:00Z'}));
 await writeFile(path.join(f.root,'runtime/loops/q/tasks/rev/final_judgement.json'),JSON.stringify({outcome:'ready_to_apply',requires_human_gate:false}));
 assert.equal((await projectRelayResume(f.root,{queue:'q',project:'p'}))?.itemId,'A');
 // A revision a person stopped: not started again.
 const g=await setup('rejected');
 await mkdir(path.join(g.root,'runtime/loops/q/canceled'),{recursive:true});
 await writeFile(path.join(g.root,'runtime/loops/q/canceled/rev.json'),JSON.stringify({...g.task,id:'rev',revisionOf:'original',status:'canceled',body:'Revise: inspect evidence',enqueuedAt:'2026-01-02T00:00:00Z'}));
 const r=await chat(g,'m6');
 assert.equal(r.action,'project_no_startable_item',JSON.stringify(r));
 assert.deepEqual(r.waiting.has_task,['A']);
});
test('in a project that requires review, an unsubmitted item marked completed holds what depends on it',async()=>{
 const f=await setup('accepted','completed');
 const dir=path.join(f.root,'runtime/loops/projects/p/item-reviews');
 for(const file of await readdir(dir))await rm(path.join(dir,file));
 const spec=JSON.parse(await readFile(path.join(f.root,'configs/loops/projects/p.json'),'utf8'));
 await writeFile(path.join(f.root,'configs/loops/projects/p.json'),JSON.stringify({...spec,itemReview:'required'}));
 await rm(path.join(f.root,'runtime/loops/q/done/original.json'));
 await mkdir(path.join(f.root,'runtime/loops/q/failed'),{recursive:true});
 await writeFile(path.join(f.root,'runtime/loops/q/failed/original.json'),JSON.stringify({...f.task,status:'needs_revision'}));
 const r=await chat(f,'m7');
 assert.equal(r.action,'project_no_startable_item',JSON.stringify(r));
 assert.deepEqual(r.waiting.dependencies_pending,['B']);
 // Without the requirement (a project that never used review), the row decides as before.
 await writeFile(path.join(f.root,'configs/loops/projects/p.json'),JSON.stringify(spec));
 assert.equal((await chat(f,'m8')).itemId,'B');
});
test('doctor points to the owner\'s decision when relay waits for it',async()=>{
 const f=await setup('awaiting_owner_decision');
 const stalled=(await projectRelayAdvice(f.root)).find((entry)=>entry.code==='relay_stalled');
 assert.match(stalled.detail,/owner's decision on A/);
 assert.match(stalled.command,/project-item-decide .*--item A/);
});
test('doctor says what to do when relay stops for a person',async()=>{
 const f=await setup('rejected');
 for(const [i,id] of ['second','third'].entries())await writeFile(path.join(f.root,'runtime/loops/q/done',id+'.json'),JSON.stringify({...f.task,id,enqueuedAt:`2026-01-0${i+2}T00:00:00Z`}));
 const limit=(await projectRelayAdvice(f.root)).find((entry)=>entry.code==='relay_stalled');
 assert.match(limit.detail,/sent back by its review too many times/);
 assert.match(limit.command,/project-item-decide .*--item A/);
 const g=await setup('rejected');
 await mkdir(path.join(g.root,'runtime/loops/q/failed'),{recursive:true});
 await writeFile(path.join(g.root,'runtime/loops/q/failed/later.json'),JSON.stringify({...g.task,id:'later',status:'needs_revision',enqueuedAt:'2026-01-02T00:00:00Z'}));
 const unfinished=(await projectRelayAdvice(g.root)).find((entry)=>entry.code==='relay_stalled');
 assert.match(unfinished.detail,/latest task of A did not finish/);
});

test('doctor gives the setup advice when an item\'s task finished but its row was never marked done',async()=>{
 const f=await setup('accepted','ready');
 const dir=path.join(f.root,'runtime/loops/projects/p/item-reviews');
 for(const file of await readdir(dir))await rm(path.join(dir,file));
 const spec=JSON.parse(await readFile(path.join(f.root,'configs/loops/projects/p.json'),'utf8'));
 await writeFile(path.join(f.root,'configs/loops/projects/p.json'),JSON.stringify({...spec,relayStatusReconciliation:false}));
 const stalled=(await projectRelayAdvice(f.root)).find((entry)=>entry.code==='relay_stalled');
 assert.doesNotMatch(stalled.detail,/did not finish/);
 assert.match(stalled.command,/project-relay-setup/);
});
test('an item sent back for changed evidence is resubmitted, not decided',async()=>{
 const f=await setup('evidence_changed');
 for(const [i,id] of ['second','third'].entries())await writeFile(path.join(f.root,'runtime/loops/q/done',id+'.json'),JSON.stringify({...f.task,id,enqueuedAt:`2026-01-0${i+2}T00:00:00Z`}));
 const stalled=(await projectRelayAdvice(f.root)).find((entry)=>entry.code==='relay_stalled');
 assert.match(stalled.command,/project-item-submit .*--item A .*--replace/);
 assert.doesNotMatch(stalled.detail,/Decide it/);
});
