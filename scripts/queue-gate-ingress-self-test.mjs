import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {writeJson} from '../lib/core.mjs';
import {createQueueGateIngress} from 'taskforce-loop-engineering/queue-gate-ingress';
test('exported ingress fails closed without privileged implementation',()=>{
 for(const options of [{root:'.'},{root:'/tmp',verifyAndResolve:true},{root:'/tmp',signatureVerified:true}])assert.throws(()=>createQueueGateIngress(options));
});
test('package ingress composes resolver and shared durable queue core, not raw request',async()=>{
 const root=await mkdtemp(path.join(tmpdir(),'queue-ingress-'));
 try {
 const file=path.join(root,'runtime/loops/fixture/human-input/gates/task.cp.json');
 const c={queue:'fixture',gate_id:'task:cp',decision:'submit_input',input:'mock only',actor_id:'user:fixture',account:'fixture',event_id:'fixture-event',event_type:'bound_reply',reply_to:'original',source_channel:'feishu',source_message_id:'original',expected_generation:0};
 await writeJson(file,{version:1,queue:'fixture',gate_id:'task:cp',task_id:'task',checkpoint_id:'cp',generation:0,status:'waiting_for_human',actor_binding:{actor_id:c.actor_id,account:c.account},source_binding:{channel:c.source_channel,account:c.account,message_id:c.source_message_id}});
 await writeJson(path.join(root,'runtime/loops/fixture/waiting/task.json'),{id:'task',funds_enabled:false});
 const before=await readFile(file);
 const refusal=createQueueGateIngress({root,verifyAndResolve:async()=>{throw Error('fixture_auth_refused');}});
 await assert.rejects(refusal({...c,signatureVerified:true}),/fixture_auth_refused/);assert.deepEqual(await readFile(file),before);
 // Fixture resolver is explicitly NOT evidence of provider authentication.
 const handle=createQueueGateIngress({root,verifyAndResolve:async()=>({...c})});
 const a=await handle({actor_id:'attacker'});const b=await handle({});assert.equal(a.receipt_id,b.receipt_id);
 assert.equal(JSON.parse(await readFile(path.join(root,'runtime/loops/fixture/inbox/task.json'))).funds_enabled,false);
 } finally {await rm(root,{recursive:true,force:true});}
});
