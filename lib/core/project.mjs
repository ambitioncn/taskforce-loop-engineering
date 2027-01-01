import {supplementLink,supplementDigest} from './supplement.mjs';
// Project status, item submission, review and decisions.
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, realpath, rm } from 'node:fs/promises';
import path from 'node:path';
import { syncDirectory } from '../durable-file.mjs';
import { withFileMutex } from '../file-mutex.mjs';
import { authorize as authorizeReview, digest as reviewHash } from '../review-host.mjs';
import { canonicalJson, exists, listJson, normalizeLoopId, readJson, safeRelativePath, writeJson } from './base.mjs';
import { findTaskFile, queueSubdirFor, taskRuntimeDirFor } from './queue-files.mjs';
import {
  acceptedTerminalRecord, changeView, hasHostAcceptance, ITEM_REVIEW_OPEN, itemFileName, itemReviewFile,
  itemSnapshotDigest, itemTier, listChangeRecords, normalizeProjectId, projectAuthorityFiles,
  projectConfigPathFor, projectItemReviews, projectReconciliationPath, projectRuntimeDirFor, readItemReview,
  readProjectReconciliation, readStateFile, recordedPath, validateReviewPolicy
} from './project-store.mjs';
import { workerCli } from './contract.mjs';
import { queueStatus } from './queue-status.mjs';
import { enqueueTask, taskSourceFromOptions } from './queue-store.mjs';
import { queueCancel } from './queue-ops.mjs';
import { projectAuthorityDigests } from './amendments.mjs';
import { compactNotificationText } from './notifications.mjs';

export function projectLatestIntakePath(root, project) {
  return path.join(projectRuntimeDirFor(root, project), 'intake', 'latest.json');
}

export function projectInitialBacklogPath(root, project) {
  return path.join(projectRuntimeDirFor(root, project), 'backlog', 'initial.json');
}

export const PROJECT_TEMPLATES = {
  web_app: {
    queueKind: 'code',
    deliverables: ['application code', 'README or run notes', 'local verification results'],
    acceptance: [
      'The project has a repeatable local check command.',
      'The primary user flow is implemented with desktop and mobile layouts considered.',
      'No push, publish, deploy, or external write is performed without human confirmation.'
    ],
    backlog: [
      ['Define project skeleton and checks', 'Create or verify the project structure and make the default check command runnable.'],
      ['Implement first usable screen', 'Build the first user-facing screen with loading, empty, and error states where applicable.'],
      ['Add core workflow', 'Implement the main workflow described by the project brief.'],
      ['Add verification coverage', 'Add or update focused tests, checks, or smoke validation for the implemented workflow.'],
      ['Write closeout notes', 'Document how to run, verify, and continue the project.']
    ]
  },
  code_project: {
    queueKind: 'code',
    deliverables: ['code changes', 'verification output', 'reviewable patch artifacts'],
    acceptance: [
      'Configured verification commands pass.',
      'Changes are isolated in code worktrees until explicitly applied.',
      'No commit, push, publish, or deploy is performed without human confirmation.'
    ],
    backlog: [
      ['Inspect project baseline', 'Identify the current structure, existing checks, and likely implementation boundaries.'],
      ['Implement first scoped change', 'Complete the first coherent code change from the brief end to end, including its tests.'],
      ['Verify behavior', 'Run the project checks and record evidence.'],
      ['Prepare review bundle', 'Produce reviewable patch and closeout artifacts.']
    ]
  },
  research: {
    queueKind: 'standard',
    deliverables: ['research memo', 'source list', 'comparison or findings summary'],
    acceptance: [
      'Claims are backed by cited or locally recorded sources.',
      'Open questions and confidence levels are explicit.',
      'The final memo separates facts, interpretations, and recommendations.'
    ],
    backlog: [
      ['Frame research questions', 'Turn the brief into concrete questions, scope, and exclusions.'],
      ['Collect initial sources', 'Gather a first source set and record provenance.'],
      ['Cross-check findings', 'Compare sources and flag contradictions or weak evidence.'],
      ['Draft research memo', 'Write a concise memo with findings, risks, and next steps.']
    ]
  },
  content: {
    queueKind: 'standard',
    deliverables: ['outline', 'draft', 'revision notes', 'final copy'],
    acceptance: [
      'The output matches the intended audience and channel.',
      'The draft has a clear structure and a reviewed final version.',
      'Publishing or external posting remains human-gated.'
    ],
    backlog: [
      ['Define audience and angle', 'Clarify audience, channel, tone, and success criteria.'],
      ['Create outline', 'Produce a structured outline for review.'],
      ['Draft content', 'Write the first full draft from the outline.'],
      ['Revise and finalize', 'Edit for clarity, consistency, and completeness.']
    ]
  },
  ops: {
    queueKind: 'standard',
    deliverables: ['operation plan', 'action list', 'progress reports', 'results summary'],
    acceptance: [
      'Actions are traceable to an objective and expected outcome.',
      'External sends, public posts, and irreversible actions are human-gated.',
      'Each cycle reports what changed and what needs attention.'
    ],
    backlog: [
      ['Define operating objective', 'Clarify the target metric, audience, cadence, and constraints.'],
      ['Build action backlog', 'Create the first batch of low-risk operational tasks.'],
      ['Run first review cycle', 'Inspect available signals and recommend next actions.'],
      ['Summarize progress', 'Write an update with actions completed, blockers, and next cycle.']
    ]
  },
  qa: {
    queueKind: 'standard',
    deliverables: ['test plan', 'run reports', 'bug or repair backlog'],
    acceptance: [
      'The test scope and pass/fail criteria are explicit.',
      'Failures produce reproducible evidence and follow-up tasks.',
      'Destructive or production-impacting checks are gated.'
    ],
    backlog: [
      ['Define QA scope', 'List target surfaces, risks, and pass/fail criteria.'],
      ['Create smoke checklist', 'Write the first repeatable smoke or regression checklist.'],
      ['Run initial checks', 'Execute safe checks and record evidence.'],
      ['Prepare repair backlog', 'Turn failures into prioritized follow-up tasks.']
    ]
  },
  knowledge_base: {
    queueKind: 'standard',
    deliverables: ['organized knowledge base', 'index', 'dedupe notes'],
    acceptance: [
      'Each processed item has a destination or explicit skip reason.',
      'Duplicate or conflicting content is flagged.',
      'The resulting structure is navigable and documented.'
    ],
    backlog: [
      ['Inventory source material', 'List available files, notes, or records to process.'],
      ['Define taxonomy', 'Create categories and naming rules for the knowledge base.'],
      ['Process first batch', 'Organize a small first batch and record decisions.'],
      ['Write index', 'Create or update an index for what has been organized.']
    ]
  },
  infra_audit: {
    queueKind: 'standard',
    deliverables: ['audit report', 'risk list', 'gated repair plan'],
    acceptance: [
      'Audit steps are read-only unless explicitly approved.',
      'Findings include severity, evidence, and recommended remediation.',
      'Production changes require human confirmation.'
    ],
    backlog: [
      ['Define audit scope', 'Identify systems, checks, and forbidden actions.'],
      ['Run read-only baseline', 'Collect safe status and configuration evidence.'],
      ['Write risk report', 'Summarize findings by severity and confidence.'],
      ['Draft repair plan', 'Create a gated remediation checklist.']
    ]
  },
  assistant_workflow: {
    queueKind: 'standard',
    deliverables: ['workflow spec', 'recurring checklist', 'status reports'],
    acceptance: [
      'The workflow has clear triggers, cadence, and quiet conditions.',
      'External actions are gated unless separately approved.',
      'Reports are concise and only sent when useful.'
    ],
    backlog: [
      ['Define workflow trigger and cadence', 'Clarify when the assistant workflow should run and when it should stay quiet.'],
      ['Create checklist', 'Write the first repeatable checklist and output format.'],
      ['Run dry review', 'Execute a report-only pass and capture findings.'],
      ['Tune reporting', 'Adjust cadence, gates, and report content.']
    ]
  }
};

export function validateProjectSpec(spec) {
  validateReviewPolicy(spec);
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('Project spec must be an object.');
  if (spec.schemaVersion !== 1) throw new Error('Project spec schemaVersion must be 1.');
  normalizeProjectId(spec.project);
  if (!PROJECT_TEMPLATES[spec.type]) throw new Error(`Unsupported project type: ${spec.type}`);
  if (!Array.isArray(spec.queues) || spec.queues.length === 0) throw new Error('Project spec queues must be non-empty.');
  for (const queue of spec.queues) {
    normalizeLoopId(queue.queue);
    if (!['code', 'standard'].includes(queue.kind)) throw new Error(`Unsupported project queue kind: ${queue.kind}`);
  }
  const hasEmbeddedBacklog = Array.isArray(spec.backlog) && spec.backlog.length > 0;
  const configuredBacklogSource = spec.backlogSource ?? spec.authoritativeBacklog;
  const hasConfiguredBacklog = typeof configuredBacklogSource === 'string' && configuredBacklogSource.trim().length > 0;
  if (!hasEmbeddedBacklog && !hasConfiguredBacklog) {
    throw new Error('Project spec must provide a non-empty backlog or backlogSource.');
  }
}

