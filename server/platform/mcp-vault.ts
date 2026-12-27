import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { body, fail } from '../lib/http.js';
import { hostTools } from '../agents/managed/host-tools.js';
import { VAULT_TOOL_LIMITS, vaultToolset } from '../vault/agent-tools.js';
import { assistantMay, gatewayOnly } from './mcp-inbox.js';

/**
 * The vault tools at the MCP gateway (upgrade plan 2.3b, 2026-11-10): vault_search, vault_read and vault_list for an
 * external assistant (Aura, Nova), the same three tools the agents the app runs have in their turns (vault/agent-tools.ts).
 *
 * - POST /platform/mcp/vault/search { from, requestId, query, folder?, limit? }
 * - POST /platform/mcp/vault/read   { from, requestId, path, heading?, from_char? }
 * - POST /platform/mcp/vault/list   { from, requestId, folder? }
 *
 * Gateway only (gatewayOnly): the local listener, no page origin, the service's delivery key; the page key alone is not
 * enough. `from` is the client id the gateway authenticated, and the reader is `ctx.trust.external(from)`, made again at
 * every call: an external assistant has no default scope, so each note needs a grant from the owner (with network), and
 * without one a search finds nothing and a read is refused. Every call is decided and recorded by the trust model with
 * via.kind 'gateway' and the gateway's request id as its ref. The answer is { ok, result, refused }: a refusal is an
 * ordinary answer, in the trust model's own words, not a failure of the route.
 */

const from = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);
const requestId = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const search = z.object({ from, requestId, query: z.string().trim().min(2).max(200), folder: z.string().trim().max(300).optional(), limit: z.number().int().min(1).max(VAULT_TOOL_LIMITS.hitsMax).optional() }).strict();
const read = z.object({ from, requestId, path: z.string().trim().min(1).max(1024), heading: z.string().trim().min(1).max(200).optional(), from_char: z.number().int().min(0).max(64_000_000).optional() }).strict();
const list = z.object({ from, requestId, folder: z.string().trim().max(300).optional() }).strict();

export function registerMcpVault(api: Hono, ctx: AppContext): void {
  const authorized = gatewayOnly(ctx.config.dataDir);
  /** Why nothing can be read at all right now, or undefined when the tools can answer. */
  const unavailable = (): string | undefined => {
    if (!ctx.vault.available) return 'Lattice Aspect has no vault to read on this PC right now. Nothing was searched or read.';
    if (ctx.config.vault?.tools === false) return 'The owner has switched the vault tools off in Lattice Aspect. Nothing was searched or read.';
    return undefined;
  };

  async function answer<S extends z.ZodTypeAny>(c: Context, schema: S, tool: 'vault_search' | 'vault_read' | 'vault_list', args: (m: z.output<S>) => Record<string, unknown>) {
    if (!authorized(c)) return c.json({ error: 'Not available.' }, 404);
    try {
      const m = await body(c, schema) as z.output<S> & { from: string; requestId: string };
      const off = unavailable();
      if (off) return c.json({ ok: false, result: null, refused: off });
      // the assistant's level (upgrade plan 4b.5): reading needs Read or more; a refusal is an ordinary answer, as the
      // vault's own refusals are, and recorded by the trust model
      try { assistantMay(ctx, m.from, tool, 'read', m.requestId); } catch (error) { if ((error as { code?: string }).code !== 'TURNED_OFF') throw error; return c.json({ ok: false, result: null, refused: (error as Error).message }); }
      const tools = hostTools(vaultToolset({ vault: ctx.vault, trust: ctx.trust, files: ctx.files }, { principal: () => ctx.trust.external(m.from), who: { kind: 'external', id: m.from, via: 'mcp-gateway' }, via: (name, callId) => ({ kind: 'gateway', tool: name, ref: callId }) }));
      const r = await tools.call(tool, args(m), { callId: m.requestId });
      return r.success ? c.json({ ok: true, result: JSON.parse(r.text) as unknown, refused: null }) : c.json({ ok: false, result: null, refused: r.text });
    } catch (error) { return fail(c, error); }
  }

  api.post('/platform/mcp/vault/search', (c) => answer(c, search, 'vault_search', (m) => ({ query: m.query, ...(m.folder !== undefined ? { folder: m.folder } : {}), ...(m.limit !== undefined ? { limit: m.limit } : {}) })));
  // the read tool's own argument for continuing a long note is `from`; here `from` is the caller, so it arrives as from_char
  api.post('/platform/mcp/vault/read', (c) => answer(c, read, 'vault_read', (m) => ({ path: m.path, ...(m.heading !== undefined ? { heading: m.heading } : {}), ...(m.from_char !== undefined ? { from: m.from_char } : {}) })));
  api.post('/platform/mcp/vault/list', (c) => answer(c, list, 'vault_list', (m) => ({ ...(m.folder !== undefined ? { folder: m.folder } : {}) })));
}
