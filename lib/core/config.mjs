// Queue configuration: loading, validation, defaults and scheduler policy.
import { mkdir, readdir } from 'node:fs/promises';
import path from 'node:path';
import { progressConfigErrors } from '../continuation-progress.mjs';
import { validateIsolatedVerification } from '../isolated-verification.mjs';
import {
  clamp, exists, initWorkspace, MAX_TIMER_MS, normalizeLoopId, PACKAGE_ROOT, positiveInteger, readJson,
  safeRelativePath, writeJson
} from './base.mjs';
import { ensureQueueDirs } from './queue-files.mjs';

export async function queueConfigFiles(root) {
  const dir = path.join(root, 'configs', 'loops', 'queues');
  try {
    // An operator overlay is already loaded and validated by its base.
    // Keep orphan files visible so a missing base is still diagnosed.
    const names = await readdir(dir);
    return names
      .filter((file) => file.endsWith('.json') && !(file.endsWith('.local.json') && names.includes(file.slice(0, -11) + '.json')))
      .sort()
      .map((file) => path.join('configs', 'loops', 'queues', file));
  } catch {
    return [];
  }
}

export async function initQueueConfig(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const templatesDir = path.join(PACKAGE_ROOT, 'templates');
  const configsDir = path.join(root, 'configs', 'loops', 'queues');
  await mkdir(configsDir, { recursive: true });
  await ensureQueueDirs(root, normalized);
  await initWorkspace(root, { force: false });
  const target = path.join(configsDir, `${normalized}.json`);
  if (!(await exists(target)) || options.force) {
    const template = await readJson(path.join(templatesDir, 'queue-runner.json'));
    await writeJson(target, {
      ...template,
      queue: normalized,
      dispatcher: template.dispatcher ?? 'node scripts/dispatch-task.mjs'
    });
  }
  return path.relative(root, target);
}

export async function initCodeQueueConfig(root, queue, options = {}) {
  const normalized = normalizeLoopId(queue);
  const templatesDir = path.join(PACKAGE_ROOT, 'templates');
  const configsDir = path.join(root, 'configs', 'loops', 'queues');
  await mkdir(configsDir, { recursive: true });
  await ensureQueueDirs(root, normalized);
  await initWorkspace(root, { force: false });
  const target = path.join(configsDir, `${normalized}.json`);
  if (!(await exists(target)) || options.force) {
    const template = await readJson(path.join(templatesDir, 'code-worktree-queue.json'));
    await writeJson(target, {
      ...template,
      queue: normalized,
      worktree: {
        ...template.worktree,
        baseDir: path.join('runtime', 'loops', normalized, 'worktrees'),
        branchPrefix: `loop/${normalized}`
      }
    });
  }
  return path.relative(root, target);
}

const DEFAULT_QUEUE_SCHEDULER = {
  initialIntervalMs: 10 * 60 * 1000,
  minIntervalMs: 60 * 1000,
  maxIntervalMs: 4 * 60 * 60 * 1000,
  speedupFactor: 0.5,
  backoffFactor: 2,
  idleBackoffFactor: 2,
  humanGateBackoffFactor: 3,
  longRunHeadroomFactor: 1.25,
  jitterMs: 0
};

const DEFAULT_QUEUE_PROGRESS_REPORT = {
  enabled: true,
  minIntervalMs: 30 * 60 * 1000,
  idleIntervalMs: 4 * 60 * 60 * 1000,
  notifyOnFailure: true,
  notifyOnHumanGate: true,
  notifyOnCompletion: true,
  notifyOnStatusChange: true,
  notifyWhenNotDue: false
};

