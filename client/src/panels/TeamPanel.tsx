import { offeredRuntimes } from '../modules';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Archive, ArrowDown, Download, ArrowRightLeft, ArrowUp, Check, ChevronDown, ChevronRight, CirclePause, CirclePlay, CircleStop, FileText, FolderGit2, GitBranch, GitCompareArrows, GitMerge, History, LayoutPanelLeft, MessagesSquare, Minus, MoreHorizontal, Plus, Square, Trash2, Users, X } from 'lucide-react';
import { openMenuAt } from '../workspaces/Menu';
import type { Backend, ManagedConfig, ManagedSession } from '@shared/unified';
import { DEFAULT_RUN_SCOPE, describeAction, TEAM_RUNTIMES, PARTICIPANT_STATE_LABEL, RUN_SCOPE_BOUNDS, suggestHandle, TASK_KINDS, TASK_STATUS_LABEL, TASK_WAIT_LABEL, TEAM_PARALLEL, type ActionRecord, type TaskKind, type TaskStatus, type TeamParticipantView, type TeamProjectPlan, type TeamRunScope, type TeamSnapshot, type TeamTask, turnsUsedText } from '@shared/teams';
import { managedApi, sessionQuery, useManaged } from '../agents/managed-api';
import { RuntimeTreeView } from '../agents/RuntimeCustody';
import { ModelControls } from '../agents/ModelControls';
import { adopt, teamQuery, teamsApi, useTeam } from '../teams/teams-api';
import { ArchivedBanner, ArchiveTeamDialog, DeleteTeamDialog, MissingTeam, TeamList } from '../teams/TeamManager';
import { openExport } from '../share/store';
import { AgentLabel, AgentMark, RuntimeOptions, identStyle } from '../teams/identity';
import { useMoveRequest } from '../teams/move-request';
import { AccessBadge } from '../teams/access';
import { ROLE_POLICY, roleWords } from '@shared/access';
import { configFrom, newDraft, PermissionsChips, PermissionsEditor, type PermissionDraft } from '../teams/permissions';
import { TeammatePermissions } from '../teams/TeammatePermissions';
import { ExternalLeadNote, permForModel, RuntimeLimit } from '../teams/runtime-limit';
import { OrchestratorCard } from '../teams/OrchestratorCard';
import { WatcherCard } from '../teams/WatcherCard';
import { tailPath } from '../teams/paths';
import { roomQuery } from '../rooms/rooms-api';
import { agentsQuery } from '../queries/shared';
import { useApp, useWs } from '../store';
import { dock } from '../workspaces/dock';
import { useWorkspaces } from '../workspaces/store';
import { useHostWorkspace } from '../workspaces/host';
import { useLiveProjects } from '../workspaces/hooks';
import { NO_PROJECT, TeamProjectField } from '../teams/TeamProjectField';
import { useUsageHistory } from '../platform/hooks';
import { SwitchOn } from '../platform/SwitchOn';
import { runUsageLines } from '../platform/usage-pace-view';
import type { PanelProps } from './types';
import { IssueChips } from '../issues/IssueChip';
import { fileFromTask } from '../issues/open';
import { moduleOn } from '../modules';
import '../agents/managed.css';
import './team.css';

type Params = { teamId?: string; view?: 'overview' | 'activity' | 'tasks' };
const PROVIDER: Record<Backend, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Gemini', grok: 'Grok', cursor: 'Cursor (removed)', opencode: 'OpenCode', local: 'Local' };
const T = (t: Pick<TeamTask, 'number'>) => `T${t.number}`;
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** Runs one user action with a busy flag and an error line; the result snapshot reaches every panel at once. */
function useAct() {
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const act = async (work: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try {
      const r = await work() as Record<string, unknown> | undefined;
      // A task change returns { task, team }; a team change returns the snapshot itself ({ team, tasks, next, … }).
      const snap = r && typeof r === 'object' ? 'task' in r && r.team ? r.team as TeamSnapshot : 'next' in r && 'tasks' in r ? r as unknown as TeamSnapshot : undefined : undefined;
      if (snap) adopt(snap);
      return r;
    }
    catch (e) { setError((e as Error).message); return undefined; } finally { setBusy(false); }
  };
  return { busy, error, setError, act };
}

export default function TeamPanel({ params, setParams, visible, setTitle }: PanelProps<Params>) {
  const bound = useHostWorkspace((w) => w?.teamId);
  const teamId = params.teamId ?? bound;
  const { data } = useTeam(teamId, visible);
  useEffect(() => { setTitle(params.view === 'tasks' ? 'Tasks' : data ? `${params.view === 'activity' ? 'Activity · ' : ''}${data.team.name}` : params.view === 'activity' ? 'Team activity' : 'Team'); }, [data?.team.name, params.view, setTitle]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!teamId) return <TeamPicker open={(id) => setParams({ teamId: id })} />;
  return params.view === 'activity' ? <TeamActivityView teamId={teamId} visible={visible} /> : params.view === 'tasks' ? <TeamTasksView teamId={teamId} visible={visible} /> : <TeamView teamId={teamId} visible={visible} close={() => setParams({ teamId: undefined })} pinned={!!params.teamId} />;
}

/** The inspector's Tasks tab (2026-10-11): the shared objective, the Team Run, what happens next and the task board,
 * without the roster (the navigation's team list shows who is on it). The same board and controls as the Team panel. */
function TeamTasksView({ teamId, visible }: { teamId: string; visible: boolean }) {
  const { data, error } = useTeam(teamId, visible);
  if (!data) return error ? <MissingTeam error={error} /> : <div className="managed-form">Loading tasks…</div>;
  return <div className="team-panel team-tasks-view">
    <header className="team-head">
      <ArchivedBanner team={data.team} />
      {data.team.objective ? <div className="team-objective-line" title={data.team.objective}>{data.team.objective}</div> : null}
      <RunBar data={data} />
      <div className="team-next" role="status" title={data.next}>{data.next}</div>
    </header>
    <Board data={data} />
  </div>;
}

// ------------------------------------------------------------------ picker and new team

type Setup = { key: string; role: string; handle: string; provider: Backend; mode: 'new' | 'existing'; sessionId: string; model: string; effort: string; perm: PermissionDraft };
const row = (role: string, handle: string, provider: Backend, policy: ManagedConfig['policy']): Setup => ({ key: crypto.randomUUID(), role, handle, provider, mode: 'new', sessionId: '', model: '', effort: '', perm: newDraft(provider, { policy }) });

function TeamPicker({ open }: { open: (id: string) => void }) {
  const [creating, setCreating] = useState(false);
  return <div className="managed-form team-picker">
    <h3><Users size={15} /> Team workspaces</h3>
    <p className="faint">A team is a group of agents in one project, with one goal, a task board and shared conversations. Each agent keeps its own conversation, model, reasoning and permissions. Opening or creating a team doesn’t start any agent.</p>
    <TeamList open={open} />
    {creating ? <NewTeam created={open} cancel={() => setCreating(false)} /> : <div className="managed-actions"><button className="btn primary sm" onClick={() => setCreating(true)}><Plus size={13} /> New team</button></div>}
  </div>;
}

/** The roster "Suggest a roster" fills in: what the form used to start with. */
const SUGGESTED_ROSTER = () => [row('Implementer', 'builder', 'codex', 'workspace'), row('Reviewer', 'reviewer', 'claude', 'review'), row('Verifier', 'verifier', 'codex', 'review')];

