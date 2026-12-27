import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { effectiveAccess, effectiveApprovals, effectiveNetwork, runsTrusted, type AgentDefaults } from '../../../shared/access.js';
import { SWARM_RUNTIMES, type SwarmRuntime } from '../../../shared/swarm-recipes.js';
import {
  detectScopeBroadening,
  editRuleWordsFromPreview,
  resolveSwarmAgentConfig,
  resolveSwarmPermissionsPreview,
  rulesSummaryFromPreview,
  toConsentSnapshot,
  type SwarmParticipantSpec,
} from '../../../shared/swarm-permissions.js';
import { rulesFromPreset, type DraftTeammate, type SwarmDraft } from '../../../client/src/swarm/model.js';
import { planStart } from '../../../client/src/swarm/start.js';
import { scopedAgentConfig, type ManagedSessionLike } from './live-bridges.js';
import { reviewedPermissions } from './reviewed-permissions.js';
import { registerSwarmRoutes, type SwarmRoutesDeps } from './routes.js';

const DEFAULT_SETS: ReadonlyArray<{ readonly label: string; readonly defaults: AgentDefaults | undefined }> = [
  { label: 'unset', defaults: undefined },
  { label: 'standard', defaults: { access: 'standard' } },
  { label: 'standard+net', defaults: { access: 'standard', network: 'on' } },
  { label: 'trusted', defaults: { access: 'standard', network: 'on', approvals: 'trusted' } },
];

const member = (provider: SwarmRuntime, role: DraftTeammate['role'], label: string = role): DraftTeammate => ({
  key: `${role}_${provider}`,
  label,
  role,
  duty: 'Fixture only',
  source: { kind: 'new', provider },
});

