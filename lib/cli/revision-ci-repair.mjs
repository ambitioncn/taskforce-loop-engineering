// Doctor and repair plans for revision checks.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { loadQueueConfig, mergeQueueOptions, safeRelativePath, writeJson } from '../core.mjs';
import { commandLine, fileExists, readWorkspaceJson, shellSingleQuote } from './output.mjs';
import { parseCsvSet } from './args.mjs';
import { buildRevisionDriftAllowTemplate, writeRevisionDriftAllowTemplateOutput } from './revision-audit.mjs';
import {
  buildRevisionCiReadmeSection, buildRevisionCiWorkflowTemplate, inferGithubRepoFromGitConfig,
  REVISION_CI_README_END, REVISION_CI_README_START, runRevisionCiBootstrap, updateRevisionCiReadmeContent,
  writeRevisionCiWorkflowTemplateOutput
} from './revision-ci-setup.mjs';

function workflowFileFromArg(workflow) {
  const value = String(workflow ?? 'loop-revision-ci.yml').trim();
  if (!value) throw new Error('queue-revision-ci-doctor requires a non-empty workflow value.');
  return value.includes('/') || value.includes('\\')
    ? safeRelativePath(value, 'revision CI workflow file')
    : path.join('.github', 'workflows', value);
}

// Workflows generated before the published-package form invoked
// `node packages/loop-engineering/bin/loop-engineering.mjs`, a path that only
// exists inside this repository. Each revision CI command must be run by the
// npx form or by an installed `loop-engineering` (or `agent-loop`) bin.
function unrunnableRevisionCiInvocations(content) {
  const runnable = /(?:^|[\s;&|(])(?:npx\s+(?:(?:--yes|-y)\s+)?(?:(?:-p|--package)(?:\s+|=)\S+\s+)?)?(?:loop-engineering|agent-loop)\s+queue-revision-ci-(?:bootstrap|check)\b/;
  return String(content).split(/\r?\n/)
    .filter((line) => /queue-revision-ci-(?:bootstrap|check)\b/.test(line) && !line.trim().startsWith('#'))
    .filter((line) => !/\bname:/.test(line) && !runnable.test(line))
    .map((line) => line.trim());
}

function pushDoctorCheck(checks, id, level, ok, detail) {
  checks.push({ id, level, ok: Boolean(ok), detail });
}

export async function runRevisionCiDoctor(root, options = {}) {
  const queue = String(options.queue ?? '').trim();
  if (!queue) throw new Error('queue-revision-ci-doctor requires --queue or --config.');
  const workflow = workflowFileFromArg(options.workflow);
  const readme = safeRelativePath(options.readme ?? 'README.md', 'revision CI doctor README');
  const baseline = options.baseline
    ? safeRelativePath(options.baseline, 'revision CI doctor baseline')
    : path.join('runtime', 'loops', queue, 'ci-baseline', 'previous-audit.json');
  const artifactDir = options.outputDir && options.outputDir !== true
    ? safeRelativePath(options.outputDir, 'revision CI doctor artifact dir')
    : '.loop-engineering/revision-ci/${{ github.run_id }}';
  const driftAllowFile = options.driftAllowFile
    ? safeRelativePath(options.driftAllowFile, 'revision CI doctor drift allow file')
    : path.join('runtime', 'loops', queue, 'ci-baseline', 'drift-allow.json');
  const checks = [];

  const workflowPath = path.join(root, workflow);
  let workflowContent = '';
  if (await fileExists(workflowPath)) {
    workflowContent = await readFile(workflowPath, 'utf8');
    pushDoctorCheck(checks, 'workflow-exists', 'fail', true, workflow);
    pushDoctorCheck(checks, 'workflow-has-bootstrap', 'fail', workflowContent.includes('queue-revision-ci-bootstrap'), 'contains queue-revision-ci-bootstrap');
    pushDoctorCheck(checks, 'workflow-has-ci-check', 'fail', workflowContent.includes('queue-revision-ci-check'), 'contains queue-revision-ci-check');
    const unrunnable = unrunnableRevisionCiInvocations(workflowContent);
    pushDoctorCheck(checks, 'workflow-runnable-cli', 'fail', unrunnable.length === 0, unrunnable.length === 0
      ? 'invokes loop-engineering through npx or the installed loop-engineering command'
      : `invokes the CLI through a path that does not exist in a consumer checkout (${unrunnable[0]}); regenerate the workflow with queue-revision-ci-workflow-template --queue ${queue} --output ${workflow} --force`);
    pushDoctorCheck(checks, 'workflow-queue-match', 'fail', workflowContent.includes(queue), `contains queue ${queue}`);
    pushDoctorCheck(checks, 'workflow-baseline-path-match', 'fail', workflowContent.includes(baseline), `contains baseline ${baseline}`);
    pushDoctorCheck(checks, 'workflow-artifact-dir-match', 'warn', workflowContent.includes(artifactDir), `contains artifact dir ${artifactDir}`);
  } else {
    pushDoctorCheck(checks, 'workflow-exists', 'fail', false, workflow);
  }

  const readmePath = path.join(root, readme);
  let readmeContent = '';
  if (await fileExists(readmePath)) {
    readmeContent = await readFile(readmePath, 'utf8');
    const start = readmeContent.indexOf(REVISION_CI_README_START);
    const end = readmeContent.indexOf(REVISION_CI_README_END);
    pushDoctorCheck(checks, 'readme-exists', 'fail', true, readme);
    pushDoctorCheck(checks, 'readme-marker-pair', 'fail', start !== -1 && end !== -1 && end > start, 'contains loop revision CI marker pair');
    pushDoctorCheck(checks, 'readme-queue-match', 'warn', readmeContent.includes(queue), `contains queue ${queue}`);
    pushDoctorCheck(checks, 'readme-workflow-link', 'warn', readmeContent.includes(path.basename(workflow)), `contains workflow ${path.basename(workflow)}`);
  } else {
    pushDoctorCheck(checks, 'readme-exists', 'fail', false, readme);
  }

  const baselinePath = path.join(root, baseline);
  if (await fileExists(baselinePath)) {
    try {
      const data = JSON.parse(await readFile(baselinePath, 'utf8'));
      pushDoctorCheck(checks, 'baseline-exists', 'fail', true, baseline);
      pushDoctorCheck(checks, 'baseline-mode', 'fail', data.mode === 'revision_drift_baseline', `mode=${data.mode ?? 'missing'}`);
      pushDoctorCheck(checks, 'baseline-queue-match', 'fail', data.queue === queue, `queue=${data.queue ?? 'missing'}`);
    } catch (err) {
      pushDoctorCheck(checks, 'baseline-readable-json', 'fail', false, err instanceof Error ? err.message : String(err));
    }
  } else {
    pushDoctorCheck(checks, 'baseline-exists', 'fail', false, baseline);
  }

  const driftAllowPath = path.join(root, driftAllowFile);
  if (await fileExists(driftAllowPath)) {
    try {
      const data = JSON.parse(await readFile(driftAllowPath, 'utf8'));
      const entries = Array.isArray(data.allowed) ? data.allowed : [];
      pushDoctorCheck(checks, 'drift-allow-file-exists', 'warn', true, driftAllowFile);
      pushDoctorCheck(checks, 'drift-allow-file-shape', 'fail', Array.isArray(data.allowed), 'allowed[] is present');
      pushDoctorCheck(checks, 'drift-allow-file-auditable', 'warn', entries.every((entry) => entry.type && entry.reason && entry.owner && entry.expiresAt), `${entries.length} entries`);
    } catch (err) {
      pushDoctorCheck(checks, 'drift-allow-file-readable-json', 'fail', false, err instanceof Error ? err.message : String(err));
    }
  } else {
    pushDoctorCheck(checks, 'drift-allow-file-exists', 'warn', false, `${driftAllowFile} (optional)`);
  }

  const failCount = checks.filter((item) => item.level === 'fail' && !item.ok).length;
  const warnCount = checks.filter((item) => item.level === 'warn' && !item.ok).length;
  return {
    mode: 'revision_ci_doctor',
    generatedAt: new Date().toISOString(),
    ok: failCount === 0,
    failCount,
    warnCount,
    queue,
    paths: {
      workflow,
      readme,
      baseline,
      artifactDir,
      driftAllowFile
    },
    checks
  };
}

function renderRevisionCiDoctorMarkdown(report) {
  const lines = [];
  lines.push(`# Loop Revision CI Doctor: ${report.queue}`);
  lines.push('');
  lines.push(`Status: ${report.ok ? 'ok' : 'failed'}`);
  lines.push(`Generated at: ${report.generatedAt}`);
  lines.push(`Failures: ${report.failCount}`);
  lines.push(`Warnings: ${report.warnCount}`);
  lines.push('');
  lines.push('| Path | Value |');
  lines.push('| --- | --- |');
  for (const [key, value] of Object.entries(report.paths)) {
    lines.push(`| ${key} | \`${value}\` |`);
  }
  lines.push('');
  lines.push('| Check | Level | Status | Detail |');
  lines.push('| --- | --- | --- | --- |');
  for (const check of report.checks) {
    lines.push(`| \`${check.id}\` | ${check.level} | ${check.ok ? 'ok' : 'failed'} | ${String(check.detail ?? '').replaceAll('|', '\\|')} |`);
  }
  lines.push('');
  return lines.join('\n');
}

async function writeRevisionCiDoctorReport(root, report, output, options = {}) {
  if (!output) return null;
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision CI doctor output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision CI doctor output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  const ext = path.extname(outputFile).toLowerCase();
  if (ext !== '.md' && ext !== '.json') {
    throw new Error('queue-revision-ci-doctor --output must end with .md or .json.');
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  if (ext === '.json') {
    await writeJson(outputFile, report);
    return { file: path.relative(root, outputFile), format: 'json' };
  }
  await writeFile(outputFile, renderRevisionCiDoctorMarkdown(report));
  return { file: path.relative(root, outputFile), format: 'markdown' };
}

export async function queueRevisionCiDoctorCommand(args) {
  const config = args.config ? await loadQueueConfig(args.root, args.config) : {};
  const options = mergeQueueOptions(config, args);
  const report = await runRevisionCiDoctor(args.root, {
    queue: options.queue,
    workflow: args.workflow,
    readme: args.readme,
    baseline: args.baseline ?? args.baselineOutput,
    outputDir: args.outputDir,
    driftAllowFile: args.driftAllowFile
  });
  const output = await writeRevisionCiDoctorReport(args.root, report, args.output, {
    force: args.force
  });
  if (output) report.output = output;
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`${report.queue}: revision CI doctor ${report.ok ? 'ok' : 'failed'}`);
    if (output) console.log(`  output: ${output.file}`);
    console.log(`  failures: ${report.failCount}`);
    console.log(`  warnings: ${report.warnCount}`);
    for (const item of report.checks) {
      console.log(`  ${item.ok ? 'ok' : item.level} ${item.id}: ${item.detail}`);
    }
  }
  return report.ok ? 0 : 2;
}

