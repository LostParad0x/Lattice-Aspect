import { offeredRuntimes } from '../modules';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Backend, ContextRef, ManagedConfig, ManagedSession, ManagedSnapshot, RuntimeCatalog, RepositoryEvidence } from '@shared/unified';
import { effortChoice } from '@shared/unified';
import { defaultEffortChoice, modelChoice, startingModel } from '@shared/cli-defaults';
import { managedApi, useAccountRouteEpoch, sessionQuery, useManaged } from '../agents/managed-api';
import { RequestCard } from '../agents/ManagedConversation';
import { RuntimeCustody, LegacyCustody, KeptProcesses } from '../agents/RuntimeCustody';
import { archiveAgent, archiveApi, archiveFinishedAgents, FINISHED_DAYS, restoreAgent, type ArchivedAgent } from '../agents/archive';
import { agentsQuery } from '../queries/shared';
import { useApp, useWs } from '../store';
import { wsApi } from '../workspaces/api';
import { dock } from '../workspaces/dock';
import { useWorkspaces } from '../workspaces/store';
import { useHostWorkspace, useHostWorkspaceId } from '../workspaces/host';
import { useFollowedTeammate } from '../teams/follow';
import { useTeam } from '../teams/teams-api';
import { AgentLabel, AgentMark, identStyle } from '../teams/identity';
import { AccountRouteCard } from '../agents/AccountRoute';
import { boundedRead } from '../agents/bounded-read';
import { availableCockpitModels, cockpitModelSelection, hasOpenCodeHistory, ModelControls, OpenCodeModelNotice } from '../agents/ModelControls';
import { ProviderMark } from '../agents/AgentsView';
import { nebulaRulesBlock, newAgentStart, providerName, readNewAgentLast, realTurnLine, rememberNewAgent, runtimeChoice, startMissing } from '../agents/capability';
import { runtimesApi, useRuntimes } from '../agents/runtimes';
import { runtimeKey } from '@shared/runtimes';
import type { TeamParticipantView } from '@shared/teams';
import type { PanelProps } from './types';
import { AccessDetails } from '../teams/access';
import { configFrom, draftOf, newDraft, NebulaRules, PermissionsEditor, PermissionsPanel, stampedFrom, type PermissionDraft } from '../teams/permissions';
import { ROLE_POLICY, describeAccess } from '@shared/access';
import { MANAGED_RUNTIMES, isCrewRuntime } from '@shared/crew-runtimes';
import { HERMES_DEFAULT_MODEL, LOCAL_RUNTIMES, LOCAL_RUNTIME_LABEL, localRuntimeOf, modelsForAgent, startLabel, tokensLabel, type LocalRuntime } from '@shared/local-runtimes';
import { LocalServerBlock, pickServer, useLocalServers } from '../agents/LocalServer';
import { isMachineEndpoint, machineDisclosure } from '@shared/machines';
import { isSharedEndpoint, sharedDisclosure } from '@shared/compute';
import '../agents/managed.css';

type Params = { sessionId?: string; view?: 'activity' | 'requests' | 'context' | 'changes'; eventId?: string; filter?: string };
export default function ManagedPanel({ params, setParams, visible, context }: PanelProps<Params>) {
  // Follow mode shows the team's selected teammate (or whoever is working); pinned keeps one conversation.
  const follow = context.mode === 'follow', followed = useFollowedTeammate(follow, visible, params.sessionId);
  // Without a team, follow shows the managed conversation this workspace's Conversation panel shows (2026-10-11).
  const hostId = useHostWorkspaceId();
  const solo = useWorkspaces((s) => (hostId ? s.convoFocus[hostId] : undefined));
  const target = followed.participant?.sessionId ?? (followed.teamId ? undefined : solo);
  const sessionId = follow ? target : params.sessionId;
  // The followed conversation is remembered, so pinning keeps showing exactly what is shown now.
  useEffect(() => { if (follow && target && target !== params.sessionId) setParams({ sessionId: target }); }, [follow, target]); // eslint-disable-line react-hooks/exhaustive-deps
  const { data, error } = useManaged(sessionId, visible);
  // A pinned panel in a team workspace still shows which teammate this conversation is (its identity).
  const wsTeam = useHostWorkspace((w) => w?.teamId);
  const { data: team } = useTeam(follow ? undefined : wsTeam, visible);
  const mate = follow ? followed.participant : team?.participants.find((p) => p.sessionId === sessionId);
  const [sessions, setSessions] = useState<ManagedSession[]>([]);
  useEffect(() => { if (!sessionId) void managedApi.status().then((s) => setSessions(s.sessions)).catch(() => undefined); }, [sessionId]);
  if (follow && !followed.teamId && !solo) return <div className="managed-form"><p className="faint">This panel follows the agent conversation open in this workspace, or the selected teammate in a team. Open an agent’s conversation, or pin the panel to one conversation from its … menu (What it shows).</p><AgentHousekeeping /></div>;
  if (follow && params.view === 'requests' && !followed.selected && followed.team) return <TeamRequests members={followed.team.participants.filter((p) => p.state !== 'removed')} teamId={followed.teamId!} visible={visible} />;
  if (!sessionId) return <div className="managed-form"><label>Agent conversation<select value="" onChange={(e) => setParams({ sessionId: e.target.value })}><option value="">Select a conversation</option>{sessions.map((s) => <option key={s.id} value={s.id}>{s.title} · {providerName(s.provider)} · {s.id.slice(0, 8)}</option>)}</select></label><button className="btn" onClick={() => dock.open('new-managed', {})}>New agent</button><AgentHousekeeping onChange={() => void managedApi.status().then((s) => setSessions(s.sessions)).catch(() => undefined)} /><KeptProcesses sessionTitle={(sid) => sessions.find((x) => x.id === sid)?.title} /><LegacyCustody /></div>;
  if (!data || data.session.id !== sessionId) return <div className="sw-quiet" role="status">{error ?? 'Loading session…'}</div>;
  // A follow panel stays mounted when its target changes. Retire its inspections, including pending
  // reads, before a file from one tree can be opened against the next project's editor root.
  const key = JSON.stringify([sessionId, data.session.projectId, data.session.cwd, params.view]);
  return <SessionDetails key={key} data={data} error={error} params={params} setParams={setParams} visible={visible} mate={mate} follow={follow} selected={followed.selected} />;
}

type SessionDetailsProps = Pick<PanelProps<Params>, 'params' | 'setParams' | 'visible'> & {
  data: ManagedSnapshot; error?: string; mate?: TeamParticipantView; follow: boolean; selected: boolean;
};

