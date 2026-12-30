// Health summary, dashboard and release checklist for revision checks.
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadQueueConfig, mergeQueueOptions, safeRelativePath, writeJson } from '../core.mjs';
import { fileExists, readWorkspaceJsonMaybe, summarizeRevisionCiJsonArtifact } from './output.mjs';
import { listJsonFilesMaybe } from './revision-audit.mjs';
import { runRevisionCiDoctor } from './revision-ci-repair.mjs';

function summarizeRevisionCiBaseline(artifact, queue) {
  const base = summarizeRevisionCiJsonArtifact(artifact, 'revision_drift_baseline', queue);
  const totals = artifact.data?.totals ?? {};
  return {
    ...base,
    totals: {
      findings: totals.findings ?? null,
      errors: totals.errors ?? null,
      warnings: totals.warnings ?? null,
      allowed: totals.allowed ?? null,
      sourceBaselineKnown: totals.sourceBaselineKnown ?? null
    }
  };
}

function summarizeRevisionCiAudit(artifact, queue) {
  const base = summarizeRevisionCiJsonArtifact(artifact, 'revision_audit_chain', queue);
  const drift = artifact.data?.drift ?? {};
  const totals = artifact.data?.totals ?? {};
  return {
    ...base,
    drift: {
      failed: Boolean(drift.failed),
      errorCount: drift.errorCount ?? null,
      warningCount: drift.warningCount ?? null,
      allowedCount: drift.allowedCount ?? null,
      blockingErrorCount: drift.blockingErrorCount ?? null,
      blockingWarningCount: drift.blockingWarningCount ?? null,
      findingCount: Array.isArray(drift.findings) ? drift.findings.length : null
    },
    totals: {
      reviewPlans: totals.reviewPlans ?? null,
      reportEntries: totals.reportEntries ?? null,
      applied: totals.applied ?? null,
      skipped: totals.skipped ?? null,
      currentTasksMissing: totals.currentTasksMissing ?? null,
      unreportedReviewPlans: totals.unreportedReviewPlans ?? null
    }
  };
}

function summarizeRevisionCiApplyReport(artifact, queue) {
  const base = summarizeRevisionCiJsonArtifact(artifact, artifact.data?.mode, queue);
  const acceptedModes = new Set(['from_review', 'revision_ci_apply_repair_plan']);
  const data = artifact.data ?? {};
  return {
    ...base,
    modeMatches: artifact.readable ? acceptedModes.has(data.mode) : false,
    review: data.review ?? null,
    reviewedPlans: data.reviewedPlans ?? null,
    appliedCount: data.appliedCount ?? null,
    skippedCount: data.skippedCount ?? null,
    failedCount: data.failedCount ?? null,
    status: data.status ?? null,
    actionCount: Array.isArray(data.actions) ? data.actions.length : null
  };
}

function summarizeRevisionCiRepairPlanArtifact(artifact, queue) {
  const base = summarizeRevisionCiJsonArtifact(artifact, 'revision_ci_repair_plan', queue);
  const data = artifact.data ?? {};
  return {
    ...base,
    status: data.status ?? null,
    actionCount: data.actionCount ?? null,
    doctor: data.doctor ?? null
  };
}

function summarizeRevisionCiDriftAllowFile(artifact) {
  const data = artifact.data;
  const entries = Array.isArray(data?.allowed) ? data.allowed : [];
  const now = Date.now();
  return {
    file: artifact.file,
    configured: Boolean(artifact.file),
    found: artifact.readable,
    readable: artifact.readable,
    entryCount: artifact.readable ? entries.length : null,
    activeCount: artifact.readable ? entries.filter((entry) => Number.isFinite(Date.parse(entry.expiresAt)) && Date.parse(entry.expiresAt) > now).length : null,
    expiredCount: artifact.readable ? entries.filter((entry) => Number.isFinite(Date.parse(entry.expiresAt)) && Date.parse(entry.expiresAt) <= now).length : null,
    auditable: artifact.readable ? entries.every((entry) => entry.type && entry.reason && entry.owner && entry.expiresAt) : false,
    error: artifact.error
  };
}