function NewTeam({ created, cancel }: { created: (id: string) => void; cancel: () => void }) {
  const projects = useLiveProjects(), workspaceProject = useHostWorkspace(w => w?.projectId);
  const [name, setName] = useState('Feature team'), [objective, setObjective] = useState('');
  // Start in this window's workspace. Once the draft is open, changing the header must not retarget it.
  const [project, setProject] = useState(workspaceProject ?? '');
  const selected = projects.find(p => p.id === project), root = selected?.rootPath;
  // The roster starts empty (2026-11-03, agent experiment): a default three-agent roster made a dozen test agents that
  // never aged out. "Suggest a roster" fills in the old one (an implementer, a reviewer and a verifier) on request.
  const [rows, setRows] = useState<Setup[]>([]);
  const [sessions, setSessions] = useState<ManagedSession[]>([]), [trust, setTrust] = useState(false), { busy, error, setError, act } = useAct();
  const [isolate, setIsolate] = useState(true), [parallel, setParallel] = useState<number>(TEAM_PARALLEL.default), [worktrees, setWorktrees] = useState<{ ok: boolean; reason?: string }>();
  const keys = useRef({ team: crypto.randomUUID() });
  useEffect(() => { keys.current.team = crypto.randomUUID(); }, [name, objective, project, rows, isolate, parallel]);
  const none = project === NO_PROJECT;
  useEffect(() => {
    let live = true;
    setWorktrees(undefined);
    setTrust(false);
    if (root) void managedApi.worktrees(project).then(result => {
      if (live) setWorktrees(result);
    }).catch(() => { if (live) setWorktrees({ ok: false, reason: 'Could not check the project folder.' }); });
    return () => { live = false; };
  }, [project, root]);
  // Without a project the choice applies when the team is bound to one (a git repository gives editors their own worktrees).
  const isolating = isolate && (none || worktrees?.ok === true);
  // Folders agents may not work in (the app's own, the vault): shown with why, never the default (2026-10-25).
  const [blocked, setBlocked] = useState<Record<string, string>>();
  useEffect(() => {
    let live = true;
    void managedApi.workLocations().then(r => { if (live) setBlocked(r.blocked); }).catch(() => { if (live) setBlocked({}); });
    return () => { live = false; };
  }, [projects]);
  useEffect(() => { void managedApi.status().then(s => setSessions(s.sessions.filter(x => !x.archivedAt))).catch(e => setError((e as Error).message)); }, [setError]);
  useEffect(() => { void useApp.getState().refresh().catch(() => undefined); }, []);
  const update = (key: string, patch: Partial<Setup>) => setRows(rs => rs.map(r => r.key === key ? { ...r, ...patch, ...(patch.provider && patch.provider !== r.provider ? { model: '', effort: '', sessionId: '', perm: newDraft(patch.provider, { policy: ROLE_POLICY[r.perm.role] }) } : {}) } : r));
  const handles = rows.map(r => r.handle.trim().toLowerCase());
  const locationProblem = none ? '' : !selected ? 'Choose a work location.' : !root ? 'A team needs a project folder or the “No project yet” option.' : blocked?.[project] ? `Agents cannot work in that folder. ${blocked[project]}` : !blocked || !worktrees ? 'Checking the project folder…' : '';
  const problem = !name.trim() ? 'Name the team.' : locationProblem || (!rows.length ? 'Add a teammate.' : new Set(handles).size !== handles.length ? 'Each teammate needs its own handle.' : handles.some(h => !/^[a-z][a-z0-9-]{0,23}$/.test(h)) ? 'Handles use lower case letters, digits and dashes.' : rows.some(r => r.mode === 'existing' ? !r.sessionId : !r.model.trim()) ? 'Choose a conversation or a model for each teammate.' : new Set(rows.filter(r => r.mode === 'existing').map(r => r.sessionId)).size !== rows.filter(r => r.mode === 'existing').length ? 'Two teammates cannot share one conversation.' : '');
  const needsTrust = rows.some(r => r.mode === 'new');
  const create = () => void act(async () => {
    const ids: string[] = [];
    for (const r of rows) {
      if (r.mode === 'existing') { ids.push(r.sessionId); continue; }
      // Each new teammate is its own managed conversation; a retry with the same form reuses the same key.
      // An editing teammate gets its own git worktree of the project, so writers run side by side.
      const isolated = isolating && !none && ROLE_POLICY[r.perm.role] === 'workspace' ? { isolate: { team: keys.current.team, handle: r.handle.trim().toLowerCase() } } : {};
      ids.push((await managedApi.create({ idempotencyKey: `${keys.current.team}:${r.key}`, provider: r.provider, title: `${name.trim()} · ${r.role.trim() || r.handle}`, ...(none ? {} : { projectId: project }), config: { ...configFrom(r.provider, { model: r.model.trim(), ...(r.effort ? { effort: r.effort } : {}) }, r.perm), trustRuntime: true }, ...isolated })).id);
    }
    const snap = await teamsApi.create({ idempotencyKey: keys.current.team, name: name.trim(), objective: objective.trim(), parallel, isolation: isolating ? 'worktree' : 'shared', projectId: none ? null : project, participants: rows.map((r, i) => ({ sessionId: ids[i]!, handle: r.handle.trim().toLowerCase(), role: r.role.trim() })) });
    agentsQuery.refresh(); created(snap.team.id);
    return snap;
  });
  return <div className="team-new">
    <h4>New team</h4>
    <label>Name<input value={name} maxLength={120} onChange={e => setName(e.target.value)} /></label>
    <label>Objective · what the team works toward<textarea rows={3} value={objective} maxLength={4000} onChange={e => setObjective(e.target.value)} placeholder="e.g. Add multiply(a, b) to arithmetic.js, reviewed and verified." /></label>
    <TeamProjectField projects={projects} value={project} blocked={blocked} allowUnbound onChange={id => {
      setProject(id);
      setRows(rs => rs.map(r => r.mode === 'existing' ? { ...r, sessionId: '' } : r));
    }} />
    {none ? <p className="faint">Each teammate starts in its own app-owned folder with no project files. Bind the team to a project from its header when the work needs one; the team keeps its roster, tasks and conversations.</p> : null}
    <div className="team-row-2 team-concurrency-setup">
      <label className="managed-check" title={worktrees && !worktrees.ok ? worktrees.reason : undefined}><input type="checkbox" checked={isolating} disabled={!none && !worktrees?.ok} onChange={e => setIsolate(e.target.checked)} /> Editing teammates work in their own git worktrees, side by side; reviewed changes are integrated into the project</label>
      <label>Teammates at once<input type="number" min={TEAM_PARALLEL.min} max={TEAM_PARALLEL.max} value={parallel} onChange={e => setParallel(Math.max(TEAM_PARALLEL.min, Math.min(TEAM_PARALLEL.max, Math.round(Number(e.target.value)) || TEAM_PARALLEL.default)))} /></label>
    </div>
    {worktrees && !worktrees.ok && !none ? <p className="faint">{worktrees.reason}</p> : null}
    <div className="team-new-rows">{rows.map((r, i) => {
      const existing = sessions.filter(s => s.provider === r.provider && (none ? !s.projectId : s.projectId === project));
      return <fieldset key={r.key} className={`room-agent-setup ${r.provider}`} style={identStyle(i)}><legend><AgentLabel handle={r.handle || '…'} slot={i} compact /></legend>
        <div className="team-row-2"><label>Role<input value={r.role} maxLength={60} onChange={e => update(r.key, { role: e.target.value })} /></label><label>Handle<input value={r.handle} maxLength={24} onChange={e => update(r.key, { handle: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '') })} /></label></div>
        <div className="team-row-2"><label>Runtime<select value={r.provider} onChange={e => update(r.key, { provider: e.target.value as Backend })}><RuntimeOptions providers={offeredRuntimes(TEAM_RUNTIMES)} /></select></label>
          <label>Conversation<select value={r.mode} onChange={e => update(r.key, { mode: e.target.value as Setup['mode'], sessionId: e.target.value === 'existing' ? r.sessionId || existing[0]?.id || '' : '' })}><option value="new">New conversation</option><option value="existing" disabled={!existing.length}>Existing{existing.length ? '' : ' (none here)'}</option></select></label></div>
        <RuntimeLimit provider={r.provider} model={r.mode === 'existing' ? sessions.find(s => s.id === r.sessionId)?.config.model ?? '' : r.model} access={r.mode === 'existing' ? sessions.find(s => s.id === r.sessionId)?.config.access : r.perm.access} />
        {r.mode === 'existing' ? <label>Existing conversation<select value={r.sessionId} onChange={e => update(r.key, { sessionId: e.target.value })}>{existing.map(s => <option key={s.id} value={s.id}>{s.title} · {s.config.model}{s.config.effort ? ` · ${s.config.effort}` : ''}</option>)}</select></label> : <>
          <ModelControls provider={r.provider} model={r.model} effort={r.effort} approvals={r.perm.approvals} onModel={id => update(r.key, { model: id, perm: permForModel(r.provider, id, r.perm) })} onEffort={effort => update(r.key, { effort })} />
          <PermissionsEditor key={`${r.key}:${r.provider}${r.provider === 'local' ? `:${r.perm.access}` : ''}`} provider={r.provider} value={r.perm} onChange={perm => update(r.key, { perm })} compact /></>}
        {rows.length > 1 ? <button className="btn ghost sm" onClick={() => setRows(rs => rs.filter(x => x.key !== r.key))}><X size={12} /> Remove</button> : null}
      </fieldset>;
    })}</div>
    {!rows.length ? <p className="faint">No teammates yet. Add them one at a time, or suggest a roster to start from.</p> : null}
    <ExternalLeadNote />
    <div className="managed-actions"><button className="btn ghost sm" disabled={rows.length >= 12} onClick={() => setRows(rs => [...rs, row('Teammate', suggestHandle('agent', rs.map(x => x.handle)), 'codex', 'review')])}><Plus size={12} /> Add teammate</button>{!rows.length ? <button className="btn ghost sm" title="An implementer (Codex, edits), a reviewer (Claude) and a verifier (Codex), each a new conversation. Change or remove any of them." onClick={() => setRows(SUGGESTED_ROSTER())}>Suggest a roster</button> : null}</div>
    {needsTrust ? <label className="managed-check"><input type="checkbox" checked={trust} onChange={e => setTrust(e.target.checked)} /> I trust these AI tools and the chosen folder. Apply each teammate’s limits to its work.</label> : null}
    {problem ? <p className="faint">{problem}</p> : null}
    {error ? <div className="err" role="alert">{error}</div> : null}
    <div className="managed-actions"><button className="btn primary sm" disabled={busy || !!problem || needsTrust && !trust} onClick={create}>Create team</button><button className="btn ghost sm" onClick={cancel}>Cancel</button></div>
    <p className="faint">Creating the team prepares its conversations and sends nothing. Work starts when you message the team, start a task, or start a Team Run.</p>
  </div>;
}

// ------------------------------------------------------------------ the team

/** A teammate named by id, with its identity mark (or "a former teammate"). */
function Who({ data, id }: { data: TeamSnapshot; id?: string }) {
  const p = data.participants.find(x => x.id === id);
  return p ? <AgentLabel handle={p.handle} slot={p.color} compact /> : <span>a former teammate</span>;
}

function StateChip({ p }: { p: TeamParticipantView }) {
  return <span className={`team-state s-${p.state}`} title={p.detail}><i aria-hidden />{PARTICIPANT_STATE_LABEL[p.state]}</span>;
}

