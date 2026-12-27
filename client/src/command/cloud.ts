import type { CommunitySummary } from '@shared/types';

/**
 * Shared data model and deterministic layout for the Command view's graph core (WebGL) and its 2D fallback.
 * Everything here is derived from the real imported graph: positions encode community membership and real edges.
 */

/**
 * Community palette (Halo, 2026-10-07, after the concept's clusters): blue, violet, green, cyan and indigo first, then
 * softer tones, readable on deep space. Activity marks are rings in their own colours, so a node's colour never says
 * what was done to it.
 */
export const CLOUD_COLORS = ['#3c96ff', '#965aff', '#ffbe50', '#50e68c', '#7b7dff', '#45c8ff', '#5fe0d0', '#6fb0ff', '#b9a0ff', '#8fe3b0', '#e4efff', '#ff5a78'];

export interface CloudData {
  total: number;
  edgeTotal?: number;
  /** [id, label, community, degree, fileType] */
  nodes: Array<[string, string, number, number, string]>;
  /** Real edges between sampled nodes, as index pairs into `nodes`. */
  edges?: Array<[number, number]>;
  communities: CommunitySummary[];
  communityEdges?: Array<{ a: number; b: number; count: number }>;
}

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function gauss(r: () => number): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = r();
  while (v === 0) v = r();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/** Communities ordered by sampled size (largest first) → rank and palette index. Shared by every view and legend. */
export function communityOrder(data: CloudData): { order: Array<[number, number]>; rankOf: Map<number, number>; colorOf: Map<number, number> } {
  const counts = new Map<number, number>();
  for (const n of data.nodes) counts.set(n[2], (counts.get(n[2]) ?? 0) + 1);
  const order = Array.from(counts.entries()).sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  const rankOf = new Map<number, number>();
  const colorOf = new Map<number, number>();
  order.forEach(([cid], rank) => {
    rankOf.set(cid, rank);
    colorOf.set(cid, rank % CLOUD_COLORS.length);
  });
  return { order, rankOf, colorOf };
}

export interface Layout3D {
  n: number;
  /** final positions, xyz per node */
  pos: Float32Array;
  /** where each node starts its reveal (near its community centre) */
  origin: Float32Array;
  size: Float32Array;
  phase: Float32Array;
  /** community rank per node (for focus uniforms) */
  rank: Float32Array;
  colorIdx: Uint8Array;
  /** Open view only: 1 for a community's best-connected members, less for the rest (drawn smaller and dimmer). */
  weight?: Float32Array;
  /** Open view only: the node at the centre (the largest community's best-connected member). */
  hub?: number;
  /** Open view only: each ring's plane (two unit vectors): a point of the ring is its centroid + r (cos a u + sin a v). */
  ringBasis?: Map<number, { u: [number, number, number]; v: [number, number, number] }>;
  /** Open view only: the hub's own neighbours set round it (the concept's gold beads on short spokes). */
  satellites?: number[];
  rankOf: Map<number, number>;
  colorOf: Map<number, number>;
  centroids: Map<number, [number, number, number]>;
  neighbors: number[][];
}

/**
 * Deterministic 3D layout. Each community gets a direction on a Fibonacci sphere (shuffled, so size does not decide
 * direction); larger communities sit nearer the core. Members start scattered around their community centre, then
 * a short spring relaxation over the real sampled edges pulls connected nodes together, so structure is visible:
 * hubs with their neighbourhoods, bridges between communities. No randomness leaks across renders.
 */
