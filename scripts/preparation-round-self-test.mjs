import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {beginPreparationRound,takePreparationAttempt,deferPreparationRound,PREPARATION_DEFERRED_MARKER} from '../lib/preparation-round.mjs';
import {dispatchFailureClassification,enqueueTask,runQueueOnce} from '../lib/core.mjs';
const binding={taskId:'example',businessId:'user-flow',sourceDigest:'a'.repeat(64),runId:'runner-turn-1'};
test('same bound round cannot replay consumed attempts; later bound round preserves exact business and old evidence',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'preparation-')),round=await beginPreparationRound(root,binding);assert.equal(await takePreparationAttempt(round),true);await assert.rejects(deferPreparationRound(round,{}),/exhausted/);assert.equal(await takePreparationAttempt(round),true);assert.equal(await takePreparationAttempt(round),false);await deferPreparationRound(round,{criterion:'user-visible-result',reason:'checker lifecycle needs repair'});const bytes=await readFile(round.file,'utf8');const same=await beginPreparationRound(root,binding);assert.equal(await takePreparationAttempt(same),false);const next=await beginPreparationRound(root,{...binding,runId:'runner-turn-2'});assert.notEqual(next.file,round.file);assert.equal(next.state.identity.businessId,binding.businessId);assert.equal(await readFile(round.file,'utf8'),bytes);assert.match(bytes,/checker lifecycle/);
 await assert.rejects(beginPreparationRound(root,{...binding,runId:''}),/bound/);
});
test('installed engine owns finite technical recovery; authority blockers win and successful text is not a deferral',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'preparation-engine-')),worker=path.join(root,'worker.mjs');await writeFile(worker,`console.error(${JSON.stringify(PREPARATION_DEFERRED_MARKER)});process.exit(1);`);
 await enqueueTask(root,{queue:'example',title:'Bounded preparation fixture',task:'Continue original source-bound project'});
 const retry={maxAttempts:1,runtimeRecoveryMaxAttempts:2,recoverableRuntimePatterns:[{category:'contract_preparation',pattern:PREPARATION_DEFERRED_MARKER,nonZeroOnly:true}]},options={queue:'example',dispatcher:`${JSON.stringify(process.execPath)} ${JSON.stringify(worker)}`,retry,checkpointPollMs:0,progressHeartbeatMs:0};
 const states=[];for(let i=0;i<3;i++)states.push((await runQueueOnce(root,options)).status);assert.deepEqual(states,['runtime_interrupted','runtime_interrupted','runtime_blocked']);assert.equal((await runQueueOnce(root,options)).processed,false);
 assert.equal(dispatchFailureClassification({exitCode:0,stdout:PREPARATION_DEFERRED_MARKER},retry).category,'ok');assert.equal(dispatchFailureClassification({exitCode:1,stderr:'requires human action: authentication denied\n'+PREPARATION_DEFERRED_MARKER},retry).requiresHumanAction,true);
});

test('concurrent claims cannot exceed the existing per-round attempt limit',async()=>{
 const root=await mkdtemp(path.join(os.tmpdir(),'preparation-lock-')),round=await beginPreparationRound(root,binding);const claims=await Promise.all(Array.from({length:6},()=>takePreparationAttempt(round)));assert.equal(claims.filter(Boolean).length,2);assert.equal(JSON.parse(await readFile(round.file,'utf8')).attempts,2);
});
