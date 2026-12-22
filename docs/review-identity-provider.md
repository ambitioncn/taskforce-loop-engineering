# Protected execution-scope reviewer

This is a daemon-side library, **not** a project-side plugin or a deployed
service. Install an immutable copy of it and its dependencies outside any
checkout. It uses executionScopeBroker and reapExecutionScopes from
review-session-broker.mjs. It cannot authorize item completion, release,
production, payment, external communication or human gates.

## Host integration

Run one long-lived, dedicated, non-project OS identity. No developer, runner
or model may run code as it, write its files, supply its environment, debug
it, or select its modules, home, model or socket. Protect parent directories,
ACLs, mount points, ledger against rollback, and system time. At startup call
`const host = await createReviewIdentityHost()` once. The optional absolute
home override is trusted boot/test code only. Default /var/lib/taskforce-review
and its ledger subdirectory must already exist, owned by the daemon, 0700.
Files are owner-only regular files. Do not expose the host object or raw
provider to project code.

Use a private Node TLS server with requestCert and rejectUnauthorized true,
a dedicated CA and separate non-exportable client keys. Restrict TLS session
resumption and enforce certificate revocation at the listener. Pass the
actual server-side TLSSocket for the *same* connection that supplied the
bounded parsed JSON request; never forward a claimed fingerprint, role,
session name, socket-like object or untrusted callback. Do not multiplex
identities through one service certificate. Bind any local adapter to the
real invoking OS principal; a shared CLI with both keys defeats this design.

1. `host.consume(socket,event)` returns the broker response for the exact
   review-host event. Developer certificate: prepare and submit only.
   Runner certificate: dispatch and review only. Preserve JSON key order
   and use the core proof projections, not raw broker responses.
2. After dispatch, the protected runner requests `host.infer(socket,key)`
   once; pass its returned verdict and reason unchanged through the ordinary
   token-bound projectItemReview path. The runner transports but cannot
   choose the decision: only the daemon holds the matching one-use event.
   A UUID alone grants nothing. No model output authorizes a direct write.
3. Run `await host.reap()` at startup and periodically. The durable broker
   prevents repeated phases; model capabilities are deliberately memory-only.
   A restart, lost response, model failure or failed commit may strand a
   sequence. Fail closed, reconcile the ledger and use a fresh authorized
   sequence; never recycle or delete the old key. Release aborts outstanding
   inference, clears the timer and drops references, not secure RAM erasure.

## Authority data

Use digest from review-host.mjs (SHA-256 of JSON.stringify, order matters).
Key = digest([binding.root,binding.project,binding.item,binding.sequence]).
An independent protected policy/verification writer must atomically provision
home/<key>.json (0600), not copy claims from the developer. See the self-test
for a complete synthetic record. Required fields:

- developer and runner: distinct lowercase SHA-256 of DER client certificates.
- prepare: exact core prepare binding, checked against trusted task, project,
  item and spec snapshots. For recovery only, include the final prepare field
  replacesScope: {sequence,receipt} from the expired submission. Verify the
  prior assignment and issue a new grant for the new sequence. Sequence numbers
  can have gaps after a failed prepare or submit. The broker returns
  replacedReceipt only after checking expiry and release in the private ledger.
  scope: {summary,localTechnical:true,external:false}
  plus any independently determined constraints. expires: epoch ms within
  five minutes. revoked: false. Never un-revoke or reuse a grant.
- evidence: ordered {sourcePath,sha256,text} without snapshot paths; text contains exact
  approved UTF-8 bytes. The host rehashes every text, never opens project
  paths. verification: {status:"PASS",inputs:digest({prepare,scope,evidence}),
  reportSha256} from a trusted verifier. This attestation is not produced by
  the model. The host checks input binding, not the verifier's calculations.
- Add bindingSha256 = digest(full submit binding), including newly generated snapshot paths, before submit, after
  independently checking generated task ID, request hash, queue and snapshot.
  Add runId before dispatch from the authenticated scheduler. Freeze all
  earlier fields. The writer must serialize revocation with authorizations;
  checks are snapshots, not a cross-process transaction with ledger writes.
  Revocation cannot unsend bytes already delivered to a backend.

## Model boundary and verification

home/model.json contains {"model":"fixed-local-alias"} loaded once.
home/model.sock must be an owner-only daemon-owned Unix socket (e.g. a
socket-activated listener passed to an isolated backend). Serve stateless
OpenAI-compatible POST /v1/chat/completions with JSON mode, exact model echo,
no persistence, tools, retrieval, filesystem access to projects or grants,
network egress, shared conversation state or prompt logging. Enforce this
with OS sandboxing and fixed model weights; no HTTP flag proves isolation.
Each call uses a new connection and only system instructions and approved
data. Limit backend runtime and cancel on disconnect. The host limits model
responses to 64 KiB, grant files to 1 MiB and inference to 60 seconds or
remaining reservation life. Untrusted evidence can still bias model judgment.

Run `node --test scripts/review-identity-provider-self-test.mjs` with Node 24
and OpenSSL. It uses ephemeral certificates, real mutual TLS over local Unix
sockets, a synthetic HTTP completion server and a disposable ledger. It does
not test model quality, OS sandbox enforcement, live authority issuance,
the installed adapter or an external service. The protected listener, grant
writer, isolated inference deployment and runner bridge must be provisioned
separately; do not enable automatic approval merely because this test passes.