function SessionDetails({ data, error, params, setParams, visible, mate, follow, selected }: SessionDetailsProps) {
  const filter = params.filter ?? '';
  const [requestHistory, setRequestHistory] = useState<Awaited<ReturnType<typeof managedApi.requestHistory>>>();
  const [current, setCurrent] = useState<RepositoryEvidence>(), [inspection, setInspection] = useState('');
  const [reading, setReading] = useState(false);
  const inspectTree = async () => {
    setReading(true); setCurrent(undefined); setInspection('');
    try { setCurrent(await managedApi.evidence(data.session.id)); }
    catch (e) { setInspection((e as Error).message); }
    finally { setReading(false); }
  };
  if (params.view === 'context') return <div className="managed-context"><RuntimeCustody snapshot={data} /><Configuration key={data.session.id} session={data.session} events={data.events} actions={data.actions} /><details className="managed-record"><summary>Turn context history</summary>{data.actions.filter((a) => a.kind === 'send' && a.contextId).map((a) => <div key={a.id}><button className="btn ghost sm" onClick={() => void managedApi.turnContext(a.id).then((v) => setInspection(JSON.stringify(v, null, 2))).catch((e) => setInspection(e.message))}>{new Date(a.createdAt).toLocaleString()} · {a.contextSubmitted ? 'packet submitted' : 'prior packet retained'}</button></div>)}{inspection ? <pre>{inspection}</pre> : null}</details></div>;
  const events = data.events.filter((e) => (params.view === 'changes' ? e.kind === 'change' : !['text', 'user'].includes(e.kind)) && (!filter || `${e.text} ${e.kind}`.toLowerCase().includes(filter.toLowerCase())));
  const requests = [...data.requests].reverse();
  return <div className="managed-tool sw-fill" style={mate ? identStyle(mate.color) : undefined}><header className={`sw-ph${mate ? ' sw-ph-ident' : ''}`}><span className="sw-ph-title">{mate ? <AgentLabel handle={mate.handle} slot={mate.color} role={mate.role} provider={mate.provider} model={mate.model} effort={mate.effort} /> : data.session.title}</span><span className="faint">{providerName(data.session.provider)} · {data.session.execution.replaceAll('-', ' ')}{follow ? selected ? ' · selected teammate' : ' · following whoever is active' : ''}</span></header>
    {params.view === 'requests' ? <div className="managed-scroll"><button className="btn ghost sm" disabled={!!requestHistory && !requestHistory.hasEarlier} onClick={() => void managedApi.requestHistory(data.session.id, requestHistory?.before).then(setRequestHistory).catch(e => setInspection(e.message))}>Inspect older request history</button>{requestHistory?.requests.map(r => <details className="managed-record" key={r.id}><summary>{r.state} · {r.title}</summary><pre>{r.detail}</pre>{r.historyProjection ? <p role="status">Abbreviated display of a large request ({r.historyProjection.originalBytes.toLocaleString()} bytes). The complete saved record is retained in the local archive.</p> : null}<p className="faint">Saved record history · it can’t answer requests</p></details>)}{inspection ? <p role="alert">{inspection}</p> : null}{!requests.length ? <div className="sw-quiet">No requests. They appear here only when the AI tool asks.</div> : requests.map((r) => <RequestCard key={r.id} request={r} refresh={() => sessionQuery(data.session.id).refresh()} />)}</div> : <>
      <label className="sw-search-field"><input aria-label="Filter records" placeholder="Filter records" value={filter} maxLength={200} onChange={(e) => setParams({ filter: e.target.value })} /></label>
      <div className="managed-scroll">{params.view === 'changes' ? <><button className="btn ghost sm" disabled={reading} onClick={() => void inspectTree()}>{reading ? 'Inspecting…' : 'Inspect current working tree'}</button><p className="faint">Each reply’s starting point separates changes that were already there from later ones. A file change isn’t credited to the agent unless the AI tool’s own records show it.</p>{current ? <details className="managed-record" open><summary>Current tree · {current.dirty == null ? 'Change count unavailable' : `${current.dirty} changed ${current.dirty === 1 ? 'file' : 'files'}`}</summary>{current.unavailable ? <p>{current.unavailable}</p> : null}<pre>{JSON.stringify(current, null, 2)}</pre>{data.session.projectId ? current.files.map((f) => <button key={f.path} className="btn ghost sm" onClick={() => dock.open('editor', { root: `project:${data.session.projectId}`, path: f.path })}>{f.path}</button>) : null}</details> : null}{data.actions.filter((a) => a.evidence).map((a) => <details className="managed-record" key={a.id}><summary>Turn evidence · {new Date(a.createdAt).toLocaleString()}</summary><pre>{JSON.stringify(a.evidence, null, 2)}</pre></details>)}{inspection ? <p>{inspection}</p> : null}</> : null}{!events.length ? <div className="sw-quiet">{params.view === 'changes' ? 'No provider change events observed.' : 'No records yet.'}</div> : null}
        {visible ? [...events].reverse().slice(0, 150).map((e) => <details className="managed-record" key={e.id} open={params.eventId === e.id}><summary><span>{e.kind === 'change' ? e.detail?.phase === 'completed' ? e.detail?.error === true ? 'Change failed' : 'Provider reported change' : 'Proposed change' : e.kind}</span> {e.text.slice(0, 170)}<time>{new Date(e.at ?? e.observedAt).toLocaleTimeString()}</time></summary><pre>{e.text}</pre>{e.detail ? <pre>{JSON.stringify(e.detail, null, 2)}</pre> : null}<div className="faint">Source {e.sourceId ?? 'no native event id'} · turn {e.nativeTurnId ?? 'unknown'}{e.parentId ? ` · parent ${e.parentId}` : ''}</div><button className="btn ghost sm" onClick={() => setParams({ eventId: e.id })}>Pin this record</button></details>) : null}
      </div></>}
    {error ? <div className="sw-warn-note" role="alert">{error}</div> : null}
  </div>;
}

function restoredCreation(value: unknown): { provider: Backend; title?: string; projectId?: string; config: ManagedConfig } | undefined {
  try {
    const v = JSON.parse(typeof value === 'string' && value.length <= 12000 ? value : 'null');
    if (!v || (v.provider !== 'cursor' && !MANAGED_RUNTIMES.includes(v.provider)) || !v.config || typeof v.config.model !== 'string' || !['review', 'workspace'].includes(v.config.policy) || typeof v.config.trustRuntime !== 'boolean' || v.title !== undefined && typeof v.title !== 'string' || v.projectId !== undefined && typeof v.projectId !== 'string' || v.config.effort !== undefined && typeof v.config.effort !== 'string' || v.config.access !== undefined && !['standard', 'restricted'].includes(v.config.access) || v.config.tools !== undefined && (!Array.isArray(v.config.tools) || v.config.tools.some((t: unknown) => t !== 'node' && t !== 'git'))) return undefined;
    return v;
  } catch { return undefined; }
}

