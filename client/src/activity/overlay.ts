import type { ActivityEvent, ActivityFeed, ActivityTone } from '@shared/activity';
import { providerName, providerOfKey } from '../agents/capability';

/**
 * Live Activity on Command's map, as plain data (no WebGL here, so it can be tested). The server says which graph nodes
 * an event's file is exactly; this decides what the 3D core draws from that: a mark only on nodes the map actually drew
 * (the map is a sample), a clearly labelled group ring only where the map defines the group, and everything else listed
 * as not drawn with the reason. Nothing here changes the graph, its layout or its colours.
 */

export interface OverlayMark {
  nodeId: string;
  tone: ActivityTone;
  match: 'file' | 'entity';
  /** When the newest event on it happened (ms). The core fades marks with age itself. */
  atMs: number;
  /** 1: the selected agent's. -1: another agent's while one is selected (drawn faint). 0: no agent selected. */
  sel: -1 | 0 | 1;
  /** First seen in this update: pulses once (never with reduced motion). */
  fresh: boolean;
}

export interface OverlayGroup {
  community: number;
  label: string;
  tone: ActivityTone;
  atMs: number;
  sel: -1 | 0 | 1;
  fresh: boolean;
  why: string;
}

export interface NotDrawn {
  eventId: string;
  reason: 'not-in-map' | 'other-worktree' | 'outside-map' | 'unresolved' | 'not-drawn' | 'no-file';
  detail: string;
}

export interface Overlay {
  marks: OverlayMark[];
  groups: OverlayGroup[];
  notDrawn: NotDrawn[];
  /** Node id → one line for the hover card ("Edited by Builder · 2 min ago"). */
  tips: Map<string, string>;
  /** Node id → the events on it, newest first. */
  nodeEvents: Map<string, string[]>;
  /** Changes when anything the core draws changes (not when time passes). */
  stamp: string;
}

export const REASON_LABEL: Record<NotDrawn['reason'], string> = {
  'not-in-map': 'not in this map',
  'other-worktree': 'another worktree',
  'outside-map': 'outside this map',
  unresolved: 'path not checked',
  'not-drawn': 'not drawn in this sample',
  'no-file': 'no single file',
};

export function ago(iso: string | undefined, now = Date.now()): string {
  if (!iso) return '';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s} second${s === 1 ? '' : 's'} ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} d ago`;
}

/** "5s ago", "3m ago", "2h ago": for feeds and lists, where a sentence would not fit. */
export function agoShort(iso: string | undefined, now = Date.now()): string {
  if (!iso) return '';
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`;
}

export function buildOverlay(
  feed: ActivityFeed | undefined,
  drawnIds: ReadonlySet<string>,
  drawnCommunities: ReadonlySet<number>,
  opts: { session?: string; seen?: ReadonlySet<string>; now?: number; titleOf?: (key: string) => string },
): Overlay {
  const empty: Overlay = { marks: [], groups: [], notDrawn: [], tips: new Map(), nodeEvents: new Map(), stamp: '' };
  const map = feed?.map;
  if (!feed || !map) return empty;
  const now = opts.now ?? Date.now();
  const byId = new Map<string, ActivityEvent>(feed.events.map((e) => [e.id, e]));
  const sel = (sessions: string[]): -1 | 0 | 1 => (!opts.session ? 0 : sessions.includes(opts.session) ? 1 : -1);
  // nothing pulses on the first update: only what arrives while watching
  const fresh = (ids: string[]) => !!opts.seen && ids.some((id) => !opts.seen!.has(id));
  const who = (key: string) => { const p = providerOfKey(key); return opts.titleOf?.(key) ?? (p ? providerName(p) : 'Agent'); };
  const out: Overlay = { marks: [], groups: [], notDrawn: [], tips: new Map(), nodeEvents: new Map(), stamp: '' };
  for (const m of map.marks) {
    if (!drawnIds.has(m.nodeId)) {
      for (const id of m.eventIds) out.notDrawn.push({ eventId: id, reason: 'not-drawn', detail: "On this map's index, but not among the nodes this view draws (the map shows a sample of a large graph)." });
      continue;
    }
    out.marks.push({ nodeId: m.nodeId, tone: m.tone, match: m.match, atMs: Date.parse(m.at), sel: sel(m.sessions), fresh: fresh(m.eventIds) });
    out.nodeEvents.set(m.nodeId, m.eventIds);
    const newest = m.eventIds.map((id) => byId.get(id)).find((e): e is ActivityEvent => !!e);
    if (newest) out.tips.set(m.nodeId, `${newest.summary} · ${who(newest.sessionKey)} · ${ago(newest.endedAt && newest.status !== 'requested' ? newest.endedAt : newest.at, now)}${m.match === 'entity' ? ' (defined in this file)' : ''}${m.eventIds.length > 1 ? ` · +${m.eventIds.length - 1} more` : ''}`);
  }
  for (const g of map.groups) {
    if (!drawnCommunities.has(g.community)) {
      for (const id of g.eventIds) out.notDrawn.push({ eventId: id, reason: 'not-drawn', detail: `${g.label} is not drawn in this view.` });
      continue;
    }
    out.groups.push({ community: g.community, label: g.label, tone: g.tone, atMs: Date.parse(g.at), sel: sel(g.sessions), fresh: fresh(g.eventIds), why: g.why });
  }
  for (const u of map.unindexed) out.notDrawn.push({ eventId: u.eventId, reason: u.reason, detail: u.detail });
  out.stamp = [
    ...out.marks.map((m) => `${m.nodeId}|${m.tone}|${m.atMs}|${m.sel}|${m.fresh ? 1 : 0}`),
    ...out.groups.map((g) => `g${g.community}|${g.tone}|${g.atMs}|${g.sel}|${g.fresh ? 1 : 0}`),
  ].join(';');
  return out;
}

/** The node to fly to in Follow mode: the newest drawn mark of the selected agent. */
export function followTarget(o: Overlay | undefined): { nodeId: string; atMs: number } | undefined {
  let best: OverlayMark | undefined;
  for (const m of o?.marks ?? []) if (m.sel === 1 && (!best || m.atMs > best.atMs)) best = m;
  return best ? { nodeId: best.nodeId, atMs: best.atMs } : undefined;
}

/** Trail filters, as the server takes them. Failures pass whatever their category. */
export const KIND_GROUPS: Array<{ key: string; label: string; kinds: string[] }> = [
  { key: 'read', label: 'Reads', kinds: ['read', 'search'] },
  { key: 'edit', label: 'Edits', kinds: ['edit'] },
  { key: 'command', label: 'Commands', kinds: ['command'] },
  { key: 'failure', label: 'Failures', kinds: ['failure'] },
  { key: 'turn', label: 'Turns', kinds: ['turn', 'session'] },
  { key: 'tool', label: 'Tools', kinds: ['tool'] },
];
export const DEFAULT_GROUPS = ['read', 'edit', 'command', 'failure'];

export function kindsOf(groups: string[]): string[] {
  return [...new Set(KIND_GROUPS.filter((g) => groups.includes(g.key)).flatMap((g) => g.kinds))];
}
