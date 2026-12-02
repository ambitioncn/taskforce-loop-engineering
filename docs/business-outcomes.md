# Stable business outcomes (opt-in)

Checkpoint structure, nonempty verification prose, test totals and renamed milestones
are not independent evidence of a usable product result. This optional layer separates
operator-owned business conditions from worker plans, runs a registered checker, and
binds actual execution and output to the checkpoint before the ordinary acceptance
review. It does not replace that review or any human, external, production or budget gate.

## Enrollment and scope

Create `configs/loops/outcomes/<task-id>.json` only after the operator has selected the
business scope. This is a persistent project configuration, not generated from worker
`risks` or `next_action`. For example:

```json
{
  "task_id": "example-task",
  "mode": "enforce",
  "baseline_sequence": 12,
  "max_consecutive_support": 2,
  "source_refs": {
    "terminal": "docs/completion.json",
    "backlog": "docs/backlog.json",
    "increment": "docs/additional-acceptance.json"
  },
  "inputs": ["src", "package.json", "package-lock.json"],
  "batches": [{
    "id": "printable-labels",
    "kind": "business",
    "before": "Staff cannot print a usable label",
    "after": "Staff generate, download and read a label",
    "criteria": ["labels.download", "labels.readable"],
    "steps": [{
      "id": "independent-result",
      "script": "checks/labels.mjs",
      "script_sha256": "REPLACE_WITH_ACTUAL_SHA256_OF_CHECKER",
      "argv": ["$NODE", "checks/labels.mjs"],
      "cwd": ".",
      "timeout_ms": 120000
    }]
  }]
}
```

`shadow` (or omitted mode) allows explicit checker execution without enrolling core
acceptance. `enforce` opts new checkpoints above `baseline_sequence` into the gate.
Existing checkpoints are not edited or retrospectively enrolled. Under `enforce`, a
ready checkpoint needs a nonnegative integer `sequence`; ready checkpoints already on
disk without one when enforcement starts stay accepted (grandfathered by content hash;
a claim of project completion still needs the original scope accepted). That snapshot
is taken only by a review with no worker in flight (a run's pre-dispatch review or
`queue-acceptance-refresh`), and a run under `shadow` or with no policy ends the
enforcement epoch, so switching back to `enforce` keeps what was accepted meanwhile.
Change the mode between runs: a run whose policy changed during the worker turn
(including one appearing) ends `verify_failed` with `business_outcome_policy_changed`
and the next run uses the new policy. Malformed configured
policies fail, rather than silently opting out. Declared input paths and scripts must
resolve inside the workspace. Include all relevant source, lockfiles, build controls,
checker helpers and fixture inputs: this is an explicit dependency declaration, not
automatic hermetic dependency discovery. `$NODE` resolves to the runner's executable.
Commands use argv, never shell interpolation. Script hashes are operator registration;
changing the checker requires reviewing and registering its new digest.

`terminal` and `backlog` are required; `increment` is optional. The ledger projects
original terminal unmet conditions/blockers, required nonterminal backlog items, and
increment acceptance items. It never redirects an existing project `acceptanceLedger`
to this smaller list. Sources use the existing JSON shapes: `terminalState.accepted`,
`unmet`, `blockers`, `unresolved_inputs`; backlog `items`/`tasks` with id/status/required;
and increment `acceptance` with id/status. Other schemas need an explicit adapter,
not an inferred empty completion contract. A local verified criterion is not client or
production approval. The original project terminal judgement remains authoritative.

## Checker protocol and actual receipts

A registered script writes JSON to `LOOP_OUTCOME_OUTPUT` and nonempty artifacts inside
`LOOP_OUTCOME_DIR`, for example:

```js
await writeFile(process.env.LOOP_OUTCOME_DIR + '/render.txt', actualResult);
await writeFile(process.env.LOOP_OUTCOME_OUTPUT, JSON.stringify({
  checks: {'labels.download': true, 'labels.readable': true},
  artifacts: ['render.txt']
}));
```

The checker must actually inspect the user operation/produced artifact. For a PDF,
magic bytes, page count and nonwhite pixels alone do not prove readable content;
use an independent renderer and an operator-reviewed fixture/baseline as appropriate.
Project-specific APIs, images, fonts and visual baselines are **not** shipped here.
A deliberately weak checker remains weak: this cooperative control cannot invent
product semantics or replace independent review.

