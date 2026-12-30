import { describe, expect, it } from 'vitest';
import {
  BASE_TOOLS,
  buildGrants,
  composeObjective,
  custodyConfirmed,
  draftKey,
  goalOf,
  needsYou,
  OBJECTIVE_MAX,
  plainError,
  PRESETS,
  recipeFromDraft,
  renewedGrant,
  rulesFromGrant,
  rulesFromPreset,
  rulesSummary,
  fitRules,
  newAgentsPlace,
  previewDraftPermissions,
  editRuleWords,
  suggestTeam,
  swarmStatus,
  taskColumn,
  teamFromRecipe,
  teamFromRun,
  teamOf,
  swarmUsage,
  minutesWords,
  usageReadKey,
  waitingSessions,
  type DraftTeammate,
  type SwarmDraft, planOf, composeObjective as composeObjective2 } from '../model';
import { planStart, startSwarm, type StartApi } from '../start';
import { swarmRecipeInputSchema } from '@shared/swarm-recipes';
import { agent, availability, busyRun, iso, NOW, swarmState } from './fixtures';

// The Swarm redesign's plain logic (2026-12-09): suggested teams, ground rules as the run grant, Start's steps, and what
// the Live and Review screens say.

const mate = (role: DraftTeammate['role'], provider: DraftTeammate['source']['provider'], label: string = role): DraftTeammate => ({ key: draftKey(), role, label, duty: 'Does it.', source: { kind: 'new', provider } });

function draft(over: Partial<SwarmDraft> = {}): SwarmDraft {
  const teammates = [mate('builder', 'codex', 'Builder 1'), mate('builder', 'claude', 'Builder 2'), mate('reviewer', 'antigravity', 'Reviewer')];
  return { goal: 'Add gamepad support to the menus.', name: '', projectId: 'proj_lodestone', branch: 'main', recipeId: 'feature', coordinator: mate('coordinator', 'claude', 'Coordinator'), teammates, rules: rulesFromPreset('balanced', 4), ...over };
}

describe('the suggested team (no model turn)', () => {
  it('mixes the ready runtimes, puts the reviewer on another runtime, and leaves out runtimes that are not set up', () => {
    const team = suggestTeam('feature', availability());
    expect(team.coordinator?.source).toEqual({ kind: 'new', provider: 'claude' });
    expect(team.teammates.map((t) => t.role)).toEqual(['builder', 'builder', 'reviewer']);
    const providers = team.teammates.map((t) => t.source.provider);
    expect(providers).not.toContain('grok');
    expect(providers).not.toContain('opencode');
    expect(providers).not.toContain('local');
    expect(new Set(providers.slice(0, 2)).size).toBe(2);
    expect(team.teammates[0]!.label).toBe('Builder 1');
    expect(team.teammates[2]!.label).toBe('Reviewer');
  });

  it('offers the person’s own agent as Coordinator (attached, not made) and a local model when one runs', () => {
    const team = suggestTeam('feature', availability({ local: null }, [agent('ag_mine', 'My Claude', 'claude'), agent('agent_owner', 'You', 'owner')]));
    expect(team.coordinator?.source).toEqual({ kind: 'existing', agentId: 'ag_mine', title: 'My Claude', provider: 'claude' });
    expect(team.teammates.some((t) => t.source.provider === 'local')).toBe(true);
  });

  it('gives an empty team, never a made-up one, when no runtime is ready', () => {
    const team = suggestTeam('feature', availability({ claude: 'x', codex: 'x', antigravity: 'x' }));
    expect(team.coordinator).toBeUndefined();
    expect(team.teammates).toEqual([]);
  });

  it('review and research recipes read only', () => {
    expect(suggestTeam('review', availability()).teammates.every((t) => t.role === 'reviewer')).toBe(true);
    expect(rulesFromPreset('balanced', 4, true).edit).toBe(false);
  });
});

