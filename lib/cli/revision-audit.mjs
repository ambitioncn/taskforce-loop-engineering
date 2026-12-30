// The audit chain of revisions, its drift checks and baselines.
import { appendFile, mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { queueSubdirFor, safeRelativePath, writeJson } from '../core.mjs';
import { displayPath, fileExists, markdownTableCell, readWorkspaceJson, readWorkspaceJsonMaybe } from './output.mjs';
import { parseCsvSet, parseDurationMs } from './args.mjs';
import { formatRevisionPlanList } from './revisions.mjs';

function summarizeAuditPlan(planArtifact, reviewPlan) {
  const plan = planArtifact.data;
  const summary = plan?.revisionStrategyDiff?.summary ?? plan?.plannedTask?.revisionStrategyDiff?.summary ?? reviewPlan?.strategyDiffSummary ?? null;
  return {
    file: planArtifact.file,
    readable: planArtifact.readable,
    error: planArtifact.error,
    queue: plan?.queue ?? reviewPlan?.queue ?? null,
    generatedAt: plan?.generatedAt ?? reviewPlan?.generatedAt ?? null,
    sourceTaskId: plan?.sourceTaskId ?? plan?.plannedTask?.revisionOf ?? reviewPlan?.sourceTaskId ?? null,
    title: plan?.plannedTask?.title ?? reviewPlan?.title ?? null,
    revisionRequest: plan?.revisionRequest ?? plan?.plannedTask?.revisionRequestPath ?? reviewPlan?.revisionRequest ?? null,
    canEnqueue: plan?.canEnqueue ?? reviewPlan?.canEnqueue ?? null,
    guardAllowed: plan?.revisionPolicyGuard?.allowed ?? reviewPlan?.guardAllowed ?? null,
    guardReasons: plan?.revisionPolicyGuard?.reasons ?? reviewPlan?.guardReasons ?? [],
    revisionRound: plan?.plannedTask?.revisionRound ?? reviewPlan?.revisionRound ?? null,
    strategyDiffSummary: summary
  };
}

function summarizeAuditTask(taskArtifact, expectedPlan) {
  const task = taskArtifact.data;
  return {
    file: taskArtifact.file,
    readable: taskArtifact.readable,
    error: taskArtifact.error,
    taskId: task?.id ?? null,
    title: task?.title ?? null,
    status: task?.status ?? null,
    revisionOf: task?.revisionOf ?? null,
    revisionPlanPath: task?.revisionPlanPath ?? null,
    enqueuedAt: task?.enqueuedAt ?? null,
    pointsToPlan: task?.revisionPlanPath === expectedPlan
  };
}

const AUDIT_TASK_STATE_DIRS = ['inbox', 'active', 'failed', 'done', 'canceled'];

export async function listJsonFilesMaybe(dir) {
  try {
    return (await readdir(dir)).filter((file) => file.endsWith('.json')).sort();
  } catch {
    return [];
  }
}

async function findCurrentAuditTask(root, queue, taskId, expectedPlan) {
  if (!taskId) {
    return {
      enabled: true,
      found: false,
      taskId: null,
      location: null,
      file: null,
      status: null,
      readable: false,
      error: 'missing task id',
      revisionPlanPath: null,
      pointsToPlan: false
    };
  }
  const matches = [];
  for (const location of AUDIT_TASK_STATE_DIRS) {
    const dir = queueSubdirFor(root, queue, location);
    for (const fileName of await listJsonFilesMaybe(dir)) {
      const rel = path.relative(root, path.join(dir, fileName));
      const artifact = await readWorkspaceJsonMaybe(root, rel, 'current revision task');
      if (!artifact.readable) continue;
      if (artifact.data?.id !== taskId) continue;
      matches.push({
        enabled: true,
        found: true,
        taskId,
        location,
        file: rel,
        status: artifact.data.status ?? null,
        readable: true,
        error: null,
        revisionOf: artifact.data.revisionOf ?? null,
        revisionPlanPath: artifact.data.revisionPlanPath ?? null,
        pointsToPlan: artifact.data.revisionPlanPath === expectedPlan
      });
    }
  }
  if (matches.length === 0) {
    return {
      enabled: true,
      found: false,
      taskId,
      location: null,
      file: null,
      status: null,
      readable: false,
      error: 'task not found in current queue state',
      revisionOf: null,
      revisionPlanPath: null,
      pointsToPlan: false
    };
  }
  return {
    ...matches[0],
    duplicateMatches: matches.length > 1 ? matches.slice(1).map((item) => ({
      location: item.location,
      file: item.file,
      status: item.status,
      revisionOf: item.revisionOf,
      revisionPlanPath: item.revisionPlanPath,
      pointsToPlan: item.pointsToPlan
    })) : []
  };
}

function countCurrentLocations(chain) {
  const counts = {};
  for (const item of chain) {
    const location = item.currentTask?.location;
    if (!location) continue;
    counts[location] = (counts[location] ?? 0) + 1;
  }
  return counts;
}

function buildRevisionAuditDriftFindings(chain, options = {}) {
  const findings = [];
  const add = (type, severity, item, detail) => {
    findings.push({
      type,
      severity,
      plan: item?.plan ?? null,
      status: item?.status ?? null,
      nextTaskId: item?.reportEntry?.nextTaskId ?? null,
      detail
    });
  };
  for (const item of chain.chain) {
    if (!item.consistency.planInReview) {
      add('plan_not_in_review', 'error', item, 'apply report references a plan that is not present in the review artifact');
    }
    if (!item.consistency.planReadable) {
      add('plan_unreadable', 'error', item, item.planArtifact?.error ?? 'plan JSON could not be read');
    }
    if (!item.consistency.queueMatches) {
      add('queue_mismatch', 'error', item, `plan queue ${item.planArtifact?.queue ?? 'unknown'} does not match audit queue ${chain.queue}`);
    }
    if (item.status === 'applied' && item.consistency.taskReadable === false && !options.verifyCurrent) {
      add('result_task_unreadable', 'warning', item, item.resultTask?.error ?? 'result task JSON could not be read at the apply-report path');
    }
    if (item.status === 'applied' && item.consistency.taskReadable === true && item.consistency.taskPointsToPlan === false) {
      add('result_task_plan_mismatch', 'error', item, 'result task revisionPlanPath does not point to the audited plan');
    }
    if (item.status === 'applied' && item.consistency.sourceTaskMatches === false) {
      add('source_task_mismatch', 'error', item, 'result task revisionOf does not match the apply-report source task');
    }
    if (options.verifyCurrent && item.status === 'applied' && item.consistency.currentSourceTaskMatches === false) {
      add('current_source_task_mismatch', 'error', item, 'current task revisionOf does not match the apply-report source task');
    }
    if (options.verifyCurrent && item.status === 'applied' && item.consistency.currentTaskFound === false) {
      add('current_task_missing', 'error', item, item.currentTask?.error ?? 'current queue scan did not find the result task');
    }
    if (options.verifyCurrent && item.status === 'applied' && item.consistency.currentTaskFound === true && item.consistency.currentTaskPointsToPlan === false) {
      add('current_task_plan_mismatch', 'error', item, 'current task revisionPlanPath does not point to the audited plan');
    }
    if (options.verifyCurrent && item.currentTask?.duplicateMatches?.length > 0) {
      add('current_task_duplicate', 'error', item, `current queue scan found ${item.currentTask.duplicateMatches.length + 1} tasks with the same id`);
    }
  }
  for (const plan of chain.unreportedReviewPlans) {
    if (plan.needsAction) {
      findings.push({
        type: 'unreported_actionable_review_plan',
        severity: 'warning',
        plan: plan.file,
        status: null,
        nextTaskId: null,
        detail: plan.actionReason ?? 'review plan did not appear in the apply report'
      });
    }
  }
  return findings;
}

function normalizeRevisionAuditDriftSeverity(value) {
  if (value === undefined || value === null || value === '') return 'error';
  const severity = String(value).trim().toLowerCase();
  if (severity === 'error' || severity === 'warning') return severity;
  throw new Error(`Invalid drift severity: ${value}. Expected error or warning.`);
}

function normalizeRevisionAuditDriftSummaryFormat(value) {
  if (value === undefined || value === null || value === '') return 'default';
  const format = String(value).trim().toLowerCase();
  if (format === 'default' || format === 'github') return format;
  throw new Error(`Invalid drift summary format: ${value}. Expected default or github.`);
}

function revisionAuditDriftFails(findings, severity) {
  if (severity === 'warning') return findings.some((finding) => finding.severity === 'error' || finding.severity === 'warning');
  return findings.some((finding) => finding.severity === 'error');
}

export async function applyRevisionAuditDriftBaseline(root, chain, baselinePath) {
  if (!baselinePath) return null;
  const artifact = await readWorkspaceJson(root, baselinePath, 'revision drift baseline');
  const baseline = artifact.data;
  if (!baseline || typeof baseline !== 'object') throw new Error('Revision drift baseline must be a JSON object.');
  const baselineQueue = typeof baseline.queue === 'string' ? baseline.queue : null;
  if (baselineQueue && baselineQueue !== chain.queue) {
    throw new Error(`Revision drift baseline queue ${baselineQueue} does not match current queue ${chain.queue}.`);
  }
  const baselineFindings = Array.isArray(baseline.drift?.findings)
    ? baseline.drift.findings
    : (Array.isArray(baseline.findings) ? baseline.findings : null);
  if (!baselineFindings) {
    throw new Error('Revision drift baseline must contain drift.findings[] or findings[].');
  }
  const baselineKeys = new Set(baselineFindings.map(revisionAuditDriftFindingKey));
  const findings = chain.drift.findings.map((finding) => {
    const key = revisionAuditDriftFindingKey(finding);
    return {
      ...finding,
      baselineKnown: baselineKeys.has(key),
      baselineKey: key
    };
  });
  const newFindings = findings.filter((finding) => !finding.baselineKnown);
  const newBlockingFindings = newFindings.filter((finding) => !finding.allowed);
  chain.drift = {
    ...chain.drift,
    findings,
    failed: revisionAuditDriftFails(newBlockingFindings, chain.drift.failSeverity),
    baseline: {
      file: artifact.file,
      queue: baselineQueue,
      generatedAt: baseline.generatedAt ?? null,
      findingCount: baselineFindings.length,
      knownCount: findings.filter((finding) => finding.baselineKnown).length,
      newCount: newFindings.length
    },
    baselineKnownCount: findings.filter((finding) => finding.baselineKnown).length,
    newCount: newFindings.length,
    newErrorCount: newFindings.filter((finding) => finding.severity === 'error').length,
    newWarningCount: newFindings.filter((finding) => finding.severity === 'warning').length,
    newBlockingErrorCount: newBlockingFindings.filter((finding) => finding.severity === 'error').length,
    newBlockingWarningCount: newBlockingFindings.filter((finding) => finding.severity === 'warning').length
  };
  return chain.drift.baseline;
}

function revisionAuditDriftFindingKey(finding) {
  return [
    finding?.severity ?? '',
    finding?.type ?? '',
    finding?.plan ?? '',
    finding?.nextTaskId ?? ''
  ].join('\x1f');
}

function normalizeRevisionAuditBaselineFindings(source, file) {
  const findings = Array.isArray(source?.drift?.findings)
    ? source.drift.findings
    : (Array.isArray(source?.findings) ? source.findings : null);
  if (!findings) {
    throw new Error(`Revision drift baseline source ${file} must contain drift.findings[] or findings[].`);
  }
  return findings.map((finding) => ({
    severity: finding?.severity ?? null,
    type: finding?.type ?? null,
    plan: finding?.plan ?? null,
    nextTaskId: finding?.nextTaskId ?? null,
    status: finding?.status ?? null,
    detail: finding?.detail ?? null,
    allowed: Boolean(finding?.allowed),
    allow: finding?.allow ?? null,
    sourceBaselineKnown: Boolean(finding?.baselineKnown),
    baselineKey: revisionAuditDriftFindingKey(finding)
  }));
}

export function buildRevisionCiBaselineArtifact(sourceArtifact) {
  const source = sourceArtifact.data;
  if (!source || typeof source !== 'object' || Array.isArray(source)) {
    throw new Error(`Revision drift baseline source ${sourceArtifact.file} must be a JSON object.`);
  }
  const queue = typeof source.queue === 'string' ? source.queue : null;
  if (!queue) {
    throw new Error(`Revision drift baseline source ${sourceArtifact.file} must include queue.`);
  }
  const findings = normalizeRevisionAuditBaselineFindings(source, sourceArtifact.file);
  return {
    mode: 'revision_drift_baseline',
    generatedAt: new Date().toISOString(),
    queue,
    source: {
      file: sourceArtifact.file,
      mode: source.mode ?? null,
      generatedAt: source.generatedAt ?? null,
      verification: source.verification ?? null,
      review: source.review ?? null,
      applyReport: source.applyReport ?? null
    },
    totals: {
      findings: findings.length,
      errors: findings.filter((finding) => finding.severity === 'error').length,
      warnings: findings.filter((finding) => finding.severity === 'warning').length,
      allowed: findings.filter((finding) => finding.allowed).length,
      sourceBaselineKnown: findings.filter((finding) => finding.sourceBaselineKnown).length
    },
    drift: {
      findings
    },
    findings
  };
}

export async function writeRevisionCiBaselineArtifact(root, artifact, output, options = {}) {
  if (!output) throw new Error('queue-revision-ci-baseline-update requires --output.');
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision drift baseline output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision drift baseline output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  if (path.extname(outputFile).toLowerCase() !== '.json') {
    throw new Error('queue-revision-ci-baseline-update --output must end with .json.');
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  const info = {
    file: path.relative(root, outputFile),
    format: 'json'
  };
  await writeJson(outputFile, { ...artifact, output: info });
  return info;
}

function normalizeRevisionAuditDriftAllow(value) {
  return [...parseCsvSet(value)].sort();
}

function parseRevisionAuditDriftAllowFileEntries(data, file) {
  const rawEntries = Array.isArray(data)
    ? data
    : data?.allowed ?? data?.allow ?? data?.entries;
  if (!Array.isArray(rawEntries)) {
    throw new Error(`Revision audit drift allow file ${file} must be an array or an object with allowed[].`);
  }
  const now = Date.now();
  return rawEntries.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Revision audit drift allow entry ${index + 1} in ${file} must be an object.`);
    }
    const type = String(entry.type ?? '').trim();
    const reason = String(entry.reason ?? '').trim();
    const owner = String(entry.owner ?? '').trim();
    const expiresAt = String(entry.expiresAt ?? '').trim();
    if (!type) throw new Error(`Revision audit drift allow entry ${index + 1} in ${file} is missing type.`);
    if (!reason) throw new Error(`Revision audit drift allow entry ${index + 1} in ${file} is missing reason.`);
    if (!owner) throw new Error(`Revision audit drift allow entry ${index + 1} in ${file} is missing owner.`);
    if (!expiresAt) throw new Error(`Revision audit drift allow entry ${index + 1} in ${file} is missing expiresAt.`);
    const expiresAtMs = Date.parse(expiresAt);
    if (!Number.isFinite(expiresAtMs)) {
      throw new Error(`Revision audit drift allow entry ${index + 1} in ${file} has invalid expiresAt: ${expiresAt}`);
    }
    const expired = expiresAtMs <= now;
    return {
      type,
      source: 'file',
      file,
      reason,
      owner,
      expiresAt,
      active: !expired,
      expired
    };
  });
}

async function loadRevisionAuditDriftAllowPolicy(root, options = {}) {
  const entries = normalizeRevisionAuditDriftAllow(options.driftAllow).map((type) => ({
    type,
    source: 'cli',
    file: null,
    reason: null,
    owner: null,
    expiresAt: null,
    active: true,
    expired: false
  }));
  let file = null;
  if (options.driftAllowFile) {
    const artifact = await readWorkspaceJson(root, options.driftAllowFile, 'revision audit drift allow file');
    file = artifact.file;
    entries.push(...parseRevisionAuditDriftAllowFileEntries(artifact.data, artifact.file));
  }
  const activeTypes = [...new Set(entries.filter((entry) => entry.active).map((entry) => entry.type))].sort();
  return {
    file,
    activeTypes,
    entries
  };
}

export async function buildRevisionAuditChain(root, reviewPath, applyReportPath, options = {}) {
  const reviewArtifact = await readWorkspaceJson(root, reviewPath, 'revision review');
  const reportArtifact = await readWorkspaceJson(root, applyReportPath, 'revision apply report');
  const review = reviewArtifact.data;
  const report = reportArtifact.data;
  if (!review || typeof review !== 'object') throw new Error('Revision review must be a JSON object.');
  if (!report || typeof report !== 'object') throw new Error('Revision apply report must be a JSON object.');
  if (typeof review.queue !== 'string' || !review.queue.trim()) throw new Error('Revision review is missing queue.');
  if (typeof report.queue !== 'string' || !report.queue.trim()) throw new Error('Revision apply report is missing queue.');
  if (review.queue !== report.queue) {
    throw new Error(`Revision review queue ${review.queue} does not match apply report queue ${report.queue}.`);
  }
  if (!Array.isArray(review.plans)) throw new Error('Revision review is missing plans array.');
  if (!Array.isArray(report.applied)) throw new Error('Revision apply report is missing applied array.');
  if (!Array.isArray(report.skipped)) throw new Error('Revision apply report is missing skipped array.');

  const reviewByPlan = new Map(review.plans.map((plan) => [plan.file, plan]));
  const reportEntries = [
    ...report.applied.map((item) => ({ ...item, status: 'applied', skipReason: null })),
    ...report.skipped.map((item) => ({ ...item, status: 'skipped', skipReason: item.reason ?? null }))
  ];
  const reportPlanSet = new Set(reportEntries.map((item) => item.plan).filter(Boolean));
  const chain = [];

  for (const entry of reportEntries) {
    const reviewPlan = reviewByPlan.get(entry.plan) ?? null;
    const planArtifact = await readWorkspaceJsonMaybe(root, entry.plan, 'revision plan');
    const taskArtifact = entry.status === 'applied'
      ? await readWorkspaceJsonMaybe(root, entry.file, 'revision task')
      : { file: entry.file ?? null, readable: false, data: null, error: entry.skipReason ?? 'not applied' };
    const plan = summarizeAuditPlan(planArtifact, reviewPlan);
    const task = entry.status === 'applied' ? summarizeAuditTask(taskArtifact, entry.plan) : null;
    const currentTask = options.verifyCurrent && entry.status === 'applied'
      ? await findCurrentAuditTask(root, report.queue, entry.nextTaskId, entry.plan)
      : null;
    const consistency = {
      planInReview: Boolean(reviewPlan),
      planReadable: plan.readable,
      taskReadable: entry.status === 'applied' ? task.readable : null,
      taskPointsToPlan: entry.status === 'applied' ? task.pointsToPlan : null,
      sourceTaskMatches: entry.status === 'applied'
        ? (task.readable ? task.revisionOf === (entry.sourceTaskId ?? plan.sourceTaskId ?? null) : null)
        : null,
      queueMatches: plan.queue === report.queue,
      currentTaskFound: currentTask ? currentTask.found : null,
      currentTaskPointsToPlan: currentTask ? currentTask.pointsToPlan : null,
      currentSourceTaskMatches: currentTask?.found
        ? currentTask.revisionOf === (entry.sourceTaskId ?? plan.sourceTaskId ?? null)
        : null
    };
    chain.push({
      plan: entry.plan ?? null,
      status: entry.status,
      action: entry.action ?? null,
      skipReason: entry.skipReason,
      review: reviewPlan ? {
        recommendedAction: reviewPlan.recommendedAction ?? null,
        needsAction: reviewPlan.needsAction ?? null,
        actionReason: reviewPlan.actionReason ?? null,
        stale: reviewPlan.stale ?? null,
        applied: reviewPlan.applied ?? null
      } : null,
      planArtifact: plan,
      resultTask: task,
      reportEntry: {
        sourceTaskId: entry.sourceTaskId ?? null,
        nextTaskId: entry.nextTaskId ?? null,
        file: entry.file ?? null,
        reason: entry.skipReason
      },
      consistency
    });
    chain[chain.length - 1].currentTask = currentTask;
  }

  const totals = {
    reviewPlans: review.plans.length,
    reportEntries: reportEntries.length,
    applied: chain.filter((item) => item.status === 'applied').length,
    skipped: chain.filter((item) => item.status === 'skipped').length,
    linkedTasks: chain.filter((item) => item.resultTask?.readable).length,
    missingTasks: chain.filter((item) => item.status === 'applied' && !item.resultTask?.readable).length,
    taskPlanPathMismatches: chain.filter((item) => item.status === 'applied' && item.resultTask?.readable && !item.resultTask.pointsToPlan).length,
    plansNotInReview: chain.filter((item) => !item.consistency.planInReview).length,
    unreadablePlans: chain.filter((item) => !item.consistency.planReadable).length,
    unreportedReviewPlans: review.plans.filter((plan) => !reportPlanSet.has(plan.file)).length,
    currentTasksFound: options.verifyCurrent ? chain.filter((item) => item.currentTask?.found).length : null,
    currentTasksMissing: options.verifyCurrent ? chain.filter((item) => item.status === 'applied' && !item.currentTask?.found).length : null,
    currentTaskPlanPathMismatches: options.verifyCurrent ? chain.filter((item) => item.currentTask?.found && !item.currentTask.pointsToPlan).length : null,
    currentTaskLocations: options.verifyCurrent ? countCurrentLocations(chain) : null
  };
  const driftSeverity = normalizeRevisionAuditDriftSeverity(options.driftSeverity);
  const allowPolicy = await loadRevisionAuditDriftAllowPolicy(root, options);
  const allowedTypes = allowPolicy.activeTypes;

  const result = {
    mode: 'revision_audit_chain',
    generatedAt: new Date().toISOString(),
    queue: review.queue,
    verification: {
      currentState: Boolean(options.verifyCurrent),
      failOnDrift: Boolean(options.failOnDrift),
      driftSeverity,
      driftAllow: allowedTypes,
      driftAllowFile: allowPolicy.file
    },
    review: {
      file: reviewArtifact.file,
      generatedAt: review.generatedAt ?? null,
      plansDir: review.plansDir ?? null,
      totalPlanFiles: review.totalPlanFiles ?? null,
      shownPlans: review.shownPlans ?? review.plans.length,
      filters: review.filters ?? null
    },
    applyReport: {
      file: reportArtifact.file,
      generatedAt: report.generatedAt ?? null,
      review: report.review ?? null,
      actions: Array.isArray(report.actions) ? report.actions : [],
      reviewedPlans: report.reviewedPlans ?? null,
      appliedCount: report.appliedCount ?? report.applied.length,
      skippedCount: report.skippedCount ?? report.skipped.length
    },
    totals,
    chain,
    unreportedReviewPlans: review.plans
      .filter((plan) => !reportPlanSet.has(plan.file))
      .map((plan) => ({
        file: plan.file,
        recommendedAction: plan.recommendedAction ?? null,
        needsAction: plan.needsAction ?? null,
        actionReason: plan.actionReason ?? null
      }))
  };
  const driftFindings = buildRevisionAuditDriftFindings(result, {
    verifyCurrent: Boolean(options.verifyCurrent)
  });
  const activeAllowByType = new Map();
  for (const entry of allowPolicy.entries) {
    if (!entry.active || activeAllowByType.has(entry.type)) continue;
    activeAllowByType.set(entry.type, entry);
  }
  const findings = driftFindings.map((finding) => {
    const allow = activeAllowByType.get(finding.type) ?? null;
    return {
      ...finding,
      allowed: Boolean(allow),
      allow: allow ? {
        source: allow.source,
        file: allow.file,
        reason: allow.reason,
        owner: allow.owner,
        expiresAt: allow.expiresAt
      } : null
    };
  });
  const blockingFindings = findings.filter((finding) => !finding.allowed);
  result.drift = {
    failed: revisionAuditDriftFails(blockingFindings, driftSeverity),
    failSeverity: driftSeverity,
    allowedTypes,
    allowPolicy,
    allowedCount: findings.filter((finding) => finding.allowed).length,
    errorCount: findings.filter((finding) => finding.severity === 'error').length,
    warningCount: findings.filter((finding) => finding.severity === 'warning').length,
    blockingErrorCount: blockingFindings.filter((finding) => finding.severity === 'error').length,
    blockingWarningCount: blockingFindings.filter((finding) => finding.severity === 'warning').length,
    findings
  };
  return result;
}

function renderRevisionAuditChainMarkdown(chain) {
  const lines = [];
  lines.push(`# Revision Audit Chain: ${chain.queue}`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- Generated: ${chain.generatedAt}`);
  lines.push(`- Review: \`${chain.review.file}\``);
  lines.push(`- Apply report: \`${chain.applyReport.file}\``);
  lines.push(`- Review plans: ${chain.totals.reviewPlans}`);
  lines.push(`- Report entries: ${chain.totals.reportEntries}`);
  lines.push(`- Applied: ${chain.totals.applied}`);
  lines.push(`- Skipped: ${chain.totals.skipped}`);
  lines.push(`- Linked tasks: ${chain.totals.linkedTasks}`);
  lines.push(`- Missing tasks: ${chain.totals.missingTasks}`);
  lines.push(`- Task plan path mismatches: ${chain.totals.taskPlanPathMismatches}`);
  lines.push(`- Plans not in review: ${chain.totals.plansNotInReview}`);
  lines.push(`- Unreadable plans: ${chain.totals.unreadablePlans}`);
  lines.push(`- Unreported review plans: ${chain.totals.unreportedReviewPlans}`);
  lines.push(`- Verify current state: ${chain.verification.currentState ? 'yes' : 'no'}`);
  lines.push(`- Fail on drift: ${chain.verification.failOnDrift ? 'yes' : 'no'}`);
  lines.push(`- Drift fail severity: ${chain.drift.failSeverity}`);
  lines.push(`- Drift allow: ${chain.drift.allowedTypes.length ? chain.drift.allowedTypes.join(', ') : 'none'}`);
  lines.push(`- Drift allow file: ${chain.verification.driftAllowFile ? `\`${chain.verification.driftAllowFile}\`` : 'none'}`);
  lines.push(`- Drift allow entries: active ${chain.drift.allowPolicy.entries.filter((entry) => entry.active).length}, expired ${chain.drift.allowPolicy.entries.filter((entry) => entry.expired).length}`);
  lines.push(`- Drift status: ${chain.drift.failed ? 'fail' : 'ok'}`);
  lines.push(`- Drift findings: errors ${chain.drift.errorCount}, warnings ${chain.drift.warningCount}, allowed ${chain.drift.allowedCount}`);
  lines.push(`- Blocking drift findings: errors ${chain.drift.blockingErrorCount}, warnings ${chain.drift.blockingWarningCount}`);
  if (chain.verification.currentState) {
    lines.push(`- Current tasks found: ${chain.totals.currentTasksFound}`);
    lines.push(`- Current tasks missing: ${chain.totals.currentTasksMissing}`);
    lines.push(`- Current task plan path mismatches: ${chain.totals.currentTaskPlanPathMismatches}`);
    lines.push(`- Current task locations: ${Object.entries(chain.totals.currentTaskLocations ?? {}).map(([location, count]) => `${location}=${count}`).join(', ') || 'none'}`);
  }
  lines.push('');
  if (chain.drift.findings.length > 0) {
    lines.push('## Drift Findings');
    lines.push('');
    for (const finding of chain.drift.findings) {
      const allowed = finding.allowed ? ' (allowed)' : '';
      lines.push(`- ${finding.severity} \`${finding.type}\`${allowed} ${finding.plan ? `for \`${finding.plan}\`` : ''}: ${finding.detail}`);
      if (finding.allow) {
        lines.push(`  - Allow: ${finding.allow.reason ?? 'no reason'}; owner=${finding.allow.owner ?? 'n/a'}; expiresAt=${finding.allow.expiresAt ?? 'none'}; source=${finding.allow.source}`);
      }
    }
    lines.push('');
  }
  lines.push('## Chain');
  lines.push('');
  if (chain.chain.length === 0) {
    lines.push('No apply report entries found.');
    lines.push('');
  }
  for (const item of chain.chain) {
    lines.push(`### ${item.status}: ${item.plan ?? 'unknown'}`);
    lines.push('');
    lines.push(`- Action: ${item.action ?? 'n/a'}`);
    if (item.skipReason) lines.push(`- Skip reason: ${item.skipReason}`);
    lines.push(`- In review: ${item.consistency.planInReview ? 'yes' : 'no'}`);
    lines.push(`- Plan readable: ${item.consistency.planReadable ? 'yes' : 'no'}`);
    lines.push(`- Queue matches: ${item.consistency.queueMatches ? 'yes' : 'no'}`);
    if (item.review) {
      lines.push(`- Review action: ${item.review.recommendedAction ?? 'n/a'}`);
      lines.push(`- Review reason: ${item.review.actionReason ?? 'n/a'}`);
    }
    if (item.planArtifact.readable) {
      lines.push(`- Plan title: ${item.planArtifact.title ?? 'n/a'}`);
      lines.push(`- Source task: \`${item.planArtifact.sourceTaskId ?? 'unknown'}\``);
      lines.push(`- Revision request: ${item.planArtifact.revisionRequest ? `\`${item.planArtifact.revisionRequest}\`` : 'none'}`);
      lines.push(`- Guard: ${formatRevisionPlanList(item.planArtifact.guardReasons)}`);
    } else {
      lines.push(`- Plan error: ${item.planArtifact.error ?? 'unknown'}`);
    }
    if (item.status === 'applied') {
      lines.push(`- Result task: \`${item.reportEntry.nextTaskId ?? 'unknown'}\``);
      lines.push(`- Result task file: ${item.reportEntry.file ? `\`${item.reportEntry.file}\`` : 'none'}`);
      lines.push(`- Task readable: ${item.consistency.taskReadable ? 'yes' : 'no'}`);
      lines.push(`- Task points to plan: ${item.consistency.taskPointsToPlan ? 'yes' : 'no'}`);
      lines.push(`- Source task matches: ${item.consistency.sourceTaskMatches ? 'yes' : 'no'}`);
      if (chain.verification.currentState) {
        lines.push(`- Current task found: ${item.consistency.currentTaskFound ? 'yes' : 'no'}`);
        if (item.currentTask?.found) {
          lines.push(`- Current task location: \`${item.currentTask.location}\``);
          lines.push(`- Current task status: ${item.currentTask.status ?? 'n/a'}`);
          lines.push(`- Current task file: \`${item.currentTask.file}\``);
          lines.push(`- Current task points to plan: ${item.consistency.currentTaskPointsToPlan ? 'yes' : 'no'}`);
          lines.push(`- Current source task matches: ${item.consistency.currentSourceTaskMatches ? 'yes' : 'no'}`);
        } else {
          lines.push(`- Current task error: ${item.currentTask?.error ?? 'not checked'}`);
        }
      }
    }
    lines.push('');
  }
  if (chain.unreportedReviewPlans.length > 0) {
    lines.push('## Unreported Review Plans');
    lines.push('');
    for (const plan of chain.unreportedReviewPlans) {
      lines.push(`- \`${plan.file}\`: ${plan.recommendedAction ?? 'unknown'} (${plan.actionReason ?? 'no reason'})`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

export async function writeRevisionAuditChainOutput(root, chain, output, options = {}) {
  if (!output) return null;
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision audit chain output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision audit chain output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  const info = { file: path.relative(root, outputFile), format: null };
  const ext = path.extname(outputFile).toLowerCase();
  if (ext === '.json') {
    info.format = 'json';
    await writeJson(outputFile, { ...chain, output: info });
    return info;
  }
  if (ext === '.md') {
    info.format = 'markdown';
    await writeFile(outputFile, renderRevisionAuditChainMarkdown({ ...chain, output: info }));
    return info;
  }
  throw new Error('Revision audit chain --output must end with .json or .md.');
}

function buildRevisionAuditDriftReport(chain) {
  return {
    mode: 'revision_audit_drift_report',
    generatedAt: new Date().toISOString(),
    queue: chain.queue,
    verification: chain.verification,
    review: chain.review,
    applyReport: chain.applyReport,
    totals: {
      reportEntries: chain.totals.reportEntries,
      applied: chain.totals.applied,
      skipped: chain.totals.skipped,
      missingTasks: chain.totals.missingTasks,
      taskPlanPathMismatches: chain.totals.taskPlanPathMismatches,
      plansNotInReview: chain.totals.plansNotInReview,
      unreadablePlans: chain.totals.unreadablePlans,
      unreportedReviewPlans: chain.totals.unreportedReviewPlans,
      currentTasksFound: chain.totals.currentTasksFound,
      currentTasksMissing: chain.totals.currentTasksMissing,
      currentTaskPlanPathMismatches: chain.totals.currentTaskPlanPathMismatches,
      currentTaskLocations: chain.totals.currentTaskLocations
    },
    drift: chain.drift,
    findings: chain.drift.findings
  };
}

function renderRevisionAuditDriftReportMarkdown(report) {
  const lines = [];
  lines.push(`# Revision Drift Report: ${report.queue}`);
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(`- Generated: ${report.generatedAt}`);
  lines.push(`- Review: \`${report.review.file}\``);
  lines.push(`- Apply report: \`${report.applyReport.file}\``);
  lines.push(`- Verify current state: ${report.verification.currentState ? 'yes' : 'no'}`);
  lines.push(`- Fail on drift: ${report.verification.failOnDrift ? 'yes' : 'no'}`);
  lines.push(`- Drift fail severity: ${report.drift.failSeverity}`);
  lines.push(`- Drift allow: ${report.drift.allowedTypes.length ? report.drift.allowedTypes.join(', ') : 'none'}`);
  lines.push(`- Drift allow file: ${report.verification.driftAllowFile ? `\`${report.verification.driftAllowFile}\`` : 'none'}`);
  lines.push(`- Drift allow entries: active ${report.drift.allowPolicy.entries.filter((entry) => entry.active).length}, expired ${report.drift.allowPolicy.entries.filter((entry) => entry.expired).length}`);
  lines.push(`- Drift status: ${report.drift.failed ? 'fail' : 'ok'}`);
  lines.push(`- Errors: ${report.drift.errorCount}`);
  lines.push(`- Warnings: ${report.drift.warningCount}`);
  lines.push(`- Allowed findings: ${report.drift.allowedCount}`);
  lines.push(`- Blocking errors: ${report.drift.blockingErrorCount}`);
  lines.push(`- Blocking warnings: ${report.drift.blockingWarningCount}`);
  lines.push(`- Report entries: ${report.totals.reportEntries}`);
  lines.push(`- Plans not in review: ${report.totals.plansNotInReview}`);
  lines.push(`- Unreadable plans: ${report.totals.unreadablePlans}`);
  lines.push(`- Unreported review plans: ${report.totals.unreportedReviewPlans}`);
  if (report.verification.currentState) {
    lines.push(`- Current tasks missing: ${report.totals.currentTasksMissing}`);
    lines.push(`- Current task plan path mismatches: ${report.totals.currentTaskPlanPathMismatches}`);
    lines.push(`- Current task locations: ${Object.entries(report.totals.currentTaskLocations ?? {}).map(([location, count]) => `${location}=${count}`).join(', ') || 'none'}`);
  }
  lines.push('');
  lines.push('## Findings');
  lines.push('');
  if (report.findings.length === 0) {
    lines.push('No drift findings.');
  } else {
    for (const finding of report.findings) {
      const task = finding.nextTaskId ? ` nextTaskId=\`${finding.nextTaskId}\`` : '';
      const allowed = finding.allowed ? ' allowed=yes' : ' allowed=no';
      lines.push(`- ${finding.severity} \`${finding.type}\` ${finding.plan ? `plan=\`${finding.plan}\`` : 'plan=unknown'}${task}${allowed}`);
      lines.push(`  - Detail: ${finding.detail}`);
      if (finding.allow) {
        lines.push(`  - Allow: ${finding.allow.reason ?? 'no reason'}; owner=${finding.allow.owner ?? 'n/a'}; expiresAt=${finding.allow.expiresAt ?? 'none'}; source=${finding.allow.source}`);
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}

function renderRevisionAuditDriftReportGithubMarkdown(report) {
  const lines = [];
  const status = report.drift.failed ? 'FAIL' : 'OK';
  const blockingTotal = report.drift.blockingErrorCount + report.drift.blockingWarningCount;
  const totalFindings = report.drift.errorCount + report.drift.warningCount;
  lines.push(`# Revision Drift Summary: ${report.queue}`);
  lines.push('');
  lines.push(`**Status:** ${status}`);
  lines.push('');
  lines.push('| Metric | Value |');
  lines.push('| --- | ---: |');
  lines.push(`| Blocking findings | ${blockingTotal} |`);
  lines.push(`| Blocking errors | ${report.drift.blockingErrorCount} |`);
  lines.push(`| Blocking warnings | ${report.drift.blockingWarningCount} |`);
  if (report.drift.baseline) {
    lines.push(`| Baseline-known findings | ${report.drift.baselineKnownCount ?? 0} |`);
    lines.push(`| New findings | ${report.drift.newCount ?? 0} |`);
    lines.push(`| New blocking errors | ${report.drift.newBlockingErrorCount ?? 0} |`);
    lines.push(`| New blocking warnings | ${report.drift.newBlockingWarningCount ?? 0} |`);
  }
  lines.push(`| Total findings | ${totalFindings} |`);
  lines.push(`| Allowed findings | ${report.drift.allowedCount} |`);
  lines.push(`| Report entries | ${report.totals.reportEntries} |`);
  lines.push(`| Applied | ${report.totals.applied} |`);
  lines.push(`| Skipped | ${report.totals.skipped} |`);
  if (report.verification.currentState) {
    lines.push(`| Current tasks missing | ${report.totals.currentTasksMissing ?? 0} |`);
    lines.push(`| Current task plan mismatches | ${report.totals.currentTaskPlanPathMismatches ?? 0} |`);
  }
  lines.push('');
  lines.push('## Settings');
  lines.push('');
  lines.push(`- Generated: ${report.generatedAt}`);
  lines.push(`- Review: \`${report.review.file}\``);
  lines.push(`- Apply report: \`${report.applyReport.file}\``);
  lines.push(`- Verify current state: ${report.verification.currentState ? 'yes' : 'no'}`);
  lines.push(`- Fail on drift: ${report.verification.failOnDrift ? 'yes' : 'no'}`);
  lines.push(`- Fail severity: ${report.drift.failSeverity}`);
  lines.push(`- Allow types: ${report.drift.allowedTypes.length ? report.drift.allowedTypes.map((type) => `\`${type}\``).join(', ') : 'none'}`);
  if (report.verification.driftAllowFile) {
    lines.push(`- Allow file: \`${report.verification.driftAllowFile}\``);
  }
  if (report.drift.baseline) {
    lines.push(`- Baseline: \`${report.drift.baseline.file}\` (${report.drift.baseline.findingCount} findings)`);
  }
  lines.push('');
  lines.push('## Findings');
  lines.push('');
  if (report.findings.length === 0) {
    lines.push('No drift findings.');
  } else if (report.drift.baseline) {
    lines.push('| Severity | Allowed | Baseline | Type | Plan | Detail |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const finding of report.findings.slice(0, 20)) {
      lines.push(`| ${finding.severity} | ${finding.allowed ? 'yes' : 'no'} | ${finding.baselineKnown ? 'known' : 'new'} | \`${finding.type}\` | ${finding.plan ? `\`${finding.plan}\`` : 'unknown'} | ${markdownTableCell(finding.detail)} |`);
    }
  } else {
    lines.push('| Severity | Allowed | Type | Plan | Detail |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const finding of report.findings.slice(0, 20)) {
      lines.push(`| ${finding.severity} | ${finding.allowed ? 'yes' : 'no'} | \`${finding.type}\` | ${finding.plan ? `\`${finding.plan}\`` : 'unknown'} | ${markdownTableCell(finding.detail)} |`);
    }
    if (report.findings.length > 20) {
      lines.push('');
      lines.push(`Showing 20 of ${report.findings.length} findings. See the JSON audit artifact for the full list.`);
    }
    const allowedFindings = report.findings.filter((finding) => finding.allow);
    if (allowedFindings.length > 0) {
      lines.push('');
      lines.push('## Allow Details');
      lines.push('');
      for (const finding of allowedFindings.slice(0, 10)) {
        lines.push(`- \`${finding.type}\` for ${finding.plan ? `\`${finding.plan}\`` : 'unknown'}: ${finding.allow.reason ?? 'no reason'} (owner=${finding.allow.owner ?? 'n/a'}, expiresAt=${finding.allow.expiresAt ?? 'none'})`);
      }
    }
  }
  lines.push('');
  return lines.join('\n');
}

export async function writeRevisionAuditDriftReportOutput(root, chain, output, options = {}) {
  if (!output) return null;
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision audit drift report output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision audit drift report output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  const info = { file: path.relative(root, outputFile), format: null };
  const summaryFormat = normalizeRevisionAuditDriftSummaryFormat(options.summaryFormat);
  const report = buildRevisionAuditDriftReport(chain);
  const ext = path.extname(outputFile).toLowerCase();
  if (ext === '.json') {
    info.format = 'json';
    info.summaryFormat = summaryFormat;
    await writeJson(outputFile, { ...report, output: info, summaryFormat });
    return info;
  }
  if (ext === '.md') {
    info.format = summaryFormat === 'github' ? 'github-markdown' : 'markdown';
    info.summaryFormat = summaryFormat;
    const renderer = summaryFormat === 'github'
      ? renderRevisionAuditDriftReportGithubMarkdown
      : renderRevisionAuditDriftReportMarkdown;
    await writeFile(outputFile, renderer({ ...report, output: info, summaryFormat }));
    return info;
  }
  throw new Error('Revision audit chain --drift-report must end with .json or .md.');
}

async function appendRevisionAuditGithubStepSummary(root, chain, options = {}) {
  if (!options.enabled) return null;
  const target = String(process.env.GITHUB_STEP_SUMMARY ?? '').trim();
  if (!target) {
    throw new Error('queue-revision-audit-chain --drift-summary-append-github-step requires GITHUB_STEP_SUMMARY.');
  }
  const outputFile = path.resolve(target);
  await mkdir(path.dirname(outputFile), { recursive: true });
  const info = {
    file: displayPath(root, outputFile),
    format: 'github-markdown',
    summaryFormat: 'github',
    append: true
  };
  const report = buildRevisionAuditDriftReport(chain);
  const content = renderRevisionAuditDriftReportGithubMarkdown({
    ...report,
    output: info,
    summaryFormat: 'github'
  });
  await appendFile(outputFile, `${content}\n\n`);
  return info;
}

function emitRevisionAuditGithubAnnotations(chain, options = {}) {
  if (!options.enabled) return null;
  const findings = chain.drift.findings.filter((finding) => !finding.allowed && !finding.baselineKnown);
  const info = {
    format: 'github-annotations',
    stream: 'stderr',
    emitted: findings.length,
    errors: findings.filter((finding) => finding.severity === 'error').length,
    warnings: findings.filter((finding) => finding.severity === 'warning').length,
    skippedAllowed: chain.drift.findings.filter((finding) => finding.allowed).length,
    skippedBaselineKnown: chain.drift.findings.filter((finding) => !finding.allowed && finding.baselineKnown).length
  };
  for (const finding of findings) {
    const level = finding.severity === 'error' ? 'error' : 'warning';
    const props = [
      `title=${escapeGithubWorkflowCommandProperty(`loop drift: ${finding.type}`)}`
    ];
    if (finding.plan) props.push(`file=${escapeGithubWorkflowCommandProperty(finding.plan)}`);
    const message = `${finding.detail}${finding.nextTaskId ? ` (nextTaskId=${finding.nextTaskId})` : ''}`;
    console.error(`::${level} ${props.join(',')}::${escapeGithubWorkflowCommandData(message)}`);
  }
  return info;
}

function escapeGithubWorkflowCommandData(value) {
  return String(value ?? '')
    .replaceAll('%', '%25')
    .replaceAll('\r', '%0D')
    .replaceAll('\n', '%0A');
}

function escapeGithubWorkflowCommandProperty(value) {
  return escapeGithubWorkflowCommandData(value)
    .replaceAll(':', '%3A')
    .replaceAll(',', '%2C');
}

export function buildRevisionDriftAllowTemplate(options = {}) {
  const types = [...parseCsvSet(options.type)];
  if (types.length === 0) throw new Error('queue-revision-drift-allow-template requires --type.');
  const owner = String(options.owner ?? process.env.USER ?? process.env.USERNAME ?? 'unknown').trim() || 'unknown';
  const reason = String(options.reason ?? 'TODO: explain why this drift can be temporarily allowed.').trim();
  if (!reason) throw new Error('queue-revision-drift-allow-template reason cannot be empty.');
  const expiresAt = options.expiresAt
    ? String(options.expiresAt).trim()
    : new Date(Date.now() + parseDurationMs(options.ttl ?? '24h', 'ttl')).toISOString();
  const expiresAtMs = Date.parse(expiresAt);
  if (!Number.isFinite(expiresAtMs)) {
    throw new Error(`Invalid expires-at: ${expiresAt}`);
  }
  if (expiresAtMs <= Date.now()) {
    throw new Error(`expires-at must be in the future: ${expiresAt}`);
  }
  return {
    generatedAt: new Date().toISOString(),
    allowed: types.map((type) => ({
      type,
      reason,
      owner,
      expiresAt
    }))
  };
}

export async function writeRevisionDriftAllowTemplateOutput(root, template, output, options = {}) {
  if (!output) throw new Error('queue-revision-drift-allow-template requires --output.');
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision drift allow template output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision drift allow template output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  if (path.extname(outputFile).toLowerCase() !== '.json') {
    throw new Error('queue-revision-drift-allow-template --output must end with .json.');
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  await writeJson(outputFile, template);
  return { file: path.relative(root, outputFile), format: 'json' };
}

export async function queueRevisionAuditChainCommand(args) {
  if (!args.review) throw new Error('queue-revision-audit-chain requires --review.');
  if (!args.applyReport) throw new Error('queue-revision-audit-chain requires --apply-report.');
  if (args.driftSummaryFormat && !args.driftReport && !args.driftSummaryAppendGithubStep) {
    throw new Error('queue-revision-audit-chain --drift-summary-format requires --drift-report or --drift-summary-append-github-step.');
  }
  const result = await buildRevisionAuditChain(args.root, args.review, args.applyReport, {
    verifyCurrent: args.verifyCurrent || args.failOnDrift,
    failOnDrift: args.failOnDrift,
    driftSeverity: args.driftSeverity,
    driftAllow: args.driftAllow,
    driftAllowFile: args.driftAllowFile
  });
  const output = await writeRevisionAuditChainOutput(args.root, result, args.output, {
    force: args.force
  });
  const driftReport = await writeRevisionAuditDriftReportOutput(args.root, result, args.driftReport, {
    force: args.force,
    summaryFormat: args.driftSummaryFormat
  });
  const githubStepSummary = await appendRevisionAuditGithubStepSummary(args.root, result, {
    enabled: args.driftSummaryAppendGithubStep
  });
  const githubAnnotations = emitRevisionAuditGithubAnnotations(result, {
    enabled: args.driftGithubAnnotations
  });
  if (output) result.output = output;
  if (driftReport) result.driftReport = driftReport;
  if (githubStepSummary) result.githubStepSummary = githubStepSummary;
  if (githubAnnotations) result.githubAnnotations = githubAnnotations;
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.queue}: revision audit chain`);
    console.log(`  review: ${result.review.file}`);
    console.log(`  apply report: ${result.applyReport.file}`);
    if (output) console.log(`  output: ${output.file}`);
    if (driftReport) console.log(`  drift report: ${driftReport.file}`);
    if (githubStepSummary) console.log(`  github step summary: ${githubStepSummary.file}`);
    if (githubAnnotations) console.log(`  github annotations: ${githubAnnotations.emitted} emitted (${githubAnnotations.errors} errors, ${githubAnnotations.warnings} warnings, skipped allowed ${githubAnnotations.skippedAllowed})`);
    if (result.verification.driftAllowFile) console.log(`  drift allow file: ${result.verification.driftAllowFile}`);
    console.log(`  entries: ${result.totals.reportEntries}, applied ${result.totals.applied}, skipped ${result.totals.skipped}`);
    console.log(`  linked tasks: ${result.totals.linkedTasks}, missing tasks ${result.totals.missingTasks}, task-plan mismatches ${result.totals.taskPlanPathMismatches}`);
    console.log(`  plans not in review: ${result.totals.plansNotInReview}, unreadable plans ${result.totals.unreadablePlans}, unreported review plans ${result.totals.unreportedReviewPlans}`);
    console.log(`  drift: ${result.drift.failed ? 'fail' : 'ok'} (${result.drift.errorCount} errors, ${result.drift.warningCount} warnings, allowed ${result.drift.allowedCount}, blocking errors ${result.drift.blockingErrorCount}, blocking warnings ${result.drift.blockingWarningCount}, fail severity ${result.drift.failSeverity})`);
    if (result.drift.allowedTypes.length > 0) console.log(`  drift allow: ${result.drift.allowedTypes.join(', ')}`);
    if (result.verification.currentState) {
      const locations = Object.entries(result.totals.currentTaskLocations ?? {}).map(([location, count]) => `${location}=${count}`).join(', ') || 'none';
      console.log(`  current: found ${result.totals.currentTasksFound}, missing ${result.totals.currentTasksMissing}, task-plan mismatches ${result.totals.currentTaskPlanPathMismatches}, locations ${locations}`);
    }
    for (const finding of result.drift.findings) {
      console.log(`  drift ${finding.severity}${finding.allowed ? ' allowed' : ''} ${finding.type}: ${finding.plan ?? 'unknown'} - ${finding.detail}`);
    }
    for (const item of result.chain) {
      const task = item.status === 'applied' ? ` -> ${item.reportEntry.nextTaskId ?? 'unknown'}` : '';
      const issue = item.consistency.taskPointsToPlan === false ? ' task-plan-mismatch' : '';
      const current = item.currentTask ? ` current=${item.currentTask.found ? item.currentTask.location : 'missing'}` : '';
      console.log(`  - ${item.status} ${item.plan ?? 'unknown'}${task}${issue}${current}`);
    }
  }
  return args.failOnDrift && result.drift.failed ? 2 : 0;
}

