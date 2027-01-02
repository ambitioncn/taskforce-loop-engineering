# Taskforce Loop Engineering Architecture

## Core layout

`lib/core.mjs` is the public surface of the core and only re-exports. The code
lives in `lib/core/`, in layers. A part imports only parts from earlier layers,
or earlier ones in its own:

| Layer | Parts |
| --- | --- |
| Files and settings | `base`, `queue-files`, `queue-lock`, `config`, `project-store`, `evidence` |
| Records and judging | `contract`, `gate-store`, `queue-status`, `queue-store`, `judging`, `refresh` |
| Queue and conversation | `revision`, `queue-ops`, `amendments`, `human-input`, `notifications` |
| Projects and routing | `project`, `project-change`, `relay`, `project-plan`, `routing`, `progress` |
| Code tasks | `code-git`, `code-worktree`, `code-cleanup`, `code-task` |
| Running | `diagnostics`, `runner`, `code-run`, `scheduler` |

The commands live in `lib/cli/`, one file per area, and use the core through
`lib/core.mjs`. `bin/loop-engineering.mjs` only parses the arguments and picks a
command. To add one, write it in the file for its area, pick it in `bin/`, and
add it to `lib/cli/help.mjs` and its flags to `lib/cli/args.mjs`.

`scripts/core-layers-self-test.mjs` holds the exact order and the public names,
and fails on an import cycle, an upward import or a lost export. Add new code to
the part that owns the topic; use `git blame -C -C` to see past the move.

## P3 derived operator plane

`lib/operator-dashboard.mjs` is a one-way projection boundary above durable Loop artifacts. It reads P0 gate, P1 reservation, P2 control-plane, queue and project files and emits projection schema v1. It never calls their mutation functions and never serves raw artifacts. Live HTTP and static export share the same projection function, so the UI cannot become a source of truth.

Loop engineering wraps repeated agent work in a small, inspectable cycle:

```text
Trigger -> Load state -> Sense -> Choose -> Act/Check -> Verify -> Record -> Stop or schedule next run

## Parked waits and recovery

Human-Gate Lifecycle v2 stores both human-input and external-condition waits in
the existing `waiting/` queue directory. A v2 task has a `parked` envelope with
its wait kind, policy, reminder/escalation counters, authorization snapshot,
recovery proof hash, and exactly-once execution boundary. `queue-wait-tick`
writes one evidence artifact per notification sequence before another process
can advance that sequence; repeated or restarted ticks are throttled or observe
the existing evidence. The reminder counters are written back under the queue's
gate lock, and only while the task still waits on the same wait (a task
canceled or resumed during the send is left alone). A timeout parks and escalates—it is not task failure and
does not authorize action retry.

Recovery is a separate transition. `queue-wait-resume` requires an explicit
verified signal, hashes the signal into durable state, preserves authorization
and execution metadata, then, under the queue's gate lock, moves the task back
to `inbox/` and closes the human-input gates it waited on, so the next notify
pass does not park it again. Repeating resume after a crash returns
`already_resumed`, keeping the action boundary exactly once.
```

This package implements the conservative foundation of that idea for OpenClaw
and Codex-style agents:

- deterministic CLI runner, no hidden model call
- JSON loop specs
- local state and append-only run artifacts
- command, file, and structured JSON value checks
- circuit breaker for repeated failures
- generic queue runner for explicit task handoffs
- assisted code queues that isolate edits in git worktrees
- cron wrapper that stays silent on success and surfaces non-zero exits
- bundled skill that teaches agents when to use the loop workflow

Structured `json-value` checks use RFC 6901 pointers and preserve expected and
actual values in run evidence. The read-only `repair-plan` command turns failed
checks into review findings; it deliberately has no apply mode.

## Levels

- `L1`: report-only. May run read-only checks and write local run artifacts.
- `L2`: assisted action. May prepare local changes in isolated worktrees,
  run verification, and leave artifacts for human review.
- `L3`: unattended-capable. Intended for future explicit allowlists,
  verification budgets, human gates, and proven run history.

The loop-spec runner remains designed around `L1`. The queue runner supports a
bounded `L2` mode through `worktree.enabled`: it creates local worktrees and
records evidence, but it does not push, merge, delete worktrees, or perform
external writes.

## Dev / Acceptance Split

The next queue architecture for non-trivial tasks is a two-team loop:

```text
Task intake
  -> task contract
  -> acceptance plan + development plan
  -> development checkpoint
  -> acceptance review
  -> development revision
  -> final judge
  -> report / gate / apply
```

Development owns implementation and local evidence. Acceptance owns proof:
functional checks, regression checks, edge cases, negative tests, manual review,
and automation suggestions. The final judge is separate from both and verifies
that the result still matches the original task contract and risk gates.

The important artifact names are:

```text
task_contract.json
acceptance_plan.json
dev_plan.json
checkpoint_review.json
final_judgement.json
```

This model should fit on top of the current queue runner rather than replace
it. The queue still owns leases, preflight, active/done/failed state, and run
artifacts; the task subdirectory owns multi-round collaboration evidence.

`v0.4` starts with deterministic planning artifacts. `run-queue` writes
`runtime/loops/<queue>/tasks/<task_id>/task_contract.json`,
`acceptance_plan.json`, `dev_plan.json`, `checkpoints/`, and `reviews/` before
preflight and dispatch, then writes `final_judgement.json` after acceptance
review and `revision_request.json` when the final judgement needs another
development pass. It exposes the planning directories to the dispatcher as
`LOOP_TASK_CONTRACT_FILE`, `LOOP_ACCEPTANCE_PLAN_FILE`, `LOOP_DEV_PLAN_FILE`,
`LOOP_CHECKPOINTS_DIR`, and `LOOP_REVIEWS_DIR`, then records the contract path,
inferred risk level, human-gate flag, acceptance plan path, check counts, dev
plan path, planned checkpoint count, produced checkpoint files, and acceptance
review files, final judgement outcome, and revision request summary in the run
artifact. A completed dispatch whose acceptance review still needs changes is
marked `needs_revision` instead of completed, except an unfinished batch: when
the only open review is the run's own assigned checkpoint marked
`in_progress` (verification recorded, nothing failed or blocked), the task is
queued again for the same milestone, up to `retry.maxBatchContinuations` runs.

`queue-revision-next` turns a failed `needs_revision` task into a fresh queued
revision task using `revision_request.json`. It preserves the failed source
task and run artifacts, then embeds the revision goals and next checkpoint id
in the new task body.

`revisionPolicy` is checked at this handoff point so persistence does not become
mechanical repetition. The default policy allows up to 3 revision rounds and
blocks another next-round enqueue when two consecutive attempts have the same
revision-goal signature. Revision task bodies include anti-loop instructions
requiring the next agent to change diagnosis, tactic, evidence, or verification;
a human can still override the guard with `queue-revision-next --force`.

`queue-lineage` is the read-only attempt graph view. It can start from any task
in the chain and returns the root task id, current path, revision edges, known
attempts, checkpoint/review summaries, final judgement outcomes, and revision
request status. Every queue run artifact also embeds the same lineage summary
after the task is moved to its final state.

`queue-lineage-bundle` renders that attempt graph into a Markdown human review
bundle and JSON sidecar under `runtime/loops/<queue>/lineage-bundles/`. The
bundle is intended for handoff: it summarizes what changed in each round, why
acceptance failed, how the next round was requested, and whether the latest
round is ready for human review.

`queue-human-decision` is the explicit human gate. It records `approve`,
`request_changes`, or `reject` in
`runtime/loops/<queue>/tasks/<task_id>/human_review_decision.json`. When the
decision is `request_changes`, it also writes `human_revision_request.json`
with the human feedback converted into revision goals. `queue-revision-next`
can use that human request to create the next round, so mid-project feedback is
tracked as first-class lineage rather than lost in chat. The dispatcher also
receives `LOOP_HUMAN_REVIEW_DECISION_FILE` and
`LOOP_HUMAN_REVISION_REQUEST_FILE`, so long-running development agents can
poll for human feedback while the task is still active.

## Project Intake Layer

`project-intake` sits above the queue runner. Queue task intake turns one
already-scoped task into a task contract, acceptance plan, and development plan.
Project intake turns an unscoped project brief into the first queue-ready shape:

```text
human brief
  -> project spec
  -> conservative action policy
  -> queue config
  -> initial backlog
  -> existing queue runner / scheduler
```

Project specs live under:

```text
configs/loops/projects/<project>.json
```

Project artifacts live under:

