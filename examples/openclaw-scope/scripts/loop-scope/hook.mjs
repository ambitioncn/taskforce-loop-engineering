import {coreHash} from './evidence.mjs';
// Node 24 synchronous loader. Only the runner subprocess receives --import.
import {registerHooks} from 'node:module';
import {createHash} from 'node:crypto';
import {readFileSync,realpathSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
const bin=pathToFileURL(realpathSync(process.argv[1]));
const pinned={
 '../lib/core.mjs':coreHash,
 '../lib/continuation-progress.mjs':'cc90e6f4717062f5708318bd9b3a5a243b61234247a9f0ba67595aabf56942b6',
 './loop-engineering.mjs':'d9c25d6112b9665ff27735ef94941054b0dd5e7979c181654a0a49e1e9f45f29'
};
for(const [p,hash] of Object.entries(pinned)){
 if(createHash('sha256').update(readFileSync(new URL(p,bin))).digest('hex')!==hash)
 throw Error('Loop scope: review upstream upgrade before dispatch: '+p);
}
const core=new URL('../lib/core.mjs',bin).href;
registerHooks({load(url,ctx,next){
 const mod=next(url,ctx);if(url!==core)return mod;
 let s=Buffer.from(mod.source).toString();
 function edit(a,b,n=1){if(s.split(a).length!==n+1)throw Error('Loop adapter drift: '+a);s=s.replaceAll(a,()=>b)}
 const merge="plan = await mergeLiveAmendments(root, queue, task.id, plan, 'supplemental_instructions');";
 edit(merge,merge+"\n  plan=scopeExt.annotate(plan,queue);");
 edit('sourceBefore = await observeWork(workRoot, options.progress ?? null, null, outputs);',
 'sourceBefore = await scopeExt.begin(workRoot,queue,options.progress,outputs,observeWork);');
 const save='await writeJson(sourceSnapshotFile, sourceBefore);';
 edit(save,save+"\n          await writeJson(sourceSnapshotFile.replace(/\\.work-before\\.json$/,'.scope-before.json'),sourceBefore);");
 const post='afterAttempt: async (attempt) => {';
 edit(post,post+'\n              await scopeExt.finish(sourceBefore,sourceSnapshotFile,attempt,validVerification);');
 const retry='hasBlockingCheckpoints: async () => {';
 edit(retry,retry+'\n              if(scopeExt.unsafe(sourceBefore))return true;');
 const guard='...verificationWaitErrors(checkpoint.verification_wait)];';
 edit(guard,guard+'\n      if(!scopeExt.bound(options.fence.sourceBefore,queue))errors.push("missing project baseline binding");\n      errors.push(...scopeExt.guard(options.fence.sourceBefore,checkpoint,validVerification));');
 for(const [call,before,n] of [['observeWork(work, options.fence.progress, options.fence.sourceBefore)','options.fence.sourceBefore',2],['observeWork(worktree?.path ?? root, options.progress ?? null, sourceBefore)','sourceBefore',1]]){
 edit('await '+call,'await scopeExt.observed('+before+',()=>'+call+')',n);
 }
 return {...mod,source:'import * as scopeExt from '+JSON.stringify(new URL('./observe.mjs',import.meta.url).href)+';\n'+s};
}});
