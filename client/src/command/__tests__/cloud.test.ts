import { describe, it, expect } from 'vitest';
import { calloutPlace, calloutSide, communityOrder, frameAround, layout3D, layoutShells, shellRadii, SMALL_SAMPLE, sparseEdges, WEB_MAX_LEN, WEB_PER_BEAD, type CloudData, type Layout3D, type StageBox, type StageDisc, type StageFrame } from '../cloud';

function sample(nodes: number, perCommunity: number, chain = true): CloudData {
  const rows: CloudData['nodes'] = [];
  const edges: Array<[number, number]> = [];
  for (let i = 0; i < nodes; i++) {
    rows.push([`n${i}`, `node ${i}`, Math.floor(i / perCommunity), i % 7, 'code']);
    if (chain && i % perCommunity) edges.push([i - 1, i]);
  }
  return { total: nodes, nodes: rows, edges, communities: [] };
}

describe('graph core layout', () => {
  it('is deterministic for the same data', () => {
    const a = layout3D(sample(300, 30));
    const b = layout3D(sample(300, 30));
    expect(Array.from(a.pos)).toEqual(Array.from(b.pos));
  });

  it('keeps the cloud bounded and finite, small and large', () => {
    for (const d of [sample(20, 4), sample(300, 30), sample(1200, 60)]) {
      const L = layout3D(d);
      let inside = 0;
      for (let i = 0; i < L.n; i++) {
        const r = Math.hypot(L.pos[i * 3]!, L.pos[i * 3 + 1]!, L.pos[i * 3 + 2]!);
        expect(Number.isFinite(r)).toBe(true);
        if (r <= 1.0001) inside++;
      }
      // normalised on a high percentile: nearly every node sits inside the unit sphere
      expect(inside / L.n).toBeGreaterThan(0.9);
    }
  });

  it('pulls connected nodes closer than unconnected ones', () => {
    const L = layout3D(sample(300, 30));
    const dist = (a: number, b: number) => Math.hypot(L.pos[a * 3]! - L.pos[b * 3]!, L.pos[a * 3 + 1]! - L.pos[b * 3 + 1]!, L.pos[a * 3 + 2]! - L.pos[b * 3 + 2]!);
    let linked = 0;
    let far = 0;
    for (let c = 0; c < 10; c++) {
      linked += dist(c * 30 + 3, c * 30 + 4);
      far += dist(c * 30 + 3, ((c + 5) % 10) * 30 + 4);
    }
    expect(linked).toBeLessThan(far);
  });

  it('orders communities by size and shares colours with the legend', () => {
    const d: CloudData = { total: 6, nodes: [['a', 'a', 7, 1, ''], ['b', 'b', 7, 1, ''], ['c', 'c', 7, 1, ''], ['d', 'd', 2, 1, ''], ['e', 'e', 2, 1, ''], ['f', 'f', 9, 1, '']], communities: [] };
    const o = communityOrder(d);
    expect(o.order.map(([cid]) => cid)).toEqual([7, 2, 9]);
    const L = layout3D(d);
    expect(L.colorOf.get(7)).toBe(o.colorOf.get(7));
    expect(L.neighbors.length).toBe(6);
  });
});

/** `k` communities of `per` nodes: a hub linked to every member, a chain through them, and optional cross links. */
function clustered(k: number, per: number, cross: Array<[number, number, number]> = []): CloudData {
  const rows: CloudData['nodes'] = [];
  const edges: Array<[number, number]> = [];
  for (let c = 0; c < k; c++) {
    for (let j = 0; j < per; j++) {
      const i = c * per + j;
      rows.push([`n${i}`, `node ${i}`, c, j === 0 ? per : 2, 'code']);
      if (j) edges.push([c * per, i]);
      if (j > 1) edges.push([i - 1, i]);
    }
  }
  for (const [a, b, n] of cross) for (let t = 1; t <= n; t++) edges.push([a * per + t, b * per + t]);
  return { total: rows.length, nodes: rows, edges, communities: [] };
}

/** `k` communities of `per` nodes, each node linked to the next `links` nodes of its community. */
function meshed(k: number, per: number, links: number): CloudData {
  const rows: CloudData['nodes'] = [];
  const edges: Array<[number, number]> = [];
  for (let c = 0; c < k; c++) {
    for (let j = 0; j < per; j++) {
      const i = c * per + j;
      rows.push([`n${i}`, `node ${i}`, c, links * 2, 'code']);
      for (let m = 1; m <= links && j + m < per; m++) edges.push([i, i + m]);
    }
  }
  return { total: rows.length, nodes: rows, edges, communities: [] };
}

