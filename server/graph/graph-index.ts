import type { CommunitySummary, GraphBundle, GraphEdge, GraphEdgeDetail, GraphNode, GraphNodeDetail, GraphOverview, GraphSubgraph } from '../../shared/types.js';
import { summarizeCommunities } from './graphify-adapter.js';

/**
 * In-memory query index over an imported graph, so large graphs (e.g. Harbor Echo: ~40k nodes / ~135k edges)
 * are explored through bounded subgraphs instead of shipping the whole graph to the browser.
 */
export const FULL_GRAPH_LIMIT = 1500;

export interface GraphIndex {
  bundle: GraphBundle;
  nodeById: Map<string, GraphNode>;
  edgeById: Map<string, GraphEdge>;
  adj: Map<string, number[]>;
  degree: Map<string, number>;
  members: Map<number, string[]>;
  communities: CommunitySummary[];
  communityEdges: Array<{ a: number; b: number; count: number }>;
  relations: Array<{ relation: string; count: number }>;
}

export function buildIndex(bundle: GraphBundle): GraphIndex {
  const nodeById = new Map(bundle.nodes.map((n) => [n.id, n]));
  const edgeById = new Map(bundle.edges.map((e) => [e.id, e]));
  const adj = new Map<string, number[]>();
  const degree = new Map<string, number>();
  const rel = new Map<string, number>();
  bundle.edges.forEach((e, i) => {
    (adj.get(e.source) ?? adj.set(e.source, []).get(e.source)!).push(i);
    if (e.target !== e.source) (adj.get(e.target) ?? adj.set(e.target, []).get(e.target)!).push(i);
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
    rel.set(e.relation, (rel.get(e.relation) ?? 0) + 1);
  });
  const members = new Map<number, string[]>();
  for (const n of bundle.nodes) {
    if (n.community === null || n.community === undefined) continue;
    (members.get(n.community) ?? members.set(n.community, []).get(n.community)!).push(n.id);
  }
  for (const ids of members.values()) ids.sort((a, b) => (degree.get(b) ?? 0) - (degree.get(a) ?? 0));
  const pair = new Map<string, { a: number; b: number; count: number }>();
  for (const e of bundle.edges) {
    const ca = nodeById.get(e.source)?.community;
    const cb = nodeById.get(e.target)?.community;
    if (ca === null || ca === undefined || cb === null || cb === undefined || ca === cb) continue;
    const a = Math.min(ca, cb);
    const b = Math.max(ca, cb);
    const k = `${a}:${b}`;
    const cur = pair.get(k);
    if (cur) cur.count++;
    else pair.set(k, { a, b, count: 1 });
  }
  return {
    bundle,
    nodeById,
    edgeById,
    adj,
    degree,
    members,
    communities: bundle.communities ?? summarizeCommunities(bundle.nodes, bundle.edges),
    communityEdges: Array.from(pair.values()).sort((x, y) => y.count - x.count),
    relations: Array.from(rel.entries())
      .map(([relation, count]) => ({ relation, count }))
      .sort((a, b) => b.count - a.count),
  };
}

export type Overview = GraphOverview;

export function overview(index: GraphIndex): Overview {
  const { bundle } = index;
  const small = bundle.nodes.length <= FULL_GRAPH_LIMIT;
  return {
    manifest: bundle.manifest,
    nodeCount: bundle.nodes.length,
    edgeCount: bundle.edges.length,
    mode: small ? 'full' : 'communities',
    relations: index.relations,
    communities: index.communities,
    communityEdges: small ? [] : index.communityEdges,
    full: small ? { nodes: bundle.nodes, edges: bundle.edges } : undefined,
  };
}

export interface SubgraphQuery {
  community?: number;
  focus?: string;
  depth?: number;
  q?: string;
  limit?: number;
  relation?: string;
  includeInferred?: boolean;
}

export type Subgraph = GraphSubgraph;

function edgeAllowed(e: GraphEdge, q: SubgraphQuery): boolean {
  if (q.relation && e.relation !== q.relation) return false;
  if (q.includeInferred === false && e.confidence && e.confidence !== 'EXTRACTED') return false;
  return true;
}

function induced(index: GraphIndex, ids: Set<string>, q: SubgraphQuery): GraphEdge[] {
  const out: GraphEdge[] = [];
  const seen = new Set<number>();
  for (const id of ids) {
    for (const i of index.adj.get(id) ?? []) {
      if (seen.has(i)) continue;
      seen.add(i);
      const e = index.bundle.edges[i]!;
      if (ids.has(e.source) && ids.has(e.target) && edgeAllowed(e, q)) out.push(e);
    }
  }
  return out;
}

