// Which of a task's earlier answers belong to the current round: a worker
// prompt note that sorts the task's gates by its last finished run. It is
// advisory text only; it grants nothing and changes no gate.
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { dispatchFailureClassification } from './dispatch-classification.mjs';

// Runs that ended before the worker finished its turn (interrupted, stopped
// with the runner, lease lost, never started): an answer they took up was
// never acted on, so it still belongs to the next round. A run that handed
// off its context did finish its turn, whatever its status.
const UNFINISHED_TURN_STATUSES = new Set(['runtime_interrupted', 'runtime_blocked', 'runtime_error', 'blocked_preflight', 'worktree_failed', 'superseded', 'stopped', 'lease_lost', 'unknown']);

function turnFinished(run, retry = {}) {
  // The last attempt says whether the worker itself ended its turn, or was
  // cut off (killed, timed out, canceled).
  const last = run?.dispatchAttempts?.at(-1)?.result;
  const cutOff = Boolean(last && (last.aborted || last.timedOut || last.canceled));
  // A stop or lease loss after the handoff was judged leaves no top-level
  // verdict: read the one stored on the last attempt.
  const verdict = run?.dispatchFailureClassification ?? run?.dispatchAttempts?.at(-1)?.failureClassification ?? null;
  const category = String(verdict?.category ?? '');
  // A validated handoff (the runner checked it against this run's checkpoint)
  // finished the turn, even if the worker then hit its timeout. A failed
  // handoff (handoff_*) finished it only if the worker was not cut off; a
  // queue pattern that merely reuses such a name for a recoverable
  // interruption is not a handoff.
  if (category === 'context_handoff') return true;
  if (category.startsWith('handoff_') && !verdict?.recoverableRuntime) return !cutOff;
  // Stopped, lease lost, or failed in one of the runner's own steps after
  // the worker exited on its own: it finished, unless that exit was itself an
  // interrupted turn (an incomplete-turn trailer, a dropped connection).
  if (run?.leaseLost || run?.status === 'runtime_error') {
    if (!last || cutOff) return false;
    // The runner's own verdict on the full output when the record has it; the
    // record keeps only a tail of each stream, so classify that only for older
    // records.
    const judged = run.dispatchAttempts.at(-1).failureClassification ?? dispatchFailureClassification(last, retry);
    return !judged.recoverableRuntime;
  }
  return !UNFINISHED_TURN_STATUSES.has(run?.status);
}
const ANSWERED_STATUSES = new Set(['resolved', 'consumed', 'satisfied']);

// Sort the task's gates. An answer is taken up (consumed) when a run of the
// task is prepared: taken up after the task's last run that finished its turn,
// it is this round's (current); taken up before, an earlier round used it
// (historical); not answered yet, it is pending. A gate of another task, or
// one without a usable id, is left out rather than spoiling the rest.
export function classify(task, context, runs, retry = {}) {
  if (context?.task_id !== undefined && context.task_id !== task.id) throw new Error('human input context belongs to another task');
  let cutoff = 0;
  for (const run of runs) {
    if (run?.taskId !== task.id || !turnFinished(run, retry)) continue;
    const at = Date.parse(run.finishedAt);
    if (Number.isFinite(at)) cutoff = Math.max(cutoff, at);
  }
  const historical = [];
  const pending = [];
  const current = [];
  for (const gate of Array.isArray(context?.gates) ? context.gates : []) {
    const id = typeof gate?.checkpoint_id === 'string' && gate.checkpoint_id ? gate.checkpoint_id : null;
    if (!id || (typeof gate.gate_id === 'string' && !gate.gate_id.startsWith(`${task.id}:`))) continue;
    if (gate.status === 'waiting_for_human') pending.push(id);
    // Satisfied: a later checkpoint already acted on the answer.
    else if (gate.status === 'satisfied') historical.push(id);
    else if (ANSWERED_STATUSES.has(gate.status)) {
      const takenUpAt = Date.parse(gate.consumed_at ?? gate.resolved_at ?? '');
      if (Number.isFinite(takenUpAt) && takenUpAt > cutoff) current.push(id);
      else historical.push(id);
    }
  }
  return { historical, pending, current };
}

const TEXT = {
  en: {
    intro: 'Answers by round', sep: '; ', end: '.',
    current: (ids) => `answered for this round: ${ids}; act on them within the scope, expiry and limits they state`,
    historical: (ids) => `answered in earlier rounds: ${ids}; already used, do not ask them again, and do not reuse a single-use or expired approval for a new action`,
    pending: (ids) => `still waiting for a person: ${ids}; do not do what they ask until they are answered`,
    note: 'This sorting is a reading aid: the answers themselves, with their stated scope, are what count.'
  },
  zh: {
    intro: '按轮次区分的回答', sep: '；', end: '。',
    current: (ids) => `本轮的回答：${ids}；按回答里写明的范围、期限和限制执行`,
    historical: (ids) => `之前轮次的回答：${ids}；已经用过，不要再问，也不要把一次性或已过期的批准用于新的操作`,
    pending: (ids) => `仍在等人回答：${ids}；回答之前不要执行其中请求的操作`,
    note: '这只是帮助阅读的分类：以回答本身及其写明的范围为准。'
  }
};

// The prompt note, or null when the task has no gates (nothing to sort) or
// its records cannot be read (the context file alone is then authoritative).
export async function lifecycleHint(task, contextFile, language = 'en') {
  const text = TEXT[language === 'zh' ? 'zh' : 'en'];
  let state;
  try {
    const context = JSON.parse(await readFile(contextFile, 'utf8'));
    if (!Array.isArray(context?.gates) || !context.gates.length) return null;
    // <queue>/tasks/<task id>/human_input_context.json -> <queue>/runs
    const runsDir = path.resolve(path.dirname(contextFile), '..', '..', 'runs');
    const runs = [];
    const names = await readdir(runsDir);
    if (task.runPath && !names.includes(path.basename(task.runPath))) return null;
    for (const name of names) {
      if (!name.endsWith(`_${task.id}.json`)) continue;
      // Partial history can make an already-used approval look current.
      const run = JSON.parse(await readFile(path.join(runsDir, name), 'utf8'));
      if (!run?.taskId || !Number.isFinite(Date.parse(run.finishedAt))) return null;
      runs.push(run);
    }
    // The queue's own recoverable patterns, as the dispatcher received them.
    let retry = {};
    try { retry = JSON.parse(process.env.LOOP_DISPATCH_RETRY_JSON || '{}') || {}; } catch { /* defaults */ }
    state = classify(task, context, runs, retry);
  } catch {
    return null;
  }
  const parts = [];
  if (state.current.length) parts.push(text.current(state.current.join(', ')));
  if (state.historical.length) parts.push(text.historical(state.historical.join(', ')));
  if (state.pending.length) parts.push(text.pending(state.pending.join(', ')));
  if (!parts.length) return null;
  return `${text.intro}${text === TEXT.zh ? '：' : ': '}${parts.join(text.sep)}${text.end} ${text.note}`;
}
