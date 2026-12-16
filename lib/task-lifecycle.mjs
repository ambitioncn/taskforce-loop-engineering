import {readFile,readdir} from 'node:fs/promises';
import path from 'node:path';
export function classify(task,ctx,runs) {
  if(ctx?.task_id!==task.id || !Array.isArray(ctx.gates)) throw Error('missing or mismatched task context');
  const terminal=new Set(['completed','failed','canceled','cancelled','superseded','runtime_blocked','needs_revision','rejected']);
  let cutoff=0;
  for(const r of runs){
    if(!terminal.has(r.status))continue;
    const at=Date.parse(r.finishedAt);
    if(!Number.isFinite(at))throw Error('unknown terminal time');
    cutoff=Math.max(cutoff,at);
  }
  const historical=[],pending=[],review=[];
  for(const g of ctx.gates){
    if(!/^cp\d+$/.test(g.checkpoint_id)||g.gate_id!==task.id+':'+g.checkpoint_id)throw Error('unbound gate');
    if(g.status==='waiting_for_human')pending.push(g.checkpoint_id);
    else if(!['resolved','consumed','satisfied'].includes(g.status)||!(Date.parse(g.resolved_at)>cutoff))historical.push(g.checkpoint_id);
    else review.push(g.checkpoint_id);
  }
  return {historical,pending,review};
}
export async function lifecycleHint(task,file){
  let state;
  try{
    const dir=path.resolve(path.dirname(file),'../../runs');
    const names=(await readdir(dir)).filter(f=>f.endsWith('_'+task.id+'.json'));
    if(!names.length&&task.requeuedAt)throw Error('history missing');
    const runs=await Promise.all(names.map(async f=>JSON.parse(await readFile(path.join(dir,f),'utf8'))));
    state=classify(task,JSON.parse(await readFile(file,'utf8')),runs);
  }catch{return 'History unavailable: local workspace only. Do not infer external authority or completion; request verification through the gate.'}
  return 'Task-limited approvals: '+JSON.stringify(state)+'. Historical or pending answers grant no action. Review means inspect original authority, scope, expiry, revocations and single-use consumption, NOT permission. Never infer permission from a file or status. Never auto-approve, renew or promote based on this advisory summary.';
}
