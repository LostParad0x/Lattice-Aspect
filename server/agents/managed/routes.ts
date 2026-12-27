import type { Context, Hono } from 'hono';
import { addNebulaRules, nebulaRules } from './antigravity-settings.js';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod/v3';
import type { AppContext } from '../../app.js';
import { trustedOrigin } from '../../app.js';
import { body, coded, fail } from '../../lib/http.js';
import { accountRoutes, chooseAccountRoute } from './account-routes.js';
import { managedDraft } from '../../drafts/managed.js';
import { sendManaged } from './send.js';
import { registerSecondSessionRoutes } from './second-session.js';
import { MAX_MCP, MCP_EVERY, mcpNameValid, permissionOptions } from '../../../shared/access.js';
import { AGENT_TOOL_GRANTS, MAX_GRANTS, type AgentToolGrant } from '../../../shared/tools.js';
import { ATTACHMENT_ID_RE, ATTACHMENT_LIMITS, type AttachmentInfo } from '../../../shared/attachments.js';
import { ownerOf } from '../../trust/service.js';
import { sameKey } from '../../lib/page-key.js';
import { CarryOn } from '../../orchestration/carry-on.js';
import { BODY_MAX } from '../../orchestration/handoff.js';
import { runtimeDetector } from './runtime-detection.js';
import { managedAvailability } from './runtime-availability.js';
import { RUNTIME_KEYS, type RuntimeKey } from '../../../shared/runtimes.js';
import type { ManagedSnapshot } from '../../../shared/unified.js';
import { COMPONENT_ACTION_RE, COMPONENT_OPTION_MAX, COMPONENT_EVIDENCE_PER_RECORD, COMPONENT_ID_RE, INTERACTION_ID_RE } from '../../../shared/components.js';
import { exportSqliteAgentsToLegacyStateJson } from '../registry-export.js';
import { buildAgentsStorageStatus } from './sqlite-store.js';
const hex32 = z.string().regex(/^[a-f0-9]{32}$/);
/** The most a component reply's value may be, serialized (2026-11-25): a question's answer is far below it. */
export const REPLY_VALUE_BYTES = 4_000;
/** The most a press's body may be (Phase 2, 2026-11-25): its revision, its press and its action's name, nothing else. */
export const ACT_BODY_BYTES = 1_024;

// tools: development tools for Codex Project Restricted (contract 2). The contract is stamped by the service: a value
// echoed back by the page is accepted and replaced, never trusted. role, network, domains, locations and approvals: the
// unified permissions (contract 3, 2026-10-11), validated by the service against what the runtime can enforce here.
// mcp: MCP servers from the user's own configuration, by name (contract 4, 2026-10-13), checked against that configuration;
// mcpRead: those held to reading (contract 7, upgrade plan 4b.5).
// grants: extra native tool groups (contract 5, 2026-10-30, shared/tools.ts), checked against what the runtime offers.
export const configSchema = z.object({ model: z.string().trim().min(1).max(200), effort: z.string().min(1).max(30).optional(), policy: z.enum(['review', 'workspace']), access: z.enum(['standard', 'restricted']).optional(), tools: z.array(z.enum(['node', 'git'])).max(2).optional(), accessContract: z.number().int().min(0).max(1000).optional(), trustRuntime: z.literal(true),
  role: z.enum(['review', 'edit', 'test', 'coordinate']).optional(), network: z.enum(['off', 'ask', 'on']).optional(), domains: z.array(z.string().trim().min(3).max(253)).max(20).optional(), locations: z.array(z.object({ path: z.string().trim().min(3).max(400), write: z.boolean() }).strict()).max(6).optional(), approvals: z.enum(['ask', 'scoped', 'trusted']).optional(),
  mcp: z.array(z.string().max(64).refine((n) => mcpNameValid(n) || n === MCP_EVERY, 'Not a usable MCP server name.')).max(MAX_MCP).optional(),
  // mcpRead (upgrade plan 4b.5, contract 7): servers held to reading, by name; mcp may be ["*"], every server
  mcpRead: z.array(z.string().max(64).refine(mcpNameValid, 'Not a usable MCP server name.')).max(MAX_MCP).optional(),
  grants: z.array(z.enum(AGENT_TOOL_GRANTS as [AgentToolGrant, ...AgentToolGrant[]])).max(MAX_GRANTS).optional(),
  // Local's sub-runtime (WP11b, 2026-11-04, shared/local-runtimes.ts): absent is Strata
  localRuntime: z.enum(['strata', 'hermes']).optional(),
  // Local · Strata's model server by id (WP11c, 2026-11-04, server/local/endpoints.ts): absent is the first endpoint
  localEndpoint: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional(),
  // Local · Strata in Standard Local (2026-11-11, shared/strata-tools.ts): the longest one command may run, minutes, 0 none
  commandMinutes: z.number().int().min(0).max(1440).optional() }).strict();
