import { canonicalManagedAgentId } from '../../agents/agent-id.js';
import { toExecutionSessionId } from './live-bridges.js';
import fs from 'node:fs';
import { getSwarmLeadKickoffRecord } from './lead-tools.js';
import { createSwarmReviewHostTools, workedTask } from './review-tools.js';
import { legacyOrchestrationAgentId } from './live-bridges.js';
import { memberState, needsYou, teamOf, waitingSessions } from '../../../client/src/swarm/model.js';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { gitExecutable } from '../../lib/git-safety.js';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createContext } from '../../app.js';
import { call, createApp, ownerAct, standInAgentPlaces, testConfig } from '../../__tests__/helpers.js';
import { LatticeDb } from '../../db/lattice-db.js';
import {
  exportSqliteAgentsToJson,
  exportSqliteAgentsToLegacyStateJson,
  readAgentsExportDocumentFromDb,
  verifyLegacyExportParity,
  type LegacyStateExportDocument,
} from '../../agents/registry-export.js';
import { loadOrchestrationStateFromSqlite } from '../../agents/managed/sqlite-store.js';
import { planStart } from '../../../client/src/swarm/start.js';
import { previewDraftPermissions, rulesFromPreset, type SwarmDraft } from '../../../client/src/swarm/model.js';
import { detectScopeBroadening, editRuleWordsFromPreview, rulesSummaryFromPreview, toConsentSnapshot } from '../../../shared/swarm-permissions.js';
import type { ManagedConfig, ManagedSession } from '../../../shared/unified.js';
import { approvedParticipant, participantApproval, reviewedPermissions, withinReviewedPermissions } from './reviewed-permissions.js';

const source = { kind: 'new', provider: 'claude' } as const;
const base: ManagedConfig = { model: 'fixture', access: 'restricted', network: 'off', policy: 'review', role: 'review', trustRuntime: true };
function draftFor(attached?: string): SwarmDraft {
  return { name: 'Garden', goal: 'Plan a garden', projectId: 'garden', branch: 'main', recipeId: 'feature',
    coordinator: { role: 'coordinator', label: 'Coordinator', duty: 'Plan', key: 'c',
      source: attached ? { kind: 'existing', agentId: attached, provider: 'claude', title: 'Planner' } : source },
    teammates: [{ role: 'builder', label: 'Builder', duty: 'Make', key: 'b', source }],
    rules: { ...rulesFromPreset('balanced', 2), edit: true, helpers: true, maxAgents: 3, newAgents: 'copy' } };
}

it('describes existing folders without exposing identifiers and compares each grant at review and dispatch', () => {
  const draft = draftFor('attached');
  const config: ManagedConfig = { ...base, policy: 'workspace', role: 'edit', network: 'ask', domains: ['fixture.invalid'],
    locations: [{ path: 'C:/synthetic/other-project', write: true }], mcpRead: ['FixturePrivate'], grants: ['planning'] };
  const live = { id: 'attached', provider: 'claude', config };
  const preview = previewDraftPermissions(draft, { existingSessions: [live] });
  const initial = reviewedPermissions(preview, draft, new Map([[live.id, live]])).roster[0]!;
  expect(preview.participants[0]).toMatchObject({ usesWorktree: false, confined: false });
  expect(preview.participants[0]!.plainScope).toMatch(/extra writable folder.*destination.*read-only MCP.*planning/);
  expect(preview.aggregate.allParticipantsConfined).toBe(false);
  expect(JSON.stringify([preview, initial])).not.toMatch(/other-project|FixturePrivate|fixture\.invalid/);
  for (const review of [preview, previewDraftPermissions(draft, { existingSessions: [{ ...live, config: base }] })]) {
    for (const words of [rulesSummaryFromPreview(draft, 'Garden', review), editRuleWordsFromPreview(review)]) {
      expect(words).toMatch(/attached agents keep/i);
      expect(words).not.toMatch(/every agent is confined|your files stay untouched/i);
    }
  }
  const check = (changes: Partial<ManagedConfig>, broadens: boolean) => {
    const other = { ...live, config: { ...config, ...changes } };
    const next = previewDraftPermissions(draft, { existingSessions: [other] });
    expect(detectScopeBroadening({ expectedPreview: toConsentSnapshot(preview) }, next).broadened).toBe(broadens);
    expect(withinReviewedPermissions(initial, other)).toBe(!broadens);
    if (broadens) expect(detectScopeBroadening({ expectedConsentFingerprint: preview.aggregate.consentFingerprint }, next).broadened).toBe(true);
  };
  check({}, false);
  check({ locations: [{ path: 'C:/synthetic/elsewhere', write: true }] }, true);
  check({ locations: [{ path: 'C:/SYNTHETIC/other-project', write: false }] }, false);
  check({ domains: [] }, true);
  check({ domains: ['second.invalid'] }, true);
  check({ grants: ['subagents'] }, true);
  check({ tools: ['node'] }, true);
  check({ mcp: ['FixturePrivate'], mcpRead: [] }, true);
  check({ mcp: ['*'], mcpRead: [] }, true);
  check({ mcpRead: ['another'] }, true);
  check({ grants: [], mcpRead: [], locations: [], network: 'off' }, false);
  check({ role: 'review', policy: 'review', locations: [] }, false);
});

