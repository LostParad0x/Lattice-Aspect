import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { newId, nowIso } from '../lib/ids.js';
import { assistantMay, gatewayOnly } from '../platform/mcp-inbox.js';
import { workspaceInputSchema, WS_LIMITS } from '../../shared/workspaces.js';
import { arrangementFromProposal, PROPOSAL_ID_RE, PROPOSAL_LIMITS, PROPOSER_RE } from '../../shared/workspace-proposals.js';
import { requireOwnerPage } from '../setup/routes.js';
import { appActionBody, appActionClosed, APP_ACTION_TYPE } from '../../shared/components-app-action.js';
import { selectedAccess } from './conversations.js';
import { ProposalStore } from './proposals.js';

/**
 * Agent-proposed workspace starting points (Herdr H6, 2026-11-07):
 *
 * - GET /workspace-proposals: the proposals for the page's starting points (who proposed each and why).
 * - POST /workspace-proposals/:id/instantiate and /dismiss: the owner’s click, behind the page key like every change
 *   (app.ts originGuard). Instantiate makes one workspace from the proposal with fresh panel and group ids and empty
 *   parameters, through the workspace store's own create, then removes the proposal. It starts, sends and grants nothing.
 * - POST /platform/mcp/workspace-proposals: the gateway's propose_workspace tool, gateway only (its delivery key, the
 *   local listener, no page origin). It is checked again here and only stored; it touches no session, workspace or agent.
 *
 * The owner approved building the tool on 2026-11-07; no gateway key holds its scope until he grants it himself.
 */
const stores = new WeakMap<AppContext, ProposalStore>();
/** One store per service, shared by both listeners and by the gateway's route, so a proposal is listed the moment it is made. */
export function proposalStore(ctx: AppContext): ProposalStore {
  let s = stores.get(ctx);
  if (!s) stores.set(ctx, (s = new ProposalStore(ctx.config.dataDir)));
  return s;
}

export function registerProposalRoutes(api: Hono, ctx: AppContext, store = proposalStore(ctx)): ProposalStore {
  const wrap = (fn: (c: Context) => unknown) => async (c: Context) => {
    try {
      const out = await fn(c);
      return out instanceof Response ? out : c.json(out ?? { ok: true });
    } catch (err) {
      return fail(c, err);
    }
  };
  const idParam = (c: Context) => {
    const id = c.req.param('id');
    if (!id || !PROPOSAL_ID_RE.test(id)) throw coded('That proposal is no longer there.', 'NOT_FOUND');
    return id;
  };

  api.post('/conversation-access/select', wrap(async c => {
    requireOwnerPage(c, ctx);
    if (c.get('listener')?.door) throw coded('Review conversation access on the PC.', 'FORBIDDEN');
    const input = await body(c, z.object({ sessionId: z.string().max(120), componentId: z.string().uuid(), rev: z.number().int().positive(), target: z.string().min(1).max(120) }).strict());
    const managed = ctx.agents.managed;
    if (!managed) throw coded('Managed conversations are unavailable.', 'UNAVAILABLE');
    const caller = managed.get(input.sessionId), record = managed.component(caller.id, input.componentId);
    if (!record.drawable || record.type !== APP_ACTION_TYPE || record.origin.kind !== 'agent' || record.origin.tool !== 'lattice_app' ||
        record.origin.sessionId !== caller.id || record.scope?.projectId !== caller.projectId || caller.archivedAt ||
        record.acting || appActionClosed(record) || record.rev !== input.rev) throw coded('This access request changed. Review it again.', 'STALE');
    const previous = appActionBody.parse(record.body);
    if (previous.operation !== 'conversation_access') throw coded('Choose a conversation access request.', 'BAD_REQUEST');
    const next = await selectedAccess(ctx, caller, previous.value, input.target);
    return managed.reviseComponent({ sessionId: caller.id, componentId: record.id, rev: input.rev, body: next });
  }));

  api.get('/workspace-proposals', wrap(() => ({ proposals: store.list(), limit: PROPOSAL_LIMITS.proposals, ...(store.readOnly ? { readOnly: store.readOnly } : {}), ...(store.recovery ? { recovery: store.recovery } : {}) })));

  api.post('/workspace-proposals/:id/instantiate', wrap(async (c) => {
    const id = idParam(c);
    const m = await body(c, z.object({ revision: z.number().int().min(1), projectId: z.string().max(200).nullable().default(null) }).strict());
    const p = store.require(id, m.revision);
    const { workspaces } = ctx;
    if (workspaces.state.workspaces.length >= WS_LIMITS.workspaces) throw coded(`At most ${WS_LIMITS.workspaces} workspaces.`, 'BAD_REQUEST');
    const taken = new Set(workspaces.state.workspaces.map((w) => w.name.toLowerCase()));
    let name = p.template.name;
    for (let i = 2; taken.has(name.toLowerCase()); i++) name = `${p.template.name} ${i}`;
    const now = nowIso();
    const made = arrangementFromProposal(p.template, (kind) => newId(kind), now, m.projectId);
    const input = workspaceInputSchema.parse({ id: newId('ws'), name, icon: p.template.icon ?? 'layout', projectId: m.projectId, templateId: p.id, layout: made.layout, panels: made.panels, createdAt: now, updatedAt: now });
    const workspace = workspaces.create(input);
    store.remove(id, m.revision);
    return { workspace };
  }));

  api.post('/workspace-proposals/:id/dismiss', wrap(async (c) => {
    const id = idParam(c);
    const m = await body(c, z.object({ revision: z.number().int().min(1) }).strict());
    store.remove(id, m.revision);
    return { ok: true };
  }));

  return store;
}

/**
 * The gateway's propose_workspace tool (POST /platform/mcp/workspace-proposals): the MCP gateway module's route since
 * upgrade plan 5.2 (platform/mcp-module.ts), so it says the module is off while it is. The store is the service's one
 * (proposalStore), read at the request, so registering the route touches nothing.
 */
export function registerGatewayProposalRoute(api: Hono, ctx: AppContext): void {
  const authorized = gatewayOnly(ctx.config.dataDir);
  const propose = z.object({ from: z.string().regex(PROPOSER_RE), requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/).optional(), replaces: z.string().regex(PROPOSAL_ID_RE).optional(), proposal: z.unknown() }).strict();
  api.post('/platform/mcp/workspace-proposals', async (c) => {
    try {
      if (!authorized(c)) throw coded('Not available.', 'NOT_FOUND');
      const m = await body(c, propose);
      // the assistant's level (upgrade plan 4b.5): storing a proposal for the owner counts as acting
      assistantMay(ctx, m.from, 'propose_workspace', 'act', m.requestId);
      const r = proposalStore(ctx).propose(m.from, m.proposal, { ...(m.requestId ? { requestId: m.requestId } : {}), ...(m.replaces ? { replaces: m.replaces } : {}) });
      if (!r.accepted) return c.json({ accepted: false, problems: r.problems, proposal: null });
      const { proposal } = r;
      return c.json({ accepted: true, problems: [], proposal: { id: proposal.id, revision: proposal.revision, name: proposal.template.name, panels: proposal.template.panels.length }, ...(r.replayed ? { replayed: true } : {}) });
    } catch (error) {
      return fail(c, error);
    }
  });
}
