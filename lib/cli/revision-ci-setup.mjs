// Setting up revision checks in CI: workflow, badge, README and install guide.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  isoStamp, loadQueueConfig, mergeQueueOptions, queueRevisionReview, safeRelativePath, writeJson
} from '../core.mjs';
import { commandLine, fileExists, PACKAGE_MANIFEST, shellSingleQuote } from './output.mjs';
import { parseDurationMs } from './args.mjs';
import {
  queueRevisionApplyFromReview, writeRevisionApplyReportOutput, writeRevisionReviewOutput
} from './revisions.mjs';
import {
  buildRevisionAuditChain, buildRevisionCiBaselineArtifact, writeRevisionAuditChainOutput,
  writeRevisionAuditDriftReportOutput, writeRevisionCiBaselineArtifact
} from './revision-audit.mjs';

function revisionCiBootstrapOutputDir(root, queue, value) {
  const rel = value === undefined || value === null || value === true
    ? path.join('runtime', 'loops', queue, 'ci-bootstrap', isoStamp())
    : safeRelativePath(value, 'revision CI bootstrap output dir');
  return {
    file: path.resolve(root, rel),
    relative: rel
  };
}

export async function writeRevisionCiBootstrapManifest(root, bootstrap, outputDir, options = {}) {
  const outputFile = path.join(outputDir.file, 'bootstrap.json');
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision CI bootstrap manifest already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  await writeJson(outputFile, bootstrap);
  return {
    file: path.relative(root, outputFile),
    format: 'json'
  };
}

export async function runRevisionCiBootstrap(root, options) {
  if (!options.queue) throw new Error('queue-revision-ci-bootstrap requires --queue or --config.');
  const outputDir = revisionCiBootstrapOutputDir(root, options.queue, options.outputDir);
  await mkdir(outputDir.file, { recursive: true });

  const staleAfterMs = parseDurationMs(options.staleAfter, 'stale-after');
  const reviewPath = path.join(outputDir.relative, 'action-list.json');
  const applyReportPath = path.join(outputDir.relative, 'apply-report.json');
  const auditPath = path.join(outputDir.relative, 'audit-chain.json');
  const driftReportPath = path.join(outputDir.relative, 'drift-report.md');
  const baselinePath = options.baselineOutput
    ? safeRelativePath(options.baselineOutput, 'revision CI bootstrap baseline output')
    : path.join(outputDir.relative, 'previous-audit.json');

  const review = await queueRevisionReview(root, options.queue, {
    dir: options.plansDir,
    needsAction: true,
    staleAfterMs
  });
  const reviewOutput = await writeRevisionReviewOutput(root, review, reviewPath, {
    force: options.force
  });

  const applyReport = await queueRevisionApplyFromReview(root, reviewOutput.file, {
    queue: options.queue,
    action: options.action,
    revisionPolicy: options.revisionPolicy
  });
  const applyOutput = await writeRevisionApplyReportOutput(root, applyReport, applyReportPath, {
    force: options.force
  });
  applyReport.output = applyOutput;

  const audit = await buildRevisionAuditChain(root, reviewOutput.file, applyOutput.file, {
    verifyCurrent: true,
    failOnDrift: false,
    driftSeverity: options.driftSeverity ?? 'warning',
    driftAllow: options.driftAllow,
    driftAllowFile: options.driftAllowFile
  });
  const auditOutput = await writeRevisionAuditChainOutput(root, audit, auditPath, {
    force: options.force
  });
  audit.output = auditOutput;
  const driftReport = await writeRevisionAuditDriftReportOutput(root, audit, driftReportPath, {
    force: options.force,
    summaryFormat: options.driftSummaryFormat ?? 'github'
  });
  audit.driftReport = driftReport;

  const baseline = buildRevisionCiBaselineArtifact({
    file: auditOutput.file,
    data: {
      ...audit,
      output: auditOutput
    }
  });
  const baselineOutput = await writeRevisionCiBaselineArtifact(root, baseline, baselinePath, {
    force: options.force
  });
  baseline.output = baselineOutput;

  const bootstrap = {
    mode: 'revision_ci_bootstrap',
    generatedAt: new Date().toISOString(),
    queue: options.queue,
    outputDir: outputDir.relative,
    filters: {
      needsAction: true,
      staleAfterMs,
      plansDir: review.plansDir
    },
    actions: applyReport.actions,
    artifacts: {
      review: reviewOutput,
      applyReport: applyOutput,
      auditChain: auditOutput,
      driftReport,
      baseline: baselineOutput
    },
    summary: {
      reviewedPlans: review.shownPlans,
      needsActionPlans: review.needsActionPlans,
      applied: applyReport.appliedCount,
      skipped: applyReport.skippedCount,
      driftFindings: audit.drift.findings.length,
      driftErrors: audit.drift.errorCount,
      driftWarnings: audit.drift.warningCount,
      baselineFindings: baseline.totals.findings
    },
    ciCommand: `loop-engineering queue-revision-ci-check --review ${reviewOutput.file} --apply-report ${applyOutput.file} --baseline ${baselineOutput.file} --drift-report ${driftReport.file}`
  };
  const manifest = await writeRevisionCiBootstrapManifest(root, bootstrap, outputDir, {
    force: options.force
  });
  bootstrap.artifacts.manifest = manifest;
  return bootstrap;
}