async function findLatestRevisionCiBootstrap(root, queue, bootstrapDirOption) {
  const baseRel = bootstrapDirOption
    ? safeRelativePath(bootstrapDirOption, 'revision CI health bootstrap dir')
    : path.join('runtime', 'loops', queue, 'ci-bootstrap');
  const baseDir = path.resolve(root, baseRel);
  const candidates = [];

  async function addManifest(rel) {
    const artifact = await readWorkspaceJsonMaybe(root, rel, 'revision CI bootstrap manifest');
    if (!artifact.readable) return;
    if (artifact.data?.mode !== 'revision_ci_bootstrap') return;
    candidates.push(artifact);
  }

  await addManifest(path.join(baseRel, 'bootstrap.json'));
  try {
    const entries = await readdir(baseDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      await addManifest(path.join(baseRel, entry.name, 'bootstrap.json'));
    }
  } catch {
    // Missing bootstrap history is a normal pre-install state.
  }

  candidates.sort((a, b) => {
    const at = Date.parse(a.data?.generatedAt ?? '') || 0;
    const bt = Date.parse(b.data?.generatedAt ?? '') || 0;
    if (at !== bt) return bt - at;
    return String(b.file).localeCompare(String(a.file));
  });
  const latest = candidates[0] ?? null;
  return {
    searchedDir: path.relative(root, baseDir),
    found: Boolean(latest),
    file: latest?.file ?? null,
    generatedAt: latest?.data?.generatedAt ?? null,
    queue: latest?.data?.queue ?? null,
    queueMatches: latest ? latest.data?.queue === queue : false,
    summary: latest?.data?.summary ?? null,
    artifacts: latest?.data?.artifacts ?? null,
    ciCommand: latest?.data?.ciCommand ?? null
  };
}

function computeRevisionCiHealthStatus(report) {
  const findings = [];
  if (!report.doctor.ok) findings.push('doctor_failed');
  if (!report.baseline.readable) findings.push('baseline_unreadable_or_missing');
  else {
    if (!report.baseline.modeMatches) findings.push('baseline_mode_mismatch');
    if (!report.baseline.queueMatches) findings.push('baseline_queue_mismatch');
  }
  if (report.latestBootstrap.found && !report.latestBootstrap.queueMatches) findings.push('bootstrap_queue_mismatch');
  if (report.audit.configured) {
    if (!report.audit.readable) findings.push('audit_unreadable');
    else {
      if (!report.audit.modeMatches) findings.push('audit_mode_mismatch');
      if (!report.audit.queueMatches) findings.push('audit_queue_mismatch');
      if (report.audit.drift.failed) findings.push('audit_drift_failed');
    }
  }
  if (report.repairPlan.configured && report.repairPlan.readable && report.repairPlan.status === 'repairs_available') {
    findings.push('repair_plan_has_available_repairs');
  }
  if (report.applyReport.configured && report.applyReport.readable && report.applyReport.status === 'failed') {
    findings.push('apply_report_failed');
  }
  return {
    ok: findings.length === 0,
    status: findings.length === 0 ? 'ok' : 'attention',
    findings
  };
}

