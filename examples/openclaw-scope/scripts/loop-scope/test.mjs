import fs from 'node:fs';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {identify,key,lock,conflict,queues,registry,shared} from './router.mjs';
const root=fs.mkdtempSync(path.join(tmpdir(),'scope-fixture-'));
console.log(root);
for(const p of ['configs/loops/queues/agent-tasks.json','configs/loops/workspace-health.json','scripts/loop-scope'])fs.cpSync(p,path.join(root,p),{recursive:true});
process.chdir(root);
const write=fs.writeFileSync;
for(const p of ['scripts/loops','projects/a','projects/b'])fs.mkdirSync(p,{recursive:true});
for(const p of ['a','b'])write('projects/'+p+'/README.md','start');
fs.symlinkSync('a','projects/alias');fs.symlinkSync('../b','projects/a/escape');
for(const p of ['projects/a projects/b','projects/a /tmp/x','projects/a scripts/x','projects/alias','projects/a/escape/x','projects/a/../b','projects/missing','generic'])assert.equal(identify(p),null,p);
assert.equal(identify('修改projects/a。'),'projects/a');
assert.equal(identify(root+'/projects/a'),'projects/a');
const writer=lock('writer');assert.equal(lock('writer'),null);fs.closeSync(writer);
console.log('trust and flock OK');
const cli='scripts/loops/openclaw-loop.mjs';
write(cli,"import '../loop-scope/entry.mjs';");
write('scripts/loops/openclaw-loop-notify.mjs',"process.stdin.resume(); console.log('ok')");
write('scripts/loops/openclaw-loop-dispatch.mjs',`
import fs from 'node:fs';
import {spawnSync} from 'node:child_process';
const env=process.env,read=f=>JSON.parse(fs.readFileSync(f)),s=read(env.LOOP_DEV_PLAN_FILE).checkpoint_schema;
const msg=read(env.LOOP_TASK_FILE).body;
const file=msg.includes('projects/a')?'projects/a/README.md':msg.includes('projects/b')?'projects/b/README.md':'shared.txt';
if(!msg.includes('unchanged'))fs.appendFileSync(file,'ok');
if(msg.includes('projects/a')){
 const fd=fs.openSync('projects/a/large','r+');
 fs.writeSync(fd,Buffer.from('Z'),0,1,140*1024**2-1);fs.closeSync(fd);
}
if(msg.includes('outside'))fs.appendFileSync('shared.txt','oops');
const cp={...s,created_at:new Date().toISOString(),sequence:1,loop_run_id:env.LOOP_RUN_ID,status:'ready_for_acceptance',summary:'Updated fixture documentation.',files_changed:msg.includes('projects/a')?[file,'projects/a/large']:[file],verification:msg.includes('invalid')?['Fixture verified',"doctor-after.json vs doctor.json: both ok, zero failures, same four warnings. compat.log: gate tests 2 passed; pre-existing dispatcher test fails missing buildSessionHandoff export, neither test nor dispatcher modified."]:['Checked the fixture documentation.'],blockers:[],risks:[],next_action:'complete'};
const dest=env.LOOP_CHECKPOINTS_DIR+'/'+s.checkpoint_id+'.json';
if(msg.includes('productcase')||msg.includes('missingproduct')){
 const name='projects/b/evidence/process.py';
 fs.mkdirSync('projects/b/evidence',{recursive:true});fs.appendFileSync(name,'a');
 if(msg.includes('productcase'))cp.artifact_evidence=[{path:name,sha256:(await import('node:crypto')).createHash('sha256').update(fs.readFileSync(name)).digest('hex')}];
}
if(msg.includes('omission'))cp.files_changed=[];
if(msg.includes('falseclaim'))cp.files_changed.push('projects/b/evidence/process.py');
const check=()=>spawnSync(process.execPath,['scripts/loop-scope/evidence-preflight.mjs',dest,env.LOOP_RUN_ID],{encoding:'utf8'});
fs.writeFileSync(dest,JSON.stringify(cp));
const probe=check();
if(msg.includes('invalid')){
  for(const [v,expected] of [[undefined,1],[[],1],['not array',1],[[' '],1],[[{cmd:'bad'}],1],[['exit 2'],1],[['not ok 1'],1],[[{command:'test',outcome:'passed'}],0],[['tests: 4 passed, 0 failed'],0]]){
   fs.writeFileSync(dest,JSON.stringify({...cp,verification:v}));
   if(check().status!==expected)throw Error('verification matrix '+JSON.stringify(v));
  }
  fs.writeFileSync(dest,JSON.stringify(cp));
  if(spawnSync(process.execPath,['scripts/loop-scope/evidence-preflight.mjs',dest,'wrong']).status!==2)throw Error('run mismatch');
}
fs.writeFileSync(dest+'.probe',JSON.stringify({status:probe.status,out:probe.stdout,err:probe.stderr}));
`);
let seq=0;
function run(...args){
 const r=spawnSync(process.execPath,[cli,...args],{encoding:'utf8',timeout:60000});
 write('runtime-log-'+(++seq),r.stdout+r.stderr);console.log(seq,args[0],r.status,r.stderr.slice(-280));return r;
}
const route=(task,id)=>run('route','--message','Use Loop Engineering: Queue this only; do not run it yet. Update '+task,'--source-channel','test','--source-account','test','--source-target','private','--source-message-id',id,'--json');
assert.notEqual(run('route','--message','Use Loop Engineering: projects/a').status,0);
assert.notEqual(run('run-background','../../bad').status,0);
const old=fs.readdirSync(registry);
assert.equal(run('route','--message','Loop status?','--source-channel','test','--source-account','test','--source-target','private','--source-message-id','status','--json').status,0);
assert.deepEqual(fs.readdirSync(registry),old);
assert.equal(route('generic documentation','4').status,0);
assert.equal(run('run-once','--json').status,0);
assert.equal(fs.readdirSync('runtime/loops/agent-tasks/done').length,1);
console.log('shared success, status registry unchanged, invalid queue rejected OK');
for(const [task,id] of [['projects/a','1'],['projects/a','1'],['projects/b outside','2'],['generic invalid','3']])assert.equal(route(task,id).status,0);
const a=key('projects/a'),b=key('projects/b'),dir=q=>'runtime/loops/'+q;
assert.equal(queues().length,3);
for(const q of [a,b,shared])assert.equal(fs.readdirSync(dir(q)+'/inbox').length,1);
const ids=new Map([a,b,shared].map(q=>[q,fs.readdirSync(dir(q)+'/inbox')[0].slice(0,-5)]));
const hold=lock('writer');assert.equal(run('run-once','--json').status,2);fs.closeSync(hold);
assert.equal(fs.readdirSync(dir(shared)+'/inbox').length,1);
write(dir(shared)+'/queue.lock','{}');assert(conflict(a));fs.unlinkSync(dir(shared)+'/queue.lock');
write(dir(shared)+'/paused.json','{}');assert(conflict(b));fs.unlinkSync(dir(shared)+'/paused.json');
console.log('queue separation, dedup, shared fallback, foreign lock and pause OK');
const big=fs.openSync('projects/a/large','w');fs.ftruncateSync(big,140*1024**2);fs.closeSync(big);
run('scheduler-tick','--json');
for(const [q,expect] of [[a,'accepted'],[b,'out-of-scope changes'],[shared,'verification: expected']]){
 const d=dir(q)+'/tasks/'+ids.get(q),files=fs.readdirSync(d,{recursive:true}).filter(x=>x.endsWith('.json')).map(x=>d+'/'+x);
 console.log(q,files.filter(x=>x.includes('.scope-')));
 const reviews=files.filter(x=>x.includes('review')).map(x=>fs.readFileSync(x,'utf8')).join('');
 const read=part=>JSON.parse(fs.readFileSync(files.find(f=>f.endsWith(part))));
 assert.equal(read('/reviews/cp1.json').status,q===a?'accepted':'revise');
 assert(reviews.includes(expect),expect);
 const diff=read('.scope-1.diff.json'),checks=read('.scope-1.preflight.json').checks;
 assert(read('/dev_plan.json').supplemental_instructions.some(x=>x.includes('evidence-preflight.mjs')));
 const cp=read('/checkpoints/cp1.json');
 const result=JSON.parse(fs.readFileSync(d+'/checkpoints/cp1.json.probe'));
 assert.equal(result.status,q===a?0:1,result.err);
 assert.deepEqual(JSON.parse(result.out).errors,checks[0].errors);
 if(q===shared){
  assert.match(checks[0].errors[0],/indexes .*: 1$/);
  assert(reviews.includes('verification_evidence'));
 }
 assert.equal(checks.length,1);assert.equal(checks[0].valid,q===a);
 assert.equal(diff.violations.length,q===b?1:0);
 assert(fs.readdirSync(dir(q)+'/notifications').some(x=>x.includes(q===a?'.completed.':'.needs_revision.')));
 if(q===a){assert.equal(read('/dev_plan.json').project_scope.dir,'projects/a');assert(diff.changed.includes(path.resolve('projects/a/large')));assert.equal(fs.readdirSync(dir(q)+'/done').length,1)}
 console.log(q,expect,'OK');
}

