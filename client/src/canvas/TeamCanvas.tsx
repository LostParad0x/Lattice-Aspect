import '@xyflow/react/dist/style.css';
import '../styles/canvas.css';
import '../styles/canvas-halo.css';
import '../panels/team.css';
import { memo, useEffect, useMemo, useRef, useState } from 'react';
import { Background, BackgroundVariant, Handle, MarkerType, Position, ReactFlow, ReactFlowProvider, useReactFlow, type Edge, type Node, type NodeProps } from '@xyflow/react';
import { FolderGit2, GitBranch, MessagesSquare, PanelRightOpen, Users } from 'lucide-react';
import { PARTICIPANT_STATE_LABEL, TASK_STATUS_LABEL, type TeamParticipantView, type TeamSnapshot, type TeamTask } from '@shared/teams';
import { roleWords } from '@shared/access';
import { useTeam } from '../teams/teams-api';
import { MissingTeam } from '../teams/TeamManager';
import { useWorkspaces } from '../workspaces/store';
import { AgentMark, identStyle } from '../teams/identity';
import { dock } from '../workspaces/dock';
import { providerName } from '../agents/capability';

/**
 * The Canvas's team scope: one card per teammate and one line per working relationship, drawn from the team's own
 * records (task dependencies, assignments the user created, reviews, requested changes and handoffs). Selecting a
 * card selects that teammate for the panels that follow it. Nothing here sends or starts anything.
 * Concurrency is drawn as it is (2026-10-10): every card shows its own lane state (working, queued for capacity, waiting
 * on a file conflict, waiting for approval), and editing teammates in their own worktrees connect to the project card
 * through their integrations, so parallel work is never implied where turns actually take turns.
 */
type MateData = { p: TeamParticipantView; selected: boolean; teamName: string };
type YouData = { next: string; run: string; now: string };
type ProjectData = { name: string; cwd: string; pending: number; conflicts: number; integrated: number };
type Item = { text: string; at?: string; status: 'active' | 'done' | 'proposed' | 'idle' };
type Rel = { id: string; from: string; to: string; kind: 'assign' | 'depends' | 'review' | 'changes' | 'handoff' | 'proposal' | 'integrate'; items: Item[] };

const KIND_LABEL: Record<Rel['kind'], string> = { assign: 'assigned by you', depends: 'work flows on', review: 'review requested', changes: 'changes requested', handoff: 'handed off', proposal: 'proposed', integrate: 'integrates into the project' };
const status = (t: TeamTask): Item['status'] => t.status === 'in-progress' ? 'active' : t.status === 'done' ? 'done' : t.status === 'proposed' ? 'proposed' : 'idle';

const Mate = memo(function Mate({ data }: NodeProps<Node<MateData, 'mate'>>) {
  const { p } = data;
  return <div className={`cv-card cv-agent team-mate p-${p.provider} ${data.selected ? 'sel' : ''}`} style={identStyle(p.color)}>
    <Handle type="target" position={Position.Top} className="cv-handle" isConnectable={false} />
    <div className="cv-card-top"><span className={`cv-prov p-${p.provider}`}>{providerName(p.provider)}</span><span className="cv-role">{p.role}</span><span className="grow" /><span className={`team-state s-${p.state}`}><i aria-hidden />{PARTICIPANT_STATE_LABEL[p.state]}</span></div>
    <div className="cv-card-title team-mate-title"><AgentMark slot={p.color} size={12} label={`@${p.handle}'s mark`} />@{p.handle}</div>
    <div className="cv-card-meta"><span>{p.model}{p.effort ? ` · ${p.effort}` : ''} · {roleWords(p.policy, !!p.accessSummary?.allTools)}</span></div>
    <div className="team-mate-detail" title={p.detail}>{p.currentTask ? `${p.currentTask} · ` : ''}{p.detail}</div>
    <div className="team-mate-lane" title={p.cwd}>{p.workRoot ? <span><GitBranch size={11} /> own worktree{p.workRoot.changes ? ` · ${p.workRoot.changes.files.length} changed` : ''}</span> : <span className="faint">{p.policy === 'workspace' || p.accessSummary?.allTools ? `writes in ${p.projectName ? 'the project folder' : 'its own folder'}` : `reads ${p.projectName ? 'the project folder' : 'its own folder'}`}</span>}</div>
    <div className="cv-card-actions nodrag">
      <button className="cv-mini" onClick={(e) => { e.stopPropagation(); dock.open('conversation', { sessionKey: `${p.provider}:${p.sessionId}`, title: `${data.teamName} · @${p.handle}` }); }}><PanelRightOpen size={13} /> Open</button>
      {p.pendingRequests ? <button className="cv-mini" onClick={(e) => { e.stopPropagation(); dock.open('managed-requests', { sessionId: p.sessionId }); }}>Requests ({p.pendingRequests})</button> : null}
    </div>
    <Handle type="source" position={Position.Bottom} className="cv-handle" isConnectable={false} />
  </div>;
});

