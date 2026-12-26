#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { mkdirSync, openSync, closeSync, readdirSync } from 'node:fs';
const {classifyLoopMessage}=await import('file://'+process.env.HOME+'/.npm-global/lib/node_modules/taskforce-loop-engineering/lib/core.mjs');
import {identify,key,shared,choose,remember,config,scope,lock,conflict,queues} from './router.mjs';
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
    const child = spawn(process.execPath, [...(inspectRunner(args) ? ["--import",new URL("./hook.mjs",import.meta.url).href] : []),process.env.HOME+"/.npm-global/lib/node_modules/taskforce-loop-engineering/bin/loop-engineering.mjs", ...args], {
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
  const amendment = new RegExp("(?:continue\\s+(?:the\\s+)?(?:current\\s+)?loop|amend\\s+(?:the\\s+)?(?:current\\s+)?loop|add\\s+(?:this\\s+)?amendment\\s+to\\s+(?:the\\s+)?(?:current\\s+)?loop)", 'i').test(message);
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
  if(!amendment&&!/^\s*LOOP\s+(?:ITEM\b|CHANGE\b|[\w.-]+:)/i.test(message)&&classifyLoopMessage(message).intent!=='execute'){
    const dir=identify(message);
    if(dir&&queues().includes(key(dir)))queue=key(dir);
    process.exitCode=await run(['route-message','--queue',queue,'--route',...routedArgs]);
    process.exit(process.exitCode);
  }
  const routeLock=lock('route',30);
  if(routeLock===null)throw Error('route busy');
  queue=choose(message,source,amendment,relayEnqueue);
  console.error(JSON.stringify({queue,scope:scope(queue)}));
  const before = inboxTasks();
  const routeCode = await run(['route-message', '--queue', queue, '--route', '--confirm-execute', ...routeMode, ...routedArgs]);
  const queueOnly = relayEnqueue || new RegExp("(?:queue\\s+(?:this|it)\\s+only|only\\s+queue\\s+(?:this|it)|enqueue\\s+(?:this|it)\\s+only|do\\s+not\\s+(?:run|execute)\\s+(?:this|it)\\s+(?:yet|now))", 'i').test(message);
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
        const args=[scheduled?'queue-scheduler-tick':'run-queue','--config',config(queue),'--progress-notify-command','node scripts/loops/openclaw-loop-notify.mjs'];
        const result=background?await runWhenUnlocked(args):await run([...args,...rest]);
        code ||= result;
      }
    }catch(e){console.error(queue,e.message);code=1}
    finally{if(writer!==null)closeSync(writer);writer=null}
    if(!queues().includes(queue))throw Error('unknown queue');
    for(const kind of ['human-input','terminal']){
      const result=await run(['queue-'+kind+'-notify','--queue',queue,'--notify-command','node scripts/loops/openclaw-loop-notify.mjs']);
      code ||= result;
    }
  }
  process.exitCode=code;
} else {console.error('Expected route, scheduler-tick or run-once');process.exitCode=1}
