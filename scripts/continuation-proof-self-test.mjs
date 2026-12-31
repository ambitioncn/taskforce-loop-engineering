import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { inputDigest } from '../lib/business-outcomes.mjs';
import { checkCheckpointClocks } from '../lib/checkpoint-clocks.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, readFile, mkdir, readdir, truncate, utimes, rm, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { enqueueTask, runQueueOnce, queuePause, queueResume, queueStatus } from '../lib/core.mjs';
import { snapshotWork, filesChangedErrors, changedClaimedFiles, verifiedWait } from '../lib/continuation-progress.mjs';

async function fixture(t, body, request = 'Implement local stages', taskScope = 'scoped_task') {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-proof-')); t.after(() => rm(root, { recursive:true, force:true }));
  const worker = path.join(root,'worker.mjs');
  await writeFile(worker, `import {readFile,writeFile,mkdir,utimes,unlink} from 'node:fs/promises';
const s=JSON.parse(await readFile(process.env.LOOP_DEV_PLAN_FILE,'utf8')).checkpoint_schema;
${body}
await writeFile(process.env.LOOP_CHECKPOINTS_DIR+'/'+s.checkpoint_id+'.json',JSON.stringify({...s,loop_run_id:process.env.LOOP_RUN_ID,sequence:Number(s.checkpoint_id.slice(2)),created_at:new Date().toISOString(),summary:'verified stage',verification:['stage-specific evidence '+s.checkpoint_id],blockers:[],risks:[],...fields}));`);
  const {task}=await enqueueTask(root,{queue:'q',title:'local stages',task:request,taskScope});
  return {root,task,options:{queue:'q',dispatcher:`node '${worker}'`,checkpointPollMs:0,progressHeartbeatMs:0}};
}

test('annotated paths are rejected in the current run, not silently counted as idle',async t=>{
  const {root,options}=await fixture(t,`await writeFile('work.txt','real new content');const fields={status:'ready_for_acceptance',project_completion:'in_progress',files_changed:['work.txt (new content)']};`);
  const r=await runQueueOnce(root,options);
  assert.equal(r.status,'needs_revision');
  assert.match(JSON.stringify(r.run.acceptanceReviews),/files_changed|exact file path/);
});
test('new bound milestone acceptance is progress even without source edits',async t=>{
  const {root,options}=await fixture(t,`const fields={status:Number(s.checkpoint_id.slice(2))%2 ? 'in_progress':'ready_for_acceptance',project_completion:'in_progress',files_changed:[]};`);
  for(let i=0;i<4;i++){
    const r=await runQueueOnce(root,options);
    assert.equal(r.status,'project_in_progress',JSON.stringify(r.run?.finalJudgement));
  }
});
test('touch-only claimed files still stop after the idle budget',async t=>{
  const {root,options}=await fixture(t,`await utimes('work.txt',new Date(),new Date());const fields={status:'in_progress',files_changed:['work.txt']};`);
  await writeFile(path.join(root,'work.txt'),'unchanged');
  const statuses=[];for(let i=0;i<3;i++)statuses.push((await runQueueOnce(root,options)).status);
  assert.equal(statuses.at(-1),'ready_for_human_review',JSON.stringify(statuses));
});
test('configured non-git source observation proves real changes without worker claims',async t=>{
  const {root,options}=await fixture(t,`await mkdir('src',{recursive:true});await writeFile('src/code.js',s.checkpoint_id);const fields={status:'in_progress',files_changed:[]};`);
  options.progress={paths:['src']};
  for(let i=0;i<4;i++)assert.equal((await runQueueOnce(root,options)).status,'project_in_progress');
});
test('content observation ignores mtimes, detects deletion, and bounds incomplete input',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'proof-bytes-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'source.txt'),'before');
  const before=await snapshotWork(root);
  await utimes(path.join(root,'source.txt'),new Date(),new Date());
  assert.equal((await snapshotWork(root)).digest,before.digest);
  await rm(path.join(root,'source.txt'));
  const after=await snapshotWork(root);
  assert.deepEqual(changedClaimedFiles(root,['source.txt'],before,after),['source.txt']);
  assert.deepEqual(await filesChangedErrors({files_changed:['source.txt']},{root,before}),[]);
  assert.ok((await filesChangedErrors({files_changed:['source.txt (removed)']},{root,before})).length);
  await writeFile(path.join(root,'large.txt'),'12345');
  assert.equal((await snapshotWork(root,{maxBytes:2})).complete,false);
});
test('a wait is bound to the native receipt and finite deadline, never a self-reported process',()=>{
  const ticket={receipt:'runtime/proof.json'},status={status:'running',wait_verified:true,receipt:ticket.receipt,deadline_at:new Date(2000).toISOString(),policy_sha256:'a'};
  assert.ok(verifiedWait(ticket,status,1000));
  for(const bad of [{...status,wait_verified:false},{...status,receipt:'other'},{...status,status:'passed'},{...status,deadline_at:'bad'},{...status,deadline_at:new Date(999).toISOString()}])assert.equal(verifiedWait(ticket,bad,1000),null);
  assert.equal(verifiedWait({...ticket,deadline_at:new Date(999999).toISOString()},status,1000),null);
});


test('path preflight rejects prose, accepts real space/unicode names, and preserves legacy bytes',async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'proof-paths-'));t.after(()=>rm(root,{recursive:true,force:true}));
  const dir=path.join(root,'cp');await mkdir(dir);
  const old=JSON.stringify({task_id:'t',checkpoint_id:'cp1',loop_run_id:'old',sequence:1,created_at:'2025-01-01T00:00:00Z',files_changed:['old.ts （description）']});
  await writeFile(path.join(dir,'cp1.json'),old);await writeFile(path.join(root,'新 file (copy).ts'),'x');
  const now={task_id:'t',checkpoint_id:'cp2',loop_run_id:'new',sequence:2,created_at:new Date().toISOString(),files_changed:['新 file (copy).ts （explanation）']};
  await writeFile(path.join(dir,'cp2.json'),JSON.stringify(now));
  assert.equal((await checkCheckpointClocks(dir,'new',{root})).ok,false);
  now.files_changed=['新 file (copy).ts'];await writeFile(path.join(dir,'cp2.json'),JSON.stringify(now));
  assert.equal((await checkCheckpointClocks(dir,'new',{root})).ok,true);
  assert.equal(await readFile(path.join(dir,'cp1.json'),'utf8'),old);
});
test('git content fingerprints do not count touching a tracked file',async t=>{
  const {root,options}=await fixture(t,`await utimes('work.txt',new Date(),new Date());const fields={status:'in_progress',files_changed:['work.txt']};`);
  assert.equal(spawnSync('git',['init','-q',root]).status,0);
  await writeFile(path.join(root,'work.txt'),'unchanged');assert.equal(spawnSync('git',['-C',root,'add','work.txt']).status,0);
  const statuses=[];for(let i=0;i<3;i++)statuses.push((await runQueueOnce(root,options)).status);
  assert.equal(statuses.at(-1),'ready_for_human_review',JSON.stringify(statuses));
});
test('a native registered wait polls without a worker, permits other work, and wakes on failure/expiry',async t=>{
  const {root,options}=await fixture(t,`
await writeFile('calls',String(Number(await readFile('calls','utf8').catch(()=>0))+1));
const target=(await readFile('wait-target','utf8')).trim();
const ticket=JSON.parse(await readFile('ticket.json','utf8'));
const fields=process.env.LOOP_TASK_ID===target?{status:'in_progress',files_changed:[],verification_wait:ticket}:{status:'ready_for_acceptance',files_changed:[]};`);
  const entry=JSON.parse(await readFile(path.join(root,'runtime/loops/q/inbox',(await (await import('node:fs/promises')).readdir(path.join(root,'runtime/loops/q/inbox')))[0]),'utf8'));
  await writeFile(path.join(root,'wait-target'),entry.id);
  const bin=path.join(root,'bin');await mkdir(bin);await writeFile(path.join(bin,'systemctl'),'#!/bin/sh\nprintf "active\\n"\n');await chmod(path.join(bin,'systemctl'),0o700);
  const previous=process.env.PATH;process.env.PATH=bin+path.delimiter+previous;t.after(()=>{process.env.PATH=previous;});
  await writeFile(path.join(root,'suite.mjs'),'// registered validator');await writeFile(path.join(root,'source.txt'),'fixed input');
  const config={task_id:entry.id,argv:['node','suite.mjs'],cwd:'.',script:'suite.mjs',script_sha256:createHash('sha256').update('// registered validator').digest('hex'),batches:['unit'],inputs:['source.txt'],criteria:['result'],timeout_ms:60000};
  const configBytes=JSON.stringify(config);await mkdir(path.join(root,'configs/loops/verifications'),{recursive:true});await writeFile(path.join(root,'configs/loops/verifications',entry.id+'.json'),configBytes);
  const receiptPath='runtime/loops/verifications/'+entry.id+'/receipt.json';await mkdir(path.dirname(path.join(root,receiptPath)),{recursive:true});
  const receipt={task_id:entry.id,config_sha256:createHash('sha256').update(configBytes).digest('hex'),config,input_digest:await inputDigest(root,['source.txt','suite.mjs']),status:'running',unit:'loop-verify-test',started_at:new Date().toISOString(),deadline_at:new Date(Date.now()+60000).toISOString()};
  await writeFile(path.join(root,receiptPath),JSON.stringify(receipt));await writeFile(path.join(root,path.dirname(receiptPath),'latest.json'),JSON.stringify({receipt:receiptPath}));await writeFile(path.join(root,'ticket.json'),JSON.stringify({receipt:receiptPath}));
  const first=await runQueueOnce(root,options);assert.equal(first.status,'project_in_progress',JSON.stringify(first));
  await queuePause(root,'q');assert.equal((await runQueueOnce(root,options)).status,'paused');await queueResume(root,'q');
  for(let i=0;i<3;i++)assert.equal((await runQueueOnce(root,options)).status,'verification_wait');
  assert.equal(await readFile(path.join(root,'calls'),'utf8'),'1','no paid worker while the same receipt runs');
  const {supervisedStatus}=await import('../lib/supervised-verification.mjs');
  await writeFile(path.join(root,'source.txt'),'changed input');
  assert.equal((await supervisedStatus(root,entry.id)).wait_verified,false,'input changes revoke the wait proof');
  await writeFile(path.join(root,'source.txt'),'fixed input');
  await writeFile(path.join(root,'configs/loops/verifications',entry.id+'.json'),JSON.stringify({...config,timeout_ms:61000}));
  assert.equal((await supervisedStatus(root,entry.id)).wait_verified,false,'policy changes revoke the wait proof');
  await writeFile(path.join(root,'configs/loops/verifications',entry.id+'.json'),configBytes);
  assert.equal((await supervisedStatus(root,entry.id)).wait_verified,true);

  await enqueueTask(root,{queue:'q',title:'other',task:'Inspect another local item'});
  assert.equal((await runQueueOnce(root,options)).status,'completed','waiting head does not starve unrelated queued work');
  assert.equal(await readFile(path.join(root,'calls'),'utf8'),'2');
  const pending=JSON.parse(await readFile(path.join(root,'runtime/loops/q/inbox',entry.id+'.json'),'utf8'));
  assert.equal(pending.verificationWait.deadline_at,receipt.deadline_at,'ticks never extend the deadline');
  receipt.deadline_at=new Date(Date.now()-1).toISOString();await writeFile(path.join(root,receiptPath),JSON.stringify(receipt));
  await runQueueOnce(root,options);assert.equal(await readFile(path.join(root,'calls'),'utf8'),'3','expired receipt wakes worker without relaunching verification');
  assert.equal((await queueStatus(root,'q')).done,1,'expiry is not business acceptance');
});