function useModelCatalog(provider: Backend, epoch: number, hermesRunning = false) {
  const [catalog, setCatalog] = useState<RuntimeCatalog>();
  const [catalogError, setCatalogError] = useState(''), [attempt, retry] = useState(0);
  const forceRead = useRef(false);
  useEffect(() => {
    if (provider === 'cursor') return;
    let live = true;
    const force = forceRead.current;
    forceRead.current = false;
    setCatalog(undefined); setCatalogError('');
    void boundedRead(managedApi.catalog(provider, force), 'The model list took too long. Try refreshing it.').then(c => {
      if (live) setCatalog(c);
    }, e => { if (live) setCatalogError((e as Error).message); });
    return () => { live = false; };
  }, [provider, epoch, attempt, hermesRunning]);
  return { catalog, catalogError, clear: () => setCatalog(undefined), refresh: () => { forceRead.current = true; retry(n => n + 1); } };
}

const hermesDefaultHint = 'Only the Hermes profile’s default model is available. Hermes lists its models when a conversation starts. Refresh models after its first reply.';

/**
 * New agent (2026-11-03, daily-use audit: one flow instead of two): runtime, project, first message, model and reasoning,
 * then Start, which creates the managed conversation and sends the first message in one step. Permissions, the work
 * location's details and the trust statement fold under Advanced; Start applies them as shown there (the line beside
 * it says so), and a disabled Start says in one line what is missing. The panel type id stays `new-managed`.
 */
export function NewManagedPanel(props: PanelProps) {
  // Resolve the default before mounting the editable form. A late scan can never reset user input.
  const [installed, setInstalled] = useState<string[] | undefined>(() =>
    props.params.provider || props.params.createIntent || readNewAgentLast(offeredRuntimes(MANAGED_RUNTIMES)) ? [] : undefined);
  useEffect(() => {
    if (installed) return;
    let live = true;
    void runtimesApi.detection().then(r => {
      if (live) setInstalled(r.runtimes.filter(t => t.installed).map(t => t.key));
    }).catch(() => { if (live) setInstalled([]); });
    return () => { live = false; };
  }, [installed]);
  return installed ? <NewManagedForm {...props} installed={installed} /> : <p role="status">Checking installed AI tools…</p>;
}

