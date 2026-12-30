// Pure queue policy. The caller reads the task and publishes all effects
// under the queue gate lock. The original run is a historical record.
// A superseded ordinary question can be closed by its replacement checkpoint.
// A park or an authorization needs its own explicit recovery event.
export function refreshMode(location, task, prior, superseded = false) {
  if (location === 'waiting') {
    const parked = task?.parked?.state && task.parked.state !== 'runnable';
    if (parked || task?.waitingOnAuthorization || task?.waitKind === 'deferred_authorization' ||
        (task?.waitingGateId && !superseded)) return 'waiting';
  }
  if (['failed', 'done', 'waiting'].includes(location)) return 'judge';
  if (location !== 'inbox') return 'protected';
  // A stopped batch can still have batch_in_progress on older versions.
  // Only a dispatcher-owned continuation may consume queued work.
  const batch = prior?.outcome === 'project_in_progress' && prior.batch_in_progress &&
    !prior.stopped_continuation && task.continuationKind === 'batch' &&
    task.finishedAt && task.projectContinuedAt === task.finishedAt &&
    ![task.requeuedAt, task.orphanRecoveredAt, task.runtimeInterruptedAt].some(at => at && at >= task.finishedAt);
  return batch ? 'continue' : 'pending';
}

export function clearReviewState(task) {
  const next = { ...task };
  delete next.reviewRequiredForRun;
  delete next.humanApprovedAt;
  delete next.humanReviewDecision;
  delete next.waitingOnAuthorization;
  delete next.pendingAuthorizations;
  delete next.waitingGateId;
  delete next.waitKind;
  delete next.waitingSince;
  return next;
}

export function queueStatus(dispatch, judgement) {
  if (!judgement) return dispatch;
  if (judgement.outcome === 'blocked' &&
      ['runtime_interrupted', 'runtime_blocked', 'failed', 'verify_failed'].includes(dispatch)) return 'needs_human_input';
  if (dispatch !== 'completed') return dispatch;
  if (judgement.waiting_on_authorization) return 'needs_human_input';
  return judgement.outcome === 'ready_to_apply' ? 'completed' : judgement.outcome;
}

export function refreshTransition(location, judgement, approved) {
  if (location === 'waiting' && judgement.waiting_on_authorization) {
    return { destination: 'waiting', status: 'waiting_for_human' };
  }
  const status = approved && judgement.outcome === 'ready_for_human_review'
    ? 'completed' : queueStatus('completed', judgement);
  const destination = status === 'completed' ? 'done' : status === 'project_in_progress' ? 'inbox' : 'failed';
  return { destination, status };
}

// Approval is evidence for one attempt. The requirement to review survives
// invalidating that evidence and rebuilding the replaceable judgement.
export function requiresReview(task, original, prior) {
  return original?.outcome === 'ready_for_human_review' || prior?.execution_review_required === true ||
    task.status === 'ready_for_human_review' || Boolean(task.humanApprovedAt) ||
    Boolean(task.runPath && task.reviewRequiredForRun === task.runPath);
}

// Review can stop continuation, but cannot waive an independent submission
// or settle an authorization. Ordinary unfinished work can still continue.
export function reviewDisposition(outcome, { deferred, waiting, review, missingSubmission, rejected }) {
  if (waiting || (deferred && review)) return 'wait';
  if (!['ready_to_apply', 'project_in_progress', 'ready_for_human_review'].includes(outcome)) return 'keep';
  if (!deferred && missingSubmission && (rejected || review || outcome !== 'project_in_progress')) return 'revise';
  return review && outcome !== 'ready_for_human_review' ? 'review' : 'keep';
}

export function canApprove(check, judgement) {
  return ['already_current', 'refreshed'].includes(check.outcome) &&
    ['completed', 'ready_for_human_review'].includes(check.status) &&
    ['ready_for_human_review', 'ready_to_apply'].includes(judgement?.outcome) &&
    !judgement.missing_item_submission && !judgement.waiting_on_authorization && !judgement.coverage?.deferred_gates;
}

export function revisionSource(location, outcome, decision) {
  if (!['done', 'failed'].includes(location)) return null;
  if (decision === 'request_changes') return 'human';
  if (decision || location !== 'failed') return null;
  return outcome === 'needs_revision' ? 'acceptance' : null;
}

// What an acceptance review found, as text. Reviews record what failed or is
// blocked as { check, evidence, suggested_fix } and what passed as strings.
export function reviewFindings(review) {
  const text = (item) => typeof item === 'object' && item !== null
    ? [item.check, item.evidence].filter(Boolean).join(': ') || JSON.stringify(item)
    : String(item);
  const list = (value) => (Array.isArray(value) ? value : value == null ? [] : [value]).map(text);
  return { failed: [...list(review?.failed), ...list(review?.blocked)], passed: list(review?.passed) };
}