export async function buildRevisionCiHealthSummary(root, options = {}) {
  const queue = String(options.queue ?? '').trim();
  if (!queue) throw new Error('queue-revision-ci-health-summary requires --queue or --config.');
  const doctor = await runRevisionCiDoctor(root, {
    queue,
    workflow: options.workflow,
    readme: options.readme,
    baseline: options.baseline,
    outputDir: options.outputDir,
    driftAllowFile: options.driftAllowFile
  });
  const baselinePath = options.baseline
    ? safeRelativePath(options.baseline, 'revision CI health baseline')
    : path.join('runtime', 'loops', queue, 'ci-baseline', 'previous-audit.json');
  const driftAllowPath = options.driftAllowFile
    ? safeRelativePath(options.driftAllowFile, 'revision CI health drift allow file')
    : path.join('runtime', 'loops', queue, 'ci-baseline', 'drift-allow.json');
  const latestBootstrap = await findLatestRevisionCiBootstrap(root, queue, options.bootstrapDir);
  const repairPlan = options.repairPlan
    ? summarizeRevisionCiRepairPlanArtifact(await readWorkspaceJsonMaybe(root, options.repairPlan, 'revision CI repair plan'), queue)
    : { configured: false, file: null, found: false, readable: false, error: null };
  const applyReportPath = options.applyReport ?? latestBootstrap.artifacts?.applyReport?.file ?? null;
  const auditPath = latestBootstrap.artifacts?.auditChain?.file ?? null;
  const reviewPath = latestBootstrap.artifacts?.review?.file ?? null;
  const driftReportPath = latestBootstrap.artifacts?.driftReport?.file ?? null;
  const baselineArtifact = await readWorkspaceJsonMaybe(root, baselinePath, 'revision CI baseline');
  const auditArtifact = auditPath
    ? await readWorkspaceJsonMaybe(root, auditPath, 'revision CI audit chain')
    : { file: null, readable: false, data: null, error: 'no latest bootstrap audit artifact' };
  const applyArtifact = applyReportPath
    ? await readWorkspaceJsonMaybe(root, applyReportPath, 'revision apply report')
    : { file: null, readable: false, data: null, error: 'no apply report configured or discovered' };
  const driftAllowArtifact = await readWorkspaceJsonMaybe(root, driftAllowPath, 'revision CI drift allow file');
  const report = {
    mode: 'revision_ci_health_summary',
    generatedAt: new Date().toISOString(),
    queue,
    doctor: {
      ok: doctor.ok,
      failCount: doctor.failCount,
      warnCount: doctor.warnCount,
      checks: doctor.checks.map((check) => ({
        id: check.id,
        level: check.level,
        ok: check.ok,
        detail: check.detail
      })),
      paths: doctor.paths
    },
    latestBootstrap,
    review: {
      configured: Boolean(reviewPath),
      file: reviewPath,
      found: Boolean(reviewPath)
    },
    applyReport: applyReportPath
      ? summarizeRevisionCiApplyReport(applyArtifact, queue)
      : { configured: false, file: null, found: false, readable: false, error: applyArtifact.error },
    audit: auditPath
      ? summarizeRevisionCiAudit(auditArtifact, queue)
      : { configured: false, file: null, found: false, readable: false, error: auditArtifact.error },
    driftReport: {
      configured: Boolean(driftReportPath),
      file: driftReportPath,
      found: Boolean(driftReportPath)
    },
    baseline: summarizeRevisionCiBaseline(baselineArtifact, queue),
    driftAllowFile: summarizeRevisionCiDriftAllowFile(driftAllowArtifact),
    repairPlan
  };
  const health = computeRevisionCiHealthStatus(report);
  return {
    ...report,
    ok: health.ok,
    status: health.status,
    findings: health.findings
  };
}

function renderRevisionCiHealthSummaryMarkdown(report) {
  const lines = [];
  lines.push(`# Loop Revision CI Health Summary: ${report.queue}`);
  lines.push('');
  lines.push(`Status: ${report.status}`);
  lines.push(`Generated at: ${report.generatedAt}`);
  lines.push(`Findings: ${report.findings.length ? report.findings.join(', ') : 'none'}`);
  lines.push('');
  lines.push('## Doctor');
  lines.push('');
  lines.push(`- Status: ${report.doctor.ok ? 'ok' : 'failed'}`);
  lines.push(`- Failures: ${report.doctor.failCount}`);
  lines.push(`- Warnings: ${report.doctor.warnCount}`);
  lines.push('');
  lines.push('## Artifacts');
  lines.push('');
  lines.push(`- Latest bootstrap: ${report.latestBootstrap.found ? `\`${report.latestBootstrap.file}\`` : `none found under \`${report.latestBootstrap.searchedDir}\``}`);
  lines.push(`- Baseline: \`${report.baseline.file}\` (${report.baseline.readable ? 'readable' : 'missing/unreadable'})`);
  lines.push(`- Audit chain: ${report.audit.configured ? `\`${report.audit.file}\` (${report.audit.readable ? 'readable' : 'unreadable'})` : 'not discovered'}`);
  lines.push(`- Apply report: ${report.applyReport.configured ? `\`${report.applyReport.file}\` (${report.applyReport.readable ? 'readable' : 'unreadable'})` : 'not configured or discovered'}`);
  lines.push(`- Repair plan: ${report.repairPlan.configured ? `\`${report.repairPlan.file}\` (${report.repairPlan.status ?? 'unknown'})` : 'not configured'}`);
  lines.push(`- Drift allow file: \`${report.driftAllowFile.file}\` (${report.driftAllowFile.readable ? `${report.driftAllowFile.entryCount} entries, ${report.driftAllowFile.activeCount} active` : 'missing/unreadable optional file'})`);
  lines.push('');
  lines.push('## Drift');
  lines.push('');
  if (report.audit.configured && report.audit.readable) {
    lines.push(`- Failed: ${report.audit.drift.failed ? 'yes' : 'no'}`);
    lines.push(`- Findings: ${report.audit.drift.findingCount}`);
    lines.push(`- Errors: ${report.audit.drift.errorCount}`);
    lines.push(`- Warnings: ${report.audit.drift.warningCount}`);
    lines.push(`- Allowed: ${report.audit.drift.allowedCount}`);
  } else {
    lines.push('No audit chain was discovered from the latest bootstrap.');
  }
  lines.push('');
  return lines.join('\n');
}

