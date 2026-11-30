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
Existing checkpoints are not edited or retrospectively enrolled. Malformed configured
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