async function fixture(sqlite = false) {
  const { config, root } = testConfig(), project = path.join(root, 'garden'), extra = path.join(root, 'extra');
  for (const dir of [project, extra]) fs.mkdirSync(dir);
  // Exercise the same Git eligibility check as a new project, before the stand-in creates its copies.
  const git = gitExecutable();
  if (!git) throw new Error('The project eligibility fixture requires a verified Git executable.');
  execFileSync(git, ['init', '--quiet', '--initial-branch=main', '--template='], { cwd: project, timeout: 10_000, windowsHide: true });
  config.roots = [project, extra];
  const dirs = new Set<string>();
  const open = async () => {
    const ctx = createContext(config, { seedReal: false, discoverVault: false, activityBackground: false,
      nativeHostFlags: { shadowDb: true, orchestrationV2: true, agentsSqlite: sqlite, roomsSqlite: sqlite } });
    standInAgentPlaces(ctx);
    if (!ctx.store.state.projects.length) ctx.store.state.projects.push({ id: 'garden', name: 'Garden', rootPath: project, archived: false } as never);
    const managed = ctx.agents.managed!;
    const start = vi.fn(() => { throw new Error('Fixture must never start a provider'); });
    (managed as any).deps.adapters = { claude: { start, models: async () => [] } };
    vi.spyOn(managed, 'catalog').mockResolvedValue({ models: [{ id: 'fixture' }], defaults: { model: 'fixture' } } as never);
    vi.spyOn(ctx.worktrees, 'ensure').mockImplementation(async () => {
      const cwd = path.join(project, randomUUID());
      fs.mkdirSync(cwd);
      dirs.add(cwd);
      return { cwd, path: cwd, branch: 'fixture' } as never;
    });
    vi.spyOn(ctx.worktrees, 'isAgentWorktree').mockImplementation(dir => dirs.has(dir));
    const sent: string[] = [];
    const send = vi.spyOn(managed, 'send').mockImplementation(async (id, input, options) => {
      const refusal = options?.onlyIf?.();
      if (refusal) throw new Error(refusal);
      sent.push(id);
      return { id: managed.sendActionId(input.idempotencyKey), delivery: 'acknowledged' } as never;
    });
    await ctx.nativeHosts!.start();
    const orch = ctx.nativeHosts!.orchestrationV2!, app = createApp(ctx), auth = ownerAct(ctx);
    const post = (url: string, body: unknown) => call(app, 'POST', '/api/native-hosts/swarm/' + url, body, auth);
    const configure = (s: ManagedSession, changes: Partial<ManagedConfig>, confirmWiden = false, revision = s.configVersion) =>
      call(app, 'POST', '/api/managed/sessions/' + s.id + '/config',
        { revision, config: { ...s.config, ...changes }, ...(confirmWiden ? { confirmWiden } : {}) }, auth);
    const plan = async (attached?: string) => {
      const draft = draftFor(attached);
      const first = planStart(draft, Date.now(), { preview: previewDraftPermissions(draft) })[0];
      if (first?.kind !== 'create') throw new Error('No create');
      const preview = await post('preview-permissions', first.input.plannedTeam);
      expect(preview.status).toBe(200);
      const steps = planStart(draft, Date.now(), { preview: preview.json.preview });
      const create = steps[0], worker = steps.find(s => s.kind === 'worker');
      if (create?.kind !== 'create' || worker?.kind !== 'worker') throw new Error('Missing start plan');
      return { input: create.input, worker: worker.input, preview: preview.json.preview };
    };
    const setup = async (attached?: string) => {
      const { input, worker } = await plan(attached);
      const result = await post('runs', input);
      expect(result.status, JSON.stringify(result.json)).toBe(200);
      const id: string = result.json.run.id;
      const add = () => post('runs/' + id + '/workers', worker);
      const builder = await add();
      expect(builder.status, JSON.stringify(builder.json)).toBe(200);
      const leadId = attached ?? orch.getRunAgentBinding(id, result.json.leadAgentId)!.managedSessionId;
      return { id, add, lead: managed.get(leadId), member: managed.get(builder.json.binding.managedSessionId),
        agentId: builder.json.binding.agentId as string, leadAgentId: result.json.leadAgentId as string };
    };
    const close = async () => {
      await ctx.rooms.stop();
      ctx.orchestration.stop();
      await managed.shutdown();
      await ctx.nativeHosts?.stop();
      await ctx.tokenSessions?.stop();
      vi.restoreAllMocks();
      expect(start).not.toHaveBeenCalled();
    };
    return { open, ctx, app, auth, orch, extra, managed, post, configure, plan, setup, close, sent, send };
  };
  return open();
}

it.each([true, false])('persists only the confirmed revision across restart, including a helper and a later narrowing (SQLite %s)', async sqlite => {
  let f = await fixture(sqlite);
  try {
    const { id, member, agentId, add } = await f.setup();
    const frozen = f.orch.getRunMeta(id)?.reviewed;
    const revision = member.configVersion;
    const request: Partial<ManagedConfig> = { locations: [{ path: f.extra, write: true }], network: 'ask', domains: ['garden.invalid'], role: 'test' };
    const unapproved = await f.configure(member, request);
    expect(unapproved.json.code, JSON.stringify(unapproved.json)).toBe('CONFIRM_REQUIRED');
    expect(member.configVersion).toBe(revision);
    expect(member.swarmApproval).toBeUndefined();
    member.execution = 'running';
    expect((await f.configure(member, request, true)).status).toBe(409);
    member.execution = 'idle';
    const accepted = await f.configure(member, request, true);
    expect(accepted.status, JSON.stringify(accepted.json)).toBe(200);
    expect(member.swarmApproval).toMatchObject({ sessionId: member.id, runIds: [id], revision: revision + 1 });
    expect(JSON.stringify(member.swarmApproval)).not.toContain('garden.invalid');
    expect((await f.configure(member, request, true, revision)).status).toBe(200);
    expect(member.configVersion).toBe(revision + 1);
    expect((await f.configure(member, { network: 'on' }, true, revision)).status).toBe(409);
    expect(f.orch.startRun(id).status).toBe('running');
    const helper = await add();
    expect(helper.status).toBe(200);
    const later = f.managed.get(helper.json.binding.managedSessionId);
    expect(later.config.network).toBe('off');
    expect((await f.configure(later, { network: 'on' }, true)).status).toBe(200);
    expect(later.swarmApproval?.runIds).toEqual([id]);
    f.orch.pauseRun(id);
    await f.close();
    f = await f.open();
    expect(f.orch.getRunMeta(id)?.reviewed).toEqual(frozen);
    const after = f.managed.get(member.id);
    expect(after.swarmApproval).toEqual(member.swarmApproval);
    expect(f.orch.startRun(id).status).toBe('running');
    const validate = () => f.orch.dispatcher.validateLiveBoundSessionForRun(id, agentId, member.id);
    expect(validate()).toBeTruthy();
    after.configVersion++;
    expect(validate).toThrow(/Ground rules/);
    after.configVersion--;
    const narrowed = await f.configure(after, { network: 'off', domains: [], locations: [], role: 'review' });
    expect(narrowed.status, JSON.stringify(narrowed.json)).toBe(200);
    expect(validate()).toBeTruthy();
    after.config = { ...after.config, ...request };
    expect(validate).toThrow(/Ground rules/);
    expect((await f.configure(after, { model: 'unrelated' })).status).not.toBe(200);
    expect(f.sent).toEqual([]);
  } finally { await f.close(); }
}, 45_000);