export async function writeRevisionCiHealthSummaryOutput(root, report, output, options = {}) {
  if (!output) return null;
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision CI health summary output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision CI health summary output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  const ext = path.extname(outputFile).toLowerCase();
  if (ext !== '.md' && ext !== '.json') {
    throw new Error('queue-revision-ci-health-summary --output must end with .md or .json.');
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  if (ext === '.json') {
    await writeJson(outputFile, report);
    return { file: path.relative(root, outputFile), format: 'json' };
  }
  await writeFile(outputFile, renderRevisionCiHealthSummaryMarkdown(report));
  return { file: path.relative(root, outputFile), format: 'markdown' };
}

export async function queueRevisionCiHealthSummaryCommand(args) {
  const config = args.config ? await loadQueueConfig(args.root, args.config) : {};
  const options = mergeQueueOptions(config, args);
  const report = await buildRevisionCiHealthSummary(args.root, {
    queue: options.queue,
    workflow: args.workflow,
    readme: args.readme,
    baseline: args.baseline ?? args.baselineOutput,
    outputDir: args.outputDir,
    driftAllowFile: args.driftAllowFile,
    bootstrapDir: args.bootstrapDir,
    repairPlan: args.repairPlan,
    applyReport: args.applyReport
  });
  const output = await writeRevisionCiHealthSummaryOutput(args.root, report, args.output, {
    force: args.force
  });
  if (output) report.output = output;
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`${report.queue}: revision CI health ${report.status}`);
    if (output) console.log(`  output: ${output.file}`);
    console.log(`  doctor: ${report.doctor.ok ? 'ok' : 'failed'} (${report.doctor.failCount} failures, ${report.doctor.warnCount} warnings)`);
    console.log(`  bootstrap: ${report.latestBootstrap.found ? report.latestBootstrap.file : 'none'}`);
    console.log(`  baseline: ${report.baseline.readable ? 'readable' : 'missing/unreadable'} ${report.baseline.file}`);
    console.log(`  audit drift: ${report.audit.configured && report.audit.readable ? `${report.audit.drift.findingCount} findings (${report.audit.drift.errorCount} errors, ${report.audit.drift.warningCount} warnings)` : 'not discovered'}`);
    console.log(`  findings: ${report.findings.length ? report.findings.join(', ') : 'none'}`);
  }
  return report.ok ? 0 : 2;
}