export async function projectReconcile(root, options = {}) {
  const project = normalizeProjectId(options.project ?? options.name);
  const spec = await readJson(projectConfigPathFor(root, project));
  validateProjectSpec(spec);
  return withFileMutex(`${projectReconciliationPath(root, project)}.lock`, { label: 'project reconciliation' }, async () => {
    const state = await readProjectReconciliation(root, project);
    if (!state.pending.length) return { project, reconciled: 0, pending: 0, message: 'Nothing to reconcile.' };
    const current = await projectAuthorityDigests(root, spec);
    // A file changed since the newest pending amendment was recorded (an edit
    // made before a later amendment does not reconcile that one).
    const newest = state.pending.at(-1);
    // Bytes an item acceptance wrote are not a reconciliation.
    const changedFiles = Object.keys(current).filter((file) => (newest.authorityDigests ?? {})[file] !== current[file] && !(newest.unchangedDigests?.[file] ?? []).includes(current[file]));
    if (!changedFiles.length && options.noChange && loopWorkerEnvironment() && !options.ownerAttested) {
      throw new Error('Only the owner can reconcile an amendment as needing no project change; a worker says so in its checkpoint.');
    }
    if (!changedFiles.length && !options.noChange) {
      const error = new Error(`None of the project's authoritative files (${Object.keys(current).join(', ')}) changed since the pending amendment(s); update them first, or pass --no-change if the amendment needs no project change.`);
      error.code = 'reconciliation_unchanged';
      throw error;
    }
    const receipt = {
      reconciledAt: new Date().toISOString(),
      amendments: state.pending.map(({ queue, taskId, sequence, items, requestedAt }) => ({ queue, taskId, sequence, items, requestedAt: requestedAt ?? null })),
      items: [...new Set(state.pending.flatMap((entry) => entry.items ?? []))],
      changedFiles,
      noChange: !changedFiles.length,
      authorityDigests: current,
      note: options.note ? String(options.note) : null,
      by: options.by ? String(options.by) : null
    };
    state.receipts = [...state.receipts, receipt].slice(-50);
    state.pending = [];
    state.updatedAt = receipt.reconciledAt;
    await writeJson(projectReconciliationPath(root, project), state);
    return { project, reconciled: receipt.amendments.length, pending: 0, receipt, file: recordedPath(path.relative(root, projectReconciliationPath(root, project))) };
  });
}

async function projectUnmetIds(root, spec) {
  const ids = new Set();
  for (const configured of [spec.acceptanceLedger ?? spec.ledger, spec.terminalContract].filter(Boolean)) {
    const record = await readJson(path.resolve(root, safeRelativePath(configured, 'project completion record'))).catch(() => null);
    for (const entry of Array.isArray(record?.unmet) ? record.unmet : []) ids.add(String(typeof entry === 'object' && entry ? entry.id : entry));
  }
  return ids;
}

export async function projectItemContext(root, project, itemId) {
  project = normalizeProjectId(project);
  const spec = await readJson(projectConfigPathFor(root, project));
  validateProjectSpec(spec);
  const source = spec.backlogSource ?? spec.authoritativeBacklog;
  if (!source) throw new Error(`Project ${project} has no backlogSource: items are reviewed against the authoritative backlog file.`);
  const backlogFile = path.resolve(root, safeRelativePath(source, 'project backlog source'));
  const backlog = await readJson(backlogFile);
  const list = Array.isArray(backlog.items) ? backlog.items : Array.isArray(backlog.tasks) ? backlog.tasks : [];
  const item = list.find((entry) => String(entry?.id) === String(itemId));
  if (!item) throw new Error(`Item ${itemId} is not in ${recordedPath(path.relative(root, backlogFile))}.`);
  return { project, spec, backlogFile, backlog, item };
}

// The frozen copy keeps the original name when it fits a file name (255
// bytes on common file systems, with room for the index prefix); a longer
// one (a long or multi-byte name) becomes a short hash with its extension.
function frozenEvidenceName(rel) {
  const base = path.basename(rel);
  if (Buffer.byteLength(base) <= 120) return base;
  const ext = path.extname(base);
  const hash = createHash('sha256').update(base).digest('hex').slice(0, 16);
  return Buffer.byteLength(ext) <= 16 ? `${hash}${ext}` : hash;
}

