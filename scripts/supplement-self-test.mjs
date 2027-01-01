import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,mkdir,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {supplementLink,supplementDigest,verifySupplement} from '../lib/core/supplement.mjs';
test('supplements: new binding and approved legacy evidence only',async t=>{
 const root=await mkdtemp(path.join(tmpdir(),'supplement-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const at=n=>new Date(n*1000).toISOString();
 const task={id:'producer',projectId:'demo',backlogItemId:'local',humanApprovedAt:at(6),runPath:'run'};
 const receipt={decision:'approve',task_id:task.id,queue:'dev',created_at:at(6),run_path:'run',normal_approval:{project:'demo',item:'local'}};
 const state={project:'demo',item:'local',state:'accepted',submissions:[]};
 for(const n of [1,2]){
  const evidence=[],id='review'+n,dir='runtime/loops/projects/demo/item-reviews/evidence/local.'+n+'-sample';
  await mkdir(path.join(root,dir),{recursive:true});
  for(let i=1;i<=n;i++){
   const file=dir+'/'+i+'.txt';
   await writeFile(path.join(root,file),String(i));
   evidence.push({path:file,sha256:createHash('sha256').update(String(i)).digest('hex')});
  }
  state.submissions.push({sequence:n,tier:'auto',submittedAt:at(2*n-1),evidence,itemSnapshot:{digest:'same'},ownerBinding:{channel:'chat',account:'main',target:'operator'},submittedBy:n===1?{taskId:'producer',queue:'dev'}:{taskId:'supplement',queue:'other'},reviewTask:{taskId:id},reviews:n===1?[{verdict:'reject',reviewerTaskId:id,reviewedAt:at(2)}]:[],decisions:[]});
 }
 const [a,b]=state.submissions,link=supplementLink('demo','local',a,b);
 assert.ok(link);
 b.reviews.push({reviewerTaskId:'review2',verdict:'accept',reviewRunId:'run2',reviewedAt:at(4)});
 b.decisions.push({decision:'accept',by:{tier:'auto',reviewerTaskId:'review2'},at:at(5)});
 const check=(s=state,r=null)=>verifySupplement(root,s,task,'dev',r);
 await assert.rejects(check());
 assert.equal(await check(state,receipt),'supplement');
 await assert.rejects(check(state,{...receipt,created_at:at(3)}));
 b.supplementOf=link;
 await assert.rejects(check());
 b.reviews[0].supplementDigest=supplementDigest(link);
 assert.equal(await check(),'supplement');
 for(const change of [x=>x.ownerBinding.account='other',x=>x.itemSnapshot.digest='other',x=>x.supplementOf.sequence++,x=>x.reviews[0].reviewerTaskId='producer',x=>x.decisions=[],x=>x.evidence.reverse(),x=>x.tier='owner']){
   const copy=structuredClone(state);change(copy.submissions[1]);await assert.rejects(check(copy));
 }
 await writeFile(path.join(root,a.evidence[0].path),'changed');
 await assert.rejects(check());
});