const You = memo(function You({ data }: NodeProps<Node<YouData, 'you'>>) {
  return <div className="cv-card team-you"><div className="cv-card-top"><Users size={13} /><strong>You</strong><span className="grow" /><span className="faint">{data.run}</span></div><div className="team-you-now">{data.now}</div><div className="team-mate-detail">{data.next}</div><Handle type="source" position={Position.Bottom} className="cv-handle" isConnectable={false} /></div>;
});
const Project = memo(function Project({ data }: NodeProps<Node<ProjectData, 'project'>>) {
  return <div className="cv-card team-project"><Handle type="target" position={Position.Top} className="cv-handle" isConnectable={false} /><div className="cv-card-top"><FolderGit2 size={13} /><strong>{data.name}</strong><span className="grow" /><span className="faint">project folder</span></div><div className="cv-card-meta" title={data.cwd}><code>{data.cwd}</code></div><div className="team-mate-detail">{data.integrated} integrated{data.pending ? ` · ${data.pending} pending` : ''}{data.conflicts ? ` · ${data.conflicts} conflict${data.conflicts === 1 ? '' : 's'} wait for you` : ''}</div></div>;
});
const nodeTypes = { mate: Mate, you: You, project: Project };

/** Every working relationship, merged per pair of cards, from the team's tasks and teammates' actions. */
function relations(data: TeamSnapshot): Rel[] {
  const rels = new Map<string, Rel>(), byId = new Map(data.tasks.map(t => [t.id, t])), active = new Set(data.participants.filter(p => p.state !== 'removed').map(p => p.id));
  const add = (from: string, to: string, kind: Rel['kind'], item: Item) => {
    if (from === to || (from !== 'you' && !active.has(from)) || !active.has(to)) return;
    const id = `${from}>${to}:${kind}`, r = rels.get(id) ?? { id, from, to, kind, items: [] };
    r.items.push(item); rels.set(id, r);
  };
  for (const t of data.tasks) {
    if (!t.ownerId || t.status === 'cancelled') continue;
    const label = `T${t.number} ${t.title}`;
    if (t.provenance.by === 'agent' && t.provenance.participantId) add(t.provenance.participantId, t.ownerId, 'proposal', { text: `${label} · ${TASK_STATUS_LABEL[t.status]}`, at: t.createdAt, status: status(t) });
    const deps = t.dependsOn.map(id => byId.get(id)).filter((d): d is TeamTask => !!d?.ownerId);
    if (!deps.length && t.provenance.by === 'user') add('you', t.ownerId, 'assign', { text: `${label} · ${TASK_STATUS_LABEL[t.status]}`, at: t.createdAt, status: status(t) });
    for (const d of deps) add(d.ownerId!, t.ownerId, 'depends', { text: `T${d.number} → T${t.number} ${t.title} · ${TASK_STATUS_LABEL[t.status]}`, at: t.updatedAt, status: status(t) });
  }
  // Worktree writers reach the project only through integration: one line per writer, its state from the task records.
  for (const p of data.participants.filter(x => x.workRoot && x.state !== 'removed')) {
    const mine = data.tasks.filter(t => t.integration?.participantId === p.id);
    const items: Item[] = mine.map(t => ({ text: `T${t.number} ${t.integration!.state}`, at: t.integration!.at, status: t.integration!.state === 'integrated' ? 'done' as const : t.integration!.state === 'running' ? 'active' as const : t.integration!.state === 'conflict' ? 'proposed' as const : 'idle' as const }));
    rels.set(`${p.id}>project:integrate`, { id: `${p.id}>project:integrate`, from: p.id, to: 'project', kind: 'integrate', items: items.length ? items : [{ text: 'nothing integrated yet', status: 'idle' }] });
  }
  for (const a of data.actions) {
    if (a.fate !== 'applied' && a.fate !== 'proposed') continue;
    const act = a.action as { action: string; task?: string; to?: string; findings?: unknown[] };
    const task = act.task ? data.tasks.find(t => `T${t.number}` === act.task) : undefined;
    const at = a.at, st: Item['status'] = a.fate === 'proposed' ? 'proposed' : task ? status(task) : 'done';
    const to = act.to ? data.participants.find(p => p.handle === act.to)?.id : undefined;
    if (act.action === 'request_review' && to) add(a.by, to, 'review', { text: `${act.task} review${a.fate === 'proposed' ? ' (waits for you)' : ''}`, at, status: st });
    if (act.action === 'handoff' && to) add(a.by, to, 'handoff', { text: `${act.task} handoff${a.fate === 'proposed' ? ' (waits for you)' : ''}`, at, status: st });
    if (act.action === 'request_changes') { const owner = to ?? task?.ownerId; if (owner) add(a.by, owner, 'changes', { text: `${act.task} changes · ${act.findings?.length ?? 0} finding${act.findings?.length === 1 ? '' : 's'}${a.fate === 'proposed' ? ' (waits for you)' : ''}`, at, status: st }); }
  }
  return [...rels.values()];
}