test('omitting the run id cannot bypass current-file path validation',async t=>{
  const {root,options}=await fixture(t,`await writeFile('work.txt','new');const fields={loop_run_id:undefined,status:'ready_for_acceptance',project_completion:'in_progress',files_changed:['work.txt （description）']};`);
  assert.equal((await runQueueOnce(root,options)).status,'needs_revision');
});
test('operator observation roots survive local config merging; invalid budgets fail before dispatch',async t=>{
  const {loadQueueConfig}=await import('../lib/core.mjs');
  const root=await mkdtemp(path.join(tmpdir(),'proof-config-'));t.after(()=>rm(root,{recursive:true,force:true}));
  await writeFile(path.join(root,'q.json'),JSON.stringify({queue:'q'}));
  await writeFile(path.join(root,'q.local.json'),JSON.stringify({progress:{paths:['src'],maxFiles:100}}));
  assert.deepEqual((await loadQueueConfig(root,'q.json')).progress,{paths:['src'],maxFiles:100});
  await writeFile(path.join(root,'q.local.json'),JSON.stringify({progress:{paths:['src'],maxFiles:0}}));
  await assert.rejects(loadQueueConfig(root,'q.json'),/invalid bounded progress.maxFiles/);
});

test('incomplete registered observation stops before starting a worker instead of inventing an empty diff',async t=>{
  const {root,options}=await fixture(t,`await writeFile('was-run','yes');const fields={status:'in_progress',files_changed:[]};`);
  await mkdir(path.join(root,'src'));await writeFile(path.join(root,'src/large.js'),'too large');
  options.progress={paths:['src'],maxBytes:1};
  const r=await runQueueOnce(root,options);
  assert.equal(r.status,'progress_unobservable',JSON.stringify(r));
  await assert.rejects(readFile(path.join(root,'was-run')),e=>e.code==='ENOENT');
  // No task is taken (or failed): it waits in the inbox until the config is fixed.
  assert.equal((await queueStatus(root,'q')).queued,1);
  assert.equal((await queueStatus(root,'q')).failed??0,0);
});

test('without configured paths, a large workspace still dispatches: git looks only at changed files, elsewhere unknown is not failure', async t => {
  const { truncate, readdir } = await import('node:fs/promises');
  // git: a big ignored folder (a virtualenv) is not read at all.
  {
    const { root, options } = await fixture(t, `await writeFile('was-run','yes');const fields={status:'in_progress',files_changed:[]};`);
    assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
    await mkdir(path.join(root, '.venv')); await writeFile(path.join(root, '.gitignore'), '.venv\n');
    await writeFile(path.join(root, '.venv/big.bin'), ''); await truncate(path.join(root, '.venv/big.bin'), 140 * 1024 * 1024);
    const r = await runQueueOnce(root, options);
    assert.notEqual(r.status, 'runtime_error', JSON.stringify(r.error ?? r.status));
    assert.equal(await readFile(path.join(root, 'was-run'), 'utf8'), 'yes');
  }
  // Not git and too large to observe: the run goes ahead; the snapshot is unknown.
  {
    const { root, options } = await fixture(t, `await writeFile('was-run','yes');const fields={status:'in_progress',files_changed:[]};`);
    await writeFile(path.join(root, 'big.bin'), ''); await truncate(path.join(root, 'big.bin'), 40 * 1024 * 1024);
    const r = await runQueueOnce(root, options);
    assert.notEqual(r.status, 'runtime_error', JSON.stringify(r.error ?? r.status));
    assert.equal(await readFile(path.join(root, 'was-run'), 'utf8'), 'yes');
    // The before-snapshot is removed when the run ends.
    const taskDirs = await readdir(path.join(root, 'runtime/loops/q/tasks'));
    for (const dir of taskDirs) assert.ok(!(await readdir(path.join(root, 'runtime/loops/q/tasks', dir))).some((name) => name.endsWith('.work-before.json')));
  }
});

test('LOOP_ROOT stays the workspace root; the observed folder is LOOP_WORK_ROOT', async t => {
  const { root, options } = await fixture(t, `await writeFile('env.json',JSON.stringify({root:process.env.LOOP_ROOT,work:process.env.LOOP_WORK_ROOT,snap:process.env.LOOP_WORK_SNAPSHOT_FILE}));const fields={status:'in_progress',files_changed:[]};`);
  await runQueueOnce(root, options);
  const env = JSON.parse(await readFile(path.join(root, 'env.json'), 'utf8'));
  assert.equal(env.root, root);
  assert.equal(env.work, root);
  assert.ok(env.snap);
});

test('acceptance review fails annotated paths but only notes a plain path that does not resolve', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'proof-lenient-')); t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(await filesChangedErrors({ files_changed: ['src/app.js'] }, { root, strict: false }), []);
  assert.equal((await filesChangedErrors({ files_changed: ['src/app.js'] }, { root })).length, 1, 'the worker preflight still asks for exact paths');
  assert.equal((await filesChangedErrors({ files_changed: ['src/app.js (new)'] }, { root, strict: false })).length, 1);
  assert.equal((await filesChangedErrors({ files_changed: 'src/app.js' }, { root, strict: false })).length, 1);
});

test('claims the observation cannot see count as before: ignored output, another repository', async t => {
  const elsewhere = await mkdtemp(path.join(tmpdir(), 'proof-elsewhere-')); t.after(() => rm(elsewhere, { recursive: true, force: true }));
  const { root, options } = await fixture(t, `await mkdir('dist',{recursive:true});await writeFile('dist/out.js',s.checkpoint_id);await writeFile(${JSON.stringify(elsewhere)}+'/part.js',s.checkpoint_id);const fields={status:'in_progress',files_changed:['dist/out.js',${JSON.stringify(elsewhere)}+'/part.js']};`);
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  await writeFile(path.join(root, '.gitignore'), 'dist\nworker.mjs\n');
  for (let i = 0; i < 4; i++) assert.equal((await runQueueOnce(root, options)).status, 'project_in_progress');
});