const at = (L: Layout3D, i: number) => [L.pos[i * 3]!, L.pos[i * 3 + 1]!, L.pos[i * 3 + 2]!] as const;
const gap = (p: readonly number[], q: readonly number[]) => Math.hypot(p[0]! - q[0]!, p[1]! - q[1]!, p[2]! - q[2]!);

describe("the open view's layout (the concept's constellation)", () => {
  it('is deterministic, finite and inside the frame, as wide as the panel, and in depth', () => {
    for (const aspect of [1, 2.2]) {
      const a = layoutShells(clustered(12, 30), aspect);
      const b = layoutShells(clustered(12, 30), aspect);
      expect(Array.from(a.pos)).toEqual(Array.from(b.pos));
      expect(Array.from(a.weight!)).toEqual(Array.from(b.weight!));
      const dz = 1.8 / aspect;
      let mx = 0;
      let my = 0;
      let zMin = Infinity;
      let zMax = -Infinity;
      const middle: number[] = [];
      const edges: number[] = [];
      for (let i = 0; i < a.n; i++) {
        const [x, y, z] = at(a, i);
        expect(Number.isFinite(x + y + z)).toBe(true);
        // x across the panel's width (about ±1), y across its height (about ±1/aspect), depth within the dome (in
        // proportion to the panel's height: dz)
        expect(Math.hypot(x, y * aspect * 0.98)).toBeLessThanOrEqual(1.0301);
        expect(z).toBeGreaterThanOrEqual(-0.8 * dz);
        expect(z).toBeLessThanOrEqual(0.3 * dz);
        mx = Math.max(mx, Math.abs(x));
        my = Math.max(my, Math.abs(y));
        zMin = Math.min(zMin, z);
        zMax = Math.max(zMax, z);
        if (Math.abs(x) < 0.3 && Math.abs(y * aspect) < 0.3) middle.push(z);
        if (Math.abs(x) > 0.7) edges.push(z);
      }
      if (aspect > 2) expect(mx / my).toBeGreaterThan(1.8);
      else expect(mx / my).toBeLessThan(1.3);
      // not a flat plane (the owner, 2026-10-08): real depth, and a dome facing the viewer, its edges further back
      expect(zMax - zMin).toBeGreaterThan(0.3 * dz);
      const mean = (v: number[]) => v.reduce((s, x) => s + x, 0) / Math.max(1, v.length);
      expect(edges.length).toBeGreaterThan(0);
      expect(mean(edges)).toBeLessThan(mean(middle) - 0.1 * dz);
    }
  });

  it('puts the best-connected node alone at the centre, eight rings round it, and the rest loose and outside them', () => {
    const d = clustered(12, 30);
    const L = layoutShells(d);
    const radii = shellRadii(L, d);
    // the hub: the sample's best-connected node (the first of the tied community hubs), at the centre, with room round it
    expect(L.hub).toBe(0);
    expect(Math.hypot(...at(L, 0))).toBeLessThan(1e-6);
    for (let i = 1; i < L.n; i++) expect(Math.hypot(...at(L, i))).toBeGreaterThan(0.085);
    // the eight largest communities have rings, each of its twelve best-connected members on the ring's circle
    expect(radii.size).toBe(8);
    for (const [cid, r] of radii) {
      const c = L.centroids.get(cid)!;
      const members = d.nodes.map((nd, i) => [nd, i] as const).filter(([nd]) => nd[2] === cid);
      const onRing = members.filter(([, i]) => i !== L.hub && L.weight![i] === 1 && gap(at(L, i), c) > r * 0.85);
      expect(onRing.length).toBe(12);
      // and only those are drawn full size: nothing inside a ring, so its centre stays dark
      expect(members.filter(([, i]) => i !== L.hub && L.weight![i] === 1).length).toBe(12);
    }
    let bright = 0;
    let loose = 0;
    for (let i = 0; i < L.n; i++) {
      const w = L.weight![i]!;
      expect([1, 0.85, 0.12].some((v) => Math.abs(v - w) < 1e-6)).toBe(true);
      if (w < 1) {
        loose++;
        if (w > 0.5) bright++;
        // a loose node is never drawn inside a ring (the rings face the viewer: measured across the picture)
        for (const [sc, r] of radii) {
          const c = L.centroids.get(sc)!;
          expect(Math.hypot(L.pos[i * 3]! - c[0], L.pos[i * 3 + 1]! - c[1])).toBeGreaterThan(r);
        }
      }
    }
    // a sample of the concept's size draws every loose node as a bright point
    expect(L.n).toBeLessThanOrEqual(SMALL_SAMPLE);
    expect(bright).toBe(loose);
  });

  it('on a large sample, the best-connected 35% of the loose nodes (at most 300) are bright and the rest faint dust', () => {
    const d = clustered(40, 30);
    const L = layoutShells(d);
    // the hub's satellites are bright too, set round it: they are counted apart from the field
    const sats = new Set(L.satellites ?? []);
    let loose = 0;
    let bright = 0;
    for (let i = 0; i < L.n; i++) {
      if (sats.has(i)) continue;
      const w = L.weight![i]!;
      if (w < 1) loose++;
      if (w > 0.5 && w < 1) bright++;
    }
    expect(L.n).toBeGreaterThan(SMALL_SAMPLE);
    expect(bright).toBe(Math.min(Math.ceil(loose * 0.35), 300));
  });

  it('places communities that share edges near each other', () => {
    const ring = (L: Layout3D) => [1, 2, 3, 4, 5, 6, 7, 8].map((c) => L.centroids.get(c)!);
    const median = (L: Layout3D) => {
      const r = ring(L);
      const ds: number[] = [];
      for (let i = 0; i < r.length; i++) for (let j = i + 1; j < r.length; j++) ds.push(gap(r[i]!, r[j]!));
      return ds.sort((x, y) => x - y)[Math.floor(ds.length / 2)]!;
    };
    const plain = layoutShells(clustered(12, 30));
    const linked = layoutShells(clustered(12, 30, [[1, 3, 12]]));
    const rel = (L: Layout3D) => gap(L.centroids.get(1)!, L.centroids.get(3)!) / median(L);
    expect(rel(linked)).toBeLessThan(1);
    expect(rel(linked)).toBeLessThanOrEqual(rel(plain));
  });

  it('draws a sparse web of real edges: every node keeps a line, and long lines only from hubs', () => {
    const d = clustered(12, 30, [[1, 3, 12], [2, 9, 6]]);
    const L = layoutShells(d);
    const all = new Set((d.edges ?? []).map(([a, b]) => `${a}-${b}`));
    const web = sparseEdges(d, L.pos);
    expect(web.length).toBeLessThan((d.edges ?? []).length);
    for (const [a, b] of web) expect(all.has(`${a}-${b}`)).toBe(true);
    const kept = new Set(web.flat());
    for (const [a, b] of d.edges ?? []) {
      expect(kept.has(a)).toBe(true);
      expect(kept.has(b)).toBe(true);
    }
  });

  it("with the open view's weights, draws the concept's short web: the shortest real lines, at most 1.3 per bright bead", () => {
    for (const d of [clustered(12, 30, [[1, 3, 12], [2, 9, 6]]), meshed(60, 30, 8)]) {
      const L = layoutShells(d);
      const w = L.weight!;
      const lenOf = ([a, b]: [number, number]) => Math.hypot(L.pos[a * 3]! - L.pos[b * 3]!, L.pos[a * 3 + 1]! - L.pos[b * 3 + 1]!, L.pos[a * 3 + 2]! - L.pos[b * 3 + 2]!);
      const lit = (i: number) => w[i]! >= 0.5;
      const litN = Array.from({ length: L.n }, (_, i) => i).filter(lit).length;
      const litEdges = (d.edges ?? []).filter(([a, b]) => lit(a) && lit(b));
      const web = sparseEdges(d, L.pos, w);
      const all = new Set((d.edges ?? []).map(([a, b]) => `${a}-${b}`));
      expect(web.length).toBeGreaterThan(0);
      expect(web.length).toBeLessThanOrEqual(Math.max(24, Math.round(litN * WEB_PER_BEAD)));
      for (const e of web) {
        // real, between bright beads, and short
        expect(all.has(`${e[0]}-${e[1]}`)).toBe(true);
        expect(lit(e[0]) && lit(e[1])).toBe(true);
        expect(lenOf(e)).toBeLessThanOrEqual(WEB_MAX_LEN + 1e-6);
      }
      // and they are the shortest: none drawn is longer than one left out (the hub's spokes apart)
      const drawn = new Set(web.map(([a, b]) => `${a}-${b}`));
      const hub = L.hub!;
      const longestDrawn = Math.max(...web.filter(([a, b]) => a !== hub && b !== hub).map(lenOf));
      const left = litEdges.filter(([a, b]) => !drawn.has(`${a}-${b}`) && a !== hub && b !== hub).map(lenOf);
      if (left.length) expect(longestDrawn).toBeLessThanOrEqual(Math.min(...left) + 1e-6);
    }
  });

  it("sets the hub's own neighbours round it as its satellites, on short real spokes", () => {
    // a hub linked to loose nodes of several communities
    const d = clustered(12, 30);
    for (let c = 0; c < 6; c++) d.edges!.push([0, c * 30 + 25]);
    d.nodes[0]![3] = 60;
    const L = layoutShells(d);
    const sats = L.satellites ?? [];
    expect(sats.length).toBeGreaterThan(0);
    expect(sats.length).toBeLessThanOrEqual(6);
    const nb = new Set(L.neighbors[L.hub!]);
    const r0 = Math.hypot(...at(L, sats[0]!).slice(0, 2));
    for (const s of sats) {
      expect(nb.has(s)).toBe(true);
      // all on one small circle round the hub
      expect(Math.abs(Math.hypot(...at(L, s).slice(0, 2)) - r0)).toBeLessThan(0.05);
      expect(r0).toBeLessThan(0.3);
    }
  });
});

