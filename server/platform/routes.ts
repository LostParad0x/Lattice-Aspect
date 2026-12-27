import { createHash } from 'node:crypto';
import type { Context, Hono } from 'hono';
import type { AppContext } from '../app.js';
import { coded, fail } from '../lib/http.js';
import { usageParticipants } from './usage-evidence.js';
import { isAppPage, READ_PAGE_ONLY, trustedOrigin } from '../app.js';
import { writeConfigSwitch } from '../config/file.js';
import type { StoredSignInReport } from '../../shared/usage-signin.js';
import { createToolRegistry, type ToolCaller } from '../tools/index.js';
import { claudeStatusLineSetup, connectedUsage, installUsage } from './usage.js';
import { codexAccountUsage, type CodexAccountUsage } from './codex-account-usage.js';
import { UsageHistory, observeUsage, usageSwitchOn } from './usage-history.js';
import { TokenUsage } from './usage-tokens.js';
import { claudeStatusLineFile, readClaudeStatusLine } from '../orchestration/usage.js';
import { codexRoute } from '../agents/managed/codex-policy.js';
import type { UsageReport } from '../../shared/orchestration.js';
import { LocalUsage } from './local-usage.js';
import { localServers } from '../local/routes.js';
import { mcpReadiness } from './mcp-readiness.js';
import { registerMcpInbox } from './mcp-inbox.js';
import { registerMcpAccess } from './mcp-access.js';
import { registerMcpVault } from './mcp-vault.js';
import { registerMcpEvents } from './mcp-events.js';
import { registerMcpIssues } from './mcp-issues.js';
import { defaultPlaces, detectAgents, scanAgents, setupMcp, type Places } from './agent-detect.js';
import { body } from '../lib/http.js';
import { z } from 'zod/v3';
import { sameKey } from '../lib/page-key.js';

/** Where agent detection looks, per service; a test sets a stand-in machine here before the first request. */
export const agentPlaces = new WeakMap<AppContext, Places>();
const signInSwitch = z.object({ provider: z.enum(['claude', 'codex', 'grok', 'antigravity']), on: z.boolean() }).strict();
const mcpSetup = z.object({ tools: z.array(z.string().max(40)).min(1).max(20), hours: z.number().int().min(1).max(720), write: z.boolean() }).strict();

/**
 * The unified platform's read models (ORION mission, 2026-10-24; docs/AGENTIC-OS-UNIFIED-PLATFORM-ROADMAP.md): usage by
 * crew member as the providers reported it, Cursor's surfaces and cloud agents (cloud reads only when the owner turns
 * them on), the shared tool catalog with its read-only tools, and the remote agents' MCP readiness. Served on both
 * listeners like every other route, so the iPad sees what the PC sees. Nothing here starts, sends or connects anything.
 * One POST runs a read-only tool for the person at the page; the other sets an agent up for the MCP gateway when they
 * ask (agent-detect.ts): a read-only credential, and the agent's own config written only on their click.
 */
const services = new WeakMap<AppContext, { tools: ReturnType<typeof createToolRegistry> }>();
/** One Codex account poller per service, shared by both listeners (codex-account-usage.ts; off until the owner’s OK). */
const codexAccounts = new WeakMap<AppContext, CodexAccountUsage>();
/** The usage history for a context made without one (createContext makes ctx.usageHistory). */
const histories = new WeakMap<AppContext, UsageHistory>();
/** The token roll-up for a context made without one (createContext makes ctx.tokenUsage). */
const tokenStores = new WeakMap<AppContext, TokenUsage>();

