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