it('stops a wider attached coordinator at create, start and kickoff, then honors an authorized edit', async () => {
  const f = await fixture();
  try {
    const lead = f.managed.create({ provider: 'claude', projectId: 'garden', title: 'Planner', idempotencyKey: randomUUID(), config: base });
    const original = lead.config, { input } = await f.plan(lead.id);
    lead.config = { ...original, locations: [{ path: f.extra, write: true }], mcpRead: ['PrivateFixture'] };
    const changed = await f.post('runs', input);
    expect(changed.status).toBe(409);
    expect(changed.json.code).toBe('SCOPE_BROADENED');
    const review = await f.plan(lead.id);
    expect(review.preview.participants[0].plainScope).toMatch(/extra writable folder.*read-only MCP/);
    expect(JSON.stringify(review.preview)).not.toContain('PrivateFixture');
    lead.config = original;
    const { id } = await f.setup(lead.id);
    lead.config = { ...original, mcp: ['another'] };
    const run = '/api/native-hosts/swarm/runs/' + id;
    const denied = await call(f.app, 'PATCH', run, { status: 'running' }, f.auth);
    expect(denied.status).toBeGreaterThanOrEqual(400);
    expect(f.orch.runs.getRun(id)?.status).toBe('pending');
    lead.config = original;
    f.orch.startRun(id);
    lead.config = { ...original, grants: ['planning'] };
    const stopped = await f.ctx.nativeHosts!.kickoffRunLead(id);
    expect(stopped.state).toBe('refused');
    expect(stopped.error).toMatch(/Ground rules/);
    expect(f.orch.outbox.getByOperationId(stopped.operationId)).toBeUndefined();
    expect(f.send).not.toHaveBeenCalled();
    lead.config = original;
    const allowed = await f.configure(lead, { network: 'ask', domains: ['garden.invalid'] }, true);
    expect(allowed.status, JSON.stringify(allowed.json)).toBe(200);
    expect(lead.swarmApproval?.runIds).toEqual([id]);
    const started = await f.ctx.nativeHosts!.kickoffRunLead(id);
    expect(started.ok, JSON.stringify(started)).toBe(true);
    expect(f.sent).toEqual([lead.id]);
    const state = await call(f.app, 'GET', '/api/native-hosts/swarm/state', undefined, f.auth);
    const current = state.json.agents.find((a: { managedSessionId: string }) => a.managedSessionId === lead.id);
    expect(current.currentPermissions).toContain('1 allowed destination');
  } finally { await f.close(); }
}, 45_000);

it('checks live worker scope at mounted dispatch before a send and admits a deliberate participant edit', async () => {
  const f = await fixture();
  try {
    const { id, member, agentId } = await f.setup();
    f.orch.startRun(id);
    const dispatch = async () => {
      const task = await f.post('tasks', { runId: id, projectId: 'garden', title: 'Make the plan', description: 'Fixture' });
      expect(task.status, JSON.stringify(task.json)).toBe(200);
      return f.post('runs/' + id + '/dispatch', { taskId: task.json.task.id, agentId });
    };
    const initial = member.config;
    member.config = { ...initial, locations: [{ path: f.extra, write: true }] };
    const denied = await dispatch();
    expect(denied.status, JSON.stringify(denied.json)).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(denied.json)).toMatch(/Ground rules/);
    expect(f.send).not.toHaveBeenCalled();
    member.config = initial;
    const approved = await f.configure(member, { locations: [{ path: f.extra, write: true }] }, true);
    expect(approved.status, JSON.stringify(approved.json)).toBe(200);
    let lastCheck: string | undefined;
    f.send.mockImplementationOnce(async (_id, _input, options) => {
      const saved = member.config;
      member.config = { ...saved, mcp: ['late'] };
      lastCheck = options?.onlyIf?.();
      member.config = saved;
      throw new Error(lastCheck ?? 'late change was missed');
    });
    expect((await dispatch()).status).toBeGreaterThanOrEqual(400);
    expect(lastCheck).toMatch(/Ground rules/);
    expect(f.sent).toEqual([]);
    const allowed = await dispatch();
    expect(allowed.status, JSON.stringify(allowed.json)).toBe(200);
    expect(f.sent).toEqual([member.id]);
  } finally { await f.close(); }
}, 45_000);

it.each(['paused', 'pending'] as const)('retires removed positions in a %s run, preserves history and holds a missing lead', async status => {
  let f = await fixture();
  try {
    const { id, member, agentId, lead, leadAgentId, add } = await f.setup();
    if (status === 'paused') { f.orch.startRun(id); f.orch.pauseRun(id); }
    f.managed.archive(member.id);
    expect(() => f.orch.startRun(id)).toThrow(/unavailable/);
    const removed = await f.post('runs/' + id + '/agents/' + agentId + '/remove', {});
    expect(removed.status, JSON.stringify(removed.json)).toBe(200);
    expect(f.orch.listRunAgents(id).some(b => b.managedSessionId === member.id)).toBe(false);
    expect(f.managed.get(member.id).archivedAt).toBeTruthy();
    const helper = await add();
    expect(helper.status, JSON.stringify(helper.json)).toBe(200);
    expect(helper.json.binding.reviewedSlot).toBeUndefined();
    expect(helper.json.binding.reviewedHelper).toBeDefined();
    expect((await add()).status).toBeGreaterThanOrEqual(400);
    await f.close();
    f = await f.open();
    expect(f.orch.startRun(id).status).toBe('running');
    expect(() => f.orch.dispatcher.validateLiveBoundSessionForRun(id, agentId, member.id)).toThrow(/removed|unavailable/);
    f.orch.pauseRun(id);
    f.managed.archive(lead.id);
    expect(() => f.orch.startRun(id)).toThrow(/unavailable|coordinator/);
    const cleared = await f.orch.removeAgent(id, leadAgentId);
    expect(cleared.clearedCoordinator).toBe(true);
    expect(() => f.orch.startRun(id)).toThrow(/Lead Agent/);
    const replacement = await f.orch.assignRunLead(id, { mode: 'scoped', provider: 'claude', label: 'Replacement' });
    expect(replacement.leadAgentId).not.toBe(leadAgentId);
    expect(f.orch.startRun(id).coordinatorAgentId).toBe(replacement.leadAgentId);
    expect(f.managed.get(lead.id).archivedAt).toBeTruthy();
    expect(f.sent).toEqual([]);
  } finally { await f.close(); }
}, 45_000);