describe("the open view's web, with its weights", () => {
  it('draws no line to the faint dust, and a line for most bright beads (the concept leaves about a fifth unlinked)', () => {
    const d = clustered(12, 30, [[1, 3, 12], [2, 9, 6]]);
    const L = layoutShells(d);
    const w = L.weight!;
    const web = sparseEdges(d, L.pos, w);
    const all = new Set((d.edges ?? []).map(([a, b]) => `${a}-${b}`));
    for (const [a, b] of web) {
      expect(all.has(`${a}-${b}`)).toBe(true);
      expect(w[a]!).toBeGreaterThanOrEqual(0.5);
      expect(w[b]!).toBeGreaterThanOrEqual(0.5);
    }
    const kept = new Set(web.flat());
    const linkable = new Set<number>();
    for (const [a, b] of d.edges ?? []) {
      if (w[a]! >= 0.5 && w[b]! >= 0.5) {
        linkable.add(a);
        linkable.add(b);
      }
    }
    const linked = [...linkable].filter((i) => kept.has(i)).length;
    expect(linked / linkable.size).toBeGreaterThan(0.6);
    // the rings' planes are given for every ring
    for (const cid of shellRadii(L, d).keys()) expect(L.ringBasis?.get(cid)).toBeDefined();
  });
});

