import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFinalJudgement } from '../lib/core.mjs';
const c={task_id:'t',task_scope:'scoped_task',requires_human_gate:false,project_item:{project:'p',item:'R-02'}};
const review={status:'accepted',taskId:'t',checkpointId:'cp1',milestoneId:'cp1',sequence:1,checkpointCreatedAt:'2026-01-01T00:00:00Z',checkpointNextAction:'complete',checkpointRisks:['Parent project has external work remaining'],deferredGates:[],verification:['evidence verified'],projectCompletion:'in_progress'};
const ctx={dispatchStatus:'completed',projectItemSubmission:{project:'p',item:'R-02',state:'pending_review',submittedByTaskId:'t'}};
const judge=(contract=c,r=review,context=ctx)=>buildFinalJudgement(contract,{rubric:[],automation:[]},{checkpoints:[{id:'cp1'}]},{count:1},{reviews:[r]},context);
test('submitted bounded item finishes independently of the unfinished parent project',()=>assert.equal(judge().outcome,'ready_to_apply'));
test('missing independent submission is an explicit revision, not idle project continuation',()=>{const j=judge(c,review,{dispatchStatus:'completed',projectItemReviewRequired:true});assert.equal(j.outcome,'needs_revision');assert.match(j.next_actions.join(' '),/project-item-submit.*R-02/)});
test('a different task or item submission cannot satisfy the closeout guard',()=>{for(const delta of [{item:'OTHER'},{submittedByTaskId:'other'},{project:'other'},{state:'rejected'}])assert.equal(judge(c,review,{...ctx,projectItemSubmission:{...ctx.projectItemSubmission,...delta}}).outcome,'needs_revision')});
test('unbound scoped task keeps legacy parent-completion behavior',()=>{const {project_item,...unbound}=c;assert.equal(judge(unbound).outcome,'project_in_progress')});
test('a project contract cannot use item metadata to bypass project completion',()=>assert.equal(judge({...c,task_scope:'project'}).outcome,'project_in_progress'));
test('human authorization remains a gate',()=>assert.equal(judge({...c,requires_human_gate:true}).outcome,'ready_for_human_review'));
test('an actual item deferred gate is not ignored',()=>assert.equal(judge(c,{...review,deferredGates:[{action:'production deployment',required_authority:'owner'}]}).outcome,'project_in_progress'));
test('unfinished item work continues even with a submission',()=>assert.equal(judge(c,{...review,checkpointNextAction:'fix missing item clause'}).outcome,'project_in_progress'));
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, runQueueOnce, writeTaskContract, writeAcceptancePlan, writeDevPlan } from '../lib/core.mjs';
async function fixture({itemReview='required'}={}){
 const root=await mkdtemp(path.join(tmpdir(),'loop-bound-closeout-'));
 const put=async(f,x)=>{await mkdir(path.dirname(path.join(root,f)),{recursive:true});await writeFile(path.join(root,f),JSON.stringify(x));};
 await put('configs/loops/projects/p.json',{schemaVersion:1,project:'p',type:'web_app',goal:'g',queues:[{queue:'q',kind:'standard'}],backlogSource:'project/backlog.json',terminalContract:'project/terminal.json',...(itemReview?{itemReview}:{})});
 await put('project/backlog.json',{items:[{id:'R-02',title:'Review local evidence',task:'Inspect local evidence',status:'ready',scope:'local_only',autoRun:true,humanGateRequired:false,externalActionsAllowed:false,acceptance:['Report exists']}]});
 await put('project/terminal.json',{status:'in_progress',unmet:['R-02','X-01']});
 const {task}=await enqueueTask(root,{queue:'q',projectId:'p',backlogItemId:'R-02',title:'Inspect local evidence',task:'[project-relay:p/R-02]\nInspect local evidence',sourceChannel:'feishu',sourceTarget:'owner',sourceAccount:'default',sourceMessageId:'m'});
 return {root,task,put};
}
test('native run requires submission before finishing and preserves the project terminal contract',async()=>{
 for(const submit of [false,true]){
  const {root,task}=await fixture();
  const worker=path.join(root,'worker.mjs');
  await writeFile(worker,`import {readFile,writeFile} from 'node:fs/promises';import path from 'node:path';import {projectItemSubmit} from ${JSON.stringify(new URL('../lib/core.mjs',import.meta.url).href)};
const p=JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE,'utf8'));const s=p.checkpoint_schema;
await writeFile('report.txt','Local clause reviewed.');
${submit?`await projectItemSubmit(${JSON.stringify(root)},{project:'p',item:'R-02',evidence:'report.txt',summary:'Local report exists'});`:''}
await writeFile(path.join(process.env.LOOP_CHECKPOINTS_DIR,s.checkpoint_id+'.json'),JSON.stringify({task_id:p.task_id,checkpoint_id:s.checkpoint_id,milestone_id:s.milestone_id,sequence:1,created_at:new Date().toISOString(),status:'ready_for_acceptance',summary:'Reviewed local report',files_changed:['report.txt'],verification:['report exists'],blockers:[],risks:[],deferred_gates:[],next_action:'complete',project_completion:'in_progress'}));`);
  const result=await runQueueOnce(root,{queue:'q',dispatcher:`${process.execPath} '${worker}'`,checkpointPollMs:0,progressHeartbeatMs:0});
  assert.equal(result.run.finalJudgement.outcome,submit?'ready_to_apply':'needs_revision',JSON.stringify(result.run.finalJudgement));
  assert.equal(JSON.parse(await readFile(path.join(root,'project/terminal.json'),'utf8')).status,'in_progress');
  const contract=JSON.parse(await readFile(path.join(root,'runtime/loops/q/tasks',task.id,'task_contract.json'),'utf8'));
  assert.deepEqual(contract.project_item,{project:'p',item:'R-02'});
 }
});
test('bound planner does not assign another historical rejected item as work',async()=>{
 const {root,task,put}=await fixture();
 await put('runtime/loops/projects/p/item-reviews/legacy.json',{version:1,project:'p',item:'CW-06',state:'rejected',submissions:[{sequence:1,submittedBy:{taskId:'old'},reviews:[{verdict:'reject',reason:'OLD FOREIGN FAILURE'}],decisions:[]}]});
 const contract=await writeTaskContract(root,'q',task);
 const acceptance=await writeAcceptancePlan(root,'q',task,contract);
 const dev=await writeDevPlan(root,'q',task,contract,acceptance);
 assert.equal(dev.plan.project_items.rejected.length,0);
 assert.match(dev.plan.supplemental_instructions.join('\n'),/bound only to p\/R-02/);
 assert.doesNotMatch(dev.plan.supplemental_instructions.join('\n'),/OLD FOREIGN FAILURE/);
});

