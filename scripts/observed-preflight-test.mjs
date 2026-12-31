import {mkdtemp,writeFile,readFile,mkdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {observeWork} from '../lib/continuation-progress.mjs';
import {checkCheckpointClocks} from '../lib/checkpoint-clocks.mjs';
const root=await mkdtemp(path.join(tmpdir(),'preflight-'));
try{
const dir=root+'/checkpoints';await mkdir(dir);
const cp=process.argv[2]?JSON.parse(await readFile(process.argv[2])):{task_id:'sample',loop_run_id:'run',checkpoint_id:'cp1',sequence:1,created_at:new Date().toISOString(),status:'ready_for_acceptance',verification:['tested'],files_changed:['artifacts/report.md']};
const progress={paths:['src']};
await mkdir(root+'/src');await writeFile(root+'/src/file','a');
const before={...await observeWork(root,progress),preflightProgress:progress};
for(const name of cp.files_changed){
 assert(!path.isAbsolute(name)&&!name.includes('..'));
 await mkdir(path.dirname(root+'/'+name),{recursive:true});await writeFile(root+'/'+name,'evidence');
}
async function run(files,verification=cp.verification){
 await writeFile(dir+'/cp1.json',JSON.stringify({...cp,files_changed:files,verification}));
 return checkCheckpointClocks(dir,cp.loop_run_id,{root,before});
}
const bad=await run(cp.files_changed);
assert.equal(bad.errors.flatMap(x=>x.errors).filter(x=>x.includes('no observed change')).length,cp.files_changed.length, JSON.stringify(bad));
assert((await run([])).ok);
assert(!(await run(['src/file'])).ok);
await writeFile(root+'/src/file','b');assert((await run(['src/file'])).ok);
assert(!(await run([],['FAIL'])).ok);
console.log('PASS: rejected artifacts',cp.files_changed.length,'; unchanged, changed, evidence only, invalid verification');
}finally{await rm(root,{recursive:true,force:true})}
