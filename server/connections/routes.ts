import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { ownerRef } from '../lib/owner.js';
import { SCOPE_NOTE as FEED_SCOPE_NOTE } from './feeds.js';
import { ASSISTANT_MAX_HOURS, MCP_RUNTIME_NOTES, readScope, type ConnectionRow, type ConnectionsReport, type McpGroup, type McpServerRow, type McpServerUser } from '../../shared/connections.js';
import { effectiveAccess, effectiveApprovals, effectiveNetwork, mcpEvery, takesNamedMcp, type McpServerInfo } from '../../shared/access.js';
import { RUNTIME_NAME } from '../../shared/identity.js';
import { localRuntimeOf } from '../../shared/local-runtimes.js';
import { mcpConnectionId } from '../../shared/trust.js';
import { readHermesCapabilities } from '../agents/managed/hermes.js';
import { sameKey } from '../lib/page-key.js';
import { strataMcpUsers } from '../agents/managed/local-mcp-servers.js';
import type { StrataMcpServerInfo } from '../../shared/strata-mcp.js';

/**
 * Connections (upgrade plan 4b.1, 2026-11-10; connections/registry.ts):
 *   GET  /api/connections          every known connection with its manifest, whether it is on and for whom, the record
 *                                  of changes, and the names the scope editor offers. A read: it changes nothing.
 *   POST /api/connections/on       { id, on }: turn one on or off
 *   POST /api/connections/scope    { id, scope }: change who it is on for
 *   POST /api/connections/skills/look      { source: { folder } | { git: { url, path?, ref? } } }: what a skill holds,
 *                                          without installing or running anything (connections/skills.ts)
 *   POST /api/connections/skills/install   { source, runtime, level, projectId?, name?, replace? }: copy it into place
 *   POST /api/connections/skills/remove    { id }: remove a skill Agentic OS installed and that still matches
 *   POST /api/connections/assistants/issue   { name, scopes, hours }: a new gateway client (connections/assistants.ts);
 *                                            its answer is the only one that ever holds the token, sent with no-store
 *   POST /api/connections/assistants/rotate  { id, hours }: a new key for the same client; the old one stops at once
 *   POST /api/connections/assistants/revoke  { id, confirm }: confirm names the client; the gateway refuses it from then on
 *   POST /api/connections/sources/reader     { enabled }: allow or stop the news reader, independently of module visibility
 *   POST /api/connections/sources/add        { name, url, kind?, match? }: a feed for the AI news reader, checked by its
 *                                            rules and written to data/config.json with a backup (connections/feeds.ts)
 *   POST /api/connections/sources/remove     { id }: a feed out of the list, the same way (on/off is /connections/on)
 * Each change is a real action, not a layout action: it holds the page key (the app's originGuard) and, as every
 * confirmation, the app's own Origin and this start's approval token.
 */
const idSchema = z.string().min(1).max(200);
const onSchema = z.object({ id: idSchema, on: z.boolean() }).strict();
const scopeSchema = z.object({ id: idSchema, scope: z.unknown() }).strict();

export const connectionBy = (c: Context): string => {
  const device = c.get('listener')?.device;
  return `${ownerRef()} (${device ? `through remote access, on ${device.name}` : 'in Lattice Aspect on this PC'})`;
};

/** A route's wrapper: a change needs the app's own Origin and this start's approval token as well as the page key. */
export function connectionsWrap(ctx: AppContext) {
  return (fn: (c: Context) => unknown, mutate = false) => async (c: Context) => {
    try {
      if (mutate && (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken))) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
      return c.json(await fn(c));
    } catch (error) { return fail(c, error); }
  };
}

/**
 * The MCP servers of the Claude, Codex and Gemini configurations (4b.5), which those runtimes are handed (Gemini in
 * Standard Local) and, since 2026-11-11, Local · Hermes: each as its configuration lists it (names and facts that carry no
 * secret, mcp-servers.ts), the tools the owner marked as reading, and the agents whose permissions name it, with their
 * level and whether it applies to them.
 */