test('an accepted partial item milestone is not forced to submit prematurely',()=>assert.equal(judge(c,{...review,checkpointNextAction:'finish remaining item clause'},{dispatchStatus:'completed'}).outcome,'project_in_progress'));

import { projectItemSubmit, projectItemDecide, refreshTaskAcceptance, writeFinalJudgement } from '../lib/core.mjs';
test('acceptance refresh resolves the durable submission without a live run context',async()=>{
 const {root,task,put}=await fixture();await put('proof.json',{ok:true});
 await projectItemSubmit(root,{project:'p',item:'R-02',taskId:task.id,queue:'q',evidence:'proof.json',summary:'Local proof'});
 const result=await writeFinalJudgement(root,'q',task,{contract:{...c,task_id:task.id}},{plan:{rubric:[],automation:[]}},{plan:{checkpoints:[{id:'cp1'}]}},{count:1},{reviews:[{...review,taskId:task.id}]},{dispatchStatus:'completed'});
 assert.equal(result.judgement.outcome,'ready_to_apply');
});

// Submissions and decisions can change independently of checkpoint bytes.
for (const reject of [false, true]) for (const edit of [false, true]) {
  test(`refresh reads the live item submission, rejected=${reject}, edit=${edit}`, async t => {
    const { root, task } = await fixture();
    t.after(() => rm(root, { recursive:true, force:true }));
    const dir = path.join(root, 'runtime/loops/q/tasks', task.id);
    const refresh = () => refreshTaskAcceptance(root, { queue:'q', taskId:task.id });
    const update = async summary => {
      const file = path.join(dir, 'checkpoints/cp1.json');
      await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file)), summary }));
    };
    await writeFile(path.join(root, 'worker.mjs'), `
      import fs from 'node:fs';
      const s = JSON.parse(fs.readFileSync(process.env.LOOP_DEV_PLAN_FILE)).checkpoint_schema;
      fs.writeFileSync('report.txt', 'ready');
      fs.writeFileSync(process.env.LOOP_CHECKPOINTS_DIR + '/cp1.json', JSON.stringify({
        ...s, sequence:1, created_at:new Date().toISOString(), status:'ready_for_acceptance', summary:'reviewed report',
        files_changed:['report.txt'], verification:['report exists'], blockers:[], risks:[], deferred_gates:[],
        next_action:'complete', project_completion:'in_progress'
      }));`);
    const initial = await runQueueOnce(root, { queue:'q', dispatcher:'node worker.mjs', checkpointPollMs:0, progressHeartbeatMs:0 });
    assert.equal(initial.status, 'needs_revision');
    assert.match(initial.run.finalJudgement.reasons.join(' '), /no current independent/);
    const item = { project:'p', item:'R-02' };
    assert.equal((await projectItemSubmit(root, { ...item, evidence:'report.txt' })).state, 'pending_review');
    if (reject) {
      await update('submitted report');
      assert.equal((await refresh()).status, 'completed');
      const result = await projectItemDecide(root, { ...item, decision:'reject', reason:'missing reviewed figures' });
      assert.equal(result.state, 'rejected');
    }
    if (edit) await update('reworded report summary');
    assert.equal((await refresh()).status, reject ? 'needs_revision' : 'completed');
  });
}