// Reviews judge the bytes that were submitted, not a moving worker log or
// checkpoint. Each submit/replacement owns a new directory; never overwrite a
// prior submission. Read once, hash and persist those exact bytes before enqueue.
async function evidenceSnapshot(root, project, itemId, sequence, evidence) {
  const list = (Array.isArray(evidence) ? evidence : String(evidence ?? '').split(',')).map((entry) => String(entry).trim()).filter(Boolean);
  if (!list.length) throw new Error('Submit at least one evidence file (--evidence a.json,b.log).');
  const sources = [];
  for (const entry of list) {
    const rel = recordedPath(safeRelativePath(entry, 'evidence file'));
    const bytes = await readFile(path.join(root, ...rel.split('/'))).catch(() => null);
    if (!bytes) throw new Error(`Evidence file ${rel} does not exist.`);
    sources.push({ rel, bytes });
  }
  const parent = path.join(projectRuntimeDirFor(root, project), 'item-reviews', 'evidence');
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(path.join(parent, `${itemFileName(itemId)}.${sequence}-`));
  try {
    const out = [];
    for (const [i, { rel, bytes }] of sources.entries()) {
      const file = path.join(dir, `${String(i + 1).padStart(4, '0')}-${frozenEvidenceName(rel)}`);
      const handle = await open(file, 'wx', 0o444);
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      out.push({ path: recordedPath(path.relative(root, file)), sourcePath: rel, sha256: createHash('sha256').update(bytes).digest('hex') });
    }
    await syncDirectory(dir);
    await syncDirectory(parent);
    return out;
  } catch (error) {
    // Only our unpublished fresh directory is disposable. Existing submissions
    // and their evidence are never changed, even when a replacement fails.
    await rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

async function changedEvidence(root, submission) {
  const changed = [];
  for (const entry of submission.evidence ?? []) {
    const bytes = await readFile(path.join(root, ...String(entry.path).split('/'))).catch(() => null);
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== entry.sha256) changed.push(entry.path);
  }
  return changed;
}

function itemReviewLock(root, project) {
  return path.join(projectRuntimeDirFor(root, project), 'item-reviews.lock');
}

async function boundReview(root, project, itemId, s, phase, details = {}) {
  const spec = await readJson(projectConfigPathFor(root, project));
  if (!Object.hasOwn(spec, 'reviewIdentity') && !s.hostAssignment) return;
  validateProjectSpec(spec);
  const { item } = await projectItemContext(root, project, itemId);
  if (!spec.reviewIdentity || itemTier(item) !== s.tier || itemSnapshotDigest(item) !== s.itemSnapshot.digest ||
      (phase !== 'submit' && !s.hostAssignment) || s.submittedBy.taskId === s.reviewTask.taskId)
    throw new Error('Invalid host review version or assignment');
  const { sequence, submittedAt, tier, summary, evidence, submittedBy, ownerBinding, reviewTask } = s;
  const request = path.join(projectRuntimeDirFor(root, project), 'item-reviews', 'requests', itemFileName(itemId) + '.' + sequence + '.json');
  const binding = { ...(s.purpose ? { purpose: s.purpose } : {}), root: await realpath(root), project, item: String(itemId), sequence, submittedAt, tier,
    summary, evidence, submittedBy, ownerBinding, reviewTask, specSha256: reviewHash(spec),
    itemSha256: reviewHash(item), requestSha256: reviewHash(await readJson(request)) };
  if (phase !== 'submit' && reviewHash(binding) !== s.hostAssignment.bindingSha256)
    throw new Error('Changed host review binding');
  const proof = await authorizeReview({ phase, binding, assignment: s.hostAssignment ?? null, ...details });
  return { ...proof, bindingSha256: reviewHash(binding), itemSha256: binding.itemSha256, specSha256: binding.specSha256 };
}

export async function projectItemSubmit(root, options = {}) {
  const { project, spec, item } = await projectItemContext(root, options.project, options.item);
  // An item the backlog calls done but the completion record still lists as
  // unmet (a completion_record_conflict) is exactly what review settles.
  const status = String(item.status ?? '').toLowerCase();
  // A row marked completed or done without an accepted review (its worker
  // marked it, or relay reconciliation did before the project used review)
  // can still be submitted, so that it gets the review it never had.
  const reviewedAccepted = async () => (await readItemReview(root, project, item.id).catch(() => null))?.state === 'accepted';
  const scope = options.executionScope === true;
  if (scope && (spec.reviewIdentity !== 'host-v1' || spec.itemReview !== 'required' ||
      itemTier(item) !== 'auto' || !['ready','in_progress'].includes(status) ||
      !String(options.summary ?? '').trim()))
    throw new Error('Execution scope requires a ready local host-v1 item and a summary.');
  const purpose = scope ? { purpose: 'execution_scope' } : {};
  const hostReplacement = spec.reviewIdentity === 'host-v1' && options.replace === true;
  if (!hostReplacement && (status === 'accepted' || (['completed', 'done'].includes(status) &&
      !(await projectUnmetIds(root, spec)).has(String(item.id)) && await reviewedAccepted())))
    throw new Error(`Item ${item.id} is already ${item.status}.`);
  // Who submits: the running task (its conversation decides owner items), or
  // a person at the CLI.
  const submitterTaskId = options.taskId ?? process.env.LOOP_TASK_ID ?? null;
  const submitterQueue = options.queue ?? process.env.LOOP_QUEUE_ID ?? process.env.LOOP_QUEUE ?? null;
  let submitterTask = null;
  if (submitterTaskId && submitterQueue) {
    const found = await findTaskFile(root, normalizeLoopId(submitterQueue), submitterTaskId).catch(() => null);
    submitterTask = found ? await readJson(found.file).catch(() => null) : null;
  }
  const ownerBinding = submitterTask?.source ?? taskSourceFromOptions(options) ?? null;
  const queue = normalizeLoopId(options.reviewQueue ?? submitterQueue ?? spec.queues?.[0]?.queue);
  return withFileMutex(itemReviewLock(root, project), { label: 'item review' }, async () => {
    const state = await readItemReview(root, project, item.id);
    // An existing legacy acceptance needs an explicit new submission on rollout.
    if (hostReplacement && hasHostAcceptance(project, reviewHash(spec), item, state))
      throw new Error(`Item ${item.id} is already accepted.`);
    const open = state.submissions.at(-1);
    if (open && ITEM_REVIEW_OPEN.has(state.state) && !options.replace) {
      throw new Error(`Item ${item.id} already has submission ${open.sequence} ${state.state}; wait for it, or pass --replace.`);
    }
    if (scope && (!['active','waiting'].includes((await findTaskFile(root, normalizeLoopId(submitterQueue), submitterTaskId, ['active','waiting']).catch(() => null))?.subdir)
        || state.state === 'accepted' || !submitterTask ||
        submitterTask.id !== submitterTaskId || submitterTask.projectId !== project ||
        submitterTask.backlogItemId !== String(item.id) || submitterTask.itemReview))
      throw new Error('Execution scope needs a bound developer task and an unaccepted item.');
    const replacingScope = scope && Boolean(options.replace);
    if (replacingScope && (state.state !== 'pending_review' || open?.purpose !== 'execution_scope' ||
        open.submittedBy?.taskId !== submitterTaskId || open.submittedBy?.queue !== submitterQueue ||
        !open.hostAssignment?.receipt))
      throw new Error('Only a pending execution scope from the same developer task can be recovered.');
    // A host reservation consumes its sequence even if submit never commits.
    // Keep the cursor separate so a failed prepare cannot look like a review.
    const cursor = path.join(projectRuntimeDirFor(root, project), 'item-reviews', 'sequences', itemFileName(item.id) + '.json');
    const { last } = await readStateFile(cursor, () => ({ last: 0 }));
    const sequence = Math.max(state.submissions.length, open?.sequence ?? 0, last) + 1;
    if (!Number.isSafeInteger(last) || last < 0 || !Number.isSafeInteger(sequence))
      throw new Error('Invalid item review sequence.');
    const evidence = await evidenceSnapshot(root, project, item.id, sequence, options.evidence);
    // Until the new submission is recorded, the previous one and its review
    // stay as they are: a failure removes this submission's frozen copies and
    // any review task it queued, and the previous review is canceled only
    // once the new one is recorded.
    const snapshotDir = path.join(root, ...path.posix.dirname(evidence[0].path).split('/'));
    let reviewTask = null;
    let submission = null;
    try {
      if (scope) await writeJson(cursor, { last: sequence });
      const prepared = spec.reviewIdentity ? await authorizeReview({ phase: 'prepare', binding: {
        ...purpose, root: await realpath(root), project, item: String(item.id), sequence, queue,
        submittedBy: { taskId: submitterTaskId, queue: submitterQueue }, specSha256: reviewHash(spec), itemSha256: reviewHash(item),
        ...(replacingScope ? { replacesScope: { sequence: open.sequence, receipt: open.hostAssignment.receipt } } : {})
      } }) : null;
      // A review task queued for this item that its record does not name (a
      // submit that crashed before recording it) is canceled, not run.
      for (const file of await listJson(queueSubdirFor(root, queue, 'inbox'))) {
        const queued = await readJson(path.join(queueSubdirFor(root, queue, 'inbox'), file)).catch(() => null);
        if (queued?.itemReview?.project === project && String(queued.itemReview.item) === String(item.id) && !state.submissions.some((entry) => entry.reviewTask?.taskId === queued.id)) {
          await queueCancel(root, queue, queued.id, { reason: 'orphaned_item_review' }).catch(() => {});
        }
      }
      const tier = itemTier(item);
      const clauses = scope ? [String(options.summary)] :
        [item.title, item.goal, item.acceptance, item.acceptanceCriteria, item.remaining, item.task].filter(Boolean);
      // The item's own words (which may name production actions) stay in a
      // request file: the review task is read-only, and its body is what its
      // risk and scope are inferred from.
      const requestFile = path.join(projectRuntimeDirFor(root, project), 'item-reviews', 'requests', `${itemFileName(item.id)}.${sequence}.json`);
      await writeJson(requestFile, { ...purpose, project, item, clauses, summary: options.summary ? String(options.summary) : null, evidence, tier, backlog: spec.backlogSource ?? spec.authoritativeBacklog });
      const requestRel = recordedPath(path.relative(root, requestFile));
      const cli = workerCli(root);
      reviewTask = await enqueueTask(root, {
        queue,
        title: `Review ${project} ${item.id} evidence (submission ${sequence})`,
        task: [
          `Independently review the evidence submitted for one backlog item (${item.id}). Another task wrote it; judge it, do not extend it.`,
          `Read the review request: ${requestRel} (the item, its clauses, the submission summary and each evidence file with its sha256).`,
          'Evidence paths are frozen submission snapshots; sourcePath is provenance only. Judge and hash the frozen bytes, never substitute the mutable source. Check each clause against the evidence. This review only reads files: change nothing, run nothing beyond reading, and then record your verdict:',
          `  ${cli.cmd} project-item-review ${cli.root} --request ${cli.quote(requestRel)} --verdict accept --reason "<clause by clause, which evidence shows it>"`,
          `  ${cli.cmd} project-item-review ${cli.root} --request ${cli.quote(requestRel)} --verdict reject --reason "<the clause that fails and exactly what is missing>"`,
          'The runner gives this run a one-time review token: the command reads LOOP_ITEM_REVIEW_TOKEN, or pass the token from your instructions with --review-token <token>.',
          scope ? 'Judge only the bounded local execution scope. Acceptance never marks the item complete or authorizes external actions.' :
          tier === 'auto' ? 'An accept is applied to the backlog.' : 'Your accept is a recommendation; the owner decides.'
        ].join('\n'),
        projectId: project,
        taskScope: 'scoped_task',
        itemReview: { project, item: String(item.id), sequence, request: requestRel },
        ...(ownerBinding ? { sourceChannel: ownerBinding.channel, sourceTarget: ownerBinding.target, sourceAccount: ownerBinding.account } : {})
      });
      submission = {
        ...purpose, sequence,
        submittedAt: new Date().toISOString(),
        tier,
        summary: options.summary ? String(options.summary) : null,
        evidence,
        itemSnapshot: { status: item.status ?? null, digest: itemSnapshotDigest(item) },
        submittedBy: { taskId: submitterTaskId, queue: submitterQueue, cli: !submitterTaskId },
        ownerBinding,
        reviewTask: { queue, taskId: reviewTask.task.id },
        reviews: [],
        decisions: []
      };
      if (prepared) {
        submission.hostAssignment = await boundReview(root, project, item.id, submission, 'submit', { prepared });
        if (submission.hostAssignment?.developer !== prepared.developer || submission.hostAssignment?.reviewer !== prepared.reviewer)
          throw new Error('Changed host assignment');
      }
      const link = supplementLink(project,item.id,state.submissions.at(-1),submission);
      if (link) submission.supplementOf = link;
      state.submissions.push(submission);
      state.state = 'pending_review';
      state.updatedAt = submission.submittedAt;
      await writeJson(itemReviewFile(root, project, item.id), state);
    } catch (error) {
      if (reviewTask) await queueCancel(root, queue, reviewTask.task.id, { reason: 'item_submission_failed' }).catch(() => {});
      await rm(snapshotDir, { recursive: true, force: true }).catch(() => {});
      throw error;
    }
    if (open) await cancelQueuedItemReview(root, open).catch(() => {});
    return { project, item: String(item.id), state: state.state, tier: submission.tier, submission, reviewTaskId: reviewTask.task.id, file: recordedPath(path.relative(root, itemReviewFile(root, project, item.id))) };
  });
}

// Accept an item in the project's own files: the backlog item, and the
// terminal contract / acceptance ledger unmet list (JSON files only; others
// are reported as manual updates). Refused when the item changed since it was
// submitted.
async function applyItemAcceptance(root, project, itemId, submission, decision) {
  const ctx = await projectItemContext(root, project, itemId);
  if (submission.purpose) throw new Error('Execution scope cannot accept a backlog item');
  if (ctx.spec.reviewIdentity || submission.hostAssignment) {
    const proof = submission.reviews.at(-1)?.hostProof;
    if (!ctx.spec.reviewIdentity || !proof || proof.result !== 'PASS' ||
        proof.bindingSha256 !== submission.hostAssignment?.bindingSha256 ||
        itemTier(ctx.item) !== submission.tier || reviewHash(ctx.item) !== submission.hostAssignment.itemSha256 ||
        reviewHash(ctx.spec) !== submission.hostAssignment.specSha256 ||
        (submission.tier === 'owner' && decision.by.hostProof?.result !== 'PASS') ||
        (await changedEvidence(root, submission)).length) throw new Error('No matching host PASS at write');
  }
  // Legacy crash recovery can finish the unmet lists without rewriting the
  // backlog. A fresh host grant must replace even a same-number legacy receipt.
  const alreadyApplied = !submission.hostAssignment && ctx.item.status === 'accepted' &&
    ctx.item.loopAcceptance?.submission === submission.sequence;
  // An amendment that names this item after it was submitted changes what it
  // must satisfy: reconcile it and submit again.
  const recon = alreadyApplied ? null : await readProjectReconciliation(root, ctx.project);
  const namesItem = (entry) => (entry.items ?? []).map(String).includes(String(itemId));
  const afterSubmission = (at) => String(at ?? '') > String(submission.submittedAt ?? '');
  // Any unreconciled amendment naming the item (before or after the
  // submission) changes what it must satisfy.
  const pendingAmendment = recon?.pending.find((entry) => namesItem(entry));
  if (pendingAmendment) {
    const error = new Error(`An amendment to item ${itemId} (task ${pendingAmendment.taskId} #${pendingAmendment.sequence}) is not reconciled; nothing was applied. Reconcile it, then submit the item again (--replace).`);
    error.code = 'amendment_pending';
    throw error;
  }
  // Reconciled since, but the evidence still predates it: submit again.
  const reconciledAmendment = recon?.receipts.flatMap((receipt) => (receipt.amendments ?? []).map((entry) => ({ ...entry, reconciledAt: receipt.reconciledAt })))
    .find((entry) => namesItem(entry) && entry.requestedAt && afterSubmission(entry.requestedAt));
  if (reconciledAmendment) {
    const error = new Error(`An amendment to item ${itemId} (task ${reconciledAmendment.taskId} #${reconciledAmendment.sequence}) arrived after submission ${submission.sequence}; its evidence predates it. Submit the item again with --replace.`);
    error.code = 'submission_predates_amendment';
    throw error;
  }
  if (!alreadyApplied && itemSnapshotDigest(ctx.item) !== submission.itemSnapshot.digest) {
    const error = new Error(`Item ${itemId} changed in ${recordedPath(path.relative(root, ctx.backlogFile))} since submission ${submission.sequence}; nothing was applied. Submit it again with --replace.`);
    error.code = 'item_changed';
    throw error;
  }
  const before = await projectAuthorityDigests(root, ctx.spec);
  const at = new Date().toISOString();
  // Plan every write first; record the planned bytes as "not a
  // reconciliation" before writing, so a crash at any point cannot make this
  // acceptance count as reconciling a pending amendment.
  const writes = [];
  if (!alreadyApplied) {
    const list = Array.isArray(ctx.backlog.items) ? ctx.backlog.items : ctx.backlog.tasks;
    const index = list.findIndex((entry) => String(entry?.id) === String(itemId));
    list[index] = { ...list[index], status: 'accepted', loopAcceptance: { submission: submission.sequence, decidedBy: decision.by, decidedAt: at, evidence: submission.evidence } };
    writes.push([ctx.backlogFile, { ...ctx.backlog, updatedAt: at }]);
  }
  const manualUpdates = [];
  for (const configured of [ctx.spec.acceptanceLedger ?? ctx.spec.ledger, ctx.spec.terminalContract].filter(Boolean)) {
    const file = path.resolve(root, safeRelativePath(configured, 'project completion record'));
    const record = await readJson(file).catch(() => undefined);
    if (record === undefined) { if (await exists(file)) manualUpdates.push(recordedPath(path.relative(root, file))); continue; }
    if (!Array.isArray(record?.unmet)) continue;
    const unmet = record.unmet.filter((entry) => String(typeof entry === 'object' && entry ? entry.id : entry) !== String(itemId));
    if (unmet.length !== record.unmet.length) writes.push([file, { ...record, unmet, updatedAt: at }]);
  }
  const planned = Object.fromEntries(writes.map(([file, value]) => [recordedPath(path.relative(root, file)), createHash('sha256').update(`${JSON.stringify(value, null, 2)}\n`).digest('hex')]));
  await withFileMutex(`${projectReconciliationPath(root, ctx.project)}.lock`, { label: 'project reconciliation' }, async () => {
    const recon = await readProjectReconciliation(root, ctx.project);
    if (!recon.pending.length) return;
    for (const entry of recon.pending) {
      entry.unchangedDigests = entry.unchangedDigests ?? {};
      for (const [file, digest] of Object.entries(planned)) entry.unchangedDigests[file] = [...new Set([...(entry.unchangedDigests[file] ?? []), digest])];
    }
    await writeJson(projectReconciliationPath(root, ctx.project), recon);
  });
  for (const [file, value] of writes) await writeJson(file, value);
  const after = await projectAuthorityDigests(root, ctx.spec);
  return { appliedAt: at, authorityBefore: before, authorityAfter: after, manualUpdates, ...(alreadyApplied ? { recovered: true } : {}) };
}

async function recordItemOutcome(root, project, itemId, mutate) {
  return withFileMutex(itemReviewLock(root, project), { label: 'item review' }, async () => {
    const state = await readItemReview(root, project, itemId);
    const submission = state.submissions.at(-1);
    if (!submission) throw new Error(`Item ${itemId} has no submission.`);
    const result = await mutate(state, submission);
    state.updatedAt = new Date().toISOString();
    await writeJson(itemReviewFile(root, project, itemId), state);
    // A refusal that changes the item's state (evidence changed) is saved
    // before it is reported.
    if (result?.refuse) throw new Error(result.refuse);
    return { project, item: String(itemId), state: state.state, tier: submission.tier, submission: submission.sequence, ...result, file: recordedPath(path.relative(root, itemReviewFile(root, project, itemId))) };
  });
}

async function cancelQueuedItemReview(root, submission) {
  const { queue, taskId } = submission.reviewTask ?? {};
  if (!queue || !taskId) return null;
  const queued = await findTaskFile(root, normalizeLoopId(queue), taskId, ['inbox', 'waiting']).catch(() => null);
  if (!queued) return null;
  return queueCancel(root, queue, taskId, { reason: 'item_decided' }).then(() => taskId, () => null);
}

// A one-time token for the review task's run, given to its worker only through
// its environment; the verdict must carry it (its sha256 is recorded). Any
// other process — another worker clearing LOOP_TASK_ID, a shell passing a
// task id — has no token.
export async function issueItemReviewToken(root, task, runId = null, queue = null) {
  const { project, item } = task.itemReview ?? {};
  if (!project || item == null) {
    if (task.itemReview && queue !== null) throw new Error('Missing review task identity');
    return null;
  }
  return withFileMutex(itemReviewLock(root, project), { label: 'item review', timeoutMs: 60_000 }, async () => {
    const state = await readItemReview(root, project, item);
    const submission = state.submissions.at(-1);
    if (state.state !== 'pending_review' || submission?.reviewTask?.taskId !== task.id) {
      const spec = await readJson(projectConfigPathFor(root, project));
      if (Object.hasOwn(spec, 'reviewIdentity') || submission?.hostAssignment)
        throw new Error('No pending host assignment for this review task');
      return null;
    }
    if (submission.hostAssignment && (submission.sequence !== task.itemReview.sequence ||
        (queue !== null && queue !== submission.reviewTask.queue)))
      throw new Error('Host review task does not match its assignment');
    const token = `${randomUUID()}${randomUUID()}`.replaceAll('-', '');
    const dispatch = await boundReview(root, project, item, submission, 'dispatch', { runId });
    submission.reviewToken = { ...(dispatch ? { dispatch } : {}), sha256: createHash('sha256').update(token).digest('hex'), runId, issuedAt: new Date().toISOString() };
    await writeJson(itemReviewFile(root, project, item), state);
    return token;
  });
}

export async function projectItemReview(root, options = {}) {
  const project = normalizeProjectId(options.project);
  const verdict = String(options.verdict ?? '').toLowerCase();
  if (!['accept', 'reject'].includes(verdict)) throw new Error('project-item-review requires --verdict accept or reject.');
  if (!options.reason || !String(options.reason).trim()) throw new Error('project-item-review requires --reason: for accept, which evidence shows each clause; for reject, the failing clause and what is missing.');
  const token = options.reviewToken ?? process.env.LOOP_ITEM_REVIEW_TOKEN ?? '';
  return recordItemOutcome(root, project, options.item, async (state, submission) => {
    if (state.state !== 'pending_review') throw new Error(`Item ${options.item} is ${state.state}, not pending_review.`);
    // Only the run of the review task queued for this submission, proven by
    // its one-time token, while it is running; never the submitter.
    const reviewerTaskId = submission.reviewTask?.taskId ?? null;
    if (!token || !submission.reviewToken?.sha256 || createHash('sha256').update(String(token)).digest('hex') !== submission.reviewToken.sha256) {
      throw new Error(`Only the run of review task ${reviewerTaskId} records the verdict for submission ${submission.sequence} (it carries the review token).`);
    }
    if (reviewerTaskId === submission.submittedBy?.taskId) throw new Error('The task that submitted the evidence cannot review it.');
    const running = await findTaskFile(root, normalizeLoopId(submission.reviewTask.queue), reviewerTaskId, ['active']).catch(() => null);
    if (!running) throw new Error(`Review task ${reviewerTaskId} is not running; its verdict is recorded from its own run.`);
    const changed = await changedEvidence(root, submission);
    if (changed.length) { state.state = 'evidence_changed'; submission.invalidatedAt = new Date().toISOString(); return { refuse: `Evidence changed since submission ${submission.sequence}: ${changed.join(', ')}; resubmit with --replace.` }; }
    const review = { verdict, reason: String(options.reason).trim(), reviewerTaskId, reviewRunId: submission.reviewToken.runId ?? null, reviewedAt: new Date().toISOString() };
    const proof = await boundReview(root, project, options.item, submission, 'review', {
      runId: review.reviewRunId, dispatch: submission.reviewToken.dispatch ?? null, verdict, reason: review.reason });
    if (proof) {
      if (!submission.reviewToken.dispatch) throw new Error('Missing host dispatch');
      review.hostProof = proof;
    }
    delete submission.reviewToken;
    if (submission.supplementOf) {
      const link = supplementLink(project,options.item,state.submissions.at(-2),submission);
      if (!link || supplementDigest(link)!==supplementDigest(submission.supplementOf)) throw Error('Supplement changed');
      review.supplementDigest = supplementDigest(link);
    }
    submission.reviews.push(review);
    if (submission.purpose) {
      if (submission.purpose !== 'execution_scope' || !proof || submission.tier !== 'auto')
        throw new Error('Invalid execution scope proof');
      state.state = verdict === 'accept' ? 'scope_approved' : 'scope_rejected';
      return { review, purpose: submission.purpose };
    }
    if (verdict === 'reject') { state.state = 'rejected'; return { review }; }
    if (submission.tier === 'auto') {
      // The verdict stands even when the accept cannot be applied (the item
      // or an amendment changed since the submission): the item then needs a
      // new submission, and says why.
      let applied;
      try {
        applied = await applyItemAcceptance(root, project, options.item, submission, { by: { reviewerTaskId } });
      } catch (error) {
        if (!['item_changed', 'amendment_pending', 'submission_predates_amendment'].includes(error?.code)) throw error;
        submission.refusal = error.message;
        state.state = 'resubmit_required';
        return { review, refused: error.message };
      }
      submission.decisions.push({ decision: 'accept', by: { reviewerTaskId, tier: 'auto' }, at: applied.appliedAt });
      state.receipts = [...(state.receipts ?? []), { submission: submission.sequence, decision: 'accept', by: 'reviewer', ...applied }];
      state.state = 'accepted';
      return { review, applied };
    }
    state.state = 'awaiting_owner_decision';
    return { review };
  });
}

// Item decisions and --no-change reconciliations belong to the owner: never
// to a process the runner started (it carries LOOP_* variables).
export function loopWorkerEnvironment(env = process.env) {
  return Object.keys(env).some((name) => /^LOOP_(TASK|RUN|QUEUE|ITEM_REVIEW|CHECKPOINTS|DEV_PLAN|ATTEMPT)/.test(name));
}

export async function projectItemDecide(root, options = {}) {
  if (loopWorkerEnvironment() && !options.ownerAttested) throw new Error('Project items are decided by the owner, not from a loop worker.');
  const project = normalizeProjectId(options.project);
  const decision = String(options.decision ?? '').toLowerCase().replace(/^approve$/, 'accept');
  if (!['accept', 'reject'].includes(decision)) throw new Error('project-item-decide requires --decision accept or reject.');
  if (decision === 'reject' && !(options.reason && String(options.reason).trim())) throw new Error('A rejection needs --reason: the clause that fails and what is missing.');
  return recordItemOutcome(root, project, options.item, async (state, submission) => {
    if (options.viaChat && options.transportItem && options.transportItem !== options.item) {
      const { backlog } = await projectItemContext(root, project, options.item);
      const rows = Array.isArray(backlog.items) ? backlog.items : backlog.tasks;
      if (rows.some(row => String(row?.id) === options.transportItem)) throw new Error('Ambiguous Feishu item identifier.');
    }
    if (submission.purpose) throw new Error('Execution scope is not an owner acceptance');
    if (!['pending_review', 'awaiting_owner_decision', 'rejected', 'evidence_changed'].includes(state.state)) throw new Error(`Item ${options.item} is ${state.state ?? 'not submitted'}; there is nothing to decide.`);
    // A chat decision comes only from the account, in the conversation, the
    // item was submitted from; the CLI is the local operator, never a loop
    // worker (which would otherwise accept its own work).
    if (options.viaChat) {
      const binding = submission.ownerBinding;
      if (!binding) throw new Error('This item was submitted from the CLI; decide it there (project-item-decide).');
      if (!binding.account) throw new Error('This item\'s conversation has no account to check a reply against; decide it at the CLI (project-item-decide).');
      if (!options.sourceChannel || !options.sourceTarget || !options.sourceAccount
        || options.sourceChannel !== binding.channel || options.sourceTarget !== binding.target || options.sourceAccount !== binding.account) throw new Error('This item was submitted in another conversation or by another account; decide it there.');
    }
    const by = options.viaChat ? { channel: options.sourceChannel ?? null, target: options.sourceTarget ?? null, account: options.sourceAccount ?? null } : { cli: true };
    const spec = await readJson(projectConfigPathFor(root, project));
    if (Object.hasOwn(spec, 'reviewIdentity') || submission.hostAssignment) {
      const last = submission.reviews.at(-1);
      if (decision === 'accept' && (state.state !== 'awaiting_owner_decision' || submission.tier !== 'owner' ||
          last?.hostProof?.result !== 'PASS')) throw new Error('Independent PASS required before owner acceptance');
      by.hostProof = await boundReview(root, project, options.item, submission, 'owner', {
        runId: last?.reviewRunId ?? 'pending', review: last ?? null, verdict: decision, reason: options.reason ?? null, by });
    }
    // A decision settles the item: a review still queued for it is canceled.
    const canceledReview = await cancelQueuedItemReview(root, submission);
    if (decision === 'reject') {
      submission.decisions.push({ decision, reason: String(options.reason).trim(), by, at: new Date().toISOString() });
      state.state = 'rejected';
      return { canceledReview };
    }
    const changed = await changedEvidence(root, submission);
    if (changed.length) { state.state = 'evidence_changed'; return { refuse: `Evidence changed since submission ${submission.sequence}: ${changed.join(', ')}; resubmit with --replace.` }; }
    const applied = await applyItemAcceptance(root, project, options.item, submission, { by });
    submission.decisions.push({ decision, reason: options.reason ? String(options.reason).trim() : null, by, at: applied.appliedAt });
    state.receipts = [...(state.receipts ?? []), { submission: submission.sequence, decision, by, ...applied }];
    state.state = 'accepted';
    return { applied, canceledReview };
  });
}

// What a run may change in a project's records, and how: a snapshot before
// the worker runs and a comparison after it. Workers run as the same OS user
// as the runner, so the item and reconciliation commands cannot prove who is
// calling; the run instead reports any acceptance, decision or reconciliation
// it did not make through its own review path.
async function projectIntegritySnapshot(root, projectId) {
  if (!projectId) return null;
  const spec = await readJson(projectConfigPathFor(root, projectId)).catch(() => null);
  if (!spec) return null;
  const unreadable = [];
  const items = {};
  const dir = path.join(projectRuntimeDirFor(root, projectId), 'item-reviews');
  for (const file of await listJson(dir)) {
    const state = await readJson(path.join(dir, file)).catch(() => null);
    if (!state) { unreadable.push(`item-reviews/${file}`); continue; }
    if (!state.item) continue;
    const decisions = (state.submissions ?? []).flatMap((submission) => (submission.decisions ?? []).map((entry) => ({ decision: entry.decision, by: entry.by ?? null })));
    const last = state.submissions?.at(-1);
    // A token the runner issued to this item's own review task (its run id
    // ends with that task's id) is the review path, in any queue.
    // (and only while that review task is running: runId is a plain field a
    // worker could write).
    const issuedToReview = Boolean(last?.reviewToken?.runId && last?.reviewTask?.taskId && String(last.reviewToken.runId).endsWith(`_${last.reviewTask.taskId}`)
      && await findTaskFile(root, normalizeLoopId(last.reviewTask.queue), last.reviewTask.taskId, ['active']).catch(() => null));
    // A receipt counts only when the submission it names records the accept
    // decision it applied; a reviewer's accept also needs that submission's
    // own review task to exist (running or finished). A receipt written on
    // its own is not an acceptance.
    const backedReceiptTimes = [];
    for (const receipt of state.receipts ?? []) {
      const submission = (state.submissions ?? []).find((entry) => entry.sequence === receipt.submission);
      const decision = (submission?.decisions ?? []).find((entry) => entry.decision === receipt.decision && String(entry.at ?? '') === String(receipt.appliedAt ?? ''));
      if (!decision || !['accept', 'approve'].includes(String(decision.decision))) continue;
      if (decision.by?.reviewerTaskId) {
        if (decision.by.reviewerTaskId !== submission.reviewTask?.taskId) continue;
        const reviewTask = await findTaskFile(root, normalizeLoopId(submission.reviewTask.queue), submission.reviewTask.taskId, ['active', 'done']).catch(() => null);
        if (!reviewTask) continue;
      }
      backedReceiptTimes.push(String(receipt.appliedAt ?? ''));
    }
    items[String(state.item)] = { state: state.state ?? null, receiptTimes: backedReceiptTimes, decisions, reviewToken: last?.reviewToken?.sha256 ?? null, reviewTokenIssuedToReview: issuedToReview };
  }
  let reconciliation = { pending: 0, receipts: [] };
  try {
    const recon = await readProjectReconciliation(root, projectId);
    const key = (entry) => `${entry.taskId}#${entry.sequence}`;
    reconciliation = {
      pending: recon.pending.length,
      pendingKeys: recon.pending.map(key),
      receipts: recon.receipts.map((receipt) => ({ at: String(receipt.reconciledAt ?? ''), noChange: Boolean(receipt.noChange) || !(Array.isArray(receipt.changedFiles) && receipt.changedFiles.length), covers: (receipt.amendments ?? []).map(key) }))
    };
  } catch { unreadable.push('reconciliation.json'); }
  const backlogSource = spec.backlogSource ?? spec.authoritativeBacklog;
  const backlog = {};
  const autoItems = [];
  const gates = {};
  if (backlogSource) {
    const loaded = await readJson(path.resolve(root, safeRelativePath(backlogSource, 'project backlog source'))).catch(() => null);
    if (!loaded) unreadable.push(backlogSource);
    for (const item of loaded?.items ?? loaded?.tasks ?? []) if (item?.id != null) backlog[String(item.id)] = String(item.status ?? '');
    for (const item of loaded?.items ?? loaded?.tasks ?? []) if (item?.id != null && itemTier(item) === 'auto') autoItems.push(String(item.id));
    // The flags that decide an item's tier (auto vs owner) and relay.
    for (const item of loaded?.items ?? loaded?.tasks ?? []) if (item?.id != null) gates[String(item.id)] = JSON.stringify([item.scope ?? null, item.externalActionsAllowed ?? null, item.humanGateRequired ?? null, item.autoRun ?? null]);
  }
  // The completion records' unmet lists and status (JSON records only).
  const completion = {};
  for (const configured of [spec.acceptanceLedger ?? spec.ledger, spec.terminalContract].filter((file) => typeof file === 'string' && file.endsWith('.json'))) {
    const record = await readJson(path.resolve(root, safeRelativePath(configured, 'project completion record'))).catch(() => undefined);
    if (record === undefined) { if (await exists(path.resolve(root, configured))) unreadable.push(configured); continue; }
    completion[configured] = { status: String(record?.status ?? ''), accepted: record?.terminalState?.accepted === true, unmet: (Array.isArray(record?.unmet) ? record.unmet : []).map((entry) => String(typeof entry === 'object' && entry ? entry.id : entry)) };
  }
  return { projectId, queues: (Array.isArray(spec.queues) ? spec.queues : []).map((entry) => entry?.queue).filter(Boolean), items, reconciliation, backlog, completion, unreadable, autoItems, gates };
}

// The queue's run limits as its settings files give them (time per run,
// lease, and the retry and continuation limits), per file. Notification
// settings and formatting do not count.
export async function queueSettingsDigests(root, queue) {
  const out = {};
  for (const name of [`${queue}.json`, `${queue}.local.json`]) {
    const rel = `configs/loops/queues/${name}`;
    const config = await readJson(path.join(root, rel)).catch(() => undefined);
    // Only the retry and continuation limits (raising the time per run
    // mid-run, as operators do, is not reported).
    const limits = config && typeof config === 'object' ? { retry: config.retry ?? null } : config === undefined ? null : 'unreadable';
    out[rel] = createHash('sha256').update(canonicalJson(limits)).digest('hex');
  }
  return out;
}

// Every configured project (for a run not bound to one).
export async function projectIntegritySnapshots(root, boundProject) {
  const ids = boundProject ? [boundProject] : (await listJson(path.join(root, 'configs', 'loops', 'projects')).catch(() => [])).map((file) => file.replace(/\.json$/, ''));
  const out = {};
  for (const id of ids) {
    let projectId;
    try { projectId = normalizeProjectId(id); } catch { continue; }
    const snapshot = await projectIntegritySnapshot(root, projectId).catch(() => null);
    if (snapshot) out[projectId] = snapshot;
  }
  return { bound: boundProject ?? null, projects: out };
}

// Project relay sets a ready, local-only autoRun item to completed once its
// relay task finished with an accepted, gate-free judgement (possibly from
// another queue while this run went): that is not this run's doing.
async function relayCompletedItem(root, snapshot, id) {
  for (const queue of snapshot.queues ?? []) {
    let dir;
    try { dir = queueSubdirFor(root, normalizeLoopId(queue), 'done'); } catch { continue; }
    for (const file of await listJson(dir).catch(() => [])) {
      const task = await readJson(path.join(dir, file)).catch(() => null);
      if (task?.projectId !== snapshot.projectId || String(task?.backlogItemId ?? '') !== id || task.status !== 'completed') continue;
      const judgement = await readJson(path.join(taskRuntimeDirFor(root, normalizeLoopId(queue), task.id), 'final_judgement.json')).catch(() => null);
      if (judgement?.outcome === 'ready_to_apply' && judgement.requires_human_gate === false) return true;
    }
  }
  return false;
}

export async function projectIntegrityIssuesAll(root, before, after, task) {
  if (!before) return [];
  const issues = [];
  for (const [projectId, was] of Object.entries(before.projects)) {
    const now = after?.projects?.[projectId] ?? null;
    const own = before.bound === projectId;
    const found = await projectIntegrityIssues(root, was, now, task, { own });
    issues.push(...(own ? found : found.map((issue) => `in project ${projectId}, ${issue}`)));
  }
  return issues;
}

async function projectIntegrityIssues(root, before, after, task, { own = true } = {}) {
  if (!before) return [];
  // The records were readable before the run and are not after it.
  if (!after) return ['the project records became unreadable'];
  const issues = [];
  for (const file of after.unreadable.filter((name) => !before.unreadable.includes(name))) issues.push(`${file} became unreadable`);
  const newest = (times) => times.reduce((max, at) => (at > max ? at : max), '');
  const acceptedNow = new Set();
  for (const [item, now] of Object.entries(after.items)) {
    const was = before.items[item] ?? { receiptTimes: [], decisions: [], reviewToken: null };
    if (now.receiptTimes.some((at) => at > newest(was.receiptTimes))) acceptedNow.add(item);
    // Reviewer verdicts are protected by the review run's token; an owner
    // decision (chat or terminal) made while this run went is reported, as
    // this run's worker could have forged it.
    const ownerDecisions = now.decisions.slice(was.decisions.length).filter((entry) => !entry.by?.reviewerTaskId);
    // Owner decisions and review tokens are checked for the run's own
    // project; another project's are its own conversations' and review runs'.
    if (own && ownerDecisions.length) issues.push(`item ${item} was ${ownerDecisions.map((entry) => entry.decision).join('/')}ed by an owner decision (if you or another conversation made it, approve)`);
    // A token the runner issued to the item's own running review is the
    // review path; one already there before this run is not this run's doing.
    if (own && now.reviewToken && now.reviewToken !== was.reviewToken && !now.reviewTokenIssuedToReview && String(task.itemReview?.item ?? '') !== item) issues.push(`the review token of item ${item} was changed`);
  }
  const doneStates = new Set(['accepted', 'completed', 'complete', 'done', 'satisfied']);
  // A task may mark its own bound, local-only item done (how project relay
  // has always worked); any other item needs a review receipt.
  const ownLocalItem = (id) => task.backlogItemId != null && String(task.backlogItemId) === id && before.autoItems?.includes(id) && after.autoItems?.includes(id);
  for (const [id, status] of Object.entries(after.backlog)) {
    if (!doneStates.has(status.toLowerCase()) || doneStates.has(String(before.backlog[id] ?? '').toLowerCase())) continue;
    if (acceptedNow.has(id) || ownLocalItem(id)) continue;
    if (status.toLowerCase() === 'completed' && String(before.backlog[id] ?? '').toLowerCase() === 'ready' && before.autoItems?.includes(id) && await relayCompletedItem(root, after, id)) continue;
    issues.push(`backlog item ${id} was set to ${status} without a review receipt`);
  }
  // The flags that make an item auto-accepted (or relayed) are the owner's.
  for (const [id, flags] of Object.entries(after.gates ?? {})) {
    if (before.gates?.[id] !== undefined && before.gates[id] !== flags) issues.push(`the gate flags (scope, externalActionsAllowed, humanGateRequired, autoRun) of item ${id} were changed`);
  }
  for (const [file, now] of Object.entries(after.completion)) {
    const was = before.completion[file];
    if (!was) continue;
    for (const id of was.unmet.filter((entry) => !now.unmet.includes(entry))) if (!acceptedNow.has(id) && !ownLocalItem(id)) issues.push(`${id} was removed from unmet in ${file} without a review receipt`);
    if ((now.accepted && !was.accepted) || (doneStates.has(now.status.toLowerCase()) && !doneStates.has(was.status.toLowerCase()))) issues.push(`${file} was marked complete`);
  }
  const since = newest(before.reconciliation.receipts.map((receipt) => receipt.at));
  const newReceipts = after.reconciliation.receipts.filter((receipt) => receipt.at > since);
  if (newReceipts.some((receipt) => receipt.noChange)) issues.push('a pending amendment was reconciled as needing no project change');
  // Every pending amendment that went away is named by a new receipt.
  const covered = new Set(newReceipts.flatMap((receipt) => receipt.covers ?? []));
  const removed = (before.reconciliation.pendingKeys ?? []).filter((key) => !(after.reconciliation.pendingKeys ?? []).includes(key));
  if (removed.some((key) => !covered.has(key)) || (after.reconciliation.pending < before.reconciliation.pending && newReceipts.length === 0)) issues.push('pending project reconciliation was cleared without a receipt');
  return [...new Set(issues)];
}

export async function projectStatus(root, options = {}) {
  const project = normalizeProjectId(options.project ?? options.name);
  const configFile = projectConfigPathFor(root, project);
  const spec = await readJson(configFile);
  validateProjectSpec(spec);
  const queues = [];
  for (const queue of spec.queues) {
    queues.push({
      ...queue,
      status: await queueStatus(root, queue.queue)
    });
  }
  let latestIntake = null;
  try {
    const intake = await readJson(projectLatestIntakePath(root, project));
    latestIntake = {
      status: intake.status ?? null,
      generatedAt: intake.generatedAt ?? null,
      file: path.relative(root, projectLatestIntakePath(root, project))
    };
  } catch {
    latestIntake = null;
  }
  const configuredBacklogSource = spec.backlogSource ?? spec.authoritativeBacklog;
  const configuredAcceptanceLedger = spec.acceptanceLedger ?? spec.ledger;
  const backlogFile = configuredBacklogSource
    ? path.resolve(root, safeRelativePath(configuredBacklogSource, 'project backlog source'))
    : projectInitialBacklogPath(root, project);
  let backlog = null;
  try {
    const loaded = await readJson(backlogFile);
    backlog = {
      file: path.relative(root, backlogFile),
      count: Array.isArray(loaded.tasks) ? loaded.tasks.length : Array.isArray(loaded.items) ? loaded.items.length : 0,
      status: loaded.status ?? null,
      updatedAt: loaded.updatedAt ?? loaded.generatedAt ?? null
    };
  } catch {
    backlog = null;
  }
  const totals = queues.reduce((acc, queue) => {
    for (const key of ['queued', 'active', 'waiting', 'done', 'failed', 'canceled', 'runs']) {
      acc[key] += queue.status[key] ?? 0;
    }
    if (queue.status.locked) acc.locked += 1;
    return acc;
  }, { queued: 0, active: 0, waiting: 0, done: 0, failed: 0, canceled: 0, runs: 0, locked: 0 });
  let acceptanceLedger = null;
  if (configuredAcceptanceLedger) {
    const ledgerFile = path.resolve(root, safeRelativePath(configuredAcceptanceLedger, 'project acceptance ledger'));
    try {
      const ledger = await readJson(ledgerFile);
      acceptanceLedger = {
        file: path.relative(root, ledgerFile),
        status: ledger.status ?? null,
        updatedAt: ledger.updatedAt ?? null,
        unmet: Array.isArray(ledger.unmet) ? ledger.unmet : [],
        blockers: Array.isArray(ledger.blockers) ? ledger.blockers : []
      };
    } catch (error) {
      acceptanceLedger = { file: path.relative(root, ledgerFile), readable: false, error: error.message };
    }
  }
  let terminalContract = null;
  if (!acceptanceLedger && spec.terminalContract) {
    const terminalFile = path.resolve(root, safeRelativePath(spec.terminalContract, 'project terminal contract'));
    try {
      const contract = await readJson(terminalFile);
      terminalContract = {
        file: path.relative(root, terminalFile),
        status: contract.status ?? null,
        terminalAccepted: contract.terminalState?.accepted === true,
        updatedAt: contract.updatedAt ?? contract.terminalState?.acceptedAt ?? null,
        unmet: Array.isArray(contract.unmet) ? contract.unmet : [],
        blockers: Array.isArray(contract.blockers) ? contract.blockers : []
      };
    } catch (error) {
      terminalContract = { file: path.relative(root, terminalFile), readable: false, error: error.message };
    }
  }
  const hasEmbeddedBacklog = Array.isArray(spec.backlog) && spec.backlog.length > 0;
  const registryItems = hasEmbeddedBacklog ? spec.backlog : [];
  const sourceItems = backlog ? await readJson(backlogFile).then((loaded) => loaded.items ?? loaded.tasks ?? []) : [];
  const registryById = new Map(registryItems.map((item) => [item.id, item]));
  const sourceById = new Map(sourceItems.map((item) => [item.id, item]));
  const drift = [];
  if (hasEmbeddedBacklog) {
    for (const id of new Set([...registryById.keys(), ...sourceById.keys()])) {
      const registry = registryById.get(id);
      const authoritative = sourceById.get(id);
      if (!registry || !authoritative) drift.push({ id, kind: registry ? 'missing_from_authoritative_backlog' : 'missing_from_registry' });
      else if (registry.status !== authoritative.status || Boolean(registry.required) !== Boolean(authoritative.required)) {
        drift.push({ id, kind: 'status_or_scope_mismatch', registry: { status: registry.status, required: registry.required }, authoritative: { status: authoritative.status, required: authoritative.required } });
      }
    }
  }
  const completionRecord = acceptanceLedger?.readable !== false && acceptanceLedger
    ? acceptanceLedger
    : terminalContract?.readable !== false ? terminalContract : null;
  const projectCompletion = acceptedTerminalRecord(completionRecord)
    ? 'accepted'
    : 'in_progress';
  // Beyond registry drift: amendments not yet reconciled into the project's
  // files, and items the backlog calls done that the completion record still
  // lists as unmet.
  const reconciliationState = await readProjectReconciliation(root, project);
  const reconciliation = {
    required: reconciliationState.pending.length > 0,
    pending: reconciliationState.pending.map(({ queue, taskId, sequence, instruction, requestedAt, items }) => ({ queue, taskId, sequence, instruction, requestedAt, items })),
    lastReceipt: reconciliationState.receipts.at(-1) ?? null,
    file: recordedPath(path.relative(root, projectReconciliationPath(root, project)))
  };
  const doneStates = new Set(['completed', 'complete', 'done', 'accepted', 'satisfied']);
  const unmetIds = new Set((completionRecord?.unmet ?? []).map((item) => String(typeof item === 'object' && item ? item.id ?? '' : item)));
  const conflicts = sourceItems
    .filter((item) => item?.id && doneStates.has(String(item.status ?? '').toLowerCase()) && unmetIds.has(String(item.id)))
    .map((item) => ({ id: item.id, kind: 'completed_item_still_unmet', backlogStatus: item.status, completionRecord: completionRecord?.file ?? null }));
  const itemReviews = await projectItemReviews(root, project).catch(() => []);
  const awaitingOwner = itemReviews.filter((entry) => entry.state === 'awaiting_owner_decision');
  // A review whose task finished without recording a verdict.
  const reviewQueues = new Map(spec.queues.map((entry) => [entry.queue, true]));
  const staleReviews = [];
  for (const entry of itemReviews.filter((review) => review.state === 'pending_review' && review.reviewTaskId)) {
    for (const queueName of reviewQueues.keys()) {
      const located = await findTaskFile(root, queueName, entry.reviewTaskId, ['done', 'failed', 'canceled']).catch(() => null);
      if (located) {
        // An accept applied to the backlog whose record was not saved (the
        // process stopped in between) is finished by deciding it again.
        const item = await projectItemContext(root, project, entry.item).then((ctx) => ctx.item, () => null);
        const interrupted = item?.status === 'accepted' && item.loopAcceptance?.submission === entry.submission;
        staleReviews.push({ ...entry, reviewTaskLocation: located.subdir, interrupted });
        break;
      }
    }
  }
  const pendingItems = new Set(reconciliationState.pending.flatMap((entry) => (entry.items ?? []).map(String)));
  const needsAttention = [];
  if (awaitingOwner.length) needsAttention.push('item_decision_required');
  if (staleReviews.length) needsAttention.push('review_without_verdict');
  const resubmit = itemReviews.filter((entry) => entry.state === 'resubmit_required' || entry.state === 'evidence_changed');
  if (resubmit.length) needsAttention.push('item_resubmit_required');
  if (totals.failed > 0) needsAttention.push('failed_tasks_present');
  if (totals.waiting > 0) needsAttention.push('human_input_waiting');
  if (totals.active > 0) needsAttention.push('active_tasks_present');
  if (queues.some((queue) => queue.status.locked)) needsAttention.push('queue_locked');
  if (drift.length > 0) needsAttention.push('authoritative_source_drift');
  if (reconciliation.required) needsAttention.push('reconciliation_required');
  if (conflicts.length > 0) needsAttention.push('completion_record_conflict');
  if (acceptanceLedger?.readable === false) needsAttention.push('acceptance_ledger_unreadable');
  if (!acceptanceLedger && terminalContract?.readable === false) needsAttention.push('terminal_contract_unreadable');
  // Change requests and where each one is.
  const changeRequests = [];
  for (const record of await listChangeRecords(root, project).catch(() => [])) {
    const view = await changeView(root, record).catch(() => null);
    if (view) changeRequests.push({ id: view.id, phase: view.phase, requestedAt: view.requestedAt, ...(view.appliedAt ? { appliedAt: view.appliedAt } : {}), ...(view.lastApplyError ? { lastApplyError: view.lastApplyError } : {}) });
  }
  if (changeRequests.some((entry) => ['confirmed', 'applying'].includes(entry.phase) && entry.lastApplyError)) needsAttention.push('change_apply_blocked');
  if (changeRequests.some((entry) => entry.phase === 'proposed')) needsAttention.push('change_awaiting_confirmation');
  if (changeRequests.some((entry) => ['failed', 'draft_failed'].includes(entry.phase))) needsAttention.push('change_failed');
  return {
    version: 1,
    project,
    type: spec.type,
    changeRequests,
    generatedAt: new Date().toISOString(),
    projectConfig: path.relative(root, configFile),
    goal: spec.goal,
    queues,
    totals,
    backlog,
    acceptanceLedger,
    terminalContract,
    authority: {
      terminalContract: terminalContract?.file ?? spec.terminalContract ?? null,
      backlog: backlog?.file ?? null,
      acceptanceLedger: acceptanceLedger?.file ?? null,
      completionSource: acceptanceLedger ? 'acceptance_ledger' : terminalContract ? 'terminal_contract' : null,
      rule: 'acceptance ledger determines project completion when configured; otherwise the terminal contract is authoritative; backlog source determines remaining work; registry is a projection validated for drift'
    },
    // drift: registry vs backlog file (presence, status, required) only.
    itemReviews,
    consistency: { ok: drift.length === 0 && conflicts.length === 0 && !reconciliation.required && acceptanceLedger?.readable !== false && terminalContract?.readable !== false, drift, conflicts, reconciliation },
    projectCompletion,
    latestIntake,
    needsAttention,
    nextActions: needsAttention.length
      ? [
        ...(reconciliation.required ? [`Update ${projectAuthorityFiles(root, spec).join(', ')} for ${reconciliation.pending.length} pending amendment(s)${reconciliation.pending.some((entry) => entry.items?.length) ? ` (items: ${[...new Set(reconciliation.pending.flatMap((entry) => entry.items ?? []))].join(', ')})` : ''}, then run: loop-engineering project-reconcile --project ${project} --note "<what changed>" (or --no-change).`] : []),
        ...(() => {
          const open = new Set(itemReviews.filter((entry) => ITEM_REVIEW_OPEN.has(entry.state)).map((entry) => entry.item));
          const unsettled = conflicts.filter((item) => !open.has(String(item.id)));
          return unsettled.length ? [`Items ${unsettled.map((item) => item.id).join(', ')} are done in the backlog but still unmet in ${unsettled[0].completionRecord ?? 'the completion record'}: submit each for review (loop-engineering project-item-submit --project ${project} --item <id> --evidence <files>; the accepted review updates the completion record), or set it back to in_progress in the backlog.`] : [];
        })(),
        ...resubmit.map((entry) => `Item ${entry.item} needs a new submission (${entry.refusal ?? entry.state}): project-item-submit --project ${project} --item ${entry.item} --evidence <files> --replace.`),
        ...staleReviews.map((entry) => entry.interrupted
          ? `Item ${entry.item}: its accept was applied to the backlog but not recorded (interrupted); finish it with loop-engineering project-item-decide --project ${project} --item ${entry.item} --decision accept --reason "finish the interrupted accept".`
          : `Item ${entry.item}: its review task ${entry.reviewTaskId} ended (${entry.reviewTaskLocation}) without a verdict; submit it again with project-item-submit --project ${project} --item ${entry.item} --evidence <files> --replace.`),
        ...awaitingOwner.filter((entry) => pendingItems.has(String(entry.item))).map((entry) => `Item ${entry.item} waits for your decision, but an amendment names it: reconcile the project files first, then submit it again (--replace).`),
        ...awaitingOwner.filter((entry) => !pendingItems.has(String(entry.item))).map((entry) => `Decide item ${entry.item} (reviewer: ${entry.recommendation?.verdict ?? 'no verdict'}${entry.recommendation?.reason ? ` - ${compactNotificationText(entry.recommendation.reason, 160)}` : ''}): loop-engineering project-item-decide --project ${project} --item ${entry.item} --decision accept|reject --reason "..." (or reply LOOP ITEM ${project}:${entry.item} accept|reject <reason>).`),
        ...(needsAttention.some((item) => !['reconciliation_required', 'completion_record_conflict', 'item_decision_required', 'review_without_verdict', 'item_resubmit_required'].includes(item)) ? ['Inspect queue-status or code-task-status for the queue needing attention.'] : [])
      ]
      : projectCompletion === 'accepted'
        ? ['Project terminal contract is accepted.']
        : [
          ...(itemReviews.some((entry) => entry.state === 'pending_review') ? [`Under independent review (not development work): ${itemReviews.filter((entry) => entry.state === 'pending_review').map((entry) => `${entry.item} (review task ${entry.reviewTaskId})`).join(', ')}.`] : []),
          'Enqueue or run the next safe authorized item from the authoritative backlog.'
        ]
  };
}
