import { createHash } from 'node:crypto';
import { z } from 'zod/v4';
import { conversationId, iso, teamId } from './contracts.js';

export const MESSAGE_CREATED = 'message.created' as const;
export const eventFilters = z.object({
  team_id: teamId.optional(),
  conversation_id: conversationId.optional(),
  all_conversations: z.literal(true).optional(),
  aura_mentions_only: z.boolean().default(false),
}).strict().refine(value => value.all_conversations ? !value.team_id && !value.conversation_id : !!value.team_id || !!value.conversation_id, { message: 'Select a team, conversation, or all conversations.' });
export type EventFilters = z.infer<typeof eventFilters>;

/**
 * Herdr H3 (2026-11-07; pattern after herdr-core ad23942 (Apache-2.0), status.rs and notes.rs): what a worker cannot
 * report itself, once per transition. Only a gateway that asks the service (attention=1) receives this mark, on an
 * origin-unknown source record that never matches message.created. `state` keeps transitions apart and is never sent.
 */
export const CONVERSATION_ATTENTION = 'conversation.attention' as const;
export const attentionKind = z.enum(['failed', 'held', 'cancelled', 'unknown', 'awaiting_approval', 'awaiting_input']);
export const attentionMark = z.object({ kind: attentionKind, actionId: z.string().uuid(), state: z.string().regex(/^[A-Za-z0-9:_-]{1,80}$/) }).strict();

/** Internal source metadata only. Never put text or this origin classification in a callback payload. */
export const messageObservation = z.object({
  conversationId,
  teamId: teamId.nullable(),
  messageSeq: z.number().int().positive().safe(),
  sourceSeq: z.number().int().positive().safe(),
  at: iso,
  mentionedAura: z.boolean(),
  origin: z.enum(['aura', 'other', 'unknown']),
  conversationKind: z.literal('managed').optional(),
  attention: attentionMark.optional(),
}).strict();
export type MessageObservation = z.infer<typeof messageObservation>;

export const messagePayload = z.object({
  conversation_id: conversationId,
  team_id: teamId.nullable(),
  message_seq: z.number().int().positive().safe(),
  conversation_kind: z.literal('managed').optional(),
}).strict();

export const messageCreatedDefinition = {
  name: MESSAGE_CREATED,
  description: 'A new message in an authorized Lattice Aspect conversation. All conversations additionally require access to managed conversations. Use read_messages or read_managed_messages to retrieve it.',
  delivery: ['webhook'],
  // Advertise a flat settings schema for clients that render subscription filters.
  // eventFilters still enforces the exact selector combinations on every request.
  inputSchema: {
    type: 'object',
    properties: {
      team_id: { type: 'string', description: 'A 32-character team ID. Specify a team, a conversation, or all conversations.' },
      conversation_id: { type: 'string', description: 'A 32-character shared-conversation ID. May be combined with team_id.' },
      all_conversations: { type: 'boolean', description: 'Set to true to include every authorized conversation; omit team_id and conversation_id.' },
      aura_mentions_only: { type: 'boolean', description: 'When true, include only messages mentioning the assistant this field is named after. Omitted means false.' },
    },
    required: [],
    additionalProperties: false,
  },
  payloadSchema: z.toJSONSchema(messagePayload, { target: 'draft-7' }),
};

/** What leaves the PC for an attention event: the conversation, the kind and the action it concerns. No text, no state. */
export const attentionPayload = z.object({
  conversation_id: conversationId,
  team_id: teamId.nullable(),
  conversation_kind: z.literal('managed').optional(),
  kind: attentionKind,
  action_id: z.string().uuid(),
}).strict();

