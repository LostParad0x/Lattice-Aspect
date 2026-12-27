import { moduleOn, offeredRuntimes } from '../modules';
import { useEffect, useRef, useState } from 'react';
import { CirclePause, CirclePlay, CircleStop, Crown, ListChecks, Plus, ShieldQuestion, SlidersHorizontal, Undo2, UserMinus } from 'lucide-react';
import { ACCESS_LABEL, NETWORK_LABEL, roleWords, type AccessMode, type NetworkMode } from '@shared/access';
import { DEFAULT_DELEGATION, DELEGATE_RUNTIMES, DELEGATION_BOUNDS, EXTERNAL_AGENTS, ORCHESTRATOR_RUNTIMES, PARTICIPANT_STATE_LABEL, externalAgents, leadProblem, leadRole, leadWrites, type DelegationScope, type ExternalAgentId, type OrchestratorAction, type TeamSnapshot } from '@shared/teams';
import { appToolsChannel } from '@shared/runtime-contract';
import { localRuntimeOfModel } from '@shared/local-runtimes';
import type { Backend, ManagedSession } from '@shared/unified';
import { managedApi } from '../agents/managed-api';
import { ModelControls } from '../agents/ModelControls';
import { Modal } from '../components/ui';
import { agentsQuery } from '../queries/shared';
import { useApp } from '../store';
import { dock } from '../workspaces/dock';
import { AgentLabel, RuntimeOptions, identStyle } from './identity';
import { runtimeWithCallsign } from '@shared/identity';
import { runtimeList } from '../agents/capability';
import { adopt, teamsApi, type ScopeEdit } from './teams-api';
import { configFrom, newDraft, PermissionsEditor, type PermissionDraft } from './permissions';

/** The runtimes a managed Orchestrator can run on (it directs the team through Agentic OS's own tools). */

/**
 * The Orchestrator at the top of the team (2026-10-11, the owner’s "Agent Operations" brief): who leads, who reports to it and
 * what each is doing, what it may control (its delegation scope, which only you change), what waits for you, and what it
 * did on its own. Start, Pause, Resume and Stop are its orchestration run's controls; manual work never needs it.
 */
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const PROVIDER: Record<Backend, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Gemini', grok: 'Grok', cursor: 'Cursor (removed)', opencode: 'OpenCode', local: 'Local' };

function useAct() {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const act = async (work: () => Promise<TeamSnapshot | undefined | void>) => { setBusy(true); setError(''); try { const r = await work(); if (r) adopt(r); return r; } catch (e) { setError((e as Error).message); return undefined; } finally { setBusy(false); } };
  return { busy, error, act };
}

export function scopeLines(s: DelegationScope): string[] {
  return [
    `Tasks: ${[s.tasks.create && 'add', s.tasks.assign && 'assign', s.tasks.start && 'start', s.tasks.cancel && 'cancel'].filter(Boolean).join(', ') || 'none'}`,
    `Agents: ${s.control ? 'pause, resume, stop and message' : 'no control'}${s.agents.max ? `; create up to ${s.agents.max} (${s.agents.providers.map(p => PROVIDER[p]).join(', ')})` : ''}`,
    `Routing ${s.routing ? 'yes' : 'no'} · integration ${s.integrate ? 'yes (conflicts wait for you)' : 'no'}`,
    `Envelope: ${s.envelope.policy === 'workspace' ? 'edit' : 'review'} · ${ACCESS_LABEL[s.envelope.access]} · network ${NETWORK_LABEL[s.envelope.network].toLowerCase()}`,
    `Limits per run: ${s.limits.turns > 0 ? `${s.limits.turns} replies` : 'no turn limit'} · ${s.limits.tasks} new tasks · no time limit`,
  ];
}