test('deleting a clean tracked file is a proven deletion in git', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'proof-delete-')); t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => spawnSync('git', ['-C', root, ...args]);
  git('init', '-q'); await writeFile(path.join(root, 'old.js'), 'x');
  git('add', 'old.js'); git('-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-qm', 'init');
  const { observeWork } = await import('../lib/continuation-progress.mjs');
  const before = await observeWork(root);
  await rm(path.join(root, 'old.js'));
  assert.deepEqual(await filesChangedErrors({ files_changed: ['old.js'] }, { root, before }), []);
  assert.equal((await filesChangedErrors({ files_changed: ['never.js'] }, { root, before })).length, 1);
});

test('a workspace reached through a symlink still judges touched files by content', async t => {
  const { symlink } = await import('node:fs/promises');
  const { observeWork, claimedChanges } = await import('../lib/continuation-progress.mjs');
  const real = await mkdtemp(path.join(tmpdir(), 'proof-real-')); t.after(() => rm(real, { recursive: true, force: true }));
  const link = real + '-link'; await symlink(real, link); t.after(() => rm(link, { force: true }));
  const git = (...args) => spawnSync('git', ['-C', real, ...args]);
  git('init', '-q'); await writeFile(path.join(real, 'a.js'), 'x'); git('add', 'a.js'); git('-c', 'user.email=t@e', '-c', 'user.name=t', 'commit', '-qm', 'i');
  const before = await observeWork(link);
  await utimes(path.join(link, 'a.js'), new Date(), new Date());
  const after = await observeWork(link);
  assert.deepEqual(await claimedChanges(link, ['a.js'], before, after, { runStartedMs: 0 }), [], 'a touch is not a change');
  await writeFile(path.join(link, 'a.js'), 'y');
  assert.deepEqual(await claimedChanges(link, ['a.js'], before, await observeWork(link), { runStartedMs: 0 }), ['a.js']);
});

test('the scheduler reports why no task was taken for unobservable configured paths', async t => {
  const { queueSchedulerTick } = await import('../lib/core.mjs');
  const { root, options } = await fixture(t, `const fields={status:'in_progress',files_changed:[]};`);
  await mkdir(path.join(root, 'src')); await writeFile(path.join(root, 'src/large.js'), 'too large');
  const tick = await queueSchedulerTick(root, { ...options, progress: { paths: ['src'], maxBytes: 1 }, forceDue: true });
  assert.equal(tick.run?.status, 'progress_unobservable');
  assert.equal(tick.outcomeGroup ?? tick.decision?.group ?? 'failure', 'failure');
  assert.match(JSON.stringify(tick), /progress\.paths cannot be observed/);
});

test('with worktrees, unobservable configured paths pause the queue after one task, keeping the rest queued', async t => {
  const { realpath } = await import('node:fs/promises');
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'proof-wt-'))); t.after(() => rm(root, { recursive: true, force: true }));
  const g = (...a) => spawnSync('git', ['-C', root, '-c', 'user.email=a@b', '-c', 'user.name=a', ...a]);
  await mkdir(path.join(root, 'src')); await writeFile(path.join(root, 'src/a.js'), 'tracked content that is too big');
  await writeFile(path.join(root, 'worker.mjs'), 'process.exit(0)'); await writeFile(path.join(root, '.gitignore'), 'runtime/\n');
  g('init', '-q'); g('add', '.'); g('commit', '-qm', 'i');
  for (const n of [1, 2, 3]) await enqueueTask(root, { queue: 'q', title: 't' + n, task: 'do ' + n, taskScope: 'scoped_task' });
  const options = { queue: 'q', dispatcher: `node '${root}/worker.mjs'`, checkpointPollMs: 0, progressHeartbeatMs: 0, worktree: { enabled: true }, progress: { paths: ['src'], maxBytes: 1 } };
  for (let i = 0; i < 3; i++) await runQueueOnce(root, options);
  const status = await queueStatus(root, 'q');
  assert.equal(status.failed, 1); assert.equal(status.queued, 2); assert.ok(status.paused);
  assert.match(status.pauseReason ?? '', /progress\.paths cannot be observed/);
  // The failed task's notice says the queue is paused and what to do.
  const failedFile = (await (await import('node:fs/promises')).readdir(path.join(root, 'runtime/loops/q/failed'))).find((n) => n.endsWith('.json'));
  const failedTask = JSON.parse(await readFile(path.join(root, 'runtime/loops/q/failed', failedFile), 'utf8'));
  assert.match(failedTask.queuePausedReason ?? '', /progress\.paths cannot be observed/);
  // The scheduler's paused tick carries the reason.
  const { queueSchedulerTick } = await import('../lib/core.mjs');
  assert.match(JSON.stringify((await queueSchedulerTick(root, { ...options, forceDue: true })).reasons), /progress\.paths cannot be observed/);
});

test('symlinked operator paths and deleted folders resolve like claims', async t => {
  const { symlink, realpath } = await import('node:fs/promises');
  const { snapshotWork, claimedChanges } = await import('../lib/continuation-progress.mjs');
  const real = await realpath(await mkdtemp(path.join(tmpdir(), 'proof-linkws-'))); t.after(() => rm(real, { recursive: true, force: true }));
  const link = real + '-l'; await symlink(real, link); t.after(() => rm(link, { force: true }));
  await mkdir(path.join(real, 'src/sub'), { recursive: true });
  await writeFile(path.join(real, 'src/a.js'), 'a'); await writeFile(path.join(real, 'src/sub/x.js'), 'x');
  const opts = { paths: [path.join(link, 'src')] };
  const before = await snapshotWork(link, opts);
  await utimes(path.join(real, 'src/a.js'), new Date(), new Date());
  await rm(path.join(real, 'src/sub'), { recursive: true });
  const after = await snapshotWork(link, opts);
  assert.deepEqual(await claimedChanges(link, ['src/a.js', 'src/sub/x.js'], before, after, { runStartedMs: 0 }), ['src/sub/x.js'], 'a touch is not a change; a deleted folder is');
  assert.deepEqual(await filesChangedErrors({ files_changed: ['src/sub/x.js'] }, { root: link, before }), []);
});

test('in a worktree under runtime/, claimed files are work (the loop runtime itself is not)', async t => {
  const { claimedChanges } = await import('../lib/continuation-progress.mjs');
  const root = await mkdtemp(path.join(tmpdir(), 'proof-wtclaim-')); t.after(() => rm(root, { recursive: true, force: true }));
  const work = path.join(root, 'runtime/loops/q/worktrees/t1');
  await mkdir(path.join(work, 'dist'), { recursive: true }); await writeFile(path.join(work, 'dist/out.js'), 'new');
  await mkdir(path.join(root, 'runtime/loops/q/tasks'), { recursive: true }); await writeFile(path.join(root, 'runtime/loops/q/tasks/cp.json'), '{}');
  const changed = await claimedChanges(work, ['dist/out.js', path.join(root, 'runtime/loops/q/tasks/cp.json')], null, null, { runStartedMs: 0, runtimeDir: path.join(root, 'runtime'), workRoot: work });
  assert.deepEqual(changed, ['dist/out.js']);
});

test('a fresh worktree checkout is not the worker\'s change; a relative symlinked progress path matches claims', async t => {
  const { symlink, realpath } = await import('node:fs/promises');
  const { claimedChanges, snapshotWork } = await import('../lib/continuation-progress.mjs');
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'proof-fresh-'))); t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, 'README.md'), 'checked out');
  const observedFromMs = Date.now() + 5000; // the worktree was ready after the checkout
  assert.deepEqual(await claimedChanges(root, ['README.md'], null, null, { runStartedMs: observedFromMs }), []);
  await mkdir(path.join(root, 'pkg/src'), { recursive: true }); await writeFile(path.join(root, 'pkg/src/a.js'), 'a');
  await symlink(path.join(root, 'pkg'), path.join(root, 'app'));
  const before = await snapshotWork(root, { paths: ['app/src'] });
  await utimes(path.join(root, 'pkg/src/a.js'), new Date(), new Date());
  const after = await snapshotWork(root, { paths: ['app/src'] });
  assert.deepEqual(await claimedChanges(root, ['app/src/a.js'], before, after, { runStartedMs: 0 }), [], 'a touch is not a change');
});

