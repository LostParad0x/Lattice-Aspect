import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { redactSecrets } from '../agents/redact.js';
import { body, coded, fail } from '../lib/http.js';
import type { OrchestrationRunRecord } from '../../shared/runtime-contract-v2.js';
import type { RoomMessage } from '../../shared/rooms.js';
import type { ManagedConfig, ManagedSession } from '../../shared/unified.js';
import { ROLE_POLICY } from '../../shared/access.js';
import { EXTERNAL_AGENTS, isExternalAgent, TEAM_LIMITS } from '../../shared/teams.js';
import { runtimeLabel } from '../../shared/identity.js';
import { localRuntimeOfModel } from '../../shared/local-runtimes.js';
import { assistantMay, gatewayOnly } from './mcp-inbox.js';
import { ownerLabel } from '../lib/owner.js';
import { textPage } from '../lib/mcp-text.js';
import { isFailClosedWorktreeError } from '../orchestration/worktrees.js';
import { resolveRealProjectId, toExternalMcpAgentId } from '../orchestration/v2/live-bridges.js';
import { MailboxError } from '../orchestration/v2/mailbox.js';
import { OrchestrationV2FacadeError, type OrchestrationV2Facade } from '../orchestration/v2/service-facade.js';

/**
 * What the remote agents read and do beyond sending (the owner, 2026-10-25 and "We also need to add the ability for them to read all of the messages in the chats").
 *
 * - GET /platform/mcp/conversations and /platform/mcp/conversations/:id/messages: every conversation and its messages,
 *   read-only, for the gateway's list_conversations and read_messages. They show nothing the workspace page does not.
 * - POST /platform/mcp/orchestrate: one action of a team's external Orchestrator (TeamService.externalCall). Gateway
 *   only (gatewayOnly); the team's own record decides whether the caller leads it.
 * - POST /platform/mcp/teams (the owner, 2026-10-25):
 *   a new team of new managed agents, exactly as the team page makes one. Each agent is created with Project Restricted
 *   files and the network off, and nothing is sent to any of them: work starts only when the owner (or an Orchestrator run he
 *   starts) gives it. With lead, the caller becomes the team's Orchestrator with the default scope. Since upgrade plan 3.3
 *   (2026-11-11) on every runtime that can run that way (gatewayMemberProblem), not only Claude and Codex.
 * - POST /platform/mcp/teams/:id/members: more new agents, the same way, for a team the caller created or leads.
 */

const MAX_TEXT = 8000;

function author(m: RoomMessage, handles: Map<string, string>, lead?: { id: string; name: string }): { kind: 'user' | 'agent' | 'external' | 'system'; name: string } {
  if (m.sender) return { kind: 'external', name: `${m.sender.name} (${m.sender.platform})` };
  if (m.author === 'user') return { kind: 'user', name: ownerLabel() };
  if (m.author === 'system') return m.via?.kind === 'orchestrator' && m.via.by && lead && m.via.by === lead.id ? { kind: 'external', name: `${lead.name}, through Lattice Aspect` } : { kind: 'system', name: 'Lattice Aspect' };
  return { kind: 'agent', name: handles.has(m.author) ? `@${handles.get(m.author)}` : 'a former participant' };
}

const page = z.object({ offset: z.coerce.number().int().min(0).max(10000).default(0), limit: z.coerce.number().int().min(1).max(50).default(20), archived: z.enum(['0', '1']).default('0') });
const window = z.object({ after: z.coerce.number().int().min(0).optional(), before: z.coerce.number().int().min(1).optional(), limit: z.coerce.number().int().min(1).max(50).default(30) });
const orchestrate = z.object({
  from: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
  teamId: z.string().regex(/^[a-f0-9]{32}$/),
  action: z.string().regex(/^[a-z_]{2,40}$/),
  args: z.record(z.unknown()).default({}),
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
}).strict();
const member = z.object({ provider: z.enum(['claude', 'codex', 'antigravity', 'grok', 'cursor', 'opencode', 'local']), title: z.string().trim().min(1).max(60), handle: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/), role: z.enum(['edit', 'review', 'test']), model: z.string().trim().min(1).max(200).optional(), effort: z.string().trim().min(1).max(30).optional() }).strict();
type Member = z.infer<typeof member>;

/**
 * Why the gateway cannot make this member (upgrade plan 3.3, 2026-11-11; Claude and Codex only until then), or undefined.
 * The gateway makes every agent with Project Restricted files and the network off (the owner's rule of 2026-10-25), so it
 * makes each runtime that can run that way: Claude, Codex, Gemini (agy's Project Restricted) and Local · Strata (a model
 * server reached by Agentic OS's own file tools). Grok, Cursor and OpenCode cannot be confined to their folder on Windows,
 * and Local · Hermes runs as you in Standard Local with its own network: the runtime's own limit, said in its own terms.
 * Gemini and Strata review or edit, never test.
 */
export function gatewayMemberProblem(x: Pick<Member, 'provider' | 'handle' | 'role' | 'model'>): string | undefined {
  const name = runtimeLabel(x.provider);
  if (x.provider === 'cursor') return 'Cursor (removed)';
  if (x.provider === 'grok') return `@${x.handle}: ${name} cannot be confined to its folder on Windows, and the gateway makes only Project Restricted agents with the network off. Nothing was created; the owner can add a ${name} agent to the team himself.`;
  if (x.provider === 'opencode') return `@${x.handle}: OpenCode cannot be confined to its folder on Windows, and the gateway makes only Project Restricted agents with the network off. Nothing was created; the owner can add an OpenCode agent to the team himself.`;
  if (x.provider === 'local' && x.model && localRuntimeOfModel(x.model) === 'hermes') return `@${x.handle}: Local · Hermes runs as you in Standard Local with its own network, and the gateway makes only Project Restricted agents with the network off. Nothing was created; name a Local · Strata model (strata:<id>), or the owner adds a Hermes agent himself.`;
  if (x.provider === 'local' && (!x.model || localRuntimeOfModel(x.model) !== 'strata')) return `@${x.handle}: name a Local · Strata model as strata:<id> (the model servers' own ids). Nothing was created.`;
  if ((x.provider === 'antigravity' || x.provider === 'local') && x.role === 'test') return `@${x.handle}: ${name} reviews or edits; the Test role is not offered for it. Nothing was created.`;
  return undefined;
}
const newTeam = z.object({
  from: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
  requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  name: z.string().trim().min(1).max(120),
  objective: z.string().trim().max(4000).default(''),
  project: z.string().trim().min(1).max(200).optional(),
  members: z.array(member).min(1).max(6),
  lead: z.boolean().default(false),
}).strict();
const newMembers = z.object({ from: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/), requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/), members: z.array(member).min(1).max(6) }).strict();

