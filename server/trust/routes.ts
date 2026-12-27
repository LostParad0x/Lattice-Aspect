import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { isAppPage, PAGE_ONLY, trustedOrigin } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { TRUST_IDS, type GrantAction, type GrantInput, type GrantNarrowing, type Principal, type VaultAction } from '../../shared/trust.js';
import { ownerOf } from './service.js';
import { sameKey } from '../lib/page-key.js';

/**
 * The trust model's routes (upgrade plan 1.0, 2026-11-10; trust/service.ts, docs/TRUST-MODEL.md):
 *   GET  /api/trust/grants               the default scope, the vault layout it is read from, and every grant kept
 *   GET  /api/trust/audit                the record of vault reads and writes, newest first (limit, before, for, outcome)
 *   GET  /api/trust/explain              what one agent or external assistant would be allowed for one note, and why
 *   POST /api/trust/grants               give a grant
 *   POST /api/trust/grants/:id/narrow    make a live grant smaller; anything wider is a new grant
 *   POST /api/trust/grants/:id/withdraw  end a grant; it holds from the very next decision
 *   GET  /api/trust/writeback            the owner's standing choice for his agents' proposed changes: { mode: 'ask' | 'apply', setAt?, setBy? }
 *   POST /api/trust/writeback            set it ({ mode }); 'apply' has the app apply an allowed proposal at once (2026-11-10)
 *   POST /api/trust/connections/assistant  { clientId, level }: an external assistant's level, off, read or act (4b.5; act:
 *                                          as its key allows, where every assistant starts)
 *   POST /api/trust/connections/mcp-reads  { id, tools }: the tools of one MCP server (mcp:<runtime>:<name>) that only read
 *   GET  /api/trust/audit?kind=connection  the record of what turns were handed and which calls were refused (4b.5): the
 *                                          hand-overs from the vault's record and the refusals from their own, merged
 *                                          newest first; refusalsKept says how much of the refusals' record is kept
 *
 * The record and the explanation describe the owner's notes, so both answer only a request that holds what the app's
 * own pages hold (the page key on the local listener, a paired device through the remote door), although they are reads.
 *
 * The four changes are the owner's own: the page key (the app's originGuard), the app's own Origin and this start's
 * approval token, as for every confirmation. Who gives is read from the listener the request came in on, never from
 * the request: the page on the PC, or a paired device. The MCP gateway's routes have no way here (its delivery key is
 * not the page key), and an agent, a teammate or an Orchestrator holds none of the three.
 */
const holder = z.discriminatedUnion('kind', [z.object({ kind: z.literal('agent'), id: z.string().regex(TRUST_IDS.agent) }).strict(), z.object({ kind: z.literal('external'), id: z.string().regex(TRUST_IDS.external) }).strict()]);
const subject = z.discriminatedUnion('level', [
  z.object({ level: z.literal('agent'), holder }).strict(),
  z.object({ level: z.literal('project'), projectId: z.string().regex(TRUST_IDS.project) }).strict(),
  z.object({ level: z.literal('workspace'), teamId: z.string().regex(TRUST_IDS.team) }).strict(),
  z.object({ level: z.literal('tool'), holder, tool: z.string().regex(TRUST_IDS.tool) }).strict(),
  z.object({ level: z.literal('agents') }).strict(),
]);
const scope = z.discriminatedUnion('area', [
  z.object({ area: z.literal('essentials'), part: z.enum(['personal', 'shared']).optional() }).strict(),
  z.object({ area: z.literal('project'), key: z.string().min(1).max(120) }).strict(),
  z.object({ area: z.literal('other') }).strict(),
  z.object({ area: z.literal('all') }).strict(),
]);
// what each list may hold is said by the model's own check (grantProblem, narrowProblem), in its own words
const actions = z.array(z.string().max(20)).min(1).max(4);
const giveSchema = z.object({ subject, scopes: z.array(scope).min(1).max(20), actions, network: z.boolean().optional(), expiresAt: z.string().max(40).optional(), note: z.string().max(200).optional() }).strict();
const narrowSchema = z.object({ scopes: z.array(scope).min(1).max(20), actions, network: z.boolean(), expiresAt: z.string().max(40).optional() }).strict();
const auditQuery = z.object({ limit: z.coerce.number().int().min(1).max(500).optional(), before: z.string().max(40).refine((v) => Number.isFinite(Date.parse(v)), 'Not a time.').optional(), for: z.string().regex(/^(?:user|device|agent|observed|external):[A-Za-z0-9_.:@-]{0,80}$/).optional(), outcome: z.enum(['allowed', 'denied', 'error']).optional(), kind: z.enum(['vault', 'connection']).optional() }).strict();
const writebackSchema = z.object({ mode: z.enum(['ask', 'apply']) }).strict();
// what each agent may use (4b.5): the stores check the id and the tools in their own words
const assistantLevelSchema = z.object({ clientId: z.string().regex(TRUST_IDS.external), level: z.enum(['off', 'read', 'act']) }).strict();
const mcpReadsSchema = z.object({ id: z.string().min(1).max(200), tools: z.array(z.string().max(128)).max(100) }).strict();
const explainQuery = z.object({ session: z.string().regex(TRUST_IDS.agent).optional(), external: z.string().regex(TRUST_IDS.external).optional(), path: z.string().min(1).max(1024), action: z.enum(['read', 'search', 'propose', 'write']).default('read'), tool: z.string().regex(TRUST_IDS.tool).optional() }).strict().refine((q) => !!q.session !== !!q.external, 'Name one agent (session) or one external assistant (external).');