function TeamView({ teamId, visible, close, pinned }: { teamId: string; visible: boolean; close: () => void; pinned: boolean }) {
  const { data, error } = useTeam(teamId, visible);
  const focus = useWorkspaces((s) => s.teamFocus[teamId]?.participantId);
  const boundHere = useHostWorkspace((w) => w?.teamId === teamId);
  const [editing, setEditing] = useState<string>(), [permissions, setPermissions] = useState<string>(), [adding, setAdding] = useState(false), [objective, setObjective] = useState<string>();
  const { busy, error: issue, act } = useAct();
  const [deleting, setDeleting] = useState(false), [archiving, setArchiving] = useState(false);
  if (!data) return error ? <MissingTeam error={error} onAllTeams={pinned ? close : undefined} /> : <div className="managed-form">Loading team…</div>;
  const { team } = data, members = data.participants.filter(p => p.state !== 'removed');
  const working = members.filter(p => ['working', 'running-tools', 'preparing', 'waiting-approval'].includes(p.state)).length;
  const select = (id: string) => useWorkspaces.getState().setTeamFocus(teamId, focus === id ? undefined : id);
  return <div className="team-panel">
    <header className="team-head">
      <div className="team-title"><Users size={15} aria-hidden /><strong>{team.name}</strong><span className="faint" title={working ? `${working} replying now` : undefined}>{members.length} agent{members.length === 1 ? '' : 's'}</span><span className="grow" />
        <button className="btn ghost sm" title="Arrange this team’s panels in a workspace linked to it" onClick={() => void dock.openTeamLayout({ id: team.id, name: team.name, projectId: team.projectId, roomId: team.conversations[0] })}><LayoutPanelLeft size={13} /> {boundHere ? 'Team layout' : 'Open team layout'}</button>
        <button className="btn ghost sm" onClick={() => dock.open('shared-conversation', { roomId: team.conversations[0]! })}><MessagesSquare size={13} /> Conversation</button>
        <button className="btn ghost sm" title="Results, decisions, shared context and the activity history" onClick={() => dock.open('team', { teamId: team.id, view: 'activity' })}><FileText size={13} /> Activity</button>
        {pinned ? <button className="btn ghost sm" onClick={close}>All teams</button> : null}
        <button className="btn ghost sm icon" aria-label="More team actions" title="Export, archive or delete this team" onClick={e => { openMenuAt(e.currentTarget, [
          { id: 'share', label: 'Export to share…', icon: <Download size={13} />, onSelect: () => openExport({ kind: 'team', id: team.id }) },
          ...(team.archivedAt ? [] : [{ id: 'archive', label: 'Archive team…', icon: <Archive size={13} />, disabled: busy || data.busy, onSelect: () => setArchiving(true) }]),
          { id: 'delete', label: 'Delete team…', icon: <Trash2 size={13} />, danger: true, onSelect: () => setDeleting(true) },
        ], 'Team actions'); }}><MoreHorizontal size={14} /></button>
        {deleting ? <DeleteTeamDialog team={team} onClose={() => setDeleting(false)} onDeleted={close} /> : null}
        {archiving ? <ArchiveTeamDialog team={team} onClose={() => setArchiving(false)} /> : null}
      </div>
    </header>
    {/* Only the title row stays at the top while the panel scrolls (2026-10-11): with the run and orchestration box the
        whole head grew to most of a 1080p panel and covered the roster and the Orchestrator as they scrolled. */}
    <div className="team-head-more">
      <ArchivedBanner team={team} />
      <ProjectBinding data={data} />
      {objective === undefined ? <button className="team-objective" title="Edit the objective" onClick={() => setObjective(team.objective)}>{team.objective || <span className="faint">No objective yet: click to write one.</span>}</button>
        : <div className="team-objective-edit"><textarea rows={3} value={objective} maxLength={4000} onChange={e => setObjective(e.target.value)} aria-label="Team objective" /><div className="managed-actions"><button className="btn primary sm" disabled={busy} onClick={() => void act(() => teamsApi.update(teamId, { objective })).then(r => { if (r) setObjective(undefined); })}>Save objective</button><button className="btn ghost sm" onClick={() => setObjective(undefined)}>Cancel</button></div></div>}
      {/* a shared file's objective, left as the file wrote it (addition D): the agents are told so until it is saved here */}
      {team.objectiveFrom === 'file' ? <p className="faint small">This objective is a shared file's text: your agents are told it is not your own words until you edit or save it here.</p> : null}
      <RunBar data={data} />
      <Concurrency data={data} />
      <div className="team-next" role="status" title={data.next}>{data.next}</div>
      <div className="team-convs" aria-label="Team conversations"><MessagesSquare size={12} aria-hidden />{data.conversations.map(c => <button key={c.id} className={`team-conv${c.busy ? ' busy' : ''}`} onClick={() => dock.open('shared-conversation', { roomId: c.id })} title={c.busy ? 'A reply is queued or in progress here' : 'Open this conversation'}>{c.title}</button>)}
        <button className="team-conv add" disabled={busy} onClick={e => { const doc = e.currentTarget.ownerDocument; void act(async () => { const answer = await useApp.getState().ask({ title: 'New team conversation', message: 'Every teammate joins it. Nothing is sent until you address someone. A new teammate gets a quoted copy of recent earlier messages with its first message.', input: { label: 'Title', required: true }, confirmLabel: 'Create conversation', doc }); if (!answer.ok || !answer.value?.trim()) return; const snap = await teamsApi.addConversation(team.id, { key: crypto.randomUUID(), title: answer.value.trim() }); const room = snap.conversations.at(-1); if (room) dock.open('shared-conversation', { roomId: room.id }); return snap; }); }}><Plus size={11} /> Conversation</button></div>
    </div>
    {issue ? <div className="err" role="alert">{issue}</div> : null}
    <section className="team-section">
      <div className="team-section-head"><h4 title="Select one: the agent panels set to follow the team show it">Teammates</h4><span className="grow" /><button className="btn ghost sm" onClick={() => setAdding(!adding)}><Plus size={12} /> Add</button></div>
      {adding ? <AddTeammate data={data} done={() => setAdding(false)} /> : null}
      <OrchestratorCard data={data} />
      <WatcherCard data={data} />
      <div className="team-roster">{data.participants.filter(p => p.state !== 'removed').sort((a, b) => Number(!!b.orchestrator) - Number(!!a.orchestrator)).map(p => <div key={p.id} className={`team-card ${p.provider}${focus === p.id ? ' selected' : ''}${p.orchestrator ? ' orchestrator' : p.reportsTo ? ' reports' : ''}${p.watcher ? ' watcher' : ''}`} style={identStyle(p.color)} onClick={() => select(p.id)} role="button" tabIndex={0} aria-pressed={focus === p.id} aria-label={`@${p.handle}, ${p.role}, ${PROVIDER[p.provider]}`} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); select(p.id); } }}>
        <div className="team-card-top"><AgentLabel handle={p.handle} slot={p.color} role={p.role} provider={p.provider} model={p.model} effort={p.effort} /><span className="grow" /><StateChip p={p} /></div>
        <div className="team-card-meta">{p.watcher ? 'Watcher (woken only by its judgement) · ' : ''}{p.orchestrator ? 'Orchestrator · ' : p.reportsTo ? `reports to @${data.participants.find(x => x.id === p.reportsTo)?.handle ?? 'the Orchestrator'} · ` : ''}{p.model}{p.effort ? ` · ${p.effort} reasoning` : ' · default reasoning'} · {p.orchestrator ? (p.accessSummary?.allTools ? 'coordinates, every tool (Trusted)' : 'coordinates') : roleWords(p.policy, !!p.accessSummary?.allTools)}{p.currentTask ? ` · ${p.currentTask}` : ''}{p.createdBy ? ' · created by the Orchestrator' : ''}</div>
        {p.accessSummary ? <PermissionsChips summary={p.accessSummary} /> : null}
        {p.limit ? <div className="team-card-limit">{p.limit}</div> : null}
        <div className="team-card-detail">{p.detail}</div>
        {p.cleanup?.blockers.length ? <div className="team-card-cleanup" onClick={e => e.stopPropagation()}><RuntimeTreeView sessionId={p.sessionId} actionId={p.cleanup.actionId} revision={p.cleanup.revision} tree={{ job: p.cleanup.job === 'unknown' ? 'unavailable' : p.cleanup.job, blockers: p.cleanup.blockers }} held onChanged={() => sessionQuery(p.sessionId).refresh()} /></div> : null}
        {/* where it works and what it may touch there, folded (2026-11-09: six cards of it filled a screen); a teammate
            that can read beyond its folder says so on the fold's own line, so the warning never goes out of view */}
        <details className="team-card-more" onClick={e => e.stopPropagation()}>
          <summary><span>Folder and access</span>{p.reads === 'wide' ? <span className="team-card-warn" title="Its sandbox limits writing and network, not reading: it can read files outside its folder.">reads beyond its folder</span> : null}{p.workRoot ? <span className="faint">own worktree</span> : null}</summary>
          <WhereLine data={data} p={p} />
          {p.workRoot ? <WorkRoot p={p} /> : null}
          {p.formerSessions?.length ? <FormerSessions data={data} p={p} /> : null}
        </details>
        <div className="team-card-actions" onClick={e => e.stopPropagation()}>
          <button className="btn ghost sm" aria-expanded={editing === p.id} onClick={() => setEditing(editing === p.id ? undefined : p.id)}>Model</button>
          <button className="btn ghost sm" aria-haspopup="dialog" aria-expanded={permissions === p.id} title="What this teammate can read, write and reach, and how that’s enforced. Changes apply from its next reply." onClick={() => setPermissions(p.id)}>Permissions</button>
          <button className="btn ghost sm" onClick={() => dock.open('conversation', { sessionKey: `${p.provider}:${p.sessionId}`, title: `${team.name} · @${p.handle}` })}>Open</button>
          <button className="btn ghost sm" onClick={() => { useWorkspaces.getState().setTeamFocus(teamId, p.id); dock.open('managed-activity', { sessionId: p.sessionId }); }}>Activity</button>
          {p.pendingRequests ? <button className="btn sm" onClick={() => dock.open('managed-requests', { sessionId: p.sessionId })}>Requests ({p.pendingRequests})</button> : null}
          <button className="btn ghost sm" disabled={busy} onClick={() => void act(() => teamsApi.updateParticipant(teamId, p.id, { paused: p.state !== 'paused' }))}>{p.state === 'paused' ? <><CirclePlay size={12} /> Resume</> : <><CirclePause size={12} /> Pause</>}</button>
          {['working', 'running-tools', 'waiting-approval'].includes(p.state) ? <button className="btn ghost sm" disabled={busy} onClick={() => void act(() => managedApi.action(p.sessionId, 'interrupt'))}><Square size={11} /> Stop reply</button> : null}
          <button className="btn ghost sm" disabled={busy} onClick={e => { const doc = e.currentTarget.ownerDocument; void act(async () => { const answer = await useApp.getState().ask({ title: `Remove @${p.handle} from the team?`, message: 'It stops getting team work. Its conversation and history are kept, and you can add it back later.', confirmLabel: 'Remove from team', doc }); if (answer.ok) return teamsApi.removeParticipant(teamId, p.id); }); }}>Remove</button>
        </div>
        {editing === p.id ? <div onClick={e => e.stopPropagation()}><ParticipantModel p={p} done={() => { setEditing(undefined); teamQuery(teamId).refresh(); }} /></div> : null}
        {permissions === p.id ? <div onClick={e => e.stopPropagation()}><TeammatePermissions sessionId={p.sessionId} handle={p.handle} team={data} participant={p} done={() => setPermissions(undefined)} /></div> : null}
      </div>)}</div>
    </section>
    <Board data={data} />
  </div>;
}

