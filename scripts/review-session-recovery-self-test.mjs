import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,chmod,symlink} from 'node:fs/promises';
import path from 'node:path';
import {tmpdir} from 'node:os';
import {digest} from '../lib/review-host.mjs';
import {executionScopeBroker,reapExecutionScopes} from '../lib/review-session-broker.mjs';

async function fixture(t){
  const dir=await mkdtemp(path.join(tmpdir(),'broker-recovery-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const binding={root:'/local',project:'p',item:'a',sequence:1,purpose:'execution_scope',queue:'q',
    submittedBy:{queue:'q',taskId:'original'},specSha256:digest('spec'),itemSha256:digest('item')};
  const event={phase:'prepare',binding};
  const key=digest(['/local','p','a',1]);
  const file=path.join(dir,key+'.json');
  const released=[];
  const provider={
    async authorize(e){return {principal:'dev',eventSha256:digest(e),scopeSha256:digest('scope'),
      localTechnical:true,external:false,expires:Date.now()+60000};},
    async reserve({scopeSha256}){return {session:'independent',isolated:true,independent:true,readOnly:true,tools:false,scopeSha256};},
    async release(x){released.push(x);}
  };
  const broker=executionScopeBroker(dir,provider);
  const read=async()=>JSON.parse(await readFile(file,'utf8'));
  const expire=async()=>writeFile(file,JSON.stringify({...await read(),expires:1}));
  return {dir,key,provider,event,broker,read,expire,released};
}
test('concurrent prepare is single use, cleanup skips live reservations',async t=>{
  const f=await fixture(t);
  const attempts=await Promise.allSettled([f.broker(f.event),f.broker(f.event)]);
  assert.equal(attempts.filter(a=>a.status==='fulfilled').length,1);
  assert.deepEqual(await reapExecutionScopes(f.dir,f.provider),[]);
  await f.expire();
  assert.deepEqual(await reapExecutionScopes(f.dir,f.provider),[f.key]);
  assert.deepEqual(await reapExecutionScopes(f.dir,f.provider),[]);
  assert.deepEqual(f.released,[{key:f.key,session:'independent'}]);
  await assert.rejects(f.broker(f.event),/out-of-order/);
});
test('a failed release is closed before retry; restart reconciles without regrant',async t=>{
  const f=await fixture(t);
  await f.broker(f.event); await f.expire();
  await assert.rejects(reapExecutionScopes(f.dir,{...f.provider,release:async()=>{throw Error('unreachable');}}),/unreachable/);
  assert.equal((await f.read()).next,'closed');
  await assert.rejects(f.broker(f.event),/out-of-order/);
  assert.deepEqual(await reapExecutionScopes(f.dir,f.provider),[f.key]);
  assert.ok((await f.read()).releasedAt);
});
test('shared and redirected ledgers are refused',async t=>{
  const f=await fixture(t);
  const target=path.join(f.dir,'link');
  await symlink(f.dir,target);
  await assert.rejects(reapExecutionScopes(target,f.provider),/unsafe/);
  await chmod(f.dir,0o755);
  await assert.rejects(f.broker(f.event),/unsafe/);
});
