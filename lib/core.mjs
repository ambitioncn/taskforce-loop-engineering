// The public surface of the core. The code lives in lib/core/, in layers: a part
// imports only parts listed before it in scripts/core-layers-self-test.mjs.
export { dispatchFailureClassification } from './dispatch-classification.mjs';
export {
  applyBreaker, configFilesFromArgs, exists, failureSignature, goalLoopTransition, goalStrategyFingerprint,
  initWorkspace, isoStamp, latestRun, loadSpec, loadState, MAX_TIMER_MS, nextState, normalizeGoalDecision,
  normalizeLoopId, PACKAGE_ROOT, readJson, recentRuns, runCheck, runCommand, runsDirFor, runtimeDirFor,
  safeRelativePath, statePathFor, validateSpec, writeJson
} from './core/base.mjs';
export { ensureQueueDirs, queueDirFor, queueSubdirFor, taskRuntimeDirFor } from './core/queue-files.mjs';
export { initCodeQueueConfig, initQueueConfig, loadQueueConfig, mergeQueueOptions } from './core/config.mjs';
export { projectItemReviews } from './core/project-store.mjs';
export { inferTaskScope, writeAcceptancePlan, writeDevPlan, writeTaskContract } from './core/contract.mjs';
export { reconcileProjectGates } from './core/gate-store.mjs';
export { queueStatus, readQueuePause, summarizeLoopRuns } from './core/queue-status.mjs';
export { enqueueTask, taskIdForTitle } from './core/queue-store.mjs';
export {
  buildFinalJudgement, selectEffectiveAcceptanceReviews, writeAcceptanceReviews, writeCurrentState,
  writeFinalJudgement, writeRevisionRequest
} from './core/judging.mjs';
export { refreshTaskAcceptance } from './core/refresh.mjs';
export {
  queueLineage, queueLineageBundle, queueRevisionApplyPlan, queueRevisionNext, queueRevisionPlan,
  queueRevisionReview
} from './core/revision.mjs';
export { queueCancel, queuePause, queuePeek, queueRequeue, queueResume } from './core/queue-ops.mjs';
export {
  notifyHumanInputRequests, parkQueueTask, queueHumanDecision, resolveHumanInput, resumeParkedTask,
  tickParkedTasks
} from './core/human-input.mjs';
export { notifyTerminalTasks } from './core/notifications.mjs';
export {
  issueItemReviewToken, loopWorkerEnvironment, projectItemDecide, projectItemReview, projectItemSubmit,
  projectReconcile, projectStatus
} from './core/project.mjs';
export {
  applyConfirmedProjectChanges, changeReplyMessage, changeRequestMessage, projectChangeCancel,
  projectChangeConfirm, projectChangeRequest, projectChangeRevise, projectChangeShow
} from './core/project-change.mjs';
export {
  continueProjectRequest, projectItemSubmissionResume, projectRelayAdvice, projectRelayNext,
  projectRelayReconcile, projectRelayResume, projectRelaySetup
} from './core/relay.mjs';
export { projectIntake, projectPlan } from './core/project-plan.mjs';
export { classifyLoopMessage, routeLoopMessage } from './core/routing.mjs';
export { codePatchApply, codePatchApplyPlan, codePatchVerify } from './core/code-git.mjs';
export { codeWorktreeDiff, codeWorktreeExport, codeWorktreeInspect, codeWorktreeList } from './core/code-worktree.mjs';
export { codeWorktreeCleanup, codeWorktreeCleanupPlan } from './core/code-cleanup.mjs';
export {
  codeReviewBundle, codeTaskAutoflow, codeTaskAutoflowBatch, codeTaskCloseout, codeTaskDashboard,
  codeTaskFinish, codeTaskStatus
} from './core/code-task.mjs';
export {
  doctorReport, loopRepairPlan, packageFileSizeSummary, workflowMetrics, workflowTuningPlan
} from './core/diagnostics.mjs';
export { runQueueDrain, runQueueOnce } from './core/runner.mjs';
export { codeTaskRun } from './core/code-run.mjs';
export { queueSchedulerTick } from './core/scheduler.mjs';
