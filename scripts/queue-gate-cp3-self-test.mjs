import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {writeJson,taskRuntimeDirFor,installQueueInputTestHook,assertQueueGateIssuance} from '../lib/core.mjs';
import {executeGateCommand} from '../lib/human-gate-command.mjs';
const id='2026-12-05T01-11-07-576Z_routed-task-loop-use-loop-engineering-to-complet';
async function fixture(fn, cp = 'cp3'){const root=await mkdtemp(path.join(tmpdir(),'cp3-compat-'));const base=path.join(root,'runtime/loops/agent-tasks');const runtime=taskRuntimeDirFor(root,'agent-tasks',id);const file=path.join(base,'human-input/gates',id+'.'+cp+'.json');const c={queue:'agent-tasks',gate_id:id+':'+cp,decision:'amend_waiting_input',input:'Mock OTP only; optional email; Nick/小安/小路 equal review/publish and self-review; Box/account/SMS deferred; real SMS/payment/topup/withdrawal disabled.',actor_id:'user:fixture',account:'fixture',event_id:'fixture-event',event_type:'bound_reply',reply_to:'fixture-msg',source_channel:'feishu',source_message_id:'fixture-msg',expected_generation:0};await writeJson(file,{version:1,queue:c.queue,gate_id:c.gate_id,task_id:id,checkpoint_id:cp,attempt:1,generation:0,status:'waiting_for_human',gate_kind:'human_input',actor_binding:{actor_id:c.actor_id,account:c.account},source_binding:{channel:c.source_channel,account:c.account,message_id:c.source_message_id},authorization_requirements:[{id:'G-FUNDS',materialize:false}]});await writeJson(path.join(base,'waiting',id+'.json'),{id,status:'waiting_for_human',waitingGateId:c.gate_id,funds_enabled:false});await writeJson(path.join(runtime,'checkpoints/'+cp+'.json'),{generation:0,attempt:1,status:'needs_human_input',history:['original']});await writeJson(path.join(runtime,'task_contract.json'),{deferred_gates:[{id:'G-FUNDS',materialize:false}],real_payment:false});try{await fn({root,base,runtime,file,c});}finally{installQueueInputTestHook(undefined);await rm(root,{recursive:true,force:true});}}
test('CP3 same waiting task amendment input receipt and funds/history preservation',()=>fixture(async f=>{const cp=await readFile(path.join(f.runtime,'checkpoints/cp3.json'));const contract=await readFile(path.join(f.runtime,'task_contract.json'));const a=await executeGateCommand(f.root,f.c);assert.equal(a.decision,'amend_waiting_input');assert.equal((await executeGateCommand(f.root,f.c)).receipt_id,a.receipt_id);const amendment=JSON.parse(await readFile(path.join(f.runtime,'amendments/0001.json')));assert.equal(amendment.instruction,f.c.input);assert.equal(amendment.source.actor_id,f.c.actor_id);assert.equal((await readdir(path.join(f.runtime,'amendments'))).length,2);assert.deepEqual(await readFile(path.join(f.runtime,'checkpoints/cp3.json')),cp);assert.deepEqual(await readFile(path.join(f.runtime,'task_contract.json')),contract);const task=JSON.parse(await readFile(path.join(f.base,'inbox',id+'.json')));assert.equal(task.id,id);assert.equal(task.funds_enabled,false);await assert.rejects(executeGateCommand(f.root,{...f.c,input:'changed'}),/idempotency/);}));
for(const patch of [{actor_id:'wrong'},{account:'wrong'},{expected_generation:1},{source_message_id:'wrong'},{event_type:'ordinary_message'},{reply_to:'wrong'},{decision:'approve'}])test('CP3 rejects '+JSON.stringify(patch),()=>fixture(async f=>{const before=await readFile(f.file);await assert.rejects(executeGateCommand(f.root,{...f.c,...patch}));assert.deepEqual(await readFile(f.file),before);}));
for(const stage of ['intent_committed','amendment_published','event_published','carrier_published','before_intent_clear'])test('CP3 recovers '+stage,()=>fixture(async f=>{installQueueInputTestHook(s=>{if(s===stage)throw Error('fixture_crash');});await assert.rejects(executeGateCommand(f.root,f.c),/fixture_crash/);installQueueInputTestHook(undefined);const r=await executeGateCommand(f.root,f.c);assert.equal(r.replayed,true);assert.equal((await readdir(path.join(f.runtime,'amendments'))).length,2);assert.equal(JSON.parse(await readFile(path.join(f.base,'inbox',id+'.json'))).funds_enabled,false);}));
test('CP3 wrong attempt refuses',()=>fixture(async f=>{await writeJson(path.join(f.runtime,'checkpoints/cp3.json'),{generation:0,attempt:2});await assert.rejects(executeGateCommand(f.root,f.c),/incompatible_cp3_attempt/);}));

test('CP3 rejects amendment artifact conflict during recovery',()=>fixture(async f=>{installQueueInputTestHook(s=>{if(s==='intent_committed')throw Error('fixture_crash');});await assert.rejects(executeGateCommand(f.root,f.c));installQueueInputTestHook(undefined);await writeJson(path.join(f.runtime,'amendments/0001.json'),{instruction:'conflicting existing history'});await assert.rejects(executeGateCommand(f.root,f.c),/amendment_conflict/);}));
test('CP3 deferred funds gate cannot accept amendment',()=>fixture(async f=>{const gate=JSON.parse(await readFile(f.file));await writeJson(f.file,{...gate,gate_kind:'deferred_authorization'});await assert.rejects(executeGateCommand(f.root,f.c),/authorization_policy_not_supported/);}));

