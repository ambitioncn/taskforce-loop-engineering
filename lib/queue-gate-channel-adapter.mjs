import { executeGateCommand } from './human-gate-command.mjs';

// LIBRARY TRUST BOUNDARY ONLY. The injected function is privileged application
// code, never a property from request JSON, an env flag, or a boolean assertion.
// It owns cryptographic verification, freshness, account selection and exact
// identity/card/source resolution. This module ships NO such implementation.
export function createQueueGateChannelAdapter({ verifyAndResolve } = {}) {
  if (typeof verifyAndResolve !== 'function') throw new Error('queue_transport_binding_unavailable');
  return async (root, rawRequest) => {
    const command = await verifyAndResolve(rawRequest);
    if (!command || typeof command !== 'object' || Array.isArray(command)) throw new Error('invalid_resolved_queue_command');
    const fields = ['queue','gate_id','decision','input','actor_id','account','event_id','event_type','source_channel','source_message_id','expected_generation','reply_to'];
    for (const key of Object.keys(command)) if (!fields.includes(key)) throw new Error('unknown_resolved_queue_field:' + key);
    for (const key of ['queue','gate_id','input','actor_id','account','event_id','source_channel','source_message_id']) {
      if (typeof command[key] !== 'string' || !command[key].trim()) throw new Error('missing_resolved_' + key);
    }
    if (!['submit_input', 'amend_waiting_input'].includes(command.decision) || !['card_button','bound_reply'].includes(command.event_type)) throw new Error('unsupported_resolved_queue_operation');
    if (!Number.isSafeInteger(command.expected_generation) || command.expected_generation < 0) throw new Error('invalid_resolved_generation');
    if (command.event_type === 'bound_reply' && (typeof command.reply_to !== 'string' || !command.reply_to)) throw new Error('missing_resolved_reply_binding');
    // Copy only resolved fields; no raw payload fallback or string coercion.
    // Canonical core rechecks exact actor/account/source/generation under mutex.
    return executeGateCommand(root, Object.fromEntries(fields.filter(k => Object.hasOwn(command,k)).map(k => [k,command[k]])));
  };
}

export function queueGateTransportReadiness() {
  return { ready: false, reason: 'no_shipped_verified_transport_and_identity_resolver' };
}
