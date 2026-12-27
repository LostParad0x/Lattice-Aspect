import { useEffect, useId, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { ArrowLeft } from 'lucide-react';
import type { CollabProjectDetail, CollabProjectSummary } from '@shared/collab/api';
import { AgentMark } from '../../teams/identity';
import { StateTag, projectName, roleWords } from '../ProjectsView';
import { hostingRoute, idSlot, projectWords, shortId } from '../words';
import { PROJECT_TABS, type ProjectTab } from './tabs';
import '../room/room.css';

/**
 * A shared project's workspace (package 3E): its header (name, your role, where it stands, who is connected) and its
 * tabs. The first tab, People and connection, is 3A's project detail exactly where it was; the others come from the
 * registry in tabs.ts, one line per package, and only once each works. Only the tab on screen is mounted, so a tab reads
 * nothing while another is shown. The tab shown is the panel's layout (`tab`), never anything the project holds.
 */

export const OVERVIEW_TAB = 'project';
const OVERVIEW_LABEL = 'People and connection';
/** How much of the next tab shows beside the open one, so the row reads as going on, in px. */
const TAB_PEEK = 28;

/** Who is connected now, from the detail's members: each person once, you first; at most `max` named and how many more. */
export function presentPeople(detail: CollabProjectDetail | undefined, max = 4): { named: Array<{ personId: string; label: string; you: boolean }>; more: number; none: string | null } {
  if (!detail) return { named: [], more: 0, none: null };
  if (!detail.people) {
    const others = detail.devices.filter((d) => !d.thisDevice && d.connection === 'connected').length;
    return { named: [], more: 0, none: others ? `${others} other device${others === 1 ? '' : 's'} connected` : 'No one else connected' };
  }
  const here = detail.people.filter((p) => p.status === 'active' && (p.you || p.devices.some((d) => d.connection === 'connected' || d.connection === 'away')))
    .sort((a, b) => Number(b.you) - Number(a.you));
  const named = here.slice(0, max).map((p) => ({ personId: p.personId, label: p.you ? 'You' : p.label ?? `Person ${shortId(p.personId)}`, you: p.you }));
  const others = here.filter((p) => !p.you).length;
  return { named, more: Math.max(0, here.length - max), none: others ? null : 'No one else connected' };
}

export interface WorkspaceProps {
  projectId: string;
  detail?: CollabProjectDetail;
  summary?: CollabProjectSummary;
  visible: boolean;
  /** The tab the layout keeps; an unknown one shows the first. */
  tab?: string;
  onTab: (id: string) => void;
  onBack: () => void;
  /** People and connection: 3A's project detail, rendered by the panel with its own actions. */
  overview: ReactNode;
  /** The registry (a test passes its own). */
  tabs?: readonly ProjectTab[];
}

export function ProjectWorkspace({ projectId, detail, summary, visible, tab, onTab, onBack, overview, tabs = PROJECT_TABS }: WorkspaceProps) {
  const uid = useId();
  const list = useRef<HTMLDivElement>(null);
  const all = [{ id: OVERVIEW_TAB, label: OVERVIEW_LABEL }, ...tabs.filter((t) => t.id !== OVERVIEW_TAB)];
  const current = all.find((t) => t.id === tab) ?? all[0]!;
  const p = detail ?? summary;
  const name = projectName(p ?? { name: null, localName: null, projectId });
  const w = p ? projectWords(p) : null;
  const route = p && p.role === 'host' && !p.ended ? hostingRoute(p) : null;
  const present = presentPeople(detail);
  const Tab = tabs.find((t) => t.id === current.id)?.component;

  // the row scrolls sideways where the panel is narrow: the open tab stays in view, also when the panel gets narrower (2026-12-22)
  useEffect(() => {
    const row = list.current;
    if (!row) return;
    const show = () => {
      const t = row.querySelector('[aria-selected="true"]')?.getBoundingClientRect(), r = row.getBoundingClientRect();
      if (t && t.left < r.left) row.scrollLeft -= r.left - t.left + TAB_PEEK;
      else if (t && t.right > r.right) row.scrollLeft += t.right - r.right + TAB_PEEK;
    };
    show();
    const seen = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(show);
    seen?.observe(row);
    return () => seen?.disconnect();
  }, [current.id]);

  // the tabs are one stop for Tab; arrow keys, Home and End move between them and show the one reached (WAI-ARIA tabs)
  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const keys = ['ArrowLeft', 'ArrowRight', 'Home', 'End'];
    if (!keys.includes(e.key)) return;
    e.preventDefault();
    const i = all.findIndex((t) => t.id === current.id);
    const next = e.key === 'Home' ? 0 : e.key === 'End' ? all.length - 1 : (i + (e.key === 'ArrowRight' ? 1 : -1) + all.length) % all.length;
    onTab(all[next]!.id);
    list.current?.querySelectorAll<HTMLElement>('[role="tab"]')[next]?.focus();
  };

  return <div className="shp-ws">
    <header className="shp-ws-head">
      <button className="btn sm ghost" onClick={onBack}><ArrowLeft size={12} aria-hidden /> All shared projects</button>
      <h3 className="shp-ws-title">{name}</h3>
      <div className="shp-ws-meta">
        {p ? <span>{roleWords(p)}</span> : null}
        {w ? <span role="status" aria-live="polite"><StateTag tone={w.tone} label={w.label} />{route ? <span className="faint"> · {route}</span> : null}</span> : <span className="faint" role="status">Reading the project…</span>}
        <span className="shp-ws-present" aria-label="Who is connected now">
          {present.named.map((n) => <span key={n.personId} className="shp-ws-person" title={n.you ? undefined : `${n.label} · ${shortId(n.personId)}`}><AgentMark slot={idSlot(n.personId)} label={n.label} />{n.label}</span>)}
          {present.more ? <span className="faint">{`+${present.more} more`}</span> : null}
          {present.none ? <span className="faint">{present.none}</span> : null}
        </span>
      </div>
      <div className="shp-ws-tabs" role="tablist" aria-label={`${name}: parts of the project`} ref={list} onKeyDown={onKey}>
        {all.map((t) => {
          const on = t.id === current.id;
          return <button key={t.id} type="button" role="tab" id={`${uid}-tab-${t.id}`} aria-selected={on} aria-controls={`${uid}-panel`} tabIndex={on ? 0 : -1} className={on ? 'on' : undefined} onClick={() => onTab(t.id)}>{t.label}</button>;
        })}
      </div>
    </header>
    <div className={`shp-ws-body${current.id === OVERVIEW_TAB ? ' shp-ws-scroll' : ''}`} role="tabpanel" id={`${uid}-panel`} aria-labelledby={`${uid}-tab-${current.id}`}>
      {current.id === OVERVIEW_TAB ? overview : Tab ? <Tab projectId={projectId} {...(detail ? { detail } : {})} {...(summary ? { summary } : {})} visible={visible} /> : null}
    </div>
  </div>;
}