describe("the map's pinned card", () => {
  it('goes toward the centre, flips clear of the legend, and hides when neither side fits', () => {
    // a node left of centre: the card goes right
    expect(calloutSide(200, 300, 180, 70, 900, 800, [])).toBe('right');
    // right of centre: left
    expect(calloutSide(700, 300, 180, 70, 900, 800, [])).toBe('left');
    // the preferred side runs into the legend: the other side
    expect(calloutSide(300, 150, 180, 70, 900, 800, [[480, 80, 700, 280]])).toBe('left');
    // both sides blocked (a legend on one, the stage's edge on the other): no card
    expect(calloutSide(100, 150, 180, 70, 900, 800, [[110, 80, 400, 280]])).toBeUndefined();
    // off the top of the stage
    expect(calloutSide(300, 10, 180, 70, 900, 800, [])).toBeUndefined();
    // not measured yet
    expect(calloutSide(300, 300, 0, 0, 900, 800, [])).toBeUndefined();
  });

  it("keeps clear of the rings' names where it can: the other side, then raised or lowered, else covering least", () => {
    // nothing soft in the way: calloutSide's place, level with the node
    expect(calloutPlace(200, 300, 180, 70, 900, 800, [])).toEqual({ side: 'right', dy: 0 });
    // a name on the preferred side: the other side
    expect(calloutPlace(300, 300, 180, 70, 900, 800, [], [[330, 290, 420, 310]])).toEqual({ side: 'left', dy: 0 });
    // names on both sides at the node's height: raised (the leader line stays on the node: dy is half the card less 14)
    expect(calloutPlace(300, 300, 180, 70, 900, 800, [], [[330, 318, 420, 340], [60, 318, 270, 340]])).toEqual({ side: 'right', dy: -21 });
    // the hard boxes still rule: never over the legend, even to clear a name
    expect(calloutPlace(300, 300, 180, 70, 900, 800, [[322, 200, 600, 420]], [[60, 230, 270, 380]])).toEqual({ side: 'left', dy: 0 });
    // every place beside the node covers a name: above it, when that is clear
    expect(calloutPlace(300, 300, 180, 70, 900, 800, [], [[322, 285, 520, 380], [80, 285, 278, 380]])).toEqual({ side: 'up', dy: 0 });
    // every place covers something: the near one covering least (a card farther out covering less is not worth it)
    const p = calloutPlace(300, 300, 180, 70, 900, 800, [], [[322, 230, 520, 380], [100, 290, 270, 300], [200, 150, 400, 280], [200, 320, 400, 450]]);
    expect(p).toEqual({ side: 'left', dy: 0 });
    expect(calloutPlace(300, 300, 0, 0, 900, 800, [])).toBeUndefined();
  });

  it("goes past its node's own ring when nothing nearer is clear, on a longer leader", () => {
    // its node on a ring's edge, the hub on the other side, names above and below
    const soft: StageBox[] = [
      [300, 250, 390, 350],
      [120, 250, 278, 350],
      [150, 100, 450, 240],
      [150, 360, 450, 560],
    ];
    expect(calloutPlace(300, 300, 180, 70, 900, 800, [], soft)).toEqual({ side: 'right', dy: 0, gap: 110 });
    // never past the hard boxes, even there
    expect(calloutPlace(300, 300, 180, 70, 900, 800, [[400, 200, 900, 400]], soft)?.gap).toBeUndefined();
  });
});