it('accepts a narrowed attached worker, drops the pending requirement on removal and keeps the conversation', async () => {
  const f = await fixture();
  try {
    const member = f.managed.create({ provider: 'claude', title: 'Attached', projectId: 'garden', idempotencyKey: randomUUID(),
      config: { ...base, role: 'edit', policy: 'workspace', locations: [{ path: f.extra, write: true }] } });
    const draft = draftFor();
    const attached: SwarmDraft = { ...draft, teammates: [{ ...draft.teammates[0]!,
      source: { kind: 'existing', agentId: member.id, title: 'Attached', provider: 'claude' } }] };
    const preview = previewDraftPermissions(attached, { existingSessions: [member] });
    const create = planStart(attached, Date.now(), { preview })[0];
    if (create?.kind !== 'create') throw new Error('No create');
    expect((await f.configure(member, { locations: [] })).status).toBe(200);
    const result = await f.post('runs', create.input);
    expect(result.status, JSON.stringify(result.json)).toBe(200);
    const id = result.json.run.id, worker = f.orch.listRunAgents(id).find(b => b.managedSessionId === member.id)!;
    expect(worker.kind).toBe('attached_existing');
    expect((await f.configure(member, { network: 'ask' }, true)).status).toBe(200);
    expect(member.swarmApproval?.runIds).toEqual([id]);
    expect((await f.orch.removeAgent(id, worker.agentId)).removed).toBe(true);
    expect(f.orch.startRun(id).status).toBe('running');
    expect(() => f.orch.dispatcher.validateLiveBoundSessionForRun(id, worker.agentId, member.id)).toThrow(/removed/);
    expect(f.managed.get(member.id).archivedAt).toBeUndefined();
    expect(f.sent).toEqual([]);
  } finally { await f.close(); }
}, 45_000);

it('uses the existing owner and provider checks for MCP and grants across the lead’s active runs only', async () => {
  const f = await fixture();
  try {
    vi.spyOn(f.managed, 'mcpServers').mockReturnValue([{ name: 'fixture', available: true, local: true, source: 'fake', transport: 'stdio' }]);
    const lead = f.managed.create({ provider: 'claude', title: 'Planner', projectId: 'garden', idempotencyKey: randomUUID(), config: base });
    const first = await f.setup(lead.id), second = await f.setup(lead.id), separate = await f.setup();
    expect((await f.configure(lead, { mcp: ['missing'] }, true)).status).not.toBe(200);
    const proposal: Partial<ManagedConfig> = { mcp: ['fixture'], grants: ['planning'] };
    const noOwner = await call(f.app, 'POST', '/api/managed/sessions/' + lead.id + '/config',
      { revision: lead.configVersion, config: { ...lead.config, ...proposal }, confirmWiden: true });
    expect(noOwner.status).not.toBe(200);
    expect((await f.configure(lead, proposal)).json.code).toBe('CONFIRM_REQUIRED');
    const allowed = await f.configure(lead, proposal, true);
    expect(allowed.status, JSON.stringify(allowed.json)).toBe(200);
    expect(lead.swarmApproval?.runIds.slice().sort()).toEqual([first.id, second.id].sort());
    expect(separate.lead.swarmApproval).toBeUndefined();
    const original = f.orch.getRunMeta(first.id)!.reviewed!;
    f.orch.setRunMeta(first.id, { reviewed: { ...original, maxExtra: 10 } });
    expect(f.orch.getRunMeta(first.id)!.reviewed).toEqual(original);
    expect(f.orch.startRun(first.id).status).toBe('running');
    expect(f.orch.startRun(second.id).status).toBe('running');
    const narrower = await f.configure(lead, { mcp: [], mcpRead: ['fixture'], grants: [] });
    expect(narrower.status, JSON.stringify(narrower.json)).toBe(200);
    expect(f.orch.startRun(first.id).status).toBe('running');
    expect((await f.configure(lead, { mcp: ['fixture'], mcpRead: [] })).json.code).toBe('CONFIRM_REQUIRED');
    expect(f.sent).toEqual([]);
  } finally { await f.close(); }
}, 45_000);

it('rolls back the configuration and approval together after a failed durable save', async () => {
  let f = await fixture(true);
  try {
    const { member, id } = await f.setup();
    const revision = member.configVersion;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(f.ctx.orchestration.store, 'save').mockImplementationOnce(() => { throw new Error('simulated save failure'); });
    const failed = await f.configure(member, { network: 'on' }, true);
    expect(failed.status).toBeGreaterThanOrEqual(400);
    logged.mockRestore();
    expect(f.managed.get(member.id).swarmApproval).toBeUndefined();
    expect(f.managed.get(member.id).configVersion).toBe(revision);
    await f.close();
    f = await f.open();
    const live = f.managed.get(member.id);
    expect(live.configVersion).toBe(revision);
    expect(live.swarmApproval).toBeUndefined();
    live.config = { ...live.config, network: 'on' };
    expect(() => f.orch.startRun(id)).toThrow(/Ground rules/);
    expect(f.sent).toEqual([]);
  } finally { await f.close(); }
}, 45_000);

it('limits an owner change to the exact reviewed participant and fails closed on a stale receipt', () => {
  const session = { id: 'attached', configVersion: 4, config: base, provider: 'claude' } as ManagedSession;
  const initial = { sessionId: session.id, config: base, provider: 'claude' } as const;
  const next = { ...base, network: 'on' } as const;
  const receipt = participantApproval(session, next, new Map([['first', initial], ['second', initial]]))!;
  expect(receipt).toMatchObject({ sessionId: 'attached', runIds: ['first', 'second'], revision: 5 });
  const live = { ...session, configVersion: 5, config: next, swarmApproval: receipt };
  for (const id of ['first', 'second']) expect(withinReviewedPermissions(approvedParticipant(id, initial, live)!, live)).toBe(true);
  expect(withinReviewedPermissions(approvedParticipant('unrelated', initial, live)!, live)).toBe(false);
  expect(approvedParticipant('first', initial, { ...live, id: 'other' })).toBeUndefined();
  expect(session.swarmApproval).toBeUndefined();
  expect(() => participantApproval({ ...session, config: next }, next, new Map([['first', initial]]))).toThrow(/outside/);
});

