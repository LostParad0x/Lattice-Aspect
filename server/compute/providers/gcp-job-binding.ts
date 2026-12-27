import { createHash } from 'node:crypto';

// Authenticated transport proves who may connect. Bind each job request and reply to the
// exact receiver observed at admission, even when a tunnel is retargeted after health.
export interface GcpJobRecipient {
  readonly receiverId: string;
  readonly allocationId: string;
  readonly bindingId: string;
  readonly instanceId: string;
}

export const GCP_RECEIVER_PROTOCOL = '1.1.0';
export const GCP_JOB_HEADER = 'x-lattice-job-binding';

export function gcpJobBinding(recipient: GcpJobRecipient | undefined, ref: string, operation: string, action: string): string {
  if (!recipient?.receiverId || !recipient.allocationId || !recipient.bindingId || !recipient.instanceId || !operation) {
    throw new Error('Missing GCP job recipient or operation identity');
  }
  return createHash('sha256').update(JSON.stringify([GCP_RECEIVER_PROTOCOL, ref, recipient.receiverId,
    recipient.allocationId, recipient.bindingId, recipient.instanceId, operation, action])).digest('hex');
}