export async function queueRevisionCiBootstrapCommand(args) {
  const config = await loadQueueConfig(args.root, args.config);
  const options = mergeQueueOptions(config, args);
  const bootstrap = await runRevisionCiBootstrap(args.root, {
    ...options,
    outputDir: args.outputDir,
    staleAfter: args.staleAfter,
    plansDir: args.plansDir,
    action: args.action,
    baselineOutput: args.baselineOutput,
    driftSeverity: args.driftSeverity,
    driftAllow: args.driftAllow,
    driftAllowFile: args.driftAllowFile,
    driftSummaryFormat: args.driftSummaryFormat,
    force: args.force
  });

  if (args.json) {
    console.log(JSON.stringify(bootstrap, null, 2));
  } else {
    const { artifacts } = bootstrap;
    console.log(`${bootstrap.queue}: revision CI bootstrap`);
    console.log(`  output dir: ${bootstrap.outputDir}`);
    console.log(`  review: ${artifacts.review.file}`);
    console.log(`  apply report: ${artifacts.applyReport.file}`);
    console.log(`  audit chain: ${artifacts.auditChain.file}`);
    console.log(`  drift report: ${artifacts.driftReport.file}`);
    console.log(`  baseline: ${artifacts.baseline.file}`);
    console.log(`  manifest: ${artifacts.manifest.file}`);
    console.log(`  plans: reviewed ${bootstrap.summary.reviewedPlans}, needs-action ${bootstrap.summary.needsActionPlans}, applied ${bootstrap.summary.applied}, skipped ${bootstrap.summary.skipped}`);
    console.log(`  drift: ${bootstrap.summary.driftFindings} findings (${bootstrap.summary.driftErrors} errors, ${bootstrap.summary.driftWarnings} warnings)`);
    console.log(`  ci command: ${bootstrap.ciCommand}`);
  }
  return 0;
}

const REVISION_CI_CLI = `npx --yes -p ${PACKAGE_MANIFEST.name}@${PACKAGE_MANIFEST.version} loop-engineering`;

