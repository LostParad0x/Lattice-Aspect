import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGraphifyGraph, summarizeCommunities } from '../graph/graphify-adapter.js';
import { buildIndex, cloudSample, edgeDetail, nodeDetail, overview, subgraph } from '../graph/graph-index.js';
import { testApp, call } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = fs.readFileSync(path.join(here, '..', 'graph', 'fixtures', 'sample-graph.json'), 'utf8');

function bigGraph(nodes: number) {
  // A synthetic graph larger than the full-graph limit: communities of 50 chained nodes plus cross links.
  const ns = [];
  const ls = [];
  for (let i = 0; i < nodes; i++) {
    const c = Math.floor(i / 50);
    ns.push({ id: `n${i}`, label: `node ${i}`, source_file: `pkg${c % 7}/mod${c}/f${i % 5}.ts`, community: c, community_name: `Community ${c}` });
    if (i % 50) ls.push({ source: `n${i - 1}`, target: `n${i}`, relation: 'calls', confidence: 'EXTRACTED' });
    if (i % 50 === 0 && i) ls.push({ source: `n${i}`, target: `n${i - 50}`, relation: 'imports', confidence: 'INFERRED', confidence_score: 0.8 });
  }
  return { directed: false, nodes: ns, links: ls };
}

describe('graph query index', () => {
  it('serves small graphs whole and summarizes communities', () => {
    const { bundle } = parseGraphifyGraph(fixture, { namespace: 'fx', label: 'fx', kind: 'fixture' });
    const idx = buildIndex(bundle);
    const ov = overview(idx);
    expect(ov.mode).toBe('full');
    expect(ov.full?.nodes.length).toBe(20);
    expect(ov.communities.find((c) => c.id === 0)?.label).toBe('Authentication');
    expect(ov.communities.find((c) => c.id === 0)?.labelSource).toBe('graphify');
    const nd = nodeDetail(idx, 'fx:src_auth_session_refreshsession')!;
    expect(nd.degree).toBeGreaterThan(2);
    expect(nd.edges.some((e) => e.other.label === 'Token rotation')).toBe(true);
    const parallel = edgeDetail(idx, bundle.edges.find((e) => e.relation === 'rationale_for')!.id)!;
    expect(parallel.parallel.map((e) => e.relation)).toContain('references');
  });

  it('serves large graphs as a community overview with bounded subgraph queries', () => {
    const { bundle } = parseGraphifyGraph(bigGraph(2000), { namespace: 'big', label: 'big', kind: 'graphify' });
    const idx = buildIndex(bundle);
    const ov = overview(idx);
    expect(ov.mode).toBe('communities');
    expect(ov.full).toBeUndefined();
    expect(ov.communities.length).toBe(40);
    expect(ov.communities[0]!.labelSource).toBe('paths');
    expect(ov.communities[0]!.label).toMatch(/^pkg\d\/mod\d+/);
    expect(ov.communityEdges.length).toBeGreaterThan(0);
    const com = subgraph(idx, { community: 3, limit: 20 });
    expect(com.nodes.length).toBe(20);
    expect(com.total).toBe(50);
    expect(com.truncated).toBe(true);
    expect(com.nodes.every((n) => n.community === 3)).toBe(true);
    const search = subgraph(idx, { q: 'node 1999', limit: 50 });
    expect(search.matches).toContain('big:n1999');
    const focus = subgraph(idx, { focus: 'big:n100', depth: 1, limit: 10 });
    // n100 → n101 (calls, extracted); n100 → n50 and n150 → n100 (imports, inferred)
    expect(focus.nodes.map((n) => n.id).sort()).toEqual(['big:n100', 'big:n101', 'big:n150', 'big:n50'].sort());
    const extractedOnly = subgraph(idx, { focus: 'big:n100', depth: 1, includeInferred: false });
    expect(extractedOnly.nodes.map((n) => n.id).sort()).toEqual(['big:n100', 'big:n101'].sort());
  });

  it('samples a bounded cloud with real edges and community links for the 3D view', () => {
    const { bundle } = parseGraphifyGraph(bigGraph(2000), { namespace: 'big', label: 'big', kind: 'graphify' });
    const idx = buildIndex(bundle);
    const cloud = cloudSample(idx, 600);
    expect(cloud.total).toBe(2000);
    expect(cloud.edgeTotal).toBe(bundle.edges.length);
    expect(cloud.nodes.length).toBe(600);
    expect(cloud.edges.length).toBeGreaterThan(0);
    expect(cloud.edges.length).toBeLessThanOrEqual(1200);
    const ids = new Set(cloud.nodes.map((n) => n[0]));
    const pairs = new Set<string>();
    for (const [a, b] of cloud.edges) {
      expect(a).toBeLessThan(b);
      expect(b).toBeLessThan(cloud.nodes.length);
      pairs.add(`${a}:${b}`);
      // every sampled edge exists in the source graph between the two sampled nodes
      const sa = cloud.nodes[a]![0];
      const sb = cloud.nodes[b]![0];
      expect(ids.has(sa) && ids.has(sb)).toBe(true);
      expect(bundle.edges.some((e) => (e.source === sa && e.target === sb) || (e.source === sb && e.target === sa))).toBe(true);
    }
    expect(pairs.size).toBe(cloud.edges.length);
    const present = new Set(cloud.nodes.map((n) => n[2]));
    expect(cloud.communityEdges.every((ce) => present.has(ce.a) && present.has(ce.b) && ce.count > 0)).toBe(true);
  });

  it('keeps Graphify community names and derives labels only for placeholders', () => {
    const nodes = [
      { id: 'a', sourceId: 'a', namespace: 'x', label: 'A', sourceFile: 'web/ui/a.ts', community: 1, communityName: 'Community 1' },
      { id: 'b', sourceId: 'b', namespace: 'x', label: 'B', sourceFile: 'web/ui/b.ts', community: 1, communityName: 'Community 1' },
      { id: 'c', sourceId: 'c', namespace: 'x', label: 'C', sourceFile: 'api/c.py', community: 2, communityName: 'Billing' },
    ];
    const sums = summarizeCommunities(nodes as any, [{ id: 'e', namespace: 'x', source: 'a', target: 'b', relation: 'calls', directed: false, ordinal: 0 }] as any);
    expect(sums.find((c) => c.id === 1)!.label).toBe('web/ui · A');
    expect(sums.find((c) => c.id === 2)!.label).toBe('Billing');
  });
});