export function layout3D(data: CloudData): Layout3D {
  const n = data.nodes.length;
  const { order, rankOf, colorOf } = communityOrder(data);
  const K = Math.max(1, order.length);
  const maxCount = order[0]?.[1] ?? 1;
  const golden = Math.PI * (3 - Math.sqrt(5));
  const perm = Array.from({ length: K }, (_, i) => i);
  const shuffle = rng(K * 7919 + 17);
  for (let i = K - 1; i > 0; i--) {
    const j = Math.floor(shuffle() * (i + 1));
    [perm[i], perm[j]] = [perm[j]!, perm[i]!];
  }
  const centre = new Map<number, { x: number; y: number; z: number; sigma: number }>();
  order.forEach(([cid, count], r) => {
    const t = K === 1 ? 0 : r / (K - 1);
    const slot = perm[r]!;
    const y = 1 - 2 * ((slot + 0.5) / K);
    const rad = Math.sqrt(Math.max(0, 1 - y * y));
    const th = golden * slot;
    const radius = K === 1 ? 0 : 0.3 + 0.64 * Math.sqrt(t);
    centre.set(cid, { x: Math.cos(th) * rad * radius, y: y * radius, z: Math.sin(th) * rad * radius, sigma: 0.035 + 0.12 * Math.sqrt(count / maxCount) });
  });

  const rand = rng(data.total * 31 + n);
  const pos = new Float32Array(n * 3);
  const size = new Float32Array(n);
  const phase = new Float32Array(n);
  const rank = new Float32Array(n);
  const colorIdx = new Uint8Array(n);
  const sigmaOf = new Float32Array(n);
  const cx = new Float32Array(n * 3);
  data.nodes.forEach((node, i) => {
    const c = centre.get(node[2])!;
    pos[i * 3] = c.x + gauss(rand) * c.sigma;
    pos[i * 3 + 1] = c.y + gauss(rand) * c.sigma;
    pos[i * 3 + 2] = c.z + gauss(rand) * c.sigma;
    cx[i * 3] = c.x;
    cx[i * 3 + 1] = c.y;
    cx[i * 3 + 2] = c.z;
    sigmaOf[i] = c.sigma;
    size[i] = 1 + Math.min(3, Math.log2(1 + node[3]) * 0.42);
    phase[i] = rand() * Math.PI * 2;
    rank[i] = rankOf.get(node[2]) ?? 0;
    colorIdx[i] = colorOf.get(node[2]) ?? 0;
  });

  // spring relaxation over real edges (bounded work; cooled)
  const edges = data.edges ?? [];
  const neighbors: number[][] = Array.from({ length: n }, () => []);
  for (const [a, b] of edges) {
    if (a >= n || b >= n) continue;
    neighbors[a]!.push(b);
    neighbors[b]!.push(a);
  }
  // Small graphs (a neighbourhood, a community overview, the sample) get a full force-directed pass so every
  // node and label has room; large clouds keep the cheap spring pass below.
  if (n > 1 && n <= 400 && K < n) forceLayout(n, pos, cx, edges, rand);
  const iters = edges.length && n > 400 ? Math.min(140, Math.max(40, Math.round(3.2e6 / (edges.length + n)))) : 0;
  for (let it = 0; it < iters; it++) {
    const cool = 1 - it / iters;
    for (const [a, b] of edges) {
      if (a >= n || b >= n) continue;
      const ax = a * 3;
      const bx = b * 3;
      const dx = pos[bx]! - pos[ax]!;
      const dy = pos[bx + 1]! - pos[ax + 1]!;
      const dz = pos[bx + 2]! - pos[ax + 2]!;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz) + 1e-6;
      const same = rank[a] === rank[b];
      const rest = same ? 0.5 * sigmaOf[a]! : 0;
      const k = (same ? 0.14 : 0.005) * cool;
      const f = ((d - rest) / d) * k * 0.5;
      pos[ax] = pos[ax]! + dx * f;
      pos[ax + 1] = pos[ax + 1]! + dy * f;
      pos[ax + 2] = pos[ax + 2]! + dz * f;
      pos[bx] = pos[bx]! - dx * f;
      pos[bx + 1] = pos[bx + 1]! - dy * f;
      pos[bx + 2] = pos[bx + 2]! - dz * f;
    }
    const pull = 0.018 * cool;
    for (let i = 0; i < n * 3; i++) pos[i] = pos[i]! + (cx[i]! - pos[i]!) * pull;
  }

  // normalise: the 98th-percentile radius maps to 1 so a few outliers cannot shrink the whole cloud
  const radii: number[] = [];
  for (let i = 0; i < n; i++) radii.push(Math.hypot(pos[i * 3]!, pos[i * 3 + 1]!, pos[i * 3 + 2]!));
  radii.sort((a, b) => a - b);
  const rRef = radii[Math.min(radii.length - 1, Math.floor(radii.length * (n <= 400 ? 0.92 : 0.98)))] || 1;
  const scale = rRef > 0.05 ? 1 / rRef : 1;
  for (let i = 0; i < n * 3; i++) pos[i] = pos[i]! * scale;

  const sums = new Map<number, [number, number, number, number]>();
  data.nodes.forEach((node, i) => {
    const s = sums.get(node[2]) ?? [0, 0, 0, 0];
    s[0] += pos[i * 3]!;
    s[1] += pos[i * 3 + 1]!;
    s[2] += pos[i * 3 + 2]!;
    s[3] += 1;
    sums.set(node[2], s);
  });
  const centroids = new Map<number, [number, number, number]>();
  for (const [cid, s] of sums) centroids.set(cid, [s[0] / s[3], s[1] / s[3], s[2] / s[3]]);
  const origin = new Float32Array(n * 3);
  data.nodes.forEach((node, i) => {
    const c = centroids.get(node[2])!;
    origin[i * 3] = c[0] * 0.22;
    origin[i * 3 + 1] = c[1] * 0.22;
    origin[i * 3 + 2] = c[2] * 0.22;
  });
  return { n, pos, origin, size, phase, rank, colorIdx, rankOf, colorOf, centroids, neighbors };
}

/**
 * Fruchterman-Reingold in 3D: all-pairs repulsion, attraction along real edges, and a pull toward each node's
 * community centre so communities stay together. O(n^2) per step, used only for n <= 400.
 */
function forceLayout(n: number, pos: Float32Array, centre: Float32Array, edges: Array<[number, number]>, rand: () => number) {
  const k = 0.9 * Math.cbrt(4.19 / n);
  const k2 = k * k;
  const iters = 170;
  const disp = new Float32Array(n * 3);
  const mass = new Float32Array(n).fill(1);
  for (const [a, b] of edges) {
    if (a < n) mass[a] = mass[a]! + 1;
    if (b < n) mass[b] = mass[b]! + 1;
  }
  for (let i = 0; i < n; i++) mass[i] = Math.sqrt(mass[i]!);
  for (let it = 0; it < iters; it++) {
    const temp = 0.12 * (1 - it / iters) + 0.003;
    disp.fill(0);
    for (let i = 0; i < n; i++) {
      const ix = i * 3;
      for (let j = i + 1; j < n; j++) {
        const jx = j * 3;
        let dx = pos[ix]! - pos[jx]!;
        let dy = pos[ix + 1]! - pos[jx + 1]!;
        let dz = pos[ix + 2]! - pos[jx + 2]!;
        let d2 = dx * dx + dy * dy + dz * dz;
        if (d2 < 1e-8) {
          dx = (rand() - 0.5) * 1e-3;
          dy = (rand() - 0.5) * 1e-3;
          dz = (rand() - 0.5) * 1e-3;
          d2 = 1e-6;
        }
        const f = (k2 * mass[i]! * mass[j]!) / d2;
        disp[ix] = disp[ix]! + dx * f;
        disp[ix + 1] = disp[ix + 1]! + dy * f;
        disp[ix + 2] = disp[ix + 2]! + dz * f;
        disp[jx] = disp[jx]! - dx * f;
        disp[jx + 1] = disp[jx + 1]! - dy * f;
        disp[jx + 2] = disp[jx + 2]! - dz * f;
      }
    }
    for (const [a, b] of edges) {
      if (a >= n || b >= n) continue;
      const ax = a * 3;
      const bx = b * 3;
      const dx = pos[ax]! - pos[bx]!;
      const dy = pos[ax + 1]! - pos[bx + 1]!;
      const dz = pos[ax + 2]! - pos[bx + 2]!;
      const f = Math.sqrt(dx * dx + dy * dy + dz * dz) / k;
      disp[ax] = disp[ax]! - dx * f;
      disp[ax + 1] = disp[ax + 1]! - dy * f;
      disp[ax + 2] = disp[ax + 2]! - dz * f;
      disp[bx] = disp[bx]! + dx * f;
      disp[bx + 1] = disp[bx + 1]! + dy * f;
      disp[bx + 2] = disp[bx + 2]! + dz * f;
    }
    for (let i = 0; i < n; i++) {
      const ix = i * 3;
      for (let d = 0; d < 3; d++) disp[ix + d] = disp[ix + d]! + (centre[ix + d]! - pos[ix + d]!) * 0.25 * mass[i]!;
      const len = Math.hypot(disp[ix]!, disp[ix + 1]!, disp[ix + 2]!) + 1e-9;
      const m = Math.min(len, temp) / len;
      for (let d = 0; d < 3; d++) pos[ix + d] = pos[ix + d]! + disp[ix + d]! * m;
    }
  }
}