// A project that does not use item review finishes a bound item as before:
// the accepted task completes it (relay reconciliation), with no idle
// continuation for the parent project's in_progress status.
test('without item review in the project, a finished bound item completes without a submission',()=>{
 const j=judge(c,review,{dispatchStatus:'completed',projectItemReviewRequired:false});
 assert.equal(j.outcome,'ready_to_apply');
});
test('whether review is required follows the project: setting, existing records, or neither',async()=>{
 const worker=async(root)=>{const w=path.join(root,'worker.mjs');await writeFile(w,`import {readFile,writeFile} from 'node:fs/promises';import path from 'node:path';
const p=JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE,'utf8'));const s=p.checkpoint_schema;
await writeFile(path.join(process.env.LOOP_CHECKPOINTS_DIR,s.checkpoint_id+'.json'),JSON.stringify({task_id:p.task_id,checkpoint_id:s.checkpoint_id,milestone_id:s.milestone_id,sequence:1,created_at:new Date().toISOString(),status:'ready_for_acceptance',summary:'Reviewed local report',files_changed:[],verification:['report exists'],blockers:[],risks:[],deferred_gates:[],next_action:'complete',project_completion:'in_progress'}));`);return w;};
 const outcome=async(opts,setup)=>{const {root,put}=await fixture(opts);if(setup)await setup(put);const w=await worker(root);return (await runQueueOnce(root,{queue:'q',dispatcher:`${process.execPath} '${w}'`,checkpointPollMs:0,progressHeartbeatMs:0})).run.finalJudgement.outcome;};
 assert.equal(await outcome({itemReview:null}),'ready_to_apply','no setting, no review records: as before');
 assert.equal(await outcome({itemReview:null},(put)=>put('runtime/loops/projects/p/item-reviews/CW-06.json',{version:1,project:'p',item:'CW-06',state:'rejected',submissions:[{sequence:1,submittedBy:{taskId:'old'},reviews:[],decisions:[]}]})),'needs_revision','the project already uses item review');
 assert.equal(await outcome({itemReview:'optional'},(put)=>put('runtime/loops/projects/p/item-reviews/CW-06.json',{version:1,project:'p',item:'CW-06',state:'rejected',submissions:[{sequence:1,submittedBy:{taskId:'old'},reviews:[],decisions:[]}]})),'ready_to_apply','optional: only items with their own record');
 assert.equal(await outcome({itemReview:'optional'},(put)=>put('runtime/loops/projects/p/item-reviews/R-02.json',{version:1,project:'p',item:'R-02',state:'rejected',submissions:[{sequence:1,submittedBy:{taskId:'old'},reviews:[],decisions:[]}]})),'needs_revision','optional: this item has a record');
});