test('ignored claims count actual edits, not recent writes, touches or identical rewrites', async t => {
  const { observeWork, claimedChanges } = await import('../lib/continuation-progress.mjs');
  const { utimes } = await import('node:fs/promises');
  const root = await mkdtemp(path.join(tmpdir(), 'ignored-claim-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  const file = path.join(root, 'work.txt');
  await writeFile(path.join(root, '.gitignore'), 'work.txt\n');
  await writeFile(file, 'one');
  const before = await observeWork(root);
  const changes = async () => {
    const after = await observeWork(root);
    assert.equal(before.digest, after.digest);
    return claimedChanges(root, ['work.txt'], before, after, { runStartedMs: 0 });
  };
  assert.deepEqual(await changes(), []);
  await utimes(file, new Date(), new Date());
  assert.deepEqual(await changes(), []);
  await writeFile(file, 'one');
  assert.deepEqual(await changes(), []);
  await writeFile(file, 'two');
  assert.deepEqual(await changes(), ['work.txt']);
});

test('oversize ignored file cannot turn identical rewrites into progress', async t => {
  const { observeWork, claimedChanges } = await import('../lib/continuation-progress.mjs');
  const { truncate } = await import('node:fs/promises');
  const root = await mkdtemp(path.join(tmpdir(), 'ignored-large-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
  await writeFile(path.join(root, '.gitignore'), '*.out\n');
  const big = path.join(root, 'big.out'), small = path.join(root, 'small.out');
  await writeFile(big, '');
  await truncate(big, 33 * 1024 * 1024);
  await writeFile(small, 'a');
  const before = await observeWork(root);
  const changes = async () => claimedChanges(root, ['big.out', 'small.out'], before, await observeWork(root), { runStartedMs: 0 });
  await writeFile(small, 'a');
  assert.deepEqual(await changes(), []);
  await writeFile(small, 'b');
  assert.deepEqual(await changes(), ['small.out']);
});

test('ready checkpoints require meaningful evidence in every entry', async t => {
  for (const verification of [['   '], [null], [{}], [{command:'test',outcome:'failed'}], [{command:' ',result:'passed'}], ['passed', false]]) {
    const {root,options}=await fixture(t,`const fields={status:'ready_for_acceptance',verification:${JSON.stringify(verification)}};`);
    const result=await runQueueOnce(root,options);
    assert.equal(result.status,'needs_revision');
    assert.match(JSON.stringify(result.run.acceptanceReviews),/verification_evidence/);
  }
});

test('a claimed delivery needs runner evidence, including after acceptance refresh', async t => {
  const {refreshTaskAcceptance,taskRuntimeDirFor}=await import('../lib/core.mjs');
  for (const mode of ['missing','unchanged','rewrite','changed','new','deleted']) {
    const {root,task,options}=await fixture(t,`
      const mode='${mode}';
      if (mode==='deleted') await unlink('output');
      if (['rewrite','changed','new'].includes(mode)) await writeFile('output',mode==='rewrite'?'old':'new');
      const fields={status:'ready_for_acceptance',files_changed:['output'],verification:['test -f output passed']};`);
    if (!['missing','new'].includes(mode)) await writeFile(path.join(root,'output'),'old');
    const result=await runQueueOnce(root,options);
    if (['missing','unchanged','rewrite'].includes(mode)) {
      assert.equal(result.status,'needs_revision',mode);
      assert.match(JSON.stringify(result.run.acceptanceReviews),/files_changed/);
      const later=new Date(Date.now()+2000);
      await utimes(path.join(taskRuntimeDirFor(root,'q',task.id),'dev_plan.json'),later,later);
      const refreshed=await refreshTaskAcceptance(root,{queue:'q',taskId:task.id});
      assert.equal(refreshed.status,'needs_revision');
    } else assert.equal(result.run.acceptanceReviews.accepted,1,mode);
  }
});

test('a rewritten checkpoint is checked again even under its previous filename without a run id', async t => {
  const { queueRequeue } = await import('../lib/core.mjs');
  const { root, task, options } = await fixture(t, `
    const fields = { status:'ready_for_acceptance', files_changed:[], loop_run_id:undefined };
    if (s.checkpoint_id !== 'cp1') {
      const file = process.env.LOOP_CHECKPOINTS_DIR + '/cp1.json';
      const old = JSON.parse(await readFile(file));
      await writeFile(file, JSON.stringify({ ...old, summary:'rechecked' }));
      process.exit(0);
    }`, 'Required-File: missing.txt');
  assert.equal((await runQueueOnce(root, options)).status, 'needs_revision');
  await queueRequeue(root, 'q', task.id);
  const retry = await runQueueOnce(root, options);
  assert.equal(retry.status, 'needs_revision');
  assert.match(JSON.stringify(retry.run.acceptanceReviews), /Required file missing/);
});

test('refresh rechecks required files even when checkpoint and plan timestamps are unchanged', async t => {
  const { refreshTaskAcceptance } = await import('../lib/core.mjs');
  const { root, task, options } = await fixture(t, `await writeFile('C++.txt','ok');
    const fields = { status:'ready_for_acceptance', files_changed:[] };`, 'Required-File: C++.txt containing ok.');
  assert.equal((await runQueueOnce(root, options)).status, 'completed');
  const refresh = () => refreshTaskAcceptance(root, {queue:'q', taskId:task.id});
  await writeFile(path.join(root, 'C++.txt'), 'bad');
  assert.equal((await refresh()).status, 'needs_revision');
  await writeFile(path.join(root, 'C++.txt'), 'ok');
  assert.equal((await refresh()).status, 'completed');
  await rm(path.join(root, 'C++.txt'));
  assert.equal((await refresh()).status, 'needs_revision');
});

for (const [scenario, worker, status, subdir] of [
  ['failed dispatch', 'process.exitCode = 1;', 'failed', 'failed'],
  ['runtime interruption', 'console.error(JSON.stringify({kind:"incomplete_turn"}));', 'runtime_interrupted', 'inbox'],
  ['permission blocker', 'console.error("Permission denied"); process.exitCode = 1;', 'needs_human_input', 'failed'],
  ['operator requeue', '', 'completed', 'inbox'],
  ['human approval', '', 'ready_for_human_review', 'done'],
  ['normal completion', '', 'completed', 'done']
]) test('unchanged delivery preserves ' + scenario + ' on refresh', async t => {
  const { queueRequeue, queueHumanDecision, refreshTaskAcceptance } = await import('../lib/core.mjs');
  const { root, task, options } = await fixture(t, `
    await writeFile('report.txt', 'ok');
    ${worker}
    const fields = { status:'ready_for_acceptance', files_changed:[] };`, 'Required-File: report.txt');
  if (scenario === 'human approval') options.requiresHumanGate = true;
  assert.equal((await runQueueOnce(root, options)).status, status);
  if (scenario === 'operator requeue') await queueRequeue(root, 'q', task.id, { from:'done' });
  if (scenario === 'human approval') await queueHumanDecision(root, 'q', task.id, { decision:'approve' });

  const file = path.join(root, 'runtime/loops/q', subdir, task.id + '.json');
  const before = JSON.parse(await readFile(file));
  const refresh = () => refreshTaskAcceptance(root, { queue:'q', taskId:task.id });
  for (let i = 0; i < 2; i++) {
    await refresh();
    const after = JSON.parse(await readFile(file));
    assert.equal(after.status, before.status);
    assert.equal(after.requeueGeneration, before.requeueGeneration);
    assert.equal(after.humanApprovedAt, before.humanApprovedAt);
  }
  if (scenario === 'human approval') {
    await rm(path.join(root, 'report.txt'));
    assert.equal((await refresh()).status, 'needs_revision');
  }
});

for (const [init, changed] of [[false, false], [true, false], [true, true]]) {
  test(`first delivery with git init=${init} requires a content change (changed=${changed})`, async t => {
    const { root, options } = await fixture(t, `
      if (${init}) (await import('node:child_process')).execFileSync('git', ['init', '-q']);
      if (${changed}) await writeFile('summary.txt', 'ok revised');
      const fields = { status:'ready_for_acceptance', files_changed:[] };`, 'create file summary.txt containing ok.');
    await writeFile(path.join(root, 'summary.txt'), 'ok');
    const result = await runQueueOnce(root, options);
    if (init) await readFile(path.join(root, '.git/HEAD'));
    assert.equal(result.status, changed ? 'completed' : 'needs_revision');
    if (!changed) assert.match(JSON.stringify(result.run.acceptanceReviews), /no observed change/);
  });
}

for (const declared of [false, true]) {
  test(`refresh rejects added file claims after an initially ${declared ? 'nonempty' : 'empty'} list`, async t => {
    const { refreshTaskAcceptance, taskRuntimeDirFor } = await import('../lib/core.mjs');
    const { root, task, options } = await fixture(t, `
      if (${declared}) await writeFile('real.txt', 'ok');
      const fields = { status:'ready_for_acceptance', files_changed:${declared} ? ['real.txt'] : [] };`, 'Check the local result.');
    assert.equal((await runQueueOnce(root, options)).status, 'completed');
    const file = path.join(taskRuntimeDirFor(root, 'q', task.id), 'checkpoints/cp1.json');
    const checkpoint = JSON.parse(await readFile(file));
    checkpoint.files_changed.push('never-created.txt');
    await writeFile(file, JSON.stringify(checkpoint));
    const later = new Date(Date.now() + 2000);
    await utimes(file, later, later);
    const result = await refreshTaskAcceptance(root, { queue:'q', taskId:task.id });
    assert.equal(result.status, 'needs_revision');
  });
}

async function reviewableDelivery(t, worker = '', requiresHumanGate = false) {
  const { queueRequeue, queueHumanDecision, refreshTaskAcceptance, taskRuntimeDirFor } = await import('../lib/core.mjs');
  const { root, task, options } = await fixture(t, `
    await writeFile('report.txt', 'ok');
    ${worker}
    const fields = { status:'ready_for_acceptance', files_changed:[] };`, 'Required-File: report.txt');
  const initial = await runQueueOnce(root, { ...options, requiresHumanGate });
  return {
    root, options: { ...options, requiresHumanGate }, initial: initial.status,
    dir: taskRuntimeDirFor(root, 'q', task.id),
    output: path.join(root, 'report.txt'),
    refresh: () => refreshTaskAcceptance(root, { queue:'q', taskId:task.id }),
    approve: () => queueHumanDecision(root, 'q', task.id, { decision:'approve' }),
    requeue: () => queueRequeue(root, 'q', task.id, { from:'done' }),
    state: async subdir => JSON.parse(await readFile(path.join(root, 'runtime/loops/q', subdir, task.id + '.json')))
  };
}

// ccce421 stored checkpoint digests in the run but had neither a plan
// digest nor a separate snapshot of execution constraints. Replaying that
// shape keeps migration tests runnable without an old checkout or Git.
async function legacyApproval(t) {
  const x = await reviewableDelivery(t, '', true);
  const { artifact } = await x.approve();
  delete artifact.evidence_digest;
  delete artifact.delivery_digests;
  delete artifact.run_path;
  await writeFile(path.join(x.dir, 'human_review_decision.json'), JSON.stringify(artifact));
  const judgement = path.join(x.dir, 'final_judgement.json');
  const { evidence_digest, delivery_digests, ...legacy } = JSON.parse(await readFile(judgement));
  const runFile = path.join(x.root, (await x.state('done')).runPath);
  const run = JSON.parse(await readFile(runFile));
  const { path: file, generatedBy, outcome, requiresHumanGate, reasons, nextActions } = run.finalJudgement;
  run.finalJudgement = { path: file, generatedBy, outcome, requiresHumanGate, reasons, nextActions };
  await writeFile(runFile, JSON.stringify(run));
  await writeFile(judgement, JSON.stringify(legacy));
  return { ...x, artifact };
}

for (const legacy of [true, false]) test('preserve an unchanged approval across refresh: ' + (legacy ? 'ccce421' : 'current'), async t => {
  const x = legacy ? await legacyApproval(t) : await reviewableDelivery(t, '', true);
  // An old receipt cannot establish the bytes the reviewer saw.
  if (legacy) assert.equal((await x.refresh()).status, 'ready_for_human_review');
  const artifact = (await x.approve()).artifact;
  for (let i = 0; i < 2; i++) {
    assert.equal((await x.refresh()).status, 'completed');
    assert.equal((await x.state('done')).humanApprovedAt, artifact.created_at);
    assert.deepEqual(JSON.parse(await readFile(path.join(x.dir, 'human_review_decision.json'))), artifact);
    assert.ok(JSON.parse(await readFile(path.join(x.dir, 'final_judgement.json'))).evidence_digest);
  }
});

test('a stopped batch retains its approval when the judgement is rebuilt', async t => {
  const { queueHumanDecision, refreshTaskAcceptance, taskRuntimeDirFor } = await import('../lib/core.mjs');
  const { root, task, options } = await fixture(t, `
    const fields = { status:'in_progress', files_changed:[], next_action:'keep working' };`, 'Check the local result.');
  const statuses = [];
  for (let i = 0; i < 3; i++) statuses.push((await runQueueOnce(root, options)).status);
  assert.equal(statuses.at(-1), 'ready_for_human_review');
  const { artifact } = await queueHumanDecision(root, 'q', task.id, { decision:'approve' });
  const done = JSON.parse(await readFile(path.join(root, 'runtime/loops/q/done', task.id + '.json')));
  const judgement = path.join(taskRuntimeDirFor(root, 'q', task.id), 'final_judgement.json');
  assert.equal(artifact.run_path, done.runPath);
  assert.equal(artifact.evidence_digest, JSON.parse(await readFile(judgement)).evidence_digest);
  await rm(judgement);
  assert.equal((await refreshTaskAcceptance(root, { queue:'q', taskId:task.id })).status, 'completed');
});

for (const loss of [true, false]) for (const revert of [true, false]) {
  test(`approval binds the corrected checkpoint, lost judgement=${loss}, rollback=${revert}`, async t => {
    const x = await reviewableDelivery(t, '', true);
    const file = path.join(x.dir, 'checkpoints/cp1.json');
    const judgement = path.join(x.dir, 'final_judgement.json');
    const original = await readFile(file);
    await writeFile(file, JSON.stringify({ ...JSON.parse(original), summary:'corrected delivery' }));
    const { artifact } = await x.approve();
    if (loss) await rm(judgement);
    if (revert) await writeFile(file, original);
    assert.equal((await x.refresh()).status, revert ? 'ready_for_human_review' : 'completed');
    assert.equal((await x.state(revert ? 'failed' : 'done')).humanApprovedAt, revert ? undefined : artifact.created_at);
  });
}

for (const legacy of [true, false]) test('new manual check invalidates approval, legacy=' + legacy, async t => {
  const x = legacy ? await legacyApproval(t) : await reviewableDelivery(t, '', true);
  if (!legacy) await x.approve();
  const file = path.join(x.dir, 'acceptance_plan.json');
  const plan = JSON.parse(await readFile(file));
  plan.manual_review.push('Obtain additional owner sign-off on report changes.');
  await writeFile(file, JSON.stringify(plan));
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  assert.equal((await x.state('failed')).humanApprovedAt, undefined);
});

for (const required of [false, true]) test('settings review cannot approve failed verification, required file=' + required, async t => {
  const { queueHumanDecision, taskRuntimeDirFor } = await import('../lib/core.mjs');
  const { root, task, options } = await fixture(t, `
    await writeFile('report.txt', 'ok');
    await mkdir('configs/loops/queues', { recursive:true });
    await writeFile('configs/loops/queues/q.json', JSON.stringify({retry:{maxIdleContinuations:2}}));
    const fields = { status:'ready_for_acceptance', files_changed:[], verification:['npm test: 1 failed'] };`,
    required ? 'Required-File: report.txt' : 'Check the local result.');
  await runQueueOnce(root, options);
  const file = path.join(taskRuntimeDirFor(root, 'q', task.id), 'final_judgement.json');
  const judge = JSON.parse(await readFile(file));
  assert.ok(judge.integrity_issues.length);
  assert.equal(judge.coverage.revise, 1);
  await assert.rejects(queueHumanDecision(root, 'q', task.id, { decision:'approve' }), /Cannot approve/);
  assert.equal(JSON.parse(await readFile(file)).outcome, 'needs_revision');
});

for (const addGate of [true, false]) test('ordinary approval after a checkpoint edit, new authorization=' + addGate, async t => {
  const x = await reviewableDelivery(t, '', true);
  const file = path.join(x.dir, 'checkpoints/cp1.json');
  const gate = { action:'deploy to production', required_authority:'owner approval', authorization_state:'missing', needed_when:'now' };
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file)), summary:'edited', deferred_gates:addGate ? [gate] : [] }));
  if (addGate) {
    await assert.rejects(x.approve(), /Cannot approve/);
    assert.equal((await x.state('failed')).waitingOnAuthorization, true);
  } else {
    await x.approve();
    assert.equal((await x.state('done')).status, 'completed');
  }
  const judge = JSON.parse(await readFile(path.join(x.dir, 'final_judgement.json')));
  assert.equal(judge.coverage.deferred_gates, Number(addGate));
});

