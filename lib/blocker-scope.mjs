// Scope and dependency validation for checkpoint blockers.
//
// A blocker stops the whole task (and, through gate raising, the queue). Until
// this module existed nothing compared a blocker's subject with the project the
// task is bound to, so a worker could copy another project's historical
// owner-only acknowledgement into its own checkpoint with
// authorization_state=missing / needed_when=now / materialize=true and turn an
// unrelated backlog record into a current global blocker (openreel-p0-p2 cp228:
// an openreel-libtv-parity reconciliation ack blocking openreel-production).
//
// The rules below are mechanical and fail closed: a blocker is only demoted
// from "current" when its subject is positively identified as another project
// AND it carries no complete cross-project dependency claim. Anything unknown,
// ambiguous, unstructured or global stays a current blocker.

export const BLOCKER_SCOPE_VERSION = 1;

// Verdicts.
//   current          - a real current blocker; it must stop the task (fail closed).
//   authoring_error  - mechanically rejected: the subject belongs to another
//                      project and no real dependency was shown. It is kept as
//                      an independent, non-current todo and the worker must
//                      restate it; it never blocks this task.
export const BLOCKER_VERDICT = Object.freeze({ current: 'current', authoringError: 'authoring_error' });

const norm = (value) => String(value ?? '').trim().toLowerCase().replaceAll('-', '_').replaceAll(' ', '_');
const text = (value) => String(value ?? '').trim();

const CURRENT_WHEN = new Set(['now', 'current', 'immediate']);
const MISSING_STATES = new Set(['missing', 'required', 'unauthorized']);

export function normalizeProjectId(value) {
  const raw = text(value).toLowerCase();
  return /^[a-z0-9][a-z0-9_.-]*$/.test(raw) ? raw : null;
}

// Project ids named anywhere a blocker can name one: the structured fields
// first, then the free text and the evidence paths it points at.
export function blockerProjectSignals(blocker, projectIds = []) {
  const known = projectIds.map(normalizeProjectId).filter(Boolean);
  // Longest first: "openreel-libtv-parity" must win over "openreel".
  const ordered = [...new Set(known)].sort((a, b) => b.length - a.length);
  const declared = [blocker?.scope?.project, blocker?.project, blocker?.project_id, blocker?.cross_project_dependency?.project]
    .map(normalizeProjectId).filter(Boolean);
  const body = [blocker?.action, blocker?.required_authority, blocker?.reason, blocker?.description]
    .map((value) => text(value).toLowerCase()).join('\n');
  const evidencePaths = (Array.isArray(blocker?.evidence) ? blocker.evidence : [blocker?.evidence])
    .filter((entry) => typeof entry === 'string').map((entry) => entry.toLowerCase());
  const matchIn = (haystack) => {
    const hits = [];
    let rest = haystack;
    for (const id of ordered) {
      if (!rest.includes(id)) continue;
      hits.push(id);
      // Remove the match so a longer id does not also credit its prefix.
      rest = rest.split(id).join(' ');
    }
    return hits;
  };
  const inferredText = matchIn(body);
  const inferredEvidence = matchIn(evidencePaths.join('\n'));
  const unknownDeclared = [blocker?.scope?.project, blocker?.project, blocker?.project_id, blocker?.cross_project_dependency?.project]
    .map((value) => text(value)).filter(Boolean)
    .filter((value) => !known.includes(String(normalizeProjectId(value))));
  return {
    declared: [...new Set(declared)],
    inferredText: [...new Set(inferredText)],
    inferredEvidence: [...new Set(inferredEvidence)],
    unknownDeclared: [...new Set(unknownDeclared)],
    all: [...new Set([...declared, ...inferredText, ...inferredEvidence])]
  };
}

// A cross-project dependency claim is only evidence when it says which
// project, which item or gate there, why this task cannot proceed without it,
// and points at an artifact that exists.
export function crossProjectDependencyClaim(blocker, { evidenceExists = () => true } = {}) {
  const claim = blocker?.cross_project_dependency;
  if (!claim || typeof claim !== 'object' || Array.isArray(claim)) return { declared: false, complete: false, missing: ['cross_project_dependency'], project: null, evidence: [] };
  const missing = [];
  const project = normalizeProjectId(claim.project);
  if (!project) missing.push('cross_project_dependency.project');
  const ref = [claim.item_id, claim.gate_id, claim.action_ref, claim.checkpoint_id].map(text).find(Boolean) ?? null;
  if (!ref) missing.push('cross_project_dependency.item_id|gate_id|action_ref');
  const why = text(claim.blocks_current ?? claim.why_blocks_current ?? claim.blocks);
  if (why.length < 12) missing.push('cross_project_dependency.blocks_current');
  const evidence = (Array.isArray(claim.evidence) ? claim.evidence : [claim.evidence])
    .filter((entry) => typeof entry === 'string' && entry.trim()).map((entry) => entry.trim());
  const present = evidence.filter((entry) => evidenceExists(entry));
  if (present.length === 0) missing.push(evidence.length ? 'cross_project_dependency.evidence (none of the listed paths exist)' : 'cross_project_dependency.evidence');
  return { declared: true, complete: missing.length === 0, missing, project, ref, why, evidence: present };
}