/**
 * The concept's constellation (Command's open view; 2026-10-08, after the owner: "still unacceptably different from the
 * concept image"): the sample's best-connected node alone at the centre (the concept's "src"); the eight largest
 * communities as rings of their best-connected members on an ellipse around it, placed so that communities sharing
 * edges sit side by side; and every other node spread evenly over the panel by its real edges (springs) and a gentle
 * mutual repulsion, the best-connected of them bright and the rest faint dust. Laid out `aspect` times wider than tall
 * (at most 2.6), in depth as a shallow dome facing the viewer (2026-10-08, after the owner: "on a flat plane not 3D"): the
 * middle nearest, the edges further back, every loose node a little in front of or behind it and every ring tilted a
 * little, so the view's sway shows it in depth while the picture stays within the panel. The nodes, their communities
 * and their edges are the graph's own; only where they sit differs from layout3D (which the orbit view keeps).
 * Deterministic: the same data and aspect always land in the same place.
 */
export function layoutShells(data: CloudData, aspect = 1): Layout3D {
  const ax = Math.max(1, Math.min(2.6, aspect));
  const n = data.nodes.length;
  const { order, rankOf, colorOf } = communityOrder(data);
  const K = Math.max(1, order.length);
  const maxCount = order[0]?.[1] ?? 1;
  const deg = (i: number) => data.nodes[i]![3];
  const rand = rng(data.total * 131 + n * 7 + K);
  const pos = new Float32Array(n * 3);
  const size = new Float32Array(n);
  const phase = new Float32Array(n);
  const rank = new Float32Array(n);
  const colorIdx = new Uint8Array(n);
  const weight = new Float32Array(n).fill(1);
  const members = new Map<number, number[]>();
  data.nodes.forEach((node, i) => {
    (members.get(node[2]) ?? members.set(node[2], []).get(node[2])!).push(i);
    size[i] = 1 + Math.min(3, Math.log2(1 + node[3]) * 0.42);
    phase[i] = rand() * Math.PI * 2;
    rank[i] = rankOf.get(node[2]) ?? 0;
    colorIdx[i] = colorOf.get(node[2]) ?? 0;
  });
  for (const idx of members.values()) idx.sort((a, b) => deg(b) - deg(a) || a - b);
  const neighbors: number[][] = Array.from({ length: n }, () => []);
  for (const [a, b] of data.edges ?? []) {
    if (a >= n || b >= n || a === b) continue;
    neighbors[a]!.push(b);
    neighbors[b]!.push(a);
  }
  // the hub: the best-connected node of the sample, alone at the centre
  let hub = -1;
  for (let i = 0; i < n; i++) if (hub < 0 || deg(i) > deg(hub)) hub = i;

  // how many edges each pair of communities shares: linked communities are placed side by side
  const link = new Map<number, Map<number, number>>();
  const bump = (a: number, b: number) => {
    const m = link.get(a) ?? link.set(a, new Map()).get(a)!;
    m.set(b, (m.get(b) ?? 0) + 1);
  };
  for (const [a, b] of data.edges ?? []) {
    if (a >= n || b >= n) continue;
    const ca = data.nodes[a]![2];
    const cb = data.nodes[b]![2];
    if (ca === cb) continue;
    bump(ca, cb);
    bump(cb, ca);
  }
  // the rings' places: an ellipse around the hub, alternately nearer and further (their depth comes from the dome)
  const S = Math.min(8, K);
  type Slot = { x: number; y: number; z: number; used?: boolean };
  const slots: Slot[] = Array.from({ length: S }, (_, j) => {
    const th = -Math.PI / 2 + (j / Math.max(1, S)) * Math.PI * 2 + 0.42;
    const rr = j % 2 ? 0.64 : 0.84;
    return { x: Math.cos(th) * rr * ax * 0.95, y: Math.sin(th) * rr * 0.9, z: 0 };
  });
  // every ring wholly inside the frame (the largest ring's size, its members' jitter included), so the frame's edge
  // never bends a ring or pushes a loose node into one
  const frameOf = (x: number, y: number) => Math.hypot(x / ax, y * 0.98);
  for (const s of slots) {
    for (let t = 0; t < 24; t++) {
      let worst = 0;
      for (let k = 0; k < 16; k++) worst = Math.max(worst, frameOf(s.x + Math.cos((k / 16) * Math.PI * 2) * 0.29, s.y + Math.sin((k / 16) * Math.PI * 2) * 0.29));
      if (worst <= 0.97) break;
      s.x *= 0.97;
      s.y *= 0.97;
    }
  }
  const centre = new Map<number, { x: number; y: number; z: number; r: number }>();
  order.slice(0, S).forEach(([cid, count]) => {
    const linked: Array<[{ x: number; y: number; z: number }, number]> = [];
    for (const [pc, w] of link.get(cid) ?? []) {
      const p = centre.get(pc);
      if (p) linked.push([p, w]);
    }
    let best = -1;
    let bestCost = Infinity;
    for (let k = 0; k < slots.length; k++) {
      const s = slots[k]!;
      if (s.used) continue;
      if (!linked.length) {
        best = k;
        break;
      }
      let cost = 0;
      for (const [p, w] of linked) cost += w * Math.hypot(s.x - p.x, s.y - p.y, s.z - p.z);
      if (cost < bestCost - 1e-9) {
        bestCost = cost;
        best = k;
      }
    }
    const s = slots[best]!;
    s.used = true;
    centre.set(cid, { x: s.x, y: s.y, z: s.z, r: 0.078 + 0.098 * Math.sqrt(count / maxCount) });
  });
  const spheres = [...centre.values()];
  // the hub's own loose neighbours (up to six, best-connected first) round it as satellites, as in the concept: they
  // are its real edges, drawn short; the rest of the field keeps clear of them and of the hub
  const SAT_R = 0.19 * ax;
  const ringMember = new Set<number>();
  for (const [cid, idx] of members) if (centre.has(cid)) for (const i of idx.filter((x) => x !== hub).slice(0, 12)) ringMember.add(i);
  const satellites = hub >= 0 ? (neighbors[hub] ?? []).filter((j) => j !== hub && !ringMember.has(j)).sort((a, b) => deg(b) - deg(a) || a - b).slice(0, 6) : [];
  const satSet = new Set(satellites);
  if (hub >= 0) spheres.push({ x: 0, y: 0, z: 0, r: satellites.length ? SAT_R * 0.5 : 0.07 * ax });
  // where a community without a ring settles: beside the ring it shares the most edges with, else anywhere on the panel
  const homeOf = (cid: number): { x: number; y: number; z: number; r: number } => {
    let best: { x: number; y: number; z: number; r: number } | undefined;
    let bw = 0;
    for (const [pc, w] of link.get(cid) ?? []) {
      const c = centre.get(pc);
      if (c && w > bw) {
        bw = w;
        best = c;
      }
    }
    if (best) return best;
    const a = rand() * Math.PI * 2;
    const rr = 0.25 + rand() * 0.6;
    return { x: Math.cos(a) * rr * ax, y: Math.sin(a) * rr * 0.8, z: 0, r: 0.12 };
  };

  // each ring: up to twelve best-connected members round it (the concept's 10-13), facing the viewer but tilted a little
  // (up to about 17° each way, its own); nothing inside it, so its centre stays dark
  const anchor = new Float32Array(n * 3);
  const loose: number[] = [];
  const ringCid = new Int32Array(n).fill(-1);
  const ringBasis = new Map<number, { u: [number, number, number]; v: [number, number, number] }>();
  if (hub >= 0) weight[hub] = 1;
  for (const [cid, idx] of members) {
    const list = idx.filter((i) => i !== hub && !satSet.has(i));
    const c = centre.get(cid);
    const home = c ?? homeOf(cid);
    const onRing = c ? Math.min(list.length, 12) : 0;
    const spin = ((cid * 37) % 100) / 100;
    const tiltX = (((cid * 53) % 100) / 100 - 0.5) * 0.6;
    const tiltY = (((cid * 29) % 100) / 100 - 0.5) * 0.6;
    if (c) ringBasis.set(cid, { u: [Math.cos(tiltY), 0, Math.sin(tiltY)], v: [0, Math.cos(tiltX), Math.sin(tiltX)] });
    const onTilted = (i: number, ox: number, oy: number, oz: number) => {
      pos[i * 3] = c!.x + ox * Math.cos(tiltY);
      pos[i * 3 + 1] = c!.y + oy * Math.cos(tiltX);
      pos[i * 3 + 2] = c!.z + ox * Math.sin(tiltY) + oy * Math.sin(tiltX) + oz;
      ringCid[i] = cid;
    };
    list.forEach((i, k) => {
      anchor[i * 3] = home.x;
      anchor[i * 3 + 1] = home.y;
      anchor[i * 3 + 2] = home.z;
      if (c && k < onRing) {
        const a = (k / onRing + spin) * Math.PI * 2;
        const rr = c.r * (0.95 + rand() * 0.1);
        onTilted(i, Math.cos(a) * rr, Math.sin(a) * rr, (rand() - 0.5) * 0.12 * c.r);
        return;
      }
      loose.push(i);
      const a = rand() * Math.PI * 2;
      const rr = c ? c.r * (1.4 + rand() * 1.8) : home.r * (1.1 + rand() * 1.6);
      pos[i * 3] = home.x + Math.cos(a) * rr;
      pos[i * 3 + 1] = home.y + Math.sin(a) * rr * 0.9;
      pos[i * 3 + 2] = home.z + (rand() - 0.5) * 0.2;
    });
  }
  satellites.forEach((i, k) => {
    const a = (k / satellites.length) * Math.PI * 2 + 0.6;
    pos[i * 3] = Math.cos(a) * SAT_R;
    pos[i * 3 + 1] = Math.sin(a) * SAT_R * 0.92;
    pos[i * 3 + 2] = 0;
    weight[i] = 0.85;
  });
  // the concept's bright points, set out evenly over the whole panel, each as near its own neighbours as the field
  // allows: on a sample of the concept's size (up to 700 nodes) every loose node; on a larger one its best-connected 35%,
  // at most 300, and the faint rest stay beside their community as dust
  const byDeg = loose.slice().sort((a, b) => deg(b) - deg(a) || a - b);
  const bright = n <= SMALL_SAMPLE ? byDeg.length : Math.min(Math.ceil(byDeg.length * 0.35), 300);
  placeField(pos, byDeg.slice(0, bright), anchor, neighbors, spheres, ax, rand);
  relaxField(pos, byDeg.slice(bright, bright + RELAX_MAX), anchor, neighbors, spheres, ax);
  for (const i of byDeg.slice(bright + RELAX_MAX)) keepOutOfSpheres(pos, i, spheres);
  byDeg.forEach((i, k) => {
    weight[i] = k < bright ? 0.85 : 0.12;
  });

  // the frame: x within about ±1 (the panel's width), y within about ±1/aspect; a few far nodes drawn in to its edge.
  // Depth, in proportion to the panel's height (so a wide panel, whose camera sits nearer, looks as deep as a narrower
  // one: `dz`): a shallow dome (the hub at its top, nearest; the panel's edges about 0.26 dz further back), each loose
  // node up to 0.24 dz in front of or behind it, each ring at the dome's depth for its centre with its tilt.
  const scale = 1 / ax;
  const dz = 1.8 / ax;
  const dome = (x: number, y: number) => Math.max(-0.6 * dz, -0.26 * dz * (x * x + 0.55 * (y * ax) * (y * ax)));
  const jitter = Float32Array.from({ length: n }, () => (rand() - 0.5) * 0.48 * dz);
  for (let i = 0; i < n; i++) {
    const x = pos[i * 3]! * scale;
    const y = pos[i * 3 + 1]! * scale;
    const over = Math.hypot(x, y * ax * 0.98) / 1.03;
    const k = over > 1 ? 1 / over : 1;
    pos[i * 3] = x * k;
    pos[i * 3 + 1] = y * k;
    const rc = ringCid[i]!;
    const c = rc >= 0 ? centre.get(rc) : undefined;
    pos[i * 3 + 2] = i === hub ? 0 : c ? dome(c.x * scale, c.y * scale) + (pos[i * 3 + 2]! - c.z) * scale : dome(x * k, y * k) + jitter[i]!;
  }
  const centroids = new Map<number, [number, number, number]>();
  for (const [cid, c] of centre) centroids.set(cid, [c.x * scale, c.y * scale, dome(c.x * scale, c.y * scale)]);
  for (const [cid, idx] of members) {
    if (centroids.has(cid) || !idx.length) continue;
    let x = 0;
    let y = 0;
    let z = 0;
    for (const i of idx) {
      x += pos[i * 3]!;
      y += pos[i * 3 + 1]!;
      z += pos[i * 3 + 2]!;
    }
    centroids.set(cid, [x / idx.length, y / idx.length, z / idx.length]);
  }
  const origin = new Float32Array(n * 3);
  data.nodes.forEach((node, i) => {
    const c = centroids.get(node[2])!;
    origin[i * 3] = c[0] * 0.22;
    origin[i * 3 + 1] = c[1] * 0.22;
    origin[i * 3 + 2] = c[2] * 0.22;
  });
  return { n, pos, origin, size, phase, rank, colorIdx, weight, rankOf, colorOf, centroids, neighbors, ringBasis, satellites, ...(hub >= 0 ? { hub } : {}) };
}

