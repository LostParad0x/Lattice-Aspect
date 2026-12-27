import { createContext, memo, useContext } from 'react';
import { Handle, Position, type Node, type NodeProps } from '@xyflow/react';
import { AlertTriangle, CircleDashed, FolderGit2, Inbox, Loader2, MoreHorizontal, PanelRightOpen, Pin } from 'lucide-react';
import type { AttentionItem } from '@shared/orchestration';
import type { AgentProvider } from '@shared/types';
import type { CanvasAgent, CanvasProject } from '@shared/canvas';
import { relTime } from '../components/ui';
import { kindIcon, KIND_LABEL } from '../orchestration/AttentionList';
import { homeShort } from '../agents/AgentsView';
import { STATE_LABEL, providerName, tuningShort } from './model';
import { ago } from '../activity/overlay';

/** What the cards can ask the Canvas to do. None of these send anything. */
export interface CardActions {
  openDesk: (nodeId: string) => void;
  openMenu: (nodeId: string, at: { x: number; y: number }) => void;
  openProject: (projectId: string) => void;
  focusAgent: (agentKey: string) => void;
  /** In a host (the spatial workspace), Open shows the conversation in a panel beside the Canvas, not the desk. */
  hosted?: boolean;
}
export const CardActionsContext = createContext<CardActions | null>(null);
const useActions = () => useContext(CardActionsContext)!;

type Marks = {
  dim?: boolean;
  match?: boolean;
  /** While a line is being drawn: a valid target (true) or not (false). */
  target?: boolean;
};

export type AgentNodeData = Marks & { agent: CanvasAgent; projectNames: string[]; pinned?: boolean; inDesk?: boolean; locked?: boolean };
export type ProjectNodeData = Marks & { project: CanvasProject; members: number; pinned?: boolean };
export type AttentionNodeData = Marks & { items: AttentionItem[]; enabled: boolean; reason?: string; titleOf: (key?: string) => string | undefined };
export type GhostNodeData = Marks & { provider: AgentProvider; title: string; projectName?: string; error?: string };

export type AgentNodeType = Node<AgentNodeData, 'agent'>;
export type ProjectNodeType = Node<ProjectNodeData, 'project'>;
export type AttentionNodeType = Node<AttentionNodeData, 'attention'>;
export type GhostNodeType = Node<GhostNodeData, 'ghost'>;
export type CanvasNode = AgentNodeType | ProjectNodeType | AttentionNodeType | GhostNodeType;

const markClass = (d: Marks) => [d.dim ? 'cv-dim' : '', d.match ? 'cv-match' : '', d.target === true ? 'cv-valid' : d.target === false ? 'cv-invalid' : ''].join(' ');

function menuAt(e: React.MouseEvent): { x: number; y: number } {
  const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
  return { x: r.right, y: r.bottom };
}