Use `loop-engineering-outcomes verify TASK BATCH` for worker self-check and
`loop-engineering-outcomes status TASK BATCH` for current validity. The actual runner
captures resolved argv, executable/runtime, exit code, signal, timeout, source modes
and content digests, checker digest, and artifact hashes. Printed `EXIT=0`, a zero
exit without the registered checks/artifacts, modified inputs, or changed policy are
not accepted. `prepare: true` steps are included in source stability checks; do not rebase changed inputs after a private build. Build into private
receipt output when another verifier may be reading a shared dist. Avoid concurrent
shared-build mutation.

## Core acceptance and finite continuation

`run-queue` selects the first unfinished registered batch from **accepted** checkpoints.
Every new checkpoint binds `delivery: {batch_id, kind}` and retains the selected batch
across truthful `in_progress` handoffs. Batch IDs and criteria are stable business
identities, not milestone names. Duplicate accepted snapshots of one batch do not
advance selection again. After two consecutive support closures (configurable),
further support work requires operator replanning; a registered business batch can
still proceed. Exhausted contracts require replanning from the original full scope,
not recursive expansion of the last checkpoint's optional risks.

After a completed worker returns a ready checkpoint, core forces an independent
execution even if the worker self-check cache is green. Acceptance proof binds the
actual checkpoint bytes, run ID and resulting receipt. Read-only acceptance refresh
never executes commands and cannot promote a self-check into runner proof. Renaming
or editing the checkpoint invalidates its proof. Existing tasks without enrollment
retain their previous review path. Custom dispatchers should consume
`LOOP_BUSINESS_OUTCOME_INSTRUCTIONS`/`LOOP_BUSINESS_BATCH_JSON`; generated OpenClaw
and Hermes dispatchers receive the business instructions.

The existing project-progress/retry rules remain in place. Selection and result checks
do not raise budgets, reset retries, rewrite source amendments, clear historical failures,
or resolve human gates. Relative one-turn repair instructions should be retired when
their phase finishes, rather than replayed on every business batch.

## Long checks that outlive the worker/tool call

Optionally register `configs/loops/verifications/<task-id>.json`:

```json
{
  "task_id": "example-task",
  "batches": ["printable-labels"],
  "cwd": ".",
  "script": "checks/full-suite.mjs",
  "script_sha256": "REPLACE_WITH_ACTUAL_SHA256_OF_CHECKER",
  "inputs": ["src", "checks", "dist", "package-lock.json"],
  "source_inputs": ["src", "checks", "package-lock.json"],
  "prepare_argv": ["npm", "run", "build"],
  "argv": ["$NODE", "checks/full-suite.mjs"],
  "criteria": ["suite.full"],
  "unset_env": ["PROJECT_TEST_FILTER"],
  "timeout_ms": 1800000
}
```

The checker writes `{checks: {'suite.full': true}, artifacts: ['report.json']}` to
`LOOP_VERIFICATION_OUTPUT`, with artifacts in `LOOP_VERIFICATION_DIR`. It is responsible
for asserting expected coverage and failing filtered/partial runs, not just successful
subsets. Explicitly remove the relevant project's filter variables via `unset_env`.
Optional `env` contains ordinary nonsecret values; do not put credentials in policies
or receipts. Runner-owned output variables cannot be overridden by that field.

`loop-engineering-verification start TASK` explicitly creates a **finite transient
systemd user unit**, separate from the worker's cgroup. It is never started by install,
import, or a status query. Review/authorize host persistence as usual before invoking
start. Without a functioning Linux user manager it fails; there is no silent fallback
to a foreground tool, nohup, or setsid. `status TASK` is read-only: exit 0 means a fresh
pass, exit 2 means still running (not passed), and exit 1 means missing/failed/stale.
Start reuses a live named unit or fresh passed receipt. A short launch lock prevents
duplicate concurrent launches; after an interrupted launch inspect `launch.lock` and
actual units before removing the stale lock. Handoffs retain its exact receipt/unit,
never kill it or restart from zero just to fit a fresh worker turn.

The unit checks source stability across optional bounded preparation, snapshots inputs, executes the suite,
and captures the actual child exit. Its receipt is reusable only with unchanged
policy/input/artifact digests and all registered checks true. A ready checkpoint for
that batch also requires the passed receipt. Historical receipt files remain intact.

## Limits and rollback

This is same-user reliability, **not a hostile same-UID security boundary**. Workers
with filesystem access could modify config, runner code, receipts or external state;
registration pins and post-run checks catch cooperative mistakes, not an adversarial
OS user. It is not the bubblewrap isolated-verification backend. There is no OCR,
production approval, automatic full dependency capture, or guarantee against all drift.
Only explicitly enrolled tasks/batches/checkers are covered. No timers, accounts,
models, paid services or background agents are added by this feature's installation.