export function OrchestratorCard({ data }: { data: TeamSnapshot }) {
  const o = data.team.orchestrator;
  const [editing, setEditing] = useState(false), [showLog, setShowLog] = useState(false);
  const { busy, error, act } = useAct(), key = useRef(crypto.randomUUID());
  if (!o) return <AddOrchestrator data={data} />;
  const me = data.participants.find(p => p.id === o.participantId), ext = o.external, run = data.team.run, orchestrated = run?.mode === 'orchestrated', open = orchestrated && ['running', 'paused', 'limit'].includes(run!.state);
  const subs = data.participants.filter(p => p.reportsTo === o.participantId && p.state !== 'removed');
  const asks = data.orchestration?.requests.filter(r => r.state === 'pending') ?? [];
  const log = (data.orchestration?.log ?? []).filter(a => a.tool !== 'team_status').slice().reverse();
  const otherRun = run && !orchestrated && ['running', 'paused', 'limit'].includes(run.state);
  return <section className={`orch-card${ext ? ' orch-external' : ''}`} aria-label="Orchestrator" style={me ? identStyle(me.color) : undefined}>
    <header className="orch-head">
      <Crown size={15} aria-hidden className="orch-crown" />
      {me ? <AgentLabel handle={me.handle} slot={me.color} role="Orchestrator" provider={me.provider} model={me.model} effort={me.effort} /> : ext ? <span className="orch-ext-name"><b>{ext.name}</b> <span className="faint">Orchestrator · {ext.platform}, through the MCP gateway</span></span> : <span>Orchestrator unavailable</span>}
      {me ? <span className={`team-state s-${me.state}`} title={me.detail}><i aria-hidden />{PARTICIPANT_STATE_LABEL[me.state]}</span> : null}
      <span className="grow" />
      {!open ? <button className="btn primary sm" disabled={busy || (!me && !ext) || !!otherRun} title={otherRun ? 'Stop the open Team Run first' : ext ? `${ext.name} sees the kickoff the next time it checks for updates, and directs the team within its limits` : 'The Orchestrator gets the kickoff and directs the team within its limits'} onClick={() => void act(async () => { const r = await teamsApi.startRun(data.team.id, { key: key.current, mode: 'orchestrated' }); key.current = crypto.randomUUID(); return r; })}><CirclePlay size={13} /> Start orchestration</button> : null}
      {open && run!.state === 'running' ? <button className="btn sm" disabled={busy} onClick={() => void act(() => teamsApi.pauseRun(data.team.id))}><CirclePause size={13} /> Pause</button> : null}
      {open && run!.state !== 'running' ? <button className="btn primary sm" disabled={busy} onClick={() => void act(() => teamsApi.resumeRun(data.team.id))}><CirclePlay size={13} /> Resume</button> : null}
      {open ? <button className="btn ghost sm" disabled={busy} onClick={() => void act(() => teamsApi.stopRun(data.team.id))}><CircleStop size={13} /> Stop</button> : null}
      <button className="btn ghost sm" aria-expanded={editing} onClick={() => setEditing(!editing)}><SlidersHorizontal size={12} /> Delegation limits</button>
      {me ? <button className="btn ghost sm" onClick={() => dock.open('conversation', { sessionKey: `${me.provider}:${me.sessionId}`, title: `${data.team.name} · @${me.handle} (Orchestrator)` })}>Open</button> : null}
    </header>
    <div className="orch-status">
      {open ? <span className={`team-run-state r-${run!.state}`}>{run!.state === 'limit' ? 'paused at a limit' : run!.state}</span> : <span className="faint">{orchestrated && run ? `last orchestration ${run.state}` : 'not running'}</span>}
      {orchestrated && run ? <span className="faint">{run.scope.maxTurns > 0 ? `${run.turns}/${run.scope.maxTurns} turns` : `${run.turns} replies · no limit`} · {Math.round((run.elapsedMs + (run.resumedAt && run.state === 'running' ? Date.now() - Date.parse(run.resumedAt) : 0)) / 60000)} min so far · {o.used.runId === run.id ? o.used.tasks : 0}/{o.scope.limits.tasks} tasks added{o.scope.agents.max ? ` · ${o.used.runId === run.id ? o.used.agents : 0}/${o.scope.agents.max} agents created` : ''}</span> : null}
      {open && run!.reason ? <span className="orch-reason">{run!.reason}</span> : null}
    </div>
    {ext ? <p className="faint orch-ext-note">{ext.name} isn't woken. It reads what happened when it checks in through the MCP server, and only acts within the limits below. What it did is listed under Done on its own.</p> : null}
    {o.report ? <div className="orch-report"><b>Latest report</b> <span className="faint">{time(o.report.at)}</span><p>{o.report.text}</p></div> : null}
    <div className="orch-grid">
      <div className="orch-col">
        <h5>Reports to it</h5>
        <ul className="orch-subs">{subs.map(p => <li key={p.id} style={identStyle(p.color)}><AgentLabel handle={p.handle} slot={p.color} compact /><span className={`team-state s-${p.state}`} title={p.detail}><i aria-hidden />{PARTICIPANT_STATE_LABEL[p.state]}</span><span className="faint">{p.currentTask ?? ''}{p.createdBy === o.participantId ? ' · created by it' : ''}</span></li>)}
          {data.orchestration?.attached.map(a => <li key={a.sessionId}><span className="orch-attached">{a.title}</span><span className="faint">attached · {PROVIDER[a.provider]} · {a.execution}{a.archived ? ' · archived' : ''}</span></li>)}
          {!subs.length && !data.orchestration?.attached.length ? <li className="faint">No one reports to it yet. Add teammates or widen its limits.</li> : null}</ul>
      </div>
      <div className="orch-col">
        <h5>May control</h5>
        <ul className="orch-scope">{scopeLines(o.scope).map(l => <li key={l}>{l}</li>)}</ul>
      </div>
    </div>
    {asks.length ? <div className="orch-asks" role="region" aria-label="Needs you"><h5><ShieldQuestion size={12} aria-hidden /> Needs you</h5>{asks.map(r => <OrchestratorAsk key={r.id} data={data} requestId={r.id} />)}</div> : null}
    <div className="orch-log">
      <h5><ListChecks size={12} aria-hidden /> Done without you <span className="faint">({log.length})</span></h5>
      {log.length ? <ul>{(showLog ? log : log.slice(0, 6)).map(a => <LogLine key={a.id} a={a} />)}</ul> : <p className="faint">Nothing yet. Every tool call it makes is listed here with its outcome.</p>}
      {log.length > 6 ? <button className="btn ghost sm" onClick={() => setShowLog(!showLog)}>{showLog ? 'Show fewer' : `Show all ${log.length}`}</button> : null}
    </div>
    {editing ? <ScopeEditor data={data} done={() => setEditing(false)} /> : null}
    {error ? <div className="err" role="alert">{error}</div> : null}
  </section>;
}

function LogLine({ a }: { a: OrchestratorAction }) {
  const text = a.outcome === 'refused' ? a.reason : a.tool === 'report' && typeof a.args.summary === 'string' ? `“${a.args.summary}”` : a.effects[0] ?? '';
  return <li className={`orch-log-${a.outcome}`}><span className="faint">{time(a.at)}</span> <b>{a.tool.replace(/_/g, ' ')}</b> <span className={`orch-outcome o-${a.outcome}`}>{a.outcome === 'applied' ? 'done' : a.outcome === 'refused' ? 'refused' : 'asked you'}</span> <span className="orch-log-text">{text}</span></li>;
}

function OrchestratorAsk({ data, requestId }: { data: TeamSnapshot; requestId: string }) {
  const r = data.orchestration!.requests.find(x => x.id === requestId)!;
  const [answer, setAnswer] = useState(''), { busy, error, act } = useAct();
  const target = r.target?.participantId ? data.participants.find(p => p.id === r.target!.participantId) : undefined;
  const decide = (decision: 'approve' | 'decline' | 'answer', text?: string) => void act(() => teamsApi.decideOrchestratorRequest(data.team.id, r.id, { decision, ...(text ? { answer: text } : {}) }));
  return <div className="orch-ask">
    <b>{r.title}</b>
    <p>{r.detail}</p>
    {target && r.target?.config ? <p className="faint">Applies to @{target.handle}: {[r.target.config.policy && roleWords(r.target.config.policy, !!target.accessSummary?.allTools && r.target.config.access !== 'restricted'), r.target.config.access && ACCESS_LABEL[r.target.config.access as AccessMode], r.target.config.network && `network ${NETWORK_LABEL[r.target.config.network as NetworkMode].toLowerCase()}`, r.target.config.model && `model ${r.target.config.model}`, r.target.config.effort && `${r.target.config.effort} reasoning`].filter(Boolean).join(', ')}. Approving applies exactly that from its next reply.</p> : null}
    {r.kind === 'decision' ? <div className="orch-ask-row">{(r.options ?? []).map(op => <button key={op} className="btn sm" disabled={busy} onClick={() => decide('answer', op)}>{op}</button>)}<input value={answer} onChange={e => setAnswer(e.target.value)} placeholder="Your answer" aria-label="Your answer" /><button className="btn sm primary" disabled={busy || !answer.trim()} onClick={() => decide('answer', answer.trim())}>Answer</button><button className="btn ghost sm" disabled={busy} onClick={() => decide('decline')}>Decline</button></div>
      : <div className="orch-ask-row"><button className="btn sm primary" disabled={busy} onClick={() => decide('approve')}>Approve</button><button className="btn ghost sm" disabled={busy} onClick={() => decide('decline')}>Decline</button><input value={answer} onChange={e => setAnswer(e.target.value)} placeholder="Optional note to the Orchestrator" aria-label="Note" />{answer.trim() ? <button className="btn ghost sm" disabled={busy} onClick={() => decide('answer', answer.trim())}>Send note</button> : null}</div>}
    {error ? <div className="err">{error}</div> : null}
  </div>;
}

/** The user's scope editor: who it directs, what it may do, the envelope for subordinates and the run's limits. */
export function ScopeEditor({ data, done }: { data: TeamSnapshot; done: () => void }) {
  const o = data.team.orchestrator!;
  const [s, setS] = useState<DelegationScope>(o.scope), [attachable, setAttachable] = useState<ManagedSession[]>([]);
  const { busy, error, act } = useAct();
  // standalone conversations only: no member of this or any other team (the service refuses them too)
  useEffect(() => { void Promise.all([managedApi.status(), teamsApi.members()]).then(([st, r]) => { const teamed = new Set(r.members.map(m => m.sessionId)); setAttachable(st.sessions.filter(x => !x.archivedAt && !teamed.has(x.id) && !data.participants.some(p => p.sessionId === x.id && p.state !== 'removed'))); }).catch(() => undefined); }, [data.participants]);
  const others = data.participants.filter(p => p.id !== o.participantId && p.state !== 'removed');
  const num = (k: 'turns' | 'tasks', label: string) => <label>{label}<input type="number" min={DELEGATION_BOUNDS[k][0]} max={DELEGATION_BOUNDS[k][1]} value={s.limits[k]} onChange={e => setS({ ...s, limits: { ...s.limits, [k]: Math.round(Number(e.target.value)) } })} /></label>;
  const check = (label: string, on: boolean, set: (v: boolean) => void) => <label className="managed-check"><input type="checkbox" checked={on} onChange={e => set(e.target.checked)} /> {label}</label>;
  const save = () => void act(async () => { const scope: ScopeEdit = s; const r = await teamsApi.updateDelegation(data.team.id, scope); done(); return r; });
  return <div className="orch-scope-editor">
    <h5>Delegation limits <span className="faint">· only you can change them, and they apply from its next action</span></h5>
    <fieldset><legend>Directs</legend>
      {check('Every other teammate (including ones added later)', s.subordinates === 'all', v => setS({ ...s, subordinates: v ? 'all' : others.map(p => p.id) }))}
      {s.subordinates !== 'all' ? others.map(p => check(`@${p.handle} · ${p.role}`, (s.subordinates as string[]).includes(p.id), v => setS({ ...s, subordinates: v ? [...(s.subordinates as string[]), p.id] : (s.subordinates as string[]).filter(x => x !== p.id) }))) : null}
      <label>Attach standalone agents<select multiple value={s.attached} onChange={e => setS({ ...s, attached: [...e.target.selectedOptions].map(op => op.value).slice(0, 6) })}>{attachable.map(m => <option key={m.id} value={m.id}>{m.title} · {PROVIDER[m.provider]}</option>)}</select></label>
    </fieldset>
    <fieldset><legend>May</legend>
      {check('Add tasks', s.tasks.create, v => setS({ ...s, tasks: { ...s.tasks, create: v } }))}
      {check('Assign and reassign tasks', s.tasks.assign, v => setS({ ...s, tasks: { ...s.tasks, assign: v } }))}
      {check('Start ready tasks (each uses one reply of the run)', s.tasks.start, v => setS({ ...s, tasks: { ...s.tasks, start: v } }))}
      {check('Cancel tasks', s.tasks.cancel, v => setS({ ...s, tasks: { ...s.tasks, cancel: v } }))}
      {check('Pause, resume, stop and message subordinates', s.control, v => setS({ ...s, control: v }))}
      {check('Route reviews and handoffs, and decide teammates\' proposed routing', s.routing, v => setS({ ...s, routing: v }))}
      {check('Integrate reviewed worktree changes (conflicts and unexpected changes still wait for you)', s.integrate, v => setS({ ...s, integrate: v }))}
      <div className="team-row-2"><label>New agents per run<input type="number" min={0} max={DELEGATION_BOUNDS.agents[1]} value={s.agents.max} onChange={e => setS({ ...s, agents: { ...s.agents, max: Math.max(0, Math.min(DELEGATION_BOUNDS.agents[1], Math.round(Number(e.target.value)))) } })} /></label>
        <div className="orch-runtimes" role="group" aria-label="AI tools for new agents"><span>On</span>{offeredRuntimes(DELEGATE_RUNTIMES).map(p => <label key={p} className="managed-check"><input type="checkbox" checked={s.agents.providers.includes(p)} onChange={e => setS({ ...s, agents: { ...s.agents, providers: e.target.checked ? DELEGATE_RUNTIMES.filter(x => x === p || s.agents.providers.includes(x)) : s.agents.providers.filter(x => x !== p) } })} /> {runtimeWithCallsign(p)}</label>)}</div></div>
      {s.agents.max && !s.agents.providers.length ? <p className="faint">Choose at least one AI tool, or set new agents to 0.</p> : null}
      {s.agents.providers.includes('grok') && s.envelope.access === 'restricted' ? <p className="faint">Grok runs only in Standard Local. The Orchestrator will ask you before creating a Grok agent outside this envelope.</p> : null}
      {s.agents.providers.includes('cursor') ? <p className="faint">Cursor (removed)</p> : null}
    </fieldset>
    <fieldset><legend>Envelope · the widest configuration it may give a subordinate</legend>
      <div className="team-row-4">
        <label>Writes<select value={s.envelope.policy} onChange={e => setS({ ...s, envelope: { ...s.envelope, policy: e.target.value as 'review' | 'workspace' } })}><option value="review">Review only</option><option value="workspace">Edit</option></select></label>
        <label>Filesystem<select value={s.envelope.access} onChange={e => setS({ ...s, envelope: { ...s.envelope, access: e.target.value as AccessMode } })}><option value="restricted">Project Restricted</option><option value="standard">Standard Local</option></select></label>
        <label>Network<select value={s.envelope.network} onChange={e => setS({ ...s, envelope: { ...s.envelope, network: e.target.value as NetworkMode } })}><option value="off">Off</option><option value="ask">Ask when needed</option><option value="on">On</option></select></label>
      </div>
      <p className="faint">Anything beyond that becomes a request in Needs you. It never changes its own permissions or limits, and never answers approvals.</p>
    </fieldset>
    <fieldset><legend>Limits per orchestration run</legend><div className="team-row-4">{num('turns', 'Automatic replies (0: no limit)')}{num('tasks', 'New tasks')}</div></fieldset>
    <div className="managed-actions"><button className="btn primary sm" disabled={busy} onClick={save}>Save scope</button><button className="btn ghost sm" onClick={() => setS(DEFAULT_DELEGATION)}><Undo2 size={12} /> Defaults</button><button className="btn ghost sm" onClick={done}>Cancel</button>
      <span className="grow" /><button className="btn ghost sm danger" disabled={busy} onClick={e => { const doc = e.currentTarget.ownerDocument; void act(async () => { const ok = await useApp.getState().ask({ title: 'Remove the Orchestrator role?', message: o.external ? `${o.external.name} can no longer direct this team, and an open orchestration run stops. Its log stays in the team.` : 'It stays in the team as an ordinary teammate. It loses its Orchestrator tools from its next reply, and an open orchestration run stops. Its log stays in the team.', confirmLabel: 'Remove role', doc }); if (ok.ok) { const r = await teamsApi.removeOrchestrator(data.team.id); done(); return r; } }); }}><UserMinus size={12} /> Remove role</button></div>
    {error ? <div className="err" role="alert">{error}</div> : null}
  </div>;
}

/** Add an Orchestrator: a new conversation with the Coordinate role (Review on the runtimes that have only Review and Edit;
 * whether it writes project files is said for the runtime chosen, leadWrites), then its scope. Every runtime that reaches
 * Agentic OS's tools may lead (upgrade plan 3.3). */
function AddOrchestrator({ data }: { data: TeamSnapshot }) {
  const [open, setOpen] = useState(false), [lead, setLead] = useState<'agent' | ExternalAgentId>('agent'), [provider, setProvider] = useState<Backend>('claude'), [model, setModel] = useState(''), [effort, setEffort] = useState('');
  const [perm, setPerm] = useState<PermissionDraft>(() => ({ ...newDraft('claude', { policy: 'review' }), role: leadRole('claude') })), [trust, setTrust] = useState(false), { busy, error, act } = useAct(), key = useRef(crypto.randomUUID());
  // what this runtime, in the mode chosen, can do as a leader: through its own channel, or through the tool bridge, said
  // plainly as not yet seen in a real turn (every runtime may lead since 2026-11-20; leadProblem still refuses one added later)
  const leadConfig = { access: perm.access, ...(provider === 'local' && localRuntimeOfModel(model) === 'hermes' ? { localRuntime: 'hermes' as const } : {}) };
  const cannotLead = leadProblem(provider, leadConfig), bridged = !cannotLead && appToolsChannel(provider, leadConfig) === 'bridge';
  // what keeps it from writing project files, said for the runtime chosen (review of package 3.3): Agentic OS's own hold, or
  // the runtime's mode and the owner's own rules where those decide
  const writes = leadWrites(provider, { ...leadConfig, approvals: perm.approvals });
  // one quiet row; what an Orchestrator is stays a hover away (2026-11-09: the paragraph sat above every roster for good)
  if (!open) return <div className="orch-add" title="An Orchestrator can plan, start, hand out and supervise this team's work within limits you set. It's optional: you can work by hand or start a Team Run without one."><Crown size={14} aria-hidden /><span>No Orchestrator</span><button className="btn ghost sm" onClick={() => setOpen(true)}><Plus size={12} /> Add an Orchestrator</button></div>;
  const create = () => void act(async () => {
    if (lead !== 'agent') { const r = await teamsApi.setExternalOrchestrator(data.team.id, { key: key.current, agent: lead }); setOpen(false); key.current = crypto.randomUUID(); return r; }
    const s = await managedApi.create({ idempotencyKey: `${key.current}:agent`, provider, title: `${data.team.name} · Orchestrator`, ...(data.team.projectId ? { projectId: data.team.projectId } : {}), config: { ...configFrom(provider, { model: model.trim(), ...(effort ? { effort } : {}) }, { ...perm, role: leadRole(provider) }), trustRuntime: true } });
    const r = await teamsApi.setOrchestrator(data.team.id, { key: key.current, sessionId: s.id, role: 'Orchestrator' });
    agentsQuery.refresh(); setOpen(false); key.current = crypto.randomUUID(); return r;
  });
  return <Modal title="Add an Orchestrator" onClose={() => setOpen(false)} footer={<><button className="btn ghost" onClick={() => setOpen(false)}>Cancel</button><button className="btn primary" disabled={busy || (lead === 'agent' ? !trust || !model.trim() || !!cannotLead : false)} onClick={create}>{lead === 'agent' ? 'Add Orchestrator' : `Make ${EXTERNAL_AGENTS[lead].name} Orchestrator`}</button></>}>
    <div className="managed-form">
      <label>Who leads<select value={lead} onChange={e => setLead(e.target.value as 'agent' | ExternalAgentId)}><option value="agent">A new {runtimeList(offeredRuntimes(ORCHESTRATOR_RUNTIMES))} conversation</option>{(moduleOn('mcp-gateway') ? externalAgents() : []).map(id => <option key={id} value={id}>{EXTERNAL_AGENTS[id].name} ({EXTERNAL_AGENTS[id].platform}), through the MCP gateway</option>)}</select></label>
      {lead !== 'agent' ? <>
        <p className="faint">{EXTERNAL_AGENTS[lead].name} directs this team from {EXTERNAL_AGENTS[lead].platform} through the MCP server's orchestrate tool. It stays within the delegation limits (you can see and change them after adding it), and only while its connection has the orchestrate permission. It isn't a teammate and is never woken: it checks for updates itself. It can't write project files, change its own limits or answer approvals. Anything beyond its limits comes to you. Nothing starts until you start the orchestration.</p>
        <p className="faint">Default limits: {scopeLines(DEFAULT_DELEGATION).join(' · ')}.</p>
        {error ? <div className="err" role="alert">{error}</div> : null}
      </> : <>
      <p className="faint">A new conversation joins the team at the top. It directs the others through the app's tools, only within the delegation limits (you can see and change them after adding it). It can't use them to change its own permissions or limits, or to answer approvals. Anything beyond its limits comes to you. Nothing is sent until you start the orchestration.</p>
      <label>Runtime<select value={provider} onChange={e => { const p = e.target.value as Backend; setProvider(p); setModel(''); setEffort(''); setPerm({ ...newDraft(p, { policy: 'review' }), role: leadRole(p) }); }}><RuntimeOptions providers={offeredRuntimes(ORCHESTRATOR_RUNTIMES)} /></select></label>
      <ModelControls provider={provider} model={model} effort={effort} approvals={perm.approvals} onModel={setModel} onEffort={setEffort} />
      <PermissionsEditor key={provider} provider={provider} value={perm} onChange={d => setPerm({ ...d, role: leadRole(provider) })} allowCoordinate compact />
      {cannotLead ? <p className="err" role="alert">{cannotLead}</p> : <>
        {writes ? <p className="faint">{writes}</p> : null}
        {bridged ? <p className="faint">It reaches the app's tools through an MCP server it starts for each reply. This hasn't been tested yet, so whether it uses them in the Review role shows only in its first real reply.</p> : null}
      </>}
      <p className="faint">Default limits: {scopeLines(DEFAULT_DELEGATION).join(' · ')}.</p>
      <label className="managed-check"><input type="checkbox" checked={trust} onChange={e => setTrust(e.target.checked)} /> I trust this AI tool and the team’s folder.</label>
      {error ? <div className="err" role="alert">{error}</div> : null}
      </>}
    </div>
  </Modal>;
}
