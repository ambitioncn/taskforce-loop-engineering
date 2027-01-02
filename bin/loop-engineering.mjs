#!/usr/bin/env node
// Picks the command; the commands live in lib/cli/.
import { readFile } from 'node:fs/promises';
import { stopChildrenOnSignals } from '../lib/process-tree.mjs';
import { parseArgs } from '../lib/cli/args.mjs';
import { HELP } from '../lib/cli/help.mjs';
import {
  doctorCommand, initCommand, repairPlanCommand, reviewCommand, runCommand, statusCommand, summarizeCommand,
  verifyCommand
} from '../lib/cli/loops.mjs';
import {
  projectChangeCommand, projectIntakeCommand, projectItemCommand, projectPlanCommand, projectReconcileCommand,
  projectRelaySetupCommand, projectStatusCommand
} from '../lib/cli/projects.mjs';
import {
  codeQueueInitCommand, enqueueCommand, queueAcceptanceRefreshCommand, queueCancelCommand, queueInitCommand,
  queuePauseCommand, queuePeekCommand, queueRequeueCommand, queueResumeCommand, queueSchedulerTickCommand,
  queueStatusCommand, queueTerminalNotifyCommand, routeMessageCommand, runQueueCommand, runQueueDrainCommand
} from '../lib/cli/queues.mjs';
import {
  queueHumanDecisionCommand, queueHumanInputNotifyCommand, queueHumanInputResolveCommand, queueParkCommand,
  queueWaitResumeCommand, queueWaitTickCommand
} from '../lib/cli/people.mjs';
import {
  queueLineageBundleCommand, queueLineageCommand, queueRevisionApplyPlanCommand, queueRevisionNextCommand,
  queueRevisionPlanCommand, queueRevisionReviewCommand
} from '../lib/cli/revisions.mjs';
import {
  queueRevisionAuditChainCommand, queueRevisionCiBaselineUpdateCommand, queueRevisionCiCheckCommand,
  queueRevisionDriftAllowTemplateCommand
} from '../lib/cli/revision-audit.mjs';
import {
  queueRevisionCiBootstrapCommand, queueRevisionCiInstallGuideCommand, queueRevisionCiReadmeUpdateCommand,
  queueRevisionCiStatusBadgeCommand, queueRevisionCiWorkflowTemplateCommand
} from '../lib/cli/revision-ci-setup.mjs';
import {
  queueRevisionCiApplyRepairPlanCommand, queueRevisionCiDoctorCommand, queueRevisionCiRepairPlanCommand
} from '../lib/cli/revision-ci-repair.mjs';
import {
  queueRevisionCiDashboardCommand, queueRevisionCiHealthSummaryCommand,
  queueRevisionCiReleaseChecklistCommand
} from '../lib/cli/revision-ci-health.mjs';
import { queueRevisionCiSelfTestCommand } from '../lib/cli/revision-ci-self-test.mjs';
import {
  codePatchApplyCommand, codePatchApplyPlanCommand, codePatchVerifyCommand, codeReviewBundleCommand,
  codeTaskAutoflowCommand, codeTaskCloseoutCommand, codeTaskDashboardCommand, codeTaskFinishCommand,
  codeTaskRunCommand, codeTaskStatusCommand, codeWorktreeCleanupCommand, codeWorktreeCleanupPlanCommand,
  codeWorktreeDiffCommand, codeWorktreeExportCommand, codeWorktreeInspectCommand, codeWorktreeListCommand
} from '../lib/cli/code.mjs';
import { diagnosticSnapshotCommand, workflowMetricsCommand, workflowTunePlanCommand } from '../lib/cli/reports.mjs';
import { actionReservationCommand, dashboardCommand, todoControlPlaneCommand } from '../lib/cli/control-plane.mjs';

