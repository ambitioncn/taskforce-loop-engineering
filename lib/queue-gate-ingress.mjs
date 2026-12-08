import { createQueueGateChannelAdapter } from './queue-gate-channel-adapter.mjs';
export { assertQueueGateIssuance } from './core.mjs';
// In-process composition only. No stdin/env/JSON can select privileged code.
// Authentication and identity policy remain owned by the actual transport.
export function createQueueGateIngress({ root, verifyAndResolve } = {}) {
  if (typeof root !== 'string' || !root.startsWith('/')) throw new Error('absolute_workspace_root_required');
  const handle = createQueueGateChannelAdapter({ verifyAndResolve });
  return rawRequest => handle(root, rawRequest);
}
