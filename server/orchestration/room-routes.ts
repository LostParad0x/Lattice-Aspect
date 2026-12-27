import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { SAVED_DELEGATE_RUNTIMES, TASK_KINDS } from '../../shared/teams.js';
import { ATTACHMENT_ID_RE, ATTACHMENT_LIMITS } from '../../shared/attachments.js';
import type { Backend } from '../../shared/unified.js';
import { sameKey } from '../lib/page-key.js';
import { WATCHER_WEBHOOK_PATH, WATCH_SOURCE_INFO, WATCH_SOURCES, type WatchSource } from '../../shared/watchers.js';
import { buildRoomsStorageStatus, exportSqliteRoomsToJson } from './rooms-storage.js';

const keySchema = z.string().min(8).max(180);
const hex32 = z.string().regex(/^[a-f0-9]{32}$/);
/** A participant id or handle (schema 1 rooms use 'claude' and 'codex'). */
const ref = z.string().regex(/^@?[A-Za-z][A-Za-z0-9-]{0,23}$/);
const refs = z.array(ref).min(1).max(12);
const handle = z.string().regex(/^@?[a-z][a-z0-9-]{0,23}$/);
const taskRef = z.string().regex(/^(T\d{1,4}|t[a-f0-9]{8})$/i);
const scope = z.object({ maxTurns: z.number().int(), maxDepth: z.number().int(), maxRounds: z.number().int(), minutes: z.number().int(), routing: z.boolean(), acceptProposals: z.boolean(), integrate: z.boolean() }).partial().strict();

