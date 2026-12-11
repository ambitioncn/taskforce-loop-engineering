#!/usr/bin/env node
// Regression for the cp228 class of failure: an unrelated project's historical
// owner-only acknowledgement re-escalated into a current global blocker.
import { classifyBlockerScope, partitionBlockers, crossProjectDependencyClaim } from '../lib/blocker-scope.mjs';

const PROJECTS = [
  'openreel', 'openreel-production', 'openreel-libtv-parity', 'openreel-one-click-publishing',
  'loop-engineering-quota-runtime', 'taskforce-model-foundry'
];
// Evidence that exists on disk, as the real check would see it.
const EXISTING = new Set([
  'runtime/loops/projects/openreel-libtv-parity/evidence/dep/01-blocking-proof.json'
]);
const ctx = (projectId) => ({ projectId, projectIds: PROJECTS, evidenceExists: (p) => EXISTING.has(p) });

// The two real cp228 blockers, verbatim in shape.
const OWN_TERMINAL_GATE = {
  action: "Set openreel-production's terminal contract to accepted (declare this round's project terminal state reached).",
  required_authority: 'Owner terminal ratification of the amendment-60 terminal submission, which also closes or restates RELEASE-GATE-45.',
  authorization_state: 'missing', needed_when: 'now', materialize: true,
  evidence: ['runtime/loops/projects/openreel-production/evidence/amend60-round-terminal-closure-20261211/00-summary.md']
};
const FOREIGN_LIBTV_ACK = {
  action: 'Clear the pending reconciliation acknowledgement on openreel-libtv-parity for amendment sequences 55-59 (project-reconcile --project openreel-libtv-parity --no-change).',
  required_authority: 'Owner-only: core.mjs refuses --no-change to a loop worker by design; the owner runs the one command at a terminal.',
  authorization_state: 'missing', needed_when: 'now', materialize: true,
  evidence: ['runtime/loops/projects/openreel-libtv-parity/evidence/amend55-59-reconciliation-attestation-20261211/00-no-change-attestation.md']
};

let failures = 0;
const check = (name, actual, expected) => {
  const ok = Object.entries(expected).every(([key, value]) => JSON.stringify(actual?.[key]) === JSON.stringify(value));
  if (!ok) { failures += 1; console.log(`FAIL ${name}: got ${JSON.stringify({ verdict: actual?.verdict, scope: actual?.scope, requiresClarification: actual?.requiresClarification, code: actual?.code })}, want ${JSON.stringify(expected)}`); }
  else console.log(`ok   ${name} [${actual.scope}/${actual.verdict}]`);
};

// 1. cp228 itself: the foreign ack must be refused as a current blocker.
check('cp228 foreign libtv ack is mechanically rejected', classifyBlockerScope(FOREIGN_LIBTV_ACK, ctx('openreel-production')),
  { verdict: 'authoring_error', scope: 'foreign_project', code: 'foreign_project_blocker_without_dependency_evidence' });

// 2. The same checkpoint's real own-project owner gate must still block.
check('same-project owner gate still blocks', classifyBlockerScope(OWN_TERMINAL_GATE, ctx('openreel-production')),
  { verdict: 'current', scope: 'current_project' });

// 3. The libtv ack blocks the libtv task: it is that project's own gate.
check('foreign ack blocks its own project', classifyBlockerScope(FOREIGN_LIBTV_ACK, ctx('openreel-libtv-parity')),
  { verdict: 'current', scope: 'current_project' });

// 4. A real cross-project dependency with complete evidence still fails closed.
check('real cross-project dependency still blocks', classifyBlockerScope({
  ...FOREIGN_LIBTV_ACK,
  cross_project_dependency: {
    project: 'openreel-libtv-parity', item_id: 'LIBTV-12',
    blocks_current: 'openreel-production P2 publishing reuses the libtv parity manifest; it cannot ship until LIBTV-12 is accepted.',
    evidence: ['runtime/loops/projects/openreel-libtv-parity/evidence/dep/01-blocking-proof.json']
  }
}, ctx('openreel-production')), { verdict: 'current', scope: 'cross_project_dependency' });