/**
 * The concept's even field of points: candidate places on a jittered hexagonal grid over the panel (a rounded
 * rectangle, so its corners fill too), clear of the rings; then, best-connected first, each node takes the free place
 * nearest the middle of its already-placed neighbours (else its community's ring). So the panel fills evenly and a
 * node's real edges stay short. Deterministic, and cheap: a couple of hundred nodes over a few hundred places.
 */
function placeField(pos: Float32Array, nodes: number[], anchor: Float32Array, neighbors: number[][], spheres: Array<{ x: number; y: number; z: number; r: number }>, ax: number, rand: () => number) {
  if (!nodes.length) return;
  const rx = ax * 0.95;
  const ry = 0.92;
  const inside = (x: number, y: number) => Math.abs(x / rx) ** 3 + Math.abs(y / ry) ** 3 <= 1;
  const clear = (x: number, y: number) => spheres.every((s) => Math.hypot(x - s.x, y - s.y) > s.r * 1.38);
  // the spacing that gives about a tenth more places than nodes: estimated from the rings' share of the panel, then
  // made finer until there really are enough places (the rings' clear zones overlap the frame and one another)
  const area = 4 * rx * ry * 0.88;
  const free = Math.max(0.3, 1 - spheres.reduce((a, s) => a + Math.PI * (s.r * 1.38) ** 2, 0) / area);
  let step = Math.sqrt((area * free) / (nodes.length * 1.1) / 0.866);
  let cand: Array<[number, number]> = [];
  for (let attempt = 0; attempt < 8; attempt++) {
    cand = [];
    let row = 0;
    for (let y = -ry; y <= ry; y += step * 0.866, row++) {
      for (let x = -rx + (row % 2 ? step / 2 : 0); x <= rx; x += step) {
        const px = x + (rand() - 0.5) * step * 0.5;
        const py = y + (rand() - 0.5) * step * 0.5;
        if (inside(px, py) && clear(px, py)) cand.push([px, py]);
      }
    }
    if (cand.length >= nodes.length * 1.05) break;
    step *= Math.sqrt(Math.max(0.3, cand.length / (nodes.length * 1.1)));
  }
  const used = new Uint8Array(cand.length);
  const placed = new Set<number>();
  const inField = new Set(nodes);
  const fixed = (j: number) => !inField.has(j) || placed.has(j);
  for (const i of nodes) {
    let tx = 0;
    let ty = 0;
    let c = 0;
    for (const j of neighbors[i]!) {
      if (!fixed(j)) continue;
      tx += pos[j * 3]!;
      ty += pos[j * 3 + 1]!;
      c++;
    }
    if (c) {
      tx /= c;
      ty /= c;
    } else {
      tx = anchor[i * 3]!;
      ty = anchor[i * 3 + 1]!;
    }
    let best = -1;
    let bd = Infinity;
    for (let k = 0; k < cand.length; k++) {
      if (used[k]) continue;
      const d = (cand[k]![0] - tx) ** 2 + (cand[k]![1] - ty) ** 2;
      if (d < bd) {
        bd = d;
        best = k;
      }
    }
    if (best < 0) {
      keepOutOfSpheres(pos, i, spheres);
      continue;
    }
    used[best] = 1;
    placed.add(i);
    pos[i * 3] = cand[best]![0];
    pos[i * 3 + 1] = cand[best]![1];
    pos[i * 3 + 2] = (rand() - 0.5) * 0.18;
  }
}