assert.equal(route('projects/a unchanged','5').status,0);
const unchanged=fs.readdirSync(dir(a)+'/inbox')[0].slice(0,-5);
run('run-background',a,'--json');
const review=JSON.parse(fs.readFileSync(dir(a)+'/tasks/'+unchanged+'/reviews/cp1.json'));
assert.equal(review.status,'revise');assert(JSON.stringify(review).includes('no observed change'));
console.log('unchanged claims rejected OK');

for(const [label,q,why] of [['generic missingproduct',shared,'artifact_evidence: omitted'],['projects/b missingproduct',b,'artifact_evidence: omitted'],['generic productcase',shared,null],['projects/b productcase',b,null],['generic omission',shared,'omitted'],['projects/b omission',b,'omitted'],['generic falseclaim',shared,'artifact, use'],['projects/b falseclaim',b,'artifact, use']]){
 const id='matrix'+seq;
 assert.equal(route(label,id).status,0);
 const name=fs.readdirSync(dir(q)+'/inbox').find(x=>x.includes(label.split(' ').at(-1)))??fs.readdirSync(dir(q)+'/inbox').sort().at(-1);
 run('run-background',q,'--json');
 const d=dir(q)+'/tasks/'+name.slice(0,-5);
 const review=JSON.parse(fs.readFileSync(d+'/reviews/cp1.json'));
 const probe=JSON.parse(fs.readFileSync(d+'/checkpoints/cp1.json.probe'));
 assert.equal(probe.status,why?1:0,JSON.stringify(probe));
 if(!why){assert.equal(review.status,'accepted',JSON.stringify(review));console.log(label,'accepted OK');continue}
 assert.equal(review.status,'revise');assert(JSON.stringify(review).includes(why));
 console.log(label,'rejected OK');
}