async function revisionCiDashboardQueueTargets(root, args) {
  if (args.config || args.queue) {
    const config = args.config ? await loadQueueConfig(root, args.config) : {};
    const options = mergeQueueOptions(config, args);
    if (!options.queue) throw new Error('queue-revision-ci-dashboard requires --queue, --config, or queue config files.');
    return [{
      queue: options.queue,
      config: args.config ?? null,
      options
    }];
  }
  const dir = path.join(root, 'configs', 'loops', 'queues');
  const targets = [];
  for (const fileName of await listJsonFilesMaybe(dir)) {
    const rel = path.join('configs', 'loops', 'queues', fileName);
    try {
      const config = await loadQueueConfig(root, rel);
      const options = mergeQueueOptions(config, {});
      targets.push({
        queue: options.queue,
        config: rel,
        options
      });
    } catch (err) {
      targets.push({
        queue: path.basename(fileName, '.json'),
        config: rel,
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }
  return targets;
}

function summarizeRevisionCiDashboardItem(target, health) {
  if (!health) {
    return {
      queue: target.queue,
      config: target.config,
      ok: false,
      status: 'attention',
      error: target.error ?? 'health summary failed',
      doctor: null,
      latestBootstrap: null,
      baseline: null,
      audit: null,
      findings: ['dashboard_target_error']
    };
  }
  return {
    queue: target.queue,
    config: target.config,
    ok: health.ok,
    status: health.status,
    doctor: {
      ok: health.doctor.ok,
      failCount: health.doctor.failCount,
      warnCount: health.doctor.warnCount
    },
    latestBootstrap: {
      found: health.latestBootstrap.found,
      file: health.latestBootstrap.file,
      generatedAt: health.latestBootstrap.generatedAt
    },
    baseline: {
      readable: health.baseline.readable,
      file: health.baseline.file,
      findings: health.baseline.totals.findings
    },
    audit: {
      configured: health.audit.configured,
      readable: health.audit.readable,
      driftFailed: health.audit.drift?.failed ?? false,
      driftFindings: health.audit.drift?.findingCount ?? null,
      driftErrors: health.audit.drift?.errorCount ?? null,
      driftWarnings: health.audit.drift?.warningCount ?? null
    },
    findings: health.findings
  };
}

export async function buildRevisionCiDashboard(root, args) {
  const targets = await revisionCiDashboardQueueTargets(root, args);
  const items = [];
  for (const target of targets) {
    if (target.error) {
      items.push(summarizeRevisionCiDashboardItem(target, null));
      continue;
    }
    try {
      const health = await buildRevisionCiHealthSummary(root, {
        queue: target.queue,
        workflow: args.workflow,
        readme: args.readme,
        baseline: args.baseline ?? args.baselineOutput,
        outputDir: args.outputDir,
        driftAllowFile: args.driftAllowFile,
        bootstrapDir: args.bootstrapDir
      });
      items.push(summarizeRevisionCiDashboardItem(target, health));
    } catch (err) {
      items.push(summarizeRevisionCiDashboardItem({
        ...target,
        error: err instanceof Error ? err.message : String(err)
      }, null));
    }
  }
  const attentionCount = items.filter((item) => !item.ok).length;
  return {
    mode: 'revision_ci_dashboard',
    generatedAt: new Date().toISOString(),
    root,
    ok: attentionCount === 0,
    status: attentionCount === 0 ? 'ok' : 'attention',
    queueCount: items.length,
    attentionCount,
    items
  };
}

function renderRevisionCiDashboardMarkdown(report) {
  const lines = [];
  lines.push('# Loop Revision CI Dashboard');
  lines.push('');
  lines.push(`Status: ${report.status}`);
  lines.push(`Generated at: ${report.generatedAt}`);
  lines.push(`Queues: ${report.queueCount}`);
  lines.push(`Attention: ${report.attentionCount}`);
  lines.push('');
  lines.push('| Queue | Status | Doctor | Bootstrap | Baseline | Drift | Findings |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- |');
  for (const item of report.items) {
    const doctor = item.doctor
      ? `${item.doctor.ok ? 'ok' : 'failed'} (${item.doctor.failCount}f/${item.doctor.warnCount}w)`
      : `error: ${String(item.error ?? 'unknown').replaceAll('|', '\\|')}`;
    const bootstrap = item.latestBootstrap?.found ? item.latestBootstrap.file : 'none';
    const baseline = item.baseline?.readable ? `${item.baseline.file} (${item.baseline.findings ?? 0} findings)` : 'missing/unreadable';
    const drift = item.audit?.readable
      ? `${item.audit.driftFindings ?? 0} findings (${item.audit.driftErrors ?? 0}e/${item.audit.driftWarnings ?? 0}w)`
      : 'not discovered';
    lines.push(`| \`${item.queue}\` | ${item.status} | ${doctor} | ${bootstrap} | ${baseline} | ${drift} | ${item.findings.length ? item.findings.join(', ') : 'none'} |`);
  }
  lines.push('');
  return lines.join('\n');
}

export async function writeRevisionCiDashboardOutput(root, report, output, options = {}) {
  if (!output) return null;
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision CI dashboard output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision CI dashboard output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  const ext = path.extname(outputFile).toLowerCase();
  if (ext !== '.md' && ext !== '.json') {
    throw new Error('queue-revision-ci-dashboard --output must end with .md or .json.');
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  if (ext === '.json') {
    await writeJson(outputFile, report);
    return { file: path.relative(root, outputFile), format: 'json' };
  }
  await writeFile(outputFile, renderRevisionCiDashboardMarkdown(report));
  return { file: path.relative(root, outputFile), format: 'markdown' };
}

export async function queueRevisionCiDashboardCommand(args) {
  const report = await buildRevisionCiDashboard(args.root, args);
  const output = await writeRevisionCiDashboardOutput(args.root, report, args.output, {
    force: args.force
  });
  if (output) report.output = output;
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`revision CI dashboard ${report.status}`);
    if (output) console.log(`  output: ${output.file}`);
    console.log(`  queues: ${report.queueCount}`);
    console.log(`  attention: ${report.attentionCount}`);
    for (const item of report.items) {
      console.log(`  - ${item.queue}: ${item.status}${item.findings.length ? ` (${item.findings.join(', ')})` : ''}`);
    }
  }
  return report.ok ? 0 : 2;
}

function revisionCiReleaseChecklistItem(id, label, ok, detail, options = {}) {
  return {
    id,
    label,
    ok: Boolean(ok),
    level: options.level ?? 'blocker',
    queue: options.queue ?? null,
    detail: detail ?? ''
  };
}

export async function buildRevisionCiReleaseChecklist(root, args = {}) {
  const dashboard = await buildRevisionCiDashboard(root, args);
  const items = [];
  items.push(revisionCiReleaseChecklistItem(
    'queue_targets_found',
    'At least one queue is included in the release check',
    dashboard.queueCount > 0,
    `${dashboard.queueCount} queue(s) inspected`
  ));
  items.push(revisionCiReleaseChecklistItem(
    'dashboard_ok',
    'Revision CI dashboard is healthy',
    dashboard.ok,
    `${dashboard.attentionCount} queue(s) need attention`
  ));
  for (const item of dashboard.items) {
    const prefix = `queue_${item.queue}`;
    items.push(revisionCiReleaseChecklistItem(
      `${prefix}_doctor_ok`,
      'Revision CI doctor passes',
      item.doctor?.ok === true,
      item.doctor ? `${item.doctor.failCount} failure(s), ${item.doctor.warnCount} warning(s)` : item.error,
      { queue: item.queue }
    ));
    items.push(revisionCiReleaseChecklistItem(
      `${prefix}_bootstrap_found`,
      'Latest bootstrap manifest is present',
      item.latestBootstrap?.found === true,
      item.latestBootstrap?.file ?? 'missing',
      { queue: item.queue }
    ));
    items.push(revisionCiReleaseChecklistItem(
      `${prefix}_baseline_readable`,
      'Revision drift baseline is readable',
      item.baseline?.readable === true,
      item.baseline?.file ?? 'missing',
      { queue: item.queue }
    ));
    items.push(revisionCiReleaseChecklistItem(
      `${prefix}_drift_clear`,
      'Latest audit drift does not fail CI',
      item.audit?.readable === true && item.audit?.driftFailed !== true,
      item.audit?.readable
        ? `${item.audit.driftFindings ?? 0} finding(s), ${item.audit.driftErrors ?? 0} error(s), ${item.audit.driftWarnings ?? 0} warning(s)`
        : 'audit not discovered',
      { queue: item.queue }
    ));
    items.push(revisionCiReleaseChecklistItem(
      `${prefix}_health_findings_clear`,
      'Health summary has no findings',
      item.findings.length === 0,
      item.findings.length ? item.findings.join(', ') : 'none',
      { queue: item.queue }
    ));
  }
  const manualItems = [
    {
      id: 'npm_check',
      label: 'Run package verification before release',
      command: 'npm run check',
      reason: 'Covers syntax, smoke commands, revision CI self-test, summarize, and doctor.'
    },
    {
      id: 'workspace_doctor',
      label: 'Run workspace doctor before release',
      command: 'loop-engineering doctor --root /path/to/workspace --json',
      reason: 'Confirms the target workspace has no loop configuration or runtime health failures.'
    },
    {
      id: 'package_dry_run',
      label: 'Inspect publish contents before release',
      command: 'npm pack --dry-run',
      reason: 'Shows the files that would be included in the npm package.'
    }
  ];
  const blockingOpenCount = items.filter((item) => item.level === 'blocker' && !item.ok).length;
  return {
    mode: 'revision_ci_release_checklist',
    generatedAt: new Date().toISOString(),
    root,
    ok: blockingOpenCount === 0,
    status: blockingOpenCount === 0 ? 'ok' : 'attention',
    blockingOpenCount,
    queueCount: dashboard.queueCount,
    attentionCount: dashboard.attentionCount,
    items,
    manualItems,
    dashboard: {
      status: dashboard.status,
      ok: dashboard.ok,
      queueCount: dashboard.queueCount,
      attentionCount: dashboard.attentionCount,
      items: dashboard.items
    }
  };
}

function renderRevisionCiReleaseChecklistMarkdown(report) {
  const lines = [];
  lines.push('# Loop Revision CI Release Checklist');
  lines.push('');
  lines.push(`Status: ${report.status}`);
  lines.push(`Generated at: ${report.generatedAt}`);
  lines.push(`Queues: ${report.queueCount}`);
  lines.push(`Blocking open: ${report.blockingOpenCount}`);
  lines.push('');
  lines.push('## Machine Checks');
  lines.push('');
  lines.push('| Check | Queue | Status | Detail |');
  lines.push('| --- | --- | --- | --- |');
  for (const item of report.items) {
    const detail = String(item.detail ?? '').replaceAll('|', '\\|');
    lines.push(`| \`${item.id}\` | ${item.queue ? `\`${item.queue}\`` : '-'} | ${item.ok ? 'ok' : item.level} | ${detail} |`);
  }
  lines.push('');
  lines.push('## Manual Gates');
  lines.push('');
  lines.push('| Gate | Command | Reason |');
  lines.push('| --- | --- | --- |');
  for (const item of report.manualItems) {
    lines.push(`| ${item.label.replaceAll('|', '\\|')} | \`${item.command.replaceAll('|', '\\|')}\` | ${item.reason.replaceAll('|', '\\|')} |`);
  }
  lines.push('');
  return lines.join('\n');
}

export async function writeRevisionCiReleaseChecklistOutput(root, report, output, options = {}) {
  if (!output) return null;
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision CI release checklist output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision CI release checklist output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  const ext = path.extname(outputFile).toLowerCase();
  if (ext !== '.md' && ext !== '.json') {
    throw new Error('queue-revision-ci-release-checklist --output must end with .md or .json.');
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  if (ext === '.json') {
    await writeJson(outputFile, report);
    return { file: path.relative(root, outputFile), format: 'json' };
  }
  await writeFile(outputFile, renderRevisionCiReleaseChecklistMarkdown(report));
  return { file: path.relative(root, outputFile), format: 'markdown' };
}

export async function queueRevisionCiReleaseChecklistCommand(args) {
  const report = await buildRevisionCiReleaseChecklist(args.root, args);
  const output = await writeRevisionCiReleaseChecklistOutput(args.root, report, args.output, {
    force: args.force
  });
  if (output) report.output = output;
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`revision CI release checklist ${report.status}`);
    if (output) console.log(`  output: ${output.file}`);
    console.log(`  queues: ${report.queueCount}`);
    console.log(`  blocking open: ${report.blockingOpenCount}`);
    for (const item of report.items.filter((entry) => !entry.ok)) {
      console.log(`  - ${item.id}: ${item.detail}`);
    }
  }
  return report.ok ? 0 : 2;
}
