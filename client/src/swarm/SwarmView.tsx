import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SWARM_RECIPE_LIMITS, SWARM_RUNTIMES, type SwarmRecipe, type SwarmRole, type SwarmRules, type SwarmRuntime, type SwarmTeammateSource } from '@shared/swarm-recipes';
import type { NetworkRequest } from '@shared/network';
import type { ManagedSession, RuntimeModel } from '@shared/unified';
import { agentDefaultsOf } from '@shared/access';
import type { SwarmPermissionsPreview } from '@shared/swarm-permissions';
import { api, type SwarmLanding, type SwarmPreviewPermissionsInput, type SwarmStateResponse } from '../api';
import { currentRouteEpoch, managedApi, useAccountRouteEpoch } from '../agents/managed-api';
import { boundedRead } from '../agents/bounded-read';
import { accessModes } from '../teams/access';
import { issuesApi } from '../issues/api';
import { useModuleOn } from '../modules';
import { dock } from '../workspaces/dock';
import { useProjects } from '../workspaces/hooks';
import { useApp } from '../store';
import type { PanelProps } from '../panels/types';
import {
  draftKey,
  fitRules,
  GOAL_MAX,
  RUNTIME_LABEL,
  nameFromGoal,
  plainError,
  projectIdOf,
  projectName,
  readyRuntimes,
  readCoordinatorWriteUp,
  recipeById,
  latestReview,
  planOf,
  recipeFromDraft,
  renewedGrant,
  ROLE_WORDS,
  rulesFromGrant,
  rulesFromPreset,
  rulesSummary,
  suggestTeam,
  swarmStatus,
  teamFromRecipe,
  teamFromRun,
  teamOf,
  teamSize,
  type DraftTeammate,
  type SwarmAvailability,
  type SwarmDraft,
  type TeamMember,
  cannotKeepToCopy,
  newAgentsAllTools,
  newAgentsWords,
  plural,
  previewDraftPermissions,
  swarmUsage,
  type SwarmUsage,
  type UsageSource,
  memberOfTask,
  usageReadKey,
  workerOf,
} from './model';
import { openMemberChanges } from './changes';
import { startSwarm, type StartProgress } from './start';
import { RulesScreen, StartScreen, TeamScreen, type IssuePick } from './SetupScreens';
import { LiveScreen, ReviewScreen, type NeedsActions, type TaskChange } from './RunScreens';
import { Notice } from './parts';
import './swarm.css';

/**
 * Swarm (2026-12-09, the redesign the owner approved with "Start now"; docs/design/swarm-redesign-2026-12-09/): set up a swarm
 * in three plain steps, watch it work, then review and decide. It reads the engine's state while it is shown and pauses
 * while hidden. Opening it, moving between steps or editing the draft starts, sends, grants or retargets nothing: only
 * Start, and each one-press answer the person gives on a running swarm, reaches the engine, through its own routes and
 * guards (server/orchestration/v2/routes.ts).
 */

export type SwarmScreen = 'goal' | 'team' | 'rules' | 'live' | 'review';
export type SwarmParams = { screen?: SwarmScreen; runId?: string };

interface DraftState extends Omit<SwarmDraft, 'coordinator'> {
  coordinator?: DraftTeammate;
  teamEdited: boolean;
  pickedIssues: string[];
}

/** The draft lives here while the person moves between steps (the panel's saved parameters hold references only). */
let keptDraft: DraftState | undefined;

const freshDraft = (): DraftState => ({
  goal: '', name: '', branch: 'main', recipeId: 'feature', teammates: [], rules: rulesFromPreset('balanced', 4), teamEdited: false, pickedIssues: [],
});

const FAST_MS = 4_000;
const SLOW_MS = 15_000;

type Notice = { tone: 'ok' | 'bad' | 'warn'; text: string };

function stopWords(res: Record<string, unknown>): Notice {
  const r = (res.result ?? res.stopResult ?? res) as { stopState?: string; unconfirmedAgentIds?: readonly string[] };
  if (r.stopState === 'stop_unconfirmed') return { tone: 'warn', text: `Stop asked, but Lattice Aspect could not confirm that ${r.unconfirmedAgentIds?.length ? `${r.unconfirmedAgentIds.length === 1 ? 'one agent' : `${r.unconfirmedAgentIds.length} agents`}` : 'every agent'} stopped. Click Stop again, or open the agent’s conversation.` };
  return { tone: 'ok', text: 'Stopped.' };
}

function defaultModel(cat: Awaited<ReturnType<typeof managedApi.catalog>>): string | undefined {
  if (cat.unavailable) return undefined;
  return cat.defaults?.model ?? cat.models.find((m) => m.aliases?.includes('default'))?.id ?? cat.models[0]?.id;
}