function ParticipantModel({ p, done }: { p: TeamParticipantView; done: () => void }) {
  const [model, setModel] = useState(p.model), [effort, setEffort] = useState(p.effort ?? ''), { busy, error, act } = useAct();
  const { data: session } = useManaged(p.sessionId, true);
  return <div className="managed-form team-inline-form"><ModelControls provider={p.provider} model={model} effort={effort} approvals={session?.session.config.approvals} onModel={setModel} onEffort={setEffort} />
    {error ? <div className="err" role="alert">{error}</div> : null}
    <div className="managed-actions"><button className="btn primary sm" disabled={busy || !model.trim() || p.configVersion === undefined || model === p.model && effort === (p.effort ?? '')} onClick={() => void act(() => { const base = session?.session.config; if (!base) throw new Error('Its configuration is still loading.'); const { effort: _e, ...rest } = base; return managedApi.configure(p.sessionId, session!.session.configVersion, { ...rest, model: model.trim(), ...(effort ? { effort } : {}), trustRuntime: true }); }).then(r => { if (r) done(); })}>Save for its next reply</button><button className="btn ghost sm" onClick={done}>Cancel</button></div>
    <p className="faint">Applies from @{p.handle}’s next reply. A reply that’s in progress, queued or unresolved must finish first.</p>
  </div>;
}

// ------------------------------------------------------------------ the team's project binding (2026-10-10)

/** Where the team works, a clear route to change it, and a visible note when this workspace shows another project:
 * the top bar's project belongs to the workspace and only steers the panels that follow it; it never moves the team. */
function ProjectBinding({ data }: { data: TeamSnapshot }) {
  const { team } = data, projects = useWs()?.projects ?? [];
  const shownId = useHostWorkspace((w) => w?.projectId);
  const [moving, setMoving] = useState<string | null>(null), { busy, error, act } = useAct();
  // The top bar's mismatch note opens this form with that project chosen; the move itself still waits for the user here.
  const asked = useMoveRequest(team.id);
  useEffect(() => { if (asked) setMoving(asked.projectId ?? ''); }, [asked?.seq]); // eslint-disable-line react-hooks/exhaustive-deps
  const shown = shownId ? projects.find(p => p.id === shownId && !p.archived) : undefined;
  const differs = !!shown && shown.id !== team.projectId, r = team.rebind;
  return <div className="team-binding">
    <div className={`team-where${differs ? ' differs' : ''}`} title={team.cwd || 'No project yet'}>
      <FolderGit2 size={13} aria-hidden /><span className="team-where-kicker">Team project</span>
      <span>{data.project?.name ?? (team.projectId ? 'Unavailable project' : 'No project yet')}</span>
      {team.cwd ? <code>{team.cwd}</code> : <span className="faint">each teammate works in its own app-owned folder</span>}
      <span className="grow" />
      <button className="btn ghost sm" disabled={busy || r?.state === 'preparing'} aria-expanded={moving !== null} onClick={() => setMoving(moving === null ? '' : null)}><ArrowRightLeft size={12} /> {team.projectId ? 'Change project' : 'Bind to a project'}</button>
    </div>
    {differs ? <div className="team-mismatch" role="status"><span>This workspace shows project <strong>{shown!.name}</strong>, but the team works in <strong>{data.project?.name ?? 'no project yet'}</strong>. The workspace project only steers the panels that follow it; it does not move the team.</span>
      <span className="managed-actions"><button className="btn sm" disabled={r?.state === 'preparing'} onClick={() => setMoving(shown!.id)}><ArrowRightLeft size={12} /> Bind the team to {shown!.name}…</button>{team.projectId ? <button className="btn ghost sm" onClick={() => dock.setWorkspaceProject(team.projectId!)}>Show {data.project?.name ?? 'the team project'} in this workspace</button> : null}</span></div> : null}
    {r?.state === 'preparing' ? <div className="team-moving" role="status">Moving the team to <strong>{r.to.projectName}</strong>: {r.prepared.filter(x => x.sessionId).length} of {r.planned.length} new conversations ready. Nothing new starts until the move finishes.</div> : null}
    {r?.state === 'failed' ? <div className="sw-warn-note team-move-failed" role="alert"><span>The move to <strong>{r.to.projectName}</strong> did not complete: {r.error ?? 'unknown error'} The team stays on {data.project?.name ?? 'its previous folders'}. {r.cleanup?.state === 'done' ? `Withdrawn: ${r.cleanup.detail ?? 'nothing'}` : 'Withdrawing what it prepared…'}</span>
      {r.cleanup?.state === 'done' ? <button className="btn ghost sm" disabled={busy} onClick={() => void act(() => teamsApi.dismissMove(team.id))}>Dismiss</button> : null}</div> : null}
    {error ? <div className="err" role="alert">{error}</div> : null}
    {moving !== null ? <ChangeProject key={moving} data={data} initial={moving || undefined} done={() => setMoving(null)} /> : null}
  </div>;
}

/** Change (or first bind) the team's project: the server's dry run first, then one move that keeps the team whole. */
function ChangeProject({ data, initial, done }: { data: TeamSnapshot; initial?: string; done: () => void }) {
  const all = useLiveProjects(), workspaceProject = useHostWorkspace(w => w?.projectId);
  const projects = useMemo(() => all.filter(p => p.id !== data.team.projectId), [all, data.team.projectId]);
  useEffect(() => { void useApp.getState().refresh().catch(() => undefined); }, []);
  const [target, setTarget] = useState(initial ?? (workspaceProject !== data.team.projectId ? workspaceProject : null) ?? '');
  const root = projects.find(p => p.id === target)?.rootPath;
  const [trust, setTrust] = useState(false), [leave, setLeave] = useState(false), [archive, setArchive] = useState(true);
  const { busy, error, act } = useAct(), key = useRef(crypto.randomUUID());
  // A new location invalidates the preview immediately. A team update refreshes it in place,
  // but the old preview must never authorize a move while the new check is pending or failed.
  const location = useMemo(() => ({ teamId: data.team.id, target, root }), [data.team.id, target, root]);
  const state = `${data.team.revision}:${data.busy}:${data.team.run?.state ?? ''}:${data.participants.map(p => p.state).join(',')}`;
  const request = useMemo(() => ({ location, state }), [location, state]);
  const [checked, setChecked] = useState<{ request: typeof request; plan?: TeamProjectPlan; error?: string }>();
  const plan = checked?.request.location === location ? checked.plan : undefined;
  const planError = checked?.request === request ? checked.error : undefined;
  useEffect(() => {
    if (!location.root) return;
    let live = true;
    void teamsApi.projectPlan(location.teamId, location.target).then(plan => {
      if (live) setChecked({ request, plan });
    }).catch(e => {
      if (live) setChecked(old => ({ request, plan: old?.request.location === location ? old.plan : undefined, error: (e as Error).message || 'Could not check the team project.' }));
    });
    return () => { live = false; };
  }, [location, request]);
  useEffect(() => { setTrust(false); setLeave(false); }, [location]);
  const mate = (id: string) => data.participants.find(p => p.id === id);
  const verb = data.team.projectId ? 'Move the team to' : 'Bind the team to';
  const ready = checked?.request === request && checked.error === undefined && !!root && !!plan && plan.projectId === target && !plan.blockers.length && (!plan.unintegrated.length || leave) && trust;
  return <div className="managed-form team-inline-form team-move" onClick={e => e.stopPropagation()}>
    <h4>{data.team.projectId ? 'Change the team\'s project' : 'Bind the team to a project'}</h4>
    {projects.length ? <TeamProjectField projects={projects} value={target} onChange={setTarget} /> : <p className="faint">No other project is registered.</p>}
    {plan && plan.projectId === target ? <>
      <div className="team-move-plan" aria-label="What each teammate gets">{plan.participants.map(x => { const m = mate(x.participantId); return <div key={x.participantId} className="team-move-row" style={identStyle(m?.color)}><AgentLabel handle={x.handle} slot={m?.color} role={m?.role} provider={x.provider} />{x.mode ? <span className={`acc-badge compact m-${x.mode}`}>{x.mode === 'restricted' ? 'Project Restricted' : 'Standard Local'}</span> : null}<Access access={x.access} reads={x.reads} /><span className="team-move-detail">{x.detail}</span></div>; })}</div>
      <p className="faint team-move-terms">Kept: the team, its roster and roles, identities, tasks, decisions and conversations. Each teammate continues in a new conversation in <strong>{plan.projectName}</strong> (<code>{plan.cwd}</code>) with the same AI tool, model, reasoning and permissions. It gets the team brief and a quoted copy of the conversation so far, but not the earlier conversation’s history or anything that conversation was allowed. The earlier conversations stay with their folders as history and get nothing more from the team.{plan.participants.some(x => x.reads === 'wide') ? ' Codex teammates can still read outside their folder, the current project included: their sandbox limits writing and network, not reading. Claude teammates\' file tools only reach their own folder.' : ''}{plan.context.drop.length ? ` Shared context that stays with the current project: ${plan.context.drop.join(', ')}.` : ''}</p>
      {!plan.worktrees.ok && plan.participants.some(x => x.policy === 'workspace') ? <p className="faint">{plan.worktrees.reason} Teammates that edit will share the project folder and edit one at a time.</p> : null}
      {plan.blockers.length ? <div className="sw-warn-note" role="alert">{plan.blockers.map(b => <div key={b}>{b}</div>)}</div> : null}
      {plan.unintegrated.length ? <div className="team-move-left"><strong>Work that would stay in the current worktrees (kept there, not integrated)</strong>{plan.unintegrated.map((u, i) => <div key={i}>{u.detail}</div>)}<label className="managed-check"><input type="checkbox" checked={leave} onChange={e => setLeave(e.target.checked)} /> Leave this work in the current worktrees</label></div> : null}
    </> : root && !planError ? <p className="faint">Checking the project and the team…</p> : null}
    {planError ? <div className="err" role="alert">{planError}</div> : null}
    <label className="managed-check"><input type="checkbox" checked={archive} onChange={e => setArchive(e.target.checked)} /> Archive the earlier conversations after the move (their history stays readable; nothing is sent to them)</label>
    <label className="managed-check"><input type="checkbox" checked={trust} onChange={e => setTrust(e.target.checked)} /> I trust these AI tools and the new folder. Apply each teammate’s permissions there.</label>
    {error ? <div className="err" role="alert">{error}</div> : null}
    <div className="managed-actions"><button className="btn primary sm" disabled={busy || !ready} onClick={() => void act(async () => { const r = await teamsApi.changeProject(data.team.id, { key: key.current, projectId: target, trust: true, leaveUnintegrated: leave, archiveFormer: archive }); key.current = crypto.randomUUID(); for (const id of r.team.conversations) roomQuery(id).refresh(); done(); return r; })}><ArrowRightLeft size={12} /> {verb} {plan?.projectName ?? 'the project'}</button><button className="btn ghost sm" onClick={done}>Cancel</button></div>
  </div>;
}