it.each(['refused', 'unknown', 'superseded'])('RC custody S3 kickoff cancellation is bounded to the original attempt (%s)', async mode => {
  const f = await fixture();
  try {
    const { id, leadAgentId } = await f.setup();
    f.orch.startRun(id);
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    f.send.mockImplementationOnce(async (_sid, _input, options) => {
      entered();
      await held;
      const refusal = options?.onlyIf?.();
      expect(refusal).toBeTruthy();
      return { id: 'no-send', delivery: 'cancelled', error: refusal, settled: true, uncertain: mode === 'unknown' } as never;
    });
    const sending = f.ctx.nativeHosts!.kickoffRunLead(id);
    await Promise.race([waiting, sending]);
    const op = getSwarmLeadKickoffRecord(f.orch, id)!.operationId;
    if (mode === 'superseded') {
      f.orch.db.rawDb.prepare('UPDATE outbox SET fencing_epoch=fencing_epoch+1 WHERE operation_id=?').run(op);
    } else {
      expect((await f.orch.stopAgent(id, leadAgentId)).stopState).toBe('stop_unconfirmed');
    }
    release();
    expect((await sending).ok).toBe(false);
    const state = mode === 'superseded' ? 'submitting' : mode === 'refused' ? 'failed' : 'uncertain';
    expect(getSwarmLeadKickoffRecord(f.orch, id)?.state).toBe(state);
    expect(f.orch.outbox.getByOperationId(op)?.state).toBe(state);
    expect(f.orch.listRunningAgentIds(id)).not.toContain(leadAgentId);
    if (mode !== 'superseded') expect(f.orch.dispatcher.isParticipantStopping(id, leadAgentId)).toBe(mode === 'unknown');
  } finally { await f.close(); }
}, 45_000);

