import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import {beginSourceImpact,finishSourceImpact,requireSourceVerification,validateSourceScopes} from '../lib/source-impact.mjs';
import {executeSupervisedVerification} from '../lib/supervised-verification.mjs';
import {validateCommittedBusinessPlan} from '../lib/business-outcomes.mjs';
const scopes={ui:{inputs:['app'],verification_task_id:'example-ui'}};
const hash=b=>createHash('sha256').update(b).digest('hex');
async function fixture(){const root=await mkdtemp(path.join(os.tmpdir(),'source-impact-'));await mkdir(path.join(root,'app'));await writeFile(path.join(root,'app/source.js'),'before');return root;}
async function suite(root){await mkdir(path.join(root,'checks'));await writeFile(path.join(root,'checks/full.mjs'),`import{writeFile}from'node:fs/promises';await writeFile(process.env.LOOP_VERIFICATION_DIR+'/artifact.txt','actual');await writeFile(process.env.LOOP_VERIFICATION_OUTPUT,JSON.stringify({checks:{'full-suite':true},artifacts:['artifact.txt']}));`);const config={task_id:'example-ui',cwd:'.',argv:['$NODE','checks/full.mjs'],script:'checks/full.mjs',script_sha256:hash(await readFile(path.join(root,'checks/full.mjs'))),inputs:['app'],batches:['different-batch'],criteria:['full-suite'],timeout_ms:1000};await mkdir(path.join(root,'configs/loops/verifications'),{recursive:true});const bytes=JSON.stringify(config);await writeFile(path.join(root,'configs/loops/verifications/example-ui.json'),bytes);const dir=path.join(root,'runtime/loops/verifications/example-ui/attempt');await mkdir(dir,{recursive:true});const receipt=path.join(dir,'receipt.json');await writeFile(receipt,JSON.stringify({root,task_id:'example-ui',unit:'local-test',config,config_sha256:hash(bytes),dir,receipt,status:'running'}));await writeFile(path.join(root,'runtime/loops/verifications/example-ui/latest.json'),JSON.stringify({receipt:path.relative(root,receipt)}));return receipt;}
test('changed source adds a durable obligation despite omitted batch allowlist; only an actual current suite satisfies it',async()=>{
 const root=await fixture(),receipt=await suite(root),b=await beginSourceImpact(root,'example','flow','run1',scopes);await writeFile(path.join(root,'app/source.js'),'after');await finishSourceImpact(root,b);await assert.rejects(requireSourceVerification(root,'example','flow',scopes),/verification required/);assert.equal((await executeSupervisedVerification(receipt)).status,'passed');assert.equal((await requireSourceVerification(root,'example','flow',scopes)).length,1);await writeFile(path.join(root,'app/source.js'),'newer');await assert.rejects(requireSourceVerification(root,'example','flow',scopes),/verification required/);await writeFile(path.join(root,'app/source.js'),'before');const next=await beginSourceImpact(root,'example','flow','run2',scopes);assert.deepEqual(next.state.required,['ui']);await finishSourceImpact(root,next);await assert.rejects(requireSourceVerification(root,'example','flow',scopes),/verification required/);await assert.rejects(requireSourceVerification(root,'example','flow',{}),/enrollment removed/);
});
test('failed turn changes survive; worker tampering, scope removal and unsafe inputs fail closed',async()=>{
 const root=await fixture();await beginSourceImpact(root,'example','flow','failed',scopes);await writeFile(path.join(root,'app/source.js'),'after');const b=await beginSourceImpact(root,'example','flow','retry',scopes);assert.deepEqual(b.state.required,['ui']);const file=path.join(root,'runtime/loops/source-impact/example/flow.json'),x=JSON.parse(await readFile(file));x.required=['ui'];await writeFile(file,JSON.stringify(x));await assert.rejects(finishSourceImpact(root,b),/changed during worker/);await assert.rejects(beginSourceImpact(root,'example','flow','retry',{ui:{...scopes.ui,inputs:['other']}}),/migration/);assert.throws(()=>validateSourceScopes({ui:{inputs:['../escape'],verification_task_id:'suite'}}),/inputs/);assert.equal(await beginSourceImpact(root,'other','flow','run',{}),null);
});
test('revision aliases are not additional committed milestones; independent businesses need different identities',()=>{
 assert.throws(()=>validateCommittedBusinessPlan({checkpoints:[{id:'first',milestone_id:'flow'},{id:'revision',milestone_id:'flow'}]}),/duplicate/);assert.doesNotThrow(()=>validateCommittedBusinessPlan({checkpoints:[{id:'flow'},{id:'next'}]}));
});

test('a verification policy introduced or replaced during the worker cannot satisfy the bound source obligation',async()=>{
 const root=await fixture(),b=await beginSourceImpact(root,'example','flow','run',scopes);await writeFile(path.join(root,'app/source.js'),'after');await finishSourceImpact(root,b);const receipt=await suite(root);await executeSupervisedVerification(receipt);await assert.rejects(requireSourceVerification(root,'example','flow',scopes),/policy_changed/);
});
