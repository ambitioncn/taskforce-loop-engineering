// Command line arguments.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { MAX_TIMER_MS, safeRelativePath } from '../core.mjs';
import { fileExists } from './output.mjs';

export function parseArgs(argv) {
  const args = { _: [], root: process.cwd(), json: false, force: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // A flag's value must exist and must not be the next flag (`--title
    // --task x`); numeric flags must be whole integers, not "10m" or "abc".
    const value = () => {
      const next = argv[++i];
      if (next === undefined || /^--[a-z][a-z0-9-]*$/.test(next)) throw new Error(`${a} requires a value.`);
      return next;
    };
    const integer = (raw = value(), { min = -Infinity, max = Infinity } = {}) => {
      if (!/^-?\d+$/.test(String(raw).trim())) throw new Error(`${a} must be an integer, received ${JSON.stringify(raw)}.`);
      const number = Number(raw);
      if (!Number.isSafeInteger(number) || number < min || number > max) {
        throw new Error(`${a} must be ${max === Infinity ? `at least ${min}` : `between ${min} and ${max}`}, received ${JSON.stringify(raw)}.`);
      }
      return number;
    };
    // Same lower bounds that queue config files already enforce: a zero or
    // negative timeout, lease or attempt count disables the safeguard.
    const positive = () => integer(value(), { min: 1 });
    const nonNegative = () => integer(value(), { min: 0 });
    // Millisecond values that end up in a timer: Node fires a setTimeout
    // above 2^31-1 ms after 1 ms, so a huge --timeout-ms would kill at once.
    const positiveMs = () => integer(value(), { min: 1, max: MAX_TIMER_MS });
    if (a === '--root') args.root = path.resolve(value());
    else if (a === '--config') args.config = value();
    else if (a === '--queue') args.queue = value();
    else if (a === '--project') args.project = value();
    else if (a === '--items') args.items = value();
    else if (a === '--item') args.item = value();
    else if (a === '--request') args.request = value();
    else if (a === '--review-token') args.reviewToken = value();
    else if (a === '--summary') args.summary = value();
    else if (a === '--verdict') args.verdict = value();
    else if (a === '--execution-scope') args.executionScope = true;
    else if (a === '--replace') args.replace = true;
    else if (a === '--note') args.note = value();
    else if (a === '--no-change') args.noChange = true;
    else if (a === '--no-relay') args.relay = false;
    else if (a === '--apply') args.apply = true;
    else if (a === '--show') args.show = true;
    else if (a === '--confirm') args.confirm = true;
    else if (a === '--cancel') args.cancel = true;
    else if (a === '--revise') args.revise = value();
    else if (a === '--draft-backlog') args.draftBacklog = true;
    else if (a === '--use-draft') args.useDraft = true;
    else if (a === '--backlog') args.backlog = value();
    else if (a === '--id') args.id = value();
    else if (a === '--name') args.name = value();
    else if (a === '--brief') args.brief = value();
    else if (a === '--goal') args.goal = value();
    else if (a === '--title') args.title = value();
    else if (a === '--task') args.task = value();
    else if (a === '--message') args.message = value();
    else if (a === '--strategy') args.strategy = value();
    else if (a === '--strategy-file') args.strategyFile = value();
    else if (a === '--file') args.file = value();
    else if (a === '--dispatcher') args.dispatcher = value();
    else if (a === '--preflight-config') args.preflightConfig = value();
    else if (a === '--timeout-ms') args.timeoutMs = positiveMs();
    else if (a === '--lease-ms') args.leaseMs = integer(value(), { min: 1000, max: MAX_TIMER_MS });
    else if (a === '--stale-active-ms') args.staleActiveMs = positiveMs();
    else if (a === '--initial-interval') args.initialIntervalMs = value();
    else if (a === '--min-interval') args.minIntervalMs = value();
    else if (a === '--max-interval') args.maxIntervalMs = value();
    else if (a === '--jitter') args.jitterMs = value();
    else if (a === '--progress-report-interval') args.progressReportIntervalMs = value();
    else if (a === '--progress-report-idle-interval') args.progressReportIdleIntervalMs = value();
    else if (a === '--max-attempts') args.maxAttempts = positive();
    else if (a === '--max-tasks') args.maxTasks = positive();
    else if (a === '--retry-delay-ms') args.retryDelayMs = integer(value(), { min: 0, max: MAX_TIMER_MS });
    else if (a === '--retry-exit-codes') args.retryExitCodes = value().split(',').filter(Boolean).map((v) => integer(v));
    else if (a === '--check') {
      if (!args.checks) args.checks = [];
      args.checks.push(value());
    }
    else if (a === '--task-id') args.taskId = value();
    else if (a === '--todo-id') args.todoId = value();
    else if (a === '--agent-id') args.agentId = value();
    else if (a === '--target-agent-id') args.targetAgentId = value();
    else if (a === '--handoff-id') args.handoffId = value();
    else if (a === '--todo-json') args.todoJson = value();
    else if (a === '--agent-json') args.agentJson = value();
    else if (a === '--payload-json') args.payloadJson = value();
    else if (a === '--state') args.todoState = value();
    else if (a === '--run-id') args.runId = value();
    else if (a === '--output') args.output = value();
    else if (a === '--output-dir') {
      const next = argv[i + 1];
      args.outputDir = !next || next.startsWith('--') ? true : value();
    }
    else if (a === '--patch-output') args.patchOutput = value();
    else if (a === '--review-output') args.reviewOutput = value();
    else if (a === '--closeout-output') args.closeoutOutput = value();
    else if (a === '--review') args.review = value();
    else if (a === '--patch') args.patch = value();
    else if (a === '--plan') args.plan = value();
    else if (a === '--from') args.from = value();
    else if (a === '--from-review') args.fromReview = value();
    else if (a === '--applied-report') args.appliedReport = value();
    else if (a === '--apply-report') args.applyReport = value();
    else if (a === '--repair-plan') args.repairPlan = value();
    else if (a === '--bootstrap-dir') args.bootstrapDir = value();
    else if (a === '--baseline') args.baseline = value();
    else if (a === '--baseline-output') args.baselineOutput = value();
    else if (a === '--drift-report') args.driftReport = value();
    else if (a === '--drift-severity') args.driftSeverity = value();
    else if (a === '--drift-summary-format') args.driftSummaryFormat = value();
    else if (a === '--drift-allow') args.driftAllow = value();
    else if (a === '--drift-allow-file') args.driftAllowFile = value();
    else if (a === '--type') args.type = value();
    else if (a === '--owner') args.owner = value();
    else if (a === '--repo') args.repo = value();
    else if (a === '--branch') args.branch = value();
    else if (a === '--label') args.label = value();
    else if (a === '--workflow') args.workflow = value();
    else if (a === '--readme') args.readme = value();
    else if (a === '--section-title') args.sectionTitle = value();
    else if (a === '--expires-at') args.expiresAt = value();
    else if (a === '--ttl') args.ttl = value();
    else if (a === '--action') args.action = value();
    else if (a === '--plans-dir') args.plansDir = value();
    else if (a === '--stale-after') args.staleAfter = value();
    else if (a === '--until') args.until = value();
    else if (a === '--reason') args.reason = value();
    else if (a === '--wait-kind') args.waitKind = value();
    else if (a === '--wait-id') args.waitId = value();
    else if (a === '--execution-key') args.executionKey = value();
    else if (a === '--idempotency-key') args.idempotencyKey = value();
    else if (a === '--kind') args.kind = value();
    else if (a === '--authorization-scope') args.authorizationScope = value();
    else if (a === '--request-json') args.requestJson = value();
    else if (a === '--fencing-token') args.fencingToken = nonNegative();
    else if (a === '--completed') args.completed = true;
    else if (a === '--outcome') args.outcome = value();
    else if (a === '--evidence') args.evidence = value();
    else if (a === '--recovery-signal') args.recoverySignal = value();
    else if (a === '--now') {
      // ISO timestamp or epoch milliseconds; normalized to ISO for every consumer.
      const raw = value();
      const ms = /^\d+$/.test(raw.trim()) ? Number(raw) : Date.parse(raw);
      if (!Number.isFinite(ms) || !Number.isFinite(new Date(ms).getTime())) {
        throw new Error(`--now must be an ISO timestamp or epoch milliseconds, received ${JSON.stringify(raw)}.`);
      }
      args.now = new Date(ms).toISOString();
    }
    else if (a === '--reminder-interval-ms') args.reminderIntervalMs = positiveMs();
    else if (a === '--escalation-interval-ms') args.escalationIntervalMs = positiveMs();
    else if (a === '--wait-timeout-ms') args.waitTimeoutMs = positiveMs();
    else if (a === '--max-reminders') args.maxReminders = nonNegative();
    else if (a === '--decision') args.decision = value();
    else if (a === '--revision') args.revision = nonNegative();
    else if (a === '--comment') args.comment = value();
    else if (a === '--reviewer') args.reviewer = value();
    else if (a === '--limit') args.limit = positive();
    else if (a === '--host') args.host = value();
    else if (a === '--port') args.port = integer(value(), { min: 0, max: 65535 }); // 0: any free port
    else if (a === '--query') args.query = value();
    else if (a === '--max-age-seconds') args.maxAgeSeconds = positive();
    else if (a === '--notify-command') args.notifyCommand = value();
    else if (a === '--gate-id') args.gateId = value();
    else if (a === '--input') args.input = value();
    else if (a === '--input-file') args.inputFile = value();
    else if (a === '--input-stdin') args.inputStdin = true;
    else if (a === '--secret-input') args.secretInput = true;
    else if (a === '--non-secret-input') args.nonSecretInput = true;
    else if (a === '--source-channel') args.sourceChannel = value();
    else if (a === '--source-target') args.sourceTarget = value();
    else if (a === '--source-account') args.sourceAccount = value();
    else if (a === '--source-message-id') args.sourceMessageId = value();
    else if (a === '--backlog-item-id') args.backlogItemId = value();
    else if (a === '--source-reply-to') args.sourceReplyTo = value();
    else if (a === '--progress-notify-command') args.progressNotifyCommand = value();
    else if (a === '--include-active') args.includeActive = true;
    else if (a === '--plan-only') args.planOnly = true;
    else if (a === '--force-due') args.forceDue = true;
    else if (a === '--progress-report') args.progressReportEnabled = true;
    else if (a === '--no-progress-report') args.progressReportEnabled = false;
    else if (a === '--progress-report-when-not-due') args.progressReportNotifyWhenNotDue = true;
    else if (a === '--fail-on-run-failure') args.failOnRunFailure = true;
    else if (a === '--all-actionable') args.allActionable = true;
    else if (a === '--needs-action') args.needsAction = true;
    else if (a === '--verify-current') args.verifyCurrent = true;
    else if (a === '--fail-on-drift') args.failOnDrift = true;
    else if (a === '--drift-summary-append-github-step') args.driftSummaryAppendGithubStep = true;
    else if (a === '--drift-github-annotations') args.driftGithubAnnotations = true;
    else if (a === '--no-github-step-summary') args.noGithubStepSummary = true;
    else if (a === '--no-github-annotations') args.noGithubAnnotations = true;
    else if (a === '--enqueue-revision') args.enqueueRevision = true;
    else if (a === '--confirm-apply') args.confirmApply = true;
    else if (a === '--confirm-cleanup') args.confirmCleanup = true;
    else if (a === '--allow-unaccepted') args.allowUnaccepted = true;
    else if (a === '--confirm-execute') args.confirmExecute = true;
    else if (a === '--route') args.route = true;
    else if (a === '--supersede-active') args.supersedeActive = true;
    else if (a === '--amend-active') args.amendActive = true;
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--verified') args.verified = true;
    else if (a === '--allow-dirty') args.allowDirty = true;
    else if (a === '--include-orphans') args.includeOrphans = true;
    else if (a === '--allow-non-loopback') args.allowNonLoopback = true;
    else if (a === '--allowed-host') (args.allowedHosts ??= []).push(value());
    else if (a === '--actor-id') args.actorId = value();
    else if (a === '--json') args.json = true;
    else if (a === '--runs') args.runs = positive();
    else if (a === '--no-text') args.noText = true;
    else if (a === '--wait') args.wait = true;
    else if (a === '--force') args.force = true;
    else if (a === '--help' || a === '-h') args.help = true;
    // A mistyped flag used to become an unread positional, so the command ran
    // with its default (e.g. `--max-task 1` drained every task).
    else if (a.startsWith('--')) {
      const hint = a.includes('=') ? ` Pass the value as a separate argument: ${a.slice(0, a.indexOf('='))} <value>.` : '';
      throw new Error(`Unknown flag: ${a}.${hint} Run loop-engineering --help for usage.`);
    }
    // `—max-tasks 1` (an em dash from copy-paste) or `-max-tasks 1` used to be
    // a silently ignored positional, so a drain processed every task.
    else if (/^[-—–‒―−]/.test(a)) {
      const name = a.replace(/^[-—–‒―−]+/, '');
      const hint = /^[—–‒―−]/.test(a)
        ? ` It starts with a dash character that is not an ASCII hyphen (often an em dash from copy-paste); type it as --${name}.`
        : name ? ` Did you mean --${name}?` : '';
      throw new Error(`Unknown flag: ${a}.${hint} Run loop-engineering --help for usage.`);
    }
    // No command takes positional arguments after its name.
    else if (args._.length) throw new Error(`Unexpected argument: ${JSON.stringify(a)} (command ${JSON.stringify(args._[0])} takes only --flags). Run loop-engineering --help for usage.`);
    else args._.push(a);
  }
  return args;
}

