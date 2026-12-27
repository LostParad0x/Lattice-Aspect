import { useSyncExternalStore } from 'react';

/**
 * The motifs (2026-10-28, then 2026-11-20). They began as three visual identities on trial, each a palette and a
 * decoration: constellation (the crew as a living network), ember (activity as heat) and signal (live signal traces),
 * which the owner chose ("I like the last one, I think you called signal", in violet). Since Theme Studio the palette is a
 * theme's (shared/themes.ts) and an identity is only the decoration, a theme's motif: `data-identity` on <html> names it
 * (signal, constellation, ember, or none), written by the document's theme host (themes/runtime.ts) and by nothing
 * else. The old per-browser choice (localStorage aos.identity, ?identity=) is read once by themes/boot.ts and handed to
 * the service as that client's theme; nothing writes it any more. The decoration lives in ide-identity.css and
 * IdentityMotif.tsx. Decoration only: nothing here sends, starts, opens or changes anything.
 */
export const IDENTITIES = ['constellation', 'ember', 'signal'] as const;
export type Identity = (typeof IDENTITIES)[number];

const isIdentity = (v: string | null | undefined): v is Identity => !!v && (IDENTITIES as readonly string[]).includes(v);

function subscribe(onChange: () => void): () => void {
  if (typeof MutationObserver !== 'function') return () => undefined;
  const watch = new MutationObserver(onChange);
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ['data-identity'] });
  return () => watch.disconnect();
}
const current = (): Identity | null => {
  const v = typeof document === 'undefined' ? null : document.documentElement.getAttribute('data-identity');
  return isIdentity(v) ? v : null;
};
/** The motif the page shows, or null with none (a theme without one, or ?identity=off). */
export function useIdentity(): Identity | null {
  return useSyncExternalStore(subscribe, current, () => null);
}

/* ------------------------------------------------------------------ the crew, as the motifs read it */

export type CrewTone = 'busy' | 'waits' | 'ok' | 'bad' | 'off';
export interface CrewMember {
  /** The conversation keys ("provider:id") a panel may name this agent by. */
  keys: string[];
  /** Its identity slot (shared/identity.ts): the same hue the roster shows it in. */
  slot: number;
  tone: CrewTone;
}
export interface Crew {
  members: CrewMember[];
  busy: number;
  waits: number;
}

const ACTIVE = new Set(['starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested']);
/** The navigation's own reading of a teammate's state (NavRail.tsx STATE_TONE). */
const TEAM_TONE: Record<string, CrewTone> = { working: 'busy', 'running-tools': 'busy', preparing: 'busy', 'waiting-approval': 'waits', paused: 'off', removed: 'off', unavailable: 'bad', failed: 'bad', blocked: 'bad' };

const tally = (members: CrewMember[]): Crew => ({ members, busy: members.filter((m) => m.tone === 'busy').length, waits: members.filter((m) => m.tone === 'waits').length });

/**
 * A managed agent's identity slot: its place among the workspace's managed agents (not archived, of its project when the
 * workspace has one), in the order the list arrives (oldest first). The crew (crew.ts) and the panels' glow read it here.
 */
export function rosterSlots<T extends { archivedAt?: string; projectId?: string }>(sessions: readonly T[], projectId?: string): Array<{ session: T; slot: number }> {
  return sessions.filter((s) => !s.archivedAt && (!projectId || s.projectId === projectId)).map((session, slot) => ({ session, slot }));
}

/**
 * The managed agents a workspace shows, outside a team (2026-10-30, the owner: most recently active first): those in a turn,
 * then the latest to change, at most twelve. The list arrives oldest first, so without this a long history shows only its
 * oldest agents. An agent's slot is its place in that list, not on screen, so its colour holds as the order changes.
 */
export function shownSessions<T extends { execution: string; archivedAt?: string; projectId?: string; updatedAt?: string }>(sessions: readonly T[], projectId?: string): Array<{ session: T; slot: number }> {
  const inTurn = (s: T) => (ACTIVE.has(s.execution) ? 1 : 0);
  return rosterSlots(sessions, projectId)
    .sort((a, b) => inTurn(b.session) - inTurn(a.session) || (b.session.updatedAt ?? '').localeCompare(a.session.updatedAt ?? '') || a.slot - b.slot)
    .slice(0, 12);
}