test('upgrade does not carry an old approval across a changed checkpoint', async t => {
  const x = await legacyApproval(t);
  const file = path.join(x.dir, 'checkpoints/cp1.json');
  await writeFile(file, JSON.stringify({ ...JSON.parse(await readFile(file)), summary:'edited after approval' }));
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  assert.equal((await x.state('failed')).humanApprovedAt, undefined);
  await x.approve();
  assert.equal((await x.state('done')).status, 'completed');
});

for (const [fault, status] of [
  ['process.exitCode = 1;', 'failed'],
  ['console.error("Permission denied"); process.exitCode = 1;', 'needs_human_input']
]) test('missing judgement cannot erase dispatch status ' + status, async t => {
  const x = await reviewableDelivery(t, fault);
  assert.equal(x.initial, status);
  await rm(path.join(x.dir, 'final_judgement.json'));
  await assert.rejects(x.approve(), /Cannot approve/);
  await x.refresh();
  assert.equal((await x.state('failed')).status, status);
  await assert.rejects(readFile(path.join(x.dir, 'human_review_decision.json')), { code:'ENOENT' });
});

test('losing the final checkpoint and output invalidates completion', async t => {
  const x = await reviewableDelivery(t);
  assert.equal(x.initial, 'completed');
  await rm(path.join(x.dir, 'checkpoints/cp1.json'));
  await rm(x.output);
  assert.equal((await x.refresh()).status, 'needs_revision');
  await assert.rejects(x.approve(), /Cannot approve/);
  assert.equal((await x.state('failed')).status, 'needs_revision');
});

