import {installation} from './installation.mjs';
import {adaptCore} from './adapter.mjs';
import {realpathSync} from 'node:fs';
// Only runner and human notification subprocesses receive --import.
const installed=installation(),edits=[];
if(realpathSync(process.argv[1])!==installed.cli)throw Error('Loop runner path mismatch');
const edit=(anchor,replacement,count)=>edits.push([anchor,replacement,count]);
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
 const first='const task = (await orderedInboxEntries(root, queue))[0]?.task;';
 edit(first,"const task = (await orderedInboxEntries(root, queue)).find(e=>queue!=='agent-tasks'||(!stage.waiting(root,e.task)))?.task;");
 const skip='if (entry.task?.verificationWait && await registeredVerificationWait(root, entry.task, { receipt: entry.task.verificationWait.receipt })) continue;';
 edit(skip,"if(queue==='agent-tasks' && (stage.waiting(root,entry.task))) continue;"+skip);
 edit('let handoffProgressFingerprint = null;', 'let handoffProgressFingerprint = null, stageChange = null;');
 const stageGuard='if (!handoffProgressFingerprint || (task.contextHandoffProgress ?? []).includes(handoffProgressFingerprint)';
 edit(stageGuard,`if (handoffProgressFingerprint && unboundLimit===null && maxHandoffs>0 && !(task.contextHandoffProgress??[]).includes(handoffProgressFingerprint)) stageChange=stage.fromProof(root,task,handoff);
                ${stageGuard}`);
 edit('|| unboundLimit !== null || Number(task.contextHandoffCount ?? 0) >= maxHandoffs)', '|| unboundLimit !== null || (!stageChange && Number(task.contextHandoffCount ?? 0) >= maxHandoffs))');
 edit('completedTask.contextHandoffCount = Number(task.contextHandoffCount ?? 0) + 1;',`completedTask.contextHandoffCount = stageChange?.count ?? (Number(task.contextHandoffCount ?? 0) + 1);
        if(stageChange) completedTask.reviewStage=stageChange.stage;
        else if(task.reviewStage) completedTask.reviewStage={...task.reviewStage,wait:null};`);
adaptCore(installed,{edits,uses:['validVerification'],
 imports:'import * as stage from '+JSON.stringify(new URL('./review-stage.mjs',import.meta.url).href)+';import * as scopeExt from '+JSON.stringify(new URL('./observe.mjs',import.meta.url).href)+';'});