/**
 * Spread the loose nodes over the panel: each is drawn along its real edges toward its neighbours and, faintly, toward
 * its community, pushed apart from loose nodes closer than the spacing, kept inside the panel's ellipse, close to the
 * picture plane and out of the rings. So nodes that link two communities end up between them, lines stay short, and
 * the whole panel fills evenly, as in the concept. Deterministic. Near pairs are found through a grid of spacing-sized
 * cells, so a pass costs about the number of loose nodes rather than its square.
 */
function relaxField(pos: Float32Array, loose: number[], anchor: Float32Array, neighbors: number[][], spheres: Array<{ x: number; y: number; z: number; r: number }>, ax: number, steps = loose.length > 800 ? 26 : 40) {
  const L = loose.length;
  if (!L) return;
  const d0 = 0.17;
  const f = new Float32Array(L * 3);
  const cellOf = (v: number) => Math.max(-500, Math.min(500, Math.floor(v / d0)));
  const keyOf = (ix: number, iy: number, iz: number) => ((ix + 512) * 1024 + (iy + 512)) * 1024 + (iz + 512);
  const grid = new Map<number, number[]>();
  const cells = new Int32Array(L * 3);
  const rx = ax * 0.96;
  const ry = 0.94;
  for (let t = 0; t < steps; t++) {
    const gain = 1 - (t / steps) * 0.6;
    f.fill(0);
    loose.forEach((i, a) => {
      const nb = neighbors[i]!;
      if (nb.length) {
        let mx = 0;
        let my = 0;
        let mz = 0;
        for (const j of nb) {
          mx += pos[j * 3]!;
          my += pos[j * 3 + 1]!;
          mz += pos[j * 3 + 2]!;
        }
        f[a * 3] = f[a * 3]! + (mx / nb.length - pos[i * 3]!) * 0.045;
        f[a * 3 + 1] = f[a * 3 + 1]! + (my / nb.length - pos[i * 3 + 1]!) * 0.045;
        f[a * 3 + 2] = f[a * 3 + 2]! + (mz / nb.length - pos[i * 3 + 2]!) * 0.045;
      }
      f[a * 3] = f[a * 3]! + (anchor[i * 3]! - pos[i * 3]!) * 0.01;
      f[a * 3 + 1] = f[a * 3 + 1]! + (anchor[i * 3 + 1]! - pos[i * 3 + 1]!) * 0.01;
      // close to the picture plane: depth for parallax, never a deep cloud
      f[a * 3 + 2] = f[a * 3 + 2]! - pos[i * 3 + 2]! * 0.08;
    });
    grid.clear();
    for (let a = 0; a < L; a++) {
      const i = loose[a]!;
      const cx = cellOf(pos[i * 3]!);
      const cy = cellOf(pos[i * 3 + 1]!);
      const cz = cellOf(pos[i * 3 + 2]!);
      cells[a * 3] = cx;
      cells[a * 3 + 1] = cy;
      cells[a * 3 + 2] = cz;
      const k = keyOf(cx, cy, cz);
      const list = grid.get(k);
      if (list) list.push(a);
      else grid.set(k, [a]);
    }
    for (let a = 0; a < L; a++) {
      const i = loose[a]!;
      for (let ox = -1; ox <= 1; ox++) {
        for (let oy = -1; oy <= 1; oy++) {
          for (let oz = -1; oz <= 1; oz++) {
            const list = grid.get(keyOf(cells[a * 3]! + ox, cells[a * 3 + 1]! + oy, cells[a * 3 + 2]! + oz));
            if (!list) continue;
            for (const b of list) {
              if (b <= a) continue;
              const j = loose[b]!;
              const dx = pos[i * 3]! - pos[j * 3]!;
              const dy = pos[i * 3 + 1]! - pos[j * 3 + 1]!;
              const dz = pos[i * 3 + 2]! - pos[j * 3 + 2]!;
              const d2 = dx * dx + dy * dy + dz * dz;
              if (d2 >= d0 * d0 || d2 < 1e-12) continue;
              const d = Math.sqrt(d2);
              const push = ((d0 - d) / d) * 0.3;
              f[a * 3] = f[a * 3]! + dx * push;
              f[a * 3 + 1] = f[a * 3 + 1]! + dy * push;
              f[a * 3 + 2] = f[a * 3 + 2]! + dz * push * 0.3;
              f[b * 3] = f[b * 3]! - dx * push;
              f[b * 3 + 1] = f[b * 3 + 1]! - dy * push;
              f[b * 3 + 2] = f[b * 3 + 2]! - dz * push * 0.3;
            }
          }
        }
      }
    }
    loose.forEach((i, a) => {
      pos[i * 3] = pos[i * 3]! + f[a * 3]! * gain;
      pos[i * 3 + 1] = pos[i * 3 + 1]! + f[a * 3 + 1]! * gain;
      pos[i * 3 + 2] = pos[i * 3 + 2]! + f[a * 3 + 2]! * gain;
      // inside the panel's ellipse
      const e = Math.hypot(pos[i * 3]! / rx, pos[i * 3 + 1]! / ry);
      if (e > 1) {
        pos[i * 3] = pos[i * 3]! / e;
        pos[i * 3 + 1] = pos[i * 3 + 1]! / e;
      }
      keepOutOfSpheres(pos, i, spheres);
    });
  }
}