export function registerPlatformRoutes(api: Hono, ctx: AppContext): void {
  const { orchestration } = ctx;
  // one of each per service, shared by both listeners: the Cursor cache and its 401/429 stops, and the tool audit
  let shared = services.get(ctx);
  if (!shared) services.set(ctx, (shared = { tools: createToolRegistry({ files: ctx.files, projects: () => ctx.store.state.projects }) }));
  const { tools } = shared;
  const wrap = (fn: (c: Context) => unknown) => async (c: Context) => {
    try {
      return c.json(await fn(c));
    } catch (error) {
      return fail(c, error);
    }
  };
  /** Built from what the server knows about the request, never from its body: the page's person may read. */
  const caller = (c: Context): ToolCaller => {
    const device = c.get('listener')?.device;
    return { kind: 'user', id: device ? `device:${device.id}` : 'local-ui', granted: ['read'] };
  };

  const signInReport = (): StoredSignInReport => ({ ...(ctx.signInUsage?.report() ?? { checkedAt: new Date().toISOString(), providers: [] }), ...(ctx.config.providers.cursorBinary || ctx.config.usage?.removedCursorSetting || ctx.config.usage?.storedSignIn.cursor ? { removedCursorSetting: true } : {}) });
  const places = () => { let pl = agentPlaces.get(ctx); if (!pl) agentPlaces.set(ctx, (pl = defaultPlaces())); return pl; };

  // the providers' readings: the status bar asks every minute, so no agent list or CLI is run for it, and the detection a
  // shared install needs only looks for folders and PATH entries
  // Local (WP11, 2026-11-04): its row is the model server's own report, added when Local is set up or in use
  // Local · Strata and Local · Hermes rows (WP11b, 2026-11-04): each shown when set up or when an agent of it exists
  // only while the Local models module is on (upgrade plan 5.2): off, the rows are left out and no model server is asked
  const localOn = ctx.modules.on('local-models');
  const local = new LocalUsage(() => ctx.config.local, () => !!ctx.agents.managed?.list().some(s => s.provider === 'local' && s.config.localRuntime !== 'hermes'), process.env, { dataDir: ctx.config.dataDir, inUse: () => !!ctx.agents.managed?.list().some(s => s.provider === 'local' && s.config.localRuntime === 'hermes') }, localOn ? localServers(ctx) : undefined);
  let codexAccount = codexAccounts.get(ctx);
  if (!codexAccount) codexAccounts.set(ctx, (codexAccount = codexAccountUsage(ctx.config, () => ctx.providers.resolve('codex'))));
  const account = codexAccount;
  orchestration.codexAccount = () => account.reading();
  // the usage history (upgrade plan 3.5): each read of the row offers its readings, and what crossed 80% or 95% is noticed
  let history = ctx.usageHistory ?? histories.get(ctx);
  if (!history) histories.set(ctx, (history = new UsageHistory(ctx.config.dataDir)));
  const kept = history;
  const observed = <T extends Pick<UsageReport, 'providers'>>(report: T): T => (observeUsage(kept, report.providers, ctx.notifications), report);
  const localRow: typeof local.withRow = (r) => (localOn ? local.withRow(r) : Promise.resolve(r));
  const localAgent: typeof local.withAgent = (r) => (localOn ? local.withAgent(r) : Promise.resolve(r));
  // a poll of the row may start one Codex account read in the background, when the flag is on and one is due
  api.get('/platform/usage', wrap(() => (account.poll(), localRow(installUsage(observed(orchestration.providerUsage()), () => detectAgents(places()), ctx.config.remoteAgents, Date.now())))));
  // the statusLine entry to paste into Claude's own settings, and whether its file has been written (nothing is edited)
  api.get('/platform/usage/claude-statusline', wrap(() => claudeStatusLineSetup(ctx.config.appRoot, ctx.config.dataDir)));
  // the same readings by connected agent, for the navigation's Pinned section: detection starts nothing either
  api.get('/platform/usage/connected', wrap(() => localAgent(connectedUsage(observed(orchestration.providerUsage()), detectAgents(places()), ctx.config.remoteAgents, Date.now()))));
  // read-only: the kept readings (?days=0 to 60, default 60; 0 for none), each window's pace, and how to switch on a
  // reading that is off when a provider has no current one (none while its live sign-in reading is switched on)
  // read-only: token activity (2026-11-19, usage-tokens.ts), the daily counts of the last 7, 30 or 90 days by runtime
  // and which runtimes' usage field names a real turn has shown; counts only, nothing priced
  let tokens = ctx.tokenUsage ?? tokenStores.get(ctx);
  if (!tokens) tokenStores.set(ctx, (tokens = new TokenUsage(ctx.config.dataDir)));
  const tokenStore = tokens;
  api.get('/platform/usage/tokens', wrap((c) => tokenStore.report(Number(c.req.query('days') ?? '30'))));
  // The aggregate reports are shared with other surfaces. Attribution stays on the owner's local page.
  api.get('/platform/usage/analytics', wrap(async (c) => {
    if (c.get('listener')?.door || !isAppPage(c, ctx)) throw coded(READ_PAGE_ONLY, 'FORBIDDEN');
    c.header('Cache-Control', 'no-store');
    const source = {
      projects: ctx.store.state.projects, recorded: ctx.store.state.sessions,
      sessions: ctx.agents.managed?.all(), participants: usageParticipants(ctx.rooms.teams),
    };
    const [external, agy] = await Promise.all([ctx.tokenSessions?.openCode?.(source), ctx.tokenSessions?.antigravity?.()]);
    const result = tokenStore.analytics(source, external, agy);
    result.devices = Object.fromEntries((ctx.config.local?.endpoints ?? []).flatMap(e => e.gpu ? [[e.id, e.gpu]] : []));
    if (ctx.nativeHosts?.flags.compute && ctx.nativeHosts.computeManager) {
      try { result.remote = ctx.nativeHosts.computeManager.recordedUsage(); }
      catch { result.meterError = true; }
    }
    // Only the poll timestamp is volatile. Day, attribution, indexing, prices and meters all participate.
    const revision = createHash('sha256').update(JSON.stringify({ ...result, report: { ...result.report, checkedAt: undefined } })).digest('hex');
    if (c.req.header('X-Usage-Revision') === revision) return { unchanged: true };
    return { ...result, revision };
  }));
  api.get('/platform/usage/history', wrap((c) => {
    const { providers } = observed(orchestration.providerUsage());
    const asked = Number(c.req.query('days') ?? '60');
    const p = ctx.config.providers;
    const switchOn = usageSwitchOn({ appRoot: ctx.config.appRoot, releaseInstall: ctx.config.releaseInstall, dataDir: ctx.config.dataDir, statusLineSeen: !!readClaudeStatusLine(claudeStatusLineFile(ctx.config.dataDir)), codexAccountUsage: p.codexAccountUsage, codexRouteApproved: codexRoute(p.codexManagedRoute), signIn: ctx.config.usage?.storedSignIn }, providers);
    return kept.report(providers, { days: Number.isFinite(asked) ? Math.round(asked) : 60, switchOn });
  }));
  // live usage through each tool's own sign-in (upgrade plan, 2026-11-10; platform/signin/): each provider's switch, how
  // its last ask went and what turning it on does. Changing a switch is a real action: the page key (originGuard), the
  // app's own Origin and this start's approval token, like every confirmation. It writes data/config.json's one key and
  // asks nothing by itself; the scheduler asks at its next tick.
  api.get('/platform/usage/signin', wrap(() => signInReport()));
  api.post('/platform/usage/signin', wrap(async (c) => {
    if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
    const input = await body(c, signInSwitch);
    // a config.json that cannot be read as settings is never overwritten: the refusal says why, as a conflict
    try { writeConfigSwitch(ctx.config.dataDir, ['usage', 'storedSignIn', input.provider], input.on); } catch (error) { throw coded((error as Error).message, 'CONFLICT'); }
    const usage = ctx.config.usage ?? (ctx.config.usage = { storedSignIn: { claude: false, codex: false, grok: false, cursor: false, antigravity: false } });
    usage.storedSignIn[input.provider] = input.on;
    ctx.signInUsage?.changed(input.provider);
    return signInReport();
  }));
  api.get('/platform/tools', wrap(() => tools.catalog()));
  api.post('/platform/tools/:id/invoke', wrap(async (c) => {
    const raw = await c.req.json().catch(() => undefined);
    return tools.invoke(c.req.param('id') ?? '', (raw as { input?: unknown } | undefined)?.input, caller(c), c.req.raw.signal);
  }));
  // agents on this computer: install folders and PATH only, and whether the gateway answers on its loopback port (not
  // asked while the MCP gateway module is off, upgrade plan 5.2)
  api.get('/platform/agents/detected', wrap(() => (ctx.modules.on('mcp-gateway') ? scanAgents(places()) : scanAgents(places(), async () => false))));
  // the MCP gateway's routes (its readiness, setting an agent up for it, and everything under /platform/mcp/) are the MCP
  // gateway module's since upgrade plan 5.2: registerGatewayRoutes below, registered by platform/mcp-module.ts
}

