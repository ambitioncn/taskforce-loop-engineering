// Turning a brief into a project, its backlog and queue.
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { canonicalJson, exists, isoStamp, normalizeLoopId, readJson, writeJson } from './base.mjs';
import { initCodeQueueConfig, initQueueConfig } from './config.mjs';
import {
  normalizeProjectId, projectAcceptanceLedgerPath, projectConfigPathFor, projectRuntimeDirFor, recordedPath
} from './project-store.mjs';
import {
  PROJECT_TEMPLATES, projectInitialBacklogPath, projectLatestIntakePath, validateProjectSpec
} from './project.mjs';
import { projectRelaySetup, relayStartMessage } from './relay.mjs';

function projectPlanMarkdownPath(root, project) {
  return path.join(projectRuntimeDirFor(root, project), 'plans', 'project-plan.md');
}

const PROJECT_TYPE_ALIASES = {
  auto: 'auto',
  web: 'web_app',
  website: 'web_app',
  site: 'web_app',
  app: 'web_app',
  web_app: 'web_app',
  code: 'code_project',
  code_project: 'code_project',
  dev: 'code_project',
  research: 'research',
  report: 'research',
  content: 'content',
  docs: 'content',
  writing: 'content',
  ops: 'ops',
  growth: 'ops',
  operations: 'ops',
  qa: 'qa',
  test: 'qa',
  testing: 'qa',
  knowledge: 'knowledge_base',
  kb: 'knowledge_base',
  knowledge_base: 'knowledge_base',
  infra: 'infra_audit',
  audit: 'infra_audit',
  infra_audit: 'infra_audit',
  assistant: 'assistant_workflow',
  assistant_workflow: 'assistant_workflow'
};

function normalizeProjectType(type, brief = '') {
  const raw = String(type ?? 'auto').trim().toLowerCase();
  const normalized = PROJECT_TYPE_ALIASES[raw] ?? raw;
  if (normalized !== 'auto') {
    if (!PROJECT_TEMPLATES[normalized]) throw new Error(`Unsupported project type: ${type}`);
    return normalized;
  }
  const text = brief.toLowerCase();
  if (/(website|web app|landing|homepage|frontend|page|site)/.test(text)) return 'web_app';
  if (/(code|repo|library|cli|api|bug|feature|develop|implement|fix)/.test(text)) return 'code_project';
  if (/(research|market|competitor|paper|analysis|survey)/.test(text)) return 'research';
  if (/(article|post|script|docs|copy|content|newsletter)/.test(text)) return 'content';
  if (/(growth|operation|campaign|community|funnel|activation)/.test(text)) return 'ops';
  if (/(qa|test|regression|smoke|quality|coverage)/.test(text)) return 'qa';
  if (/(knowledge|wiki|faq|archive|taxonomy|organize)/.test(text)) return 'knowledge_base';
  if (/(infra|audit|server|security|backup|permission|compliance)/.test(text)) return 'infra_audit';
  return 'code_project';
}

function projectQueueName(project, template) {
  return `${normalizeProjectId(project)}-${template.queueKind === 'code' ? 'dev' : 'tasks'}`;
}

function defaultCheckForProjectType(type) {
  if (type === 'web_app' || type === 'code_project') return 'npm test';
  return 'loop-engineering doctor --root .';
}

// Relay fields: each item is local work the scheduler may start on its own,
// one after another; anything outside the workspace stays human-gated.
const RELAY_ITEM_FIELDS = { status: 'ready', autoRun: true, scope: 'local_only', externalActionsAllowed: false, humanGateRequired: false };

function buildProjectBacklog(project, brief, template, { relay = false } = {}) {
  const id = (index) => `task-${String(index + 1).padStart(2, '0')}`;
  return template.backlog.map(([title, task], index) => ({
    id: id(index),
    title,
    task: [
      task,
      '',
      `Project: ${project}`,
      `Brief: ${brief}`,
      'Acceptance:',
      `- ${task}`,
      '- Respect the project action policy and human gates.',
      '- Record evidence, blockers, and next actions in loop artifacts.'
    ].join('\n'),
    acceptance: [
      task,
      'Evidence, blockers, and next actions are recorded.',
      'Human-gated actions are not performed without explicit confirmation.'
    ],
    status: 'planned',
    ...(relay ? { ...RELAY_ITEM_FIELDS, dependsOn: index ? [id(index - 1)] : [] } : {})
  }));
}

