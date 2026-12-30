// Agents and their todos, action reservations and the dashboard.
import {
  claimAction, inspectAction, reconcileAction, releaseAction, reserveAction, settleAction
} from '../action-reservations.mjs';
import {
  addDashboardOperator, buildOperatorProjection, createDashboardServer, dashboardHealth, exportDashboard,
  filterProjection, removeDashboardOperator
} from '../operator-dashboard.mjs';
import {
  acknowledgeWake, claimTodo, createTodo, decideHandoff, handoffTodo, importLegacyTodos, inspectTodo,
  listTodos, matchTodo, recoverTodos, registerAgent, releaseTodo, renewTodo, resolveOwnershipConflict,
  sendPeerMessage, teamWorkbench, wakeAgent
} from '../todo-control-plane.mjs';
import { jsonInput } from './args.mjs';

export async function dashboardCommand(command, args) {
  if (command === 'dashboard-serve') {
    const server = await createDashboardServer(args.root, { host: args.host, port: args.port, allowNonLoopback: args.allowNonLoopback, allowedHosts: args.allowedHosts });
    const address = server.address();
    console.log(JSON.stringify({ status: 'serving', read_only: false, gate_commands: 'operator_token_required', address }, null, 2));
    return new Promise((resolve) => {
      const stop = () => server.close(() => resolve(0));
      process.once('SIGINT', stop); process.once('SIGTERM', stop);
    });
  }
  if (command === 'dashboard-operator-add') {
    if (!args.actorId) throw new Error('dashboard-operator-add requires --actor-id.');
    const result = await addDashboardOperator(args.root, { actorId: args.actorId });
    console.log(JSON.stringify({ ...result, note: 'Store this token now; only its SHA-256 digest is kept. Re-running rotates it.' }, null, 2));
    return 0;
  }
  if (command === 'dashboard-operator-remove') {
    if (!args.actorId) throw new Error('dashboard-operator-remove requires --actor-id.');
    console.log(JSON.stringify(await removeDashboardOperator(args.root, { actorId: args.actorId }), null, 2));
    return 0;
  }
  if (command === 'dashboard-export') {
    if (!args.outputDir || args.outputDir === true) throw new Error('dashboard-export requires --output-dir.');
    console.log(JSON.stringify(await exportDashboard(args.root, args.outputDir, { now: args.now }), null, 2));
    return 0;
  }
  const projection = await buildOperatorProjection(args.root, { now: args.now });
  if (command === 'dashboard-health') {
    const result = dashboardHealth(projection, { maxAgeSeconds: args.maxAgeSeconds });
    console.log(JSON.stringify(result, null, 2)); return result.status === 'ok' ? 0 : 2;
  }
  if (command === 'dashboard-inspect') {
    const filtered = filterProjection(projection, { query: args.query, state: args.todoState });
    const result = args.id ? filtered.todos.find((item) => item.id === args.id) ?? filtered.queues.flatMap((queue) => queue.tasks).find((item) => item.id === args.id) ?? null : filtered;
    console.log(JSON.stringify(result, null, 2)); return result === null ? 1 : 0;
  }
  throw new Error(`Unknown command: ${command}`);
}

export async function todoControlPlaneCommand(command, args) {
  let result;
  if (command === 'agent-register') result = await registerAgent(args.root, await jsonInput(args.agentJson, '--agent-json'));
  else if (command === 'todo-create') result = await createTodo(args.root, await jsonInput(args.todoJson, '--todo-json'));
  else if (command === 'todo-list') result = await listTodos(args.root, { state: args.todoState });
  else if (command === 'todo-inspect') result = await inspectTodo(args.root, args.todoId);
  else if (command === 'todo-claim') result = await claimTodo(args.root, args);
  else if (command === 'todo-renew') result = await renewTodo(args.root, args);
  else if (command === 'todo-release') result = await releaseTodo(args.root, args);
  else if (command === 'todo-handoff') result = await handoffTodo(args.root, args);
  else if (command === 'todo-accept') result = await decideHandoff(args.root, { ...args, accept: true });
  else if (command === 'todo-reject') result = await decideHandoff(args.root, { ...args, accept: false });
  else if (command === 'todo-recover') result = await recoverTodos(args.root, args);
  else if (command === 'todo-import-legacy') result = await importLegacyTodos(args.root, args);
  else if (command === 'todo-match') result = await matchTodo(args.root, args);
  else if (command === 'agent-wake') result = await wakeAgent(args.root, await jsonInput(args.payloadJson, '--payload-json'));
  else if (command === 'agent-wake-ack') result = await acknowledgeWake(args.root, await jsonInput(args.payloadJson, '--payload-json'));
  else if (command === 'peer-message') result = await sendPeerMessage(args.root, await jsonInput(args.payloadJson, '--payload-json'));
  else if (command === 'todo-conflict-resolve') result = await resolveOwnershipConflict(args.root, await jsonInput(args.payloadJson, '--payload-json'));
  else if (command === 'team-workbench') result = await teamWorkbench(args.root, args);
  else throw new Error(`Unknown command: ${command}`);
  console.log(JSON.stringify(result, null, 2));
  return controlPlaneExitCode(result);
}

// null: nothing found (1). A refused mutation (claim not granted, settle or
// release not applied, handoff decision on an expired packet) exits 2 so
// scripts do not mistake it for success; idempotent duplicates stay 0.
function controlPlaneExitCode(result) {
  if (result === null) return 1;
  if (!result || typeof result !== 'object') return 0;
  if (result.claimed === false) return 2;
  if ((result.settled === false || result.released === false) && result.duplicate !== true) return 2;
  if (result.outcome === 'expired' && result.handoff) return 2;
  return 0;
}

export async function actionReservationCommand(command, args) {
  if (!args.idempotencyKey) throw new Error(`${command} requires --idempotency-key.`);
  let result;
  if (command === 'action-reserve') {
    result = await reserveAction(args.root, {
      idempotencyKey: args.idempotencyKey,
      kind: args.kind,
      authorizationScope: args.authorizationScope,
      request: JSON.parse(args.requestJson ?? '{}')
    });
  } else if (command === 'action-inspect') result = await inspectAction(args.root, args.idempotencyKey);
  else if (command === 'action-claim') result = await claimAction(args.root, { idempotencyKey: args.idempotencyKey, owner: args.owner, leaseMs: args.leaseMs });
  else if (command === 'action-settle') result = await settleAction(args.root, { idempotencyKey: args.idempotencyKey, fencingToken: args.fencingToken, evidence: args.evidence });
  else if (command === 'action-release') result = await releaseAction(args.root, { idempotencyKey: args.idempotencyKey, fencingToken: args.fencingToken, reason: args.reason, evidence: args.evidence });
  else if (command === 'action-reconcile') result = await reconcileAction(args.root, { idempotencyKey: args.idempotencyKey, outcome: args.outcome, evidence: args.evidence });
  else throw new Error(`Unknown command: ${command}`);
  console.log(JSON.stringify(result, null, 2));
  return controlPlaneExitCode(result);
}