test('restoring the file preserves the separate review of a queue settings change', async t => {
  const x = await reviewableDelivery(t, `
    await mkdir('configs/loops/queues', { recursive:true });
    await writeFile('configs/loops/queues/q.json', JSON.stringify({retry:{maxIdleContinuations:2}}));`);
  const judgement = async () => JSON.parse(await readFile(path.join(x.dir, 'final_judgement.json')));
  assert.equal(x.initial, 'ready_for_human_review');
  const issues = (await judgement()).integrity_issues;
  assert.ok(issues.length);
  await rm(x.output);
  assert.equal((await x.refresh()).status, 'needs_revision');
  await assert.rejects(x.approve(), /Cannot approve/);
  await writeFile(x.output, 'ok');
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  assert.deepEqual((await judgement()).integrity_issues, issues);
  await x.approve();
  assert.equal((await x.state('done')).status, 'completed');
});

test('full lifecycle: upgrade, lose evidence, restore, approve, requeue and run again', async t => {
  const x = await legacyApproval(t);
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  await x.approve();
  assert.equal((await x.refresh()).status, 'completed');
  const file = path.join(x.dir, 'checkpoints/cp1.json');
  const saved = await readFile(file);
  await rm(file);
  assert.equal((await x.refresh()).status, 'needs_revision');
  await assert.rejects(x.approve(), /Cannot approve/);
  await writeFile(file, saved);
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  await x.approve();
  const previous = await x.state('done');
  await x.requeue();
  await x.refresh();
  assert.equal((await x.state('inbox')).status, 'queued');
  await assert.rejects(x.approve(), /queued to run again/);
  const rerun = await runQueueOnce(x.root, x.options);
  assert.equal(rerun.status, 'ready_for_human_review');
  await x.approve();
  const latest = await x.state('done');
  assert.notEqual(latest.runPath, previous.runPath);
  assert.equal((await x.refresh()).status, 'completed');
});

for (const [text, passed] of [
  ['passed: 12 failed: 0', true], ['pass 2 fail 0', true], ['tests: 8 errors: 0', true],
  ['pass 2, fail 0', true], ['1 failed 0 skipped', false], ['12 passed 0 failed', true],
  ['0 failed 1 error', false], ['npm test: 0 failed, 1 error', false],
  ['exit 1 passed 0 failed', false], ['passed: 12 failed: 1', false]
]) test('mixed verification counters: ' + text, async t => {
  const { root, options } = await fixture(t, `
    const fields = { status:'ready_for_acceptance', verification:[${JSON.stringify(text)}], files_changed:[] };`, 'Check the local result.');
  assert.equal((await runQueueOnce(root, options)).status, passed ? 'completed' : 'needs_revision');
});

for (const [report, ok] of [
  ['1 fail 0 skipped', false], ['1 fail 0 errors', false], ['pass 2 fail 0', true],
  ['1 failed 0 skipped', false], ['1 pass 0 fail', true], ['2 tests 0 failures', true],
  ['0 failed 1 error', false], ['exit 1 failed 0', false], ['1 error 0 warnings', false]
]) test('verification summary in a checkpoint: ' + report, async t => {
  const { root, options } = await fixture(t, `
    const fields = { status:'ready_for_acceptance', verification:['local checks', ${JSON.stringify(report)}], files_changed:[] };`,
    'Check the local result.');
  assert.equal((await runQueueOnce(root, options)).status, ok ? 'completed' : 'needs_revision');
});

test('refresh detects a missing file during human review', async t => {
  const x = await reviewableDelivery(t, '', true);
  assert.equal(x.initial, 'ready_for_human_review');
  await rm(x.output);
  assert.equal((await x.refresh()).status, 'needs_revision');
  assert.equal((await x.state('failed')).status, 'needs_revision');
});

test('approval checks required files even without an explicit refresh', async t => {
  const x = await reviewableDelivery(t, '', true);
  await rm(x.output);
  await assert.rejects(x.approve(), /Cannot approve latest outcome needs_revision/);
  assert.equal((await x.state('failed')).status, 'needs_revision');
});

test('approval cannot use a successful run after refresh invalidated its delivery', async t => {
  const x = await reviewableDelivery(t);
  assert.equal(x.initial, 'completed');
  await rm(x.output);
  assert.equal((await x.refresh()).status, 'needs_revision');
  await assert.rejects(x.approve(), /Cannot approve latest outcome needs_revision/);
  assert.equal((await x.state('failed')).status, 'needs_revision');
});

test('invalidated approval is archived and restored delivery permits a new decision', async t => {
  const x = await reviewableDelivery(t, '', true);
  const first = await x.approve();
  await rm(x.output);
  assert.equal((await x.refresh()).status, 'needs_revision');
  assert.equal((await x.state('failed')).humanApprovedAt, undefined);
  const archived = (await readdir(x.dir)).find(name => /^human_review_decision\..+\.json$/.test(name));
  assert.ok(archived);
  assert.deepEqual(JSON.parse(await readFile(path.join(x.dir, archived))), first.artifact);
  await writeFile(x.output, 'ok');
  assert.equal((await x.refresh()).status, 'ready_for_human_review');
  await x.approve();
  assert.equal((await x.state('done')).status, 'completed');
});

for (const [role, worker, initial, subdir] of [
  ['exit 1', 'process.exitCode = 1;', 'failed', 'failed'],
  ['requeue', '', 'completed', 'inbox'],
  ['interruption', 'console.error(JSON.stringify({kind:"incomplete_turn"}));', 'runtime_interrupted', 'inbox'],
  ['permission blocker', 'console.error("Permission denied"); process.exitCode = 1;', 'needs_human_input', 'failed'],
  ['approval', '', 'ready_for_human_review', 'done']
]) test('identical plan rewrite preserves ' + role, async t => {
  const x = await reviewableDelivery(t, worker, role === 'approval');
  assert.equal(x.initial, initial);
  if (role === 'requeue') await x.requeue();
  if (role === 'approval') await x.approve();
  const before = await x.state(subdir);
  const plan = path.join(x.dir, 'dev_plan.json');
  await writeFile(plan, await readFile(plan));
  const later = new Date(Date.now() + 2000);
  await utimes(plan, later, later);
  await x.refresh();
  const after = await x.state(subdir);
  assert.equal(after.status, before.status);
  assert.equal(after.humanApprovedAt, before.humanApprovedAt);
  assert.equal(after.requeueGeneration, before.requeueGeneration);
});

for (const [dir, existing] of [['dist', false], ['src', false], ['dist', true]]) {
  test(`git init with ${existing ? 'identical' : 'new'} required file in ${dir}`, async t => {
    const { root, options } = await fixture(t, `
      (await import('node:child_process')).execFileSync('git', ['init', '-q']);
      await mkdir('${dir}', { recursive:true });
      await writeFile('${dir}/report.txt', 'ok');
      const fields = { status:'ready_for_acceptance', files_changed:[] };`, 'Required-File: ' + dir + '/report.txt');
    if (existing) {
      await mkdir(path.join(root, dir));
      await writeFile(path.join(root, dir, 'report.txt'), 'ok');
    }
    const result = await runQueueOnce(root, options);
    await readFile(path.join(root, '.git/HEAD'));
    assert.equal(await readFile(path.join(root, dir, 'report.txt'), 'utf8'), 'ok');
    assert.equal(result.status, existing ? 'needs_revision' : 'completed');
  });
}

for (const [receipt, passed] of [
  ['1 failed 0 passed', false], ['npm test: 1 failed 0 skipped', false],
  ['npm test: 1 failed, 0 skipped', false], ['npm test: 10 passed, 0 failed', true],
  ['npm test: 1 failed 0 errors', false], ['pytest: 1 failed in 0.28s', false],
  ['npm test: 1 error 0 warnings', false]
]) test('verification counters: ' + receipt, async t => {
  const { root, options } = await fixture(t, `
    const fields = { status:'ready_for_acceptance', verification:[${JSON.stringify(receipt)}], files_changed:[] };`, 'Check the local result.');
  assert.equal((await runQueueOnce(root, options)).status, passed ? 'completed' : 'needs_revision');
});