const RELAX_MAX = 1500;
/** A sample this size or smaller is drawn whole in the open view: every node a bright point, every edge a line. */
export const SMALL_SAMPLE = 700;
/** The open view's web: at most this many lines per bright bead (the concept draws 1.26)... */
export const WEB_PER_BEAD = 1.3;
/** ...and none longer than this (the panel is about 2 wide: the concept's longest line is about a seventh of it). */
export const WEB_MAX_LEN = 0.38;

/**
 * Never inside a ring (nor on the hub): the rings read as their members alone. The rings face the viewer, so this is
 * measured across the picture, not in depth: a node in front of a ring would still be drawn inside it. Pushing a node
 * out of one ring can push it into its neighbour, so the rings are checked again until none holds it.
 */
function keepOutOfSpheres(pos: Float32Array, i: number, spheres: Array<{ x: number; y: number; z: number; r: number }>) {
  for (let pass = 0; pass < 6; pass++) {
    let moved = false;
    for (const s of spheres) {
      let dx = pos[i * 3]! - s.x;
      let dy = pos[i * 3 + 1]! - s.y;
      let d = Math.hypot(dx, dy);
      const min = s.r * 1.3;
      if (d >= min) continue;
      if (d < 1e-9) {
        // dead centre: out along a direction of its own
        dx = Math.cos(i * 2.399);
        dy = Math.sin(i * 2.399);
        d = 1;
      }
      // out a little past the clear distance, and turning a little each pass, so two neighbouring rings cannot trade it
      const a = Math.atan2(dy, dx) + pass * 0.5;
      pos[i * 3] = s.x + Math.cos(a) * min * 1.02;
      pos[i * 3 + 1] = s.y + Math.sin(a) * min * 1.02;
      moved = true;
    }
    if (!moved) return;
  }
}

/** The radius of each community's sphere in a shell layout (its surface members' distance from its centre, at most). */
export function shellRadii(L: Layout3D, data: CloudData): Map<number, number> {
  const out = new Map<number, number>();
  data.nodes.forEach((node, i) => {
    const c = L.centroids.get(node[2]);
    if (!c || i === L.hub || (L.weight && L.weight[i]! < 1)) return;
    const d = Math.hypot(L.pos[i * 3]! - c[0], L.pos[i * 3 + 1]! - c[1], L.pos[i * 3 + 2]! - c[2]);
    out.set(node[2], Math.max(out.get(node[2]) ?? 0, d));
  });
  return out;
}