describe('ground rules as the run grant', () => {
  it('maps every preset onto the engine’s limits, with a finite expiry and only the engine’s own tool names', () => {
    for (const p of PRESETS) {
      const d = draft({ rules: rulesFromPreset(p.id, 4) });
      const { final } = buildGrants(d, NOW);
      expect(final.maxParallel).toBe(p.maxParallel);
      expect(final.maxDispatches).toBe(p.checkInAfter);
      expect(Date.parse(final.expiresAt!)).toBe(NOW + p.hours * 3_600_000);
      expect(final.allowScopedWorkers).toBe(p.helpers);
      expect(final.maxAgents).toBe(p.helpers ? 4 + p.extraHelpers : 4);
      expect(final.autoWakeCoordinator).toBe(true);
      for (const tool of final.allowedTools ?? []) expect([...BASE_TOOLS, 'provision_worker']).toContain(tool);
      expect(final.allowedTools?.includes('provision_worker')).toBe(p.helpers);
      // never anything that puts work into main or reaches the network
      expect(JSON.stringify(final)).not.toMatch(/merge|integrate|network|push/i);
    }
  });

  it('with helpers off, the team is made under a setup grant first and the run then runs under the stricter one', () => {
    const g = buildGrants(draft({ rules: rulesFromPreset('ask', 4) }), NOW);
    expect(g.needsFinal).toBe(true);
    expect(g.setup.allowScopedWorkers).toBe(true);
    expect(g.setup.allowedTools).toContain('assign_lead');
    expect(g.final.allowScopedWorkers).toBe(false);
    expect(g.final.allowedTools).not.toContain('provision_worker');
    expect(g.final.allowedTools).not.toContain('assign_lead');
    // nothing new to make: one grant
    const own: DraftTeammate = { key: 'k', role: 'builder', label: 'Mine', duty: '', source: { kind: 'existing', agentId: 'ag_x', title: 'Mine', provider: 'codex' } };
    const ownCoord: DraftTeammate = { key: 'c', role: 'coordinator', label: 'Coordinator', duty: '', source: { kind: 'existing', agentId: 'ag_c', title: 'C', provider: 'claude' } };
    const single = buildGrants(draft({ coordinator: ownCoord, teammates: [own], rules: rulesFromPreset('ask', 2) }), NOW);
    expect(single.needsFinal).toBe(false);
    expect(single.final.attachAgentIds).toEqual(['ag_x']);
  });

  it('says the rules in plain words, never claims confinement for unconfined runtimes, and keeps limits sane when the team grows', () => {
    const mixed = draft(); // Claude coord, Codex builder, Claude builder, Gemini reviewer
    const mixedPreview = previewDraftPermissions(mixed);
    expect(mixedPreview.aggregate.allNewConfined).toBe(false);
    expect(mixedPreview.aggregate.anyUnconfined).toBe(true);
    expect(newAgentsPlace(mixedPreview)).toBe('standard');
    const mixedWords = rulesSummary(mixed, 'Lodestone', mixedPreview);
    expect(mixedWords).toContain('4 agents');
    expect(mixedWords).toContain('Lodestone');
    expect(mixedWords).not.toMatch(/only in their own copies|only in its own copies|your files stay|stay untouched/);
    expect(mixedWords).toMatch(/aren’t limited to their copy|nothing stops it changing files elsewhere/);
    expect(mixedWords).not.toMatch(/grant|dispatch|scoped|RunGrant/i);
    expect(editRuleWords(mixedPreview)).not.toMatch(/stay untouched/);
    expect(editRuleWords(mixedPreview)).toMatch(/aren’t limited to their copy|can change files outside its copy/);

    // Only when every participant and helper is genuinely confined (Project Restricted) may copy/untouched claims appear
    const copyDraft = draft({ rules: { ...rulesFromPreset('balanced', 4), newAgents: 'copy' } });
    const copyPreview = previewDraftPermissions(copyDraft, { defaults: { access: 'standard', approvals: 'trusted' } });
    expect(copyPreview.aggregate.allNewConfined).toBe(true);
    expect(copyPreview.aggregate.anyUnconfined).toBe(false);
    expect(newAgentsPlace(copyPreview)).toBe('fenced');
    expect(rulesSummary(copyDraft, 'Lodestone', copyPreview)).toContain('Your files aren’t touched');
    expect(editRuleWords(copyPreview)).toContain('Your files aren’t touched');

    // Standard Local and Trusted defaults
    const trustedPreview = previewDraftPermissions(mixed, { defaults: { access: 'standard', approvals: 'trusted' } });
    expect(newAgentsPlace(trustedPreview)).toBe('trusted');
    const stdPreview = previewDraftPermissions(mixed, { defaults: { access: 'standard' } });
    expect(newAgentsPlace(stdPreview)).toBe('standard');
    for (const preview of [trustedPreview, stdPreview]) {
      const open = rulesSummary(mixed, 'Lodestone', preview);
      expect(open).not.toMatch(/only in their own copies|only in its own copies|your files stay|read only/);
      expect(editRuleWords(preview)).not.toMatch(/stay untouched|reads only/);
      const reviewDraft = draft({ rules: { ...rulesFromPreset('ask', 4), edit: false } });
      const reviewPreview = previewDraftPermissions(reviewDraft, { defaults: preview === trustedPreview ? { access: 'standard', approvals: 'trusted' } : { access: 'standard' } });
      const reviewers = rulesSummary(reviewDraft, 'Lodestone', reviewPreview);
      expect(reviewers).not.toMatch(/read only|no code is changed/);
    }
    expect(rulesSummary(mixed, 'Lodestone', trustedPreview)).toContain('Trusted');
    // the engine's own cap, not 12 agents and 8 at once (Nebula's review, 2026-12-10)
    expect(fitRules({ ...rulesFromPreset('ask', 4), helpers: true, maxAgents: 200, maxParallel: 200 }, 4)).toMatchObject({ maxAgents: 200, maxParallel: 200 });
    expect(fitRules({ ...rulesFromPreset('ask', 4), helpers: true, maxAgents: 500, maxParallel: 500 }, 4)).toMatchObject({ maxAgents: 200, maxParallel: 200 });
    const g = buildGrants(draft({ rules: { ...rulesFromPreset('ask', 4), maxParallel: 8, maxAgents: 1 } }), NOW);
    expect(g.final.maxAgents).toBe(4);
    expect(g.final.maxParallel).toBe(4);
  });
});

