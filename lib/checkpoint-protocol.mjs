// Shared structural validation, not authority to close historical evidence.
// Semantic target/digest/scope/clock checks remain in the final coverage judge.
export function revisionCoverageErrors(coverage, verification) {
  if (coverage == null) return [];
  const hint = 'revision_coverage must be null/omitted or a nonempty array of {checkpoint_id, checkpoint_sha256, resolution, verification}; put prose in summary';
  if (!Array.isArray(coverage) || !coverage.length) return [hint];
  const errors = [], seen = new Set();
  for (const [i, entry] of coverage.entries()) {
    const at = 'revision_coverage[' + i + ']';
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) { errors.push(at + ' must be an object'); continue; }
    if (typeof entry.checkpoint_id !== 'string' || !entry.checkpoint_id.trim()) errors.push(at + '.checkpoint_id must be nonempty');
    else if (seen.has(entry.checkpoint_id)) errors.push(at + '.checkpoint_id is duplicated');
    else seen.add(entry.checkpoint_id);
    if (typeof entry.checkpoint_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(entry.checkpoint_sha256)) errors.push(at + '.checkpoint_sha256 must be the SHA-256 of exact historical bytes');
    if (typeof entry.resolution !== 'string' || !entry.resolution.trim()) errors.push(at + '.resolution must be nonempty');
    if (!Array.isArray(entry.verification) || !entry.verification.length || !entry.verification.every(x => typeof x === 'string' && x.trim())) errors.push(at + '.verification must be a nonempty array of strings');
    else if (!Array.isArray(verification) || !entry.verification.every(x => verification.includes(x))) errors.push(at + '.verification must occur verbatim in the final checkpoint verification array');
  }
  return errors;
}
export function revisionCoverageInstructions() {
  return 'REVISION COVERAGE: Leave revision_coverage null/omitted for an ordinary ordered revision; revises_checkpoint_id is lineage. NEVER write prose in revision_coverage. Only explicitly closing unordered, same-task/same-planned-milestone status-only phase records uses a nonempty array of {checkpoint_id, checkpoint_sha256, resolution, verification}. Compute checkpoint_sha256 from exact unchanged historical bytes (64 lowercase hex); give a concrete resolution and nonempty verification strings also present verbatim in this checkpoint verification. This cannot close real failures, invalid coverage, other milestones or human gates. Put explanatory prose in summary. Run checkpoint-preflight before returning; structural preflight success is NOT acceptance.';
}

// The run's task is fixed. The checkpoint ID is the assigned one or, for a
// rewrite in place, the record's own file name (a renamed record would be
// judged under another milestone's name). The milestone may be the assigned
// one or any planned milestone (a project worker repairs or rewrites a
// planned milestone, which the runner accepts).
export function checkpointBindingErrors(checkpoint, schema, plannedIds = [], fileId = null) {
  if (!schema || typeof schema !== 'object') return [];
  const planned = new Set((Array.isArray(plannedIds) ? plannedIds : []).filter(id => typeof id === 'string'));
  const errors = [];
  if (typeof schema.task_id === 'string' && checkpoint.task_id !== schema.task_id) errors.push('task_id must match this run assigned checkpoint_schema: ' + JSON.stringify(schema.task_id));
  if (typeof schema.checkpoint_id === 'string' && checkpoint.checkpoint_id !== schema.checkpoint_id && !(fileId && checkpoint.checkpoint_id === fileId)) {
    errors.push('checkpoint_id must match this run assigned checkpoint_schema: ' + JSON.stringify(schema.checkpoint_id) + (fileId && fileId !== schema.checkpoint_id ? ' or its own file name ' + JSON.stringify(fileId) : ''));
  }
  if (typeof schema.milestone_id === 'string' && checkpoint.milestone_id !== schema.milestone_id && !planned.has(checkpoint.milestone_id)) {
    errors.push('milestone_id must match this run assigned checkpoint_schema: ' + JSON.stringify(schema.milestone_id) + (planned.size ? ' or a planned milestone (' + [...planned].join(', ') + ')' : ''));
  }
  return errors;
}
