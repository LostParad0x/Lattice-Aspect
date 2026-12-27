import { describe, expect, it } from 'vitest';
import { eventFilters, matchesMessage, messageCreatedDefinition, messageEvent, type MessageObservation } from '../mcp-gateway/event-definition.js';

const team = 'a'.repeat(32), room = 'b'.repeat(32);
const message: MessageObservation = { teamId: team, conversationId: room, messageSeq: 5, sourceSeq: 14, at: '2026-10-28T00:00:00Z', mentionedAura: true, origin: 'other' };

describe('message.created definition', () => {
  it('requires an explicit team or conversation and rejects unknown arguments', () => {
    expect(eventFilters.safeParse({}).success).toBe(false);
    expect(eventFilters.safeParse({ team_id: team, extra: true }).success).toBe(false);
    expect(eventFilters.parse({ team_id: team })).toEqual({ team_id: team, aura_mentions_only: false });
    expect(messageCreatedDefinition.delivery).toEqual(['webhook']);
    expect(eventFilters.safeParse({ all_conversations: true }).success).toBe(true);
    expect(eventFilters.safeParse({ all_conversations: false }).success).toBe(false);
    expect(eventFilters.safeParse({ all_conversations: true, team_id: team }).success).toBe(false);
  });
  it('advertises flat event settings while preserving the server-side selector rules', () => {
    const schema = messageCreatedDefinition.inputSchema;
    expect(Object.keys(schema).sort()).toEqual(['additionalProperties', 'properties', 'required', 'type']);
    expect(schema).toMatchObject({ type: 'object', required: [], additionalProperties: false });
    expect(Object.keys(schema.properties).sort()).toEqual(['all_conversations', 'aura_mentions_only', 'conversation_id', 'team_id']);
    for (const field of [schema.properties.team_id, schema.properties.conversation_id]) expect(field).toMatchObject({ type: 'string', description: expect.any(String) });
    for (const field of [schema.properties.all_conversations, schema.properties.aura_mentions_only]) expect(field).toMatchObject({ type: 'boolean', description: expect.any(String) });
    for (const field of Object.values(schema.properties)) expect(Object.keys(field).sort()).toEqual(['description', 'type']);
    expect(eventFilters.safeParse({}).success).toBe(false);
    expect(eventFilters.safeParse({ all_conversations: true }).success).toBe(true);
    expect(eventFilters.safeParse({ team_id: team, conversation_id: room }).success).toBe(true);
  });
  it('matches all authorized rooms and managed conversations without mentions, but never Aura or uncertain origins', () => {
    const filters = eventFilters.parse({ all_conversations: true });
    expect(matchesMessage(filters, { ...message, teamId: null, mentionedAura: false })).toBe(true);
    expect(matchesMessage(filters, { ...message, teamId: null, conversationKind: 'managed', mentionedAura: false })).toBe(true);
    expect(matchesMessage(filters, { ...message, origin: 'aura' })).toBe(false);
    expect(matchesMessage(filters, { ...message, origin: 'unknown' })).toBe(false);
    expect(matchesMessage(eventFilters.parse({ conversation_id: room }), { ...message, conversationKind: 'managed' })).toBe(false);
    expect(messageEvent({ ...message, teamId: null, conversationKind: 'managed' }).data).toMatchObject({ conversation_kind: 'managed' });
  });
  it('matches the requested team, conversation, and optional mention filter', () => {
    expect(matchesMessage(eventFilters.parse({ team_id: team, conversation_id: room, aura_mentions_only: true }), message)).toBe(true);
    expect(matchesMessage(eventFilters.parse({ team_id: 'c'.repeat(32) }), message)).toBe(false);
    expect(matchesMessage(eventFilters.parse({ conversation_id: 'c'.repeat(32) }), message)).toBe(false);
    expect(matchesMessage(eventFilters.parse({ conversation_id: room, aura_mentions_only: true }), { ...message, mentionedAura: false })).toBe(false);
    expect(matchesMessage(eventFilters.parse({ conversation_id: room }), { ...message, mentionedAura: false })).toBe(true);
  });
  it('excludes Aura and unknown origins to prevent self-triggered loops', () => {
    const filters = eventFilters.parse({ team_id: team });
    expect(matchesMessage(filters, { ...message, origin: 'aura' })).toBe(false);
    expect(matchesMessage(filters, { ...message, origin: 'unknown' })).toBe(false);
    expect(() => messageEvent({ ...message, origin: 'aura' })).toThrow();
    expect(() => messageEvent({ ...message, origin: 'unknown' })).toThrow();
  });
  it('contains identifiers and sequence metadata only and has a stable event ID', () => {
    const first = messageEvent(message), replay = messageEvent({ ...message, sourceSeq: 15 });
    expect(first.eventId).toBe(replay.eventId);
    expect(first.data).toEqual({ team_id: team, conversation_id: room, message_seq: 5 });
    expect(Object.keys(first)).toEqual(['eventId', 'name', 'timestamp', 'data', 'cursor']);
    expect(Object.keys(first.data)).toEqual(['conversation_id', 'team_id', 'message_seq']);
  });
});
