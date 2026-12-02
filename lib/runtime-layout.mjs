import { existsSync } from 'node:fs';
import path from 'node:path';

// Subdirectories of runtime/loops that belong to a subsystem rather than to a
// queue or loop. Listings of queues and loops (summarize, the operator
// dashboard, legacy todo import) skip them.
export const RUNTIME_SUBSYSTEM_DIRS = new Set([
  'action-reservations', 'business-outcomes', 'control-plane', 'execution-ledger', 'goals', 'human-gates',
  'preparation-rounds', 'projects', 'quota', 'source-impact', 'source-impact-enrollments', 'verifications'
]);
// A directory with a queue's inbox/ is a queue even when its name matches a
// subsystem: a user queue named, say, "goals" or "quota" (created before
// these names were set aside) must stay listed.
export const runtimeQueueDir = (name, loopsDir) =>
  !RUNTIME_SUBSYSTEM_DIRS.has(name) || (loopsDir !== undefined && existsSync(path.join(loopsDir, name, 'inbox')));
