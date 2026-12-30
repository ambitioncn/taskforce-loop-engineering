// Questions to a person, decisions and parked waits.
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  loadQueueConfig, mergeQueueOptions, notifyHumanInputRequests, parkQueueTask, queueHumanDecision,
  resolveHumanInput, resumeParkedTask, tickParkedTasks
} from '../core.mjs';
import { queueConfigPathFromArgs, revisionStrategyFromArgs } from './args.mjs';

export async function queueHumanInputNotifyCommand(args) {
  if (!args.queue) throw new Error('queue-human-input-notify requires --queue.');
  const result = await notifyHumanInputRequests(args.root, args);
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`${result.queue}: inspected=${result.inspected} sent=${result.sent} failed=${result.failed}`);
  return result.failed > 0 ? 1 : 0;
}

// --input puts the response in argv (visible in ps and shell history); a
// secret can come from stdin or from a file only its owner can read instead.
async function humanInputFromArgs(args) {
  const sources = [args.input !== undefined, args.inputFile !== undefined, args.inputStdin === true].filter(Boolean).length;
  if (sources > 1) throw new Error('Use only one of --input, --input-file and --input-stdin.');
  if (args.inputFile !== undefined) {
    // Relative paths resolve against --root like every other file flag;
    // absolute paths (a secret kept outside the workspace) still work.
    const file = path.resolve(args.root, args.inputFile);
    const info = await stat(file);
    if (!info.isFile()) throw new Error(`--input-file is not a regular file: ${args.inputFile}`);
    if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
      throw new Error(`--input-file ${args.inputFile} is accessible by group or others (mode ${(info.mode & 0o777).toString(8)}); run chmod 600 on it first.`);
    }
    return readFile(file, 'utf8');
  }
  if (args.inputStdin) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8');
  }
  return args.input;
}

export async function queueHumanInputResolveCommand(args) {
  if (!args.queue) throw new Error('queue-human-input-resolve requires --queue.');
  const result = await resolveHumanInput(args.root, { ...args, input: await humanInputFromArgs(args) });
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`${result.gate.gate_id}: ${result.outcome}${result.outcome === 'gate_not_waiting' ? ` (gate is ${result.gate_status})` : ''}`);
  return result.outcome === 'gate_not_waiting' ? 1 : 0;
}

export async function queueParkCommand(args) {
  if (!args.queue || !args.taskId) throw new Error('queue-park requires --queue and --task-id.');
  const result = await parkQueueTask(args.root, {
    ...args,
    kind: args.waitKind,
    policy: { timeoutMs: args.waitTimeoutMs, reminderIntervalMs: args.reminderIntervalMs, escalationIntervalMs: args.escalationIntervalMs, maxReminders: args.maxReminders }
  });
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`${args.taskId}: ${result.outcome}`);
  return 0;
}

export async function queueWaitTickCommand(args) {
  if (!args.queue) throw new Error('queue-wait-tick requires --queue.');
  const result = await tickParkedTasks(args.root, args);
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`${result.queue}: inspected=${result.inspected} sent=${result.sent} failed=${result.failed}`);
  return result.failed > 0 ? 1 : 0;
}

export async function queueWaitResumeCommand(args) {
  if (!args.queue || !args.taskId) throw new Error('queue-wait-resume requires --queue and --task-id.');
  const result = await resumeParkedTask(args.root, args);
  if (args.json) console.log(JSON.stringify(result, null, 2));
  else console.log(`${args.taskId}: ${result.outcome}`);
  return 0;
}

export async function queueHumanDecisionCommand(args) {
  if (!args.taskId) throw new Error('queue-human-decision requires --task-id.');
  if (!args.decision) throw new Error('queue-human-decision requires --decision.');
  const config = await loadQueueConfig(args.root, await queueConfigPathFromArgs(args));
  const options = mergeQueueOptions(config, args);
  const strategy = await revisionStrategyFromArgs(args);
  const result = await queueHumanDecision(args.root, options.queue, args.taskId, {
    decision: args.decision,
    comment: args.comment,
    reason: args.reason,
    reviewer: args.reviewer,
    force: args.force,
    enqueueRevision: args.enqueueRevision,
    title: args.title,
    task: args.task,
    strategy,
    revisionPolicy: options.revisionPolicy
  });
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.queue}: human decision ${result.decision}`);
    console.log(`  task: ${result.taskId}`);
    console.log(`  decision: ${result.decisionFile}`);
    if (result.revisionRequestFile) console.log(`  revision request: ${result.revisionRequestFile}`);
    if (result.revisionNext) console.log(`  queued revision: ${result.revisionNext.nextTask.id} (${result.revisionNext.file})`);
  }
  return 0;
}
