# OpenClaw scoped Loop extension

Standalone Linux example for Node 24 and the published taskforce-loop-engineering
0.16.38 through 0.16.52 packages. It does not change the default runtime. Content
monitoring is not a sandbox.

Run the five CI checks from the repository root. Each numbered check installs
the published CLI from npm and uses the current example with its fixed release
hashes. The candidate check installs the local npm tarball and runs its bundled
example. It pins the CLI and every library module to the source checkout in a
temporary copy of the example. The published pins stay unchanged even when the
candidate has the same package version. All checks use a temporary prefix and
mock OpenClaw, systemctl, dispatcher and notification commands.

```sh
node examples/openclaw-scope/ci.mjs 0.16.38
node examples/openclaw-scope/ci.mjs 0.16.39
node examples/openclaw-scope/ci.mjs 0.16.40
node examples/openclaw-scope/ci.mjs 0.16.41
node examples/openclaw-scope/ci.mjs candidate
```

After bumping the version and before tagging it, run
`node examples/openclaw-scope/pin.mjs`. It adds an entry to
`scripts/loop-scope/pins.json` with the SHA-256 of the CLI and every module
under `lib/`, and refuses to change an entry that differs. Entries up to 0.16.44
name a few files only; leave them as they are. The release workflow installs and
checks the exact archive it will publish, using the bundled pins without
overrides. An added, missing or changed module stops the example until its
version is reviewed.
To reproduce the check from the repository root, run

```sh
archive=$(npm pack --silent --ignore-scripts)
node examples/openclaw-scope/ci.mjs release "$archive"
```

The candidate CI job also runs `node .github/scripts/check-scope-release.mjs`
to exercise the release path with valid, missing and stale hashes in an
isolated package fixture.

Development builds that reuse a published version with different runtime
bytes should pass the candidate check and fail the release check.

For deployment, read the [extension notes](scripts/loop-scope/README.md) and
[observation guide](scripts/loops/OBSERVATION.md). Keep the generated queue
configuration and back up the original wrapper. Copy the `scripts/loop-scope`
directory and `scripts/loops/observe-scope.mjs` into the workspace. Run the
installer from the workspace root instead of copying the example route wrapper
over an existing installation.

## Nested Git projects and evidence

The example requires Git, Python 3 and npm in addition to Node and flock.
Use a control workspace outside Git. Register a trusted `projects/<name>`
scope before routing nested Git work. An unregistered Git scope cannot run
as an ordinary directory. See `scripts/loop-scope/isolated-test.mjs` for a
self-contained two-repository setup. Keep the following inputs private:

- `configs/isolated-projects.json` maps project names to `dir`, the pinned
  40-character Git `head`, `specHash` (SHA-256 of the project specification
  bytes) and optionally `fixtureHash` (SHA-256 of the manifest bytes).
- `configs/loops/projects/<name>.json` requires item review, one autostart
  code queue matching the derived scope, and `npm test` as its sole check.
  The active item must be local-only and forbid external actions. Backlog
  items may be listed under `items` or, as `project-plan` writes them, `tasks`.

Each registered project is validated when it is used. Drift in one project's
specification stops that project until its `specHash` is reviewed; ordinary
queues and other registered projects continue.

Use the project scheduler for registered work; the wrapper skips its ordinary
notification pass for those queues. Check source changes relative to the
assigned worktree, not the original repository. Keep task runtime evidence
under the control root. Preflight rechecks the binding, control files and
sibling worktrees. File hashes use fixed zh-CN collation across locales;
finish outstanding runs before upgrading. The existing Doctor shim ignores
hidden metadata but still validates explicit IDs.

## Optional offline inputs

`configs/fixtures/<name>.json` uses `version: 1`, top-level `roots`, relative
`files` and `trees` arrays and a `sha256` over sorted Python Path entries
(each UTF-8 path, NUL, then raw SHA-256 of file contents). See `offline-test.mjs`
for executable examples. Run the verification command printed in the plan
from the assigned worktree. The helper refuses existing destination roots,
checks pins, runs npm in offline mode with a 180-second timeout and cleans up
its temporary roots. Symbolic and hard links are refused, so a whole
`node_modules` tree fails on the links npm creates in `node_modules/.bin`.
List the package directories and files the test needs, and call tools by their
script path instead. Only use trusted tests: they inherit the environment;
npm offline mode does not block arbitrary network or file access.

## Ordinary task revisions

With revisionPolicy enabled, only newly observed conversational failures
with matching deterministic acceptance requests can be enrolled. The wrapper
uses its revision module modification time as the enrollment cutoff. Scheduled
ticks defer while paused, busy or waiting, apply exponential delay, and ask
the native planner before enqueueing a child. The limit is the lower of three
and maxRevisionRounds. Human gates, project items and runtime retries are
excluded. A task whose own records are damaged is reported and skipped. An
unreadable task file elsewhere in the queue stops revisions until it is
repaired, because it could be an existing revision. The wrapper does not sweep
historical failures or modify timers.

## Waiting for item reviews

A broad task of the shared queue can submit several project items and then wait
for their independent reviews without holding the writer or using up its
handoffs. It submits each item with `project-item-submit` and its own `--queue`
and `--task-id`, lists the item ids in `review_wait` of its in-progress
checkpoint, and hands off:

```json
{ "status": "in_progress", "review_wait": ["task-01", "OPS-2"] }
```

The task is skipped while one of these reviews is open, so the review tasks
run, and it goes on when they end, when one is rejected, replaced or amended, or
after six hours. A newly accepted item also resets the handoff count, at most
three times. Each review can be waited for once.

- Only for a task with a `projectId` and no `backlogItemId`, in a project whose
  relay does not run on this queue: there the runner stops broad tasks earlier.
- When `review_wait` does not apply, the normal handoff limits do, and the
  runner's log says `review_wait ignored:` with the reason.
- Keep the project's backlog and acceptance files under
  `runtime/loops/projects/`, where `project-plan` puts them. An accepted review
  updates them, and elsewhere the review task would have to declare that change.