```text
runtime/loops/projects/<project>/intake/
runtime/loops/projects/<project>/plans/
runtime/loops/projects/<project>/backlog/
runtime/loops/projects/<project>/status/
runtime/loops/projects/<project>/reports/
```

Conversation-facing integrations use a deterministic provenance layer:

```text
source message
  -> route-message (status | execute | direct)
  -> status: summarize only
  -> execute: enqueue with source metadata and model_assessed risk
  -> queue terminal state
  -> queue-terminal-notify
  -> source conversation

checkpoint marked blocked / needs_human_input
  -> queue-human-input-notify

The OpenClaw installer generates a channel-neutral notifier. It uses the
recorded task source with `openclaw message send` after each wrapper tick, so a
later terminal state or human gate can return to the originating conversation.
Notification ledgers keep retries idempotent, and missing channel/target data
fails closed rather than guessing a recipient.
  -> waiting_for_human gate + source-bound prompt
  -> correlated `LOOP <gate-id> <input>` reply
  -> queue-human-input-resolve
  -> response ledger + blocked task requeue
```

The router owns intent and provenance, not topic-level safety classification.
Concrete action assessment belongs to the planner/executor and their applicable
authorization policy. Terminal delivery is idempotent per task/status and can
be recovered by rescanning the queue.

## Goal-directed execution

A queue dispatcher should treat an attempt failure as evidence, not as proof
that the task goal failed. Goal-oriented controllers use this state machine:

```text
goal -> plan -> attempt -> verify/diagnose
                    ^             |
                    |-- replan <---|
```

The diagnoser emits one of `goal_achieved`, `retry_same_strategy`,
`change_strategy`, `investigate`, `waiting_for_human`, or `goal_unreachable`.
Only achieved, proven unreachable, or a concrete human-input gate closes the
online exploration loop. Budget exhaustion becomes `exploration_exhausted`,
which remains actionable rather than being collapsed into a generic failure.
Every changed strategy carries a normalized fingerprint so repeated plans can
trip a bounded breaker.

The intake layer is deterministic and conservative. It classifies the brief
into a project type, chooses a template, writes deliverables, acceptance
criteria, risk gates, checks, assumptions, and a first backlog. It only stops
for blocking questions; non-blocking uncertainty becomes explicit assumptions
so the project can start with safe defaults. It does not enqueue or execute
work by itself.

`project-plan` is the solidification step. It writes the project config, creates
or updates the queue config, writes the initial backlog artifact, and refreshes
the human-readable project plan. Code-oriented projects use code worktree
queues. Research, content, operations, QA, knowledge-base, infra-audit, and
assistant workflows use standard artifact queues.

`project-status` gives a read-only project-level view across queues. It
aggregates queue counts, the initial backlog artifact, the latest intake
artifact, and simple attention reasons. It intentionally delegates detailed
execution state to existing queue commands such as `queue-status`,
`code-task-status`, `code-task-dashboard`, and `summarize`.

## Queue Runner

`v0.2.0` added a durable queue for explicit loop-managed task handoffs:

```bash
loop-engineering enqueue \
  --queue agent-tasks \
  --title "Check target app logs" \
  --task "Inspect the latest logs and summarize blockers."
```

```bash
loop-engineering run-queue \
  --queue agent-tasks \
  --preflight-config configs/loops/workspace-health.json \
  --dispatcher "node scripts/dispatch-task.mjs" \
  --timeout-ms 1800000
```

`run-queue-drain` is available for explicit batch and daemon workflows. It
repeatedly invokes the single-task runner until the inbox is empty or the
bounded `--max-tasks` limit is reached. Conversation-facing integrations run one
task per tick, and a new explicit loop request queues behind the active task.
Only an explicit replacement (`走 loop：替换当前任务：…` or `Use Loop
Engineering: Replace current loop: …`) supersedes the active task of the same
conversation. The router then writes `supersede_request.json`, links the replacement with
`supersedesTaskId`, and the runner stops the old dispatcher process group or
stops at the next planning/preflight checkpoint. The old task reaches the
auditable `superseded` state before the replacement acquires the queue lock.
An explicit continuation such as `继续当前 loop，补充要求：…` follows a separate
amendment path. It does not enqueue or cancel anything. The router appends a
versioned amendment artifact, updates all three planning artifacts, and exposes
the live amendment file to the existing dispatcher session. Checkpoints record
the applied amendment version so acceptance can prove the supplement was used.