/** What a teammate may do: write in its folder or not, and whether its reads stay in that folder (measured: Claude's
 * file tools do; Codex's sandbox limits writes and network, not reads). */
function Access({ access, reads }: { access: 'write' | 'read'; reads: 'folder' | 'wide' }) {
  return <>
    <span className={`team-access a-${access}`} title={access === 'write' ? 'Its policy lets it change files in its own folder.' : 'Its policy does not let it change files.'}>{access === 'write' ? 'writes here' : 'no writes'}</span>
    <span className={`team-access r-${reads}`} title={reads === 'folder' ? 'Every file path its tools use is checked against its folder.' : 'Codex\'s sandbox limits writing and network, not reading: this teammate can read files outside its folder, including earlier projects.'}>{reads === 'folder' ? 'reads here only' : 'reads beyond its folder'}</span>
  </>;
}

/** Where this teammate's runtime actually works, what that folder is, and what its policy lets it do there. */
function WhereLine({ data, p }: { data: TeamSnapshot; p: TeamParticipantView }) {
  const other = p.projectId !== data.team.projectId;
  return <div className={`team-card-where${other ? ' other' : ''}`} onClick={e => e.stopPropagation()} title={p.cwd}>
    {p.accessSummary ? <AccessBadge summary={p.accessSummary} /> : <Access access={p.access} reads={p.reads} />}
    <code>{tailPath(p.cwd)}</code>
    <span className="faint">{p.workRoot ? `own worktree of ${p.projectName ?? 'the project'}` : p.projectName ? `${p.projectName} folder` : 'app-owned folder'}{other && data.team.projectId ? ' · not the team project' : ''}</span>
    {p.verified ? <span className="team-verified" title={`${p.verified.detail} (${new Date(p.verified.at).toLocaleString()})`}><Check size={11} aria-hidden /> limits confirmed {time(p.verified.at)}</span> : <span className="faint" title="The AI tool confirms its limits when its next reply starts.">limits confirmed at its first reply</span>}
  </div>;
}

/** Conversations this teammate used for earlier project bindings: history only; the team never sends to them. */
function FormerSessions({ data, p }: { data: TeamSnapshot; p: TeamParticipantView }) {
  const [open, setOpen] = useState(false), list = [...(p.formerSessions ?? [])].reverse();
  return <div className="team-card-former" onClick={e => e.stopPropagation()}>
    <button className="team-former-toggle" aria-expanded={open} onClick={() => setOpen(!open)}><History size={11} aria-hidden /> {list.length} earlier conversation{list.length === 1 ? '' : 's'} · history only</button>
    {open ? list.map(f => <div key={f.sessionId} className="team-former"><span>{f.projectName ?? (f.projectId ? 'an earlier project' : 'app-owned folder')}</span><code title={f.cwd}>{tailPath(f.cwd)}</code><span className="faint">until {new Date(f.until).toLocaleString()}{f.archived ? ' · archived' : ''}</span><button className="btn ghost sm" onClick={() => dock.open('conversation', { sessionKey: `${f.provider}:${f.sessionId}`, title: `${data.team.name} · @${p.handle} (earlier)` })}>Open history</button></div>) : null}
  </div>;
}

function AddTeammate({ data, done }: { data: TeamSnapshot; done: () => void }) {
  const [provider, setProvider] = useState<Backend>('codex'), [mode, setMode] = useState<'new' | 'existing'>('new'), [sessionId, setSessionId] = useState(''), [role, setRole] = useState('Teammate');
  const [handle, setHandle] = useState(() => suggestHandle('agent', data.participants.filter(p => p.state !== 'removed').map(p => p.handle))), [model, setModel] = useState(''), [effort, setEffort] = useState(''), [perm, setPerm] = useState<PermissionDraft>(() => newDraft('codex', { policy: 'review' })), [trust, setTrust] = useState(false);
  const [sessions, setSessions] = useState<ManagedSession[]>([]), { busy, error, act } = useAct(), key = useRef(crypto.randomUUID());
  useEffect(() => { void managedApi.status().then(s => setSessions(s.sessions.filter(x => !x.archivedAt && x.projectId === data.team.projectId && !data.participants.some(p => p.sessionId === x.id && p.state !== 'removed')))).catch(() => undefined); }, [data.team.projectId, data.participants]);
  const existing = sessions.filter(s => s.provider === provider);
  const add = () => void act(async () => {
    const isolate = data.team.projectId && data.schedule.isolation === 'worktree' && ROLE_POLICY[perm.role] === 'workspace' ? { isolate: { team: data.team.id, handle: handle.trim() } } : {};
    const id = mode === 'existing' ? sessionId : (await managedApi.create({ idempotencyKey: key.current, provider, title: `${data.team.name} · ${role.trim() || handle}`, projectId: data.team.projectId, config: { ...configFrom(provider, { model: model.trim(), ...(effort ? { effort } : {}) }, perm), trustRuntime: true }, ...isolate })).id;
    const snap = await teamsApi.addParticipant(data.team.id, { sessionId: id, handle: handle.trim(), role: role.trim() });
    agentsQuery.refresh(); done(); return snap;
  });
  return <div className="managed-form team-inline-form">
    <div className="team-row-2"><label>Role<input value={role} maxLength={60} onChange={e => setRole(e.target.value)} /></label><label>Handle<input value={handle} maxLength={24} onChange={e => setHandle(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, ''))} /></label></div>
    <div className="team-row-2"><label>Runtime<select value={provider} onChange={e => { const next = e.target.value as Backend; setProvider(next); setModel(''); setEffort(''); setSessionId(''); setPerm(newDraft(next, { policy: ROLE_POLICY[perm.role] })); }}><RuntimeOptions providers={offeredRuntimes(TEAM_RUNTIMES)} /></select></label>
      <label>Conversation<select value={mode} onChange={e => { setMode(e.target.value as 'new' | 'existing'); setSessionId(existing[0]?.id ?? ''); }}><option value="new">New conversation</option><option value="existing" disabled={!existing.length}>Existing{existing.length ? '' : ' (none here)'}</option></select></label></div>
    <RuntimeLimit provider={provider} model={mode === 'existing' ? existing.find(s => s.id === sessionId)?.config.model ?? '' : model} access={mode === 'existing' ? existing.find(s => s.id === sessionId)?.config.access : perm.access} />
    {mode === 'existing' ? <label>Existing conversation<select value={sessionId} onChange={e => setSessionId(e.target.value)}>{existing.map(s => <option key={s.id} value={s.id}>{s.title} · {s.config.model}</option>)}</select></label> : <>
      <ModelControls provider={provider} model={model} effort={effort} approvals={perm.approvals} onModel={id => { setModel(id); setPerm(p => permForModel(provider, id, p)); }} onEffort={setEffort} />
      <PermissionsEditor key={`${provider}${provider === 'local' ? `:${perm.access}` : ''}`} provider={provider} value={perm} onChange={setPerm} compact />
      <label className="managed-check"><input type="checkbox" checked={trust} onChange={e => setTrust(e.target.checked)} /> I trust this AI tool and the team’s folder.</label></>}
    {error ? <div className="err" role="alert">{error}</div> : null}
    <div className="managed-actions"><button className="btn primary sm" disabled={busy || !handle || (mode === 'existing' ? !sessionId : !model.trim() || !trust)} onClick={add}>Add to team</button><button className="btn ghost sm" onClick={done}>Cancel</button></div>
    <ExternalLeadNote />
    <p className="faint">A new teammate gets a quoted copy of recent earlier messages with its first message. Nothing is sent now.</p>
  </div>;
}

// ------------------------------------------------------------------ Team Run

