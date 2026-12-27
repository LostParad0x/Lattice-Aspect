import { draftWrite, onQuitSave } from '../workspaces/save-on-quit';
import { FileIssueButton } from '../issues/MessageIssue';
import { CopyReply, ReplyMarkdown } from '../components/ReplyMarkdown';
import { offeredRuntimes } from '../modules';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowRight, Check, CircleCheck, CornerDownRight, Ellipsis, Eye, ListChecks, MessagesSquare, PanelRightOpen, Plus, SendHorizontal, ShieldCheck, UserRound, Users, X } from 'lucide-react';
import type { Backend, ManagedSession } from '@shared/unified';
import { OPEN_FLOOR, type RoomDelivery, type RoomMessage, type RoomParticipantView, type RoomSummary } from '@shared/rooms';
import { actionReplyText } from '@shared/live';
import { describeAction, extractActions, PARTICIPANT_STATE_LABEL, suggestHandle, TEAM_RUNTIMES, type ActionRecord, type TeamParticipantView, type TeamSnapshot } from '@shared/teams';
import { ApiError } from '../api';
import { managedApi, useManaged } from '../agents/managed-api';
import { ModelControls } from '../agents/ModelControls';
import { roomQuery, roomsApi, useRoom, type RoomDraft, type RoomsStorageStatus } from '../rooms/rooms-api';
import { performRoomsSqliteExport, RoomsReadOnlyAlert } from '../rooms/RoomsReadOnlyAlert';
import { forParticipant, groupTranscript, replyCounts, writingDeliveries, type TranscriptGroup } from '../rooms/transcript';
import { readTicks, RecipientTicks, sendTargets, sendWords, tickEveryone, tickOnly, toggleTick, type TickPerson, type Ticks } from '../rooms/RecipientTicks';
import { adopt, teamsApi, useTeam } from '../teams/teams-api';
import { AgentLabel, AgentMark, RuntimeOptions, identStyle } from '../teams/identity';
import { AgentPortrait } from '../components/AgentOrb';
import { callsigns } from '@shared/identity';
import { externalHandles } from '@shared/teams';
import { isWatcherSender, WATCHER_LABEL_RE } from '@shared/watchers';
import { configFrom, newDraft, PermissionsEditor, type PermissionDraft } from '../teams/permissions';
import { TeammatePermissions } from '../teams/TeammatePermissions';
import { ExternalLeadNote, permForModel, RuntimeLimit } from '../teams/runtime-limit';
import { ROLE_POLICY } from '@shared/access';
import { agentsQuery } from '../queries/shared';
import { useWs } from '../store';
import { dock } from '../workspaces/dock';
import { useWorkspaces } from '../workspaces/store';
import { useHostWorkspace } from '../workspaces/host';
import { listenCompose } from '../workspaces/compose';
import { openMenuAt, type MenuEntry } from '../workspaces/Menu';
import { ModelPicker } from '../agents/ModelPicker';
import { actionWords, briefOf } from '../agents/chat-view';
import { Folded } from '../components/Folded';
import type { PanelProps } from './types';
import { ConversationTabs } from './ConversationTabs';
import type { SideState } from './side-work';
import { AttachButton, AttachmentChips, MessageAttachments, useAttachments, useDropZone } from '../attachments/Attachments';
import { sameAttachments, withAttachments } from '../attachments/attachments-api';
import '../agents/managed.css';
import './shared-conversation.css';
import './team.css';

/** sides: each room's side panel choice, kept with the panel as a conversation panel keeps its own (ConversationTabs);
 * works: each room's work view choice likewise (slice 4). */
type Params = { roomId?: string; sides?: Record<string, SideState>; works?: Record<string, SideState> };
const PROVIDER: Record<Backend, string> = { claude: 'Claude', codex: 'Codex', antigravity: 'Gemini', grok: 'Grok', cursor: 'Cursor (removed)', opencode: 'OpenCode', local: 'Local' };
/** A teammate that has not answered yet, or could not: the only deliveries a chat shows (the owner, 2026-12-23). */
const STATE: Partial<Record<RoomDelivery['state'], string>> = { queued: 'is waiting', sending: 'is working', failed: 'couldn’t reply', held: 'is on hold', cancelled: 'was cancelled', unknown: 'may not have got this' };
const WAITS: Partial<Record<NonNullable<RoomDelivery['waitKind']>, string>> = { participant: 'is waiting for its turn', sequence: 'is waiting for its turn', capacity: 'is waiting for a free slot', conflict: 'is waiting for a file another agent is editing', paused: 'is paused', refresh: 'is updating' };
/** Open floor (2026-11-07): the choices offered for agent-to-agent turns per message. */
const FLOOR_LIMITS = [6, 12, 24, 48, 100];
/** Schema 1 rooms keep "Claude"/"Codex"; everyone else is their @handle. */
const nameOf = (p: Pick<RoomParticipantView, 'id' | 'handle'> | undefined) => !p ? 'a former participant' : (p.id === 'claude' || p.id === 'codex') && p.id === p.handle ? PROVIDER[p.id] : `@${p.handle}`;
const time = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export default function SharedConversationPanel({ params, setParams, visible }: PanelProps<Params>) {
  // In a team-bound workspace an empty conversation panel shows the team's main conversation.
  const teamId = useHostWorkspace((w) => w?.teamId);
  const { data: team } = useTeam(!params.roomId ? teamId : undefined, visible);
  const roomId = params.roomId ?? team?.team.conversations[0];
  return roomId ? <RoomTabs roomId={roomId} visible={visible} side={params.sides?.[roomId]} onSide={(side) => setParams({ sides: { ...params.sides, [roomId]: side } })} work={params.works?.[roomId]} onWork={(work) => setParams({ works: { ...params.works, [roomId]: work } })}><RoomView key={roomId} roomId={roomId} visible={visible} close={() => setParams({ roomId: undefined })} /></RoomTabs> : <RoomPicker open={(id) => setParams({ roomId: id })} />;
}