function buildProjectSpec(options) {
  const project = normalizeProjectId(options.project ?? options.name);
  const brief = String(options.brief ?? '').trim();
  if (!brief) throw new Error('project-intake requires --brief.');
  const type = normalizeProjectType(options.type, brief);
  const template = PROJECT_TEMPLATES[type];
  const queue = options.queue ? normalizeLoopId(options.queue) : projectQueueName(project, template);
  const checks = Array.isArray(options.checks) && options.checks.length
    ? options.checks
    : [defaultCheckForProjectType(type)];
  // New projects advance item by item (relay) unless asked not to.
  const relay = options.relay !== false;
  const backlog = buildProjectBacklog(project, brief, template, { relay });
  return {
    schemaVersion: 1,
    project,
    brief,
    type,
    relay,
    goal: options.goal ?? `Advance ${project} from the brief into verified deliverables.`,
    nonGoals: options.nonGoals ?? ['Do not push, publish, deploy, delete data, or perform external writes without human confirmation.'],
    deliverables: template.deliverables,
    acceptance: template.acceptance,
    riskGates: ['push', 'publish', 'deploy', 'external_message', 'delete_data', 'production_config', 'credential_change'],
    actionPolicy: {
      localReads: 'allowed',
      localEdits: template.queueKind === 'code' ? 'allowed_in_worktree' : 'allowed_for_artifacts',
      applyPatch: 'human_confirm',
      commit: 'human_confirm',
      push: 'human_confirm',
      publish: 'human_confirm',
      deploy: 'human_confirm',
      externalWrites: 'human_confirm',
      destructiveActions: 'human_confirm'
    },
    queues: [
      {
        queue,
        kind: template.queueKind,
        autostart: relay,
        progressReport: true
      }
    ],
    checks,
    backlog,
    blockingQuestions: [],
    openQuestions: [],
    assumptions: [
      'Start with local artifacts and local verification.',
      'Use conservative defaults when the brief leaves implementation details open.',
      'Apply the configured project action policy; ask only for actions that remain human-gated there.'
    ]
  };
}

function renderProjectPlanMarkdown(spec) {
  const queue = spec.queues[0];
  const lines = [
    `# Loop Project: ${spec.project}`,
    '',
    `- Type: ${spec.type}`,
    `- Queue: ${queue.queue} (${queue.kind})`,
    `- Brief: ${spec.brief}`,
    '',
    '## Goal',
    '',
    spec.goal,
    '',
    '## Deliverables',
    '',
    ...spec.deliverables.map((item) => `- ${item}`),
    '',
    '## Acceptance',
    '',
    ...spec.acceptance.map((item) => `- ${item}`),
    '',
    '## Risk Gates',
    '',
    ...spec.riskGates.map((item) => `- ${item}`),
    '',
    '## Checks',
    '',
    ...spec.checks.map((item) => `- ${item}`),
    '',
    '## Initial Backlog',
    '',
    ...spec.backlog.map((item) => `- ${item.id}: ${item.title}`),
    '',
    '## Assumptions',
    '',
    ...spec.assumptions.map((item) => `- ${item}`),
    ''
  ];
  return `${lines.join('\n')}`;
}

export async function projectIntake(root, options = {}) {
  const spec = buildProjectSpec(options);
  const runId = `${isoStamp()}_${spec.project}`;
  const intakeDir = path.join(projectRuntimeDirFor(root, spec.project), 'intake');
  const plansDir = path.join(projectRuntimeDirFor(root, spec.project), 'plans');
  const artifact = {
    version: 1,
    generatedAt: new Date().toISOString(),
    generatedBy: 'deterministic_project_intake_v1',
    runId,
    status: spec.blockingQuestions.length ? 'needs_human_input' : 'ready_for_plan',
    project: spec
  };
  const intakeFile = path.join(intakeDir, `${runId}.json`);
  const latestFile = projectLatestIntakePath(root, spec.project);
  const planFile = path.join(plansDir, 'project-plan.md');
  await writeJson(intakeFile, artifact);
  await writeJson(latestFile, artifact);
  await mkdir(path.dirname(planFile), { recursive: true });
  await writeFile(planFile, renderProjectPlanMarkdown(spec));
  return {
    project: spec.project,
    type: spec.type,
    status: artifact.status,
    queue: spec.queues[0],
    backlogCount: spec.backlog.length,
    intakeFile: path.relative(root, intakeFile),
    latestIntakeFile: path.relative(root, latestFile),
    planFile: path.relative(root, planFile),
    spec
  };
}