export function parseDurationMs(value, label = 'duration') {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid ${label}: ${value}`);
    return value;
  }
  const text = String(value).trim();
  const match = text.match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/);
  if (!match) throw new Error(`Invalid ${label}: ${value}`);
  const amount = Number.parseFloat(match[1]);
  const unit = match[2] ?? 'ms';
  const multipliers = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000
  };
  return Math.round(amount * multipliers[unit]);
}

export function parseCsvSet(value, fallback = []) {
  const items = value === undefined || value === null || value === ''
    ? fallback
    : String(value).split(',');
  return new Set(items.map((item) => item.trim()).filter(Boolean));
}

// --config wins; otherwise use configs/loops/queues/<queue>.json when it
// exists so the queue's own policy (revisionPolicy, retry, scheduler) applies.
export async function queueConfigPathFromArgs(args) {
  if (args.config) return args.config;
  const inferredConfig = args.queue ? `configs/loops/queues/${args.queue}.json` : undefined;
  const inferredConfigExists = inferredConfig
    ? await fileExists(path.resolve(args.root, safeRelativePath(inferredConfig, 'queue config')))
    : false;
  return inferredConfigExists ? inferredConfig : undefined;
}

export async function revisionStrategyFromArgs(args) {
  if (args.strategy !== undefined && args.strategyFile !== undefined) {
    throw new Error('Use either --strategy or --strategy-file, not both.');
  }
  if (args.strategyFile === undefined) return args.strategy;
  const file = path.resolve(args.root, safeRelativePath(args.strategyFile, 'strategy file'));
  return await readFile(file, 'utf8');
}

// Code-queue commands given only --queue read configs/loops/queues/<queue>.json
// when it exists, so its worktree.baseDir and other settings apply.
export async function queueConfigPath(args) {
  if (args.config) return args.config;
  if (!args.queue) return undefined;
  const inferred = `configs/loops/queues/${args.queue}.json`;
  return await fileExists(path.resolve(args.root, safeRelativePath(inferred, 'queue config'))) ? inferred : undefined;
}

export function buildRetryArgs(args, existing) {
  if (args.maxAttempts === undefined && args.retryDelayMs === undefined && args.retryExitCodes === undefined) {
    return existing;
  }
  return {
    ...(existing ?? {}),
    ...(args.maxAttempts !== undefined ? { maxAttempts: args.maxAttempts } : {}),
    ...(args.retryDelayMs !== undefined ? { retryDelayMs: args.retryDelayMs } : {}),
    ...(args.retryExitCodes !== undefined ? { retryExitCodes: args.retryExitCodes } : {})
  };
}

export async function jsonInput(raw, label) {
  if (!raw) throw new Error(`${label} is required.`);
  if (raw.trim().startsWith('{')) return JSON.parse(raw);
  return JSON.parse(await readFile(path.resolve(raw), 'utf8'));
}