/** In the workspace frame, a team conversation shows its team's tasks and its agents' sources beside it (ConversationTabs). */
function RoomTabs({ roomId, visible, side, onSide, work, onWork, children }: { roomId: string; visible: boolean; side?: SideState; onSide: (s: SideState) => void; work?: SideState; onWork: (s: SideState) => void; children: React.ReactNode }) {
  const { data } = useRoom(roomId, visible);
  const { data: team } = useTeam(data?.room.teamId, visible);
  if (!document.documentElement.hasAttribute('data-frame')) return <>{children}</>;
  return <ConversationTabs team={team} people={data?.room.participants} visible={visible} side={side} onSide={onSide} work={work} onWork={onWork}>{children}</ConversationTabs>;
}

type Row = { key: string; handle: string; provider: Backend; mode: 'new' | 'existing'; sessionId: string; model: string; effort: string; perm: PermissionDraft };
const newRow = (provider: Backend, taken: string[]): Row => ({ key: crypto.randomUUID(), handle: suggestHandle(provider, taken), provider, mode: 'new', sessionId: '', model: '', effort: '', perm: newDraft(provider, { policy: 'workspace' }) });

function RoomPicker({ open }: { open: (roomId: string) => void }) {
  const ws = useWs();
  const [rooms, setRooms] = useState<RoomSummary[]>([]), [readOnly, setReadOnly] = useState<string | null>(null);
  const [storage, setStorage] = useState<RoomsStorageStatus | undefined>();
  const [exporting, setExporting] = useState(false), [exportError, setExportError] = useState(''), [exportSummary, setExportSummary] = useState('');
  const [sessions, setSessions] = useState<ManagedSession[]>([]), [error, setError] = useState('');
  const [title, setTitle] = useState('Shared conversation'), [project, setProject] = useState(''), [trust, setTrust] = useState(false), [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<Row[]>(() => { const a = newRow('claude', []); return [a, newRow('codex', [a.handle])]; });
  const key = useRef(crypto.randomUUID());
  const projects = useMemo(() => ws?.projects.filter(p => !!p.rootPath && !p.archived) ?? [], [ws?.projects]);
  // A changed form is a different request: never let a retried key bind earlier sessions or settings.
  useEffect(() => { key.current = crypto.randomUUID(); }, [title, project, rows]);
  useEffect(() => { if (!project && projects[0]) setProject(projects[0].id); }, [project, projects]);
  useEffect(() => {
    void roomsApi.list().then(r => { setRooms(r.rooms); setReadOnly(r.readOnly); setStorage(r.storage); }).catch(e => setError((e as Error).message));
    void managedApi.status().then(s => setSessions(s.sessions.filter(x => !x.archivedAt))).catch(e => setError((e as Error).message));
  }, []);
  const exportFromSqlite = async () => {
    setExporting(true); setExportError(''); setExportSummary('');
    try {
      const outcome = await performRoomsSqliteExport(() => roomsApi.exportSqlite());
      if (!outcome.ok) {
        setExportError(outcome.error);
        return;
      }
      setExportSummary(outcome.summary);
      try {
        const refreshed = await roomsApi.list();
        setRooms(refreshed.rooms);
        setReadOnly(refreshed.readOnly);
        setStorage(refreshed.storage ?? outcome.result.storage);
      } catch (e) {
        setReadOnly(outcome.result.readOnly);
        setStorage(outcome.result.storage);
        setError((e as Error).message);
      }
    } finally { setExporting(false); }
  };
  const update = (k: string, patch: Partial<Row>) => setRows(rs => rs.map(r => r.key === k ? { ...r, ...patch, ...(patch.provider && patch.provider !== r.provider ? { model: '', effort: '', sessionId: '', perm: newDraft(patch.provider, { policy: ROLE_POLICY[r.perm.role] }) } : {}) } : r));
  const handles = rows.map(r => r.handle);
  const ready = rows.length >= 2 && new Set(handles).size === handles.length && handles.every(h => /^[a-z][a-z0-9-]{0,23}$/.test(h)) && rows.every(r => r.mode === 'existing' ? !!r.sessionId : !!r.model.trim());
  const needsTrust = rows.some(r => r.mode === 'new');
  const create = async () => {
    setBusy(true); setError('');
    try {
      const ids: string[] = [];
      for (const r of rows) {
        if (r.mode === 'existing') { ids.push(r.sessionId); continue; }
        // Each new conversation keeps its own runtime, model, reasoning and policy; retries reuse the same key.
        ids.push((await managedApi.create({ idempotencyKey: `${key.current}:${r.key}`, provider: r.provider, title: `${title.trim()} · @${r.handle}`, projectId: project, config: { ...configFrom(r.provider, { model: r.model.trim(), ...(r.effort ? { effort: r.effort } : {}) }, r.perm), trustRuntime: true } })).id);
      }
      const snap = await roomsApi.create({ idempotencyKey: key.current, title: title.trim(), participants: rows.map((r, i) => ({ sessionId: ids[i]!, handle: r.handle })) });
      key.current = crypto.randomUUID(); agentsQuery.refresh(); open(snap.room.id);
    } catch (e) { setError((e as Error).message); } finally { setBusy(false); }
  };
  return <div className="managed-form">
    <h3>Shared conversations</h3>
    <p className="faint">One conversation with several agents in the same folder. Each keeps its own model, reasoning and permissions, and only gets the messages you address to it. For an objective, a task board and a Team Run, create a <button className="team-inline-link" onClick={() => dock.open('team', {})}>Team</button>.</p>
    <RoomsReadOnlyAlert readOnly={readOnly} storage={storage} exporting={exporting} exportError={exportError} exportSummary={exportSummary} onExport={() => void exportFromSqlite()} />
    {rooms.length ? <div className="room-list">{rooms.map(r => <button key={r.id} className="room-list-item" onClick={() => open(r.id)}>{r.teamId ? <Users size={14} /> : <MessagesSquare size={14} />}<span>{r.title} <span className="room-list-people">{r.participants.map(p => <AgentLabel key={p.id} handle={p.handle} slot={p.color} compact />)}</span></span><span className="faint">{r.busy ? 'working' : new Date(r.updatedAt).toLocaleString()}</span></button>)}</div> : <p className="faint">No shared conversations yet.</p>}
    <h4>New shared conversation</h4>
    <label>Name<input value={title} maxLength={160} onChange={e => setTitle(e.target.value)} /></label>
    <label>Work location · shared by every participant<select value={project} onChange={e => setProject(e.target.value)}>{projects.length ? null : <option value="">No project folders registered</option>}{projects.map(p => <option key={p.id} value={p.id}>{p.name} · {p.rootPath}</option>)}</select></label>
    <div className="room-agents">{rows.map((r, i) => {
      const existing = sessions.filter(s => s.provider === r.provider && s.projectId === project);
      return <fieldset key={r.key} className={`room-agent-setup ${r.provider}`} style={identStyle(i)}><legend><AgentLabel handle={r.handle || '…'} slot={i} compact /></legend>
        <div className="team-row-2"><label>Handle<input value={r.handle} maxLength={24} onChange={e => update(r.key, { handle: e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '') })} /></label><label>Runtime<select value={r.provider} onChange={e => update(r.key, { provider: e.target.value as Backend })}><RuntimeOptions providers={offeredRuntimes(TEAM_RUNTIMES)} /></select></label></div>
        <RuntimeLimit provider={r.provider} model={r.mode === 'existing' ? existing.find(s => s.id === r.sessionId)?.config.model ?? '' : r.model} access={r.mode === 'existing' ? existing.find(s => s.id === r.sessionId)?.config.access : r.perm.access} />
        <div className="room-mode" role="radiogroup" aria-label={`@${r.handle} conversation`}>
          <label className="managed-check"><input type="radio" checked={r.mode === 'new'} onChange={() => update(r.key, { mode: 'new' })} /> New conversation</label>
          <label className="managed-check"><input type="radio" checked={r.mode === 'existing'} disabled={!existing.length} onChange={() => update(r.key, { mode: 'existing', sessionId: r.sessionId || existing[0]?.id || '' })} /> Existing{existing.length ? '' : ' (none in this location)'}</label>
        </div>
        {r.mode === 'existing' ? <label>Conversation<select value={r.sessionId} onChange={e => update(r.key, { sessionId: e.target.value })}>{existing.map(s => <option key={s.id} value={s.id}>{s.title} · {s.config.model}{s.config.effort ? ` · ${s.config.effort}` : ''}</option>)}</select></label> : <>
          <ModelControls provider={r.provider} model={r.model} effort={r.effort} approvals={r.perm.approvals} onModel={id => update(r.key, { model: id, perm: permForModel(r.provider, id, r.perm) })} onEffort={effort => update(r.key, { effort })} />
          <PermissionsEditor key={`${r.key}:${r.provider}${r.provider === 'local' ? `:${r.perm.access}` : ''}`} provider={r.provider} value={r.perm} onChange={perm => update(r.key, { perm })} compact /></>}
        {rows.length > 2 ? <button className="btn ghost sm" onClick={() => setRows(rs => rs.filter(x => x.key !== r.key))}><X size={12} /> Remove</button> : null}
      </fieldset>;
    })}</div>
    <div className="managed-actions"><button className="btn ghost sm" disabled={rows.length >= 12} onClick={() => setRows(rs => [...rs, newRow('codex', rs.map(x => x.handle))])}><Plus size={12} /> Add participant</button></div>
    <ExternalLeadNote />
    {needsTrust ? <label className="managed-check"><input type="checkbox" checked={trust} onChange={e => setTrust(e.target.checked)} /> I trust these AI tools and the chosen folder. Apply each agent’s limits to its work.</label> : null}
    {error ? <div className="err" role="alert">{error}</div> : null}
    <div className="managed-actions"><button className="btn primary sm" disabled={busy || exporting || !!readOnly || !project || !title.trim() || !ready || needsTrust && !trust} onClick={() => void create()}>Create shared conversation</button></div>
    <p className="faint">Creating one starts no agent and sends no history. Each agent receives the newer messages, quoted, with your next message to it.</p>
  </div>;
}

