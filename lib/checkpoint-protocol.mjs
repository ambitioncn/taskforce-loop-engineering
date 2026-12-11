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

// The run's task is fixed. A checkpoint may be the assigned one or a planned
// milestone's (a project worker repairs or rewrites a planned milestone in
// place, which the runner accepts), but not an unplanned id.
export function checkpointBindingErrors(checkpoint, schema, plannedIds = []) {
  if (!schema || typeof schema !== 'object') return [];
  const planned = new Set((Array.isArray(plannedIds) ? plannedIds : []).filter(id => typeof id === 'string'));
  const errors = [];
  if (typeof schema.task_id === 'string' && checkpoint.task_id !== schema.task_id) errors.push('task_id must match this run assigned checkpoint_schema: ' + JSON.stringify(schema.task_id));
  for (const key of ['checkpoint_id', 'milestone_id']) {
    if (typeof schema[key] !== 'string' || checkpoint[key] === schema[key] || planned.has(checkpoint[key])) continue;
    errors.push(key + ' must match this run assigned checkpoint_schema: ' + JSON.stringify(schema[key]) + (planned.size ? ' or a planned milestone (' + [...planned].join(', ') + ')' : ''));
  }
  return errors;
}
