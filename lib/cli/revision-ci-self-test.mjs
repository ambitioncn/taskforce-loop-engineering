// A disposable run through all revision checks.
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadQueueConfig, mergeQueueOptions, queueRevisionReview, safeRelativePath, writeJson } from '../core.mjs';
import { fileExists } from './output.mjs';
import {
  queueRevisionApplyFromReview, writeRevisionApplyReportOutput, writeRevisionReviewOutput
} from './revisions.mjs';
import {
  applyRevisionAuditDriftBaseline, buildRevisionAuditChain, buildRevisionCiBaselineArtifact,
  buildRevisionDriftAllowTemplate, writeRevisionAuditChainOutput, writeRevisionAuditDriftReportOutput,
  writeRevisionCiBaselineArtifact, writeRevisionDriftAllowTemplateOutput
} from './revision-audit.mjs';
import {
  buildRevisionCiReadmeSection, buildRevisionCiWorkflowTemplate, REVISION_CI_README_END,
  REVISION_CI_README_START, updateRevisionCiReadmeContent, writeRevisionCiBootstrapManifest,
  writeRevisionCiWorkflowTemplateOutput
} from './revision-ci-setup.mjs';
import {
  buildRevisionCiDashboard, buildRevisionCiHealthSummary, buildRevisionCiReleaseChecklist,
  writeRevisionCiDashboardOutput, writeRevisionCiHealthSummaryOutput, writeRevisionCiReleaseChecklistOutput
} from './revision-ci-health.mjs';

function renderRevisionCiSelfTestMarkdown(report) {
  const lines = [];
  lines.push(`# Loop Revision CI Self-Test: ${report.queue}`);
  lines.push('');
  lines.push(`Status: ${report.ok ? 'ok' : 'failed'}`);
  lines.push(`Generated at: ${report.generatedAt}`);
  lines.push(`Temporary workspace: \`${report.tempRoot}\``);
  lines.push('');
  lines.push('| Check | Status | Detail |');
  lines.push('| --- | --- | --- |');
  for (const check of report.checks) {
    lines.push(`| \`${check.id}\` | ${check.ok ? 'ok' : 'failed'} | ${check.detail ? String(check.detail).replaceAll('|', '\\|') : ''} |`);
  }
  lines.push('');
  lines.push('## Artifacts');
  lines.push('');
  for (const [key, value] of Object.entries(report.artifacts)) {
    lines.push(`- ${key}: \`${value}\``);
  }
  lines.push('');
  return lines.join('\n');
}

