#!/usr/bin/env node
import {snapshot,reconcile} from './revision.mjs';
import { spawn } from 'node:child_process';
import { mkdirSync, openSync, closeSync, readdirSync } from 'node:fs';
import {installation} from './installation.mjs';
import {replyIds,identify,key,shared,choose,routeControls,remember,config,scope,lock,conflict,queues} from './isolated.mjs';
import {registered} from './isolated.mjs';
const {cli,core}=installation();
const {classifyLoopMessage}=await import(core);
let queue=shared, writer=null;
const [command, ...rest] = process.argv.slice(2);
// Tasks waiting to run; a worker is launched only when route added one.
const inboxTasks = () => { try { return new Set(readdirSync('runtime/loops/'+queue+'/inbox').filter((name) => name.endsWith('.json'))); } catch { return new Set(); } };
async function launchWorker() {
  mkdirSync('runtime/loops/'+queue+'/launches', { recursive: true });
  const log = 'runtime/loops/'+queue+'/launches/' + Date.now() + '-' + process.pid + '.log';
  const fd = openSync(log, 'wx', 0o600);
  try {
    const child = spawn(process.execPath, [process.argv[1], 'run-background',queue], {
      cwd: process.cwd(), env: process.env, detached: true, stdio: ['ignore', fd, fd]
    });
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
    child.unref();
    console.log(JSON.stringify({ status: 'worker_started', pid: child.pid, log, accepted: false }));
  } finally { closeSync(fd); }
}
function inspectRunner(args){return ['run-queue','queue-scheduler-tick'].includes(args[0])}
function run(args, inspectLock = false) {
  return new Promise((resolve) => {
    const useHook = inspectRunner(args) || args[0] === 'queue-human-input-notify';
    const child = spawn(process.execPath, [...(useHook ? ["--import",new URL("./hook.mjs",import.meta.url).href] : []),cli, ...args], {
      cwd: process.cwd(), env: process.env,
      stdio: inspectRunner(args)?['ignore',inspectLock?'pipe':'inherit','inherit',writer]:'inherit'
    });
    let stdout = ''; let overflow = false;
    if (inspectLock) child.stdout.on('data', (chunk) => {
      process.stdout.write(chunk);
      if (stdout.length + chunk.length <= 1024 * 1024 && !overflow) stdout += chunk;
      else { stdout = ''; overflow = true; }
    });
    child.on('error', (error) => {
      console.error(error.message);
      resolve(inspectLock ? { code: 1, locked: false } : 1);
    });
    child.on('close', (code, signal) => {
      code = code ?? (signal ? 128 : 1);
      let result;
      if (inspectLock && !overflow) { try { result = JSON.parse(stdout); } catch {} }
      resolve(inspectLock ? { code, locked: code === 2 && result?.status === 'locked' && result?.processed === false } : code);
    });
  });
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function runWhenUnlocked(args, waitMs = 300000) {
  const deadline = Date.now() + waitMs;
  let attempts = 0;
  while (true) {
    const result = await run([...args, '--json'], true);
    attempts++;
    // Exit 2 also represents preflight/gate failures: never retry those.
    if (!result.locked) return result.code;
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      console.error(JSON.stringify({ status: 'worker_lock_wait_timeout', attempts, waitMs, accepted: false }));
      return result.code;
    }
    console.log(JSON.stringify({ status: 'worker_waiting_for_lock', attempts, accepted: false }));
    await wait(Math.min(250, remaining));
  }
}
if (command === 'route') {
  const messageIndex = rest.indexOf('--message');
  const message = messageIndex >= 0 ? String(rest[messageIndex + 1] || '') : '';
  const relayEnqueue = rest.includes('--relay-enqueue');
  if (relayEnqueue && !/\[project-(?:relay:[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+|scout:[a-z0-9_-]+)\]/.test(message)) {
    console.error('--relay-enqueue requires an internal project relay marker');
    process.exit(2);
  }
  const optionValue = (name) => {
    const index = rest.indexOf(name);
    return index >= 0 ? String(rest[index + 1] || '').trim() : '';
  };
  const requiredSource = ['--source-channel', '--source-target', '--source-account', '--source-message-id'];
  const missingSource = requiredSource.filter((name) => !optionValue(name));
  if (missingSource.length) {
    console.error(`loop route requires conversation metadata: ${missingSource.join(', ')}`);
    process.exitCode = 2;
    process.exit();
  }
  const {amendment,queueOnly}=routeControls(message,relayEnqueue);
  const routeMode = (amendment ? ['--amend-active'] : []);
  const routedArgs = rest.filter((arg) => arg !== '--relay-enqueue');
  const seen=new Set();
  for(let i=0;i<rest.length;i++){
    const flag=rest[i];
    if(seen.has(flag))throw Error('duplicate route option');
    seen.add(flag);
    if(['--json','--relay-enqueue'].includes(flag))continue;
    if(![...requiredSource,'--message'].includes(flag)||!rest[i+1]?.trim()||rest[++i].startsWith('--'))throw Error('invalid route option or value');
  }
  if(!message)throw Error('missing message');
  const source=requiredSource.map(optionValue);
  const target=replyIds(message,source[0]);
  if(!amendment&&!/^\s*LOOP\s+(?:ITEM\b|CHANGE\b|[\w.-]+:)/i.test(target)&&classifyLoopMessage(message).intent!=='execute'){
    const dir=identify(message);
    if(dir&&queues().includes(key(dir)))queue=key(dir);
    process.exitCode=await run(['route-message','--queue',queue,'--route',...routedArgs]);
    process.exit(process.exitCode);
  }
  const routeLock=lock('route',30);
  if(routeLock===null)throw Error('route busy');
  queue=choose(target,source,amendment,relayEnqueue);
  console.error(JSON.stringify({queue,scope:scope(queue)}));
  const before = inboxTasks();
  const routeCode = await run(['route-message', '--queue', queue, '--route', '--confirm-execute', ...routeMode, ...routedArgs]);
  // Not queued (handled directly, a status summary): there is nothing to run.
  const added = [...inboxTasks()].some((name) => !before.has(name));
  // An amendment adds a task only when it requeues a finished one: run it.
  if(!routeCode&&added)remember(source,queue);
  closeSync(routeLock);
  if (!routeCode && !queueOnly && added) {
    await launchWorker();
    process.exit(0);
  }
  const runCode = routeCode;
  if(registered(queue))process.exit(routeCode);
  const humanNotifyCode = await run(['queue-human-input-notify', '--queue', queue, '--notify-command', 'node scripts/loops/openclaw-loop-notify.mjs']);
  const terminalNotifyCode = await run(['queue-terminal-notify', '--queue', queue, '--notify-command', 'node scripts/loops/openclaw-loop-notify.mjs']);
  process.exitCode = routeCode || runCode || humanNotifyCode || terminalNotifyCode;
} else if (['scheduler-tick','run-once','run-background'].includes(command)) {
  const scheduled=command==='scheduler-tick';
  const background=command==='run-background';
  const selected=background&&!rest[0]?.startsWith('--')?rest.shift()??shared:shared;
  if(!queues().includes(selected))throw Error('unknown queue');
  if(rest.some(x=>x!=='--json'))throw Error('unsupported runner override');
  const targets=scheduled?queues():[selected];
  let code=0;
  for(queue of targets){
    try{
      writer=lock('writer',background?300:0);
      if(writer===null||conflict(queue)){
        console.log(JSON.stringify({queue,status:'scope_busy',processed:false}));
        if(!scheduled)code=2;
      }else{
        const args=[scheduled?'queue-scheduler-tick':'run-queue','--config',config(queue),...(registered(queue)?[]:['--progress-notify-command','node scripts/loops/openclaw-loop-notify.mjs'])];
        if(scheduled&&!registered(queue)){try{await reconcile(queue,[],true,args[2],await import(core))}catch(e){console.error(queue,e.message);code=1}}
        const before=registered(queue)?[]:snapshot(queue);
        const result=background?await runWhenUnlocked(args):await run([...args,...rest]);
        if(!registered(queue))await reconcile(queue,before,false,args[2],await import(core));
        code ||= result;
      }
    }catch(e){console.error(queue,e.message);code=1}
    finally{if(writer!==null)closeSync(writer);writer=null}
    if(!queues().includes(queue))throw Error('unknown queue');
    if(registered(queue))continue;
    for(const kind of ['human-input','terminal']){
      const result=await run(['queue-'+kind+'-notify','--queue',queue,'--notify-command','node scripts/loops/openclaw-loop-notify.mjs']);
      code ||= result;
    }
  }
  process.exitCode=code;
} else {console.error('Expected route, scheduler-tick or run-once');process.exitCode=1}