export function parseScheduleDurationMs(value, label) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} must be a positive duration.`);
    return Math.round(value);
  }
  const text = String(value).trim();
  const match = text.match(/^(\d+(?:\.\d+)?)(ms|s|m|h|d)?$/);
  if (!match) throw new Error(`${label} must be a positive duration.`);
  const amount = Number.parseFloat(match[1]);
  if (!Number.isFinite(amount) || amount <= 0) throw new Error(`${label} must be a positive duration.`);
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

function parseOptionalFactor(value, label) {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`${label} must be a positive number.`);
  }
  return value;
}

export function normalizeSchedulerPolicy(input = {}) {
  const source = input ?? {};
  const policy = {
    ...DEFAULT_QUEUE_SCHEDULER,
    ...source
  };
  policy.initialIntervalMs = parseScheduleDurationMs(
    source.initialIntervalMs ?? source.initialInterval ?? DEFAULT_QUEUE_SCHEDULER.initialIntervalMs,
    'scheduler.initialInterval'
  );
  policy.minIntervalMs = parseScheduleDurationMs(
    source.minIntervalMs ?? source.minInterval ?? DEFAULT_QUEUE_SCHEDULER.minIntervalMs,
    'scheduler.minInterval'
  );
  policy.maxIntervalMs = parseScheduleDurationMs(
    source.maxIntervalMs ?? source.maxInterval ?? DEFAULT_QUEUE_SCHEDULER.maxIntervalMs,
    'scheduler.maxInterval'
  );
  policy.jitterMs = source.jitterMs ?? source.jitter ?? DEFAULT_QUEUE_SCHEDULER.jitterMs;
  policy.jitterMs = policy.jitterMs === 0 ? 0 : parseScheduleDurationMs(policy.jitterMs, 'scheduler.jitter');
  for (const key of ['speedupFactor', 'backoffFactor', 'idleBackoffFactor', 'humanGateBackoffFactor', 'longRunHeadroomFactor']) {
    policy[key] = parseOptionalFactor(policy[key], `scheduler.${key}`);
  }
  if (policy.minIntervalMs > policy.maxIntervalMs) {
    throw new Error('scheduler.minInterval must be less than or equal to scheduler.maxInterval.');
  }
  policy.initialIntervalMs = clamp(policy.initialIntervalMs, policy.minIntervalMs, policy.maxIntervalMs);
  delete policy.progressReport;
  return policy;
}

function parseOptionalBoolean(value, label) {
  if (value === undefined) return undefined;
  if (typeof value !== 'boolean') throw new Error(`${label} must be a boolean.`);
  return value;
}

export function normalizeProgressReportPolicy(input = {}) {
  const source = input ?? {};
  if (typeof source !== 'object' || Array.isArray(source)) {
    throw new Error('scheduler.progressReport must be an object.');
  }
  const policy = {
    ...DEFAULT_QUEUE_PROGRESS_REPORT,
    ...source
  };
  policy.minIntervalMs = parseScheduleDurationMs(
    source.minIntervalMs ?? source.minInterval ?? DEFAULT_QUEUE_PROGRESS_REPORT.minIntervalMs,
    'scheduler.progressReport.minInterval'
  );
  policy.idleIntervalMs = parseScheduleDurationMs(
    source.idleIntervalMs ?? source.idleInterval ?? DEFAULT_QUEUE_PROGRESS_REPORT.idleIntervalMs,
    'scheduler.progressReport.idleInterval'
  );
  for (const key of ['enabled', 'notifyOnFailure', 'notifyOnHumanGate', 'notifyOnCompletion', 'notifyOnStatusChange', 'notifyWhenNotDue']) {
    policy[key] = parseOptionalBoolean(policy[key], `scheduler.progressReport.${key}`) ?? policy[key];
  }
  return policy;
}

function validateQueueSchedulerConfig(scheduler) {
  if (typeof scheduler !== 'object' || scheduler === null || Array.isArray(scheduler)) {
    throw new Error('queue config scheduler must be an object.');
  }
  normalizeSchedulerPolicy(scheduler);
  if (scheduler.progressReport !== undefined) normalizeProgressReportPolicy(scheduler.progressReport);
}

export async function loadQueueConfig(root, configPath) {
  if (!configPath) return {};
  const file = path.resolve(root, safeRelativePath(configPath, 'queue config'));
  const config = await readJson(file).catch((error) => {
    if (error?.code !== 'ENOENT') throw error;
    throw new Error(`Queue config ${configPath} does not exist. Create one with: loop-engineering queue-init --root ${root} --queue <name> (or pass --queue and --dispatcher).`);
  });
  // <queue>.local.json next to it holds the operator's own notification and
  // continuation settings: installers own the queue config and rewrite it on
  // upgrade, never this file. Only these keys are read from it.
  const localFile = file.replace(/\.json$/i, '') + '.local.json';
  const local = await readJson(localFile).catch((error) => {
    if (error?.code === 'ENOENT') return null;
    throw new Error(`${path.relative(root, localFile)}: ${error.message}`);
  });
  if (local && typeof local === 'object' && !Array.isArray(local)) {
    for (const key of ['progressSummaryIntervalMs', 'progressDetail', 'progressHeartbeatMs', 'timeoutMs', 'progress']) if (local[key] !== undefined) config[key] = local[key];
    // A longer run needs a lease that outlasts it.
    if (local.timeoutMs !== undefined && Number.isSafeInteger(local.timeoutMs) && Number.isSafeInteger(config.leaseMs) && config.leaseMs < local.timeoutMs + 60_000) config.leaseMs = Math.min(local.timeoutMs + 60_000, MAX_TIMER_MS);
    if (local.retry && typeof local.retry === 'object') {
      for (const key of ['maxBatchContinuations', 'runtimeBlockedRetryDelaysMs', 'runtimeRecoveryMaxAttempts', 'maxUnboundProjectHandoffs']) if (local.retry[key] !== undefined) config.retry = { ...(config.retry ?? {}), [key]: local.retry[key] };
    }
  }
  const progressErrors = progressConfigErrors(config.progress);
  if (progressErrors.length) throw new Error('queue config: ' + progressErrors.join('; '));
  if (config.retry?.maxBatchContinuations !== undefined && (!Number.isSafeInteger(config.retry.maxBatchContinuations) || config.retry.maxBatchContinuations < 0)) {
    throw new Error('queue config retry.maxBatchContinuations must be an integer from 0 (no limit) up.');
  }
  if (config.retry?.maxUnboundProjectHandoffs !== undefined && (!Number.isSafeInteger(config.retry.maxUnboundProjectHandoffs) || config.retry.maxUnboundProjectHandoffs < 1)) {
    throw new Error('queue config retry.maxUnboundProjectHandoffs must be a positive integer.');
  }
  if (config.queue !== undefined) normalizeLoopId(config.queue);
  if (config.language !== undefined && !['en', 'zh'].includes(config.language)) {
    throw new Error('queue config language must be en or zh.');
  }
  if (config.preflightConfig !== undefined) safeRelativePath(config.preflightConfig, 'preflight config');
  // Timer values above 2^31-1 ms make Node fire after 1 ms (a worker would be
  // killed at once), so they are rejected rather than silently wrapped.
  for (const key of ['timeoutMs', 'leaseMs', 'staleActiveMs', 'progressNotifyTimeoutMs']) {
    if (config[key] !== undefined && (!positiveInteger(config[key]) || config[key] > MAX_TIMER_MS)) {
      throw new Error(`queue config ${key} must be a positive integer no larger than ${MAX_TIMER_MS}.`);
    }
  }
  // 0 turns these off; above MAX_TIMER_MS Node fires the interval every 1 ms.
  for (const key of ['progressHeartbeatMs', 'checkpointPollMs', 'progressSummaryIntervalMs']) {
    if (config[key] !== undefined && (!Number.isInteger(config[key]) || config[key] < 0 || config[key] > MAX_TIMER_MS)) {
      throw new Error(`queue config ${key} must be an integer from 0 (off) to ${MAX_TIMER_MS}.`);
    }
  }
  if (config.leaseMs !== undefined && config.leaseMs < MIN_CONFIGURED_QUEUE_LEASE_MS) {
    throw new Error(`queue config leaseMs must be at least ${MIN_CONFIGURED_QUEUE_LEASE_MS}: a shorter lease can expire while the runner is busy with synchronous work (for example classifying a large output).`);
  }
  if (config.retry !== undefined) validateRetryConfig(config.retry);
  if (config.revisionPolicy !== undefined) validateRevisionPolicyConfig(config.revisionPolicy);
  if (config.acceptanceCritics !== undefined) validateAcceptanceCriticsConfig(config.acceptanceCritics);
  if (config.scheduler !== undefined) validateQueueSchedulerConfig(config.scheduler);
  if (config.dispatcher !== undefined && typeof config.dispatcher !== 'string') {
    throw new Error('queue config dispatcher must be a string.');
  }
  if (config.progressDetail !== undefined && typeof config.progressDetail !== 'boolean') {
    throw new Error('queue config progressDetail must be true or false.');
  }
  if (config.notifyCommand !== undefined && typeof config.notifyCommand !== 'string') {
    throw new Error('queue config notifyCommand must be a string.');
  }
  if (config.worktree !== undefined) validateWorktreeConfig(config.worktree);
  return { ...config, configPath };
}

function validateWorktreeConfig(worktree) {
  if (typeof worktree !== 'object' || worktree === null || Array.isArray(worktree)) {
    throw new Error('queue config worktree must be an object.');
  }
  if (worktree.enabled !== undefined && typeof worktree.enabled !== 'boolean') {
    throw new Error('worktree.enabled must be a boolean.');
  }
  if (worktree.baseDir !== undefined) safeRelativePath(worktree.baseDir, 'worktree baseDir');
  if (worktree.branchPrefix !== undefined && (typeof worktree.branchPrefix !== 'string' || !worktree.branchPrefix.trim())) {
    throw new Error('worktree.branchPrefix must be a non-empty string.');
  }
  if (worktree.keepOnSuccess !== undefined && typeof worktree.keepOnSuccess !== 'boolean') {
    throw new Error('worktree.keepOnSuccess must be a boolean.');
  }
  if (worktree.verifyCommands !== undefined) {
    if (!Array.isArray(worktree.verifyCommands) || worktree.verifyCommands.some((cmd) => typeof cmd !== 'string' || !cmd.trim())) {
      throw new Error('worktree.verifyCommands must be an array of non-empty strings.');
    }
  }
  validateIsolatedVerification(worktree.isolatedVerification);
  if (worktree.isolatedVerification && !worktree.verifyCommands?.length) {
    throw new Error('worktree.isolatedVerification requires verifyCommands.');
  }
}

function validateRetryConfig(retry) {
  if (retry.runtimeBlockedRetryDelaysMs !== undefined && (!Array.isArray(retry.runtimeBlockedRetryDelaysMs) || retry.runtimeBlockedRetryDelaysMs.length > 10
    || retry.runtimeBlockedRetryDelaysMs.some((value) => !Number.isSafeInteger(value) || value <= 0 || value > 30 * 24 * 60 * 60 * 1000))) {
    throw new Error('retry.runtimeBlockedRetryDelaysMs must be a list of at most 10 delays in milliseconds (each above 0, at most 30 days); [] turns cooldown retries off.');
  }
  if (retry.maxAttempts !== undefined && !positiveInteger(retry.maxAttempts)) {
    throw new Error('retry.maxAttempts must be a positive integer.');
  }
  if (retry.retryDelayMs !== undefined && (!Number.isInteger(retry.retryDelayMs) || retry.retryDelayMs < 0 || retry.retryDelayMs > MAX_TIMER_MS)) {
    throw new Error(`retry.retryDelayMs must be a non-negative integer no larger than ${MAX_TIMER_MS}.`);
  }
  if (retry.retryExitCodes !== undefined) {
    if (!Array.isArray(retry.retryExitCodes) || retry.retryExitCodes.some((code) => !Number.isInteger(code))) {
      throw new Error('retry.retryExitCodes must be an array of integers.');
    }
  }
  if (retry.requiresHumanActionPatterns !== undefined) {
    if (!Array.isArray(retry.requiresHumanActionPatterns) || retry.requiresHumanActionPatterns.some((pattern) => typeof pattern !== 'string' || !pattern.trim())) {
      throw new Error('retry.requiresHumanActionPatterns must be an array of non-empty strings.');
    }
  }
}

function validateRevisionPolicyConfig(policy) {
  if (typeof policy !== 'object' || policy === null || Array.isArray(policy)) {
    throw new Error('queue config revisionPolicy must be an object.');
  }
  if (policy.enabled !== undefined && typeof policy.enabled !== 'boolean') {
    throw new Error('revisionPolicy.enabled must be a boolean.');
  }
  if (policy.maxRevisionRounds !== undefined && !positiveInteger(policy.maxRevisionRounds)) {
    throw new Error('revisionPolicy.maxRevisionRounds must be a positive integer.');
  }
  if (policy.sameFailureThreshold !== undefined && !positiveInteger(policy.sameFailureThreshold)) {
    throw new Error('revisionPolicy.sameFailureThreshold must be a positive integer.');
  }
  if (policy.requireStrategyChange !== undefined && typeof policy.requireStrategyChange !== 'boolean') {
    throw new Error('revisionPolicy.requireStrategyChange must be a boolean.');
  }
  if (policy.strategyChangeFailureThreshold !== undefined && !positiveInteger(policy.strategyChangeFailureThreshold)) {
    throw new Error('revisionPolicy.strategyChangeFailureThreshold must be a positive integer.');
  }
}

function validateAcceptanceCriticsConfig(critics) {
  if (!Array.isArray(critics)) {
    throw new Error('queue config acceptanceCritics must be an array.');
  }
  if (critics.length > 20) {
    throw new Error('queue config acceptanceCritics must contain at most 20 critics.');
  }
  for (const critic of critics) {
    if (typeof critic !== 'object' || critic === null || Array.isArray(critic)) {
      throw new Error('acceptanceCritics entries must be objects.');
    }
    if (typeof critic.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(critic.id)) {
      throw new Error('acceptanceCritics[].id must be a stable identifier.');
    }
    if (critic.focus !== undefined && (typeof critic.focus !== 'string' || !critic.focus.trim())) {
      throw new Error('acceptanceCritics[].focus must be a non-empty string.');
    }
    if (critic.revisionHint !== undefined && (typeof critic.revisionHint !== 'string' || !critic.revisionHint.trim())) {
      throw new Error('acceptanceCritics[].revisionHint must be a non-empty string.');
    }
    if (critic.evidenceHints !== undefined) {
      if (typeof critic.evidenceHints !== 'object' || critic.evidenceHints === null || Array.isArray(critic.evidenceHints)) {
        throw new Error('acceptanceCritics[].evidenceHints must be an object.');
      }
      for (const [key, value] of Object.entries(critic.evidenceHints)) {
        if (!key.trim() || typeof value !== 'string' || !value.trim()) {
          throw new Error('acceptanceCritics[].evidenceHints values must be non-empty strings.');
        }
      }
    }
    if (critic.requiredEvidence !== undefined) {
      if (!Array.isArray(critic.requiredEvidence) || critic.requiredEvidence.some((item) => typeof item !== 'string' || !item.trim())) {
        throw new Error('acceptanceCritics[].requiredEvidence must be an array of non-empty strings.');
      }
    }
    if (critic.failureStatus !== undefined && !['revise', 'blocked'].includes(critic.failureStatus)) {
      throw new Error('acceptanceCritics[].failureStatus must be revise or blocked.');
    }
    if (critic.minStatus !== undefined && !['revise', 'blocked'].includes(critic.minStatus)) {
      throw new Error('acceptanceCritics[].minStatus must be revise or blocked.');
    }
  }
}

export function mergeQueueOptions(config, options) {
  const merged = {
    ...config,
    ...Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined))
  };
  if (!merged.queue) throw new Error('queue command requires --queue or config.queue.');
  merged.queue = normalizeLoopId(merged.queue);
  if (merged.leaseMs !== undefined && merged.leaseMs < MIN_CONFIGURED_QUEUE_LEASE_MS) {
    throw new Error(`--lease-ms for a queue runner must be at least ${MIN_CONFIGURED_QUEUE_LEASE_MS}: a shorter lease can expire while the runner is busy with synchronous work.`);
  }
  return merged;
}

const MIN_CONFIGURED_QUEUE_LEASE_MS = 10_000;

export function worktreeEnabled(options) {
  return Boolean(options.worktree?.enabled);
}