export async function queueRevisionCiCheckCommand(args) {
  if (!args.review) throw new Error('queue-revision-ci-check requires --review.');
  if (!args.applyReport) throw new Error('queue-revision-ci-check requires --apply-report.');
  const driftSeverity = args.driftSeverity ?? 'warning';
  const appendGithubStep = !args.noGithubStepSummary && Boolean(String(process.env.GITHUB_STEP_SUMMARY ?? '').trim());
  const emitGithubAnnotations = !args.noGithubAnnotations;
  const result = await buildRevisionAuditChain(args.root, args.review, args.applyReport, {
    verifyCurrent: true,
    failOnDrift: true,
    driftSeverity,
    driftAllow: args.driftAllow,
    driftAllowFile: args.driftAllowFile
  });
  const baseline = await applyRevisionAuditDriftBaseline(args.root, result, args.baseline);
  result.ciCheck = {
    command: 'queue-revision-ci-check',
    failOnDrift: true,
    driftSeverity: result.drift.failSeverity,
    verifyCurrent: true,
    baseline,
    githubStepSummary: appendGithubStep ? 'appended' : 'skipped',
    githubStepSummaryReason: appendGithubStep
      ? null
      : (args.noGithubStepSummary ? 'disabled' : 'GITHUB_STEP_SUMMARY not set'),
    githubAnnotations: emitGithubAnnotations ? 'enabled' : 'disabled'
  };
  const output = await writeRevisionAuditChainOutput(args.root, result, args.output, {
    force: args.force
  });
  const driftReport = await writeRevisionAuditDriftReportOutput(args.root, result, args.driftReport, {
    force: args.force,
    summaryFormat: args.driftSummaryFormat ?? 'github'
  });
  const githubStepSummary = await appendRevisionAuditGithubStepSummary(args.root, result, {
    enabled: appendGithubStep
  });
  const githubAnnotations = emitRevisionAuditGithubAnnotations(result, {
    enabled: emitGithubAnnotations
  });
  if (output) result.output = output;
  if (driftReport) result.driftReport = driftReport;
  if (githubStepSummary) result.githubStepSummary = githubStepSummary;
  if (githubAnnotations) result.githubAnnotations = githubAnnotations;
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.queue}: revision CI check`);
    console.log(`  review: ${result.review.file}`);
    console.log(`  apply report: ${result.applyReport.file}`);
    if (output) console.log(`  output: ${output.file}`);
    if (driftReport) console.log(`  drift report: ${driftReport.file}`);
    if (githubStepSummary) {
      console.log(`  github step summary: ${githubStepSummary.file}`);
    } else {
      console.log(`  github step summary: skipped (${result.ciCheck.githubStepSummaryReason})`);
    }
    if (githubAnnotations) console.log(`  github annotations: ${githubAnnotations.emitted} emitted (${githubAnnotations.errors} errors, ${githubAnnotations.warnings} warnings, skipped allowed ${githubAnnotations.skippedAllowed}, skipped baseline ${githubAnnotations.skippedBaselineKnown})`);
    console.log(`  drift: ${result.drift.failed ? 'fail' : 'ok'} (${result.drift.errorCount} errors, ${result.drift.warningCount} warnings, allowed ${result.drift.allowedCount}, blocking errors ${result.drift.blockingErrorCount}, blocking warnings ${result.drift.blockingWarningCount}, fail severity ${result.drift.failSeverity})`);
    if (result.drift.baseline) {
      console.log(`  baseline: ${result.drift.baseline.file} (known ${result.drift.baselineKnownCount}, new ${result.drift.newCount}, new blocking errors ${result.drift.newBlockingErrorCount}, new blocking warnings ${result.drift.newBlockingWarningCount})`);
    }
    if (result.drift.allowedTypes.length > 0) console.log(`  drift allow: ${result.drift.allowedTypes.join(', ')}`);
    for (const finding of result.drift.findings) {
      console.log(`  drift ${finding.severity}${finding.allowed ? ' allowed' : ''} ${finding.type}: ${finding.plan ?? 'unknown'} - ${finding.detail}`);
    }
  }
  return result.drift.failed ? 2 : 0;
}

export async function queueRevisionCiBaselineUpdateCommand(args) {
  if (!args.from) throw new Error('queue-revision-ci-baseline-update requires --from.');
  if (!args.output) throw new Error('queue-revision-ci-baseline-update requires --output.');
  const source = await readWorkspaceJson(args.root, args.from, 'revision drift baseline source');
  const baseline = buildRevisionCiBaselineArtifact(source);
  const output = await writeRevisionCiBaselineArtifact(args.root, baseline, args.output, {
    force: args.force
  });
  baseline.output = output;
  if (args.json) {
    console.log(JSON.stringify(baseline, null, 2));
  } else {
    console.log(`${baseline.queue}: revision CI baseline updated`);
    console.log(`  source: ${baseline.source.file}`);
    console.log(`  output: ${output.file}`);
    console.log(`  findings: ${baseline.totals.findings} (${baseline.totals.errors} errors, ${baseline.totals.warnings} warnings, allowed ${baseline.totals.allowed})`);
    if (baseline.totals.sourceBaselineKnown > 0) console.log(`  source baseline-known: ${baseline.totals.sourceBaselineKnown}`);
  }
  return 0;
}

export async function queueRevisionDriftAllowTemplateCommand(args) {
  if (args.expiresAt && args.ttl) throw new Error('Use either --expires-at or --ttl, not both.');
  const template = buildRevisionDriftAllowTemplate(args);
  const output = await writeRevisionDriftAllowTemplateOutput(args.root, template, args.output, {
    force: args.force
  });
  if (args.json) {
    console.log(JSON.stringify({ ...template, output }, null, 2));
  } else {
    console.log(`revision drift allow template: ${output.file}`);
    console.log(`  types: ${template.allowed.map((entry) => entry.type).join(', ')}`);
    console.log(`  owner: ${template.allowed[0]?.owner ?? 'unknown'}`);
    console.log(`  expires at: ${template.allowed[0]?.expiresAt ?? 'unknown'}`);
    console.log(`  reason: ${template.allowed[0]?.reason ?? 'n/a'}`);
  }
  return 0;
}