export function subgraph(index: GraphIndex, q: SubgraphQuery): Subgraph {
  const limit = Math.max(1, Math.min(q.limit ?? 600, 1500));
  const byDegree = (a: string, b: string) => (index.degree.get(b) ?? 0) - (index.degree.get(a) ?? 0);
  if (q.focus) {
    const start = index.nodeById.get(q.focus);
    if (!start) return { nodes: [], edges: [], total: 0, truncated: false };
    const depth = Math.max(1, Math.min(q.depth ?? 1, 3));
    const ids = new Set<string>([start.id]);
    let frontier = [start.id];
    let total = 1;
    for (let d = 0; d < depth && ids.size < limit; d++) {
      const next: string[] = [];
      for (const id of frontier) {
        for (const i of index.adj.get(id) ?? []) {
          const e = index.bundle.edges[i]!;
          if (!edgeAllowed(e, q)) continue;
          const other = e.source === id ? e.target : e.source;
          if (!ids.has(other) && !next.includes(other)) next.push(other);
        }
      }
      total += next.length;
      next.sort(byDegree);
      for (const id of next) {
        if (ids.size >= limit) break;
        ids.add(id);
      }
      frontier = next.filter((id) => ids.has(id));
    }
    return { nodes: Array.from(ids, (id) => index.nodeById.get(id)!), edges: induced(index, ids, q), total, truncated: total > ids.size };
  }
  if (q.community !== undefined) {
    const all = index.members.get(q.community) ?? [];
    const ids = new Set(all.slice(0, limit));
    return { nodes: Array.from(ids, (id) => index.nodeById.get(id)!), edges: induced(index, ids, q), total: all.length, truncated: all.length > ids.size };
  }
  if (q.q && q.q.trim()) {
    const needle = q.q.trim().toLowerCase();
    const hits = index.bundle.nodes.filter((n) => n.label.toLowerCase().includes(needle) || (n.sourceFile ?? '').toLowerCase().includes(needle)).map((n) => n.id);
    hits.sort(byDegree);
    const matchCap = Math.min(hits.length, Math.max(1, Math.floor(limit / 2)));
    const ids = new Set(hits.slice(0, matchCap));
    // Add the strongest neighbors of each hit so matches appear in their surroundings.
    for (const id of Array.from(ids)) {
      const neigh = (index.adj.get(id) ?? [])
        .map((i) => index.bundle.edges[i]!)
        .filter((e) => edgeAllowed(e, q))
        .map((e) => (e.source === id ? e.target : e.source))
        .sort(byDegree)
        .slice(0, 4);
      for (const n of neigh) {
        if (ids.size >= limit) break;
        ids.add(n);
      }
      if (ids.size >= limit) break;
    }
    return { nodes: Array.from(ids, (id) => index.nodeById.get(id)!), edges: induced(index, ids, q), total: hits.length, truncated: hits.length > matchCap, matches: hits.slice(0, matchCap) };
  }
  const ids = new Set(index.bundle.nodes.map((n) => n.id).sort(byDegree).slice(0, limit));
  return { nodes: Array.from(ids, (id) => index.nodeById.get(id)!), edges: induced(index, ids, q), total: index.bundle.nodes.length, truncated: index.bundle.nodes.length > ids.size };
}

export type NodeDetail = GraphNodeDetail;

export function nodeDetail(index: GraphIndex, id: string, edgeLimit = 250): NodeDetail | undefined {
  const node = index.nodeById.get(id);
  if (!node) return undefined;
  const incident = (index.adj.get(id) ?? []).map((i) => index.bundle.edges[i]!);
  const rank = (e: GraphEdge) => (e.confidence === 'EXTRACTED' ? 0 : e.confidence === 'INFERRED' ? 1 : 2);
  incident.sort((a, b) => rank(a) - rank(b) || a.relation.localeCompare(b.relation));
  return {
    manifest: index.bundle.manifest,
    node,
    degree: index.degree.get(id) ?? 0,
    community: node.community === null || node.community === undefined ? undefined : index.communities.find((c) => c.id === node.community),
    edges: incident.slice(0, edgeLimit).map((edge) => {
      const o = index.nodeById.get(edge.source === id ? edge.target : edge.source);
      return { edge, other: { id: o?.id ?? '', label: o?.label ?? '(unknown)', fileType: o?.fileType, community: o?.community } };
    }),
    totalEdges: incident.length,
  };
}

export type EdgeDetail = GraphEdgeDetail;

