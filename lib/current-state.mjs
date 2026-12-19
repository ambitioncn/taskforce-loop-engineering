// The worker's compact view of a task: what to work on now, without the
// checkpoint history.
//
// A long task accumulates hundreds of checkpoints and reviews. Workers that
// reread all of them each run spend most of a turn re-investigating items
// that were resolved long ago. Before each dispatch the runner writes
// current_state.json next to the dev plan: the current plan and milestone,
// the open items of the effective (latest) acceptance reviews only, pending
// amendments, and the newest checkpoint of each milestone. The full history
// stays where it was (checkpoints/, reviews/) for the worker to consult on
// demand. The file is bounded (MAX_CURRENT_STATE_BYTES) however long the
// history is.

export const CURRENT_STATE_FILE = 'current_state.json';
export const MAX_CURRENT_STATE_BYTES = 48 * 1024;

// Worker prompt texts, written into the generated dispatchers (OpenClaw,
// Hermes, WorkBuddy). The doctors treat a dispatcher without
// LOOP_CURRENT_STATE_FILE as outdated.
export const CURRENT_STATE_LABEL = {
  en: 'Current state (read this first, not the checkpoint history)',
  zh: '当前状态（先读这个文件，不要通读检查点历史）'
};
export const CHECKPOINT_BATCH_INSTRUCTION = {
  en: 'CHECKPOINT BATCHES: Read the current state file first, not the checkpoint history: it lists the current plan and milestone, the open items from the latest acceptance reviews, pending amendments and the newest checkpoint of each milestone. Findings it does not list as open items are resolved; do not re-investigate them (when it says the list was shortened, the review files have the rest). Open an older checkpoint or review only when you need a specific detail from it. Within this run keep rewriting the one checkpoint assigned to it (checkpoint_schema.checkpoint_id in the development plan) instead of writing a new checkpoint for each small fix or correction. Set status ready_for_acceptance only when the deliverable batch is complete, verified and acceptable; until then keep status in_progress with the remaining work in next_action, and still record in verification what you have checked so far (without it the run goes back for revision instead of continuing).',
  zh: '检查点批次：先读取当前状态文件，不要通读检查点历史：它列出当前计划和里程碑、最新验收评审中的待处理项、待应用的补充要求，以及每个里程碑最新的检查点。没有列为待处理项的问题都已解决，不要重新调查（如果文件注明列表被截短，其余的在评审文件里）。只有需要某个旧细节时才打开旧的检查点或评审。本轮内持续改写分配给本轮的那一个检查点（开发计划中的 checkpoint_schema.checkpoint_id），不要每做一个小修复或更正就写一个新检查点。只有交付批次整体完成、已验证且可以验收时，才把状态设为 ready_for_acceptance；在此之前保持 in_progress，并在 next_action 写明剩余工作，同时在 verification 里记录目前已经验证过的内容（没有 verification 的 in_progress 检查点会被退回修订，而不是继续）。'
};

const LIMITS ={ milestones: 40, openReviews: 12, itemsPerReview: 8, evidence: 40, amendments: 10, text: 400 };

export function clip(value, max = LIMITS.text) {
  if (value === null || value === undefined) return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (text === undefined) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

const checkpointNumber = (id) => Number(String(id ?? '').match(/^cp(\d+)$/)?.[1] ?? -1);
const timestamp = (value) => (typeof value === 'string' && Number.isFinite(Date.parse(value)) ? Date.parse(value) : -1);
const sequenceOf = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : -1);

// Newest first by the checkpoint's own clocks, then by its id number. Only
// used to pick what to show; acceptance never reads this order.
export function newestFirst(a, b) {
  return (sequenceOf(b.sequence) - sequenceOf(a.sequence))
    || (timestamp(b.checkpointCreatedAt) - timestamp(a.checkpointCreatedAt))
    || (checkpointNumber(b.checkpointId) - checkpointNumber(a.checkpointId));
}