/** A participant's model and reasoning, changed as in its own chat (agents/ModelPicker.tsx). */
function ParticipantModel({ p, roomId, visible, onIssue }: { p: RoomParticipantView; roomId: string; visible: boolean; onIssue: (message: string) => void }) {
  const { data } = useManaged(p.sessionId, visible);
  return data ? <ModelPicker session={data.session} onIssue={onIssue} onChanged={() => roomQuery(roomId).refresh()} /> : null;
}

function ParticipantRequests({ p, visible }: { p: RoomParticipantView; visible: boolean }) {
  const { data } = useManaged(p.sessionId, visible);
  const waiting = data?.requests.filter(r => r.state === 'pending').length ?? 0;
  if (!waiting || !data) return null;
  return <div className="managed-waiting room-request-banner" style={identStyle(p.color)}><ListChecks size={14} /><AgentLabel handle={p.handle} slot={p.color} role={p.role} provider={p.provider} /><span>has {waiting} request{waiting === 1 ? '' : 's'} waiting for you</span><button className="btn sm" onClick={() => dock.open('managed-requests', { sessionId: p.sessionId })}>Open requests</button></div>;
}

/** Project-relative paths in a reply (with a folder, like src/core/router.ts) open in the editor (2026-10-11). */
const PATH_RE = /(?<![\w/.:\\-])((?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]{1,6})(?![\w/])/g;
/** Task numbers (T3) open that task's changes, or the team's task board when it has none yet. */
const REF_RE = new RegExp(`${PATH_RE.source}|\\b(T\\d{1,4})\\b`, 'g');
function linkRefs(text: string, team: TeamSnapshot | undefined): React.ReactNode {
  const projectId = team?.team.projectId;
  if (!team) return text;
  const out: React.ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(REF_RE)) {
    const at = m.index ?? 0, path = m[1], ref = m[2];
    const task = ref ? team.tasks.find((t) => `T${t.number}` === ref) : undefined;
    if ((path && !projectId) || (ref && !task)) continue;
    if (at > last) out.push(text.slice(last, at));
    if (path) out.push(<button key={`${at}:${path}`} className="room-path" title={`Open ${path} in the editor`} onClick={() => dock.openFile(`project:${projectId}`, path)}>{path}</button>);
    else out.push(<button key={`${at}:${ref}`} className="room-path task" title={`${ref}: ${task!.title} (${task!.status})`} onClick={() => (task!.integration || task!.integrationHistory?.length ? dock.openChanges(team.team.id, task!.id, task!.ownerId) : dock.open('team', { teamId: team.team.id, view: 'tasks' }))}>{ref}</button>);
    last = at + m[0].length;
  }
  if (!out.length) return text;
  if (last < text.length) out.push(text.slice(last));
  return out;
}