describe('Start', () => {
  it('creates the run waiting, makes each new teammate, sets the final rules, and only then starts', () => {
    const steps = planStart(draft({ rules: rulesFromPreset('ask', 4) }), NOW);
    expect(steps.map((s) => s.kind)).toEqual(['create', 'worker', 'worker', 'worker', 'rules', 'start']);
    const create = steps[0]!;
    if (create.kind !== 'create') throw new Error('first step');
    expect(create.input.initialStatus).toBe('pending');
    expect(create.input.leadMode).toBe('scoped');
    expect(create.input.leadSpec).toEqual({ label: 'Coordinator', provider: 'claude' });
    expect(create.input.objective!.length).toBeLessThanOrEqual(OBJECTIVE_MAX);
    const roles = steps.flatMap((s) => (s.kind === 'worker' ? [s.input.role] : []));
    expect(roles).toEqual(['edit', 'edit', 'review']);
  });

  it('attaches the person’s own agent instead of making one', () => {
    const own: DraftTeammate = { key: 'k', role: 'builder', label: 'Mine', duty: '', source: { kind: 'existing', agentId: 'ag_x', title: 'Mine', provider: 'codex' } };
    const steps = planStart(draft({ coordinator: { ...mate('coordinator', 'claude'), source: { kind: 'existing', agentId: 'ag_c', title: 'C', provider: 'claude' } }, teammates: [own] }), NOW);
    expect(steps.map((s) => s.kind)).toEqual(['create', 'start']);
    const create = steps[0]!;
    if (create.kind !== 'create') throw new Error('first step');
    expect(create.input.coordinatorAgentId).toBe('ag_c');
    expect(create.input.leadMode).toBeUndefined();
    expect(create.input.grant?.attachAgentIds).toEqual(['ag_x']);
  });

  it('runs the steps in order, and when one is refused stops the waiting run and says why in plain words', async () => {
    const calls: string[] = [];
    const ok = (name: string) => async () => { calls.push(name); return {}; };
    const api: StartApi = {
      swarmCreateRun: async () => { calls.push('create'); return { run: { id: 'run_new' } }; },
      swarmAddWorker: async () => { calls.push('worker'); throw Object.assign(new Error('RunGrant disables new scoped worker provisioning'), { code: 'FORBIDDEN' }); },
      swarmAuthorizeGrant: ok('rules'),
      swarmTransitionRun: ok('start'),
      swarmStopRun: ok('stop'),
    };
    const res = await startSwarm(api, draft(), () => undefined, NOW);
    expect(res.ok).toBe(false);
    expect(calls).toEqual(['create', 'worker', 'stop']);
    if (!res.ok) {
      expect(res.error).toMatch(/Helpers are off/);
      expect(res.error).toMatch(/Nothing was started/);
      expect(res.error).not.toMatch(/RunGrant|scoped/);
    }
    calls.length = 0;
    const good: StartApi = { ...api, swarmAddWorker: ok('worker') };
    const done = await startSwarm(good, draft(), () => undefined, NOW);
    expect(done).toEqual({ ok: true, runId: 'run_new' });
    expect(calls).toEqual(['create', 'worker', 'worker', 'worker', 'start']);
  });

  it('composes the objective with the goal whole, the team, and the plan marked as a draft', () => {
    const text = composeObjective(draft());
    expect(text.startsWith('Add gamepad support to the menus.')).toBe(true);
    expect(text).toContain('Draft plan');
    expect(text).toContain('Reviewer (Gemini, new): reads only');
    expect(goalOf(text)).toBe('Add gamepad support to the menus.');
    const long = composeObjective(draft({ goal: 'x'.repeat(600) }));
    expect(long.length).toBeLessThanOrEqual(OBJECTIVE_MAX);
    expect(long.startsWith('x'.repeat(600))).toBe(true);
  });
});