The conversation adapter also supplies a live progress notifier, returned to
the task's recorded source. By default it sends the task's start, a question
that needs a person, a supersede, and every 30 minutes (`progressSummaryIntervalMs`)
a summary of the period's runs and checkpoint updates; the period carries over
between continuation runs. `progressDetail: true` restores the step-by-step
milestones (including a five-minute dispatch heartbeat and each checkpoint a
run writes). Per-task notification ledgers make delivery idempotent and
auditable.

The dispatcher is deliberately external to the package. It receives task data
through environment variables such as `LOOP_TASK_BODY`, `LOOP_TASK_FILE`, and
`LOOP_RUN_ID`, so each workspace can decide how to hand off work without baking
private machine paths or credentials into public templates.

Queue command execution uses an isolated process group. When a dispatcher,
preflight, or verification command times out, the runner sends SIGTERM and then
SIGKILL to the whole process group so child processes do not survive the failed
run. This matters for device and instrumentation work where a shell wrapper may
spawn long-lived `adb`, `frida`, `tcpdump`, or proxy processes.

A runner that is killed outright (SIGKILL, out of memory) cannot do that. It
therefore records each worker it starts in the task's `workers/` folder, and
the next runner stops that worker and its process group before it runs the task
again. Canceling the task stops it too. It only stops a process it can tell apart from an unrelated one with the
same pid, so not on Windows, on another host or in another container. Work a
dispatcher hands to another service, or to a process that left its group, is not
stopped either; use action reservations for effects that must not happen twice.

Dispatcher retry is also failure-aware. The queue `retry` config can list
`requiresHumanActionPatterns`; matching output marks the run
`needs_human_input` and stops retry. Defaults cover common device authorization,
permission, and explicit human-approval blockers, including
`INSTALL_FAILED_USER_RESTRICTED`. These states are treated as blocked human
gates rather than development failures, so `queue-revision-next` does not turn a
phone permission prompt into repeated automated attempts.

Recoverable model-runtime failures use a separate path. Transcript-compaction
timeouts, command timeouts, selected transport failures, and rate limits are
classified as `runtime_interrupted`; they do not create a development revision
request or invalidate accepted checkpoints. The same task returns to `inbox/`
with an incremented session generation, so the workspace dispatcher creates a
fresh worker session and resumes from the durable contract, amendments,
checkpoints, and reviews. `retry.runtimeRecoveryMaxAttempts` bounds automatic
recovery before the task becomes `runtime_blocked`; the scheduler then retries
it after a cooldown (`retry.runtimeBlockedRetryDelaysMs`, 30 minutes then 2
hours) before it waits for a person, unless a person decides on it first. Long project sessions also
rotate proactively after `retry.sessionMaxTicks` successful continuation ticks
(default 10), preventing transcript growth from becoming project state.

A continuing task ends in one of two ways. The worker marks it complete,
following the `completion_rules` in the development plan: next action
`complete` for a scoped task, `project_completion: {"status": "accepted"}` for
a project. Or the runner hands it to a human review (`ready_for_human_review`):
after `retry.maxIdleContinuations` continuations in a row that change no
files (default 3; 0 turns it off), which stops a worker that has nothing left
to do from re-running its tests every tick. In a git checkout the change is
measured (HEAD plus the status, size and mtime of changed and untracked paths
outside `runtime/`, before and after the worker turn); elsewhere only claimed
`files_changed` entries that exist outside `runtime/` count. A project waiting
on an authorization needed now stops as blocked instead, and its gate is
raised. A project that keeps changing files continues without limit, unless
`retry.maxProjectContinuations` sets how many continuations it may run between
reviews (off by default). A checkpoint whose next action asks for a human
review stops the task for that review; free-text terminal next actions such as
`None`, `no further action` or `无` do not reopen a finished task. A gate left
open on an older milestone is settled when a later checkpoint records the same
action as authorized with an `authority_ref`; a checkpoint that merely stops
listing it does not.

## Code Worktree Queue

`v0.3.0` adds assisted code queues:

```bash
loop-engineering code-queue-init --queue code-tasks
loop-engineering enqueue --queue code-tasks --title "Fix parser" --task "Patch the parser and run tests."
loop-engineering run-queue --config configs/loops/queues/code-tasks.json
```

When `worktree.enabled` is true, the runner:

1. Runs the optional preflight loop in the main workspace.
2. Creates `git worktree add -b <branch> <path> HEAD`.
3. Runs the dispatcher with cwd set to the worktree.
4. Runs configured `verifyCommands`.
5. Records branch, worktree path, verification results, git status, diff
   summaries, and untracked files in the run artifact.

This keeps code-changing work reviewable without giving the loop authority to
ship changes.

`v0.3.1` adds read-only worktree artifact inspection:

```bash
loop-engineering code-worktree-list --queue code-tasks
loop-engineering code-worktree-inspect --queue code-tasks --task-id <id>
```

These commands summarize the recorded branch, path, dirty state, verification
status, diff summaries, and untracked files. They do not remove worktrees or
change git state.

`v0.3.2` adds read-only patch review:

```bash
loop-engineering code-worktree-diff --queue code-tasks --task-id <id>
loop-engineering code-worktree-diff --queue code-tasks --run-id <id> --json
```

The command resolves the recorded worktree path from the run artifact, keeps it
inside the workspace root, and prints `git diff --stat HEAD`, `git diff
--name-status HEAD`, `git diff --binary HEAD`, and untracked file names. It
does not checkout, stage, commit, push, merge, delete, or modify queue state.

`v0.3.3` adds durable patch export artifacts:

```bash
loop-engineering code-worktree-export --queue code-tasks --task-id <id>
loop-engineering code-worktree-export --queue code-tasks --run-id <id> --output review.patch --json
```

The command writes a patch file plus JSON manifest for the recorded worktree.
By default the files go under `runtime/loops/<queue>/patches/`, and existing
exports are not overwritten unless `--force` is set. This gives humans and
follow-up tools a stable review artifact while still avoiding checkout, stage,
commit, push, merge, deletion, or queue-state changes.

## Artifacts

Loop specs store state and runs under the target workspace:

```text
runtime/loops/<loop_id>/state.json
runtime/loops/<loop_id>/runs/*.json
```

Queue runs use:

```text
runtime/loops/<queue>/inbox/
runtime/loops/<queue>/active/
runtime/loops/<queue>/done/
runtime/loops/<queue>/failed/
runtime/loops/<queue>/canceled/
runtime/loops/<queue>/runs/
runtime/loops/<queue>/worktrees/
```

Run artifacts are meant to be compact evidence, not raw logs. Long-term memory
or external summaries should keep only distilled facts, such as recurring
failure signatures, accepted human gates, or a loop's current health status.

## Cron Pattern

Install the package globally, then run one tick from cron or a scheduler:

```bash
LOOP_WORKDIR=/path/to/workspace \
  run-loop-cron.sh configs/loops/workspace-health.json
```

Set `LOOP_ALERT_COMMAND` to a command (arguments allowed) if your environment
should send an alert when the runner exits non-zero or the config cannot be
read; the message is appended as one final argument.

## Adaptive Queue Scheduler

`queue-scheduler-tick` adds a durable cadence layer for queue runners without
turning the package into a resident daemon:

```bash
loop-engineering queue-scheduler-tick --config configs/loops/queues/agent-tasks.json
```

The command treats 10 minutes as the bootstrap interval, then records
`runtime/loops/<queue>/scheduler/state.json` with the latest queue status,
outcome group, current interval, reasons, and `nextRunAt`. External schedulers
can wake it frequently; the tick itself decides whether the queue is due.

Cadence changes are outcome-driven:

- successful work with more queued tasks speeds up toward `minInterval`
- empty queues back off toward `maxInterval`
- failures back off
- human gates back off harder than ordinary failures
- long runs force the next interval above the observed duration

Queue config can set strategy bounds such as `initialInterval`, `minInterval`,
`maxInterval`, factors, and jitter. These are guardrails, not a fixed interval;
the persisted scheduler state owns the live cadence.
# Action Reservation Contract

Side-effect adapters use a shared durable state machine:

`reserved -> claimed -> settled` or `reserved/claimed -> released`.

A claim whose lease expires transitions to `unknown`; it cannot be claimed
again until authoritative reconciliation reports `accepted` or `not_accepted`.
Atomic per-key mutation, monotonic fencing tokens, immutable request and
authorization fingerprints, and terminal evidence make replay across restart,
revision, resume, and concurrent workers logically exactly once. Physical
exactly-once behavior still requires the upstream provider to honor the same
idempotency key or expose a read-only outcome lookup; absent that, the action
stays unknown rather than risking a duplicate.