import {baseline,compare,claims} from './changes.mjs';
import {scan} from './observe.mjs';
import {createHash} from 'node:crypto';
const sandbox=fs.mkdtempSync(path.join(tmpdir(),'scope-delta-'));
fs.mkdirSync(sandbox+'/projects/z/evidence',{recursive:true});
const dirZ='projects/z',removed='projects/z/old',artifact='projects/z/evidence/process.py';
write(sandbox+'/'+removed,'x');
const pre=await scan(sandbox,dirZ);
fs.renameSync(sandbox+'/'+removed,sandbox+'/'+artifact);
const post=await scan(sandbox,dirZ);
const delta=compare(sandbox,dirZ,pre,post);
assert.deepEqual(delta.files_changed,[removed]);assert.deepEqual(delta.products,[sandbox+'/'+artifact]);
const item={path:artifact,sha256:createHash('sha256').update('x').digest('hex')};
const verify=(files_changed,artifact_evidence)=>claims(sandbox,dirZ,sandbox+'/runtime/test',delta,{files_changed,artifact_evidence});
assert.deepEqual(verify([removed],[item]),[]);
assert(verify([removed]).some(s=>s.includes('artifact_evidence: omitted')));
const reverse=compare(sandbox,dirZ,post,pre);
fs.renameSync(sandbox+'/'+artifact,sandbox+'/'+removed);
const deletion={path:artifact,deleted:true,before_fingerprint:post.products[sandbox+'/'+artifact]};
assert.deepEqual(claims(sandbox,dirZ,sandbox,reverse,{files_changed:[removed],artifact_evidence:[deletion]}),[]);
assert(claims(sandbox,dirZ,sandbox,reverse,{files_changed:[removed],artifact_evidence:[{...deletion,before_fingerprint:'x'}]}).length);
fs.renameSync(sandbox+'/'+removed,sandbox+'/'+artifact);
for(const bad of [undefined,{},[removed,removed],['projects/z/../z/old'],[removed,artifact],[removed,'outside']])assert(verify(bad).length);
for(const bad of [null,{},[item,item],[{...item,sha256:'0'.repeat(64)}],[{...item,path:'projects/x/evidence/y'}]])assert(verify([removed],bad).length);
for(const bad of [{...pre,complete:false},{...pre,files:{}},{...pre,products:{fake:'x'}}])assert.throws(()=>compare(sandbox,dirZ,bad,post));
const twin=sandbox+'/run.work-before.json',other=sandbox+'/run.scope-before.json';
write(twin,JSON.stringify(pre));write(other,JSON.stringify(post));assert.throws(()=>baseline(twin,pre),/disagree/);
write(twin,JSON.stringify(post));assert.throws(()=>baseline(twin,pre),/runner memory/);
console.log('verification matrix, run identity, deletion, artifacts, paths, incomplete, tamper OK');