describe('a running swarm', () => {
  it('sorts tasks into the four columns', () => {
    expect(['pending', 'ready', 'blocked'].map(taskColumn)).toEqual(['waiting', 'waiting', 'waiting']);
    expect(taskColumn('in_progress')).toBe('working');
    expect(taskColumn('in_review')).toBe('checking');
    expect(['completed', 'failed', 'cancelled'].map(taskColumn)).toEqual(['done', 'done', 'done']);
  });

  it('lists what needs the person: their questions, blocking findings, network asks, limits and unconfirmed stops; not agents’ questions to each other', () => {
    const run = busyRun();
    const state = swarmState([run]);
    const items = needsYou(run, state, [{ id: 'net_1', sessionId: 'ms_b2', provider: 'antigravity', reason: 'Steam Input docs', host: 'partner.steamgames.com', runId: 'run_busy', state: 'pending' } as never], NOW);
    expect(items.map((i) => i.kind)).toEqual(['mail', 'finding', 'network']);
    expect(items.some((i) => i.id === 'mail_peer')).toBe(false);
    const finding = items.find((i) => i.kind === 'finding');
    expect(finding && finding.kind === 'finding' && finding.fixer).toBe('ag_b2');
    // a task the Coordinator handed out by a dispatch alone has no assignment: its fixer is the agent the dispatch went to
    const dispatched = busyRun({ tasks: busyRun().tasks.map((t) => (t.id === 'task_2' ? { ...t, assignedAgentId: undefined, workedByAgentId: 'ag_b2' } : t)) });
    const sentBack = needsYou(dispatched, swarmState([dispatched]), [], NOW).find((i) => i.kind === 'finding');
    expect(sentBack && sentBack.kind === 'finding' && sentBack.fixer).toBe('ag_b2');
    // the usage tile reads again when an agent's turn ends, not only on its 30 s timer (its report comes with the end)
    const team = [{ sessionId: 'ms_a' }, { sessionId: 'ms_b' }, {}];
    const running = usageReadKey({ id: 'run_1', status: 'running' }, team, [{ id: 'ms_a', execution: 'running' }, { id: 'ms_b', execution: 'idle' }, { id: 'other', execution: 'running' }]);
    expect(usageReadKey({ id: 'run_1', status: 'running' }, team, [{ id: 'ms_a', execution: 'idle' }, { id: 'ms_b', execution: 'idle' }, { id: 'other', execution: 'running' }])).not.toBe(running);
    expect(usageReadKey({ id: 'run_1', status: 'running' }, team, [{ id: 'ms_a', execution: 'running' }, { id: 'ms_b', execution: 'idle' }, { id: 'other', execution: 'idle' }])).toBe(running);
    // the time card rounds once: a limit a moment short of two hours reads 2 h, not 1 h 60 min
    expect([minutesWords(119.99), minutesWords(59.6), minutesWords(90.2), minutesWords(12.4)]).toEqual(['2 h', '1 h', '1 h 30 min', '12 min']);
    // an agent paused on its own card is listed, and is not counted as working (2026-12-30)
    const paused = swarmState([run], { mailbox: [], reviews: [] });
    const asking = { ...paused, agents: paused.agents.map((a) => (a.managedSessionId === 'ms_lead' ? { ...a, execution: 'awaiting-approval' } : a)) };
    const waits = needsYou(run, asking, [], NOW);
    expect(waits).toContainEqual(expect.objectContaining({ kind: 'request', sessionId: 'ms_lead', from: 'Coordinator' }));
    expect(waitingSessions(waits, run, asking).has('ms_lead')).toBe(true);
    expect(swarmStatus(run, asking, [], NOW)).toMatchObject({ kind: 'needs' });
    expect(needsYou(run, paused, [], NOW).some((i) => i.kind === 'request')).toBe(false);
    const capped = busyRun({ grant: { ...busyRun().grant!, dispatchesUsed: 20 } });
    expect(needsYou(capped, swarmState([capped], { mailbox: [], reviews: [] }), [], NOW).map((i) => i.kind)).toEqual(['limit']);
    const expired = busyRun({ grant: { ...busyRun().grant!, expiresAt: iso(1) } });
    expect(needsYou(expired, swarmState([expired], { mailbox: [], reviews: [] }), [], NOW)[0]).toMatchObject({ kind: 'limit', reason: 'time' });
    const uncertain = busyRun({ hasUncertainCustody: true });
    expect(needsYou(uncertain, swarmState([uncertain], { mailbox: [], reviews: [] }), [], NOW).map((i) => i.kind)).toEqual(['custody']);
  });

  it('keeps the limits while work remains and never substitutes a finished task for release or an outstanding decision', () => {
    const grant = { ...busyRun().grant!, dispatchesUsed: 3, maxDispatches: 3, expiresAt: iso(1) };
    const run = busyRun({ grant, runningAgentIds: [], tasks: [{ ...busyRun().tasks[0]!, status: 'completed' }] });
    const state = swarmState([run], { mailbox: [], reviews: [], agents: swarmState().agents.map(a => ({ ...a, execution: 'idle' })) });
    expect(swarmStatus(run, state, [], NOW).kind).toBe('review');
    expect(needsYou({ ...run, runningAgentIds: ['ag_b1'] }, state, [], NOW)).toContainEqual(expect.objectContaining({ kind: 'limit', reason: 'time' }));
    expect(needsYou({ ...run, tasks: [] }, state, [], NOW)).toContainEqual(expect.objectContaining({ kind: 'limit' }));
    expect(needsYou({ ...run, status: 'paused' }, state, [], NOW)).toContainEqual(expect.objectContaining({ kind: 'limit' }));
    expect(needsYou({ ...run, hasUncertainCustody: true }, state, [], NOW)).toContainEqual(expect.objectContaining({ kind: 'custody' }));
    expect(swarmStatus(run, { ...state, mailbox: swarmState().mailbox }, [], NOW).kind).toBe('needs');
  });

  it('gives each list entry a plain status', () => {
    const run = busyRun();
    expect(swarmStatus(run, swarmState([run]), [], NOW).kind).toBe('needs');
    const quiet = swarmState([run], { mailbox: [], reviews: [] });
    expect(swarmStatus(run, quiet, [], NOW)).toMatchObject({ kind: 'running', progress: 0.25 });
    const finished = busyRun({ runningAgentIds: [], tasks: busyRun().tasks.map((t) => ({ ...t, status: 'completed' })) });
    const idle = swarmState([finished], { mailbox: [], reviews: [], agents: swarmState().agents.map((a) => ({ ...a, execution: 'idle' })) });
    expect(swarmStatus(finished, idle, [], NOW).kind).toBe('review');
    expect(swarmStatus(busyRun({ status: 'completed' }), idle, [], NOW).kind).toBe('done');
    expect(swarmStatus(busyRun({ status: 'cancelled' }), idle, [], NOW).kind).toBe('stopped');
  });

  it('reads the team with the Coordinator first and marks new versus attached agents', () => {
    const team = teamOf(busyRun(), swarmState());
    expect(team.map((m) => m.label)).toEqual(['Coordinator', 'Builder 1', 'Input builder', 'Reviewer']);
    expect(team.map((m) => m.kind)).toEqual(['new', 'new', 'existing', 'new']);
    expect(team[1]!.provider).toBe('Codex');
  });

  it('confirms “every agent has stopped” only when nothing can still run', () => {
    const state = swarmState();
    expect(custodyConfirmed(busyRun(), state).confirmed).toBe(false);
    const stoppedButRunning = busyRun({ status: 'cancelled', runningAgentIds: [] });
    expect(custodyConfirmed(stoppedButRunning, state).confirmed).toBe(false);
    const idleAgents = swarmState([], { agents: state.agents.map((a) => ({ ...a, execution: 'idle' })) });
    expect(custodyConfirmed(stoppedButRunning, idleAgents).confirmed).toBe(true);
    expect(custodyConfirmed(busyRun({ status: 'cancelled', runningAgentIds: [], hasUncertainCustody: true }), idleAgents)).toMatchObject({ confirmed: false });
    expect(custodyConfirmed(busyRun({ status: 'completed', runningAgentIds: [], activeDispatches: [{ isRunning: true } as never] }), idleAgents).confirmed).toBe(false);
  });

  it('renews the rules with more room, keeping everything else', () => {
    const g = busyRun().grant!;
    const more = renewedGrant(g, NOW, { hours: 1 });
    expect(Date.parse(more.expiresAt!)).toBe(NOW + 82 * 60_000 + 3_600_000);
    expect(more.maxDispatches).toBe(20);
    expect(renewedGrant(g, NOW, { tasks: 10 }).maxDispatches).toBe(30);
  });
});

