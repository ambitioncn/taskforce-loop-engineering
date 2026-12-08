#!/usr/bin/env node
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { notifyTerminalTasks, writeJson, readJson } from '../lib/core.mjs';
import { checkpointSnapshot, admitCheckpointAuthority, publishCheckpointFile } from '../lib/checkpoint-transaction.mjs';
// Checkpoint fixtures must go through the fenced transaction; raw writes are rejected.
async function publishFixture(file, checkpoint) {
  const dir = path.dirname(file);
  await mkdir(dir, { recursive: true });
  const before = await checkpointSnapshot(dir);
  const authority = { generation: 0, attempt: (before?.value?.authority?.attempt ?? 0) + 1, checkpointId: path.basename(file, '.json') };
  const admitted = await admitCheckpointAuthority(dir, before?.revision ?? null, authority);
  await publishCheckpointFile(file, { ...authority, revision: admitted.revision }, { ...checkpoint, checkpoint_id: authority.checkpointId, generation: 0, attempt: authority.attempt });
}
const root = await mkdtemp(path.join(tmpdir(), 'loop-terminal-events-'));
const queue = 'terminal-events';
const taskFile = path.join(root, 'runtime/loops', queue, 'failed/task.json');
const dir = path.join(root, 'runtime/loops', queue, 'notifications');
const legacyFile = path.join(dir, 'task.runtime_blocked.json');
let task = {id:'task',title:'test project',status:'runtime_blocked',source:{channel:'test',target:'owner'}};
const save = async patch => { task = {...task,...patch}; await writeJson(taskFile,task); };
const notify = command => notifyTerminalTasks(root,{queue,notifyCommand:command ?? '/bin/true'});
// Historical receipt is preserved, but cannot cover today's stop.
await writeJson(legacyFile,{version:1,task_id:'task',task_status:'runtime_blocked',notified_at:'2026-01-01T00:01:00Z',result:{exitCode:0}});
const legacyBytes=await readFile(legacyFile,'utf8');
await save({runPath:'runs/first.json',finishedAt:'2026-02-01T00:00:00Z'});
await writeJson(path.join(root,task.runPath),{runId:'first',finishedAt:task.finishedAt});
let r=await notify(); assert.equal(r.sent,1,'new stop must not be silenced by old task/status receipt');
assert.equal(await readFile(legacyFile,'utf8'),legacyBytes);
const first=r.results[0].ledger;
assert.equal((await readJson(path.join(root,first))).event_identity,'run:runs/first.json');
assert.equal((await readJson(path.join(root,task.runPath))).terminalNotification.ledger,first);
r=await notify();assert.equal(r.sent,0);assert.equal(r.results[0].outcome,'already_notified');
// Acceptance refreshes do not change a run's event identity.
await save({finishedAt:'2026-02-01T00:02:00Z'});
assert.equal((await notify()).results[0].outcome,'already_notified');
// Recovery then a second blocked run emits exactly one new receipt.
await save({runPath:'runs/second.json',finishedAt:'2026-02-02T00:00:00Z'});
await writeJson(path.join(root,task.runPath),{runId:'second',finishedAt:task.finishedAt});
r=await notify();assert.equal(r.sent,1);assert.notEqual(r.results[0].ledger,first);
assert.equal((await notify()).results[0].outcome,'already_notified');
assert.equal((await readdir(dir)).length,3);
// A dry run does not claim delivery; failures remain retryable.
await save({runPath:'runs/third.json',finishedAt:'2026-02-03T00:00:00Z'});
assert.equal((await notifyTerminalTasks(root,{queue,dryRun:true})).results[0].outcome,'dry_run');
assert.equal((await readdir(dir)).length,3);
r=await notify('/bin/false');assert.equal(r.failed,1);assert.equal((await readdir(dir)).length,3);
assert.equal((await notify()).sent,1);
assert.equal((await notify()).results[0].outcome,'already_notified');
// Safe legacy compatibility: a successful legacy receipt after this stop
// covers the same event; no flood of historic notifications on upgrade.
await save({runPath:'runs/legacy-covered.json',finishedAt:'2025-12-31T23:59:00Z'});
assert.equal((await notify()).results[0].outcome,'already_notified');
// Legacy receipt with a failed send must not suppress an unsent event.
await writeJson(legacyFile,{notified_at:'2026-03-01T00:00:00Z',result:{exitCode:1}});
assert.equal((await notify()).sent,1);
// Tasks without a run use stable terminal timestamps, never wall-clock now.
await save({runPath:null,finishedAt:'2026-04-01T00:00:00Z'});
assert.equal((await notify()).sent,1);assert.equal((await notify()).results[0].outcome,'already_notified');
await save({finishedAt:'2026-04-02T00:00:00Z'});assert.equal((await notify()).sent,1);
// Entirely legacy tasks remain singletons; no invented new event each poll.
await save({finishedAt:null});assert.equal((await notify()).sent,1);
assert.equal((await notify()).results[0].outcome,'already_notified');
// Missing delivery authority remains fail-closed, never a recorded success.
await save({runPath:'runs/unroutable.json',source:{}});
assert.equal((await notify()).failed,1);
// A runtime failure notification must not present an old accepted unit as its result.
await save({source:{channel:'test',target:'owner'},runPath:'runs/message.json'});
const td=path.join(root,'runtime/loops',queue,'tasks/task');
await writeJson(path.join(td,'final_judgement.json'),{outcome:'runtime_blocked',reasons:['Retry allowance exhausted.'],next_actions:['Inspect preparation failure.']});
await publishFixture(path.join(td,'checkpoints/old.json'),{sequence:1,status:'ready_for_acceptance',summary:'Previous business completed.',verification:[{}]});
r=await notifyTerminalTasks(root,{queue,dryRun:true});
assert.match(r.results[0].message,/automatic progress stopped/);
assert.match(r.results[0].message,/Retry allowance exhausted/);
assert.doesNotMatch(r.results[0].message,/Previous business completed/);
{
  // A damaged run file for one task must not block notifications for others,
  // and a legacy receipt linked from its run file covers that run even when
  // no terminal timestamp was recorded.
  const q='terminal-events-guard';
  const qdir=path.join(root,'runtime/loops',q);
  const source={channel:'test',target:'owner'};
  await writeJson(path.join(qdir,'failed/damaged.json'),{id:'damaged',title:'damaged run file',status:'runtime_blocked',source,runPath:'runs/damaged.json'});
  await mkdir(path.join(root,'runs'),{recursive:true});
  await writeFile(path.join(root,'runs/damaged.json'),'{"truncated":');
  const legacyLinked=path.join(qdir,'notifications/linked.runtime_blocked.json');
  await writeJson(legacyLinked,{version:1,task_id:'linked',task_status:'runtime_blocked',notified_at:'2026-01-01T00:00:00Z',result:{exitCode:0}});
  await writeJson(path.join(qdir,'failed/linked.json'),{id:'linked',title:'linked legacy receipt',status:'runtime_blocked',source,runPath:'runs/linked.json'});
  await writeJson(path.join(root,'runs/linked.json'),{runId:'linked',terminalNotification:{outcome:'sent',ledger:path.relative(root,legacyLinked),notifiedAt:'2026-01-01T00:00:00Z'}});
  // 0.16.9 linked an old receipt into a later run it never notified (its
  // "already notified" path). That link must not silence the later stop.
  const legacyMislinked=path.join(qdir,'notifications/mislinked.runtime_blocked.json');
  await writeJson(legacyMislinked,{version:1,task_id:'mislinked',task_status:'runtime_blocked',notified_at:'2026-01-01T00:00:00Z',result:{exitCode:0}});
  await writeJson(path.join(qdir,'failed/mislinked.json'),{id:'mislinked',title:'later stop, mislinked by 0.16.9',status:'runtime_blocked',source,runPath:'runs/mislinked.json',finishedAt:'2026-02-01T00:00:00Z'});
  await writeJson(path.join(root,'runs/mislinked.json'),{runId:'mislinked',finishedAt:'2026-02-01T00:00:00Z',terminalNotification:{outcome:'sent',ledger:path.relative(root,legacyMislinked),notifiedAt:'2026-01-01T00:00:00Z'}});
  const out=await notifyTerminalTasks(root,{queue:q,notifyCommand:'/bin/true'});
  const byId=Object.fromEntries(out.results.map(x=>[x.taskId,x.outcome]));
  assert.equal(byId.damaged,'sent','a damaged run file falls back to another event identity');
  assert.equal(byId.linked,'already_notified','the run file proves the legacy receipt covered this run');
  assert.equal(byId.mislinked,'sent','a receipt older than the stop does not cover it, even when 0.16.9 linked it');
}
console.log('terminal notification event regression passed: history, repeat, recovery, dry-run, failure retry, legacy, fallback, source, message, damaged run file, linked legacy receipt');