describe("the open view's framing round the map's title, legend and toolbar", () => {
  // rings about a 900 x 500 stage's centre, scaled about it as the camera would draw them
  const W = 900;
  const H = 500;
  const rings: StageDisc[] = [
    [450, 250, 50, 20, 9],
    [250, 120, 40, 18, 9],
    [660, 130, 40, 30, 9],
    [230, 380, 40, 16, 9],
    [690, 370, 40, 24, 9],
  ];
  const at = (s: number) => rings.map(([x, y, r, hw, hh]): StageDisc => [W / 2 + (x - W / 2) * s, H / 2 + (y - H / 2) * s, r * s, hw, hh]);
  const covered = (f: StageFrame, avoid: StageBox[], gap = 8) =>
    at(f.s).some(([x0, y0, r, hw, hh]) => {
      const x = x0 + f.dx;
      const y = y0 + f.dy;
      const off = x - Math.max(r, hw) < 4 || x + Math.max(r, hw) > W - 4 || y - Math.max(r, hh) < 4 || y + Math.max(r, hh) > H - 4;
      return off || avoid.some((b) => Math.hypot(Math.max(b[0] - gap - x, 0, x - b[2] - gap), Math.max(b[1] - gap - y, 0, y - b[3] - gap)) < r || (x + hw > b[0] - gap && x - hw < b[2] + gap && y + hh > b[1] - gap && y - hh < b[3] + gap));
    });

  it('leaves the framing alone when nothing is covered', () => {
    expect(frameAround(at, W, H, [[0, 0, 120, 30]])).toEqual({ s: 1, dx: 0, dy: 0 });
  });

  it('moves or shrinks the picture, as little as it can, until no ring or name is under the title, legend or toolbar', () => {
    // the title over the top-left ring, the legend over the top-right one, the toolbar along the bottom
    const avoid: StageBox[] = [
      [16, 10, 330, 74],
      [720, 50, 890, 200],
      [0, 452, 900, 500],
    ];
    expect(covered({ s: 1, dx: 0, dy: 0 }, avoid)).toBe(true);
    const f = frameAround(at, W, H, avoid);
    expect(covered(f, avoid)).toBe(false);
    expect(f.s).toBeLessThanOrEqual(1);
    expect(f.s).toBeGreaterThanOrEqual(0.76);
    // the largest scale that clears them: searched only at the larger scales, nothing within reach is clear
    if (f.s < 1 - 1e-9) expect(covered(frameAround(at, W, H, avoid, f.s + 0.02), avoid)).toBe(true);
  });

  it('where nothing clears, frames the picture covering least, never past the smallest scale', () => {
    const f = frameAround(at, W, H, [[0, 0, W, H]]);
    expect(f.s).toBeGreaterThanOrEqual(0.76 - 1e-9);
    expect(f.s).toBeLessThanOrEqual(1);
    expect(Math.abs(f.dx)).toBeLessThanOrEqual(W * 0.1);
    expect(Math.abs(f.dy)).toBeLessThanOrEqual(H * 0.1);
  });
});
