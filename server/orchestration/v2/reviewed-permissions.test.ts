import { execFileSync } from 'node:child_process';
import { gitExecutable } from '../../lib/git-safety.js';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { createContext } from '../../app.js';
import { call, createApp, ownerAct, standInAgentPlaces, testConfig } from '../../__tests__/helpers.js';
import { planStart } from '../../../client/src/swarm/start.js';
import { previewDraftPermissions, rulesFromPreset, type SwarmDraft } from '../../../client/src/swarm/model.js';
import { withinReviewedPermissions } from './reviewed-permissions.js';

it.each(['mine', 'copy', 'helpers off', 'attached', 'restart'] as const)('keeps reviewed permissions through provisioning and start (%s)', async (mode) => {
  const { config, root } = testConfig(), project = path.join(root, 'garden');
  fs.mkdirSync(project);
  // Exercise the same Git eligibility check as a new project, before the stand-in creates its copies.
  const git = gitExecutable();
  if (!git) throw new Error('The project eligibility fixture requires a verified Git executable.');
  execFileSync(git, ['init', '--quiet', '--initial-branch=main', '--template='], { cwd: project, timeout: 10_000, windowsHide: true });
  config.roots = [project];
  const ctx = createContext(config, { seedReal: false, discoverVault: false, activityBackground: false,
    nativeHostFlags: { shadowDb: true, orchestrationV2: true } });
  standInAgentPlaces(ctx);
  const managed = ctx.agents.managed!, dirs = new Set<string>();
  const start = vi.fn(() => { throw new Error('No turn should be started'); });
  (managed as any).deps.adapters = { claude: { start, models: async () => [] } };
  const catalog = vi.spyOn(managed, 'catalog').mockResolvedValue({ models: [{ id: 'fixture' }, { id: 'reviewed-model' }], defaults: { model: 'fixture' } } as never);
  const ensure = vi.spyOn(ctx.worktrees, 'ensure').mockImplementation(async () => {
    const cwd = path.join(project, randomUUID());
    fs.mkdirSync(cwd);
    dirs.add(cwd);
    return { cwd, path: cwd, branch: 'fixture' } as never;
  });
  vi.spyOn(ctx.worktrees, 'isAgentWorktree').mockImplementation(dir => dirs.has(dir));
  ctx.store.state.projects.push({ id: 'garden', name: 'Garden', rootPath: project, archived: false } as never);
  try {
    await ctx.nativeHosts!.start();
    const app = createApp(ctx), auth = ownerAct(ctx);
    const post = (url: string, body: unknown) => call(app, 'POST', '/api/native-hosts/swarm/' + url, body, auth);
    const change = async () => {
      const res = await call(app, 'PATCH', '/api/preferences', { agentDefaults: { access: 'standard', network: 'on', approvals: 'trusted' } }, auth);
      expect(res.status).toBe(200);
    };
    if (mode === 'copy') await change();
    const source = { kind: 'new', provider: 'claude' } as const;
    const existing = mode === 'attached' ? managed.create({ provider: 'claude', projectId: 'garden', title: 'Reader',
      idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', role: 'review', network: 'off', access: 'restricted', trustRuntime: true } }) : undefined;
    const draft: SwarmDraft = { name: 'Garden', goal: 'Write a calendar', projectId: 'garden', branch: 'main', recipeId: 'feature',
      coordinator: { role: 'coordinator', label: 'Coordinator', duty: 'Plan', key: 'c',
        source: existing ? { kind: 'existing', agentId: existing.id, provider: 'claude', title: 'Reader' } : source },
      teammates: [{ role: 'builder', label: 'Builder', duty: 'Make', key: 'b', source: mode === 'mine' || mode === 'restart' ? { ...source, model: 'reviewed-model' } : source }],
      rules: { ...rulesFromPreset('balanced', 2), edit: true, helpers: mode !== 'helpers off', maxAgents: 3, newAgents: mode === 'copy' ? 'copy' : 'mine' } };
    const first = planStart(draft, Date.now(), { preview: previewDraftPermissions(draft) })[0];
    if (first?.kind !== 'create') throw new Error('Expected create step');
    const preview = await post('preview-permissions', first.input.plannedTeam);
    expect(preview.status, JSON.stringify(preview.json)).toBe(200);
    const steps = planStart(draft, Date.now(), { preview: preview.json.preview });
    const create = steps[0], worker = steps.find(s => s.kind === 'worker');
    if (create?.kind !== 'create' || worker?.kind !== 'worker') throw new Error('Missing start plan');
    if (mode === 'mine') {
      const plan = create.input.plannedTeam!;
      expect(preview.json.preview.participants[1].model).toBe('reviewed-model');
      const substituted = await post('runs', { ...create.input, plannedTeam: { ...plan,
        teammates: plan.teammates.map(t => ({ ...t, source: { ...source, model: 'fixture' } })) } });
      expect(substituted.status).toBe(409);
      expect(substituted.json.code).toBe('SCOPE_BROADENED');
      catalog.mockResolvedValueOnce({ models: [{ id: 'fixture' }] } as never);
      const disappeared = await post('runs', create.input);
      expect(disappeared.status).toBe(409);
      expect(disappeared.json.error).toMatch(/model/i);
      expect(dirs.size).toBe(0);
      const extra = await post('runs', { ...create.input, plannedTeam: { ...plan, rules: { ...plan.rules, maxAgents: 4 } } });
      expect(extra.status).toBe(409);
      expect(extra.json.code).toBe('SCOPE_BROADENED');
      const other = await post('runs', { ...create.input, plannedTeam: { ...plan,
        teammates: plan.teammates.map(t => ({ ...t, source: { kind: 'new', provider: 'codex' } })) } });
      expect(other.status).toBe(409);
      expect(other.json.code).toBe('SCOPE_BROADENED');
      expect(dirs.size).toBe(0);
    }
    const made = await post('runs', create.input);
    expect(made.status, JSON.stringify(made.json)).toBe(200);
    const id = made.json.run.id, orch = ctx.nativeHosts!.orchestrationV2!;
    const add = (input: unknown) => post('runs/' + id + '/workers', input);
    if (mode !== 'copy') await change();
    const before = dirs.size;
    expect((await add({ ...worker.input, provider: 'codex' })).status).toBeGreaterThanOrEqual(400);
    expect((await add({ ...worker.input, network: 'on' })).status).toBeGreaterThanOrEqual(400);
    expect(dirs.size).toBe(before);
    expect(() => orch.startRun(id)).toThrow(/incomplete/i);
    if (mode === 'mine') {
      catalog.mockResolvedValueOnce({ models: [{ id: 'fixture' }] } as never);
      expect((await add(worker.input)).status).toBeGreaterThanOrEqual(400);
      expect(dirs.size).toBe(before);
      ensure.mockRejectedValueOnce(new Error('Stand-in worktree creation interrupted'));
      expect((await add(worker.input)).status).toBeGreaterThanOrEqual(400);
      expect(dirs.size).toBe(before);
    }
    const result = await add(worker.input);
    expect(result.status, JSON.stringify(result.json)).toBe(200);
    const builder = managed.get(result.json.binding.managedSessionId);
    expect(builder.config).toMatchObject({ access: 'restricted', network: 'off' });
    expect(builder.config.approvals).not.toBe('trusted');
    expect(builder.config.model).toBe(mode === 'mine' || mode === 'restart' ? 'reviewed-model' : 'fixture');
    await expect(orch.assignRunLead(id, { mode: 'existing', agentId: builder.id })).rejects.toThrow(/reviewed team/i);
    if (existing) {
      const prior = existing.config;
      existing.config = { ...prior, network: 'on' };
      expect(() => orch.startRun(id)).toThrow(/Ground rules/i);
      existing.config = prior;
    }
    const old = builder.config;
    builder.config = { ...old, network: 'on' };
    expect(() => orch.startRun(id)).toThrow(/Ground rules/i);
    builder.config = old;
    if (mode === 'restart') {
      const snapshot = orch.getRunMeta(id)?.reviewed;
      expect(snapshot?.roster[1]?.model).toBe('reviewed-model');
      expect(snapshot?.roster[1]?.config.network).toBe('off');
      await ctx.rooms.stop();
      ctx.orchestration.stop();
      await managed.shutdown();
      await ctx.nativeHosts?.stop();
      await ctx.tokenSessions?.stop();
      const reopened = createContext(config, { seedReal: false, discoverVault: false, activityBackground: false,
        nativeHostFlags: { shadowDb: true, orchestrationV2: true } });
      standInAgentPlaces(reopened);
      try {
        await reopened.nativeHosts!.start();
        const resumed = reopened.nativeHosts!.orchestrationV2!;
        expect(resumed.getRunMeta(id)?.reviewed).toEqual(snapshot);
        const live = reopened.agents.managed!.get(builder.id);
        live.config = { ...old, network: 'on' };
        expect(() => resumed.startRun(id)).toThrow(/Ground rules/i);
        live.config = old;
        expect(resumed.startRun(id).status).toBe('running');
        expect(start).not.toHaveBeenCalled();
      } finally {
        await reopened.rooms.stop();
        reopened.orchestration.stop();
        await reopened.agents.managed?.shutdown();
        await reopened.nativeHosts?.stop();
        await reopened.tokenSessions?.stop();
      }
      return;
    }
    expect(orch.startRun(id).status).toBe('running');
    const helper = await add({ ...worker.input, label: 'Later' });
    if (mode === 'helpers off') expect(helper.status).toBeGreaterThanOrEqual(400);
    else {
      expect(helper.status, JSON.stringify(helper.json)).toBe(200);
      expect(managed.get(helper.json.binding.managedSessionId).config).toMatchObject({ network: 'off', access: 'restricted' });
      const count = dirs.size;
      expect((await add({ ...worker.input, label: 'One too many' })).status).toBeGreaterThanOrEqual(400);
      expect(dirs.size).toBe(count);
    }
    expect(start).not.toHaveBeenCalled();
  } finally {
    await ctx.rooms.stop();
    ctx.orchestration.stop();
    await managed.shutdown();
    await ctx.nativeHosts?.stop();
    await ctx.tokenSessions?.stop();
    vi.restoreAllMocks();
  }
}, 45_000);

it('rechecks the attached identity and rejects widening while permitting a narrower configuration', () => {
  const config = { role: 'review', policy: 'review', access: 'restricted', network: 'ask' } as const;
  const reviewed = { sessionId: 'one', provider: 'claude', config } as const;
  const live = { id: 'one', provider: 'claude', config };
  expect(withinReviewedPermissions(reviewed, { ...live, config: { ...config, network: 'off' } })).toBe(true);
  expect(withinReviewedPermissions(reviewed, { ...live, id: 'two' })).toBe(false);
  expect(withinReviewedPermissions(reviewed, { ...live, config: { ...config, network: 'on' } })).toBe(false);
});
