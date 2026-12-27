import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseGraphifyGraph, GraphifyParseError, inspectGraphifyOutput } from '../graph/graphify-adapter.js';
import { buildMarkdownLinksGraph } from '../graph/markdown-links.js';
import { tmpDir } from './helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = fs.readFileSync(path.join(here, '..', 'graph', 'fixtures', 'sample-graph.json'), 'utf8');

describe('graphify adapter', () => {
  it('parses the fixture preserving ids, direction, source refs and parallel edges', () => {
    const { bundle, warnings } = parseGraphifyGraph(fixture, { namespace: 'fx', label: 'Fixture', kind: 'fixture' });
    expect(bundle.nodes.length).toBe(20);
    expect(bundle.edges.length).toBe(26);
    expect(bundle.manifest.directed).toBe(true);
    expect(bundle.manifest.builtAtCommit).toMatch(/^fixture/);
    const n = bundle.nodes.find((x) => x.sourceId === 'docs_architecture_md_token_rotation')!;
    expect(n.id).toBe('fx:docs_architecture_md_token_rotation');
    expect(n.sourceFile).toBe('docs/ARCHITECTURE.md');
    expect(n.sourceLocation).toBe('§2.3');
    expect(n.communityName).toBe('Design docs');
    expect(n.extra?.rationale).toMatch(/blast radius/);
    // two distinct edges between token_rotation → refreshSession (rationale_for + references) are both kept
    const pair = bundle.edges.filter((e) => e.source === 'fx:docs_architecture_md_token_rotation' && e.target === 'fx:src_auth_session_refreshsession');
    expect(pair.map((e) => e.relation).sort()).toEqual(['rationale_for', 'references']);
    const calls = bundle.edges.find((e) => e.relation === 'calls' && e.source === 'fx:src_api_routes_login')!;
    expect(calls.directed).toBe(true);
    expect(calls.confidence).toBe('EXTRACTED');
    expect(calls.sourceLocation).toBe('L31');
    expect(bundle.hyperedges.length).toBe(1);
    expect(bundle.hyperedges[0]!.nodes.length).toBe(5);
    expect(warnings).toEqual([]);
  });

  it('rejects malformed JSON with a useful error', () => {
    expect(() => parseGraphifyGraph('{"nodes": [', { namespace: 'x', label: 'x', kind: 'graphify' })).toThrow(GraphifyParseError);
    try {
      parseGraphifyGraph('{"nodes": [', { namespace: 'x', label: 'x', kind: 'graphify' });
    } catch (err) {
      expect((err as Error).message).toMatch(/not valid JSON/);
    }
  });

  it('rejects a wrong shape and reports issues', () => {
    try {
      parseGraphifyGraph({ nodes: [{ label: 'no id' }], links: [] }, { namespace: 'x', label: 'x', kind: 'graphify' });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(GraphifyParseError);
      expect((err as GraphifyParseError).issues.join(' ')).toMatch(/nodes\.0\.id/);
    }
    expect(() => parseGraphifyGraph('[]', { namespace: 'x', label: 'x', kind: 'graphify' })).toThrow(/JSON object/);
  });

  it('drops dangling edges with a warning instead of silently', () => {
    const { bundle, warnings } = parseGraphifyGraph({ directed: false, nodes: [{ id: 'a', label: 'A' }], links: [{ source: 'a', target: 'ghost', relation: 'calls' }] }, { namespace: 'x', label: 'x', kind: 'graphify' });
    expect(bundle.edges.length).toBe(0);
    expect(warnings.join(' ')).toMatch(/1 edge\(s\) reference unknown nodes/);
    expect(bundle.manifest.directed).toBe(false);
  });

  it('keeps extra link fields (context, _origin) instead of dropping them', () => {
    const { bundle } = parseGraphifyGraph({ nodes: [{ id: 'a' }, { id: 'b' }], links: [{ source: 'a', target: 'b', relation: 'imports', context: 'import', _origin: 'ast' }] }, { namespace: 'x', label: 'x', kind: 'graphify' });
    expect(bundle.edges[0]!.extra).toEqual({ context: 'import', _origin: 'ast' });
  });

  const realGraph = path.join(here, '..', '..', 'graphify-out', 'graph.json');
  it.skipIf(!fs.existsSync(realGraph))('parses this repository’s real Graphify output without dropping nodes or edges', () => {
    const raw = JSON.parse(fs.readFileSync(realGraph, 'utf8'));
    const { bundle, warnings } = parseGraphifyGraph(raw, { namespace: 'real', label: 'real', kind: 'graphify' });
    expect(bundle.nodes.length).toBe(raw.nodes.length);
    expect(bundle.edges.length).toBe(raw.links.length);
    expect(warnings.join(' ')).not.toMatch(/unknown nodes/);
    expect(bundle.manifest.directed).toBe(raw.directed === true);
    expect(new Set(bundle.edges.map((e) => e.id)).size).toBe(bundle.edges.length);
  });

  it('accepts "edges" as a fallback key and defaults confidence_score when absent', () => {
    const { bundle } = parseGraphifyGraph({ nodes: [{ id: 'a' }, { id: 'b' }], edges: [{ source: 'a', target: 'b' }] }, { namespace: 'x', label: 'x', kind: 'graphify' });
    expect(bundle.edges.length).toBe(1);
    expect(bundle.edges[0]!.relation).toBe('related');
    expect(bundle.nodes[0]!.label).toBe('a');
  });
});