describe('graph query API', () => {
  it('exposes the cloud, overview, subgraph, node and edge endpoints and refuses whole large graphs', async () => {
    const { app, ctx } = testApp();
    ctx.graphs.save(parseGraphifyGraph(fixture, { namespace: 'sample-graph', label: 'Fixture', kind: 'fixture' }).bundle);
    ctx.graphs.save(parseGraphifyGraph(bigGraph(2000), { namespace: 'big', label: 'Big', kind: 'graphify', projectId: 'p1' }).bundle);
    const list = await call(app, 'GET', '/api/graphs');
    expect(list.json.map((m: { namespace: string }) => m.namespace).sort()).toEqual(['big', 'sample-graph']);
    expect((await call(app, 'GET', '/api/workspace')).json.graphs).toHaveLength(2);
    const ov = await call(app, 'GET', '/api/graphs/sample-graph/overview');
    expect(ov.status).toBe(200);
    expect(ov.json.mode).toBe('full');
    const sub = await call(app, 'GET', '/api/graphs/sample-graph/subgraph?q=token&limit=50');
    expect(sub.json.matches.length).toBeGreaterThan(0);
    const node = await call(app, 'GET', `/api/graphs/sample-graph/node/${encodeURIComponent('sample-graph:src_auth_session_validatetoken')}`);
    expect(node.json.node.label).toBe('validateToken()');
    expect((await call(app, 'GET', '/api/graphs/sample-graph/node/nope')).status).toBe(404);
    const edge = await call(app, 'GET', `/api/graphs/sample-graph/edge/${encodeURIComponent(node.json.edges[0].edge.id)}`);
    expect(edge.status).toBe(200);
    const cloud = await call(app, 'GET', '/api/graphs/big/cloud?limit=500');
    expect(cloud.json.nodes).toHaveLength(500);
    expect(cloud.json.total).toBe(2000);
    expect((await call(app, 'GET', '/api/graphs/big')).json.code).toBe('GRAPH_TOO_LARGE');
    expect((await call(app, 'GET', '/api/graphs/big/overview')).json.mode).toBe('communities');
    expect((await call(app, 'GET', '/api/graphs/nope/cloud')).status).toBe(404);
  });

  it('leaves the old sample graph out of the listings', async () => {
    const { app, ctx } = testApp();
    ctx.graphs.save(parseGraphifyGraph(fixture, { namespace: 'sample-graph', label: 'Fixture', kind: 'fixture', sample: true }).bundle);
    expect((await call(app, 'GET', '/api/graphs')).json).toEqual([]);
  });

  it('rebuilds the vault map from explicit links and refuses a graph build for a project without a folder', async () => {
    const { app } = testApp({ vault: true, vaultFiles: { 'a.md': '# A\n[[b]]\n', 'b.md': '# B\n' } });
    const r = await call(app, 'POST', '/api/graphs/markdown-links', {});
    expect(r.status).toBe(201);
    expect(r.json.manifest).toMatchObject({ namespace: 'vault-links', kind: 'markdown-links', nodeCount: 2, edgeCount: 1, communityCount: 1 });
    const p = await call(app, 'POST', '/api/projects', { name: 'No folder', kind: 'non-code' });
    expect((await call(app, 'POST', `/api/projects/${p.json.id}/graphify`, {})).status).toBe(400);
  });
});