test('CP4 issuance and consumption retain mock-only contract and exact task',()=>fixture(async f=>{
 const gate=JSON.parse(await readFile(f.file));gate.actor_binding.kind='source_target';gate.source_binding.target=f.c.actor_id;await writeJson(f.file,gate);
 const intent={queue:f.c.queue,taskId:id,gateId:f.c.gate_id,decision:f.c.decision,actorId:f.c.actor_id,actorOpenId:'fixture',accountId:f.c.account,originalSourceMessageId:f.c.source_message_id,generation:0,input:'Mock scope only; technical approvals deferred'};
 await assertQueueGateIssuance(f.root,intent);
 await assert.rejects(assertQueueGateIssuance(f.root,{...intent,taskId:id+'other'}),/unsupported/);
 const before=await readFile(path.join(f.runtime,'task_contract.json'));
 await executeGateCommand(f.root,{...f.c,input:intent.input});
 assert.deepEqual(await readFile(path.join(f.runtime,'task_contract.json')),before);
 assert.equal(JSON.parse(await readFile(path.join(f.base,'inbox',id+'.json'))).funds_enabled,false);
},'cp4'));
test('CP5 issuance and consumption retain mock-only contract and exact task',()=>fixture(async f=>{
 const gate=JSON.parse(await readFile(f.file));gate.actor_binding.kind='source_target';gate.source_binding.target=f.c.actor_id;await writeJson(f.file,gate);
 const intent={queue:f.c.queue,taskId:id,gateId:f.c.gate_id,decision:f.c.decision,actorId:f.c.actor_id,actorOpenId:'fixture',accountId:f.c.account,originalSourceMessageId:f.c.source_message_id,generation:0,input:'Mock scope only; technical approvals deferred'};
 await assertQueueGateIssuance(f.root,intent);
 await assert.rejects(assertQueueGateIssuance(f.root,{...intent,taskId:id+'other'}),/unsupported/);
 const before=await readFile(path.join(f.runtime,'task_contract.json'));
 await executeGateCommand(f.root,{...f.c,input:intent.input});
 assert.deepEqual(await readFile(path.join(f.runtime,'task_contract.json')),before);
 assert.equal(JSON.parse(await readFile(path.join(f.base,'inbox',id+'.json'))).funds_enabled,false);
},'cp5'));
test('CP5 secret wording fails closed without checkpoint exemptions',()=>fixture(async f=>{
 const gate=JSON.parse(await readFile(f.file));gate.actor_binding.kind='source_target';gate.source_binding.target=f.c.actor_id;await writeJson(f.file,gate);
 gate.request='请审核 R8 验证码数值'; await writeJson(f.file,gate);
 const intent={queue:f.c.queue,taskId:id,gateId:f.c.gate_id,decision:f.c.decision,actorId:f.c.actor_id,actorOpenId:'fixture',accountId:f.c.account,originalSourceMessageId:f.c.source_message_id,generation:0,input:'Mock scope only; technical approvals deferred'};
 await assert.rejects(assertQueueGateIssuance(f.root,intent),/nonsecret/);
 await writeJson(f.file,{...gate,request:gate.request+'；请输入当前验证码'});
 await assert.rejects(assertQueueGateIssuance(f.root,intent),/nonsecret/);
 await writeJson(f.file,gate);
 await assert.rejects(assertQueueGateIssuance(f.root,{...intent,taskId:id+'other'}),/unsupported/);
 const before=await readFile(path.join(f.runtime,'task_contract.json'));
 await assert.rejects(executeGateCommand(f.root,{...f.c,input:intent.input}),/nonsecret/);
 assert.deepEqual(await readFile(path.join(f.runtime,'task_contract.json')),before);
 assert.equal(JSON.parse(await readFile(path.join(f.base,'waiting',id+'.json'))).funds_enabled,false);
},'cp5'));

for (const cp of ['cp9', 'future-review']) for (const generation of [0, 3]) for (const attempt of [1, 4]) {
 test(`${cp} generation ${generation} attempt ${attempt} consumes exact snapshot`,()=>fixture(async f=>{
  const gate=JSON.parse(await readFile(f.file));
  await writeJson(f.file,{...gate,generation,attempt});
  await writeJson(path.join(f.runtime,`checkpoints/${cp}.json`),{generation,attempt});
  await executeGateCommand(f.root,{...f.c,expected_generation:generation});
  assert.equal(JSON.parse(await readFile(path.join(f.base,'inbox',id+'.json'))).funds_enabled,false);
 },cp));
}
for (const cp of ['cp9','future-review']) for (const field of ['generation','attempt','version']) {
 test(`${cp} rejects observed snapshot ${field} race without receipt`,()=>fixture(async f=>{
  const before=await readFile(f.file);
  installQueueInputTestHook(async stage=>{if(stage==='before_snapshot_verify'){
   const file=path.join(f.runtime,`checkpoints/${cp}.json`);
   const value=JSON.parse(await readFile(file));
   await writeJson(file,{...value,[field]:(value[field]??0)+1});
  }});
  await assert.rejects(executeGateCommand(f.root,f.c),/canonical_snapshot_race/);
  assert.deepEqual(await readFile(f.file),before);
 },cp));
}
