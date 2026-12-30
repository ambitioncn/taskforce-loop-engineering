# Independent review host v1

Host review is optional. The npm package includes the client and this guide.
The operator supplies a trusted Linux service, its adapter and a durable
authorization ledger. Installing the CLI or the ClawHub skill alone leaves
host review disabled.

## Deploy and enable

1. Pause the scheduler, drain active work and back up the project configuration,
   authoritative backlog, acceptance records and runtime review directories
   together. Keep the project root stable.
2. Establish the writer isolation described below. Deploy an adapter exporting
   `async function consume(event)` at `/etc/taskforce-loop/review-host.mjs`.
   The file and each parent directory must be root-owned, free of symlinks and
   unwritable by group or others. Protect imports and ledger storage too.
   Test authentication, rejection of reused grants and recovery after a restart
   in an isolated staging project.
3. Ensure the project has a readable file specified by `backlogSource` or
   `authoritativeBacklog`. For an embedded project, preview the conversion
   with `project-relay-setup` and review its proposed changes before applying.
   Set both fields below in the protected project configuration
   (`configs/loops/projects/<project>.json`) and pin that policy in the host.

   ```json
   {
     "itemReview": "required",
     "reviewIdentity": "host-v1"
   }
   ```

4. Preview `loop-engineering project-relay-setup --root "$ROOT" --project "$PROJECT" --queue "$QUEUE"`
   without `--apply`. Confirm that old approvals are held for review. Verify
   the complete submission, dispatch, review and applicable owner decision
   flow through authenticated sessions before resuming scheduling.

Projects that omit `reviewIdentity` retain their legacy behavior. An explicit
null, an unsupported version or a missing required review setting stops relay.
Host mode disables automatic status reconciliation. No token fallback is
available when host authorization fails.

## Recover a missing or legacy approval

A completed row without a matching host PASS needs fresh evidence. Use the
protected host to submit from the authenticated developer session. Supply
the original developer task and its queue, even if the reviewer uses a
different queue. The host must verify those values independently.

```bash
loop-engineering project-item-submit --root "$ROOT" --project "$PROJECT" \
  --item "$ITEM" --queue "$DEVELOPER_QUEUE" --task-id "$DEVELOPER_TASK_ID" \
  --evidence "$EVIDENCE" --summary "$SUMMARY" --replace
```

Wait for independent review and any required owner decision. A pending
review remains pending. Changing a bound policy requires a fresh approval.
If dispatch fails or a write is interrupted, pause the queue and reconcile
the host ledger and project files together before issuing a new grant.
Preserve the policy and ledger during rollback. A legacy CLI cannot enforce
the host contract.

## Adapter and writer contract

Relay and chat require a committed host PASS for completed prerequisites. For owner-tier items, the owner must also accept the same verification digest. To replace a legacy acceptance, use `project-item-submit --replace` through the protected host with fresh evidence. A refused dispatch stops before the worker starts.

Trusted writer contract (Linux): only the protected host may run this package with write access to project policy, queues, snapshots, reviews and authority records. Isolate workers, runtime, code, module loader, imports and environment. Do NOT expose arbitrary JS execution or worker shell with writer privileges. A root-owned adapter alone cannot secure a same-uid workspace. Use authenticated host RPC for the existing CLI operations; do not trust CLI, environment, session labels, task files or tokens as identity. Pin the project policy outside worker control. No adapter shipped.

Fixed /etc/taskforce-loop/review-host.mjs exports async consume(event). Trusted deployment supplies it and its protected dependencies. See lib/review-host.mjs and boundReview in lib/core/project.mjs. eventSha256 = lowercase SHA256 of UTF8 JSON.stringify(event) in supplied key order. Each call must authenticate its actual originating session out of band, validate the entire event against independent immutable state, atomically consume a fresh, expiring, single-use authorization for that phase and return {consumed:true,receipt,eventSha256,developer,reviewer,actor}. receipt is a unique non-secret ID; developer and reviewer are canonical distinct session IDs, not aliases, not runner or owner. Enforce principal separation, no developer-controlled review sessions or delegated self-review. Errors throw. Never implement as a digest echo service.