function hasFailedDoctorCheck(report, predicate) {
  return (report.checks ?? []).some((check) => !check.ok && predicate(check));
}

function addRepairAction(actions, action) {
  if (actions.some((item) => item.id === action.id)) return;
  actions.push(action);
}

function buildRevisionCiRepairPlan(doctor, options = {}) {
  const queue = String(doctor.queue ?? options.queue ?? '').trim();
  if (!queue) throw new Error('queue-revision-ci-repair-plan requires --queue or a doctor report with queue.');
  const paths = {
    workflow: doctor.paths?.workflow ?? workflowFileFromArg(options.workflow),
    readme: doctor.paths?.readme ?? safeRelativePath(options.readme ?? 'README.md', 'revision CI repair README'),
    baseline: doctor.paths?.baseline ?? (options.baseline
      ? safeRelativePath(options.baseline, 'revision CI repair baseline')
      : path.join('runtime', 'loops', queue, 'ci-baseline', 'previous-audit.json')),
    artifactDir: doctor.paths?.artifactDir ?? (options.outputDir && options.outputDir !== true
      ? safeRelativePath(options.outputDir, 'revision CI repair artifact dir')
      : '.loop-engineering/revision-ci/${{ github.run_id }}'),
    driftAllowFile: doctor.paths?.driftAllowFile ?? (options.driftAllowFile
      ? safeRelativePath(options.driftAllowFile, 'revision CI repair drift allow file')
      : path.join('runtime', 'loops', queue, 'ci-baseline', 'drift-allow.json'))
  };
  const workflowName = path.basename(paths.workflow);
  const repoFlag = options.repo ? `--repo ${shellSingleQuote(options.repo)}` : '';
  const actions = [];

  if (hasFailedDoctorCheck(doctor, (check) => check.id.startsWith('workflow-'))) {
    addRepairAction(actions, {
      id: 'regenerate_workflow',
      reason: 'Workflow is missing, does not invoke a runnable loop-engineering command, or does not reference the expected revision CI queue, baseline, artifact dir, bootstrap, or check command.',
      command: commandLine([
        'loop-engineering queue-revision-ci-workflow-template',
        '--queue', shellSingleQuote(queue),
        '--output', shellSingleQuote(paths.workflow),
        '--output-dir', shellSingleQuote(paths.artifactDir),
        '--baseline-output', shellSingleQuote(paths.baseline),
        '--force'
      ])
    });
  }

  if (hasFailedDoctorCheck(doctor, (check) => check.id.startsWith('readme-'))) {
    addRepairAction(actions, {
      id: 'refresh_readme_marker',
      reason: 'README is missing or does not contain the stable loop revision CI marker block.',
      command: commandLine([
        'loop-engineering queue-revision-ci-readme-update',
        '--queue', shellSingleQuote(queue),
        '--readme', shellSingleQuote(paths.readme),
        repoFlag,
        '--workflow', shellSingleQuote(workflowName)
      ])
    });
  }

  if (hasFailedDoctorCheck(doctor, (check) => check.id.startsWith('baseline-'))) {
    addRepairAction(actions, {
      id: 'rebuild_baseline',
      reason: 'Baseline is missing, unreadable, or not queue-matched.',
      command: commandLine([
        'loop-engineering queue-revision-ci-bootstrap',
        '--queue', shellSingleQuote(queue),
        '--output-dir', shellSingleQuote(path.join('runtime', 'loops', queue, 'ci-bootstrap', 'repair')),
        '--baseline-output', shellSingleQuote(paths.baseline),
        '--force'
      ])
    });
  }

  if (hasFailedDoctorCheck(doctor, (check) => check.id.startsWith('drift-allow-file'))) {
    addRepairAction(actions, {
      id: 'refresh_drift_allow_file',
      reason: 'Drift allow-file is missing, unreadable, or missing auditable fields.',
      command: commandLine([
        'loop-engineering queue-revision-drift-allow-template',
        '--type unreported_actionable_review_plan',
        '--owner platform-ci',
        '--reason', shellSingleQuote('Pending owner review before the next batch apply.'),
        '--ttl 24h',
        '--output', shellSingleQuote(paths.driftAllowFile),
        '--force'
      ])
    });
  }

  addRepairAction(actions, {
    id: 'rerun_doctor',
    reason: 'Re-run doctor after applying selected repair commands.',
    command: commandLine([
      'loop-engineering queue-revision-ci-doctor',
      '--queue', shellSingleQuote(queue),
      '--workflow', shellSingleQuote(paths.workflow),
      '--readme', shellSingleQuote(paths.readme),
      '--baseline', shellSingleQuote(paths.baseline),
      '--output-dir', shellSingleQuote(paths.artifactDir),
      '--drift-allow-file', shellSingleQuote(paths.driftAllowFile)
    ])
  });

  const actionable = actions.filter((item) => item.id !== 'rerun_doctor');
  return {
    mode: 'revision_ci_repair_plan',
    generatedAt: new Date().toISOString(),
    queue,
    doctor: {
      ok: Boolean(doctor.ok),
      failCount: doctor.failCount ?? 0,
      warnCount: doctor.warnCount ?? 0,
      source: options.source ?? null
    },
    paths,
    actions,
    actionCount: actionable.length,
    status: actionable.length === 0 ? 'no_repairs_needed' : 'repairs_available'
  };
}