export function edgeDetail(index: GraphIndex, id: string): EdgeDetail | undefined {
  const edge = index.edgeById.get(id);
  if (!edge) return undefined;
  const parallel = (index.adj.get(edge.source) ?? []).map((i) => index.bundle.edges[i]!).filter((e) => e.id !== edge.id && ((e.source === edge.source && e.target === edge.target) || (e.source === edge.target && e.target === edge.source)));
  return { manifest: index.bundle.manifest, edge, source: index.nodeById.get(edge.source), target: index.nodeById.get(edge.target), parallel };
}

export function searchNodes(index: GraphIndex, q: string, limit = 20): GraphNode[] {
  const needle = q.trim().toLowerCase();
  if (!needle) return [];
  const out: GraphNode[] = [];
  for (const n of index.bundle.nodes) {
    if (n.label.toLowerCase().includes(needle) || (n.sourceFile ?? '').toLowerCase().includes(needle)) out.push(n);
  }
  return out.sort((a, b) => (index.degree.get(b.id) ?? 0) - (index.degree.get(a.id) ?? 0)).slice(0, limit);
}

export interface CloudSample {
  total: number;
  /** Edges in the whole graph (the sample below carries only a bounded subset). */
  edgeTotal: number;
  /** [id, label, community, degree, fileType] — compact rows for the point-cloud view. */
  nodes: Array<[string, string, number, number, string]>;
  /** Real edges between sampled nodes, as index pairs into `nodes` (deduplicated, bounded, spread across nodes). */
  edges: Array<[number, number]>;
  communities: CommunitySummary[];
  /** Real inter-community edge counts between communities present in the sample (strongest first, bounded). */
  communityEdges: Array<{ a: number; b: number; count: number }>;
}

/**
 * Stratified sample of real nodes for the Command view's point cloud: every community contributes in proportion
 * to its size (its most connected members first), so the cloud's shape reflects the actual graph.
 */
export function cloudSample(index: GraphIndex, limit = 5000): CloudSample {
  const total = index.bundle.nodes.length;
  const cap = Math.max(50, Math.min(limit, 12000));
  const rows: CloudSample['nodes'] = [];
  const row = (id: string): CloudSample['nodes'][number] => {
    const n = index.nodeById.get(id)!;
    return [n.id, n.label, n.community ?? -1, index.degree.get(n.id) ?? 0, n.fileType ?? ''];
  };
  if (total <= cap) {
    for (const n of index.bundle.nodes) rows.push(row(n.id));
  } else {
    const seen = new Set<string>();
    for (const c of index.communities) {
      if (rows.length >= cap) break;
      const members = index.members.get(c.id) ?? [];
      const quota = Math.max(3, Math.round((cap * members.length) / total));
      for (const id of members.slice(0, quota)) {
        if (rows.length >= cap) break;
        seen.add(id);
        rows.push(row(id));
      }
    }
    if (rows.length < cap) {
      const rest = index.bundle.nodes.filter((n) => !seen.has(n.id)).sort((a, b) => (index.degree.get(b.id) ?? 0) - (index.degree.get(a.id) ?? 0));
      for (const n of rest) {
        if (rows.length >= cap) break;
        rows.push(row(n.id));
      }
    }
  }
  // Edges between sampled nodes: walk rows in order (each community's best-connected members first) and take a few
  // edges per node, so hubs cannot use up the budget and the 3D view shows structure everywhere.
  const pos = new Map<string, number>();
  rows.forEach((r, i) => pos.set(r[0], i));
  const N = rows.length;
  const edgeCap = Math.min(9000, N * 2);
  const perNode = 8;
  const pairSeen = new Set<number>();
  const edges: CloudSample['edges'] = [];
  for (let i = 0; i < N && edges.length < edgeCap; i++) {
    let taken = 0;
    for (const ei of index.adj.get(rows[i]![0]) ?? []) {
      const e = index.bundle.edges[ei]!;
      const a = pos.get(e.source);
      const b = pos.get(e.target);
      if (a === undefined || b === undefined || a === b) continue;
      const key = a < b ? a * N + b : b * N + a;
      if (pairSeen.has(key)) continue;
      pairSeen.add(key);
      edges.push(a < b ? [a, b] : [b, a]);
      if (++taken >= perNode || edges.length >= edgeCap) break;
    }
  }
  const present = new Set(rows.map((r) => r[2]));
  const communityEdges = index.communityEdges.filter((ce) => present.has(ce.a) && present.has(ce.b)).slice(0, 120);
  return { total, edgeTotal: index.bundle.edges.length, nodes: rows, edges, communities: index.communities.slice(0, 60), communityEdges };
}
