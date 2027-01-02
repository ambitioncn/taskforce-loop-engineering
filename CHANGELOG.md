# Changelog

## 0.16.53 - 2027-01-02

- New experimental `test-session` command for trusted local projects on Linux: after one sudo authentication in your terminal, an agent can run a fixed Python test repeatedly within limits on rounds and time, offline, in an isolated systemd unit. Only the files you list can change between rounds; dependencies, including a pinned Chrome, are mounted read-only. A private audit records the SHA256 of every file each round ran. Passing a session does not accept or approve a task. See `docs/test-session.md`.

## 0.16.52 - 2027-01-02

- Refreshing a finished task no longer sends it back when its item was first rejected and then accepted through another task's submission. Refreshing a task that was sent back this way completes it again.

## 0.16.51 - 2027-01-01

- OpenClaw scope example: a broad task can wait for the independent reviews of the items it submitted (`review_wait`), and worktree paths match the runner's for task ids that end in a hyphen.
- `doctor` and `queue-status` say why a project does not go on with its next item after an approval (`relay_waits_for_approval`): the setting is off, the approval was forced, the task has required files, and so on. They said nothing before.

## 0.16.50 - 2027-01-01

- A project can set `relayAfterQueueApproval: true` to start its next local item after a person approved the task of an independently accepted one. Off by default.
- The first revision of a local-only project item that asks for nothing new no longer waits for a person. The item itself did not either.

## 0.16.49 - 2026-12-31

- The worker's checkpoint preflight also reports a claimed file that did not change and verification that is not a record of successful checks, which acceptance rejects. Workers can fix these before they return instead of in another round.
- Acceptance rejects a submission when the workspace snapshot its worker checked against was changed or removed during the run.
- In a work folder too large to observe (over 5,000 files or 32 MiB; in git, that many changed files or 128 MiB), acceptance checks each claimed file. It used to reject every submission that claimed one, which no revision could fix.
- Isolated verification no longer fails now and then when a background process is killed at the end of the command. A file call it was in is audited by the path it named; an undeclared input is still rejected.

## 0.16.48 - 2026-12-30

- Feishu messages with escaped underscores and periods in an identifier (`ops\_test`) are recognized, not only escaped hyphens: answers to questions, project item decisions, replies to change proposals, and the project name of a new change request. The text after the identifier is kept as sent.
- When a runner is killed outright, the next one stops the worker it left running before it runs the task again. Both workers used to finish the task. Canceling the task stops that worker too. See the limits in `docs/architecture.md`.
- `queue-revision-apply-plan` takes only the title and body from the plan file. Edited fields could skip the revision limits without `--force`, or claim a project item that needs no review. A plan that `--from-review` finds blocked is skipped with the reason.
- A request to maintain the tool ("Upgrade Loop Engineering") is handled directly. Installed instructions no longer tell assistants to add an execution prefix just because a message names Loop. Run the installer again to update them.
- Verification that reports `not ok` within a line fails, except with `# TODO` or `# SKIP`. "fail closed" in a summary where everything passed is no longer read as a failure. Finished tasks are judged again by these rules when their acceptance is refreshed.
- Workers get the exact `project-item-submit` command for their item, with queue and task id. Reviews and change drafts are told to report no changed files and to put unapproved release scope in risks.
- `<queue>.local.json` is not listed as a queue of its own next to `<queue>.json`.

## 0.16.47 - 2026-12-30

- `bin/loop-engineering.mjs` now only picks the command. The commands moved to `lib/cli/`, one file per area, without changes: flags, output and exit codes are the same.
- `queue-revision-ci-bootstrap` without `--json` prints its report. It wrote its files and then failed with `reviewOutput is not defined`.
- `queue-revision-apply-plan` works out the risk level again from the source task. Editing the risk fields of a saved plan could skip the review by a person. A plan whose text was changed is judged by its whole text and never below its source task; a plan without a source task is judged by its text alone.

## 0.16.46 - 2026-12-30

- A revision keeps the risk level of the task it revises instead of being judged by its generated text, which says "fix" and "change" for every task. Revisions of low-risk tasks added with `enqueue` no longer all wait for a person. A new title or body, amendments and a reviewer's comments can still raise the level, and so can a high-risk action in a strategy. Revisions already queued are judged as before. Tasks from chat were not affected.
- Lineage bundles list the checks a review did not pass, instead of "no summary". The dashboard timeline shows them as text instead of `[object Object]`.

## 0.16.45 - 2026-12-30

- `lib/core.mjs` is now a short file that re-exports the parts in `lib/core/`. Code was moved without changes: commands, files, exports and behavior are the same. A new check keeps the parts in layers without import cycles.
- The OpenClaw scope example pins the CLI and every module under `lib/` for releases after 0.16.44, and stops if one is changed, missing or added. `node examples/openclaw-scope/pin.mjs` records a release's hashes. Earlier entries are unchanged.
- The example finds the core code it adapts in `lib/core.mjs` or in parts under `lib/core/`.

## 0.16.44 - 2026-12-29

- Feishu replies work when rich text escapes the hyphens in their identifiers: decisions on project items (`LOOP ITEM`), answers to questions (`LOOP <gate-id>`) and replies to change proposals (`LOOP CR`). Answers and reasons are kept as sent, and conversation checks still apply. The OpenClaw scope example finds the right queue for them.
- Work added while a queue waits out an empty-queue backoff runs on the next scheduler tick. Backoff after failures and human gates, pauses and usage limits still hold.

## 0.16.43 - 2026-12-28