test('directory requests, punctuation in filenames and permission-only changes', async t => {
  for (const [request, action, expected] of [
    ['创建文件夹 reports', "await mkdir('reports')", 'completed'],
    ['Required-File: C++.txt', "await writeFile('C','unrelated')", 'needs_revision'],
    ['Required-File: build,final.txt', "await writeFile('build','unrelated')", 'needs_revision'],
    ['create file report containing ok.', "await chmod('report', 0o755)", 'needs_revision']
  ]) {
    const { root, options } = await fixture(t, `const {chmod} = await import('node:fs/promises');
      ${action}; const fields = { status:'ready_for_acceptance', files_changed:[] };`, request);
    await writeFile(path.join(root, 'report'), 'ok', {mode:0o600});
    assert.equal((await runQueueOnce(root, options)).status, expected, request);
  }
});

test('explicit outputs cannot disappear from an empty worker declaration', async t => {
  for (const [request, write, accepted] of [
    ['create file report.txt', false, false],
    ['创建文件 report.txt', false, false],
    ['Required-File: report.txt', true, true],
    ['Required-File: report.txt\nRequired-File: "second report.txt"', true, false],
    ['Read only. Do not create file report.txt', false, true]
  ]) {
    const {root,options} = await fixture(t,`
      if (${write}) await writeFile('report.txt','done');
      const fields={status:'ready_for_acceptance',files_changed:[]};`,request);
    const result = await runQueueOnce(root,options);
    assert.equal(result.run.acceptanceReviews.accepted,Number(accepted),request);
    if (!accepted) assert.match(JSON.stringify(result.run.acceptanceReviews),/Required file missing/);
  }
});

test('a failure cannot be counted as verification just because it is text', async t => {
  for (const [item, accepted] of [
    ['npm test exited with status 1',false], ['npm test exited with status 0',true],
    [{command:'test',outcome:'passed',exit_status:2},false],
    ['npm test: FAILED, exit code 1',false], ['exit code 2',false], ['测试失败',false],
    [{command:'test',outcome:'passed',exitCode:1},false], ['12 passed, 0 failed',true]
  ]) {
    const {root,options} = await fixture(t,`const fields={status:'ready_for_acceptance',verification:['checked',${JSON.stringify(item)}]};`);
    const result = await runQueueOnce(root,options);
    assert.equal(result.run.acceptanceReviews.accepted,Number(accepted),JSON.stringify(item));
  }
});

test('committing existing dirty bytes is not delivery or progress; new bytes are', async t => {
  const {observeWork,claimedChanges,unchangedClaims}=await import('../lib/continuation-progress.mjs');
  const root=await mkdtemp(path.join(tmpdir(),'commit-proof-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const git=(...args)=>{
    const r=spawnSync('git',['-c','user.email=test@example.invalid','-c','user.name=test',...args],{cwd:root});
    assert.equal(r.status,0,String(r.stderr));
  };
  git('init','-q');
  const file=path.join(root,'report');
  await writeFile(file,'base');git('add','report');git('commit','-qm','base');
  for (const changed of [false,true]) {
    await writeFile(file,'draft '+changed);
    const before=await observeWork(root);
    if (changed) await writeFile(file,'final');
    git('add','report');git('commit','-qm','save');
    const after=await observeWork(root);
    assert.equal((await unchangedClaims(root,['report'],before,after)).length,changed?0:1);
    assert.deepEqual(await claimedChanges(root,['report'],before,after),changed?['report']:[]);
  }
});

test('initial delivery needs a change even with correct existing bytes; literals are bounded data', async t => {
  for (const [literal, content, accepted] of [
    ['ok', 'ok', false], ['ok', 'oldok', true], ['ok', 'OK', false],
    ['.*', 'changed', false], ['ok', 'ok'.repeat(524289), false]
  ]) {
    const {root,options} = await fixture(t,`
      await writeFile('offline',await readFile('input'));
      const fields={status:'ready_for_acceptance',files_changed:[]};`, 'Create file offline containing ' + literal);
    await writeFile(path.join(root,'offline'),'ok');
    await writeFile(path.join(root,'input'),content);
    const result = await runQueueOnce(root,options);
    assert.equal(result.run.acceptanceReviews.accepted,Number(accepted),literal);
  }
});

test('refresh of edited prose needs observed delivery and a still-valid literal', async t => {
  const { refreshTaskAcceptance, taskRuntimeDirFor } = await import('../lib/core.mjs');
  for (const mode of ['missing', 'unchanged', 'corrupt', 'valid']) {
    const { root, task, options } = await fixture(t, `
      await writeFile('other', 'done');
      if (${['valid', 'corrupt'].includes(mode)}) await writeFile('report', 'ok');
      const fields = { status:'ready_for_acceptance', files_changed:['other'] };`, 'create file report containing ok.');
    const report = path.join(root, 'report');
    if (mode === 'unchanged') await writeFile(report, 'ok');
    const result = await runQueueOnce(root, options);
    assert.equal(result.status, ['valid', 'corrupt'].includes(mode) ? 'completed' : 'needs_revision');
    if (mode === 'corrupt') await writeFile(report, 'bad');
    const dir = taskRuntimeDirFor(root, 'q', task.id);
    const cp = path.join(dir, 'checkpoints', 'cp1.json');
    await writeFile(cp, JSON.stringify({ ...JSON.parse(await readFile(cp)), summary: 'edited' }));
    const later = new Date(Date.now() + 2000);
    await utimes(path.join(dir, 'dev_plan.json'), later, later);
    const refreshed = await refreshTaskAcceptance(root, { queue: 'q', taskId: task.id });
    assert.equal(refreshed.status, mode === 'valid' ? 'completed' : 'needs_revision', mode);
  }
});

test('ignored to tracked or unignored compares actual Git blob bytes', async t => {
  for (const mode of ['commit', 'unignore', 'edit', 'excluded']) {
    const name = mode === 'excluded' ? '.cache/report' : 'report';
    const { root, options } = await fixture(t, `
      const { spawnSync } = await import('node:child_process');
      const git = (...args) => {
        if (spawnSync('git', ['-c', 'user.email=test@example.invalid', '-c', 'user.name=test', ...args]).status !== 0) throw Error('git failed');
      };
      if ('${mode}' === 'edit') await writeFile('report', 'changed ok');
      if ('${mode}' === 'unignore') await writeFile('.gitignore', '');
      else { git('add', '-f', '${name}'); git('commit', '-qm', 'save'); }
      const fields = { status:'ready_for_acceptance', files_changed:[] };`, 'create file ' + name + ' containing ok.');
    assert.equal(spawnSync('git', ['init', '-q', root]).status, 0);
    if (mode === 'excluded') await mkdir(path.join(root, '.cache'));
    await writeFile(path.join(root, name), 'ok');
    await writeFile(path.join(root, '.gitignore'), 'report\n');
    const result = await runQueueOnce(root, options);
    assert.equal(result.status, mode === 'edit' ? 'completed' : 'needs_revision');
    if (mode !== 'edit') assert.match(JSON.stringify(result.run.acceptanceReviews), /no observed change/);
  }
});

test('verification distinguishes exit codes and failure counts from flags and zero failures', async t => {
  for (const [evidence, ok] of [
    ['npm test exitCode=1', false], ['exit_code=1', false], ['npm test: 1 failing', false],
    ['pytest: errors: 2', false], ['node --test: # fail 0', true],
    ['curl --fail localhost succeeded', true], ['12 passed, 0 failed', true],
    ['# fail 0; exitCode=1', false], ['pytest: errors 2', false], ['pytest: ERROR', false],
    ['npm test: {"exitCode":1}', false], ['{"exit_code":-1}', false],
    ['test: {"result":{"exit\\u0043ode":1}}', false], ['{"errors":2}', false],
    ['pytest: errors 0', true], ['pytest: 0 errors', true], ['0 failing, 1 passing', true],
    ['test: {"exitCode":0,"errors":0}', true], ['npm test: 0 failed, 2 errors', false],
    ['{"summary":"pytest: ERROR"}', false], ['pytest: no errors', true],
    ['{"command":"touch unexpected-command","exitCode":0}', true],
    [{command:'touch unexpected-command', outcome:'passed', errors:2}, false]
  ]) {
    const { root, options } = await fixture(t, `await writeFile('result', 'done');
      const fields = { status:'ready_for_acceptance', files_changed:['result'], verification:[${JSON.stringify(evidence)}] };`, 'create file result');
    const run = await runQueueOnce(root, options);
    assert.equal(run.status, ok ? 'completed' : 'needs_revision', JSON.stringify(evidence));
    assert.equal(run.run.acceptanceReviews.accepted, ok ? 1 : 0);
    await assert.rejects(readFile(path.join(root, 'unexpected-command')), { code: 'ENOENT' });
  }
});

test('project milestone credits only observed directives and rechecks all at closeout', async t => {
  for (const mode of ['early', 'late', 'gone', 'wrong', 'untouched']) {
    const { root, options } = await fixture(t, `
      const first = s.checkpoint_id === 'cp1', mode = '${mode}';
      const early = first && !['late','untouched'].includes(mode);
      if (early || (!first && mode === 'late')) await writeFile('report','ok');
      if (!first && mode === 'gone') await unlink('report');
      if (!first && mode === 'wrong') await writeFile('report','wrong');
      if (!first) await writeFile('last','done');
      const fields = { status:'ready_for_acceptance', files_changed:early ? ['report'] : [],
        project_completion:{status:first?'in_progress':'accepted',summary:'done'}, next_action:first?'continue':'complete' };`,
      'create file report containing ok.\ncreate file last', 'project');
    if (mode === 'untouched') await writeFile(path.join(root, 'report'), 'ok');
    assert.equal((await runQueueOnce(root, options)).status, 'project_in_progress', mode);
    assert.equal((await runQueueOnce(root, options)).status, ['early','late'].includes(mode) ? 'completed' : 'needs_revision', mode);
  }
});

for (const [label, setup, claims, expected] of [
  ['snapshot removed', 'await unlink(process.env.LOOP_WORK_SNAPSHOT_FILE)', [], /snapshot missing/],
  ['snapshot changed', "await writeFile(process.env.LOOP_WORK_SNAPSHOT_FILE, '{}')", [], /snapshot changed/],
  ['a claim outside the observed paths', "await writeFile('report.txt', 'proof')", ['report.txt'], /no observed change/],
  ['a real edit', "await writeFile('src/a', 'next')", ['src/a'], null],
  ['evidence only', "await writeFile('report.txt', 'proof')", [], null]
]) test('acceptance checks a submission whose worker skipped the preflight: ' + label, async (t) => {
  const { root, options } = await fixture(t, setup + ";const fields={status:'ready_for_acceptance',project_completion:'in_progress',files_changed:" + JSON.stringify(claims) + '};');
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src/a'), 'before');
  const r = await runQueueOnce(root, { ...options, progress: { paths: ['src'] } });
  if (expected) {
    assert.equal(r.status, 'needs_revision');
    assert.match(JSON.stringify(r.run.acceptanceReviews), expected);
  } else assert.equal(r.status, 'project_in_progress', JSON.stringify(r.run.finalJudgement));
});

// Over the 5,000 files a snapshot reads, in both kinds of folder.
for (const git of [false, true]) test(`a folder too large to observe: each claimed file is still checked, git=${git}`, async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-large-')); t.after(() => rm(root, { recursive: true, force: true }));
  const run = (...args) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root }).status, 0);
  await mkdir(path.join(root, 'src')); await mkdir(path.join(root, 'data')); await mkdir(path.join(root, 'out'));
  for (const name of ['kept', 'edited', 'reverted', 'removed']) await writeFile(path.join(root, 'src', name), '');
  await writeFile(path.join(root, '.gitignore'), 'out/\n');
  if (git) { run('init', '-q'); run('add', '.'); run('commit', '-qm', 'i'); }
  await writeFile(path.join(root, 'loose'), '');
  await Promise.all(Array.from({ length: 5200 }, (_, i) => writeFile(path.join(root, 'data', String(i)), 'data ' + i)));
  await writeFile(path.join(root, 'large'), Buffer.alloc(1024 * 1024));
  const { observeWork, unchangedClaims } = await import('../lib/continuation-progress.mjs');
  // The worker's preflight reads it from a file.
  const before = JSON.parse(JSON.stringify(await observeWork(root)));
  assert.equal(before.complete, false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await writeFile(path.join(root, 'src/edited'), 'next');
  await writeFile(path.join(root, 'src/reverted'), 'x'); await writeFile(path.join(root, 'src/reverted'), '');
  await writeFile(path.join(root, 'loose'), 'next');
  await writeFile(path.join(root, 'large'), Buffer.alloc(1024 * 1024, 1));
  await writeFile(path.join(root, 'new'), 'new');
  await writeFile(path.join(root, 'out/new'), 'new');
  await rm(path.join(root, 'src/removed')); await rm(path.join(root, 'data/7'));
  if (git) { run('add', 'src'); run('commit', '-qm', 'work'); }
  const after = await observeWork(root, null, before);
  const changed = ['src/edited', 'loose', 'large', 'new', 'out/new', 'src/removed', 'data/7'];
  const unchanged = ['src/kept', 'src/reverted', 'data/1', 'data/5199', 'missing', '../outside', 'runtime/x'];
  assert.deepEqual(await unchangedClaims(root, changed, before, after), []);
  assert.equal((await unchangedClaims(root, unchanged, before, after)).length, unchanged.length);
  assert.deepEqual(await filesChangedErrors({ files_changed: changed }, { root, before }), []);
  assert.equal((await filesChangedErrors({ files_changed: ['missing'] }, { root, before })).length, 1);
});

