import assert from 'node:assert/strict';
import {mkdirSync,mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
const root=mkdtempSync(tmpdir()+'/loop-doctor-');
for(const name of ['.scope-v1','.other','live-a','quota'])mkdirSync(root+'/runtime/loops/'+name+'/inbox',{recursive:true});
const run=(...a)=>spawnSync(fileURLToPath(new URL('./bin/loop-engineering',import.meta.url)),[...a,'--root',root,'--json'],{encoding:'utf8'});
const result=run('summarize');
assert.equal(result.status,0,result.stderr);
assert.deepEqual(JSON.parse(result.stdout).map(x=>x.id),['live-a','quota']);
for(const option of ['--id','--queue']){
 const bad=run('summarize',option,'.scope-v1');
 assert.notEqual(bad.status,0);assert.match(bad.stderr,/Invalid loop id/);
}
assert.equal(JSON.parse(run('doctor').stdout).root,root);
console.log('PASS hidden metadata, legal queues incl subsystem with inbox, explicit validation, doctor',root);
