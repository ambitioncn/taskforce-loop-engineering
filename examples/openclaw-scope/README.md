# OpenClaw scoped Loop extension

Standalone Linux example for Node 24 and the published taskforce-loop-engineering
0.16.38, 0.16.39, 0.16.40 and 0.16.41 packages. It does not change the default runtime. Content
monitoring is not a sandbox.

Run the five CI checks from the repository root. Each numbered check installs
the published CLI from npm and uses the current example with its fixed release
hashes. The candidate check installs the local npm tarball and runs its bundled
example. It pins the CLI, core and task risk module to the source checkout in a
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

Before tagging a new version, add its own entry to
`scripts/loop-scope/pins.json` using the SHA-256 values of `lib/core.mjs`
(`core`), `bin/loop-engineering.mjs` (`cli`) and `lib/task-risk.mjs` (`taskRisk`).
Keep the existing entries unchanged. The release workflow installs and checks
the exact archive it will publish, using the bundled pins without overrides.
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
