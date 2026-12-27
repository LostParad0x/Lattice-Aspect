import { useEffect, useMemo, useRef, useState } from 'react';
import { Activity, Filter } from 'lucide-react';
import type { ActivityEvent } from '@shared/activity';
import { ActivityTrail, openAt, windowLabel, type RowAction } from '../activity/ActivityTrail';
import { DEFAULT_GROUPS, KIND_GROUPS, kindsOf } from '../activity/overlay';
import { useSharedActivityFeed } from '../queries/shared';
import { useApp } from '../store';
import { dock } from '../workspaces/dock';
import { useWorkspaces } from '../workspaces/store';
import { useProjects } from '../workspaces/hooks';
import type { PanelProps } from './types';

/**
 * Live Activity: what sessions observably read, searched, changed and ran, with the evidence rules kept (attempted
 * apart from done, asked-for apart from applied, nobody credited with an unattributed change, gaps shown as gaps).
 * A click on an event opens its exact conversation record (2026-11-03); its "⋯" shows its evidence or opens its file. The
 * kinds shown are kept with the panel, so they survive a reload. In a link group the selected event is
 * shared with linked Change preview and Graph panels, and an agent chosen in another linked panel (a Canvas card) sets
 * the agent shown here. Reading it starts and sends nothing.
 */
type Params = { session?: string; eventId?: string; windowMin?: number; groups?: string[] };

/** The event's file relative to its project's folder, when it lies in that folder (not another worktree). */
export function fileOf(e: ActivityEvent, roots: Map<string, string>): { root: string; path: string } | undefined {
  const t = e.target;
  if (t.kind !== 'file' || !t.path || t.sensitive || !t.projectId) return undefined;
  const root = roots.get(t.projectId);
  if (!root) return undefined;
  const norm = (s: string) => s.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  if (!norm(t.path).startsWith(`${norm(root)}\\`)) return undefined;
  return { root: `project:${t.projectId}`, path: t.path.slice(root.replace(/[\\/]+$/, '').length + 1).replace(/\\/g, '/') };
}

export default function ActivityPanel({ panelId, params, setParams, context, setTitle }: PanelProps<Params>) {
  const projects = useProjects();
  const openAgentAt = useApp((s) => s.openAgentAt);
  const toast = useApp((s) => s.toast);
  const groups = useMemo(() => (Array.isArray(params.groups) ? params.groups.filter((g) => KIND_GROUPS.some((k) => k.key === g)) : DEFAULT_GROUPS), [params.groups]);
  const [filters, setFilters] = useState(false);
  const windowMin = params.windowMin ?? 1440;
  const projectId = context.projectId;
  const feed = useSharedActivityFeed({ projectId, window: windowMin, kinds: kindsOf(groups), limit: 200 });
  const roots = useMemo(() => new Map(projects.filter((p) => p.rootPath).map((p) => [p.id, p.rootPath!])), [projects]);
  const name = projectId ? projects.find((p) => p.id === projectId)?.name : undefined;
  useEffect(() => setTitle(name ? `Live Activity: ${name}` : 'Live Activity'), [name, setTitle]);

  // linked: an agent chosen in another panel of the group shows here (once per choice; the agent picker still works)
  const link = useWorkspaces((s) => (context.mode === 'linked' ? s.links[context.group ?? 'a'] : undefined));
  const seen = useRef(link?.seq);
  useEffect(() => {
    if (!link || link.seq === seen.current) return;
    seen.current = link.seq;
    if (link.source !== panelId && !link.eventId && link.sessionKey && link.sessionKey !== params.session) setParams({ session: link.sessionKey });
  }, [link, panelId, params.session, setParams]);

  const select = (id: string | undefined) => {
    setParams({ eventId: id });
    if (context.mode === 'linked' && id) {
      const e = feed.data?.events.find((x) => x.id === id);
      if (e) {
        const file = fileOf(e, roots);
        useWorkspaces.getState().setLink(context.group ?? 'a', { eventId: id, sessionKey: e.sessionKey, projectId: e.target.projectId, ...(file ? { file } : {}), source: panelId });
      }
    }
  };

  const rowMenu = (e: ActivityEvent): RowAction[] => {
    const file = fileOf(e, roots);
    const items: RowAction[] = [
      { key: 'evidence', label: 'Show the evidence', onSelect: () => (context.mode === 'linked' ? select(e.id) : dock.open('changes', { eventId: e.id }, { another: true, context: { mode: 'pinned', projectId: e.target.projectId ?? null } })) },
    ];
    if (file) items.push({ key: 'file', label: 'Open the file', onSelect: () => dock.open('editor', file) });
    if (e.target.kind === 'file' && !file) items.push({ key: 'nofile', label: 'The file is outside a project folder', onSelect: () => toast('That file is not in a project folder the Explorer can open (another worktree, or outside every project).', 'info') });
    return items;
  };

  return (
    <div className="sw-fill sw-activity">
      <header className="sw-ph">
        <Activity size={15} aria-hidden />
        <span className="sw-ph-title">Live Activity</span>
        <span className="sw-ph-meta">{feed.data ? <span>{feed.data.total} in the last {windowLabel(feed.data.window.minutes)}</span> : null}</span>
        <span className="grow" />
        <select className="select sm" value={params.session ?? ''} onChange={(e) => setParams({ session: e.target.value || undefined })} aria-label="Agent">
          <option value="">Every agent</option>
          {(feed.data?.sessions ?? []).map((s) => (
            <option key={s.key} value={s.key}>
              {s.title.slice(0, 48)}
            </option>
          ))}
        </select>
        <button className={`sw-icon-btn${filters ? ' on' : ''}`} onClick={() => setFilters((f) => !f)} aria-pressed={filters} title="Time window and kinds" aria-label="Filters">
          <Filter size={13} />
        </button>
      </header>
      <ActivityTrail
        feed={feed.data}
        error={feed.error}
        on
        onTurnOn={() => undefined}
        windowMin={windowMin}
        onWindow={(m) => setParams({ windowMin: m })}
        groups={groups}
        onGroups={(g) => setParams({ groups: g })}
        session={params.session}
        onSession={(k) => setParams({ session: k })}
        follow={false}
        onFollow={() => undefined}
        notDrawn={[]}
        openId={params.eventId}
        onOpen={select}
        onHover={() => undefined}
        filters={filters}
        rowMenu={rowMenu}
        rowActivate={(e) => {
          select(e.id);
          openAgentAt(e.sessionKey, openAt(e));
        }}
      />
    </div>
  );
}