function NewManagedForm({ context, panelId, params, setParams, installed }: PanelProps & { installed: string[] }) {
  const saved = useRef(restoredCreation(params.createIntent));
  const ws = useWs();
  // Where it starts (wave 5 P3, 2026-11-05): the runtime asked for, else the last one used; the project asked for, else
  // the workspace's, else the last one used (capability.ts newAgentStart)
  const begin = useRef(saved.current ? undefined : newAgentStart({ installed, runtimes: offeredRuntimes(MANAGED_RUNTIMES), provider: params.provider, localRuntime: params.localRuntime, projectId: params.projectId, workspaceProject: context.projectId, last: readNewAgentLast(offeredRuntimes(MANAGED_RUNTIMES)), projects: ws?.projects.filter((p) => !!p.rootPath && !p.archived) }));
  const initial: Backend = saved.current?.provider ?? begin.current!.provider;
  // Local's sub-runtime (WP11b, 2026-11-04): Strata or Hermes, each with its own models (shared/local-runtimes.ts)
  const [localRuntime, setLocalRuntime] = useState<LocalRuntime>(saved.current ? localRuntimeOf(saved.current.config) : begin.current?.localRuntime ?? 'strata');
  const [provider, setProvider] = useState<Backend>(initial), [title, setTitle] = useState(saved.current?.title ?? ''), [project, setProject] = useState(saved.current?.projectId ?? begin.current?.projectId ?? ''), [model, setModel] = useState(saved.current?.config.model ?? ''), [effort, setEffort] = useState(saved.current?.config.effort ?? ''), [draft, setDraft] = useState<PermissionDraft>(() => (saved.current ? draftOf(initial, saved.current.config) : newDraft(initial, initial === 'local' && localRuntime === 'hermes' ? { localRuntime: 'hermes', network: 'on' } : undefined))), [busy, setBusy] = useState(false), [error, setError] = useState(''), [brief, setBrief] = useState(String(params.brief ?? '')), [started, setStarted] = useState('');
  const intent = useRef({ key: String(params.createKey ?? crypto.randomUUID()), value: String(params.createIntent ?? '') }), epoch = useAccountRouteEpoch();
  const { catalog, catalogError, clear: clearModels, refresh } = useModelCatalog(provider, epoch);
  const [createdId, setCreatedId] = useState(String(params.createdSessionId ?? ''));
  // Local · Strata's model server (WP11c, 2026-11-04): pick it, Start it here when it does not answer, then its own models
  const strataLocal = provider === 'local' && localRuntime === 'strata';
  // cockpit plan C7: Set up a local model opens New agent with its server (localEndpoint) and that server's model
  // (localModel) chosen; Start here still has to be pressed
  const [endpoint, setEndpoint] = useState(saved.current?.config.localEndpoint ?? (typeof params.localEndpoint === 'string' ? params.localEndpoint : ''));
  const wantedModel = useRef(typeof params.localModel === 'string' ? `strata:${params.localModel}` : undefined);
  const servers = useLocalServers(strataLocal || provider === 'opencode'), server = strataLocal ? pickServer(servers.list, endpoint || undefined) : undefined;
  const serverModels = useMemo<RuntimeCatalog['models']>(() => (server?.state === 'running' ? (server.models ?? []).map(m => ({ id: `strata:${m.id}`, label: `${m.id}${m.context ? ` (${Math.round(m.context / 1024)}K)` : ''}${m.loaded ? '' : ' · loads on first use'}`, efforts: ['low', 'medium', 'high'], images: false })) : []), [server]);
  useEffect(() => { if (strataLocal && !endpoint && servers.list?.[0]) setEndpoint(servers.list[0].id); }, [strataLocal, endpoint, servers.list]);
  useEffect(() => { if (strataLocal && serverModels.length && !model) { const wanted = serverModels.find(m => m.id === wantedModel.current); wantedModel.current = undefined; setModel((wanted ?? serverModels[0]!).id); setEffort(''); } }, [strataLocal, serverModels, model]);
  const chooseProvider = (next: Backend) => {
    if (next === provider) return;
    setProvider(next); setParams({ provider: next, localRuntime: 'strata', createIntent: '' });
    setModel(''); setEffort(''); setDraft(newDraft(next)); setLocalRuntime('strata'); clearModels(); setError('');
  };
  const refreshModels = () => { refresh(); if (strataLocal || provider === 'opencode') void servers.refresh(true); };
  useEffect(() => {
    if (catalog && !catalog.unavailable && !model && !strataLocal && provider !== 'opencode') {
      setModel(startingModel(catalog, { offered: modelsForAgent(catalog.models, provider, localRuntime) }));
    }
  }, [catalog, model, strataLocal, provider, localRuntime]);
  // Pin the effective destination, including an explicit empty string for Scratch. A restored draft
  // must never start somewhere else because the workspace changed or a project disappeared.
  useEffect(() => {
    if (!createdId && (params.projectId === undefined || params.provider === undefined)) {
      setParams({ projectId: project, provider, ...(provider === 'local' ? { localRuntime } : {}) });
    }
  }, [params.projectId, params.provider, project, provider, localRuntime, createdId, setParams]);
  // Nebula's rules (wave 5 P3): read with the catalog; the button beside the reason adds them, then the catalog, the rules
  // and the permissions editor are read again here, so Start enables without leaving the form
  const runtimes = useRuntimes(provider !== 'cursor', provider);
  const [rules, setRules] = useState<{ ok: boolean; missing: string[]; problems: string[]; file?: string }>(), [rulesEpoch, setRulesEpoch] = useState(0);
  useEffect(() => { let live = true; setRules(undefined); if (provider === 'antigravity') void managedApi.nebulaRules().then((r) => { if (live) setRules(r); }).catch(() => undefined); return () => { live = false; }; }, [provider, epoch, rulesEpoch]);
  const rulesAdded = () => { setRulesEpoch(n => n + 1); runtimes.reload(); refreshModels(); };
  const label = provider === 'local' ? `${providerName(provider)} · ${LOCAL_RUNTIME_LABEL[localRuntime]}` : providerName(provider), projects = ws?.projects.filter((p) => !!p.rootPath && !p.archived) ?? [];
  const models = strataLocal ? serverModels : catalog && modelsForAgent(catalog.models, provider, localRuntime);
  // Strata's availability is its server's state (the block below), not the catalog's "not running"
  const subMissing = provider === 'local' && !strataLocal ? catalog?.subRuntimes?.find(r => r.id === localRuntime && !r.available)?.reason : undefined;
  // the deny rules gate Project Restricted only; Standard Local (2026-11-08) is his own agy as it is. The note above the
  // form shows on this same reason and never on the rules state alone (2026-11-23: with plugins installed and the form in
  // Standard Local it said "cannot start" with no reason, beside a Start that nothing blocked)
  const rulesMissing = provider === 'antigravity' && draft.access === 'restricted' ? nebulaRulesBlock(rules) : undefined;
  const turnLine = realTurnLine({ provider, localRuntime, capabilities: catalog?.capabilities, reportLoaded: !!runtimes.report, realTurn: runtimes.report?.runtimes.find((r) => r.key === runtimeKey(provider, localRuntime))?.realTurn });
  const chooseLocal = (r: LocalRuntime) => { setLocalRuntime(r); setParams({ localRuntime: r }); setDraft(newDraft('local', r === 'hermes' ? { localRuntime: 'hermes', network: 'on' } : undefined)); setModel((catalog && modelsForAgent(catalog.models, 'local', r)[0]?.id) ?? ''); setEffort(''); };
  const missingProject = !!project && !projects.some(p => p.id === project);
  const staleModel = !!model && (provider === 'opencode'
    ? model.startsWith('lattice-local-') && !!catalog && !catalog.unavailable && !cockpitModelSelection(model, availableCockpitModels(servers.list, catalog.models))
    : strataLocal ? server?.state === 'running' && !serverModels.some(m => m.id === model)
      : !!models?.length && !models.some(m => m.id === model));
  const missing = !createdId && missingProject ? 'The selected project is unavailable. Choose a working folder before starting.' : provider === 'cursor' ? 'Cursor (removed). Choose another AI tool.' : createdId ? undefined : staleModel ? 'The selected model is unavailable. Choose a current model.' : !strataLocal && catalogError ? catalogError : strataLocal ? (!servers.list ? servers.error || 'Checking the Local servers…' : !server ? 'Choose a Local server.' : server.state !== 'running' ? `${startLabel(server)} first.` : startMissing({ providerLabel: label, catalogLoaded: true, model, message: brief })) : startMissing({ providerLabel: label, catalogLoaded: !!catalog, unavailable: catalog?.unavailable ?? subMissing ?? rulesMissing, model, message: brief });
  const openConvo = (key: string, t: string) => dock.open('conversation', { sessionKey: key, title: t }, { position: { referencePanel: panelId, direction: 'within' } });
  const reset = () => { intent.current = { key: crypto.randomUUID(), value: '' }; setCreatedId(''); setBrief(''); setTitle(''); setParams({ createKey: intent.current.key, createIntent: '', createdSessionId: '', brief: '' }); };
  const start = async () => {
    if (missing || busy) return;
    setBusy(true); setError(''); setStarted('');
    const text = brief.trim();
    let s: ManagedSession | undefined;
    try {
      const input = { provider, title: title.trim() || text.split('\n')[0]!.slice(0, 120), projectId: project || undefined, config: { ...configFrom(provider, { model, ...(effort ? { effort } : {}) }, draft), ...(strataLocal && server ? { localEndpoint: server.id } : {}) } };
      const value = JSON.stringify(input);
      if (intent.current.value && intent.current.value !== value) intent.current.key = crypto.randomUUID();
      intent.current.value = value; setParams({ createKey: intent.current.key, createIntent: value });
      s = await managedApi.create({ idempotencyKey: intent.current.key, ...input });
      setCreatedId(s.id); setParams({ createdSessionId: s.id });
      rememberNewAgent({ provider, ...(provider === 'local' ? { localRuntime } : {}), ...(project ? { projectId: project } : {}) });
      // the first message goes through the conversation's own draft and send, exactly as its composer would send it
      const d = await managedApi.draft(s.id);
      const kept = d.text === text ? d : await managedApi.putDraft(s.id, { text, version: d.version });
      const sent = await managedApi.send(s.id, { idempotencyKey: crypto.randomUUID(), text, draftVersion: kept.version });
      if (['failed', 'cancelled', 'unknown'].includes(sent.delivery)) throw new Error(sent.error ?? `The first message was ${sent.delivery === 'unknown' ? 'handed over, but its delivery is unknown' : 'not sent'}.`);
      agentsQuery.refresh(); runtimes.reload(); setStarted(s.title); openConvo(s.key, s.title); reset();
    } catch (e) {
      agentsQuery.refresh();
      setError(s ? `The conversation was created, but its first message was not sent: ${(e as Error).message} The text is kept as its draft; open it to send.` : (e as Error).message);
    } finally { setBusy(false); }
  };
  return <div className="managed-form new-agent"><h3>New agent</h3>
    <div className="seg new-agent-runtime" role="radiogroup" aria-label="Runtime">{offeredRuntimes(MANAGED_RUNTIMES).map((p) => <button key={p} role="radio" aria-checked={provider === p} aria-pressed={provider === p} disabled={busy || !!createdId} onClick={() => chooseProvider(p)}><ProviderMark p={p} size={12} /> {runtimeChoice(p)}</button>)}</div>
    {provider === 'local' ? <div className="seg new-agent-runtime" role="radiogroup" aria-label="Local AI tool">{LOCAL_RUNTIMES.map(r => { const st = catalog?.subRuntimes?.find(x => x.id === r); return <button key={r} role="radio" aria-checked={localRuntime === r} aria-pressed={localRuntime === r} disabled={busy || !!createdId} title={st && !st.available && r !== 'strata' ? st.reason : undefined} onClick={() => chooseLocal(r)}>{LOCAL_RUNTIME_LABEL[r]}{st && !st.available && r !== 'strata' ? ' · not available' : ''}</button>; })}</div> : null}
    {provider === 'local' ? <p className="faint">Strata is a model you run yourself; Lattice Aspect runs its tools. Hermes is the Hermes Agent program, with its own model and tools.</p> : null}
    {strataLocal ? <>{servers.list && servers.list.length > 1 ? <label>Server<select value={server?.id ?? ''} disabled={busy || !!createdId} onChange={(e) => { setEndpoint(e.target.value); setModel(''); setEffort(''); }}>{servers.list.map(s => <option key={s.id} value={s.id}>{s.label}{s.contextTokens ? ` · ${tokensLabel(s.contextTokens)}` : ''} · {s.state === 'running' ? 'running' : s.state === 'starting' ? 'starting' : s.state === 'failed' ? 'did not start' : 'not running'}</option>)}</select></label> : null}{server ? <><LocalServerBlock server={server} onChange={servers.set} />{isMachineEndpoint(server.id) ? <p className="faint tiny">{machineDisclosure(server.host)}</p> : isSharedEndpoint(server.id) ? <p className="faint tiny">{sharedDisclosure(server.host)}</p> : null}</> : servers.error ? <div className="sw-warn-note" role="status">{servers.error}</div> : null}</>
    : catalog?.unavailable || provider === 'claude' || provider === 'codex'
      ? <AccountRouteCard provider={provider} blocked={catalog?.unavailable} unavailableKind={catalog?.unavailableKind} showCurrent nativeClaude={provider === 'claude' ? {
        canOpenTerminal: !!projects.length,
        onOpenTerminal: () => dock.open('terminal', {}, { another: true, position: { referencePanel: panelId, direction: 'within' } }),
        onAddProject: () => useApp.getState().setModal({ kind: 'new-project' }),
      } : undefined} /> : subMissing ? <div className="sw-warn-note" role="status">{subMissing}</div>
    : rules && rulesMissing ? <div className="sw-warn-note new-agent-rules" role="status">{label} cannot start in Project Restricted: {rulesMissing}{rules.file ? <> Its settings file is <code>{rules.file}</code>.</> : null}{rules.missing.length ? <NebulaRules file={rules.file} onDone={rulesAdded} /> : <> Fix this and choose {label} again, or choose Standard Local under Advanced.</>}</div> : null}
    <label>Project<select value={project} disabled={busy || !!createdId} onChange={(e) => { setProject(e.target.value); setParams({ projectId: e.target.value, createIntent: '' }); }}>{missingProject ? <option value={project} disabled>Selected project unavailable</option> : null}<option value="">No project (its own empty folder)</option>{projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
    <p className="faint">{project ? `Works in ${projects.find((p) => p.id === project)?.rootPath ?? 'an unavailable project'}.` : 'Works in a new, empty folder made just for it.'}</p>
    <label>First message<textarea value={brief} rows={4} maxLength={20000} disabled={busy || !!createdId} placeholder={`What should ${label} do?`} onChange={(e) => { setBrief(e.target.value); setParams({ brief: e.target.value }); }} onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void start(); } }} /></label>
    <div className="new-agent-tuning">
      {provider === 'opencode' ? <ModelControls discovery={{ catalog, error: catalogError, refresh: refreshModels, servers }} provider={provider} model={model} effort={effort} approvals={draft.approvals} onModel={setModel} onEffort={setEffort} /> : <>
        {models?.length ? <label>Model<select disabled={busy || !!createdId} value={model} onChange={(e) => { setModel(e.target.value); setEffort(''); }}>{staleModel ? <option value={model} disabled>{model} · unavailable</option> : null}{models.map((m) => <option key={m.id} value={m.id}>{modelChoice(catalog, m)}</option>)}</select></label> : strataLocal ? <label>Model<input value="" disabled placeholder={server ? `Listed once ${server.label} answers` : 'Listed once the server answers'} /></label> : <label>Model<input value={model} onChange={(e) => setModel(e.target.value)} placeholder={catalogError ? 'Model list unavailable' : catalog ? 'Type a model this AI tool accepts' : 'Loading models…'} /></label>}
        <label>Reasoning<select value={effort} onChange={(e) => setEffort(e.target.value)}><option value="">{strataLocal ? 'AI tool’s default' : defaultEffortChoice(provider, catalog, model)}</option>{(() => { const m = (strataLocal ? models : catalog?.models)?.find((x) => x.id === model); return m?.efforts.map((value) => <option key={value} value={value}>{effortChoice(m, value)}</option>); })()}</select></label>
        <button type="button" className="btn ghost sm" disabled={busy || !!createdId || (!catalog && !catalogError && !strataLocal)} onClick={refreshModels}>Refresh models</button>
      </>}
    </div>
    {provider === 'local' && localRuntime === 'hermes' && models?.length === 1 && models[0]?.id === HERMES_DEFAULT_MODEL ? <p className="faint">{hermesDefaultHint}</p> : null}
    <details className="new-agent-advanced"><summary>Advanced</summary>
      <label>Name <span className="faint">optional; the first line of the message otherwise</span><input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="A conversation about…" maxLength={160} /></label>
      <h4>Permissions</h4>
      <PermissionsEditor key={`${provider}:${rulesEpoch}`} provider={provider} value={draft} onChange={setDraft} allowCoordinate onRulesChange={rulesAdded} />
      <details className="perm-effective"><summary>Effective permissions</summary><AccessDetails summary={describeAccess({ provider, config: stampedFrom(provider, { model }, draft), cwd: 'its work folder' })} /></details>
      <p className="faint">{provider === 'local' && localRuntime === 'hermes' ? 'Hermes must confirm its conversation and its Default mode (ask before edits) before anything is sent. It runs as you in Standard Local, and Lattice Aspect answers only the requests Hermes sends.' : provider === 'local' ? `Lattice Aspect runs every tool call itself and checks that your Strata server lists the model before anything is sent.${draft.access === 'standard' && ROLE_POLICY[draft.role] === 'workspace' ? ' Its commands run as you in its folder, with no limits. When the reply ends, Lattice Aspect stops every program they started, but not what a command hands to something else (the Task Scheduler, a service, WMI or COM, a program already running, a program running as administrator, WSL or Docker).' : ' Its file tools stay inside the folder.'}` : isCrewRuntime(provider) ? `${label} must confirm its conversation, folder and permission mode before anything is sent. It runs in Standard Local, because Windows can’t keep it inside its folder.` : provider === 'opencode' ? `OpenCode runs its tools as your Windows account with no sandbox, so Project Restricted isn’t available and Network must be On. ${draft.approvals === 'trusted' ? 'Trusted uses your own OpenCode setup. A local model you chose is added only to this reply’s protected settings.' : 'Ask and Within scope use a private profile that Lattice Aspect controls, and need a current local model route from Lattice Aspect that carries no sign-in.'}` : provider === 'claude' ? 'Claude’s tools depend on its role, folder access and network, and every tool call is checked before it runs. Its sign-in must pass a check before the first message.' : 'Codex must confirm its sandbox (Trusted: full access, never asks for approval), network, approvals and what it may do before anything is sent. Limits it can’t support or confirm stop it from running.'}</p>
      <p className="faint">Starting means you trust this AI tool and the chosen folder, and applies the limits above to its work. Each reply checks the AI tool, account, model and permissions before sending.</p>
    </details>
    {error ? <div className="err" role="alert">{error}</div> : null}
    {started && !error ? <p role="status" className="faint">Started “{started}”.</p> : null}
    <div className="managed-actions new-agent-start">
      {createdId ? <><button className="btn sm" disabled={busy} onClick={() => void managedApi.snapshot(createdId).then(({ session }) => openConvo(session.key, session.title)).catch((e) => setError(e.message))}>Open the conversation</button><button className="btn ghost sm" disabled={busy} onClick={() => { reset(); setError(''); }}>Start another</button></>
        : <><button className="btn primary" onClick={() => void start()} disabled={busy || !!missing}>{busy ? 'Starting…' : 'Start'}</button><span className="faint new-agent-why" role="status">{missing ?? `Sends the first message to ${label} with the permissions under Advanced.`}</span></>}
    </div>
    {turnLine && !createdId ? <p className="faint tiny new-agent-real">{turnLine}</p> : null}
  </div>;
}

