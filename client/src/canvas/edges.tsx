import { memo } from 'react';
import { BaseEdge, EdgeLabelRenderer, useInternalNode, useStore, type Edge, type EdgeProps, type InternalNode, type Node } from '@xyflow/react';
import type { CanvasEdge } from '@shared/canvas';
import { dispatchChip } from './model';

/**
 * The Canvas's lines. Each runs between the borders of its two cards (not from fixed handles), bent a little so a
 * saved link and real handoffs between the same pair, or links in both directions, never lie on top of each other, and
 * bent further around any other card in its way, so a line and its label never cross a card. Labels are buttons: they
 * open the line's explanation, as clicking the line does.
 */

export type CanvasEdgeData = {
  edge?: CanvasEdge;
  /** A tentative line while its connection is being chosen; it goes if the choice is cancelled. */
  draft?: boolean;
  dim?: boolean;
  hot?: boolean;
  onOpen?: (edgeId: string, at: { x: number; y: number }) => void;
};
export type CanvasEdgeType = Edge<CanvasEdgeData, 'cv'>;

function centre(n: InternalNode): { x: number; y: number; w: number; h: number } {
  const w = n.measured.width ?? n.width ?? 0;
  const h = n.measured.height ?? n.height ?? 0;
  return { x: n.internals.positionAbsolute.x + w / 2, y: n.internals.positionAbsolute.y + h / 2, w, h };
}

/** Where the line from a card's centre toward a point leaves the card's border (plus a small gap). */
function border(c: { x: number; y: number; w: number; h: number }, toward: { x: number; y: number }, gap = 6): { x: number; y: number } {
  const dx = toward.x - c.x;
  const dy = toward.y - c.y;
  if (!dx && !dy) return { x: c.x, y: c.y };
  const s = Math.min((c.w / 2 + gap) / Math.abs(dx || 1e-9), (c.h / 2 + gap) / Math.abs(dy || 1e-9));
  return { x: c.x + dx * Math.min(s, 1), y: c.y + dy * Math.min(s, 1) };
}

/** A quadratic curve bent to one side of the straight line; the label sits on the curve's middle. */
function bent(a: { x: number; y: number }, b: { x: number; y: number }, bend: number): { path: string; lx: number; ly: number } {
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const nx = -(b.y - a.y) / len;
  const ny = (b.x - a.x) / len;
  const cx = (a.x + b.x) / 2 + nx * bend;
  const cy = (a.y + b.y) / 2 + ny * bend;
  return { path: `M ${a.x},${a.y} Q ${cx},${cy} ${b.x},${b.y}`, lx: (a.x + 2 * cx + b.x) / 4, ly: (a.y + 2 * cy + b.y) / 4 };
}

const BEND: Record<CanvasEdge['type'] | 'draft', number> = { membership: 0, collaboration: 34, dispatch: -34, attention: 16, draft: 0 };
const CLEAR = 32; // room kept between a line (and its label) and a card it bends around
const MAX_BEND = 900;

type Pt = { x: number; y: number };
const cross = (o: Pt, a: Pt, b: Pt) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
function segmentsCross(p1: Pt, p2: Pt, q1: Pt, q2: Pt): boolean {
  const d1 = cross(q1, q2, p1);
  const d2 = cross(q1, q2, p2);
  const d3 = cross(p1, p2, q1);
  const d4 = cross(p1, p2, q2);
  return d1 * d2 < 0 && d3 * d4 < 0;
}
function segmentHitsRect(a: Pt, b: Pt, r: { x: number; y: number; w: number; h: number }): boolean {
  const inside = (p: Pt) => p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h;
  if (inside(a) || inside(b)) return true;
  const c = [{ x: r.x, y: r.y }, { x: r.x + r.w, y: r.y }, { x: r.x + r.w, y: r.y + r.h }, { x: r.x, y: r.y + r.h }];
  return c.some((p, i) => segmentsCross(a, b, p, c[(i + 1) % 4]!));
}

/**
 * How far to bend a line so it passes beside every card in its way: the smallest sideways bend that clears them all,
 * on whichever side needs less (ties keep the line's usual side). A quadratic curve's middle moves half its bend.
 */
