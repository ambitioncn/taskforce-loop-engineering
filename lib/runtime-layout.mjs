// Subdirectories of runtime/loops that belong to a subsystem rather than to a
// queue or loop. Listings of queues and loops (summarize, the operator
// dashboard, legacy todo import) skip them.
export const RUNTIME_SUBSYSTEM_DIRS = new Set([
  'action-reservations', 'business-outcomes', 'control-plane', 'execution-ledger', 'goals', 'human-gates',
  'preparation-rounds', 'projects', 'quota', 'source-impact', 'source-impact-enrollments', 'verifications'
]);
export const runtimeQueueDir = (name) => !RUNTIME_SUBSYSTEM_DIRS.has(name);