/** The exact read-only locations the runtime confirmed on its latest turn (Codex Project Restricted toolchain). */
const readOnlyOf = (s: ManagedSession): string[] => { const v = s.effective?.runtime?.readOnlyLocations; return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []; };

function Configuration({ session: s, events, actions }: Pick<ManagedSnapshot, 'session' | 'events' | 'actions'>) {
  const [config, setConfig] = useState(s.config), [refs, setRefs] = useState<ContextRef[]>(s.context?.entries ?? []), [instructions, setInstructions] = useState(''), [items, setItems] = useState<Array<{ id: string; title: string; kind: 'note' | 'task' }>>([]), [busy, setBusy] = useState(false), [issue, setIssue] = useState('');
  const [base, setBase] = useState({ revision: s.configVersion, config: s.config });
  const dirty = JSON.stringify(config) !== JSON.stringify(base.config), conflict = s.configVersion > base.revision;
  useEffect(() => { if ((!dirty || JSON.stringify(config) === JSON.stringify(s.config)) && s.configVersion > base.revision) { setConfig(s.config); setBase({ revision: s.configVersion, config: s.config }); setIssue(''); } }, [s.configVersion, s.config, config, dirty, base.revision]);
  useEffect(() => { void Promise.all([wsApi.notes({ projectId: s.projectId }), wsApi.lists({ projectId: s.projectId })]).then(([notes, lists]) => setItems([...notes.notes.map((n) => ({ ...n, kind: 'note' as const })), ...lists.lists.map((l) => ({ ...l, kind: 'task' as const }))])).catch(() => undefined); }, [s.projectId]);
  const active = ['starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested'].includes(s.execution);
  const epoch = useAccountRouteEpoch(), runtime = localRuntimeOf(s.config);
  const { catalog, catalogError, refresh } = useModelCatalog(s.provider, epoch, s.provider === 'local' && runtime === 'hermes' && active);
  const boundOpenCode = hasOpenCodeHistory(s, actions);
  const fixedLocalModel = boundOpenCode && (s.config.localEndpoint !== undefined || s.config.model.startsWith('lattice-local-'));
  const newOpenCodeAgent = () => dock.open('new-managed', { provider: 'opencode', projectId: s.projectId ?? '' }, { another: true });
  const choices = catalog && (boundOpenCode ? catalog.models.filter(m => !m.id.startsWith('lattice-local-')) : modelsForAgent(catalog.models, s.provider, runtime));
  const reason = catalogError || catalog?.unavailable || (s.provider === 'local' ? catalog?.subRuntimes?.find(r => r.id === runtime && !r.available)?.reason : undefined);
  const act = async (fn: () => Promise<unknown>) => { setBusy(true); setIssue(''); try { const r = await fn() as { detail?: string }; if (r?.detail) setIssue(r.detail); sessionQuery(s.id).refresh(); } catch (e) { setIssue((e as Error).message); } finally { setBusy(false); } };
  const update = (i: number, patch: Partial<ContextRef>) => setRefs(refs.map((r, at) => at === i ? { ...r, ...patch } : r));
  const [showMissing, setShowMissing] = useState(false);
  const references = useRef<HTMLDivElement>(null);
  const missing = refs.map(r => ({
    source: !(r.kind === 'file' ? r.root : r.id)?.trim(),
    path: r.kind === 'file' && !r.path?.trim(),
    reason: !r.reason.trim(),
  }));
  const prepare = () => {
    const invalid = missing.some(r => r.source || r.path || r.reason);
    setShowMissing(invalid);
    if (invalid) {
      setIssue('');
      references.current?.querySelector<HTMLElement>(':invalid')?.focus();
      return;
    }
    void act(() => managedApi.context(s.id, refs.map(({ kind, root, path, id, reason }) => ({ kind, root, path, id, reason })), instructions));
  };
  return <div className="managed-form"><h3>Settings for {s.title}</h3>
    {fixedLocalModel ? <OpenCodeModelNotice current={{ id: s.config.model, label: catalog?.models.find(m => m.id === s.config.model)?.label ?? s.config.model }} onNew={newOpenCodeAgent} /> : <>
      <label>Model<select value={config.model} onChange={(e) => setConfig({ ...config, model: e.target.value, effort: undefined })}><option value={config.model}>{choices?.find(m => m.id === config.model)?.label ?? config.model}</option>{choices?.filter((m) => m.id !== config.model).map((m) => <option value={m.id} key={m.id}>{m.label}</option>)}</select></label>
      <label>Reasoning<select value={config.effort ?? ''} onChange={(e) => setConfig({ ...config, effort: e.target.value || undefined })}><option value="">Tool default</option>{(() => { const m = choices?.find((x) => x.id === config.model); return m?.efforts.map((e) => <option key={e} value={e}>{effortChoice(m, e)}</option>); })()}</select></label>

      <button type="button" className="btn ghost sm" disabled={busy || (!catalog && !catalogError)} onClick={refresh}>Refresh models</button>
      {reason ? <div className="err" role="alert">{reason}</div> : null}
      {s.provider === 'local' && runtime === 'hermes' && choices?.length === 1 && choices[0]?.id === HERMES_DEFAULT_MODEL ? <p className="faint">{hermesDefaultHint}</p> : null}
      {conflict ? <div className="sw-warn-note">These settings were changed in another window. Your edits are kept.<details><summary>Details</summary><pre>{JSON.stringify({ latest: s.config, local: config }, null, 2)}</pre></details><button className="btn sm" onClick={() => { setConfig(s.config); setBase({ revision: s.configVersion, config: s.config }); }}>Load the latest settings</button><button className="btn sm" onClick={() => setBase({ revision: s.configVersion, config: s.config })}>Keep my edits</button></div> : null}
      <button className="btn" disabled={busy || active || conflict || !dirty} onClick={() => void act(async () => { const updated = await managedApi.configure(s.id, s.configVersion, { ...s.config, model: config.model, ...(config.effort ? { effort: config.effort } : { effort: undefined }) }); setConfig(updated.config); setBase({ revision: updated.configVersion, config: updated.config }); })}>Apply model before next reply</button>
      {boundOpenCode ? <OpenCodeModelNotice onNew={newOpenCodeAgent} /> : null}
    </>}
    <h4>Permissions</h4>
    {active ? <p className="faint">It’s replying now. Changes apply before its next reply.</p> : null}
    <PermissionsPanel key={`${s.id}:${s.configVersion}`} session={s} events={events} onDone={() => sessionQuery(s.id).refresh()} />
    <details><summary>Effective access (as enforced now)</summary><AccessDetails summary={describeAccess({ provider: s.provider, config: s.config, cwd: s.cwd, ...(readOnlyOf(s)[0] ? { toolchain: readOnlyOf(s)[0] } : {}), ...(s.attachmentRoots?.length ? { attachmentRoots: s.attachmentRoots } : {}) })} /></details>
    {s.binding.parentThreadId || s.binding.forkedFromId ? <div className="faint">{s.binding.forkedFromId ? 'This conversation is a fork of another one.' : 'Another conversation started this one.'}</div> : null}
    <details><summary>Effective tools and limits</summary><pre>{s.effective ? JSON.stringify(s.effective, null, 2) : 'No native policy has been confirmed yet.'}</pre>{catalog ? <pre>{JSON.stringify(catalog.capabilities, null, 2)}</pre> : null}</details>
    <h4>Selected context</h4><label>Instructions for the next context version<textarea rows={3} value={instructions} onChange={(e) => setInstructions(e.target.value)} maxLength={8000} placeholder="Leave empty to submit no additional instructions" /></label>
    <div ref={references} hidden={!refs.length}>
      {refs.map((r, i) => {
        const invalid = missing[i]!;
        return <div className="managed-context-ref" key={i} role="group" aria-label={`Reference ${i + 1}`}>
          <label>Source<select required aria-invalid={showMissing && invalid.source} value={r.kind === 'file' ? r.root ?? '' : `${r.kind}:${r.id}`} onChange={(e) => { const value = e.target.value; if (value.startsWith('note:') || value.startsWith('task:')) update(i, { kind: value.startsWith('note:') ? 'note' : 'task', id: value.slice(5), root: undefined, path: undefined }); else update(i, { kind: 'file', root: value, id: undefined }); }}><option value="">Choose a source</option>{s.projectId ? <option value={`project:${s.projectId}`}>Project file</option> : null}<option value="vault">Selected canonical memory file · read only</option>{items.map((item) => <option key={item.id} value={`${item.kind}:${item.id}`}>{item.kind}: {item.title}</option>)}</select>
            {showMissing && invalid.source ? <span className="err" role="alert">Choose a source for this reference.</span> : null}
          </label>
          {r.kind === 'file' ? <label>Relative path
            <input required pattern=".*\S.*" maxLength={1024} aria-invalid={showMissing && invalid.path} value={r.path ?? ''} onChange={(e) => update(i, { path: e.target.value })} />
            {showMissing && invalid.path ? <span className="err" role="alert">Enter the file path relative to the selected folder.</span> : null}
          </label> : null}
          <label>Reason
            <input required pattern=".*\S.*" aria-invalid={showMissing && invalid.reason} value={r.reason} onChange={(e) => update(i, { reason: e.target.value })} maxLength={300} />
            {showMissing && invalid.reason ? <span className="err" role="alert">Explain why this reference belongs in the context.</span> : null}
          </label>
          <button className="btn ghost sm" onClick={() => setRefs(refs.filter((_, at) => at !== i))}>Remove</button>
        </div>;
      })}
    </div>
    <div className="managed-actions"><button className="btn ghost sm" disabled={refs.length >= 20} onClick={() => setRefs([...refs, { kind: 'file', root: s.projectId ? `project:${s.projectId}` : 'vault', path: '', reason: '' }])}>Add reference</button><button className="btn sm" disabled={busy || active} onClick={prepare}>Prepare context</button></div>
    {s.context ? <details><summary>Submitted selection · approximately {s.context.estimatedTokens.toLocaleString()} tokens</summary><p>Context the AI tool loaded: {s.context.runtimeLoaded}</p><pre>{JSON.stringify({ ...s.context, text: undefined }, null, 2)}</pre><pre>{s.context.text}</pre></details> : null}
    <h4>Outcome</h4><label>User review<select value={s.outcome} onChange={(e) => void act(() => managedApi.review(s.id, e.target.value as ManagedSession['outcome']))}><option value="unreviewed">Unreviewed</option><option value="accepted">Accepted</option><option value="needs-work">Needs work</option></select></label>
    <div className="managed-actions"><button className="btn sm" disabled={busy || active} onClick={() => void act(() => managedApi.action(s.id, 'reconcile'))}>Match with the AI tool’s history</button><button className="btn ghost sm" disabled={busy || active || !!s.archivedAt} onClick={(e) => { const doc = e.currentTarget.ownerDocument; void act(() => archiveAgent(s, doc)); }}>Archive agent</button></div>
    {s.execution === 'unknown' && s.activeAction ? <div className="managed-actions">{(['delivered', 'not-delivered'] as const).map(verdict => <button key={verdict} className="btn sm" disabled={busy || s.exitConfirmedFor !== s.activeAction} onClick={e => { const doc = e.currentTarget.ownerDocument; void act(async () => { const answer = await useApp.getState().ask({ title: `Record your verdict: ${verdict}?`, message: 'This records your assessment separately from provider evidence. It never replays the message. Confirmed process exit is required before new work.', input: { label: 'What did you verify?', required: true }, confirmLabel: 'Record verdict', doc }); if (answer.ok) await managedApi.verdict(s.id, s.activeAction!, verdict, answer.value ?? ''); }); }}>Record {verdict.replaceAll('-', ' ')}</button>)}</div> : null}
    <div className="faint">Archiving retains native history. Finished execution remains unreviewed until you accept the work.</div>
    {issue ? <div className="sw-warn-note" role="status">{issue}</div> : null}
  </div>;
}