it.each(['run', 'agent', 'remove'])('RC custody S3 a late kickoff cannot outlive %s', async mode => {
  const f = await fixture();
  try {
    const { id, leadAgentId } = await f.setup();
    f.orch.startRun(id);
    let admitted!: () => void, release!: () => void;
    const entered = new Promise<void>(resolve => { admitted = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    f.send.mockImplementationOnce(async (_id, input, options) => {
      expect(options?.onlyIf?.()).toBeUndefined();
      admitted();
      await held;
      return { id: f.managed.sendActionId(input.idempotencyKey), delivery: 'acknowledged' } as never;
    });
    const sending = f.ctx.nativeHosts!.kickoffRunLead(id);
    await Promise.race([entered, sending]);
    expect(getSwarmLeadKickoffRecord(f.orch, id)?.state).toBe('submitting');
    const stop = mode === 'run' ? await f.orch.stopRun(id)
      : mode === 'agent' ? await f.orch.stopAgent(id, leadAgentId) : (await f.orch.removeAgent(id, leadAgentId)).stopResult;
    release();
    const ack = await sending;
    expect.soft(stop.stopState).toBe('stop_unconfirmed');
    expect.soft(ack.ok).toBe(false);
    expect.soft(getSwarmLeadKickoffRecord(f.orch, id)?.state).not.toBe('committed');
    expect.soft(f.orch.outbox.getByOperationId(ack.operationId)?.state).not.toBe('completed');
    expect(f.orch.listRunningAgentIds(id)).not.toContain(leadAgentId);
  } finally { await f.close(); }
}, 45_000);

it('RC custody X1 a persisted kickoff protects its session from another run after restart', async () => {
  let f = await fixture(true);
  try {
    const lead = f.managed.create({ provider: 'claude', projectId: 'garden', title: 'Planner', idempotencyKey: randomUUID(), config: base });
    const first = await f.setup(lead.id), second = await f.setup(lead.id);
    f.orch.startRun(first.id);
    f.orch.startRun(second.id);
    const prior = await f.ctx.nativeHosts!.kickoffRunLead(first.id);
    expect(prior.ok, JSON.stringify(prior)).toBe(true);
    const kickoff = await f.ctx.nativeHosts!.kickoffRunLead(second.id);
    expect(kickoff.ok, JSON.stringify(kickoff)).toBe(false);
    expect(f.sent).toEqual([lead.id]);
    // Recreate the overlapping persisted records written by the older build.
    const previous = getSwarmLeadKickoffRecord(f.orch, first.id)!;
    const conflict = { ...previous, runId: second.id, operationId: 'kickoff:' + second.id, idempotencyKey: 'swarm-v2:kickoff:' + second.id };
    f.orch.db.rawDb.prepare('INSERT INTO metadata(key, value) VALUES (?, ?)').run('orch_v2:kickoff:' + second.id, JSON.stringify(conflict));
    await f.close();
    f = await f.open();
    const record = getSwarmLeadKickoffRecord(f.orch, second.id);
    expect(first.id).not.toEqual(second.id);
    expect(record?.managedSessionId).toBe(lead.id);
    const interrupt = vi.spyOn(f.managed, 'interrupt').mockResolvedValue({ ok: true } as never);
    const result = await f.orch.stopRun(first.id);
    expect.soft(interrupt).not.toHaveBeenCalled();
    expect(result.stopState).toBe('stop_unconfirmed');
  } finally { await f.close(); }
}, 45_000);

it('RC custody S4 HTTP stop and removal preserve a named per-agent recovery path', async () => {
  const f = await fixture();
  try {
    const { id, agentId, member } = await f.setup();
    f.orch.startRun(id);
    const task = f.orch.runs.createTask({ runId: id, title: 'Work', description: 'Assigned', assignedAgentId: agentId });
    await f.orch.dispatchTask({ runId: id, taskId: task.id, agentId });
    vi.spyOn(f.managed, 'interrupt').mockRejectedValue(new Error('No confirmation'));
    for (const action of ['stop', 'remove']) {
      const response = await f.post('runs/' + id + '/agents/' + agentId + '/' + action, {});
      expect(response.status).toBe(200);
      const stop = action === 'stop' ? response.json.result : response.json.result.stopResult;
      expect(stop.stopState).toBe('stop_unconfirmed');
      const { json: state } = await call(f.app, 'GET', '/api/native-hosts/swarm/state', undefined, f.auth);
      const run = state.runs.find((r: { id: string }) => r.id === id);
      const m = teamOf(run, state).find(t => t.sessionId === member.id);
      const items = needsYou(run, state, [], Date.now());
      const waiting = waitingSessions(items, run, state);
      expect.soft(m?.removed).toBe(action === 'remove');
      expect.soft(m && memberState(m, run, waiting).words).toMatch(/unconfirmed|not confirmed/i);
      expect.soft(waiting.has(member.id)).toBe(true);
      expect.soft(items.find(i => i.kind === 'custody')).toMatchObject({ agentId, text: expect.stringContaining('Builder') });
    }
  } finally { await f.close(); }
}, 45_000);

it('RC custody S6 rechecks live reviewer scope, pending stop and every worker alias', async () => {
  const f = await fixture();
  try {
    const { id, agentId, member, leadAgentId, lead } = await f.setup();
    f.orch.startRun(id);
    const task = f.orch.runs.createTask({ runId: id, title: 'Review', description: 'Plan', assignedAgentId: leadAgentId });
    for (const alias of [leadAgentId, lead.id, legacyOrchestrationAgentId(lead.id)]) {
      expect.soft(workedTask(f.orch, task, alias), alias).toBe(true);
    }
    const tools = createSwarmReviewHostTools({ orch: f.orch, session: member, getTrustedRepoAliases: () => ['garden'] });
    const tool = tools.find(t => t.name === 'swarm_record_review')!;
    const review = async (callId: string) => {
      const result = await tool.run(tool.input.parse({ taskId: task.id, verdict: 'approved' }), { callId });
      return JSON.parse(typeof result === 'string' ? result : result.text);
    };
    const httpReview = (reviewerAgentId: string) => f.post('reviews', {
      projectId: 'garden', reviewerAgentId, targetRef: 'plan', taskId: task.id,
    });
    expect((await httpReview(legacyOrchestrationAgentId(lead.id))).status).toBe(409);
    const original = member.config;
    member.config = { ...original, access: 'standard', network: 'on' };
    expect((await httpReview(member.id)).status).toBeGreaterThanOrEqual(400);
    expect.soft(await review('drift')).toMatchObject({ ok: false });
    member.config = original;
    const work = f.orch.runs.createTask({ runId: id, title: 'Separate', description: 'Other work' });
    await f.orch.dispatchTask({ runId: id, taskId: work.id, agentId });
    let release!: () => void, entered!: () => void;
    const wait = new Promise<void>(r => { release = r; }), active = new Promise<void>(r => { entered = r; });
    vi.spyOn(f.managed, 'interrupt').mockImplementationOnce(async () => { entered(); await wait; throw new Error('Unknown'); });
    const stopping = f.orch.stopAgent(id, agentId);
    await Promise.race([active, stopping]);
    try { expect.soft(await review('stopping')).toMatchObject({ ok: false }); } finally { release(); await stopping; }
    expect(await review('unconfirmed')).toMatchObject({ ok: false });
    expect((await httpReview(agentId)).status).toBeGreaterThanOrEqual(400);
  } finally { await f.close(); }
}, 45_000);

it('RC custody S7 reviewed attached coordinator replacement requires fresh owner review', async () => {
  let f = await fixture(true);
  try {
    const create = (title: string) => f.managed.create({ provider: 'claude', projectId: 'garden', title, idempotencyKey: randomUUID(), config: base });
    const original = create('Planner'), next = create('Replacement');
    const { id, leadAgentId } = await f.setup(original.id);
    f.orch.startRun(id);
    const first = await f.ctx.nativeHosts!.kickoffRunLead(id);
    expect(first.ok).toBe(true);
    vi.spyOn(f.managed, 'interrupt').mockResolvedValue({ ok: true } as never);
    expect((await f.orch.removeAgent(id, leadAgentId)).stopResult.stopState).toBe('stopped');
    f.orch.pauseRun(id);
    const url = '/api/native-hosts/swarm/runs/' + id + '/lead';
    const patch = (agentId: string, reviewedReplacement?: string) =>
      call(f.app, 'PATCH', url, { mode: 'existing', agentId, reviewedReplacement }, f.auth);
    for (const denied of [await call(f.app, 'PATCH', url, { mode: 'scoped', provider: 'claude' }, f.auth), await patch(next.id), await patch(original.id)]) {
      expect(denied.status, JSON.stringify(denied.json)).toBeGreaterThanOrEqual(400);
    }
    const preview = () => f.post('runs/' + id + '/lead/preview', { agentId: next.id });
    const before = await preview();
    expect(before.status, JSON.stringify(before.json)).toBe(200);
    expect(before.json.scope).toBeTruthy();
    next.config = { ...next.config, network: 'on' };
    expect((await patch(next.id, before.json.fingerprint)).status).toBeGreaterThanOrEqual(400);
    const reviewed = await preview();
    expect(reviewed.json.fingerprint).not.toBe(before.json.fingerprint);
    const result = await patch(next.id, reviewed.json.fingerprint);
    expect(result.status, JSON.stringify(result.json)).toBe(200);
    await f.close();
    f = await f.open();
    expect(f.orch.isAgentRemovedFromRun(id, leadAgentId)).toBe(true);
    expect(f.orch.startRun(id).coordinatorAgentId).toBe(result.json.leadAgentId);
    expect(f.sent).toEqual([]);
    const kickoff = await f.ctx.nativeHosts!.kickoffRunLead(id);
    expect(kickoff.ok, JSON.stringify(kickoff)).toBe(true);
    expect(kickoff.operationId).not.toBe(first.operationId);
    expect(f.sent).toEqual([next.id]);
  } finally { await f.close(); }
}, 45_000);

it('keeps authoritative membership exact through dispatcher scoped-worker conflict and active-run export paths', async () => {
  const assertAllExports = (dataDir: string, tag: string) => {
    const db = LatticeDb.open(dataDir);
    try {
      const authoritative = loadOrchestrationStateFromSqlite(db);
      const expected = authoritative.managed.sessions.map(s => s.id).sort();
      const diagnostic = exportSqliteAgentsToJson(dataDir, { db, outputPath: path.join(dataDir, `${tag}-diagnostic.json`) });
      expect.soft(diagnostic.legacyState.managed.sessions.map(s => s.id).sort(), `${tag}: TS diagnostic membership`).toEqual(expected);
      expect.soft(verifyLegacyExportParity(readAgentsExportDocumentFromDb(db), authoritative, diagnostic.legacyState, true), `${tag}: TS diagnostic parity`).toEqual([]);

      const tampered = structuredClone(diagnostic.legacyState);
      tampered.managed.sessions.push({
        ...structuredClone(tampered.managed.sessions[0]!),
        id: `${tag}-forged-extra`,
        key: `managed:claude:${tag}-forged-extra`,
      });
      expect.soft(verifyLegacyExportParity(readAgentsExportDocumentFromDb(db), authoritative, tampered, true).some(d => d.includes(`${tag}-forged-extra`) && d.includes('unexpected extra session')), `${tag}: parity rejects tampering`).toBe(true);

      const rollback = exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true, db });
      expect.soft(rollback.legacyState.managed.sessions.map(s => s.id).sort(), `${tag}: TS rollback membership`).toEqual(expected);
    } finally {
      db.close();
    }

    const cliPath = path.join(dataDir, `${tag}-cli.json`);
    execFileSync(process.execPath, [path.join(path.resolve('.'), 'scripts', 'export-agents-json.mjs'), '--data-dir', dataDir, '--out', cliPath], { cwd: path.resolve('.'), stdio: 'pipe', timeout: 30_000 });
    const cli = JSON.parse(fs.readFileSync(cliPath, 'utf8')) as LegacyStateExportDocument;
    const dbAfter = LatticeDb.open(dataDir, { readOnly: true });
    try {
      const expected = loadOrchestrationStateFromSqlite(dbAfter).managed.sessions;
      expect.soft(cli.managed.sessions.map(s => s.id).sort(), `${tag}: CLI membership`).toEqual(expected.map(s => s.id).sort());
      expect.soft(cli.managed.sessions.map(s => ({ id: s.id, provider: s.provider, cwd: s.cwd })).sort((a, b) => a.id.localeCompare(b.id)), `${tag}: CLI provider/cwd parity`).toEqual(expected.map(s => ({ id: s.id, provider: s.provider, cwd: s.cwd })).sort((a, b) => a.id.localeCompare(b.id)));
    } finally {
      dbAfter.close();
    }
  };

  {
    const f = await fixture(true);
    try {
      const { id } = await f.setup();
      expect(f.orch.startRun(id).status).toBe('running');
      const task = await f.post('tasks', { runId: id, projectId: 'garden', title: 'Conflict worker', description: 'Synthetic pre-submit conflict' });
      expect(task.status, JSON.stringify(task.json)).toBe(200);
      f.send.mockImplementationOnce(async (_sessionId, _input, options) => {
        const refusal = options?.onlyIf?.();
        if (refusal) throw Object.assign(new Error(refusal), { code: 'CONFLICT' });
        throw Object.assign(new Error('synthetic pre-submit conflict'), { code: 'CONFLICT' });
      });
      const refused = await f.post(`runs/${id}/dispatch`, { taskId: task.json.task.id });
      expect.soft(refused.status, JSON.stringify(refused.json)).toBeGreaterThanOrEqual(400);
      await f.close();
      assertAllExports(f.ctx.config.dataDir, 'scoped-conflict');
    } finally { await f.close(); }
  }

  {
    const f = await fixture(true);
    try {
      const { id } = await f.setup();
      expect(f.orch.startRun(id).status).toBe('running');
      const task = await f.post('tasks', { runId: id, projectId: 'garden', title: 'Active worker', description: 'Synthetic live dispatch' });
      expect(task.status, JSON.stringify(task.json)).toBe(200);
      const dispatched = await f.post(`runs/${id}/dispatch`, { taskId: task.json.task.id });
      expect.soft(dispatched.status, JSON.stringify(dispatched.json)).toBe(200);
      await f.close();
      assertAllExports(f.ctx.config.dataDir, 'active-run');
    } finally { await f.close(); }
  }
}, 90_000);