async function writeRevisionCiSelfTestReport(root, report, output, options = {}) {
  if (!output) return null;
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision CI self-test output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision CI self-test output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  const ext = path.extname(outputFile).toLowerCase();
  if (ext !== '.md' && ext !== '.json') {
    throw new Error('queue-revision-ci-self-test --output must end with .md or .json.');
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  if (ext === '.json') {
    await writeJson(outputFile, report);
    return { file: path.relative(root, outputFile), format: 'json' };
  }
  await writeFile(outputFile, renderRevisionCiSelfTestMarkdown(report));
  return { file: path.relative(root, outputFile), format: 'markdown' };
}

export async function queueRevisionCiSelfTestCommand(args) {
  const config = args.config ? await loadQueueConfig(args.root, args.config) : {};
  const options = mergeQueueOptions(config, args);
  const queue = String(options.queue ?? '').trim();
  if (!queue) throw new Error('queue-revision-ci-self-test requires --queue or --config.');
  const repo = String(args.repo ?? 'owner/repo').trim();
  const workflow = String(args.workflow ?? 'loop-revision-ci.yml').trim();
  const branch = String(args.branch ?? 'main').trim();
  const label = String(args.label ?? 'Loop Revision CI').trim();
  const tempRoot = await mkdtemp(path.join(tmpdir(), 'loop-revision-ci-self-test-'));
  const checks = [];
  const artifacts = {
    workflow: path.join('.github', 'workflows', workflow),
    readme: 'README.md',
    driftAllowFile: path.join('runtime', 'loops', queue, 'ci-baseline', 'drift-allow.json'),
    bootstrapDir: path.join('runtime', 'loops', queue, 'ci-bootstrap', 'self-test'),
    baseline: path.join('runtime', 'loops', queue, 'ci-baseline', 'previous-audit.json'),
    ciAudit: path.join('runtime', 'loops', queue, 'ci-bootstrap', 'self-test', 'ci-audit-chain.json'),
    ciDriftReport: path.join('runtime', 'loops', queue, 'ci-bootstrap', 'self-test', 'ci-drift-report.md'),
    healthSummary: path.join('runtime', 'loops', queue, 'ci-bootstrap', 'self-test', 'health-summary.json'),
    dashboard: path.join('runtime', 'loops', queue, 'ci-bootstrap', 'self-test', 'dashboard.json'),
    releaseChecklist: path.join('runtime', 'loops', queue, 'ci-bootstrap', 'self-test', 'release-checklist.json')
  };
  const check = async (id, detail, fn) => {
    await fn();
    checks.push({ id, ok: true, detail });
  };

  await mkdir(path.join(tempRoot, '.git'), { recursive: true });
  await writeFile(path.join(tempRoot, '.git', 'config'), `[remote "origin"]\n\turl = https://github.com/${repo}.git\n`);
  await writeFile(path.join(tempRoot, 'README.md'), `# Revision CI Self-Test\n\nTemporary workspace for ${queue}.\n`);

  await check('workflow-template', artifacts.workflow, async () => {
    const template = buildRevisionCiWorkflowTemplate({
      queue,
      outputDir: '.loop-engineering/revision-ci/${{ github.run_id }}',
      baselineOutput: artifacts.baseline
    });
    await writeRevisionCiWorkflowTemplateOutput(tempRoot, template, artifacts.workflow, { force: true });
    const content = await readFile(path.join(tempRoot, artifacts.workflow), 'utf8');
    if (!content.includes('queue-revision-ci-bootstrap') || !content.includes('queue-revision-ci-check')) {
      throw new Error('Generated workflow is missing revision CI commands.');
    }
  });

  await check('drift-allow-template', artifacts.driftAllowFile, async () => {
    const template = buildRevisionDriftAllowTemplate({
      type: 'unreported_actionable_review_plan',
      owner: 'self-test',
      reason: 'Temporary self-test allow-file shape verification.',
      ttl: '24h'
    });
    await writeRevisionDriftAllowTemplateOutput(tempRoot, template, artifacts.driftAllowFile, { force: true });
  });

  await check('readme-marker', artifacts.readme, async () => {
    const section = buildRevisionCiReadmeSection({ queue, repo, workflow, branch, label });
    const existing = await readFile(path.join(tempRoot, artifacts.readme), 'utf8');
    const updated = updateRevisionCiReadmeContent(existing, section);
    await writeFile(path.join(tempRoot, artifacts.readme), updated.content);
    const content = await readFile(path.join(tempRoot, artifacts.readme), 'utf8');
    if (!content.includes(REVISION_CI_README_START) || !content.includes(REVISION_CI_README_END)) {
      throw new Error('README marker block was not written.');
    }
  });

  await check('bootstrap-artifacts', artifacts.bootstrapDir, async () => {
    await mkdir(path.join(tempRoot, artifacts.bootstrapDir), { recursive: true });
    const reviewPath = path.join(artifacts.bootstrapDir, 'action-list.json');
    const applyReportPath = path.join(artifacts.bootstrapDir, 'apply-report.json');
    const auditPath = path.join(artifacts.bootstrapDir, 'audit-chain.json');
    const driftReportPath = path.join(artifacts.bootstrapDir, 'drift-report.md');
    const review = await queueRevisionReview(tempRoot, queue, { needsAction: true });
    const reviewOutput = await writeRevisionReviewOutput(tempRoot, review, reviewPath, { force: true });
    const applyReport = await queueRevisionApplyFromReview(tempRoot, reviewOutput.file, { queue });
    const applyOutput = await writeRevisionApplyReportOutput(tempRoot, applyReport, applyReportPath, { force: true });
    const audit = await buildRevisionAuditChain(tempRoot, reviewOutput.file, applyOutput.file, {
      verifyCurrent: true,
      failOnDrift: false,
      driftSeverity: 'warning',
      driftAllowFile: artifacts.driftAllowFile
    });
    const auditOutput = await writeRevisionAuditChainOutput(tempRoot, audit, auditPath, { force: true });
    const driftReport = await writeRevisionAuditDriftReportOutput(tempRoot, audit, driftReportPath, {
      force: true,
      summaryFormat: 'github'
    });
    const baseline = buildRevisionCiBaselineArtifact({
      file: auditOutput.file,
      data: { ...audit, output: auditOutput }
    });
    const baselineOutput = await writeRevisionCiBaselineArtifact(tempRoot, baseline, artifacts.baseline, { force: true });
    const bootstrap = {
      mode: 'revision_ci_bootstrap',
      generatedAt: new Date().toISOString(),
      queue,
      outputDir: artifacts.bootstrapDir,
      filters: {
        needsAction: true,
        staleAfterMs: null,
        plansDir: path.join('runtime', 'loops', queue, 'revision-plans')
      },
      actions: ['apply_ready', 'apply_or_refresh_stale'],
      artifacts: {
        review: reviewOutput,
        applyReport: applyOutput,
        auditChain: auditOutput,
        driftReport,
        baseline: baselineOutput,
        manifest: {
          file: path.join(artifacts.bootstrapDir, 'bootstrap.json'),
          format: 'json'
        }
      },
      summary: {
        reviewedPlans: review.totalPlanFiles ?? 0,
        needsActionPlans: review.plans?.filter((plan) => plan.needsAction).length ?? 0,
        applied: applyReport.appliedCount ?? 0,
        skipped: applyReport.skippedCount ?? 0,
        driftFindings: audit.drift?.findings?.length ?? 0,
        driftErrors: audit.drift?.errorCount ?? 0,
        driftWarnings: audit.drift?.warningCount ?? 0,
        baselineFindings: baseline.totals?.findings ?? 0
      }
    };
    await writeRevisionCiBootstrapManifest(tempRoot, bootstrap, {
      file: path.join(tempRoot, artifacts.bootstrapDir),
      relative: artifacts.bootstrapDir
    }, { force: true });
  });

  await check('strict-ci-check', artifacts.ciAudit, async () => {
    const reviewPath = path.join(artifacts.bootstrapDir, 'action-list.json');
    const applyReportPath = path.join(artifacts.bootstrapDir, 'apply-report.json');
    const audit = await buildRevisionAuditChain(tempRoot, reviewPath, applyReportPath, {
      verifyCurrent: true,
      failOnDrift: true,
      driftSeverity: 'warning',
      driftAllowFile: artifacts.driftAllowFile
    });
    await applyRevisionAuditDriftBaseline(tempRoot, audit, artifacts.baseline);
    if (audit.drift.failed) throw new Error('Strict CI check failed in self-test workspace.');
    await writeRevisionAuditChainOutput(tempRoot, audit, artifacts.ciAudit, { force: true });
    await writeRevisionAuditDriftReportOutput(tempRoot, audit, artifacts.ciDriftReport, {
      force: true,
      summaryFormat: 'github'
    });
  });

  await check('health-summary', artifacts.healthSummary, async () => {
    const health = await buildRevisionCiHealthSummary(tempRoot, {
      queue,
      baseline: artifacts.baseline,
      driftAllowFile: artifacts.driftAllowFile
    });
    if (!health.ok || !health.latestBootstrap.found || !health.audit.readable || !health.baseline.readable) {
      throw new Error('Revision CI health summary did not find the self-test artifacts.');
    }
    await writeRevisionCiHealthSummaryOutput(tempRoot, health, artifacts.healthSummary, { force: true });
  });

  await check('dashboard', artifacts.dashboard, async () => {
    const dashboard = await buildRevisionCiDashboard(tempRoot, {
      queue,
      baseline: artifacts.baseline,
      driftAllowFile: artifacts.driftAllowFile
    });
    if (!dashboard.ok || dashboard.queueCount !== 1 || dashboard.items[0]?.queue !== queue) {
      throw new Error('Revision CI dashboard did not summarize the self-test queue.');
    }
    await writeRevisionCiDashboardOutput(tempRoot, dashboard, artifacts.dashboard, { force: true });
  });

  await check('release-checklist', artifacts.releaseChecklist, async () => {
    const checklist = await buildRevisionCiReleaseChecklist(tempRoot, {
      queue,
      baseline: artifacts.baseline,
      driftAllowFile: artifacts.driftAllowFile
    });
    if (!checklist.ok || checklist.blockingOpenCount !== 0 || checklist.dashboard.queueCount !== 1) {
      throw new Error('Revision CI release checklist did not pass in the self-test workspace.');
    }
    await writeRevisionCiReleaseChecklistOutput(tempRoot, checklist, artifacts.releaseChecklist, { force: true });
  });

  const report = {
    mode: 'revision_ci_self_test',
    generatedAt: new Date().toISOString(),
    ok: checks.every((item) => item.ok),
    queue,
    repo,
    workflow,
    branch,
    label,
    tempRoot,
    checks,
    artifacts
  };
  const output = await writeRevisionCiSelfTestReport(args.root, report, args.output, {
    force: args.force
  });
  if (output) report.output = output;
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`${report.queue}: revision CI self-test ${report.ok ? 'ok' : 'failed'}`);
    console.log(`  temp root: ${report.tempRoot}`);
    if (output) console.log(`  output: ${output.file}`);
    for (const item of report.checks) console.log(`  ${item.ok ? 'ok' : 'fail'} ${item.id}: ${item.detail}`);
  }
  return report.ok ? 0 : 1;
}