function routeBend(a: Pt, b: Pt, base: number, nodes: Node[], skip: Set<string>): number {
  const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
  const nx = -(b.y - a.y) / len;
  const ny = (b.x - a.x) / len;
  let plus = 0;
  let minus = 0;
  let hit = false;
  for (const n of nodes) {
    if (skip.has(n.id) || n.hidden) continue;
    const w = n.measured?.width ?? 0;
    const h = n.measured?.height ?? 0;
    if (!w || !h) continue;
    const r = { x: n.position.x - CLEAR, y: n.position.y - CLEAR, w: w + 2 * CLEAR, h: h + 2 * CLEAR };
    if (!segmentHitsRect(a, b, r)) continue;
    hit = true;
    const ds = [
      { x: r.x, y: r.y },
      { x: r.x + r.w, y: r.y },
      { x: r.x + r.w, y: r.y + r.h },
      { x: r.x, y: r.y + r.h },
    ].map((p) => (p.x - a.x) * nx + (p.y - a.y) * ny);
    plus = Math.max(plus, ...ds);
    minus = Math.min(minus, ...ds);
  }
  if (!hit) return base;
  const side = Math.abs(plus) < Math.abs(minus) || (Math.abs(plus) === Math.abs(minus) && base >= 0) ? plus : minus;
  const bend = 2 * side;
  return Math.max(-MAX_BEND, Math.min(MAX_BEND, Math.abs(bend) < Math.abs(base) && Math.sign(bend) === Math.sign(base) ? base : bend));
}

function label(e: CanvasEdge | undefined, draft?: boolean): { text: string; tone: string } | undefined {
  if (draft) return { text: 'choosing…', tone: 'accent' };
  if (!e) return undefined;
  if (e.type === 'collaboration') return { text: e.kind === 'review' ? 'review with' : 'collaborate with', tone: 'accent' };
  if (e.type === 'dispatch') {
    const c = dispatchChip(e);
    return { text: `${c.text}${(e.count ?? 1) > 1 ? ` ×${e.count}` : ''}`, tone: c.tone };
  }
  if (e.type === 'membership' && e.role) return { text: e.role, tone: 'muted' };
  return undefined;
}

export const CanvasEdgeView = memo(function CanvasEdgeView({ id, source, target, data, markerEnd, selected }: EdgeProps<CanvasEdgeType>) {
  const s = useInternalNode(source);
  const t = useInternalNode(target);
  const nodes = useStore((st) => st.nodes);
  if (!s || !t) return null;
  const sc = centre(s);
  const tc = centre(t);
  const e = data?.edge;
  const kind = data?.draft ? 'draft' : (e?.type ?? 'membership');
  const from = border(sc, tc);
  const to = border(tc, sc, kind === 'membership' ? 4 : 8);
  const { path, lx, ly } = bent(from, to, routeBend(from, to, BEND[kind], nodes, new Set([source, target])));
  const chip = label(e, data?.draft);
  const tone = e?.type === 'dispatch' ? dispatchChip(e).tone : '';
  const cls = ['cv-edge', `t-${kind}`, e?.basis ? `b-${e.basis}` : '', tone ? `tone-${tone}` : '', data?.dim ? 'cv-dim' : '', data?.hot || selected ? 'hot' : ''].filter(Boolean).join(' ');
  return (
    <>
      <BaseEdge id={id} path={path} className={cls} markerEnd={markerEnd} interactionWidth={20} />
      {chip ? (
        <EdgeLabelRenderer>
          <button
            className={`cv-edge-label tone-${chip.tone} ${data?.dim ? 'cv-dim' : ''} ${data?.hot || selected ? 'hot' : ''} nodrag nopan`}
            style={{ transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)` }}
            onClick={(ev) => {
              ev.stopPropagation();
              data?.onOpen?.(id, { x: ev.clientX, y: ev.clientY });
            }}
            disabled={data?.draft}
            aria-label={`${chip.text}: explain this line`}
          >
            {chip.text}
          </button>
        </EdgeLabelRenderer>
      ) : null}
    </>
  );
});

export const edgeTypes = { cv: CanvasEdgeView };
