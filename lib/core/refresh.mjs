import {verifySupplement} from './supplement.mjs';
// Judging a task again from its current evidence.
import { createHash } from 'node:crypto';
import { readFile, rename } from 'node:fs/promises';
import path from 'node:path';
import { refreshMode, refreshTransition, requiresReview } from '../acceptance-state.mjs';
import { sealedCheckpointCopies } from '../checkpoint-fence.mjs';
import { legacyRiskReasons } from '../task-risk.mjs';
import { canonicalJson, exists, listJson, normalizeLoopId, readJson, workspaceRunFile, writeJson } from './base.mjs';
import { ensureQueueDirs, findTaskFile, queueSubdirFor, taskRuntimeDirFor } from './queue-files.mjs';
import { normalizeProjectId, readItemReview, taskItemSubmission } from './project-store.mjs';
import { requestedFiles } from './evidence.mjs';
import { taskRevisionLineage, buildAcceptancePlan, buildDevPlan, buildTaskContract } from './contract.mjs';
import {
  closeWaitingGatesForTask, gateCheckpointSuperseded, materializableDeferredGates, withGateLock
} from './gate-store.mjs';
import {
  acceptanceEvidenceDigest, acceptancePolicyVersion, openAuthorizations, reviewedCheckpointDigests,
  settledDeferredGateActions, writeAcceptanceReviews, writeFinalJudgement, writeRevisionRequest
} from './judging.mjs';

export async function refreshTaskAcceptance(root, options = {}) {
  const queue = normalizeLoopId(options.queue);
  if (!options.taskId) throw new Error('queue-acceptance-refresh requires --task-id.');
  await ensureQueueDirs(root, queue);
  return withGateLock(root, queue, () => refreshTaskAcceptanceLocked(root, queue, options.taskId));
}

// Refreshes replace final_judgement.json, but never the dispatch record.
// Older runs have a terminal status and review digests without a full
// execution snapshot. Do not infer a successful dispatch from a checkpoint.
async function acceptanceExecution(root, queue, task, prior) {
  const file = workspaceRunFile(root, task.runPath);
  const run = file ? await readJson(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }) : null;
  if (run && (run.taskId !== task.id || run.queue !== queue)) throw new Error('Run does not belong to this queue task.');
  const original = run?.finalJudgement;
  const status = run?.status ?? task.status;
  const dispatchStatus = original?.dispatchStatus ?? prior?.dispatch_status ??
    (['failed', 'verify_failed', 'runtime_interrupted', 'runtime_blocked', 'needs_human_input',
      'runtime_error', 'worktree_failed', 'blocked_preflight'].includes(status) ? status : 'completed');
  return {
    run, dispatchStatus,
    integrityIssues: original?.integrityIssues ?? prior?.integrity_issues ?? [],
    reviewRequired: requiresReview(task, original, prior),
    stoppedContinuation: original?.stoppedContinuation ?? prior?.stopped_continuation,
    stoppedBatch: original?.stoppedBatch ?? prior?.stopped_batch ?? (prior?.stopped_continuation ? prior.batch_in_progress : null),
    invalidBaseline: original?.invalidCheckpointBaseline === true || prior?.invalid_checkpoint_baseline === true
  };
}