export function mcpGroup(ctx: AppContext): McpGroup {
  const managed = ctx.agents.managed;
  if (!managed) return { servers: [], runtimes: MCP_RUNTIME_NOTES, unavailable: 'Managed agents are not available in this service.' };
  const sessions = managed.list().filter((s) => !s.archivedAt), reads = ctx.trust.connections.status().reads;
  const servers: McpServerRow[] = [];
  // Local · Strata's agents (2026-11-11) use these rows too, each name the first configuration's (local-mcp-servers.ts)
  let strata: StrataMcpServerInfo[] = []; try { strata = managed.mcpServers('local', 'strata') as StrataMcpServerInfo[]; } catch { strata = []; }
  // Local · Hermes (the owner, 2026-11-11): each name is handed from one configuration (Claude's, then Codex's,
  // then Gemini's), so a Hermes agent is a user of that row only; an http or sse server reaches it only in a transport its
  // last ACP answer declared (Agentic OS's own record of it), which its note says
  const hermesAgents = sessions.filter((x) => x.provider === 'local' && localRuntimeOf(x.config) === 'hermes' && !!x.config.mcp?.length);
  let hermesFrom = new Map<string, McpServerInfo>();
  if (hermesAgents.length) { try { hermesFrom = new Map(managed.mcpServers('local').map((s) => [s.name, s])); } catch { hermesFrom = new Map(); } }
  const declared = hermesAgents.length ? readHermesCapabilities(ctx.config.dataDir) : undefined;
  for (const runtime of ['claude', 'codex', 'antigravity'] as const) {
    let found: McpServerInfo[] = [];
    try { found = managed.mcpServers(runtime); } catch { found = []; }
    for (const s of found) {
      const id = mcpConnectionId(runtime, s.name), marked = Object.hasOwn(reads, id) ? reads[id] : undefined;
      const handedFrom = hermesFrom.get(s.name);
      const hermesUsers = handedFrom?.from !== runtime ? [] : hermesAgents.filter((x) => mcpEvery(x.config) || x.config.mcp!.includes(s.name)).map((x): McpServerUser => {
        const remote = s.transport === 'http' || s.transport === 'sse' ? s.transport : undefined;
        const takes = !remote || declared?.mcp[remote] === true;
        const note = !handedFrom.available ? `Not handed to Local · Hermes: ${handedFrom.reason ?? 'it cannot be passed on.'}` : !remote ? 'Local · Hermes: handed through ACP when a turn starts.' : `Local · Hermes: handed through ACP only when Hermes declares ${remote} servers in its answer; ${declared ? `its last answer (${declared.observedAt.slice(0, 10)}) ${takes ? 'did' : 'did not'}` : 'none has been seen yet'}.`;
        return { id: x.id, title: x.title, level: 'act', every: mcpEvery(x.config), applies: handedFrom.available && takes, note };
      });
      const users = [...hermesUsers, ...sessions.filter((x) => x.provider === runtime).flatMap((x): McpServerUser[] => {
        const access = effectiveAccess(x.provider, x.config), own = runtime === 'codex' && access === 'standard' && effectiveApprovals(x.provider, x.config) === 'trusted';
        const every = mcpEvery(x.config);
        // a Trusted Codex runs his own Codex setup (review of 4b.5): it uses every Codex server of his, read and act, whatever
        // its permissions name, so it is counted here even when it names none, and never read as off
        if (own) return [{ id: x.id, title: x.title, level: 'act', every, applies: true, note: 'A Trusted Codex runs your own Codex setup: every server of yours, whatever is named.' }];
        const level = x.config.mcpRead?.includes(s.name) ? 'read' as const : every || x.config.mcp?.includes(s.name) ? 'act' as const : undefined;
        if (!level) return [];
        const applies = takesNamedMcp(x.provider, access) && (s.local || effectiveNetwork(x.config) === 'on');
        const note = !takesNamedMcp(x.provider, access) ? 'Its filesystem mode is handed no MCP server.' : !s.local && effectiveNetwork(x.config) !== 'on' ? 'A remote server: handed only while its network is On.' : undefined;
        return [{ id: x.id, title: x.title, level, every, applies, ...(note ? { note } : {}) }];
      }), ...strataMcpUsers(sessions, id, s, strata)];
      servers.push({ id, runtime, runtimeLabel: RUNTIME_NAME[runtime], name: s.name, source: s.source, transport: s.transport, ...(s.endpoint ? { endpoint: s.endpoint } : {}), local: s.local, available: s.available, ...(s.reason ? { reason: s.reason } : {}), reads: marked ? [...marked.tools] : [], ...(marked ? { readsSetAt: marked.setAt } : {}), users });
    }
  }
  return { servers, runtimes: MCP_RUNTIME_NOTES };
}