export async function projectPlan(root, options = {}) {
  const project = normalizeProjectId(options.project ?? options.name);
  const latest = await readJson(projectLatestIntakePath(root, project));
  const spec = latest.project ?? latest;
  validateProjectSpec(spec);

  const configFile = projectConfigPathFor(root, project);
  if ((await exists(configFile)) && !options.force) {
    throw new Error(`Project config already exists: ${path.relative(root, configFile)}. Use --force to overwrite.`);
  }
  const backlogFile = projectInitialBacklogPath(root, project);
  const ledgerFile = projectAcceptanceLedgerPath(root, project);
  const relativePath = (file) => recordedPath(path.relative(root, file));
  // A rerun (--force) keeps what the project already relies on: a project
  // that relays keeps relaying (an intake made before relay planning has no
  // relay field; only --no-relay turns it off), with the backlog file, history
  // and acceptance record its config names. Those files hold its progress.
  // A forced replan uses the intake, which can predate the protected policy.
  // Never overwrite a policy we cannot read or silently opt out of host review.
  const previous = await readJson(configFile).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (previous && Object.hasOwn(previous, 'reviewIdentity')) {
    validateProjectSpec(previous);
    spec.reviewIdentity = previous.reviewIdentity;
    spec.itemReview = previous.itemReview;
  }
  const previousSource = typeof (previous?.backlogSource ?? previous?.authoritativeBacklog) === 'string' ? previous.backlogSource ?? previous.authoritativeBacklog : null;
  const previousRelay = Boolean(previousSource) && Boolean(previous?.queues?.some((entry) => entry?.autostart === true));
  const relay = spec.relay === true || (spec.relay !== false && previousRelay);
  let backlogKept = false;
  let ledgerKept = false;
  // Turning off automatic starts must not replace a live file with intake rows.
  const fileBacked = relay || Boolean(previousSource);
  let writeBacklog = !fileBacked;
  let createLedger = false;
  let planned = spec;
  if (fileBacked) {
    const { backlog: _embedded, backlogSource: _source, authoritativeBacklog: _authoritative, ...rest } = spec;
    const carried = {};
    for (const key of ['historyBacklog', 'acceptanceLedger', 'ledger', 'terminalContract']) {
      if (typeof previous?.[key] === 'string' && previous[key].trim()) carried[key] = previous[key];
    }
    const backlogSource = previousSource ?? relativePath(backlogFile);
    // Only the default backlog file is written, and only when it is missing.
    if (backlogSource === relativePath(backlogFile) && !await exists(backlogFile)) writeBacklog = true;
    else backlogKept = true;
    const hasRecord = Boolean(carried.acceptanceLedger || carried.ledger || carried.terminalContract);
    if (relay && !hasRecord) {
      ledgerKept = await exists(ledgerFile);
      createLedger = !ledgerKept;
    } else ledgerKept = hasRecord;
    // Renaming an existing source changes the digest of a host-bound policy.
    const keepAlias = !previous?.backlogSource && previous?.authoritativeBacklog &&
      (spec.reviewIdentity === 'host-v1' || !relay);
    planned = {
      ...rest,
      ...carried,
      ...(keepAlias ? { authoritativeBacklog: backlogSource } : { backlogSource }),
      ...(relay && !hasRecord ? { acceptanceLedger: relativePath(ledgerFile) } : {}),
      relay,
      // The owner's choice stays when the project is planned again.
      ...(previous?.relayAfterQueueApproval === undefined ? {} : { relayAfterQueueApproval: previous.relayAfterQueueApproval }),
      relayStatusReconciliation: relay && spec.reviewIdentity !== 'host-v1'
        ? true : previous?.relayStatusReconciliation,
      queues: spec.queues.map((entry) => ({
        ...entry,
        autostart: relay && (entry.autostart === true ||
          previous?.queues?.some((old) => old?.queue === entry.queue && old.autostart === true) === true)
      }))
    };
  }
  // Preserve the original JSON key order on a no-op replan. Host digests
  // depend on that order, even when the values are identical.
  if (planned.reviewIdentity !== 'host-v1' || canonicalJson(planned) !== canonicalJson(previous))
    await writeJson(configFile, planned);

  const queueConfigs = [];
  for (const queue of spec.queues) {
    const file = queue.kind === 'code'
      ? await initCodeQueueConfig(root, queue.queue, { force: options.force })
      : await initQueueConfig(root, queue.queue, { force: options.force });
    const full = path.join(root, file);
    const queueConfig = await readJson(full);
    queueConfig.description = queue.kind === 'code'
      ? `Project queue for ${project}. Code tasks run in isolated git worktrees and remain human-gated for landing.`
      : `Project queue for ${project}. Tasks write local artifacts and remain human-gated for risky actions.`;
    queueConfig.scheduler = {
      ...(queueConfig.scheduler ?? {}),
      progressReport: {
        ...(queueConfig.scheduler?.progressReport ?? {}),
        enabled: queue.progressReport !== false
      }
    };
    if (Array.isArray(spec.checks) && spec.checks.length > 0 && queue.kind === 'code') {
      queueConfig.worktree = {
        ...(queueConfig.worktree ?? {}),
        verifyCommands: spec.checks
      };
    }
    await writeJson(full, queueConfig);
    queueConfigs.push(file);
  }

  if (writeBacklog) {
    await writeJson(backlogFile, {
      version: 1,
      project,
      generatedAt: new Date().toISOString(),
      tasks: spec.backlog
    });
  }
  if (createLedger) {
    await writeJson(ledgerFile, {
      version: 1,
      project,
      status: 'in_progress',
      unmet: [],
      blockers: [],
      note: 'Project acceptance record. Set status to "accepted" only when the whole project is accepted.',
      createdAt: new Date().toISOString()
    });
  }
  const planFile = projectPlanMarkdownPath(root, project);
  await mkdir(path.dirname(planFile), { recursive: true });
  await writeFile(planFile, renderProjectPlanMarkdown(spec));

  // A relay project starts from the conversation that should hear about it
  // (relay reports each item there), provided an item can start: a kept
  // backlog may not be written for relay.
  let relayPlan = fileBacked ? {
    acceptanceLedger: planned.acceptanceLedger ?? planned.ledger ?? planned.terminalContract ?? null,
    backlogFile: planned.backlogSource ?? planned.authoritativeBacklog,
    backlogKept,
    ledgerKept
  } : {};
  if (relay) {
    const written = await readJson(projectConfigPathFor(root, project));
    const report = await projectRelaySetup(root, { project, ...(written.queues.filter((entry) => entry.autostart === true).length === 1 ? { queue: written.queues.find((entry) => entry.autostart === true).queue } : {}) }).catch(() => null);
    relayPlan = {
      ...relayPlan,
      relayStartable: report?.startable ?? null,
      ...(report && report.startable.length === 0 && Object.keys(report.waiting).length
        ? { relayWarning: `No backlog item can start (${Object.entries(report.waiting).map(([reason, ids]) => `${reason}: ${ids.join(', ')}`).join('; ')}). Run project-relay-setup for this project to see why and to have a relay backlog drafted.` }
        : {}),
      startMessage: relayStartMessage(project)
    };
  }

  return {
    project,
    type: spec.type,
    projectConfig: path.relative(root, configFile),
    queueConfigs,
    backlogFile: path.relative(root, backlogFile),
    planFile: path.relative(root, planFile),
    queueCount: spec.queues.length,
    backlogCount: spec.backlog.length,
    relay,
    ...relayPlan,
    nextCommands: [
      `loop-engineering project-status --root ${root} --project ${project}`,
      ...(relayPlan.relayStartable?.length === 0 ? [`loop-engineering project-relay-setup --root ${root} --project ${project}`] : []),
      ...(relay ? [] : [`loop-engineering enqueue --root ${root} --queue ${spec.queues[0].queue} --title "${spec.backlog[0].title}" --task "..."`])
    ]
  };
}