// A bound item still being worked on keeps running; moving on to the next
// item means this one is done.
test('an unfinished bound item continues; "next item" means it is done',()=>{
 const partial={...review,checkpointRisks:[],checkpointNextAction:'continue with the remaining item clauses'};
 for(const required of [true,false])assert.equal(judge(c,partial,{dispatchStatus:'completed',projectItemReviewRequired:required}).outcome,'project_in_progress',String(required));
 const done={...review,checkpointRisks:[],checkpointNextAction:'Continue with the next backlog item.'};
 assert.equal(judge(c,done,{dispatchStatus:'completed',projectItemReviewRequired:false}).outcome,'ready_to_apply');
 assert.equal(judge(c,done,{dispatchStatus:'completed',projectItemReviewRequired:true}).outcome,'needs_revision');
});
// A revision of the task that submitted, or a person's own later submission,
// counts; an earlier stray submission by someone else does not.
test('a submission by an earlier round, or by a person after the task was queued, counts',()=>{
 const sub={project:'p',item:'R-02',state:'pending_review'};
 assert.equal(judge(c,review,{dispatchStatus:'completed',projectItemReviewRequired:true,projectItemSubmitterTaskIds:['t','t-original'],projectItemSubmission:{...sub,submittedByTaskId:'t-original'}}).outcome,'ready_to_apply');
 assert.equal(judge(c,review,{dispatchStatus:'completed',projectItemReviewRequired:true,taskEnqueuedAt:'2026-01-02T00:00:00Z',projectItemSubmission:{...sub,submittedByTaskId:null,submittedAt:'2026-01-03T00:00:00Z'}}).outcome,'ready_to_apply');
 assert.equal(judge(c,review,{dispatchStatus:'completed',projectItemReviewRequired:true,taskEnqueuedAt:'2026-01-02T00:00:00Z',projectItemSubmission:{...sub,submittedByTaskId:null,submittedAt:'2026-01-01T00:00:00Z'}}).outcome,'needs_revision');
});
test('a revision task sees its own submitted item as its work, and the earlier round\'s submission counts',async()=>{
 const {root,task,put}=await fixture();await put('proof.json',{ok:true});
 await projectItemSubmit(root,{project:'p',item:'R-02',taskId:task.id,queue:'q',evidence:'proof.json',summary:'Local proof'});
 const {task:revision}=await enqueueTask(root,{queue:'q',projectId:'p',backlogItemId:'R-02',title:'Inspect local evidence again',task:'[project-relay:p/R-02]\nInspect local evidence',sourceChannel:'feishu',sourceTarget:'owner',sourceAccount:'default',sourceMessageId:'m2'});
 const file=path.join(root,'runtime/loops/q/inbox',`${revision.id}.json`);
 const withParent={...revision,revisionOf:task.id};await writeFile(file,JSON.stringify(withParent));
 const contract=await writeTaskContract(root,'q',withParent);
 const dev=await writeDevPlan(root,'q',withParent,contract,await writeAcceptancePlan(root,'q',withParent,contract));
 const text=dev.plan.supplemental_instructions.join('\n');
 assert.match(text,/item R-02 is already submitted \(pending_review\).*--replace/);
 assert.doesNotMatch(text,/Items under review, not development work: R-02/);
 const result=await writeFinalJudgement(root,'q',withParent,{contract:{...c,task_id:revision.id}},{plan:{rubric:[],automation:[]}},{plan:{checkpoints:[{id:'cp1'}]}},{count:1},{reviews:[{...review,taskId:revision.id}]},{dispatchStatus:'completed'});
 assert.equal(result.judgement.outcome,'ready_to_apply',JSON.stringify(result.judgement.reasons));
});
test('a row marked completed without an accepted review can still be submitted',async()=>{
 const {root,put}=await fixture();await put('proof.json',{ok:true});
 await put('project/backlog.json',{items:[{id:'R-02',title:'Review local evidence',task:'Inspect local evidence',status:'completed',scope:'local_only',autoRun:true,humanGateRequired:false,externalActionsAllowed:false}]});
 await put('project/terminal.json',{status:'in_progress',unmet:[]});
 await projectItemSubmit(root,{project:'p',item:'R-02',evidence:'proof.json',summary:'Local proof'});
});