describe('LA-10: Swarm permission preview parity with provisioning across all 6 providers', () => {
  it('reviews the exact local runtime and model and never runs Hermes as a restricted Strata agent', () => {
    const spec = (model: string) => ({ ...member('local', 'coordinator'), source: { kind: 'new', provider: 'local', model } as const });
    const input = { coordinator: spec('hermes:default'), teammates: [], rules: { edit: true, helpers: false, maxAgents: 1 } };
    const preview = resolveSwarmPermissionsPreview(input);
    expect(preview.participants[0]).toMatchObject({ access: 'standard', network: 'on', confined: false, model: 'hermes:default' });
    expect(reviewedPermissions(preview, input, new Map()).roster[0]).toMatchObject({ model: 'hermes:default', config: { localRuntime: 'hermes' } });
    const restricted = resolveSwarmPermissionsPreview({ ...input, rules: { ...input.rules, newAgents: 'copy' } });
    expect(restricted.participants[0]?.confinementProblem).toMatch(/Hermes/);
    const changed = resolveSwarmPermissionsPreview({ ...input, coordinator: spec('strata:fixture') });
    expect(changed.aggregate.consentFingerprint).not.toBe(preview.aggregate.consentFingerprint);
    expect(detectScopeBroadening({ expectedPreview: toConsentSnapshot(preview) }, changed).reasons.join(' ')).toMatch(/model/);
  });

  it('holds inherited Gemini restrictions, keeps helpers in scope, and permits an explicit choice for this roster only', () => {
    const input = {
      coordinator: member('antigravity', 'coordinator'), teammates: [member('claude', 'builder')],
      rules: { edit: true, helpers: true, maxAgents: 4 }, availableRuntimes: ['antigravity', 'claude'] as const,
      restrictedUnavailable: { antigravity: 'Gemini cannot run: hooks run commands outside these rules.' },
    };
    const blocked = resolveSwarmPermissionsPreview(input);
    expect(blocked.participants[0]).toMatchObject({ access: 'restricted', confined: false, confinementProblem: input.restrictedUnavailable.antigravity });
    expect(() => reviewedPermissions(blocked, input, new Map())).toThrow(/hooks run commands/);
    const approved = { ...input, geminiStandard: true as const };
    const allowed = resolveSwarmPermissionsPreview(approved);
    const reviewed = reviewedPermissions(allowed, approved, new Map());
    expect(reviewed.roster[0]!.config).toMatchObject({ access: 'standard', network: 'on', approvals: 'scoped' });
    expect(reviewed.roster[1]!.config.access).toBe('restricted');
    expect(reviewed.helpers.map(h => h.provider)).not.toContain('antigravity');
    expect(reviewed.helpers.some(h => h.provider === 'claude')).toBe(true);
    expect(resolveSwarmPermissionsPreview({ ...approved, rules: { ...input.rules, newAgents: 'copy' } }).aggregate.anyBlocked).toBe(true);
    expect(resolveSwarmPermissionsPreview({ ...input, defaults: { access: 'standard' } }).aggregate.anyBlocked).toBe(false);
    expect(resolveSwarmPermissionsPreview({ ...input, restrictedUnavailable: {} }).participants[0]).toMatchObject({ access: 'restricted', confined: true });
    expect(detectScopeBroadening({ expectedPreview: toConsentSnapshot(blocked) }, allowed).broadened).toBe(true);
  });

  it('matches scopedAgentConfig identically for every provider, role, default set, and Ground rules choice', () => {
    for (const provider of SWARM_RUNTIMES) {
      for (const { label, defaults } of DEFAULT_SETS) {
        for (const newAgents of ['mine', 'copy'] as const) {
          for (const edit of [true, false] as const) {
            const coordinator: SwarmParticipantSpec = member('claude', 'coordinator', 'Coordinator');
            const teammate: SwarmParticipantSpec = member(provider, edit ? 'builder' : 'reviewer', `Mate ${provider}`);
            const preview = resolveSwarmPermissionsPreview({
              coordinator,
              teammates: [teammate],
              rules: { edit, helpers: false, maxAgents: 2, newAgents },
              ...(defaults ? { defaults } : {}),
            });
            const pMate = preview.participants[1]!;
            const asked = edit ? 'edit' : 'review';
            const req = newAgents === 'copy' ? { access: 'restricted' as const } : {};

            let provisioned: ReturnType<typeof scopedAgentConfig> | undefined;
            let caught: unknown;
            try {
              provisioned = scopedAgentConfig(provider, 'fixture', asked, req, defaults);
            } catch (err) {
              caught = err;
            }

            if (caught) {
              expect(pMate.confinementProblem, `${provider}/${label}/${newAgents}/${edit}`).toBeTruthy();
              expect(preview.aggregate.anyBlocked).toBe(true);
              expect(pMate.confined).toBe(false);
            } else {
              expect(provisioned).toBeDefined();
              if (newAgents === 'copy') expect(effectiveNetwork(provisioned!)).toBe('off');
              expect(pMate.confinementProblem).toBeUndefined();
              expect(pMate.role, `${provider}/${label}/${newAgents}/${edit} role`).toBe(provisioned!.role);
              expect(pMate.access, `${provider}/${label}/${newAgents}/${edit} access`).toBe(effectiveAccess(provider, provisioned!));
              expect(pMate.network, `${provider}/${label}/${newAgents}/${edit} network`).toBe(effectiveNetwork(provisioned!));
              expect(pMate.approvals, `${provider}/${label}/${newAgents}/${edit} approvals`).toBe(effectiveApprovals(provider, provisioned!));
              expect(pMate.trusted, `${provider}/${label}/${newAgents}/${edit} trusted`).toBe(runsTrusted(provider, provisioned!));
              expect(pMate.confined, `${provider}/${label}/${newAgents}/${edit} confined`).toBe(effectiveAccess(provider, provisioned!) === 'restricted');
            }
          }
        }
      }
    }
  });

  it('fixes Astra LA-10: mixed Claude/Codex draft with unset defaults never claims worktree-only confinement', () => {
    const draft: SwarmDraft = {
      goal: 'Add a garden calendar',
      name: 'Fixture',
      projectId: 'garden',
      branch: 'main',
      recipeId: 'feature',
      coordinator: member('claude', 'coordinator', 'Coordinator'),
      teammates: [member('codex', 'builder', 'Builder 1')],
      rules: { ...rulesFromPreset('balanced', 2), newAgents: 'mine' },
    };
    const preview = resolveSwarmPermissionsPreview({
      coordinator: draft.coordinator,
      teammates: draft.teammates,
      rules: draft.rules,
      defaults: undefined,
    });
    const plan = planStart(draft, Date.UTC(2026, 11, 11, 17), { preview });
    const create = plan.find((s) => s.kind === 'create')!;
    const worker = plan.find((s) => s.kind === 'worker')!;
    if (create.kind !== 'create' || worker.kind !== 'worker') throw new Error('missing plan');

    const cfg = scopedAgentConfig('codex', 'fixture', worker.input.role!, create.input.newAgentAccess ? { access: create.input.newAgentAccess } : {}, undefined);
    expect(cfg.access).toBe('standard');
    expect(preview.participants[0]!.confined).toBe(true); // Claude Coordinator is restricted
    expect(preview.participants[1]!.confined).toBe(false); // Codex Builder is Standard Local
    expect(preview.participants[1]!.access).toBe('standard');
    expect(preview.aggregate.allNewConfined).toBe(false);
    expect(preview.aggregate.anyUnconfined).toBe(true);

    const summary = rulesSummaryFromPreview(draft, 'Garden', preview);
    const editWords = editRuleWordsFromPreview(preview);
    expect(summary).not.toMatch(/only in their own copies|only in its own copies|your files stay|stay untouched/i);
    expect(editWords).not.toMatch(/stay untouched/i);
    expect(summary).toMatch(/aren’t limited to their copy/);
    expect(editWords).toMatch(/aren’t limited to their copy/);

    // Explicit copy choice genuinely confines both Claude & Codex
    const copyDraft: SwarmDraft = { ...draft, rules: { ...draft.rules, newAgents: 'copy' } };
    const copyPreview = resolveSwarmPermissionsPreview({
      coordinator: copyDraft.coordinator,
      teammates: copyDraft.teammates,
      rules: copyDraft.rules,
      defaults: undefined,
    });
    expect(copyPreview.aggregate.allNewConfined).toBe(true);
    expect(copyPreview.aggregate.anyUnconfined).toBe(false);
    expect(rulesSummaryFromPreview(copyDraft, 'Garden', copyPreview)).toContain('Your files aren’t touched');
    expect(editRuleWordsFromPreview(copyPreview)).toContain('Your files aren’t touched');
  });

  it('distinguishes attached existing agents via live ManagedSession.config and refuses confinement claim when any attached agent is unconfined', () => {
    const attachedCoord: SwarmParticipantSpec = {
      role: 'coordinator',
      label: 'Coordinator',
      source: { kind: 'existing', agentId: 'agent_managed_sess_1', title: 'My Trusted Codex', provider: 'codex' },
    };
    const newClaude: SwarmParticipantSpec = member('claude', 'builder', 'Builder 1');
    const sessions: ManagedSessionLike[] = [{
      id: 'sess_1',
      title: 'My Trusted Codex',
      provider: 'codex',
      config: { access: 'standard', approvals: 'trusted', network: 'on', policy: 'workspace', role: 'coordinate' },
    }];

    const preview = resolveSwarmPermissionsPreview({
      coordinator: attachedCoord,
      teammates: [newClaude],
      rules: { edit: true, helpers: false, maxAgents: 2, newAgents: 'copy' },
      existingSessions: sessions,
    });
    expect(preview.participants[0]!.kind).toBe('existing');
    expect(preview.participants[0]!.confined).toBe(false);
    expect(preview.participants[0]!.trusted).toBe(true);
    expect(preview.participants[0]!.usesWorktree).toBe(false);
    expect(preview.participants[1]!.kind).toBe('new');
    expect(preview.participants[1]!.confined).toBe(true);
    expect(preview.aggregate.allNewConfined).toBe(true);
    expect(preview.aggregate.anyUnconfined).toBe(true);
    expect(preview.aggregate.anyTrusted).toBe(true);
    expect(editRuleWordsFromPreview(preview)).not.toMatch(/your files stay untouched/i);
  });

  it('evaluates helper scope accurately for helpers on/off and unavailable confinement', () => {
    const claudeOnlyCoord = member('claude', 'coordinator', 'Coordinator');
    const claudeOnlyBuilder = member('claude', 'builder', 'Builder 1');

    // Helpers ON with mixed available runtimes (claude + codex) and newAgents='mine' => helpers NOT confined
    const helpersMixed = resolveSwarmPermissionsPreview({
      coordinator: claudeOnlyCoord,
      teammates: [claudeOnlyBuilder],
      rules: { edit: true, helpers: true, maxAgents: 5, newAgents: 'mine' },
      availableRuntimes: ['claude', 'codex'],
    });
    expect(helpersMixed.helpers.enabled).toBe(true);
    expect(helpersMixed.helpers.confined).toBe(false);
    expect(helpersMixed.helpers.anyUnconfined).toBe(true);
    expect(helpersMixed.aggregate.allNewConfined).toBe(false);
    expect(helpersMixed.aggregate.anyUnconfined).toBe(true);

    // Helpers OFF with only Claude => confined!
    const helpersOff = resolveSwarmPermissionsPreview({
      coordinator: claudeOnlyCoord,
      teammates: [claudeOnlyBuilder],
      rules: { edit: true, helpers: false, maxAgents: 2, newAgents: 'mine' },
      availableRuntimes: ['claude', 'codex'],
    });
    expect(helpersOff.helpers.enabled).toBe(false);
    expect(helpersOff.aggregate.allNewConfined).toBe(true);
    expect(helpersOff.aggregate.anyUnconfined).toBe(false);

    // Unavailable confinement (e.g. Codex MXC self-test failed on this PC) under newAgents='copy'
    const unavailable = resolveSwarmPermissionsPreview({
      coordinator: claudeOnlyCoord,
      teammates: [member('codex', 'builder', 'Builder 1')],
      rules: { edit: true, helpers: false, maxAgents: 2, newAgents: 'copy' },
      restrictedUnavailable: { codex: 'Codex AppContainer self-test has not passed on this PC.' },
    });
    expect(unavailable.participants[1]!.confinementProblem).toContain('AppContainer self-test');
    expect(unavailable.aggregate.anyBlocked).toBe(true);
    expect(unavailable.aggregate.allNewConfined).toBe(false);

    // resolveSwarmAgentConfig directly honors restrictedUnavailableReason
    const direct = resolveSwarmAgentConfig('codex', 'm', 'edit', { access: 'restricted' }, undefined, { restrictedUnavailableReason: 'MXC unavailable' });
    expect(direct).toEqual({ ok: false, reason: 'MXC unavailable' });
  });
});

