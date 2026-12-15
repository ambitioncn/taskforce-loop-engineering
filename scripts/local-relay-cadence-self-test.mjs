import{test}from'node:test';import assert from'node:assert/strict';
import{mkdtemp,mkdir,writeFile,readFile,rm}from'node:fs/promises';import{tmpdir}from'node:os';import path from'node:path';
const core=await import(process.env.LOOP_TEST_CORE||'../lib/core.mjs');
async function fixture(t){const root=await mkdtemp(path.join(tmpdir(),'loop-relay-cadence-'));t.after(()=>rm(root,{recursive:true,force:true}));const put=async(f,v)=>{await mkdir(path.dirname(path.join(root,f)),{recursive:true});await writeFile(path.join(root,f),JSON.stringify(v))};
 await core.ensureQueueDirs(root,'q');await put('configs/loops/projects/p.json',{schemaVersion:1,project:'p',type:'web_app',goal:'Local project',queues:[{queue:'q',kind:'standard',autostart:true}],backlogSource:'backlog.json',terminalContract:'ledger.json'});
 const item={id:'A',title:'Local page',task:'Inspect local page',status:'ready',scope:'local_only',autoRun:true,externalActionsAllowed:false,humanGateRequired:false,dependsOn:[]};await put('backlog.json',{items:[item]});await put('ledger.json',{status:'in_progress'});
 const task={id:'native-relay',status:'queued',title:item.title,body:`[project-relay:p/A]\n${item.task}\nLocal-only project continuation: it authorizes no writes outside this workspace and does not satisfy project terminal acceptance.`,projectId:'p',backlogItemId:'A',enqueuedAt:new Date().toISOString(),source:{channel:'feishu',target:'owner',account:'default',message_id:'m'}};
 await put('runtime/loops/q/inbox/native-relay.json',task);await put('runtime/loops/q/scheduler/state.json',{nextRunAt:new Date(Date.now()+4*3600000).toISOString(),currentIntervalMs:4*3600000});return{root,put,item,task};}
const tick=(f,offset)=>core.queueSchedulerTick(f.root,{queue:'q',planOnly:true,nowMs:Date.parse(f.task.enqueuedAt)+offset,scheduler:{minIntervalMs:60000,jitterMs:0}});
test('native local relay shortens idle deadline but never pushes it out on heartbeat',async t=>{const f=await fixture(t);const first=await tick(f,20000);assert.equal(first.due,false);assert.equal(Date.parse(first.nextRunAt),Date.parse(f.task.enqueuedAt)+60000);const second=await tick(f,40000);assert.equal(second.nextRunAt,first.nextRunAt);assert.equal((await tick(f,61000)).due,true)});
for(const mode of ['changed-body','external','human','missing-source','dependency-pending','project-accepted'])test(mode+' does not accelerate',async t=>{const f=await fixture(t);if(mode==='changed-body'){f.task.body+='\nPublish';await f.put('runtime/loops/q/inbox/native-relay.json',f.task)}if(mode==='missing-source'){delete f.task.source.account;await f.put('runtime/loops/q/inbox/native-relay.json',f.task)}if(mode==='external')f.item.scope='external';if(mode==='human')f.item.humanGateRequired=true;if(mode==='dependency-pending')f.item.dependsOn=['unknown'];if(mode==='project-accepted')await f.put('ledger.json',{status:'accepted'});await f.put('backlog.json',{items:[f.item]});assert.equal((await tick(f,61000)).due,false)});

// Records the early wakeups cannot read leave the cadence as it was: the
// scheduler keeps running the queue (an item removed from the backlog, an
// edited project config).
test('an item removed from the backlog or a broken project config does not stop the scheduler',async t=>{
 const f=await fixture(t);
 await writeFile(path.join(f.root,'backlog.json'),JSON.stringify({items:[]}));
 const removed=await tick(f,20000);
 assert.ok(removed&&typeof removed.due==='boolean');
 await writeFile(path.join(f.root,'configs/loops/projects/p.json'),'{ broken');
 const broken=await tick(f,20000);
 assert.ok(broken&&typeof broken.due==='boolean');
 const run=await core.queueSchedulerTick(f.root,{queue:'q',dispatcher:'true',forceDue:true,quiet:true});
 assert.ok(run.executed,'the queued task still runs');
});
test('relay resume goes on when a closeout candidate has no judgement record',async t=>{
 const f=await fixture(t);
 await rm(path.join(f.root,'runtime/loops/q/inbox/native-relay.json'));
 await mkdir(path.join(f.root,'runtime/loops/q/failed'),{recursive:true});
 await writeFile(path.join(f.root,'runtime/loops/q/failed/t1.json'),JSON.stringify({...f.task,id:'t1',status:'needs_revision',runPath:'runtime/loops/q/runs/x.json'}));
 assert.equal(await core.projectRelayResume(f.root,{queue:'q',project:'p'}),null);
});

async function reviewFixture(t) {
 const f=await fixture(t); await rm(path.join(f.root,'runtime/loops/q/inbox/native-relay.json'));
 await writeFile(path.join(f.root,'proof.log'),'verified bytes');
 const s=await core.projectItemSubmit(f.root,{project:'p',item:'A',evidence:'proof.log',sourceChannel:'feishu',sourceTarget:'owner',sourceAccount:'default',sourceMessageId:'m'});
 const task=JSON.parse(await readFile(path.join(f.root,`runtime/loops/q/inbox/${s.reviewTaskId}.json`),'utf8'));
 return {...f,task,submission:s};
}
test('registered local independent review wakes at an absolute minimum deadline, not idle backoff',async t=>{
 const f=await reviewFixture(t);const a=await tick(f,20000);assert.equal(a.due,false);assert.equal(Date.parse(a.nextRunAt),Date.parse(f.task.enqueuedAt)+60000);
 assert.equal((await tick(f,40000)).nextRunAt,a.nextRunAt);assert.equal((await tick(f,61000)).due,true);
});
for(const mode of ['not-pending','wrong-task','wrong-sequence','changed-source','owner-tier'])test('review '+mode+' cannot accelerate',async t=>{
 const f=await reviewFixture(t);const file=f.submission.file;const state=JSON.parse(await readFile(path.join(f.root,file),'utf8'));
 if(mode==='not-pending')state.state='evidence_changed';if(mode==='wrong-task')state.submissions[0].reviewTask.taskId='other';if(mode==='owner-tier')state.submissions[0].tier='owner';
 if(mode==='wrong-sequence')f.task.itemReview.sequence=99;if(mode==='changed-source')f.task.source.target='other';
 await f.put(file,state);await f.put(`runtime/loops/q/inbox/${f.task.id}.json`,f.task);assert.equal((await tick(f,61000)).due,false);
});
