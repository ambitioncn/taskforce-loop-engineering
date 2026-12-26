# OpenClaw scoped Loop extension

Standalone Linux example for Node 24 and the published taskforce-loop-engineering
0.16.38, 0.16.39, 0.16.40 and 0.16.41 packages. It does not change the default runtime. Content
monitoring is not a sandbox.

Run all four CI checks from the repository root. The 0.16.41 check installs
the CLI and example scripts from a local npm tarball. The other checks use
the published CLI with the current example scripts. All checks use a temporary
prefix and mock OpenClaw, systemctl, dispatcher and notification commands.

```sh
node examples/openclaw-scope/ci.mjs 0.16.38
node examples/openclaw-scope/ci.mjs 0.16.39
node examples/openclaw-scope/ci.mjs 0.16.40
node examples/openclaw-scope/ci.mjs 0.16.41
```

For deployment, read the [extension notes](scripts/loop-scope/README.md) and
[observation guide](scripts/loops/OBSERVATION.md). Keep the generated queue
configuration and back up the original wrapper. Copy the `scripts/loop-scope`
directory and `scripts/loops/observe-scope.mjs` into the workspace. Run the
installer from the workspace root instead of copying the example route wrapper
over an existing installation.