### Trust boundary: receipts and acceptance proofs are not signed

Receipts (`runtime/loops/business-outcomes/<task>/receipts/.../receipt.json`) and
acceptance proofs (`runtime/loops/business-outcomes/<task>/acceptance/<checkpoint-sha>.json`)
are plain, self-describing JSON. The acceptance gate checks that they agree with each
other, with the checkpoint bytes and run ID, with the pinned registration and with the
artifact hashes they list; it does not check who wrote them. Anything that can write
those directories can therefore write a receipt and a matching proof for a
`ready_for_acceptance` checkpoint (including one that names another run ID) without
the runner having executed the checker. The same holds for supervised verification
receipts and source-impact records.

So the guarantee holds only while the dispatched worker, and anything it starts, does
**not** write to:

- `runtime/loops/business-outcomes/` (receipts, ledger, acceptance proofs);
- `runtime/loops/verifications/` (supervised long-check receipts and units);
- `runtime/loops/source-impact/` and `runtime/loops/source-impact-enrollments/`;
- `configs/loops/outcomes/` and `configs/loops/verifications/` (operator policy), the
  registered checker scripts, and the installed runner/package code.

In the default same-user setup the worker can write all of these; the instructions
tell it not to, and the runner's post-dispatch re-execution, policy pins and digest
checks catch cooperative mistakes (a stale self-check, an edited checker, a changed
input), not a worker that deliberately forges files. If you need the receipts to stand
against the worker, run the worker as a different OS user (or in a sandbox) that has
no write access to the paths above, or review receipts out of band; a signing scheme
with an operator key kept outside the workspace is not implemented. The runner does
not try to detect files rewritten after it wrote them: the gate also runs in later
runs and read-only acceptance refreshes, where no record of what the runner wrote is
available, and a worker can write before the runner does, so such a check would not
close the gap.

Every step needs a relative `cwd` inside the workspace. Enforcement does not support
worktree queues: verification, input digests and source impact read the main
workspace, so an enrolled task on a worktree queue stops with `needs_human_input`
(`business_outcome_unsupported`) before dispatch. Source-impact changes are recorded
after every dispatched run, including failed, interrupted and timed-out ones and runs
where the runner itself fails after dispatch, so a later revert does not drop the
full-suite obligation. Scopes are also observed after each dispatch attempt and saved
before any retry starts, so an edit made by one attempt and reverted by a retry inside
the same run still counts, even if the runner stops before the run finishes. An accepted checkpoint's proof is
bound to its batch registration and checkpoint bytes; adding shared `inputs` or
`source_refs` while replanning does not revoke batches that were already accepted,
but editing a batch's own registration does.

To unenroll, wait for a safe worker boundary, preserve configs/receipts and restore the
operator-reviewed prior policy. Do not disable a pinned policy mid-turn. Keep the
original full-scope contract, backlog, source/amendments, checkpoints and reviews.

## Exhausted batch registration is an operator replan, not a failed worker

If every enrolled batch has been accepted, or the consecutive-support budget is
reached, queue execution enters `needs_human_input` with classification
`business_replan_required`. No child was dispatched, so it must not fabricate a
failed development attempt, consume a retry, erase accepted reviews, or claim that
the original project is complete. The reason explicitly asks for operator selection
from the unchanged original business scope, not a new risk-driven support milestone.
The existing human-input notification/gate lifecycle remains responsible for delivery.

At a safe boundary, the operator can register the next source-reviewed business flow
and independent result contract in the same policy, preserving all prior batch IDs,
receipts, task identity, original scope and real external blockers. Project adapters
may implement a bounded approved successor catalog; this generic package does not
invent successor requirements or automatically trust worker-authored checkers.


For suites that deliberately regenerate declared build outputs, `source_inputs` is an
explicit nonempty subset of `inputs` that must remain unchanged during preparation;
it defaults to all inputs. The checker script is always included. Generated output
paths may be excluded from this source subset, but remain bound by the suite's full
post-build input snapshot and artifact digests. A source change during preparation
fails before any suite is run. Private outcome preparation must not modify declared
source inputs; put generated output in its receipt directory instead.

## Source-impact obligations and stable milestone identity

Optional `verification_scopes` registers **operator-selected** source roots and the
existing full-suite verification task for each side. It contains no generated command:

