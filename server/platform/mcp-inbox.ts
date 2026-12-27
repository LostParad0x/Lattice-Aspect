import { notingRoutes } from '../modules/registry.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { EXTERNAL_AGENTS, isExternalAgent } from '../../shared/teams.js';
import { DELIVERY_PROOF_NONCE, deliveryProof } from '../lib/delivery-proof.js';
import { sameKey } from '../lib/page-key.js';

/**
 * Messages from the remote agents into Agentic OS (the owner, 2026-10-25; AGENTS.md rule 2's exception). The MCP gateway's send_message tool posts
 * here; the message goes into a team's main conversation through the same path the owner’s own messages take, labelled with
 * the sender so every agent and the owner can see who wrote it. Only the gateway can call this: the local listener only (never
 * the remote door), no browser Origin, and a delivery key the service creates in its own data folder, which the gateway
 * is pointed at. The key gives no other access.
 */

const SENDERS: Record<string, { name: string; platform: string }> = EXTERNAL_AGENTS;
const HEADER = 'x-agentic-os-mcp-delivery';

export function deliveryKeyFile(dataDir: string): string {
  return path.join(dataDir, 'mcp', 'delivery.key');
}

/** The key, created on first use (owner-only file mode where the OS has one). */
export function deliveryKey(dataDir: string): string {
  const file = deliveryKeyFile(dataDir);
  try {
    const text = fs.readFileSync(file, 'utf8').trim();
    if (/^[A-Za-z0-9_-]{43}$/.test(text)) return text;
  } catch {
    // created below
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const key = randomBytes(32).toString('base64url');
  fs.writeFileSync(file, key + '\n', { mode: 0o600 });
  return key;
}

const input = z.object({
  from: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
  teamId: z.string().regex(/^[a-f0-9]{32}$/),
  text: z.string().trim().min(1).max(4000),
  to: z.array(z.string().regex(/^@?[a-z][a-z0-9-]{0,23}$/i)).min(1).max(12).optional(),
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  quiet: z.boolean().optional(),
}).strict();

/**
 * The reads the MCP gateway makes (server/mcp-gateway/backend.ts: its read allow-list, readMessagePage and the event
 * routes), by path: the only GETs its delivery key opens (security review H2, 2026-11-10; app.ts originGuard). The key
 * opens no other read, and nothing here needs the page key.
 */
const GATEWAY_READS: readonly RegExp[] = [
  /^\/api\/health$/,
  /^\/api\/agents$/,
  /^\/api\/teams$/,
  /^\/api\/teams\/[a-f0-9]{32}$/,
  /^\/api\/orchestration\/usage$/,
  /^\/api\/activity\/feed$/,
  /^\/api\/platform\/mcp\/conversations$/,
  /^\/api\/platform\/mcp\/conversations\/[a-f0-9]{32}\/messages$/,
  /^\/api\/platform\/mcp\/(?:conversations|managed)\/[a-f0-9]{32}\/messages\/\d{1,16}$/,
  /^\/api\/platform\/mcp\/events\/(?:head|meta|history|stream)$/,
  // the issue events' feed (package D, platform/mcp-issues.ts): ids and kinds of change only
  /^\/api\/platform\/mcp\/issues\/events\/(?:head|meta|history)$/,
];
export const gatewayReadPath = (path: string): boolean => GATEWAY_READS.some((r) => r.test(path));

/**
 * What an external assistant may do through its key now (upgrade plan 4b.5; TrustService.gatewayCall): reading needs the
 * level Read or more, acting needs Read and act. `from` is the client id the gateway authenticated, never anything the
 * caller said about itself. A refusal is recorded by the trust model and thrown as TURNED_OFF (403), which the gateway
 * tells the assistant in plain words; nothing was sent, started or read. A call let through goes on to the route's own
 * checks (the key's scopes at the gateway, the vault's grants, the team's record), which still decide what it gets.
 */
export function assistantMay(ctx: AppContext, from: string, tool: string, action: 'read' | 'act', ref?: string): void {
  const decision = ctx.trust.gatewayCall(from, tool, action, ref);
  if (!decision.allow) throw coded(`${decision.reason} Nothing was sent, started or read.`, 'TURNED_OFF');
}
/** The header a gateway read names its assistant and tool in (4b.5): the gateway sets it from the authenticated client. */
export const MCP_CLIENT_HEADER = 'x-agentic-os-mcp-client';
export const MCP_TOOL_HEADER = 'x-agentic-os-mcp-tool';

/**
 * The gateway only: the local listener (never the remote door), no page origin, and the delivery key, read once when the
 * routes are registered. Not while the registry only notes the MCP gateway module's paths because it is off (upgrade plan
 * 5.2, modules/registry.ts notingRoutes): then no key is read or made, and nothing is let through.
 */
export function gatewayOnly(dataDir: string): (c: Context) => boolean {
  if (notingRoutes()) return () => false;
  const key = deliveryKey(dataDir);
  return (c) => {
    // bytes compared, not characters: a header with non-ASCII characters of the key's length made timingSafeEqual throw
    // (a 500 in place of the refusal; review of 2026-11-11)
    return !c.get('listener')?.door && c.req.header('origin') === undefined && sameKey(c.req.header(HEADER), key);
  };
}

export function registerMcpInbox(api: Hono, ctx: AppContext): void {
  const authorized = gatewayOnly(ctx.config.dataDir);
  // The service's proof to the gateway (lib/delivery-proof.ts): asked before the gateway sends its key anywhere. No key
  // needed; it answers only the HMAC of the gateway's own fresh nonce under the delivery key, bound to this service's port.
  // Not a route through the door.
  const key = notingRoutes() ? '' : deliveryKey(ctx.config.dataDir);
  api.get('/platform/mcp/proof', (c) => {
    if (c.get('listener')?.door) return c.json({ error: 'Not available.' }, 404);
    const nonce = c.req.query('nonce') ?? '';
    if (!DELIVERY_PROOF_NONCE.test(nonce)) return c.json({ error: 'nonce must be 43 base64url characters.', code: 'BAD_REQUEST' }, 400);
    return c.json({ proof: deliveryProof(key, ctx.config.port, nonce) });
  });
  api.post('/platform/mcp/messages', async (c) => {
    try {
      // the gateway only: the local listener, no page origin, the delivery key
      if (!authorized(c)) throw coded('Not available.', 'NOT_FOUND');
      const m = await body(c, input);
      // the assistant's level (4b.5): sending acts
      assistantMay(ctx, m.from, 'send_message', 'act', m.requestId);
      const rooms = ctx.rooms;
      if (!rooms) throw coded('Team conversations are not available.', 'UNAVAILABLE');
      const team = rooms.teams.team(m.teamId);
      if (team.archivedAt) throw coded('That team is archived.', 'CONFLICT');
      const roomId = team.conversations[0];
      if (!roomId) throw coded('That team has no conversation.', 'NOT_FOUND');
      const who = SENDERS[m.from] ?? { name: m.from, platform: 'MCP client' };
      // leading @handles address the message (as when the owner types them); they move out so the label can lead the text
      const lead = /^((?:@[a-z][a-z0-9-]{0,23}[\s,]+)+)/i.exec(m.text);
      const mentioned = lead ? (lead[1]!.match(/@[a-z][a-z0-9-]{0,23}/gi) ?? []) : [];
      const named = (m.to ?? mentioned).map((h) => h.replace(/^@/, '').toLowerCase());
      // Aura and Nova are not teammates: a message only for them is posted quietly (it wakes no agent), and naming them
      // beside teammates reaches the teammates alone
      const members = new Set(rooms.snapshot(roomId).participants.filter((p) => !p.removedAt).map((p) => p.handle));
      const recipients = named.filter((h) => members.has(h) || !isExternalAgent(h));
      const quiet = m.quiet || (named.length > 0 && recipients.length === 0);
      const text = lead ? m.text.slice(lead[1]!.length) : m.text;
      // replayed (Herdr H2, 2026-11-06): this request id already posted its message; the answer is that message
      const replayed = !!rooms.transcripts().find((t) => t.room.id === roomId)?.messages.some((x) => x.key === `mcp-${m.from}-${m.requestId}`);
      // Pause everything (upgrade plan 1.2): a message that would wake an agent is not taken while the owner holds new
      // work. The sender cannot see the pause, so it is told and sends again after the release; nothing waits behind
      // its back. A quiet post wakes no agent and still goes through, and a replay is answered as before.
      const held = quiet || replayed ? undefined : ctx.pause.holding();
      if (held) throw coded(`${held} Nothing was sent; send it again once the pause is released.`, 'PAUSED');
      const snapshot = rooms.send(roomId, { idempotencyKey: `mcp-${m.from}-${m.requestId}`, text: `[${who.name} (${who.platform}), via MCP] ${text}`, sender: { id: m.from, ...who }, ...(named.includes('aura') || mentioned.some(h => h.toLowerCase() === '@aura') ? { externalMentions: ['aura'] } : {}), ...(quiet ? { quiet: true } : recipients.length ? { recipients } : {}) });
      const sent = [...snapshot.messages].reverse().find((x) => x.key === `mcp-${m.from}-${m.requestId}`);
      const handles = (sent?.recipients ?? []).map((id) => snapshot.participants.find((p) => p.id === id)?.handle ?? id);
      return c.json({ teamId: m.teamId, roomId, messageSeq: sent?.seq ?? null, recipients: handles, ...(replayed ? { replayed: true } : {}) });
    } catch (error) {
      return fail(c, error);
    }
  });
}