test('more work on this item is not taken for moving on to the next backlog item',()=>{
 for(const action of ['Implement the next task in R-02: the export endpoint','Next task: add tests for R-02','Proceed to the next item of the acceptance checklist','继续下一个任务：为 R-02 编写测试','完成本条目的下一项：导出接口']){
  const partial={...review,checkpointRisks:[],checkpointNextAction:action};
  assert.equal(judge(c,partial,{dispatchStatus:'completed',projectItemReviewRequired:false}).outcome,'project_in_progress',action);
 }
 for(const action of ['Continue with the next backlog item.','继续下一个条目'])assert.equal(judge(c,{...review,checkpointRisks:[],checkpointNextAction:action},{dispatchStatus:'completed',projectItemReviewRequired:false}).outcome,'ready_to_apply',action);
});
test('someone else\'s earlier submission: the plan asks this task to submit its own with --replace',async()=>{
 const {root,task,put}=await fixture();await put('proof.json',{ok:true});
 await projectItemSubmit(root,{project:'p',item:'R-02',evidence:'proof.json',summary:'Submitted by a person'});
 const contract=await writeTaskContract(root,'q',task);
 const dev=await writeDevPlan(root,'q',task,contract,await writeAcceptancePlan(root,'q',task,contract));
 const text=dev.plan.supplemental_instructions.join('\n');
 assert.match(text,/earlier submission \(pending_review\) that this task did not make.*--replace/);
 assert.doesNotMatch(text,/otherwise do not submit it again/);
});

test('moving on to the next item ends a bound item even with listed project risks',()=>{
 const next={...review,checkpointRisks:['Items B and C of the project remain'],checkpointNextAction:'Continue with the next backlog item.'};
 assert.equal(judge(c,next,{dispatchStatus:'completed',projectItemReviewRequired:false}).outcome,'ready_to_apply');
 assert.equal(judge(c,next,{...ctx,projectItemReviewRequired:true}).outcome,'ready_to_apply');
 assert.equal(judge(c,{...next,checkpointNextAction:'继续下一个条目'},{dispatchStatus:'completed',projectItemReviewRequired:false}).outcome,'ready_to_apply');
});
test('only a next action that is nothing but a move to another backlog item ends this one',()=>{
 const ids={projectBacklogItemIds:['R-01','R-02','R-03']};
 const outcome=(action,extra=ids)=>judge(c,{...review,checkpointRisks:[],checkpointNextAction:action},{dispatchStatus:'completed',projectItemReviewRequired:false,...extra}).outcome;
 for(const action of ['Move on to item R-03','Move on to R-03.','Start R-03 next','next: R-03','下一步：R-03','Proceed to r-03','Next backlog item','Move on to the next backlog item.','进入下一个条目'])
  assert.equal(outcome(action),'ready_to_apply',action);
 // Anything else that mentions another item, or ids that are not backlog
 // items, is more work on this item: when unsure the item keeps running.
 for(const action of ['Finish R-02.1 before R-03','Fix the R-02 export, then R-03 can start','R-02 done; next: R-03 export page',
  'Fix UTF-8 handling in the CSV export','Add ISO-8601 date parsing','Support HTTP-2 in the client','Fix SHA-256 checksum verification','Upgrade to Node-22',
  'Implement the parser like in r-01','Wait for R-03 to be merged before finishing','R-03 depends on this; finish the export','Finish the export (R-03 depends on it)',
  'Complete the remaining export tests, then R-03 can start','Resolve the merge conflict with R-01 completed changes','参考 R-01 完成本条目的导出','等 R-03 合并后再完成',
  'Before the project moves to the next item, finish the R-02 tests','Move on to UTF-8','Move on to R-02',
  'Before the next backlog item, finish the R-02 export tests','Do not start the next backlog item until R-02 tests pass','完成本条目测试后再进入下一个条目','先修复导出，再开始下一个待办'])
  assert.equal(outcome(action),'project_in_progress',action);
 // Without the backlog's ids, only backlog wording counts.
 assert.equal(outcome('Move on to R-03',{}),'project_in_progress');
});