// Does the blocker claim to be needed now at all? Used for reporting only:
// demotion never depends on it, so an unstructured blocker keeps blocking.
export function blockerClaimsCurrent(blocker) {
  return MISSING_STATES.has(norm(blocker?.authorization_state ?? blocker?.state))
    && CURRENT_WHEN.has(norm(blocker?.needed_when));
}

/**
 * Classify one blocker against the project its task is bound to.
 *
 * @param {object|string} blocker
 * @param {{projectId?: string|null, projectIds?: string[], evidenceExists?: (p: string) => boolean}} ctx
 */
export function classifyBlockerScope(blocker, ctx = {}) {
  const base = { verdict: BLOCKER_VERDICT.current, requiresClarification: false, projects: [], code: null, reason: null };
  // Plain-text blockers and anything non-object predate structured scope: they
  // keep their old meaning (a current blocker) and are never demoted.
  if (!blocker || typeof blocker !== 'object' || Array.isArray(blocker)) {
    return { ...base, scope: 'unstructured', reason: 'Unstructured blocker: kept as a current blocker for compatibility.' };
  }
  const bound = normalizeProjectId(ctx.projectId);
  if (!bound) {
    return { ...base, scope: 'unbound_task', reason: 'Task is not bound to a project; nothing to compare the blocker against.' };
  }
  const signals = blockerProjectSignals(blocker, ctx.projectIds ?? []);
  if (signals.unknownDeclared.length > 0) {
    return {
      ...base, scope: 'ambiguous', requiresClarification: true, projects: signals.all,
      code: 'unknown_declared_project',
      reason: `Blocker declares project(s) ${signals.unknownDeclared.join(', ')} that no project config defines; kept blocking until the attribution is stated.`
    };
  }
  const foreign = signals.all.filter((id) => id !== bound);
  const own = signals.all.includes(bound);
  if (foreign.length === 0) {
    return {
      ...base, scope: own ? 'current_project' : 'global', projects: signals.all,
      reason: own ? `Blocker belongs to the bound project ${bound}.` : 'Blocker names no project; treated as a global authority boundary.'
    };
  }
  const claim = crossProjectDependencyClaim(blocker, ctx);
  if (claim.complete && foreign.includes(claim.project)) {
    return {
      ...base, scope: 'cross_project_dependency', projects: signals.all,
      reason: `Real dependency on ${claim.project} (${claim.ref}) with evidence ${claim.evidence.join(', ')}; still blocking.`
    };
  }
  if (own) {
    return {
      ...base, scope: 'ambiguous', requiresClarification: true, projects: signals.all,
      code: 'mixed_project_attribution',
      reason: `Blocker names both the bound project ${bound} and ${foreign.join(', ')}; kept blocking until it is split per project.`
    };
  }
  return {
    verdict: BLOCKER_VERDICT.authoringError, scope: 'foreign_project', requiresClarification: false, projects: signals.all,
    code: claim.declared ? 'incomplete_cross_project_dependency' : 'foreign_project_blocker_without_dependency_evidence',
    reason: claim.declared
      ? `Blocker's subject is project ${foreign.join(', ')}, not the bound project ${bound}, and its cross_project_dependency claim is incomplete (missing ${claim.missing.join(', ')}). It is recorded as an independent todo for ${foreign.join(', ')} and does not block this task.`
      : `Blocker's subject is project ${foreign.join(', ')}, not the bound project ${bound}, and no cross_project_dependency evidence was given. It is recorded as an independent todo for ${foreign.join(', ')} and does not block this task; restate it with cross_project_dependency {project, item_id|gate_id, blocks_current, evidence} if this task really cannot proceed without it.`
  };
}

/**
 * Split a checkpoint's blockers into the ones that really stop this task and
 * the ones that belong to another project's backlog.
 */
export function partitionBlockers(blockers, ctx = {}) {
  const list = Array.isArray(blockers) ? blockers.filter((entry) => entry !== null && entry !== undefined) : [];
  const current = [];
  const foreignTodos = [];
  const clarifications = [];
  for (const blocker of list) {
    const verdict = classifyBlockerScope(blocker, ctx);
    if (verdict.verdict === BLOCKER_VERDICT.authoringError) {
      foreignTodos.push({ blocker, ...verdict });
      continue;
    }
    if (verdict.requiresClarification) clarifications.push({ blocker, ...verdict });
    current.push(blocker);
  }
  return { current, foreignTodos, clarifications };
}
