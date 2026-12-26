import {assignment,identityErrors} from './assignment.mjs';
import {baseline,claims,compare,digest,product} from './changes.mjs';
import {evidenceErrors} from './evidence.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {setImmediate as yieldIO} from 'node:timers/promises';
import {scope,shared,atomic} from './router.mjs';
const runs=new WeakMap(), sha=()=>createHash('sha256');
const inside=(p,dir)=>p.startsWith(dir+path.sep);
const stable=(a,b)=>['dev','ino','size','ctimeNs','mtimeNs','mode'].every(k=>a[k]===b[k]);
export async function scan(root,dir,outputs=[]){
 const products=Object.create(null), files=Object.create(null), outside=Object.create(null), buf=Buffer.allocUnsafe(256*1024);
 const base=fs.realpathSync(root), allowed=path.resolve(base,dir||'.');
 const explicit=new Set(outputs.map(p=>path.relative(base,path.resolve(base,p))));
 let count=0,bytes=0,last=Date.now();
 async function visit(p){
  if(Date.now()-last>100){await yieldIO();last=Date.now()}
  const info=fs.lstatSync(p,{bigint:true});
  if(info.isDirectory()){
   if(fs.realpathSync(p)!==p)throw Error('directory replaced: '+p);
   const names=fs.readdirSync(p).sort();
   for(const name of names){
    if(['node_modules','.git','.cache','.next'].includes(name)||(p===base&&name==='runtime'))continue;
    await visit(path.join(p,name));
   }
   if(!stable(info,fs.lstatSync(p,{bigint:true})))throw Error('directory changed: '+p);
   return;
  }
  if(!info.isFile()&&!info.isSymbolicLink())return;
  if(++count>300000||(bytes+=Number(info.size))>32*1024**3)throw Error('stream observation limit exceeded');
  const h=sha();
  if(info.isSymbolicLink())h.update('link:').update(fs.readlinkSync(p,{encoding:'buffer'}));
  else{
   h.update('file:');const fd=fs.openSync(p,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
   try{
    if(!stable(info,fs.fstatSync(fd,{bigint:true})))throw Error('source replaced: '+p);
    let n,total=0;while((n=fs.readSync(fd,buf,0,buf.length,null))){
     total+=n;if(total>info.size)throw Error('source grew: '+p);
     h.update(buf.subarray(0,n));if(Date.now()-last>100){await yieldIO();last=Date.now()}
    }
    if(total!==Number(info.size))throw Error('short read: '+p);
   }finally{fs.closeSync(fd)}
  }
  if(!stable(info,fs.lstatSync(p,{bigint:true})))throw Error('source changed: '+p);
  const bucket=!inside(p,allowed)?outside:product(path.relative(base,p),explicit)?products:files;
  bucket[p]=h.digest('hex');
 }
 await visit(base);
 const policy=[...explicit];
 return {version:2,complete:true,files,digest:digest(files),outside,products,outputs:policy,
  auxDigest:sha().update(JSON.stringify([dir,policy,outside,products])).digest('hex'),bytes,count,dir};
}
export async function begin(root,q,progress,outputs,taskId,run,plan){
 if(q===shared&&(progress||fs.existsSync(path.join(root,'.git'))))throw Error('exact scope requires non-git root without progress.paths');
 if(q!==shared&&path.resolve(root)!==process.cwd())throw Error('unsupported scoped worktree');
 const expected=assignment(root,q,taskId,run,plan);
 const before=await scan(root,expected.dir,outputs);
 runs.set(before,{root,q,outputs,expected,errors:[]});return before;
}
export async function finish(before,file,attempt,valid){
 const r=runs.get(before);if(!r)return;
 const prefix=file.replace(/\.work-before\.json$/,'.scope-'+attempt);
 try{
  const after=await scan(r.root,scope(r.q),r.outputs);r.after=after;
  if(path.resolve(file)!==path.join(r.expected.task,r.expected.run+'.work-before.json'))throw Error('wrong run snapshot');
  baseline(path.resolve(file),before);
  r.delta=compare(r.root,scope(r.q),before,after);
  const {violations}=r.delta;
  if(violations.length)r.errors.push('out-of-scope changes: '+JSON.stringify(violations.slice(0,12)));
  atomic(prefix+'.after.json',after);
  atomic(prefix+'.diff.json',{attempt,...r.delta,errors:r.errors});
 }catch(e){r.after={complete:false,files:{},digest:null,error:e.message};r.errors.push('incomplete post-dispatch scan: '+e.message);atomic(prefix+'.diff.json',{errors:r.errors})}
 const checks=[],folder=path.join(path.dirname(file),'checkpoints');
 const run=path.basename(file,'.work-before.json');
 if(fs.existsSync(folder))for(const name of fs.readdirSync(folder).filter(x=>x.endsWith('.json'))){
  try{
   const f=path.join(folder,name),st=fs.lstatSync(f);
   if(!st.isFile()||st.size>1024*1024)throw Error('not a bounded regular checkpoint');
   const cp=JSON.parse(fs.readFileSync(f,'utf8'));
   // A wrong or missing run ID on the assigned file is a failed check.
   if(cp.loop_run_id!==run && path.resolve(f)!==r.expected.file)continue;
   const errors=guard(before,f,cp,valid);
   checks.push({name,valid:!errors.length,errors});
  }catch(e){checks.push({name,valid:false,errors:[e.message]})}
 }
 atomic(prefix+'.preflight.json',{run,attempt,checks,errors:r.errors});
}
export function bound(before,q){return q===shared||runs.get(before)?.q===q}
export function unsafe(before){return !!runs.get(before)?.errors.length}
export function observed(before,fallback){return runs.get(before)?.after??fallback()}
export function guard(before,file,cp,valid){
 const r=runs.get(before),errors=[];
 errors.push(...evidenceErrors(cp,valid));
 if(!r)return [...errors,'missing scoped observation context'];
 errors.push(...identityErrors(r.expected,file,cp),...r.errors);
 if(!r.after?.complete||!r.delta)errors.push('missing complete post-dispatch baseline');
 else errors.push(...claims(r.root,before.dir,r.expected.task,r.delta,cp,before.outputs));
 return errors;
}

export function annotate(plan,queue){
 const dir=scope(queue);
 const instruction='Write only the assigned checkpoint file with its exact task_id and checkpoint_id. Set loop_run_id to the current LOOP_RUN_ID. Before returning, in addition to official clock preflight run Node 24 scripts/loop-scope/evidence-preflight.mjs <absolute assigned checkpoint.json> <current run id> using the same run ID as clock preflight. Compare files_changed exactly with computed workspace-relative source delta. Never silently discard a discrepancy. List every changed product separately via artifact_evidence: [{path,sha256}] (raw file SHA256; root runtime limited to this task evidence/). For deleted products use {path,deleted:true,before_fingerprint} from the products baseline. Use nonblank strings for successful checks. Report real regressions separately in risks or blockers; do not relabel unsuccessful checks as successes.';
 plan={...plan,supplemental_instructions:[...new Set([...(plan.supplemental_instructions??[]),instruction])]};
 if(!dir)return plan;
 const note='Only edit project files under '+dir+'/ and assigned task runtime records. Stop for clarification if broader authority is needed. Report exact workspace-relative paths and successful verification evidence.';
 return {...plan,project_scope:{dir,queue},supplemental_instructions:[...new Set([...(plan.supplemental_instructions??[]),note])]};
}