function Inner({ teamId, visible, leave }: { teamId: string; visible: boolean; leave?: () => void }) {
  const { data, error } = useTeam(teamId, visible);
  const focus = useWorkspaces((s) => s.teamFocus[teamId]?.participantId);
  const [moved, setMoved] = useState<Record<string, { x: number; y: number }>>({}), [picked, setPicked] = useState<string>();
  const rels = useMemo(() => (data ? relations(data) : []), [data]);
  const flow = useReactFlow(), worktrees = !!data?.participants.some(p => p.workRoot && p.state !== 'removed');
  const cards = (data?.participants.filter(p => p.state !== 'removed').length ?? 0) + (worktrees ? 2 : 1);
  // Cards arrive after the first render (and when the team grows): frame them again instead of leaving an empty view.
  // A map opened in a hidden tab was framed at zero size: frame it again when it is shown or first gets a real size.
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => { if (visible && cards > 1) { const id = requestAnimationFrame(() => void flow.fitView({ padding: 0.18 })); return () => cancelAnimationFrame(id); } return undefined; }, [cards, flow, visible]);
  useEffect(() => {
    const el = wrap.current; if (!el || typeof ResizeObserver === 'undefined') return undefined;
    let small = el.clientWidth < 40 || el.clientHeight < 40;
    const ro = new ResizeObserver(() => { const now = el.clientWidth < 40 || el.clientHeight < 40; if (small && !now) void flow.fitView({ padding: 0.18 }); small = now; });
    ro.observe(el); return () => ro.disconnect();
  }, [flow, data ? 1 : 0]); // eslint-disable-line react-hooks/exhaustive-deps
  const nodes = useMemo<Node[]>(() => {
    if (!data) return [];
    const members = data.participants.filter(p => p.state !== 'removed'), perRow = members.length > 4 ? Math.ceil(members.length / 2) : members.length;
    const run = data.team.run, runText = run && ['running', 'paused', 'limit'].includes(run.state) ? `Team Run ${run.state} · ${run.scope.maxTurns > 0 ? `${run.turns}/${run.scope.maxTurns}` : `${run.turns} replies`}` : 'Team Run off';
    const width = 300 * Math.max(1, perRow);
    const now = `${data.schedule.working} of ${data.schedule.parallel} working now${data.schedule.queued ? ` · ${data.schedule.queued} waiting` : ''}`;
    const out: Node[] = [{ id: 'you', type: 'you', position: moved.you ?? { x: width / 2 - 150, y: 0 }, data: { next: data.next, run: runText, now }, draggable: true }];
    members.forEach((p, i) => out.push({ id: p.id, type: 'mate', position: moved[p.id] ?? { x: (i % perRow) * 300, y: 220 + Math.floor(i / perRow) * 250 }, data: { p, selected: focus === p.id, teamName: data.team.name }, draggable: true }));
    if (members.some(p => p.workRoot)) {
      const ig = data.tasks.map(t => t.integration?.state).filter(Boolean);
      out.push({ id: 'project', type: 'project', position: moved.project ?? { x: width / 2 - 150, y: 220 + Math.ceil(members.length / perRow) * 250 + 20 }, data: { name: data.project?.name ?? 'Project', cwd: data.team.cwd, pending: ig.filter(s => s === 'pending' || s === 'running').length, conflicts: ig.filter(s => s === 'conflict').length, integrated: ig.filter(s => s === 'integrated').length }, draggable: true });
    }
    return out;
  }, [data, focus, moved]);
  const edges = useMemo<Edge[]>(() => rels.map(r => {
    const live = r.items.some(i => i.status === 'active'), proposed = r.items.every(i => i.status === 'proposed'), done = r.items.every(i => i.status === 'done');
    const label = `${KIND_LABEL[r.kind]} · ${r.items.slice(-2).map(i => i.text.split(' · ')[0]).join(', ')}${r.items.length > 2 ? ` +${r.items.length - 2}` : ''}`;
    return { id: r.id, source: r.from, target: r.to, label, animated: live, className: `team-edge k-${r.kind}${live ? ' live' : ''}${proposed ? ' proposed' : ''}${done ? ' done' : ''}${picked === r.id ? ' picked' : ''}`, markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 }, labelBgPadding: [6, 3] as [number, number], labelBgBorderRadius: 4 };
  }), [rels, picked]);
  if (!data) return error && /not found/i.test(error) ? <MissingTeam error={error} /> : <div className="sw-quiet">{error ?? 'Loading the team map…'}</div>;
  const rel = rels.find(r => r.id === picked), name = (id: string) => { if (id === 'you') return 'You'; if (id === 'project') return data.project?.name ?? 'Project'; const p = data.participants.find(x => x.id === id); return p ? <span className="team-edge-name" style={identStyle(p.color)}><AgentMark slot={p.color} />@{p.handle}</span> : '@?'; };
  return <div className="sw-fill team-canvas" ref={wrap}>
    <div className="team-canvas-head"><Users size={13} /><strong>{data.team.name}</strong><span className="faint">team map · select a card to focus that teammate</span><span className="grow" /><button className="btn ghost sm" onClick={() => dock.open('shared-conversation', { roomId: data.team.conversations[0]! })}><MessagesSquare size={12} /> Conversation</button>{leave ? <button className="btn ghost sm" title="Show every agent's card instead" onClick={leave}>Agents canvas</button> : null}</div>
    <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} fitView fitViewOptions={{ padding: 0.18 }} minZoom={0.3} maxZoom={1.6} nodesConnectable={false} proOptions={{ hideAttribution: true }}
      onNodesChange={(changes) => { for (const c of changes) if (c.type === 'position' && c.position) { const pos = c.position; setMoved((m) => ({ ...m, [c.id]: pos })); } }}
      onNodeClick={(_, n) => { if (n.type === 'mate') useWorkspaces.getState().setTeamFocus(teamId, focus === n.id ? undefined : n.id); }}
      onEdgeClick={(_, e) => setPicked(picked === e.id ? undefined : e.id)} onPaneClick={() => setPicked(undefined)}>
      <Background variant={BackgroundVariant.Dots} gap={24} size={1} />
    </ReactFlow>
    {rel ? <div className="team-edge-detail" role="dialog" aria-label="Relationship"><div className="team-section-head"><strong>{name(rel.from)} → {name(rel.to)}</strong><span className="faint">{KIND_LABEL[rel.kind]}</span><span className="grow" /><button className="btn ghost sm" onClick={() => setPicked(undefined)}>Close</button></div>
      {rel.items.map((i, n) => <div key={n} className={`team-edge-item s-${i.status}`}><span>{i.text}</span>{i.at ? <time>{new Date(i.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time> : null}</div>)}</div> : null}
    {!rels.length ? <div className="team-canvas-empty faint">No working relationships yet: add tasks with owners and dependencies, or let teammates hand work to each other in a Team Run.</div> : null}
  </div>;
}

export default function TeamCanvas({ teamId, visible = true, leave }: { teamId: string; visible?: boolean; leave?: () => void }) {
  return <ReactFlowProvider><Inner teamId={teamId} visible={visible} leave={leave} /></ReactFlowProvider>;
}
