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
No browser provisioning, runtime mounts or network access. Treat changes to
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
Stop works between rounds; for emergency interruption use the operator terminal.
The overall systemd timer includes idle time. The foreground process reports
session cleanup, not a test verdict; use run results and audit. A private
.loop-audit-* records plan, digests and statuses; no test stdout is returned.
No queue state, independent review or deployment gate is changed.

Rounds share a dynamic UID and unit. Use trusted tests that close descendants
and keep profiles in the per-round working directory. Not an adversarial
sandbox; no isolation guarantee between rounds. A new session requires a
new operator action. Validate platform behavior before use.