/** The MCP gateway module's routes (upgrade plan 5.2, platform/mcp-module.ts): only while it is on; off, each says so. */
export function registerGatewayRoutes(api: Hono, ctx: AppContext): void {
  const wrap = (fn: (c: Context) => unknown) => async (c: Context) => {
    try {
      return c.json(await fn(c));
    } catch (error) {
      return fail(c, error);
    }
  };
  const places = () => { let pl = agentPlaces.get(ctx); if (!pl) agentPlaces.set(ctx, (pl = defaultPlaces())); return pl; };
  // static: the gateway is its own process and is never probed from here
  api.get('/platform/mcp-readiness', wrap(() => mcpReadiness({ agents: ctx.config.remoteAgents, owner: ctx.config.ownerName })));
  // the person at the page sets one agent up: a read-only credential, and its config written only when asked. It issues a
  // gateway key, so it is confirmed like every other action that issues one (upgrade plan 4b.3, a security review's
  // finding): the page key as every change, the app's own Origin and this start's approval token
  api.post('/platform/agents/:id/mcp-setup', wrap(async (c) => {
    if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
    return setupMcp(places(), c.req.param('id') ?? '', await body(c, mcpSetup));
  }));
  // messages from Aura and Nova through the gateway (the owner’s rule 2 exception, 2026-10-25)
  registerMcpInbox(api, ctx);
  registerMcpAccess(api, ctx);
  registerMcpVault(api, ctx);
  registerMcpEvents(api, ctx);
  // Issues and Releases' tools and events for assistants (package D)
  registerMcpIssues(api, ctx);
}