describe('LA-10: HTTP /native-hosts/swarm/preview-permissions and 409 SCOPE_BROADENED start guard', () => {
  function mountTestSwarmApi(opts: {
    getDefaults: () => AgentDefaults | undefined;
    getSessions: () => ManagedSessionLike[];
    geminiProblem?: () => string | undefined;
    projectCheck?: () => boolean;
  }) {
    let createRunCalled = 0;
    const rawDb = {
      prepare: () => ({ all: () => [], get: () => ({ id: 'agent_owner' }), run: () => ({ changes: 0 }) }),
    };
    const fakeOrch = {
      db: {
        rawDb,
        transaction: (fn: (raw: typeof rawDb) => unknown) => fn(rawDb),
      },
      dispatcher: {
        bindDefaultScopeResolvers: () => undefined,
      },
      wakeNegotiator: undefined,
      runs: {
        createRun: () => {
          createRunCalled += 1;
          return {
            id: 'run_created',
            title: 'Test',
            status: 'pending',
            createdAt: '2026-12-11T00:00:00Z',
            updatedAt: '2026-12-11T00:00:00Z',
          };
        },
        getRun: () => undefined,
        listRecentRuns: () => [],
      },
      setRunMeta: () => undefined,
      authorizeRunGrant: (_id: string, g: Record<string, unknown>) => ({
        runId: 'run_created',
        state: 'active',
        authorizedBy: 'owner',
        authorizedAt: '2026-12-11T00:00:00Z',
        allowScopedWorkers: Boolean(g.allowScopedWorkers),
        autoWakeCoordinator: true,
        ...g,
      }),
      getRunUsageCounts: () => ({ dispatchesUsed: 0, wakesUsed: 0 }),
      assignRunLead: async () => ({
        run: {
          id: 'run_created',
          title: 'Test',
          status: 'pending',
          coordinatorAgentId: 'agent_lead_1',
          createdAt: '2026-12-11T00:00:00Z',
          updatedAt: '2026-12-11T00:00:00Z',
        },
      }),
      listRunAgents: () => [],
      getRunMeta: () => undefined,
      getRunGrant: () => undefined,
      getRunTeamId: () => undefined,
      stopRun: async () => undefined,
    };

    const deps: SwarmRoutesDeps = {
      getNativeHosts: () => ({
        flags: { orchestrationV2: true } as never,
        orchestrationV2: fakeOrch as never,
        revisionReviews: undefined,
        worktreePool: undefined,
        supervisedRuntimeHost: undefined,
      }),
      getManaged: () => ({ list: opts.getSessions }) as never,
      getProjects: () => [{ id: 'garden', name: 'Garden', rootPath: 'C:\\Temp\\garden' }],
      getIssues: () => undefined,
      getPause: () => undefined,
      getAgentDefaults: opts.getDefaults,
      getGeminiRestrictedProblem: opts.geminiProblem,
      ...(opts.projectCheck ? { getWorktrees: () => ({
        available: async () => opts.projectCheck?.() ? { ok: true } : { ok: false, reason: 'This project folder is not a git repository.' },
      }) as never } : {}),
      requireApproval: () => undefined,
    };

    const app = new Hono();
    registerSwarmRoutes(app, deps);
    return { app, getCreateRunCalled: () => createRunCalled };
  }

  it('checks the registered project before provisioning, and accepts the same project once Git is ready', async () => {
    let ready = false;
    const { app, getCreateRunCalled } = mountTestSwarmApi({ getDefaults: () => undefined, getSessions: () => [], projectCheck: () => ready });
    const post = (route: string, body: unknown) => app.request('/native-hosts/swarm/' + route, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const plannedTeam = {
      coordinator: { role: 'coordinator', label: 'Coordinator', source: { kind: 'new', provider: 'claude' } },
      teammates: [], rules: { helpers: false, maxAgents: 1, edit: false },
    };
    const inspect = async () => (await (await post('preview-permissions', { ...plannedTeam, projectId: 'garden' })).json()) as {
      projectProblem?: string; preview: ReturnType<typeof resolveSwarmPermissionsPreview>;
    };
    expect((await inspect()).projectProblem).toContain('Git repository');
    ready = true;
    const checked = await inspect();
    expect(checked.projectProblem).toBeUndefined();
    const start = () => post('runs', {
      title: 'Garden', projectId: 'garden', origin: 'user', initialStatus: 'pending', leadMode: 'scoped',
      leadSpec: { label: 'Coordinator', provider: 'claude' }, plannedTeam, expectedPreview: toConsentSnapshot(checked.preview),
      expectedConsentFingerprint: checked.preview.aggregate.consentFingerprint,
      grant: { allowScopedWorkers: true, maxAgents: 1, maxParallel: 1, maxDispatches: 5, expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
    });
    ready = false;
    expect((await start()).status).toBe(409);
    expect(getCreateRunCalled()).toBe(0);
    ready = true;
    expect((await start()).status).toBe(200);
    expect(getCreateRunCalled()).toBe(1);
  });

  it('rechecks live hooks before creation, rejects stale or absent permission and admits the reviewed roster', async () => {
    let problem: string | undefined;
    const { app, getCreateRunCalled } = mountTestSwarmApi({ getDefaults: () => undefined, getSessions: () => [], geminiProblem: () => problem });
    const post = (route: string, body: unknown) => app.request('/native-hosts/swarm/' + route, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });
    const plannedTeam = {
      coordinator: { role: 'coordinator', label: 'Coordinator', source: { kind: 'new', provider: 'antigravity' } },
      teammates: [], rules: { edit: false, helpers: false, maxAgents: 1 },
    };
    const preview = async (team: object) => {
      const result = await post('preview-permissions', team);
      expect(result.status).toBe(200);
      return ((await result.json()) as { preview: ReturnType<typeof resolveSwarmPermissionsPreview> }).preview;
    };
    const make = (team: object, seen?: ReturnType<typeof resolveSwarmPermissionsPreview>) => post('runs', {
      title: 'Garden', projectId: 'garden', origin: 'user', initialStatus: 'pending', leadMode: 'scoped',
      leadSpec: { label: 'Coordinator', provider: 'antigravity' }, plannedTeam: team,
      grant: { allowScopedWorkers: true, maxAgents: 1, maxParallel: 1, maxDispatches: 5, expiresAt: new Date(Date.now() + 3_600_000).toISOString() },
      ...(seen ? { expectedConsentFingerprint: seen.aggregate.consentFingerprint, expectedPreview: toConsentSnapshot(seen) } : {}),
    });
    const first = await preview(plannedTeam);
    expect(first.aggregate.anyBlocked).toBe(false);
    problem = 'Gemini cannot run: hooks run commands outside these rules.';
    expect((await make(plannedTeam, first)).status).toBe(409);
    expect((await preview(plannedTeam)).aggregate.anyBlocked).toBe(true);
    const changed = { ...plannedTeam, geminiStandard: true };
    expect((await make(changed)).status).toBe(409);
    expect((await make(changed, first)).status).toBe(409);
    expect(getCreateRunCalled()).toBe(0);
    const approved = await preview(changed);
    expect(approved.participants[0]!.access).toBe('standard');
    expect((await make(changed, approved)).status).toBe(200);
    expect(getCreateRunCalled()).toBe(1);
    problem = undefined;
    expect((await preview(plannedTeam)).participants[0]!.access).toBe('restricted');
  });

  it('previews permissions read-only and refuses Start with 409 SCOPE_BROADENED when agentDefaults widen between preview and start', async () => {
    let liveDefaults: AgentDefaults | undefined = undefined;
    const liveSessions: ManagedSessionLike[] = [];
    const { app, getCreateRunCalled } = mountTestSwarmApi({
      getDefaults: () => liveDefaults,
      getSessions: () => liveSessions,
    });

    const plannedTeam = {
      coordinator: { role: 'coordinator' as const, label: 'Coordinator', source: { kind: 'new' as const, provider: 'claude' as const } },
      teammates: [{ role: 'builder' as const, label: 'Builder 1', source: { kind: 'new' as const, provider: 'claude' as const } }],
      rules: { edit: true, helpers: false, maxAgents: 2, newAgents: 'mine' as const },
    };

    // 1. Preview while defaults are unset -> both Claude agents confined (Project Restricted, ask, network off)
    const prevRes = await app.request('/native-hosts/swarm/preview-permissions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(plannedTeam),
    });
    expect(prevRes.status).toBe(200);
    const { preview } = await prevRes.json() as { preview: ReturnType<typeof resolveSwarmPermissionsPreview> };
    expect(preview.aggregate.allNewConfined).toBe(true);
    expect(preview.aggregate.anyUnconfined).toBe(false);
    expect(preview.aggregate.anyTrusted).toBe(false);
    expect(getCreateRunCalled()).toBe(0);

    // 2. Settings broaden before Start: Standard Local + Network On + Trusted
    liveDefaults = { access: 'standard', network: 'on', approvals: 'trusted' };
    const startRes = await app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Garden feature',
        projectId: 'garden',
        initialStatus: 'pending',
        leadMode: 'scoped',
        leadSpec: { label: 'Coordinator', provider: 'claude' },
        grant: {
          allowScopedWorkers: true,
          maxAgents: 2,
          maxParallel: 2,
          maxDispatches: 5,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        expectedConsentFingerprint: preview.aggregate.consentFingerprint,
        expectedPreview: toConsentSnapshot(preview),
        plannedTeam,
      }),
    });
    expect(startRes.status).toBe(409);
    const body = await startRes.json() as { code?: string; error?: string; reasons?: string[]; preview?: ReturnType<typeof resolveSwarmPermissionsPreview> };
    expect(body.code).toBe('SCOPE_BROADENED');
    expect(body.error).toMatch(/Review Ground rules/i);
    expect(body.reasons?.length).toBeGreaterThan(0);
    expect(body.preview?.aggregate.anyTrusted).toBe(true);
    expect(getCreateRunCalled()).toBe(0); // Fail closed: zero runs created!

    // 3. Re-previewing after settings changed and starting with the fresh consent succeeds
    const prevRes2 = await app.request('/native-hosts/swarm/preview-permissions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(plannedTeam),
    });
    expect(prevRes2.status).toBe(200);
    const { preview: freshPreview } = await prevRes2.json() as { preview: ReturnType<typeof resolveSwarmPermissionsPreview> };
    expect(freshPreview.aggregate.anyTrusted).toBe(true);
    const startRes2 = await app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Garden feature',
        projectId: 'garden',
        initialStatus: 'pending',
        leadMode: 'scoped',
        leadSpec: { label: 'Coordinator', provider: 'claude' },
        grant: {
          allowScopedWorkers: true,
          maxAgents: 2,
          maxParallel: 2,
          maxDispatches: 5,
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
        expectedConsentFingerprint: freshPreview.aggregate.consentFingerprint,
        expectedPreview: toConsentSnapshot(freshPreview),
        plannedTeam,
      }),
    });
    expect(startRes2.status).toBe(200);
    expect(getCreateRunCalled()).toBe(1);
  });

  it('refuses Start with 409 SCOPE_BROADENED when an attached existing agent widens or when only expectedConsentFingerprint mismatches', async () => {
    const liveDefaults: AgentDefaults | undefined = undefined;
    let sessionConfig: NonNullable<ManagedSessionLike['config']> = {
      access: 'restricted',
      network: 'off',
      approvals: 'ask',
      policy: 'workspace',
      role: 'coordinate',
    };
    const { app, getCreateRunCalled } = mountTestSwarmApi({
      getDefaults: () => liveDefaults,
      getSessions: () => [{ id: 'sess_coord', title: 'My Claude', provider: 'claude', config: sessionConfig }],
    });

    const plannedTeam = {
      coordinator: { role: 'coordinator' as const, label: 'Coordinator', source: { kind: 'existing' as const, agentId: 'agent_managed_sess_coord', title: 'My Claude', provider: 'claude' as const } },
      teammates: [{ role: 'builder' as const, label: 'Builder 1', source: { kind: 'new' as const, provider: 'claude' as const } }],
      rules: { edit: true, helpers: false, maxAgents: 2, newAgents: 'mine' as const },
    };

    const prevRes = await app.request('/native-hosts/swarm/preview-permissions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(plannedTeam),
    });
    const { preview } = await prevRes.json() as { preview: ReturnType<typeof resolveSwarmPermissionsPreview> };
    expect(preview.participants[0]!.confined).toBe(true);

    // Attached agent's config widens from restricted/ask to standard/trusted
    sessionConfig = { access: 'standard', network: 'on', approvals: 'trusted', policy: 'workspace', role: 'coordinate' };

    const refused = await app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'Attached test',
        projectId: 'garden',
        coordinatorAgentId: 'agent_managed_sess_coord',
        initialStatus: 'pending',
        expectedConsentFingerprint: preview.aggregate.consentFingerprint,
        expectedPreview: toConsentSnapshot(preview),
        plannedTeam,
      }),
    });
    expect(refused.status).toBe(409);
    const body = await refused.json() as { code?: string };
    expect(body.code).toBe('SCOPE_BROADENED');
    expect(getCreateRunCalled()).toBe(0);

    // Fingerprint-only mismatch also fails closed with 409 SCOPE_BROADENED
    const fpOnlyRefused = await app.request('/native-hosts/swarm/runs', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'FP only test',
        projectId: 'garden',
        coordinatorAgentId: 'agent_managed_sess_coord',
        initialStatus: 'pending',
        expectedConsentFingerprint: '00000000000000000000000000000000',
        plannedTeam,
      }),
    });
    expect(fpOnlyRefused.status).toBe(409);
    expect((await fpOnlyRefused.json() as { code?: string }).code).toBe('SCOPE_BROADENED');
    expect(getCreateRunCalled()).toBe(0);

    // Sanity check: narrowing (standard -> restricted) does not falsely trigger broadening
    const wider = resolveSwarmPermissionsPreview({
      coordinator: member('claude', 'coordinator', 'Coordinator'),
      teammates: [member('claude', 'builder', 'Builder 1')],
      rules: { edit: true, helpers: false, maxAgents: 2, newAgents: 'mine' },
      defaults: { access: 'standard', network: 'on', approvals: 'trusted' },
    });
    const narrower = resolveSwarmPermissionsPreview({
      coordinator: member('claude', 'coordinator', 'Coordinator'),
      teammates: [member('claude', 'builder', 'Builder 1')],
      rules: { edit: true, helpers: false, maxAgents: 2, newAgents: 'mine' },
      defaults: undefined,
    });
    expect(detectScopeBroadening({ expectedConsentFingerprint: wider.aggregate.consentFingerprint, expectedPreview: toConsentSnapshot(wider) }, narrower).broadened).toBe(false);
  });
});