describe('recipes and another round', () => {
  it('a draft saves as a recipe the service accepts, and loads back with a missing agent swapped for a new one', () => {
    const d = draft({ teammates: [...draft().teammates, { key: 'k', role: 'builder', label: 'Mine', duty: '', source: { kind: 'existing', agentId: 'ag_gone', title: 'Mine', provider: 'codex' } }] });
    const r = recipeFromDraft(d);
    expect(swarmRecipeInputSchema.safeParse({ ...r, teammates: [...r.teammates] }).success).toBe(true);
    const back = teamFromRecipe(r, availability());
    expect(back.teammates.at(-1)!.source).toEqual({ kind: 'new', provider: 'codex' });
    const kept = teamFromRecipe(r, availability({}, [agent('ag_gone', 'Mine', 'codex')]));
    expect(kept.teammates.at(-1)!.source.kind).toBe('existing');
  });

  it('another round attaches the same agents; a recipe from a run saves runtimes and roles', () => {
    const run = busyRun();
    const again = teamFromRun(run, swarmState(), true);
    expect(again.coordinator?.source).toMatchObject({ kind: 'existing', agentId: 'ag_lead' });
    expect(again.teammates.every((t) => t.source.kind === 'existing')).toBe(true);
    const saved = teamFromRun(run, swarmState(), false);
    expect(saved.teammates.map((t) => t.role)).toEqual(['builder', 'builder', 'reviewer']);
    expect(saved.teammates.every((t) => t.source.kind === 'new')).toBe(true);
    const rules = rulesFromGrant(run.grant, 3);
    expect(rules).toMatchObject({ helpers: true, maxParallel: 3, checkInAfter: 20, maxAgents: 6 });
  });
});

