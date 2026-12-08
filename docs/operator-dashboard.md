# Operator Dashboard and projection API

P3 provides a local-first view over durable Loop Engineering artifacts. The projection itself is read-only; the only mutation is the authenticated Human Gate command endpoint described below. It does not maintain a database, lock queue state, or write beneath `runtime/loops`. Every live request rebuilds a normalized projection; static export writes only to the explicitly selected output directory.

## Commands

```sh
loop-engineering dashboard-inspect --root /path/to/workspace --json
loop-engineering dashboard-inspect --state waiting_for_human --query approval --root /path/to/workspace --json
loop-engineering dashboard-health --max-age-seconds 3600 --root /path/to/workspace --json
loop-engineering dashboard-export --output-dir /tmp/loop-dashboard --root /path/to/workspace --json
loop-engineering dashboard-serve --root /path/to/workspace
```

`dashboard-serve` binds to `127.0.0.1` and an ephemeral port by default. A wider bind is rejected unless `--allow-non-loopback` is explicit. Read endpoints have no login and are intended for trusted local or Tailnet use. On a loopback bind the server answers only requests whose `Host` is `127.0.0.1`, `localhost` or `[::1]` with its port, and on any other bind only requests whose `Host` is the bound address with its port, so a DNS-rebinding web page cannot read or drive it; add other names with `--allowed-host name:port` (a wildcard bind such as `0.0.0.0` needs them).

### Human Gate commands

`POST /api/v1/gate-commands` approves, rejects or requests revision of a Human Gate through `executeGateCommand`. These are the P0 gates under `runtime/loops/human-gates`, which an integration creates with `createHumanGate`; queue tasks that wait for an answer or a review are not among them and are decided with `queue-human-input-resolve` and `queue-human-decision`. Refused commands return 400 (malformed), 403 (actor not allowed), 404 (no such gate), 409 (stale generation, already decided, reused idempotency key) or 410 (expired). It is disabled until an operator is registered:

```sh
loop-engineering dashboard-operator-add --actor-id alice --root /path/to/workspace
loop-engineering dashboard-operator-remove --actor-id alice --root /path/to/workspace
```

`dashboard-operator-add` prints a random token once and stores only its SHA-256 digest in `configs/loops/dashboard-operators.json`; running it again rotates the token. Requests must send `Content-Type: application/json` and `Authorization: Bearer <token>`. The acting identity is the operator bound to the token; any `actor_id` in the request body is ignored, so the gate's `allowed_actors` check applies to the authenticated operator. Gate evidence returned by `/api/v1/gates` is redacted like the rest of the projection.

The OpenClaw and Hermes integration installers also install a Dashboard service on port `4174` and systemd gateway drop-ins. Starting `openclaw-gateway.service` or `hermes-gateway.service` therefore starts the Dashboard. The default `localhost` mode binds only `127.0.0.1`. Optional `tailscale` mode resolves `tailscale ip -4` at install time and binds only that Tailnet address; it never binds `0.0.0.0`. Tailnet access to the read endpoints is governed by Tailscale ACLs/Grants; Human Gate commands additionally require an operator token.

```bash
loop-engineering-dashboard-autostart-install --root /path/to/workspace
loop-engineering-dashboard-autostart-install --root /path/to/workspace --confirm-install
loop-engineering-dashboard-autostart-install --root /path/to/workspace --listen tailscale --confirm-install
```

To make the workspace follow either the OpenClaw or Hermes user gateway lifecycle, install the loopback-only systemd integration:

```sh
loop-engineering-dashboard-autostart-install --root /path/to/workspace
loop-engineering-dashboard-autostart-install --root /path/to/workspace --confirm-install
```

This creates `loop-engineering-dashboard.service` on fixed port `4174` and systemd drop-ins for `openclaw-gateway.service` and `hermes-gateway.service`. Starting either gateway pulls in the same idempotent dashboard service. Use `--listen localhost` (the default) for local-only access or `--listen tailscale` for Tailnet access. The Tailscale mode fails closed if it cannot resolve exactly one `100.x` IPv4 address. Restrict port `4174` with Tailnet ACLs/Grants when the Tailnet contains users or devices that should not see project metadata.

