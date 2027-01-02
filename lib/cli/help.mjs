// The text of --help.


export const HELP = `loop-engineering - durable Goal loops

Usage:
  loop-engineering test-session plan|open|run|status|stop PLAN.json
  loop-engineering init --id goal-id --goal "Terminal goal" [--root <workspace>] [--json]
  loop-engineering run --id goal-id [--root <workspace>] [--json]
  loop-engineering status --id goal-id [--root <workspace>] [--json]
  loop-engineering review --id goal-id --decision accept|revise|wait [--reason text] [--revision N] [--root <workspace>] [--json]
  loop-engineering doctor [--id goal-id] [--root <workspace>] [--json]

Advanced compatibility commands:
  loop-engineering init [--root <workspace>] [--force]
  loop-engineering run --config configs/loops/name.json [--root <workspace>] [--json]
  loop-engineering verify [--config configs/loops/name.json] [--root <workspace>]
  loop-engineering status [--config configs/loops/name.json] [--root <workspace>]
  loop-engineering summarize [--id name | --queue name] [--limit 20] [--root <workspace>] [--json]
  loop-engineering doctor [--root <workspace>] [--json]
  loop-engineering dashboard-inspect [--id todo-id] [--state state] [--query text] [--root <workspace>] [--json]
  loop-engineering dashboard-health [--max-age-seconds 3600] [--root <workspace>] [--json]
  loop-engineering dashboard-export --output-dir directory [--root <workspace>] [--json]
  loop-engineering dashboard-serve [--host 127.0.0.1] [--port 0] [--allow-non-loopback] [--allowed-host name:port] [--root <workspace>]
  loop-engineering dashboard-operator-add --actor-id id [--root <workspace>]
  loop-engineering dashboard-operator-remove --actor-id id [--root <workspace>]
  loop-engineering repair-plan --id name [--output repair-plan.json] [--root <workspace>] [--json] [--force]
  loop-engineering project-intake --name project --brief "Project brief" [--type auto|web_app|code_project|research|content|ops|qa|knowledge_base|infra_audit|assistant_workflow] [--queue name] [--check "npm test"] [--no-relay] [--root <workspace>] [--json]
  loop-engineering project-plan --project project [--root <workspace>] [--json] [--force]
  loop-engineering project-status --project project [--root <workspace>] [--json]
  loop-engineering project-relay-setup --project project [--queue name] [--backlog file | --use-draft] [--apply] [--force] [--root <workspace>] [--json]   (switch a project to item-by-item relay; dry run without --apply)
  loop-engineering project-change --project project --request "<what the client asks for>" [--queue name] [--root <workspace>] [--json]   (a change request: drafted, then confirmed, then applied)
  loop-engineering project-change --project project [--id CR-001 [--show | --confirm | --revise "<what to change>" | --cancel]] [--root <workspace>] [--json]
  loop-engineering project-relay-setup --project project --draft-backlog [--queue name] [--source-channel c --source-target t --source-account a --source-message-id m] [--apply] [--root <workspace>] [--json]   (queue a task that drafts a relay backlog for review)
  loop-engineering project-reconcile --project project [--note text] [--no-change] [--root <workspace>] [--json]
  loop-engineering project-item-submit --project project --item id --evidence file[,file] [--summary text] [--execution-scope] [--replace] [--root <workspace>] [--json]
  loop-engineering project-item-review --request <review request file> --verdict accept|reject --reason text [--review-token <token>] [--root <workspace>] [--json]   (the review task's own run only)
  loop-engineering project-item-decide --project project --item id --decision accept|reject [--reason text] [--root <workspace>] [--json]   (the owner, at a terminal)
  loop-engineering enqueue --queue name --title "Title" (--task "Body" | --file task.md) [--backlog-item-id id] [--root <workspace>]
  loop-engineering route-message --message "User message" [--queue name] [--route --confirm-execute] [--supersede-active | --amend-active [--items ID,ID]] [--source-channel name --source-target id --source-account id --source-message-id id --source-reply-to id] [--root <workspace>] [--json]
  loop-engineering run-queue --config configs/loops/queues/name.json [--progress-notify-command "command"] [--root <workspace>]
  loop-engineering run-queue --queue name --dispatcher "command" [--preflight-config configs/loops/name.json] [--root <workspace>]
  loop-engineering run-queue-drain --config configs/loops/queues/name.json [--max-tasks 100] [--root <workspace>]
  loop-engineering queue-status --queue name [--root <workspace>] [--json]
  loop-engineering queue-park --queue name --task-id id --wait-kind human_input|external_condition --reason "..." [--wait-timeout-ms N --reminder-interval-ms N --escalation-interval-ms N --max-reminders N] [--root <workspace>] [--json]
  loop-engineering action-reserve --idempotency-key key --kind paid_api|notification|deployment|process_control|publication|external_message|gated_mutation --authorization-scope scope --request-json '{}' [--root <workspace>]
  loop-engineering action-claim --idempotency-key key --owner worker [--lease-ms N] [--root <workspace>]
  loop-engineering action-inspect --idempotency-key key [--root <workspace>]
  loop-engineering action-settle --idempotency-key key --fencing-token N [--evidence text] [--root <workspace>]
  loop-engineering action-release --idempotency-key key [--fencing-token N] --reason text [--evidence text] [--root <workspace>]
  loop-engineering action-reconcile --idempotency-key key --outcome accepted|not_accepted --evidence text [--root <workspace>]
  loop-engineering queue-wait-tick --queue name (--notify-command "command" | --dry-run) [--now ISO] [--root <workspace>] [--json]
  loop-engineering queue-wait-resume --queue name --task-id id --verified --recovery-signal "..." [--root <workspace>] [--json]
  loop-engineering queue-terminal-notify --queue name (--notify-command "command" | --dry-run) [--root <workspace>] [--json]
  loop-engineering queue-acceptance-refresh --queue name --task-id id [--root <workspace>] [--json]
  loop-engineering queue-scheduler-tick --queue name [--config configs/loops/queues/name.json] [--plan-only] [--force-due] [--initial-interval 10m] [--min-interval 1m] [--max-interval 4h] [--jitter 30s] [--no-progress-report] [--progress-report-interval 30m] [--progress-notify-command "command"] [--root <workspace>] [--json]
  loop-engineering queue-init --queue name [--root <workspace>] [--force]
  loop-engineering code-queue-init --queue name [--root <workspace>] [--force]
  loop-engineering queue-peek --queue name [--root <workspace>] [--json]
  loop-engineering queue-cancel --queue name --task-id id [--reason "..."] [--include-active] [--root <workspace>]  (queued, waiting or failed tasks; running ones with --include-active)
  loop-engineering queue-requeue --queue name --task-id id [--root <workspace>]
  loop-engineering queue-pause --queue name [--reason text] [--wait [--timeout-ms 3600000]] [--root <workspace>] [--json]
  loop-engineering queue-resume --queue name [--root <workspace>] [--json]
  loop-engineering queue-revision-plan --queue name --task-id id [--title "Title"] [--task "Body"] [--strategy "Changed strategy" | --strategy-file file.md] [--output plan.json|plan.md | --output-dir [dir]] [--force] [--root <workspace>] [--json]
  loop-engineering queue-revision-apply-plan --plan plan.json [--queue name] [--force] [--root <workspace>] [--json]
  loop-engineering queue-revision-apply-plan --from-review action-list.json [--action apply_ready,apply_or_refresh_stale] [--output apply-report.md|apply-report.json] [--queue name] [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-review --queue name [--plans-dir dir] [--needs-action] [--stale-after 24h] [--applied-report apply-report.json] [--output action-list.md|action-list.json] [--limit 20] [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-audit-chain --review action-list.json --apply-report apply-report.json [--verify-current] [--fail-on-drift] [--drift-severity error|warning] [--drift-allow type,type] [--drift-allow-file drift-allow.json] [--output audit-chain.md|audit-chain.json] [--drift-report drift-report.md|drift-report.json] [--drift-summary-format default|github] [--drift-summary-append-github-step] [--drift-github-annotations] [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-ci-check --review action-list.json --apply-report apply-report.json [--baseline previous-audit.json] [--drift-allow type,type] [--drift-allow-file drift-allow.json] [--output audit-chain.md|audit-chain.json] [--drift-report drift-report.md|drift-report.json] [--no-github-step-summary] [--no-github-annotations] [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-ci-bootstrap --queue name [--plans-dir dir] [--stale-after 24h] [--action apply_ready,apply_or_refresh_stale] [--output-dir dir] [--baseline-output previous-audit.json] [--drift-allow type,type] [--drift-allow-file drift-allow.json] [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-ci-workflow-template --queue name --output .github/workflows/loop-revision-ci.yml [--output-dir artifact-dir] [--baseline-output previous-audit.json] [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-ci-status-badge --output loop-revision-ci-badge.md [--repo owner/name] [--workflow loop-revision-ci.yml] [--branch main] [--label "Loop Revision CI"] [--queue name] [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-ci-readme-update [--readme README.md] [--repo owner/name] [--workflow loop-revision-ci.yml] [--branch main] [--label "Loop Revision CI"] [--queue name] [--section-title "Loop Revision CI"] [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-ci-install-guide --queue name --output install-guide.md|install-guide.json [--repo owner/name] [--workflow loop-revision-ci.yml] [--branch main] [--label "Loop Revision CI"] [--readme README.md] [--baseline-output previous-audit.json] [--output-dir artifact-dir] [--drift-allow-file drift-allow.json] [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-ci-self-test --queue name [--output self-test.md|self-test.json] [--repo owner/name] [--workflow loop-revision-ci.yml] [--branch main] [--label "Loop Revision CI"] [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-ci-doctor --queue name [--workflow loop-revision-ci.yml|.github/workflows/file.yml] [--readme README.md] [--baseline previous-audit.json] [--output-dir artifact-dir] [--drift-allow-file drift-allow.json] [--output report.md|report.json] [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-ci-repair-plan --queue name [--from doctor.json] [--repo owner/name] [--workflow loop-revision-ci.yml|.github/workflows/file.yml] [--readme README.md] [--baseline previous-audit.json] [--output-dir artifact-dir] [--drift-allow-file drift-allow.json] --output repair-plan.md|repair-plan.json [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-ci-apply-repair-plan --from repair-plan.json --confirm-apply [--action action_id[,action_id]] [--repo owner/name] [--branch main] [--label "Loop Revision CI"] [--output apply-report.md|apply-report.json] [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-ci-health-summary --queue name [--workflow loop-revision-ci.yml|.github/workflows/file.yml] [--readme README.md] [--baseline previous-audit.json] [--drift-allow-file drift-allow.json] [--bootstrap-dir dir] [--repair-plan repair-plan.json] [--apply-report apply-report.json] [--output summary.md|summary.json] [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-ci-dashboard [--queue name] [--workflow loop-revision-ci.yml|.github/workflows/file.yml] [--readme README.md] [--baseline previous-audit.json] [--drift-allow-file drift-allow.json] [--bootstrap-dir dir] [--output dashboard.md|dashboard.json] [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-ci-release-checklist [--queue name] [--workflow loop-revision-ci.yml|.github/workflows/file.yml] [--readme README.md] [--baseline previous-audit.json] [--drift-allow-file drift-allow.json] [--bootstrap-dir dir] [--output release-checklist.md|release-checklist.json] [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-ci-baseline-update --from current-audit.json --output previous-audit.json [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-drift-allow-template --type finding_type[,finding_type] --output drift-allow.json [--owner name] [--reason "..."] [--expires-at iso | --ttl 24h] [--root <workspace>] [--json] [--force]
  loop-engineering queue-revision-next --queue name --task-id id [--title "Title"] [--task "Body"] [--strategy "Changed strategy" | --strategy-file file.md] [--force] [--root <workspace>] [--json]
  loop-engineering queue-lineage --queue name --task-id id [--root <workspace>] [--json]
  loop-engineering queue-human-input-notify --queue name (--notify-command "command" | --dry-run) [--root <workspace>] [--json]
  loop-engineering queue-human-input-resolve --queue name --gate-id task:checkpoint (--input "response" | --input-file file | --input-stdin) [--secret-input | --non-secret-input] [--source-message-id id] [--root <workspace>] [--json]
    (for secrets prefer --input-stdin or --input-file with mode 600: --input is visible in ps and shell history;
    a relative --input-file is resolved against --root, an absolute path is used as is)
  loop-engineering queue-lineage-bundle --queue name --task-id id [--output review.md] [--force] [--root <workspace>] [--json]
  loop-engineering queue-human-decision --queue name --task-id id --decision approve|request_changes|reject [--comment "..."] [--enqueue-revision] [--strategy "Changed strategy" | --strategy-file file.md] [--force] [--root <workspace>] [--json]
  loop-engineering workflow-metrics --queue name [--limit 100] [--root <workspace>] [--json]
  loop-engineering diagnostic-snapshot [--queue name] [--runs 300] [--no-text] [--output file.json] [--root <workspace>] [--json]
  loop-engineering workflow-tune-plan --queue name [--limit 100] [--root <workspace>] [--json]
  loop-engineering code-worktree-list --queue name [--limit 20] [--root <workspace>] [--json]
  loop-engineering code-worktree-inspect --queue name [--task-id id | --run-id id] [--root <workspace>] [--json]
  loop-engineering code-worktree-diff --queue name [--task-id id | --run-id id] [--root <workspace>] [--json]
  loop-engineering code-worktree-export --queue name [--task-id id | --run-id id] [--output file.patch] [--force] [--root <workspace>] [--json]
  loop-engineering code-patch-verify --patch runtime/loops/code-tasks/patches/task.patch [--root <workspace>] [--json]
  loop-engineering code-patch-apply-plan --patch runtime/loops/code-tasks/patches/task.patch [--root <workspace>] [--allow-dirty] [--json]
  loop-engineering code-patch-apply --patch runtime/loops/code-tasks/patches/task.patch --confirm-apply [--root <workspace>] [--allow-dirty] [--json]
  loop-engineering code-review-bundle --queue name [--task-id id | --run-id id] [--output review.md] [--force] [--root <workspace>] [--json]
  loop-engineering code-task-closeout --queue name [--task-id id | --run-id id] [--output closeout.md] [--force] [--root <workspace>] [--json]
  loop-engineering code-task-autoflow --queue name [--task-id id | --run-id id | --all-actionable] [--until review|closeout] [--force] [--root <workspace>] [--json]
  loop-engineering code-task-finish --queue name [--task-id id | --run-id id] --confirm-apply --confirm-cleanup [--allow-unaccepted] [--force] [--root <workspace>] [--json]
  loop-engineering code-task-run --queue name --title "Title" (--task "Body" | --file task.md) --confirm-apply --confirm-cleanup [--force] [--root <workspace>] [--json]
  loop-engineering code-task-dashboard --queue name [--limit 20] [--root <workspace>] [--json]
  loop-engineering code-task-status --queue name [--task-id id | --run-id id] [--limit 20] [--root <workspace>] [--json]
  loop-engineering code-worktree-cleanup-plan --queue name [--limit 50] [--root <workspace>] [--json]
  loop-engineering code-worktree-cleanup --queue name --confirm-cleanup [--limit 50] [--include-orphans] [--root <workspace>] [--json]

Exit codes:
  0 success/report-only (run --config: a failed check below the breaker threshold is recorded in the run artifact and exits 0)
  2 breaker escalation or paused loop; todo-*/action-* operation refused (claimed/settled/released false, expired handoff)
  1 invalid spec, unknown flag, command error outside a check, or runtime failure

--now accepts an ISO timestamp or epoch milliseconds.`;
