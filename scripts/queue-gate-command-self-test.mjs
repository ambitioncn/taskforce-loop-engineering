import {createHash} from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { writeJson, queueStatus, resolveHumanInput } from '../lib/core.mjs';
import { executeGateCommand } from '../lib/human-gate-command.mjs';
import { buildOperatorProjection } from '../lib/operator-dashboard.mjs';
async function fixture() {
 const root = await mkdtemp(path.join(tmpdir(), 'queue-command-'));
 const base = path.join(root,'runtime/loops/test');
 const file = path.join(base,'human-input/gates/task.cp.json');
 const task = { id:'task', status:'waiting_for_human', source:{channel:'feishu',target:'user:owner',account:'main',messageId:'msg'} };
 await writeJson(path.join(base,'waiting/task.json'),task);
 await writeJson(file,{version:1,gate_id:'task:cp',task_id:'task',checkpoint_id:'cp',queue:'test',generation:0,status:'waiting_for_human',gate_kind:'human_input',actor_binding:{actor_id:'user:owner',account:'main'},source_binding:{channel:'feishu',target:'user:owner',account:'main',message_id:'msg'}});
 const command = {queue:'test',gate_id:'task:cp',decision:'submit_input',input:'done',actor_id:'user:owner',account:'main',event_id:'e1',event_type:'card_button',source_channel:'feishu',source_message_id:'msg',expected_generation:0};
 return {root,base,file,command};
}
test('queue canonical command rejects wrong bindings and ordinary chat without mutation',async()=>{
 const f=await fixture();
 try {
 const before=await readFile(f.file,'utf8');
 await assert.rejects(resolveHumanInput(f.root,{...f.command,gateId:'task:cp',actor_id:'intruder'}),/actor_unauthorized/);
 for(const bad of [{actor_id:'owner'},{account:'other'},{expected_generation:1},{expected_generation:'0'},{source_message_id:'forward'},{event_type:'chat'},{decision:'approve'},{event_id:''}]) await assert.rejects(executeGateCommand(f.root,{...f.command,...bad}));
 assert.equal(await readFile(f.file,'utf8'),before);
 } finally { await rm(f.root,{recursive:true,force:true}); }
});
test('same event race/replay, mutated replay, second event, dashboard queue state',async()=>{
 const f=await fixture();
 try {
 const receipts=await Promise.all([executeGateCommand(f.root,f.command),executeGateCommand(f.root,f.command)]);
 assert.equal(receipts[0].receipt_id,receipts[1].receipt_id);
 assert.equal((await executeGateCommand(f.root,f.command)).replayed,true);
 await assert.rejects(executeGateCommand(f.root,{...f.command,input:'different'}),/idempotency_key_reused/);
 await assert.rejects(executeGateCommand(f.root,{...f.command,event_id:'e2'}),/already_processed/);
 assert.equal((await readdir(path.join(f.base,'human-input/events'))).length,1);
 assert.equal((await queueStatus(f.root,'test')).queued,1);
 const dashboard=await buildOperatorProjection(f.root);
 assert.equal(dashboard.queues.find(q=>q.id==='test').tasks.find(t=>t.id==='task').location,'inbox');
 assert.equal(JSON.parse(await readFile(f.file)).generation,0);
 assert.equal((await resolveHumanInput(f.root,{queue:'test',gateId:'task:cp',input:'late'})).outcome,'already_resolved');
 } finally { await rm(f.root,{recursive:true,force:true}); }
});
test('competing distinct events only one wins',async()=>{
 const f=await fixture(); try {
 const r=await Promise.allSettled([executeGateCommand(f.root,f.command),executeGateCommand(f.root,{...f.command,event_id:'e2'})]);
 assert.equal(r.filter(x=>x.status==='fulfilled').length,1);
 } finally {await rm(f.root,{recursive:true,force:true});}
});
test('durable gate intent recovers missing event and duplicate task move on next shared lock',async()=>{
 const f=await fixture(); try {
 const original=JSON.parse(await readFile(path.join(f.base,'waiting/task.json')));
 const receipt=await executeGateCommand(f.root,f.command);
 const gate=JSON.parse(await readFile(f.file));
 const event=JSON.parse(await readFile(path.join(f.root,receipt.event)));
 // Reconstruct exact on-disk interruption boundaries: committed intent before
 // event publish, and inbox publish before old waiting unlink.
 for(const phase of ['before_event','duplicate_task']) {
 const digest=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
 const projected=JSON.parse(await readFile(path.join(f.base,'inbox/task.json')));
 gate.input_transaction={version:1,carrier:{version:1,subdir:'waiting',digest:digest(original),projected_digest:digest(projected)},event_file:receipt.event,event};
 await writeJson(f.file,gate);
 await rm(path.join(f.root,receipt.event),{force:true});
 await writeJson(path.join(f.base,'waiting/task.json'),original);
 if(phase==='before_event') await rm(path.join(f.base,'inbox/task.json'));
 await queueStatus(f.root,'test');
 assert.equal((await readdir(path.join(f.base,'waiting'))).length,0);
 assert.equal((await readdir(path.join(f.base,'inbox'))).length,1);
 assert.equal((await executeGateCommand(f.root,f.command)).receipt_id,receipt.receipt_id);
 assert.equal(JSON.parse(await readFile(f.file)).input_transaction,undefined);
 }
 } finally {await rm(f.root,{recursive:true,force:true});}
});