// 5. A dependency claim without real evidence is refused, not believed.
check('incomplete dependency claim is refused', classifyBlockerScope({
  ...FOREIGN_LIBTV_ACK,
  cross_project_dependency: { project: 'openreel-libtv-parity', item_id: 'LIBTV-12', blocks_current: 'needed for publishing', evidence: ['runtime/loops/projects/openreel-libtv-parity/evidence/dep/missing.json'] }
}, ctx('openreel-production')), { verdict: 'authoring_error', scope: 'foreign_project', code: 'incomplete_cross_project_dependency' });

// 6. Ambiguous attribution fails closed and asks for a split.
check('mixed attribution fails closed', classifyBlockerScope({
  action: 'Owner ack for openreel-libtv-parity reconciliation and openreel-production terminal acceptance.',
  required_authority: 'Owner-only terminal command.', authorization_state: 'missing', needed_when: 'now', materialize: true
}, ctx('openreel-production')), { verdict: 'current', scope: 'ambiguous', requiresClarification: true, code: 'mixed_project_attribution' });

// 7. An unknown declared project fails closed.
check('unknown declared project fails closed', classifyBlockerScope({
  action: 'Owner ack.', required_authority: 'Owner-only.', authorization_state: 'missing', needed_when: 'now',
  scope: { project: 'some-project-that-does-not-exist' }
}, ctx('openreel-production')), { verdict: 'current', scope: 'ambiguous', requiresClarification: true, code: 'unknown_declared_project' });

// 8. Historical checkpoints: plain strings and project-less objects unchanged.
check('legacy plain-text blocker unchanged', classifyBlockerScope('Owner must confirm the release', ctx('openreel-production')),
  { verdict: 'current', scope: 'unstructured' });
check('global authority blocker unchanged', classifyBlockerScope({
  action: 'Publish taskforce-loop-engineering 0.16.21 to npm.', required_authority: 'Owner npm publish authorization.',
  authorization_state: 'missing', needed_when: 'now'
}, ctx('openreel-production')), { verdict: 'current', scope: 'global' });
check('task with no project binding unchanged', classifyBlockerScope(FOREIGN_LIBTV_ACK, { projectId: null, projectIds: PROJECTS }),
  { verdict: 'current', scope: 'unbound_task' });

// 9. The prefix trap: "openreel" must not swallow "openreel-libtv-parity".
check('longest project id wins', classifyBlockerScope(FOREIGN_LIBTV_ACK, ctx('openreel')),
  { verdict: 'authoring_error', scope: 'foreign_project' });

// 10. The whole cp228 checkpoint: one current blocker, one foreign todo.
const part = partitionBlockers([OWN_TERMINAL_GATE, FOREIGN_LIBTV_ACK], ctx('openreel-production'));
if (part.current.length !== 1 || part.current[0] !== OWN_TERMINAL_GATE || part.foreignTodos.length !== 1) {
  failures += 1; console.log(`FAIL cp228 partition: current=${part.current.length} foreignTodos=${part.foreignTodos.length}`);
} else console.log('ok   cp228 partition keeps 1 current blocker and 1 independent todo');

// 11. Empty / missing input.
for (const [name, input] of [['null', null], ['empty', []], ['undefined', undefined]]) {
  const out = partitionBlockers(input, ctx('openreel-production'));
  if (out.current.length || out.foreignTodos.length) { failures += 1; console.log(`FAIL empty input ${name}`); }
}
console.log('ok   empty and missing blocker lists are empty partitions');

// 12. Repeated classification is stable (no state carried between calls).
const first = JSON.stringify(classifyBlockerScope(FOREIGN_LIBTV_ACK, ctx('openreel-production')));
const second = JSON.stringify(classifyBlockerScope(FOREIGN_LIBTV_ACK, ctx('openreel-production')));
if (first !== second) { failures += 1; console.log('FAIL classification is not idempotent'); }
else console.log('ok   classification is idempotent');

// 13. The claim validator reports exactly what is missing.
const missing = crossProjectDependencyClaim({ cross_project_dependency: { project: 'openreel-libtv-parity' } }, { evidenceExists: () => false }).missing;
if (!missing.includes('cross_project_dependency.item_id|gate_id|action_ref') || !missing.some((m) => m.startsWith('cross_project_dependency.evidence'))) {
  failures += 1; console.log(`FAIL claim validator missing list: ${JSON.stringify(missing)}`);
} else console.log('ok   claim validator names each missing field');

console.log(failures === 0 ? '\nblocker-scope-self-test: PASS' : `\nblocker-scope-self-test: FAIL (${failures})`);
process.exit(failures === 0 ? 0 : 1);