// A decision covers the evidence seen at approval, which can differ from
// the original dispatch. Never substitute the run's digest for that receipt.
async function approvalMatches(root, queue, task, run, prior, judgement, contract, acceptance, plan, reviews) {
  const decision = (await latestHumanDecision(root, queue, task.id))?.decision;
  if (decision?.decision !== 'approve' || decision.task_id !== task.id || decision.queue !== queue ||
      decision.created_at !== task.humanApprovedAt) return false;
  // Never backfill an old receipt with today's file contents.
  if (Object.values(judgement.delivery_digests ?? {}).includes(null) ||
      canonicalJson(decision.delivery_digests) !== canonicalJson(judgement.delivery_digests)) return false;
  if (Object.hasOwn(decision, 'evidence_digest') || Object.hasOwn(decision, 'run_path')) {
    return decision.run_path === (task.runPath ?? null) && decision.evidence_digest === judgement.evidence_digest;
  }
  // Intermediate versions recorded the digest only in the live judgement.
  if (prior?.evidence_digest) {
    return prior.outcome === 'ready_for_human_review' && prior.evidence_digest === judgement.evidence_digest;
  }
  // Pre-digest versions recorded individual checkpoint digests. Only migrate
  // reproducible plans. A matching number of checks is not proof of content.
  if (run?.finalJudgement?.evidenceDigest || run?.finalJudgement?.outcome !== 'ready_for_human_review' ||
      run.taskContract?.requiresHumanGate !== contract.requires_human_gate ||
      run.taskContract?.riskLevel !== contract.risk_level ||
      run.devPlan?.plannedCheckpoints !== plan.checkpoints?.length) return false;
  const matches = (actual, expected) =>
    canonicalJson(actual) === canonicalJson({ ...expected, created_at: actual.created_at });
  const expectedContract = buildTaskContract(queue, task, {
    workspace: root, historicalPatterns: contract.historical_patterns,
    riskLevel: run.taskContract.riskLevel, requiresHumanGate: run.taskContract.requiresHumanGate,
    // Reconstruct old explanations from the request, never from the file under review.
    riskReasons: task.riskAssessment === 'model_assessed' ? undefined : legacyRiskReasons(task)
  });
  if (!matches(contract, expectedContract) || !matches(acceptance, buildAcceptancePlan(contract)) ||
      !matches(plan, buildDevPlan(contract, acceptance))) return false;
  const original = reviewedCheckpointDigests(run.acceptanceReviews);
  const now = reviewedCheckpointDigests(reviews);
  return original.size > 0 && original.size === now.size &&
    [...original].every(([name, digest]) => digest && now.get(name) === digest);
}

// The task that actually reviewed this submission must have recorded a
// verdict. Editing its summary cannot supply one, even after a restart.
export async function missingItemVerdict(root, task) {
  if (!task.itemReview?.project) return false;
  const { project, item } = task.itemReview;
  const state = await readItemReview(root, normalizeProjectId(project), item);
  const submission = state.submissions.find(entry => entry.reviewTask?.taskId === task.id);
  return !submission?.reviews?.some(review => review.reviewerTaskId === task.id &&
    ['accept', 'reject'].includes(review.verdict));
}