/** A teammate's reply: its prose, and what it reported with it (a task completed, a review asked for). */
function Reply({ m, team, roomId }: { m: RoomMessage; team?: TeamSnapshot; roomId: string }) {
  const found = useMemo(() => extractActions(m.text), [m.text]);
  const records = team?.actions.filter(a => a.roomId === roomId && a.seq === m.seq) ?? [];
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  // its prose as formatting (2026-11-23, components/ReplyMarkdown.tsx), task numbers and project paths still the app's links
  const refs = useCallback((s: string) => linkRefs(s, team), [team]);
  const decide = (a: ActionRecord, apply: boolean) => { setBusy(true); setError(''); void (apply ? teamsApi.applyAction(team!.team.id, a.id) : teamsApi.dismissAction(team!.team.id, a.id)).then(adopt).catch(e => setError((e as Error).message)).finally(() => setBusy(false)); };
  return <>
    <Folded text={found.found ? found.prose : m.text}><ReplyMarkdown text={found.found ? found.prose : m.text} mapText={refs} /></Folded>
    {found.found && (records.length || team && found.error || error) ? <div className="team-actions-card" aria-label="Reported actions">
      {records.map(a => { const act = a.action as { action: string; task?: unknown }, task = typeof act.task === 'string' && team ? team.tasks.find(t => `T${t.number}` === act.task) : undefined, open = act.action === 'complete' && task && (task.integration || task.integrationHistory?.length) ? task : undefined;
        return <div key={a.id} className={`team-action f-${a.fate}`}>
          {a.fate === 'applied' ? <Check size={13} className="team-action-ok" aria-hidden /> : <span className="team-action-fate">{a.fate === 'proposed' ? 'Waits for you' : 'Not done'}</span>}
          <span>{actionWords(act) ?? describeAction(act)}{a.reason && a.fate !== 'applied' ? ` · ${a.reason}` : ''}</span>
          {open ? <button className="btn ghost sm team-action-inspect" title="What changed, why, and what goes into the project" onClick={() => dock.openChanges(team!.team.id, open.id, open.ownerId)}>View changes</button> : null}
          {a.fate === 'proposed' ? <span className="managed-actions"><button className="btn sm" disabled={busy} onClick={() => decide(a, true)}>Apply</button><button className="btn ghost sm" disabled={busy} onClick={() => decide(a, false)}>Dismiss</button></span> : null}
        </div>; })}
      {!records.length && team && found.error ? <div className="team-action f-invalid"><span className="team-action-fate">Not done</span><span>Its task update couldn’t be read.</span></div> : null}
      {error ? <div className="err" role="alert">{error}</div> : null}
    </div> : null}
  </>;
}

/** One participant's reply: who, what they said and what they did. replyingTo: another participant it answered. pending:
 * the teammates still reading or answering it. */
function ReplyCard({ m, author, mate, team, roomId, flash, callsign, replyingTo, pending }: { m: RoomMessage; author?: RoomParticipantView; mate?: TeamParticipantView; team?: TeamSnapshot; roomId: string; flash: boolean; callsign?: string; replyingTo?: string; pending?: React.ReactNode }) {
  return <article id={`room-msg-${roomId}-${m.seq}`} className={`managed-message room-reply ${author?.provider ?? ''}${flash ? ' flash' : ''}`} style={identStyle(author?.color)} aria-label={`Reply from ${nameOf(author)}`}>
    {author ? <span className="room-tile orb" aria-hidden><AgentPortrait slot={author.color} size={34} /></span> : <span className="room-tile you" aria-hidden><UserRound size={14} /></span>}
    <div className="room-msg-body">
    <header className="room-reply-head">
      {author ? <AgentLabel handle={author.handle} name={callsign} slot={author.color} role={author.role ?? mate?.role} /> : <span className="faint">a former participant</span>}
      {replyingTo ? <span className="faint room-replying-to"><CornerDownRight size={11} aria-hidden /> {replyingTo}</span> : null}
      {m.outcome && m.outcome !== 'finished' ? <span className={`room-outcome o-${m.outcome}`}>{m.outcome === 'interrupted' ? 'stopped' : 'did not finish'}</span> : null}
      <span className="grow" />
      <CopyReply text={m.text} />
      <FileIssueButton message={{ conversationKind: 'room', conversationId: roomId, seq: m.seq, label: team ? `${team.team.name}'s conversation` : 'a shared conversation', who: author ? `@${author.handle}` : 'a former participant', text: m.text, ...(team?.team.projectId ? { projectId: team.team.projectId } : {}) }} />
      <time>{time(m.at)}</time>
    </header>
    <Reply m={m} team={team} roomId={roomId} />
    {pending}
    </div>
  </article>;
}

/**
 * A participant's reply while it is being written (package A, 2026-11-12): its turn's text as its conversation receives it
 * (the page's stream, provisional events included), joined as the room will post it (shared/live.ts actionReplyText). The
 * settled reply replaces it when the turn ends, as the room posts it; until the first words it shows nothing (the delivery's
 * chip says it is working).
 */
function LiveReply({ d, author, callsign, visible }: { d: RoomDelivery; author?: RoomParticipantView; callsign?: string; visible: boolean }) {
  const { data } = useManaged(d.sessionId, visible);
  const text = useMemo(() => (d.actionId && data ? actionReplyText(data.live?.length ? [...data.events, ...data.live] : data.events, d.actionId) : ''), [d.actionId, data]);
  if (!text.trim()) return null;
  return <article className={`managed-message room-reply room-live ${author?.provider ?? ''}`} style={identStyle(author?.color)} aria-label={`${nameOf(author)} is replying`} aria-live="off">
    {author ? <span className="room-tile orb" aria-hidden><AgentPortrait slot={author.color} size={34} /></span> : <span className="room-tile you" aria-hidden><UserRound size={14} /></span>}
    <div className="room-msg-body">
      <header className="room-reply-head">{author ? <AgentLabel handle={author.handle} name={callsign} slot={author.color} role={author.role} /> : <span className="faint">a former participant</span>}<span className="faint room-live-note">writing…</span><span className="grow" /></header>
      <ReplyMarkdown text={text} className="managed-message-text" />
    </div>
  </article>;
}