function renderRevisionCiRepairPlanMarkdown(plan) {
  const lines = [];
  lines.push(`# Loop Revision CI Repair Plan: ${plan.queue}`);
  lines.push('');
  lines.push(`Status: ${plan.status}`);
  lines.push(`Generated at: ${plan.generatedAt}`);
  lines.push(`Doctor failures: ${plan.doctor.failCount}`);
  lines.push(`Doctor warnings: ${plan.doctor.warnCount}`);
  if (plan.doctor.source) lines.push(`Doctor source: \`${plan.doctor.source}\``);
  lines.push('');
  lines.push('| Path | Value |');
  lines.push('| --- | --- |');
  for (const [key, value] of Object.entries(plan.paths)) {
    lines.push(`| ${key} | \`${value}\` |`);
  }
  lines.push('');
  lines.push('## Actions');
  lines.push('');
  if (plan.actionCount === 0) {
    lines.push('No repair commands are needed.');
  } else {
    for (const action of plan.actions) {
      lines.push(`### ${action.id}`);
      lines.push('');
      lines.push(action.reason);
      lines.push('');
      lines.push('```bash');
      lines.push(action.command);
      lines.push('```');
      lines.push('');
    }
  }
  return lines.join('\n');
}

async function writeRevisionCiRepairPlanOutput(root, plan, output, options = {}) {
  if (!output) throw new Error('queue-revision-ci-repair-plan requires --output.');
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision CI repair plan output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision CI repair plan output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  const ext = path.extname(outputFile).toLowerCase();
  if (ext !== '.md' && ext !== '.json') {
    throw new Error('queue-revision-ci-repair-plan --output must end with .md or .json.');
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  if (ext === '.json') {
    await writeJson(outputFile, plan);
    return { file: path.relative(root, outputFile), format: 'json' };
  }
  await writeFile(outputFile, renderRevisionCiRepairPlanMarkdown(plan));
  return { file: path.relative(root, outputFile), format: 'markdown' };
}

export async function queueRevisionCiRepairPlanCommand(args) {
  const config = args.config ? await loadQueueConfig(args.root, args.config) : {};
  const options = mergeQueueOptions(config, args);
  const source = args.from ? await readWorkspaceJson(args.root, args.from, 'revision CI doctor source') : null;
  const doctor = source?.data ?? await runRevisionCiDoctor(args.root, {
    queue: options.queue,
    workflow: args.workflow,
    readme: args.readme,
    baseline: args.baseline ?? args.baselineOutput,
    outputDir: args.outputDir,
    driftAllowFile: args.driftAllowFile
  });
  if (doctor.mode !== 'revision_ci_doctor') {
    throw new Error('queue-revision-ci-repair-plan --from must point to a queue-revision-ci-doctor JSON report.');
  }
  const plan = buildRevisionCiRepairPlan(doctor, {
    queue: options.queue,
    workflow: args.workflow,
    readme: args.readme,
    baseline: args.baseline ?? args.baselineOutput,
    outputDir: args.outputDir,
    driftAllowFile: args.driftAllowFile,
    repo: args.repo,
    source: source?.file ?? null
  });
  const output = await writeRevisionCiRepairPlanOutput(args.root, plan, args.output, {
    force: args.force
  });
  plan.output = output;
  if (args.json) {
    console.log(JSON.stringify(plan, null, 2));
  } else {
    console.log(`${plan.queue}: revision CI repair plan ${plan.status}`);
    console.log(`  output: ${output.file}`);
    console.log(`  actions: ${plan.actionCount}`);
    for (const action of plan.actions) console.log(`  - ${action.id}: ${action.command}`);
  }
  return 0;
}

function actionableRevisionCiRepairActions(plan) {
  return (plan.actions ?? []).filter((action) => action.id !== 'rerun_doctor');
}

function selectedRevisionCiRepairActionIds(plan, value) {
  const available = new Set(actionableRevisionCiRepairActions(plan).map((action) => action.id));
  const selected = parseCsvSet(value, [...available]);
  const unknown = [...selected].filter((id) => !available.has(id));
  if (unknown.length > 0) {
    throw new Error(`Unknown repair action(s): ${unknown.join(', ')}. Available: ${[...available].join(', ') || 'none'}.`);
  }
  return selected;
}

async function applyRevisionCiRepairAction(root, plan, actionId, options = {}) {
  const queue = plan.queue;
  const paths = plan.paths ?? {};
  if (actionId === 'regenerate_workflow') {
    const template = buildRevisionCiWorkflowTemplate({
      queue,
      outputDir: paths.artifactDir,
      baselineOutput: paths.baseline
    });
    const output = await writeRevisionCiWorkflowTemplateOutput(root, template, paths.workflow, {
      force: true
    });
    return { output };
  }

  if (actionId === 'refresh_readme_marker') {
    const readmeRel = safeRelativePath(paths.readme ?? 'README.md', 'revision CI repair README');
    const readmeFile = path.resolve(root, readmeRel);
    if (path.extname(readmeFile).toLowerCase() !== '.md') {
      throw new Error('repair README path must end with .md.');
    }
    if (!(await fileExists(readmeFile))) {
      throw new Error(`README file does not exist: ${path.relative(root, readmeFile)}`);
    }
    const inferredRepo = options.repo ? null : await inferGithubRepoFromGitConfig(root);
    const section = buildRevisionCiReadmeSection({
      repo: options.repo ?? inferredRepo,
      workflow: path.basename(paths.workflow ?? 'loop-revision-ci.yml'),
      branch: options.branch,
      label: options.label,
      queue
    });
    const existing = await readFile(readmeFile, 'utf8');
    const updated = updateRevisionCiReadmeContent(existing, section);
    if (updated.content === existing) updated.action = 'unchanged';
    else await writeFile(readmeFile, updated.content);
    return {
      readme: {
        file: path.relative(root, readmeFile),
        action: updated.action
      },
      repo: section.repo,
      repoInferred: !options.repo && Boolean(inferredRepo)
    };
  }

  if (actionId === 'rebuild_baseline') {
    const bootstrap = await runRevisionCiBootstrap(root, {
      queue,
      outputDir: path.join('runtime', 'loops', queue, 'ci-bootstrap', 'repair'),
      baselineOutput: paths.baseline,
      force: true
    });
    return {
      bootstrap: {
        outputDir: bootstrap.outputDir,
        artifacts: bootstrap.artifacts,
        summary: bootstrap.summary
      }
    };
  }

  if (actionId === 'refresh_drift_allow_file') {
    const template = buildRevisionDriftAllowTemplate({
      type: 'unreported_actionable_review_plan',
      owner: 'platform-ci',
      reason: 'Pending owner review before the next batch apply.',
      ttl: '24h'
    });
    const output = await writeRevisionDriftAllowTemplateOutput(root, template, paths.driftAllowFile, {
      force: true
    });
    return {
      output,
      entries: template.allowed.length,
      expiresAt: template.allowed[0]?.expiresAt ?? null
    };
  }

  throw new Error(`Unsupported repair action: ${actionId}`);
}

function renderRevisionCiApplyRepairPlanMarkdown(report) {
  const lines = [];
  lines.push(`# Loop Revision CI Apply Repair Plan: ${report.queue}`);
  lines.push('');
  lines.push(`Status: ${report.status}`);
  lines.push(`Generated at: ${report.generatedAt}`);
  lines.push(`Repair plan: \`${report.repairPlan}\``);
  lines.push(`Confirmed: ${report.confirmed ? 'yes' : 'no'}`);
  lines.push(`Applied: ${report.appliedCount}`);
  lines.push(`Skipped: ${report.skippedCount}`);
  lines.push(`Failed: ${report.failedCount}`);
  lines.push('');
  lines.push('## Actions');
  lines.push('');
  if (report.actions.length === 0) {
    lines.push('No repair actions were selected.');
  } else {
    for (const action of report.actions) {
      lines.push(`- \`${action.id}\`: ${action.status}`);
      if (action.reason) lines.push(`  - Reason: ${action.reason}`);
      if (action.error) lines.push(`  - Error: ${action.error}`);
    }
  }
  lines.push('');
  lines.push('## Doctor');
  lines.push('');
  if (report.doctor) {
    lines.push(`- Status: ${report.doctor.ok ? 'ok' : 'failed'}`);
    lines.push(`- Failures: ${report.doctor.failCount}`);
    lines.push(`- Warnings: ${report.doctor.warnCount}`);
  } else {
    lines.push('Doctor was not rerun.');
  }
  lines.push('');
  return lines.join('\n');
}

async function writeRevisionCiApplyRepairPlanReport(root, report, output, options = {}) {
  if (!output) return null;
  const outputFile = path.resolve(root, safeRelativePath(output, 'revision CI apply repair plan output'));
  if ((await fileExists(outputFile)) && !options.force) {
    throw new Error(`Revision CI apply repair plan output already exists: ${path.relative(root, outputFile)}. Use --force to overwrite.`);
  }
  const ext = path.extname(outputFile).toLowerCase();
  if (ext !== '.md' && ext !== '.json') {
    throw new Error('queue-revision-ci-apply-repair-plan --output must end with .md or .json.');
  }
  await mkdir(path.dirname(outputFile), { recursive: true });
  if (ext === '.json') {
    await writeJson(outputFile, report);
    return { file: path.relative(root, outputFile), format: 'json' };
  }
  await writeFile(outputFile, renderRevisionCiApplyRepairPlanMarkdown(report));
  return { file: path.relative(root, outputFile), format: 'markdown' };
}

export async function queueRevisionCiApplyRepairPlanCommand(args) {
  if (!args.from) throw new Error('queue-revision-ci-apply-repair-plan requires --from repair-plan.json.');
  const source = await readWorkspaceJson(args.root, args.from, 'revision CI repair plan');
  const plan = source.data;
  if (plan.mode !== 'revision_ci_repair_plan') {
    throw new Error('queue-revision-ci-apply-repair-plan --from must point to a queue-revision-ci-repair-plan JSON report.');
  }
  const selected = selectedRevisionCiRepairActionIds(plan, args.action);
  const confirmed = Boolean(args.confirmApply);
  const actions = [];
  for (const action of actionableRevisionCiRepairActions(plan)) {
    if (!selected.has(action.id)) {
      actions.push({ id: action.id, status: 'skipped', reason: 'action not selected' });
      continue;
    }
    if (!confirmed) {
      actions.push({ id: action.id, status: 'pending_confirmation', reason: 'requires --confirm-apply' });
      continue;
    }
    try {
      const result = await applyRevisionCiRepairAction(args.root, plan, action.id, {
        repo: args.repo,
        branch: args.branch,
        label: args.label
      });
      actions.push({ id: action.id, status: 'applied', result });
    } catch (err) {
      actions.push({
        id: action.id,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err)
      });
    }
  }

  let doctor = null;
  if (confirmed) {
    doctor = await runRevisionCiDoctor(args.root, {
      queue: plan.queue,
      workflow: plan.paths?.workflow,
      readme: plan.paths?.readme,
      baseline: plan.paths?.baseline,
      outputDir: plan.paths?.artifactDir,
      driftAllowFile: plan.paths?.driftAllowFile
    });
  }
  const failedCount = actions.filter((action) => action.status === 'failed').length;
  const report = {
    mode: 'revision_ci_apply_repair_plan',
    generatedAt: new Date().toISOString(),
    queue: plan.queue,
    repairPlan: source.file,
    confirmed,
    status: !confirmed
      ? 'confirmation_required'
      : (failedCount > 0 || doctor?.ok === false ? 'failed' : 'applied'),
    selectedActions: [...selected],
    appliedCount: actions.filter((action) => action.status === 'applied').length,
    skippedCount: actions.filter((action) => action.status === 'skipped').length,
    failedCount,
    actions,
    doctor
  };
  const output = await writeRevisionCiApplyRepairPlanReport(args.root, report, args.output, {
    force: args.force
  });
  if (output) report.output = output;

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`${report.queue}: revision CI apply repair plan ${report.status}`);
    if (output) console.log(`  output: ${output.file}`);
    console.log(`  confirmed: ${report.confirmed ? 'yes' : 'no'}`);
    console.log(`  applied: ${report.appliedCount}`);
    console.log(`  skipped: ${report.skippedCount}`);
    console.log(`  failed: ${report.failedCount}`);
    if (doctor) console.log(`  doctor: ${doctor.ok ? 'ok' : 'failed'} (${doctor.failCount} failures, ${doctor.warnCount} warnings)`);
    for (const action of actions) {
      console.log(`  - ${action.id}: ${action.status}${action.error ? ` (${action.error})` : ''}`);
    }
  }
  return report.status === 'failed' ? 2 : 0;
}