```json
"verification_scopes": {
  "console": {
    "inputs": ["packages/console/src"],
    "verification_task_id": "example-console-full"
  },
  "client": {
    "inputs": ["packages/client/src"],
    "verification_task_id": "example-client-full"
  }
}
```

Each referenced `configs/loops/verifications/<verification_task_id>.json` must be
operator-registered and its `inputs` must cover that scope. A fresh receipt for an
unrelated source tree cannot satisfy it. The ordinary full-suite batch gate remains
in force; scope receipts are additional obligations, never a replacement.

Core snapshots these source roots before dispatch and binds the runner-owned record
under `runtime/loops/source-impact/<task>/<batch>.json`. A changed side requires its
full suite even if the original batch omitted it. Obligations are monotonic for that
batch: source reversion, a later turn, or a failed worker does not erase them. Workers
receive `LOOP_SOURCE_IMPACT_JSON`. Missing/running/failed/stale or disabled suites do
not pass. Referenced suite-policy hashes are captured before dispatch; replacing a
scope suite during the worker turn cannot turn that turn into a pass. Changes to an enrolled scope mapping require explicit operator migration;
silently resetting the baseline or deleting enrollment is not supported. First
enrollment also writes `runtime/loops/source-impact-enrollments/<task>/<batch>.json`;
if the record later disappears, the next run fails closed instead of taking a new
baseline from already-edited sources. An operator re-baselines by reviewing the
sources and removing that marker. The core
records changes at the normal post-dispatch boundary before independent checking.
As with the existing receipts, this is cooperative same-user reliability, not a
security sandbox against a hostile process with filesystem ownership.

A batch may declare `milestone_id`. Distinct registered batches cannot reuse that ID;
use `source_batch` to reference a shared original section instead. The worker must
preserve the registered identity in checkpoints. A committed development plan has one
entry per stable milestone: revisions update that entry and retain checkpoint files
and explicit revision links, rather than appending aliases as more required business
units. Enrolled plans with duplicate milestone identities fail closed; operators must
reconcile those aliases while retaining the complete backlog and historical evidence.
This change does not rewrite existing plans or retrospectively approve old work.

## Bounded preparation failure handoff (adapter opt-in)

The generic engine already owns finite technical runtime recovery. An adapter that
prepares a contract should not label exhausted *technical* checker/reviewer attempts
as `requires human action`. The exported `preparation-round` helper binds attempts to
`taskId`, trusted runner `runId`, stable `businessId`, `sourceDigest` and a finite cap
(default two). Claims are file-mutex protected. An exhausted round can be marked
deferred with its exact critique; the same bound round cannot replay consumed attempts.
The next engine dispatch gets a new bound round; the adapter must carry the same
business and concrete critique forward, not select a new risks/meta-test task.

Adapters may emit `PREPARATION_DEFERRED_MARKER` with a **nonzero actual process exit**
and explicitly enroll that marker in `retry.recoverableRuntimePatterns` with category
`contract_preparation` and `nonZeroOnly: true`. Keep existing default patterns when
merging a custom list. The helper does not emit, dispatch, requeue, clear counters,
increase budgets, or implement an automatic planner. Engine recovery limits still
apply; exhaustion ends at `runtime_blocked`. A successful exit quoting the marker is
not a deferral, and actual authorization/provider/human gates take precedence. Never
convert genuine authority errors or a failed business test into a preparation marker.
Critique persistence is not verification success or project progress.

## Repeated terminal events on a durable task

A durable task can recover and later stop in the same terminal state. Terminal
notification deduplication is scoped to the task, terminal status and stable run
identity, not to the task's entire lifetime. Without a run identity, a recorded
terminal timestamp is used; old tasks without either remain legacy singletons.
Repeated polling of the same terminal event does not send another notice. A new
run that stops in the same state gets its own receipt. A failed send or a dry run
must not be recorded as successful delivery.

Existing task/status-only notification receipts are preserved. A successful old
receipt is respected when it demonstrably covers the current terminal event;
an older receipt cannot suppress a later stop. Runtime-blocked notices describe
the current runtime judgement rather than presenting an older accepted business
checkpoint as the result of the failure. This changes notification bookkeeping,
not task acceptance, human gates, recovery caps, budgets or scheduler policy.

Regression coverage: `node scripts/terminal-notification-events-self-test.mjs`
(included in `npm test`) exercises repeated stops, same-event deduplication,
legacy compatibility, failed-send retries, dry runs, source routing and failure
message context. This is local receipt/delivery-command coverage, not a claim of
exactly-once transport across process crashes or proof that a human read a notice.
