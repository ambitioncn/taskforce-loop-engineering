# Taskforce Loop Engineering

## Getting work done

To have an agent work tasks, use a queue: install a chat integration
([OpenClaw](#openclaw-conversation-installer), [Hermes](#hermes-agent-conversation-installer) or [WorkBuddy](#workbuddy-installer-macos)),
or set up a queue yourself with `queue-init`, `enqueue` and `run-queue` (see
[Queue Runner](#queue-runner)).

## Goal interface (for programs)

The Goal commands record and advance a goal's state for a program that runs
its own worker; `run` records a transition, it does not start an agent, and
the commands print JSON. They are `init`, `run`, `status`, `review`, and `doctor`:

```sh
loop-engineering init --id demo --goal "Deliver the complete verified result"
loop-engineering run --id demo
loop-engineering status --id demo
loop-engineering review --id demo --decision revise --reason "change strategy"
loop-engineering doctor --id demo
```

Node.js callers can use `Goal.init/run/status/review/doctor`. Existing queue, project, revision, human-gate, reservation, dashboard, and worktree commands remain supported as advanced commands. See [the transactional kernel and migration guide](docs/transactional-kernel-and-goal-api.md).

[![production trust](https://github.com/ambitioncn/taskforce-loop-engineering/actions/workflows/production-trust.yml/badge.svg)](https://github.com/ambitioncn/taskforce-loop-engineering/actions/workflows/production-trust.yml)

## Platform-neutral adapter SDK

OpenClaw, Hermes, Codex CLI, and Claude Code share the versioned runtime
contract in `lib/runtime-adapter-sdk.mjs`. Start without credentials or network
access with `npm run demo:adapter`, then verify every runtime using
`npm run check:adapters`. See [docs/runtime-adapter-sdk.md](docs/runtime-adapter-sdk.md)
for the contract, compatibility matrix, migration, and extension guide.

## 0.13 production trust

The local production-trust contract, runtime adapter v1, durable journal,
multi-worker canary, non-destructive Ironman upgrade planner, safe demo and
unified acceptance are documented in
[docs/production-trust-contract.md](docs/production-trust-contract.md). Run
`npm run check:production-trust`; external publishing and deployment remain
separately authorized actions. The command writes integrity-sealed evidence and
a redacted public summary to `.production-evidence/`. The default canary is
offline and fixture-only: it performs no model call or external side effect.
Copy `templates/github-production-trust.yml` into `.github/workflows/` only
when publication is separately approved.

## Operator dashboard (P3)

Version 0.12 adds a dependency-free operator projection over projects, queues, P0 gates, P1 action reservations and P2 typed todo ownership. Use `dashboard-inspect`, `dashboard-health`, `dashboard-export`, or `dashboard-serve`. Gateway autostart installation supports local-only and Tailnet-only listening without binding all interfaces. Human Gate decisions from the dashboard require an operator token from `dashboard-operator-add`; they decide P0 gates, not queue tasks waiting for an answer or a review (use `queue-human-input-resolve` and `queue-human-decision` for those). See [docs/operator-dashboard.md](docs/operator-dashboard.md) for API, security and schema details.

The consolidated P0-P3 local release contract and evidence ledger are recorded in [docs/release-0.12-acceptance.md](docs/release-0.12-acceptance.md). Publishing, tagging, pushing, and production installation remain separate release actions.

## Action idempotency and reservation

Every side-effecting action must reserve a durable idempotency key before an
adapter is invoked. The reservation binds a canonical request fingerprint to an
authorization scope. A worker then atomically claims a lease and receives a
monotonic fencing token; only that token can settle the action or release its
reservation. Paid API, notification, and deployment adapters expose the same
lifecycle from `lib/action-reservations.mjs`.

```bash
loop-engineering action-reserve --idempotency-key task:step:attempt \
  --kind paid_api --authorization-scope approval:task:provider \
  --request-json '{"model":"example","requestDigest":"sha256"}'
loop-engineering action-claim --idempotency-key task:step:attempt \
  --owner worker-1 --lease-ms 60000
loop-engineering action-settle --idempotency-key task:step:attempt \
  --fencing-token 1 --evidence upstream-request-id
```

An expired claim becomes `unknown`, not runnable. Operators must inspect and
reconcile it as `accepted` (durably settle and consume authorization) or
`not_accepted` (return to reserved) using `action-inspect` and
`action-reconcile`. This is the crash boundary that prevents blind replay and
double spend after an upstream acceptance whose local commit was interrupted.
Terminal records retain settlement or release evidence and an append-only event
history under `runtime/loops/action-reservations/`.

## Human-Gate Lifecycle v2

Park work without treating an external dependency as failure or repeatedly
retrying a privileged action:

```bash
loop-engineering queue-park --queue agent-tasks --task-id <id> \
  --wait-kind external_condition --reason "SSH banner timed out" \
  --wait-timeout-ms 86400000 --reminder-interval-ms 3600000 \
  --escalation-interval-ms 86400000 --max-reminders 3

loop-engineering queue-wait-tick --queue agent-tasks \
  --notify-command '<source-bound notifier>'

loop-engineering queue-wait-resume --queue agent-tasks --task-id <id> \
  --verified --recovery-signal 'probe=vps-1;ssh_banner=verified'
```

`queue-status --json` distinguishes `waiting_for_human`,
`external_condition_wait`, `timed_out_or_escalated`, and `runnable` state.
Reminder and escalation sends are throttled and leave durable evidence under
`runtime/loops/<queue>/wait-notifications/`. Timeout never rejects a task,
consumes a stored authorization, or repeats an action. Verified resume preserves
the original task/wait identity and exactly-once execution boundary.

Durable loop engineering for repeated agent work on OpenClaw and Hermes Agent. It provides a small
Node CLI that executes JSON loop specs, records append-only run artifacts, and
uses a circuit breaker to escalate repeated failures.

It also includes a small durable task queue runner for explicit loop-managed
work handoffs, plus an assisted code queue mode that runs each task in an
isolated git worktree.

## Install

The npm CLI is licensed under [Apache-2.0](LICENSE). The
[skill distributed through ClawHub](https://clawhub.ai/ambitioncn/skills/taskforce-loop-engineering)
contains instructions and reference documents licensed under
[MIT-0](https://spdx.org/licenses/MIT-0.html). The CLI is installed separately.

Review the [security guide](skills/taskforce-loop-engineering/references/security.md) for npm provenance, permissions and removal before installing from npm.

```bash
npm install -g taskforce-loop-engineering@0.16.53
```

Or run without installing:

```bash
npx -p taskforce-loop-engineering@0.16.53 loop-engineering --help
```

### Upgrading while loops run

An upgrade never stops a running task: the runner keeps the code it started
with, and the next scheduler tick uses the new version. To upgrade with
nothing running (recommended before reinstalling an integration), pause the
queue first. A paused queue still accepts requests but takes no task; a task
already running finishes.

```bash
loop-engineering queue-pause --queue <name> --reason upgrade --wait
npm install -g taskforce-loop-engineering@0.16.53
loop-engineering queue-resume --queue <name>
```

`--wait` returns once no task is active (exit 1 after `--timeout-ms`, one hour
by default). `queue-status` and the dashboard show a paused queue, and a chat
request routed while paused says it runs after the resume. A paused scheduler
tick changes nothing, so its schedule picks up where it was.

## OpenClaw conversation installer

Installing the npm package alone does not intercept chat messages or choose an
execution agent. Use the OpenClaw installer to plan a conversation integration:

```bash
loop-engineering-openclaw-install \
  --root /path/to/openclaw/workspace \
  --queue agent-tasks
```

The installer accepts `--language auto|en|zh`. `auto` is the default: Chinese
locales install Chinese conversation rules and notifications; all other or
missing locales install English. Use `--language en` or `--language zh` to
override locale detection explicitly.

The installer reads `openclaw agents list --json` during the plan. Without
`--worker-agent`, it chooses an existing `main`, or the only available agent
when exactly one exists. If there is no unambiguous choice, it fails with the
available agent ids and asks for `--worker-agent`; it never creates an agent.
An explicitly selected worker must already exist.

The default is read-only and prints an installation confirmation summary with
the target platform, absolute platform CLI path, workspace, queue, scheduler,
notification routing, and whether writes are enabled. After review,
install the queue, configurable worker dispatcher, atomic route-and-run wrapper,
channel-neutral asynchronous notifier, workspace health preflight, and managed
`AGENTS.md` routing block with:

```bash
loop-engineering-openclaw-install \
  --root /path/to/openclaw/workspace \
  --queue agent-tasks \
  --worker-agent main \
  --confirm-install
```

In an English installation, conversation requests can use forms such as:

- `Use Loop Engineering to fix this issue.`
- `Run this through Loop Engineering.`
- `Queue this only; do not run it yet.`
- `Continue the current loop with this amendment: ...`

Chinese installations provide equivalent Chinese conversation rules and
examples. The generated dispatcher uses a per-task session key of
`agent:<worker-agent>:loop-task-<task-id>` and explicitly marks the task as
already loop-managed to prevent recursive re-enqueue. Existing generated files
are not overwritten unless `--force` is supplied after review. The installed
conversation policy treats an explicit Loop Engineering request as enqueue plus
immediate execution; explicit queue-only wording remains the override.
"Upgrade Loop Engineering" is a request to maintain the tool, not to run a
task through it. Do not retry a direct result with an execution prefix
unless the user explicitly requested Loop execution.
The confirmed installer also creates and enables a managed per-queue systemd
user timer. It wakes the adaptive scheduler once per minute; the persisted
scheduler cadence still decides whether work is due. Generated queue configs
require a fresh scheduler heartbeat, so queued work fails `doctor` with
`scheduler_missing` instead of waiting indefinitely when the timer is absent.
After every installed runner tick, the wrapper idempotently scans human-input
gates and terminal tasks. The generated notifier delivers through
`openclaw message send` using the task's recorded `channel`, `target`, `account`,
and `reply_to`; it refuses delivery when channel or target metadata is missing.

Validate the installation without sending a real message:

```bash
loop-engineering-openclaw-doctor \
  --root /path/to/openclaw/workspace \
  --queue agent-tasks \
  --worker-agent main
```

The doctor checks generated files, queue wiring, the OpenClaw CLI, the selected
worker agent, and a notification dry-run. It reports `externalWrite: false` and
uses `openclaw message send --dry-run` for the delivery probe.

After doctor passes, run the disposable end-to-end smoke:

```bash
loop-engineering-openclaw-smoke \
  --root /path/to/openclaw/workspace \
  --queue agent-tasks \
  --worker-agent main
```

It creates a uniquely named temporary queue, routes a read-only task through
the configured worker session, verifies task contract/development plan/
acceptance plan/final judgement artifacts, scans human gates, and exercises the
terminal return with notification dry-run. The temporary config and runtime are
removed in a guarded `finally` block. Use `--keep-artifacts` only for explicit
debugging review.

Plan upgrades or removal before changing an existing integration:

```bash
loop-engineering-openclaw-manage --root /path/to/workspace --action upgrade-plan
loop-engineering-openclaw-manage --root /path/to/workspace --action upgrade --confirm-upgrade
loop-engineering-openclaw-manage --root /path/to/workspace --action uninstall-plan
loop-engineering-openclaw-manage --root /path/to/workspace --action uninstall --confirm-uninstall
```

The installer manifest records SHA-256 hashes for generated files, systemd
units, and the exact managed `AGENTS.md` block. Upgrade/uninstall refuses when
managed content was edited. Upgrade installs and enables the scheduler for
older managed integrations. Uninstall first disables the timer, then removes
only clean managed files, units, and that exact instructions block; queue
runtime is explicitly retained. The manifest lives in the workspace, so the
manager only touches units in your own systemd user directory and only runs
`systemctl`/`openclaw`/`tailscale` as found on `PATH`; if the install used other
binaries, pass them again with `--systemctl-bin`, `--openclaw-bin` or
`--tailscale-bin`. One integration manages one queue: to change `--queue`,
uninstall first. The per-user Dashboard stays while another integration in the
same workspace (Hermes) still records it.

The manifest is written before the scheduler is enabled, so an install that
fails part-way can still be uninstalled. Reinstalling (for example with another
`--language` or `--queue`) replaces the managed `AGENTS.md` block when it is
unchanged since the last install; a hand-edited block is only replaced with
`--force`. The dashboard service is shared by every workspace of a user: an
install leaves a dashboard that serves another workspace untouched and reports
it as skipped (the doctors then report it as not managed here), and uninstall
stops and removes the dashboard only when it is a unit this package generated
for this workspace and the other integration no longer uses it. Installs and
upgrades keep the listen mode and extra host names of this workspace's
existing dashboard unless `--dashboard-listen` or `--allowed-host` is passed
(the OpenClaw and Hermes integrations share it), and restart the dashboard if
it is running so the new unit and code take effect. Each manage action needs
its own flag: `--confirm-upgrade` for upgrade, `--confirm-uninstall` for
uninstall. A recorded binary is accepted when it is the same file as the one on
`PATH` (for example `/bin/systemctl` and `/usr/bin/systemctl`).

With `--dashboard-listen tailscale` the dashboard answers its Tailscale address
and, when `tailscale status --json` reports them, the machine's MagicDNS names
(`myhost.tailnet.ts.net:4174` and `myhost:4174`). If they cannot be discovered
the installer prints a hint and the dashboard answers only the address; add
other names with `--allowed-host name[:port]` (repeatable; the port defaults to
4174). The installers record these hosts in their manifest so upgrades keep
them.

Scheduler units are named per user and queue (`openclaw-loop-<queue>-scheduler`,
`hermes-loop-<queue>-scheduler`), not per workspace, so two workspaces of one
user need different `--queue` names. An install refuses, even with `--force`,
a scheduler unit that runs another workspace, and names its
`WorkingDirectory`. The doctors check the queue recorded in the install
manifest unless `--queue` is given.

## Hermes Agent conversation installer

Hermes Agent is supported through a native dispatcher and notifier while the
platform-neutral Loop Engineering CLI continues to own durable task state,
checkpoints, revisions, and final judgement. Generate a read-only plan first:

```bash
loop-engineering-hermes-install \
  --root /path/to/hermes/workspace \
  --queue agent-tasks
```

After review, install the Hermes one-shot worker dispatcher, `hermes send`
notifier, queue wrapper, workspace routing instructions, and managed systemd
user timer:

```bash
loop-engineering-hermes-install \
  --root /path/to/hermes/workspace \
  --queue agent-tasks \
  --confirm-install
```

Both systemd installers (OpenClaw and Hermes) check that the user's systemd
manager keeps running after logout (lingering). Without it, the scheduler's
user timer stops after a reboot or an SSH logout, and the loop does not move
until the user logs in again. The installer only reports this, with the
command to run; add `--enable-linger` to have it run
`loginctl enable-linger <user>` (no sudo; when the system refuses, it prints
the `sudo` command). Lingering keeps all of that user's services running, not
only the loop, so it is never turned on without the flag. The doctors warn
(`linger_disabled`) while it is off. On macOS the WorkBuddy LaunchAgent runs
only while the user is logged in.

Like the OpenClaw installer, the read-only Hermes plan prints the target
platform, absolute Hermes CLI path, workspace, queue, scheduler, notification
routing, and write status before `--confirm-install` can enable changes.

One queue has one queue config and dispatcher, so when a workspace also has the
OpenClaw integration, install Hermes on another queue (for example
`--queue hermes-tasks`). Either installer refuses, even with `--force`, the
queue the other integration manages. If an earlier version installed both on
one queue, the doctors (`queue_not_shared`), installers and managers print the
steps to separate them: uninstall the integration that queue's config now
dispatches to, upgrade the other to restore its queue config, then reinstall
the first with its own `--queue`.

The dispatcher invokes `hermes -z` (`--oneshot`) with the managed task contract and artifact
paths. Notifications invoke `hermes send --to` without an LLM call. Conversation
routing must preserve `--source-target` in Hermes
`platform:chat_id[:thread_id]` form so progress, human gates, and terminal
results return to the correct chat. The installer records the absolute Hermes
executable path so systemd does not depend on an interactive shell `PATH`. The
scheduler uses systemd rather than a
Hermes Cron agent session, so queue continuity remains entirely artifact-based.
This managed installer currently targets Linux hosts with systemd user services;
the platform-neutral core CLI can still run manually on other Hermes platforms.

Validate the integration and then run a disposable read-only end-to-end smoke:

```bash
loop-engineering-hermes-doctor \
  --root /path/to/hermes/workspace

loop-engineering-hermes-smoke \
  --root /path/to/hermes/workspace
```

Both use the queue recorded at install unless `--queue` is given.

The doctor checks the Hermes CLI, `hermes send`, generated files, queue wiring,
and a delivery dry-run. After a package upgrade, it also warns when a generated
dispatcher, wrapper or notifier is out of date (or was edited by hand) and prints
the installer command that regenerates it; rerunning with `--force` also rewrites
the queue config, scheduler units and managed `AGENTS.md` block, so back up local
changes first. The smoke creates a temporary queue, executes a bounded
Hermes worker task, verifies contract/plan/final-judgement artifacts, tests the
notification return path without sending externally, and removes its artifacts.

Remove the integration with the plan-first manager:

```bash
loop-engineering-hermes-manage --root /path/to/hermes/workspace --action uninstall-plan
loop-engineering-hermes-manage --root /path/to/hermes/workspace --action uninstall --confirm-uninstall
```

Like the OpenClaw manager, it reads `runtime/loop-engineering-hermes-install.json`,
refuses while a generated file, scheduler unit or the managed `AGENTS.md` block
was edited after install, disables the scheduler timer, removes the generated
files, units and managed block, and stops and removes the Dashboard service and
`hermes-gateway.service` drop-in only while they are still what this install
wrote and no OpenClaw integration in the workspace still uses the Dashboard.
Queue runtime and evidence under `runtime/loops/<queue>/` and
`configs/loops/workspace-health.json` are kept. A non-default systemctl used at
install must be passed again with `--systemctl-bin`. Upgrade by rerunning the
installer with `--confirm-install --force` (the doctor prints the command with
the recorded `--dashboard-listen` and `--allowed-host` values); to change
`--queue`, uninstall first.

## WorkBuddy installer (macOS)

In [WorkBuddy](https://www.workbuddy.cn/) you ask for Loop Engineering in a
conversation; WorkBuddy queues the request, and a system job (a LaunchAgent)
runs the queue outside WorkBuddy, working each task with the standalone
CodeBuddy CLI. This is the same split as the OpenClaw and Hermes integrations
(the chat app queues, a system timer runs), with launchd in place of a systemd
user timer.

Windows is not supported. Versions 0.16.11 to 0.16.18 could install the
WorkBuddy integration on Windows; the installer now refuses there. WSL does
not help here: WorkBuddy is a desktop app, and WSL (Linux) works for the
OpenClaw and Hermes integrations only. With WorkBuddy on Windows, stay on
0.16.18, or remove an existing integration with
`loop-engineering-workbuddy-manage --action uninstall --confirm-uninstall`
(the doctor prints this command for a Windows install instead of reinstall
advice).

Install and log in the standalone CLI once:

```bash
npm install -g @tencent-ai/codebuddy-code
codebuddy   # type /login, finish signing in, then /exit
```

Then plan, install, check and smoke-test the integration, in Terminal:

```bash
loop-engineering-workbuddy-install --root /path/to/workspace
loop-engineering-workbuddy-install --root /path/to/workspace --confirm-install
loop-engineering-workbuddy-doctor --root /path/to/workspace --probe
loop-engineering-workbuddy-smoke --root /path/to/workspace
```

The confirmed install writes, in the workspace, the queue config,
`scripts/loops/workbuddy-loop-dispatch.mjs` (the worker dispatcher),
`scripts/loops/workbuddy-loop.mjs` (`route`, `run-once`, `scheduler-tick` and
`kick`) and an install manifest. Outside it, it writes:

- a LaunchAgent, `~/Library/LaunchAgents/com.taskforce-loop-engineering.workbuddy.<id>.plist`
  (one per workspace and queue), which runs `scheduler-tick` every minute and
  is loaded with `launchctl bootstrap`. The scheduler's log is
  `runtime/loops/<queue>/scheduler/scheduler.log`.
- the user-level skill `~/.workbuddy/skills/taskforce-loop-workbuddy/SKILL.md`,
  which WorkBuddy shows in its Skills panel and loads in every workspace. In a
  workspace with the integration it routes Loop Engineering requests; in one
  without, it offers to install it there (plan first, `--confirm-install` only
  after the user agrees). A skill of that name you wrote yourself is not
  overwritten without `--force`.

Why the work does not run inside WorkBuddy: WorkBuddy's sandbox asks before any
command reads the CodeBuddy login
(`~/Library/Application Support/CodeBuddyExtension/Data/Public/auth/`), and
nobody can answer for a background command, so the CLI runs logged out there;
WorkBuddy scheduled tasks also run at most once an hour. No WorkBuddy
scheduled task is needed.

- `route` queues an explicit request and asks the scheduler to run the job at
  once (`launchctl kickstart`); the tick it starts runs the
  queue even after idle backoff. If the scheduler does not answer, the next
  minute's tick does. `route`
  reports whether the request was queued, amended the active task, or was not
  queued because it is not an explicit Loop Engineering request.
- The dispatcher runs `codebuddy -p --output-format json --permission-mode auto`
  (`--permission-mode` and `--model` are installer options). It strips any
  `CODEBUDDY_*` variables a WorkBuddy shell sets, and counts a turn as done only
  when the CLI's JSON transcript ends in a successful result: the CLI exits 0
  even when it is not logged in, which stops the task as `needs_human_input`
  with the `/login` instruction.
- Work that waits for you is listed by `node scripts/loops/workbuddy-loop.mjs
  pending`: questions and authorizations a task asks for (answer with
  `answer --gate-id <id> --input "..."`), finished work waiting for review
  (`approve --task-id <id>` or `request-changes --task-id <id> --comment
  "..."`), and tasks that stopped (`revise --task-id <id>` starts another
  round when verification or acceptance failed). The skill has WorkBuddy run these when you
  ask, never on your behalf. Progress is also on the operator dashboard
  (`loop-engineering dashboard-serve --root .`); there is no WorkBuddy or
  WeChat notification channel.
- The doctor checks the files, queue wiring, the user skill, that the
  scheduled job exists and is loaded, the CodeBuddy CLI and (with `--probe`, one
  tiny real call) its login, and warns when the scheduler has not ticked in five
  minutes. For a missing or outdated file it prints the exact install command
  to rerun, with the queue, permission mode, model, language and CodeBuddy CLI
  the install recorded. The installers refuse, even with `--force`, a queue
  that the OpenClaw or Hermes integration of the workspace manages.
- If the install is started from WorkBuddy and the scheduler refuses to load
  the job, rerun it with `--confirm-install --force` in Terminal.

Remove it with `loop-engineering-workbuddy-manage --root /path/to/workspace
--action uninstall-plan`, then `--action uninstall --confirm-uninstall`. It
unloads and removes the scheduled job, stops a tick that is still running its
worker, removes only unchanged managed files and keeps queue runtime and
evidence. The doctor and manager run only the CodeBuddy CLI and scheduler tool
found on PATH (or passed with `--codebuddy-bin` / `--scheduler-bin`), never
programs named in the workspace manifest. The user-level skill stays, since it serves
every workspace; add `--remove-user-skill` to remove it too.

## Commands

```bash
loop-engineering init --root /path/to/workspace
loop-engineering verify --root /path/to/workspace
loop-engineering run --root /path/to/workspace --config configs/loops/workspace-health.json
loop-engineering status --root /path/to/workspace
loop-engineering doctor --root /path/to/workspace
loop-engineering repair-plan --id workspace-health --output repair-plan.json
loop-engineering summarize --root /path/to/workspace --limit 20
loop-engineering project-intake --name launch-site --brief "Build a launch website" --type auto
loop-engineering project-plan --project launch-site
loop-engineering project-status --project launch-site
loop-engineering project-relay-setup --project launch-site
loop-engineering queue-init --queue agent-tasks
loop-engineering code-queue-init --queue code-tasks
loop-engineering enqueue --queue agent-tasks --title "Check logs" --task "Inspect the latest logs."
loop-engineering run-queue --config configs/loops/queues/agent-tasks.json
loop-engineering run-queue-drain --config configs/loops/queues/agent-tasks.json --max-tasks 100
loop-engineering queue-status --queue agent-tasks
loop-engineering queue-scheduler-tick --config configs/loops/queues/agent-tasks.json
loop-engineering queue-scheduler-tick --queue agent-tasks --plan-only --json
loop-engineering queue-peek --queue agent-tasks
loop-engineering queue-cancel --queue agent-tasks --task-id <id> --reason "not needed"
loop-engineering queue-requeue --queue agent-tasks --task-id <id>
loop-engineering queue-revision-plan --queue agent-tasks --task-id <id> --output-dir
loop-engineering queue-revision-apply-plan --from-review action-list.json --output apply-report.md
loop-engineering queue-revision-review --queue agent-tasks --needs-action --stale-after 24h --applied-report apply-report.json --output action-list.md
loop-engineering queue-revision-audit-chain --review action-list.json --apply-report apply-report.json --verify-current --fail-on-drift --output audit-chain.md --drift-report drift-report.md --drift-summary-format github --drift-summary-append-github-step --drift-github-annotations
loop-engineering queue-revision-ci-check --review action-list.json --apply-report apply-report.json --baseline previous-audit.json --drift-report drift-report.md
loop-engineering queue-revision-ci-bootstrap --queue agent-tasks
loop-engineering queue-revision-ci-workflow-template --queue agent-tasks --output .github/workflows/loop-revision-ci.yml
loop-engineering queue-revision-ci-status-badge --queue agent-tasks --output loop-revision-ci-badge.md
loop-engineering queue-revision-ci-readme-update --queue agent-tasks --readme README.md
loop-engineering queue-revision-ci-install-guide --queue agent-tasks --output loop-revision-ci-install-guide.md
loop-engineering queue-revision-ci-self-test --queue agent-tasks --output loop-revision-ci-self-test.md
loop-engineering queue-revision-ci-doctor --queue agent-tasks --output loop-revision-ci-doctor.md
loop-engineering queue-revision-ci-repair-plan --queue agent-tasks --output loop-revision-ci-repair-plan.md
loop-engineering queue-revision-ci-apply-repair-plan --from loop-revision-ci-repair-plan.json --confirm-apply --output loop-revision-ci-apply-repair-plan.md
loop-engineering queue-revision-ci-health-summary --queue agent-tasks --output loop-revision-ci-health-summary.md
loop-engineering queue-revision-ci-dashboard --output loop-revision-ci-dashboard.md
loop-engineering queue-revision-ci-release-checklist --output loop-revision-ci-release-checklist.md
loop-engineering queue-revision-ci-baseline-update --from current-audit.json --output previous-audit.json
loop-engineering queue-revision-drift-allow-template --type unreported_actionable_review_plan --output drift-allow.json
loop-engineering queue-revision-next --queue agent-tasks --task-id <id>
loop-engineering queue-lineage --queue agent-tasks --task-id <id>
loop-engineering queue-lineage-bundle --queue agent-tasks --task-id <id>
loop-engineering queue-human-decision --queue agent-tasks --task-id <id> --decision approve|request_changes|reject
loop-engineering workflow-metrics --queue agent-tasks
loop-engineering code-worktree-list --queue code-tasks
loop-engineering code-worktree-inspect --queue code-tasks --task-id <id>
loop-engineering code-worktree-diff --queue code-tasks --task-id <id>
loop-engineering code-worktree-export --queue code-tasks --task-id <id>
loop-engineering code-patch-verify --patch runtime/loops/code-tasks/patches/<id>.patch
loop-engineering code-patch-apply-plan --patch runtime/loops/code-tasks/patches/<id>.patch
loop-engineering code-patch-apply --patch runtime/loops/code-tasks/patches/<id>.patch --confirm-apply
loop-engineering code-review-bundle --queue code-tasks --task-id <id>
loop-engineering code-task-closeout --queue code-tasks --task-id <id>
loop-engineering code-task-autoflow --queue code-tasks --task-id <id>
loop-engineering code-task-autoflow --queue code-tasks --all-actionable --until closeout
loop-engineering code-task-finish --queue code-tasks --task-id <id> --confirm-apply --confirm-cleanup
loop-engineering code-task-run --queue code-tasks --title "Task" --task "Do the work" --confirm-apply --confirm-cleanup
loop-engineering code-task-dashboard --queue code-tasks
loop-engineering code-task-status --queue code-tasks
loop-engineering code-worktree-cleanup-plan --queue code-tasks
loop-engineering code-worktree-cleanup --queue code-tasks --confirm-cleanup
```

Artifacts are written to:

```text
runtime/loops/<loop_id>/state.json
runtime/loops/<loop_id>/runs/*.json
```

## Explainable configuration drift

Use a `json-value` check when a loop must compare one JSON configuration value
without hiding the evidence inside a shell command:

```json
{
  "id": "default-model",
  "type": "json-value",
  "file": "config/app.json",
  "pointer": "/agents/defaults/model/primary",
  "expected": "provider/model"
}
```

Run artifacts record `expected`, `actual`, and a structured drift kind. After a
failed run, `repair-plan --id <loop>` creates a read-only review artifact. It
never edits the checked configuration or applies a repair.

## Project Intake

Use project intake when the input is still a project brief rather than a queue
task. It turns a fuzzy request into a conservative project spec, initial
backlog, queue config, checks, and human gates while keeping execution separate.

```bash
loop-engineering project-intake \
  --root /path/to/workspace \
  --name launch-site \
  --brief "Build a launch website for a new product" \
  --type auto \
  --check "npm test"
```

`project-intake` writes a timestamped intake artifact plus a stable latest copy:

```text
runtime/loops/projects/<project>/intake/<timestamp>_<project>.json
runtime/loops/projects/<project>/intake/latest.json
runtime/loops/projects/<project>/plans/project-plan.md
```

Then solidify the plan:

```bash
loop-engineering project-plan --root /path/to/workspace --project launch-site
```

`project-plan` writes:

```text
configs/loops/projects/<project>.json
configs/loops/queues/<project>-dev.json or configs/loops/queues/<project>-tasks.json
runtime/loops/projects/<project>/backlog/initial.json
runtime/loops/projects/<project>/acceptance-ledger.json
runtime/loops/projects/<project>/plans/project-plan.md
```

A planned project advances item by item (relay). The backlog file is the
project's backlog, and each item is ready for relay:

- local only;
- `autoRun`;
- each item depends on the one before.

The acceptance ledger says the project is in progress. The project queue
starts items on its own (`autostart`), and an accepted item is marked
`completed` in the backlog. To start the first item, send this in the
conversation that should hear about the project:

```text
走 loop：继续项目 launch-site
```

Relay reports each item there and starts the next one when it is accepted.
Items that need a person (`humanGateRequired`) wait for one. A rerun of
`project-plan --force` keeps the backlog file, history and acceptance record the
config names, and the files themselves, because they hold the project's
progress; delete them to start over. If no item of a kept backlog can start,
`project-plan` says so. To plan the previous
way for a new project, with an embedded backlog and no relay, pass
`project-intake --no-relay`. For an existing file-backed project, replanning
with this option disables automatic starts and retains the backlog file,
history and acceptance record.

### Switching an existing project to relay

```bash
loop-engineering project-relay-setup --root /path/to/workspace --project <name>
loop-engineering project-relay-setup --root /path/to/workspace --project <name> --apply
```

Without `--apply` the command changes nothing. It reports:

- what it would change: the backlog file, an acceptance ledger if the project has none, autostart on the queue, and status reconciliation;
- which items relay could start now, and why each of the others waits (`not_ready`, `needs_person`, `dependencies_pending`, `has_task`, ...);
- tasks working on the project that no item is bound to.

It never changes an existing acceptance record. If that record is not in progress, the command reports a problem and writes nothing. A project with several queues needs `--queue`.

When no item can start, the backlog was not written for relay. Have the loop draft one, then review the draft before switching:

```bash
loop-engineering project-relay-setup --root /path/to/workspace --project <name> --draft-backlog
loop-engineering project-relay-setup --root /path/to/workspace --project <name> --draft-backlog --apply
```

The first command shows the task it would queue. The second queues it. The task reads the current backlog and the drafting rules, which are written to `runtime/loops/projects/<name>/relay-draft-rules.md`, and writes `relay-backlog.draft.json` in its own runtime folder; it changes no project file.

Pass the conversation's `--source-*` flags (a chat agent does) and the result is announced there; without them, follow the task with `queue-status`. The task is registered for the project: only one runs per project at a time, and only the registered task gets its low-risk contract.

After reviewing the draft:

```bash
loop-engineering project-relay-setup --root /path/to/workspace --project <name> --use-draft
loop-engineering project-relay-setup --root /path/to/workspace --project <name> --use-draft --apply
```

The first command shows which drafted items could start. The second copies the draft to `relay-backlog.json` next to the current backlog and makes that copy the backlog; the old backlog is kept as `historyBacklog`. A draft is switched to once. An existing `relay-backlog.json` that differs from the draft, such as the backlog relay already records progress in, is replaced only with `--force`, after a backup.

Any other reviewed file can be passed with `--backlog <file>` instead.

`--apply` backs up the project config first. Then say `走 loop：继续项目 <name>` in the project's conversation; if that conversation still has a task for the project that no item is bound to, say `走 loop：替换当前任务：继续项目 <name>` to have the item replace it.

`doctor` and `queue-status` warn about a project that does not advance item by item:

- `relay_off`: relay is not set up;
- `relay_stalled`: relay is on, but no item can start and nothing of the project is queued or running;
- `relay_waits_for_approval`: the next item could start, but the last one waits for a person's approval, or its approval does not carry relay on; the warning says why;
- `unbound_project_task`: tasks bound to no item are working on the project.

Each warning gives the command or message that fixes it. Projects planned with `--no-relay` get no warnings.

For code-oriented project types, the generated queue is a code worktree queue.
For research, content, operations, QA, knowledge-base, infra-audit, and
assistant-workflow types, it is a standard artifact queue. The project spec
defaults to local work, progress reports, and human confirmation for push,
publish, deploy, external writes, destructive actions, production config, and
credential changes.

Inspect the project-level view without changing queue state:

```bash
loop-engineering project-status --root /path/to/workspace --project launch-site
```

Project intake does not enqueue work or run a scheduler by itself. Relay
starts with the conversation message above.

### Amendments and the project's own files

An amendment (`route-message --amend-active`, or "继续当前 loop，补充要求：…")
updates the task's contract, acceptance plan and development plan. It never
edits the project's authoritative backlog, terminal contract or acceptance
ledger: an instruction in prose is not turned into item states. When the
amended task belongs to a project, the amendment instead records the project,
the backlog items it names (or `--items OPS-2,OPS-3`) and the digests of those
files, and marks the project as needing reconciliation:

- `project-status` reports `reconciliation_required` (and `consistency.ok:
  false`) with the pending amendments, and names the files to update;
- the next run's development plan carries `project_reconciliation` and tells
  the worker to update those files first (without marking items accepted);
- `project-reconcile` clears it with a receipt once the files changed, or
  with `--no-change` when the amendment needed no project change:

```bash
loop-engineering project-reconcile --root /path/to/workspace --project launch-site --note "OPS-2 scope narrowed to manual recovery"
```

`project-status` also reports an item the backlog calls done that the
terminal contract or acceptance ledger still lists as unmet
(`completion_record_conflict`); submit such an item for review to settle it. `consistency.drift` keeps its narrow meaning:
the registry and the backlog file disagree on an item's presence, `status` or
`required`.

### Change requests: when the client changes the requirements

When the client asks for something new or different, do not edit the PRD, the
backlog and the acceptance record by hand. Do not send a new loop request for
it in the project's conversation either: that would queue a separate task and
leave the requirements as they are. Say instead:

```text
走 loop：需求变更 launch-site：下单页增加发票抬头选择，另外取消积分兑换功能
```

(`loop-engineering project-change --project launch-site --request "..."` at a
terminal.) The project's queue gets one drafting task. It reads the request,
the PRD, the backlog and the acceptance record, and writes a proposal in its
own runtime folder, changing no project file. The proposal lists:

- the items the change adds, modifies and drops;
- the new PRD text, for the PRD named by `prdFile` in the project config or an existing Markdown or text document;
- the running items the change affects.

The drafting task's summary shows the proposal in the conversation. Answer it from
that conversation:

```text
LOOP CR launch-site:CR-001 confirm
LOOP CR launch-site:CR-001 revise 导出也要支持 Excel
LOOP CR launch-site:CR-001 cancel
LOOP CR launch-site:CR-001 show
```

(确认 / 修改 / 取消 / 查看 work as the verbs too.) At a terminal, use:

```bash
loop-engineering project-change --project launch-site --id CR-001 --show
loop-engineering project-change --project launch-site --id CR-001 --confirm
```

The command without `--id` lists the project's change requests.

When a chat retries a change request, the same project, channel, target,
account and message ID identify the original request. The router returns
`duplicate_message` with its change ID and draft task ID. If registration
was interrupted, retrying resumes the same request and reuses any matching
draft already in the queue. The change record saves the original draft
queue before publication, so a retry through a different queue can find
the same draft even after project routing changes. Send a new message to
request a separate change. The router checks the original receipt before
selecting a new queue. Adding another auto-start queue does not make
redelivery of a known request ambiguous.

Confirmation checks the proposal against the project as it is now. These are
refused, with the reasons:

- a change to an item that is already done (make it a new item that depends on it);
- a change to an item's status or its auto-run or human-gate flags (drop the item and add a new one);
- dropping an item that is already done;
- new items with existing ids, unknown dependencies, or flags that are neither local work nor work for a person;
- a PRD outside the project documents.

On confirmation:

- tasks working on affected items receive the change as an amendment at once, including a modified item's queued or running task, which gets its new wording;
- a dropped item's task is stopped;
- relay starts no item for the project until the change is applied, and "continue the project" says so (`project_change_pending`).

Canceling a confirmed change (`LOOP CR <project>:CR-NNN cancel`) undoes what the confirmation did:

- a dropped item's stopped task runs again, unless the item has meanwhile been cancelled, completed or given other work, or another confirmed change drops it too (then it is listed under `notResumed`, and in the last case handed to that change);
- the tasks that got the change and have not finished, including failed or stopped ones and their revisions, are told it is withdrawn;
- a task that already finished with the change's wording cannot be told: the cancel reply and `--show` list it under `finishedWithChange`, so a person checks its work against the item as it stands;
- a part-applied change's files are restored from its backups, but only if each file still holds what the backup or the apply wrote. If a backup is missing or a file changed since, nothing is restored and no task is touched: the reply lists the files (`filesNotRestored`) for a person to check by hand; once they are right, `project-reconcile` (with `--no-change` if nothing else needs changing) clears the change's pending amendments.

When an apply fails before writing anything (the proposal changed, or the project no longer fits it), the change is marked failed and the same undo runs at once, so the project carries on as it was.

A confirmed change whose apply keeps failing is reported by doctor (`change_pending_apply`) and project-status (`change_apply_blocked`), with the error. A change applied part-way whose files cannot be restored safely (a backup is missing, or a file changed since) is marked failed instead of holding relay.
The files change when none of the project's queues is running a task, right
away or at the next scheduler tick. The runner makes the edits:

- new items appended, modified fields set, dropped items marked `cancelled`;
- unmet lists updated;
- the PRD replaced and given a change-log line;
- the previous files backed up under `runtime/loops/projects/<project>/changes/CR-NNN-backup/`.

A proposal that drops an item that a remaining item still depends on is also
refused: drop the dependent item too, or change its `dependsOn`.

Without `prdFile`, the PRD must be a document named as one (its path contains
`prd`, `requirement` or `需求`). An agent's instruction files (`CLAUDE.md`,
`AGENTS.md`, `README.md`, ...) are never rewritten.

An apply that stops part-way (a crash) leaves the change `applying`. Each file
is replaced in one step, so it holds either its old or its new content (a
linked PRD stays a link, and a file keeps its mode); the next attempt removes
leftover temporary files, restores the backed-up files, then applies again.

Relay then carries on with the new backlog from the project's last finished item task; if the dropped item was the only one with a task, say "继续项目 <project>" (or "continue project") to start the next item. `project-status` lists the change
requests. doctor reports a proposal that waits for confirmation, a drafting
task that wrote no usable proposal, and a confirmed change that could not be
applied (for example, one whose proposal changed after confirmation).

A loop worker cannot request, confirm, revise or cancel a change (as with item
decisions). As with every project record, a worker runs as the same user and
could still write a change record by hand. A forged change shows in
`project-status` and in the PRD's change log, and its backup is under
`changes/CR-NNN-backup/`.

### Accepting project items: submit, independent review, decision

For optional host-bound review, follow the [Linux deployment guide](REVIEW-HOST.md)
before enabling `reviewIdentity`. The adapter and its authorization ledger
are supplied by the deployment. Existing projects can keep their current
workflow by leaving this field absent.

For a local-only item, a configured host can review the proposed scope before
work begins. See [pre-execution scope](REVIEW-HOST.md#pre-execution-scope-opt-in-host-v1)
and the [protected reviewer guide](docs/review-identity-provider.md).
Submit the finished work separately for item acceptance.

An item of the authoritative backlog is meant to be accepted only through a
recorded review and decision, not because the worker that did the work says
so:

```bash
# The worker (or a person) submits evidence; the item becomes pending_review
loop-engineering project-item-submit --project launch-site --item OPS-2 --evidence reports/metrics.txt,reports/download.log --summary "live /metrics and a download from the release"
# A separate review task is queued automatically; its run records the verdict
# (its instructions give the exact command, request file and token)
loop-engineering project-item-review --request <request file> --verdict accept --reason "clause 1: reports/metrics.txt ..."
# For owner items, the owner replies in chat: LOOP ITEM launch-site:OPS-2 accept (or reject <reason>; approve also works)
# or decides at a terminal:
loop-engineering project-item-decide --project launch-site --item OPS-2 --decision accept
```

- **When a relay item must be submitted**: in a project that uses item
  review, a task bound to a backlog item finishes only once it has submitted
  that item; until then its outcome is `needs_revision`, and the item is not
  marked completed and relay does not go on. Item review counts as used:
  - with `"itemReview": "required"` in the project config;
  - with the setting unset, once the project has any item review record;
  - with `"itemReview": "optional"`, only for an item that has its own review record.

  In a project that never used item review, an accepted item task completes
  its item as before (relay status reconciliation) and relay goes on. In every
  project, an item whose review is pending, rejected, waiting for the owner or
  stale is never marked completed or relayed past, even when its backlog row
  already says `completed`. Items that depend on it wait. An item under
  review is not started again. One its review sent back is started again by
  relay after a task for it (or a revision of it) finished and was reviewed,
  even when its row says completed or in progress. That happens up to three
  tasks for the item in its relay queue, then it waits for a person. It is not
  restarted after a task that failed or that a person stopped, nor when a
  person set its row to cancelled, deferred or blocked.
  In a project that uses item review (as above), an item whose latest task
  ended without a submission does not count as done for the items that depend
  on it, until its review accepts it. A next action that only moves on to another
  item ends a bound item's task, even with listed project risks. That means
  nothing but "Continue with the next backlog item", "进入下一个条目", or "Move on
  to R-03" for a backlog item R-03. Anything else keeps it running, including a
  sentence that mentions the next item ("before the next backlog item, finish
  the tests"). The parent project's
  `in_progress` status does not keep a finished item's task running. A
  submission by an earlier round of the same task (a revision) counts for
  the round that revises it.
  A submission a person makes after the task was queued counts too.
- **Tiers** come from the backlog flags the owner maintains: an item with
  `scope: "local_only"`, `externalActionsAllowed: false` and
  `humanGateRequired: false` is accepted by its review; any other item gets the
  reviewer's recommendation and waits for the owner (`project-status` reports
  `item_decision_required`, and the review task's notice says how to decide).
- **Independence**: the verdict is recorded by the run of the review task
  queued for that submission, with a one-time token the runner gives that run
  (`LOOP_ITEM_REVIEW_TOKEN`, also put in the dispatcher's prompt;
  `--review-token`). Owner decisions (`project-item-decide`,
  `project-reconcile --no-change`) refuse inside a loop worker and need an
  interactive terminal; from chat, reply `LOOP ITEM`. The review task is a
  read-only single task (L1, no gate of its own); the item's text stays in its
  request file under `runtime/loops/projects/<project>/item-reviews/`.
- **Feishu** rich text escapes hyphens, underscores and periods (`OPS\-2`). The
  identifiers in `LOOP ITEM`, `LOOP CR` and `LOOP <gate-id>` replies, and the
  project name of a new change request, are read either way; the reason or
  answer after them is kept as sent. A decision is refused when the backlog
  has items under both spellings.
- **Chat decisions** come only from the account and conversation that
  submitted the item (an item submitted from the CLI, or from a conversation
  without an account, is decided at the CLI). The owner may decide before the
  review finishes; the queued review task is then canceled.
- **Limits, and the run check**: workers run as the same OS user as the
  runner and can read and write the workspace, so none of these checks can
  prove who is calling (a worker could impersonate the owner's chat reply,
  fake a terminal, or edit the records directly). What each run does is
  compared before and after it: an item accepted or decided, a review token
  changed, a backlog item set to accepted without a review receipt, or a
  reconciliation cleared without a file change, outside that run's own review
  path, stops the task for a person (`integrity_issues` in the final
  judgement). A process outside any run is not checked this way.
- **Review tasks** are system tasks: a chat amendment or a new request never
  amends or supersedes one.
- **Rejections** need a reason (the clause and what is missing). The next
  development plan of the project carries it, with how to resubmit.
- **Accepting** checks that the evidence files and the backlog item are
  unchanged since the submission, then sets the item `accepted` (with a
  `loopAcceptance` record) and removes it from `unmet` in the acceptance ledger and
  terminal contract (JSON files; others are reported as manual updates), and
  writes a receipt.
- Items under review are listed to project workers as not development work.

With nothing running or queued, an amendment that opens the message, from the
same conversation and account, reaches the newest task that conversation
finished in the last 24 hours (in `failed/` or `done/`) and queues it again
(`finished_task_amended`); a task waiting for an answer, or canceled, is not
taken over, and approving that task's earlier review is refused while it runs
again.

For an existing project that should relay from one accepted scoped task to the
next local item, opt in with `queues[].autostart: true` and an authoritative
backlog `items`/`tasks` entry with `status: "ready"`, `autoRun: true`,
`scope: "local_only"`, `externalActionsAllowed: false`,
`humanGateRequired: false`, a title, and a task body. The completed predecessor
must have an explicit `projectId`, `backlogItemId` (use `--backlog-item-id` when
enqueuing), full conversation source, and a `ready_to_apply` judgement. Its
bound backlog item must already have an accepted/completed status. The project
must have a readable acceptance ledger or terminal contract with explicit
`in_progress` or `ongoing` status, and its configured authoritative backlog
must be readable. The runner enqueues at most one
dependency-ready item after the accepted task; duplicate markers, a busy
queue, human gates, missing authority, or accepted project terminal state stop
the relay. The existing scheduler executes that queued item on its next tick.
If the queue was busy when the task was accepted, a later non-plan-only
scheduler tick that holds the queue lock with no active task retries the relay,
under the same checks, when the most recently enqueued backlog-bound task is
completed and accepted. A failed or canceled relay task stops the chain until a
person acts on it.
To keep idle ticks cheap, this relay maintenance runs a full scan only when a
fingerprint changes: task file names in each queue state directory, the
project spec, and the size and modification time of its backlog and acceptance
files. A full pass also runs at least hourly (`relayMaintenanceFullIntervalMs`)
to pick up in-place edits the fingerprint cannot see, such as a rewritten final
judgement; skipping a pass can only delay a relay, never act on stale state.
The tick reports `relayMaintenance` as `completed`, `unchanged`, `error`,
`queue_locked`, `queue_active`, or `not_configured`. Backlog rows
with duplicate ids can neither satisfy a predecessor or dependency nor be relayed.
The relay does not infer safe work from prose or promote project acceptance.

Projects with a mutable `backlogSource` may also set
`relayStatusReconciliation: true`. After an accepted task, Loop changes a
`ready` local-only relay item to `completed` only when exactly one matching
same-project relay lineage (the relay task plus any `revisionOf` revision
rounds bound to the same item) is in the done queue and exactly one of its
persisted final judgements is `ready_to_apply` without a human gate. Missing, duplicate, failed, gated, or
external-action tasks leave the source unchanged. Reconciliation is idempotent
and also runs on subsequent non-plan-only scheduler ticks that hold the queue
lock with no active task, so an interrupted completion write can recover. If
the backlog changes after reconciliation reads it, the write is abandoned
(`conflict: true`) instead of overwriting the newer version. It does not change the project acceptance ledger or requirement matrix. Do
not enable it on an immutable or generated authoritative backlog source.

An item whose task needed a person's approval stops the relay. A project can set
`relayAfterQueueApproval: true` to go on with the next item after
`queue-human-decision --decision approve`, without `--force`. It applies to an
independently accepted, local-only item whose task has no required files and no
amendments; the evidence, the review and the project config are checked again
first. Off by default, and never used with `reviewIdentity` or a named owner's
review: the queue's receipt shows that someone approved, not who. Approvals made
before 0.16.50 do not count.

The first revision of a local-only item that only repeats the item's request
needs no approval, like the item itself. A strategy, a new title or text, an
amendment, a changed item or a high-risk action still asks for one.

An auto-relay project task (relay can carry the project on: autostart, a
backlog file and an in-progress acceptance ledger) from a full conversation
source (channel, target, account and message id) with `projectId` but no
`backlogItemId` cannot advance an accepted backlog item. After three validated context handoffs by
default, the fourth stops as `handoff_scope_required`, before the generic
handoff cap. This is a scope diagnosis, not proof of no code changes: preserve
its checkpoints, bind a bounded successor to a real item, and require
independent item review. Do not requeue the broad task or raise the cap as a
substitute for acceptance. A positive integer
`retry.maxUnboundProjectHandoffs` in the queue config or its `.local.json`
overrides the default; bound tasks and projects without auto-relay keep their
existing behavior. `diagnostic-snapshot` reports per-task
`contextHandoffCount`, `contextHandoffLimit`,
`unboundProjectHandoffLimit`, and `handoffSignal` without reading checkpoint
bodies (the unbound warning only for projects whose relay runs on the queue).
A warning does not accept work or authorize external action.

Such broad tasks usually came from a conversation saying "continue the
project". In a project whose relay runs on the queue, that request (with a
full conversation source) now starts a backlog item instead: the next item
relay would start, or the item the message names (by id or title), as a task
bound to it, so it relays on when accepted. If only this conversation's own
broad tasks for the project are going (queued, running or waiting to retry),
they are stopped and the item takes over (their notice says so; do not
requeue them); if other work of the project is going, nothing new is queued,
and a task waiting for an answer is pointed to; if no item can start, the reply lists why, item by item
(`needs_person`, `dependencies_pending`, `not_ready`, `has_task`, …). Only the
request itself counts: anything more ("continue app, and deploy", "继续项目，停下",
a question) is routed as before. Without a project name, the queue's one relay
project is meant when the message says "project" or names an item.

## Observability

Use `doctor` for a read-only health view of the loop workspace:

```bash
loop-engineering doctor --root /path/to/workspace
loop-engineering doctor --root /path/to/workspace --json
```

It checks the workspace root, loop configs, queue configs, runtime directories,
latest loop outcomes, queue status, active tasks, failed tasks, and active queue
locks. It exits non-zero only on hard failures; warnings are reported but do not
fail the command.

Use `summarize` to inspect recent run artifacts:

```bash
loop-engineering summarize --root /path/to/workspace --limit 20
loop-engineering summarize --root /path/to/workspace --id workspace-health
loop-engineering summarize --root /path/to/workspace --queue agent-tasks
```

The summary reports inspected/readable/skipped run counts, status counts,
success rate, average duration, latest matching run, and recent failure reasons.
`--id` filters loop-spec runs, while `--queue` filters queue-dispatch runs.

Use `workflow-metrics` when the loop itself needs review:

```bash
loop-engineering workflow-metrics --root /path/to/workspace --queue agent-tasks
loop-engineering workflow-metrics --root /path/to/workspace --queue agent-tasks --limit 100 --json
loop-engineering workflow-tune-plan --root /path/to/workspace --queue agent-tasks --json
```

It reports status counts, final judgement counts, duration percentiles,
verification failures, revision pressure, human-gate pressure, common failure
signatures, progress phase counts, and optimization recommendations. The
command is read-only and does not rewrite queue state or configuration.
`workflow-tune-plan` is also read-only: it turns those metrics into an
operator-reviewable tuning plan with action items and a config overlay preview
for things such as `revisionPolicy` and human-action blocker patterns.

To share how a workspace's loops actually run (for example when asking for
help with speed), write a diagnostic snapshot:

```bash
loop-engineering diagnostic-snapshot --root /path/to/workspace
```

It writes one JSON file under `runtime/diagnostics/` (or `--output`)
covering the latest runs of every queue (`--queue`, `--runs 300`):

- where each run's time went (before the worker, the worker, after it, and
  the recorded per-phase `timings`);
- idle gaps between runs, grouped by the previous run's outcome;
- runs and checkpoints per task;
- each project's backlog size and status counts, item reviews and pending
  reconciliation;
- progress notifications sent;
- redacted queue configs and scheduler state.

The command prints a one-line summary per queue: average run time and the
share of worker time, runner overhead and idle time between runs. It only
reads. The file has no code, checkpoint bodies or conversation text, secrets
are masked, and task titles are clipped (`--no-text` leaves them out).

## Cron Wrapper

Use the bundled wrapper after installing the package:

```bash
LOOP_WORKDIR=/path/to/workspace \
  run-loop-cron.sh configs/loops/workspace-health.json
```

Set `LOOP_ALERT_COMMAND` to a command (it may include its own arguments, for
example `openclaw message send --target ops`) when you want non-zero loop exits
or an unreadable config to notify a channel; the message is appended as one
final argument. A failing alert command is recorded in the cron log.

## Queue Runner

The queue runner is for explicit task handoffs. It does not route ordinary chat
or simple commands by itself.

Conversation integrations can use `route-message` to separate read-only status
questions from explicit execution handoffs:

```bash
loop-engineering route-message \
  --message "Use Loop Engineering to fix this issue" \
  --queue agent-tasks \
  --route \
  --confirm-execute \
  --source-channel feishu \
  --source-target user-id \
  --source-account main \
  --source-message-id message-id
```

Status intent summarizes without enqueueing. Routed execution tasks retain
their source metadata and use `risk=model_assessed`: the router does not reject
goals or create human gates from topic/tool keywords. The planner and executor
assess concrete actions contextually under their applicable authorization
policy.

Use a timer or watcher to deliver terminal states back to recorded sources:

```bash
loop-engineering queue-terminal-notify \
  --queue agent-tasks \
  --notify-command "send-loop-message"
```

Successful delivery is recorded once per task/status under
`runtime/loops/<queue>/notifications/`. The notify command receives the message
as its final argument plus `LOOP_NOTIFICATION_*` environment variables. Use
`--dry-run` to inspect notifications without writing an idempotency ledger.

Human-input checkpoints use a separate resumable protocol:

```bash
loop-engineering queue-human-input-notify \
  --queue agent-tasks \
  --notify-command "send-loop-message"

loop-engineering queue-human-input-resolve \
  --queue agent-tasks \
  --gate-id "<task-id>:<checkpoint-id>" \
  --input "123456"
```

The human-input notifier scans active and terminal tasks, sends the concrete
checkpoint blocker, and records a `waiting_for_human` gate. Resolution is
idempotent; a terminal blocked task is requeued with the response attached.
OTP, password, token, credential, and verification-code gates are inferred as
one-time secrets and destroyed after consumption. Review decisions, approvals,
assignments, and attestations remain available in the gate event as durable
non-sensitive evidence. Use `--secret-input` or `--non-secret-input` to override
the inference when gate wording is ambiguous. `--input` is visible in `ps` and
shell history; pass a secret with `--input-stdin` (read from standard input) or
`--input-file <file>` (refused unless only its owner can read it, e.g. mode 600)
instead.

A gate closes whenever its task stops waiting on the person: `queue-cancel`
(which accepts queued, waiting and failed tasks, and running ones with
`--include-active`), `queue-requeue` from any directory, `queue-wait-resume`,
`queue-human-decision --decision approve`, `queue-acceptance-refresh` or a run
moving the task to done/ or inbox/, and `route-message --supersede-active`
from the local operator CLI without chat metadata (which also supersedes an
answered task no run has started yet). Chat requests append by default, even
from legacy wrappers. Only an explicit prefix such as
`Use Loop Engineering: Replace current loop: <task>` or
`走 loop：替换当前任务：<任务>` requests replacement of eligible work in
the same conversation. Waiting gates still require separate resolution. Chat replacement requires a
nonblank channel, target, account and message ID. A source-free direct
`routeLoopMessage` call must set `localOperator: true` explicitly to use
`supersedeActive`; the local CLI does this for `--supersede-active`.
Partial chat metadata never enables operator replacement. Conflicts
(`ambiguous_replacement` or `replacement_pending`) consume the message ID:
send a new message after choosing a target. A committed receipt prevents
recovery of a leftover intent from undoing a later operator requeue. A late reply
then gets `gate_not_waiting`; a reply to a gate whose task was canceled gets
`task_canceled`, one whose task is done gets `task_finished` and one whose
task is gone gets `task_missing`, and none of them requeues the task. A notify
pass claims each send under the gate lock, so an overlapping pass reports
`notification_in_progress` instead of sending the same gate again; a failed
send, or a claim older than the sender's timeout, is retried. Notify does not raise a gate that
project reconciliation would close at once (for example a requirement already
out of scope): it reports `not_raised` with the reason.

Goal-directed controllers can use the exported `normalizeGoalDecision`,
`goalLoopTransition`, and `goalStrategyFingerprint` helpers. They distinguish
an approach failure from a goal failure, require evidence-based replanning, and
stop only for achievement, a concrete human gate, proven unreachability, or an
explicit exploration budget/repetition breaker.

Create a queue config:

```bash
loop-engineering queue-init --queue agent-tasks
```

That writes `configs/loops/queues/agent-tasks.json`:

```json
{
  "queue": "agent-tasks",
  "dispatcher": "node scripts/dispatch-task.mjs",
  "preflightConfig": "configs/loops/workspace-health.json",
  "timeoutMs": 1800000,
  "leaseMs": 1860000,
  "staleActiveMs": 3600000,
  "scheduler": {
    "initialInterval": "10m",
    "minInterval": "1m",
    "maxInterval": "4h",
    "speedupFactor": 0.5,
    "backoffFactor": 2,
    "idleBackoffFactor": 2,
    "humanGateBackoffFactor": 3,
    "longRunHeadroomFactor": 1.25,
    "jitter": "30s",
    "progressReport": {
      "enabled": true,
      "minInterval": "30m",
      "idleInterval": "4h",
      "notifyOnFailure": true,
      "notifyOnHumanGate": true,
      "notifyOnCompletion": true,
      "notifyOnStatusChange": true
    }
  },
  "retry": {
    "maxAttempts": 1,
    "retryDelayMs": 0,
    "retryExitCodes": [1],
    "requiresHumanActionPatterns": [
      "INSTALL_FAILED_USER_RESTRICTED",
      "device unauthorized",
      "no devices/emulators found",
      "Permission denied",
      "Operation not permitted",
      "requires human",
      "需要人工",
      "权限未开"
    ]
  },
  "revisionPolicy": {
    "enabled": true,
    "maxRevisionRounds": 3,
    "sameFailureThreshold": 2,
    "requireStrategyChange": true,
    "strategyChangeFailureThreshold": 2
  }
}
```

```bash
loop-engineering enqueue \
  --queue agent-tasks \
  --title "Check target app logs" \
  --task "Inspect the latest logs and summarize blockers."
```

Process one task:

```bash
loop-engineering run-queue \
  --config configs/loops/queues/agent-tasks.json
```

Drive a queue with adaptive cadence:

```bash
loop-engineering queue-scheduler-tick \
  --config configs/loops/queues/agent-tasks.json
```

The scheduler starts at 10 minutes by default, then persists its own state under
`runtime/loops/<queue>/scheduler/state.json`. A task that continues (a project
milestone, an unfinished batch) and queued work after a success, a first
failure or a human gate run again `minInterval` after the run ends; empty
queues, repeated failures and human gates with nothing else queued back off
toward `maxInterval`; long runs automatically push the next interval beyond
the observed duration to avoid re-entry. Use `--plan-only` to compute and write
the next schedule without running a queue tick, or `--force-due` to wake the
queue immediately after a manual nudge. Work added while the queue waits out
an empty-queue backoff runs on the next tick; a backoff after a failure or a
human gate, a pause and a usage limit still hold it.

Scheduler ticks also write a human-readable progress report to
`runtime/loops/<queue>/progress/latest.json`. Progress reporting is enabled by
default and writes a local artifact on every scheduler tick;
the report is throttled by `minInterval`, but failures, human gates, status
changes, and queue completion can notify immediately. Pass
`--progress-notify-command "command"` to hand the summary text to an external
messaging wrapper; without that command the CLI only writes local artifacts.
While per-task progress summaries are on (the default, see `progressSummaryIntervalMs`)
a routine report (the interval elapsed, a status change) is only written; a
failure, a human gate or a drained queue is still sent. Use
`--no-progress-report` or `scheduler.progressReport.enabled=false` for explicit
quiet mode.

The dispatcher receives task details through environment variables:

```text
LOOP_QUEUE_ID
LOOP_TASK_ID
LOOP_TASK_TITLE
LOOP_TASK_BODY
LOOP_TASK_FILE
LOOP_TASK_FILE_REL
LOOP_TASK_RUNTIME_DIR
LOOP_TASK_RUNTIME_DIR_REL
LOOP_TASK_CONTRACT_FILE
LOOP_TASK_CONTRACT_FILE_REL
LOOP_ACCEPTANCE_PLAN_FILE
LOOP_ACCEPTANCE_PLAN_FILE_REL
LOOP_DEV_PLAN_FILE
LOOP_DEV_PLAN_FILE_REL
LOOP_CHECKPOINTS_DIR
LOOP_CHECKPOINTS_DIR_REL
LOOP_REVIEWS_DIR
LOOP_REVIEWS_DIR_REL
LOOP_CURRENT_STATE_FILE
LOOP_CURRENT_STATE_FILE_REL
LOOP_HUMAN_REVIEW_DECISION_FILE
LOOP_HUMAN_REVIEW_DECISION_FILE_REL
LOOP_HUMAN_REVISION_REQUEST_FILE
LOOP_HUMAN_REVISION_REQUEST_FILE_REL
LOOP_RUN_ID
LOOP_ATTEMPT
LOOP_MAX_ATTEMPTS
LOOP_TURN_TIMEOUT_MS
```

`LOOP_TURN_TIMEOUT_MS` is the dispatch timeout after which the runner kills the
turn. Custom dispatchers should pass it to the worker so it checkpoints and
finishes (or hands off) before then; a killed turn loses unsaved work and
spends a runtime recovery attempt.

Before dispatch, `run-queue` writes planning artifacts under
`runtime/loops/<queue>/tasks/<task_id>/`: `task_contract.json`,
`acceptance_plan.json`, `dev_plan.json`, `checkpoints/`, `reviews/`, and
`final_judgement.json`; when acceptance requires more work, it also writes
`revision_request.json`. The dispatcher can
read them through `LOOP_TASK_CONTRACT_FILE`, `LOOP_ACCEPTANCE_PLAN_FILE`,
`LOOP_DEV_PLAN_FILE`, `LOOP_CHECKPOINTS_DIR`, and `LOOP_REVIEWS_DIR`; the queue
run artifact records their paths, inferred risk level, human-gate flag,
acceptance check counts, planned checkpoint count, produced checkpoint files,
generated acceptance reviews, final judgement outcome, and revision request
summary. It also records a `lineage` summary so later rounds can see the root
task, current path, revision edges, and each known attempt's checkpoint,
review, final judgement, and revision request status.

It also writes `current_state.json` (`LOOP_CURRENT_STATE_FILE`), the worker's
compact view: the current plan and milestone, the open items of the latest
(effective) acceptance reviews only, pending amendments, the newest checkpoint
of each milestone, the highest checkpoint `sequence`, and where the full
history is. It stays bounded (48 KiB) however many checkpoints exist. Workers
read it first instead of the checkpoint history, keep rewriting the one
checkpoint assigned to their run (`checkpoint_schema.checkpoint_id`) rather
than writing one per small fix, and mark it `ready_for_acceptance` only when
the deliverable batch is acceptable (see `checkpoint_policy` in the dev plan).

A blocker in a checkpoint can say when it is needed: an object with
`action`, `required_authority`, `authorization_state` and `needed_when`.
`needed_when: "now"` (or a plain-text blocker) stops the task; `after_acceptance`,
`after_completion`, `after_release`, `future` or `later` does not block the
version being accepted and is listed in the judgement as `later_boundaries`
(needed later, not authorized); `materialize: true` forces a later boundary to
block now, `materialize: false` records one that never should.

Workers write their checkpoint straight to `LOOP_CHECKPOINTS_DIR`. A worker
can outlive its run (a dispatcher that timed out while its agent session keeps
going), so when a run is judged the runner seals its checkpoints in
`tasks/<id>/checkpoint-fence/`: a sealed checkpoint changed between runs is restored,
and a file written between runs under the id the run was assigned but never
wrote is moved to `checkpoint-fence/stale/` (that id is not handed out again;
a worker that names its own ids and reuses one during its own run is kept and
reported). The next final judgement lists such changes in `fenced_checkpoints`
and its residual risks. A change made while a later run is going is kept and
reported, not undone. `queue-acceptance-refresh` seals what it judged, so an
operator's hand edit stays. Nothing changes for workers, and checkpoints from
before the fence existed are kept as they are.

During intake, the runner searches recent queue runs as a compact local error
and success library. Similar failed runs are written to `task_contract.json` as
`historical_patterns.error_library_matches`; similar successful runs become
`success_pattern_matches`. The contract also carries guidance so the dispatcher
can avoid known blockers and reuse successful tactics before it starts work.

For explicit workspace outputs, put one `Required-File: reports/result.txt`
line per file in the request or amendment. Quote paths with spaces. The
unquoted path includes punctuation, as in `Required-File: C++.txt`. Named
directives such as `create file result.txt` and `创建文件 result.txt` are also
recognized. This is a limited syntax, not arbitrary natural-language inference.
New ready submissions must show regular files in the observed workspace,
even when omitted from `files_changed`. A Git commit or a permission change
alone leaves the file contents unchanged. Each directive needs an observed
content change on first delivery. Later
rounds recheck previously accepted files and their conditions without requiring
a rewrite. Repeating the directive in a new amendment requires a new change.
An accepted project milestone can satisfy a subset of directives; final
acceptance rechecks all of them. Changing ignore rules or force-adding
identical bytes is not a delivery. An acceptance refresh checks current
files against the directives and runner evidence: editing a summary cannot
replace a missing observation. Run a new checkpoint to show the change.
Only list files actually changed this round in `files_changed`. The runner
records even an empty list so later edits cannot add unobserved changes.
When a run initializes Git, the runner compares file contents using the same
workspace snapshot method it used before dispatch. The default non-Git
snapshot includes explicitly required files under `dist/` within the same
size limits, without scanning the whole build directory.

Acceptance refresh and ordinary approval use the same current judgement.
The runner compares plan content and checkpoint digests, so saving identical
plans preserves failed dispatches, pending retries, requeues and approvals.
A refresh cannot replace a failed dispatch or consume a pending rerun.
Only the current automatically continuing batch can be rejudged in the
inbox. Operator requeues and replies to authorization gates wait for a
new dispatch. A stopped batch retains its assigned checkpoint separately
from the marker used for automatic continuation, including after upgrade.
Required files are checked again during human review, including when the
operator approves directly. If a delivery fails review after approval, the
old decision is archived. Restore the file, refresh and approve the corrected
delivery without `--force`.

The run record retains the dispatch outcome, review requirements and
integrity findings independently of `final_judgement.json`. Losing that
file cannot turn a failed run into a successful dispatch. Removing the
last checkpoint invalidates a previously completed delivery. Restoring
the evidence leaves any independent review or operator approval due.
An item reviewer must record a verdict for its submission before the
review task can pass. Refresh checks the current submission and owner
decision for a bound item even if the checkpoint bytes have not changed.
An outstanding authorization that stopped a run stays blocked until
resolved. An ordinary approval cannot override it or failed verification.
Before notification, refresh can recognize a matching authorization with
a nonempty `authority_ref` in the corrected checkpoint or a later one.
Match the original action and `required_authority` (or legacy
`human_action_required`). If the receipt omits the authority, a reference
of the form `<authority>/<receipt-id>` must identify exactly one matching
request for that action. For example, `owner/receipt-1` can match `owner`
or `owner approval`. If both are requested, or the reference is opaque,
supply the exact `required_authority`. This checks the recorded identity
locally and does not verify the receipt with its issuer.
Deleting the request does not grant authorization. Once a gate is raised,
use `queue-human-input-resolve` to answer it. An external condition also
requires verified `queue-wait-resume`. The two events can arrive in either
order, and refresh alone never resumes a parked task.
An ordinary question may still be superseded by a newer
checkpoint for the same milestone. A historical review requirement cannot
make an unfinished item with a missing or rejected submission approvable.

An ordinary approval records the run path, the evidence digest and the
SHA-256 of each explicitly required file, including files named in amendments.
Refresh checks the current bytes against this receipt even if the judgement
was lost. Rewriting identical bytes or editing unrelated files preserves
approval. Changing a required file archives the old approval and requires a
new review. Missing or unreadable files cannot satisfy the approval.
Older receipts without file digests require one new approval when the task
has required files. For other older decisions, refresh checks the last
judgement digest when available. For runs predating combined digests, migration
requires a matching decision, reproducible plans and the original
checkpoint digests. If the evidence cannot be matched, review it again.
A review requested during refresh stays bound to that run on the queue
task, even if the judgement is lost or a prior receipt is archived.
Refreshing a judgement made under older rules rechecks its evidence,
including negated counters such as `Tests not passed: 1`.

For a case-sensitive literal substring, end the line with e.g. `create file
offline containing ok.` (optional final period). The token must be 1–128 ASCII
letters, digits, underscores or hyphens; unsupported inline `containing`
clauses and files over 1 MiB fail this check. No regex or shell expansion is
performed. Checkpoint commands are evidence only, never executed by this check.
Use a registered independent outcome check to verify business behavior.
Verification rejects failed TAP results such as `not ok 1 - smoke` and
nonzero exit codes even with leading zeros. Prefer structured receipts such as `{"command":"npm test","outcome":"passed","exitCode":0}`.

Acceptance review includes a deterministic multi-critic baseline. Each
checkpoint review writes `critic_reviews` for correctness, safety, regression,
and domain/risk coverage. These critics are intentionally local and conservative
in v0.4.x, but the artifact shape is ready for stronger model or tool-backed
critics later.

Queues can add or override critics with `acceptanceCritics`:

```json
{
  "acceptanceCritics": [
    {
      "id": "artifact_traceability",
      "focus": "The task must leave enough evidence for review and handoff.",
      "requiredEvidence": ["summary", "verification", "files_changed"],
      "failureStatus": "revise",
      "revisionHint": "Produce a replayable checkpoint with changed files and verification output.",
      "evidenceHints": {
        "files_changed": "List the exact files or artifacts changed in the next checkpoint."
      }
    }
  ]
}
```

Supported evidence keys are `summary`, `verification`, `no_blockers`,
`risks_array`, `status_ready`, `files_changed`, `manual_review`,
`regression_checks`, `edge_cases`, `blocked_actions`, and `risk_level`.
If a configured critic reuses a default id such as `safety`, it overrides that
default critic's focus or evidence requirements while preserving the same review
artifact shape.

Critics can also declare revision guidance. `revisionHint` becomes the overall
next-round goal when that critic fails, and `evidenceHints` maps individual
missing evidence keys into concrete development instructions. Checkpoint
reviews write `missing_evidence`, `evidence_results`, and
`next_development_goals`; `revision_request.json`, revision task bodies, and
lineage bundles carry those fields forward so custom critics produce actionable
next-round work instead of a generic failed-critic note.

The risk level of a task added with `enqueue` is inferred from the words in its
title and body. Deleting or overwriting data, deploying or publishing,
contacting people, spending money, credentials, account access and stopping
services are L3; other local code changes are L2; everything else is L1. L2 and
L3 tasks end in human review instead of completing. This is a hint, not a
safeguard: it cannot recognize every phrasing, a request that merely mentions
such an action is gated too, and the review happens after the worker has run.
For a queue whose every result must be reviewed, set
`"requiresHumanGate": true` in its config. Tasks routed from chat use
`risk=model_assessed` and skip this inference. A revision keeps the level of the
task it revises; what people add to it can raise the level.

Live instrumentation and process-control requests are gated even when they are
local-only. Tasks mentioning tools or actions such as `frida`, `tcpdump`,
`adb`, `mitmproxy`, `hook`, `spawn`, `attach`, `decrypt`, `pcap`, `su`, `kill`,
or `pkill` are inferred as at least L2; destructive process cleanup is inferred
as L3. Dispatchers should stop at artifacts and wait for human review before
running those actions.

`run-queue` reports progress as it works so long-running tasks do not feel like
a black box. In normal CLI mode it prints concise stage events to stderr for
queue activation, planning, preflight, worktree setup, dispatch attempts,
verification, acceptance review, final judgement, revision requests, and final
queue status. `--json` keeps stdout/stderr machine-clean while still including
the same events in the returned JSON and the run artifact as `progress`.

`queue-lineage-bundle` turns that lineage into a human-readable Markdown review
bundle plus a JSON sidecar under `runtime/loops/<queue>/lineage-bundles/`.
The bundle highlights what each round produced, why acceptance failed, what the
next revision requested, and whether the latest round is ready for human review.

`queue-human-decision` records the human gate for a task under
`runtime/loops/<queue>/tasks/<task_id>/human_review_decision.json`. Decisions
are `approve`, `request_changes`, or `reject`. A `request_changes` decision
also writes `human_revision_request.json`, and `--enqueue-revision` can create
the next queued revision task from that feedback.

`queue-revision-plan` is the read-only preview for a failed task whose final
judgement is `needs_revision`. It reads the current request, builds
the next task body, runs `revisionStrategyDiff`, and reports the revision guard
decision without writing to the queue. `queue-revision-next` uses the same plan
path, then creates the fresh queued task when the guard allows it. Both commands
can also use `human_revision_request.json` after a human `request_changes`
decision. After acceptance refresh, `refreshed_revision_request.json`
describes any remaining failure. The original run keeps its own request.
A completed task cannot start a revision for a superseded failure.
New saved plans bind the source run, decision, evidence and goals.
Applying a stale plan requires a new preview even with `--force`.
This includes saved plans for a local run that predate `revisionDigest`.
If an older refresh left goals from a previous failure, run
`queue-acceptance-refresh` before regenerating the preview. Refresh
rebuilds the current request without modifying the original run's goals.
Pass `--output plan.json` or `--output plan.md` to save one preview artifact, or
pass `--output-dir` to write both
`runtime/loops/<queue>/revision-plans/<source-task-id>.json` and `.md` with a
stable default name. `--output-dir custom/dir` writes the same JSON/Markdown pair
under a custom workspace-relative directory. The output is written even when the
guard blocks the plan, so a blocked preview can be inspected and attached to a
human decision.
Use `queue-revision-apply-plan --plan plan.json` after review to enqueue the
saved JSON plan. Before enqueueing a plan tied to a local run, the queue
checks the saved source, refreshes acceptance under the queue lock and
checks that the same revision is still needed. If evidence changed or
cannot be verified, no revision is enqueued, even with `--force`. Refresh
acceptance and regenerate the plan if a revision is still needed. Only
the title and body are taken from the plan: the guard, round, project and risk
level are worked out again from the source task and the queue's current config,
so a plan made with `--force` needs `--force` again. The same
checks apply to each saved plan selected by `--from-review`. Preview and
review remain read-only.
Blocked plans still require `--force`, and `--queue` can be supplied as an
extra assertion that the artifact is for the expected queue. Use
`queue-revision-apply-plan --from-review action-list.json` to apply the
safe enqueue actions from a saved review artifact in a batch. By default it
applies only `apply_ready` and `apply_or_refresh_stale`; `--action` can narrow
that list. The command refreshes current plan state before enqueueing, skips
already-applied plans, and never applies blocked, queue-mismatched, or unreadable
plans from the review. Pass `--output apply-report.md` or
`--output apply-report.json` to save the applied/skipped result as an audit
artifact; existing reports require `--force` to overwrite.
Use `queue-revision-review` to scan a queue's `revision-plans/` directory and
summarize which saved plans can enqueue, which guard reasons are present, their
strategy diff counts, and whether a plan has already been applied by a queued or
completed revision task. Pass `--plans-dir custom/dir` to review a custom plan
directory. Pass `--applied-report apply-report.json` to attach the latest batch
apply audit result to each matching plan, so a later action list can show which
report applied or skipped that plan. Pass `--needs-action` to hide already-applied plans and show only
plans that need an apply, blocked-plan review, queue-mismatch review, or
unreadable-file review. Pass `--stale-after 24h` to mark unapplied plans whose
generated time or file mtime is older than the threshold; supported units are
`ms`, `s`, `m`, `h`, and `d`. Pass `--output action-list.md` or
`--output action-list.json` to save the current filtered review as a human
approval artifact; existing outputs require `--force` to overwrite.
Use `queue-revision-audit-chain --review action-list.json --apply-report
apply-report.json --output audit-chain.md` to create a dedicated audit artifact
that links each reported plan to its review decision, saved plan JSON, apply
result, and resulting revision task when one was created. Add
`--verify-current` to rescan the current queue task directories and record where
each resulting task now lives, whether it still exists, and whether its current
`revisionPlanPath` still points back to the audited plan.
Add `--fail-on-drift` for CI-style checks. It implies current-state verification
and exits 2 when an error-level drift is found, including current task missing,
task-plan mismatch, source task mismatch, queue mismatch, unreadable plan JSON,
duplicate current task ids, or an apply report entry that is not present in the
review artifact. Actionable review plans that were not included in the apply
report are reported as warnings. Pass `--drift-report drift-report.md` or
`--drift-report drift-report.json` to save only the drift summary and findings
as a shorter CI artifact; existing drift reports require `--force` to overwrite.
When writing a Markdown drift report for GitHub Actions, add
`--drift-summary-format github` to produce a compact step-summary-friendly
report with a metric table and concise findings table; the default format
remains the existing detailed Markdown. In GitHub Actions, add
`--drift-summary-append-github-step` to append the same GitHub summary directly
to `$GITHUB_STEP_SUMMARY`; this does not require `--drift-report`, though both
can be used together when a saved artifact is also useful. Add
`--drift-github-annotations` to emit GitHub Actions `::error` / `::warning`
workflow commands for non-allowed drift findings on stderr, so the Checks UI can
link directly to the affected plan files without breaking `--json` stdout.
Use `queue-revision-ci-check --review action-list.json --apply-report
apply-report.json` as the short CI wrapper for the strict default: it implies
current-state verification, `--fail-on-drift`, `--drift-severity warning`,
GitHub annotations, and GitHub-format drift reports. When
`GITHUB_STEP_SUMMARY` is present, it also appends the summary automatically;
outside GitHub Actions it skips that append instead of failing. Use
`--no-github-step-summary` or `--no-github-annotations` to disable those CI UI
integrations.
Pass `--baseline previous-audit.json` or a previous drift-report JSON to compare
current findings with the saved baseline. Baseline-known findings remain visible
in JSON, Markdown, and step summary output, but CI failure and annotations only
use new non-allowed findings.
After a human has accepted the current drift, run
`queue-revision-ci-baseline-update --from current-audit.json --output
previous-audit.json` to write a compact JSON baseline for the next CI run. The
source may be an audit-chain JSON artifact or a drift-report JSON artifact.
For a first CI landing on a queue, use `queue-revision-ci-bootstrap --queue
agent-tasks`. It writes a complete artifact set under
`runtime/loops/<queue>/ci-bootstrap/<timestamp>/`: `action-list.json`,
`apply-report.json`, `audit-chain.json`, GitHub-style `drift-report.md`,
`previous-audit.json`, and `bootstrap.json`. Pass `--output-dir` to choose a
stable artifact directory, or `--baseline-output` when the baseline should be
written somewhere else.
Use `queue-revision-ci-workflow-template --queue agent-tasks --output
.github/workflows/loop-revision-ci.yml` to generate a starter GitHub Actions
workflow. The template creates a baseline on the first run when none exists,
then uses `queue-revision-ci-check` on later runs with GitHub step summary,
annotations, and artifact upload wired in.
Use `queue-revision-ci-status-badge --queue agent-tasks --output
loop-revision-ci-badge.md` to generate a README-ready badge snippet for that
workflow. The command infers `owner/repo` from the GitHub origin remote when it
can; pass `--repo owner/name`, `--workflow`, `--branch`, or `--label` to make
the badge explicit.
Use `queue-revision-ci-readme-update --queue agent-tasks --readme README.md`
to insert or refresh the same badge and a short status note inside a stable
`<!-- loop-revision-ci:start -->` / `<!-- loop-revision-ci:end -->` marker
block. Without an existing block, the command inserts one after the README
title. Pass `--section-title`, `--repo`, `--workflow`, `--branch`, or `--label`
to customize the generated section.
Use `queue-revision-ci-install-guide --queue agent-tasks --output
loop-revision-ci-install-guide.md` to generate a reviewable onboarding checklist
for a new queue. The guide links the workflow template, README marker update,
initial bootstrap baseline, strict CI check, and optional drift allow-file
template commands without writing those target files directly. Use `.json`
instead of `.md` when another script should consume the same plan.
Use `queue-revision-ci-self-test --queue agent-tasks --output
loop-revision-ci-self-test.md` to run a local smoke test in a temporary
workspace. The self-test writes a workflow template, drift allow-file template,
README marker, bootstrap artifacts, baseline, strict CI check artifacts, health
summary, and dashboard under `/tmp/loop-revision-ci-self-test-*`, then reports
the artifact paths. It
does not modify the current project except for the optional self-test report
specified by `--output`.
Use `queue-revision-ci-doctor --queue agent-tasks --output
loop-revision-ci-doctor.md` after landing revision CI in a real project. The
doctor checks that the workflow exists and references the queue, bootstrap,
strict CI check, baseline, and artifact directory; that README has the stable
marker block; that the baseline is readable and queue-matched; and that the
optional drift allow-file has an auditable shape when present. Failure-level
drift exits 2, while missing optional allow-files are warnings.
Use `queue-revision-ci-repair-plan --queue agent-tasks --output
loop-revision-ci-repair-plan.md` to turn a failed doctor run into a reviewable
command list. The repair plan can read an existing `queue-revision-ci-doctor`
JSON report with `--from doctor.json`, or run doctor inline. It proposes
commands to regenerate the workflow, refresh the README marker, rebuild the
baseline, refresh the drift allow-file, and rerun doctor, but it does not apply
those repairs itself.
Use `queue-revision-ci-apply-repair-plan --from repair-plan.json
--confirm-apply --output apply-repair-plan.md` after reviewing a JSON repair
plan. The command applies only known safe repair actions, can be narrowed with
`--action regenerate_workflow,rebuild_baseline`, writes an optional audit
report, and automatically reruns `queue-revision-ci-doctor` after the selected
repairs. Without `--confirm-apply`, it reports `confirmation_required` and
does not modify project files.
Use `queue-revision-ci-health-summary --queue agent-tasks --output
loop-revision-ci-health-summary.md` for a short read-only inspection view. It runs the
revision CI doctor, reads the configured baseline and drift allow-file, discovers
the latest bootstrap manifest under `runtime/loops/<queue>/ci-bootstrap/`, and
summarizes linked review/apply/audit/drift artifacts. Pass `--repair-plan` or
`--apply-report` to include a specific reviewed repair or apply report. The
command exits 2 when core health needs attention.
Use `queue-revision-ci-dashboard --output loop-revision-ci-dashboard.md` for a
read-only multi-queue overview. Without `--queue`, it scans
`configs/loops/queues/*.json`, runs the same health summary for each queue, and
renders a compact table with doctor, bootstrap, baseline, drift, and finding
status. Add `--queue agent-tasks` to narrow the dashboard to one queue. The
command exits 2 when any queue needs attention.
Use `queue-revision-ci-release-checklist --output
loop-revision-ci-release-checklist.md` before publishing or handing off the
revision CI setup. It reuses the dashboard inspection, turns each queue's
doctor/bootstrap/baseline/drift/health state into blocker checks, and adds
manual release gates for `npm run check`, workspace `doctor`, and
`npm pack --dry-run`. The command is read-only and exits 2 while any blocker is
open.
By default, `--fail-on-drift` fails only on error-level findings. Add
`--drift-severity warning` when a stricter queue should also fail on warnings;
use `--drift-severity error` to keep the default explicit in CI scripts. Pass
`--drift-allow current_task_missing,unreported_actionable_review_plan` to
temporarily allow named finding types; allowed findings stay visible in the
audit and drift reports but do not contribute to the fail-on-drift decision.
For auditable CI exceptions, pass `--drift-allow-file drift-allow.json`:

```json
{
  "allowed": [
    {
      "type": "unreported_actionable_review_plan",
      "reason": "Pending owner review before the next batch apply.",
      "owner": "platform-ci",
      "expiresAt": "2026-07-22T00:00:00.000Z"
    }
  ]
}
```

Expired allow-file entries remain visible in reports but do not allow findings.
Use `queue-revision-drift-allow-template` to create the file shape without
hand-writing JSON:

```bash
loop-engineering queue-revision-drift-allow-template \
  --type unreported_actionable_review_plan \
  --owner platform-ci \
  --reason "Pending owner review before the next batch apply." \
  --ttl 24h \
  --output drift-allow.json
```

The template command refuses existing outputs unless `--force` is used. It also
supports `--expires-at 2026-07-22T00:00:00.000Z` instead of `--ttl`.

The planned or queued task stores `revisionStrategyDiff`, which compares the
previous failed goals with the next task body and reports which targets were
carried forward, which have explicit changed-strategy signals, and which still
need a concrete new diagnosis, tactic, evidence source, or verification step.
Pass `--strategy "..."` or `--strategy-file strategy.md` to append a focused
`Changed strategy` section without replacing the generated revision task body;
the strategy is stored as `revisionStrategy` and participates in
`revisionStrategyDiff`.

`revisionPolicy` keeps the loop persistent without letting it repeat the same
failed approach forever. By default, a lineage can create up to 3 revision
rounds. If two consecutive rounds produce the same revision-goal signature,
`queue-revision-next` refuses to enqueue another automatic round. When
`requireStrategyChange` is enabled, `revisionStrategyDiff` is also enforced: if
two consecutive revision tasks carry failed targets forward without explicit
changed-strategy detail, the next automatic revision is blocked. The generated
revision task includes anti-loop instructions requiring a changed diagnosis,
implementation tactic, evidence source, or verification step. Use
`queue-lineage-bundle` and a human decision when the guard stops progress;
`queue-revision-next --force` is reserved for explicit human overrides.

Operational commands:

```bash
loop-engineering queue-status --config configs/loops/queues/agent-tasks.json
loop-engineering queue-peek --config configs/loops/queues/agent-tasks.json
loop-engineering queue-cancel --config configs/loops/queues/agent-tasks.json --task-id <id>
loop-engineering queue-requeue --config configs/loops/queues/agent-tasks.json --task-id <id>
loop-engineering queue-revision-plan --config configs/loops/queues/agent-tasks.json --task-id <id> --output-dir
loop-engineering queue-revision-apply-plan --config configs/loops/queues/agent-tasks.json --plan runtime/loops/agent-tasks/revision-plans/plan.json
loop-engineering queue-revision-review --config configs/loops/queues/agent-tasks.json
loop-engineering queue-revision-next --config configs/loops/queues/agent-tasks.json --task-id <id>
loop-engineering queue-lineage --config configs/loops/queues/agent-tasks.json --task-id <id>
loop-engineering queue-lineage-bundle --config configs/loops/queues/agent-tasks.json --task-id <id>
loop-engineering queue-human-decision --config configs/loops/queues/agent-tasks.json --task-id <id> --decision approve
```

`run-queue` processes one task. `run-queue-drain` is an explicit batch/daemon
command that keeps claiming queued tasks serially until the inbox is empty or
`--max-tasks` is reached. The generated OpenClaw conversation wrapper does not
use drain mode: a new explicit Loop Engineering request queues behind the
running task. When that task belongs to another conversation or was queued from
the CLI, the route result says so (`queuedBehind`). Only an explicit replacement
(`Use Loop Engineering: Replace current loop: <task>` or
`走 loop：替换当前任务：<任务>`) supersedes the going task of the same
conversation and account: it records the replacement lineage, stops the old
dispatcher process group, and starts the new task after the lock is released.
Explicit queue-only wording queues the request without starting a worker. `Continue the current
loop with this amendment: ...` uses the amendment path instead: it keeps the same task and worker session,
writes `amendments/NNNN.json`, increments `amendment_version` in the task
contract, acceptance plan, and dev plan, and requires the worker to reread the
latest amendment before each checkpoint and final completion. After applying
the instruction, copy the exact integer `amendment_version` and matching
`amendment_ack` from the refreshed dev plan's `checkpoint_schema`. The ack
binds the checkpoint to a published amendment, not proof of the work itself:
verification evidence is still required. Legacy amendments without an ack
retain integer-version confirmation. If a new amendment arrives after a
checkpoint but before exit, otherwise accepted work continues once for
that new version. This does not override a human gate. An unconfirmed
version on the next run still requires review. Both commands use a lease lock so overlapping ticks do not process the same
task. A task left in `active/` by a runner that died is requeued when the next
runner takes the lock, up to `retry.orphanRecoveryMaxAttempts` (default 3)
times, then moved to `failed/` as `orphan_recovery_exhausted`. `staleActiveMs`
is still accepted but no longer has an effect: orphan recovery already handles
every abandoned active task. `retry.maxAttempts` retries dispatcher failures whose exit
code is listed in `retry.retryExitCodes`.

Pass `--progress-notify-command` from a conversation wrapper to keep the source
session informed while the worker runs. By default the conversation gets the
task's start (not again for its continuation runs), a question that needs a
person, a supersede, and every 30 minutes a progress summary: the runs and
checkpoint updates of that period, the latest checkpoint summaries, the current
goal and the open review findings. For a project task it also gives the
project's stage: each backlog item (module) with its status and completion
(its `progress` 0-100, or the share of its sub-items done), the counts of done,
partly done and in-progress modules, and what changed since the last summary. The period carries over between
continuation runs (`tasks/<task-id>/progress_summary.json`) and restarts when
a task starts again; set `progressSummaryIntervalMs` to change it, or 0 to
turn summaries off. Finished and waiting tasks are reported by
`queue-terminal-notify`. Set `"progressDetail": true` for
the earlier step-by-step messages (planning, preflight, worker start/result and
a heartbeat every five minutes, verification, acceptance, each checkpoint a run
writes, final judgement). Source channel/target/account/reply metadata is
reused; missing scoped source metadata fails closed. Notification ledgers live
under `tasks/<task-id>/progress_notifications/` so retries do not resend the
same milestone.

Put these settings, `timeoutMs` (the worker's time per run; the lease follows
it), `retry.maxBatchContinuations`, `retry.runtimeRecoveryMaxAttempts` and
`retry.runtimeBlockedRetryDelaysMs`, in
`configs/loops/queues/<queue>.local.json` (for example
`{"progressDetail": true, "retry": {"maxBatchContinuations": 20}}`). The
installers own `<queue>.json` and rewrite it on upgrade; they never touch the
`.local.json` file, and only these keys (plus `progressHeartbeatMs`) are read
from it.

A run stopped as `runtime_blocked` because its quick recoveries ran out
(`retry.runtimeRecoveryMaxAttempts`, an outage or a rate limit) is tried again
by the scheduler after 30 minutes, then after 2 hours
(`retry.runtimeBlockedRetryDelaysMs`), before it waits for a person.

An unfinished batch continues by itself: when a run ends with its own
assigned checkpoint `in_progress` (with the verification done so far, nothing
failed or blocked), the task is queued again for the same milestone, up to
`retry.maxBatchContinuations` runs (12 by default, 0 for no limit) before a
person is asked. Runs that change nothing stop sooner
(`retry.maxIdleContinuations`).

On each dispatch, read `checkpoint_schema.checkpoint_id` from
`LOOP_DEV_PLAN_FILE` again. For example, if cp3 continued and the plan
now assigns cp4, record new verified progress in `LOOP_CHECKPOINTS_DIR/cp4.json`.
A successful exit with only a message such as `stop_unchanged` does not
renew cp3. A successful batch continuation with a missing or misbound
checkpoint stops with `runtime_blocked` (exit 1, no automatic retry).
A failed dispatch keeps its failure status and the same requirement for
fresh evidence. Check `checkpoint_protocol_error` in the final judgement.
If the failed handoff includes a pending authorization for this task and
run, the runner waits for human input. Reply using the gate ID in the
notification. A missing or incorrect worker ID cannot claim a later gate.
Reconcile possible side effects before resuming. After a protocol error,
requeuing the task or answering a gate still requires a fresh checkpoint
under the new assignment. Never backfill a sealed ID. Older workers may omit
`loop_run_id`. When present, it must match the current `LOOP_RUN_ID`.
This guard does not apply to legacy project repairs, independent item reviews
or interrupted-run recovery.
Do not copy old evidence to keep a task alive. If one diagnostic is unchanged,
try another authorized local step; if none is possible, report the concrete
blocker in the assigned checkpoint. Use the human gate only for actual
required input, and never claim acceptance in place of independent review.

Dispatcher command timeouts terminate the whole spawned process group, not just
the shell wrapper, so child processes such as `frida`, `tcpdump`, or `adb`
cannot keep running after the queue run has timed out. Dispatcher failures are
also classified before retry: output matching
`retry.requiresHumanActionPatterns` is marked `requires_human_action`, the task
finishes as `needs_human_input`, and no automatic retry is attempted. Use this
for device permissions, human approval prompts, missing authorization, or other
states where another run would repeat the same blocker.

Queue artifacts live under:

```text
runtime/loops/<queue>/inbox/*.json
runtime/loops/<queue>/active/*.json
runtime/loops/<queue>/done/*.json
runtime/loops/<queue>/failed/*.json
runtime/loops/<queue>/canceled/*.json
runtime/loops/<queue>/runs/*.json
```

## Assisted Code Worktrees

`v0.3.0` adds L2 assisted code queues. A code queue still uses `enqueue` and
`run-queue`, but the runner creates a git worktree and branch for the task,
runs the dispatcher inside that worktree, then runs configured verification
commands. It records the branch, worktree path, verification results, `git
status --short`, `git diff --stat`, and `git diff --name-status` in the run
artifact, plus untracked file names.

On Linux, code queues can opt into frozen-input, fail-closed verification via
`worktree.isolatedVerification`. See [isolated verification](docs/isolated-verification.md)
for the input contract, host requirements, receipt rules, and limits.

Create a starter config:

```bash
loop-engineering code-queue-init --queue code-tasks
```

That writes `configs/loops/queues/code-tasks.json` with:

```json
{
  "queue": "code-tasks",
  "dispatcher": "node scripts/dispatch-code-task.mjs",
  "preflightConfig": "configs/loops/workspace-health.json",
  "worktree": {
    "enabled": true,
    "baseDir": "runtime/loops/code-tasks/worktrees",
    "branchPrefix": "loop/code-tasks",
    "verifyCommands": ["npm test"],
    "keepOnSuccess": true
  }
}
```

The dispatcher receives the normal queue environment variables (which include
`LOOP_ROOT`, the workspace root, in every mode) plus:

```text
LOOP_WORKTREE_PATH
LOOP_WORKTREE_PATH_REL
LOOP_WORKTREE_BRANCH
```

The runner deliberately does not push, merge, or delete worktrees. Treat the
artifact as a prepared patch workspace for review.

`v0.3.1` adds read-only worktree artifact inspection:

```bash
loop-engineering code-worktree-list --queue code-tasks
loop-engineering code-worktree-inspect --queue code-tasks --task-id <id>
loop-engineering code-worktree-inspect --queue code-tasks --run-id <id> --json
```

These commands read queue run artifacts and report branch, path, dirty status,
verification status, diff summaries, and untracked files. They do not remove
worktrees or change git state.

`v0.3.2` adds read-only patch review from the recorded worktree:

```bash
loop-engineering code-worktree-diff --queue code-tasks --task-id <id>
loop-engineering code-worktree-diff --queue code-tasks --run-id <id> --json
```

It resolves the worktree from the run artifact, keeps the path inside the
workspace root, then prints `git diff --stat HEAD`, `git diff --name-status
HEAD`, `git diff --binary HEAD`, and untracked file names. It does not stage,
commit, push, merge, delete, or checkout anything.

`v0.3.3` adds patch export artifacts:

```bash
loop-engineering code-worktree-export --queue code-tasks --task-id <id>
loop-engineering code-worktree-export --queue code-tasks --run-id <id> --output review.patch --json
```

By default it writes `runtime/loops/<queue>/patches/<taskId>.patch` plus a
`.json` manifest containing source run, worktree, diff summary, and untracked
file names. It refuses to overwrite existing exports unless `--force` is set
and does not change git or queue state.

`v0.3.4` adds offline patch verification:

```bash
loop-engineering code-patch-verify --patch runtime/loops/code-tasks/patches/<taskId>.patch
loop-engineering code-patch-verify --patch review.patch --json
```

It reads an exported patch, strips loop-engineering metadata comments, and runs
`git apply --check --binary` from the target workspace root. This verifies
whether the patch still applies without staging, committing, checking out,
merging, or changing queue state.

`v0.3.5` adds code worktree maintenance planning:

```bash
loop-engineering code-worktree-cleanup-plan --queue code-tasks
loop-engineering code-worktree-cleanup-plan --queue code-tasks --json
```

It inspects recent code queue run artifacts, checks whether recorded worktrees
still exist, detects dirty worktrees without exported patches, verifies default
patch exports when present, and reports orphan worktree directories under the
configured worktree base directory. It only prints recommendations and cleanup
commands; it does not remove worktrees or change git/queue state. `doctor`
also reports these code queue findings as warnings.

`v0.3.6` adds confirmation-gated patch application:

```bash
loop-engineering code-patch-apply-plan --patch runtime/loops/code-tasks/patches/<taskId>.patch
loop-engineering code-patch-apply --patch runtime/loops/code-tasks/patches/<taskId>.patch --confirm-apply
```

`code-patch-apply-plan` is read-only. It strips loop-engineering metadata,
checks `git apply --check --binary`, reports affected files, and blocks when
those affected files are already dirty unless `--allow-dirty` is supplied.
`code-patch-apply` requires `--confirm-apply` and runs the same plan first; it
only applies the patch when the plan is ready. It does not stage, commit, push,
merge, checkout, delete worktrees, or change queue state.

`v0.3.7` adds review bundle artifacts:

```bash
loop-engineering code-review-bundle --queue code-tasks --task-id <taskId>
loop-engineering code-review-bundle --queue code-tasks --run-id <runId> --output review.md --json
```

It writes `runtime/loops/<queue>/reviews/<taskId>.md` plus a `.json` sidecar by
default. The bundle collects the task/run identity, worktree summary,
verification results, current worktree diff, exported patch presence,
`code-patch-verify`, and `code-patch-apply-plan` when a default exported patch
exists. It refuses to overwrite unless `--force` is set and does not export,
apply, stage, commit, push, merge, delete worktrees, or change queue state.

`v0.3.8` adds confirmation-gated worktree cleanup:

```bash
loop-engineering code-worktree-cleanup --queue code-tasks --confirm-cleanup
loop-engineering code-worktree-cleanup --queue code-tasks --confirm-cleanup --include-orphans --json
```

It reruns `code-worktree-cleanup-plan` and removes only gated candidates with
`git worktree remove`. Dirty worktrees require a default exported patch,
successful `code-patch-verify`, and an existing review bundle Markdown plus
JSON sidecar. A dirty worktree whose export holds a submodule (gitlink)
change is skipped (`submodule_change_unsupported`), since a patch cannot move a
submodule. Orphan worktree directories are skipped unless `--include-orphans`
is supplied. The command does not stage, commit, push, merge, delete branches,
or change queue state.

`v0.3.9` adds closeout artifacts:

```bash
loop-engineering code-task-closeout --queue code-tasks --task-id <taskId>
loop-engineering code-task-closeout --queue code-tasks --run-id <runId> --output closeout.md --json
```

It writes `runtime/loops/<queue>/closeouts/<taskId>.md` plus a `.json` sidecar
by default. The closeout gathers run identity, verification, current worktree
state when present, patch export/verify/apply-plan status, review bundle
presence, cleanup recommendation, and remaining next actions. It refuses to
overwrite unless `--force` is set and does not apply patches, remove worktrees,
stage, commit, push, merge, delete branches, or change queue state.

`v0.3.10` adds a task-level status ledger:

```bash
loop-engineering code-task-status --queue code-tasks
loop-engineering code-task-status --queue code-tasks --task-id <taskId> --json
```

It reads recent code queue run artifacts and reports each task's queue state,
worktree existence, patch export and verification status, review bundle
presence, closeout status, cleanup recommendation, aggregate counts, and next
recommended commands. It is read-only and does not apply patches, remove
worktrees, stage, commit, push, merge, delete branches, or change queue state.

`v0.3.11` adds a safe code task autoflow:

```bash
loop-engineering code-task-autoflow --queue code-tasks --task-id <taskId>
loop-engineering code-task-autoflow --queue code-tasks --task-id <taskId> --until closeout --json
```

By default, `code-task-autoflow` runs the review preparation flow through
`export -> verify -> apply-plan -> review`. With `--until closeout`, it also
generates the closeout artifact. Existing patch, review, and closeout artifacts
are skipped unless `--force` is set. It does not apply patches, remove
worktrees, stage, commit, push, merge, delete branches, or change queue state.

`v0.3.12` adds batch autoflow for actionable code tasks:

```bash
loop-engineering code-task-autoflow --queue code-tasks --all-actionable
loop-engineering code-task-autoflow --queue code-tasks --all-actionable --until closeout --json
```

Batch autoflow reads `code-task-status`, selects tasks whose next actions need
patch export, review generation, or, with `--until closeout`, closeout
generation, then runs the same safe autoflow for each selected task. Custom
output paths are intentionally disabled in batch mode. It still does not apply
patches, remove worktrees, stage, commit, push, merge, delete branches, or
change queue state.

`v0.3.13` adds a read-only dashboard for code task queues:

```bash
loop-engineering code-task-dashboard --queue code-tasks
loop-engineering code-task-dashboard --queue code-tasks --json
```

The dashboard combines queue counts, task ledger counts, next-action counts,
cleanup/orphan summaries, priority tasks, and recommended follow-up commands.
It is read-only and does not apply patches, remove worktrees, stage, commit,
push, merge, delete branches, or change queue state.

`v0.3.14` adds confirmation-gated single-task finish:

```bash
loop-engineering code-task-finish --queue code-tasks --task-id <taskId> --confirm-apply --confirm-cleanup
loop-engineering code-task-finish --queue code-tasks --run-id <runId> --confirm-apply --confirm-cleanup --json
```

Finish requires default patch export/manifest, review bundle Markdown/JSON,
closeout Markdown/JSON, a ready `code-patch-apply-plan`, a passing cleanup
gate, and a completed task: a task waiting for a revision, a review or an
answer is refused unless you pass `--allow-unaccepted`. When a finished task is
requeued, its next run starts from the checkout on a fresh branch (the landed
one is kept as `<branch>-landed-<runId>`) and the earlier finish record is kept
as `finishes/<taskId>.<runId>.md`. It then applies the patch to the main workspace and removes that one
reviewed worktree, writing `runtime/loops/<queue>/finishes/<taskId>.md` plus a
JSON sidecar. It is intentionally single-task only, requires both confirmation
flags, and still does not stage, commit, push, merge, delete branches, or
change queue state. Like `code-worktree-cleanup`, it removes the worktree under
the queue lock: it refuses (`task_in_progress`) before applying anything while
the task is active, and keeps the worktree of a queued task while another
runner holds the lock. Before applying anything it checks that the export
reproduces the worktree exactly, as git stores it (`export_does_not_match_worktree`
otherwise), and refuses submodule pointer changes, which a patch cannot move
(`submodule_change_unsupported`). Also before applying, it works out exactly
what each changed path must hold afterwards: the worktree's version where the
checkout has not touched the path since the worktree's base, or, for a text
file the checkout changed (another commit, or local edits with
`--allow-dirty`), the clean 3-way merge of the checkout's version with the
agent's change, which `git apply` must be shown to produce on a scratch copy.
A conflict, a hunk that would land on another identical block, or any other
path the checkout changed refuses with nothing applied (`apply-check` step:
`checkout_conflicts_with_export`, `patch_would_misplace_change`,
`checkout_already_has_change`). After applying, and before removing the
worktree, every changed path must be exactly in that state; otherwise it
reports `applied_changes_mismatch` and keeps the worktree. `--timeout-ms`
bounds all of these checks. A finish that stopped can be rerun without
`--force` (its `needs_attention` record is replaced); when its record shows it
applied this exact export and the checkout still holds exactly what it
applied, the rerun only verifies and removes the worktree. That record is
accepted only when it lists exactly the paths the export changes and is bound
to the task's run, worktree and base commit as the export manifest records
them; any other record claiming this export refuses
(`recorded_apply_unverifiable`) with nothing applied. A patch applied by
hand is not taken as applied (`checkout_already_has_change`): check the
checkout, then remove the worktree with
`git worktree remove --force <worktree>`. A `finished` record needs
`--force`. Patch exports
are byte-exact: any size, any text encoding, any `diff.noprefix` or
`diff.mnemonicPrefix` setting.

`v0.3.15` makes finish artifacts visible in status and dashboard views:

```bash
loop-engineering code-task-status --queue code-tasks --task-id <taskId>
loop-engineering code-task-dashboard --queue code-tasks --json
```

After closeout artifacts are present and the cleanup gate is ready, the status
ledger reports `ready_to_finish` and recommends the single-task
`code-task-finish` command. After finish succeeds, the same task reports
`landed`, includes finish artifact status, patch-applied, and worktree-cleaned
fields, and has no remaining next actions. Dashboards include landed tasks and
finish action counts. These views remain read-only.

`v0.3.16` adds a single end-to-end code task command for the basic loop
engineering workflow:

```bash
loop-engineering code-task-run \
  --queue code-tasks \
  --title "Implement the feature" \
  --task "Make the code change, update tests, and keep the package checks green." \
  --confirm-apply \
  --confirm-cleanup
```

`code-task-run` enqueues the task, processes one code worktree queue task,
runs autoflow through closeout, finishes the task by applying the reviewed
patch and cleaning that worktree, then reruns the queue's configured
`worktree.verifyCommands` in the main workspace. It stops at the first failed
stage and reports the artifact to inspect. It still requires
`--confirm-apply` and `--confirm-cleanup`, and it does not stage, commit, push,
merge, or delete branches.

`v0.6.0` adds explainable configuration drift and a standard OpenClaw
integration lifecycle. Structured checks preserve expected/actual evidence,
while `repair-plan` remains read-only. The integration installer supports
plan-only installation, doctor, disposable end-to-end smoke, hash-audited
upgrade, and safe uninstall with formal queue runtime retention. Generated
conversation wrappers enqueue and run one tick by default, use isolated
configured-worker sessions, prevent recursive routing, and deliver idempotent
human-gate or terminal notifications back to recorded source conversations.
See `MIGRATING.md` for the 0.5 to 0.6 transition.

`v0.5.0` connects loop-managed work to conversations and strengthens
goal-directed execution. `route-message` distinguishes status questions from
explicit execution handoffs while retaining source metadata for contextual
notifications. Human-input checkpoints can now notify the originating
conversation and resume idempotently from `LOOP <gate-id> <input>` replies.
Goal Loop controllers can distinguish an approach failure from a goal failure,
replan from evidence, fingerprint strategies to prevent repetition, and stop
only for achievement, a concrete human gate, proven unreachability, or an
explicit exploration breaker.

`v0.4.4` adds project intake and scheduler progress reporting. Project briefs
can now be converted into deterministic project specs, queue configs, initial
backlogs, action policies, checks, and project-level status without
auto-enqueueing work. Queue scheduler ticks now adapt cadence from a 10-minute
bootstrap interval and write progress artifacts by default, with optional
throttled chat notification hooks for surrounding wrappers.

`v0.4.3` adds a generic revision CI workflow for loop queues. It includes
revision plan preview/apply/review/audit artifacts, strict CI drift checks,
baseline updates, workflow and README onboarding helpers, self-test, doctor,
repair plan/apply, health summary, dashboard, and a release checklist. It also
adds workflow metrics, read-only tuning plans, configurable acceptance critics,
critic evidence hints, historical pattern retrieval, and strategy-diff guards
for repeated revision attempts.

`v0.4.2` hardens queue execution around live instrumentation failures. Command
timeouts now terminate the whole spawned process group, dispatcher output can be
classified as `requires_human_action` to stop retry, and default queue templates
recognize common device authorization and permission blockers such as
`INSTALL_FAILED_USER_RESTRICTED`. Task contracts also gate `frida`, `tcpdump`,
`adb`, process control, device install, and root shell work behind human review.
Queue runs now record and print concise progress events for long-running work.

`v0.4.1` adds revision persistence guards so development loops keep trying with
new evidence or strategy changes while blocking repeated identical failures.
Queue runs now create a task contract, acceptance plan, development plan,
checkpoint directory, acceptance review files, final judgement, revision
requests, lineage summaries, human review bundles, and human gate decision
records. Human reviewers can approve, reject, or request changes with
`queue-human-decision`; requested changes can be turned into the next revision
task with `--enqueue-revision`.

## Skill

The bundled skill is in `skills/taskforce-loop-engineering/SKILL.md`. Install it from
ClawHub or copy it into an agent's skill directory when you want Codex/OpenClaw
agents to follow the loop trigger policy and operational workflow.

ClawHub:

```text
https://clawhub.ai/ambitioncn/skills/taskforce-loop-engineering
```
# P2 multi-agent control plane

Loop Engineering includes typed executable todos with capability/authority-aware atomic claim, lease and fencing, deterministic dependency/quota scheduling, durable peer handoff, orphan recovery, and P0/P1 safety integration. See [docs/multi-agent-control-plane.md](docs/multi-agent-control-plane.md) for the data contract, CLI, and migration path.

### Multi-IM diagnostic probes

OpenClaw doctor discovers channels/accounts using `openclaw channels list --json`
in the selected CLI/profile environment and dry-runs each configured account. It
does not assume Feishu. Smoke uses the first successfully checked source; choose
a specific route with `--source-channel telegram --source-account personal`. Both
commands accept `--source-target` for channel plugins requiring a special target
format. Targets are synthetic by default and notification probes always use
dry-run; success does not prove real delivery. Missing/invalid inventories and
unmatched explicit selections fail rather than silently falling back to Feishu.
Smoke still executes a real isolated worker task and cleans its temporary queue.

### Stable business outcomes (opt-in)

For projects whose checkpoints must prove user-visible results rather than additional test activity, see [business outcome contracts and runner-owned verification](docs/business-outcomes.md). Existing tasks remain unenrolled by default.


### OpenClaw orchestration with a Claude Code worker

The OpenClaw installer can run tasks with Claude Code instead of an OpenClaw
agent, while OpenClaw keeps conversation routing, notifications and human
gates:

```bash
loop-engineering-openclaw-install --root /path/to/workspace --queue agent-tasks \
  --worker-agent main --worker-runtime claude-code --claude-bin "$(command -v claude)" \
  [--claude-model opus] --confirm-install
```

The plan shows the worker runtime, program and model before anything is
written; the manifest records them, and an upgrade keeps them. The generated
dispatcher path is unchanged. Claude Code uses its own login (run `claude`
once and log in). On an existing install, review the plan, then rerun it with
`--confirm-install --force` to switch (the manager's upgrade keeps the runtime
but does not switch it); `--worker-runtime openclaw --force` switches back.
`--claude-model default` clears a recorded model. `--worker-agent` is still
required (the OpenClaw side checks it), although the Claude worker does not use
that agent.

Claude runs non-interactively (`--print`, stream JSON, no session
persistence, no permission bypass). Only the Read, Edit, Write, Glob, Grep and
Bash tools are offered (`--tools`), so a denied permission is a real refusal and
stops the task for a person. Only the operator's user settings load
(`--setting-sources user`): a workspace's `.claude/settings*.json` (hooks,
permissions, environment) is task data and is ignored. Bash itself is not
restricted, as with an OpenClaw agent: the human, external, production and
funds gates are kept by the worker's instructions and by Loop Engineering's
acceptance and run integrity checks, not by the sandbox. A run whose background
command finishes later ends with that turn's result. Each run
starts fresh from the task's current state, checkpoints and handoff; a
successful Claude exit still goes through acceptance. An overloaded or
rate-limited provider is a runtime interruption (recovered, then retried after
a cooldown). A reached usage limit waits for its reset: the task retries just
after it, and the whole queue holds until then so other tasks do not hit the
same limit (`queue-status` shows when the wait ends as `providerHoldUntil`, at
most a day ahead;
without a reported reset time it waits an hour; a reset further away, such as
a weekly limit, is checked again each day (up to 8 times in a row, for a reset
at most 8 days away) without using up the waits below; the notice gives the real reset
time). `queue-resume` ends the wait
early, for the queue and the task that hit the limit. After 6 waits in a row
the task stops for a person; `queue-requeue` starts it afresh and ends
the queue's wait that this task's limit started.

The doctor checks the queue and manifest agree, the generated dispatcher is
exactly what the install wrote, and Claude Code answers and is logged in.
Like the other recorded programs, the Claude program in the manifest (which a
worker could edit) is only run when it is the `claude` on `PATH` or named with
`--claude-bin`: pass `--claude-bin` to the doctor and to
`loop-engineering-openclaw-smoke` and
`loop-engineering-openclaw-manage --action upgrade` when it is not on `PATH`
(the doctor prints the upgrade command with it). The doctor checks the login
from your shell; scheduled runs use the scheduler's (or gateway's)
environment, so log in as the same user, and note that an `ANTHROPIC_API_KEY`
set there is used instead of your subscription. A Claude program that is missing
or not executable stops the task for a person and pauses the queue, so the
other tasks wait instead of failing one by one: fix it, then `queue-resume`
and requeue the stopped task.

### Checked context/time-budget handoffs

Both time-budget and context-budget exits use the fixed protocol reason
`context_budget`. Workers should create a draft containing `checkpoint`,
`summary`, `completed`, `remaining`, `evidence`, `nextAction`, `authority`,
`pendingActions: []` and `blockers: []`, then run the command given in the
worker prompt: `node <installed-package>/scripts/context-handoff.mjs --draft
<draft.json> --write`, prefixed with this run's IDs and paths so it works where
the runner's environment is not visible (an OpenClaw agent runs its tools in
the gateway). Only if the command cannot run at all does the worker write the
schema directly; the runner validates either way. The checkpoint path is best
absolute; a relative one resolves from the workspace root (`LOOP_ROOT`, also
carried by the command), as in the runner. The writer validates checkpoint binding, recorded verification and the 16 KiB bound
before publishing atomically. `--check` is read-only and never fills or repairs
missing fields. Conflicting draft identities/reasons are errors, not normalized.

Running local verification belongs in `remaining/evidence/nextAction`, never
`pendingActions`. Actual uncertain external action receipts must be retained;
writing them requires `--external-pending` and returns `needs_human_input`.
Checkpoint or handoff blockers also remain human-gated, and such a handoff
needs no new verification (as in the runner). Invalid handoffs still
fail closed, with the precise field/checkpoint error in the final judgement;
they are not silently repaired or reported as exhausted transport retries.

The existing `scripts/checkpoint-preflight.mjs` also checks `revision_coverage`
structure for this run's records, with the same validator the single-checkpoint
reviewer uses (the reviewer turns back only a checkpoint that would otherwise be
accepted; in-progress and phase records keep their status). When the plan file
is readable (the prompted command carries its path), it also checks the run's
task ID, a checkpoint ID that is the assigned one or the record's own file name,
and a milestone ID that is assigned or planned. Leave that field null/omitted for an ordinary ordered revision; prose
belongs in summary. Explicit unordered phase closure uses a nonempty array of
`{checkpoint_id, checkpoint_sha256, resolution, verification}` with verification
strings bound verbatim to the final checkpoint. Final acceptance still checks
target identity, unchanged historical bytes, scope, clocks and blockers. A
structure-only preflight cannot authorize or accept a historical closure.

A scheduler heartbeat also reconciles the head queued task's native last-run
receipt. An accepted project/batch continuation or validated context handoff
uses the recorded run end plus `scheduler.minInterval`, even if that run was
started manually while the scheduler retained a long empty-queue backoff.
Early heartbeats only shorten a stale later deadline; they never slide this
absolute deadline forward or delay an already earlier wakeup. Missing/mismatched
run proof and ordinary runtime exceptions do not get this fast path. Pause,
provider holds, queue locks and existing FIFO ordering still take precedence.


### Continuation proof and exact checkpoint paths

`files_changed` contains exact file paths, never annotations or digests; use
`summary` and `verification` for prose. The current-run clock/protocol preflight
asks the worker to fix any path that does not resolve to a file (paths resolve
from the observed work folder, `LOOP_WORK_ROOT`). The post-dispatch reviewer
fails malformed entries and annotated paths (`app.js (new)`); a plain path that
does not resolve is not counted as a change but does not fail the review (it
may be relative to a project folder). Only current
submissions are checked: historical bytes are not normalized or retroactively
rejected. Deleted files need a runner-observed prior file. A preflight is not
business acceptance.

Continuation progress uses content, not mtimes. In a git checkout the runner
hashes HEAD plus the content of each changed or untracked file (up to 5,000
files / 128 MiB; ignored folders such as a virtualenv are not read). Elsewhere it
takes a small bounded snapshot (5,000 files / 32 MiB) used only for the files a
checkpoint claims. An observation that cannot complete is unknown: the run goes
ahead, and only the claimed files are checked. For that the runner notes up to
50,000 files before the run, the smallest by content and the rest by size and
modification time, so touching one of the rest counts as changing it. A claimed file the observation
cannot see (output git ignores, another repository, a nested repository, a
skipped folder) also counts as before, when it was modified during the run; a
claimed file the observation covers counts only when its content changed. In
git, deleting a clean tracked file is a proven deletion. Non-Git queues can register
operator-owned `progress: {"paths":["src","tests"]}` in their queue config or
`<queue>.local.json`; those roots are frozen before dispatch and compared after.
Relative paths must stay inside the work root; explicit operator-owned absolute roots may register an external repository. Observation is bounded (20,000 files /
128 MiB maximum) and ignores `.git`, `node_modules`, `runtime`, `dist`, `.next`,
`.cache` and `evidence` directories. Incomplete observation of registered
roots never proves a change: the queue takes no task (status
`progress_unobservable`, tasks stay queued, the scheduler reports the reason as
a failure) until the paths or limits are fixed. With worktrees the check runs on
the task's fresh checkout at dispatch instead: if the paths exceed their
limits there, that task fails and the queue pauses with the reason (shown in
the task's notice and the scheduler report), so the other tasks stay queued
(fix the paths, `queue-resume`, then requeue that task). A passing observation
error fails only that task. Files a fresh worktree checkout wrote are not
counted as the worker's changes. Without registered roots, declared changes are compared against the
runner's before/after content observations. Touching a file, reprinting logs
or adding checkpoint metadata is not progress. Independently reviewed, newly
accepted **bound milestone IDs** of previously observed unaccepted phases also count, so an evidence-only closure does
not become idle; inventing new IDs for repeated evidence is not progress, and existing scope/identity/coverage checks remain mandatory.

For an **already registered native supervised verification**, an unfinished
checkpoint may declare `verification_wait: {"receipt":"<exact receipt path>"}`.
The runner checks the task, policy and current input identity, an actually
active unit and the original finite receipt deadline. While these remain
valid, scheduler ticks inspect the receipt without starting another worker,
leaving other queued tasks runnable. Terminal, stale, changed or expired
receipts wake the same task for reconciliation; waiting never passes a check
or renews a deadline. Self-reported processes/deadlines and unregistered
systemd units do not qualify. Do not write protected suite registrations to
obtain an exemption; collect those jobs in the current bounded turn or use a
validated native context handoff. Pause, provider holds, batch/total caps and
human/production gates are unchanged.


### Optional worker temporary-storage preflight

Free space reported by `df` is not proof that the worker can write: a tmpfs
user quota can be exhausted while the filesystem still reports free blocks.
A shell builtin such as `true` is not a storage test either. The optional
`scripts/worker-temp-health.py` helper (Python 3 with the standard `sqlite3`
module) writes and fsyncs 1 MiB, commits and reads a SQLite WAL transaction,
and removes only its own probe directory. It uses `TMPDIR`, `TMP`, `TEMP`,
or `/tmp`, in that order, with no fallback to a different filesystem.
It emits JSON and exits nonzero on errors including `EDQUOT`, `ENOSPC`,
failed fsync or an unavailable SQLite transaction. `--temp-root` overrides
that selection for an explicitly configured worker directory. The preflight
runs in the scheduler's environment: when the worker runs in another process
with its own temp directory (an OpenClaw agent runs in the OpenClaw gateway,
whose service may have a different `TMPDIR` or a private `/tmp`), pass
`--temp-root` with that process's temp directory, or the probe checks storage
the worker never uses.

Use the existing native command-check preflight, with the helper's actual
absolute package path (do not copy the placeholder literally):

```json
{
  "id": "worker-health",
  "goal": "Verify worker temporary storage before starting a model session.",
  "level": "L1",
  "mode": "report-only",
  "breaker": { "maxConsecutiveFailures": 1, "sameFailureThreshold": 1 },
  "checks": [{
    "id": "temp-storage",
    "type": "command",
    "cmd": "python3 /absolute/package/path/scripts/worker-temp-health.py",
    "expectExitCode": 0,
    "timeoutMs": 15000,
    "allowNonEmptyOutput": true
  }]
}
```

Point the queue's `preflightConfig` at that operator-owned configuration,
merging any existing checks. The first-failure breaker is intentional:
a native report-only check below its breaker threshold records failure but
exits zero; that grace period is unsuitable for a required storage check.
Tests prove that a failing check prevents even a mock dispatcher from
starting, while healthy storage allows it to start. Neither the helper nor
this example changes runtime retry limits, permissions, credentials, quotas,
or schedulers. Installation does not enable this optional check automatically.

Prevent the large allocation too: mutation fixtures should copy only the
small files they change and use read-only references to immutable evidence,
not recursively copy an ever-growing evidence tree into a shared tmpfs.
Clean owned fixtures in `finally`/exit cleanup; do not delete unrelated temp
data or blindly increase quotas. A start-time probe does **not** reserve
space or prevent another process exhausting a quota later in the run.
Use `npm run check:temp-health` for the helper and native preflight regressions;
these tests require Python 3 as well as the package's supported Node runtime.

### Opt-in shared verification plans

A task may register a plan instead of a monolithic supervised command.
In configs/loops/verifications/TASK.json use only these fields:

```json
{
  "task_id": "TASK",
  "batches": ["flow"],
  "required_suites": [
    {"id":"project-web","policy_sha256":"<SHA256 of project-web.json bytes>"},
    {"id":"project-api","policy_sha256":"<SHA256 of project-api.json bytes>"}
  ]
}
```

Register each child as an ordinary native suite with its own stable ID,
all applicable batches and **shareable: true**. Only share deterministic,
task-independent checks. Include all dependencies, toolchain/version inputs
and shared files in each affected suite. Do not share approvals, mutable
external checks or task-specific attestations. No nested plans. The pin
covers the exact policy bytes; rotate it explicitly when changing policy.

Use the normal verification CLI start/status with TASK. A start launches
at most one missing or changed suite; on completion call start again for
the next one. Concurrent consumers use the same child launch lock.
A running child is not success. Status lists the actual child receipts;
all are rechecked against current inputs, policy and artifacts before pass.
Only the latest attempt per suite is considered. Failed or interrupted
attempts and damaged evidence with unchanged inputs block automatic retry:
inspect and explicitly restart the child after resolving the cause.
This is suite-level incrementality, not automatic dependency discovery.
A plan pass does not replace project review or human approval.

**Attempt history and recovery.** Native launches bind the receipt to the
set of attempt directories under the suite lock. Preserve the full suite
directory, not just latest.json. An index pointing back to an older attempt,
an ambiguous missing index, or multiple legacy attempts without a history
binding require operator reconciliation; do not delete history to force a
retry. A single legacy attempt remains readable. This check detects index
drift, not rollback of the entire storage volume. Deadline expiry ends a
verified wait but does not prove that the unit exited. Direct retry of an
expired running receipt requires confirmed inactive/failed unit state;
an unknown manager state blocks replacement.

For upgrades from 0.16.34 and earlier, follow the [verification history
checklist](MIGRATING.md#verification-history-and-acceptance). An explicit
native start can recover a matching interrupted index publication. Acceptance
rechecks the business outcome, task verification and required source scopes
as a group before writing a checkpoint proof.
