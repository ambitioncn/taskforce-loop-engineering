// Adapter helper, not a scheduler: engine runtime recovery still owns cross-round limits.
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { withFileMutex } from './file-mutex.mjs';
export const PREPARATION_DEFERRED_MARKER = '[loop-preparation-round-deferred-v1]';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validId = value => typeof value === 'string' && /^[\w-][\w.-]*$/.test(value) && !['__proto__','constructor','prototype'].includes(value);
async function save(file, state) { await mkdir(path.dirname(file), {recursive:true}); const tmp=file+'.'+randomUUID()+'.tmp'; await writeFile(tmp,JSON.stringify(state,null,2)+'\n',{mode:0o600}); await rename(tmp,file); }
export async function beginPreparationRound(root, {taskId, runId, businessId, sourceDigest, maxAttempts = 2}) {
  if (!validId(taskId) || !validId(businessId) || typeof runId !== 'string' || !runId.trim() || runId.length>500 || !/^[a-f0-9]{64}$/.test(sourceDigest) || !Number.isSafeInteger(maxAttempts) || maxAttempts<1 || maxAttempts>10) throw Error('invalid bound preparation round');
  const identity={taskId,runId,businessId,sourceDigest,maxAttempts};
  const file=path.join(root,'runtime/loops/preparation-rounds',taskId,hash(identity)+'.json');
  await mkdir(path.dirname(file),{recursive:true});
  return withFileMutex(file+'.lock',{},async()=>{ let state;
  try { state=JSON.parse(await readFile(file,'utf8')); } catch(e) { if(e.code!=='ENOENT')throw e; state={version:1,identity,attempts:0,status:'preparing',feedback:null}; await save(file,state); }
  if (JSON.stringify(state.identity)!==JSON.stringify(identity)) throw Error('preparation identity changed');
  return {file,state};
  });
}
export async function takePreparationAttempt(round) {
 return withFileMutex(round.file+'.lock',{},async()=>{
  const state=JSON.parse(await readFile(round.file,'utf8'));
  if (hash(state.identity)!==hash(round.state.identity)) throw Error('preparation identity changed');
  if (state.status!=='preparing' || state.attempts>=state.identity.maxAttempts) return false;
  state.attempts++; await save(round.file,state); round.state=state; return true;
 });
}
export async function deferPreparationRound(round, feedback) {
 return withFileMutex(round.file+'.lock',{},async()=>{
  const state=JSON.parse(await readFile(round.file,'utf8'));
  if (hash(state.identity)!==hash(round.state.identity) || state.attempts!==state.identity.maxAttempts) throw Error('only an exhausted bound round can defer');
  state.status='deferred'; state.feedback=feedback; await save(round.file,state); round.state=state;
  return {deferred:true,marker:PREPARATION_DEFERRED_MARKER,receipt:round.file};
 });
}
