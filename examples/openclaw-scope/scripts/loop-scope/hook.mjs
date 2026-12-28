import {installation} from './installation.mjs';
import {realpathSync} from 'node:fs';
// Node 24 synchronous loader. Only runner and human notification subprocesses receive --import.
import {registerHooks} from 'node:module';
import {createHash} from 'node:crypto';
const {cli,core,coreHash}=installation();
if(realpathSync(process.argv[1])!==cli)throw Error('Loop runner path mismatch');
registerHooks({load(url,ctx,next){
 const mod=next(url,ctx);if(url!==core)return mod;
 if(createHash('sha256').update(mod.source).digest('hex')!==coreHash)throw Error('Loop core changed');
 let s=Buffer.from(mod.source).toString();
 function edit(a,b,n=1){if(s.split(a).length!==n+1)throw Error('Loop adapter drift: '+a);s=s.replaceAll(a,()=>b)}
 const prep='worktree = await prepareWorktree(root, queue, task, runId, options.worktree);';
 edit(prep,'scopeExt.binding(queue,task.id,true);'+prep);
 const merge="plan = await mergeLiveAmendments(root, queue, task.id, plan, 'supplemental_instructions');";
 edit(merge,merge+"\n  plan=scopeExt.annotate(plan,queue);");
 edit('sourceBefore = await observeWork(workRoot, options.progress ?? null, null, outputs);',
 'sourceBefore = await scopeExt.begin(workRoot,queue,options.progress,outputs,task.id,runId,devPlan.plan);');
 const save='await writeJson(sourceSnapshotFile, sourceBefore);';
 edit(save,save+"\n          await writeJson(sourceSnapshotFile.replace(/\\.work-before\\.json$/,'.scope-before.json'),sourceBefore);");
 const post='afterAttempt: async (attempt) => {';
 edit(post,post+'\n              await scopeExt.finish(sourceBefore,sourceSnapshotFile,attempt,validVerification);');
 const retry='hasBlockingCheckpoints: async () => {';
 edit(retry,retry+'\n              if(scopeExt.unsafe(sourceBefore))return true;');
 const guard='...verificationWaitErrors(checkpoint.verification_wait)];';
 edit(guard,guard+'\n      if(!scopeExt.bound(options.fence.sourceBefore,queue))errors.push("missing project baseline binding");\n      errors.push(...scopeExt.guard(options.fence.sourceBefore,checkpointFile,checkpoint,validVerification,checkpointRaw.length));');
 const protocol='review.failed.push(...errors.map(evidence => ({ check: \'checkpoint_submission_protocol\'';
 edit(protocol,`if (scopeExt.invalidAssignment(errors)) {
        review.status = 'revise';
        review.blocked = [];
      }
      `+protocol);
 for (const field of ['materializableDeferredGates', 'settledDeferredGateActions']) {
   const value = ': '+field+'(checkpoint),';
   edit(value, ': scopeExt.invalidAssignment(errors) ? [] : '+field+'(checkpoint),');
 }
 const parse="checkpoint = JSON.parse(bytes.toString('utf8'));";
 edit(parse,parse+'\n        if (!scopeExt.gateAllowed(queue,taskId,runtimeDir,checkpointFile,checkpoint,bytes)) continue;');
 for(const [call,before,n] of [['observeWork(work, options.fence.progress, options.fence.sourceBefore)','options.fence.sourceBefore',2],['observeWork(worktree?.path ?? root, options.progress ?? null, sourceBefore)','sourceBefore',1]]){
 edit('await '+call,'await scopeExt.observed('+before+',()=>'+call+')',n);
 }
 return {...mod,source:'import * as scopeExt from '+JSON.stringify(new URL('./observe.mjs',import.meta.url).href)+';\n'+s};
}});
