/**
 * Where a card goes the first time it appears on a canvas: a deterministic arrangement, computed once and then saved by
 * the page, never a running simulation. Cards gather around their project in a square spiral of grid cells (nearest
 * first, clockwise from the top), clusters sit side by side in rows, and a card is never put on top of one already
 * placed. A card that appears later takes the next free cell near its project; nothing already placed moves.
 */

export interface Size {
  w: number;
  h: number;
}

export const CARD: Size = { w: 264, h: 118 };
export const PROJECT: Size = { w: 232, h: 88 };
export const ATTENTION: Size = { w: 292, h: 168 };
/** Grid cells leave room between neighbours for a line and its label. */
const CELL = { w: CARD.w + 96, h: CARD.h + 64 };
const GAP = 32;
const ROW_WIDTH = 4200;

export function sizeOf(id: string): Size {
  return id === 'attention' ? ATTENTION : id.startsWith('project:') ? PROJECT : CARD;
}

interface Rect extends Size {
  x: number;
  y: number;
}

/** Grid offsets around a centre: ring 1 (8 cells), ring 2 (16)... each ring clockwise from the top. */
function spiral(count: number): Array<{ dx: number; dy: number }> {
  const out: Array<{ dx: number; dy: number }> = [];
  for (let k = 1; out.length < count && k < 60; k++) {
    const ring: Array<{ dx: number; dy: number; a: number }> = [];
    for (let dx = -k; dx <= k; dx++) for (let dy = -k; dy <= k; dy++) if (Math.max(Math.abs(dx), Math.abs(dy)) === k) ring.push({ dx, dy, a: (Math.atan2(dx, -dy) + Math.PI * 2) % (Math.PI * 2) });
    ring.sort((p, q) => p.a - q.a || p.dy - q.dy || p.dx - q.dx);
    out.push(...ring.map(({ dx, dy }) => ({ dx, dy })));
  }
  return out.slice(0, count);
}

/** How many grid rings a cluster of n cards needs (8, 24, 48... cards). */
function ringsFor(n: number): number {
  let k = 0;
  while ((2 * k + 1) ** 2 - 1 < n) k++;
  return Math.max(1, k);
}

export interface SeedInput {
  /** Clusters in display order; `project` is a project card id, or undefined for cards without a shown project. */
  clusters: Array<{ project?: string; agents: string[] }>;
  /** Whether the attention card is shown. */
  attention: boolean;
  /** Saved positions of the cards that are shown (top-left corners). */
  saved: Record<string, { x: number; y: number }>;
}

export function seedPositions(input: SeedInput): Record<string, { x: number; y: number }> {
  const seeds: Record<string, { x: number; y: number }> = {};
  const occupied: Rect[] = Object.entries(input.saved).map(([id, p]) => ({ x: p.x, y: p.y, ...sizeOf(id) }));
  const free = (r: Rect) => !occupied.some((o) => r.x < o.x + o.w + GAP && o.x < r.x + r.w + GAP && r.y < o.y + o.h + GAP && o.y < r.y + r.h + GAP);
  const take = (id: string, x: number, y: number) => {
    seeds[id] = { x: Math.round(x), y: Math.round(y) };
    occupied.push({ x, y, ...sizeOf(id) });
  };
  // cluster centres: a saved project card keeps its place; the others go in rows, each as wide as its spiral needs
  let cx = 0;
  let cy = 0;
  let rowHeight = 0;
  for (const cluster of input.clusters) {
    const k = ringsFor(cluster.agents.filter((a) => !input.saved[a]).length || 1);
    const width = (2 * k + 1) * CELL.w;
    const height = (2 * k + 1) * CELL.h;
    let centre: { x: number; y: number };
    const savedProject = cluster.project ? input.saved[cluster.project] : undefined;
    if (savedProject) centre = { x: savedProject.x + PROJECT.w / 2, y: savedProject.y + PROJECT.h / 2 };
    else {
      // the next spot in the rows whose centre is free
      let tries = 0;
      for (;;) {
        if (cx > 0 && cx + width > ROW_WIDTH) {
          cx = 0;
          cy += rowHeight + CELL.h;
          rowHeight = 0;
        }
        centre = { x: cx + width / 2, y: cy + height / 2 };
        cx += width + CELL.w / 2;
        rowHeight = Math.max(rowHeight, height);
        const spot = cluster.project ? { x: centre.x - PROJECT.w / 2, y: centre.y - PROJECT.h / 2, ...PROJECT } : { x: centre.x - CARD.w / 2, y: centre.y - CARD.h / 2, ...CARD };
        if (free(spot) || ++tries > 200) break;
      }
      if (cluster.project) take(cluster.project, centre.x - PROJECT.w / 2, centre.y - PROJECT.h / 2);
    }
    const cells = spiral(600);
    let next = cluster.project ? 0 : -1; // without a project card the centre cell takes a card too
    for (const id of cluster.agents) {
      if (input.saved[id]) continue;
      for (;;) {
        const cell = next < 0 ? { dx: 0, dy: 0 } : cells[next];
        next++;
        if (!cell) {
          take(id, centre.x + (next % 7) * 12, centre.y + CELL.h * 40 + next * 4); // far beyond any real canvas: never reached in practice
          break;
        }
        const x = centre.x + cell.dx * CELL.w - CARD.w / 2;
        const y = centre.y + cell.dy * CELL.h - CARD.h / 2;
        if (free({ x, y, ...CARD })) {
          take(id, x, y);
          break;
        }
      }
    }
  }
  if (input.attention && !input.saved.attention) {
    const xs = occupied.map((o) => o.x);
    const ys = occupied.map((o) => o.y);
    const x = (xs.length ? Math.min(...xs) : 0) - ATTENTION.w - 140;
    let y = ys.length ? Math.min(...ys) : 0;
    while (!free({ x, y, ...ATTENTION }) && y < 1e5) y += ATTENTION.h + GAP;
    take('attention', x, y);
  }
  return seeds;
}