function RunBar({ data }: { data: TeamSnapshot }) {
  const run = data.team.run, open = run && ['running', 'paused', 'limit'].includes(run.state);
  const [scope, setScope] = useState<TeamRunScope>(run?.scope ?? DEFAULT_RUN_SCOPE), [setting, setSetting] = useState(false), { busy, error, act } = useAct(), key = useRef(crypto.randomUUID());
  useEffect(() => { if (run?.scope) setScope(run.scope); }, [run?.id, run?.state]); // eslint-disable-line react-hooks/exhaustive-deps
  const num = (k: keyof typeof RUN_SCOPE_BOUNDS, label: string) => <label>{label}<input type="number" min={RUN_SCOPE_BOUNDS[k][0]} max={RUN_SCOPE_BOUNDS[k][1]} value={scope[k]} onChange={e => setScope({ ...scope, [k]: Math.round(Number(e.target.value)) })} /></label>;
  const form = <div className="team-run-form">
    <div className="team-row-4">{num('maxTurns', 'Automatic replies (0 for no limit)')}{num('maxDepth', 'How far agents may pass work on')}{num('maxRounds', 'Tries per task')}</div>
    <label className="managed-check"><input type="checkbox" checked={scope.routing} onChange={e => setScope({ ...scope, routing: e.target.checked })} /> Teammates may hand off, request reviews and request changes without asking you each time</label>
    <label className="managed-check"><input type="checkbox" checked={scope.acceptProposals} onChange={e => setScope({ ...scope, acceptProposals: e.target.checked })} /> Tasks teammates propose join the board as to-do (otherwise they wait for your approval)</label>
    <label className="managed-check"><input type="checkbox" checked={scope.integrate !== false} onChange={e => setScope({ ...scope, integrate: e.target.checked })} /> Integrate approved worktree changes into the project without a click (a conflict always waits for you)</label>
  </div>;
  const summary = run ? `${turnsUsedText(run.turns, run.scope.maxTurns)} · up to ${data.schedule.parallel} at once · work passed on ${run.scope.maxDepth} deep at most · ${run.scope.maxRounds} tries per task · no time limit · ${run.scope.routing ? 'routing on' : 'routing asks you'}${data.schedule.isolation === 'worktree' ? ` · ${run.scope.integrate === false ? 'integration asks you' : 'integrates approved work'}` : ''}` : '';
  return <div className={`team-run ${open ? `r-${run!.state}` : ''}`}>
    <div className="team-run-line">
      <strong>{run?.mode === 'orchestrated' && open ? 'Orchestration run' : 'Team Run'}</strong>
      {open ? <span className={`team-run-state r-${run!.state}`}>{run!.state === 'limit' ? 'paused at a limit' : run!.state}</span> : <span className="faint" title="Tasks start only when you or a run start them">{run ? `last ${run.mode === 'orchestrated' ? 'orchestration' : 'run'} ${run.state}` : 'off'}</span>}
      {open ? <span className="faint team-run-scope" title={summary}>{run!.scope.maxTurns > 0 ? `${run!.turns} of ${run!.scope.maxTurns} replies used` : `${run!.turns} replies used · no limit`}</span> : null}
      <span className="grow" />
      {!open ? <button className="btn primary sm" disabled={busy} onClick={() => setSetting(!setting)}><CirclePlay size={13} /> Start Team Run</button> : null}
      {run?.state === 'running' ? <button className="btn sm" disabled={busy} onClick={() => void act(() => teamsApi.pauseRun(data.team.id))}><CirclePause size={13} /> Pause</button> : null}
      {run && ['paused', 'limit'].includes(run.state) ? <button className="btn primary sm" disabled={busy} onClick={() => run.mode === 'orchestrated' ? void act(() => teamsApi.resumeRun(data.team.id)) : setSetting(!setting)}><CirclePlay size={13} /> {run.mode === 'orchestrated' ? 'Resume' : 'Resume…'}</button> : null}
      {open ? <button className="btn ghost sm" disabled={busy} onClick={() => void act(() => teamsApi.stopRun(data.team.id))}><CircleStop size={13} /> Stop</button> : null}
    </div>
    {open && run!.reason ? <div className="team-run-reason">{run!.reason}</div> : null}
    {open ? <details className="team-run-details"><summary className="faint">Run limits</summary><p className="faint">{summary}</p></details> : null}
    {setting ? <>{form}<RunUsage data={data} /><div className="managed-actions">
      {!open ? <button className="btn primary sm" disabled={busy} onClick={() => void act(async () => { const r = await teamsApi.startRun(data.team.id, { key: key.current, scope }); key.current = crypto.randomUUID(); setSetting(false); return r; })}>Start within these limits</button>
        : <button className="btn primary sm" disabled={busy} onClick={() => void act(async () => { const r = await teamsApi.resumeRun(data.team.id, scope); setSetting(false); return r; })}>Resume within these limits</button>}
      <button className="btn ghost sm" onClick={() => setSetting(false)}>Cancel</button></div>
      <p className="faint">While it runs, every ready task (owner free, dependencies done and integrated) starts straight away, up to {data.schedule.parallel} teammates. Two teammates that edit the same folder take turns, but a Trusted reviewer, which has every tool, doesn’t wait for them. Teammates that edit in their own worktrees run side by side. Reaching a limit pauses the run, but never your own messages or the tasks you start. Quitting Lattice Aspect pauses it, and nothing resumes until you start it again.</p></> : null}
    {error ? <div className="err" role="alert">{error}</div> : null}
  </div>;
}

/**
 * Usage before a run (upgrade plan 3.5): one line per provider the teammates use, with its newest figure, the figure's
 * age and the pace estimate (usage-pace-view.ts), a plain note when a figure is at or over 80% or older than six hours,
 * and how to switch on a reading that is off. It never blocks the start, and it never says the run will fit.
 */
function RunUsage({ data }: { data: TeamSnapshot }) {
  const { data: history } = useUsageHistory();
  const lines = runUsageLines(data.participants.filter(p => p.state !== 'removed').map(p => p.provider), history, Date.now());
  if (!lines.length) return null;
  return <div className="team-run-usage" role="group" aria-label="Usage before this run">
    {lines.map(l => <div key={l.provider} className="team-run-usage-line">
      <span>{l.text}</span>
      {l.pace ? <span className="faint">{l.pace}</span> : null}
      {l.warn ? <span className="team-run-usage-warn" role="status">{l.warn}</span> : null}
      {l.switchOn ? <SwitchOn name={l.name} s={l.switchOn} /> : null}
    </div>)}
  </div>;
}

// ------------------------------------------------------------------ concurrency and worktrees

/** Who is in a turn now, what waits, and the team limit (adjustable at once; it applies to the next admissions). */
function Concurrency({ data }: { data: TeamSnapshot }) {
  const { busy, error, act } = useAct(), s = data.schedule;
  const set = (n: number) => void act(() => teamsApi.update(data.team.id, { parallel: Math.max(TEAM_PARALLEL.min, Math.min(TEAM_PARALLEL.max, n)) }));
  return <div className="team-concurrency" aria-label="Concurrency">
    <span className="team-concurrency-now"><strong>{s.working}</strong> of {s.parallel} working{s.queued ? <> · <strong>{s.queued}</strong> waiting</> : null}</span>
    <span className="team-concurrency-limit" title={`${s.isolation === 'worktree' ? 'Each editor has its own copy of the project.' : 'A shared folder: editors take turns.'}${s.slots ? ` Agents replying: ${s.slots.held} of ${s.slots.limit}.` : ''}`}>Teammates at once<button className="btn ghost sm" aria-label="Fewer teammates at once" disabled={busy || s.parallel <= TEAM_PARALLEL.min} onClick={() => set(s.parallel - 1)}><Minus size={11} /></button><span>{s.parallel}</span><button className="btn ghost sm" aria-label="More teammates at once" disabled={busy || s.parallel >= TEAM_PARALLEL.max} onClick={() => set(s.parallel + 1)}><Plus size={11} /></button></span>
    {s.isolation === 'worktree' ? null : <span className="faint">Shared folder: editors take turns</span>}
    {error ? <div className="err" role="alert">{error}</div> : null}
  </div>;
}

/** An editing teammate's own worktree: where it works and what it changed since its starting point. */
function WorkRoot({ p }: { p: TeamParticipantView }) {
  const w = p.workRoot!, ch = w.changes, [show, setShow] = useState(false);
  return <div className="team-card-wt" onClick={e => e.stopPropagation()}>
    <div className="team-card-wt-line" title={w.cwd}><GitBranch size={11} aria-hidden /><span>own worktree · {w.branch.split('/').pop()}</span>
      <span className="faint">{w.refresh ? (w.refresh.state === 'failed' ? 'update failed' : 'updating from the project…') : ch ? (ch.files.length ? `${ch.files.length} changed file${ch.files.length === 1 ? '' : 's'}` : 'no pending changes') : 'not scanned yet'}</span>
      {ch?.files.length ? <button className="btn ghost sm" aria-expanded={show} onClick={() => setShow(!show)}>{show ? 'Hide' : 'Changes'}</button> : null}</div>
    {show && ch ? <div className="team-card-wt-changes">{ch.files.map(f => <div key={f.path} className={`team-wt-file c-${f.status}`}><span>{f.status}</span><code>{f.path}</code>{f.adds !== undefined ? <span className="faint">+{f.adds} −{f.dels}</span> : f.binary ? <span className="faint">binary</span> : null}</div>)}
      {ch.diff ? <pre className="team-diff">{ch.diff}{ch.truncated ? '\n…' : ''}</pre> : null}</div> : null}
  </div>;
}

/** A done task's way into the project: pending, integrated (file outcomes), or a conflict that waits for your decision. */
function Integration({ data, t }: { data: TeamSnapshot; t: TeamTask }) {
  const ig = t.integration!, who = data.participants.find(p => p.id === ig.participantId), { busy, error, act } = useAct();
  const go = (input: Parameters<typeof teamsApi.integrate>[2]) => void act(() => teamsApi.integrate(data.team.id, t.id, input));
  const auto = data.team.run?.state === 'running' && data.team.run.scope.integrate !== false;
  const label = { pending: auto || ig.by === 'user' ? 'Integrating next' : 'Preparing its changes', review: 'Ready for your review', running: 'Integrating now', integrated: 'Integrated into the project', partial: 'Integrated · other changes wait for you', conflict: 'Conflicts with the project', nothing: 'Nothing to integrate', failed: 'Integration failed', skipped: 'Left in the worktree' }[ig.state];
  const m = ig.manifest?.entries ?? [], include = m.filter(e => !e.unsafe && e.decision === 'include').length, open = m.filter(e => !e.unsafe && e.decision === 'review').length, never = m.filter(e => e.unsafe).length;
  return <div className={`team-integration i-${ig.state}`}>
    <div className="team-integration-head"><GitMerge size={12} aria-hidden /><strong>{label}</strong><IssueChips refs={t.issues} compact />{who ? <AgentLabel handle={who.handle} slot={who.color} compact /> : null}<span className="faint">{who ? '' : "a former teammate's "}worktree ·{time(ig.at)}{ig.by ? ` · ${ig.by === 'user' ? 'you' : 'Team Run'}` : ''}</span></div>
    {ig.detail ? <div className="faint">{ig.detail}</div> : null}
    {m.length ? <div className="team-integration-sum"><span><Check size={11} aria-hidden /> {include} to include</span><span className={open ? 'attn' : ''}>? {open} to decide</span>{never ? <span>{never} never integrated</span> : null}</div> : null}
    {ig.files?.length ? <div className="team-integration-files">{ig.files.map(f => <div key={f.path} className={`team-wt-file o-${f.outcome}`}><span>{f.outcome.replace('-', ' ')}</span><code>{f.path}</code>{f.detail ? <span className="faint">{f.detail}</span> : null}</div>)}</div> : null}
    <div className="managed-actions">
      <button className="btn sm" title="Open the Changes inspector: every change, why it is there, its diff, and what goes into the project" onClick={() => dock.openChanges(data.team.id, t.id, ig.participantId)}><GitCompareArrows size={12} /> Inspect changes</button>
      {ig.state === 'review' && include && ig.manifest ? <button className="btn sm" disabled={busy} title="Integrate the changes marked Include (the task's own changes by default); unexpected ones stay in the worktree" onClick={() => go({ integrate: true, expect: ig.manifest!.id })}><GitMerge size={12} /> Integrate {include}</button> : null}
      {ig.state === 'conflict' ? <><button className="btn sm" disabled={busy} title="Integrate the other files; keep the project's version of each conflicting file" onClick={() => go({ decision: 'project' })}>Keep project version</button>
        <button className="btn sm" disabled={busy} title="Integrate everything, replacing each conflicting file with the teammate's version" onClick={() => go({ decision: 'agent' })}>Take @{who?.handle}'s version</button>
        <button className="btn sm" disabled={busy} title="Reopen the task for its owner: the project's current state is merged into its worktree with conflict markers to resolve" onClick={() => go({ sendBack: true })}>Send back to @{who?.handle}</button></> : null}
      {ig.state === 'failed' ? <button className="btn sm" disabled={busy} onClick={() => go({})}>Try again</button> : null}
      {['pending', 'review', 'conflict', 'failed'].includes(ig.state) ? <button className="btn ghost sm" disabled={busy} title="Leave these changes in the teammate's worktree; nothing is written to the project" onClick={() => go({ skip: true })}>Leave in worktree</button> : null}
    </div>
    {error ? <div className="err" role="alert">{error}</div> : null}
  </div>;
}