export function registerMcpAccess(api: Hono, ctx: AppContext): void {
  const authorized = gatewayOnly(ctx.config.dataDir);
  const rooms = () => { if (!ctx.rooms) throw coded('Conversations are not available.', 'UNAVAILABLE'); return ctx.rooms; };

  // the gateway only, like every route here (security review H2 and trust model G6: these two answered anyone)
  api.get('/platform/mcp/conversations', (c) => {
    if (!authorized(c)) return c.json({ error: 'Not available.' }, 404);
    try {
      const q = page.parse(c.req.query());
      const all = rooms().transcripts().filter((t) => q.archived === '1' || !t.room.archivedAt).sort((a, b) => b.room.updatedAt.localeCompare(a.room.updatedAt) || a.room.id.localeCompare(b.room.id));
      const items = all.slice(q.offset, q.offset + q.limit).map(t => ({ ...t, messages: t.messages.filter(m => !m.outsideWatcher) })).map((t) => ({ id: t.room.id, title: t.room.title, ...(t.team ? { teamId: t.team.id, teamName: t.team.name } : {}), participants: t.room.participants.filter((p) => !p.removedAt).map((p) => p.handle), messages: t.messages.length, lastSeq: t.messages.at(-1)?.seq ?? 0, updatedAt: t.room.updatedAt, archived: !!t.room.archivedAt }));
      return c.json({ conversations: items, total: all.length, offset: q.offset, limit: q.limit });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.get('/platform/mcp/conversations/:id/messages', (c) => {
    if (!authorized(c)) return c.json({ error: 'Not available.' }, 404);
    try {
      const id = z.string().regex(/^[a-f0-9]{32}$/).parse(c.req.param('id')), q = window.parse(c.req.query());
      const t = rooms().transcripts().find((x) => x.room.id === id);
      if (!t) throw coded('Conversation not found.', 'NOT_FOUND');
      const team = t.team ? rooms().teams.team(t.team.id) : undefined, x = team?.orchestrator?.external;
      const lead = x ? { id: team!.orchestrator!.participantId, name: `${x.name} (${x.platform})` } : undefined;
      const handles = new Map(t.room.participants.map((p) => [p.id, p.handle]));
      const visible = t.messages.filter(m => !m.outsideWatcher);
      const scoped = visible.filter((m) => (q.after === undefined || m.seq > q.after) && (q.before === undefined || m.seq < q.before));
      // after: the oldest first from that point (reading forward); otherwise the newest (reading back with before)
      const shown = q.after !== undefined ? scoped.slice(0, q.limit) : scoped.slice(-q.limit);
      const messages = shown.map((m) => ({ seq: m.seq, at: m.at, from: author(m, handles, lead), to: [...(m.externalMentions ?? []).map((r) => `@${r}`), ...(m.recipients ?? []).map((r) => (handles.has(r) ? `@${handles.get(r)}` : r))].slice(0, 12), kind: m.kind ?? 'message', ...(m.taskId ? { taskId: m.taskId } : {}), ...(m.outcome ? { outcome: m.outcome } : {}), text: m.text.slice(0, MAX_TEXT), truncated: m.text.length > MAX_TEXT }));
      const first = shown[0]?.seq, last = shown.at(-1)?.seq;
      return c.json({ conversation: { id: t.room.id, title: t.room.title, ...(t.team ? { teamId: t.team.id, teamName: t.team.name } : {}) }, messages, hasEarlier: first !== undefined && visible.some((m) => m.seq < first), hasLater: last !== undefined && visible.some((m) => m.seq > last), lastSeq: visible.at(-1)?.seq ?? 0 });
    } catch (error) {
      return fail(c, error);
    }
  });

  api.get('/platform/mcp/conversations/:id/messages/:seq', c => {
    if (!authorized(c)) return c.json({ error: 'Not available.' }, 404);
    try {
      const id = z.string().regex(/^[a-f0-9]{32}$/).parse(c.req.param('id')), seq = z.coerce.number().int().positive().safe().parse(c.req.param('seq'));
      const offset = z.coerce.number().int().nonnegative().safe().default(0).parse(c.req.query('offset'));
      const t = rooms().transcripts().find(x => x.room.id === id), m = t?.messages.find(x => x.seq === seq && !x.outsideWatcher);
      if (!t || !m) throw coded('Message not found.', 'NOT_FOUND');
      const team = t.team ? rooms().teams.team(t.team.id) : undefined, x = team?.orchestrator?.external;
      const lead = x ? { id: team!.orchestrator!.participantId, name: `${x.name} (${x.platform})` } : undefined;
      const handles = new Map(t.room.participants.map(p => [p.id, p.handle])), p = textPage(m.text, offset);
      return c.json({ conversation: { id, title: t.room.title, ...(t.team ? { teamId: t.team.id, teamName: t.team.name } : {}) },
        message: { seq: m.seq, at: m.at, from: author(m, handles, lead), to: [...(m.externalMentions ?? []).map(r => `@${r}`), ...(m.recipients ?? []).map(r => handles.has(r) ? `@${handles.get(r)}` : r)].slice(0, 12), kind: m.kind ?? 'message', ...(m.taskId ? { taskId: m.taskId } : {}), ...(m.outcome ? { outcome: m.outcome } : {}), text: p.text, truncated: p.nextTextOffset !== null },
        lastSeq: t.messages.filter(x => !x.outsideWatcher).at(-1)?.seq ?? 0, textOffset: p.textOffset, nextTextOffset: p.nextTextOffset, totalTextLength: p.totalTextLength });
    } catch (error) { return fail(c, error); }
  });

  api.get('/platform/mcp/managed/:id/messages/:seq', c => {
    if (!authorized(c)) return c.json({ error: 'Not available.' }, 404);
    try {
      const id = z.string().regex(/^[a-f0-9]{32}$/).parse(c.req.param('id')), seq = z.coerce.number().int().positive().safe().parse(c.req.param('seq'));
      const offset = z.coerce.number().int().nonnegative().safe().default(0).parse(c.req.query('offset'));
      const managed = ctx.agents.managed; if (!managed) throw coded('Managed history is unavailable.', 'UNAVAILABLE');
      const m = managed.retainedMessage(id, seq), p = textPage(m.text, offset);
      return c.json({ conversationId: id, title: m.session.title, messageSeq: seq, from: m.from, at: m.at, ...p, retainedComplete: m.complete });
    } catch (error) { return fail(c, error); }
  });

  api.post('/platform/mcp/managed/:id/messages', async c => {
    if (!authorized(c)) return c.json({ error: 'Not available.' }, 404);
    try {
      const id = z.string().regex(/^[a-f0-9]{32}$/).parse(c.req.param('id'));
      const input = await body(c, z.object({ from: z.literal('aura'), requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/), text: z.string().trim().min(1).max(4000), onlyIf: z.literal('idle').optional() }).strict());
      // the assistant's level (upgrade plan 4b.5): sending acts
      assistantMay(ctx, input.from, 'send_managed_message', 'act', input.requestId);
      const managed = ctx.agents.managed; if (!managed) throw coded('Managed conversations are unavailable.', 'UNAVAILABLE');
      const key = `mcp-aura:${id}:${input.requestId}`;
      // replayed (Herdr H2, 2026-11-06): this request id already made a send; the answer is that action as it is now
      const replayed = !!managed.sendActionId(key);
      // Pause everything (upgrade plan 1.2): while the owner holds new work this send is refused as PAUSED before any
      // action exists. Aura cannot see the pause, so she is told and sends again after the release (the owner's own
      // messages are kept and held instead). A replay is answered as before.
      const held = replayed ? undefined : ctx.pause.holding();
      if (held) throw coded(`${held} Nothing was sent; send it again once the pause is released.`, 'PAUSED');
      /**
       * onlyIf 'idle' (Herdr H2, 2026-11-06; pattern after herdr-core ad23942 (Apache-2.0), send --if): a steer meant for an
       * idle agent is refused, creating nothing, when the agent is in a turn, has a message queued or is otherwise
       * unsettled. Only a gateway that knows the field sends it, and only it receives this refusal shape. A replay is
       * answered as before.
       */
      const mismatch = (reason: string) => c.json({ conversationId: id, refused: 'STATUS_MISMATCH', reason: `The agent ${reason}. Nothing was sent.` });
      if (input.onlyIf === 'idle' && !replayed) { const busy = managed.unsettledReason(id); if (busy) return mismatch(busy); }
      // The same condition again inside admission (the service's onlyIf hook, package H1): a turn that starts while this
      // send is being admitted makes the service refuse before any action exists, so nothing is queued or cancelled.
      let raced: string | undefined;
      const onlyIf = input.onlyIf === 'idle' && !replayed ? () => { raced = managed.unsettledReason(id); return raced; } : undefined;
      let action: Awaited<ReturnType<typeof managed.send>>;
      try { action = await managed.send(id, { idempotencyKey: key, text: `[${EXTERNAL_AGENTS[input.from].name} (${EXTERNAL_AGENTS[input.from].platform}), via MCP] ${input.text}` }, { messageOrigin: 'aura', ...(onlyIf ? { onlyIf } : {}) }); }
      catch (error) { if (raced) return mismatch(raced); throw error; }
      return c.json({ conversationId: id, actionId: action.id, delivery: action.delivery, ...(replayed ? { replayed: true } : {}) });
    } catch (error) { return fail(c, error); }
  });

  // Hermes's voice profile acting on Agentic OS during a voice call (2026-11-02): only for an open Tier 1 job of the
  // live call, through that call's own checks; a change waits for the owner's confirmation in the call.
  api.post('/platform/mcp/voice/actions', async c => {
    if (!authorized(c)) return c.json({ error: 'Not available.' }, 404);
    try {
      const input = await body(c, z.object({ from: z.literal('hermes-voice'), jobId: z.string().regex(/^vj_[a-f0-9]{16}$/), action: z.string().regex(/^[a-z_]{3,40}$/), args: z.record(z.string(), z.unknown()).optional() }).strict());
      // the Voice module may be off (upgrade plan 5.2): then there is no call to act in, and that is said as the module's
      if (!ctx.voice) throw ctx.modules.offError('voice');
      // the assistant's level (4b.5): a voice action can change things, so the tool counts as acting
      assistantMay(ctx, input.from, 'voice_action', 'act', input.jobId);
      return c.json(await ctx.voice.bridge(input.jobId, input.action, input.args ?? {}));
    } catch (error) { return fail(c, error); }
  });

  /**
   * The model a member named without one runs on (2026-11-13, the owner's usage rule: never more than his own CLI would
   * use): the owner's own CLI default for that runtime (cli-defaults.ts) where its model list offers it; for Claude, else the
   * row the account's own "default" resolves to; for Codex, else what the legacy picker offered (his config's model or the
   * first one his sessions used). Never a model named here. why: the reason there is none, for the refusal.
   */
  async function memberDefault(provider: Member['provider']): Promise<{ model?: string; why?: string }> {
    const managed = ctx.agents.managed!, name = runtimeLabel(provider);
    const catalog = await managed.catalog(provider).catch(() => undefined), rows = catalog && !catalog.unavailable ? catalog.models : [];
    const own = rows.length ? catalog?.defaults?.model : managed.cliDefaults(provider)?.model;
    if (own && (!rows.length || rows.some((r) => r.id === own))) return { model: own };
    if (provider === 'claude') { const account = rows.find((r) => r.aliases?.includes('default')) ?? rows[0]; if (account) return { model: account.id }; }
    if (provider === 'codex') { const options = ctx.agents.options(), model = options.codex.defaultModel ?? options.codex.models[0]?.id; if (model) return { model }; }
    return { why: catalog?.unavailable ? `${name}'s model list could not be read (${catalog.unavailable}), and the owner's own ${name} settings name no model.` : `no default ${name} model is configured.` };
  }
  /** Who the caller is, for the team's activity. */
  const who = (from: string) => { const x = isExternalAgent(from) ? EXTERNAL_AGENTS[from] : { name: from, platform: 'MCP client' }; return `${x.name} (${x.platform}), through the MCP gateway,`; };
  /**
   * New managed agents for a team, as the team page makes them: Project Restricted, network off, nothing sent. An editing
   * member gets its own worktree of the project when the team isolates editors; a folder that is not a git repository
   * makes it share the folder instead. A string is a refusal, and a refusal leaves nothing behind (review of package 3.3):
   * every member is checked before any is made, with everything creating it would refuse, and should a create still
   * refuse after others of the same request were made, those are taken back with their worktrees.
   */
  async function newAgents(members: Member[], at: { key: string; title: string; project?: { id: string; rootPath?: string }; isolate: boolean; allowSharedFallback?: boolean }): Promise<{ ids: string[]; isolated: boolean } | string> {
    const managed = ctx.agents.managed;
    if (!managed) throw coded('Managed agents are not available.', 'UNAVAILABLE');
    if (new Set(members.map((x) => x.handle)).size !== members.length) return 'Each member needs its own handle.';
    // what the gateway itself refuses: the runtime, a Strata model, the Test role (upgrade plan 3.3)
    for (const x of members) { const why = gatewayMemberProblem(x); if (why) return why; }
    const defaults: Partial<Record<Member['provider'], string>> = {}, why: Partial<Record<Member['provider'], string>> = {};
    for (const provider of new Set(members.filter((x) => !x.model).map((x) => x.provider))) { const d = await memberDefault(provider); if (d.model) defaults[provider] = d.model; else why[provider] = d.why; }
    const missing = members.find((x) => !(x.model ?? defaults[x.provider]));
    if (missing) return `Name a model for @${missing.handle}: ${why[missing.provider] ?? `no default ${runtimeLabel(missing.provider)} model is configured.`}`;
    const configOf = (x: Member): ManagedConfig => ({ model: (x.model ?? defaults[x.provider])!, ...(x.effort ? { effort: x.effort } : {}), policy: ROLE_POLICY[x.role], role: x.role, access: 'restricted', network: 'off', trustRuntime: true });
    const keyOf = (x: Member) => `${at.key}:${x.handle}`;
    const refused = (error: unknown): string | undefined => ((error as { code?: string }).code ? (error as Error).message : undefined);
    // what creating them would refuse, for each member a retry has not already made (create() answers those as they are):
    // the runtime's module off, its access mode as measured, its permission options, the ledger's room for all of them.
    // Checked here, stored nowhere: one refusal and none is made.
    const fresh = members.filter((x) => !managed.sessionForKey(keyOf(x)));
    for (const x of fresh) {
      try { managed.checkCreate(at.project?.rootPath, [{ provider: x.provider, config: configOf(x) }]); }
      catch (error) { const why = refused(error); if (why === undefined) throw error; return `@${x.handle}: ${why} Nothing was created.`; }
    }
    try { managed.checkCreate(at.project?.rootPath, fresh.map((x) => ({ provider: x.provider, config: configOf(x) }))); }
    catch (error) { const why = refused(error); if (why === undefined) throw error; return `${why} Nothing was created.`; }
    let isolated = at.isolate && !!at.project?.rootPath && !!ctx.worktrees;
    const realPath = (p: string): string => {
      try { return fs.realpathSync.native(p); } catch { return path.resolve(p); }
    };
    const sameDir = (a: string, b: string): boolean => realPath(a).toLowerCase() === realPath(b).toLowerCase();
    const hasIsolatedCustody = (prev: ManagedSession | undefined): boolean => Boolean(
      prev && (
        ctx.worktrees?.describe(prev.cwd)
        || (at.project?.rootPath && prev.projectId === at.project.id && !sameDir(prev.cwd, at.project.rootPath))
      ),
    );
    let usedWorktree = members.some((x) => hasIsolatedCustody(managed.sessionForKey(keyOf(x))));
    const ids: string[] = [];
    // what this request made, for taking it back should a later create refuse after all
    const made: string[] = [], trees: Array<{ path: string; branch: string }> = [];
    try {
      for (const x of members) {
        const existing = managed.sessionForKey(keyOf(x));
        const existed = !!existing;
        if (hasIsolatedCustody(existing)) usedWorktree = true;
        let workRoot: string | undefined;
        if (isolated && ROLE_POLICY[x.role] === 'workspace') {
          try { const wt = await ctx.worktrees!.ensure({ projectRoot: at.project!.rootPath!, teamKey: at.key, handle: x.handle }); workRoot = wt.cwd; usedWorktree = true; if (!existed) trees.push({ path: wt.path, branch: wt.branch }); } catch (err) {
            const canFallbackShared = at.allowSharedFallback === true && !usedWorktree && trees.length === 0 && (err as { code?: string })?.code === 'UNSUPPORTED' && !isFailClosedWorktreeError(err);
            if (!canFallbackShared) throw err;
            isolated = false;
          }
        }
        const s = managed.create({ idempotencyKey: keyOf(x), provider: x.provider, title: `${at.title} · ${x.title}`, ...(at.project ? { projectId: at.project.id } : {}), ...(workRoot ? { workRoot } : {}), config: configOf(x) });
        ids.push(s.id);
        if (!existed) made.push(s.id);
      }
    } catch (error) {
      const inTeams = new Set((ctx.rooms?.teams.members() ?? []).map((m) => m.sessionId));
      let left = 0;
      for (const id of made) { try { managed.withdraw(id, inTeams); } catch { left++; } }
      // a worktree is removed only while its files still equal the snapshot it started from (WorktreeService.discard)
      for (const t of trees) { try { if ((await ctx.worktrees!.discard(t)).outcome === 'kept') left++; } catch { left++; } }
      const why = refused(error);
      if (why === undefined) throw error;
      if (left) return `${why} ${left} of the agents or worktrees this request made before it could not be taken back; the owner can remove ${left === 1 ? 'it' : 'them'}.`;
      return made.length || trees.length ? `${why} Nothing was kept: what this request made before it was taken back.` : `${why} Nothing was created.`;
    }
    return { ids, isolated };
  }
  const shownTeam = (teamId: string, lead: boolean) => {
    const team = rooms().teams.snapshot(teamId);
    return { id: team.team.id, name: team.team.name, project: team.project?.name ?? null, conversationId: team.team.conversations[0] ?? null, members: team.participants.filter((p) => p.state !== 'removed').slice(0, 12).map((p) => ({ handle: p.handle, title: p.role, provider: p.provider, model: p.model, role: p.policy === 'workspace' ? 'edit' : 'review' })), lead };
  };
  const refusal = (c: Context, error: unknown) => ((error as { code?: string }).code && (error as { code?: string }).code !== 'NOT_FOUND' ? c.json({ created: false, reason: (error as Error).message, team: null }) : fail(c, error));

  api.post('/platform/mcp/teams', async (c) => {
    try {
      if (!authorized(c)) throw coded('Not available.', 'NOT_FOUND');
      const m = await body(c, newTeam);
      // the assistant's level (4b.5): creating a team of agents acts; a refusal is an ordinary answer (created: false)
      assistantMay(ctx, m.from, 'create_team', 'act', m.requestId);
      const projects = ctx.store.state.projects.filter((p) => !p.archived && p.rootPath);
      const project = m.project ? projects.find((p) => p.id === m.project || p.name.toLowerCase() === m.project!.toLowerCase()) : undefined;
      if (m.project && !project) return c.json({ created: false, reason: `No project called "${m.project}". Projects: ${projects.map((p) => p.name).slice(0, 30).join(', ') || 'none'}. Leave project out for a team with no project yet.`, team: null });
      const key = `mcp-team:${m.from}:${m.requestId}`, replayed = rooms().teams.createdUnder(key);
      if (new Set(m.members.map((x) => x.handle)).size !== m.members.length) return c.json({ created: false, reason: 'Each member needs its own handle.', team: null });
      // what the team itself would refuse (its name, the team limit, the handles), before any agent is made for it
      if (!replayed) rooms().teams.checkCreate({ name: m.name, objective: m.objective, participants: m.members.map((x) => ({ handle: x.handle })) });
      const made = await newAgents(m.members, { key, title: m.name, ...(project ? { project } : {}), isolate: true, allowSharedFallback: true });
      if (typeof made === 'string') return c.json({ created: false, reason: made, team: null });
      const snap = rooms().teams.create({ idempotencyKey: key, name: m.name, objective: m.objective, participants: m.members.map((x, i) => ({ sessionId: made.ids[i]!, handle: x.handle, role: x.title })), projectId: project ? project.id : null, isolation: made.isolated ? 'worktree' : 'shared', createdBy: who(m.from), createdVia: m.from });
      let lead = false;
      if (m.lead && isExternalAgent(m.from)) { rooms().teams.setExternalOrchestrator(snap.team.id, { key: `${key}:lead`, agent: m.from }); lead = true; }
      return c.json({ created: true, reason: null, team: shownTeam(snap.team.id, lead), ...(replayed ? { replayed: true } : {}) });
    } catch (error) {
      return refusal(c, error);
    }
  });

  // the owner, 2026-10-25: teams the caller created or leads only.
  api.post('/platform/mcp/teams/:id/members', async (c) => {
    try {
      if (!authorized(c)) throw coded('Not available.', 'NOT_FOUND');
      const id = z.string().regex(/^[a-f0-9]{32}$/).parse(c.req.param('id')), m = await body(c, newMembers);
      assistantMay(ctx, m.from, 'add_team_members', 'act', m.requestId);
      const team = rooms().teams.team(id), external = team.orchestrator?.external?.id;
      if (team.createdVia !== m.from && external !== m.from) return c.json({ created: false, reason: 'You can add agents only to a team you created or lead. The owner adds them to other teams.', team: null });
      if (team.archivedAt) return c.json({ created: false, reason: 'That team is archived.', team: null });
      // a retry of a request that already added its members is a replay, not a handle clash (Herdr H2, 2026-11-06)
      const key = `mcp-members:${m.from}:${m.requestId}`, handles = m.members.map((x) => x.handle), prior = rooms().teams.memberRequest(id, key);
      if (prior) return prior.join(',') === handles.join(',') ? c.json({ created: true, reason: null, team: shownTeam(id, external === m.from), replayed: true }) : c.json({ created: false, reason: 'This request_id already added other agents. Nothing was changed; use a new request_id for a new request.', team: null });
      const taken = team.participants.filter((p) => !p.removedAt).map((p) => p.handle), clash = m.members.find((x) => taken.includes(x.handle));
      if (clash) return c.json({ created: false, reason: `@${clash.handle} is already in the team; choose another handle.`, team: null });
      // the team's room for them, before any agent is made for it
      if (taken.length + m.members.length > TEAM_LIMITS.participants) return c.json({ created: false, reason: `A team has at most ${TEAM_LIMITS.participants} participants; this one has ${taken.length}. Nothing was created.`, team: null });
      const project = team.projectId ? ctx.store.state.projects.find((p) => p.id === team.projectId) : undefined;
      const made = await newAgents(m.members, { key: team.key, title: team.name, ...(project ? { project } : {}), isolate: team.isolation === 'worktree', allowSharedFallback: false });
      if (typeof made === 'string') return c.json({ created: false, reason: made, team: null });
      for (const [i, x] of m.members.entries()) {
        // a retry finds the conversation already in the team: that member is done
        if (team.participants.some((p) => p.sessionId === made.ids[i] && !p.removedAt)) continue;
        rooms().teams.addParticipant(id, { sessionId: made.ids[i]!, handle: x.handle, role: x.title }, who(m.from));
      }
      rooms().teams.noteMemberRequest(id, key, handles);
      return c.json({ created: true, reason: null, team: shownTeam(id, external === m.from) });
    } catch (error) {
      return refusal(c, error);
    }
  });

  const stableArgsHash = (action: string, args: Record<string, unknown>): string => {
    const canonicalize = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(canonicalize);
      if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const k of Object.keys(value as Record<string, unknown>).sort()) {
          out[k] = canonicalize((value as Record<string, unknown>)[k]);
        }
        return out;
      }
      return value;
    };
    return createHash('sha256').update(JSON.stringify({ action, args: canonicalize(args) }), 'utf8').digest('hex');
  };

  type V2McpOrchestrateOutcome = {
    teamId: string;
    action: string;
    refused: boolean;
    result: string;
    cursor?: number;
    replayed?: true;
  };
  type InFlightV2OrchestrateSettled =
    | { readonly kind: 'outcome'; readonly outcome: V2McpOrchestrateOutcome }
    | { readonly kind: 'turned_off'; readonly error: unknown };
  const inFlightV2Orchestrate = new Map<string, {
    readonly action: string;
    readonly argsHash: string;
    readonly promise: Promise<InFlightV2OrchestrateSettled>;
  }>();

  async function handleV2McpOrchestrate(
    orch: OrchestrationV2Facade,
    m: z.infer<typeof orchestrate>,
    v2Run: OrchestrationRunRecord | undefined,
  ): Promise<V2McpOrchestrateOutcome> {
    const refuse = (code: string, message: string) => ({
      teamId: m.teamId,
      action: m.action,
      refused: true,
      result: `Refused (${code}): ${redactSecrets(message).slice(0, 600)}`,
    });

    if (!v2Run) {
      return refuse('NOT_FOUND', 'Target orchestration v2 run was not found.');
    }

    const boundTeamId = orch.getRunTeamId(v2Run.id);
    if (!boundTeamId || boundTeamId !== m.teamId) {
      return refuse('FORBIDDEN', `Run ${v2Run.id} is not bound to team ${m.teamId}.`);
    }

    let team: ReturnType<ReturnType<typeof rooms>['teams']['team']> | undefined;
    try {
      team = rooms().teams.team(m.teamId);
    } catch {
      team = undefined;
    }
    if (!team || team.archivedAt) {
      return refuse('NOT_FOUND', 'Team is unavailable or archived.');
    }

    const externalLead = team.orchestrator?.external?.id;
    if (!externalLead || externalLead !== m.from) {
      return refuse('FORBIDDEN', 'Authenticated principal is not the external orchestrator for this team.');
    }

    const coordinatorId = v2Run.coordinatorAgentId;
    if (!coordinatorId) {
      return refuse('FORBIDDEN', `Run ${v2Run.id} has no assigned coordinator agent.`);
    }
    const cap = orch.wakeNegotiator.getCapability(coordinatorId);
    const capPrincipal = typeof cap?.metadata?.externalPrincipal === 'string'
      ? cap.metadata.externalPrincipal.trim().toLowerCase()
      : undefined;
    const expectedExtId = toExternalMcpAgentId(m.from);
    if (capPrincipal ? capPrincipal !== m.from : coordinatorId !== expectedExtId) {
      return refuse('FORBIDDEN', `Run ${v2Run.id} coordinator does not belong to the authenticated principal.`);
    }

    if (m.action !== 'check_updates' && m.action !== 'ack_updates' && m.action !== 'dispatch_task') {
      return refuse('INVALID_INPUT', `Unsupported orchestration v2 action "${m.action}".`);
    }

    const args = m.args as Record<string, unknown>;
    const explicitRepoKey = m.action === 'dispatch_task' && typeof args.repo_key === 'string' && args.repo_key.trim()
      ? args.repo_key.trim()
      : undefined;

    const trustedRepoAliases: string[] = [];
    if (v2Run.projectId) {
      const aliases = new Set<string>([v2Run.projectId]);
      const realProjId = resolveRealProjectId(v2Run.projectId, ctx.store.state.projects);
      const matched = realProjId
        ? ctx.store.state.projects.find((p) => p.id === realProjId)
        : ctx.store.state.projects.find((p) => p.id === v2Run.projectId);
      if (matched) {
        if (matched.id.trim()) {
          aliases.add(matched.id.trim());
          aliases.add(`repo:${matched.id.trim()}`);
        }
        if (matched.name.trim()) aliases.add(matched.name.trim());
        if (typeof matched.rootPath === 'string' && matched.rootPath.trim()) {
          aliases.add(matched.rootPath.trim());
        }
      }
      trustedRepoAliases.push(...aliases);
    }

    const errorCodeFor = (err: unknown): string => {
      if (err instanceof OrchestrationV2FacadeError || err instanceof MailboxError) return err.code;
      if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
        return (err as { code: string }).code;
      }
      return 'ERROR';
    };

    const assertLiveExternalLeadBinding = (): void => {
      const liveRun = orch.runs.getRun(v2Run.id);
      if (!liveRun) {
        throw coded('Target orchestration v2 run was not found.', 'NOT_FOUND');
      }
      const liveBoundTeamId = orch.getRunTeamId(liveRun.id);
      if (!liveBoundTeamId || liveBoundTeamId !== m.teamId) {
        throw coded(`Run ${liveRun.id} is not bound to team ${m.teamId}.`, 'FORBIDDEN');
      }
      let liveTeam: ReturnType<ReturnType<typeof rooms>['teams']['team']> | undefined;
      try {
        liveTeam = rooms().teams.team(m.teamId);
      } catch {
        liveTeam = undefined;
      }
      if (!liveTeam || liveTeam.archivedAt) {
        throw coded('Team is unavailable or archived.', 'NOT_FOUND');
      }
      const liveExternalLead = liveTeam.orchestrator?.external?.id;
      if (!liveExternalLead || liveExternalLead !== m.from) {
        throw coded('Authenticated principal is not the external orchestrator for this team.', 'FORBIDDEN');
      }
      const liveCoordinatorId = liveRun.coordinatorAgentId;
      if (!liveCoordinatorId) {
        throw coded(`Run ${liveRun.id} has no assigned coordinator agent.`, 'FORBIDDEN');
      }
      const liveCap = orch.wakeNegotiator.getCapability(liveCoordinatorId);
      const liveCapPrincipal = typeof liveCap?.metadata?.externalPrincipal === 'string'
        ? liveCap.metadata.externalPrincipal.trim().toLowerCase()
        : undefined;
      if (liveCapPrincipal ? liveCapPrincipal !== m.from : liveCoordinatorId !== expectedExtId) {
        throw coded(`Run ${liveRun.id} coordinator does not belong to the authenticated principal.`, 'FORBIDDEN');
      }
    };

    const assertPreAdmissionAuthority = (): void => {
      assistantMay(ctx, m.from, 'orchestrate', 'act', m.requestId);
      assertLiveExternalLeadBinding();
      orch.assertRunGrantAllowsAction(v2Run.id, {
        toolName: m.action,
        trustedRepoAliases,
        ...(explicitRepoKey ? { repoKey: explicitRepoKey } : {}),
      });
    };

    // BB-2: Validate current RunGrant authorization BEFORE consulting or returning any cached replay!
    try {
      orch.assertRunGrantAllowsAction(v2Run.id, {
        toolName: m.action,
        trustedRepoAliases,
        ...(explicitRepoKey ? { repoKey: explicitRepoKey } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return refuse(errorCodeFor(err), msg);
    }

    const argsHash = stableArgsHash(m.action, args);
    const prior = orch.getMcpOrchestrateRecord(m.from, m.teamId, v2Run.id, m.requestId);
    if (prior) {
      if (prior.action !== m.action || prior.argsHash !== argsHash) {
        return refuse('CONFLICT', 'This request_id was already used for a different orchestration action or arguments.');
      }
      return { teamId: m.teamId, action: m.action, ...prior.response, replayed: true };
    }

    // Section 66 & 70: Deduplicate concurrent/retried requests sharing the same request_id while the original
    // async dispatch is still in flight (e.g. after a gateway HTTP 408 REQUEST_TIMEOUT), re-checking current
    // assistant level, external Lead binding, and RunGrant before returning a replayed outcome.
    const inFlightKey = `${m.from}:${m.teamId}:${v2Run.id}:${m.requestId}`;
    const inFlight = inFlightV2Orchestrate.get(inFlightKey);
    if (inFlight) {
      if (inFlight.action !== m.action || inFlight.argsHash !== argsHash) {
        return refuse('CONFLICT', 'This request_id was already used for a different orchestration action or arguments.');
      }
      const settled = await inFlight.promise;
      assistantMay(ctx, m.from, 'orchestrate', 'act', m.requestId);
      try {
        assertLiveExternalLeadBinding();
        orch.assertRunGrantAllowsAction(v2Run.id, {
          toolName: m.action,
          trustedRepoAliases,
          ...(explicitRepoKey ? { repoKey: explicitRepoKey } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return refuse(errorCodeFor(err), msg);
      }
      if (settled.kind === 'turned_off') {
        throw settled.error;
      }
      return settled.outcome.refused ? settled.outcome : { ...settled.outcome, replayed: true };
    }

    if (m.action === 'check_updates') {
      try {
        const maxBatchBytes = typeof args.max_batch_bytes === 'number' && Number.isInteger(args.max_batch_bytes)
          ? args.max_batch_bytes
          : undefined;
        const updates = orch.mailbox.checkUpdates(coordinatorId, {
          runId: v2Run.id,
          ...(maxBatchBytes !== undefined ? { maxBatchBytes } : {}),
        });
        const cursor = orch.advanceMcpUpdateCursor(v2Run.id, coordinatorId, updates.messages.length > 0);
        const result = JSON.stringify({
          messages: updates.messages.map((msg) => {
            let parsedPayload: unknown;
            try {
              parsedPayload = JSON.parse(msg.payloadJson);
            } catch {
              parsedPayload = redactSecrets(msg.payloadJson);
            }
            return {
              id: msg.id,
              kind: msg.kind,
              ...(msg.runId ? { runId: msg.runId } : {}),
              ...(msg.taskId ? { taskId: msg.taskId } : {}),
              ...(msg.dispatchId ? { dispatchId: msg.dispatchId } : {}),
              status: msg.status,
              payload: parsedPayload,
            };
          }),
          hasMore: updates.hasMore,
          totalMatching: updates.totalMatching,
          wakeStatus: updates.wakeStatus,
        });
        const response = { refused: false, result, cursor };
        orch.recordMcpOrchestrateResult(m.from, m.teamId, v2Run.id, m.requestId, { action: m.action, argsHash, response });
        return { teamId: m.teamId, action: m.action, ...response };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return refuse(errorCodeFor(err), msg);
      }
    }

    if (m.action === 'ack_updates') {
      try {
        if (!Array.isArray(args.message_ids)) {
          return refuse('INVALID_INPUT', 'message_ids must be an array of mailbox message IDs.');
        }
        const ids = args.message_ids.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
        const acked = orch.mailbox.acknowledge(coordinatorId, ids, { runId: v2Run.id });
        const response = { refused: false, result: JSON.stringify(acked) };
        orch.recordMcpOrchestrateResult(m.from, m.teamId, v2Run.id, m.requestId, { action: m.action, argsHash, response });
        return { teamId: m.teamId, action: m.action, ...response };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return refuse(errorCodeFor(err), msg);
      }
    }

    if (m.action === 'dispatch_task') {
      const held = ctx.pause.holding();
      if (held) throw coded(held, 'PAUSED');
      const taskId = typeof args.task_id === 'string' ? args.task_id.trim() : '';
      if (!taskId) {
        return refuse('INVALID_INPUT', 'task_id is required for dispatch_task.');
      }
      const agentId = typeof args.agent_id === 'string' && args.agent_id.trim() ? args.agent_id.trim() : undefined;
      const prompt = typeof args.prompt === 'string' && args.prompt.trim() ? args.prompt.trim() : undefined;
      const operationId = `op_mcp_${createHash('sha256').update(`${m.from}:${m.teamId}:${v2Run.id}:${m.requestId}`, 'utf8').digest('hex').slice(0, 24)}`;
      const pending: Promise<InFlightV2OrchestrateSettled> = (async () => {
        try {
          const dispatched = await orch.dispatchTask({
            runId: v2Run.id,
            taskId,
            ...(agentId ? { agentId } : {}),
            ...(prompt ? { prompt } : {}),
            operationId,
            toolName: 'dispatch_task',
            trustedRepoAliases,
            ...(explicitRepoKey ? { repoKey: explicitRepoKey } : {}),
            assertPreAdmissionAuthority,
          });
          const response = {
            refused: false,
            result: JSON.stringify({
              dispatchId: dispatched.dispatch.id,
              agentId: dispatched.agentId,
              managedSessionId: dispatched.managedSessionId,
              lifecycleKind: dispatched.lifecycleKind,
              worktreePath: dispatched.worktreePath,
              ...(dispatched.actionId ? { actionId: dispatched.actionId } : {}),
            }),
          };
          // Persist truthful admitted custody/outcome BEFORE post-admission response authority check so
          // already-admitted work remains truthfully recorded & recoverable even if a later response/retry is denied.
          orch.recordMcpOrchestrateResult(m.from, m.teamId, v2Run.id, m.requestId, { action: m.action, argsHash, response });
          return { kind: 'outcome' as const, outcome: { teamId: m.teamId, action: m.action, ...response } };
        } catch (err) {
          if (errorCodeFor(err) === 'TURNED_OFF') {
            return { kind: 'turned_off' as const, error: err };
          }
          const msg = err instanceof Error ? err.message : String(err);
          return { kind: 'outcome' as const, outcome: refuse(errorCodeFor(err), msg) };
        }
      })();
      inFlightV2Orchestrate.set(inFlightKey, { action: m.action, argsHash, promise: pending });
      let settled: InFlightV2OrchestrateSettled;
      try {
        settled = await pending;
      } finally {
        if (inFlightV2Orchestrate.get(inFlightKey)?.promise === pending) {
          inFlightV2Orchestrate.delete(inFlightKey);
        }
      }
      if (settled.kind === 'turned_off') {
        throw settled.error;
      }
      if (!settled.outcome.refused) {
        assistantMay(ctx, m.from, 'orchestrate', 'act', m.requestId);
        try {
          assertLiveExternalLeadBinding();
          orch.assertRunGrantAllowsAction(v2Run.id, {
            toolName: m.action,
            trustedRepoAliases,
            ...(explicitRepoKey ? { repoKey: explicitRepoKey } : {}),
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return refuse(errorCodeFor(err), msg);
        }
      }
      return settled.outcome;
    }

    return refuse('INVALID_INPUT', `Unsupported orchestration v2 action "${m.action}".`);
  }

  api.post('/platform/mcp/orchestrate', async (c) => {
    try {
      if (!authorized(c)) throw coded('Not available.', 'NOT_FOUND');
      const m = await body(c, orchestrate);

      const orch = ctx.nativeHosts?.flags.orchestrationV2 ? ctx.nativeHosts.orchestrationV2 : undefined;
      const explicitRunId = typeof m.args.run_id === 'string' && m.args.run_id.trim().length > 0
        ? m.args.run_id.trim()
        : undefined;
      const v2Run = orch
        ? (explicitRunId ? orch.runs.getRun(explicitRunId) : orch.findActiveRunForTeam(m.teamId))
        : undefined;

      if (orch && (explicitRunId || v2Run)) {
        // Trust model check (4b.5): an assistant turned off by the owner fails closed with 403 TURNED_OFF.
        assistantMay(ctx, m.from, 'orchestrate', 'act', m.requestId);
        return c.json(await handleV2McpOrchestrate(orch, m, v2Run));
      }

      try {
        // the assistant's level (4b.5): the orchestrate tool acts (its reading actions with it); a refusal is its answer
        assistantMay(ctx, m.from, 'orchestrate', 'act', m.requestId);
        // cursor: check_updates' acknowledgement cursor (Herdr H2, 2026-11-06); an older gateway drops the field
        const r = await rooms().teams.externalAnswer(m.from, m.teamId, m.action, m.args as Record<string, unknown>, m.requestId);
        return c.json({ teamId: m.teamId, action: m.action, refused: false, result: r.text, ...(r.cursor !== undefined ? { cursor: r.cursor } : {}), ...(r.replayed ? { replayed: true } : {}) });
      } catch (error) {
        // a refusal is the Orchestrator's answer (why, and that nothing changed), not a failure of the gateway
        if (!(error as { code?: string }).code && !(error instanceof Error && error.message.startsWith('Refused: '))) throw error;
        // paused (upgrade plan 1.2): the owner holds new work; nothing was started and nothing is recorded under this
        // request id, so the same call made after the release runs
        return c.json({ teamId: m.teamId, action: m.action, refused: true, result: (error as Error).message.startsWith('Refused: ') ? (error as Error).message : `Refused: ${(error as Error).message}`, ...((error as { replayed?: boolean }).replayed ? { replayed: true } : {}), ...((error as { code?: string }).code === 'PAUSED' ? { paused: true } : {}) });
      }
    } catch (error) {
      return fail(c, error);
    }
  });
}
