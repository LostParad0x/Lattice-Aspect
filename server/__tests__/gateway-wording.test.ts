import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ALL_TOOL_NAMES, descriptions } from '../mcp-gateway/contracts.js';
import { conversationAttentionDefinition, messageCreatedDefinition } from '../mcp-gateway/event-definition.js';
import { GATEWAY_ERROR_TEXT } from '../mcp-gateway/security.js';
import { EXTERNAL_AGENTS } from '../../shared/teams.js';

/**
 * What a connected assistant reads from the MCP gateway names no assistant of the owner's and says Lattice Aspect (the owner,
 * 2026-11-26, asked "Should the gateway's tool descriptions stop naming Aura and Nova for a tester who turns the gateway
 * on?": "Yes, make them generic"). The names stay data (shared/teams.ts EXTERNAL_AGENTS), used where a message is labelled.
 */
const here = path.dirname(fileURLToPath(import.meta.url));
const NAMES = new RegExp(`\\b(?:${Object.values(EXTERNAL_AGENTS).map((a) => a.name).join('|')})\\b`);
const OLD = /Agentic OS/;
const instructions = (/const INSTRUCTIONS = '((?:[^'\\]|\\.)*)';/.exec(fs.readFileSync(path.join(here, '..', 'mcp-gateway', 'server.ts'), 'utf8'))?.[1] ?? '');

describe('the gateway\'s words', () => {
  it('every tool description, the instructions, the event definitions and the error texts name no assistant and say Lattice Aspect', () => {
    expect(instructions.length).toBeGreaterThan(200);
    const texts: Array<[string, string]> = [
      ...ALL_TOOL_NAMES.map((n) => [`tool ${n}`, descriptions[n]] as [string, string]),
      ['instructions', instructions],
      ['message.created', JSON.stringify(messageCreatedDefinition)],
      ['conversation.attention', JSON.stringify(conversationAttentionDefinition)],
      ...Object.entries(GATEWAY_ERROR_TEXT).map(([k, v]) => [`error ${k}`, v ?? ''] as [string, string]),
    ];
    for (const [where, text] of texts) {
      expect(text, where).not.toMatch(NAMES);
      expect(text, where).not.toMatch(OLD);
    }
    expect(descriptions.get_system_status).toMatch(/^Read Lattice Aspect backend health\./);
    expect(GATEWAY_ERROR_TEXT.BACKEND_UNAVAILABLE).toMatch(/^Lattice Aspect is not running on the PC/);
  });

  it('the event filter keeps its released key, only its words changed', () => {
    const filters = JSON.stringify(messageCreatedDefinition);
    expect(filters).toContain('aura_mentions_only');
    expect(filters).toContain('include only messages mentioning the assistant this field is named after');
  });
});