describe('plain words for the engine’s refusals', () => {
  it('turns the guard’s messages into words a beginner can act on', () => {
    expect(plainError({ message: 'RunGrant distinct agent limit (5) reached' })).toMatch(/limit of 5 agents/);
    expect(plainError({ message: 'RunGrant is expired; renewal required' })).toMatch(/time limit/);
    expect(plainError({ message: 'Dispatch cap reached for run' })).toMatch(/as many tasks/);
    expect(plainError({ message: 'Cannot start without an assigned Lead Agent' })).toMatch(/needs a Coordinator/);
    expect(plainError({ message: 'Dispatch refused while paused (PauseControl)', code: 'PAUSED' })).toMatch(/paused/);
    expect(plainError({ message: 'No configured model is available for grok' })).toMatch(/no model set up/);
    expect(plainError({ message: 'The lead run_abc123 grant failed' })).not.toMatch(/run_abc123|grant|lead/i);
  });
});

describe('the plan the person edits', () => {
  it('uses the edited steps in place of the recipe draft, drops empty ones, and says so in the objective', () => {
    const team = suggestTeam('feature', availability());
    const base = { goal: 'Ship gamepad menus.', recipeId: 'feature', coordinator: team.coordinator!, teammates: team.teammates, rules: rulesFromPreset('balanced', 4) };
    expect(planOf(base).length).toBeGreaterThan(2);
    const plan = [{ title: 'Map the menus', who: 'Coordinator' }, { title: '   ', who: 'Coordinator' }, { title: 'Wire the pad', who: 'Builder 1' }];
    expect(planOf({ ...base, plan }).map((s) => s.title)).toEqual(['Map the menus', 'Wire the pad']);
    const text = composeObjective2({ ...base, plan });
    expect(text).toContain('Plan the person wrote');
    expect(text).toContain('1. Map the menus (Coordinator)');
    expect(text).not.toContain('Draft plan');
    expect(composeObjective2(base)).toContain('Draft plan');
  });
});


