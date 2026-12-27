import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { body, fail } from '../lib/http.js';
import { EXTERNAL_AGENTS } from '../../shared/teams.js';
import type { IssueChangeEvent } from '../../shared/issues.js';
import type { IssueToolName } from '../../shared/issue-tools.js';
import { checkoutSourceFor, runIssueToolAsync, type IssueCaller } from '../issues/agent-tools.js';
import { assistantMay, gatewayOnly } from './mcp-inbox.js';

/**
 * Issues and Releases at the MCP gateway (package D, 2026-11-19; docs/issues/notes/D.md): the service's side of the
 * gateway's issues_read and issues_write tools, and of its issue events. Gateway only (gatewayOnly: the local listener,
 * no page origin, the delivery key), in the MCP gateway module, so with that module off every path here says so.
 *
 * - POST /platform/mcp/issues/read  { from, requestId, args }
 * - POST /platform/mcp/issues/write { from, requestId, args }
 *
 * `from` is the client the gateway authenticated; the actor is made from it here (`{ kind: 'assistant', id: from, via:
 * 'mcp' }`) and from nothing in `args`, whose schema has no field for an actor. The owner's level for that assistant
 * decides each call (assistantMay: reading needs Read, writing Read and act; refused, TURNED_OFF and nothing done), at the
 * moment of the call. While the issues module is off the answer is an ordinary refusal saying so.
 *
 * The issue events' feed (GETs, gateway reads, in mcp-inbox.ts GATEWAY_READS): the service's change events, ids and the
 * kind of change only, numbered within this run of the service (`epoch`):
 * - GET /platform/mcp/issues/events/head
 * - GET /platform/mcp/issues/events/history?epoch=&after=   (at most the 500 the service holds; gap when some are gone)
 * - GET /platform/mcp/issues/events/meta?from=&project_id=  (or all_projects=1): may that assistant receive them now
 */

const from = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);
const call = z.object({ from, requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/), args: z.record(z.unknown()) }).strict();
const cursor = z.object({ epoch: z.string().uuid(), after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }).strict();
const meta = z.object({ from, project_id: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/).optional(), all_projects: z.literal('1').optional() }).strict().refine((q) => !!q.project_id !== !!q.all_projects);

/** An external assistant as the gateway authenticated it: every project, at the level the owner set for it. */
export function assistantCaller(ctx: AppContext, clientId: string): IssueCaller {
  const who = EXTERNAL_AGENTS[clientId as keyof typeof EXTERNAL_AGENTS];
  return {
    kind: 'assistant',
    actor: () => ({ kind: 'assistant', id: clientId, label: `${who?.name ?? clientId} (via MCP)`, via: 'mcp' }),
    projects: () => 'all',
    teams: () => 'all',
    check: (action, tool, ref) => assistantMay(ctx, clientId, tool, action, ref),
  };
}

/** One change event as the gateway reads it: ids, the kind of change and who made it (kind and id), never content. */
export function eventRecord(e: IssueChangeEvent) {
  return { seq: e.seq, at: e.at, projectId: e.projectId, kind: e.kind, op: e.op, refs: { ...(e.refs.issueId ? { issueId: e.refs.issueId } : {}), ...(e.refs.buildId ? { buildId: e.refs.buildId } : {}), ...(e.refs.releaseId ? { releaseId: e.refs.releaseId } : {}), ...(e.refs.versionId ? { versionId: e.refs.versionId } : {}), ...(e.refs.instanceId ? { instanceId: e.refs.instanceId } : {}) }, ...(e.actor ? { actor: { kind: e.actor.kind, id: e.actor.id } } : {}) };
}

export function registerMcpIssues(api: Hono, ctx: AppContext): void {
  const authorized = gatewayOnly(ctx.config.dataDir);
  const offText = () => ctx.modules.offError('issues').message;
  const answer = (tool: IssueToolName) => async (c: Context) => {
    if (!authorized(c)) return c.json({ error: 'Not available.' }, 404);
    try {
      const m = await body(c, call);
      const source = checkoutSourceFor(ctx);
      return c.json({ ok: true, result: await runIssueToolAsync({ issues: ctx.issues, offText, ...(source ? { source } : {}) }, assistantCaller(ctx, m.from), tool, m.args, m.requestId) });
    } catch (error) { return fail(c, error); }
  };
  api.post('/platform/mcp/issues/read', answer('issues_read'));
  api.post('/platform/mcp/issues/write', answer('issues_write'));

  const off = (c: Context) => c.json({ error: offText(), code: 'MODULE_OFF' }, 404);
  api.get('/platform/mcp/issues/events/head', (c) => {
    if (!authorized(c)) return c.json({ error: 'Not available.' }, 404);
    if (!ctx.issues) return off(c);
    const w = ctx.issues.changeWindow();
    return c.json({ epoch: w.epoch, head: w.head, oldest: w.oldest, gap: false });
  });
  api.get('/platform/mcp/issues/events/history', (c) => {
    if (!authorized(c)) return c.json({ error: 'Not available.' }, 404);
    if (!ctx.issues) return off(c);
    const q = cursor.safeParse(c.req.query());
    if (!q.success) return c.json({ error: 'Invalid cursor.' }, 400);
    const w = ctx.issues.changeWindow();
    // another run's cursor, or one ahead of this run: what came between is unknown, and the answer says gap
    if (q.data.epoch !== w.epoch || q.data.after > w.head) return c.json({ epoch: w.epoch, head: w.head, oldest: w.oldest, gap: true, events: [] });
    const held = ctx.issues.changesSince(q.data.after);
    return c.json({ epoch: w.epoch, head: w.head, oldest: w.oldest, gap: held.gap, events: held.events.slice(0, 500).map(eventRecord) });
  });
  api.get('/platform/mcp/issues/events/meta', (c) => {
    if (!authorized(c)) return c.json({ error: 'Not available.' }, 404);
    if (!ctx.issues) return off(c);
    const q = meta.safeParse(c.req.query());
    if (!q.success) return c.json({ error: 'Invalid arguments.' }, 400);
    const w = ctx.issues.changeWindow();
    // asked again before every delivery: an assistant the owner turned off receives nothing, and a project that is gone
    // is no longer a subscription's to receive
    let allowed = false;
    try { allowed = ctx.trust.assistantLevel(q.data.from).level !== 'off' && (!!q.data.all_projects || ctx.issues.projects().some((p) => p.projectId === q.data.project_id)); } catch { allowed = false; }
    return c.json({ epoch: w.epoch, head: w.head, oldest: w.oldest, gap: false, allowed });
  });
}