it('E1 compensates the only worker and never exports its retained run execution as a conversation', async () => {
  const f = await fixture(true);
  let sid = '', runId = '';
  try {
    runId = f.orch.runs.createRun({ title: 'Only worker', projectId: 'proj_garden', initialStatus: 'running' }).id;
    f.orch.authorizeRunGrant(runId, { authorizedBy: 'owner', allowScopedWorkers: true, expiresAt: new Date(Date.now() + 600_000).toISOString() });
    const task = f.orch.runs.createTask({ runId, title: 'One worker', description: 'Synthetic refusal' });
    f.send.mockImplementationOnce(async (id, _input, options) => {
      expect(options?.onlyIf?.()).toBeUndefined();
      sid = id;
      throw Object.assign(new Error('pre-submit conflict'), { code: 'CONFLICT' });
    });
    await expect(f.orch.dispatchTask({ runId, taskId: task.id, workerSpec: { provider: 'claude', label: 'Temporary' },
      trustedRepoAliases: ['garden', 'proj_garden'] })).rejects.toThrow(/pre-submit conflict/);
    expect(sid).toBeTruthy();
    expect(f.orch.listRunAgents(runId)).toEqual([]);
  } finally { await f.close(); }
  const dataDir = f.ctx.config.dataDir, db = LatticeDb.open(dataDir);
  try {
    const state = loadOrchestrationStateFromSqlite(db);
    expect(state.managed.sessions).toEqual([]);
    const execId = toExecutionSessionId(sid + ':run:' + runId);
    const retained = db.rawDb.prepare('SELECT state, custody_state, ended_at FROM execution_sessions WHERE id = ?').get(execId);
    if (retained) expect.soft(retained).toMatchObject({ state: 'stopped', custody_state: 'released', ended_at: expect.any(String) });
    expect.soft(db.rawDb.prepare('SELECT status FROM agents WHERE id = ?').get(canonicalManagedAgentId(sid))).toEqual({ status: 'tombstoned' });
    const diagnostic = exportSqliteAgentsToJson(dataDir, { db, outputPath: path.join(dataDir, 'diag.json') });
    const rollback = exportSqliteAgentsToLegacyStateJson(dataDir, { liveRollback: true, db });
    for (const result of [diagnostic, rollback]) {
      expect.soft(result.verifiedOnDisk).toBe(true);
      expect.soft(result.legacyState.managed.sessions.map(s => s.id)).toEqual([]);
    }
  } finally { db.close(); }
  const cliPath = path.join(dataDir, 'only-cli.json');
  execFileSync(process.execPath, [path.resolve('scripts/export-agents-json.mjs'), '--data-dir', dataDir, '--out', cliPath], { stdio: 'pipe', timeout: 30_000 });
  expect((JSON.parse(fs.readFileSync(cliPath, 'utf8')) as LegacyStateExportDocument).managed.sessions.map(s => s.id)).toEqual([]);
}, 45_000);