/**
 * The web of the graph's own edges for the open view. With the open view's weights (2026-10-08, after the independent
 * review): the faint dust keeps no lines, and the web is the concept's short local mesh, the shortest edges between
 * bright nodes, none longer than WEB_MAX_LEN and at most WEB_PER_BEAD per bright node, after the centre hub's spokes to
 * its satellites. Without weights (the orbit view's measure), each node keeps its three shortest edges (the later ones
 * only when short) and the largest hubs more. Every edge drawn is real; hovering a node shows all of them.
 */
export function sparseEdges(data: CloudData, pos?: Float32Array, weight?: Float32Array): Array<[number, number]> {
  const n = data.nodes.length;
  // with the open view's weights, the faint dust keeps no lines (the concept's specks between the clusters); hovering a
  // dust node still shows every neighbour it has
  const lit = (i: number) => !weight || weight[i]! >= 0.5;
  const edges = (data.edges ?? []).filter(([a, b]) => a < n && b < n && a !== b && lit(a) && lit(b));
  const deg = (i: number) => data.nodes[i]![3];
  const len = (k: number) => {
    if (!pos) return 0;
    const [a, b] = edges[k]!;
    return Math.hypot(pos[a * 3]! - pos[b * 3]!, pos[a * 3 + 1]! - pos[b * 3 + 1]!, pos[a * 3 + 2]! - pos[b * 3 + 2]!);
  };
  if (weight && pos) {
    let main = 0;
    for (let i = 1; i < n; i++) if (deg(i) > deg(main)) main = i;
    let litN = 0;
    for (let i = 0; i < n; i++) if (lit(i)) litN++;
    const budget = Math.max(24, Math.round(litN * WEB_PER_BEAD));
    const order = edges.map((_, k) => k).sort((p, q) => len(p) - len(q) || p - q);
    // the hub's short spokes first (to its satellites, the concept's gold beads), then the shortest of the rest
    const keep = new Set<number>(order.filter((k) => (edges[k]![0] === main || edges[k]![1] === main) && len(k) <= WEB_MAX_LEN).slice(0, 10));
    for (const k of order) {
      if (keep.size >= budget || len(k) > WEB_MAX_LEN) break;
      keep.add(k);
    }
    return [...keep].sort((a, b) => a - b).map((k) => edges[k]!);
  }
  const by: number[][] = Array.from({ length: n }, () => []);
  edges.forEach(([a, b], k) => {
    by[a]!.push(k);
    by[b]!.push(k);
  });
  const top = Array.from({ length: n }, (_, i) => i)
    .sort((a, b) => deg(b) - deg(a) || a - b)
    .slice(0, 6);
  const hubs = new Set(top);
  const main = top[0];
  const keep = new Set<number>();
  for (let i = 0; i < n; i++) {
    const other = (k: number) => (edges[k]![0] === i ? edges[k]![1] : edges[k]![0]);
    const list = by[i]!.slice().sort((p, q) => (pos ? len(p) - len(q) : deg(other(q)) - deg(other(p))) || p - q);
    const quota = i === main ? 24 : hubs.has(i) ? 5 : 3;
    // past most of the map's radius, a line is kept only from a hub, or as a node's one link when it has no other
    list.slice(0, quota).forEach((k, j) => {
      if (!pos || hubs.has(i) || j === 0 || len(k) < 0.32) keep.add(k);
    });
  }
  return [...keep].sort((a, b) => a - b).map((k) => edges[k]!);
}

/** A box on the stage: left, top, right, bottom (css px). */
export type StageBox = [number, number, number, number];

/**
 * Which side of its node the map's pinned card goes: toward the stage's centre first, else the other side, else
 * nowhere (undefined): never off the stage, never over the map's own title, legend or toolbar (`avoid`).
 */
export function calloutSide(x: number, y: number, w: number, h: number, stageW: number, stageH: number, avoid: readonly StageBox[], gap = 22, margin = 6): 'left' | 'right' | undefined {
  if (!(w > 0 && h > 0)) return undefined;
  const preferLeft = x > stageW * 0.5;
  if (boxFits(calloutBox(x, y, w, h, preferLeft, gap), stageW, stageH, avoid, margin)) return preferLeft ? 'left' : 'right';
  if (boxFits(calloutBox(x, y, w, h, !preferLeft, gap), stageW, stageH, avoid, margin)) return preferLeft ? 'right' : 'left';
  return undefined;
}

/**
 * Where the pinned card goes, by calloutSide's rule (toward the centre first; never off the stage or over the map's
 * title, legend or toolbar): beside its node, level with it or raised or lowered by up to half its height, else above
 * or below it. The first place clear of `soft` (the rings, their names, the hub) wins; then beside it farther out
 * (`gap`, past the node's own ring), only where that is clear; else the near place covering least. `dy` is a card
 * beside its node's shift; its leader line stays on the node and runs the gap.
 */
export function calloutPlace(x: number, y: number, w: number, h: number, stageW: number, stageH: number, avoid: readonly StageBox[], soft: readonly StageBox[] = [], gap = 22, margin = 6): CalloutPlace | undefined {
  if (!(w > 0 && h > 0)) return undefined;
  const preferLeft = x > stageW * 0.5;
  const shift = Math.max(0, h / 2 - 14);
  const cover = (b: StageBox) => soft.reduce((s, a) => s + Math.max(0, Math.min(b[2], a[2]) - Math.max(b[0], a[0])) * Math.max(0, Math.min(b[3], a[3]) - Math.max(b[1], a[1])), 0);
  const tries: Array<[CalloutPlace, StageBox, boolean]> = [];
  for (const far of [0, gap * 3, gap * 5]) {
    const g = far || gap;
    const out = far ? { gap: g } : {};
    for (const dy of [0, -shift, shift]) for (const left of [preferLeft, !preferLeft]) tries.push([{ side: left ? 'left' : 'right', dy, ...out }, calloutBox(x, y + dy, w, h, left, g), !!far]);
    // above or below only near it: farther out, a card stays beside its node, as in the concept
    if (far) continue;
    tries.push([{ side: 'up', dy: 0 }, [x - w / 2, y - g - h, x + w / 2, y - g], false]);
    tries.push([{ side: 'down', dy: 0 }, [x - w / 2, y + g, x + w / 2, y + g + h], false]);
  }
  let best: CalloutPlace | undefined;
  let least = Infinity;
  for (const [place, b, far] of tries) {
    if (!boxFits(b, stageW, stageH, avoid, margin)) continue;
    const c = cover(b);
    if (c === 0) return place;
    // a card farther out is only worth its longer leader where it is clear
    if (far) continue;
    if (c < least - 1e-9) {
      least = c;
      best = place;
    }
  }
  return best;
}