export const AgentNode = memo(function AgentNode({ id, data, selected }: NodeProps<AgentNodeType>) {
  const act = useActions();
  const a = data.agent;
  const roles = [...new Set(a.memberships.map((m) => m.role).filter(Boolean))];
  const tuning = tuningShort(a);
  const state = a.unavailable ? 'missing' : a.ownedTurnId ? 'working' : a.state;
  return (
    <div className={`cv-card cv-agent p-${a.provider} s-${state} ${selected ? 'sel' : ''} ${data.inDesk ? 'in-desk' : ''} ${a.unavailable ? 'missing' : ''} ${markClass(data)}`} onDoubleClick={() => act.openDesk(id)}>
      <Handle type="target" position={Position.Left} className="cv-handle" aria-label="Connect to this card" />
      <div className="cv-card-top">
        <span className={`cv-prov p-${a.provider}`}>{providerName(a.provider)}</span>
        {roles.map((r) => (
          <span key={r} className="cv-role">
            {r}
          </span>
        ))}
        {data.pinned ? <Pin size={11} className="cv-pin" aria-label="Pinned to this canvas" /> : null}
        <span className="grow" />
        {a.attention ? (
          <span className="cv-attn-badge" title={`${a.attention} thing${a.attention === 1 ? '' : 's'} need${a.attention === 1 ? 's' : ''} you`}>
            <AlertTriangle size={11} /> {a.attention}
          </span>
        ) : null}
      </div>
      <div className="cv-card-title" title={a.title}>
        {a.title}
      </div>
      <div className="cv-card-meta">
        <span className={`cv-state s-${state}`}>
          <span className="cv-dot" aria-hidden /> {a.unavailable ? 'Not found' : a.ownedTurnId ? 'Reply running' : STATE_LABEL[a.state]}
        </span>
        {a.aged ? <span className="cv-aged">older</span> : null}
        <span className="grow" />
        {a.lastActivityAt ? <time dateTime={a.lastActivityAt}>{relTime(a.lastActivityAt)}</time> : null}
      </div>
      <div className="cv-card-foot">
        <span className="cv-card-proj" title={data.projectNames.join(', ')}>
          {data.projectNames.length ? data.projectNames.join(' · ') : 'No project'}
        </span>
        {tuning ? <span className="cv-tune">{tuning}</span> : null}
      </div>
      {a.unavailable ? null : (
        <div className="cv-card-home">{a.app ? `Lives in the ${homeShort(a)}` : a.origin === 'agentic-os' ? 'Lives in Lattice Aspect' : a.origin === 'unknown' ? 'Not known where it started' : `Started in ${homeShort(a)}`}</div>
      )}
      {a.activity && !a.unavailable ? (
        <div
          className={`cv-card-act s-${a.activity.state} ${a.activity.open ? 'open' : ''}`}
          title={a.activity.at ? `${a.activity.line}\nRecorded ${new Date(a.activity.at).toLocaleString()}${a.activity.observedAt ? ` · observed ${new Date(a.activity.observedAt).toLocaleString()}` : ''}\nFrom Live Activity: what the session's own records show.` : a.activity.line}
        >
          <span className="t">{a.activity.line}</span>
          {a.activity.at ? <time dateTime={a.activity.at}>{a.activity.open ? `observed ${ago(a.activity.observedAt ?? a.activity.at)}` : ago(a.activity.at)}</time> : null}
        </div>
      ) : null}
      {a.unavailable ? <div className="cv-card-note">{a.unavailable}</div> : null}
      <div className="cv-card-actions nodrag">
        {a.unavailable ? null : (
          <button className="cv-mini" onClick={() => act.openDesk(id)} title={act.hosted ? 'Open its conversation beside the Canvas' : 'Open in the desk'} aria-label={act.hosted ? `Open the conversation ${a.title}` : `Open ${a.title} in the desk`}>
            <PanelRightOpen size={13} /> Open
          </button>
        )}
        <button className="cv-mini icon" onClick={(e) => act.openMenu(id, menuAt(e))} aria-label={`More actions for ${a.title}`} aria-haspopup="menu">
          <MoreHorizontal size={14} />
        </button>
      </div>
      <Handle type="source" position={Position.Right} className="cv-handle" aria-label={`Draw a line from ${a.title}`} />
      <Handle type="target" id="area" position={Position.Top} className="cv-handle-area" isConnectableStart={false} aria-hidden />
    </div>
  );
});