export function buildRevisionCiWorkflowTemplate(options = {}) {
  const queue = String(options.queue ?? '').trim();
  if (!queue) throw new Error('queue-revision-ci-workflow-template requires --queue or --config.');
  const artifactDir = options.outputDir && options.outputDir !== true
    ? safeRelativePath(options.outputDir, 'revision CI workflow artifact dir')
    : '.loop-engineering/revision-ci/${{ github.run_id }}';
  const baseline = options.baselineOutput
    ? safeRelativePath(options.baselineOutput, 'revision CI workflow baseline output')
    : path.join('runtime', 'loops', queue, 'ci-baseline', 'previous-audit.json');
  const cli = REVISION_CI_CLI;
  const q = shellSingleQuote(queue);
  const artifacts = shellSingleQuote(artifactDir);
  const baselineFile = shellSingleQuote(baseline);
  const currentBaseline = '"$ARTIFACT_DIR/current-baseline.json"';
  const lines = [];
  lines.push('name: Loop Revision CI');
  lines.push('');
  lines.push('on:');
  lines.push('  pull_request:');
  lines.push('  push:');
  lines.push('    branches: [ main ]');
  lines.push('  workflow_dispatch:');
  lines.push('');
  lines.push('jobs:');
  lines.push('  revision-ci:');
  lines.push('    runs-on: ubuntu-latest');
  lines.push('    permissions:');
  lines.push('      contents: read');
  lines.push('    steps:');
  lines.push('      - uses: actions/checkout@v4');
  lines.push('      - uses: actions/setup-node@v4');
  lines.push('        with:');
  lines.push("          node-version: '22'");
  lines.push('      - name: Build revision CI artifacts');
  lines.push('        run: |');
  lines.push(`          ARTIFACT_DIR=${artifacts}`);
  lines.push(`          BASELINE=${baselineFile}`);
  lines.push('          mkdir -p "$ARTIFACT_DIR" "$(dirname "$BASELINE")"');
  lines.push('          if [ ! -f "$BASELINE" ]; then');
  lines.push(`            ${cli} queue-revision-ci-bootstrap \\`);
  lines.push(`              --queue ${q} \\`);
  lines.push('              --output-dir "$ARTIFACT_DIR" \\');
  lines.push('              --baseline-output "$BASELINE" \\');
  lines.push('              --force');
  lines.push('            echo "Created initial loop revision CI baseline: $BASELINE" >> "$GITHUB_STEP_SUMMARY"');
  lines.push('            exit 0');
  lines.push('          fi');
  lines.push(`          ${cli} queue-revision-ci-bootstrap \\`);
  lines.push(`            --queue ${q} \\`);
  lines.push('            --output-dir "$ARTIFACT_DIR" \\');
  lines.push(`            --baseline-output ${currentBaseline} \\`);
  lines.push('            --force');
  lines.push('      - name: Check revision drift');
  lines.push('        run: |');
  lines.push(`          ARTIFACT_DIR=${artifacts}`);
  lines.push(`          BASELINE=${baselineFile}`);
  lines.push(`          ${cli} queue-revision-ci-check \\`);
  lines.push('            --review "$ARTIFACT_DIR/action-list.json" \\');
  lines.push('            --apply-report "$ARTIFACT_DIR/apply-report.json" \\');
  lines.push('            --baseline "$BASELINE" \\');
  lines.push('            --output "$ARTIFACT_DIR/audit-chain.json" \\');
  lines.push('            --drift-report "$ARTIFACT_DIR/drift-report.md" \\');
  lines.push('            --force');
  lines.push('      - uses: actions/upload-artifact@v4');
  lines.push('        if: always()');
  lines.push('        with:');
  lines.push('          name: loop-revision-ci-${{ github.run_id }}');
  lines.push('          path: |');
  lines.push(`            ${artifactDir}/`);
  lines.push(`            ${baseline}`);
  lines.push('');
  return {
    mode: 'revision_ci_workflow_template',
    generatedAt: new Date().toISOString(),
    queue,
    artifactDir,
    baseline,
    format: 'github-actions-yaml',
    content: lines.join('\n')
  };
}