describe('graphify-out inspection', () => {
  it('distinguishes missing, partial, invalid and ready', () => {
    const dir = tmpDir();
    expect(inspectGraphifyOutput(path.join(dir, 'nope')).status).toBe('missing');
    const out = path.join(dir, 'graphify-out');
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, '.graphify_ast.json'), '{}');
    fs.writeFileSync(path.join(out, '.graphify_uncached.txt'), 'a.md\nb.md\n');
    const partial = inspectGraphifyOutput(out);
    expect(partial.status).toBe('partial');
    expect(partial.pendingSemanticFiles).toBe(2);
    expect(partial.detail).toMatch(/not completed/);
    fs.writeFileSync(path.join(out, 'graph.json'), '{not json');
    expect(inspectGraphifyOutput(out).status).toBe('invalid');
    fs.writeFileSync(path.join(out, 'graph.json'), fixture);
    const ready = inspectGraphifyOutput(out);
    expect(ready.status).toBe('ready');
    expect(ready.graphJsonPath).toBe(path.join(out, 'graph.json'));
  });
});

describe('markdown links extraction', () => {
  it('extracts explicit wikilinks, embeds and md links with line numbers; unresolved targets become missing nodes', () => {
    const root = tmpDir();
    fs.mkdirSync(path.join(root, 'A'));
    fs.writeFileSync(path.join(root, 'A', 'One.md'), '---\ntype: project\nstatus: active\n---\n# One\nSee [[Two]] and [[A/Two#Heading|alias]].\n![[Pic]]\n[rel](../Three.md)\n[[Nowhere]]\n', 'utf8');
    fs.writeFileSync(path.join(root, 'A', 'Two.md'), '# Two\nBack to [[One]].\n', 'utf8');
    fs.writeFileSync(path.join(root, 'Three.md'), '# Three\n', 'utf8');
    const { bundle } = buildMarkdownLinksGraph({ root, namespace: 'v', label: 'Vault' });
    const ids = bundle.nodes.map((n) => n.sourceId).sort();
    expect(ids).toContain('a/one');
    expect(ids).toContain('a/two');
    expect(ids).toContain('three');
    expect(ids).toContain('missing:nowhere');
    expect(ids).toContain('missing:pic');
    const one = bundle.nodes.find((n) => n.sourceId === 'a/one')!;
    expect(one.extra?.type).toBe('project');
    const edgesFromOne = bundle.edges.filter((e) => e.source === one.id);
    expect(edgesFromOne.map((e) => e.relation).sort()).toEqual(['embeds', 'md-link', 'wikilink', 'wikilink', 'wikilink']);
    const two = edgesFromOne.filter((e) => e.target === 'v:a/two');
    expect(two.length).toBe(2); // parallel wikilinks preserved with ordinals
    expect(two.map((e) => e.ordinal).sort()).toEqual([0, 1]);
    expect(two[1]!.sourceLocation).toMatch(/^L6#Heading$/);
    expect(bundle.edges.every((e) => e.confidence === 'EXTRACTED' && e.directed)).toBe(true);
    expect(bundle.manifest.kind).toBe('markdown-links');
    expect(bundle.manifest.statusDetail).toMatch(/Not semantic/);
  });
});
