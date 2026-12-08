import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {writeJson} from '../lib/core.mjs';
import {executeGateCommand} from '../lib/human-gate-command.mjs';
import {handleChannelGateEvent} from '../lib/human-gate-channel-adapter.mjs';
import {createQueueGateChannelAdapter,queueGateTransportReadiness} from '../lib/queue-gate-channel-adapter.mjs';
async function fixture(fn){const root=await mkdtemp(path.join(tmpdir(),'gate-r5-'));const file=path.join(root,'runtime/loops/test/human-input/gates/task.cp.json');const command={queue:'test',gate_id:'task:cp',decision:'submit_input',input:'fixture',actor_id:'user:owner',account:'main',event_id:'event',event_type:'card_button',source_channel:'feishu',source_message_id:'msg',expected_generation:0};await writeJson(file,{version:1,queue:'test',gate_id:'task:cp',task_id:'task',checkpoint_id:'cp',generation:0,status:'waiting_for_human',actor_binding:{actor_id:'user:owner',account:'main'},source_binding:{channel:'feishu',account:'main',message_id:'msg'}});await writeJson(path.join(root,'runtime/loops/test/waiting/task.json'),{id:'task'});try{await fn({root,file,command});}finally{await rm(root,{recursive:true,force:true});}}
test('R5 absent verifier and boolean assertions cannot enable adapter',()=>{for(const options of [undefined,{signatureVerified:true},{verifyAndResolve:true}])assert.throws(()=>createQueueGateChannelAdapter(options),/unavailable/);assert.equal(queueGateTransportReadiness().ready,false);});
test('R5 canonical and legacy adapter never downgrade explicit invalid queue',()=>fixture(async f=>{const before=await readFile(f.file);for(const queue of ['',null,false,0,undefined]){await assert.rejects(executeGateCommand(f.root,{...f.command,queue}),/invalid_queue_namespace/);await assert.rejects(handleChannelGateEvent(f.root,{kind:'card_button',action:{queue}}),/unavailable/);}assert.deepEqual(await readFile(f.file),before);}));
test('R5 verifier refusal never falls back to raw payload',()=>fixture(async f=>{const before=await readFile(f.file);const handler=createQueueGateChannelAdapter({verifyAndResolve:async()=>{throw Error('fixture_invalid_signature');}});await assert.rejects(handler(f.root,{...f.command,signatureVerified:true}),/fixture_invalid_signature/);assert.deepEqual(await readFile(f.file),before);}));
test('R5 isolated resolver fixture passes exact fields to canonical ledger only',()=>fixture(async f=>{const handler=createQueueGateChannelAdapter({verifyAndResolve:async()=>({...f.command})});const receipt=await handler(f.root,{actor_id:'attacker'});assert.equal(receipt.account,'main');assert.equal(receipt.expected_generation,0);assert.equal(receipt.source_message_id,'msg');assert.equal((await handler(f.root,{})).receipt_id,receipt.receipt_id);assert.equal(Object.keys(JSON.parse(await readFile(f.file)).command_receipts).length,1);await assert.rejects(access(path.join(f.root,'runtime/loops/human-gates')),{code:'ENOENT'});}));
test('R5 resolved invalid or mismatched bindings remain fail closed',()=>fixture(async f=>{const before=await readFile(f.file);for(const patch of [{account:undefined},{actor_id:'owner'},{account:'other'},{source_channel:'dashboard'},{source_message_id:'forward'},{expected_generation:'0'},{expected_generation:1},{event_type:'ordinary_message'},{decision:'approve'},{signatureVerified:true},{event_type:'bound_reply',reply_to:'wrong'}]){const handler=createQueueGateChannelAdapter({verifyAndResolve:async()=>({...f.command,...patch})});await assert.rejects(handler(f.root,{}));}assert.deepEqual(await readFile(f.file),before);}));
test('R5 exact resolved bound reply supported without inferred reply binding',()=>fixture(async f=>{const handler=createQueueGateChannelAdapter({verifyAndResolve:async()=>({...f.command,event_type:'bound_reply',reply_to:'msg'})});assert.equal((await handler(f.root,{})).outcome,'input_recorded');}));
test('R5 independent null primitive prototype and async failures never mutate gate',()=>fixture(async f=>{
 const before=await readFile(f.file);
 for(const value of [null,undefined,false,0,'command',[],Object.create(f.command),{...f.command,queue:undefined}])await assert.rejects(createQueueGateChannelAdapter({verifyAndResolve:async()=>value})(f.root,f.command));
 for(const verifyAndResolve of [()=>{throw Error('sync_refusal');},async()=>{await Promise.resolve();throw Error('async_refusal');}])await assert.rejects(createQueueGateChannelAdapter({verifyAndResolve})(f.root,f.command),/refusal/);
 assert.deepEqual(await readFile(f.file),before);
}));
test('R5 independent whitelist does not forward prototype symbol or raw request data',()=>fixture(async f=>{
 const value=Object.assign(Object.create({signatureVerified:true,raw:'prototype-marker'}),f.command);value[Symbol('raw')]='symbol-marker';
 const receipt=await createQueueGateChannelAdapter({verifyAndResolve:async()=>value})(f.root,{payload:'raw-request-marker',actor_id:'attacker'});
 const serialized=JSON.stringify(receipt)+(await readFile(f.file,'utf8'));
 for(const marker of ['prototype-marker','symbol-marker','raw-request-marker'])assert.equal(serialized.includes(marker),false);
}));
test('R5 independent replay refuses changed payload actor source reply and gate',()=>fixture(async f=>{
 const call=c=>createQueueGateChannelAdapter({verifyAndResolve:async()=>c})(f.root,{});
 const first=await call(f.command);const before=await readFile(f.file);
 for(const patch of [{input:'changed'},{actor_id:'attacker'},{source_message_id:'other-card'},{event_type:'bound_reply',reply_to:'other'},{gate_id:'other:cp'}])await assert.rejects(call({...f.command,...patch}));
 assert.equal((await call(f.command)).receipt_id,first.receipt_id);assert.deepEqual(await readFile(f.file),before);
}));