/** A pinned card's place: beside its node (shifted `dy`), or above or below it; `gap` where it sits farther out. */
export type CalloutPlace = { side: 'left' | 'right' | 'up' | 'down'; dy: number; gap?: number };

function calloutBox(x: number, y: number, w: number, h: number, left: boolean, gap: number): StageBox {
  return left ? [x - gap - w, y - h / 2, x - gap, y + h / 2] : [x + gap, y - h / 2, x + gap + w, y + h / 2];
}

function boxFits(b: StageBox, stageW: number, stageH: number, avoid: readonly StageBox[], margin: number): boolean {
  return b[0] >= margin && b[2] <= stageW - margin && b[1] >= margin && b[3] <= stageH - margin && !avoid.some((a) => b[0] < a[2] && b[2] > a[0] && b[1] < a[3] && b[3] > a[1]);
}

/**
 * Something the open view keeps clear of the map's own title, legend and toolbar: a ring (or the hub with its
 * satellites) as a disc, centre x, y and radius, with its name's half width and half height (css px).
 */
export type StageDisc = readonly [x: number, y: number, r: number, hw: number, hh: number];

/** The open view's framing: the scene drawn at `s` times its fitted size, its picture moved by dx, dy (css px). */
export type StageFrame = { s: number; dx: number; dy: number };

/**
 * The open view's framing round the map's own title, legend and toolbar, which in the concept float over open sky: the
 * largest scale (1 down to `minScale`), then the smallest shift (up to `maxShift` of the stage each way), that keeps
 * every disc and name clear of `avoid` by `gap` and on the stage. `discsAt(s)` gives them as drawn at scale s before
 * any shift, in every pose the view sways through. Where nothing is clear, the framing that covers least wins (the
 * larger, then the less shifted, on a tie). Only the framing changes: never the graph or its layout.
 */
export function frameAround(discsAt: (s: number) => readonly StageDisc[], stageW: number, stageH: number, avoid: readonly StageBox[], minScale = 0.76, maxShift = 0.1, gap = 8, margin = 4): StageFrame {
  if (!(stageW > 0 && stageH > 0)) return { s: 1, dx: 0, dy: 0 };
  const stepX = Math.max(6, stageW / 80);
  const stepY = Math.max(6, stageH / 50);
  const nx = Math.floor((stageW * maxShift) / stepX);
  const ny = Math.floor((stageH * maxShift) / stepY);
  const shifts: Array<[number, number]> = [];
  for (let i = -nx; i <= nx; i++) for (let j = -ny; j <= ny; j++) shifts.push([i * stepX, j * stepY]);
  const far = ([x, y]: [number, number]) => (x / stageW) ** 2 + (y / stageH) ** 2;
  shifts.sort((a, b) => far(a) - far(b));
  const boxes = avoid.map((b): StageBox => [b[0] - gap, b[1] - gap, b[2] + gap, b[3] + gap]);
  const steps = Math.max(1, Math.round((1 - minScale) / 0.02));
  let best: StageFrame = { s: 1, dx: 0, dy: 0 };
  let least = Infinity;
  for (let k = 0; k <= steps; k++) {
    const s = 1 - ((1 - minScale) * k) / steps;
    const discs = discsAt(s);
    for (const [dx, dy] of shifts) {
      let cost = 0;
      for (const [x0, y0, r, hw, hh] of discs) {
        const x = x0 + dx;
        const y = y0 + dy;
        const ox = Math.max(r, hw);
        const oy = Math.max(r, hh);
        // past the stage's edge
        cost += Math.max(0, margin - (x - ox)) ** 2 + Math.max(0, x + ox - (stageW - margin)) ** 2 + Math.max(0, margin - (y - oy)) ** 2 + Math.max(0, y + oy - (stageH - margin)) ** 2;
        for (const b of boxes) {
          // how deep the disc reaches into the box
          const d = r - Math.hypot(Math.max(b[0] - x, 0, x - b[2]), Math.max(b[1] - y, 0, y - b[3]));
          if (d > 0) cost += d * d;
          // and its name
          const nx2 = Math.min(x + hw, b[2]) - Math.max(x - hw, b[0]);
          const ny2 = Math.min(y + hh, b[3]) - Math.max(y - hh, b[1]);
          if (nx2 > 0 && ny2 > 0) cost += Math.min(nx2, ny2) ** 2;
        }
        if (cost >= least) break;
      }
      if (cost === 0) return { s, dx, dy };
      if (cost < least) {
        least = cost;
        best = { s, dx, dy };
      }
    }
  }
  return best;
}

/** A community's one-word name: its folder ("server/routes" → "routes"), as the map's sphere labels show it. */
export function shortCommunity(label: string): string {
  const dir = label.split(' · ')[0]!.trim();
  if (!dir.includes('/')) return shortLabel(dir, 22);
  const parts = dir.split('/').filter(Boolean);
  return shortLabel(parts[parts.length - 1] ?? dir, 22);
}

/**
 * The names the map gives its largest communities: the one-word folder name, or where two communities share it, the
 * hub file's own name without its extension.
 */
export function communityNames(communities: ReadonlyArray<{ id: number; label: string }>): Map<number, string> {
  const brief = new Map(communities.map((c) => [c.id, shortCommunity(c.label)]));
  const count = new Map<string, number>();
  for (const b of brief.values()) count.set(b, (count.get(b) ?? 0) + 1);
  const out = new Map<number, string>();
  for (const c of communities) {
    const b = brief.get(c.id)!;
    const hub = c.label.split(' · ')[1]?.trim().split('/').pop()?.replace(/\.[a-z0-9]+$/i, '');
    out.set(c.id, (count.get(b) ?? 0) > 1 && hub ? shortLabel(hub, 22) : b);
  }
  return out;
}

/** Shorten a community label for a floating 3D caption. */
export function shortLabel(label: string, max = 30): string {
  const t = label.replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