export const ProjectNode = memo(function ProjectNode({ id, data, selected }: NodeProps<ProjectNodeType>) {
  const act = useActions();
  const p = data.project;
  const folder = p.rootPath ? p.rootPath.split(/[\\/]/).filter(Boolean).pop() : undefined;
  return (
    <div className={`cv-card cv-project ${selected ? 'sel' : ''} ${markClass(data)}`} onDoubleClick={() => act.openProject(p.id)}>
      <Handle type="target" position={Position.Left} className="cv-handle" aria-label={`Connect an agent to ${p.name}`} />
      <div className="cv-card-top">
        <FolderGit2 size={13} className="cv-proj-icon" aria-hidden />
        <span className="cv-kicker">Project</span>
        {data.pinned ? <Pin size={11} className="cv-pin" aria-label="Pinned to this canvas" /> : null}
        <span className="grow" />
        <span className="cv-count" title="Agents on this canvas that take part">
          {data.members}
        </span>
      </div>
      <div className="cv-card-title">{p.name}</div>
      <div className="cv-card-meta">
        <span className="cv-folder" title={p.rootPath}>
          {folder ?? 'no folder'}
        </span>
        {p.roles.length ? <span className="cv-tune">{p.roles.map((r) => r.role).join(' · ')}</span> : null}
      </div>
      <div className="cv-card-actions nodrag">
        <button className="cv-mini" onClick={() => act.openProject(p.id)} title="Open the project page">
          Open project
        </button>
        <button className="cv-mini icon" onClick={(e) => act.openMenu(id, menuAt(e))} aria-label={`More actions for ${p.name}`} aria-haspopup="menu">
          <MoreHorizontal size={14} />
        </button>
      </div>
      <Handle type="source" position={Position.Right} className="cv-handle cv-handle-quiet" isConnectable={false} />
      <Handle type="target" id="area" position={Position.Top} className="cv-handle-area" isConnectableStart={false} aria-hidden />
    </div>
  );
});

export const AttentionNode = memo(function AttentionNode({ data, selected }: NodeProps<AttentionNodeType>) {
  const act = useActions();
  const items = data.items;
  return (
    <div className={`cv-card cv-attention ${items.length ? 'has' : ''} ${selected ? 'sel' : ''} ${markClass(data)}`}>
      <div className="cv-card-top">
        <Inbox size={13} aria-hidden />
        <span className="cv-kicker">Needs you</span>
        <span className="grow" />
        {items.length ? <span className="cv-attn-badge">{items.length}</span> : null}
      </div>
      {!data.enabled ? (
        <div className="cv-card-note">Attention is off: {data.reason ?? 'orchestration is turned off'}.</div>
      ) : items.length ? (
        <ul className="cv-attn-list nodrag nowheel">
          {items.slice(0, 4).map((i) => (
            <li key={i.key}>
              <button className="cv-attn-item" onClick={() => (i.agentKey ? act.focusAgent(i.agentKey) : i.projectId ? act.openProject(i.projectId) : undefined)} title={i.why}>
                {kindIcon(i.kind, 12)}
                <span className="cv-attn-text">
                  <b>{KIND_LABEL[i.kind]}</b> {data.titleOf(i.agentKey) ?? i.title}
                </span>
              </button>
            </li>
          ))}
          {items.length > 4 ? <li className="cv-more">+{items.length - 4} more</li> : null}
        </ul>
      ) : (
        <div className="cv-card-note quiet">Nothing needs you right now.</div>
      )}
    </div>
  );
});

export const GhostNode = memo(function GhostNode({ data }: NodeProps<GhostNodeType>) {
  return (
    <div className={`cv-card cv-ghost p-${data.provider} ${data.error ? 'failed' : ''}`} role="status">
      <div className="cv-card-top">
        <span className={`cv-prov p-${data.provider}`}>{providerName(data.provider)}</span>
        <span className="grow" />
        {data.error ? <CircleDashed size={13} /> : <Loader2 size={13} className="cv-spin" />}
      </div>
      <div className="cv-card-title">{data.title}</div>
      <div className="cv-card-note">{data.error ? `Did not start: ${data.error}` : `Starting${data.projectName ? ` in ${data.projectName}` : ''}. The card becomes the real conversation as soon as ${providerName(data.provider)} reports it.`}</div>
    </div>
  );
});

export const nodeTypes = { agent: AgentNode, project: ProjectNode, attention: AttentionNode, ghost: GhostNode };