// Approval and refresh serialize the judgement, queue move and decision
// under the same lock. A refresh never substitutes for a pending run.
export async function refreshTaskAcceptanceLocked(root, queue, taskId, { revalidate = false } = {}) {
  const located = await findTaskFile(root, queue, taskId);
  if (!located) throw new Error(`Queue task not found: ${taskId}`);
  // A running task belongs to its dispatcher and a canceled one to the
  // operator; a refresh must never move either. Report instead.
  if (refreshMode(located.subdir) === 'protected') {
    return { queue, taskId, outcome: 'not_refreshable', subdir: located.subdir, task: path.relative(root, located.file) };
  }
  const task = await readJson(located.file);
  let superseded = false;
  if (located.subdir === 'waiting' && task.waitKind === 'human_input' && task.waitingGateId) {
    const checkpointId = task.waitingGateId.slice(task.id.length + 1);
    superseded = await gateCheckpointSuperseded(root, queue, { task_id: task.id, checkpoint_id: checkpointId });
  }
  let supplementContext = {};
  if (task.projectId && task.backlogItemId && !task.itemReview) {
    const submission = await taskItemSubmission(root, task);
    if (submission?.state === 'accepted' && submission.submittedByTaskId &&
        !(await taskRevisionLineage(root, queue, task)).includes(submission.submittedByTaskId)) {
      const state = await readItemReview(root,task.projectId,task.backlogItemId);
      const approved = located.subdir === 'done' && task.humanApprovedAt;
      if (approved || state.submissions.at(-1)?.supplementOf) {
        const receipt = approved ? (await latestHumanDecision(root,queue,task.id))?.decision : null;
        if (approved && !receipt) throw Error('Missing approval');
        const producer = await verifySupplement(root,state,task,queue,receipt);
        if (producer!==submission.submittedByTaskId) throw Error('Changed submission');
        supplementContext = {projectItemSubmission:submission,projectItemSubmitterTaskIds:[task.id,producer]};
      }
    }
  }
  const dir = taskRuntimeDirFor(root, queue, task.id);
  const checkpointsDir = path.join(dir, 'checkpoints');
  const checkpointFiles = await listJson(checkpointsDir);
  const judgementFile = path.join(dir, 'final_judgement.json');
  const contractFile = path.join(dir, 'task_contract.json');
  const acceptanceFile = path.join(dir, 'acceptance_plan.json');
  const devFile = path.join(dir, 'dev_plan.json');
  const priorJudgement = await readJson(judgementFile).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const current = { queue, taskId, outcome: 'already_current', status: task.status, judgement: path.relative(root, judgementFile) };
  // Only a dispatcher can supersede a failed dispatch. Never consume a
  // requeue (including a runtime retry) by reviewing its preceding attempt.
  const mode = refreshMode(located.subdir, task, priorJudgement, superseded);
  if (mode === 'waiting') {
    return { queue, taskId, status: task.status, outcome: 'not_refreshable', subdir: 'waiting' };
  }
  if (mode === 'pending') return current;
  const execution = await acceptanceExecution(root, queue, task, priorJudgement);
  if (execution.dispatchStatus !== 'completed' || (task.runPath && !execution.run && !priorJudgement)) {
    return { queue, taskId, status: task.status, outcome: 'execution_not_completed' };
  }
  // No evidence yet differs from a previously judged delivery losing its
  // last checkpoint. The latter must go through the zero-coverage judge.
  if (!checkpointFiles.length && located.subdir !== 'done' && !priorJudgement?.coverage?.produced_checkpoints &&
      !execution.run?.checkpoints?.count) return { queue, taskId, outcome: 'no_checkpoints' };
  const reviewVerdictMissing = await missingItemVerdict(root, task);
  const contract = await readJson(contractFile);
  const currentDevPlan = await readJson(devFile);
  const acceptance = await readJson(acceptanceFile);
  const hasDeliveries = requestedFiles(task.body).length > 0 ||
    contract.amendments?.some(item => requestedFiles(item.instruction).length);
  // A legacy judgement without a digest is rebuilt once. File requirements
  // are live even when all plan and checkpoint contents are unchanged.
  // Item submissions, owner decisions and authorization stops live outside
  // the plan/checkpoint digest. Both refresh and approval must see them.
  const liveReview = revalidate || hasDeliveries || priorJudgement?.delivery_digests ||
    reviewVerdictMissing || contract.project_item || task.humanApprovedAt ||
    priorJudgement?.acceptance_policy_version !== acceptancePolicyVersion ||
    task.status === 'needs_revision' || task.waitingOnAuthorization || execution.integrityIssues.length || priorJudgement?.coverage?.deferred_gates;
  if (!liveReview && priorJudgement?.evidence_digest) {
    const digests = new Map();
    for (const file of checkpointFiles) {
      digests.set(file, createHash('sha256').update(await readFile(path.join(checkpointsDir, file))).digest('hex'));
    }
    if (priorJudgement.evidence_digest === acceptanceEvidenceDigest(contract, acceptance, currentDevPlan, digests)) return current;
  }
  const taskContract = { contract, file: path.relative(root, contractFile) };
  const acceptancePlan = { plan: acceptance, file: path.relative(root, acceptanceFile) };
  const devPlan = {
    plan: currentDevPlan,
    file: path.relative(root, devFile),
    checkpointsDir: path.relative(root, checkpointsDir),
    reviewsDir: path.relative(root, path.join(dir, 'reviews'))
  };
  const checkpoints = await checkpointSummary(root, devPlan);
  // Refreshable tasks are not active, so no worker is in flight.
  const acceptanceReviews = await writeAcceptanceReviews(root, queue, task, taskContract, acceptancePlan, devPlan, {
    beforeDispatch: true, refresh: true, worktreePath: execution.run?.worktree?.path
  });
  // A file-only refresh must not discard a runner's reason for requiring
  // review (for example a stopped continuation), or reopen an approval.
  if (!liveReview && priorJudgement?.outcome === 'ready_for_human_review' && priorJudgement.evidence_digest &&
      acceptanceReviews.count > 0 && acceptanceReviews.revise === 0 && acceptanceReviews.blocked === 0 &&
      priorJudgement.evidence_digest === acceptanceEvidenceDigest(contract, acceptance, currentDevPlan, reviewedCheckpointDigests(acceptanceReviews))) {
    return current;
  }
  const finalJudgement = await writeFinalJudgement(root, queue, task, taskContract, acceptancePlan, devPlan, checkpoints, acceptanceReviews, {
    // The operator's refresh judged the checkpoints as they are now (including
    // hand edits): seal those, so the next run does not undo them.
    ...supplementContext,
    sealReviewed: true,
    refresh: true,
    dispatchStatus: execution.dispatchStatus,
    integrityIssues: execution.integrityIssues,
    executionReviewRequired: execution.reviewRequired,
    stoppedContinuation: execution.stoppedContinuation,
    waitingOnAuthorization: task.waitingOnAuthorization === true,
    pendingAuthorizations: task.waitingOnAuthorization
      ? task.pendingAuthorizations ?? await sealedAuthorizations(dir, task.id, priorJudgement) : [],
    itemReview: Boolean(task.itemReview),
    reviewVerdictMissing,
    // A stopped batch still needs the assigned checkpoint to distinguish
    // an unfinished phase from failed verification. Its review remains due.
    stoppedBatch: execution.stoppedBatch,
    assignedCheckpointId: mode === 'continue' ? priorJudgement?.batch_in_progress
      : execution.reviewRequired ? execution.stoppedBatch : null,
    invalidCheckpointBaseline: execution.invalidBaseline,
    priorAcceptedMilestoneIds: priorJudgement?.no_progress_continuation === true
      ? priorJudgement.no_progress_accepted_milestone_baseline : null,
    priorCheckpointCount: priorJudgement?.no_progress_continuation === true
      ? priorJudgement.coverage?.produced_checkpoints : null,
    priorPlannedCheckpointCount: priorJudgement?.no_progress_continuation === true
      ? (priorJudgement.no_progress_plan_baseline ?? priorJudgement.coverage?.planned_checkpoints) : null
  });
  // The judge requests review even after approval. An unchanged request
  // for that same review must not reopen the task. A broken file still fails.
  const judged = finalJudgement.judgement;
  const approved = located.subdir === 'done' && task.humanApprovedAt &&
    ['ready_for_human_review', 'ready_to_apply'].includes(judged.outcome) &&
    await approvalMatches(root, queue, task, execution.run, priorJudgement, judged, contract, acceptance, currentDevPlan, acceptanceReviews);
  const { status, destination: destinationName } = refreshTransition(located.subdir, judged, approved);
  if (destinationName === 'waiting') return { ...current, outcome: 'refreshed' };
  // Preserve the immutable run's revision request. A refreshed request has
  // its own file and is selected only while that judgement remains current.
  if (status === 'needs_revision') {
    await writeRevisionRequest(root, queue, task, taskContract, acceptancePlan, devPlan, finalJudgement, acceptanceReviews, { refresh: true });
  }
  const destination = path.join(queueSubdirFor(root, queue, destinationName), path.basename(located.file));
  if (!await exists(located.file)) {
    const now = await findTaskFile(root, queue, task.id);
    return { queue, taskId, outcome: 'task_moved', status, judgement: finalJudgement.file, subdir: now?.subdir ?? null };
  }
  const refreshed = { ...await readJson(located.file), status: status === 'project_in_progress' ? 'queued' : status, acceptanceRefreshedAt: new Date().toISOString() };
  if (task.runPath && (execution.reviewRequired || judged.outcome === 'ready_for_human_review')) {
    refreshed.reviewRequiredForRun = task.runPath;
  }
  recordAuthorizationWait(refreshed, judged.waiting_on_authorization, judged);
  // An invalidated approval remains available as history. A corrected
  // delivery must be reviewable again without forcing an overwrite.
  if (!approved) {
    if ((await latestHumanDecision(root, queue, task.id))?.decision.decision === 'approve') {
      await archiveHumanReviewDecision(root, queue, task.id, refreshed.acceptanceRefreshedAt);
    }
    delete refreshed.humanApprovedAt;
    delete refreshed.humanReviewDecision;
  }
  if (destination !== located.file) await rename(located.file, destination);
  // A task still requiring authorization keeps its gate. A superseded
  // question cannot requeue a completed task or a fresh continuation.
  if (destinationName === 'done' || (destinationName === 'inbox' && !judged.coverage.deferred_gates)) {
    await closeWaitingGatesForTask(root, queue, task.id, 'superseded', 'acceptance_refresh');
    delete refreshed.waitingGateId;
    delete refreshed.waitKind;
    delete refreshed.waitingSince;
  }
  await writeJson(destination, refreshed);
  return {
    queue,
    taskId: task.id,
    outcome: 'refreshed',
    status,
    checkpointCount: checkpoints.count,
    accepted: acceptanceReviews.accepted,
    judgement: finalJudgement.file,
    task: path.relative(root, destination)
  };
}