- prepare (actor developer): authorize project, root, item, sequence, queues, task, spec/item hashes and reserve an independent reviewer before queuing.
- submit (actor developer): pin prepared receipt, full binding incl. generated review task, frozen evidence descriptors, request, owner source, tier and version. Supersede prior grants. Do not let runner start an uncommitted assignment.
- dispatch (actor runner): bind assignment and runId to that exact reviewer session, revoke previous runs. Only then issue token.
- review (actor reviewer): require live assignment, runId and dispatch receipt; authenticate exact verdict and reason. reject requires result REJECT. accept requires result PASS, verification PASS, verificationSha256 (64 lowercase hex, trusted receipt), and localTechnical true for auto. Independently verify current source, policy, full criteria, evidence digests and task against protected verification results and check gates, dependencies and scope. Never classify release/business actions as local. HOLD must not issue acceptance. Keep the verdict and verification link for owner checks.
- owner (actor owner): authenticate actual human and decision separately, validate prior PASS and same verification digest for acceptance. Owner cannot bypass review. Rejection can precede dispatch. No release or business authority is conferred.

Serialize external writers through completion; multi-file writes are not transactional. On failure after grant consumption or partially written state, stop for reconciliation, not token fallback. A protected durable host ledger is required even on restart. The test replaces transport only in a disposable library and is not an adapter.

## Pre-execution scope (opt-in, host-v1)

Use project-item-submit with --execution-scope, --summary, --queue and
--task-id for a bound active/waiting developer task. A ready or in-progress
local-only auto item and required host review are mandatory.
Include exact candidate, allowed actions and limits in the scope
and supply the frozen evidence as usual. The review request and binding carry
purpose=execution_scope. The verdict is scope_approved or scope_rejected.
It cannot apply acceptance, answer a gate, start a test or authorize external
work. Submit a separate final review with actual verification afterwards.
A pending scope never counts as a final submission. Scope attempts reserve
a sequence before contacting the host, so failed attempts can leave gaps.
After the host reaps an expired, undecided scope, the same developer task
can use --execution-scope --replace with a fresh grant. The host checks the
prior submission receipt and release before reserving a new session.
An executor must verify live host scope, evidence, expiry, current policy and
cancellation independently; never treat a workspace state string as a grant.

Host integrators: a protected adapter may export executionScopeVersion=1 and
route only events with purpose=execution_scope to executionScopeBroker from
lib/review-session-broker.mjs. Keep the existing final-review handler separate.
The ledger is a dedicated, private, service-owned directory outside the
workspace under protected parents. Only an authenticated host may call the
broker. The backend must implement:

* authorize(event, previous): authenticate the live caller out of band,
  validate all event bytes and immutable evidence, independently enforce scope,
  revocation and phase, then return principal, eventSha256, scopeSha256,
  expires (epoch ms, maximum five minutes), localTechnical=true and
  external=false. Dispatch additionally needs runner=true and targetSession.
  For review, verify the independent verdict and provide result, verification
  and verificationSha256 per host-v1, using the scope-specific precheck,
  not the not-yet-existing final execution result.
* reserve({key,developer,scopeSha256,expires}): atomically reserve a dedicated
  isolated, read-only, tool-free session independent of the developer.
  Return session, scopeSha256, isolated=true, independent=true, readOnly=true,
  tools=false. Enforce expiry and cleanup even after a client crash.
* release({key,session}): idempotently close the keyed session after a
  recorded verdict, reservation refusal or expiry. Reconciliation attempts
  all eligible sessions before reporting failures. Retry failed releases
  with the same key and session.

The broker serializes single-use transitions and binds the reserved reviewer,
task, run, phase receipts and scope. It does not supply an identity provider.
An unsupported adapter fails before enqueue. Infrastructure errors carry
code=review_infrastructure and needsHumanDecision=false. This is not authority
to dismiss existing checkpoints or owner decisions.