test('git: a changed file over the limits counts, and runtime/ never does', async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), 'loop-large-')); t.after(() => rm(root, { recursive: true, force: true }));
  const run = (...args) => assert.equal(spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd: root }).status, 0);
  await mkdir(path.join(root, 'runtime'));
  for (const name of ['runtime/tracked', 'big', 'kept']) await writeFile(path.join(root, name), '1');
  run('init', '-q'); run('add', '.'); run('commit', '-qm', 'i');
  const { observeWork, unchangedClaims } = await import('../lib/continuation-progress.mjs');
  const before = await observeWork(root);
  assert.equal(before.complete, true);
  await writeFile(path.join(root, 'big'), ''); await truncate(path.join(root, 'big'), 129 * 1024 * 1024);
  await writeFile(path.join(root, 'runtime/tracked'), '2');
  const after = await observeWork(root, null, before);
  assert.equal(after.complete, false);
  assert.deepEqual(await unchangedClaims(root, ['big'], before, after), []);
  assert.equal((await unchangedClaims(root, ['kept', 'runtime/tracked'], before, after)).length, 2);
});

test('a run that makes its folder too large is judged by its claims', async (t) => {
  const { root, options } = await fixture(t, "await writeFile('kept','same');await writeFile('data.bin',Buffer.alloc(33*1024*1024));const fields={status:'ready_for_acceptance',project_completion:'in_progress',files_changed:['data.bin']};");
  await writeFile(path.join(root, 'kept'), 'same');
  const grown = await runQueueOnce(root, options);
  assert.equal(grown.status, 'project_in_progress', JSON.stringify(grown.run.acceptanceReviews));
  // Now it is too large from the start.
  await writeFile(path.join(root, 'worker.mjs'), (await readFile(path.join(root, 'worker.mjs'), 'utf8')).replace("files_changed:['data.bin']", "files_changed:['kept']"));
  const unchanged = await runQueueOnce(root, options);
  assert.equal(unchanged.status, 'needs_revision');
  assert.match(JSON.stringify(unchanged.run.acceptanceReviews), /no observed change for .*kept/);
});

// The worker runs the command from its instructions, without the runner's
// environment, after each edit of its checkpoint.
test("the worker's preflight finds what acceptance would reject", async (t) => {
  const { root, options } = await fixture(t, `
const { contextWorkerInstructions } = await import(${JSON.stringify(new URL('../lib/context-budget.mjs', import.meta.url).href)});
const { spawnSync } = await import('node:child_process');
const command = contextWorkerInstructions(process.env).match(/protocol preflight[^:]*: (.*?)\\. This validates/s)[1];
const cp = process.env.LOOP_CHECKPOINTS_DIR + '/' + s.checkpoint_id + '.json';
const check = async (files_changed, verification = ['npm test passed']) => {
  await writeFile(cp, JSON.stringify({ ...s, loop_run_id: process.env.LOOP_RUN_ID, sequence: 1, created_at: new Date().toISOString(), status: 'ready_for_acceptance', files_changed, verification }));
  const out = spawnSync('/bin/sh', ['-c', command], { cwd: '/', env: { PATH: process.env.PATH }, encoding: 'utf8' });
  return [out.status, out.stdout + out.stderr];
};
await writeFile('report.txt', 'proof');
const seen = { artifact: await check(['report.txt']), unchanged: await check(['src/a']), none: await check([]), failed: await check([], ['npm test failed']) };
await writeFile('src/a', 'next');
seen.edited = await check(['src/a']);
await writeFile('seen.json', JSON.stringify(seen));
const fields={status:'ready_for_acceptance',project_completion:'in_progress',files_changed:['src/a']};`);
  await mkdir(path.join(root, 'src'));
  await writeFile(path.join(root, 'src/a'), 'before');
  const r = await runQueueOnce(root, { ...options, progress: { paths: ['src'] } });
  assert.equal(r.status, 'project_in_progress', JSON.stringify(r.run.finalJudgement ?? r.run.dispatch));
  const seen = JSON.parse(await readFile(path.join(root, 'seen.json'), 'utf8'));
  assert.deepEqual(Object.fromEntries(Object.entries(seen).map(([name, [status]]) => [name, status])),
    { artifact: 1, unchanged: 1, none: 0, failed: 1, edited: 0 }, JSON.stringify(seen));
  assert.match(seen.artifact[1], /no observed change/);
  assert.match(seen.failed[1], /verification: not a record/);
});