export function recordAuthorizationWait(task, waiting, judgement) {
  if (waiting) {
    task.waitingOnAuthorization = true;
    task.pendingAuthorizations = judgement.pending_authorizations;
  } else {
    delete task.waitingOnAuthorization;
    delete task.pendingAuthorizations;
  }
}

async function sealedAuthorizations(dir, taskId, prior, history = false) {
  const ids = prior?.coverage?.effective_review_ids;
  const reviews = [];
  for await (const bytes of sealedCheckpointCopies(dir, { history })) {
    let cp;
    try { cp = JSON.parse(bytes); } catch { continue; }
    if (cp?.task_id !== taskId || (!history && ids?.length && !ids.includes(cp.checkpoint_id))) continue;
    reviews.push({
      taskId, checkpointId: cp.checkpoint_id, sequence: cp.sequence, checkpointCreatedAt: cp.created_at,
      deferredGates: materializableDeferredGates(cp),
      // Historical copies can establish a request, never grant it.
      settledGateActions: history ? [] : settledDeferredGateActions(cp)
    });
  }
  const { openGates: pending } = openAuthorizations(reviews, taskId);
  if (!pending.length && !history) return sealedAuthorizations(dir, taskId, prior, true);
  return pending;
}

// A decision on a task's previous result is history once the task is queued
// to run again (every requeue path), so the new result can be decided.
export async function archiveHumanReviewDecision(root, queue, taskId, at = new Date().toISOString()) {
  const decisionFile = path.join(taskRuntimeDirFor(root, queue, taskId), 'human_review_decision.json');
  if (await exists(decisionFile)) await rename(decisionFile, decisionFile.replace(/\.json$/, `.${String(at).replace(/[:.]/g, '-')}.json`)).catch(() => {});
}

export async function checkpointSummary(root, devPlan) {
  if (!devPlan?.checkpointsDir) return null;
  const dir = path.join(root, devPlan.checkpointsDir);
  const files = await listJson(dir);
  return {
    dir: devPlan.checkpointsDir,
    count: files.length,
    files: files.map((file) => path.join(devPlan.checkpointsDir, file))
  };
}

export async function latestHumanDecision(root, queue, taskId) {
  const file = path.join(taskRuntimeDirFor(root, queue, taskId), 'human_review_decision.json');
  if (!(await exists(file))) return null;
  return {
    file: path.relative(root, file),
    decision: await readJson(file)
  };
}