async function main() {
  if (process.argv[2] === 'test-session') {
    const { spawnSync } = await import('node:child_process');
    const { fileURLToPath } = await import('node:url');
    const child = spawnSync('/usr/bin/python3', ['-I', '-B', fileURLToPath(new URL('../scripts/test-session.py', import.meta.url)), ...process.argv.slice(3)], { stdio: 'inherit' });
    if (child.error) throw child.error;
    return child.status ?? 1;
  }
  // Stopping this CLI (an unloaded scheduled job, Ctrl+C) stops the workers
  // it started instead of leaving them running without a timeout.
  stopChildrenOnSignals();
  if (['--version', '-v', 'version'].includes(process.argv[2])) {
    const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    console.log(pkg.version);
    return 0;
  }
  const args = parseArgs(process.argv.slice(2));
  const command = args._[0];
  if (args.help || !command) {
    console.log(HELP);
    return args.help ? 0 : 1;
  }
  if (command === 'init') return initCommand(args);
  if (command === 'queue-init') return queueInitCommand(args);
  if (command === 'code-queue-init') return codeQueueInitCommand(args);
  if (command === 'run') return runCommand(args);
  if (command === 'verify') return verifyCommand(args);
  if (command === 'status') return statusCommand(args);
  if (command === 'review') return reviewCommand(args);
  if (command === 'summarize') return summarizeCommand(args);
  if (command === 'doctor') return doctorCommand(args);
  if (command.startsWith('dashboard-')) return dashboardCommand(command, args);
  if (['agent-register', 'agent-wake', 'agent-wake-ack', 'peer-message', 'team-workbench'].includes(command) || command.startsWith('todo-')) return todoControlPlaneCommand(command, args);
  if (command.startsWith('action-')) return actionReservationCommand(command, args);
  if (command === 'repair-plan') return repairPlanCommand(args);
  if (command === 'project-intake') return projectIntakeCommand(args);
  if (command === 'project-plan') return projectPlanCommand(args);
  if (command === 'project-relay-setup') return projectRelaySetupCommand(args);
  if (command === 'project-change') return projectChangeCommand(args);
  if (command === 'project-status') return projectStatusCommand(args);
  if (command === 'project-reconcile') return projectReconcileCommand(args);
  if (command === 'project-item-submit') return projectItemCommand(args, 'submit');
  if (command === 'project-item-review') return projectItemCommand(args, 'review');
  if (command === 'project-item-decide') return projectItemCommand(args, 'decide');
  if (command === 'enqueue') return enqueueCommand(args);
  if (command === 'route-message') return routeMessageCommand(args);
  if (command === 'run-queue') return runQueueCommand(args);
  if (command === 'run-queue-drain') return runQueueDrainCommand(args);
  if (command === 'queue-status') return queueStatusCommand(args);
  if (command === 'queue-park') return queueParkCommand(args);
  if (command === 'queue-wait-tick') return queueWaitTickCommand(args);
  if (command === 'queue-wait-resume') return queueWaitResumeCommand(args);
  if (command === 'queue-terminal-notify') return queueTerminalNotifyCommand(args);
  if (command === 'queue-acceptance-refresh') return queueAcceptanceRefreshCommand(args);
  if (command === 'queue-human-input-notify') return queueHumanInputNotifyCommand(args);
  if (command === 'queue-human-input-resolve') return queueHumanInputResolveCommand(args);
  if (command === 'queue-scheduler-tick') return queueSchedulerTickCommand(args);
  if (command === 'queue-peek') return queuePeekCommand(args);
  if (command === 'queue-cancel') return queueCancelCommand(args);
  if (command === 'queue-requeue') return queueRequeueCommand(args);
  if (command === 'queue-pause') return queuePauseCommand(args);
  if (command === 'queue-resume') return queueResumeCommand(args);
  if (command === 'queue-revision-plan') return queueRevisionPlanCommand(args);
  if (command === 'queue-revision-apply-plan') return queueRevisionApplyPlanCommand(args);
  if (command === 'queue-revision-review') return queueRevisionReviewCommand(args);
  if (command === 'queue-revision-audit-chain') return queueRevisionAuditChainCommand(args);
  if (command === 'queue-revision-ci-check') return queueRevisionCiCheckCommand(args);
  if (command === 'queue-revision-ci-bootstrap') return queueRevisionCiBootstrapCommand(args);
  if (command === 'queue-revision-ci-workflow-template') return queueRevisionCiWorkflowTemplateCommand(args);
  if (command === 'queue-revision-ci-status-badge') return queueRevisionCiStatusBadgeCommand(args);
  if (command === 'queue-revision-ci-readme-update') return queueRevisionCiReadmeUpdateCommand(args);
  if (command === 'queue-revision-ci-install-guide') return queueRevisionCiInstallGuideCommand(args);
  if (command === 'queue-revision-ci-self-test') return queueRevisionCiSelfTestCommand(args);
  if (command === 'queue-revision-ci-doctor') return queueRevisionCiDoctorCommand(args);
  if (command === 'queue-revision-ci-repair-plan') return queueRevisionCiRepairPlanCommand(args);
  if (command === 'queue-revision-ci-apply-repair-plan') return queueRevisionCiApplyRepairPlanCommand(args);
  if (command === 'queue-revision-ci-health-summary') return queueRevisionCiHealthSummaryCommand(args);
  if (command === 'queue-revision-ci-dashboard') return queueRevisionCiDashboardCommand(args);
  if (command === 'queue-revision-ci-release-checklist') return queueRevisionCiReleaseChecklistCommand(args);
  if (command === 'queue-revision-ci-baseline-update') return queueRevisionCiBaselineUpdateCommand(args);
  if (command === 'queue-revision-drift-allow-template') return queueRevisionDriftAllowTemplateCommand(args);
  if (command === 'queue-revision-next') return queueRevisionNextCommand(args);
  if (command === 'queue-lineage') return queueLineageCommand(args);
  if (command === 'queue-lineage-bundle') return queueLineageBundleCommand(args);
  if (command === 'queue-human-decision') return queueHumanDecisionCommand(args);
  if (command === 'workflow-metrics') return workflowMetricsCommand(args);
  if (command === 'diagnostic-snapshot') return diagnosticSnapshotCommand(args);
  if (command === 'workflow-tune-plan') return workflowTunePlanCommand(args);
  if (command === 'code-worktree-list') return codeWorktreeListCommand(args);
  if (command === 'code-worktree-inspect') return codeWorktreeInspectCommand(args);
  if (command === 'code-worktree-diff') return codeWorktreeDiffCommand(args);
  if (command === 'code-worktree-export') return codeWorktreeExportCommand(args);
  if (command === 'code-patch-verify') return codePatchVerifyCommand(args);
  if (command === 'code-patch-apply-plan') return codePatchApplyPlanCommand(args);
  if (command === 'code-patch-apply') return codePatchApplyCommand(args);
  if (command === 'code-review-bundle') return codeReviewBundleCommand(args);
  if (command === 'code-task-closeout') return codeTaskCloseoutCommand(args);
  if (command === 'code-task-autoflow') return codeTaskAutoflowCommand(args);
  if (command === 'code-task-finish') return codeTaskFinishCommand(args);
  if (command === 'code-task-run') return codeTaskRunCommand(args);
  if (command === 'code-task-dashboard') return codeTaskDashboardCommand(args);
  if (command === 'code-task-status') return codeTaskStatusCommand(args);
  if (command === 'code-worktree-cleanup-plan') return codeWorktreeCleanupPlanCommand(args);
  if (command === 'code-worktree-cleanup') return codeWorktreeCleanupCommand(args);
  throw new Error(`Unknown command: ${command}`);
}

main()
  .then((code) => { process.exitCode = code; })
  .catch((err) => {
    if (err?.code === 'review_infrastructure' && process.argv.includes('--json')) {
      console.error(JSON.stringify({ ok: false, code: err.code, reason: err.reason, needsHumanDecision: false }));
    } else console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