const refSchema = z.object({ kind: z.enum(['file', 'note', 'task']), root: z.string().max(200).optional(), path: z.string().max(1024).optional(), id: z.string().max(200).optional(), reason: z.string().min(1).max(300) }).strict();
const keySchema = z.string().min(8).max(180);

/**
 * A conversation's snapshot as the page reads it (package G, 2026-11-13): each action without its context manifest, which
 * nothing on the page reads (the Context view asks GET /managed/actions/:action/context for one turn's, which reads the stored
 * action). The page fetches the snapshot at every poll and after every change the stream reports, with the last 100
 * actions; a send of a conversation with context carried a copy of its manifest (every entry with its reason and versions).
 * Everything else is as snapshot() returns it: the text of every send (retryableHold compares a held send's text with
 * newer ones, delivered or not), the evidence (the Changes view shows it), the requests, the custody.
 */
export function pageSnapshot(snapshot: ManagedSnapshot): ManagedSnapshot {
  return { ...snapshot, actions: snapshot.actions.map(a => (a.contextManifest ? (({ contextManifest: _manifest, ...rest }) => rest)(a) : a)) };
}

/** All control mutations use the existing per-boot approval token and an exact app Origin. */
export function registerManagedRoutes(api: Hono, ctx: AppContext) {
  const managed = ctx.agents.managed!;
  const carryOn = new CarryOn({ config: ctx.config, store: ctx.store, agents: ctx.agents, managed, orchestration: ctx.orchestration, detection: () => runtimeDetector(ctx).read(), ...(ctx.worktrees ? { worktrees: ctx.worktrees } : {}), teamMembers: () => new Set((ctx.rooms?.teams.members() ?? []).map((m) => m.sessionId)) });
  api.use('/managed/*', bodyLimit({ maxSize: 128 * 1024, onError: (c) => c.json({ error: 'This request is too large. The limit is 128 KiB.', code: 'TOO_LARGE' }, 413) }));
  const wrap = (fn: (c: Context) => unknown, mutate = false) => async (c: Context) => {
    try {
      if (mutate && (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken))) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
      const out = await fn(c);
      return out instanceof Response ? out : c.json(out);
    } catch (error) { return fail(c, error); }
  };
  const id = (c: Context) => { const value = c.req.param('id') ?? ''; if (!/^[a-f0-9]{32}$/.test(value)) throw coded('Choose a conversation from the list and try again.', 'BAD_REQUEST'); return value; };
  // the draft's attachments (2026-11-07): the ones waiting unsent in the store, so a reload keeps the composer's chips
  const draft = (sessionId: string) => {
    const value = managedDraft(ctx.drafts, managed.get(sessionId).key);
    let attachments: AttachmentInfo[] = [];
    try { attachments = ctx.attachments?.pending('managed', sessionId) ?? []; } catch { attachments = []; }
    return attachments.length ? { ...value, attachments } : value;
  };
  const storageStatus = () => {
    const store = ctx.orchestration.store;
    return buildAgentsStorageStatus(store.getAuthoritySummary(), store.readOnlyReason, store.identityHolds);
  };
  api.get('/managed/storage-status', wrap(() => ({ readOnly: ctx.orchestration.store.readOnlyReason ?? null, storage: storageStatus() })));
  api.post('/managed/export-sqlite', wrap(async c => {
    const intent = await c.req.json().catch(() => undefined);
    if (intent?.liveRollback !== true) throw coded('Confirm rollback to the legacy JSON store before changing authority.', 'CONFLICT');
    const authority = ctx.orchestration.store.getAuthoritySummary();
    if (authority.authoritativeStore === 'legacy-json') {
      throw coded('Managed agents and sessions are currently authoritative in orchestration/state.json; refusing SQLite export so legacy sessions and operational state are not overwritten.', 'CONFLICT');
    }
    if (authority.authoritativeStore === 'sqlite') {
      throw coded('SQLite persistent-agent authority is active in this running process; restart with LATTICE_NATIVE_AGENTS_SQLITE=off (refused-rollback mode) before exporting to orchestration/state.json so no live SQLite writer competes with rollback.', 'CONFLICT');
    }
    if (authority.authoritativeStore !== 'refused-rollback') {
      throw coded('Refusing SQLite agent export outside guarded refused-rollback mode.', 'CONFLICT');
    }
    const db = ctx.nativeHosts?.persistence?.isOpen ? ctx.nativeHosts.persistence.db : undefined;
    const exported = exportSqliteAgentsToLegacyStateJson(ctx.config.dataDir, { liveRollback: true, ...(db ? { db } : {}) });
    const reloaded = ctx.orchestration.store.reloadAfterSqliteExport();
    if (reloaded) {
      ctx.agentRegistryShadow?.invalidateReadCache();
      managed.notifyStateReloaded();
    }
    return {
      ok: true,
      reloaded,
      export: exported,
      readOnly: ctx.orchestration.store.readOnlyReason ?? null,
      storage: storageStatus(),
    };
  }, true));
  api.get('/managed/status', wrap(() => {
    const setup: Record<string, string> = {};
    const availability = managedAvailability(ctx, (p) => {
      const view = managed.activationView(p);
      if (view.setup) setup[p] = view.setup;
      return view.message;
    });
    const sessions = ctx.agentRegistryShadow ? ctx.agentRegistryShadow.projectSessions(managed.list()) : managed.list();
    return { sessions: sessions.map((s) => managed.withHeld(s)), availability, setup };
  }));
  const claudeStatus = () => runtimeDetector(ctx).lastKnownRuntime('claude');
  api.get('/managed/account-routes', wrap(() => accountRoutes(ctx.config, process.env, claudeStatus())));
  api.put('/managed/account-routes/:provider', wrap(async (c) => {
    const provider = c.req.param('provider');
    if (provider !== 'claude' && provider !== 'codex') throw coded('Only Claude and Codex run on a chosen account.', 'BAD_REQUEST');
    const { choice } = await body(c, z.object({ choice: z.string().min(1).max(40).nullable() }).strict());
    // The wrapper verified this is the current page before this one-time probe. GET remains cached-only; a subscription
    // choice is rechecked from Claude Code itself immediately before its provider-approved route is written.
    if (provider === 'claude' && choice === 'subscription' && !accountRoutes(ctx.config, process.env, claudeStatus()).claude.current?.fixed) {
      const fresh = await runtimeDetector(ctx).checkRuntime('claude');
      chooseAccountRoute(ctx.config, provider, choice, process.env, fresh);
      managed.forgetCatalog(provider);
      return accountRoutes(ctx.config, process.env, fresh);
    }
    chooseAccountRoute(ctx.config, provider, choice, process.env, claudeStatus());
    managed.forgetCatalog(provider);
    return accountRoutes(ctx.config, process.env, claudeStatus());
  }, true));
  api.post('/managed/custody/retry-persistence', wrap(() => managed.retryCustodyPersistence(), true));
  api.get('/managed/custody/legacy', wrap(() => ({ records: managed.custody.unresolved().filter(r => r.origin === 'legacy' || r.origin === 'recovery'), activeIds: ctx.providers.runner.running().map(t => t.id), recoveryAvailable: managed.custody.recoveryAvailable(), unavailable: managed.custody.unavailable })));
  const legacyCustody = z.object({ actionId: z.string().regex(/^(?:turn_[a-z0-9_-]+|recovery_[0-9a-f-]{36})$/i), revision: z.number().int().positive() });
  // The standalone custody controls send the record id. Never allow them to address a live managed session.
  const standaloneCustody = (id: string, revision: number) => {
    const record = managed.custody.get(id);
    if (!record || (record.origin !== 'legacy' && record.origin !== 'recovery')) throw coded('This record doesn’t belong to a program running on its own.', 'BAD_REQUEST');
    return managed.custody.exact(id, record.actionId, revision);
  };
  api.post('/managed/custody/legacy/inspect', wrap(async c => {
    const input = await body(c, legacyCustody.strict());
    const record = standaloneCustody(input.actionId, input.revision);
    return managed.custody.inspect(record.sessionId, record.actionId, input.revision);
  }, true));
  api.post('/managed/custody/legacy/attest', wrap(async c => {
    const input = await body(c, legacyCustody.extend({ note: z.string().min(10).max(1000), acceptUncertainty: z.literal(true) }).strict());
    const record = standaloneCustody(input.actionId, input.revision);
    if (ctx.providers.runner.running().some(t => t.id === record.actionId)) throw coded('The original program is still running. Stop it and wait for the app to see it exit before confirming whether the programs it started have stopped.', 'CONFLICT');
    return managed.custody.attest(record.sessionId, record.actionId, input.revision, input.note, true);
  }, true));
  const runtime = z.enum(['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local']);
  api.get('/managed/catalog/:provider', wrap((c) => managed.catalog(runtime.parse(c.req.param('provider')))));
  api.post('/managed/catalog/:provider/refresh', wrap((c) => managed.catalog(runtime.parse(c.req.param('provider')), true), true));
  // Filesystem access modes each runtime can enforce here; Codex Project Restricted is measured by a marker-file self-test
  // (rerun with ?check=1). Reading this never starts an agent.
  api.get('/managed/tool-backends/:provider', wrap(async (c) => ({ backends: await managed.toolBackends(runtime.parse(c.req.param('provider')), c.req.query('check') === '1') })));
  api.get('/managed/access/:provider', wrap(async (c) => {
    const provider = runtime.parse(c.req.param('provider')), modes = await managed.accessModes(provider, c.req.query('check') === '1');
    // The unified permission choices (2026-10-11) for each filesystem mode, from the same rules the service enforces.
    return { modes, options: Object.fromEntries((['restricted', 'standard'] as const).map(m => [m, permissionOptions(provider, m, modes.find(x => x.mode === m))])) };
  }));
  // MCP servers the user's own Claude or Codex configuration defines (2026-10-13): names and non-secret facts only (no
  // arguments, environment or headers). Reading this starts nothing and connects to nothing.
  // ?localRuntime=strata (2026-11-11): Local · Strata's, the servers of the Claude, Codex and Gemini configurations
  api.get('/managed/mcp/:provider', wrap((c) => ({ servers: managed.mcpServers(runtime.parse(c.req.param('provider')), c.req.query('localRuntime') === 'strata' ? 'strata' : undefined) })));
  // Nebula's deny rules (the owner, 2026-10-25, option 1): their state in his agy settings, and adding them when he asks from
  // the permissions editor. Adding keeps every other setting and saves a copy of the file first; it starts nothing.
  api.get('/managed/antigravity/rules', wrap(() => nebulaRules()));
  api.post('/managed/antigravity/rules', wrap(() => addNebulaRules(), true));
  // Network grants and requests (2026-10-11): an agent's grants, requests and audit; a grant from the user for a scope;
  // revoking a grant; deciding an agent's request. All decided here, never by an agent.
  api.get('/managed/sessions/:id/network', wrap((c) => managed.network(id(c))));
  api.post('/managed/sessions/:id/network/grant', wrap(async (c) => managed.grantNetwork(id(c), await body(c, z.object({ scope: z.enum(['task', 'run', 'agent']), teamId: hex32.optional(), taskId: z.string().regex(/^t[a-f0-9]{8}$/).optional(), runId: z.string().regex(/^r[a-f0-9]{8}$/).optional(), reason: z.string().max(400).optional() }).strict())), true));
  api.post('/managed/network/grants/:grant/revoke', wrap(async (c) => { const g = ctx.grants.revoke(z.string().regex(/^ng[a-f0-9]{10}$/).parse(c.req.param('grant'))); return managed.network(g.sessionId); }, true));
  api.get('/managed/network/requests', wrap(() => ({ requests: ctx.grants.pending() })));
  api.post('/managed/network/requests/:request', wrap(async (c) => {
    const input = await body(c, z.object({ allow: z.boolean(), scope: z.enum(['action', 'task', 'run', 'agent']).optional() }).strict());
    const out = ctx.grants.decide(z.string().regex(/^nr[a-f0-9]{10}$/).parse(c.req.param('request')), input.allow ? { allow: true, scope: input.scope ?? 'action' } : { allow: false });
    return { ...out, network: managed.network(out.request.sessionId) };
  }, true));
  // isolate: the conversation works in its own agent worktree of the project (created once per team key and handle).
  api.post('/managed/sessions', wrap(async (c) => {
    const input = await body(c, z.object({ idempotencyKey: keySchema, provider: runtime, title: z.string().max(160).optional(), projectId: z.string().max(200).optional(), config: configSchema, isolate: z.object({ team: z.string().min(8).max(180), handle: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/) }).strict().optional() }).strict());
    const { isolate, ...rest } = input;
    if (!isolate) return managed.create(rest);
    const project = ctx.store.state.projects.find((p) => p.id === rest.projectId && !p.archived);
    if (!project?.rootPath || !ctx.worktrees) throw coded('Choose a project folder before giving this agent a separate working copy.', 'BAD_REQUEST');
    const problem = managed.workLocationProblem(project.rootPath);
    if (problem) throw coded(problem, 'FORBIDDEN');
    const wt = await ctx.worktrees.ensure({ projectRoot: project.rootPath, teamKey: isolate.team, handle: isolate.handle });
    return managed.create({ ...rest, workRoot: wt.cwd });
  }, true));
  // Projects whose folder managed agents may not use (packaged app, private data, vault or runtime configuration), with
  // why, so the New team form never offers one as its default (2026-10-25: the owner’s "overlap" error).
  api.get('/managed/work-locations', wrap(() => ({ blocked: Object.fromEntries(ctx.store.state.projects.filter((p) => !p.archived && p.rootPath).map((p) => [p.id, managed.workLocationProblem(p.rootPath!)] as const).filter((e): e is readonly [string, string] => !!e[1])) })));
  api.get('/managed/worktrees', wrap(async (c) => {
    const project = ctx.store.state.projects.find((p) => p.id === c.req.query('projectId') && !p.archived);
    if (!project?.rootPath || !ctx.worktrees) return { ok: false, reason: 'Choose a project with a folder.' };
    const avail = await ctx.worktrees.available(project.rootPath);
    return avail.ok ? { ok: true, root: ctx.worktrees.root } : avail;
  }));
  api.get('/managed/sessions/:id', wrap((c) => {
    const cursor = Number(c.req.query('cursor') ?? 0); if (!Number.isSafeInteger(cursor) || cursor < 0) throw coded('The app couldn’t find that point in the conversation history.', 'BAD_REQUEST');
    const snap = pageSnapshot(managed.snapshot(id(c), cursor));
    return ctx.agentRegistryShadow ? { ...snap, session: ctx.agentRegistryShadow.projectSession(snap.session) } : snap;
  }));
  api.get('/managed/sessions/:id/draft', wrap((c) => draft(id(c))));
  // Carry on when a limit is hit (upgrade plan addition A): the offer reads and starts nothing (the runtimes found here and
  // their sign-in, as System › Runtimes reads them, the usage readings, a draft from the conversation's own record); the
  // hand-over creates the agent the owner set up in the same dialog and prepares the handoff in the outbox, sending nothing
  const runtimeKey = z.enum(RUNTIME_KEYS as unknown as [RuntimeKey, ...RuntimeKey[]]);
  api.get('/managed/sessions/:id/carry-on', wrap((c) => {
    const asked = c.req.query('runtime'), chosen = asked === undefined ? undefined : runtimeKey.safeParse(asked);
    if (chosen && !chosen.success) throw coded('Choose an AI tool from the list.', 'BAD_REQUEST');
    return carryOn.offer(id(c), chosen?.data);
  }));
  api.post('/managed/sessions/:id/carry-on', wrap(async (c) => carryOn.handOver(id(c), await body(c, z.object({ idempotencyKey: keySchema, runtime: runtimeKey, title: z.string().max(160).optional(), config: configSchema, text: z.string().trim().min(1).max(BODY_MAX), objective: z.string().max(500).optional(), tree: z.string().max(200).optional() }).strict())), true));
  api.get('/managed/sessions/:id/evidence', wrap((c) => managed.evidence(id(c))));
  api.get('/managed/sessions/:id/request-history', wrap(c => { const session = managed.get(id(c)); const raw = c.req.query('before'), before = raw === undefined ? undefined : Number(raw); if (before !== undefined && (!Number.isSafeInteger(before) || before < 0)) throw coded('The app couldn’t find that point in the request history.', 'BAD_REQUEST'); return ctx.orchestration.store.managedHistory.requestHistory(session.id, before); }));
  api.get('/managed/actions/:action/context', wrap((c) => managed.contextForAction(c.req.param('action') ?? '')));
  api.get('/managed/actions/:action/restore', wrap(c => {
    const actionId = c.req.param('action'), action = ctx.orchestration.store.state.managed.actions.find(a => a.id === actionId) ?? ctx.orchestration.store.managedHistory.actionById(actionId!);
    if (!action || action.kind !== 'send') throw coded('The app couldn’t find that saved message.', 'NOT_FOUND');
    const dispatch = action.dispatchId ? ctx.orchestration.store.get(action.dispatchId) : undefined;
    if (action.dispatchId && !dispatch) throw coded('The original message is missing from the outbox. Keep the record and read its full history before you write a new handoff.', 'UNAVAILABLE');
    // a held send of the owner's whose text goes back into the draft is no longer retried in place: it would go out twice
    managed.retireHold(action.id);
    return { text: dispatch?.authoredText ?? dispatch?.text ?? action.text ?? '', handoffDispatchId: dispatch?.origin === 'agent-assisted' ? action.dispatchId : undefined };
  }));
  api.put('/managed/sessions/:id/draft', wrap(async (c) => {
    const s = managed.get(id(c)), input = await body(c, z.object({ text: z.string().max(20000), version: z.string().length(64), handoffDispatchId: z.string().max(180).optional(), newUserIntent: z.literal(true).optional() }).strict());
    const current = draft(s.id);
    const provenance = input.text ? input.handoffDispatchId : undefined;
    if (current.handoffDispatchId && input.text && !provenance && !input.newUserIntent) throw coded('This shared draft includes text from a handoff. Open the handoff or save your text as a new message from you. The original source is still on record and hasn’t been applied to your text.', 'CONFLICT');
    const sourceAction = provenance ? ctx.orchestration.store.state.managed.actions.find(a => a.key === `dispatch:${provenance}`) ?? ctx.orchestration.store.managedHistory.action(`dispatch:${provenance}`) : undefined;
    if (provenance && (sourceAction?.sessionId !== s.id || sourceAction.dispatchId !== provenance)) throw coded('The restored handoff is not part of this conversation.', 'BAD_REQUEST');
    if (current.text === input.text && current.handoffDispatchId === provenance) return current;
    if (current.version !== input.version) throw coded('Someone edited this draft in another window. Your text is still here. Reload the shared draft before replacing it.', 'STALE', { current });
    ctx.drafts.put(`conversation:${s.key}`, 'conversation', input.text, provenance ? { handoffDispatchId: provenance } : undefined);
    return draft(s.id);
  }, true));
  api.post('/managed/sessions/:id/send', wrap(async (c) => {
    const s = managed.get(id(c));
    // attachments (2026-11-07): ids of this conversation's unsent attachments (server/attachments); images stay for older pages
    const input = await body(c, z.object({ idempotencyKey: keySchema, text: z.string().trim().min(1).max(20000), draftVersion: z.string().length(64).optional(), images: z.array(z.object({ root: z.string().max(200), path: z.string().max(1024) }).strict()).max(4).optional(), attachments: z.array(z.string().regex(ATTACHMENT_ID_RE)).max(ATTACHMENT_LIMITS.perMessage).optional() }).strict());
    // the page's Send is answered once its message is recorded (send speed, 2026-11-12; send.ts)
    return sendManaged(ctx, s.id, input, { answer: 'recorded' });
  }, true));
  // Start agents before you send (package C, 2026-11-13): the page asks while the owner types in this conversation's
  // composer, and says when it was emptied and left. Guarded like every change (the page's Origin and approval token); the
  // service refuses to start anything when the setting is off, whatever the page asks, and sends nothing either way.
  // Interactive components (2026-11-25, docs/COMPONENTS.md): read a conversation's, one of them, and the person's reply.
  // No route makes one: only an agent's show_question does, for its own conversation. The reply is guarded as Send is (the
  // page's Origin and this start's approval token, beside the page key the guard before every route checks), so an agent's
  // tool credentials (the tool bridge's secret) reach none of it; it goes as the person's own message through send().
  const componentId = (c: Context) => { const value = c.req.param('component') ?? ''; if (!COMPONENT_ID_RE.test(value)) throw coded('Choose an item from this conversation.', 'BAD_REQUEST'); return value; };
  api.get('/managed/sessions/:id/components', wrap((c) => { const before = c.req.query('before'); if (before !== undefined && !COMPONENT_ID_RE.test(before)) throw coded('The app couldn’t find that point in the item’s history.', 'BAD_REQUEST'); return managed.components(id(c), before); }));
  api.get('/managed/sessions/:id/components/:component', wrap((c) => managed.component(id(c), componentId(c))));
  api.post('/managed/sessions/:id/components/:component/reply', wrap(async (c) => {
    const input = await body(c, z.object({ rev: z.number().int().min(1), interactionId: z.string().regex(INTERACTION_ID_RE), reply: z.string().min(1).max(40), value: z.unknown() }).strict());
    let size = Infinity; try { size = Buffer.byteLength(JSON.stringify(input.value ?? null)); } catch { /* not serializable: over the cap */ }
    if (size > REPLY_VALUE_BYTES) throw coded(`Keep each reply to ${REPLY_VALUE_BYTES} bytes or fewer.`, 'TOO_LARGE');
    return managed.replyComponent(id(c), componentId(c), input);
  }, true));
  // Phase 2 (2026-11-25): the person's press of a component's action, guarded as the reply is. The body names the revision,
  // the press and the action, nothing else (strict, 1 KB): every argument the action uses is read from the record. Where it
  // came from (the PC, or the remote door) is read from the listener, never the body. The evidence a record keeps is read
  // only through it, for that conversation's component, its size and hash checked; the page never sees a hash.
  api.post('/managed/sessions/:id/components/:component/act', bodyLimit({ maxSize: ACT_BODY_BYTES, onError: (c) => c.json({ error: `The limit for one click is ${ACT_BODY_BYTES} bytes.`, code: 'TOO_LARGE' }, 413) }), wrap(async (c) => {
    // option (2026-11-26): the one choice a press may carry (the model card's window), checked against the record by the service
    const input = await body(c, z.object({ rev: z.number().int().min(1), interactionId: z.string().regex(INTERACTION_ID_RE), action: z.string().regex(COMPONENT_ACTION_RE), option: z.number().int().min(1).max(COMPONENT_OPTION_MAX).optional() }).strict());
    const door = !!c.get('listener')?.door;
    if (door || c.req.query('webhookReceipt') !== 'once') return managed.actComponent(id(c), componentId(c), input, { door });
    // Only the press that actually arms the webhook can fill this receipt. Duplicates
    // read the saved view without running that action, even after a lost response.
    c.header('Cache-Control', 'no-store');
    let webhookSecret: string | undefined;
    const view = await managed.actComponent(id(c), componentId(c), input, { door, showWebhookSecret: value => { webhookSecret = value; } });
    const done = view.interactions.some(i => i.kind === 'action' && i.id === input.interactionId && i.action === 'approve' && i.status === 'done');
    return { view, ...(done && webhookSecret ? { webhookSecret } : {}) };
  }, true));
  api.get('/managed/sessions/:id/components/:component/evidence/:n', wrap((c) => {
    const n = Number(c.req.param('n'));
    if (!Number.isSafeInteger(n) || n < 1 || n > COMPONENT_EVIDENCE_PER_RECORD) throw coded('Choose a supporting item from the list.', 'BAD_REQUEST');
    return managed.componentEvidence(id(c), componentId(c), n);
  }));
  api.post('/managed/sessions/:id/warm', wrap((c) => managed.warmUp(id(c)), true));
  api.post('/managed/sessions/:id/warm/release', wrap((c) => managed.coolDown(id(c)), true));
  // The owner's own selection (upgrade plan 1.0, docs/TRUST-MODEL.md): who selected is read from the listener the request
  // came in on, after the page's proof was checked above, never from the body. A vault note in it is decided and recorded.
  api.post('/managed/sessions/:id/context', wrap(async (c) => {
    const input = await body(c, z.object({ refs: z.array(refSchema).max(20), instructions: z.string().max(8000) }).strict()), owner = ownerOf(c.get('listener'));
    if (!owner) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
    return managed.context(id(c), input.refs, input.instructions, owner);
  }, true));
  api.post('/managed/sessions/:id/config', wrap(async (c) => {
    const input = await body(c, z.object({ revision: z.number().int().positive(), config: configSchema, confirmWiden: z.literal(true).optional() }).strict());
    return managed.configure(id(c), input.revision, input.config, input.confirmWiden === true,
      (session, next) => ctx.nativeHosts?.orchestrationV2?.dispatcher.approvalForOwnerEdit(session, next));
  }, true));
  // the model and reasoning level picked in the agent's chat: at once when it is idle, before its next reply otherwise
  api.post('/managed/sessions/:id/model', wrap(async (c) => {
    const input = await body(c, z.object({ model: z.string().trim().min(1).max(200), effort: z.string().min(1).max(30).optional(), localEndpoint: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional() }).strict());
    return managed.chooseModel(id(c), input, (session, next) => ctx.nativeHosts?.orchestrationV2?.dispatcher.approvalForOwnerEdit(session, next));
  }, true));
  api.post('/managed/sessions/:id/interrupt', wrap((c) => managed.interrupt(id(c)), true));
  const custodyRequest = z.object({ actionId: z.string().min(1).max(180), revision: z.number().int().positive() }).strict();
  api.get('/managed/sessions/:id/custody', wrap(c => managed.custodyFor(id(c))));
  api.post('/managed/sessions/:id/custody/inspect', wrap(async c => { const input = await body(c, custodyRequest); return managed.inspectCustody(id(c), input.actionId, input.revision); }, true));
  api.post('/managed/sessions/:id/custody/end', wrap(async c => { const input = await body(c, custodyRequest.extend({ idempotencyKey: keySchema })); return managed.endCustody(id(c), input.actionId, input.revision, input.idempotencyKey); }, true));
  // One exact recorded blocker (pid + creation time) of this runtime generation; never a name or a bare PID.
  api.post('/managed/sessions/:id/custody/processes/end', wrap(async c => { const input = await body(c, custodyRequest.extend({ pid: z.number().int().positive().max(4_294_967_295), createdAt: z.string().regex(/^\d{1,20}$/) })); return managed.endCustodyProcess(id(c), input.actionId, input.revision, input.pid, input.createdAt); }, true));
  api.post('/managed/sessions/:id/custody/attest', wrap(async c => { const input = await body(c, custodyRequest.extend({ note: z.string().min(10).max(1000), acceptUncertainty: z.literal(true) })); return managed.attestCustody(id(c), input.actionId, input.revision, input.note, input.acceptUncertainty); }, true));
  // Kept processes (the owner, 2026-11-20; kept-processes.ts): what turns left running at their normal
  // end, each with its Stop (its whole job), the owner's word for one whose end could not be proven after a restart, and
  // setting aside a ledger that cannot be read. Reading starts nothing; each change is the owner's click.
  const keptId = (c: Context) => z.string().uuid().parse(c.req.param('kept'));
  api.get('/managed/kept', wrap(() => managed.keptView()));
  api.post('/managed/kept/:kept/stop', wrap((c) => managed.stopKept(keptId(c)), true));
  api.post('/managed/kept/:kept/attest', wrap(async (c) => managed.attestKept(keptId(c), (await body(c, z.object({ note: z.string().min(10).max(1000) }).strict())).note), true));
  api.post('/managed/kept/set-aside', wrap(async (c) => managed.setAsideKept((await body(c, z.object({ note: z.string().min(10).max(1000) }).strict())).note), true));
  api.get('/managed/provider-v3/ledger/alert', wrap(() => ({ alert: managed.corruptLedgerAlert() ?? null })));
  api.post('/managed/provider-v3/ledger/acknowledge', wrap(async (c) => {
    const input = await body(c, z.object({ note: z.string().trim().min(1).max(1000).optional() }).strict());
    return managed.acknowledgeCorruptLedger(input.note);
  }, true));
  api.post('/managed/sessions/:id/reconcile', wrap((c) => managed.reconcile(id(c)), true));
  const v3UnknownActionId = z.string().regex(/^v3-unknown:[a-zA-Z0-9._:-]{1,169}$/);
  api.post('/managed/sessions/:id/verdict', wrap(async (c) => {
    const v3On = Boolean(ctx.nativeHosts?.flags.providerV3 || managed.providerV3);
    const actionIdSchema = v3On ? z.union([z.string().uuid(), v3UnknownActionId]) : z.string().uuid();
    const input = await body(c, z.object({ actionId: actionIdSchema, verdict: z.enum(['delivered', 'not-delivered']), note: z.string().min(1).max(1000) }).strict());
    return managed.verdict(id(c), input.actionId, input.verdict, input.note);
  }, true));
  api.post('/managed/sessions/:id/archive', wrap((c) => managed.archive(id(c)), true));
  // One session, two front ends (wave 5 P1, 2026-11-05): Open in Claude app, only ever from the user's click (rule 2), behind
  // the page key and the approval token, naming the action in its body. It copies the transcript into Agentic OS's data,
  // then starts `claude --desktop --resume <id>` in a terminal. Take-back after the app released it (Archive or Delete),
  // once the user has seen the context-cost warning. Neither sends a message.
  api.post('/managed/sessions/:id/desktop/open', wrap(async (c) => { await body(c, z.object({ confirm: z.literal('open-in-claude-app') }).strict()); await managed.coolDown(id(c), 'it was opened in the Claude app'); return managed.openInClaudeApp(id(c)); }, true));
  api.post('/managed/sessions/:id/desktop/take-back', wrap(async (c) => { await body(c, z.object({ acceptContextCost: z.literal(true) }).strict()); return managed.takeBack(id(c)); }, true));
  // Lifecycle hygiene (2026-11-03): archived records and their restore; finished agents listed, then archived in one action.
  // A teammate of a team that is not archived is never swept (it leaves through its team).
  const teammates = () => new Set(ctx.rooms.teams.members().filter((m) => !m.archived).map((m) => m.sessionId));
  const days = z.number().int().min(1).max(365);
  api.get('/managed/archived', wrap(() => ({ sessions: managed.archived().map((s) => ({ id: s.id, key: s.key, title: s.title, provider: s.provider, archivedAt: s.archivedAt, updatedAt: s.updatedAt })) })));
  api.post('/managed/sessions/:id/restore', wrap((c) => managed.unarchive(id(c)), true));
  api.get('/managed/finished', wrap((c) => { const d = days.parse(Number(c.req.query('days') ?? 7)); return { days: d, sessions: managed.finishedAgents(d, teammates()).map((s) => ({ id: s.id, title: s.title, provider: s.provider, updatedAt: s.updatedAt })) }; }));
  api.post('/managed/finished/archive', wrap(async (c) => { const input = await body(c, z.object({ days, ids: z.array(hex32).min(1).max(500) }).strict()); return managed.archiveFinished(input.ids, input.days, teammates()); }, true));
  api.post('/managed/sessions/:id/review', wrap(async (c) => managed.review(id(c), (await body(c, z.object({ outcome: z.enum(['unreviewed', 'accepted', 'needs-work']) }).strict())).outcome), true));
  api.post('/managed/actions/:action/cancel', wrap((c) => managed.cancel(c.req.param('action') ?? ''), true));
  // the owner's Retry for his own send held because its repository could not be looked at (ManagedSessions.retryHeld)
  api.post('/managed/actions/:action/retry', wrap((c) => managed.retryHeld(c.req.param('action') ?? ''), true));
  api.post('/managed/requests/:request/answer', wrap(async (c) => {
    const input = await body(c, z.object({ binding: z.string().length(64), decision: z.enum(['allow-once', 'allow-turn', 'allow-task', 'allow-run', 'allow-agent', 'deny', 'cancel', 'answer']), answers: z.record(z.array(z.string().max(2000)).max(12)).optional() }).strict());
    return managed.answer(c.req.param('request') ?? '', input.binding, input);
  }, true));
  registerSecondSessionRoutes(api, ctx, wrap);
}
