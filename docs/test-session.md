# Experimental bounded test sessions (Linux)

For trusted local projects only. Requires systemd, a private XDG runtime
directory at /run/user/UID, sudo with a controlling terminal and Python 3.10+.
Not for production, hostile code, credentials or external actions. This is
a CLI primitive, not approval of a queue task. Do not grant passwordless sudo.

In a private directory, create plan.json:

    {"project":"demo","entry":"test.py","files":["candidate.py"],"rounds":12,"seconds":300,"window":7200}

Review the fixed entry (a standalone Python test) and explicitly listed
mutable files. Only flat regular files are supported, no symlinks, up to
256 candidates, 8 MiB per input group. Python runs with -ISB; explicitly
read candidate files relative to cwd. Dependencies must already be available.
No browser provisioning or network access. Treat changes to
candidate code as delegated execution within the service, not data-only edits.

    loop-engineering test-session plan plan.json
    loop-engineering test-session open plan.json

Keep the operator terminal open. Confirm project and authenticate with sudo
for a single system transient unit. Wait for "open". From the same account:

    loop-engineering test-session run plan.json
    loop-engineering test-session stop plan.json

Any process with this local UID may request a round. One fixed plan per open
session. Keep plan path unchanged. Each run transfers a fresh snapshot through
stdin. No command from the requesting client is executed. Entry exit 0 ends
successfully, 1 permits another round within budget, other exits abort.
Stop during a round drains it and refuses further work. For emergency
interruption press Ctrl+C in the operator terminal or close it: the running
test is killed, the round is audited as interrupted and the session closes.
If the controller itself is killed with SIGKILL, the worker still ends the
round, and the same plan can be opened again, but its dependency snapshot
stays in /tmp/loop-assets-* until you remove it.
The overall systemd timer includes idle time. The foreground process reports
session cleanup, not a test verdict; use run results and audit. A private
.loop-audit-* records plan, digests and statuses; no test stdout is returned.
Its first line ends with the asset inventory digest and the SHA256 of the
entry, both as printed by plan. Each round then lists every file it ran as
`ROUND file SHA256 NAME`. Compare those with `sha256sum NAME`. The digest on
the status lines only tells rounds apart; it is not a file checksum.
No queue state, independent review or deployment gate is changed.

Rounds share a dynamic UID and unit. Use trusted tests that close descendants
and keep profiles in the per-round working directory. Not an adversarial
sandbox; no isolation guarantee between rounds. A new session requires a
new operator action. Validate platform behavior before use.

Optional plan key: `"assets":{"app":"vendor/app","chrome":"browser"}`.
These are dedicated, trusted, non-secret dependency directories relative to
the plan. Review their contents before opening. No absolute paths, symlinks,
hardlinked files, hidden entries or special files. Up to eight trees, 20,000
entries and 2 GiB combined. The unprivileged controller copies each tree
under a private temporary directory, normalizes modes to 0444/0555 for
files and 0755 for directories, and displays a combined inventory digest.
Only the snapshots bind read-only at /opt/loop-assets/ALIAS, with /opt
covered by a temporary filesystem. The dynamic user rehashes the files
before readiness. Changing dependencies requires opening a new session.
A successful plan validates staging only, not live mounts or sandbox support.

## Optional failure diagnostics

The test may overwrite .loop-stage in its working directory with two ASCII
words, for example "capture exception". Keep the file below 65 bytes.
Use only the STAGES and ERRORS enumerations in scripts/test-session.py.
No free-form exception or log text is accepted. The worker and controller
check the labels separately. Timeout and unsafe classifications abort the
session. All labels are self-reported hints, not trusted acceptance evidence.

Use `loop-engineering test-session status plan.json` to query the open
controller. JSON fields: project, state (idle/running/stopping), used, left,
seconds remaining and last completed result. Run requests received while
busy are rejected, never queued. A disconnected requester does not cancel
or refund the attempt. Stop drains the current round and prevents another.
Status is live only; consult the private audit after shutdown.

For a previously authenticated, trusted Chrome distribution only, set
`chromeSha256` to its independently verified executable digest and use
asset alias `chrome`. This selects the standard /opt/google/chrome mount
inside the private namespace. The executable must match and be executable.
This check does not establish publisher identity: the operator must trust
the entire tree and plan. Never use this option with arbitrary code or an
unreviewed project. No AppArmor configuration is edited.
