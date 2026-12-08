import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,mkdir,symlink,readdir,chmod,rename,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {writeJson,queueStatus,resolveHumanInput,installQueueInputTestHook,queueInputLifecycleTestOnly} from '../lib/core.mjs';
import {executeGateCommand} from '../lib/human-gate-command.mjs';
const core=new URL('../lib/core.mjs',import.meta.url).href,bridge=new URL('../lib/human-gate-command.mjs',import.meta.url).href;
async function fixture(fn){const root=await mkdtemp(path.join(tmpdir(),'gate-r3-'));const base=path.join(root,'runtime/loops/test'),file=path.join(base,'human-input/gates/task.cp.json');const gate={version:1,queue:'test',task_id:'task',checkpoint_id:'cp',gate_id:'task:cp',generation:0,status:'waiting_for_human',input_schema:{sensitive:true},actor_binding:{actor_id:'owner',account:'main'},source_binding:{channel:'feishu',account:'main',message_id:'msg'}};const command={queue:'test',gate_id:'task:cp',input:'fixture-secret-only',decision:'submit_input',actor_id:'owner',account:'main',event_id:'e',event_type:'card_button',source_channel:'feishu',source_message_id:'msg',expected_generation:0};await writeJson(file,gate);await writeJson(path.join(base,'waiting/task.json'),{id:'task'});try{await fn({root,base,file,gate,command});}finally{await rm(root,{recursive:true,force:true});}}
async function killAt(f,stage,action){const code='import {installQueueInputTestHook,queueInputLifecycleTestOnly} from '+JSON.stringify(core)+';import {executeGateCommand} from '+JSON.stringify(bridge)+';installQueueInputTestHook(async s=>{if(s==='+JSON.stringify(stage)+'){process.send(s);setInterval(()=>{},1000);await new Promise(()=>{});}});'+(action?'await queueInputLifecycleTestOnly('+JSON.stringify(action)+','+JSON.stringify(f.root)+',"test","task");':'await executeGateCommand('+JSON.stringify(f.root)+','+JSON.stringify(f.command)+');');const child=spawn(process.execPath,['--input-type=module','-e',code],{stdio:['ignore','ignore','inherit','ipc']});try{await Promise.race([once(child,'message'),once(child,'exit').then(()=>{throw Error('early exit '+stage)}),new Promise((_,r)=>setTimeout(()=>r(Error('timeout '+stage)),6000).unref())]);child.kill('SIGKILL');const [,signal]=await once(child,'exit');assert.equal(signal,'SIGKILL');}finally{if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');}}

for(const stage of ['consumption_committed','context_published','destruction_pending','secret_unlinked','destruction_committed'])test('R4 actual lifecycle SIGKILL '+stage,()=>fixture(async f=>{
 await executeGateCommand(f.root,f.command);installQueueInputTestHook(()=>{});
 const destroy=stage.startsWith('destruction')||stage==='secret_unlinked';
 if(destroy)await queueInputLifecycleTestOnly('consume',f.root,'test','task');
 await killAt(f,stage,destroy?'destroy':'consume');
 let g=JSON.parse(await readFile(f.file));const consumedAt=g.consumed_at;
 const context=await queueInputLifecycleTestOnly('consume',f.root,'test','task');
 let ctx=JSON.parse(await readFile(context));assert.equal(ctx.gates.length,1);assert.equal(ctx.gates[0].response,null);
 assert.equal(ctx.gates[0].response_ref,destroy?null:path.join(f.root,g.response_ref));
 assert.equal(JSON.parse(await readFile(f.file)).consumed_at,consumedAt);
 await queueInputLifecycleTestOnly('destroy',f.root,'test','task');await queueInputLifecycleTestOnly('destroy',f.root,'test','task');
 ctx=JSON.parse(await readFile(context));assert.equal(ctx.gates[0].response_ref,null);
 await assert.rejects(readFile(path.join(f.root,g.response_ref)),{code:'ENOENT'});
 assert.equal((await readdir(path.join(f.base,'human-input/secrets'))).length,0);
 assert.equal((await executeGateCommand(f.root,f.command)).replayed,true);
 assert.equal((await readdir(path.join(f.base,'human-input/events'))).length,1);
 installQueueInputTestHook(undefined);
}));
for(const dir of ['failed','inbox','active'])for(const stage of ['intent_committed','event_published','before_intent_clear'])test('R4 carrier '+dir+' SIGKILL '+stage,()=>fixture(async f=>{
 await mkdir(path.join(f.base,dir),{recursive:true});await rename(path.join(f.base,'waiting/task.json'),path.join(f.base,dir,'task.json'));
 const original=await readFile(path.join(f.base,dir,'task.json'));
 await killAt(f,stage);await queueStatus(f.root,'test');const r=await executeGateCommand(f.root,f.command);
 const g=JSON.parse(await readFile(f.file));const event=JSON.parse(await readFile(path.join(f.root,r.event)));
 assert.equal(event.response_ref,g.response_ref);assert.equal(event.response,undefined);
 if(dir==='active')assert.deepEqual(await readFile(path.join(f.base,dir,'task.json')),original);
 else {const task=JSON.parse(await readFile(path.join(f.base,'inbox/task.json')));assert.equal(task.humanInput.event,r.event);if(dir==='failed')assert.equal(task.requeuedFrom,'failed');}
 assert.equal((await stat(path.join(f.root,g.response_ref))).mode&0o777,0o600);
 assert.equal((await stat(path.join(f.base,'human-input/fingerprint.key'))).mode&0o777,0o600);
}));
test('R4 adapter refuses queue namespace rather than dropping it',()=>fixture(async f=>{
 const {handleChannelGateEvent}=await import('../lib/human-gate-channel-adapter.mjs');const before=await readFile(f.file);
 for(const event of [{queue:'test',kind:'ordinary_message'},{kind:'card_button',action:{queue:'test',gate_id:'task:cp'}}])await assert.rejects(handleChannelGateEvent(f.root,event),/queue_transport_binding_unavailable/);
 assert.deepEqual(await readFile(f.file),before);
}));

test('R4 read-only preflight names migration corruption cross-queue boundaries',()=>fixture(async f=>{
 const {inspectQueueGates}=await import('./queue-gate-preflight.mjs');
 await executeGateCommand(f.root,f.command);const before=await readFile(f.file);
 const other=path.join(f.root,'runtime/loops/other/human-input/gates/task.cp.json');
 await writeJson(other,{...JSON.parse(before),queue:'other',input_transaction:{version:1}});
 const corrupt=path.join(f.base,'human-input/gates/corrupt.json');await writeFile(corrupt,'{broken');
 await writeFile(path.join(f.base,'human-input/fingerprint.key'),Buffer.alloc(72));
 const report=await inspectQueueGates(f.root);const codes=report.findings.map(x=>x.code);
 for(const code of ['cross_queue_event_collision','legacy_unbound_intent','unreadable_or_corrupt_gate','unsafe_or_legacy_key','historical_key_missing'])assert.ok(codes.includes(code),code);
 assert.equal(report.ready,false);assert.deepEqual(await readFile(f.file),before);assert.equal(await readFile(corrupt,'utf8'),'{broken');assert.equal(JSON.stringify(report).includes(f.command.input),false);
}));