/** The report the panel draws: recorded connections of every kind but skills, then the skills (found on disk, with their
 * records where there are any, 4b.2), each kind's controls decided where its facts are known. */
export function connectionsReport(ctx: AppContext): ConnectionsReport {
  // assistants (4b.3) and feeds (4b.4) are drawn by their own services, from the gateway's published list and the news
  // reader's list, with their records
  const recorded: ConnectionRow[] = ctx.connections.list().filter((r) => r.manifest.kind !== 'skill' && !r.id.startsWith('assistant:') && !r.id.startsWith('source:feed:')).map((r) => ({ ...r, recorded: true, can: { toggle: true, scope: true, remove: false } }));
  return {
    at: new Date().toISOString(),
    // assistants only while the MCP gateway module is on (upgrade plan 5.2): off, there is no assistants service
    rows: [...recorded, ...ctx.skills.rows(), ...(ctx.assistants?.rows() ?? []), ...ctx.feeds.rows()],
    changes: ctx.connections.changes(50),
    skills: ctx.skills.support(),
    ...(ctx.assistants ? { assistants: ctx.assistants.group() } : {}),
    sources: ctx.feeds.group(),
    mcp: mcpGroup(ctx),
    choices: {
      projects: ctx.store.state.projects.map((p) => ({ id: p.id, name: p.name })),
      teams: ctx.rooms.teams.list().map((t) => ({ id: t.id, name: t.name })),
      agents: (ctx.agents.managed?.list() ?? []).map((s) => ({ id: s.id, name: s.title })),
    },
  };
}

const gitSchema = z.object({ url: z.string().min(1).max(1024), path: z.string().max(300).optional(), ref: z.string().max(200).optional() }).strict();
const sourceSchema = z.union([z.object({ folder: z.string().min(1).max(1024) }).strict(), z.object({ git: gitSchema }).strict()]);
const runtimeSchema = z.enum(['claude', 'codex']);
const lookSchema = z.object({ source: sourceSchema, runtime: runtimeSchema.optional() }).strict();
const installSchema = z.object({ source: sourceSchema, runtime: runtimeSchema, level: z.enum(['user', 'project']), projectId: z.string().min(1).max(160).optional(), name: z.string().min(1).max(128).optional(), replace: z.boolean().optional() }).strict();
const removeSchema = z.object({ id: idSchema }).strict();
const hoursSchema = z.number().int().min(1).max(ASSISTANT_MAX_HOURS);
const issueSchema = z.object({ name: z.string().min(1).max(120), scopes: z.array(z.string().max(40)).min(1).max(40), hours: hoursSchema }).strict();
const rotateSchema = z.object({ id: idSchema, hours: hoursSchema }).strict();
const revokeSchema = z.object({ id: idSchema, confirm: z.string().max(200) }).strict();
const feedSchema = z.object({ name: z.string().min(1).max(120), url: z.string().min(1).max(1000), kind: z.enum(['feed', 'page']).optional(), match: z.string().max(200).optional() }).strict();