/** Managed agents outside a team, as the agent strip shows them (same filter, order and slots). */
export function crewFromSessions(sessions: ReadonlyArray<{ id: string; provider: string; execution: string; archivedAt?: string; projectId?: string; updatedAt?: string; binding?: { nativeId?: string } }>, projectId?: string): Crew {
  return tally(
    shownSessions(sessions, projectId).map(({ session: s, slot }) => ({
      keys: [`${s.provider}:${s.id}`, ...(s.binding?.nativeId ? [`${s.provider}:${s.binding.nativeId}`] : [])],
      slot,
      tone: ACTIVE.has(s.execution) ? (s.execution.startsWith('awaiting') ? 'waits' : 'busy') : s.execution === 'failed' ? 'bad' : 'ok',
    })),
  );
}

/** A team's members (not the removed ones), in their own identity slots. */
export function crewFromTeam(participants: ReadonlyArray<{ provider: string; sessionId?: string; state: string; color?: number }>): Crew {
  return tally(participants.filter((p) => p.state !== 'removed').map((p, i) => ({ keys: p.sessionId ? [`${p.provider}:${p.sessionId}`] : [], slot: p.color ?? i, tone: TEAM_TONE[p.state] ?? 'ok' })));
}

/* ------------------------------------------------------------------ the constellation's network, through the dock's gaps */

export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface GapGraph {
  nodes: Array<{ x: number; y: number; degree: number }>;
  edges: Array<[number, number]>;
}

/**
 * The lines that run down the middle of the gaps between panels, with a node where gaps meet: each panel's outline
 * pushed out by `out` (half the gap), corners closer than `tol` taken as one node, and every side split at the nodes on it
 * (so a T-junction joins). Shared sides come out once.
 */
export function gapGraph(boxes: readonly Box[], out: number, tol = 6): GapGraph {
  const pts: Array<{ x: number; y: number }> = [];
  const at = (x: number, y: number) => {
    const i = pts.findIndex((p) => Math.abs(p.x - x) <= tol && Math.abs(p.y - y) <= tol);
    if (i >= 0) return i;
    pts.push({ x, y });
    return pts.length - 1;
  };
  const frames = boxes.filter((b) => b.w > 0 && b.h > 0).map((b) => ({ l: b.x - out, t: b.y - out, r: b.x + b.w + out, b: b.y + b.h + out }));
  for (const f of frames) for (const [x, y] of [[f.l, f.t], [f.r, f.t], [f.r, f.b], [f.l, f.b]] as const) at(x, y);
  const seen = new Set<string>();
  const edges: Array<[number, number]> = [];
  const side = (horizontal: boolean, line: number, from: number, to: number) => {
    const on = pts
      .map((p, i) => ({ i, along: horizontal ? p.x : p.y, across: horizontal ? p.y : p.x }))
      .filter((p) => Math.abs(p.across - line) <= tol && p.along >= from - tol && p.along <= to + tol)
      .sort((a, b) => a.along - b.along);
    for (let k = 1; k < on.length; k++) {
      const a = Math.min(on[k - 1]!.i, on[k]!.i), b = Math.max(on[k - 1]!.i, on[k]!.i);
      if (a === b || seen.has(`${a}-${b}`)) continue;
      seen.add(`${a}-${b}`);
      edges.push([a, b]);
    }
  };
  for (const f of frames) {
    side(true, f.t, f.l, f.r);
    side(true, f.b, f.l, f.r);
    side(false, f.l, f.t, f.b);
    side(false, f.r, f.t, f.b);
  }
  const degree = pts.map(() => 0);
  for (const [a, b] of edges) {
    degree[a]!++;
    degree[b]!++;
  }
  return { nodes: pts.map((p, i) => ({ ...p, degree: degree[i]! })), edges };
}

/**
 * Which panels hold a working (or waiting) agent: a conversation panel names its agent; a team's shared conversation
 * and Team panel hold the whole team, so they take its first working member. Returns panel id → that member.
 */
export function heatOf(panels: Record<string, { type: string; params?: Record<string, unknown> }>, crew: Crew, teamBound: boolean): Map<string, CrewMember> {
  const hot = new Map<string, CrewMember>();
  const live = crew.members.filter((m) => m.tone === 'busy' || m.tone === 'waits');
  if (!live.length) return hot;
  const lead = live.find((m) => m.tone === 'busy') ?? live[0]!;
  for (const [id, p] of Object.entries(panels)) {
    const key = typeof p.params?.sessionKey === 'string' ? p.params.sessionKey : undefined;
    const named = key ? live.find((m) => m.keys.includes(key)) : undefined;
    if (p.type === 'conversation' && named) hot.set(id, named);
    else if (teamBound && (p.type === 'shared-conversation' || p.type === 'team')) hot.set(id, lead);
  }
  return hot;
}
