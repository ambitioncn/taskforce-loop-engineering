export type QueueGateIssuanceIntent = {
 queue: string; taskId: string; gateId: string; generation: number;
 actorId: string; actorOpenId: string; accountId: string;
 originalSourceMessageId: string; decision: "amend_waiting_input" | "submit_input"; input: string;
};
export function assertQueueGateIssuance(root: string, intent: QueueGateIssuanceIntent): Promise<{queue:string;taskId:string;gateId:string;generation:number}>;
export function createQueueGateIngress(options: {root:string; verifyAndResolve:(raw:unknown)=>unknown|Promise<unknown>}): (raw:unknown)=>Promise<unknown>;