describe('usage this swarm', () => {
  it('adds each agent’s turns in the run’s time by runtime, from the usage events its conversation keeps', () => {
    const from = '2026-12-09T10:00:00.000Z', to = '2026-12-09T11:00:00.000Z';
    const claudeUsage = (id: string, input: number, output: number) => ({ kind: 'usage' as const, actionId: id, text: 'usage', detail: { usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 1000, cache_creation_input_tokens: 0 } } });
    const u = swarmUsage([
      { provider: 'claude', actions: [
        { id: 'before', kind: 'send', createdAt: '2026-12-09T09:59:00.000Z' },
        { id: 'a1', kind: 'send', createdAt: '2026-12-09T10:05:00.000Z' },
        { id: 'a2', kind: 'send', createdAt: '2026-12-09T10:20:00.000Z' },
        { id: 'stop', kind: 'interrupt', createdAt: '2026-12-09T10:21:00.000Z' },
        { id: 'after', kind: 'send', createdAt: '2026-12-09T11:30:00.000Z' },
      ], events: [claudeUsage('before', 9e6, 9e6), claudeUsage('a1', 2000, 500), claudeUsage('a2', 3000, 700), claudeUsage('after', 9e6, 9e6)] },
      // a second Claude agent whose turn reported nothing (its events are gone from the journal)
      { provider: 'claude', actions: [{ id: 'b1', kind: 'send', createdAt: '2026-12-09T10:30:00.000Z' }], events: [] },
    ], from, to);
    // before and after the run are not this swarm's; an interrupt is not a turn
    expect(u).toEqual({ rows: [{ runtime: 'Claude', tokens: 2000 + 500 + 1000 + 3000 + 700 + 1000, turns: 3, counted: 2 }], tokens: 8200, turns: 3, counted: 2 });
  });
});