function RoomView({ roomId, visible, close }: { roomId: string; visible: boolean; close: () => void }) {
  const { data, error } = useRoom(roomId, visible);
  const { data: team } = useTeam(data?.room.teamId, visible);
  const [text, setText] = useState(''), [draft, setDraft] = useState<RoomDraft>(), [conflict, setConflict] = useState<RoomDraft>();
  const [ticks, setTicks] = useState<Ticks>({}), [issue, setIssue] = useState(''), [busy, setBusy] = useState(false), [permissions, setPermissions] = useState<string>();
  const [filter, setFilter] = useState<string>(), [flash, setFlash] = useState<number>();
  const attempt = useRef<string | undefined>(undefined), transcript = useRef<HTMLDivElement>(null), loaded = useRef(false), timer = useRef<number | undefined>(undefined), saves = useRef(0), box = useRef<HTMLTextAreaElement>(null);
  const [roster, setRoster] = useState(false);
  // Attachments (2026-11-07): the paperclip, a drop on the composer or a pasted image; every addressed agent receives them
  const att = useAttachments('room', roomId, visible), attemptAtt = useRef<string[]>([]);
  const drop = useDropZone(att.add, busy);
  // the Build workspace's contextual actions (Request changes, Explain) put their text here as a draft; nothing is sent
  const composeRef = useRef<(text: string, to?: string) => void>(() => undefined);
  useEffect(() => listenCompose((req) => { if (!visible) return false; composeRef.current(req.text, req.to); return true; }), [visible]);
  useEffect(() => { if (data && !loaded.current) { loaded.current = true; setText(data.draft.text); setDraft(data.draft); } }, [data]);
  useEffect(() => { const el = transcript.current; if (el && !flash) el.scrollTop = el.scrollHeight; }, [data?.messages.length, filter]); // eslint-disable-line react-hooks/exhaustive-deps
  // a reply being written grows the column (package A): the end stays in view while the reader is there, and only then
  const column = useRef<HTMLDivElement>(null), atEnd = useRef(true);
  useEffect(() => {
    const el = column.current, box = transcript.current;
    if (!el || !box || typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(() => { if (atEnd.current) box.scrollTop = box.scrollHeight; });
    watch.observe(el);
    return () => watch.disconnect();
  }, [data !== undefined]); // eslint-disable-line react-hooks/exhaustive-deps
  const pendingText = useRef<string | undefined>(undefined), baseDraft = useRef(draft);
  baseDraft.current = draft;
  const flushRoomDraft = useCallback((chosen?: RoomDraft) => {
    window.clearTimeout(timer.current);
    const next = pendingText.current;
    if (next === undefined) return;
    pendingText.current = undefined;
    const n = saves.current;
    return draftWrite('room:' + roomId, async () => {
      const base = chosen ?? baseDraft.current;
      if (n !== saves.current || !base) return;
      try {
        const saved = await roomsApi.putDraft(roomId, { text: next, version: base.version });
        if (n === saves.current) { baseDraft.current = saved; setDraft(saved); setConflict(undefined); }
      } catch (e) {
        if (n !== saves.current) return;
        const current = e instanceof ApiError ? e.payload?.current as RoomDraft | undefined : undefined;
        if (current) setConflict(current);
        else setIssue((e as Error).message);
      }
    });
  }, [roomId]);
  useEffect(() => onQuitSave(flushRoomDraft), [flushRoomDraft]);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  const groups = useMemo(() => groupTranscript(data?.messages ?? []), [data?.messages]);
  const counts = useMemo(() => replyCounts(data?.messages ?? []), [data?.messages]);
  if (!data) return <div className="managed-form">{error ? <div className="err" role="alert">{error}</div> : 'Loading shared conversation…'}<button className="btn ghost sm" onClick={close}>All conversations</button></div>;
  const { room, participants, messages, deliveries } = data;
  const active = participants.filter(p => !p.removedAt), byId = new Map(participants.map(p => [p.id, p]));
  // in the conversation, agents go by their crew callsign (Orion, Kepler; a second on one runtime is Orion 2), or their runtime without the crew
  const calls = callsigns(participants), callOf = (p: RoomParticipantView | undefined) => (p ? calls.get(p.id) ?? nameOf(p) : nameOf(p));
  const mateOf = (id: string) => team?.participants.find(x => x.id === id);
  // Open floor (2026-11-07): a message to everyone here reaches each of them, and each decides whether to reply.
  const open = (room.floor ?? 'open') === 'open', floorLimit = room.openTurns ?? OPEN_FLOOR.defaultTurns;
  // Tick boxes in place of @ (the owner, 2026-11-13; rooms/RecipientTicks.tsx): every agent starts ticked, and with all of them
  // ticked a message goes as one with nothing chosen did (on an addressed floor the room's defaults start ticked instead).
  // Unticking narrows it to the ticked agents, who answer. The text goes as written: an @handle in it addresses nobody.
  // The team's external Orchestrator (Aura, through the MCP gateway) is not a room participant: it has a box of its own.
  const external = team?.team.orchestrator?.external, externalId = external && externalHandles().includes(external.id) ? external.id : undefined;
  const orchestrator = external && externalId ? { id: externalId, name: external.name, platform: external.platform } : undefined;
  // the team's Watcher (2026-11-23) has no box: it is woken by its own settings, never by a message here (its Open button
  // in the Team panel reaches its own conversation)
  const watcherId = team?.team.watcher?.participantId;
  const people: TickPerson[] = active.filter(p => p.id !== watcherId).map(p => ({ id: p.id, handle: p.handle, name: callOf(p), role: p.role ?? mateOf(p.id)?.role, slot: p.color, paused: p.paused }));
  const ticked = readTicks(people, ticks, { open, defaults: room.defaultRecipients, external: externalId });
  const words = sendWords(ticked, people, open, orchestrator);
  const retick = (next: Ticks) => { attempt.current = undefined; setTicks(next); };
  // A previous edit must never be replayed over an explicit conflict choice or a send.
  const cancelPending = () => {
    window.clearTimeout(timer.current);
    pendingText.current = undefined;
    saves.current++;

  };
  const keepMine = (other: RoomDraft) => {
    cancelPending();

    pendingText.current = text;
    void flushRoomDraft(other);
  };
  const save = (next: string) => {
    window.clearTimeout(timer.current);
    pendingText.current = next;
    timer.current = window.setTimeout(() => void flushRoomDraft(), 500);
  };
  composeRef.current = (add: string, to?: string) => {
    const next = text.trim() ? `${text.replace(/\s+$/, '')}\n${add}` : add;
    // a request for one teammate (the inspector's Request changes) ticks that teammate alone
    const only = to ? tickOnly(people, to) : undefined;
    if (only) setTicks(only);
    attempt.current = undefined; setText(next); save(next);
    requestAnimationFrame(() => { const el = box.current; if (el) { el.focus(); el.setSelectionRange(next.length, next.length); } });
  };
  const send = async () => {
    if (!text.trim() || ticked.nobody || att.uploading) return;
    setBusy(true); setIssue('');
    // a kept retry names exactly the attachments it was first sent with; changed chips make it a new message
    if (attempt.current && !sameAttachments(attemptAtt.current, att.ids)) attempt.current = undefined;
    attempt.current ??= crypto.randomUUID(); attemptAtt.current = att.ids;
    try {
      cancelPending();
      const saved = draft ? await roomsApi.putDraft(roomId, { text, version: draft.version }).catch(() => undefined) : undefined;
      // Without a saved version, the server still clears a draft that holds exactly this text.
      const snap = await roomsApi.send(roomId, withAttachments({ idempotencyKey: attempt.current, text, literal: true as const, ...sendTargets(ticked, open, externalId), ...(saved ? { draftVersion: saved.version } : { clearDraft: true as const }) }, att.ids));
      attempt.current = undefined; setText(''); setDraft(snap.draft); roomQuery(roomId).set(snap); void att.refresh();
    } catch (e) { setIssue((e as Error).message); } finally { setBusy(false); }
  };
  const byMessage = (m: RoomMessage) => deliveries.filter(d => d.messageSeq === m.seq);
  // Filtering to one participant also selects it in the team, so panels that follow the team show it too.
  const pick = (id: string | undefined) => { setFilter(id); if (room.teamId) useWorkspaces.getState().setTeamFocus(room.teamId, id); };
  const jump = (id: string) => {
    const last = [...messages].reverse().find(m => m.author === id); if (!last) return;
    if (filter && filter !== id) pick(id);
    setFlash(last.seq);
    requestAnimationFrame(() => document.getElementById(`room-msg-${roomId}-${last.seq}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }));
    window.setTimeout(() => setFlash(undefined), 1600);
  };
  const shown = filter ? forParticipant(groups, filter) : groups;
  const chip = (d: RoomDelivery) => { const p = byId.get(d.participantId); return <span key={d.id} className={`room-delivery ${d.state}${d.state === 'queued' && d.waitKind ? ` w-${d.waitKind}` : ''}`} style={identStyle(p?.color)} title={d.error ?? d.waiting}>
    <AgentMark slot={p?.color} />{callOf(p)} {(d.state === 'queued' && d.waitKind && WAITS[d.waitKind]) || STATE[d.state]}{d.error ? `: ${d.error}` : ''}
    {['queued', 'sending'].includes(d.state) ? <button className="btn ghost sm" onClick={() => void roomsApi.cancel(roomId, d.id).then(s => roomQuery(roomId).set(s)).catch(e => setIssue((e as Error).message))}>{d.state === 'queued' ? 'Cancel' : 'Stop'}</button> : null}
  </span>; };
  /** The deliveries of a message still open or gone wrong; one that was answered, or needed no answer, says nothing. */
  const openOf = (m: RoomMessage) => byMessage(m).filter(d => d.state !== 'finished' && !d.passed);
  // the queue on one line (2026-11-09): a turn in progress keeps its own chip and Stop; those waiting for a turn fold into
  // one count that opens to the same rows, each with its Cancel
  const line = (list: RoomDelivery[]) => {
    const queued = list.filter(d => d.state === 'queued');
    if (queued.length < 2) return list.map(chip);
    return <>{list.filter(d => d.state !== 'queued').map(chip)}<details className="room-queue"><summary>{queued.length} waiting for their turn</summary><div className="room-queue-rows">{queued.map(chip)}</div></details></>;
  };
  const renderGroup = (g: TranscriptGroup) => {
    if (g.notice) return <div key={g.key} className="managed-message notice room-notice" id={`room-msg-${roomId}-${g.notice.seq}`}><span className="room-notice-by">Lattice Aspect</span><span className="room-notice-text">{g.notice.text}</span><time>{time(g.notice.at)}</time></div>;
    const reply = (m: RoomMessage) => {
      // open floor: whom a reply answered when that was another participant, and who is still on it
      const answered = m.replyTo !== undefined && m.replyTo !== g.request?.seq ? messages.find(x => x.seq === m.replyTo) : undefined, pending = openOf(m);
      return <ReplyCard key={m.seq} m={m} author={byId.get(m.author)} callsign={calls.get(m.author)} mate={mateOf(m.author)} team={team} roomId={roomId} flash={flash === m.seq}
        replyingTo={answered ? `to ${callOf(byId.get(answered.author))}` : undefined} pending={pending.length ? <div className="room-deliveries">{line(pending)}</div> : undefined} />;
    };
    if (!g.request) return <div key={g.key} className="room-group orphan"><div className="room-orphan-note faint">Reply to an earlier message</div>{g.replies.map(reply)}</div>;
    const m = g.request, to = (m.recipients ?? []).map(id => byId.get(id)), chips = openOf(m), user = m.author === 'user';
    // said only when it went to some of them: a message to everyone needs no list of names
    const toSome = !user || !!m.externalMentions?.length || !people.every(p => m.recipients?.includes(p.id));
    // Aura or Nova through the MCP gateway: their own name, and their text without the label the agents read
    // the team's Watcher (2026-11-23): a notice the app wrote, shown as the Watcher's, without the label the agents read
    const watch = user && isWatcherSender(m.sender?.id) ? m.sender : undefined;
    const ext = user && !watch ? m.sender : undefined, shown = watch ? m.text.replace(WATCHER_LABEL_RE, '') : ext ? m.text.replace(/^\[[^\]\n]{1,80}, via MCP\] /, '') : user ? m.text : briefOf(m.text);
    // replies being written now (package A): a turn of this message, or of a reply in this group (the open floor)
    const writing = writingDeliveries(deliveries, g, filter);
    return <section key={g.key} className={`room-group${user ? ' from-user' : ' from-system'}${ext ? ' from-external' : ''}${watch ? ' from-watcher' : ''}`} aria-label={`${watch ? `Watcher notice from ${watch.name}` : ext ? `Message from ${ext.name}` : user ? 'Your message' : 'Assignment'} and its replies`}>
      <div id={`room-msg-${roomId}-${m.seq}`} className={`managed-message room-request ${user ? 'user' : 'assignment'}`}>
        <span className="room-tile you" aria-hidden>{watch ? <Eye size={15} /> : ext ? <span className="room-ext-initial">{ext.name.slice(0, 1).toUpperCase()}</span> : user ? <UserRound size={15} /> : <ListChecks size={15} />}</span>
        <div className="room-msg-body">
        <div className="room-request-meta">
          {watch ? <span className="room-you room-watch">{watch.name}</span> : ext ? <span className="room-you room-ext">{ext.name}</span> : user ? <span className="room-you"><UserRound size={12} aria-hidden />You</span> : <span className="room-assignment-kicker">Task</span>}
          {toSome ? <><span className="room-arrow" aria-hidden>→</span>
          <span className="room-to">{to.map((p, i) => p ? <AgentLabel key={p.id} handle={p.handle} name={calls.get(p.id)} slot={p.color} compact /> : <span key={i} className="faint">a former participant</span>)}{(m.externalMentions ?? []).map(name => <span key={name}>@{name}</span>)}</span></> : null}
          <span className="grow" /><FileIssueButton message={{ conversationKind: 'room', conversationId: roomId, seq: m.seq, label: team ? `${team.team.name}'s conversation` : 'a shared conversation', who: watch ? `Watcher ${watch.name}` : ext ? ext.name : user ? 'You' : 'Lattice Aspect', text: shown, ...(team?.team.projectId ? { projectId: team.team.projectId } : {}) }} /><time>{time(m.at)}</time>
        </div>
        <Folded text={shown} short={!user}>{linkRefs(shown, team)}</Folded>
        {m.attachments?.length ? <MessageAttachments value={{ kind: 'room', conversationId: roomId, files: m.attachments }} /> : null}
        {chips.length ? <div className="room-deliveries">{line(chips)}</div> : null}
        </div>
      </div>
      {g.replies.length || writing.length ? <div className="room-replies" aria-label={`${g.replies.length} repl${g.replies.length === 1 ? 'y' : 'ies'}`}>
        {g.replies.map(reply)}
        {writing.map(d => <LiveReply key={`live:${d.id}`} d={d} author={byId.get(d.participantId)} callsign={calls.get(d.participantId)} visible={visible} />)}
      </div> : null}
    </section>;
  };
  const setFloor = (input: { floor?: 'open' | 'addressed'; openTurns?: number }) => void roomsApi.setFloor(roomId, input).then(s => roomQuery(roomId).set(s)).catch(err => setIssue((err as Error).message));
  const setOrdering = (ordering: 'parallel' | 'sequential') => void roomsApi.setOrdering(roomId, ordering).then(s => roomQuery(roomId).set(s)).catch(err => setIssue((err as Error).message));
  const inTurn = room.ordering === 'sequential';
  const roomMenu = (): MenuEntry[] => [
    { heading: 'Who hears a message' },
    { id: 'open', label: 'Everyone, and each decides whether to reply', checked: open, onSelect: () => setFloor({ floor: 'open' }) },
    { id: 'addressed', label: 'Only the agents you tick', checked: !open, onSelect: () => setFloor({ floor: 'addressed' }) },
    { heading: 'Replies' },
    { id: 'parallel', label: 'All at the same time', checked: !inTurn, onSelect: () => setOrdering('parallel') },
    { id: 'sequential', label: 'One after another, each seeing the last', checked: inTurn, onSelect: () => setOrdering('sequential') },
    { id: 'limit', label: 'Replies between agents, per message', hint: String(floorLimit), items: FLOOR_LIMITS.map(n => ({ id: `limit-${n}`, label: String(n), checked: floorLimit === n, onSelect: () => setFloor({ openTurns: n }) })) },
    'separator',
    ...(team ? [{ id: 'team', label: 'Team panel', onSelect: () => dock.open('team', { teamId: team.team.id }) }] : []),
    { id: 'all', label: 'All conversations', onSelect: close },
  ];
  const reviews = team ? team.tasks.filter(t => ['review', 'partial', 'conflict'].includes(t.integration?.state ?? '')) : [];
  return <div className={`managed-conversation sw-fill shared-room${roster ? ' roster-open' : ''}`}>
    <header className="managed-header room-title-head">
      <div className="room-title">
        <h2><MessagesSquare size={15} aria-hidden /><span>{room.title}</span></h2>
        <p title={room.cwd}>{team ? team.team.objective || team.team.name : 'Shared conversation'}</p>
      </div>
      <span className="grow" />
      <button className={`btn ghost sm room-roster-toggle${roster ? ' on' : ''}`} aria-pressed={roster} title="The agents here: their models, permissions and own chats" aria-label={`Agents, ${active.length}`} onClick={() => setRoster(!roster)}><Users size={13} /> {active.length}</button>
      <button className="btn ghost sm room-more" aria-label="Conversation settings" title="Conversation settings" aria-haspopup="menu" onClick={(e) => openMenuAt(e.currentTarget, roomMenu(), 'Conversation settings')}><Ellipsis size={15} aria-hidden /></button></header>
    {permissions ? (() => { const p = participants.find(x => x.id === permissions); return p ? <TeammatePermissions sessionId={p.sessionId} handle={p.handle} roomId={roomId} {...(team ? { team, participant: mateOf(p.id) } : {})} done={() => setPermissions(undefined)} /> : null; })() : null}
    {active.map(p => <ParticipantRequests key={p.id} p={p} visible={visible} />)}
    {error ? <div className="sw-warn-note">Connection unavailable: {error}</div> : null}
    <div className="room-body">
      <nav className="room-roster" aria-label="Participants: show one, or jump to its latest reply">
        <button className={`room-roster-all${!filter ? ' on' : ''}`} aria-pressed={!filter} onClick={() => pick(undefined)}><Users size={12} aria-hidden /> Everyone</button>
        {active.map(p => { const tp = mateOf(p.id); return <div key={p.id} className={`room-roster-item ${p.provider}${filter === p.id ? ' on' : ''}`} style={identStyle(p.color)} title={tp?.detail}>
          <button className="room-roster-pick" aria-pressed={filter === p.id} onClick={() => pick(filter === p.id ? undefined : p.id)}>
            <AgentLabel handle={p.handle} name={calls.get(p.id)} slot={p.color} role={p.role} />
            <span className="room-roster-line">{tp ? <span className={`team-state s-${tp.state}`}><i aria-hidden />{PARTICIPANT_STATE_LABEL[tp.state]}</span> : <span className="faint">{p.execution.replaceAll('-', ' ')}</span>}{p.available ? null : <span className="faint">unavailable</span>}{p.paused ? <span className="faint">paused</span> : null}</span>
          </button>
          <span className="room-roster-tools">
            <button className="btn ghost sm" aria-label={`Jump to ${nameOf(p)}'s latest reply`} title="Jump to its latest reply" disabled={!counts.get(p.id)} onClick={() => jump(p.id)}><ArrowDownToLine size={12} /></button>
            {roster ? <ParticipantModel p={p} roomId={roomId} visible={visible} onIssue={setIssue} /> : null}
            <button className="btn ghost sm" aria-label={`${nameOf(p)}: permissions`} title="Permissions: what it can read, write and reach. Changes apply from its next reply." aria-haspopup="dialog" aria-expanded={permissions === p.id} onClick={() => setPermissions(p.id)}><ShieldCheck size={12} /></button>
            <button className="btn ghost sm" aria-label={`Open ${nameOf(p)}'s own conversation`} title="Open its own conversation" onClick={() => dock.open('conversation', { sessionKey: `${p.provider}:${p.sessionId}`, title: p.title })}><PanelRightOpen size={12} /></button>
          </span>
        </div>; })}
      </nav>
      <div className="managed-transcript room-stream" ref={transcript} onScroll={(e) => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80; }}>
        <div className="room-column" ref={column}>
          {data.hasEarlier ? <p className="faint">Earlier messages are kept but not shown.</p> : null}
          {!messages.length ? <p className="faint">{open ? 'Say something to start. Everyone here reads it, and each decides whether to reply.' : 'Say something to start. Only the agents ticked below get it.'}</p> : null}
          {filter && !shown.length ? <p className="faint">Nothing from or to {nameOf(byId.get(filter))} yet.</p> : null}
          {filter ? <div className="room-filter-note"><AgentLabel handle={byId.get(filter)?.handle ?? '?'} slot={byId.get(filter)?.color} compact /><span className="faint">only its requests and replies are shown</span><button className="btn ghost sm" onClick={() => pick(undefined)}>Show everyone</button></div> : null}
          {shown.map(renderGroup)}
        </div>
      </div>
    </div>
    {reviews.length ? <div className="room-review-cards">{reviews.slice(0, 2).map(t => { const owner = team!.participants.find(p => p.id === (t.integration?.participantId ?? t.ownerId)); const n = t.integration?.manifest?.entries.length ?? 0; return <div key={t.id} className={`room-review-card st-${t.integration!.state}`} role="status">
      <span className="room-review-icon" aria-hidden><CircleCheck size={18} /></span>
      <div className="room-review-text"><b>{t.integration!.state === 'conflict' ? `T${t.number} conflicts with the project` : `T${t.number} is ready for your review`}</b><span>{t.title}{owner ? ` · @${owner.handle}` : ''}{n ? ` · ${n} file${n === 1 ? '' : 's'}` : ''}</span></div>
      <button className="btn room-review-go" onClick={() => dock.openChanges(team!.team.id, t.id, t.ownerId)}>Review changes <ArrowRight size={14} /></button>
    </div>; })}</div> : null}
    <div className={`ag-composer ag-simple managed-composer room-composer${drop.dragging ? ' att-dragging' : ''}`} {...drop.handlers}>
      <RecipientTicks people={people} read={ticked} orchestrator={orchestrator} disabled={busy} note={words.note}
        onToggle={(id) => retick(toggleTick(ticks, ticked, id))} onEveryone={(on) => retick(tickEveryone(ticks, people, on))} onOrchestrator={(on) => retick({ ...ticks, orchestrator: on })} />
      <textarea ref={box} aria-label="Message shared room" placeholder={words.placeholder} value={text} disabled={busy} maxLength={8200}
        onChange={e => { attempt.current = undefined; setText(e.target.value); save(e.target.value); }}
        onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); void send(); } }} />
      <AttachmentChips kind="room" id={roomId} state={att} disabled={busy} />
      {att.issue ? <div className="err" role="alert">{att.issue}</div> : null}
      {conflict ? <div className="err" role="alert">The draft changed in another window. Your text is kept here.
        <button className="btn ghost sm" onClick={() => keepMine(conflict)}>Keep my text</button>
        <button className="btn ghost sm" onClick={() => { cancelPending(); baseDraft.current = conflict; setText(conflict.text); setDraft(conflict); setConflict(undefined); }}>Load shared draft</button></div> : null}
      {issue ? <div className="err" role="alert">{issue}</div> : null}
      <div className="ag-composer-bar"><AttachButton onFiles={att.add} disabled={busy || !!room.archivedAt} /><span className="grow" />
        <button className="btn primary sm room-send" aria-label="Send" title={words.send} disabled={busy || !text.trim() || ticked.nobody || att.uploading} onClick={() => void send()}>Send <SendHorizontal size={14} /></button></div>
    </div>
  </div>;
}
