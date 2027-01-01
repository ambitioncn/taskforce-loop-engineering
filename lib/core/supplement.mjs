import {createHash} from 'node:crypto';
import {readFile,realpath,lstat} from 'node:fs/promises';
import path from 'node:path';
import {canonicalJson} from './base.mjs';
const hash=x=>createHash('sha256').update(x).digest('hex');
const digest=x=>hash(canonicalJson(x));
export function supplementLink(project,item,a,b){
  if(!a||!b||a.tier!=='auto'||b.tier!=='auto'||a.purpose||b.purpose||a.hostAssignment||b.hostAssignment||
    a.invalidatedAt||b.invalidatedAt||a.sequence+1!==b.sequence||!a.itemSnapshot?.digest||
    a.itemSnapshot.digest!==b.itemSnapshot?.digest||!a.submittedBy?.taskId||!b.submittedBy?.taskId||
    a.submittedBy.taskId===b.submittedBy.taskId||a.reviews?.length!==1||a.reviews[0].verdict!=='reject'||
    a.reviews[0].reviewerTaskId!==a.reviewTask?.taskId||
    !['channel','account','target'].every(k=>a.ownerBinding?.[k]&&a.ownerBinding[k]===b.ownerBinding?.[k])||
    !a.evidence?.length||!(b.evidence?.length>a.evidence.length)||
    !a.evidence.every((e,i)=>e.sha256===b.evidence[i].sha256&&path.basename(e.path)===path.basename(b.evidence[i].path)))return null;
  return {version:1,project,item,source:a.submittedBy,sequence:a.sequence,prior:digest(a),
    packageDigest:digest([b.itemSnapshot,b.submittedBy,b.evidence,b.reviewTask,b.ownerBinding,b.submittedAt])};
}
export async function verifySupplement(root,state,task,queue,receipt){
  const a=state.submissions.at(-2),b=state.submissions.at(-1);
  const link=supplementLink(task.projectId,task.backlogItemId,a,b);
  const fail=()=>{throw Error('Cannot revalidate: unverified evidence supplement')};
  if(!link||state.project!==task.projectId||state.item!==task.backlogItemId||state.state!=='accepted'||
    link.source.taskId!==task.id||link.source.queue!==queue||b.reviews?.length!==1||b.decisions?.length!==1)fail();
  const r=b.reviews[0],d=b.decisions[0],id=b.reviewTask?.taskId;
  if(!id||[a.reviewTask.taskId,task.id,b.submittedBy.taskId].includes(id)||!r.reviewRunId||
    r.reviewerTaskId!==id||r.verdict!=='accept'||d.decision!=='accept'||d.by?.tier!=='auto'||d.by.reviewerTaskId!==id)fail();
  if(b.supplementOf && (digest(link)!==digest(b.supplementOf)||r.supplementDigest!==digest(link)))fail();
  if(!b.supplementOf && (r.supplementDigest||!receipt))fail();
  const times=[a.submittedAt,a.reviews[0].reviewedAt,b.submittedAt,r.reviewedAt,d.at];
  if(receipt){
    if(receipt.decision!=='approve'||receipt.task_id!==task.id||receipt.queue!==queue||
       receipt.created_at!==task.humanApprovedAt||receipt.run_path!==task.runPath||
       receipt.normal_approval?.project!==task.projectId||receipt.normal_approval.item!==state.item)fail();
    times.push(receipt.created_at);
  }
  const dates=times.map(Date.parse);
  if(!dates.every((n,i)=>Number.isFinite(n)&&(!i||dates[i-1]<=n)))fail();
  const base=path.resolve(root,'runtime/loops/projects',state.project,'item-reviews/evidence');
  for(const s of [a,b]){
    const seen=new Set();
    for(const e of s.evidence){
      const f=path.resolve(root,e.path),dir=path.dirname(f);
      if(path.dirname(dir)!==base||!path.basename(dir).startsWith(state.item+'.'+s.sequence+'-')||
         seen.has(f)||await realpath(f)!==f||!(await lstat(f)).isFile()||hash(await readFile(f))!==e.sha256)fail();
      seen.add(f);
    }
  }
  return b.submittedBy.taskId;
}
export const supplementDigest=digest;