// ------------------------------------------------------------------ the board

const GROUPS: Array<{ id: string; label: string; statuses: TaskStatus[] }> = [
  { id: 'proposed', label: 'Proposals for you', statuses: ['proposed'] },
  { id: 'active', label: 'In progress and awaiting review', statuses: ['in-progress', 'review'] },
  { id: 'todo', label: 'To do', statuses: ['todo'] },
  { id: 'stopped', label: 'Blocked and paused', statuses: ['blocked', 'paused'] },
  { id: 'done', label: 'Done', statuses: ['done'] },
  { id: 'cancelled', label: 'Cancelled', statuses: ['cancelled'] },
];

function Board({ data }: { data: TeamSnapshot }) {
  const [adding, setAdding] = useState(false), [open, setOpen] = useState<string>(), [folded, setFolded] = useState<Record<string, boolean>>({ cancelled: true });
  const proposals = data.actions.filter(a => a.fate === 'proposed');
  return <section className="team-section team-board">
    <div className="team-section-head"><h4>Task board</h4><span className="faint">{data.tasks.filter(t => t.status === 'done').length}/{data.tasks.filter(t => t.status !== 'cancelled').length} done</span><span className="grow" /><button className="btn ghost sm" onClick={() => setAdding(!adding)}><Plus size={12} /> Task</button></div>
    {adding ? <TaskForm data={data} done={() => setAdding(false)} /> : null}
    {proposals.length ? <div className="team-group"><div className="team-group-head">Routing proposed by teammates</div>{proposals.map(a => <ProposedAction key={a.id} data={data} a={a} />)}</div> : null}
    {GROUPS.map(g => { const tasks = data.tasks.filter(t => g.statuses.includes(t.status)); if (!tasks.length) return null; return <div key={g.id} className="team-group">
      <button className="team-group-head" onClick={() => setFolded({ ...folded, [g.id]: !folded[g.id] })} aria-expanded={!folded[g.id]}>{folded[g.id] ? <ChevronRight size={12} /> : <ChevronDown size={12} />}{g.label} <span className="faint">{tasks.length}</span></button>
      {folded[g.id] ? null : tasks.map(t => <TaskRow key={t.id} data={data} t={t} open={open === t.id} toggle={() => { setOpen(open === t.id ? undefined : t.id); if (open !== t.id) useWorkspaces.getState().setTeamTask(data.team.id, t.id, t.ownerId); }} />)}
    </div>; })}
    {!data.tasks.length ? <p className="faint team-empty">No tasks yet. Add one, give it an owner and acceptance criteria, then start it yourself or start a Team Run.</p> : null}
  </section>;
}

function ProposedAction({ data, a }: { data: TeamSnapshot; a: ActionRecord }) {
  const { busy, error, act } = useAct(), by = data.participants.find(p => p.id === a.by);
  return <div className="team-proposal" style={identStyle(by?.color)}><span>{by ? <AgentLabel handle={by.handle} slot={by.color} role={by.role} provider={by.provider} /> : <strong>a former teammate</strong>} {describeAction(a.action as { action: string })}</span>
    <span className="managed-actions"><button className="btn sm" disabled={busy} onClick={() => void act(() => teamsApi.applyAction(data.team.id, a.id))}><Check size={12} /> Apply</button><button className="btn ghost sm" disabled={busy} onClick={() => void act(() => teamsApi.dismissAction(data.team.id, a.id))}>Dismiss</button></span>
    {error ? <div className="err" role="alert">{error}</div> : null}</div>;
}

function TaskRow({ data, t, open, toggle }: { data: TeamSnapshot; t: TeamTask; open: boolean; toggle: () => void }) {
  const owner = data.participants.find(p => p.id === t.ownerId), { busy, error, act } = useAct(), key = useRef(crypto.randomUUID());
  const deps = t.dependsOn.map(id => data.tasks.find(x => x.id === id)).filter((x): x is TeamTask => !!x);
  const by = t.provenance.by === 'agent' ? data.participants.find(p => p.id === t.provenance.participantId) : undefined;
  const patch = (p: Parameters<typeof teamsApi.updateTask>[2]) => void act(() => teamsApi.updateTask(data.team.id, t.id, p));
  const wait = data.waits?.[t.id];
  return <div className={`team-task st-${t.status}${open ? ' open' : ''}${wait ? ` w-${wait.kind}` : ''}`}>
    <button className="team-task-line" onClick={toggle} aria-expanded={open}>
      <span className="team-task-id">{T(t)}</span><span className={`team-kind k-${t.kind}`}>{t.kind}</span><span className="team-task-title">{t.title}</span>
      {owner ? <span className={`team-owner ${owner.provider}`} style={identStyle(owner.color)} title={`${owner.role} · ${PROVIDER[owner.provider]}`}><AgentMark slot={owner.color} />@{owner.handle}</span> : <span className="faint">no owner</span>}
      {deps.length ? <span className="faint">after {deps.map(T).join(', ')}</span> : null}
      {wait ? <span className={`team-wait w-${wait.kind}`} title={wait.text}><i aria-hidden />{TASK_WAIT_LABEL[wait.kind]}</span> : null}
      <span className={`team-task-status st-${t.status}`}>{TASK_STATUS_LABEL[t.status]}</span>
    </button>
    {t.issues?.length && !open ? <div className="team-task-issues"><IssueChips refs={t.issues} compact /></div> : null}
    {wait && !open && ['capacity', 'conflict', 'dependency', 'integration', 'approval', 'owner-busy', 'owner-blocked'].includes(wait.kind) ? <div className={`team-wait-line w-${wait.kind}`}>{wait.text}</div> : null}
    {open ? <div className="team-task-body">
      {by ? <p className="team-provenance"><AgentMark slot={by.color} /> Proposed by @{by.handle}{t.provenance.approvedBy ? `, accepted by ${t.provenance.approvedBy === 'user' ? 'you' : 'the Team Run'}` : ' · waits for your approval'} (its words)</p> : null}
      {t.issues?.length ? <div className="team-task-issue-row"><span className="faint">Issue{t.issues.length === 1 ? '' : 's'}</span> <IssueChips refs={t.issues} /></div> : null}
      {t.detail ? <p className="team-task-detail">{t.detail}</p> : null}
      {t.acceptance.length ? <ul className="team-criteria">{t.acceptance.map((c, i) => <li key={i}>{c}</li>)}</ul> : null}
      {wait ? <div className={`team-wait-line w-${wait.kind}`}>{TASK_WAIT_LABEL[wait.kind]}: {wait.text}</div> : null}
      {t.reason ? <div className="sw-warn-note">{t.reason}</div> : null}
      {t.integration ? <Integration data={data} t={t} /> : null}
      {t.result ? <div className="team-result"><span className="faint">Result from {t.result.by === 'user' ? 'you' : <Who data={data} id={t.result.by} />} · {time(t.result.at)}</span>{t.issues?.length ? <> <IssueChips refs={t.issues} compact /></> : null}<div>{t.result.summary}</div></div> : null}
      {t.feedback?.findings.length || t.feedback?.note ? <div className="team-feedback"><span className="faint">Review feedback from {t.feedback.by === 'user' ? 'you' : <Who data={data} id={t.feedback.by} />}</span>{t.feedback.note ? <div>{t.feedback.note}</div> : null}{t.feedback.findings.map((f, i) => <div key={i} className={`team-finding sev-${f.severity ?? 'info'}`}>[{f.severity ?? 'note'}] {f.file ? `${f.file}${f.line ? `:${f.line}` : ''} — ` : ''}{f.text}</div>)}</div> : null}
      {t.links.length ? <div className="team-links">{t.links.slice(-16).map((l, i) => l.path && (l.projectId ?? data.team.projectId) && (l.kind === 'file' || l.kind === 'change' || l.kind === 'finding') ? <button key={i} className={`team-link l-${l.kind}`} title={`${l.detail ?? ''}${l.projectId && l.projectId !== data.team.projectId ? ' · in the earlier project' : ''}`} onClick={() => dock.open('editor', { root: `project:${l.projectId ?? data.team.projectId}`, path: l.path! })}><FileText size={11} /> {l.kind === 'finding' ? `finding · ${l.path}` : l.path}</button> : <span key={i} className={`team-link l-${l.kind}`} title={l.detail}>{l.kind} · {l.label}{l.detail && l.kind === 'test' ? ` → ${l.detail}` : ''}</span>)}</div> : null}
      <div className="faint">Created {t.provenance.by === 'user' ? 'by you' : 'by a teammate'} {time(t.createdAt)}</div>
      <div className="managed-actions team-task-actions">
        {t.status === 'proposed' ? <><button className="btn sm" disabled={busy} onClick={() => patch({ status: 'todo' })}><Check size={12} /> Approve</button><button className="btn ghost sm" disabled={busy} onClick={() => patch({ status: 'cancelled' })}>Reject</button></> : null}
        {['todo', 'blocked', 'paused', 'review'].includes(t.status) && owner ? <button className="btn sm" disabled={busy || owner.state === 'paused'} title="Send this assignment now, outside any Team Run" onClick={() => void act(async () => { const r = await teamsApi.startTask(data.team.id, t.id, key.current); key.current = crypto.randomUUID(); return r; })}><CirclePlay size={12} /> Start now</button> : null}
        <label className="team-inline-select">Owner<select value={t.ownerId ?? ''} disabled={busy || ['in-progress'].includes(t.status)} onChange={e => patch({ owner: e.target.value || null })}><option value="">No owner</option>{data.participants.filter(p => p.state !== 'removed').map(p => <option key={p.id} value={p.id}>@{p.handle}</option>)}</select></label>
        <button className="btn ghost sm" title="Move up" disabled={busy} onClick={() => patch({ move: 'up' })}><ArrowUp size={12} /></button>
        <button className="btn ghost sm" title="Move down" disabled={busy} onClick={() => patch({ move: 'down' })}><ArrowDown size={12} /></button>
        {['todo', 'blocked', 'review', 'in-progress'].includes(t.status) ? <button className="btn ghost sm" disabled={busy} onClick={() => patch({ status: 'paused' })}><CirclePause size={12} /> Pause</button> : null}
        {['paused', 'blocked', 'done', 'review', 'cancelled'].includes(t.status) ? <button className="btn ghost sm" disabled={busy} onClick={() => patch({ status: 'todo' })}>{t.status === 'done' || t.status === 'cancelled' ? 'Reopen' : 'Back to to-do'}</button> : null}
        {t.status !== 'done' && t.status !== 'cancelled' && t.status !== 'proposed' ? <button className="btn ghost sm" disabled={busy} onClick={() => patch({ status: 'done' })}><Check size={12} /> Done</button> : null}
        {t.status !== 'cancelled' && t.status !== 'proposed' ? <button className="btn ghost sm" disabled={busy} onClick={() => patch({ status: 'cancelled' })}>Cancel task</button> : null}
        {moduleOn('issues') ? <button className="btn ghost sm" title="File an issue about this task (it is linked when the issue is filed; nothing starts)" onClick={() => fileFromTask({ teamId: data.team.id, taskId: t.id, number: t.number, title: t.title, teamName: data.team.name, ...(data.team.projectId ? { projectId: data.team.projectId } : {}) })}>File an issue…</button> : null}
      </div>
      {error ? <div className="err" role="alert">{error}</div> : null}
    </div> : null}
  </div>;
}

