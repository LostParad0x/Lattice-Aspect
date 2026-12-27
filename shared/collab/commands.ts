import { z } from 'zod/v3';
import { capabilitySchema, policySchema, roleSchema } from './access.js';
import { COLLAB_LIMITS } from './limits.js';
import { PROJECT_SCOPE, detailSchema, hashSchema, labelSchema, localAgentIdSchema, msSchema, opaqueIdSchema, personIdSchema, secretSchema, tokenSchema } from './ids.js';
import { signedStatementSchema } from './protocol.js';
import { grantActionsSchema, grantAgentsSchema, grantDurationSchema, grantGranteeSchema, scopeOverrideSchema } from './records.js';

/**
 * Shared projects: the payload of each core command type (membership, roles, invitations, ownership, scopes, resources,
 * agent offers, execution grants, device revocation). The page builds commands from these; the host checks them again
 * (server/collab/core/commands.ts). Later packages add their own types to the registry without touching these.
 */

export const projectCreatePayload = z.object({ name: labelSchema, creatorLabel: labelSchema, policy: policySchema.partial().optional() }).strict();
export const projectPolicyPayload = policySchema.partial().strict();

export const memberRolePayload = z.object({ personId: personIdSchema, role: roleSchema }).strict();
export const memberRemovePayload = z.object({ personId: personIdSchema }).strict();
/** The last owner may leave only with an explicit outcome for the project. */
export const memberLeavePayload = z.object({ outcome: z.enum(['archive', 'delete']).optional() }).strict();
export const memberGrantPayload = z.object({ personId: personIdSchema, capability: capabilitySchema, granted: z.boolean() }).strict();

/** The secret never reaches the host in an invitation: only its hash, bound to the project and the invitation. */
export const inviteCreatePayload = z.object({
  invitationId: tokenSchema,
  role: roleSchema,
  secretHash: hashSchema,
  expiresAt: msSchema,
  invitee: personIdSchema.nullable().default(null),
  note: detailSchema.default(''),
}).strict();
export const inviteRedeemPayload = z.object({ invitationId: tokenSchema, secret: secretSchema, label: labelSchema }).strict();
export const inviteCancelPayload = z.object({ invitationId: tokenSchema }).strict();

export const ownershipOfferPayload = z.object({ to: personIdSchema }).strict();
export const emptyPayload = z.object({}).strict();

export const scopeSetPayload = z.object({
  /** An opaque id; the whole-project scope keeps its fixed name. */
  scopeId: z.union([z.literal(PROJECT_SCOPE), opaqueIdSchema]),
  label: labelSchema,
  restricted: z.boolean(),
  overrides: z.array(scopeOverrideSchema).max(COLLAB_LIMITS.overridesPerScope),
}).strict();

export const resourceDeclarePayload = z.object({ resourceId: opaqueIdSchema, kind: tokenSchema, name: z.string().min(1).max(COLLAB_LIMITS.name), scopeId: tokenSchema }).strict();
export const resourceUpdatePayload = z.object({ resourceId: tokenSchema, name: z.string().min(1).max(COLLAB_LIMITS.name).optional(), scopeId: tokenSchema.optional() }).strict();

export const agentOfferPayload = z.object({ localAgentId: localAgentIdSchema, label: labelSchema, runtime: tokenSchema }).strict();
export const agentWithdrawPayload = z.object({ localAgentId: localAgentIdSchema }).strict();

export const grantSetPayload = z.object({
  grantId: opaqueIdSchema,
  grantee: grantGranteeSchema,
  agents: grantAgentsSchema,
  actions: grantActionsSchema,
  scopes: z.array(tokenSchema).min(1).max(COLLAB_LIMITS.scopesPerGrant),
  duration: grantDurationSchema,
  expiresAt: msSchema.nullable().default(null),
}).strict();
export const grantRevokePayload = z.object({ grantId: tokenSchema }).strict();

/** A revocation statement the person signed; any of their devices may carry it to the host. */
export const deviceRevokePayload = z.object({ revocation: signedStatementSchema }).strict();

/**
 * Ends a session: every session grant the sender gave that names this session id is revoked. A session is identified by
 * the id its owner chose when giving the grants (`duration.sessionId`), and it ends only by this command (or by revoking
 * its grants one by one).
 */
export const sessionEndPayload = z.object({ sessionId: tokenSchema }).strict();

/** The core command types, in the order the registry takes them. */
export const CORE_COMMAND_TYPES = [
  'project.create', 'project.policy.set',
  'member.role.set', 'member.remove', 'member.leave', 'member.grant.set',
  'invite.create', 'invite.redeem', 'invite.cancel',
  'ownership.offer', 'ownership.accept', 'ownership.cancel',
  'scope.set', 'resource.declare', 'resource.update',
  'agent.offer', 'agent.withdraw', 'grant.set', 'grant.revoke', 'device.revoke', 'session.end',
] as const;
export type CoreCommandType = (typeof CORE_COMMAND_TYPES)[number];