export async function writeRevisionCiWorkflowTemplateOutput(root, template, output, options = {}) {
  if (!output) throw new Error('queue-revision-ci-workflow-template requires --output.');
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision CI workflow template output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision CI workflow template output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  const ext = path.extname(outputFile).toLowerCase();
  if (ext !== '.yml' && ext !== '.yaml') {
    throw new Error('queue-revision-ci-workflow-template --output must end with .yml or .yaml.');
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  await writeFile(outputFile, template.content);
  return {
    file: path.relative(root, outputFile),
    format: template.format
  };
}

export async function queueRevisionCiWorkflowTemplateCommand(args) {
  const config = await loadQueueConfig(args.root, args.config);
  const options = mergeQueueOptions(config, args);
  const template = buildRevisionCiWorkflowTemplate({
    queue: options.queue,
    outputDir: args.outputDir,
    baselineOutput: args.baselineOutput
  });
  const output = await writeRevisionCiWorkflowTemplateOutput(args.root, template, args.output, {
    force: args.force
  });
  const result = {
    ...template,
    output
  };
  if (args.json) {
    console.log(JSON.stringify({ ...result, content: undefined }, null, 2));
  } else {
    console.log(`${result.queue}: revision CI workflow template`);
    console.log(`  output: ${output.file}`);
    console.log(`  artifact dir: ${result.artifactDir}`);
    console.log(`  baseline: ${result.baseline}`);
  }
  return 0;
}

function parseGithubRepoFromRemoteUrl(url) {
  const text = String(url ?? '').trim();
  if (!text) return null;
  const ssh = text.match(/^git@github\.com:([^/]+\/[^/]+?)(?:\.git)?$/);
  if (ssh) return ssh[1];
  const https = text.match(/^https:\/\/github\.com\/([^/]+\/[^/]+?)(?:\.git)?(?:\/)?$/);
  if (https) return https[1];
  return null;
}

export async function inferGithubRepoFromGitConfig(root) {
  try {
    const config = await readFile(path.join(root, '.git', 'config'), 'utf8');
    const origin = config.match(/\[remote "origin"\][\s\S]*?(?=\n\[|$)/);
    const url = origin?.[0]?.match(/^\s*url\s*=\s*(.+)$/m)?.[1];
    return parseGithubRepoFromRemoteUrl(url);
  } catch {
    return null;
  }
}

function encodeGithubPathSegment(value) {
  return encodeURIComponent(String(value)).replaceAll('%2F', '/');
}

function buildRevisionCiStatusBadge(options = {}) {
  const repo = String(options.repo ?? 'OWNER/REPO').trim();
  const workflow = String(options.workflow ?? 'loop-revision-ci.yml').trim();
  const branch = String(options.branch ?? 'main').trim();
  const label = String(options.label ?? 'Loop Revision CI').trim();
  if (!repo || !repo.includes('/')) throw new Error('queue-revision-ci-status-badge requires --repo owner/name or a GitHub origin remote.');
  if (!workflow) throw new Error('queue-revision-ci-status-badge requires a workflow file name.');
  if (!branch) throw new Error('queue-revision-ci-status-badge requires a branch.');
  if (!label) throw new Error('queue-revision-ci-status-badge requires a label.');
  const workflowPath = encodeGithubPathSegment(workflow);
  const branchQuery = encodeURIComponent(branch);
  const badgeUrl = `https://github.com/${repo}/actions/workflows/${workflowPath}/badge.svg?branch=${branchQuery}`;
  const workflowUrl = `https://github.com/${repo}/actions/workflows/${workflowPath}`;
  const queue = options.queue ? String(options.queue).trim() : null;
  const lines = [];
  lines.push(`[![${label}](${badgeUrl})](${workflowUrl})`);
  lines.push('');
  lines.push(queue
    ? `Loop revision CI status for queue \`${queue}\`.`
    : 'Loop revision CI status.');
  lines.push('');
  return {
    mode: 'revision_ci_status_badge',
    generatedAt: new Date().toISOString(),
    repo,
    workflow,
    branch,
    label,
    queue,
    badgeUrl,
    workflowUrl,
    content: lines.join('\n')
  };
}

async function writeRevisionCiStatusBadgeOutput(root, badge, output, options = {}) {
  if (!output) throw new Error('queue-revision-ci-status-badge requires --output.');
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision CI status badge output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision CI status badge output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  if (path.extname(outputFile).toLowerCase() !== '.md') {
    throw new Error('queue-revision-ci-status-badge --output must end with .md.');
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  await writeFile(outputFile, badge.content);
  return {
    file: path.relative(root, outputFile),
    format: 'markdown'
  };
}

export async function queueRevisionCiStatusBadgeCommand(args) {
  const config = args.config ? await loadQueueConfig(args.root, args.config) : {};
  const inferredRepo = args.repo ? null : await inferGithubRepoFromGitConfig(args.root);
  const badge = buildRevisionCiStatusBadge({
    repo: args.repo ?? inferredRepo,
    workflow: args.workflow,
    branch: args.branch,
    label: args.label,
    queue: args.queue ?? config.queue ?? null
  });
  const output = await writeRevisionCiStatusBadgeOutput(args.root, badge, args.output, {
    force: args.force
  });
  const result = {
    ...badge,
    output,
    repoInferred: !args.repo && Boolean(inferredRepo)
  };
  if (args.json) {
    console.log(JSON.stringify({ ...result, content: undefined }, null, 2));
  } else {
    console.log(`${result.repo}: revision CI status badge`);
    console.log(`  output: ${output.file}`);
    console.log(`  workflow: ${result.workflow}`);
    console.log(`  branch: ${result.branch}`);
    if (result.queue) console.log(`  queue: ${result.queue}`);
    console.log(`  repo inferred: ${result.repoInferred ? 'yes' : 'no'}`);
  }
  return 0;
}

export const REVISION_CI_README_START = '<!-- loop-revision-ci:start -->';
export const REVISION_CI_README_END = '<!-- loop-revision-ci:end -->';

export function buildRevisionCiReadmeSection(options = {}) {
  const badge = buildRevisionCiStatusBadge(options);
  const sectionTitle = String(options.sectionTitle ?? 'Loop Revision CI').trim();
  if (!sectionTitle) throw new Error('queue-revision-ci-readme-update requires a non-empty section title.');
  const lines = [];
  lines.push(REVISION_CI_README_START);
  lines.push(`## ${sectionTitle}`);
  lines.push('');
  lines.push(badge.content.trimEnd());
  lines.push(REVISION_CI_README_END);
  lines.push('');
  return {
    mode: 'revision_ci_readme_section',
    generatedAt: new Date().toISOString(),
    repo: badge.repo,
    workflow: badge.workflow,
    branch: badge.branch,
    label: badge.label,
    queue: badge.queue,
    badgeUrl: badge.badgeUrl,
    workflowUrl: badge.workflowUrl,
    sectionTitle,
    markerStart: REVISION_CI_README_START,
    markerEnd: REVISION_CI_README_END,
    content: lines.join('\n')
  };
}

export function updateRevisionCiReadmeContent(existing, section) {
  const content = String(existing ?? '');
  const start = content.indexOf(REVISION_CI_README_START);
  const end = content.indexOf(REVISION_CI_README_END);
  const block = section.content.trimEnd();
  if ((start === -1) !== (end === -1)) {
    throw new Error('README contains only one loop revision CI marker; expected both start and end markers.');
  }
  if (start !== -1) {
    if (end < start) throw new Error('README loop revision CI end marker appears before the start marker.');
    const afterEnd = end + REVISION_CI_README_END.length;
    return {
      action: 'replaced',
      content: `${content.slice(0, start)}${block}${content.slice(afterEnd)}`
    };
  }
  const title = content.match(/^(# .*(?:\r?\n|$))/);
  if (title) {
    const insertAt = title[0].length;
    const rest = content.slice(insertAt).replace(/^\s*/, '');
    return {
      action: 'inserted_after_title',
      content: `${content.slice(0, insertAt)}\n${block}\n\n${rest}`
    };
  }
  return {
    action: 'inserted_at_top',
    content: `${block}\n\n${content.replace(/^\s*/, '')}`
  };
}

export async function queueRevisionCiReadmeUpdateCommand(args) {
  const config = args.config ? await loadQueueConfig(args.root, args.config) : {};
  const readmeRel = safeRelativePath(args.readme ?? 'README.md', 'revision CI README');
  const readmeFile = path.resolve(args.root, readmeRel);
  if (path.extname(readmeFile).toLowerCase() !== '.md') {
    throw new Error('queue-revision-ci-readme-update --readme must end with .md.');
  }
  if (!(await fileExists(readmeFile))) {
    throw new Error(`README file does not exist: ${path.relative(args.root, readmeFile)}`);
  }
  const inferredRepo = args.repo ? null : await inferGithubRepoFromGitConfig(args.root);
  const section = buildRevisionCiReadmeSection({
    repo: args.repo ?? inferredRepo,
    workflow: args.workflow,
    branch: args.branch,
    label: args.label,
    queue: args.queue ?? config.queue ?? null,
    sectionTitle: args.sectionTitle
  });
  const existing = await readFile(readmeFile, 'utf8');
  const updated = updateRevisionCiReadmeContent(existing, section);
  if (updated.content === existing) {
    updated.action = 'unchanged';
  } else {
    await writeFile(readmeFile, updated.content);
  }
  const result = {
    ...section,
    content: undefined,
    readme: {
      file: path.relative(args.root, readmeFile),
      action: updated.action,
      markerStart: REVISION_CI_README_START,
      markerEnd: REVISION_CI_README_END
    },
    repoInferred: !args.repo && Boolean(inferredRepo)
  };
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.repo}: revision CI README updated`);
    console.log(`  readme: ${result.readme.file}`);
    console.log(`  action: ${result.readme.action}`);
    console.log(`  workflow: ${result.workflow}`);
    console.log(`  branch: ${result.branch}`);
    if (result.queue) console.log(`  queue: ${result.queue}`);
    console.log(`  repo inferred: ${result.repoInferred ? 'yes' : 'no'}`);
  }
  return 0;
}

function buildRevisionCiInstallGuide(options = {}) {
  const queue = String(options.queue ?? '').trim();
  if (!queue) throw new Error('queue-revision-ci-install-guide requires --queue or --config.');
  const workflow = String(options.workflow ?? 'loop-revision-ci.yml').trim();
  const branch = String(options.branch ?? 'main').trim();
  const label = String(options.label ?? 'Loop Revision CI').trim();
  const repo = String(options.repo ?? 'OWNER/REPO').trim();
  const readme = safeRelativePath(options.readme ?? 'README.md', 'revision CI install guide README');
  const workflowFile = path.join('.github', 'workflows', workflow);
  const artifactDir = options.outputDir && options.outputDir !== true
    ? safeRelativePath(options.outputDir, 'revision CI install guide artifact dir')
    : '.loop-engineering/revision-ci/${{ github.run_id }}';
  const baseline = options.baselineOutput
    ? safeRelativePath(options.baselineOutput, 'revision CI install guide baseline output')
    : path.join('runtime', 'loops', queue, 'ci-baseline', 'previous-audit.json');
  const driftAllowFile = options.driftAllowFile
    ? safeRelativePath(options.driftAllowFile, 'revision CI install guide drift allow file')
    : path.join('runtime', 'loops', queue, 'ci-baseline', 'drift-allow.json');
  const repoFlag = options.repoExplicit ? `--repo ${shellSingleQuote(repo)}` : '';
  const commands = [
    {
      id: 'workflow_template',
      label: 'Generate GitHub Actions workflow',
      command: commandLine([
        'loop-engineering queue-revision-ci-workflow-template',
        '--queue', shellSingleQuote(queue),
        '--output', shellSingleQuote(workflowFile),
        '--output-dir', shellSingleQuote(artifactDir),
        '--baseline-output', shellSingleQuote(baseline)
      ])
    },
    {
      id: 'drift_allow_template',
      label: 'Create auditable drift allow-file template when exceptions are needed',
      command: commandLine([
        'loop-engineering queue-revision-drift-allow-template',
        '--type unreported_actionable_review_plan',
        '--owner platform-ci',
        '--reason', shellSingleQuote('Pending owner review before the next batch apply.'),
        '--ttl 24h',
        '--output', shellSingleQuote(driftAllowFile)
      ])
    },
    {
      id: 'readme_update',
      label: 'Insert or refresh README status section',
      command: commandLine([
        'loop-engineering queue-revision-ci-readme-update',
        '--queue', shellSingleQuote(queue),
        '--readme', shellSingleQuote(readme),
        repoFlag,
        '--workflow', shellSingleQuote(workflow),
        '--branch', shellSingleQuote(branch),
        '--label', shellSingleQuote(label)
      ])
    },
    {
      id: 'initial_bootstrap',
      label: 'Generate first baseline and artifact bundle locally',
      command: commandLine([
        'loop-engineering queue-revision-ci-bootstrap',
        '--queue', shellSingleQuote(queue),
        '--output-dir', shellSingleQuote(path.join('runtime', 'loops', queue, 'ci-bootstrap', 'initial')),
        '--baseline-output', shellSingleQuote(baseline),
        '--force'
      ])
    },
    {
      id: 'strict_ci_check',
      label: 'Run strict CI drift check after bootstrap artifacts exist',
      command: commandLine([
        'loop-engineering queue-revision-ci-check',
        '--review', shellSingleQuote(path.join('runtime', 'loops', queue, 'ci-bootstrap', 'initial', 'action-list.json')),
        '--apply-report', shellSingleQuote(path.join('runtime', 'loops', queue, 'ci-bootstrap', 'initial', 'apply-report.json')),
        '--baseline', shellSingleQuote(baseline),
        '--drift-allow-file', shellSingleQuote(driftAllowFile),
        '--drift-report', shellSingleQuote(path.join('runtime', 'loops', queue, 'ci-bootstrap', 'initial', 'drift-report.md'))
      ])
    }
  ];
  return {
    mode: 'revision_ci_install_guide',
    generatedAt: new Date().toISOString(),
    queue,
    repo,
    repoExplicit: Boolean(options.repoExplicit),
    repoInferred: Boolean(options.repoInferred),
    workflow,
    workflowFile,
    branch,
    label,
    readme,
    artifactDir,
    baseline,
    driftAllowFile,
    commands,
    checklist: [
      'Generate the workflow template and review the YAML before committing it.',
      'Create a drift allow file only when there is a temporary, owned, expiring exception.',
      'Update the README marker section so the queue has a visible CI entry point.',
      'Run bootstrap once to create the first baseline artifact.',
      'Commit the workflow, README marker, and accepted baseline together.',
      'Let GitHub Actions run the strict CI check on the next pull request or push.'
    ]
  };
}

function renderRevisionCiInstallGuideMarkdown(guide) {
  const lines = [];
  lines.push(`# Loop Revision CI Install Guide: ${guide.queue}`);
  lines.push('');
  lines.push(`Generated at: ${guide.generatedAt}`);
  lines.push('');
  lines.push('| Target | Value |');
  lines.push('| --- | --- |');
  lines.push(`| Queue | \`${guide.queue}\` |`);
  lines.push(`| Repository | \`${guide.repo}\`${guide.repoInferred ? ' (inferred)' : guide.repoExplicit ? '' : ' (placeholder; pass `--repo owner/name` if needed)'} |`);
  lines.push(`| Workflow | \`${guide.workflowFile}\` |`);
  lines.push(`| Branch | \`${guide.branch}\` |`);
  lines.push(`| README | \`${guide.readme}\` |`);
  lines.push(`| Baseline | \`${guide.baseline}\` |`);
  lines.push(`| Artifact dir | \`${guide.artifactDir}\` |`);
  lines.push(`| Drift allow file | \`${guide.driftAllowFile}\` |`);
  lines.push('');
  lines.push('## Checklist');
  lines.push('');
  for (const item of guide.checklist) lines.push(`- [ ] ${item}`);
  lines.push('');
  lines.push('## Commands');
  for (const item of guide.commands) {
    lines.push('');
    lines.push(`### ${item.label}`);
    lines.push('');
    lines.push('```bash');
    lines.push(item.command);
    lines.push('```');
  }
  lines.push('');
  return lines.join('\n');
}

async function writeRevisionCiInstallGuideOutput(root, guide, output, options = {}) {
  if (!output) throw new Error('queue-revision-ci-install-guide requires --output.');
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision CI install guide output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision CI install guide output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  const ext = path.extname(outputFile).toLowerCase();
  if (ext !== '.md' && ext !== '.json') {
    throw new Error('queue-revision-ci-install-guide --output must end with .md or .json.');
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  if (ext === '.json') {
    await writeJson(outputFile, guide);
    return { file: path.relative(root, outputFile), format: 'json' };
  }
  await writeFile(outputFile, renderRevisionCiInstallGuideMarkdown(guide));
  return { file: path.relative(root, outputFile), format: 'markdown' };
}

export async function queueRevisionCiInstallGuideCommand(args) {
  const config = args.config ? await loadQueueConfig(args.root, args.config) : {};
  const options = mergeQueueOptions(config, args);
  const inferredRepo = args.repo ? null : await inferGithubRepoFromGitConfig(args.root);
  const guide = buildRevisionCiInstallGuide({
    queue: options.queue,
    repo: args.repo ?? inferredRepo ?? 'OWNER/REPO',
    repoExplicit: Boolean(args.repo),
    repoInferred: !args.repo && Boolean(inferredRepo),
    workflow: args.workflow,
    branch: args.branch,
    label: args.label,
    readme: args.readme,
    outputDir: args.outputDir,
    baselineOutput: args.baselineOutput,
    driftAllowFile: args.driftAllowFile
  });
  const output = await writeRevisionCiInstallGuideOutput(args.root, guide, args.output, {
    force: args.force
  });
  const result = { ...guide, output };
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.queue}: revision CI install guide`);
    console.log(`  output: ${output.file}`);
    console.log(`  workflow: ${result.workflowFile}`);
    console.log(`  readme: ${result.readme}`);
    console.log(`  baseline: ${result.baseline}`);
    console.log(`  drift allow file: ${result.driftAllowFile}`);
    console.log(`  repo: ${result.repo}${result.repoInferred ? ' (inferred)' : result.repoExplicit ? '' : ' (placeholder)'}`);
  }
  return 0;
}