/** Shared rooms and Team Workspaces. Every change uses the per-boot approval token and an exact app Origin, like managed sends. */
export function registerRoomRoutes(api: Hono, ctx: AppContext) {
  const rooms = ctx.rooms, teams = ctx.rooms.teams;
  for (const prefix of ['/rooms/*', '/teams/*', '/teams']) api.use(prefix, bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 'Request exceeds 64 KiB.', code: 'TOO_LARGE' }, 413) }));
  const wrap = (fn: (c: Context) => unknown, mutate = false) => async (c: Context) => {
    try {
      if (mutate && (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken))) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
      return c.json(await fn(c));
    } catch (error) { return fail(c, error); }
  };
  const id = (c: Context) => { const value = c.req.param('id') ?? ''; if (!/^[a-f0-9]{32}$/.test(value)) throw coded('Not found.', 'NOT_FOUND'); return value; };
  const storageStatus = () => buildRoomsStorageStatus(rooms.getAuthoritySummary(), rooms.readOnlyReason);
  api.get('/rooms', wrap(() => ({ rooms: rooms.list(), readOnly: rooms.readOnlyReason ?? null, storage: storageStatus() })));
  api.get('/rooms/storage-status', wrap(() => ({ readOnly: rooms.readOnlyReason ?? null, storage: storageStatus() })));
  api.post('/rooms/export-sqlite', wrap(() => {
    const authority = rooms.getAuthoritySummary();
    if (authority.authoritativeStore === 'sqlite') {
      throw coded('Shared rooms are actively running with SQLite authority enabled. Restart with SQLite rooms disabled (--no-rooms-sqlite / LATTICE_NATIVE_ROOMS_SQLITE=off) to enter guarded rollback mode, or stop the service and run the offline export CLI.', 'CONFLICT');
    }
    if (authority.authoritativeStore !== 'refused-rollback') {
      throw coded('Shared rooms are currently authoritative in rooms.json; refusing SQLite export so legacy rooms, teams, tasks, deliveries, actions, and activity are not overwritten.', 'CONFLICT');
    }
    const db = ctx.nativeHosts?.persistence?.isOpen ? ctx.nativeHosts.persistence.db : undefined;
    const exported = exportSqliteRoomsToJson(ctx.config.dataDir, { ...(db ? { db } : {}), requireRefusedRollback: true, authoritativeStore: authority.authoritativeStore });
    const reloaded = rooms.reloadAfterSqliteExport();
    return { ok: true, reloaded, export: exported, readOnly: rooms.readOnlyReason ?? null, storage: storageStatus() };
  }, true));
  api.post('/rooms', wrap(async (c) => rooms.create(await body(c, z.object({ idempotencyKey: keySchema, title: z.string().trim().min(1).max(160), claudeSessionId: hex32.optional(), codexSessionId: hex32.optional(), participants: z.array(z.object({ sessionId: hex32, handle: handle.optional() }).strict()).min(2).max(12).optional(), defaultRecipients: refs.optional() }).strict())), true));
  api.get('/rooms/:id', wrap((c) => {
    const raw = c.req.query('before'), before = raw === undefined ? undefined : Number(raw);
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw coded('Invalid room cursor.', 'BAD_REQUEST');
    return rooms.snapshot(id(c), before);
  }));
  api.put('/rooms/:id/draft', wrap(async (c) => rooms.putDraft(id(c), await body(c, z.object({ text: z.string().max(20000), version: z.string().length(64) }).strict())), true));
  // attachments (2026-11-07): ids of this room's unsent attachments (server/attachments). literal (2026-11-13): the page's
  // tick boxes, the text as written (RoomService.send); with it, recipients may be empty when Aura's box alone is ticked.
  api.post('/rooms/:id/send', wrap(async (c) => rooms.send(id(c), await body(c, z.object({ idempotencyKey: keySchema, text: z.string().trim().min(1).max(8200), recipients: z.array(ref).max(12).optional(), draftVersion: z.string().length(64).optional(), clearDraft: z.literal(true).optional(), attachments: z.array(z.string().regex(ATTACHMENT_ID_RE)).max(ATTACHMENT_LIMITS.perMessage).optional(), externalMentions: z.array(z.literal('aura')).max(1).optional(), literal: z.literal(true).optional() }).strict().refine(v => !v.recipients || v.recipients.length > 0 || (v.literal && !!v.externalMentions?.length), { message: 'Choose who receives this message.' }))), true));
  api.post('/rooms/:id/deliveries/:delivery/cancel', wrap((c) => rooms.cancel(id(c), z.string().uuid().parse(c.req.param('delivery'))), true));
  api.post('/rooms/:id/archive', wrap((c) => rooms.archive(id(c)), true));
  // ordering (2026-10-10), and the open floor with its cap (2026-11-07): one PATCH, any of the three fields.
  api.patch('/rooms/:id', wrap(async (c) => {
    const input = await body(c, z.object({ ordering: z.enum(['parallel', 'sequential']).optional(), floor: z.enum(['open', 'addressed']).optional(), openTurns: z.number().int().min(1).max(200).optional() }).strict());
    if (input.ordering) rooms.setOrdering(id(c), input.ordering);
    return input.floor || input.openTurns !== undefined ? rooms.setFloor(id(c), { floor: input.floor, openTurns: input.openTurns }) : rooms.snapshot(id(c));
  }, true));

  // ---------------------------------------------------------------- Team Workspaces (docs/TEAM-WORKSPACE.md)
  const pid = (c: Context) => { const value = c.req.param('participant') ?? ''; if (!/^(p[a-f0-9]{8}|[a-z][a-z0-9-]{0,23})$/.test(value)) throw coded('Participant not found.', 'NOT_FOUND'); return value; };
  const tid = (c: Context) => taskRef.parse(c.req.param('task') ?? '');
  const member = z.object({ sessionId: hex32, handle: handle.optional(), role: z.string().trim().max(60).optional() }).strict();
  api.get('/teams', wrap((c) => ({ teams: teams.list({ archived: c.req.query('archived') === '1' }), readOnly: rooms.readOnlyReason ?? null, storage: storageStatus() })));
  api.get('/teams/needs', wrap(() => ({ requests: teams.needs() })));
  api.get('/teams/members', wrap(() => ({ members: teams.members() })));
  api.post('/teams', wrap(async (c) => {
    const input = await body(c, z.object({ idempotencyKey: keySchema, name: z.string().trim().min(1).max(120), objective: z.string().max(4000), participants: z.array(member).min(1).max(12), conversationTitle: z.string().max(160).optional(), parallel: z.number().int().optional(), isolation: z.enum(['worktree', 'shared']).optional(), projectId: z.string().min(1).max(200).nullable().optional() }).strict());
    if (input.projectId) {
      const bound = ctx.store.state.projects.find((p) => p.id === input.projectId);
      if (bound?.rootPath) ctx.worktreePoolCoordinator?.onProjectBound(bound.id, bound.rootPath);
    }
    return teams.create(input);
  }, true));
  api.get('/teams/:id', wrap((c) => teams.snapshot(id(c))));
  // The team's project binding (2026-10-10): a dry run, the move itself (one commit, prepared conversations), and
  // clearing the notice of a move that did not complete.
  api.get('/teams/:id/project-plan', wrap((c) => teams.projectPlan(id(c), z.string().min(1).max(200).parse(c.req.query('projectId') ?? ''))));
  api.post('/teams/:id/project', wrap(async (c) => {
    const input = await body(c, z.object({ key: keySchema, projectId: z.string().min(1).max(200), trust: z.boolean(), leaveUnintegrated: z.boolean().optional(), archiveFormer: z.boolean().optional() }).strict());
    const bound = ctx.store.state.projects.find((p) => p.id === input.projectId);
    if (bound?.rootPath) ctx.worktreePoolCoordinator?.onProjectBound(bound.id, bound.rootPath);
    return teams.changeProject(id(c), input);
  }, true));
  api.post('/teams/:id/project/dismiss', wrap((c) => teams.dismissMove(id(c)), true));
  api.patch('/teams/:id', wrap(async (c) => teams.update(id(c), await body(c, z.object({ name: z.string().max(120).optional(), objective: z.string().max(4000).optional(), parallel: z.number().int().optional() }).strict())), true));
  // archiveAgents (2026-11-03): also archive the teammates' conversations, never delete them; a body is optional.
  api.post('/teams/:id/archive', wrap(async (c) => { const input = (await c.req.text()).trim() ? await body(c, z.object({ archiveAgents: z.boolean().optional() }).strict()) : {}; return teams.archiveWith(id(c), input); }, true));
  // Lifecycle (2026-10-11): restore an archived team; what deleting would remove and keep (a dry run); the delete itself
  // (typed name + the plan's digest); cancel a team's queued, never-sent work as the safe route before either.
  api.post('/teams/:id/restore', wrap((c) => teams.restore(id(c)), true));
  api.get('/teams/:id/delete-plan', wrap((c) => teams.deletePlan(id(c))));
  api.post('/teams/:id/delete', wrap(async (c) => ({ ...rooms.deleteTeamWith(id(c), await body(c, z.object({ key: keySchema, name: z.string().max(120), digest: z.string().regex(/^[a-f0-9]{24}$/), archiveAgents: z.boolean().optional() }).strict())), teams: teams.list() }), true));
  api.post('/teams/:id/cancel-queued', wrap((c) => ({ cancelled: rooms.cancelQueued(id(c)), team: teams.snapshot(id(c)) }), true));
  api.post('/teams/:id/participants', wrap(async (c) => teams.addParticipant(id(c), await body(c, member)), true));
  api.patch('/teams/:id/participants/:participant', wrap(async (c) => teams.updateParticipant(id(c), pid(c), await body(c, z.object({ handle: handle.optional(), role: z.string().max(60).optional(), paused: z.boolean().optional() }).strict())), true));
  api.post('/teams/:id/participants/:participant/remove', wrap((c) => teams.removeParticipant(id(c), pid(c)), true));
  api.post('/teams/:id/conversations', wrap(async (c) => teams.addConversation(id(c), await body(c, z.object({ key: keySchema, title: z.string().max(160) }).strict())), true));
  api.post('/teams/:id/tasks', wrap(async (c) => ({ task: teams.createTask(id(c), await body(c, z.object({ key: keySchema, title: z.string().max(200), detail: z.string().max(6000).optional(), acceptance: z.array(z.string().max(400)).max(12).optional(), kind: z.enum(TASK_KINDS as [string, ...string[]]).optional(), owner: ref.optional(), dependsOn: z.array(taskRef).max(12).optional(), roomId: hex32.optional(), paused: z.boolean().optional() }).strict()) as Parameters<typeof teams.createTask>[1]), team: teams.snapshot(id(c)) }), true));
  api.patch('/teams/:id/tasks/:task', wrap(async (c) => ({ task: teams.updateTask(id(c), tid(c), await body(c, z.object({ title: z.string().max(200).optional(), detail: z.string().max(6000).optional(), acceptance: z.array(z.string().max(400)).max(12).optional(), kind: z.enum(TASK_KINDS as [string, ...string[]]).optional(), owner: ref.nullable().optional(), dependsOn: z.array(taskRef).max(12).optional(), status: z.enum(['todo', 'paused', 'done', 'cancelled']).optional(), move: z.enum(['up', 'down', 'top', 'bottom']).optional() }).strict()) as Parameters<typeof teams.updateTask>[2]), team: teams.snapshot(id(c)) }), true));
  api.post('/teams/:id/tasks/:task/start', wrap(async (c) => ({ task: teams.startTask(id(c), tid(c), (await body(c, z.object({ key: keySchema }).strict())).key), team: teams.snapshot(id(c)) }), true));
  // Integration of a done task's worktree changes into the project (2026-10-10, selective): decide per change (include,
  // exclude, review; optionally hunks), integrate exactly the approved selection of the manifest you reviewed, rescan,
  // decide conflicts, leave everything in the worktree, or send the task back.
  const choice = z.object({ decision: z.enum(['include', 'exclude', 'review']), hunks: z.array(z.string().regex(/^h\d{1,5}-[a-z0-9]{1,16}$/)).max(500).nullable().optional() }).strict();
  api.post('/teams/:id/tasks/:task/integrate', wrap(async (c) => teams.integrateTask(id(c), tid(c), await body(c, z.object({ decision: z.enum(['project', 'agent']).optional(), files: z.record(z.string().max(1024), z.enum(['project', 'agent'])).optional(), skip: z.literal(true).optional(), sendBack: z.literal(true).optional(), decide: z.record(z.string().min(1).max(1024), choice).optional(), integrate: z.literal(true).optional(), expect: z.string().regex(/^[a-f0-9]{16}$/).optional(), rescan: z.literal(true).optional() }).strict())), true));
  api.get('/teams/:id/tasks/:task/integration/diff', wrap((c) => teams.integrationDiff(id(c), tid(c), z.string().min(1).max(1024).parse(c.req.query('path') ?? ''))));
  api.post('/teams/:id/actions/:action/apply', wrap((c) => teams.applyAction(id(c), z.string().uuid().parse(c.req.param('action'))), true));
  api.post('/teams/:id/actions/:action/dismiss', wrap((c) => teams.dismissAction(id(c), z.string().uuid().parse(c.req.param('action'))), true));
  api.post('/teams/:id/decisions', wrap(async (c) => teams.addDecision(id(c), await body(c, z.object({ key: keySchema, text: z.string().max(1000) }).strict())), true));
  api.post('/teams/:id/decisions/:decision/revoke', wrap((c) => teams.revokeDecision(id(c), z.string().regex(/^d[a-f0-9]{8}$/).parse(c.req.param('decision'))), true));
  api.put('/teams/:id/context', wrap(async (c) => teams.setContext(id(c), (await body(c, z.object({ refs: z.array(z.object({ kind: z.enum(['file', 'note', 'task']), path: z.string().max(1024).optional(), id: z.string().max(160).optional(), reason: z.string().max(300) }).strict()).max(20) }).strict())).refs), true));
  api.post('/teams/:id/run', wrap(async (c) => teams.startRun(id(c), await body(c, z.object({ key: keySchema, scope: scope.optional(), mode: z.enum(['team', 'orchestrated']).optional() }).strict())), true));
  // The Orchestrator (2026-10-11): the user makes a teammate (a Coordinate conversation) the Orchestrator with a
  // delegation scope, changes that scope, removes the role, and answers the Orchestrator's requests. Only the user's own
  // page can call these (approval token + exact Origin); the Orchestrator itself has no route to them.
  const delegation = z.object({
    subordinates: z.union([z.literal('all'), z.array(z.string().regex(/^p[a-f0-9]{8}$/)).max(12)]).optional(),
    attached: z.array(hex32).max(6).optional(),
    tasks: z.object({ create: z.boolean(), assign: z.boolean(), start: z.boolean(), cancel: z.boolean() }).partial().strict().optional(),
    control: z.boolean().optional(), routing: z.boolean().optional(), integrate: z.boolean().optional(),
    agents: z.object({ max: z.number().int(), providers: z.array(z.enum(SAVED_DELEGATE_RUNTIMES as unknown as [Backend, ...Backend[]])).max(SAVED_DELEGATE_RUNTIMES.length) }).partial().strict().optional(),
    envelope: z.object({ policy: z.enum(['review', 'workspace']), access: z.enum(['standard', 'restricted']), network: z.enum(['off', 'ask', 'on']) }).partial().strict().optional(),
    limits: z.object({ turns: z.number().int(), minutes: z.number().int(), tasks: z.number().int() }).partial().strict().optional(),
  }).strict();
  api.post('/teams/:id/orchestrator', wrap(async (c) => teams.setOrchestrator(id(c), await body(c, z.object({ key: keySchema, sessionId: hex32, handle: handle.optional(), role: z.string().trim().max(60).optional(), scope: delegation.optional() }).strict())), true));
  api.post('/teams/:id/orchestrator/external', wrap(async (c) => teams.setExternalOrchestrator(id(c), await body(c, z.object({ key: keySchema, agent: z.enum(['aura', 'nova']), scope: delegation.optional() }).strict())), true));
  api.patch('/teams/:id/orchestrator', wrap(async (c) => teams.updateDelegation(id(c), (await body(c, z.object({ scope: delegation }).strict())).scope), true));
  api.post('/teams/:id/orchestrator/remove', wrap((c) => teams.removeOrchestrator(id(c)), true));
  api.post('/teams/:id/orchestrator/requests/:request', wrap(async (c) => teams.decideOrchestratorRequest(id(c), z.string().regex(/^or[a-f0-9]{8}$/).parse(c.req.param('request')), await body(c, z.object({ decision: z.enum(['approve', 'decline', 'answer']), answer: z.string().trim().max(2000).optional() }).strict())), true));
  api.post('/teams/:id/run/pause', wrap((c) => teams.pauseRun(id(c)), true));
  api.post('/teams/:id/run/resume', wrap(async (c) => teams.resumeRun(id(c), (await body(c, z.object({ scope: scope.optional() }).strict())).scope), true));
  api.post('/teams/:id/run/stop', wrap((c) => teams.stopRun(id(c)), true));

  // The Watcher (2026-11-23, shared/watchers.ts): the owner's page alone gives the role, sets what it watches, pauses, tests
  // and removes it (approval token + exact Origin, as every change here). No agent, guest or gateway has a route to these.
  const watchers = () => { const w = ctx.watchers; if (!w) throw coded('The Watcher is unavailable in this copy of Lattice Aspect.', 'UNAVAILABLE'); return w; };
  const available = (s: WatchSource) => { const m = WATCH_SOURCE_INFO[s].module; return !m || ctx.modules.on(m); };
  const statusFor = (c: Context, teamId: string) => {
    const status = watchers().status(teamId);
    if (c.get('listener')?.door) { delete status.outside; delete status.outsideRoles; }
    else if (status.outside) status.webhookUrl = 'http://127.0.0.1:' + ctx.config.port + WATCHER_WEBHOOK_PATH + teamId;
    return status;
  };
  const after = (c: Context, teamId: string) => { watchers().tick(); return { team: teams.snapshot(teamId), status: statusFor(c, teamId) }; };
  const sourceSetting = z.object({ on: z.boolean(), roles: z.array(z.string().trim().min(1).max(60)).max(12) }).partial().strict();
  const capsInput = z.object({ messagesPerHour: z.number().int(), wakesPerHour: z.number().int(), coalesceSec: z.number().int() }).partial().strict();
  const outside = (c: Context) => {
    if (c.get('listener')?.door) throw coded('Set up outside Watcher sources on this PC.', 'FORBIDDEN');
    const source = watchers().outside;
    if (!source) throw coded('Outside Watcher sources are unavailable.', 'UNAVAILABLE');
    return source;
  };
  const roles = z.array(z.string().trim().min(1).max(60)).min(1).max(12);
  const settings = z.union([
    z.object({ action: z.literal('stop'), source: z.enum(['webhook', 'mcp']) }).strict(),
    z.object({ action: z.literal('arm'), source: z.literal('webhook'), roles }).strict(),
    z.object({ action: z.literal('rotate'), source: z.literal('webhook') }).strict(),
    z.object({ action: z.literal('retry'), source: z.literal('mcp') }).strict(),
    z.object({ action: z.literal('arm'), source: z.literal('mcp'), roles, connection: z.string().max(180), resource: z.string().max(1024), confirmed: z.literal(true) }).strict(),
  ]);
  api.get('/teams/:id/watcher', wrap((c) => statusFor(c, id(c))));
  api.get('/teams/:id/watcher/connections', wrap((c) => outside(c).choices(id(c))));
  api.post('/teams/:id/watcher/outside', wrap(async (c) => {
    const watcher = outside(c), teamId = id(c);
    c.header('Cache-Control', 'no-store');
    const secret = await watcher.change(teamId, await body(c, settings));
    return { team: teams.snapshot(teamId), status: statusFor(c, teamId), ...(secret ? { secret } : {}) };
  }, true));
  // a participant names the teammate who takes the role; without one, Add a watcher (one press) makes a new one
  api.post('/teams/:id/watcher', wrap(async (c) => { const input = await body(c, z.object({ key: keySchema, participantId: z.string().regex(/^p[a-f0-9]{8}$/).optional() }).strict()); if (input.participantId) teams.setWatcher(id(c), { participantId: input.participantId }, available); else teams.addWatcher(id(c), input.key, available); return after(c, id(c)); }, true));
  api.patch('/teams/:id/watcher', wrap(async (c) => { const input = await body(c, z.object({ sources: z.record(z.enum(WATCH_SOURCES as unknown as [WatchSource, ...WatchSource[]]), sourceSetting).optional(), judgement: z.boolean().optional(), caps: capsInput.optional(), watchFilesAgain: z.literal(true).optional() }).strict()); teams.setWatcher(id(c), input, available); if (input.watchFilesAgain) watchers().retryFolder(id(c)); return after(c, id(c)); }, true));
  api.post('/teams/:id/watcher/pause', wrap(async (c) => { teams.pauseWatcher(id(c), (await body(c, z.object({ paused: z.boolean() }).strict())).paused); return after(c, id(c)); }, true));
  api.post('/teams/:id/watcher/remove', wrap((c) => { teams.removeWatcher(id(c)); return after(c, id(c)); }, true));
  api.post('/teams/:id/watcher/test', wrap((c) => ({ ...watchers().test(id(c)), ...after(c, id(c)) }), true));
}