function reviewItems(details) {
  const items = [];
  for (const item of details?.failed ?? []) {
    items.push({ kind: 'failed', check: item?.check ?? 'unknown', evidence: clip(item?.evidence), fix: clip(item?.suggested_fix, 240) });
  }
  for (const item of details?.blocked ?? []) {
    const object = item && typeof item === 'object';
    items.push({ kind: 'blocked', check: object ? item.check ?? 'blocker' : 'blocker', evidence: clip(object ? item.evidence ?? item : item), fix: clip(object ? item.suggested_fix ?? null : null, 240) });
  }
  return items;
}

// plan: the dev plan object. allReviews: every review summary of the
// pre-dispatch pass. effective: the effective (latest) reviews. details:
// Map checkpointId -> { failed, blocked, summary, status } for the reviews
// shown. assigned: { checkpoint_id, file }. paths: { devPlan, checkpointsDir,
// reviewsDir, amendmentsDir }.
export function buildCurrentState({ plan, allReviews = [], effective = [], details = new Map(), assigned = null, paths = {}, now = new Date() }) {
  const planned = Array.isArray(plan?.checkpoints) ? plan.checkpoints : [];
  const acceptedIds = new Set(effective.filter((review) => review.status === 'accepted').map((review) => review.milestoneId ?? review.checkpointId));
  const currentMilestone = plan?.checkpoint_schema?.milestone_id ?? null;
  const milestones = planned.map((cp) => ({ id: cp?.id ?? null, goal: clip(cp?.goal, 240), accepted: acceptedIds.has(cp?.id) }));
  // Keep the current milestone and the open ones first when the plan is long.
  const milestoneOrder = [...milestones].sort((a, b) => Number(b.id === currentMilestone) - Number(a.id === currentMilestone) || Number(a.accepted) - Number(b.accepted));

  const open = effective.filter((review) => review.status !== 'accepted').sort(newestFirst);
  const openItems = open.slice(0, LIMITS.openReviews).map((review) => {
    const detail = details.get(review.checkpointId) ?? null;
    let items = reviewItems(detail);
    // The previous run's unfinished batch is not a finding to fix in its old
    // file: the work goes on in this run's assigned checkpoint.
    if (review.phaseOnly === true && assigned?.checkpoint_id && review.checkpointId !== assigned.checkpoint_id
      && (review.milestoneId ?? null) === (assigned.milestone_id ?? null)) {
      items = [{ kind: 'batch_in_progress', check: 'batch_in_progress', evidence: clip(`The batch was left in_progress${detail?.summary ? `: ${detail.summary}` : ''}.`), fix: `Continue it and write the result to this run's assigned checkpoint ${assigned.checkpoint_id} (not to ${review.checkpointId}).` }];
    }
    if (review.invalidCheckpoint) items = [{ kind: 'failed', check: 'invalid_checkpoint', evidence: clip(review.finding ?? 'Checkpoint is invalid JSON or not an object.'), fix: 'Repair it with an explicit revision from validated history.' }];
    if (review.amendmentUnconfirmed) items.push({ kind: 'failed', check: 'amendment_unconfirmed', evidence: `This checkpoint does not record amendment ${review.amendmentUnconfirmed}.`, fix: 'Apply the amendment and copy amendment_version and its matching amendment_ack from the refreshed checkpoint schema.' });
    if (!items.length) items.push({ kind: review.status === 'blocked' ? 'blocked' : 'failed', check: 'acceptance_review', evidence: `Acceptance review status is ${review.status}.`, fix: `See ${review.file ?? 'the review file'}.` });
    return {
      checkpoint_id: review.checkpointId,
      milestone_id: review.milestoneId ?? null,
      review_status: review.status,
      checkpoint_file: review.checkpointFile ?? review.file ?? null,
      items: items.slice(0, LIMITS.itemsPerReview),
      ...(items.length > LIMITS.itemsPerReview ? { more_items: items.length - LIMITS.itemsPerReview } : {})
    };
  });

  const applied = Math.max(0, ...allReviews.map((review) => Number(review.amendmentVersion) || 0));
  const amendments = Array.isArray(plan?.amendments) ? plan.amendments : [];
  const pendingAmendments = amendments.filter((item) => (Number(item?.sequence) || 0) > applied)
    .slice(-LIMITS.amendments)
    .map((item) => ({ sequence: Number(item.sequence) || 0, instruction: clip(item.instruction, 600), file: item.artifact ?? null }));

  // Newest checkpoint of each milestone (or of each checkpoint without one).
  const newest = new Map();
  for (const review of [...allReviews].filter((review) => !review.invalidCheckpoint).sort(newestFirst)) {
    const key = review.milestoneId ?? review.checkpointId;
    if (!newest.has(key)) newest.set(key, review);
  }
  const evidence = [...newest.values()].sort(newestFirst).slice(0, LIMITS.evidence).map((review) => {
    const detail = details.get(review.checkpointId) ?? null;
    return {
      milestone_id: review.milestoneId ?? null,
      checkpoint_id: review.checkpointId,
      status: detail?.status ?? null,
      review_status: review.status,
      sequence: Number.isSafeInteger(review.sequence) ? review.sequence : null,
      created_at: review.checkpointCreatedAt ?? null,
      summary: clip(detail?.summary ?? null, 300),
      file: review.checkpointFile ?? null
    };
  });
  const sequences = allReviews.map((review) => review.sequence).filter((value) => Number.isSafeInteger(value));

  const state = {
    version: 1,
    task_id: plan?.task_id ?? null,
    generated_by: 'runner_current_state_v1',
    generated_at: now.toISOString(),
    read_me: 'Work from this file. Open items are the only unresolved review findings: anything not listed is resolved; do not re-investigate it. Read history only when you need a specific older detail.',
    plan: {
      file: paths.devPlan ?? null,
      current_milestone: currentMilestone,
      milestones: milestoneOrder.slice(0, LIMITS.milestones),
      ...(milestones.length > LIMITS.milestones ? { more_milestones: milestones.length - LIMITS.milestones } : {})
    },
    assigned_checkpoint: assigned,
    open_items: openItems,
    ...(open.length > LIMITS.openReviews ? { more_open_reviews: open.length - LIMITS.openReviews } : {}),
    pending_amendments: pendingAmendments,
    latest_amendment_applied: applied,
    latest_evidence: evidence,
    ...(newest.size > LIMITS.evidence ? { more_evidence: newest.size - LIMITS.evidence } : {}),
    max_sequence: sequences.length ? Math.max(...sequences) : null,
    history: {
      checkpoints_dir: paths.checkpointsDir ?? null,
      reviews_dir: paths.reviewsDir ?? null,
      amendments_dir: paths.amendmentsDir ?? null,
      checkpoint_count: allReviews.length,
      note: 'Full history. Read only when you need a specific older detail; never reread all of it.'
    }
  };
  // Room for the longer read_me below.
  const bounded = boundCurrentState(state, MAX_CURRENT_STATE_BYTES - 512);
  // A shortened list does not mean the rest is resolved.
  const shortened = bounded.truncated || bounded.more_open_reviews || bounded.open_items.some((entry) => entry.more_items);
  return shortened
    ? { ...bounded, read_me: `Work from this file. Open items were shortened to fit: more unresolved findings are in ${paths.reviewsDir ?? 'the review files'} (reviews whose status is not accepted). Read history only when you need a specific older detail.` }
    : bounded;
}

// A last guard: halve the lists until the file fits.
export function boundCurrentState(state, maxBytes = MAX_CURRENT_STATE_BYTES) {
  let current = state;
  for (let round = 0; round < 12 && Buffer.byteLength(`${JSON.stringify(current, null, 2)}\n`) > maxBytes; round += 1) {
    const half = (list) => list.slice(0, Math.max(1, Math.floor(list.length / 2)));
    current = {
      ...current,
      truncated: true,
      plan: { ...current.plan, milestones: half(current.plan.milestones) },
      open_items: half(current.open_items).map((entry) => ({ ...entry, items: half(entry.items), ...(entry.items.length > Math.max(1, Math.floor(entry.items.length / 2)) || entry.more_items ? { more_items: (entry.more_items ?? 0) + entry.items.length - Math.max(1, Math.floor(entry.items.length / 2)) } : {}) })),
      pending_amendments: half(current.pending_amendments),
      latest_evidence: half(current.latest_evidence)
    };
  }
  return current;
}
