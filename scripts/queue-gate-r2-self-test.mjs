import {createHash} from 'node:crypto';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {writeJson,queueStatus,resolveHumanInput} from '../lib/core.mjs';
import {executeGateCommand} from '../lib/human-gate-command.mjs';
async function fixture(){
 const root=await mkdtemp(path.join(tmpdir(),'gate-r2-')),base=path.join(root,'runtime/loops/test');
 const gate={version:1,queue:'test',task_id:'task',checkpoint_id:'cp',gate_id:'task:cp',generation:0,status:'waiting_for_human',actor_binding:{actor_id:'owner',account:'main'},source_binding:{channel:'feishu',account:'main',message_id:'msg'}};
 const file=path.join(base,'human-input/gates/task.cp.json');
 await writeJson(file,gate); await writeJson(path.join(base,'waiting/task.json'),{id:'task'});
 const command={queue:'test',gate_id:'task:cp',input:'123456',decision:'submit_input',actor_id:'owner',account:'main',event_id:'e',event_type:'card_button',source_channel:'feishu',source_message_id:'msg',expected_generation:0};
 return {root,base,file,gate,command};
}
async function using(fn){const f=await fixture();try{await fn(f);}finally{await rm(f.root,{recursive:true,force:true});}}
test('H1 rejects override and unknown transport fields; trusted schema secret has no plaintext digest',()=>using(async f=>{
 for(const extra of [{nonSecretInput:true},{secretInput:false},{junk:1}]) await assert.rejects(executeGateCommand(f.root,{...f.command,...extra}),/unknown_queue_command_field/);
 await writeJson(f.file,{...f.gate,input_schema:{sensitive:true}});
 const r=await executeGateCommand(f.root,f.command),g=JSON.parse(await readFile(f.file)),e=JSON.parse(await readFile(path.join(f.root,r.event)));
 assert.equal(g.response,undefined);assert.equal(e.response,undefined);assert.equal(g.response_sha256,null);assert.equal(e.response_sha256,null);
 assert.equal(r.actor_id,'owner');assert.equal(r.event_id,'e');assert.equal(r.fingerprint_scheme,'hmac-sha256-v1');
}));
test('H2 concurrent cross-gate account/event replay is queue scoped and single winner',()=>using(async f=>{
 await writeJson(path.join(f.base,'human-input/gates/other.cp.json'),{...f.gate,task_id:'other',gate_id:'other:cp'});
 await writeJson(path.join(f.base,'waiting/other.json'),{id:'other'});
 const r=await Promise.allSettled([executeGateCommand(f.root,f.command),executeGateCommand(f.root,{...f.command,gate_id:'other:cp'})]);
 assert.equal(r.filter(x=>x.status==='fulfilled').length,1);assert.match(r.find(x=>x.status==='rejected').reason.message,/event_already_bound/);
}));
test('L1 reordering and explicit default replay stable; M3 aliases rejected',()=>using(async f=>{
 const r=await executeGateCommand(f.root,f.command);
 assert.equal((await executeGateCommand(f.root,{...Object.fromEntries(Object.entries(f.command).reverse()),reply_to:null})).receipt_id,r.receipt_id);
 await assert.rejects(resolveHumanInput(f.root,{queue:'test',gateId:'task:cp',input:'x',actorId:'intruder',expectedGeneration:99}),/unsupported_command_alias/);
}));
for(const mode of ['escape','event_identity','existing_event','symlink','gate_identity']) test('M2 recovery refuses '+mode,()=>using(async f=>{
 const r=await executeGateCommand(f.root,f.command),g=JSON.parse(await readFile(f.file)),event=JSON.parse(await readFile(path.join(f.root,r.event)));
 g.input_transaction={event_file:r.event,event};
 if(mode==='escape')g.input_transaction.event_file='../outside.json';
 if(mode==='event_identity')event.task_id='other';
 if(mode==='existing_event')await writeJson(path.join(f.root,r.event),{...event,response:'tampered'});
 if(mode==='symlink'){await rm(path.join(f.root,r.event));await symlink(path.join(f.root,'outside.json'),path.join(f.root,r.event));}
 if(mode==='gate_identity')g.task_id='other';
 await writeJson(f.file,g);await assert.rejects(queueStatus(f.root,'test'),/queue_gate_recovery_blocked/);
 assert.ok(JSON.parse(await readFile(f.file)).input_transaction);
}));
test('M1 damaged canonical record gives named diagnostic and remains fail closed',()=>using(async f=>{
 await writeFile(path.join(f.base,'human-input/gates/broken.json'),'{');
 await assert.rejects(queueStatus(f.root,'test'),/queue_gate_recovery_blocked:test:broken.json/);
 await assert.rejects(executeGateCommand(f.root,f.command),/queue_gate_recovery_blocked/);
 assert.equal(JSON.parse(await readFile(f.file)).status,'waiting_for_human');
}));
test('real SIGKILL after durable intent under canonical lock recovers event and task',()=>using(async f=>{
 const r=await executeGateCommand(f.root,f.command),g=JSON.parse(await readFile(f.file)),event=JSON.parse(await readFile(path.join(f.root,r.event)));
 g.input_transaction={version:1,carrier:{version:1,subdir:'inbox',digest:createHash('sha256').update(JSON.stringify(JSON.parse(await readFile(path.join(f.base,'inbox/task.json'))))).digest('hex')},event_file:r.event,event};await rm(path.join(f.root,r.event));
 const mutex=new URL('../lib/file-mutex.mjs',import.meta.url).href,core=new URL('../lib/core.mjs',import.meta.url).href;
 const code='import {withFileMutex} from '+JSON.stringify(mutex)+';import {writeJson} from '+JSON.stringify(core)+';await withFileMutex('+JSON.stringify(path.join(f.base,'human-input/gates.lock'))+',{},async()=>{await writeJson('+JSON.stringify(f.file)+','+JSON.stringify(g)+');process.send("committed");await new Promise(()=>{});});';
 const child=spawn(process.execPath,['--input-type=module','-e',code],{stdio:['ignore','ignore','inherit','ipc']});
 try {await Promise.race([once(child,'message'),once(child,'exit').then(()=>{throw new Error('child exited before durable commit');}),new Promise((_,reject)=>setTimeout(()=>reject(new Error('child commit timeout')),5000).unref())]);child.kill('SIGKILL');const [,signal]=await once(child,'exit');assert.equal(signal,'SIGKILL');await queueStatus(f.root,'test');assert.deepEqual(JSON.parse(await readFile(path.join(f.root,r.event))),event);assert.equal(JSON.parse(await readFile(f.file)).input_transaction,undefined);}finally{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');}
}));