export function registerConnectionRoutes(api: Hono, ctx: AppContext): void {
  const wrap = connectionsWrap(ctx);
  /** A skill is recorded as its tool has it before its first change; one its tool loads for every session cannot be switched here. */
  const changeable = (id: string, by: string) => {
    // an assistant's switch and "who it is on for" (4b.3) decided nothing; since 4b.5 what it may do is its level, set by the
    // owner in the trust model (POST /api/trust/connections/assistant), so neither is offered and both are refused here,
    // whether the MCP gateway module is on or off (5.2)
    if (id.startsWith('assistant:')) throw coded('What an assistant may do is its level (off, read, or read and act), set in its row in Connections; its switch and who it is on for decided nothing and are no longer offered.', 'UNSUPPORTED');
    if (!id.startsWith('skill:')) return;
    ctx.skills.ensureRecorded(id, by);
    const row = ctx.skills.rows().find((r) => r.id === id);
    if (row && !row.can.toggle) throw coded(row.note ?? 'This skill cannot be chosen per session: install and remove are what apply to it.', 'UNSUPPORTED');
  };
  api.get('/connections', wrap(() => connectionsReport(ctx)));
  api.post('/connections/on', wrap(async (c) => {
    const { id, on } = await body(c, onSchema), by = connectionBy(c);
    // a feed is read or not as data/config.json says, so turning it on or off is a config change with its backup (4b.4)
    if (id.startsWith('source:feed:')) return ctx.feeds.setOn(id, on, by);
    changeable(id, by);
    return ctx.connections.setOn(id, on, by);
  }, true));
  api.post('/connections/scope', wrap(async (c) => {
    const input = await body(c, scopeSchema), scope = readScope(input.scope), by = connectionBy(c);
    if (!scope) throw coded('"scope" must say everyone (true or false) and may name agents, teams and projects by id.', 'BAD_REQUEST');
    if (input.id.startsWith('source:feed:')) throw coded(FEED_SCOPE_NOTE, 'UNSUPPORTED');
    changeable(input.id, by);
    return ctx.connections.setScope(input.id, scope, by);
  }, true));
  // Skills (upgrade plan 4b.2). The look reads (a git address is fetched into a temporary folder and deleted), but it
  // starts git and uses the network, so it is confirmed like a change. Install and remove are real actions.
  api.post('/connections/skills/look', wrap(async (c) => { const input = await body(c, lookSchema); return ctx.skills.look(input.source, input.runtime); }, true));
  api.post('/connections/skills/install', wrap(async (c) => ctx.skills.install(await body(c, installSchema), connectionBy(c)), true));
  api.post('/connections/skills/remove', wrap(async (c) => ctx.skills.remove((await body(c, removeSchema)).id, connectionBy(c)), true));
  // Assistants (upgrade plan 4b.3): the MCP gateway module's routes since 5.2 (registerAssistantRoutes, platform/mcp-module.ts)
  // Feeds (upgrade plan 4b.4): real actions, each a change to data/config.json made through the config writer
  api.post('/connections/sources/reader', wrap(async (c) => ctx.feeds.setReader((await body(c, z.object({ enabled: z.boolean() }).strict())).enabled), true));
  api.post('/connections/sources/add', wrap(async (c) => ctx.feeds.add(await body(c, feedSchema), connectionBy(c)), true));
  api.post('/connections/sources/remove', wrap(async (c) => ctx.feeds.remove((await body(c, removeSchema)).id, connectionBy(c)), true));
}

/** Assistants (upgrade plan 4b.3), the MCP gateway module's (5.2). Issue and rotate answer the token once: never cached,
 * never in any other answer. The service is read at each request, so registering them touches nothing. */
export function registerAssistantRoutes(api: Hono, ctx: AppContext): void {
  const wrap = connectionsWrap(ctx);
  const assistants = () => { if (!ctx.assistants) throw ctx.modules.offError('mcp-gateway'); return ctx.assistants; };
  api.post('/connections/assistants/issue', wrap(async (c) => { const input = await body(c, issueSchema), key = assistants().issue(input, connectionBy(c)); c.header('cache-control', 'no-store'); return key; }, true));
  api.post('/connections/assistants/rotate', wrap(async (c) => { const input = await body(c, rotateSchema), key = assistants().rotate(input.id, input.hours, connectionBy(c)); c.header('cache-control', 'no-store'); return key; }, true));
  api.post('/connections/assistants/revoke', wrap(async (c) => { const input = await body(c, revokeSchema); return assistants().revoke(input.id, input.confirm, connectionBy(c)); }, true));
}