- The optional [OpenClaw scope example](https://github.com/ambitioncn/taskforce-loop-engineering/tree/v0.16.43/examples/openclaw-scope) can run registered nested Git projects in worktrees pinned to a reviewed commit. Drift in one project stops that project only.
- It can verify those projects with digest-pinned temporary offline npm inputs, and schedule a bounded number of delayed revisions for eligible conversation tasks when `revisionPolicy` is enabled. Offline mode is not a sandbox.
- File digests in the example no longer depend on the system locale. Finish outstanding runs before updating its scripts.
- The default CLI, runtime and queue format are unchanged.

## 0.16.42 - 2026-12-28

- The risk check on directly enqueued tasks matches whole words and their inflections instead of any substring. "List the skills" is no longer read as "kill", nor "latest logs" as "test".
- It also recognizes requests it used to miss, in English and Chinese, such as wiping or overwriting data, contacting customers, spending money, pushing to a shared branch, changing account access and stopping services. These tasks now wait for human review after the run.
- The check remains a word-based hint. Queues that must always end in review can set `"requiresHumanGate": true`, which is now documented. Tasks from chat are still assessed by the agent.
- Existing contracts, approvals and held tasks are unchanged. A task that runs again is assessed by the new rules.
- The release workflow checks the exact npm archive it publishes against the file hashes bundled with the OpenClaw scope example, and stops before tagging if one is missing or stale.

## 0.16.41 - 2026-12-26

- Document installation consent, user-level scheduling, Dashboard exposure, retained data and rollback in the [Skill security guide](https://github.com/ambitioncn/taskforce-loop-engineering/blob/v0.16.41/skills/taskforce-loop-engineering/references/security.md).
- Add npm integrity and provenance checks, repair a link outside the Skill bundle and clarify that handoff limits preserve project history.
- Verify packaged documentation and installation safeguards in CI. Register the unchanged CLI and core digests for the optional OpenClaw example. Runtime logic is unchanged.

## 0.16.40 - 2026-12-26

- Ship the opt-in [OpenClaw scope example](https://github.com/ambitioncn/taskforce-loop-engineering/tree/v0.16.40/examples/openclaw-scope) with consistent project routing for `./projects/`, relative and absolute paths.
- Enforce the 1 MiB checkpoint limit during review and prevent mismatched task, run or checkpoint identities from opening human input requests.
- Verify the extension against npm versions 0.16.38 and 0.16.39 and the packed 0.16.40 release. The default CLI and queue format are unchanged.

## 0.16.39 - 2026-12-22

- Added opt-in [execution scope review](https://github.com/ambitioncn/taskforce-loop-engineering/blob/v0.16.39/REVIEW-HOST.md#pre-execution-scope-opt-in-host-v1) for local-only items. Scope reviews leave formal acceptance and human gates unchanged.
- Added a [protected reviewer library](https://github.com/ambitioncn/taskforce-loop-engineering/blob/v0.16.39/docs/review-identity-provider.md) with mutual TLS identities, isolated sessions and single-use review receipts. Deployment requires a trusted host.
- Persisted scope sequences across failed submissions and added recovery after the host releases an expired reservation. Cleanup continues when an individual release fails. Workspace paths can contain spaces.

## 0.16.38 - 2026-12-22

- Batch continuations require fresh evidence under the assigned checkpoint. After a missing or misbound submission, a manual requeue or authorization reply cannot complete the next dispatch using old evidence, even if the earlier worker exited with an error.
- The runner checks task and run ownership before raising authorization requests from a failed handoff. Workers that omit `loop_run_id` remain supported.
- Authorization notifications and replies use the runner's assignment and reviewed file. Missing, repeated or incorrect checkpoint IDs no longer reopen answered requests or suppress a later request.

## 0.16.37 - 2026-12-21

- Added opt-in independent review through a trusted Linux host. Read the [deployment guide](https://github.com/ambitioncn/taskforce-loop-engineering/blob/v0.16.37/REVIEW-HOST.md) before enabling it. The deployment supplies the adapter.
- Chat and the scheduler reject invalid review policies and require matching host approval for completed prerequisites and the final item.
- Turning off relay on a file-backed project keeps its progress and acceptance record. Replanning with the same legacy backlog field preserves valid host approvals.
- Recovery advice now identifies the developer task and queue needed for protected resubmission.

## 0.16.36 - 2026-12-20

- Clarified that Apache-2.0 covers the npm CLI and MIT-0 covers the instructions and reference documents distributed through ClawHub. Both licenses remain unchanged.
- Updated the installation examples to pin 0.16.36. This release contains no runtime changes.

## 0.16.35 - 2026-12-20

- Shared verification plans can pin task-independent suites and reuse passing results when inputs, policies and artifacts still match. Concurrent consumers share each launch and wait on their own receipt.
- Acceptance validates the business outcome, task verification and all required source scopes together. A superseded pass cannot be combined with a later success from another check.
- Native launches stage complete receipts before publication. An explicit retry can recover an interrupted index update while preserving history and rejecting rollbacks.
- Before upgrading, back up the complete verification history. Multiple legacy attempts without a history binding require manual review. See [upgrade steps](https://github.com/ambitioncn/taskforce-loop-engineering/blob/v0.16.35/MIGRATING.md#verification-history-and-acceptance).

## 0.16.34 - 2026-12-20

- Chat requests now append to the queue by default. Use an explicit replacement request to supersede eligible work in the same conversation. Retried messages recover the original request without creating duplicate tasks or change drafts.
- Acceptance refresh preserves review requirements, pending authorizations and external waits. A human reply and verified recovery can arrive in either order. Authorization receipts must identify the matching action and authority.
- Approval receipts record SHA-256 digests for explicitly required files in the current delivery workspace. Changing the contents requires fresh review. Rewriting identical bytes preserves approval. Older approvals for named files need one new review if they lack file digests.
- Saved revision plans recheck live evidence before enqueueing. Regenerate an outdated plan if a revision is still needed. Batch application skips stale plans and reports the reason.
- Verification rejects failed TAP results, nonzero exit codes with leading zeros and contradictory failure summaries. Checkpoints acknowledge the exact amendment version they applied.
- Upgrade notes and regression coverage are in [#120](https://github.com/ambitioncn/taskforce-loop-engineering/pull/120), [#123](https://github.com/ambitioncn/taskforce-loop-engineering/pull/123) and [#124](https://github.com/ambitioncn/taskforce-loop-engineering/pull/124).

## 0.16.33 - 2026-12-17

- OpenClaw workers:
  - Context use is read from OpenClaw's explicit prompt telemetry (`lastCallUsage.contextUsage.promptTokens`, or `agentMeta.promptTokens`) when present, because newer versions may report whole-run counters in the other `lastCallUsage` fields. Older envelopes keep the `input + cacheRead` reading, and a value above the window still counts as a full context, so the session rotates.
  - A turn that ends with an empty successful envelope and leaves nothing behind (no checkpoint written during the turn, no context handoff) is reported with a structured `incomplete_turn` trailer. The runner recovers it in a fresh session instead of judging an empty run. A checkpoint written as the schema says, under its assigned id or any other name, counts as work. A human-action word elsewhere in the output does not turn this into a person's gate, and a queue's own `recoverableRuntimePatterns` list still reads the structured `incomplete_turn` trailers (`"kind": "incomplete_turn"`, `"livenessState": "abandoned"`), in the dispatcher's full-output scan as well; an empty custom list therefore no longer turns those off.
  - When a task has answered or waiting questions, the worker prompt sorts them by round (by when an answer was taken up, against the task's last run that finished its turn; a run whose worker was cut off by an interruption, a runner stop or a lost lease did not, a run stopped after its worker ended the turn did, unless that exit was itself an interrupted turn as the runner judged it on the full output, and so did a context handoff): answered for this round (act on them within their stated scope), answered in earlier rounds (already used; don't ask again or reuse a single-use or expired approval), and still waiting. The note is in the prompt's language and is only a reading aid; the answers stay authoritative. Reinstall the OpenClaw integration to get it.

## 0.16.32 - 2026-12-16

- Change requests: a client's new or changed requirement goes through one flow instead of hand edits to the PRD, the backlog and the acceptance record.
  - **Request:** `走 loop：需求变更 <project>：<what changes>` in the project's conversation (or `project-change --project <p> --request "..."`) creates a change record `CR-NNN`. It also queues one drafting task. The task reads the request, the PRD, the backlog and the acceptance record, and writes a proposal file in its own runtime folder, changing no project file. The drafting task is registered for the change (only that task gets its low-risk contract) and is not bound to the project. The request never replaces the conversation's running work.
  - **Proposal:** what the change adds, modifies and drops; the new PRD text (`prdFile` in the project config names the PRD, otherwise the proposal names an existing Markdown or text document); and the items a task is working on that the change affects. The drafting task's summary shows it in the conversation; `project-change --id CR-NNN --show` prints it from the file, with the PRD lines added and removed.
  - **Answer:** from the requesting conversation only, reply `LOOP CR <project>:CR-NNN confirm` (or 确认), `revise <what to change>` (修改), `cancel` (取消) or `show` (查看). At an interactive terminal, use `project-change --id CR-NNN --confirm`.
  - **Confirmation is checked.** A proposal that breaks the rules is refused with the reasons:
    - modifying or dropping an item that is already done (a change to a finished item is a new item that depends on it);
    - changing an item's status or its auto-run or human-gate flags (drop it and add a new one);
    - new items with existing ids, unknown dependencies, or flags that are neither local work nor work for a person;
    - a PRD file outside the project documents.
  - **Applying:** on confirmation, tasks working on affected items receive the change as an amendment at once. The files change when none of the project's queues has a running task: right away, or at the next scheduler tick, never under a worker that may write the same files.
    - The runner, not a worker, makes the edits: new items appended, modified fields set, dropped items marked `cancelled`, unmet lists updated, and the PRD replaced with a change-log line.
    - The previous files are backed up under `runtime/loops/projects/<p>/changes/CR-NNN-backup/`.
    - The amendments the change sent are reconciled; another conversation's pending amendment is left for its own reconcile.
    - A proposal changed after confirmation, or one the project no longer fits, is not applied: the change is marked `failed`, with the reason.
  - Further checks:
    - A loop worker cannot request, confirm, revise or cancel a change.
    - A proposal that drops an item that a remaining item still depends on is refused.
    - Without `prdFile`, only a document named as a PRD (`prd`, `requirement` or `需求` in its path) can be rewritten, never an agent's instruction file.
    - A change request needs a colon after the keyword (or after the project name), so "需求变更后，……" is an ordinary request.
    - An apply that stops part-way is restored from its backups and applied again.
    - From confirmation to apply, relay starts nothing for the project: no relay item, no rework of an item sent back by its review, and "continue the project" answers `project_change_pending`. At confirmation, a dropped item's queued or running task is stopped, and a modified item's task gets its new wording as an amendment. At apply, a dropped item's task queued in the meantime is canceled. Relay then carries on from the project's last task before the change.
    - A change request from a chat whose queue is not the project's uses the project's queue.
    - `LOOP CR` replies accept a full-width colon and a lower-case id.
    - An empty change request is answered instead of being routed as a broad task.
    - `requirements*.txt` is never taken for a PRD.
    - A proposal entry that is not an object is reported as a problem instead of breaking `show`.
    - A PRD is checked where the write lands, through any link: it is refused when it leads outside the workspace or into `configs/`/`runtime/`, or is a hard link.
    - Canceling a confirmed change undoes what the confirmation did:
      - a dropped item's stopped task is requeued, unless its item was meanwhile cancelled, completed or given other work (`notResumed`);
      - the tasks that got the change and have not finished (failed and stopped ones, and their revisions) receive an amendment withdrawing it;
      - a task that already finished with the change's wording is listed under `finishedWithChange` in the reply and in `--show`, for a person to check;
      - its amendments are reconciled as needing no change;
      - a part-applied change's files are restored from its backups, only where a file still holds what the backup or the apply wrote (the apply records the digest it plans to write); with a backup missing or a file changed since, nothing is restored, no task is touched and the files are listed (`filesNotRestored`). A crashed apply's retry uses the same check. The PRD and restored files are replaced atomically, so a crash never leaves a file matching neither digest; a linked PRD or backlog stays a link (its target is replaced), a file keeps its mode, and a retry removes temporary files a killed apply left (only this code's own `.change-<pid>-<uuid>.tmp` names, only regular files).
    - Relay and doctor treat a `cancelled` backlog row as no work (`cancelled`), not as an unfinished item.
    - A task stopped because its item was dropped says so in its notice.
    - An apply error is recorded on the change and reported (doctor `change_pending_apply`, project-status `change_apply_blocked`); so is a change confirmed more than six hours ago that still waits for idle queues.
    - A part-applied change whose backups are missing is marked failed instead of retrying forever.
    - An apply that fails before writing anything undoes the confirmation at once (a dropped item's stopped task runs again, its amendments are withdrawn), so the item does not stall. Canceling a failed change undoes it if that has not happened yet.
    - Amendments sent or withdrawn by the project's resolved change requests (applied, or canceled or failed with the confirmation fully undone) count as the change requests' own when reconciling, so two changes do not leave the project waiting for a manual reconcile. A change still waiting to apply, or left part-written, keeps its amendments pending.
    - A task stopped by a change cannot be requeued by hand while a change holding it, or dropping its item, is still confirmed or applying (it would run on an item about to be dropped); canceling a change that holds the stopped task requeues it, and after canceling one that only drops the item, the task can be requeued by hand. Canceling one of two changes that drop the same item hands the stopped task to the other (`dropped_by_pending_change`).
    - The backlog, and a completion record the change rewrites, are refused when they lead outside the workspace; a PRD that is, or sits under, a link that leads nowhere is refused.
    - Requeuing a task stopped by a change (by hand, or by the undo) drops its `dropped_by_change_*` marker under the queue's gate lock, so it is ordinary work again. Relay does not carry on from a task of an item that is now `cancelled`, nor from a stopped one still in `canceled/`.
    - `project-change --cancel` and `--show` print the restarted, not restarted, withdrawn and not-told tasks in text output too.
    - A chat "continue" naming a cancelled item says it is cancelled (`已取消`).
  - `project-status` lists change requests. doctor reports `change_awaiting_confirmation`, `change_draft_failed` and `change_failed`.

## 0.16.31 - 2026-12-15

- Freeze submitted evidence into fresh fsynced read-only files before creating the independent review. Record sourcePath for provenance; review only the frozen bytes and SHA-256. Subsequent source/checkpoint edits do not change an existing submission.
- Replacements retain all prior evidence and cancel obsolete queued/waiting reviews, including evidence_changed reviews.
  - The previous review is canceled only once the new submission is recorded.
  - A replacement that fails at any step (unreadable evidence, the request or review task not written) leaves the previous submission and its review as they were, and removes the failed submission's frozen copies and any review task it queued.
- Legacy submissions retain original-path hash validation. Snapshot tampering/missing files, changed criteria and authority gates still fail closed.
- A frozen copy keeps the evidence file's name when it fits. A long or multi-byte name (over 120 bytes) is stored as a short hash with its extension instead of failing with a name-too-long error; `sourcePath` keeps the original name.
- Wake the exact current source-bound auto-local independent review at the absolute minimum interval rather than inheriting old human/idle backoff; owner, stale/mismatched reviews do not accelerate.
- Regression coverage includes self-referential checkpoint edits, deleted sources, snapshot tampering/deletion, legacy records, replacement failure, concurrency and invalidated waiting reviews.

## 0.16.30 - 2026-12-15

- Recover an otherwise verified local item that omitted independent submission with one same-task submission-only closeout. Preserve source routing, checkpoints and retry/revision budgets; never approve the item or silently replace an existing review.
- Give exact native local relay and submission-closeout tasks a minimum-interval wakeup instead of inheriting empty-queue backoff. Keep external, owner, amendment and real-failure boundaries intact.
- The submission-only instruction is for the closeout run itself.
  - The closeout is recorded as used once its run really ends; a run that was only interrupted or held by a usage limit does not use it up. From then on the task's later runs get the ordinary plan.
  - The same happens when a person requeues or amends the task after the closeout was queued, including a requeue of the running task.
  - The runner's own retries keep the instruction: recovery after a crash or stop, a retry after an interruption, a retry after a usage limit.
- Both additions fail open: a record they cannot read (an item removed from the backlog, an edited or broken project config, a missing judgement or checkpoint) leaves relay and the scheduler cadence as they were, instead of stopping the queue's scheduler or the project's relay.
- Add closeout, anti-replay, authority-boundary and non-sliding cadence regressions. Native 0.16.29 review rework remains unchanged.

## 0.16.29 - 2026-12-14

- Tasks bound to a backlog item finish their item, not the parent project:
  - A parent project still in progress no longer keeps a finished item's task running. Before, a worker reporting the project `in_progress` requeued the same item again and again. An item whose newest checkpoint is in progress and names more work for it keeps running. Only an unambiguous move-on means the item is done, even when the checkpoint lists project risks:
    - backlog wording as the whole next action ("Continue with the next backlog item", "进入下一个条目");
    - a next action that is nothing but a move to another item of the backlog ("Move on to R-03", "Start R-03", "下一步：R-03").

    Anything else is more work on this item: "the next task in R-02", "下一项", "wait for R-03 before finishing", "before the next backlog item, finish the tests", "fix UTF-8 handling". When unsure the item keeps running, and stops for a person if it makes no progress, rather than being closed.
  - The task contract records its project and item.
  - Its plan shows only that item's rejection reasons, and explains how to submit and close the item without approving the project.
- In a project that uses item review, a bound task must submit its item: until it does, it ends `needs_revision` with the submit command, instead of an idle project continuation.
  - What counts as using item review: the project config's `"itemReview": "required"`; or, with the setting unset, any existing item review record; or, with `"optional"`, a review record of that item.
  - A submission counts when it is for that item and comes from one of: that task; an earlier round it revises (a revision has a new id, and its plan tells it to resubmit with `--replace` only if it changed the work); or a person after the task was queued. Acceptance refresh reads the recorded submission.
  - A backlog row marked completed or done without an accepted review can still be submitted, so that it gets the review it never had.
  - Projects that never used item review complete an accepted item as before and relay on.
- Relay status reconciliation, relay and "continue the project" never pass an item whose independent review is pending, rejected, waiting for the owner, stale or unreadable, even when its backlog row already says `completed`. Items that depend on it wait too.
  - An item waiting for its review or the owner is not started again (`under_review`).
  - An item its review sent back (rejected, evidence changed, resubmit required) is started again by relay, so the next run fixes it, even when its row says completed or in progress. A row a person set otherwise (cancelled, deferred, blocked) is left alone.
    - It restarts only after a task for it finished and was reviewed. Not while one is going, and not when its latest task failed or a person stopped it: that is the person's call, and doctor reports the item as `has_task`. A revision round of the item's task counts as one of its tasks.
    - It restarts up to three tasks for the item in its relay queue; after that it waits for a person (`needs_person`).
    - The scheduler notices review verdicts, including ones recorded from another queue.
  - An accepted review does not by itself make an item done: its backlog row does.
  - In a project that uses item review (as above), an item whose latest task ended without finishing (no submission) is not done for the items that depend on it until its review accepts it, even if its row was marked completed.
  - When relay stops for a person, doctor's `relay_stalled` says what to do:
    - for the owner's decision, or an item rejected too many times: the `project-item-decide` command;
    - for an item sent back for changed evidence or resubmission: resubmit it with `--replace`;
    - for an item whose latest task failed or was stopped: revise it or submit the item.

    Otherwise (for example, status reconciliation off) it gives the setup command as before.
  - A bound task told that its item already has someone else's submission is asked to submit its own with `--replace`.
- Added native-run, acceptance-refresh, authorization and review-before-relay regressions to the default check chain.

## 0.16.28 - 2026-12-13

- New projects advance item by item by default. `project-plan` now writes the backlog as the project's backlog file (`runtime/loops/projects/<project>/backlog/initial.json`, named by `backlogSource`, with no embedded copy to drift from it) with each template item ready for relay (local only, `autoRun`, each depending on the one before), an in-progress acceptance ledger (`runtime/loops/projects/<project>/acceptance-ledger.json`), an autostart project queue and `relayStatusReconciliation`. It prints the message that starts the first item from the conversation that should hear about the project (`走 loop：继续项目 <project>`). A rerun with `--force` keeps what the project relies on: the backlog file, history and acceptance record its config names (and the files themselves, which hold its progress), and relay itself for a project that relays, even with an intake made before relay planning. If no item of a kept backlog can start, it says so instead of printing the start message. `project-intake --no-relay` plans the previous way.
- `loop-engineering project-relay-setup --project <name> [--queue <name>] [--backlog <file>] [--apply]` switches an existing project to relay. Without `--apply` it only reports:
  - what it would change: the backlog file (an embedded backlog is exported to the project's backlog file; `--backlog` switches to another and keeps the previous one as `historyBacklog`), an acceptance ledger when the project has no acceptance record, autostart on the queue, and status reconciliation;
  - which items relay could start now and why each other one waits;
  - the project's queued or running tasks that no item is bound to.

  It does not change an existing acceptance record: one that is not in progress (or says the project is accepted) is reported as a problem and nothing is written. A project with several queues needs `--queue`. With `--apply` it backs the project config up before writing; a rerun with nothing to change writes nothing.
  - A project whose embedded backlog differs from the file `project-plan` wrote is not switched until a person decides which is right.
- Drafting a relay backlog from one that was not written for relay:
  - `project-relay-setup --draft-backlog --apply` queues one task that reads the current backlog and the drafting rules (written to `runtime/loops/projects/<name>/relay-draft-rules.md`) and writes `relay-backlog.draft.json` in its own runtime folder, changing no project file. It is announced in the conversation given by the `--source-*` flags.
  - The task is registered for the project (`runtime/loops/projects/<name>/relay-draft.json`). Only the registered task, matched by id and text, gets its low-risk contract, whatever words the project's name or paths contain. One draft task runs per project at a time, on any queue.
  - `--use-draft` shows which drafted items could start. With `--apply` it copies the draft next to the current backlog as `relay-backlog.json` and switches to it, keeping the old backlog as `historyBacklog`.
  - A draft is switched to once. A differing existing copy (such as the backlog relay already records progress in) is replaced only with `--force`, after a backup.
  - A person reviews the draft between the two steps; nothing switches on its own.
- `doctor` and `queue-status` warn about projects that do not advance item by item:
  - `relay_off`: the project has no relay set up;
  - `relay_stalled`: relay is on, but no backlog item can start and nothing of the project is queued or running (with each waiting item's reason);
  - `unbound_project_task`: tasks bound to no backlog item are working on the project.

  Projects planned with `--no-relay` get no warnings.

  Each warning gives the command or the chat message that fixes it. Accepted projects are not reported.

- Human gates name the backlog items they are about more precisely:
  - **Which mentions count as gated.** Only the checkpoint's listed ids, and items its blockers, deferred gates and milestone name. An item named only in `next_action` is where the work goes next and stays available as safe work: counting it as gated could stop a project for a future authorization while that item was the safe next step.
  - **Items in the backlog file are found too.** Items are looked up in the gate's own project, in its embedded backlog and its backlog files (the project's `backlogSource` and the checkpoint's own `backlog_source`). A gate of a backlog-file project used to name no items, so it was never closed because its item left the backlog.
  - **File ids must look like identifiers.** An id from a file counts only when it does, with a letter and a digit or separator, such as `PAY-01`. Numbers and plain words (`2`, `tests`) in ordinary sentences are not taken for items.
  - **Another project's items are not attached.** An item of another project named in passing is not attached, so the gate is not closed as out of scope. A gate rebound to another project takes that project's items.
  - **Unchanged:** how the project is recognised, and the gate's contract, which stays the project config as written. Backlog files are read only for a checkpoint that names something, and only the gate project's.
  - **Numeric ids.** A gated item with a numeric id is now excluded from the safe-work check as intended (gate ids are strings).

### Upgrading

- Nothing changes for existing projects until `project-relay-setup --apply` is run for them. After upgrading each machine, run `loop-engineering doctor` (or `project-relay-setup` without `--apply`) to see which projects are not set up yet.

## 0.16.27 - 2026-12-13

- Optional worker temporary-storage preflight: `scripts/worker-temp-health.py` (Python 3 with `sqlite3`) writes and fsyncs 1 MiB, commits and reads back a SQLite WAL transaction in the temp directory and removes only its own probe directory, failing on `EDQUOT`, `ENOSPC`, fsync or SQLite errors, so a per-user tmpfs quota that `df` does not show stops a run before a worker session is paid for. Use it as a command check in the queue's existing `preflightConfig`, with a first-failure breaker (see the README); nothing enables it automatically. When the worker runs in another process (an OpenClaw agent runs in its gateway), point `--temp-root` at that process's temp directory. `npm run check` now also needs Python 3.

## 0.16.26 - 2026-12-12

- "Continue the project" from a conversation, in a project whose backlog relay runs on the queue (autostart, a backlog file and an in-progress acceptance ledger) and with a full conversation source, starts the next backlog item relay would start (or the item the message names, by id or title) as a task bound to that item, so it relays on when accepted and is not a broad task. If only this conversation's own broad tasks for the project are going (and the request may replace work, as chat integrations route it), they are stopped and the item takes over, with a notice saying so; another task of the project going leaves things as they are (a task waiting for an answer is pointed to); when no item can start, the reply says why, item by item. Only the request itself counts: a message with anything more ("continue the project, deploy", "继续项目，停下", a question) is routed as before. The documented order forms ("走 loop …", "Use Loop Engineering to …") are recognised. Without a project name, the queue's one relay project is meant when the message says "project" or names an item. A conversation and the scheduler start items one at a time per project (a per-project lock, under which the scheduler re-checks the queue is idle). Detection reads only the backlog, so an unreadable or moving task file never breaks routing.
- Auto-relay project tasks from a conversation (where relay can carry the project on: an in-progress acceptance ledger and a full source; the Hermes and WorkBuddy wrappers now send a message id) that repeatedly hand off without a backlog item binding now stop early with an actionable `handoff_scope_required` reason (three allowed handoffs by default). Bound tasks and projects without auto-relay are unchanged; no item is automatically accepted. Queue-local configuration can set `retry.maxUnboundProjectHandoffs`, and diagnostic snapshots report handoff counts and structural warnings (the unbound warning only for projects whose relay runs on the queue; item review tasks are never counted as unbound). Most such tasks came from a conversation saying "continue the project"; that request now starts a bound item instead (above). The bundled skill explains bounded item review, source-pinned verification and safe recovery.
- Project auto-relay now recovers a narrowly verified `needs_revision` task when its independent local item review is accepted, its accepted evidence hashes still match, a substantive checkpoint passed, and only the known doctor/submission auxiliary JSON files were mistakenly reviewed as checkpoints. Real failed checkpoints, canceled tasks, human gates and unaccepted items still stop the chain. The bundled skill instructs workers to keep auxiliary JSON outside `checkpoints/`.

### Upgrading

- Hermes and WorkBuddy: rerun the installer (or `loop-engineering-<platform>-manage --action upgrade`) to regenerate the wrapper; the doctor reports the old one as outdated. The new wrapper sends a message id with each routed message, so the source is complete: "continue the project" can then start a backlog item, project relay carries Hermes and WorkBuddy tasks on for the first time, and the unbound-handoff limit applies to their broad project tasks as to OpenClaw's. Until then, those messages route as broad tasks, as before.

## 0.16.25 - 2026-12-12

- Continuation progress is measured by content, not modification times: in a git checkout, HEAD plus the content of changed and untracked files; with operator-configured `progress.paths` (queue config or `<queue>.local.json`), a bounded snapshot of those paths; elsewhere a small bounded snapshot used for claimed files. Touching a file or re-recording evidence is not progress; a newly accepted, previously observed milestone is. An observation that cannot complete is unknown and the run goes ahead; a claimed file it cannot see (ignored output, another or nested repository) counts as before when modified during the run. Configured paths that cannot be observed make the queue take no task (`progress_unobservable`, reported to the scheduler as a failure with its reason) instead of failing tasks; with worktrees, the first task whose paths exceed their limits fails and pauses the queue, and its notice says so. The worker sees the observed folder as `LOOP_WORK_ROOT` (`LOOP_ROOT` stays the workspace root).
- `files_changed`: the worker's preflight asks for exact existing file paths (or deletions the runner observed); acceptance review fails malformed entries and annotated paths, and does not count a plain path that does not resolve.
- Registered native supervised verification: an unfinished checkpoint may declare `verification_wait: {receipt}`; while the receipt is running with its original deadline, unchanged inputs and an active unit, the task waits without starting a worker and other tasks run (receipts now record their source inputs at launch, so a running suite can be waited on, including one whose build step rewrites built inputs; drains and `run-queue` report `verification_wait`). It never counts as acceptance or extends a deadline.
- Claude Code worker: a 403 from the API is reported as rejected access (a person checks the account), not as an expired login.

## 0.16.24 - 2026-12-11

- Context handoffs: workers write the handoff with a checked writer (`scripts/context-handoff.mjs --draft <draft.json> --write`) that fills the fixed identity fields and `reason: context_budget`, verifies the checkpoint binding (a relative checkpoint path resolves from the workspace root, as in the runner, not from the worker's directory; dispatchers now receive `LOOP_ROOT` in every mode, not only with worktrees), verification and the 16 KiB bound, and publishes atomically; `--check` is read-only. The prompt's command carries the run's IDs and paths, so it also works for an OpenClaw agent (whose tools do not see the runner's environment); if it cannot run at all, the worker writes the schema directly and the runner validates it as before. A handoff that stops for a person (blockers, uncertain external actions via `--external-pending`, a blocked checkpoint) needs no new verification. Running local tests belong in `remaining`/`evidence`/`nextAction`, never `pendingActions`.
- An invalid handoff, a handoff without new progress and the handoff limit are reported with their own cause and the exact field or checkpoint error, instead of "recoverable runtime interruption retries were exhausted".
- `revision_coverage` structure (null/omitted, or a nonempty array of `{checkpoint_id, checkpoint_sha256, resolution, verification}`) is checked by `checkpoint-preflight` and by the single-checkpoint review, so prose there no longer looks accepted until the final judgement rejects it; the final judgement says what is wrong. Only a checkpoint that would otherwise be accepted is turned back for this; an in-progress or phase record keeps its status. The preflight also checks this run's task ID, that the checkpoint ID is the assigned one or the record's own file name, and that the milestone ID is assigned or planned (a project worker may repair or rewrite a planned milestone), when the plan file is readable; an unreadable plan skips only that check.

## 0.16.23 - 2026-12-11

- Skill: the "Persistent Changes Require Explicit User Consent" section now states plainly that the skill itself runs nothing, lists what a confirmed install adds for each integration (OpenClaw, Hermes, WorkBuddy) in one table, what the recurring job does, what an install never does (no `sudo`, no system-wide services, no public listener, no stored credentials), the opt-in extras (`--enable-linger`, Tailnet Dashboard, Claude Code worker), and how to pause, stop or uninstall each one.

## 0.16.22 - 2026-12-11

### Claude Code worker (OpenClaw)
- `loop-engineering-openclaw-install --worker-runtime claude-code --claude-bin <path> [--claude-model <model>]` runs tasks with Claude Code while OpenClaw keeps routing, notifications and gates. The plan, manifest and queue config record the runtime; upgrades keep it; `--worker-runtime openclaw` switches back. The dispatcher path is unchanged.
- Claude runs non-interactively (prompt on stdin, stream JSON, no session persistence, no permission bypass). Only its tools (Read, Edit, Write, Glob, Grep, Bash) are offered, so a denied permission is a real refusal and stops the task for a person; only the operator's user settings load (a workspace's `.claude/settings*.json` hooks and permissions are ignored). Exit 0 alone is not success: an error result or oversized output fails the run; the last result counts (a background command can start another turn), and stray non-JSON lines are ignored. A provider overload or outage (`api_error_status` 529, 500, 502, 503), rate limit (429) or usage limit (an error result after a rejected rate-limit event), with current message texts as a fallback, is a runtime interruption (quick recoveries, then cooldown retries); routine rate-limit events and other API errors (a bad model, max turns) are not. A usage limit does not lift with a quick retry: the task waits for the limit's reset time (`resetsAt`, else an hour) and retries just after it, and the whole queue holds until then (`queue-status` shows `providerHoldUntil`; scheduler ticks, kicks and runs take no task; at most a day; the scheduler heartbeat still moves, so the doctor does not report it missing; `queue-resume` ends it early, also for the task that hit the limit) so other tasks do not hit the same limit. Only the Claude worker's structured report starts a hold (a plain-text "usage limit" in another runtime's output does not), and usage-limit waits (up to 6 in a row) do not use the outage retry budget (a reset more than a day but at most 8 days away, such as a weekly limit, is checked again each day, up to 8 times, without using up the waits, and the notice gives the real reset time; `queue-requeue` starts a fresh count and ends the queue hold that task started; a notice says when the reset time was not reported and the retry time is an estimate). The provider message texts are matched for every runtime: on the default OpenClaw runtime too, a failed run whose output names an overload, rate limit or usage limit is now a runtime interruption (recovered, then cooldown retries) rather than a failure; only the Claude worker's report waits for a reset. A stop's cause label describes that stop only (an earlier usage limit no longer labels a later handoff stop). `loop-engineering-openclaw-smoke` takes `--claude-bin` for its doctor. An expired or missing Claude login, or a missing or non-executable Claude program, stops the task for a person with what to do; a missing or non-executable program also pauses the queue so the other tasks wait, and the notice says so (`queue-resume` after the fix, then requeue; `queue-requeue` and routed requests show a pause's reason). Only the Claude worker's own summary line (runtime `claude-code`) is read for these signals, not other output that names the same fields. Two timing-dependent self-tests (checkpoint summaries, route review) no longer race the disk. A refused tool is named in the run's output (for example `Bash(git push …)`), and a single oversized stream event no longer fails a finished run. The cooldown and stop notices say why the worker was interrupted (usage limit, overload, timeout, …). A permission refused in an earlier turn still stops the task for a person when a later turn ends well. Context use is reported as unknown rather than guessed. Bash is not sandboxed: gates rest on the instructions and Loop Engineering's acceptance and integrity checks, as with an OpenClaw agent.
- The doctor checks the queue/manifest runtime, that the dispatcher is what the install wrote and runs the recorded Claude program and model (a dispatcher from another package version is a warning, as for OpenClaw), and that Claude Code answers and is logged in. For the default OpenClaw worker the generated dispatcher is byte-for-byte what 0.16.21 wrote. The Claude program the manifest records (workspace data a worker can edit) runs only when it is the `claude` on `PATH` or named with `--claude-bin`, for the doctor, the installer and `openclaw-manage --action upgrade` alike; the doctor's printed upgrade command includes it.

## 0.16.21 - 2026-12-10

From the first diagnostic snapshot of a long task: much of 13 days went to re-sending every earlier checkpoint as a progress message after each run (fixed in 0.16.20), and one stall waited 44 hours for a person after quick runtime recoveries ran out.

**Upgrading:** pause the queue (`queue-pause --wait`), upgrade, run the integration's doctor and its upgrade or install command (the OpenClaw doctor reports every dispatcher from before this version as outdated, because the agent's time limit now follows `timeoutMs`), then `queue-resume`. On Linux, turn lingering on (`loginctl enable-linger <user>`, or add `--enable-linger` to the install or upgrade command) so the scheduler timer survives a reboot or logout. Tasks already `runtime_blocked` before the upgrade have no retry scheduled: requeue them with `queue-requeue`. Put your own settings in `configs/loops/queues/<queue>.local.json`; pause the queue before changing its retry or continuation limits there (a change during a run stops that run for a person).

### Runtime recovery
- A run stopped as `runtime_blocked` because its quick recoveries (`retry.runtimeRecoveryMaxAttempts`) ran out is tried again by the scheduler after a cooldown: 30 minutes, then 2 hours (`retry.runtimeBlockedRetryDelaysMs`; at most 10 delays of up to 30 days each; `[]` turns it off). Only when those retries also fail does it wait for a person. Each retry runs in a new worker session.
- Its notification says when the scheduler retries it (`2026-12-10 18:44 (UTC+08:00)`), what to check if it has not restarted by then (a stopped timer: run the doctor), and the requeue command. When retries are used up, the message says how many ran. The scheduler's own queue report stays quiet for these stops. `queue-status` lists tasks with a scheduled retry (`retryScheduled`); the tick reports which it resumed (`resumedRuntimeBlocked`).
- Limits still hold: the no-progress and batch counters carry over a retry, so a worker that stalls and crashes in turn still stops for a person; the retry budget refills only on completion or a continuation that changed something.
- A person's decision on the task, or a revision queued for it, cancels a pending retry. An operator's requeue or an amendment starts with fresh recovery and continuation budgets, as does a block with no retry left.
- A new loop request from the same chat conversation (supersede mode, same project) cancels its task waiting out a cooldown, and replaces this conversation's work waiting in the inbox between runs (a cooldown retry, a continuation, a recovery), as it does a running task; the two no longer take turns. The replaced task's notice says so. The local CLI replaces only what it did before and does not cancel conversations' retries.
- A recovery from an interruption or a cooldown retry no longer announces the task's start again (0.16.20 did after a recovery) and keeps the summary window.

### Progress summaries
- A project task's 30-minute summary now gives the project's stage: how many modules (backlog items) are done, done locally awaiting acceptance, partly done, in progress, blocked or not started, and each module with its status and completion, plus what changed since the last summary (`部分完成→本地完成（未验收）`). Statuses and numbers are labelled as the worker's own account.
- Completion is the item's `progress`/`percent`/`completion`/`percentComplete` (0-100, a number or a string such as `"60%"`), else the share of its sub-items done (`subtasks`, `steps`, `checklist`, `acceptanceCriteria`). An overall percentage is given only when every module has a number; otherwise the share of modules done. Item review tasks and tasks that only mention a project get no project block.
- Project workers are asked to keep each item's `progress` current. A numeric progress field, like a progress status, does not count as a change to a submitted item (the same keys holding text or an object still do). A submission made before this version on an item that carries one of these numbers is refused as changed: submit it again with `--replace`.

### Scheduler timer
- The OpenClaw and Hermes installers check that the user lingers (their systemd user manager outlives a logout); without it the scheduler timer stops after a reboot or logout. They report it with the command to run (also in the read-only plan, which says when `--enable-linger` will change it), and turn it on only with `--enable-linger` (`loginctl enable-linger <user>`, no sudo; a refusal prints the `sudo` command; when the state cannot be read the flag still tries and reports the result). `loop-engineering-openclaw-manage --action upgrade` accepts `--enable-linger` too and shows the installer's lingering report. The doctors warn (`linger_disabled`), and `diagnostic-snapshot` records `linger` and each queue's `schedulerHeartbeatAgeSec`.

### Run integrity
- A run during which the queue's retry or continuation limits change (`retry` in `configs/loops/queues/<queue>.json` or `.local.json`) stops for a person, who approves it if they made the change. Time per run, notification settings and formatting do not count.

### Settings
- `configs/loops/queues/<queue>.local.json` also takes `timeoutMs` (the worker's time per run; the lease is raised to outlast it), `retry.runtimeRecoveryMaxAttempts` and `retry.runtimeBlockedRetryDelaysMs`. The OpenClaw dispatcher now gives the agent the queue's `timeoutMs` instead of a fixed 30 minutes.

### Diagnostics
- `diagnostic-snapshot` separates likely progress-notification time from idle time for runs recorded before 0.16.20 (a gap after a run that went on by itself, with many progress events, at 1-30 seconds per event; gaps after waiting, blocked or failed runs stay idle time): `share.likelyProgressNotifications`, `gapsAfterProgressBacklogSec`, `secondsPerProgressEventInThoseGaps`. Its `linger` reading matches the doctor's on older systemd.
- `current_state.json` is kept under its 48 KiB limit as written (it was measured without the file's indentation).
- Each tick reads only the tasks whose cooldown retry is due (an index under `scheduler/`), not every stopped task.

## 0.16.20 - 2026-12-10

From a field report of a long task with 300+ checkpoints that slowed down: every run re-announced, re-read and re-judged its whole history, and work was cut into many small checkpoints. Checkpoints no longer go to the conversation (a progress summary every 30 minutes instead), workers read a compact current state, unfinished batches continue on their own, queued work runs sooner, and `diagnostic-snapshot` shows where the time goes. See **Upgrading** under Performance.

### Diagnostics
- `loop-engineering diagnostic-snapshot` writes one read-only JSON file (`runtime/diagnostics/snapshot-<time>.json`, or `--output`; a malformed run record is skipped and counted) for diagnosing loop speed. It covers each run's time before, during and after the worker (and recorded `timings`); idle gaps between runs by previous outcome; runs and checkpoints per task; the share of worker time, runner overhead and idle time; project backlog granularity, item reviews and reconciliation; notifications sent; and redacted queue configs and scheduler state. It has no code, checkpoint bodies or conversation text, and secrets are masked. Options: `--queue`, `--runs` (default 300) and `--no-text` (no task titles).
- Redaction also masks Feishu/Lark and Discord webhook URLs and Telegram bot tokens.

### Progress messages
- Checkpoints are no longer sent to the conversation. While a task runs, the conversation gets its start (not again for each continuation run), a question that needs a person, a supersede, and every 30 minutes a progress summary: runs and checkpoint updates in that period, the latest checkpoint summaries, the current milestone and the number of open items. The period carries over between continuation runs. `progressSummaryIntervalMs` in the queue config changes it (0 turns summaries off); `"progressDetail": true` restores the step-by-step messages (planning, preflight, worker start/result, heartbeats, verification, acceptance, each checkpoint, final judgement). Finished and waiting tasks are still reported by `queue-terminal-notify`.
- With summaries on, the scheduler's routine queue progress report (interval elapsed, status change) is written to `progress/latest.json` but not sent; failures, human gates and a drained queue are still sent. Summaries go out while the task runs or is queued to continue, one at a time; the end of a run does not wait for one. A task that starts again (requeued, answered, amended) starts a new window instead of sending an old summary, a failed send is retried after min(interval, 5 minutes), and a summary counts the runs that ended in its window plus the one in progress, names the current goal, and gives the open review findings when the run started.

### Performance

- Live progress no longer announces a task's earlier checkpoints at the start of every run: only checkpoints written during the run are announced, again when their status changes. A task with hundreds of checkpoints sent all of them again on each continuation, and the run waited for every notification command before it ended.
- Each run file records `timings`: milliseconds spent in planning, the pre-dispatch review, the worker (`dispatch`), reviews between retries, verification, the acceptance review and the final judgement, plus the checkpoint count and the number and time of progress notifications.
- Workers read a compact current state instead of the whole checkpoint history. Before each dispatch the runner writes `tasks/<id>/current_state.json` (`LOOP_CURRENT_STATE_FILE`, also named in the resume manifest): the current plan and milestone, the open items of the effective (latest) acceptance reviews only, pending amendments, the newest checkpoint of each milestone (id, status, summary, file), the highest checkpoint `sequence`, and where the full history is ("read only when you need a specific older detail"). It is bounded (48 KiB) however many checkpoints exist, so a task with hundreds of checkpoints no longer has its worker re-investigate findings resolved long ago.
- Checkpoints per deliverable batch, not per action. The dev plan's new `checkpoint_policy` and the worker prompts tell the worker to keep rewriting the one checkpoint assigned to its run (`checkpoint_schema.checkpoint_id`; the checkpoint fence keeps in-run rewrites of that id) instead of writing a new checkpoint, with its notification, review and handoff, for each small fix or correction, and to set `ready_for_acceptance` only when the batch is complete, verified and acceptable (`in_progress` until then). The checkpoint schema and acceptance rules are unchanged.
- **Upgrading:** pause the queue (`queue-pause --wait`), upgrade, then regenerate the integration's files (OpenClaw: the upgrade command the doctor prints; Hermes and WorkBuddy: the install command their doctor prints) and resume (`queue-resume`). The doctors report a dispatcher without `LOOP_CURRENT_STATE_FILE` as outdated. Until you regenerate, an install that runs the package from its install-time path (an `npx -p` or moved package) keeps the old runner and instructions; an in-place `npm i -g` uses the new runner, but Hermes and WorkBuddy workers are not pointed at the current state file. Put your own `progressSummaryIntervalMs`, `progressDetail` and `retry.maxBatchContinuations` in `configs/loops/queues/<queue>.local.json`: reinstalling rewrites `<queue>.json` (and OpenClaw's upgrade refuses an edited one). On the first run after upgrading, old checkpoints without clocks all count as seen at once, so the current state may still list some old findings until the first new checkpoint supersedes them. Tasks already in `failed/` with an `in_progress` checkpoint stay there until requeued or revised.
- Acceptance passes no longer rewrite unchanged review files. Every pass still reads every checkpoint and rebuilds every review in memory (no review verdict is cached, since workers can write the task runtime directory), but a review file whose content is already on disk byte for byte (apart from its `created_at`, which is kept) is left alone instead of being rewritten and fsynced. A changed checkpoint, contract, amendment, acceptance plan or outcome gate result, and a missing, edited or forged review file, are written as before. On a 300-checkpoint task a repeated pass (pre-dispatch, every dispatch retry, post-dispatch) drops from about 0.35 s to about 0.13 s in the self-test.
- Comparing review recency parses each review's clocks once, so the frontier over hundreds of reviews of one milestone takes milliseconds.

### Scheduling
- An unfinished batch continues by itself. A run whose only open review is its own checkpoint marked `in_progress` (verification recorded, nothing failed or blocked, the worker exited normally) is requeued as a continuation, like a project milestone, instead of ending `needs_revision` in `failed/` until a person revised it. The continuation guards still stop a run that changed nothing for a person, and a failed check or blocker is still a revision. Only the run's own assigned checkpoint file counts (the id from the plan it was dispatched with), a checkpoint that asks for a person is not continued, a batch continuation keeps its milestone, an operator's acceptance refresh never continues a task, and after `retry.maxBatchContinuations` runs (12 by default; 0 means no limit) without `ready_for_acceptance` the task stops for a person. Item review tasks are never continued as a batch, and `queue-acceptance-refresh` leaves a task queued to continue its batch where it is. An `in_progress` checkpoint still needs its verification so far.
- Queued work no longer waits out another task's interval: after a success, a first failure or a human gate, the next queued task runs `minInterval` after the run ends (successes used to halve the interval, failures double it and human gates triple it, from 10 minutes up to 4 hours). A second failure or human gate in a row still backs off (something may be broken for every task, such as an expired credential).

### Judging
- The runner records in `tasks/<id>/checkpoint_order.json` the order in which it first saw each checkpoint file (by file name, first sight only: a rewritten or fence-restored file keeps its place). When the worker's clocks (`sequence`, `created_at`) are missing or contradict each other, a checkpoint the runner first saw in a later acceptance pass supersedes one it saw earlier, so a resolved blocker or phase record in an old checkpoint without clocks no longer stays open next to a newer accepted checkpoint. Ordered worker clocks still decide when they agree. Checkpoints first seen in the same pass (for example all existing checkpoints right after upgrading, or several written in one worker turn) are numbered by their clocks, then modification time, then name, but that numbering is not treated as evidence of their order: without clocks or coverage they stay live as before.

## 0.16.19 - 2026-12-09

From a field report of a long project that kept stopping on items already settled (plan, backlog and acceptance drifting apart), and the reviews before release.

**Windows is no longer supported.** The WorkBuddy installer refuses on Windows (0.16.11–0.16.18 could install there), the Windows CI job and `check:windows` are gone, and the docs describe Linux and macOS only. With WorkBuddy on Windows, stay on 0.16.18 or remove an existing integration with `loop-engineering-workbuddy-manage --action uninstall --confirm-uninstall` (the WorkBuddy doctor prints this for a Windows install instead of reinstall advice); WSL works for the OpenClaw and Hermes integrations only, not for the WorkBuddy desktop app. The Windows code paths that remain (process handling, command quoting) are no longer tested.

**Upgrading:** after installing this version, update your integration's generated files. OpenClaw: run the upgrade command `loop-engineering-openclaw-doctor` prints, which is `loop-engineering-openclaw-manage --root <workspace> --action upgrade --confirm-upgrade` plus `--openclaw-bin`, `--systemctl-bin` or `--tailscale-bin` when the install recorded a program other than the one on PATH (it reuses the queue and options of the existing install). Hermes and WorkBuddy: run the install command that `loop-engineering-hermes-doctor` / `loop-engineering-workbuddy-doctor` prints; it carries the recorded queue, language and options (for WorkBuddy `--permission-mode`, `--model` and `--codebuddy-bin`), plus `--confirm-install --force`. Rerunning the installer by hand needs the same `--root`, `--queue` and options you installed with (a different `--queue` is refused). The new wrappers start a worker when an amendment requeues a finished task, pass item review tokens to workers, and tell the chat agent to route `LOOP ITEM` replies; `doctor` reports old files as outdated. Tasks and checkpoints in flight need nothing. Items a worker marked done before this version, but that the terminal contract still lists as unmet, show in `project-status` as `completion_record_conflict`; settle them by submitting them with `project-item-submit`.

### Checkpoint fence
- When a run is judged, the checkpoints it reviewed are sealed (digest and copy) in `tasks/<id>/checkpoint-fence/`, and the id each run is dispatched with is reserved and never handed out again (also when the run ends without a judgement). A worker that outlived its run (a timed-out dispatcher whose agent session kept going) cannot change that evidence between runs: a rewrite is restored, a file under an unwritten id is moved to `checkpoint-fence/stale/`. A change made while a later run is going is kept and reported, not undone (workers that rewrite one file every run keep working). A deleted sealed checkpoint and a lost or unreadable fence record are reported. A file the fence cannot restore (no sealed copy, or it cannot be replaced) is left out of that run, never deleted.
- `queue-acceptance-refresh` does not enforce the fence but seals what it judged, so an operator's hand edit stays.
- A checkpoint rewritten between its review and the seal is sealed as it was reviewed (and put back by the next run), or, when those bytes are not available, as absent (moved aside by the next run); it is never left unfenced, and the next judgement reports it (`rewritten_after_review`). The pass before a run dispatches treats every change as late (no worker of that run exists yet), and moves aside a checkpoint under a name the fence never knew that was written after the last seal. A restore keeps the late writer's bytes in `stale/` before putting the sealed copy back, so a failed write loses nothing.
- The final judgement lists what the fence did (`fenced_checkpoints`, residual risks) and the notification says so. Workers keep writing checkpoints directly; this replaces the publication protocol proposed in #73, which would have rejected checkpoints from every installed worker.

### Judging
- A blocker whose `needed_when` is `after_acceptance`, `after_completion`, `after_release`, `future` or `later` no longer blocks the version being accepted (unless `materialize: true`). It is listed in the judgement (`later_boundaries`, residual risks) and the notification as needed later and not authorized; a checkpoint blocked only by such blockers is told to mark itself ready.
- A plain-text blocker still blocks; the review records it as `unstructured_blockers` with how to record a later one, and the question notification says a person can reply that it is needed later.
- An accepted checkpoint whose `milestone_id` names no planned milestone gets a reason naming the label to use. A status-only phase record (`in_progress`, nothing else wrong) is settled by a later accepted checkpoint of the same task when the clocks order them conclusively. `verification` that is not an array says so. `revises_checkpoint_id` always names an existing checkpoint.

### Project reconciliation
- An amendment of a project task records the project, the items it names (or `--items`) and digests of the project's backlog, terminal contract and acceptance ledger, and marks the project `reconciliation_required`. The files are never edited from an amendment's prose. The next run's plan tells the worker to update them; `project-reconcile` clears the mark with a receipt once they changed after the newest pending amendment. `--no-change` (an amendment that needs no project change) is the owner's: it refuses inside a loop worker and needs an interactive terminal.
- `project-status` reports pending reconciliation, items the backlog calls done but the completion record lists as unmet (`completion_record_conflict`; submit them for review to settle), items under review and items waiting for the owner. `consistency.drift` keeps its narrow meaning (registry vs backlog file). Unreadable state files are refused with their name, never read as empty.

### Project item review
- An item is accepted through a recorded decision: `project-item-submit` hashes the evidence and queues a separate, read-only review task (the item's text stays in a request file); the review run records its verdict with `project-item-review --request <file>` and a one-time token the runner gives it (environment or prompt). Local-only items (`local_only`, no external actions, no human gate) are accepted by the review; any other item waits for the owner, who replies `LOOP ITEM <project>:<item> accept|reject <reason>` from the submitting conversation and account, or runs `project-item-decide` at a terminal (both refuse inside a loop worker).
- Accepting checks the evidence and the item are unchanged and no unreconciled amendment names the item, sets the backlog item `accepted`, removes it from `unmet` (JSON records) and writes a receipt; an interrupted acceptance is finished on retry. A rejection needs a reason, which the next development plan carries. A decision or `--replace` cancels the queued review task. WorkBuddy `pending` lists items waiting for a decision.
- Workers run as the same OS user as the runner, so these checks cannot prove who is calling. Each run therefore compares the project's records before and after, and stops the task for a person (`integrity_issues`) when, outside the review path: an item was accepted or decided by an owner decision (including one you made in chat while the run went — then approve), a review token changed, a backlog item was set to accepted/completed/done or removed from a completion record's `unmet` without a review receipt, a completion record was marked complete, a reconciliation was cleared without a file change, or the records became unreadable. A task marking its own bound, local-only item done (as project relay expects) is not reported. The check covers: receipts only when the submission records the accept they applied (a reviewer's also needs its review task to exist); changes to an item's gate flags (`scope`, `externalActionsAllowed`, `humanGateRequired`, `autoRun`), which would turn an owner item into an auto-accepted one; pending amendments removed without a receipt naming them; and, for a task not bound to a project, every configured project (reported as "in project X, …"). An item relay completed in another queue is not reported, and a review token that was already there before the run is not. Issues always reach a person, whatever the run's own outcome (also on a superseded run, and in the item review notice).

- An item marked completed after it was submitted (by project relay, or by the task) can still be accepted: progress statuses do not count as a change, while changed acceptance criteria or a status such as cancelled or deferred still refuse the accept (the receipt is kept under `loopAcceptance`). A review whose accept cannot be applied leaves the item `resubmit_required` with the reason. A short numeric item id (`2`) counts as mentioned only as `item 2`, `条目 2` or `#2`. An accept is refused while any unreconciled amendment names the item, and when one that arrived after its submission was since reconciled (submit again with `--replace`). An accept applied to the backlog but not recorded (interrupted) is shown in `project-status` with the `project-item-decide` command that finishes it. A review run that records no verdict ends `needs_revision`, and `project-status` reports `review_without_verdict` with the resubmit command. A task whose own request names an item under review is told to rework and resubmit it. Project relay does not start an item an unreconciled amendment names, and a judgement lists amendments not yet reflected in the project files. Integrity issues appear in the task's notification.

### Amendments
- An amendment with nothing running or queued reaches the newest task the same conversation and account finished in the last 24 hours, when the message opens with the amendment, and queues it again (`finished_task_amended`); the wrappers start it right away. Deciding on that task's earlier review is refused while it runs again, and a decision made before a requeue is archived, so the new result can be decided. Chat amendments of running or queued tasks also need the same conversation and account. Item review tasks are never amended or superseded.
- An amendment does not reopen an older finished task when the conversation's newest task waits for an answer (in `waiting/`, or stopped in `failed/` with an open question) or was canceled or superseded: it is refused (`amendment_refused`) and the reply says to answer the question or send a new request. A stopped task with an open question is never the finished task an amendment reopens. An amendment whose requeue lost a race to another move reports where the task went instead of `active_task_amended`. Two amendments of the same task at once are numbered one after the other (one used to overwrite the other), and superseding no longer fails when a runner claims a queued task during the listing.
- A human decision is checked and written under the gate lock, so a requeue or amendment that lands meanwhile never leaves a decision on the old result next to the queued task.

### Other
- Project relay tasks no longer stop for a human review after every item: their own text matched the `external` risk keyword (since 0.16.18), and any keyword in the item's text could gate them. A relay task's human gate now follows its item's flags (`local_only`, `externalActionsAllowed: false`, `humanGateRequired: false`, which relay already requires).
- A chat request supersedes only a task from its own conversation and account; another conversation's task (running, or waiting for its own answer) is left alone and the new request queues behind it (it used to be replaced). Tasks queued from the CLI (no conversation) are not superseded from chat either; stop one with `queue-cancel --include-active`. The route result says when a request queues behind a running task (`queuedBehind`). The local CLI is unchanged.
- A runner checks the pause again once it holds the queue lock (a `queue-pause` between its check and the lock used to let it take a task). `queue-pause --wait` waits while a live runner holds the queue lock, and no longer waits for a task left in `active/` by a runner that died (reported as `orphaned`; it is recovered when the queue resumes).
- `queue-scheduler-tick` on a paused queue prints that it is paused instead of failing (`Cannot read properties of null`).
- Structured blockers read as text in finished-task notifications (`deploy to production: owner approval`), not `[object Object]`.
- Worker command lines give the CLI's full path and `--root`, carry no item text, and are quoted for the shell.
- `route-message` prints item decisions and refusal reasons (in Chinese in zh queues); chat agents are told to pass `LOOP ITEM` replies to route unchanged (punctuation after accept/reject, such as `accept.` or `reject：…`, is accepted); `queue-terminal-notify` no longer lists already-notified tasks.

## 0.16.18 - 2026-12-08

- `queue-pause` and `queue-resume`: a paused queue still accepts requests but takes no task (scheduler ticks, route wrappers, `run-queue` and drains return `paused`); a running task finishes. `queue-pause --wait` waits until nothing is active, for upgrades. `queue-status`, the dashboard and routed chat requests show the pause, and a paused scheduler tick leaves the schedule as it was.

## 0.16.17 - 2026-12-08

- An amendment that arrives after the newest checkpoint (before the run ends) is counted: the task stops for a human review instead of completing without it.
- The dispatcher-script check skips node flags (`--import=./x.mjs`, quoted flags), and leaves dispatchers with value-taking flags (`-e`, `-r`, `--import x`) to run as written; 0.16.16 refused some of them.
- `doctor` gives up on `systemctl --user is-active` after 5 seconds instead of hanging on a stuck user bus.
- A `LOOP <gate> <answer>` reply is refused from another account of the same channel and target, and a gate id must be a plain id (a reply id with `/` or `..` could probe for files outside the gates folder).
- `code-task-finish` refuses a task that is not completed (waiting for a revision, a review or an answer) unless `--allow-unaccepted` is given; it applied any export.
- Requeuing a task that already landed starts its run from the checkout on a fresh branch: the export no longer carries the landed change again, and the earlier finish record is kept instead of blocking the next finish.
- Dashboard gate commands return 400/403/404/409/410 for refused commands (they returned 500 `projection_failed`) and decode the request body as a whole, so a multi-byte character split across chunks stays intact. The docs say which gates the dashboard decides.

## 0.16.16 - 2026-12-07

The medium and low priority findings of the 0.16.14 user-journey review:

- Progress messages follow the queue's install language (they were always Chinese) and label queue events by what happened (a finished task was labelled 任务启动).
- `queue-status` (the command, not every scheduler tick) breaks stopped tasks down by what they wait for (`failedStates`: a review, an answer, a fix) and prints lists and objects readably instead of `[object Object]`.
- The dashboard reads `done/`, `canceled/` and `scheduler/state.json` (it read `completed/` and `state.json`), counts tasks waiting for a review or an answer as waiting for a person, and shows a waiting task's question.
- Amendments are checked: the checkpoint template and the Hermes and WorkBuddy prompts ask for the applied `amendment_version` (the template follows an amendment made mid-run). When the newest checkpoint does not confirm the latest amendment, a task that would finish on its own stops for a human review with that reason; it is never sent back for revision, so workers installed before this release (which do not know the field) cannot get stuck. A revision task carries its round's amendments in its body. With nothing running, an amendment reaches the newest queued task from the same conversation (a CLI amendment only reaches CLI tasks).
- Hermes `route` returns a launch receipt and runs the task in the background (it waited for the whole run); OpenClaw `route` starts a worker only when it queued a task.
- Review notifications give the exact `queue-human-decision` command; the Chinese notice no longer repeats the judgement's English next action. `route-message` text output adds a line in the queue's language saying what happened.
- WorkBuddy `request-changes` passes the comment as the changed strategy, so a repeat round after `revise` is no longer refused; `pending` names the `answer` and `revise` commands.
- `queue-cancel` on a running task says to pass `--include-active`; an operator stop no longer points at a replacement task.
- A revision keeps its task's risk assessment, so a routed task's revision no longer suddenly requires a human gate.
- Setup: a missing queue config names `queue-init`; a missing dispatcher script (a plain path, outside worktree queues) is reported before a task is taken instead of failing the task. The README separates getting work done (queues and chat integrations) from the Goal API for programs.
- Installers and doctors: install plans describe the dashboard accurately; uninstall removes empty gateway drop-in directories; a `--force` reinstall reports files as replaced, not conflicts; the OpenClaw and Hermes doctors print each failed check's detail and warn (in the install language) when the scheduler timer is not active; the OpenClaw doctor flags a dispatcher or wrapper from before this release; the OpenClaw instructions name the four required source flags.

## 0.16.15 - 2026-12-07

Fixes from two reviews of 0.16.14 (its changes, and the real user journeys for OpenClaw, Hermes, WorkBuddy and the plain CLI):

- Chat routing: 0.16.14 treated a message starting with 走 loop, or "use loop:" / "Run this through …:" / "Continue the current loop …:", as an explicit order, so questions such as "走 loop？", "走loop跑完没", "走loop失败了，为什么" or "use loop: is it done?" ran as orders and stopped the running task. Only the two documented prefixes with a colon ("走 loop：", "Use Loop Engineering:") are explicit now. After a bare order phrase, status words ask (失败, 报错, 卡住, 进度, 是什么, 还是, 安全, 成本…); negations and deferrals right before an order also cover 没让你 / 不是让你 / 谁让你 / 没必要 / 考虑一下 / 假设 / 明天 / 下次 / 晚点 / 以后; deferrals and refusals after any order ("later", "tomorrow", "but not now", outside quotes) and English tag questions (", right?") are not orders; a colon introduces the task only after an action.
- Question replies: "LOOP <gate id> <answer>", the reply every question notification asks for, was not understood by route and could even be re-routed as a new task that canceled the waiting one. route now records it as the answer (only from the conversation the question went to) and the task resumes; the OpenClaw and Hermes instructions say not to re-route it.
- Workers now see the answers: the OpenClaw, Hermes and WorkBuddy prompts name the file that holds a person's answers to the task's questions (it was written but never mentioned, so a worker resumed blind).
- Hermes questions became gates only with a source account the documented route call does not pass; the Hermes wrapper now adds one.
- The scheduler moved the due time forward on every tick that was not due, so a timer firing more often than the interval could keep postponing a queued task. A tick that is not due keeps the due time.
- A stopped run no longer counts toward the orphan-recovery limit, so repeated stops do not fail the task.
- Idle detection: inside a git checkout git decides for tracked files (touching one is not progress); a claimed file counts only if it is a regular file this run modified outside runtime/, outside the checkout or ignored by git.
- Review requests with a qualifier ("Await human review of the PR", "Human review required", "等待负责人确认部署") stop the task for review; task descriptions that mention reviews still do not.

## 0.16.14 - 2026-12-07

Fixes from two reviews of 0.16.13 (its new code, and regressions for OpenClaw, Hermes and CLI users):

- Chat routing: 0.16.13 dropped many ordinary orders that mention earlier context or a condition (把刚才那个任务丢进loop, 已经确认了走loop, 按计划走 loop, 不用确认了 走 loop, 昨天的bug用loop修复一下, 如果测试失败就用loop修复, "I want to use loop engineering…", "Let's use Loop Engineering…"), because a negation, past or hypothetical word anywhere before the order vetoed it. Those words now count only right before the order (我不想用loop…, 要是用loop…, 上周我们用loop…), and a doubt after it only as an interrogative (会不会, 合适不合适), a cost or duration question at the end, or a hedge (可能会). Text after a colon is the task for every order ("走 loop 修复：为什么…？"); a message starting with 走 loop, and "Use loop:", "Run this through the loop:" and "Continue the current loop …:", are explicit orders. 开始, 部署 and 上线 are order verbs. The OpenClaw and Hermes instructions tell the agent to re-route a missed explicit request with "走 loop：" / "Use Loop Engineering:".
- Stopping the runner (an unloaded scheduled job, Ctrl+C, the WorkBuddy uninstall) in 0.16.13 judged the killed worker as a failed attempt: the task failed for good, and with retries a new worker could start and survive. A stop now ends the run like a lost lease: no retry and no judgement, the task stays active and the next run recovers it, and every worker alive at exit is stopped. A command with its own stop handler (dashboard-serve) exits cleanly again (0.16.13 exited 143), and others end by the signal, as a service manager expects.
- The idle stop counted work outside the git checkout (another repository, gitignored output) as idle. A claimed file that the run modified now counts, wherever it is; claims of files that do not exist or were not touched still do not.
- A next action that merely mentions reviews or approvals ("implement the user review form", "实现评论的人工审核功能") no longer stops the task for review; only a next action that is itself a review request does.
- A later authorization settles an older gate only for the same action and, when both record one, the same authority. The WorkBuddy uninstall signals the queue runner only when the lock's process is a node process (macOS and Windows record no start time).
- The OpenClaw doctor warns when the installed dispatcher predates the completion rules.

## 0.16.13 - 2026-12-07

- WorkBuddy and Windows (from a review of 0.16.12):
  - The doctor and manager no longer run programs named in the workspace manifest (the CodeBuddy command, the scheduler tool); a cloned repository could ship a manifest that ran any command when the read-only doctor ran. They use their options or PATH, like the installer. The smoke test passes `--codebuddy-bin` to the doctor and runs this package's CLI with node by default.
  - Unloading the scheduled job (uninstall, or a reinstall that changes it) left the CodeBuddy worker running in its own process group without its timeout, and a later tick could start a second worker on the same task. The CLI now stops the process trees it started on SIGTERM, SIGINT and SIGHUP; the WorkBuddy wrapper forwards those signals; the installer and manager end a running Windows task (`schtasks /End`) and stop the runner holding the queue lock.
  - The Windows launcher is written as UTF-16 with a BOM, so a workspace or user folder with non-ASCII characters works (Windows Script Host read it in the ANSI code page and the task failed silently). The Windows CI test asserts that the real scheduled task runs a tick, in a folder named with Chinese characters and `&`. The installer refuses a Windows path containing `%`.
  - On Windows a process tree is not killed by the PID of a child that has already exited, and `taskkill /F` is not repeated (PIDs are reused).
  - The wrapper passes answers through stdin (an answer may start with `--`) and forwards only the message on `route`.
  - `loop-engineering --version`.
- Finishing tasks (from a second review):
  - The idle stop is measured in a git checkout (a fingerprint of the work around the worker turn) instead of trusting the worker's `files_changed`; without git only claimed files that exist outside `runtime/` count. A worker listing "none" or a ledger it never wrote no longer loops forever.
  - A task stopped while waiting on an authorization needed now raises its gate (it was parked with no gate, and nobody was asked).
  - A later checkpoint that records an action as authorized (with `authority_ref`) settles the same gate left on an older milestone.
  - A checkpoint whose next action asks for a human review stops the task for review instead of finishing silently.
- Chat routing: negations, hypotheticals and past narration anywhere before the order ("我不想用loop修复", "要是用loop…会不会更好", "上周我们用loop修复…"), uncertainty after it ("…会不会太慢", "…要花多少钱"), English outside command position ("can i use the loop…", "the docs say use the loop…") and the bare words 入队 / enqueue / run queue next to status words no longer run as orders. Recognised orders: 重构, 搞定, 修一下, 跑一下, 做完, 让loop…, 交给loop, and "loop跑完…" at the start of a clause.

## 0.16.12 - 2026-12-07

- Finishing tasks: a task with nothing left to do no longer re-runs its tests forever.
  - Workers were never told how to end a project: the final judge settles a project only on `project_completion: accepted`, which no prompt or plan mentioned, so each continuation ran the tests again, wrote another accepted checkpoint (a new milestone, so it counted as progress) and continued, with no limit. The development plan now carries `completion_rules` (how to mark a task or project complete, and not to re-run verification already accepted), and the OpenClaw, Hermes and WorkBuddy dispatcher prompts point the worker at them.
  - A continuation whose checkpoints change no files counts as idle; after `retry.maxIdleContinuations` idle continuations in a row (default 3; 0 turns it off) the task stops as `ready_for_human_review` with the reason in its final judgement, instead of continuing. A project that keeps changing files continues without limit; the optional `retry.maxProjectContinuations` (off by default) caps the continuations between reviews.
  - A project could never finish once it had continued: every continuation is a new milestone, each keeping an effective review, and an older milestone's `in_progress` status contested a newer `project_completion: accepted` claim forever. Likewise a task whose checkpoint once named a continuation action kept being reopened by that checkpoint after a later one said `complete`. Whether a task goes on is now decided by the newest checkpoint: an in-progress status or continuation action that a later checkpoint (of any milestone) followed no longer counts. A newer in-progress status still contests an older claim, and clocks that disagree still never settle a project.
  - Free-text terminal next actions (`None`, `no further action`, `done`, `无`, `已完成`, ...) next to a residual risk no longer reopen a finished task as a continuation.
  - WorkBuddy: tasks that wait for a person could not be closed from WorkBuddy, and a project waiting on an authorization could loop. WorkBuddy tasks now carry a full source (`--source-account workbuddy`), and every scheduler tick turns a question or authorization a task waits on into a gate. The wrapper gains `pending` (questions, work waiting for review, stopped tasks), `approve`, `request-changes`, `answer` and `revise`, and the skill tells WorkBuddy to use them, never on the user's behalf.
  - Dispatchers installed by earlier versions keep the old prompt (the Hermes and WorkBuddy doctors report them as outdated); rerun the OpenClaw, Hermes or WorkBuddy installer with `--confirm-install --force` to pick up the new one. The runner-side changes apply without reinstalling.
- Chat routing: "用 loop … 跑完" (and 修好) is recognised as an order, and messages that ask instead of order are no longer run. An order enqueues a task and, through the integrations' `--supersede-active`, stops the running one, so a question such as "用loop跑完了吗😅", "…了吗？谢谢", "用loop跑完没" or "不要用loop跑完" used to be able to stop real work. The classifier now judges the clause that holds the order: a question, a negation before it, a description of past work ("用loop跑完的结果…") or a question frame is not an order; a polite tail in the next clause and a task after a colon are. Polite questions ("能不能用loop跑完这个？") go to the chat agent, and an explicit "走 loop：" / "用 loop：" / "Use Loop Engineering:" prefix is always an order. Input is NFKC-folded and bounded; the old patterns took seconds on long repeated phrases.
- Windows: commands no longer fall back to `cmd.exe` when Git for Windows' `sh.exe` is missing. cmd reads POSIX-quoted text (a gate message's `<your input>`, a worker's blocker text) as redirections and command separators; without a POSIX shell a command now fails with advice to install Git for Windows or set `LOOP_ENGINEERING_SH`, and the WorkBuddy doctor checks for it on Windows.

## 0.16.11 - 2026-12-07

- WorkBuddy integration (macOS; Windows experimental):
  - New `loop-engineering-workbuddy-install`, `-doctor`, `-smoke` and `-manage`. WorkBuddy conversations queue requests through a skill; a macOS LaunchAgent runs the queue scheduler every minute outside WorkBuddy, and each task is worked by the standalone CodeBuddy CLI (`npm install -g @tencent-ai/codebuddy-code`, logged in once with `/login`), run non-interactively by a generated dispatcher. Tasks cannot run inside WorkBuddy: its sandbox asks before a command reads the CodeBuddy login, which a background command cannot answer, and its scheduled tasks run at most hourly. WorkBuddy's bundled CLI cannot be the worker either: it only receives credentials when the WorkBuddy app starts it.
  - The installer writes the queue config, dispatcher, wrapper (`route`, `run-once`, `scheduler-tick`, `kick`) and a manifest in the workspace; the LaunchAgent `~/Library/LaunchAgents/com.taskforce-loop-engineering.workbuddy.<id>.plist` (loaded with `launchctl bootstrap`; a reinstall leaves an unchanged, loaded agent running); and the user-level skill `~/.workbuddy/skills/taskforce-loop-workbuddy/`, which WorkBuddy loads in every workspace: it routes requests where the integration is installed and offers the install, plan first, where it is not. A skill of that name the user wrote is not overwritten without `--force`. If launchd refuses to load the agent (as WorkBuddy's sandbox can), the install fails and says to rerun it in Terminal.
  - `route` reports what the router did (queued, amended, or not queued because the message is not an explicit Loop Engineering request), and for a queued request asks launchd to run the agent at once; that tick runs the queue even after idle backoff, and otherwise the next minute's tick does.
  - The dispatcher strips any `CODEBUDDY_*` variables a WorkBuddy shell sets and counts a turn as done only when the CLI's JSON output ends in a successful result: the CLI exits 0 when it is not logged in, which now stops the task as `needs_human_input` with the `/login` instruction.
  - The doctor checks the files, the user skill, that the LaunchAgent exists and is loaded, the CodeBuddy CLI and (with `--probe`) its login, and warns when the scheduler has not ticked for five minutes. The manager unloads and removes the LaunchAgent and keeps the user skill unless `--remove-user-skill`.
  - Notifications and human gates use the operator dashboard.
  - Windows (experimental, tested in CI): the scheduled job is a Task Scheduler task `\TaskforceLoopEngineering\WorkBuddy-<id>`, registered from a UTF-16 task definition and started every minute through a hidden `wscript` launcher; `route` starts it with `schtasks /Run`. The CodeBuddy CLI runs through node and its package entry point instead of npm's `.cmd` shim. The installer, doctor and manager take `--scheduler-bin` (was `--launchctl-bin`); the install manifest records `os`, `codebuddyCommand` and `scheduler`; the scheduler log is now `scheduler.log`.
- Windows runner: commands run through Git for Windows' `sh.exe` (or `LOOP_ENGINEERING_SH`), since they are written for a POSIX shell, and falling back to `cmd.exe` only without one; stopping a command ends its process tree with `taskkill /T /F` instead of POSIX process-group signals.
  - The installers' queue conflict check covers any pair of integrations: OpenClaw, Hermes and WorkBuddy refuse, even with `--force`, a queue another integration of the workspace manages.

## 0.16.10 - 2026-12-02

- Code queue finish (CRLF and records):
  - `code-task-finish` refused every task that touched a file committed with CRLF line endings once `core.autocrlf=true` or `* text=auto` was set (`checkout_conflicts_with_export`), because it read the checkout without the checkout's index, so git normalised the file to LF and it looked changed. The checkout is now read with its own index entries for the changed paths (the real index is never written), so such files read exactly as git stores them.
  - A finish record (`runtime/loops/<queue>/finishes/<task>.md.json`) claiming an earlier finish applied this export was accepted on the patch hash alone, so a stale or edited record with an empty or partial list of paths made finish skip the apply and remove the worktree, losing the change. The record is now accepted only when it lists exactly the paths the export changes, each in a changed state, and is bound to the task's run, worktree and base commit as the export manifest records them; otherwise finish refuses with `recorded_apply_unverifiable`, applies nothing and keeps the worktree.
  - A patch applied by hand was reported as `checkout_conflicts_with_export` with a `git apply --3way` hint. When every changed path already holds the worktree's version, finish now reports `checkout_already_has_change` with the worktree-removal command (it still refuses and does not remove the worktree itself).
  - The apply plan, the apply and the cleanup plan's patch check inside `code-task-finish` used a fixed 60 s when `--timeout-ms` was not given; they now use finish's default (120 s) and honour `--timeout-ms` like the other finish checks.
  - Upgrade note: a finish rerun from a record written by an earlier version (after it applied the patch and stopped) is refused with `recorded_apply_unverifiable`, as that record is not bound to the task. Check the checkout with `git status` and `git diff`; if it holds the change, remove the worktree with `git worktree remove --force <worktree>`, otherwise delete the record and run `code-task-finish` again.
- Redaction (exemptions):
  - Values that merely started like a reference were shown in clear: `DB_PASSWORD=${DB_PASSWORD:-hunter2}`, `PASSWORD="$(echo hunter2)"`, `token: "secrets.hunter2"`, `api_key: "process.env.KEY || 'fallback'"` and passwords shaped like a call (`password: Summer(2024)!`). Only a value that consists entirely of a reference is left readable now: `${{ ... }}`, `${NAME}`, `$NAME`, `process.env.NAME`, `os.environ["NAME"]` or `os.environ.get("NAME")`, optionally quoted. Defaults and alternatives (`${NAME:-x}`, `${NAME=x}`, `${NAME:+x}`), command substitutions (`$(...)`) and function calls are masked, and a call or subscript value is masked whole up to its closing bracket (`os.getenv("K","fallback")`).
  - Weak passwords ending in -ed or -ing were taken for status prose (`password: amazing user bob`). Only common English words and a fixed list of status words (`rotated`, `updated`, `removed`, `changed`, `expired`, ...) followed by more words count as prose now.
  - A credential later in a URL with a bracketed IPv6 host (`http://[::1]:8080/x?u=admin:pw@y`) was shown in clear; the `admin:pw` part is masked again, while the host and a plain path such as `http://[::1]:8080/a@b` stay readable.
  - Upgrade note: code in captured text shows `[REDACTED]` in a few more places: a credential name assigned a function call (`const token = getToken()`), a command substitution (`PASSWORD=$(cat /run/secrets/db)`), `secrets.X` outside `${{ }}`, or a reference with a default.
- Gates (stale questions):
  - A gate whose checkpoint the worker later revised (`revises_checkpoint_id`, or a newer checkpoint on the same milestone) is superseded as `checkpoint_superseded`, and a late reply to it is refused instead of requeueing the task. Since gates stay open on continuing tasks, such a gate could otherwise stay open indefinitely and revive a failed task. A gate whose checkpoint was not revised still stays open on a failed task, so the person can answer it.
- Code queue finish (verification):
  - `code-task-finish` could remove the worktree although the agent's change was nowhere in the checkout. When the checkout had changed the agent's line to something else and the file held another identical block, the patch no longer applied but reverse-applied against the other block, so finish took the "already applied" path and deleted the only copy of the change. A patch now counts as already applied only when an earlier `code-task-finish` of the same task recorded applying this exact export (`appliedExport` in the finish record: the patch's SHA-256 and the exact state of every changed path right after the apply) and the checkout still holds exactly that state. The checkout's content alone never counts.
  - The post-apply check accepted a hunk that `git apply` had placed at an offset on a different identical block (the agent's change went to the wrong function), and a second apply of a change that was already committed. Finish now works out, before applying anything, exactly what each changed path must look like afterwards: unchanged in the checkout since the worktree's base, it must become the worktree's version; a text file the checkout changed must become the clean 3-way merge (`git merge-file`) of the checkout's version, the base and the worktree's version, and `git apply` is first tried against a scratch copy of the checkout's state to prove it produces that merge. A conflict, a hunk that would land elsewhere (`patch_would_misplace_change`), or any other path the checkout changed (binary, symlink, mode, added or deleted) refuses with nothing applied (`apply-check` step, `checkout_conflicts_with_export`). After applying, every path must match the expected state exactly (same blob and mode, or absent) before the worktree is removed. Before, these cases reported `finished` with the change in the wrong place.
  - A finish that applied the patch writes its record at once, so a finish that stops or dies before removing the worktree can be rerun: the rerun confirms the recorded state and only removes the worktree. Applying the export by hand and then running finish no longer re-applies it at an offset: it is refused (`checkout_already_has_change` or `patch_would_misplace_change`) with the command to remove the worktree once you have checked the checkout.
  - `--timeout-ms` now bounds every finish check: the export check used a fixed 120 s and the post-apply check a fixed 60 s, so a large repository could stop after applying with a misleading `applied_changes_mismatch` on every rerun. A timeout is now reported as one (`export_verification_timed_out`, `apply_check_timed_out` (also the `code-patch-apply-plan` status, which said `rejected`), `applied_changes_check_timed_out`), with the advice to raise `--timeout-ms`.
  - In a sparse checkout, finish refused every task that created a file outside the sparse cone (`export_verification_failed`, `git add` refused the path). The scratch indexes now ignore sparse-checkout rules (`git add --sparse` where git supports it, sparse checkout switched off for those commands), so such files are checked and land.
  - `code-worktree-cleanup` removed a worktree holding an uncommitted submodule (gitlink) change that `code-task-finish` refuses, losing it. Cleanup now skips such a worktree with `submodule_change_unsupported`.
  - The export check's scratch indexes could write `sharedindex.*` files into the worktree's gitdir (with `core.splitIndex`) and use the real untracked cache or fsmonitor; they now run with split index, untracked cache, fsmonitor and sparse index switched off, and write nothing outside a temporary directory.
  - Finish is faster on large repositories: it no longer builds and reverse-checks a second full patch, and it no longer re-reads the whole pending diff for the cleanup gate (a cheap tree comparison proves the worktree did not change since the export check). With 20,000 files and a 40 MB binary with 1 MB changed, finish took 13.5 s before and 3.8 s now.
  - Upgrade note: a finish rerun after an earlier version applied the patch and stopped (its record has no `appliedExport`), or after you applied the patch yourself, is refused instead of taking the "already applied" path. Check the checkout with `git status` and `git diff`, then remove the worktree with `git worktree remove --force <worktree>`. Edits in the checkout that conflict with the agent's change now refuse finish before anything is applied; merge by hand (for example `git apply --3way <patch>`) and remove the worktree, or rebase the task's work and export again. Tooling that matched `applied_changes_mismatch` for these cases should accept the `apply-check` refusals above.
- Redaction and small fixes:
  - Redacting an object with a very long key (for example a key of many `key_` repeats, or a long upper-case run) took seconds to minutes, in `redact()` and in the operator dashboard, because each `key` word was compared with every word before it. Key checks are now linear.
  - Some redaction rules from the last two releases hurt readability. A number under a credential key in embedded JSON was replaced by a bare `[REDACTED]`, so the JSON no longer parsed; it is now the string `"[REDACTED]"`. `name = value` and `name: value` lines masked the first word of code and references (`token: ${{ secrets.NPM_TOKEN }}`, `const token = await getToken(req)`, `os.environ["API_KEY"]`, `process.env.X`), GitHub Actions permissions (`id-token: write`) and status prose (`secret: rotated successfully`); these are now left alone. Token cost metrics (`token_cost_usd`, `input_token_price`, `token_budget_remaining`, `cost_per_token`) were masked as if they were tokens; they are now shown. A URL with a bracketed IPv6 host (`http://[::1]:8080/a@b`) was masked as if it carried a password. `mysql -u root -p mydb` masked the database name although a spaced `-p` makes mysql prompt for the password; only an attached value (`-pSECRET`) is masked now (`docker login -p X` and `sshpass -p X` are unchanged). A value that merely started with `[REDACTED]` (`PASSWORD=[REDACTED]x...`) was taken as already masked and leaked the rest; it is masked now.
  - Every queue run created an empty `runtime/loops/business-outcomes/<task>/` directory even without an outcome policy, so `summarize` and the operator dashboard listed a phantom `business-outcomes` queue. Nothing is created without an enforce policy now, and subsystem directories under `runtime/loops` (`business-outcomes`, `execution-ledger`, `human-gates`, `verifications`, `source-impact`, `goals`, `quota` and the like) are no longer listed as queues or loops.
  - The recovery advice for OpenClaw and Hermes integrations sharing one queue left out the programs recorded at install time (`--hermes-bin`, `--systemctl-bin`, `--openclaw-bin`, `--tailscale-bin`) and the Hermes dashboard settings, so following it stopped at an untrusted-program error or moved a Tailnet dashboard back to localhost. The advice, and the installers' "uninstall it first" message when switching queues (which also lacked `--root`), now name them.
  - Upgrade note: text shows `[REDACTED]` in fewer places (the cases above); a masked JSON number is now a quoted string. `summarize` no longer reports entries for subsystem directories under `runtime/loops`; a queue or loop id equal to one of those names is not listed.
- Gates and runner (follow-up):
  - A task whose run continues (back to the inbox) keeps a gate raised during the run for an authorization needed now: the next notify pass parks it and the person's reply is accepted. Since the previous fixes, the run closed that gate, so whether the person was asked depended on timing. Runs and acceptance refreshes now close a task's gates only when the task is settled in `done/`; reconciliation still supersedes gates that are no longer valid.
  - The runner's final move waits up to 75 seconds for the gate lock, long enough to reclaim a lock left by a holder that died in another container or host, and finishes without it (recorded as `gateLockUnavailable`) if a live holder keeps it longer. Before, a 30-second timeout threw out of the run, left the task in `active/` without a run record, and the next run dispatched the worker again.
  - Orphan recovery moves tasks under the gate lock, so a reply arriving at that moment can no longer miss the task and close its gate as `task_missing`.
  - Queue leases set in queue config or with `--lease-ms` for a queue runner must be at least 10 seconds: a 1-second lease could expire while a healthy runner was busy classifying a large output, and the task was dispatched again.
  - Upgrade note: queue configs or `run-queue` commands with `leaseMs` below 10000 are now rejected (the default lease is the task timeout, 30 minutes).
- Redaction (performance and coverage):
  - Redacting a long string could take seconds to hours: the URL-password rule rescanned the rest of a long hyphenated or dotted word (a slug, a minified asset, a log line without spaces) from every word in it, and the `Cookie:` and `curl -u` rules rescanned the rest of the line from every repeated header or command. Every rule is now linear; a 1 MB string of any of these shapes redacts in tens of milliseconds, so a large task title, checkpoint summary or step output can no longer stall the dashboard, the ledger or evidence writing.
  - The operator dashboard kept up to 20,000 scanned strings (with any secrets in them) in a process-wide table for the life of the server, so its memory grew with every refresh of a changing workspace. Scanned strings are now remembered only while one projection is built, and the same large string is no longer scanned twice in one projection. Build time on a 2 MB workspace is unchanged.
  - Credential names written as one word were missed: `PGPASSWORD`, `dbpassword`, `SECRETKEY`, `accesskey`, `apitoken`, `authtoken`, `privkey` (as keys and as `NAME=value` in text) are now masked. `docker login -p X`, `mysql -pX` / `mysql -p X`, `sshpass -p X`, a bare `Basic <base64 of user:password>` and SendGrid `SG.…` keys are masked in text.
  - Some ordinary text was masked: an id such as `tool:sk-…`, a name such as `sk-learn-upgrade-2024`, mode values (`auth: oauth2`, `credentials: include`, `id_token: hint`, `authorization: Bearer` with no value) and comparisons such as `secretInput === true` are now left alone.
  - Dashboard `/api/v1/todos/:id` and `/api/v1/projects/:id` compared the requested id with the masked id, so an entity whose id looked like a credential answered 404. Lookups now match the id as stored.
  - Upgrade note: text may show `[REDACTED]` in a few more places (one-word credential names, client password flags, Basic credentials, SendGrid keys) and in a few fewer (the ids and mode values above).
- Code queue finish (follow-up):
  - `code-task-finish` no longer gets stuck when the checkout moved on since the task's worktree was created (another commit touched the same file), when `core.autocrlf` or an `eol=crlf` attribute converts a new file, or when a directory became a file or a file a directory. Before, it applied the patch, then refused to remove the worktree because whole files in the checkout differed from the worktree (`applied_changes_mismatch`); a rerun could not apply the patch again and cleanup skipped it, so the task could never finish. The safety net now checks what the patch produces: before anything is applied, the export must reproduce the worktree exactly (compared as git stores it, so eol conversion and filters count correctly), and after applying, the change must reverse-apply cleanly in the checkout with every path at the right type and executable bit.
  - An export that lost a change is now refused before anything is applied (`export_does_not_match_worktree`), instead of being half-applied and then stopped. A submodule pointer change, which a patch cannot move, is refused the same way (`submodule_change_unsupported`); before, finish reported success for the patch while the checkout's submodule stayed where it was.
  - A finish that stopped after applying (for example `queue_lock_lost`) can be rerun: when the patch is already in the checkout, finish verifies it and only removes the worktree (`safety.patchAlreadyApplied`). Messages after a post-apply stop say how to recover.
  - `code-worktree-export` works with `diff.noprefix` or `diff.mnemonicPrefix` set; before, it refused every export as incomplete. Diff prefixes, relative paths, colour and submodule diff format are now pinned for every diff an export reads.
  - Changed paths are read correctly when a name contains ` b/` (for example `dir b/x b/y.txt`); before, the export of such a tracked file was refused as incomplete and `code-patch-apply-plan` checked the wrong paths.
  - Rerunning `code-task-finish` after it stopped at a gate (for example a missing closeout) works without `--force`: the earlier `needs_attention` record is replaced. Before, the rerun applied the patch and removed the worktree, then failed with `Finish artifact already exists`, leaving the old record. An existing `finished` record is now refused before anything is done.
  - Upgrade note: finish refusals that used to come after applying (a lossy export) now come before it, under the `export-check` step. Tooling that matched `applied_changes_mismatch` for a lossy export should also accept `export_does_not_match_worktree`.
- Human gates (races):
  - A run's final move (to done/, failed/, inbox/ or canceled/) now happens under the queue's gate lock and writes the task's final content before it lands, so an operator `queue-cancel` or `queue-requeue --from failed` can no longer slip in between. Before, a cancel landing in that moment left the task in both failed/ and canceled/, and a later reply revived the canceled copy.
  - A run that completes a task (done/) or continues it (inbox/) closes the gates still open on it (`superseded`, `task_completed` / `task_continued`). Before, a gate raised while the task was running stayed open on a finished task and a late reply was accepted.
  - `queue-acceptance-refresh` closes the task's gates whenever it moves the task to done/ or inbox/, whatever directory it was refreshed from. Before, only a task refreshed from waiting/ had its gate closed, so a task refreshed from failed/ to done/ kept an open gate. A refresh that leaves the task in failed/ still keeps the gate open.
  - A reply to a gate whose task is finished (done/) or gone no longer counts as an answer: the gate is closed and the reply reports `task_finished` or `task_missing`, as one to a canceled task reports `task_canceled`. Before, it was recorded as resolved for a task that would never run again.
  - A checkpoint's own `backlog_source` only binds the gate to the project it names. Before, it was read for every registered project, so a task outside any project (or on a side backlog) was bound to the first project whose id list matched: that project's real gate was not raised, and the unrelated task was later canceled as `stale_contract` when the project's contract changed. Milestones found in a project's configured backlog sources still bind as before.
  - `queue-wait-tick` records a reminder under the gate lock and only if the task still waits on the same wait. Before, a `queue-cancel` during the (up to 60 s) reminder send left the task in both waiting/ and canceled/.
  - `queue-park` and `queue-wait-resume` move the task under the gate lock, and resume closes the task's waiting gates (`superseded`/`operator_resume`). Before, the next notify pass parked a resumed task again.
  - Two overlapping `queue-human-input-notify` passes no longer send the same gate twice: a pass claims the send under the gate lock (`notification_record.status` `sending`, with `claim_id`, `claimed_at` and `claim_expires_at`) and another pass reports `notification_in_progress`. A failed send, or a claim left behind by a sender that died (older than its notify timeout plus 30 s), is retried.
  - `route-message --supersede-active` also supersedes a task a reply moved from waiting/ to inbox/ that no run has started yet. Before, a reply recorded just before the route listed the queue left the answered task in inbox/ next to its replacement (the earlier follow-up only covered a reply landing after the listing).
  - Upgrade note: notify results can now be `notification_in_progress`, replies `task_finished` or `task_missing`, and gate ledgers show `task_completed`, `task_continued` and `operator_resume` reconciliation codes. New gate ledgers start with `notification_record.status` `sending` instead of `pending`; a `pending` record written by an earlier version is still retried.

- Smaller fixes:
  - `TransactionalStateKernel.transact` applied an effect key twice when it appeared twice in one call: two receipts, `reduce` saw both, and the second overwrote the first in `applied_effects`. Within one call the first occurrence now wins and later duplicates count as `replayed`, the same as a key repeated in a later call.
  - Execution ledger `registerStep`, `checkpointStep`, `completeStep` and `reconcileStep` threw a `TypeError` when `input`, `state` or `output` was omitted (`undefined`). An absent value now has a fingerprint of its own (distinct from `null`; fingerprints of defined values are unchanged) and a reusable step that completed without output replays `undefined`.
  - Execution ledger payload files left behind by a crash (a payload written just before the process died, or an interrupted temporary file) were never removed. `claimStep` and `completeStep` now sweep that step's payload directory inside the step lock, keeping only the payload the step record retains for replay.
  - The CLI ignored positional arguments it did not use, so `run-queue-drain —max-tasks 1` (an em dash from copy-paste) or `-max-tasks 1` silently dropped the limit and drained every task. Any argument after the command name that is not a flag or a flag value is now rejected, and so is an unknown argument starting with `-` or a Unicode dash, with a hint naming the `--` flag.
  - In a workspace where OpenClaw and Hermes record the same queue, `loop-engineering-hermes-doctor` also printed outdated-file warnings telling you to rerun `loop-engineering-hermes-install ... --force`, which the installer refuses in that state; those warnings now point to the `queue_not_shared` separation steps. `loop-engineering-openclaw-manage --action upgrade` now refuses with those steps itself instead of running the installer and relaying its failure.
  - Upgrade note: CLI invocations that passed stray words or single-dash flags (previously ignored) now exit with an error; remove them or use the intended `--flag`.

- Locks and runner (follow-up):
  - A runner whose lease expired while it was paused no longer starts its next dispatch attempt (or writes reviews and source-impact records between attempts) while another runner takes the task over; before, both workers could run the same task at once. The lease is now proven before every attempt and before preparing the worktree, and a renewal that cannot run stops the worker once the last proven expiry has passed.
  - A queue lock left by a crashed runner in a restarted container on the same machine is reclaimed once it has not been renewed for 2 minutes, instead of waiting out the whole lease (30 minutes by default). Leases are renewed at least every 30 seconds.
  - Releasing the queue lock waits out a reclaim mutex left by a crashed process instead of giving up after 2 seconds; giving up left the runner's own lock behind, so the next run in the same process was refused as locked until the lease expired.
  - A lease derived from a short `timeoutMs` (or passed to the library directly) is raised to the 1000 ms minimum.
  - Command results report `stdoutTruncated` and `stderrTruncated` separately (`outputTruncated` still means either), and a truncated output no longer starts with half of an emoji or other surrogate pair.
- Redaction (follow-up):
  - Credential key names are masked again when a suffix follows the credential word: `private_key_pem`, `privateKeyPem`, `PRIVATE_KEY_BASE64`, `api_key_value`, `apiKeyHeader`, `id_token_hint`, `access_token_encrypted`, `tokenId` and similar were shown in clear since 0.17 (v0.16.9 masked most of them). Plurals (`api_keys`), `signing_key_pem`, `hmac_key`, `dsn`, `database_url`, `connectionString`, `webhook_url`, `jwt`, `passcode` and `otp` are masked too, and a `signature` is masked when its value looks like one. Counters such as `max_tokens`, `token_count`, `tokens_used` and `tokenizer` stay visible.
  - Runtime adapter telemetry, metadata and errors use the same key rules, so `privateKeyPem`, `apiKeyValue` and `id_token_hint` no longer reach telemetry in clear.
  - String scanning also masks JWTs, `X-Api-Key:` / `X-Auth-Token:` and `Cookie:` / `Set-Cookie:` headers, YAML and log lines (`password: ...`, `api_key: ...`, `password = ...`), lower-case `export db_password=...`, `curl -u user:pass`, space-separated `--password value` flags, URL passwords containing `/`, `#` or `?`, Slack webhook URLs and `whsec_` keys. Placeholders and references are left alone: `Proxy-Authorization: not set` and `authorization: pending review` are no longer mangled, nor `SECRET_NAME=...`, `--secret-name=...` or `PASSWORD_RESET_URL=...`.
  - The operator dashboard (API, HTML data and `dashboard-export`) masked credentials only by key; a database URL with a password in a checkpoint summary or a token in a task title was shown in clear. Every projected string is now scanned with the shared rules.
  - Execution ledger payload files are kept only while replay can use them: a non-reusable step's output is no longer written, a checkpoint's payload is deleted once a newer checkpoint is recorded, and all checkpoint payloads are deleted when the step completes (a reusable step keeps its output). Previously every checkpoint state and every output stayed on disk indefinitely.
  - Upgrade note: dashboards, ledger records, evidence and telemetry may show `[REDACTED]` for more keys and inside more strings than before (`dsn` values are now masked whole). Payload files written by earlier versions are not removed retroactively; they are cleaned up as those steps checkpoint or complete.
- Business outcomes and state kernel:
  - Unsequenced ready checkpoints are grandfathered only from a review made with no worker in flight (the run's pre-dispatch pass or `queue-acceptance-refresh`). Before, if enforcement was switched on while a worker ran, the post-dispatch review was the first under enforce and grandfathered the worker's brand-new unsequenced checkpoint, so it skipped the outcome gate entirely.
  - A run now fails closed (`verify_failed`, `business_outcome_policy_changed`) when the outcome policy changes during the worker turn, including when one appears; the next run uses the new policy.
  - Grandfathering follows enforcement epochs: a run under shadow (or with no policy) closes the epoch and the next enforce run opens a new one that also covers checkpoints accepted meanwhile. Before, the record was written once, so after enforce → shadow → enforce the checkpoints accepted under shadow flipped to revise.
  - A grandfathered checkpoint claiming project completion still needs the original full scope accepted; before, grandfathering skipped that check too.
  - Transactional state kernel: effect keys such as `constructor`, `toString`, `hasOwnProperty` or `__proto__` are ordinary keys. Before, they counted as already applied (or pending), so `transact` dropped them and `replayEffect` never ran them; `state.json` files written by older versions are read the same way.
  - Upgrade note: a legacy record written by an earlier version is read as an open epoch. Changing an outcome policy while a worker runs now fails that run; change it between runs.
- Human gates (follow-up):
  - `route-message --supersede-active` supersedes a waiting task and closes its gate under the queue's gate lock. Before, a reply arriving at the same moment could requeue the superseded task next to its replacement (or leave it in both inbox/ and canceled/); now the superseded task ends in canceled/ only, even if the reply was recorded first.
  - `queue-human-input-notify` re-checks the task under the gate lock: a task canceled after the notify pass started gets no gate and no message (outcome `task_canceled`). A reply to a gate still open on a canceled task closes the gate (`canceled`/`task_canceled`) and no longer requeues the task.
  - Gates are bound to a project the way reconciliation binds them (including milestones listed only in a `backlogSource` file) and stamped with that project's contract version, and a gate reconciliation would close at once (a requirement already out of scope or canceled, a missing project) is not raised (outcome `not_raised` with the reason). Before, such gates were sent and then superseded or canceled (`stale_contract`, `requirement_not_required`) on the next pass, and the person's reply was refused. A gate raised without a project binding is now bound to the current contract instead of being canceled as `stale_contract`.
  - `queue-acceptance-refresh` that moves a waiting task to done/ or inbox/ closes its gate (`superseded`/`acceptance_refresh`) and clears the task's waiting fields; before, the gate stayed open on a finished task.
  - `queue-requeue` closes the task's waiting gates whatever directory it is requeued from; before, only a task in waiting/ had its gate closed, so a task requeued from failed/ was parked again by the next notify pass.
  - `queue-cancel` cancels waiting and failed tasks (closing their gates) as well as queued ones; running ones still need `--include-active`. Before, a waiting task could not be canceled at all.
  - `queue-human-decision --decision approve` moves the task under the gate lock, re-reading where it is, and closes its waiting gates (`superseded`/`human_approved`).
  - Revision requests take their goals from the reviews the final judgement used (`coverage.effective_review_ids`) and always include the judgement's reasons; before, a superseded earlier failure became the goal and the real reason (e.g. an uncovered checkpoint) was dropped. The request lists them as `effective_acceptance_reviews`.
  - Notify reports a closed gate as `resolved` or `already_notified` instead of `fail_closed`/`non_authoritative_gate_artifact`.
  - Upgrade note: notify results can now be `task_canceled` or `not_raised`, and replies `task_canceled`; tooling that cancels only queued tasks should expect `queue-cancel` to also accept waiting and failed tasks. Gate ledgers may show `acceptance_refresh`, `human_approved` and `task_canceled` reconciliation codes.

- Installers (follow-up):
  - `hermes-install` and `openclaw-install` refuse, even with `--force`, a queue the other integration of the workspace manages, and suggest another `--queue`. Before, both defaulted to `agent-tasks`, and the documented Hermes upgrade (`hermes-install --confirm-install --force`) replaced OpenClaw's queue config: OpenClaw tasks were dispatched to Hermes and OpenClaw could no longer be uninstalled.
  - A workspace where both integrations were already installed on one queue is reported by both doctors (`queue_not_shared`), both installers and both managers, with the steps to separate them: uninstall the integration the queue config now dispatches to, upgrade the other to restore its queue config, then reinstall the first on its own queue.
  - `hermes-doctor`'s regenerate command validates the queue recorded in the install manifest (an invalid value is no longer printed into the command), shell-quotes every value, includes `--root`, and keeps a non-default `--hermes-bin`, `--systemctl-bin` or `--tailscale-bin` the install recorded.
  - `hermes-smoke` checks the queue recorded at install when `--queue` is omitted, like `openclaw-smoke`; before, it always used `agent-tasks`, so a Hermes integration installed on another queue failed the smoke at its doctor step.
  - Upgrade note: a workspace with OpenClaw and Hermes on the same queue must separate them before either can be upgraded; the doctors, installers and managers print the commands. Install a second integration with its own `--queue` (for example `--queue hermes-tasks`).
- Code queue exports (byte-exact):
  - `code-worktree-export` no longer loses the start of a large change: the worktree diff was read through a buffer that kept only its last 16M characters, so an export over 16MB silently dropped its first files while its manifest said complete, and `code-task-finish` applied the rest and removed the worktree. Git now writes the diff straight to a file, and an export that does not cover every changed path is refused.
  - Non-UTF-8 text (Latin-1, GBK, Shift-JIS and so on) is exported, hashed, verified and applied as raw bytes. Before, such files were decoded as UTF-8 and every unrepresentable byte became U+FFFD, so `code-task-finish` wrote corrupted files into the checkout and removed the worktree that held the originals. The manifest's `patchBytes`, `patchSha256` and `contentSha256` now describe the exact bytes of the export.
  - A patch whose last hunk ends in blank context lines is no longer rejected as `corrupt patch` by `code-patch-verify`, `code-patch-apply-plan`, `code-patch-apply` and `code-task-finish`: only the one separator line before the untracked-files block is removed, instead of all trailing whitespace.
  - `code-task-finish` removes the worktree only after checking that every path the worktree changed (tracked or untracked) is in the checkout with the same bytes, type and executable bit, and that every path it deleted is gone. Otherwise it stops with `applied_changes_mismatch` and keeps the worktree, so any future export problem fails closed instead of deleting work.
  - Upgrade note: exports made by earlier versions stay valid when their content was UTF-8. An earlier export of a worktree with non-UTF-8 text is reported as `dirty_worktree_changed_since_export` (its hashes were computed over the corrupted text); re-export it with `code-worktree-export --force`, refresh the review bundle and closeout, then finish again. With `--allow-dirty`, a file that had other local edits in the checkout no longer matches the worktree after apply, so the worktree is kept for you to remove after review.

- Locks and leases (follow-up):
  - Locks record the holder's PID namespace. Two runners that share a kernel, a hostname and a workspace volume but number processes separately (containers with the same hostname, `--network host`, a container next to a host process) used to judge each other's live locks dead and take them over, running the same task twice; such a lock is now treated like one from another host and kept until its lease or heartbeat expires.
  - A runner whose lease expired while it was paused (sleep, SIGSTOP, VM pause, a stalled filesystem) no longer moves its task while another runner is taking the queue over: a lease counts only until the expiry this runner last wrote, so a renewal that cannot run is no longer taken as proof of ownership.
  - Releasing the queue lock compares and removes it inside the reclaim mutex, so a runner can no longer delete the lock another runner has just created.
  - Leases are renewed every third of their length with no fixed floor; before, a lease shorter than about 750 ms expired between renewals and a second runner took the live task. Queue config and `--lease-ms` now require at least 1000 ms.
  - Queue config `progressHeartbeatMs`, `checkpointPollMs` and `progressNotifyTimeoutMs` are validated (up to 2147483647 ms; the first two accept 0 for off) and clamped at run time; a larger value made Node fire the heartbeat every millisecond (about 900 events and notifications per second).
  - Live progress heartbeats of a retry attempt are sent; they used to share keys with the first attempt's heartbeats and were suppressed.
  - Commands with very large output no longer slow the runner: output beyond the 16 MiB cap was re-copied for every chunk (256 MB of output took 47 s, now about 1 s).
  - Upgrade note: queue configs or commands with `leaseMs` / `--lease-ms` below 1000 (including `todo-claim` and step claims) are now rejected. Locks written by earlier versions carry no PID namespace and are judged as before.
- Installers and dashboard (follow-up):
  - `openclaw-doctor` and `openclaw-smoke` check the worker agent recorded at install (and the installed queue) when `--worker-agent` is omitted, instead of assuming `main`: a workspace installed with another agent no longer gets a false `worker_agent` failure, and a deleted worker agent is no longer hidden when an agent named `main` exists. The report names where the agent came from (`workerAgentSource`).
  - A Tailscale dashboard also answers the machine's MagicDNS names (from `tailscale status --json`; if they cannot be discovered the installer prints a hint and keeps the address only). `dashboard-autostart-install`, `openclaw-install` and `hermes-install` accept `--allowed-host name[:port]` (repeatable); installers record them and reruns and upgrades keep them.
  - Installs and upgrades restart a running dashboard (`systemctl --user try-restart loop-engineering-dashboard.service`), so dashboard fixes take effect without a reboot.
  - Uninstall treats the dashboard as this workspace's when it is a unit this package generated for this workspace, not when it matches the hash recorded at install, so the last uninstall in a workspace removes it even after the other integration rewrote it. A unit serving another workspace or edited by hand is kept.
  - `openclaw-doctor` and `hermes-doctor` report a dashboard skipped for another workspace as not managed here, fail when the dashboard they manage serves another workspace, and check the installed queue when `--queue` is omitted.
  - Reinstalling keeps the existing dashboard's listen mode unless `--dashboard-listen` is passed, and reports a switch; the Hermes doctor's regenerate command includes `--dashboard-listen` and `--allowed-host`.
  - Installing a queue whose scheduler unit already runs another workspace is refused even with `--force`, and the message names that unit's WorkingDirectory (scheduler unit names are per user and queue).
  - Managers accept a recorded binary that resolves to the same file as the one on PATH (`/bin/systemctl` vs `/usr/bin/systemctl`); for a recorded binary that no longer exists they suggest the current one.
  - `openclaw-manage`: `--confirm-upgrade` no longer confirms an uninstall, nor `--confirm-uninstall` an upgrade.
  - Upgrade note: Tailnet users reaching the dashboard by MagicDNS name get it after `loop-engineering-openclaw-manage --action upgrade --confirm-upgrade` or rerunning `loop-engineering-hermes-install --confirm-install --force`; add other names with `--allowed-host`. Scripts that passed the other action's confirm flag must pass the matching one. Two workspaces using the same `--queue` must reinstall one with another queue name.
- Data integrity and redaction:
  - Execution ledger: reused step outputs and resumed checkpoint state round-trip exactly (presigned URLs, page and resume tokens). The exact copy is kept in owner-only payload files (`runtime/loops/execution-ledger/payloads/`, 0600/0700) beside the still-redacted step record; the dashboard and doctor read only the redacted record.
  - Runtime adapter SDK: payloads reach the runtime unchanged (`max_tokens`, `tokenizer`, `resumeToken`, `nextPageToken` were sent as `[REDACTED]`); telemetry and errors stay masked using the shared credential-key rules.
  - Production evidence: thresholds are evaluated on the real metric values, so a metric named like a secret (`secret_leaks`) can pass; a keyed bundle's public summary is verified with the key.
  - Redaction also masks credentials in JSON-in-string headers and members, env and `--flag=` assignments, `redis://:pw@host` URLs and passwords containing `@`; identifiers such as `task-sk-0123…` are no longer masked.
  - Business outcomes: ready checkpoints written without an integer sequence before enforcement stay accepted (recorded by content hash on the first review pass); new or edited ones still need one.
  - Supervised verification: a suite that finishes during the systemd probe is no longer reported stale and relaunched.
  - Source impact: the record is fsynced before its enrollment marker; a marker without a record stops the task for the operator (`needs_human_input`) with explicit recovery steps instead of a generic `runtime_error`.
  - Upgrade note: ledger records written earlier hold only the redacted output; if redaction changed it, replay returns `divergence` / `reusable_output_unrecoverable` (re-run or reconcile those steps). Payload files may contain secrets and are owner-only. `publicEvidenceSummary` takes an optional `{ key }`.
- Code queues (follow-up):
  - `code-task-finish` checks the patch file against its export manifest before applying it and refuses on a mismatch, naming the re-export command; a trimmed or truncated patch is no longer partly applied while its worktree is deleted. `code-worktree-cleanup` applies the same check to dirty worktrees.
  - `code-task-finish` re-runs the cleanup gate under the queue lock right before removing the worktree.
  - Patch exports are flushed to disk and renamed into place; manifests now record `patchSha256`.
  - Worktrees of tasks in active/, inbox/ or waiting/ are never removed by cleanup or finish, whoever holds the queue lock; finish refuses such tasks before applying.
  - `code-worktree-cleanup` and `code-task-finish` renew their queue lock lease while they work and stop removing worktrees if the lock is taken over (skip reason `queue_lock_lost`).
  - Upgrade note: manifests without `patchSha256` are checked by the patch body against `contentSha256`; re-export a hand-edited patch with `code-worktree-export --force`. Finish now refuses queued or waiting tasks; cleanup may report `ok: false` with `queue_lock_lost` (rerun later).
- Runner and CLI:
  - A worker killed at its timeout is a recoverable `timeout` even when it exits 0 on SIGTERM; a timed-out `command` check never passes and a timed-out verify command that exits 0 is recorded as exit 124.
  - Timer flags (`--timeout-ms`, `--lease-ms`, `--stale-active-ms`, `--reminder-interval-ms`, `--escalation-interval-ms`, `--wait-timeout-ms`, `--retry-delay-ms`) and queue config `timeoutMs`/`leaseMs`/`staleActiveMs`/`retry.retryDelayMs` reject values above 2147483647 ms (Node fired such timers after 1 ms and killed the worker at once); `runCommand` clamps its timer.
  - Live progress notifications are deduplicated per run, so a requeued or continued task reports progress again.
  - An unreadable `waiting/*.json` file is moved to `quarantine/` (reported as `quarantinedWaiting`) instead of failing every scheduler tick and drain; `queue-wait-tick` skips it.
  - Run records keep `aborted`, `outputHeldOpen` and `outputTruncated`.
  - `queue-human-decision --enqueue-revision` infers `configs/loops/queues/<queue>.json` and applies its `revisionPolicy`, so a human request_changes cannot exceed `maxRevisionRounds`.
  - `queue-revision-ci-doctor` fails a workflow that runs `node packages/loop-engineering/bin/loop-engineering.mjs` (`workflow-runnable-cli`) with a hint to regenerate it with `--force`.
  - `queue-human-input-resolve --input-file` resolves relative paths against `--root`.
  - The adapter SDK demo names `dashboard-serve` instead of a nonexistent `dashboard` command.
  - Upgrade note: timer values above 2147483647 ms now fail validation; progress ledger files gained a `--run-<runId>` suffix; workflows generated by 0.16.9 or earlier fail `queue-revision-ci-doctor` until regenerated; workers that exit 0 after a timeout are retried as runtime interruptions.
- Human gate consistency:
  - Raising, labelling and reconciling a gate use one "deferred-only" rule. A needs_human_input checkpoint whose only ask is a needed-now deferred authorization waits for the backlog like any deferred gate, instead of being raised, sent, superseded on the next pass and having the reply refused.
  - A project completion claim no longer settles the project while a review it revises still carries a needed-now deferred authorization (fail closed). Before, the task was judged ready_to_apply and the next notify pass pulled it back to waiting.
  - `queue-cancel` cancels the task's waiting gate and `queue-requeue --from waiting` supersedes it (`operator_requeue`); a late reply gets `gate_not_waiting` instead of reviving the task, and notify no longer undoes the requeue.
  - A blocked checkpoint with a missing or unsafe `checkpoint_id` raises a gate named after its checkpoint file instead of the task failing silently.
  - Gate changes and the task moves tied to them (raise, reconcile, reply, operator cancel/requeue, acceptance refresh) are serialized per queue by `runtime/loops/<queue>/human-input/gates.lock`.
  - `queue-acceptance-refresh` never moves an active or canceled task; it reports `not_refreshable`, or `task_moved` if the task moved during the refresh.
  - Upgrade note: gates for unsafe checkpoint ids are now raised as `<task>:<checkpoint-file-name>`; existing `deferred_authorization` gates on needs_human_input checkpoints may be superseded with `safe_backlog_actionable` when other safe backlog work exists; operator tooling may see `canceled`/`operator` and `superseded`/`operator_requeue` gate states.
- Lock and lease ownership:
  - Every lock (queue lock, state-kernel writer lease, shared file mutex, Human Gate lock, supervised-verification launch lock) records its holder's host, pid, boot id and process start time (`lib/lock-owner.mjs`). A lock whose pid now belongs to another process, or that was taken before a reboot, is reclaimed at once instead of blocking until a lease expires or forever.
  - A queue lock held from another host (shared filesystem) is no longer taken over just because its pid does not exist locally; it is respected until its lease expires. A state-kernel lease from another host is reclaimed only after its heartbeat has been silent for 2 minutes (before, never); its fencing token keeps a reclaimed holder from committing.
  - A runner that lost its queue lease writes nothing more for the task: the lease is checked right after dispatch and before secrets cleanup, source-impact records, reviews, the final judgement and revision request, and renewed under the reclaim mutex immediately before the task file is moved. Before, a lease lost after the last renewal tick still let the old runner write a judgement and move the task the new owner was running.
  - Lease renewal recovers a reclaim mutex left by a crashed process instead of skipping every renewal until the lease expired and another runner re-ran the task.
  - A lost lease ends the retry delay at once, no further attempt is started, and per-attempt observers are skipped; `runCommand` does not start a command whose signal is already aborted (`notStarted: true`) and removes its abort listener when the command finishes.
  - Human Gate lock recovery runs under a reclaim guard and removes a stale lock only while it is still the same file; the holder removes its lock only if the path still names the file it created. A waiter on the shared file mutex no longer spins past its deadline while another waiter holds the reclaim guard.
  - Upgrade note: locks written by earlier versions carry only a pid and are judged as before. Stop running runners before upgrading on a shared filesystem with several hosts, since earlier versions treat any foreign-host queue lock as dead.
- Durability and locks:
  - Queue lease renewal can no longer write a released queue lock back or overwrite a lock another runner took over: locks carry a token, renewal runs inside the reclaim mutex, and the runner waits for an in-flight renewal before releasing. Locks written by older versions (no token) still match on pid and `acquiredAt`.
  - Atomic JSON writes (queue state, execution ledger, action reservations, state kernel, outcome and verification receipts, human gates, journal snapshots) fsync the file before rename and the directory after, so a power loss cannot leave an empty file.
  - Journal checkpoints run under the append mutex with a unique temporary file and accept `{ lastChecksum }` to refuse a stale state; `restore` removes destination files the backup lacks, such as an old `snapshot.json`.
  - Concurrent business-outcome verifications and scheduler ticks no longer lose each other's ledger entries or counters.
  - A crash-left supervised-verification `launch.lock` (dead same-host owner, or ownerless for over 10 minutes) and an empty Human Gate lock file (older than 5 s) are recovered automatically.
- Queue, gate and installer edge cases:
  - `queue-peek` lists queued tasks in the order the runner takes them (requeued continuations wait behind tasks queued earlier).
  - `code-task-finish` removes the worktree under the queue lock: it refuses an active task before applying, and keeps the worktree of a queued task while another runner holds the lock (`task_in_progress`).
  - Goal `review` without `--key` or a revision picks its revision under the writer lease, so concurrent reviews no longer collide and get replayed.
  - Chat replies to a Human Gate must name the generation (`/approve gate_x@N`), as documented; an event-level `expected_generation` is no longer used, so a reply without one returns `generation_required`. Upgrade note: channel integrations that put `expected_generation` on a reply event instead of the reply text must include `@<generation>` in the text.
  - Systemd units from the OpenClaw, Hermes and dashboard installers keep `$` and `%` in paths literal (`$$`, `%%`); before, a path containing `$HOME` or `%h` could resolve to a different path. Upgrade note: only if a workspace, package or node path contains `$` or `%`, rerun the installers (`--force`) and `systemctl --user daemon-reload`.
  - Documented the trust boundary for business-outcome receipts and acceptance proofs: they are unsigned and provide same-user cooperative reliability only; the worker must not be able to write the runner's runtime directories.
- Code queues:
  - `code-worktree-cleanup` takes the queue lock and never removes the worktree of a running, active or queued task; while a runner holds the lock, orphans are skipped with `queue_locked`.
  - Code worktrees record `baseHead`. Dirtiness, diff, export and cleanup measure from it, so work the agent committed inside its worktree is exported and never cleaned up as if the worktree were clean. A clean worktree whose HEAD moved now shows as `export_before_cleanup`. Upgrade note: runs recorded before this change fall back to their recorded `head`; re-export after the next run.
  - `code-patch-apply`, `code-patch-apply-plan` and `code-patch-verify` run git from the repository top level, so a subdirectory `--root` no longer silently drops files outside it while reporting success.
  - `code-*` commands read `configs/loops/queues/<queue>.json` when only `--queue` is given, so `worktree.baseDir` and other queue settings apply.
- Installers, managers, doctors and dashboard:
  - Security: the OpenClaw installer validates an automatically selected worker agent id and embeds agent ids in the generated dispatcher as JSON strings, so an agent id cannot inject code.
  - Security: `openclaw-manage` and `hermes-manage` no longer trust paths or binaries from the workspace install manifest. They act only on units in your own systemd user directory and run `systemctl`/`openclaw`/`tailscale` from `PATH`; pass `--systemctl-bin`, `--openclaw-bin` or `--tailscale-bin` if you installed with other binaries. `openclaw-manage` no longer crashes on a missing binary.
  - Security: a dashboard bound to a non-loopback address checks the Host header (the bound address:port or `--allowed-host`); the Tailscale autostart allows its own address. Upgrade note: a hand-run `dashboard-serve` on a wildcard or other non-loopback bind needs `--allowed-host name:port` for each name used to reach it.
  - Reinstalling with a different `--queue` is refused instead of leaving the old scheduler timer enabled and untracked; uninstall first to change queues. Timers already orphaned by an earlier queue switch must be disabled and removed by hand.
  - Uninstalling OpenClaw or Hermes keeps the shared dashboard while the other integration in the same workspace still uses it, and removes only its own gateway drop-in.
  - `hermes-doctor` and `openclaw-doctor` fail when the scheduler unit files or the managed `AGENTS.md` block are missing.
  - The Hermes dispatcher caps the task body at 8 KiB like OpenClaw (the worker reads the full task from `LOOP_TASK_FILE`) and reports a failed Hermes launch cleanly instead of crashing on very large tasks.
  - The dashboard no longer returns 500 on every endpoint when an execution-ledger step has no `step_id`.
  - Upgrade note: generated files change. OpenClaw: run `loop-engineering-openclaw-manage --action upgrade --confirm-upgrade` (add `--systemctl-bin`/`--openclaw-bin`/`--tailscale-bin` if you installed with non-PATH binaries). Hermes: rerun `loop-engineering-hermes-install --confirm-install --force` with the same `--queue` and `--language`.
- CLI behaviour:
  - Unknown flags (including `--flag=value`) are rejected with exit 1 instead of being ignored; a typo such as `run-queue-drain --max-task 1` used to drain every task. Upgrade note: scripts that passed misspelled or unsupported flags now fail.
  - `queue-revision-plan` and `queue-revision-next` apply `configs/loops/queues/<queue>.json` when `--config` is omitted, so the queue's `revisionPolicy` (e.g. `maxRevisionRounds`) is no longer replaced by defaults.
  - `review` accepts `--revision N`; without it, a decision that differs from the previous one gets a new revision and receipt instead of silently replaying an older one, and an exact repeat stays idempotent.
  - `todo-*` and `action-*` commands exit 2 when the operation is refused (claim not granted, settle or release not applied, expired handoff); idempotent duplicates and queries still exit 0. Upgrade note: scripts that treated exit 0 from `todo-claim`, `action-claim`, `action-settle` or `action-release` as success must handle exit 2.
  - `--now` accepts ISO timestamps or epoch milliseconds for every command; `todo-recover` and `team-workbench` no longer crash on ISO values or treat every lease as expired.
  - The generated revision CI workflow runs `npx --yes -p taskforce-loop-engineering@<version> loop-engineering` instead of a nonexistent `packages/loop-engineering/...` path. Upgrade note: regenerate existing workflows with `queue-revision-ci-workflow-template --force`.
  - `queue-human-input-resolve` accepts `--input-stdin` and `--input-file` (owner-only files) so secrets stay out of `ps` and shell history.
- Library module safety:
  - Redaction masks more credential key names (`pwd`, `auth`, `*_pat`, `token_value`, `refreshTokens`, `openAIKey`) and scans string values for secret shapes: URL userinfo, token/secret/password query parameters, Authorization/Bearer headers, well-known token formats (`ghp_`, `github_pat_`, `glpat-`, `xox?-`, `sk-`, `sk_live_`, `npm_`, `AIza`, `AKIA`) and PEM private keys. Prose, git SHAs and checksums are left alone. Upgrade note: ledgers, evidence and telemetry may now show `[REDACTED]` inside strings that used to appear in clear.
  - Runtime adapter SDK: continuation tokens reach the transport and come back from `heartbeat` intact; telemetry still masks them. Before, continuation could never work against a real transport.
  - Todo control plane: ids such as `constructor`, `toString` or `hasOwnProperty` are ordinary ids, including in state loaded from disk.
  - Source impact: deleting the record of an enrolled task/batch fails closed instead of silently taking a new baseline from already-edited sources. To re-baseline on purpose, remove `runtime/loops/source-impact-enrollments/<task>/<batch>.json` with the record.
  - Business outcomes: no process from a validator step outlives the step, its timeout, or the runner being stopped.
  - Supervised verification: `RuntimeMaxSec` leaves 300 s of headroom for the executor, and a `running` receipt whose unit has ended or whose deadline has passed reports `failed_or_stale` instead of running forever.
- State, locks and notifications:
  - The shared file mutex (durable journal, action reservations, execution ledger, quota ledger, todo control plane) is no longer taken from a live owner after `staleMs` (30 s): on the same host only a dead owner's lock is reclaimed, so a slow journal append can no longer fork the checksum chain. Holders on another host refresh a heartbeat and are bounded by `staleMs`.
  - Transactional writer leases record the owner's pid and host, so a crashed writer with a custom owner name, or a crash that left an empty lock file, no longer blocks the kernel forever. Upgrade note: a lease written before this version with a custom owner and no pid still cannot be checked; delete `writer.lock` by hand if a crashed writer left one.
  - `queue-terminal-notify` skips and reports an unreadable task file or an invalid task id or status instead of aborting the whole pass, runs one pass per queue at a time (an overlapping pass reports `busy` instead of sending duplicates), and never rewrites a `runPath` outside the workspace.
  - Orphan recovery attempts reset when a project makes accepted progress, and an invalid `retry.orphanRecoveryMaxAttempts` falls back to the default (3) instead of allowing unlimited recovery.
  - A failed live progress notification no longer silences that milestone; it is retried the next time the milestone occurs.
- Human gates and revisions:
  - A late reply to a canceled or superseded human-input gate no longer resolves it or requeues its canceled or failed task: `queue-human-input-resolve` reports `gate_not_waiting` and exits 1.
  - A checkpoint that declared `revision_coverage` but failed its own review no longer blocks its milestone forever: a later valid revision supersedes it, and invalid coverage still never closes the records it names.
  - A Human Gate command lock left by a crashed process (same host, owner pid gone) is recovered; locks held by live processes, or by other hosts, are still respected.
  - Human Gates must name at least one `allowed_actors` entry; an empty list now authorizes nobody instead of everybody. Upgrade note: gates already created with an empty list can no longer be approved — add the approver ids to the gate file or recreate the gate. Lock files written by earlier versions have no owner and are not recovered automatically; delete such a lock by hand once no gate command is running.
- Scheduling and failure classification:
  - A continuing project task or a runtime-interrupted task no longer runs ahead of tasks already queued: a requeued continuation records `queueOrderAt` and the runner picks the inbox task with the oldest `queueOrderAt` (or `enqueuedAt`). Task ids and files are unchanged.
  - A worker that timed out is classified as a recoverable `timeout` even if its log mentions a human-action word such as "Unauthorized", "offline" or "Permission denied".
  - Structured runtime trailers are recognised whatever their JSON spacing, so a compact `"kind":"incomplete_turn"` with exit 0 is no longer accepted as a successful turn.
  - `runtime_blocked` and `orphan_recovery_exhausted` count as scheduler failures, with failure backoff and an immediate failure report.
  - `staleActiveMs` no longer has any effect (in practice it already had none: orphan recovery handles every task left in `active/`, bounded by `retry.orphanRecoveryMaxAttempts`). Existing configs that set it keep working.
- Hermes wrapper: `route` retries `run-queue` only while the queue lock refuses it (`status: locked`, `processed: false`), like the OpenClaw wrapper. Exit code 2 also means a preflight or gate failure, and retrying that for five minutes moved queued task after task to `blocked_preflight`. Existing Hermes installs get the fix only after rerunning `loop-engineering-hermes-install --confirm-install --force` with the same `--queue` and `--language`; `loop-engineering-hermes-doctor` reports the wrapper as out of date until then.
- CLI numeric flags are range-checked like queue config files: `--timeout-ms`, `--lease-ms`, `--stale-active-ms`, `--max-attempts`, `--max-tasks`, the reminder/escalation/wait intervals, `--limit` and `--max-age-seconds` must be at least 1; `--retry-delay-ms`, `--max-reminders` and `--fencing-token` at least 0; `--port` 0-65535. A zero or negative value previously failed tasks without running them, expired the queue lock immediately, or killed the worker at once.
- Business outcome gate: a `ready_for_acceptance` checkpoint must have a nonnegative integer `sequence`. Values such as `null`, `"0"`, `[]`, `false` or negatives compared as "at or below the baseline" and skipped the gate and post-dispatch verification.
- Production evidence seal: when an HMAC key is available (`key` option or `LOOP_EVIDENCE_HMAC_KEY`), `verifyEvidence` requires an `hmac-sha256` seal, so a tampered report can no longer be relabelled as plain `sha256`. Unknown algorithms and malformed digests are reported invalid instead of being accepted or throwing. Evidence is always evaluated when sealed; scenario or compatibility lists of another shape cannot be sealed as passed.
- Final judgement and human gates:
  - A project completion claim settles the project only when it is uncontested. If another effective review (another milestone, or one whose clocks are missing or conflicting) still says `in_progress`, or an authorization needed now is still missing, the outcome is `project_in_progress` instead of `ready_to_apply`. A review that the completion claim explicitly revises (`revises_checkpoint_id`) does not contest it.
  - A checkpoint with real blockers raises a `human_input` gate even when it also lists deferred authorizations. Reconciliation re-reads the checkpoint and never supersedes a gate that has real blockers or whose checkpoint cannot be read, including gates labelled `deferred_authorization` by earlier versions.
  - The item a deferred gate is blocked on no longer counts as "other safe actionable work", so a deferred-only gate for the current item is raised and is not cleared by that item alone.
  - Gate reconciliation and `doctor` read requirements from `backlogSource` files as well as an embedded backlog. Previously every gate naming a requirement in a `backlogSource` project was superseded as `requirement_not_found` and its task canceled. An unreadable backlog no longer counts as a removed requirement.
  - Human-input gates are raised when a checkpoint's file name differs from its `checkpoint_id` (the gate records `checkpoint_file`). One unreadable checkpoint or an unsafe `checkpoint_id` no longer stops gates and notifications for every other task.
- Runner safety:
  - A worker-written `checkpoint_id` that is not a plain identifier is rejected (the checkpoint goes to revision) and no longer names the review file, so `../` or a NUL byte cannot write outside the reviews directory or crash the runner.
  - An error while writing post-dispatch evidence now fails the task with its run recorded (`runtime_error`, `evidenceError`) instead of leaving it in `active/` for orphan recovery to dispatch the worker again.
  - A readable queued file without a valid task id is quarantined instead of being recovered as an orphan four times.
  - `runCommand` now returns when a detached descendant (`setsid`, a daemon, a dev server) keeps stdout/stderr open: after the command exits, or is stopped at its timeout, it waits `exitGraceMs` (2 s) for the pipes, then stops the remaining process group and reports (`outputHeldOpen`). Output is capped at 16 MiB per stream, keeping the tail.
  - A runner whose queue lock is taken by another runner stops its worker, does not retry, writes reviews, judgements or task moves, and records a `lease_lost` run, so the same task is not executed twice at once.
- Add opt-in stable business outcomes with finite operator-registered batches, runner-executed verification receipts, exact input/validator/artifact digests, and independent post-dispatch acceptance bound to checkpoint bytes and run identity. Full terminal/backlog requirements and human gates remain authoritative; milestone renames and test counts do not advance registered business selection.
- Add optional runner-owned finite long verification under a separate systemd user unit. Startup/running is never success; completed receipts can survive worker handoffs and are invalidated by input, policy or artifact changes. No services are installed or started merely by upgrading or importing the package. See [business outcomes](docs/business-outcomes.md).
- Hermes workers receive the business outcome contract only from a regenerated dispatcher. After upgrading, `loop-engineering-hermes-doctor` reports the dispatcher as out of date; rerun the installer with `--confirm-install --force` and the same `--queue` and `--language` before enrolling a Hermes task in `enforce` mode, or its checkpoints will lack `delivery` and fail post-dispatch verification. OpenClaw picks up the contract with the package upgrade.
- Business outcome enforcement does not support worktree queues: verification reads the main workspace. An enrolled task on a worktree queue stops with `needs_human_input` (`business_outcome_unsupported`) before dispatch.
- Terminal notifications are deduplicated per terminal event (run), so a task that recovers and stops again with the same status is notified again.

## 0.16.9 - 2026-11-29

Checkpoint clock preflight and release install check. Publication does not upgrade installed CLIs or generated integrations. OpenClaw picks up the new worker instruction with the package upgrade (re-run `loop-engineering-openclaw-manage --action upgrade --confirm-upgrade` as usual). Hermes needs its generated dispatcher regenerated: run `loop-engineering-hermes-doctor`, which reports it as out of date, then rerun the installer with `--confirm-install --force` and the same `--queue` and `--language`; this also rewrites the queue config, scheduler units and managed `AGENTS.md` block, so back up local changes first.

- Add a read-only checkpoint clock preflight and shared OpenClaw/Hermes worker instructions to catch contradictory sequence/timestamp ordering before submission. Validate only the current run, including progress handoffs, preserve historical evidence, and keep clock validation distinct from acceptance. A record from an earlier run dated in the future is reported as `needsHuman` (exit 3) instead of failing every new record, and a missing checkpoints directory reports `checked: 0`. Installed Hermes dispatchers receive the instruction only after rerunning the installer with `--confirm-install --force`; until then `loop-engineering-hermes-doctor` reports them as out of date. OpenClaw picks it up with the package upgrade.
- Add a release install check, `npm run check:release-install` (`scripts/release-install-e2e.mjs`). It packs the package as npm would ship it, installs it and the previous npm release, and checks fresh install, upgrade from the previous release, doctor, smoke and uninstall for OpenClaw and Hermes. Platform CLIs and `systemctl` are mocks; generated units must pass `systemd-analyze verify` without diagnostics. CI runs it on every push and pull request, and the Release workflow runs it before anything is tagged or published.
- Pin install commands to 0.16.9.

## 0.16.8 - 2026-11-29

Skill consent and Hermes uninstall release.

- Add `loop-engineering-hermes-manage --action uninstall-plan|uninstall`. Hermes integrations could be installed and upgraded but not removed; the 0.16.0 note that a failed Hermes install "is still uninstallable" had no tool behind it. Like the OpenClaw manager, it reads the install manifest and requires `--confirm-uninstall`. It refuses while a generated file, scheduler unit or the managed `AGENTS.md` block was edited after install. It disables the scheduler timer, removes the generated files, units and managed block, removes the Dashboard service and gateway drop-in only while they are unchanged since install, and keeps queue runtime and evidence. The Hermes installer now records the `systemctl` binary in its manifest. Installs from earlier versions do not record it, so the manager falls back to `systemctl`; pass `--systemctl-bin` to override.
- Add a "Persistent Changes Require Explicit User Consent" section to the distributed skill. It lists what `--confirm-install` creates and keeps across sessions and reboots: the systemd user scheduler service and timer, the Dashboard service, the generated scripts, the queue config, the managed `AGENTS.md` block and the install manifest. Agents may run confirmed installs, `--force` or Dashboard autostart only after the user explicitly approves in the current conversation. The section also explains how to remove the OpenClaw integration (`openclaw-manage --action uninstall`) and the Hermes integration (manual timer and unit removal). This addresses ClawHub's skillspector RA2 "Session Persistence" finding on the Hermes install paragraph.
- Pin install commands to 0.16.8.

## 0.16.7 - 2026-11-29

Skill hardening release. The CLI behaves the same as 0.16.6; the distributed skill now pins every install command to this exact version, so ClawHub can review a fixed package instead of whatever npm serves.

- Pin every npm and npx install command in the distributed skill, its npm reference and the README to the exact package version (`taskforce-loop-engineering@<version>`), and pin the source clone to the matching `v<version>` tag. Unpinned `npx -p taskforce-loop-engineering` downloads and runs whatever version is newest, which is why ClawHub's security scan flagged the skill as suspicious. The skill now names the release tag to review before installing, and `scripts/distribution-skill-self-test.mjs` (part of `npm run check`) fails when a pin differs from `package.json`, so bumping the version without updating the docs fails CI and release verification.
- Add a manually dispatched `Release` workflow (`.github/workflows/release.yml`). It verifies the version, the commit on main and the changelog section, and runs the full test suite. It then creates the tag and GitHub release and publishes to npm (trusted publishing or `NPM_TOKEN`) and ClawHub (`CLAWHUB_TOKEN`) from the `release` environment. Every step skips work that is already done, so a failed run can be dispatched again.

## 0.16.6 - 2026-11-28

Loop speed release: workers complete whole milestones per turn instead of tiny steps, continuations are scheduled right after the run, and workers are told the dispatch timeout. Publication does not upgrade installed CLIs or generated integrations. OpenClaw picks up the new worker instructions with the package upgrade (re-run `loop-engineering-openclaw-manage --action upgrade --confirm-upgrade` as usual). Hermes needs its generated files regenerated: run `loop-engineering-hermes-doctor`, which now warns about out-of-date files, then rerun the installer with `--confirm-install --force` and the same `--queue` and `--language`; this also rewrites the queue config, scheduler units and managed `AGENTS.md` block, so back up local changes first. Without that, Hermes still gets the scheduler change but not the new turn-size and time-budget prompt.

- Stop splitting Loop work into needlessly small turns. Worker instructions no longer say "work on one bounded objective this turn" or, without live context telemetry, "finish one small objective and checkpoint"; workers complete as much of the current milestone as the turn allows, checkpoint after verified sub-steps and hand off only when the remaining work will not fit. The deterministic dev plan and the code-project template no longer ask for "the smallest useful change", and the distributed skill says the same.
- Schedule continuations right after the run: an accepted project milestone that continues (`project_in_progress`) or a validated context handoff is now its own `continuation` scheduler group and runs again the minimum interval after the run ends. Previously it fell into the unknown group, got no speed-up, and long-run headroom delayed the next tick to 1.25× the previous run's duration after its start, idling for a quarter of every long turn. Real runtime interruptions keep their recovery headroom.
- Tell workers the dispatch timeout. The runner sets `LOOP_TURN_TIMEOUT_MS` and the OpenClaw worker instructions ask for a checkpoint and handoff by about 80% of it, so the larger turns hand off instead of being killed at the timeout, which loses unsaved work and spends one of the default two runtime recovery attempts.
- The Hermes one-shot dispatcher now asks the worker to complete as much of the task as the turn allows, checkpoint verified sub-steps and finish before about 80% of `LOOP_TURN_TIMEOUT_MS`. Custom dispatchers receive `LOOP_TURN_TIMEOUT_MS` too (documented in the README). Generated Hermes files change only after rerunning the installer with `--confirm-install --force`.
- `loop-engineering-hermes-doctor` warns when an installed Hermes dispatcher, wrapper or notifier differs from what the current package generates, telling apart a copy from an older version and one edited by hand, and names the installer command that regenerates it. The warnings do not change the doctor's status or exit code. The generated-script sources moved to `scripts/hermes-sources.mjs`, shared by the installer and the doctor.

## 0.16.5 - 2026-11-02

Security and correctness release for 0.16.1–0.16.4. Publication does not upgrade installed CLIs or generated integrations; re-run `loop-engineering-openclaw-manage --action upgrade --confirm-upgrade` (Hermes: rerun the installer with `--confirm-install --force`).

- Keep a task's milestone identity across revision rounds, runtime and orphan recovery and operator requeues; it only advances after an accepted milestone continues the project. The 0.16.1–0.16.4 template renamed the milestone on every dispatch, so a bounded task revised along the template could never be accepted and a resolved historical blocker vetoed it. Checkpoints that declare `revises_checkpoint_id` now join the chain they revise, which also repairs records written by those versions.
- A project run recovered after a runtime interruption no longer fails as "no new accepted milestone" or "accepted checkpoints do not cover required": work written by the interrupted run counts as progress (recovery stays bounded by `retry.runtimeRecoveryMaxAttempts`).
- Cap consecutive context handoffs (`retry.maxContextHandoffs`, default 10, reset when a milestone is accepted): a worker whose verification evidence differed every turn (e.g. a run-specific log path) could hand off forever, starting a new paid session each tick.
- Blockers and uncertain external actions written only in a context handoff are now recorded in the final judgement (`handoff_blockers`, `handoff_pending_actions`, reasons and next actions) and listed in the terminal notification. A handoff is passed only to the session right after it, so a later session is no longer shown an out-of-date `nextAction`.
- Scope inference ignores 不/别 inside ordinary words (特别, 不同, 区别 ...), does not treat "第一步之后" as a bounded cue, and splits clauses at " - " and "without X, complete Y"; real negations ("不要只处理", "不仅是有界里程碑") still mark a project.
- A checkpoint whose `verification` is not an array no longer crashes acceptance through revision coverage (the task used to stick in `active/` and be re-dispatched); with several planned milestones a review counts only for the milestone it names, so one accepted revision cannot cover two milestones; an unreadable gate, task or checkpoint is skipped during gate reconciliation instead of failing every run of the queue.
- **Security:** isolated verification started by root now passes `--cap-drop ALL` to bwrap and masks root-only secrets of the bound `/etc` (`shadow`, `gshadow`, `sudoers`, SSH host keys, `ssl/private`); previously a root host gave the sandbox full capabilities, so a verification command could remount `/usr` or `/etc` read-write, modify host binaries and still pass, and could read `/etc/shadow`. Run the supervisor as a non-root user for full identity separation.
- The undeclared-input audit follows symlinks the command creates (including renamed and relative ones) and rejects another thread's `/proc/.../task/<tid>/` aliases, so `ln -s /work /tmp/w; cat /tmp/w/hidden.txt` no longer passes unnoticed.
- Fix intermittent false failures of isolated verification when processes are killed in `exit_group` or `wait4` during PID-namespace teardown (`unfinished`/`overlapping file syscall`).
- The isolation supervisor's timeout now covers input freezing, and SIGTERM tears down the traced sandbox, so a caller timeout no longer orphans strace, bwrap and the command.
- A failed isolated verification reports its `reason`; the live isolation self-test names missing tools (`LOOP_SKIP_ISOLATION_TESTS=1` skips it) instead of failing on an unrelated `stderr.log` read.

## 0.16.4 - 2026-10-29

- Measure project continuation by newly accepted, evidence-bound milestone identities, preserving explicit and inferred project plans; renamed plans and duplicate snapshots no longer count as progress.
- Allow bounded repair of malformed checkpoint history without treating unknown baselines as empty acceptance. Preserve human gates and require an explicit validated revision before continuation.
- Separate successful evidence-bearing context handoffs from capped exception recovery; repeated or empty verification still stops and human blockers remain authoritative.
- Close unordered status-only phases with explicit same-scope, hash-bound revision coverage. Preserve history, real defects, corrupt evidence and cross-milestone boundaries; reject invalid coverage laundering.
- Add Node 22/24 regression coverage and synchronize the distributed skill. Publication does not upgrade installed CLIs or integrations.

## 0.16.3 - 2026-10-27

- Preserve task-scoped human-input gates during reconciliation; keep task acceptance distinct from project completion and unresolved authority blockers.
- Improve English/Chinese scope inference for coordinated negation, neither/nor, double negatives and unrelated negative context, with paired bounded-task/project regressions. Scope inference remains heuristic.
- Add opt-in Linux frozen-input verification using Python, bubblewrap and strace with PID-namespace decoding: declared inputs, preserved executable modes, host-owned traces and receipts, and no nonisolated fallback.
- Audit failed path probes with raw traversal semantics, traced cwd/process inheritance and proven procfs self aliases. Unknown process/fd aliases and unresolved internal symlinks fail closed; this can reject legitimate optional accesses and is not unrestricted syscall emulation.
- Publish updated repository skill references for scope/gates, isolated verification, runtime requirements and evidence boundaries. Publication does not upgrade existing CLI installations or generated integrations.

## 0.16.2 - 2026-10-24

- Discover OpenClaw diagnostic channel/account pairs from the selected CLI, with explicit source channel, account and target filters. Doctor covers all matching accounts; smoke covers one source per run.
- Fail closed on malformed account inventories, missing installation records, executable mismatch and managed notifier/dispatcher drift.
- Preserve the installed CLI invocation for profile-sensitive wrappers and isolate inherited human-input/notification sources in diagnostic subprocesses, preventing wrong-route false positives without changing production notification precedence.
- Add Feishu, Telegram and Slack regression coverage with actual CLI/source/dry-run assertions; synchronize distributed skill instructions and acceptance boundaries. Dry-run diagnostics do not prove real message delivery, and publishing does not upgrade existing integrations.

## 0.16.1 - 2026-10-23

- Restrict terminal-lock governance exemptions to accepted, gate-free later reviews. A `needs_human_acceptance` project label no longer hides current blockers or failed acceptance; protect ordinary retries and context recovery with terminal-checkpoint regressions through both core and installed mock dispatchers.

- Select effective checkpoint reviews using explicit numeric sequence and checkpoint timestamps, never ID suffixes or review-generation order. Preserve unresolved blockers under missing/conflicting chronology in both task and milestone paths; count milestone coverage once and keep terminal acceptance from hiding unordered/current-task blockers.

- Check effective blocked checkpoints before each ordinary dispatch retry, even without a handoff. Preserve human-blocked classification for ordinary/verification failures without creating development revisions; resolved historical blockers still allow retries.

- Stop runtime recovery and requeueing when an effective checkpoint review is blocked, including interruption before handoff creation; retain recovery after historical blockers are resolved.

- Fix nonzero-exit handoff adjudication before retries and preserve human/runtime diagnostic signatures before worker output clipping; add combined failure, custom-policy and split UTF-8 regression coverage.

- Add OpenClaw context-budget protection: default three-tick session rotation, final-prompt telemetry-based rotation at 60%/75%, bounded worker output capture, and durable run-bound handoffs. Missing telemetry falls back to the tick limit; in-turn thresholds and tool-output budgets are cooperative, not runtime interrupts.
- Classify explicit context overflow as bounded session recovery and never retry a known runtime interruption in the same session. Validate handoff checkpoints and stop for unresolved authority/action outcomes; completed work is not replayed for high usage.
- Update the skill's background lock-wait and context-budget procedures. Existing integrations require a reviewed upgrade to activate generated dispatcher/config changes.

## 0.16.0 - 2026-10-10

### Upgrade notes

This release changes several behaviours on purpose; see `MIGRATING.md`.

- Dashboard Human Gate buttons need an operator token: run `loop-engineering dashboard-operator-add --actor-id <id>` and enter the printed token in the dashboard. Without a registered operator the dashboard is browse-only.
- Chat replies to a gate card must include the generation, e.g. `/approve gate_x@2`; cards show the exact `reply_command`.
- Patch exports made by earlier versions must be re-exported before `code-worktree-cleanup` removes a dirty worktree.
- CLI flags reject missing values and non-integer numbers (`--timeout-ms 10m` is now an error, not 10 ms).
- Evidence `passed` is recomputed from thresholds, scenarios and compatibility; set `LOOP_EVIDENCE_HMAC_KEY` for a tamper-resistant seal.
- Re-run `loop-engineering-openclaw-manage --action upgrade --confirm-upgrade` (Hermes: rerun the installer with `--confirm-install --force`) so generated workspace files and units pick up the installer fixes.

### Security and data loss

- Dashboard Human Gate commands now require an operator token (`dashboard-operator-add` / `dashboard-operator-remove`); the acting identity comes from the token instead of the request body, requests must be `application/json`, and loopback dashboards reject foreign `Host` headers (DNS rebinding). Gate evidence served by `/api/v1/gates` is redacted, and redaction now recognises camelCase keys such as `accessToken` and `Authorization` while keeping `fencing_token` visible. Without a registered operator, dashboard gate commands are disabled.
- Reject task ids that are not plain identifiers in every `--task-id` lookup, so `queue-cancel`, `queue-requeue` and review decisions cannot move or delete files outside the queue.
- `code-worktree-export` writes the complete patch, including untracked files as new-file diffs, instead of the last 60,000 characters; cleanup force-removes a dirty worktree only when its export manifest is complete and the worktree still matches it. Older exports must be re-exported before cleanup.
- Keep Human Gates for tasks outside any project waiting instead of cancelling them as `project_not_found` on the next status or run.

### Exactly-once execution and crash safety

- Stop classifying successful (exit 0) dispatches as recoverable runtime interruptions when the answer merely mentions free-text failure vocabulary such as "rate limit" or "connection reset"; only structured runtime trailers may override a zero exit, so completed work is no longer replayed.
- Exactly-once queue execution: the runner renews its queue lease while a task runs, stale-lock reclaim is serialized so two runners cannot both take the lock, and a stale active copy of a task that already finished is quarantined instead of re-executed. Orphan recovery stops after `retry.orphanRecoveryMaxAttempts` (default 3) and moves the task to `failed/` as `orphan_recovery_exhausted`.
- Canceling, parking or requeueing an active task now stops its dispatcher, and the runner no longer writes a second copy of a task an operator moved; a requeued or resumed task ignores supersede markers written before it was restarted. Amending a task that has just finished no longer recreates it in `active/`.
- Queue files are written atomically; an unreadable lock is reclaimed after a grace period and unreadable queued or active task files are moved to `quarantine/` instead of blocking the queue. Concurrent enqueues with the same title get distinct ids instead of overwriting each other.
- Action reservations, the todo control plane, the execution ledger and the durable journal share a token-owned file mutex (`lib/file-mutex.mjs`): stale locks are reclaimed under a second guard and only the owner releases a lock, so concurrent waiters can no longer both enter and grant one idempotency key to two requests. A settle or release reported after the claim's lease expired now becomes an `unknown` outcome for reconciliation, keeping the worker's evidence.
- `TransactionalStateKernel` persists issued fencing tokens and rejects released or superseded leases; `replayEffect` holds the lease across execute and commit and records an intent first, so an effect runs at most once even across crashes (`reconcileEffect` settles an interrupted one).
- `DurableJournal` serializes appends and discards a torn final line before appending, so a crash mid-write or concurrent appends no longer corrupt the chain permanently.
- Spawn failures (missing working directory, NUL bytes) become failed commands instead of crashing the runner, and the completion notification strips NUL bytes and records its result.
- Decode command output as UTF-8 across chunk boundaries so multi-byte text in patches and logs is not corrupted.
- Requeued worktree tasks continue in their existing branch and worktree instead of failing with "branch already exists", so runtime recovery and project continuation work in code queues.
- A handoff packet expires when its todo is recovered, so a stale accept can no longer reclaim a recovered or completed todo; the quota ledger serializes spend so concurrent slices are not lost.

### Project relay

- Let relay status reconciliation follow a relay task's revision lineage, so an item accepted after a revision round is completed instead of stalling the relay; independent duplicate lineages and lineages without exactly one accepted round still fail closed.
- Run scheduler relay maintenance only while holding the queue lock with no active task, and abandon a reconciliation write when the backlog changed after it was read, so concurrent agent edits are never overwritten.
- Retry a relay that was skipped because the queue was busy on a later idle scheduler tick, under the same fail-closed checks, only when the most recently enqueued backlog-bound task is completed and accepted, so a failed or canceled relay task still stops the chain; report it as `projectRelay` with `relayMaintenance` status.
- Skip the scheduler's relay scan when a cheap fingerprint of queue state and project relay files is unchanged, with an hourly full pass for in-place edits, and read each task file once per pass; an unreadable task file reports `relayMaintenance: "error"` instead of failing the tick.
- Treat duplicate or malformed backlog rows as unusable for relay predecessors, dependencies, and candidates instead of letting the last duplicate win.

### Installers

- systemd units now write `WorkingDirectory=` as the literal path (systemd does not decode escapes there), so scheduler and dashboard services start for workspaces whose path contains spaces or non-ASCII characters; the dashboard installer escapes `ExecStart=` by UTF-8 byte like the others. Installers, manage and smoke scripts resolve their own files with `fileURLToPath`, so a package installed under a path with spaces works.
- the OpenClaw and Hermes manifests are written before the scheduler is enabled, so a failed install is still uninstallable; reinstalling replaces an unchanged managed `AGENTS.md` block (a hand-edited one only with `--force`) and keeps the manifest consistent, so language or queue changes no longer block uninstall. OpenClaw uninstall stops and removes the dashboard service and gateway drop-ins it installed, upgrade keeps the recorded dashboard listen mode, and installers no longer repoint a dashboard that serves another workspace (`dashboard-autostart-install --force` overrides).

### Other fixes

- Project inference matches project names as whole tokens ("ui" no longer matches "build"), `json-value` checks compare JSON independent of key order, and applying the same revision plan (or `queue-revision-next`) twice no longer enqueues a duplicate revision without `--force`.
- Redaction is shared (`lib/redaction.mjs`) by evidence, execution ledger and dashboard: camelCase credentials are redacted, `fencing_token` and token counters stay visible. Evidence sealing recomputes `passed` from thresholds, scenarios and compatibility, and supports an HMAC seal via `LOOP_EVIDENCE_HMAC_KEY`; the unkeyed SHA-256 seal is documented as corruption detection only.
- Card-bound chat replies must name the generation they answer (`/approve gate_x@2`); each card button lists its `reply_command`, and a reply without one returns `generation_required` instead of always failing as stale.
- CLI flags now reject a missing value, a value that is the next flag, and non-integer numbers (`--timeout-ms 10m`). `run-loop-cron.sh` logs and alerts on an unreadable config and accepts an alert command with arguments. Patch headers with git-quoted non-ASCII paths are parsed, so the dirty-target check covers them. Removed the nonexistent `main` entry from `package.json`; CI runs adapter, production-trust and pack checks instead of repeating the competitive check.

## 0.15.21 - 2026-09-30

- Add opt-in reconciliation of mutable project relay backlog statuses against unique accepted done-task evidence, while preserving fail-closed project, backlog, and task-binding checks.
- Defer internal relay tasks and accept their bound project-relay markers in the OpenClaw route installer.

## 0.15.20 - 2026-09-29

- Add opt-in, source-preserving project backlog relay after accepted scoped tasks; fail closed on external or gated items, missing terminal authority, busy queues, and duplicates.
- Require a completed backlog-item binding and explicit in-progress terminal record for relay; reject missing or malformed authoritative backlogs instead of falling back to stale initial data.

## 0.15.19 - 2026-09-19

- Recover OpenClaw dispatcher launches rejected during Gateway restart drain by rotating the runtime session and requeueing the task.
- Match only explicit restart-admission signatures on non-zero exits, leaving unrelated HTTP 503 responses and successful diagnostic text untouched.

## 0.15.18 - 2026-09-18

- Recover non-zero dispatcher runs that report OpenClaw's missing user-visible-answer prompt by rotating the runtime session and requeueing the task.
- Preserve structured `incomplete_turn` and abandoned-liveness recovery even when a dispatcher wrapper exits successfully.
- Prevent successful recovered turns or ordinary task text that quotes the prompt from being misclassified and replayed.
- Add regression coverage for both recoverable failure and successful-output false-positive cases.

## 0.15.17 - 2026-09-13

- Stop OpenClaw doctor and disposable smoke probes from attaching the synthetic `doctor` account to dry-run notifications.
- Preserve normal account forwarding for real source-bound notifications while remaining compatible with OpenClaw installations that reject unknown account ids during dry-run validation.
- Add strict installer regression coverage that rejects any synthetic `--account doctor` delivery.

## 0.15.16 - 2026-09-13

- Resolve canonical project identifiers from nested checkpoint completion metadata so migrated project tasks continue against the correct authoritative backlog.
- Keep future external-action authorization gates deferred while safe local project work remains actionable.
- Add regression coverage for checkpoint-only project metadata and premature deferred-gate reconciliation.

## 0.15.15 - 2026-08-31

- Lock a task-level accepted terminal checkpoint monotonically so later broader-project governance cannot reopen or overwrite the completed task.
- Require fully materialized, source/actor/generation-bound Human Gate artifacts before moving tasks to waiting or sending actionable notifications.
- Fail closed for incomplete or non-authoritative Gate artifacts, and keep dry-run previews free of actionable reply commands.
- Add regressions for broader-project scope creep after task acceptance, empty/unbound gates, authoritative waiting placement, and notification consistency.

## 0.15.14 - 2026-08-30

- Add one authoritative cross-interface Human Gate command core for Dashboard and trusted chat adapters, with strict source binding, generation fencing, idempotency receipts, confirmation escalation, and fail-closed handling of ordinary chat.
- Upgrade quota checks into a runtime decision engine covering token, time, cost, and turn budgets, verified-only spend, idle-free accounting, scheduler hints, and audited safe fallback work.
- Productize the durable multi-agent control plane with agent registration, explainable matching, targeted wakeups, peer collaboration, fenced handoffs, conflict/orphan governance, and cross-runtime conformance evidence.
- Extend the operator workspace, OpenClaw installer, doctor, smoke, and bundled skill to expose and verify the new gate, quota, team, and project-control capabilities.

## 0.15.13 - 2026-08-28

- Add the project-first read-only operator workspace with terminal contracts, milestone/project status separation, revision lineage, human gates, external-action reservations, and acceptance/final-judge timelines.
- Couple the Dashboard service to OpenClaw and Hermes gateway startup and verify the wiring in platform doctors and installer self-tests.
- Support fail-closed `localhost` and Tailnet-only Dashboard listening modes without binding all network interfaces.

## 0.15.12 - 2026-08-28

- Fix public CI setup on repositories that intentionally do not commit an npm lockfile.

## 0.15.11 - 2026-08-28

- Add a transactional state kernel with typed effects, receipt chaining, CAS/fencing, exact-effect replay, crash recovery, and completion fencing.
- Add the public Goal API and five-command primary CLI while preserving advanced commands.
- Add public CI and seven competitive acceptance fixtures.

## 0.15.10 - 2026-08-28

- Materialize human-input gates only for permissions or external conditions that are explicitly missing and needed now; preserve authorized, consumed, future, and conditional boundaries as audit context instead of repeatedly blocking project progress.
- Honor project standing authorization for in-scope production backup, deploy, restart, readiness, restore, and rollback work while keeping publication, credential, destructive, and other excluded actions gated.
- Resolve checkpoint-bound subproject backlogs when deciding whether safe project work remains, with regression coverage for current blockers, dormant gates, and publication boundaries.

## 0.15.9 - 2026-08-25

- Clarify that the disposable OpenClaw smoke may write required checkpoint and verification artifacts only inside its temporary Loop runtime queue while user/project files, configuration, credentials, and external state remain read-only.
- Add regression coverage that rejects contradictory smoke permission wording or a missing checkpoint requirement.

## 0.15.8 - 2026-08-25

- Preserve every non-blocking risk from the effective terminal checkpoint in `final_judgement.residual_risks`, including accepted project completions without a continuation action.
- Deduplicate repeated terminal risks while retaining the accepted completion outcome.
- Add regression coverage proving accepted terminal checkpoints keep their operational risks visible.

## 0.15.7 - 2026-08-24

- Prevent accepted phase checkpoints from producing `ready_to_apply` when they explicitly mark project completion as `in_progress`, including both string and object completion forms.
- Preserve unresolved checkpoint risks in the final judgement and treat a concrete continuation action as project work that must continue instead of terminal completion.
- Use an accepted terminal contract as the authoritative project-completion source when no separate acceptance ledger is configured.
- Reconcile stale optional post-completion authorization gates into `done` rather than `canceled`, while retaining fail-closed behavior for real blockers.
- Add regression coverage for premature terminal judgement, terminal-contract status projection, and historical stale-gate reconciliation.

## 0.15.6 - 2026-08-24

- Allow project configurations to use an external authoritative `backlogSource` without duplicating an embedded backlog registry.
- Keep project status fail-closed when neither an embedded backlog nor an external backlog source is configured.
- Suppress false registry-drift findings when no embedded projection is intentionally present, while retaining drift detection when both representations exist.
- Add regression coverage for external-only authoritative project backlogs.

## 0.15.5 - 2026-08-24

- Treat embedded-runtime `incomplete_turn` / abandoned-liveness trailers as recoverable interruptions even when the dispatcher wrapper exits zero, preventing partial work from being accepted or stale human gates from being replayed.
- Keep future paid, deployment, and publication authorization boundaries deferred while an unrelated safe project backlog item remains actionable.
- Reconcile an already-materialized premature deferred gate by superseding it and restoring the project carrier to the runnable queue.
- Resolve the authoritative project from checkpoint milestones when a task still carries a broader parent project id.

## 0.15.4 - 2026-08-22

- Preserve source conversation and project metadata across revision planning, direct revision enqueue, and saved-plan application.
- Refuse to create an unroutable revision when a routed source task has lost its required channel or target.
- Materialize a human-input gate for the newest authoritative project carrier when it finishes blocked, while continuing to suppress historical failed-task replay.
- Add regression coverage for routed revision inheritance and blocked project gate delivery.

## 0.15.3 - 2026-08-22

- Remove workspace-specific Ironman queue and dispatcher instructions from the distributed skill.
- Resolve the installed queue and managed wrapper from each OpenClaw workspace, while keeping existing queue data untouched.
- Add a distribution self-test that rejects host-specific dispatcher leakage in future packages.

## 0.15.2 - 2026-08-21

- Enrich terminal notifications with final judgement, checkpoint summary, verification count, blockers, and next action.
- Link successful terminal notification ledgers back into queue run artifacts while preserving idempotent delivery.
- Materialize only actionable deferred human gates, preserve project standing authorizations in task contracts, and allocate append-only checkpoint identifiers when replanning.

## 0.15.1 - 2026-08-20

- Keep generated OpenClaw and Hermes scheduler services healthy when asynchronous human or terminal notification delivery fails, while preserving notification logging and retries.

## 0.15.0 - 2026-08-20

- Reconcile project-scoped human gates against the authoritative project contract and acceptance ledger, superseding stale or optional deferred gates without replay.
- Strengthen doctor and project status checks for structured gate context, acceptance-ledger drift, execution-ledger reconciliation, and project completion.
- Make active-task supersession project-aware across active and waiting tasks, and add end-to-end regression coverage for durable gate materialization.

## 0.14.0 - 2026-08-14

- Add the platform-neutral runtime adapter SDK v1 with OpenClaw, Hermes, Codex CLI, and Claude Code factories, shared conformance tests, fail-closed effects, redacted telemetry, migration guidance, and a credential-free demo.

## 0.13.0 - 2026-08-14

- Add versioned OpenClaw, Hermes, and custom runtime adapter contracts with a shared conformance suite.
- Add a checksummed, fsync-backed durable journal with replay, snapshots, migration, backup/restore, and fail-closed unknown-outcome handling.
- Add deterministic multi-worker canary and isolated live-runtime soak tooling, a credential-free demo, and a non-destructive customized-Ironman upgrade planner.
- Add unified production-trust acceptance and an idempotent acceptance refresh command so detached long-running evidence invalidates stale final judgements.

## 0.12.0 - 2026-08-13

- Add P3 read-only Operator Dashboard, normalized schema, loopback HTTP/JSON API, static export, inspect and health commands.
- Integrate P0 gates, P1 reconciliation and P2 ownership/lease/handoff projections with legacy artifacts.
- Add redaction, traversal/XSS/bind protections and deterministic/security/performance coverage.

## 0.11.0 - 2026-08-13

- Add Human-Gate Lifecycle v2 parked waits for human input and external conditions, configurable timeout/reminder/escalation policy, durable idempotent notification evidence, verified recovery signals, and exactly-once execution-boundary metadata.
- Extend `queue-status` with operator-visible waiting states and add `queue-park`, `queue-wait-tick`, and `queue-wait-resume` commands.
- Add a VPS-down/SSH-banner-timeout regression fixture proving throttled reminders, preserved unconsumed authorization, verified resume, and restart-safe idempotency.
- Add the durable Action Idempotency and Reservation Contract with immutable request fingerprints, scoped authorization ledger, atomic leased claims and fencing tokens, settlement/release evidence, unknown-outcome reconciliation, paid-call/notification/deployment adapters, operator CLI commands, and backward-compatible artifact import.
- Add concurrency and crash-restart acceptance coverage while preserving Human-Gate Lifecycle v2.
- Add the P2 Multi-Agent Control Plane: typed todos, agent capability registration, deterministic atomic claim with lease/fencing, dependency and quota eligibility, durable handoff, orphan recovery, legacy import, ownership audit, CLI, schema, docs, and P0/P1 safety integration.

## 0.10.0 - 2026-08-11

- Add OpenClaw installer language adaptation with `--language auto|en|zh`.
- Auto-select Chinese for Chinese locales and English for all other or missing locales; explicit language selection takes precedence.
- Persist the resolved language in queue configuration and installer manifests, and localize generated conversation instructions, worker prompts, progress reports, human-input gates, and terminal notifications.

## 0.9.1 - 2026-08-11

- Recognize explicit `用 loop engineering` requests that ask to align, complete, enhance, develop, or build a system as executable Loop tasks instead of direct chat.
- Make the generated OpenClaw conversation wrapper fail closed when channel, target, account, or message-id routing metadata is missing, preventing unscoped human-gate and terminal tasks.
- Document the mandatory wrapper and notification-delivery postcondition, and add regression coverage for the original Growth OS phrasing and missing-source failure.

## 0.9.0 - 2026-08-08

- Add a native Hermes Agent conversation integration with a plan-first installer, `hermes -z` one-shot worker dispatcher, `hermes send` notifier, managed scheduler, and source-bound delivery routing.
- Add a read-only Hermes doctor and disposable end-to-end smoke covering task contracts, checkpoints, final judgement, human-gate scanning, and terminal notification return.
- Add Hermes integration self-tests, including real systemd unit verification for paths containing spaces and non-ASCII characters.
- Add an explicit cross-platform installation confirmation summary to both OpenClaw and Hermes plans, showing the target platform, absolute CLI path, workspace, queue, scheduler, notification routing, and write status before installation.

## 0.8.5 - 2026-08-08

- Fixed generated systemd scheduler units so `WorkingDirectory` and `ExecStart` use unquoted, byte-safe systemd path escapes.
- Added real `systemd-analyze verify` coverage for scheduler paths containing spaces and non-ASCII characters.

## 0.8.4 - 2026-08-07

- Reclaim queue locks immediately when their recorded owner PID no longer
  exists, even if the lease has not expired. Scheduler status no longer reports
  those dead-owner locks as live, and an orphaned `active/` task forces recovery
  on the next timer wake-up instead of waiting for scheduler backoff or lease
  expiry.

- Distinguish one-time secret human inputs from durable non-sensitive decisions
  and attestations, so review approvals remain available as structured evidence
  while OTPs, passwords, tokens, and credential values are still destroyed after
  consumption.
- Restrict human-gate reconciliation to the final judgement's effective
  checkpoint set for every outcome, preventing a project-in-progress tick from
  resurrecting historical waiting gates after a newer checkpoint clears them.
- Allow an explicitly superseded human gate to requeue a task from `waiting/`
  through the normal queue CLI instead of requiring a manual file move.

## 0.8.3 - 2026-08-07

- Select the latest single-milestone checkpoint by durable checkpoint identity/sequence instead of regenerated acceptance-review timestamps, preventing a lexically late legacy `cp9` review from overriding a blocked `cp46+` checkpoint.
- Limit blocked human-input notification to the final judgement's effective checkpoint set, move blocked tasks from `failed/` into `waiting/`, and make the local Ironman scheduler run human-gate and terminal notification reconciliation after each notified tick.

## 0.8.2 - 2026-08-07

- Classify transcript-compaction timeouts and selected transport failures as recoverable runtime interruptions instead of development revisions. Preserve accepted checkpoints, rotate the worker session, and return the same project task to the queue with bounded recovery attempts.
- Bound long-lived project sessions by rotating the worker session after a configurable number of successful project ticks (`retry.sessionMaxTicks`, default 10).

## 0.8.1 - 2026-08-07

- Make the standard OpenClaw installer and upgrade path install and enable a managed per-queue systemd user scheduler, configure required scheduler heartbeats by default, and use an absolute packaged CLI path so systemd does not depend on an interactive shell `PATH`.
- Make uninstall disable and remove the managed scheduler units, while retaining queue runtime and refusing to overwrite locally modified managed units.

## 0.8.0 - 2026-08-07

- Add project-aware completion semantics: accepted milestones return project tasks to `inbox/` as `project_in_progress` until an explicit project terminal contract is accepted.
- Replace filename/tail-based checkpoint judgement with milestone lineage, revision ancestry, sequence, and recency so resolved historical blockers and `cp10` ordering cannot corrupt the final judgement.
- Separate current blockers from `deferred_gates`, and preserve future authorization boundaries without blocking safe local backlog work.
- Add a durable human-input lifecycle with a distinct `waiting/` queue state. Inputs received while queued, active, failed, or canceled are delivered on the next safe tick, consumed once, and closed by a successor checkpoint.
- Keep one-time secrets out of task bodies and ordinary JSON artifacts. Store them in permission-restricted temporary files, pass only references and hashes, and destroy plaintext after dispatch.
- Recover orphaned `active/` tasks immediately after a new runner acquires the queue lock. The task is atomically returned to `inbox/`, recovery metadata is retained, and the same tick resumes from durable checkpoints instead of leaving a zombie active task until the stale timeout.
- Add required scheduler heartbeat health checks. A queue with `scheduler.required=true` and queued work now fails `doctor` with `scheduler_missing` when no fresh external scheduler tick has been observed.
- Add regression coverage for project continuation, checkpoint lineage and ordering, human-input state transitions and redaction, orphan recovery, and scheduler heartbeat fail-closed behavior.

## 0.7.2 - 2026-08-06

- Keep `ready_for_human_review` tasks out of `done/` until an explicit human decision is recorded; emit a scoped acceptance notification, fail closed when delivery routing is missing, and transition approved tasks to `completed` only after approval.
- Forward configured human-gate policy into generated task contracts so queue state and final judgement agree.
- Add regression coverage for the complete `ready_for_human_review → approve → completed` lifecycle.

## 0.7.1 - 2026-08-05

- Make the standalone ClawHub skill self-sufficient by documenting the official npm package, GitHub repository, Node.js requirement, license, and installation commands.
- Distinguish installing the skill, installing the CLI, and integrating the CLI with OpenClaw.
- Add plan, confirmed install, doctor, and disposable smoke commands for a verifiable OpenClaw deployment.
- Require checking an exact workspace source path before using the source-only CLI fallback.

## 0.7.0 - 2026-08-05

- Rename the project, npm package, GitHub repository, and bundled skill to Taskforce Loop Engineering.
- Keep the `loop-engineering` and `agent-loop` CLI commands for backward compatibility.
- Add the explicit conversation contract for immediate execution, queue-only overrides, active-task amendments, and safe supersede lineage.
- Require project-level terminal contracts, complete backlogs, acceptance evidence, and precise milestone-versus-project completion reporting.
- License the project under Apache License 2.0.

## 0.6.0 - 2026-08-02

- Add structured `json-value` checks with RFC 6901 pointers and expected/actual drift evidence.
- Add read-only `repair-plan` output for failed loop checks; no automatic apply mode exists.
- Add the standard OpenClaw integration lifecycle: plan-only install, confirmed install, read-only doctor, disposable end-to-end smoke, hash-audited upgrade, and safe uninstall.
- Make the generated conversation wrapper supersede an active loop when a new explicit `走 loop` correction arrives: record replacement lineage, stop the old dispatcher process group or next safe checkpoint, and start the replacement after lock release. Explicit queue-only wording still suppresses execution.
- Add active-task amendments: `继续当前 loop，补充要求：…` keeps the same worker session, writes versioned amendment artifacts, updates task/dev/acceptance plans, and makes checkpoints acknowledge the applied amendment version.
- Add source-bound live progress delivery for conversation loops: ordered phase milestones, five-minute worker heartbeats, live checkpoint watching, and idempotent per-task progress ledgers.
- Add `run-queue-drain` with `--max-tasks` to process a queue serially until empty without allowing overlapping workers in the same queue.
- Run each loop task in a configured worker agent's isolated `loop-task-<task-id>` session and mark prompts as already loop-managed to prevent recursive routing.
- Preserve source channel, target, account, and reply metadata for idempotent asynchronous human-gate and terminal notifications.
- Preserve formal queue runtime and evidence during uninstall, and refuse upgrade/removal when installer-managed content has drifted.
- Include configuration drift and OpenClaw integration tests in the default package check.
- Validate the worker during install planning; auto-select existing `main` or a sole available agent, and fail clearly instead of creating or referencing a missing agent.

## 0.5.0

- Add conversation routing, resumable human-input gates, source-bound notifications, and goal-directed strategy transitions.
