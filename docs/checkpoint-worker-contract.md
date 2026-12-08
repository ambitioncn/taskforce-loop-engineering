# Worker checkpoint publication

The controller admits one checkpoint per dispatch attempt. Never write directly to
checkpoints/*.json. Stage JSON elsewhere, including checkpoint_id, generation and
attempt exactly matching LOOP_CHECKPOINT_ID, LOOP_CHECKPOINT_GENERATION and
LOOP_CHECKPOINT_ATTEMPT. Publish with explicit fences:

```sh
node "$LOOP_CHECKPOINT_PUBLISH_CLI" "$LOOP_CHECKPOINTS_DIR/$LOOP_CHECKPOINT_ID.json" "$LOOP_CHECKPOINT_REVISION" "$LOOP_CHECKPOINT_GENERATION" "$LOOP_CHECKPOINT_ATTEMPT" "$LOOP_CHECKPOINT_ID" "$INPUT_JSON"
```

A revision is single-use. Do not retry stale publication or discover/adopt a newer
revision. Dispatch exit revokes authority, including successful worker exits.

## Deployment and interrupted-lock recovery

All checkpoint publishers and task-transition writers must use the same reviewed
controller/publisher version and shared filesystem mutex. Direct JSON writers,
older controllers and independently mutating external processes are not supported;
keep the queue stopped until all such writers are removed or upgraded. Snapshot
rereads alone do not fence ABA or provide protection from uncontrolled writers.

The generic directory mutex deliberately does not automatically reclaim an orphan,
even when its recorded process is dead. Check-then-delete reclamation can delete a
successor lock after a paused reclaimer resumes. A timeout must remain an error;
do not continue the transition or publish around it. Recovery requires an operator
to quiesce **all** writers, inspect the owner and interrupted transaction/artifacts,
and repair under that offline boundary before restarting. Never delete a lock on a
running queue merely because its timestamp is old or its PID appears absent.