A dashboard on a non-loopback address answers only the Host names it is told about. In Tailscale mode these are its `100.x` address and, when `tailscale status --json` reports them, the machine's MagicDNS names (`myhost.tailnet.ts.net:4174`, `myhost:4174`); if discovery fails the installer prints a hint and continues with the address only. Add further names with `--allowed-host name[:port]` (repeatable; the port defaults to the dashboard port). Without `--listen` or `--allowed-host`, a rerun keeps the listen mode and the added host names of the existing unit for the same workspace. Every confirmed install runs `systemctl --user try-restart loop-engineering-dashboard.service`, so a running dashboard picks up the new unit and package code; a stopped one stays stopped.

The platform installers expose the same choice as `--dashboard-listen localhost|tailscale` and `--allowed-host`, record both in their install manifest, and accept `--tailscale-bin` when the CLI is outside `PATH`.

Endpoints are `GET /api/v1/overview`, `/api/v1/health`, `/api/v1/projects`, `/api/v1/projects/:id`, `/api/v1/todos`, `/api/v1/todos/:id`, `/api/v1/actions`, `/api/v1/gates`, and the authenticated `POST /api/v1/gate-commands`. Overview and todo lists support `q` and `state` filters. `/api/v1/todos/:id` and `/api/v1/projects/:id` match the id as stored on disk, so an entity is found even when its id happens to look like a credential and is shown as `[REDACTED]`. Private raw files are not served.

The browser workspace leads with projects rather than queue rows. A project card keeps milestone progress separate from terminal acceptance; project detail exposes the terminal outcome/rules, milestone acceptance, checkpoint revision lineage, human gates, reservations, acceptance reviews, and the independent final-judge event. Task workspaces are linked to a project only by explicit `checkpoint.project_id`, so the projection does not guess ownership from names. Unlinked tasks remain available in `task_workspaces` and the operational queue.

The interface is responsive down to a narrow phone viewport, keyboard-operable for project selection, dependency-free, and safe for static export. Apart from operator-token Human Gate decisions, it has no retry, settle, resume, or other mutation controls.

## Projection and security rules

The schema is versioned as `1.0.0` in `templates/operator-projection.schema.json`. P0 parked human/external gates, reminders/escalations and next wake metadata are normalized alongside P1 reservations/reconciliation and P2 typed todos, owners, fencing leases and handoffs. Existing queue/project artifacts are projected as version 1 inputs when no source version exists.

Operator states remain distinct: `runnable`, `active`, `parked`, `waiting_for_human`, `waiting_for_external_condition`, `timed_out_or_escalated`, `reconciliation_required`, `blocked`, `completed`, and `failed`. Unknown action outcomes and expired active leases become `reconciliation_required`; the dashboard never repairs them.

Malformed artifacts produce degraded health instead of crashing the overview. `freshness_seconds` derives from the newest projected timestamp. Reads retry once to tolerate atomic replacement and warn when the runtime directory changes during a projection.

Secret/token/password/credential/API/private-key/provider fields are recursively replaced with `[REDACTED]`, and every projected string (task titles, checkpoint summaries, verification commands, including `export` output) is scanned for secret shapes such as URL passwords, Authorization/Cookie/`X-Api-Key` headers, `password: ...` lines, JWTs, bare `Basic` credentials, client password flags (`docker login -p`, `mysql -pX`, `sshpass -p`) and well-known token formats, which are masked in place. Token counters and cost metrics (`max_tokens`, `token_cost_usd`, `token_budget_remaining`, `cost_per_token`) stay visible, and so do values that consist only of a reference to a secret held elsewhere (`${{ secrets.X }}`, `${NAME}`, `$NAME`, `process.env.NAME`, `os.environ["NAME"]`) and GitHub Actions permissions (`id-token: write`); a reference with anything else in it (a default such as `${NAME:-x}`, a fallback, a command substitution `$(...)` or a function call) is masked; a number under a credential key in embedded JSON becomes the string `"[REDACTED]"`, so the JSON still parses. Scanning is linear in the length of the text, and scanned strings are remembered only for the length of one projection, so no raw value stays in memory between requests. Evidence links are safe workspace-relative paths; no arbitrary file reader exists. HTML uses DOM `textContent`, API responses are JSON, path traversal is rejected, and restrictive response headers are enabled.