export function registerTrustRoutes(api: Hono, ctx: AppContext): void {
  const { trust } = ctx;
  const wrap = (fn: (c: Context) => unknown, need: 'none' | 'page' | 'owner' = 'none') => async (c: Context) => {
    try {
      if (need === 'page' && !isAppPage(c, ctx)) throw coded(PAGE_ONLY, 'FORBIDDEN');
      if (need === 'owner' && (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken))) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
      return c.json(await fn(c));
    } catch (error) { return fail(c, error); }
  };
  /** The owner behind a change: the page on the PC, or the paired device, as the listener says. */
  const owner = (c: Context): Principal => {
    const who = ownerOf(c.get('listener'));
    if (!who) throw coded(PAGE_ONLY, 'FORBIDDEN');
    return who;
  };
  const query = <S extends z.ZodTypeAny>(c: Context, schema: S): z.output<S> => {
    const parsed = schema.safeParse(c.req.query());
    if (!parsed.success) throw coded('Validation failed', 'BAD_REQUEST', { issues: parsed.error.issues.map((i) => `${i.path.join('.') || '<query>'}: ${i.message}`) });
    return parsed.data;
  };
  const grantId = (c: Context) => { const id = c.req.param('id') ?? ''; if (!TRUST_IDS.grant.test(id)) throw coded('That grant is not there.', 'NOT_FOUND'); return id; };

  api.get('/trust/grants', wrap(() => trust.status()));

  api.get('/trust/audit', wrap((c) => {
    const { kind, ...q } = query(c, auditQuery), L = trust.audit.limits;
    // connection records: the hand-overs (the vault's record) and the refused calls (their own record, 4b.5), merged
    const records = kind === 'connection' ? trust.connectionRecords({ ...(q.limit ? { limit: q.limit } : {}), ...(q.before ? { before: q.before } : {}), ...(q.for ? { for: q.for } : {}) }) : trust.audit.read(q);
    return { ...records, kept: trust.audit.kept(), ...(kind === 'connection' ? { refusalsKept: trust.refusalRecord.kept() } : {}), limits: { excerptChars: L.excerptChars, fileBytes: L.fileBytes, files: L.files, maxAgeDays: L.maxAgeDays, activeDays: L.activeDays } };
  }, 'page'));

  // A question about the model, not an access: it reads no note and records nothing. The path is resolved as a read
  // would resolve it, and the answer is the same whether or not a note is there.
  api.get('/trust/explain', wrap((c) => {
    const q = query(c, explainQuery);
    const principal = q.session ? trust.agent(ctx.agents.managed!.get(q.session)) : trust.external(q.external!);
    const path = ctx.files.resolve('vault', q.path).rel;
    return { principal, path, ...trust.vault({ principal, path, action: q.action as VaultAction, ...(q.tool ? { tool: q.tool } : {}) }) };
  }, 'page'));

  api.post('/trust/grants', wrap(async (c) => {
    const input = await body(c, giveSchema);
    return trust.give(owner(c), { ...input, actions: input.actions as GrantAction[] } as GrantInput);
  }, 'owner'));
  api.post('/trust/grants/:id/narrow', wrap(async (c) => {
    const input = await body(c, narrowSchema);
    return trust.narrow(owner(c), grantId(c), { ...input, actions: input.actions as GrantAction[] } as GrantNarrowing);
  }, 'owner'));
  api.post('/trust/grants/:id/withdraw', wrap((c) => trust.withdraw(owner(c), grantId(c)), 'owner'));

  // the owner's standing choice for his agents' proposed changes (2026-11-10): read by any reader, as the grants are;
  // changed only with the same proof as giving a grant, by the owner the listener names
  api.get('/trust/writeback', wrap(() => trust.writebackStatus()));
  api.post('/trust/writeback', wrap(async (c) => {
    const input = await body(c, writebackSchema);
    return trust.setWriteback(owner(c), input.mode);
  }, 'owner'));

  // what each agent and assistant may use (4b.5): the owner's own changes, with the same proof as giving a grant, by the
  // owner the listener names. The gateway's routes have no way here, and no agent or Orchestrator holds the three.
  api.post('/trust/connections/assistant', wrap(async (c) => {
    const input = await body(c, assistantLevelSchema);
    return trust.setAssistantLevel(owner(c), input.clientId, input.level);
  }, 'owner'));
  api.post('/trust/connections/mcp-reads', wrap(async (c) => {
    const input = await body(c, mcpReadsSchema);
    return trust.setMcpReads(owner(c), input.id, input.tools);
  }, 'owner'));
}