/**
 * Housekeeping for managed agents (2026-11-03, daily-use audit): archive every finished agent in one action, and the
 * Archived agents list with Restore. Archiving deletes nothing. Exported so the Agents header can mount it too.
 */
export function AgentHousekeeping({ onChange }: { onChange?: () => void }) {
  const [archived, setArchived] = useState<ArchivedAgent[]>(), [open, setOpen] = useState(false), [busy, setBusy] = useState(false), [issue, setIssue] = useState('');
  const load = () => void archiveApi.archived().then((r) => { setArchived(r.sessions); setIssue(''); }).catch((e) => setIssue((e as Error).message));
  useEffect(() => { if (open) load(); }, [open]);
  const run = async (work: () => Promise<unknown>) => { setBusy(true); try { await work(); onChange?.(); if (open) load(); } finally { setBusy(false); } };
  return <div className="managed-housekeeping">
    <div className="managed-actions"><button className="btn ghost sm" disabled={busy} title={`Archive every agent unused for more than ${FINISHED_DAYS} days that isn’t replying, has nothing queued and isn’t in an active team. Nothing is deleted.`} onClick={(e) => { const doc = e.currentTarget.ownerDocument; void run(() => archiveFinishedAgents(FINISHED_DAYS, doc)); }}>Archive finished agents…</button><span className="faint">unused for more than {FINISHED_DAYS} days</span></div>
    <details className="managed-record" open={open} onToggle={(e) => setOpen(e.currentTarget.open)}><summary>Archived agents{archived ? ` · ${archived.length}` : ''}</summary>
      {issue ? <p className="sw-warn-note" role="status">{issue}</p> : null}
      {archived && !archived.length ? <p className="faint">No archived agents. Archiving an agent keeps its conversation and files and lists it here.</p> : null}
      {archived?.length ? <ul className="managed-archived" style={{ listStyle: 'none', margin: 0, padding: 0, display: 'grid', gap: 4 }}>{archived.map((a) => <li key={a.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}><span><b>{a.title}</b> <span className="faint">{a.provider} · archived {new Date(a.archivedAt).toLocaleDateString()}</span></span><button className="btn ghost sm" disabled={busy} onClick={() => void run(() => restoreAgent(a))}>Restore</button></li>)}</ul> : null}
    </details>
  </div>;
}

