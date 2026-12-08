// Offline read-only snapshot diagnostic. Never invokes recovery or acquires locks.
import {readdir,readFile,lstat} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
export async function inspectQueueGates(root){
 const findings=[],events=new Map();const base=path.join(path.resolve(root),'runtime/loops');
 const add=(queue,file,code)=>findings.push({queue,file,code});
 async function entries(dir){try{const st=await lstat(dir);if(!st.isDirectory()||st.isSymbolicLink())throw Error('unsafe_directory');return await readdir(dir);}catch(e){if(e.code==='ENOENT')return [];throw e;}}
 for(const queue of await entries(base)){
 const q=path.join(base,queue);if(!(await lstat(q)).isDirectory())continue;
 const human=path.join(q,'human-input');try{await entries(human);}catch{add(queue,'human-input','unsafe_directory');continue;}
 const dir=path.join(human,'gates');let names;try{names=await entries(dir);}catch{add(queue,'gates','unsafe_directory');continue;}
 let hasHmac=false;
 for(const name of names.filter(n=>n.endsWith('.json'))){
 const file=path.join(dir,name);let g;
 try{const st=await lstat(file);if(!st.isFile()||st.isSymbolicLink()||st.nlink!==1)throw Error();g=JSON.parse(await readFile(file,'utf8'));if(!g||typeof g!=='object'||Array.isArray(g))throw Error();}catch{add(queue,name,'unreadable_or_corrupt_gate');continue;}
 if(g.version!==1||g.queue!==queue||g.gate_id!==g.task_id+':'+g.checkpoint_id||name!==g.task_id+'.'+g.checkpoint_id+'.json')add(queue,name,'canonical_identity_review');
 if(!Number.isSafeInteger(g.generation)||!g.actor_binding?.actor_id||!g.actor_binding?.account||!g.source_binding?.channel||!g.source_binding?.message_id)add(queue,name,'binding_or_generation_missing');
 if(g.input_transaction&&!g.input_transaction.carrier)add(queue,name,'legacy_unbound_intent');
 for(const r of Object.values(g.command_receipts??{})){
 if(!r||typeof r!=='object'){add(queue,name,'invalid_receipt');continue;}
 if(r.fingerprint_scheme!=='hmac-sha256-v1')add(queue,name,'legacy_receipt_scheme');else hasHmac=true;
 if(r.account&&r.event_id){const key=JSON.stringify([r.account,r.event_id]);const previous=events.get(key);if(previous&&previous.queue!==queue){add(queue,name,'cross_queue_event_collision');add(previous.queue,previous.file,'cross_queue_event_collision');}else events.set(key,{queue,file:name});}
 }
 }
 const key=path.join(q,'human-input/fingerprint.key');
 try{const s=await lstat(key);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1||s.size!==32||(s.mode&0o777)!==0o600||(process.getuid&&s.uid!==process.getuid()))add(queue,'fingerprint.key','unsafe_or_legacy_key');}catch(e){if(e.code==='ENOENT'){if(hasHmac)add(queue,'fingerprint.key','historical_key_missing');}else add(queue,'fingerprint.key','key_stat_failed');}
 }
 return {read_only:true,snapshot_only:true,ready:false,findings,limitations:['Quiesce writers and inspect a restricted backup; concurrent snapshots are not authoritative.','No transport authentication, identity policy, receipt authenticity, carrier recovery or deployment authorization proven.','No key or secret contents read; no repairs, migration, deletion or recovery performed.']};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){try{console.log(JSON.stringify(await inspectQueueGates(process.argv[2]??'.'),null,2));}catch{console.error('preflight_failed_closed');process.exitCode=2;}}