it('Packet S recovery S-2 keeps the failed worker and its folder together, then admits a distinct fresh attempt', async () => {
  const f = await fixture(true);
  try {
    const runId = f.orch.runs.createRun({ title: 'Retry', projectId: 'proj_garden', initialStatus: 'running' }).id;
    f.orch.authorizeRunGrant(runId, { authorizedBy: 'owner', allowScopedWorkers: true, expiresAt: new Date(Date.now() + 600_000).toISOString() });
    const taskId = f.orch.runs.createTask({ runId, title: 'Retry once', description: 'Fixture' }).id;
    const attempt = () => f.orch.dispatchTask({ runId, taskId, workerSpec: { provider: 'claude', label: 'Fresh' },
      trustedRepoAliases: ['garden', 'proj_garden'] });
    const discard = vi.spyOn(f.ctx.worktrees, 'discard').mockResolvedValue(undefined as never);
    let failed = '';
    f.send.mockImplementationOnce(async (sessionId, input, options) => {
      expect(options?.onlyIf?.()).toBeUndefined();
      failed = sessionId;
      const now = new Date().toISOString();
      const action = { id: randomUUID(), key: input.idempotencyKey, sessionId, digest: 'fixture', kind: 'send',
        delivery: 'failed', error: 'First send failed', stage: 'terminal', createdAt: now, updatedAt: now } as const;
      f.ctx.orchestration.store.state.managed.actions.push(action);
      return action as never;
    });
    await expect(attempt()).rejects.toThrow(/First send failed/);
    expect(f.managed.get(failed)).toBeTruthy();
    expect.soft(discard).not.toHaveBeenCalled();
    expect.soft(f.orch.listRunAgents(runId).map(a => a.managedSessionId)).toContain(failed);
    expect.soft(f.orch.runs.getTask(taskId)?.status).toBe('ready');
    const next = await attempt();
    expect(next.managedSessionId).not.toBe(failed);
    expect(f.sent).toEqual([next.managedSessionId]);
  } finally { await f.close(); }
}, 45_000);

it('Packet S recovery S-2 retries explicitly under a full reviewed roster without permitting another agent', async () => {
  let f = await fixture(true);
  try {
    const { id: runId } = await f.setup();
    f.orch.startRun(runId);
    const taskId = f.orch.runs.createTask({ runId, title: 'Recovery', description: 'One approved helper' }).id;
    const fresh = () => f.orch.dispatchTask({ runId, taskId, workerSpec: { provider: 'claude', label: 'Helper' },
      trustedRepoAliases: ['garden', 'proj_garden'] });
    let failed = '';
    f.send.mockImplementationOnce(async (sessionId, input, options) => {
      expect(options?.onlyIf?.()).toBeUndefined();
      failed = sessionId;
      const now = new Date().toISOString();
      const action = { id: randomUUID(), key: input.idempotencyKey, sessionId, digest: 'fixture', kind: 'send',
        delivery: 'failed', error: 'First send failed', stage: 'terminal', createdAt: now, updatedAt: now } as const;
      f.ctx.orchestration.store.mutate(s => s.managed.actions.push(action));
      return action as never;
    });
    await expect(fresh()).rejects.toThrow(/First send failed/);
    expect(f.orch.runs.getTask(taskId)?.status).toBe('ready');
    // The older writer left this otherwise finalized attempt in progress.
    f.orch.runs.transitionTask(taskId, 'in_progress');
    await f.close();
    f = await f.open();
    await f.orch.reconcileDispatchesOnStartup(async () => 'unknown');
    expect(f.orch.runs.getTask(taskId)?.status).toBe('ready');
    await expect(fresh()).rejects.toThrow(/distinct agent limit|another helper/);
    const binding = f.orch.listRunAgents(runId).find(b => b.managedSessionId === failed)!;
    const retried = await f.orch.dispatchTask({ runId, taskId, agentId: binding.agentId, trustedRepoAliases: ['garden', 'proj_garden'] });
    expect(retried.managedSessionId).toBe(failed);
    expect(f.sent).toEqual([failed]);
    expect(f.orch.listRunAgents(runId)).toHaveLength(3);
  } finally { await f.close(); }
}, 45_000);

it('Packet S recovery S-5 permits a Teams-style later revision inside both grants and refuses revoked reach', async () => {
  const f = await fixture(true);
  try {
    const { id, member, agentId } = await f.setup();
    const initial = member.config;
    expect((await f.configure(member, { role: 'review', network: 'off' })).status).toBe(200);
    const receipt = member.swarmApproval!;
    f.managed.configure(member.id, member.configVersion, { ...member.config }, true);
    expect(member.configVersion).toBeGreaterThan(receipt.revision);
    expect(member.swarmApproval).toEqual(receipt);
    const validate = () => f.orch.dispatcher.validateLiveBoundSessionForRun(id, agentId, member.id);
    expect.soft(validate).not.toThrow();
    f.managed.configure(member.id, member.configVersion, initial, true);
    expect(validate).toThrow(/Ground rules/);
  } finally { await f.close(); }
}, 45_000);

it('Packet S recovery S-5 unrelated edits cannot silently reapprove stale drift within the original grant', async () => {
  const f = await fixture(true);
  try {
    const { id, member, agentId } = await f.setup();
    const original = member.config;
    expect((await f.configure(member, { role: 'review', network: 'off' })).status).toBe(200);
    const narrow = member.config;
    const receipt = member.swarmApproval!;
    f.managed.configure(member.id, member.configVersion, original, true);
    const validate = () => f.orch.dispatcher.validateLiveBoundSessionForRun(id, agentId, member.id);
    expect(validate).toThrow(/Ground rules/);
    expect.soft((await f.configure(member, { model: 'fixture' })).status).toBe(409);
    expect.soft(member.swarmApproval).toEqual(receipt);
    expect.soft(validate).toThrow(/Ground rules/);
    expect((await f.configure(member, narrow)).status).toBe(200);
    expect(validate).not.toThrow();
  } finally { await f.close(); }
}, 45_000);
