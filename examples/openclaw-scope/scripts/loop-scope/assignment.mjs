import fs from 'node:fs';
import path from 'node:path';
import { scope } from './router.mjs';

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

export function identityErrors(expected, file, cp) {
  if (path.resolve(file) !== expected.file || cp?.task_id !== expected.taskId ||
      cp?.checkpoint_id !== expected.id || cp?.loop_run_id !== expected.run)
    return ['checkpoint assignment mismatch (file, task, checkpoint or run)'];
  if (!fs.lstatSync(file).isFile() || fs.realpathSync(file) !== expected.file)
    return ['expected assigned regular checkpoint'];
  return [];
}