export default function SwarmView({ panelId, params, setParams, visible, setTitle }: PanelProps<SwarmParams>) {
  const screen: SwarmScreen = params.screen ?? 'goal';
  const runId = params.runId;
  const [state, setState] = useState<SwarmStateResponse>();
  const [stateError, setStateError] = useState<string>();
  const [sessions, setSessions] = useState<readonly ManagedSession[]>([]);
  const [runtimes, setRuntimes] = useState<SwarmAvailability['runtimes']>({});
  const accountEpoch = useAccountRouteEpoch();
  const [setup, setSetup] = useState<NonNullable<SwarmAvailability['setup']>>({});
  const [statusTick, setStatusTick] = useState(0);
  const [geminiStandard, setGeminiStandard] = useState(false);
  const [statusRead, setStatusRead] = useState<'loading' | 'ok' | 'failed'>('loading');
  /** Ready runtimes that can't be kept to their own copy on this PC, with the runtime's reason (Ground rules says so). */
  const [unconfined, setUnconfined] = useState<Partial<Record<SwarmRuntime, string>>>({});
  const [network, setNetwork] = useState<readonly NetworkRequest[]>([]);
  const [recipes, setRecipes] = useState<readonly SwarmRecipe[]>([]);
  const [modelOptions, setModelOptions] = useState<Partial<Record<SwarmRuntime, RuntimeModel[]>>>({});
  const [models, setModels] = useState<Partial<Record<SwarmRuntime, string>>>({});
  const [modelTick, setModelTick] = useState(0), forceCatalog = useRef(false);
  const [issues, setIssues] = useState<readonly IssuePick[]>();
  const [draft, setDraftState] = useState<DraftState>(() => keptDraft ?? freshDraft());
  const [busy, setBusy] = useState<string>();
  const [notice, setNotice] = useState<Notice>();
  const [starting, setStarting] = useState<StartProgress>();
  const [startError, setStartError] = useState<string>();
  const [savedNote, setSavedNote] = useState<string>();
  const [report, setReport] = useState<{ runId: string; sessionId: string; text?: string; note?: string }>();
  const [landing, setLanding] = useState<{ runId: string; data?: SwarmLanding; note?: string }>();
  const [prUrl, setPrUrl] = useState<{ runId: string; url: string }>();
  const [evidence, setEvidence] = useState<Record<string, { files?: number; note?: string }>>({});
  const [serverPreview, setServerPreview] = useState<{ key: string; preview: SwarmPermissionsPreview; projectProblem?: string }>();
  const [previewSyncing, setPreviewSyncing] = useState(false);
  const [previewTick, setPreviewTick] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const issuesOn = useModuleOn('issues');
  const mediaOn = useModuleOn('local-media');
  const voiceOn = useModuleOn('voice');
  const abortRef = useRef<AbortController | undefined>(undefined);

  useEffect(() => setTitle('Swarm'), [setTitle]);

  const setDraft = useCallback((fn: (d: DraftState) => DraftState) => {
    setDraftState((d) => {
      const next = fn(d);
      keptDraft = next;
      return next;
    });
  }, []);

  const go = useCallback((next: SwarmScreen, id?: string) => {
    setGeminiStandard(false);
    setStartError(undefined);
    setNotice(undefined);
    setParams({ screen: next, runId: id });
  }, [setParams]);

  /* ---------------- reading (only while shown) ---------------- */

  const loadState = useCallback(() => {
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    api.swarmState(ac.signal).then((s) => { if (!ac.signal.aborted) { setState(s); setStateError(undefined); setNowMs(Date.now()); } }).catch((err: unknown) => {
      if (!ac.signal.aborted) setStateError(plainError(err));
    });
  }, []);

  const watching = screen === 'live' || screen === 'review';
  useEffect(() => {
    if (!visible) { abortRef.current?.abort(); return; }
    loadState();
    const t = window.setInterval(() => { if (document.visibilityState !== 'hidden') loadState(); }, watching ? FAST_MS : SLOW_MS);
    return () => { window.clearInterval(t); abortRef.current?.abort(); };
  }, [visible, watching, loadState]);

  // A route change, including revocation, invalidates both the model catalog and any pending reads.
  // Publish activation before the slower access measurements. Only a confirmed, fresh preview can start.
  useEffect(() => {
    if (!visible) return;
    let live = true, timer: number | undefined, checks = 0;
    const current = () => live && accountEpoch === currentRouteEpoch();
    setStatusRead('loading');
    setModelOptions({});
    setModelTick(n => n + 1);
    async function refresh() {
      let retry = false;
      try {
        const s = await boundedRead(managedApi.status(), 'Could not read agent availability.');
        if (!current()) return;
        const rt: SwarmAvailability['runtimes'] = {};
        for (const r of SWARM_RUNTIMES) rt[r] = r in s.availability ? s.availability[r] : 'Not set up on this PC';
        setSessions(s.sessions);
        setSetup(s.setup ?? {});
        setRuntimes(rt);
        retry = Object.values(s.setup ?? {}).includes('checking') && ++checks < 8;
        const cannot: Partial<Record<SwarmRuntime, string>> = {};
        await Promise.all(SWARM_RUNTIMES.filter(r => rt[r] === null).map(async r => {
          const problem = `Could not verify Project Restricted for ${RUNTIME_LABEL[r]}.`;
          try {
            const modes = await boundedRead(r === 'antigravity' ? managedApi.access(r).then(result => result.modes) : accessModes(r), problem);
            const mode = modes.find(m => m.mode === 'restricted');
            if (!mode?.available) cannot[r] = (mode?.reason || problem).slice(0, 400);
          } catch { cannot[r] = problem; }
        }));
        if (!current()) return;
        setUnconfined(cannot);
        setStatusRead('ok');
      } catch {
        if (current()) { setRuntimes({}); setSetup({}); setStatusRead('failed'); }
      } finally {
        if (current()) timer = window.setTimeout(() => void refresh(), retry ? 850 : 30_000);
      }
    }
    void refresh();
    return () => { live = false; window.clearTimeout(timer); };
  }, [visible, accountEpoch, statusTick]);

  useEffect(() => {
    if (!visible || screen !== 'live') return;
    const read = () => { managedApi.networkRequests().then((r) => setNetwork(r.requests)).catch(() => undefined); };
    read();
    const t = window.setInterval(read, FAST_MS);
    return () => window.clearInterval(t);
  }, [visible, screen]);

  useEffect(() => {
    if (!visible) return;
    api.swarmRecipes().then((r) => setRecipes(r.recipes)).catch(() => undefined);
  }, [visible]);

  /* ---------------- the draft ---------------- */

  // the swarm's projects as the engine lists them, without archived ones; a project with no folder on this PC is shown
  // but not offered, since the engine refuses a swarm with nowhere to work. The app's selected project comes first.
  const known = useProjects();
  const selectedProjectId = useApp((s) => s.selectedProjectId);
  const agentDefaultsRaw = useApp((s) => s.ws?.preferences.agentDefaults);
  const agentDefaults = useMemo(() => agentDefaultsOf(agentDefaultsRaw), [agentDefaultsRaw]);
  const projects = useMemo(() => {
    const byId = new Map(known.map((p) => [p.id, p] as const));
    const list = (state?.projects ?? []).flatMap((p) => {
      const k = byId.get(p.id);
      if (k?.archived) return [];
      return [{ id: p.id, name: p.name, ...(k && !k.rootPath ? { noFolder: true } : {}) }];
    });
    return list.sort((a, b) => Number(Boolean(a.noFolder)) - Number(Boolean(b.noFolder)) || Number(b.id === selectedProjectId) - Number(a.id === selectedProjectId));
  }, [state, known, selectedProjectId]);
  const availability: SwarmAvailability = useMemo(() => ({
    runtimes, setup, agents: state?.agents ?? [],
    accessWarning: unconfined.antigravity && (draft.rules.newAgents === 'copy' || agentDefaults?.access !== 'standard')
      ? { antigravity: unconfined.antigravity } : {},
  }), [runtimes, setup, state, unconfined, draft.rules.newAgents, agentDefaults]);

  useEffect(() => {
    const first = projects.find((p) => !p.noFolder);
    if (!draft.projectId && first) setDraft((d) => (d.projectId ? d : { ...d, projectId: first.id }));
  }, [projects, draft.projectId, setDraft]);

  const providersInDraft = useMemo(() => [...new Set([draft.coordinator, ...draft.teammates].flatMap((t) => (t && t.source.kind === 'new' ? [t.source.provider] : [])))], [draft]);
  const modelProviders = SWARM_RUNTIMES.filter(p => providersInDraft.includes(p) && runtimes[p] === null).join(',');
  useEffect(() => {
    if (!visible) return;
    let live = true;
    const providers = SWARM_RUNTIMES.filter(p => modelProviders.split(',').includes(p));
    const force = forceCatalog.current;
    forceCatalog.current = false;
    setModels({});
    setModelOptions({});
    for (const p of providers) {
      void boundedRead(managedApi.catalog(p, force), 'Model discovery timed out.').then(cat => {
        if (!live || currentRouteEpoch() !== accountEpoch) return;
        const rows = cat.unavailable ? [] : cat.models;
        setModelOptions(options => ({ ...options, [p]: rows }));
        const model = defaultModel(cat);
        if (model && rows.some(m => m.id === model)) setModels(m => ({ ...m, [p]: model }));
      }, () => { if (live && currentRouteEpoch() === accountEpoch) setModelOptions(options => ({ ...options, [p]: [] })); });
    }
    return () => { live = false; };
  }, [visible, modelProviders, modelTick, accountEpoch]);
  // Pin only a newly added slot. A manual refresh or a changed default cannot replace a reviewed choice.
  useEffect(() => {
    const pin = (t: DraftTeammate): DraftTeammate => {
      const { source } = t;
      const model = models[source.provider];
      return source.kind === 'new' && !source.model && model && modelOptions[source.provider]?.some(m => m.id === model)
        ? { ...t, source: { ...source, model } } : t;
    };
    if ([draft.coordinator, ...draft.teammates].some(t => t && pin(t) !== t)) {
      setDraft(d => ({ ...d, ...(d.coordinator ? { coordinator: pin(d.coordinator) } : {}), teammates: d.teammates.map(pin) }));
    }
  }, [draft, models, modelOptions, setDraft]);
  const refreshModels = () => { forceCatalog.current = true; setModelOptions({}); setModelTick(n => n + 1); };

  useEffect(() => {
    if (!visible || screen !== 'goal' || draft.recipeId !== 'issues' || !issuesOn || !draft.projectId) { setIssues(undefined); return; }
    let live = true;
    issuesApi.list({ projectId: draft.projectId, status: ['inbox', 'backlog', 'ready', 'in-progress', 'blocked'], limit: 20, sort: 'priority' })
      .then((page) => { if (live) setIssues(page.items.map((i) => ({ key: i.key, title: i.title }))); })
      .catch(() => { if (live) setIssues([]); });
    return () => { live = false; };
  }, [visible, screen, draft.recipeId, draft.projectId, issuesOn]);

  const noRuntime = useMemo(() => {
    if (state && !state.orchestrationEnabled) {
      if (state.orchestrationPhase === 'starting') return 'Swarm is starting…';
      if (state.orchestrationPhase === 'failed') return `Swarms couldn’t start in this copy of Lattice Aspect${state.orchestrationProblem ? `: ${state.orchestrationProblem.replace(/\.$/, '')}` : ''}. Restarting Lattice Aspect tries again.`;
      return 'Swarms are turned off in this copy of Lattice Aspect.';
    }
    if (statusRead === 'loading') return 'Checking which agents can join…';
    if (statusRead === 'failed') return 'Lattice Aspect couldn’t read which AI tools are set up. Try again in a moment.';
    if (statusRead === 'ok' && !readyRuntimes(availability).length && !availability.agents.some((a) => a.agentId !== 'agent_owner')) {
      if (Object.values(availability.setup ?? {}).includes('account-choice')) return 'Choose an account above to draft a team.';
      if (Object.values(availability.setup ?? {}).includes('checking')) return 'Checking which agents can join…';
      return 'No AI tool is set up on this PC yet. Set one up in Agents first, then come back.';
    }
    if (state && !projects.length) return 'Add a project first: a swarm works on one of your projects.';
    if (state && !projects.some((p) => !p.noFolder)) return 'None of your projects has a folder on this PC yet. Give one a folder in Projects, then come back.';
    return undefined;
  }, [state, statusRead, availability, projects]);

  const fullDraft = useMemo(
    () => (draft.coordinator ? ({ ...draft, coordinator: draft.coordinator } as SwarmDraft) : undefined),
    [draft],
  );
  const pName = projectName(state, draft.projectId);
  const readyRuntimeList = useMemo(() => readyRuntimes(availability), [availability]);

  const previewRequest = useMemo<SwarmPreviewPermissionsInput | undefined>(() => {
    if (!fullDraft) return undefined;
    const fitted = fitRules(fullDraft.rules, teamSize(fullDraft.teammates));
    return {
      coordinator: { role: fullDraft.coordinator.role, label: fullDraft.coordinator.label, source: fullDraft.coordinator.source },
      teammates: fullDraft.teammates.map((t) => ({ role: t.role, label: t.label, source: t.source })),
      rules: {
        edit: fitted.edit,
        helpers: fitted.helpers,
        maxAgents: fitted.maxAgents,
        ...(fitted.newAgents ? { newAgents: fitted.newAgents } : {}),
      },
      ...(readyRuntimeList.length ? { availableRuntimes: readyRuntimeList } : {}),
      ...(geminiStandard ? { geminiStandard: true as const } : {}),
      ...(Object.keys(unconfined).length ? { restrictedUnavailable: unconfined } : {}),
    };
  }, [fullDraft, readyRuntimeList, unconfined, geminiStandard]);

  const previewKey = useMemo(() => {
    if (!previewRequest) return '';
    return JSON.stringify({
      req: previewRequest,
      projectId: draft.projectId,
      defaults: agentDefaults ?? null,
      tick: previewTick,
      sessions: sessions.map((s) => `${s.id}:${s.configVersion}:${s.config?.access ?? ''}:${s.config?.network ?? ''}:${s.config?.approvals ?? ''}:${s.config?.role ?? ''}:${s.config?.policy ?? ''}`),
    });
  }, [previewRequest, agentDefaults, previewTick, sessions, draft.projectId]);

  const localPreview = useMemo<SwarmPermissionsPreview | undefined>(() => {
    if (!fullDraft) return undefined;
    return previewDraftPermissions(fullDraft, {
      ...(agentDefaults ? { defaults: agentDefaults } : {}),
      existingSessions: sessions,
      ...(geminiStandard ? { geminiStandard: true as const } : {}),
      ...(Object.keys(unconfined).length ? { restrictedUnavailable: unconfined } : {}),
      ...(readyRuntimeList.length ? { availableRuntimes: readyRuntimeList } : {}),
    });
  }, [fullDraft, agentDefaults, sessions, unconfined, readyRuntimeList, geminiStandard]);

  useEffect(() => {
    if (!visible || (screen !== 'team' && screen !== 'rules') || !previewRequest || !previewKey) {
      setPreviewSyncing(false);
      return;
    }
    const ac = new AbortController();
    setPreviewSyncing(true);
    api.swarmPreviewPermissions({ ...previewRequest, projectId: draft.projectId }, ac.signal)
      .then((res) => {
        if (!ac.signal.aborted) {
          setServerPreview({ key: previewKey, preview: res.preview, projectProblem: res.projectProblem });
          setPreviewSyncing(false);
        }
      })
      .catch(() => {
        if (!ac.signal.aborted) { setServerPreview(undefined); setPreviewSyncing(false); }
      });
    return () => ac.abort();
  }, [visible, screen, previewRequest, previewKey, draft.projectId]);

  const effectivePreview = serverPreview?.key === previewKey ? serverPreview.preview : localPreview;

  const draftTeam = () => {
    setDraft((d) => {
      if (d.teamEdited && d.coordinator) return d;
      const team = suggestTeam(d.recipeId, availability);
      const size = teamSize(team.teammates);
      return { ...d, coordinator: team.coordinator, teammates: team.teammates, rules: rulesFromPreset(d.rules.preset, size, recipeById(d.recipeId).readsOnly) };
    });
    go('team');
  };

  const editTeam = (fn: (d: DraftState) => Pick<DraftState, 'coordinator' | 'teammates'>) => {
    setDraft((d) => {
      const team = fn(d);
      return { ...d, ...team, teamEdited: true, rules: fitRules(d.rules, teamSize(team.teammates)) };
    });
  };

  const sourceOk = (s: SwarmTeammateSource) => s.kind === 'existing' ? setup[s.provider] !== 'account-choice' : runtimes[s.provider] === null;

  const goalWithIssues = (d: DraftState): string => {
    if (d.recipeId !== 'issues' || !d.pickedIssues.length || !issues) return d.goal;
    const picked = issues.filter((i) => d.pickedIssues.includes(i.key)).map((i) => `${i.key} ${i.title}`);
    return `${d.goal.trim()}\nIssues to fix: ${picked.join('; ')}`.slice(0, GOAL_MAX);
  };

  const missingModel = fullDraft && [fullDraft.coordinator, ...fullDraft.teammates].find(({ source }) => source.kind === 'new'
    && runtimes[source.provider] === null && !modelOptions[source.provider]?.some(m => m.id === source.model));
  const modelProblem = missingModel && (modelOptions[missingModel.source.provider]
    ? `Choose an available model for ${missingModel.label}. Refresh models or swap the AI tool on the team screen.`
    : `Checking models for ${missingModel.label}…`);
  const runtimeProblem = statusRead !== 'ok' ? 'Waiting for an up-to-date check of your agents.'
    : fullDraft && [fullDraft.coordinator, ...fullDraft.teammates].some(t => !sourceOk(t.source))
      ? 'A chosen AI tool isn’t available. Go back to the team to choose its account or swap it.'
      : modelProblem ?? (previewSyncing ? 'Checking Ground rules…'
        : serverPreview?.key !== previewKey ? 'Ground rules could not be verified. Check again before starting.' : serverPreview.projectProblem);

  const onStart = async () => {
    if (!fullDraft || runtimeProblem || effectivePreview?.aggregate.anyBlocked || currentRouteEpoch() !== accountEpoch) return;
    setStartError(undefined);
    setSavedNote(undefined);
    const toStart: SwarmDraft = { ...fullDraft, goal: goalWithIssues(draft), name: draft.name.trim() || nameFromGoal(draft.goal) };
    const res = await startSwarm({
      swarmCreateRun: api.swarmCreateRun, swarmAddWorker: api.swarmAddWorker, swarmAuthorizeGrant: api.swarmAuthorizeGrant,
      swarmTransitionRun: (id, s) => api.swarmTransitionRun(id, s), swarmStopRun: api.swarmStopRun,
    }, toStart, setStarting, Date.now(), {
      ...(effectivePreview ? { preview: effectivePreview } : {}),
      ...(readyRuntimeList.length ? { availableRuntimes: readyRuntimeList } : {}),
      ...(geminiStandard ? { geminiStandard: true as const } : {}),
      ...(Object.keys(unconfined).length ? { restrictedUnavailable: unconfined } : {}),
    });
    setStarting(undefined);
    loadState();
    if (res.ok) {
      keptDraft = undefined;
      setDraftState(freshDraft());
      go('live', res.runId);
    } else {
      if (res.code === 'SCOPE_BROADENED') setPreviewTick((n) => n + 1);
      setStartError(res.error);
    }
  };

  const saveRecipe = async (input: ReturnType<typeof recipeFromDraft>) => {
    try {
      const r = await api.swarmSaveRecipe({ ...input, teammates: [...input.teammates] });
      setRecipes(r.recipes);
      return `Saved as “${r.recipe.name}”. It is under My saved recipes.`;
    } catch (err) {
      throw new Error(plainError(err));
    }
  };

  /* ---------------- a started swarm ---------------- */

  const run = runId ? state?.runs.find((r) => r.id === runId) : undefined;
  const team = useMemo(() => (run ? teamOf(run, state) : []), [run, state]);

  const act = useCallback(async (words: string, fn: () => Promise<Notice | void>) => {
    setBusy(words);
    setNotice(undefined);
    try {
      const n = await fn();
      if (n) setNotice(n);
    } catch (err) {
      setNotice({ tone: 'bad', text: plainError(err) });
    } finally {
      setBusy(undefined);
      loadState();
    }
  }, [loadState]);

  const stopAll = () => run && act('Stopping every agent…', async () => stopWords(await api.swarmStopRun(run.id, 'Stopped from the Swarm screen')));

  const talk = (m: TeamMember) => {
    const s = m.sessionId ? sessions.find((x) => x.id === m.sessionId) : undefined;
    if (s) dock.open('conversation', { sessionKey: s.key, title: s.title });
    else setNotice({ tone: 'warn', text: `${m.label}’s conversation is not on this PC’s list.` });
  };

  const needs: NeedsActions = {
    reply: (item, text) => run && act('Sending your answer…', async () => {
      await api.swarmSendMail({ recipientAgentId: item.senderId, kind: 'peer_note', text, runId: run.id, ...(item.taskId ? { taskId: item.taskId } : {}), wake: true });
      try { await api.swarmAckMail({ recipientAgentId: item.recipientId, messageIds: [item.id] }); } catch { return { tone: 'ok', text: `Sent to ${item.from}. The question stays listed until it is marked read.` }; }
      return { tone: 'ok', text: `Sent to ${item.from}.` };
    }),
    dismiss: (item) => act('Marking it read…', async () => { await api.swarmAckMail({ recipientAgentId: item.recipientId, messageIds: [item.id] }); }),
    sendBack: (item) => item.fixer && act('Sending it back…', async () => {
      await api.swarmRouteFindingToAgent(item.id, { recipientAgentId: item.fixer!, revisionRef: item.revisionRef, wake: true });
      return { tone: 'ok', text: `Sent back to ${item.fixerLabel ?? 'the agent'} to fix.` };
    }),
    makeIssue: (item) => act('Making an issue…', async () => { await api.swarmRouteFindingToIssue(item.id, { revisionRef: item.revisionRef }); return { tone: 'ok', text: 'Made an issue on the Issues board.' }; }),
    accept: (item) => act('Accepting it as is…', async () => {
      await api.swarmRecordDecision({ projectId: item.projectId, scope: 'task', targetIds: [item.taskId ?? item.id], revisionRef: item.revisionRef, decisionText: `Accepted as is from the Swarm screen: ${item.text}`.slice(0, 8000), waivedFindingIds: [item.id] });
      return { tone: 'ok', text: 'Accepted as is. The problem stays on record as your decision.' };
    }),
    network: (item, allow) => act(allow ? 'Allowing it once…' : 'Saying no…', async () => { await managedApi.decideNetwork(item.id, allow, 'action'); }),
    more: (item) => run?.grant && act('Giving it more room…', async () => {
      await api.swarmAuthorizeGrant(run.id, renewedGrant(run.grant!, Date.now(), item.reason === 'time' ? { hours: 1 } : { tasks: 10 }));
      return { tone: 'ok', text: item.reason === 'time' ? 'It has one more hour.' : 'It may hand out 10 more tasks.' };
    }),
    open: (item) => { const m = team.find((x) => x.agentId === item.agentId); if (m) talk(m); },
    stopAgain: agentId => agentId && run
      ? act('Retrying stop…', async () => stopWords(await api.swarmStopAgent(run.id, agentId, 'Retry participant stop')))
      : stopAll(),
  };

  // the Coordinator's write-up: the text of its last turn, read from its conversation (no model turn)
  const leadSession = team.find((m) => m.isLead)?.sessionId;
  const reviewRun = screen === 'review' ? run?.id : undefined;
  const writeUp: { text?: string; note?: string } | undefined = !leadSession ? { note: 'The Coordinator’s conversation is not available.' }
    : report && report.runId === reviewRun && report.sessionId === leadSession ? report : undefined;
  useEffect(() => {
    if (!visible || !reviewRun || !leadSession) return;
    const ctl = new AbortController();
    const identity = { runId: reviewRun, sessionId: leadSession };
    setReport(undefined);
    void readCoordinatorWriteUp((cursor) => managedApi.snapshot(leadSession, cursor), ctl.signal).then((text) => {
      if (!ctl.signal.aborted) setReport(text ? { ...identity, text } : { ...identity, note: 'The Coordinator has not written anything yet. Talk to it to ask for a write-up.' });
    }).catch(() => {
      if (!ctl.signal.aborted) setReport({ ...identity, note: 'Lattice Aspect could not read the Coordinator’s conversation.' });
    });
    return () => ctl.abort();
  }, [visible, reviewRun, leadSession]);

  // the swarm's agents whose last turn failed, from the managed sessions this screen already reads
  const failedTurns = useMemo(() => new Map(sessions.filter((x) => x.execution === 'failed').map((x) => [x.id, (x.error ?? '').slice(0, 300)])), [sessions]);

  // this swarm's tokens per runtime: each agent's turns in the run's time, from the usage events its conversation keeps
  // (read-only, every agent the swarm can hold and 8 pages each, one after another). Read again whenever one of the team's agents starts or ends a turn,
  // and every 30 s while the live screen is shown: a turn's report comes with its end, and a swarm's turns are often
  // shorter than 30 s, so a timer alone kept the first reading (2026-12-10: "1 turn of 1 reported no figure").
  const [usage, setUsage] = useState<{ runId: string; data: SwarmUsage }>();
  const usageRun = screen === 'live' ? run : undefined;
  const usageKey = usageRun ? usageReadKey(usageRun, team, sessions) : '';
  useEffect(() => {
    if (!visible || !usageRun) return;
    let live = true;
    const read = async () => {
      const sources: UsageSource[] = [];
      for (const m of team.filter((x) => x.sessionId).slice(0, SWARM_RECIPE_LIMITS.agents)) {
        let cursor = 0, provider: UsageSource['provider'] | undefined, localRuntime: UsageSource['localRuntime'];
        const actions = new Map<string, UsageSource['actions'][number]>(), events: Array<UsageSource['events'][number]> = [];
        for (let page = 0; page < 8; page++) {
          const snap = await managedApi.snapshot(m.sessionId!, cursor);
          provider = snap.session.provider;
          localRuntime = snap.session.config?.localRuntime;
          for (const a of snap.actions) actions.set(a.id, a);
          for (const e of snap.events) if (e.kind === 'usage') events.push(e);
          if (!snap.hasMore || snap.cursor === cursor) break;
          cursor = snap.cursor;
        }
        if (provider) sources.push({ provider, ...(localRuntime ? { localRuntime } : {}), actions: [...actions.values()], events });
      }
      const ended = usageRun.status === 'completed' || usageRun.status === 'cancelled' || usageRun.status === 'failed' ? usageRun.updatedAt : undefined;
      if (live) setUsage({ runId: usageRun.id, data: swarmUsage(sources, usageRun.createdAt, ended) });
    };
    void read().catch(() => undefined);
    const timer = setInterval(() => { void read().catch(() => undefined); }, 30_000);
    return () => { live = false; clearInterval(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, usageKey]);

  // what the new agents' copies would bring in, merged together (read-only), read again after each press
  const landingRun = reviewRun;
  const [landingTick, setLandingTick] = useState(0);
  useEffect(() => {
    if (!visible || !landingRun) return;
    const ctl = new AbortController();
    setLanding((l) => (l?.runId === landingRun ? l : { runId: landingRun }));
    api.swarmLanding(landingRun, ctl.signal)
      .then((r) => setLanding({ runId: landingRun, data: r.landing }))
      .catch((err) => { if (!ctl.signal.aborted) setLanding({ runId: landingRun, note: `The agents’ copies could not be combined: ${plainError(err)}` }); });
    return () => ctl.abort();
  }, [visible, landingRun, landingTick]);

  const evidenceKey = team.map((m) => m.sessionId ?? '').join(',');
  useEffect(() => {
    if (!visible || screen !== 'review') return;
    let live = true;
    for (const m of team) {
      if (!m.sessionId || m.isLead) continue;
      const id = m.sessionId;
      managedApi.evidence(id).then((ev) => { if (live) setEvidence((e) => ({ ...e, [id]: ev.unavailable ? { note: 'changes not readable' } : { files: ev.files.length } })); })
        .catch(() => { if (live) setEvidence((e) => ({ ...e, [id]: { note: 'changes not readable' } })); });
    }
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, screen, evidenceKey]);

  const changes: TaskChange[] = useMemo(() => {
    if (!run || !state) return [];
    return run.tasks.map((task) => {
      const who = memberOfTask(team, task);
      const ev = who?.sessionId ? evidence[who.sessionId] : undefined;
      const review = latestReview(state, task.id);
      return { task, ...(who ? { who } : {}), ...(ev?.files !== undefined ? { files: ev.files } : {}), ...(ev?.note ? { filesNote: ev.note } : {}), ...(review ? { verdict: review.verdict } : {}) };
    });
  }, [run, state, team, evidence]);

  /* ---------------- screens ---------------- */

  if (!state && stateError) return <div className="swm-root"><div className="swm-wrap"><Notice tone="bad">{stateError}</Notice></div></div>;

  if ((screen === 'live' || screen === 'review') && runId) {
    if (!state) return <div className="swm-root"><div className="swm-wrap"><p className="sw-quiet">Reading the swarm…</p></div></div>;
    if (!run) {
      return (
        <div className="swm-root"><div className="swm-wrap">
          <Notice tone="warn">That swarm is no longer on the list.</Notice>
          <button type="button" className="btn" onClick={() => go('goal')}>Back to Swarm</button>
        </div></div>
      );
    }
    if (screen === 'live') {
      return (
        <div className="swm-root">
          <LiveScreen
            run={run} state={state} network={network} nowMs={nowMs} {...(busy ? { busy } : {})} {...(notice ? { notice } : {})}
            issuesEnabled={state.issuesEnabled} {...(usage?.runId === run.id ? { usage: usage.data } : {})} failedTurns={failedTurns}
            onHome={() => go('goal')}
            onPause={() => act('Pausing…', async () => { await api.swarmTransitionRun(run.id, 'paused'); return { tone: 'ok', text: 'Paused. Agents finish what they are doing and take nothing new.' }; })}
            onResume={() => act('Resuming…', async () => { await api.swarmTransitionRun(run.id, 'running'); return { tone: 'ok', text: 'Resumed.' }; })}
            onPreviewLead={agentId => api.swarmPreviewLead(run.id, agentId)}
            onReplaceLead={(agentId, reviewedReplacement) => act('Replacing the Coordinator…', async () => {
              await api.swarmAssignLead(run.id, { mode: 'existing', agentId, reviewedReplacement });
              return { tone: 'ok', text: 'Coordinator replaced. No message was sent.' };
            })}
            onStopAll={stopAll}
            onTalk={talk}
            onStopAgent={(m) => act(`Stopping ${m.label}…`, async () => stopWords(await api.swarmStopAgent(run.id, m.agentId, 'Stopped from the Swarm screen')))}
            onRemoveAgent={(m) => act(`Removing ${m.label}…`, async () => {
              const { result } = await api.swarmRemoveAgent(run.id, m.agentId, 'Removed from the Swarm screen');
              const status = (result as { stopResult?: { stopState?: string } } | undefined)?.stopResult?.stopState;
              if (status !== 'stopped') return { tone: 'warn', text: `${m.label} is off the swarm. Stop unconfirmed. Retry stopping this agent or open its conversation.` };
              return { tone: 'ok', text: `${m.label} is off this swarm. ${m.kind === 'existing' ? 'Your agent itself is kept.' : 'Its conversation and copy are kept.'}` };
            })}
            onReview={() => go('review', run.id)}
            needs={needs}
          />
        </div>
      );
    }
    return (
      <div className="swm-root">
        <ReviewScreen
          run={run} state={state} {...(writeUp ? { writeUp } : {})} changes={changes} nowMs={nowMs} {...(busy ? { busy } : {})} {...(notice ? { notice } : {})}
          issuesEnabled={state.issuesEnabled}
          onHome={() => go('goal')}
          onBackToLive={() => go('live', run.id)}
          onStopAll={stopAll}
          onSeeChanges={(m) => { if (!openMemberChanges(m, sessions, panelId)) setNotice({ tone: 'warn', text: `${m.label}’s conversation is not on this PC’s list.` }); }}
          onLaterIssue={(id) => act('Making an issue…', async () => { const f = state.reviews.find((r) => r.findings.some((x) => x.id === id)); await api.swarmRouteFindingToIssue(id, { ...(f ? { revisionRef: f.targetRef } : {}) }); return { tone: 'ok', text: 'Made an issue on the Issues board.' }; })}
          onLaterFix={(id) => {
            const review = state.reviews.find((r) => r.findings.some((x) => x.id === id));
            const task = run.tasks.find((t) => t.id === review?.taskId);
            const fixer = task ? workerOf(task) : undefined;
            if (!fixer) return;
            void act('Sending it to fix…', async () => { await api.swarmRouteFindingToAgent(id, { recipientAgentId: fixer, ...(review ? { revisionRef: review.targetRef } : {}), wake: true }); return { tone: 'ok', text: 'Sent to the agent that did the task.' }; });
          }}
          {...(landing?.runId === run.id && landing.data ? { landing: landing.data } : {})}
          {...(landing?.runId === run.id && landing.note ? { landingNote: landing.note } : {})}
          {...(prUrl?.runId === run.id ? { pullRequestUrl: prUrl.url } : {})}
          onPutIntoMain={() => act('Putting the changes into the project folder…', async () => {
            try {
              const { result } = await api.swarmPutIntoMain(run.id);
              const went = result.agents.filter((a) => a.state === 'integrated');
              return { tone: 'ok', text: `Put into ${result.into.branch} in the project folder: ${went.map((a) => `${a.who} (${plural(a.files, 'file')})`).join(', ') || 'nothing new'}. Nothing is committed; commit it when you’re ready.` };
            } finally { setLandingTick((n) => n + 1); }
          })}
          onOpenPullRequest={() => act('Pushing the branch and opening the pull request…', async () => {
            try {
              const { result } = await api.swarmOpenPullRequest(run.id, { title: run.title, ...(writeUp?.text ? { body: writeUp.text } : {}) });
              if (result.url) setPrUrl({ runId: run.id, url: result.url });
              return { tone: 'ok', text: `${result.message} ${plural(result.files, 'file')} on ${result.branch}.${result.url ? ` ${result.url}` : ''}` };
            } finally { setLandingTick((n) => n + 1); }
          })}
          onKeepAside={() => act('Ending the swarm…', async () => {
            if (run.status === 'running') await api.swarmTransitionRun(run.id, 'completed');
            const stopped = stopWords(await api.swarmStopRun(run.id, 'Kept aside from the Swarm screen'));
            return stopped.tone === 'ok' ? { tone: 'ok', text: 'Kept aside. Every agent’s copy stays as it is until you decide.' } : stopped;
          })}
          onAnotherRound={(ask) => {
            const t = teamFromRun(run, state, true);
            const size = teamSize(t.teammates);
            const next: DraftState = { ...freshDraft(), goal: ask.slice(0, GOAL_MAX), projectId: projectIdOf(state, run.projectId), branch: run.baseBranch ?? 'main', ...(t.coordinator ? { coordinator: t.coordinator } : {}), teammates: t.teammates, rules: rulesFromGrant(run.grant, size), teamEdited: Boolean(t.coordinator) };
            keptDraft = next;
            setDraftState(next);
            go('goal');
          }}
          onSaveRecipe={() => act('Saving the recipe…', async () => {
            const t = teamFromRun(run, state, false);
            if (!t.coordinator) return { tone: 'bad', text: 'This swarm has no Coordinator to save.' };
            const size = teamSize(t.teammates);
            const text = await saveRecipe(recipeFromDraft({ goal: run.title, name: run.title, recipeId: 'feature', coordinator: t.coordinator, teammates: t.teammates, rules: rulesFromGrant(run.grant, size) }));
            return { tone: 'ok', text };
          })}
        />
      </div>
    );
  }

  if (screen === 'team' && fullDraft) {
    return (
      <div className="swm-root">
        <TeamScreen
          {...(serverPreview?.key === previewKey && serverPreview.projectProblem ? { projectProblem: serverPreview.projectProblem } : {})}
          draft={fullDraft} availability={availability} models={models} modelOptions={modelOptions} modelProblem={modelProblem} onRefreshModels={refreshModels} plan={planOf(draft)} planEdited={Boolean(draft.plan)} allTools={newAgentsAllTools(fullDraft.rules, agentDefaults)}
          {...(effectivePreview ? { preview: effectivePreview } : {})}
          onPlan={(steps) => setDraft((d) => { const { plan: _old, ...rest } = d; return steps ? { ...rest, plan: steps } : rest; })}
          onCoordinator={(source) => editTeam((d) => ({ coordinator: { ...d.coordinator!, source }, teammates: d.teammates }))}
          onTeammate={(key, patch) => editTeam((d) => ({ coordinator: d.coordinator, teammates: d.teammates.map((t) => (t.key === key ? { ...t, ...patch } : t)) }))}
          onRemove={(key) => editTeam((d) => ({ coordinator: d.coordinator, teammates: d.teammates.filter((t) => t.key !== key) }))}
          onAdd={(source, role: SwarmRole) => editTeam((d) => {
            const n = d.teammates.filter((t) => t.role === role).length + 1;
            return { coordinator: d.coordinator, teammates: [...d.teammates, { key: draftKey(), role, label: `${ROLE_WORDS[role].name} ${n}`, duty: ROLE_WORDS[role].duty, source }] };
          })}
          onBack={() => go('goal')}
          onNext={() => go('rules')}
          onHome={() => go('goal')}
        />
      </div>
    );
  }

  if (screen === 'rules' && fullDraft) {
    return (
      <div className="swm-root">
        <RulesScreen
          draft={fullDraft} summary={rulesSummary(fullDraft, pName, effectivePreview)} {...(pName ? { projectName: pName } : {})}
          {...(starting ? { starting } : {})} {...(startError ? { error: startError } : {})} {...(savedNote ? { saved: savedNote } : {})}
          newAgents={newAgentsWords(fullDraft.rules, agentDefaults, effectivePreview)}
          {...(effectivePreview ? { preview: effectivePreview } : {})}
          previewSyncing={previewSyncing}
          onRecheck={() => { setStartError(undefined); setStatusTick(n => n + 1); setPreviewTick(n => n + 1); }}
          {...(runtimeProblem ? { runtimeProblem } : {})}
          {...(providersInDraft.includes('antigravity') && (geminiStandard || effectivePreview?.participants.some(t => t.kind === 'new' && t.provider === 'antigravity' && t.confinementProblem))
            ? { geminiChoice: { checked: geminiStandard, change: (checked: boolean) => { setStartError(undefined); setGeminiStandard(checked); } } } : {})}
          cannotKeep={cannotKeepToCopy(fullDraft, unconfined).map((t) => ({ label: t.label, runtime: RUNTIME_LABEL[t.source.provider], why: unconfined[t.source.provider] ?? '' }))}
          onPreset={(id) => setDraft((d) => ({ ...d, rules: { ...rulesFromPreset(id, teamSize(d.teammates), !d.rules.edit), preset: id, ...(d.rules.newAgents ? { newAgents: d.rules.newAgents } : {}) } }))}
          onRules={(patch: Partial<SwarmRules>) => {
            if (patch.newAgents === 'copy') setGeminiStandard(false);
            setDraft((d) => ({ ...d, rules: fitRules({ ...d.rules, ...patch }, teamSize(d.teammates)) }));
          }}
          onBack={() => go('team')}
          onStart={() => void onStart()}
          onSave={() => { setStartError(undefined); saveRecipe(recipeFromDraft(fullDraft)).then(setSavedNote).catch((e: Error) => setStartError(e.message)); }}
          onHome={() => go('goal')}
        />
      </div>
    );
  }

  const swarms = (state?.runs ?? []).slice().sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt)).map((r) => ({ id: r.id, title: r.title, status: swarmStatus(r, state, network, nowMs) }));
  return (
    <div className="swm-root">
      <StartScreen
        draft={draft} availability={availability} projects={projects} swarms={swarms} saved={recipes}
        modulesOn={{ issues: issuesOn, localMedia: mediaOn, voice: voiceOn }}
        {...(noRuntime ? { noRuntime } : {})}
        {...(issues ? { issues } : {})}
        pickedIssues={draft.pickedIssues}
        onGoal={(goal) => setDraft((d) => ({ ...d, goal }))}
        onProject={(projectId) => setDraft((d) => ({ ...d, projectId, pickedIssues: [] }))}
        onBranch={(branch) => setDraft((d) => ({ ...d, branch }))}
        onRecipe={(recipeId) => setDraft((d) => ({ ...d, recipeId, teamEdited: false, rules: { ...d.rules, edit: !recipeById(recipeId).readsOnly } }))}
        onToggleIssue={(key) => setDraft((d) => ({ ...d, pickedIssues: d.pickedIssues.includes(key) ? d.pickedIssues.filter((k) => k !== key) : [...d.pickedIssues, key] }))}
        onDraftTeam={draftTeam}
        onUseSaved={(r) => {
          const t = teamFromRecipe(r, availability);
          setDraft((d) => ({ ...d, recipeId: recipeById(r.base).id, coordinator: t.coordinator, teammates: t.teammates, rules: fitRules(r.rules, teamSize(t.teammates)), teamEdited: true }));
          setNotice({ tone: 'ok', text: `Using “${r.name}”. Write the goal, then click Draft my team to check it.` });
        }}
        onDeleteSaved={(r) => { api.swarmDeleteRecipe(r.id).then((res) => setRecipes(res.recipes)).catch((err: unknown) => setNotice({ tone: 'bad', text: plainError(err) })); }}
        onOpenSwarm={(id) => {
          const r = state?.runs.find((x) => x.id === id);
          go(r && (r.status === 'running' || r.status === 'paused') ? 'live' : 'review', id);
        }}
        {...(voiceOn ? { onVoice: () => { dock.open('voice', {}); } } : {})}
      />
      {notice ? <div className="swm-wrap swm-after"><Notice tone={notice.tone}>{notice.text}</Notice></div> : null}
      {stateError ? <div className="swm-wrap swm-after"><Notice tone="warn">{stateError}</Notice></div> : null}
    </div>
  );
}