/** Opt-in: only a subscription to this event name receives it; message.created subscriptions receive nothing new. */
export const conversationAttentionDefinition = {
  name: CONVERSATION_ATTENTION,
  description: 'Something in an authorized Lattice Aspect conversation that its agent cannot report itself: a send that failed, was held or cancelled (also by a restart) or has an unknown outcome without a reply, or a turn now waiting on an approval or input from the owner. Sent once per change. Read the conversation with read_messages or read_managed_messages; nothing was sent to any agent.',
  delivery: ['webhook'],
  inputSchema: {
    type: 'object',
    properties: {
      team_id: { type: 'string', description: 'A 32-character team ID. Specify a team, a conversation, or all conversations.' },
      conversation_id: { type: 'string', description: 'A 32-character shared-conversation ID. May be combined with team_id.' },
      all_conversations: { type: 'boolean', description: 'Set to true to include every authorized conversation; omit team_id and conversation_id.' },
    },
    required: [],
    additionalProperties: false,
  },
  payloadSchema: z.toJSONSchema(attentionPayload, { target: 'draft-7' }),
};
export type EventName = typeof MESSAGE_CREATED | typeof CONVERSATION_ATTENTION;

/** Matching is separate from authorization. An unknown origin fails closed to avoid self-triggered loops. */
export function matchesMessage(filters: EventFilters, value: MessageObservation): boolean {
  const f = eventFilters.parse(filters), message = messageObservation.parse(value);
  return message.origin === 'other' && !message.attention && (f.all_conversations || !message.conversationKind) && (!f.team_id || f.team_id === message.teamId) && (!f.conversation_id || f.conversation_id === message.conversationId) && (!f.aura_mentions_only || message.mentionedAura);
}
export function matchesAttention(filters: EventFilters, value: MessageObservation): boolean {
  const f = eventFilters.parse(filters), record = messageObservation.parse(value);
  return !!record.attention && record.origin === 'unknown' && (f.all_conversations || !record.conversationKind) && (!f.team_id || f.team_id === record.teamId) && (!f.conversation_id || f.conversation_id === record.conversationId);
}
export function matchesEvent(name: EventName, filters: EventFilters, value: MessageObservation): boolean {
  return name === CONVERSATION_ATTENTION ? matchesAttention(filters, value) : matchesMessage(filters, value);
}
/** One event ID per transition: the same kind, action and state never wakes twice, after retry, replay or a repeat record. */
export function attentionEventId(kind: string, actionId: string, state: string): string {
  return `evt_${createHash('sha256').update(`${CONVERSATION_ATTENTION}:${kind}:${actionId}:${state}`).digest('hex')}`;
}
export function attentionEvent(value: MessageObservation, cursor: string | null = null) {
  const record = messageObservation.parse(value), mark = record.attention;
  if (!mark || record.origin !== 'unknown') throw new Error('Record is not an attention record.');
  return {
    eventId: attentionEventId(mark.kind, mark.actionId, mark.state),
    name: CONVERSATION_ATTENTION,
    timestamp: record.at,
    data: attentionPayload.parse({ conversation_id: record.conversationId, team_id: record.teamId, ...(record.conversationKind ? { conversation_kind: record.conversationKind } : {}), kind: mark.kind, action_id: mark.actionId }),
    cursor,
  };
}
export function subscriptionEvent(name: EventName, value: MessageObservation, cursor: string | null = null) {
  return name === CONVERSATION_ATTENTION ? attentionEvent(value, cursor) : messageEvent(value, cursor);
}

/** The same message has the same event ID after retry or source replay. */
export function messageEvent(value: MessageObservation, cursor: string | null = null) {
  const message = messageObservation.parse(value);
  if (message.origin !== 'other' || message.attention) throw new Error('Message origin is not eligible for an assistant event.');
  const eventId = `evt_${createHash('sha256').update(`${MESSAGE_CREATED}:${message.conversationKind ? `${message.conversationKind}:` : ''}${message.conversationId}:${message.messageSeq}`).digest('hex')}`;
  return {
    eventId,
    name: MESSAGE_CREATED,
    timestamp: message.at,
    data: messagePayload.parse({ conversation_id: message.conversationId, team_id: message.teamId, message_seq: message.messageSeq, ...(message.conversationKind ? { conversation_kind: message.conversationKind } : {}) }),
    cursor,
  };
}