/** Follow mode with no teammate selected: every teammate's waiting requests, each answered in its own session. */
function TeamRequests({ members, teamId, visible }: { members: TeamParticipantView[]; teamId: string; visible: boolean }) {
  const waiting = members.filter(p => p.pendingRequests > 0), total = waiting.reduce((n, p) => n + p.pendingRequests, 0);
  return <div className="managed-tool sw-fill"><header className="sw-ph"><span className="sw-ph-title">Agent requests · whole team</span>{total ? <span className="faint">{total} waiting for you</span> : null}</header>
    <div className="managed-scroll">{waiting.length ? waiting.map(p => <MemberRequests key={p.id} p={p} visible={visible} />) : <div className="sw-quiet" title="Approvals and questions appear here when a teammate’s AI tool asks.">No teammate is waiting for you. Select one for its full history.</div>}
      <div className="managed-actions team-follow-picks">{members.map(p => <button key={p.id} className="btn ghost sm" onClick={() => useWorkspaces.getState().setTeamFocus(teamId, p.id)}><AgentMark slot={p.color} />@{p.handle}</button>)}</div></div></div>;
}
function MemberRequests({ p, visible }: { p: TeamParticipantView; visible: boolean }) {
  const { data } = useManaged(p.sessionId, visible);
  const pending = data?.requests.filter(r => r.state === 'pending') ?? [];
  return <section className="team-member-requests" style={identStyle(p.color)}><h4><AgentLabel handle={p.handle} slot={p.color} role={p.role} provider={p.provider} /></h4>{pending.map(r => <RequestCard key={r.id} request={r} refresh={() => sessionQuery(p.sessionId).refresh()} />)}{!pending.length ? <p className="faint">Loading its requests…</p> : null}</section>;
}
