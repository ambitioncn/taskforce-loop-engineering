import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { scope, shared } from './router.mjs';

// Capture the assignment before dispatch. The worker can edit its disk plan.
export function assignment(root, queue, taskId, run, plan) {
  const dir = scope(queue);
  const schema = plan?.checkpoint_schema;
  const id = schema?.checkpoint_id;
  const valid = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(value);
  if (plan?.task_id !== taskId || schema?.task_id !== taskId || !valid(id) || !valid(run) ||
      (plan.project_scope?.dir ?? null) !== dir ||
      (dir && plan.project_scope?.queue !== queue)) throw Error('assignment mismatch');
  const task = path.resolve(root, 'runtime/loops', queue, 'tasks', taskId);
  const file = path.join(task, 'checkpoints', id + '.json');
  const fence = JSON.parse(fs.readFileSync(path.join(task, 'checkpoint-fence/fence.json'), 'utf8'));
  if (fence.reserved?.[id + '.json']?.runId !== run) throw Error('checkpoint reservation mismatch');
  return Object.freeze({ task, taskId, dir, run, file, id });
}

const mismatch = 'checkpoint assignment mismatch (file, task, checkpoint or run)';
const unbounded = 'expected bounded regular checkpoint';
const limit = 1024 * 1024;

function bounded(file, bytes) {
  const stat = fs.lstatSync(file);
  return stat.isFile() && stat.size <= limit && bytes <= limit && fs.realpathSync(file) === path.resolve(file);
}

export function readCheckpoint(file) {
  if (!bounded(file, 0)) throw Error(unbounded);
  const raw = fs.readFileSync(file);
  if (raw.length > limit) throw Error(unbounded);
  return JSON.parse(raw);
}

export function identityErrors(expected, file, cp, bytes = 0) {
  if (path.resolve(file) !== expected.file || cp?.task_id !== expected.taskId ||
      cp?.checkpoint_id !== expected.id || cp?.loop_run_id !== expected.run) return [mismatch];
  return bounded(file, bytes) ? [] : [unbounded];
}

// The native reviewer normally keeps blocked status on protocol errors.
// A checkpoint outside this assignment cannot request or settle a gate.
export function invalidAssignment(errors) {
  return errors.includes(mismatch) || errors.includes(unbounded);
}

// Notification runs in a separate process after the runner seals reviewed bytes.
export function gateAllowed(queue, taskId, folder, file, cp, raw) {
  if (queue === shared && !fs.readdirSync(folder).some(name => name.endsWith('.scope-before.json')))
    return true; // Preserve native shared tasks that predate this extension.
  const name = path.basename(file);
  const fence = JSON.parse(fs.readFileSync(path.join(folder, 'checkpoint-fence/fence.json')));
  const seal = fence.sealed?.[name];
  if (!seal?.runId || seal.sha256 !== createHash('sha256').update(raw).digest('hex')) return false;
  const expected = { taskId, file: path.resolve(folder, 'checkpoints', name),
    id: path.basename(name, '.json'), run: seal.runId };
  if (identityErrors(expected, file, cp, raw.length).length) return false;
  const rejection = path.join(folder, 'rejected-submissions', seal.sha256 + '.json');
  return !fs.existsSync(rejection) || !invalidAssignment(JSON.parse(fs.readFileSync(rejection)));
}