function TaskForm({ data, done }: { data: TeamSnapshot; done: () => void }) {
  const [title, setTitle] = useState(''), [detail, setDetail] = useState(''), [criteria, setCriteria] = useState(''), [kind, setKind] = useState<TaskKind>('implement'), [owner, setOwner] = useState(''), [deps, setDeps] = useState<string[]>([]);
  const { busy, error, act } = useAct(), key = useRef(crypto.randomUUID());
  useEffect(() => { key.current = crypto.randomUUID(); }, [title, detail, criteria, kind, owner, deps]);
  return <div className="managed-form team-inline-form">
    <label>Title<input value={title} maxLength={200} onChange={e => setTitle(e.target.value)} placeholder="What should be done" /></label>
    <label>Description · in your words<textarea rows={3} value={detail} maxLength={6000} onChange={e => setDetail(e.target.value)} /></label>
    <label>Acceptance criteria · one per line<textarea rows={3} value={criteria} onChange={e => setCriteria(e.target.value)} placeholder="multiply(3, 4) returns 12" /></label>
    <div className="team-row-2"><label>Kind<select value={kind} onChange={e => setKind(e.target.value as TaskKind)}>{TASK_KINDS.map(k => <option key={k} value={k}>{k}</option>)}</select></label>
      <label>Owner<select value={owner} onChange={e => setOwner(e.target.value)}><option value="">No owner yet</option>{data.participants.filter(p => p.state !== 'removed').map(p => <option key={p.id} value={p.id}>@{p.handle} · {p.role}</option>)}</select></label></div>
    {data.tasks.length ? <fieldset className="team-deps"><legend>Starts after</legend>{data.tasks.filter(t => t.status !== 'cancelled').map(t => <label key={t.id} className="managed-check"><input type="checkbox" checked={deps.includes(t.id)} onChange={e => setDeps(e.target.checked ? [...deps, t.id] : deps.filter(x => x !== t.id))} /> {T(t)} {t.title}</label>)}</fieldset> : null}
    {error ? <div className="err" role="alert">{error}</div> : null}
    <div className="managed-actions"><button className="btn primary sm" disabled={busy || !title.trim()} onClick={() => void act(async () => { const r = await teamsApi.createTask(data.team.id, { key: key.current, title: title.trim(), detail, acceptance: criteria.split('\n').map(s => s.trim()).filter(Boolean), kind, ...(owner ? { owner } : {}), dependsOn: deps }); done(); return r; })}>Add task</button><button className="btn ghost sm" onClick={done}>Cancel</button></div>
    <p className="faint">Adding a task sends nothing. Start it yourself, or let a Team Run assign it when its dependencies are done.</p>
  </div>;
}

// ------------------------------------------------------------------ artifacts, decisions, context, activity

function TeamActivityView({ teamId, visible }: { teamId: string; visible: boolean }) {
  const { data, error } = useTeam(teamId, visible);
  const [decision, setDecision] = useState(''), [ctxPath, setCtxPath] = useState(''), [ctxReason, setCtxReason] = useState(''), { busy, error: issue, act } = useAct(), key = useRef(crypto.randomUUID());
  if (!data) return <div className="managed-form">{error ? <div className="err" role="alert">{error}</div> : 'Loading team…'}</div>;
  const who = (id?: string) => !id ? null : id === 'user' ? 'you' : id === 'team-run' ? 'Team Run' : id === 'system' ? 'Lattice Aspect' : <Who data={data} id={id} />;
  const task = (id?: string) => { const t = id ? data.tasks.find(x => x.id === id) : undefined; return t ? T(t) : ''; };
  const artifacts = [...data.artifacts].reverse();
  return <div className="team-panel team-activity">
    <section className="team-section"><div className="team-section-head"><h4>Artifacts</h4><span className="faint">changes seen in replies, files and tests teammates reported, review findings</span></div>
      {artifacts.length ? <div className="team-artifacts">{artifacts.slice(0, 80).map((a, i) => <div key={i} className={`team-artifact a-${a.kind}${a.severity ? ` sev-${a.severity}` : ''}`}>
        <span className="team-artifact-kind">{a.kind}</span>
        {a.path && (a.projectId ?? data.team.projectId) ? <button className="team-link" title={a.projectId && a.projectId !== data.team.projectId ? 'In the earlier project' : undefined} onClick={() => dock.open('editor', { root: `project:${a.projectId ?? data.team.projectId}`, path: a.path! })}>{a.path}</button> : <span className="team-artifact-label">{a.label}</span>}
        <span className="faint">{a.detail ? `${a.detail} · ` : ''}{who(a.by)}{a.taskId ? ` · ${task(a.taskId)}` : ''} · {time(a.at)}</span>
      </div>)}</div> : <p className="faint">No results yet.</p>}
    </section>
    <section className="team-section"><div className="team-section-head"><h4>Decisions</h4><span className="faint">shared with every teammate in the team brief</span></div>
      {data.team.decisions.filter(d => !d.revokedAt).map(d => <div key={d.id} className="team-decision"><strong>D{d.number}</strong><span>{d.text}</span><button className="btn ghost sm" disabled={busy} onClick={() => void act(() => teamsApi.revokeDecision(teamId, d.id))}>Revoke</button></div>)}
      <div className="team-inline-add"><input value={decision} maxLength={1000} onChange={e => setDecision(e.target.value)} placeholder="Record a decision, e.g. Plain Node, no dependencies" aria-label="New decision" /><button className="btn sm" disabled={busy || !decision.trim()} onClick={() => void act(async () => { const r = await teamsApi.addDecision(teamId, { key: key.current, text: decision }); key.current = crypto.randomUUID(); setDecision(''); return r; })}>Record</button></div>
    </section>
    <section className="team-section"><div className="team-section-head"><h4>Shared context</h4><span className="faint">files every teammate reads</span></div>
      {data.team.context.refs.map((r, i) => <div key={i} className="team-decision"><strong>{r.kind}</strong><span>{r.path ?? r.id}{r.reason ? ` — ${r.reason}` : ''}</span><button className="btn ghost sm" disabled={busy} onClick={() => void act(() => teamsApi.setContext(teamId, data.team.context.refs.filter((_, j) => j !== i)))}>Remove</button></div>)}
      {data.team.projectId ? <div className="team-inline-add"><input value={ctxPath} onChange={e => setCtxPath(e.target.value)} placeholder="Project-relative file, e.g. arithmetic.js" aria-label="Context file" /><input value={ctxReason} maxLength={300} onChange={e => setCtxReason(e.target.value)} placeholder="Why it matters" aria-label="Why it matters" /><button className="btn sm" disabled={busy || !ctxPath.trim()} onClick={() => void act(async () => { const r = await teamsApi.setContext(teamId, [...data.team.context.refs, { kind: 'file', path: ctxPath.trim(), reason: ctxReason.trim() }]); setCtxPath(''); setCtxReason(''); return r; })}>Add file</button></div> : null}
    </section>
    {issue ? <div className="err" role="alert">{issue}</div> : null}
    <section className="team-section"><div className="team-section-head"><h4>Activity</h4><span className="faint">assignments, handoffs, replies, runs and your changes</span></div>
      <div className="team-timeline">{[...data.activity].reverse().slice(0, 150).map(a => {
        const row = <><time>{time(a.at)}</time><span className="team-event-by">{who(a.by)}</span><span>{a.text}</span></>;
        return a.roomId && a.seq
          ? <button key={a.id} type="button" className={`team-event opens e-${a.kind}`} title="Open the conversation" onClick={() => dock.open('shared-conversation', { roomId: a.roomId! })}>{row}</button>
          : <div key={a.id} className={`team-event e-${a.kind}`}>{row}</div>;
      })}</div>
    </section>
  </div>;
}
