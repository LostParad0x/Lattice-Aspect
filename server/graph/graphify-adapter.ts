import fs from 'node:fs';
import path from 'node:path';
import type { CommunitySummary, GraphBundle, GraphEdge, GraphManifestEntry, GraphNode } from '../../shared/types.js';
import { graphifyGraphSchema, type GraphifyGraph } from '../../shared/schemas.js';
import { nowIso } from '../lib/ids.js';
import { localManagedPath, supportedManagedPath } from '../agents/managed/path-policy.js';

/**
 * Adapter boundary for Graphify output (graphify.export.to_json → NetworkX node-link JSON).
 * Inspected schema (graphify 0.9.73):
 *   { directed, multigraph, graph, nodes: [{id, label, file_type, source_file, source_location, community, community_name, norm_label, _origin, ...}],
 *     links: [{source, target, relation, confidence, confidence_score, weight, source_file, source_location, ...}],
 *     hyperedges: [...], built_at_commit? }
 * Rules: preserve ids, direction, source refs and parallel edges; namespace everything by import.
 */

export const MAX_GRAPH_BYTES = 256 * 1024 * 1024;

export class GraphifyParseError extends Error {
  readonly code = 'GRAPH_INVALID';
  constructor(
    message: string,
    readonly issues: string[] = [],
  ) {
    super(message);
  }
}

export interface ParseOptions {
  namespace: string;
  label: string;
  kind: 'graphify' | 'fixture';
  sourcePath?: string;
  sourceMtime?: string;
  sample?: boolean;
  projectId?: string;
  /** Folder Graphify scanned; source_file values are relative to it. */
  sourceRoot?: string;
}

/**
 * Graphify records the scanned folder in graphify-out/.graphify_root next to graph.json. What the file says is checked
 * before anything is looked up (third review of 2026-11-10, item 6; closed 2026-11-11): a network or device path, a
 * relative or drive-relative one, or any spelling the managed path rules refuse is never asked about, so a planted file
 * cannot make the service open a connection to another machine; a local one is followed only through checked links.
 */
export function readGraphifyRoot(graphJsonPath: string): string | undefined {
  try {
    const f = path.join(path.dirname(graphJsonPath), '.graphify_root');
    if (!fs.existsSync(f)) return undefined;
    const root = fs.readFileSync(f, 'utf8').trim();
    if (!root || !path.isAbsolute(root) || !supportedManagedPath(root)) return undefined;
    return localManagedPath(path.resolve(root));
  } catch {
    return undefined;
  }
}

const PLACEHOLDER_COMMUNITY = /^Community \d+$/;

/**
 * Summarize communities. Graphify's own names are kept; unnamed ("Community N") communities get a label derived
 * from their members' file paths plus the most connected member. Derived labels are descriptive, not semantic.
 */
export function summarizeCommunities(nodes: GraphNode[], edges: GraphEdge[]): CommunitySummary[] {
  const degree = new Map<string, number>();
  for (const e of edges) {
    degree.set(e.source, (degree.get(e.source) ?? 0) + 1);
    degree.set(e.target, (degree.get(e.target) ?? 0) + 1);
  }
  const groups = new Map<number, GraphNode[]>();
  for (const n of nodes) {
    if (n.community === null || n.community === undefined) continue;
    const arr = groups.get(n.community) ?? [];
    arr.push(n);
    groups.set(n.community, arr);
  }
  const out: CommunitySummary[] = [];
  for (const [id, members] of groups) {
    const dirs = new Map<string, number>();
    for (const m of members) {
      if (!m.sourceFile) continue;
      const parts = m.sourceFile.split(/[\\/]/).filter(Boolean);
      parts.pop();
      const dir = parts.slice(0, 3).join('/') || '(root)';
      dirs.set(dir, (dirs.get(dir) ?? 0) + 1);
    }
    const topDirs = Array.from(dirs.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([dir, count]) => ({ dir, count }));
    const hubNode = [...members].sort((a, b) => (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) || a.label.localeCompare(b.label))[0];
    const provided = members.find((m) => m.communityName && !PLACEHOLDER_COMMUNITY.test(m.communityName))?.communityName;
    const derived = topDirs[0] ? `${topDirs[0].dir}${hubNode ? ` \u00b7 ${hubNode.label}` : ''}` : hubNode ? hubNode.label : `Community ${id}`;
    out.push({ id, label: provided ?? derived, labelSource: provided ? 'graphify' : 'paths', size: members.length, hub: hubNode?.label, topDirs });
  }
  return out.sort((a, b) => b.size - a.size || a.id - b.id);
}

export interface ParseResult {
  bundle: GraphBundle;
  warnings: string[];
}

export function parseGraphifyGraph(input: string | unknown, opts: ParseOptions): ParseResult {
  let raw: unknown = input;
  if (typeof input === 'string') {
    if (input.length > MAX_GRAPH_BYTES) throw new GraphifyParseError(`graph.json exceeds ${MAX_GRAPH_BYTES} bytes`);
    try {
      raw = JSON.parse(input);
    } catch (err) {
      throw new GraphifyParseError(`graph.json is not valid JSON: ${(err as Error).message}`);
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new GraphifyParseError('graph.json must be a JSON object with "nodes" and "links"');
  const parsed = graphifyGraphSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.slice(0, 20).map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`);
    throw new GraphifyParseError('graph.json does not match the Graphify node-link schema', issues);
  }
  const g: GraphifyGraph = parsed.data;
  const warnings: string[] = [];
  const ns = opts.namespace;
  const directed = g.directed === true;
  const rawEdges = g.links ?? g.edges ?? [];
  if (g.links && g.edges) warnings.push('Both "links" and "edges" present; using "links" (graphify export convention).');
  if (!g.links && !g.edges) warnings.push('No "links" array found; graph has nodes only.');

  const nodes: GraphNode[] = [];
  const seen = new Set<string>();
  for (const n of g.nodes) {
    if (seen.has(n.id)) {
      warnings.push(`Duplicate node id "${n.id}" kept once.`);
      continue;
    }
    seen.add(n.id);
    const { id, label, file_type, source_file, source_location, community, community_name, _origin, ...extra } = n;
    delete (extra as any).norm_label;
    nodes.push({
      id: `${ns}:${id}`,
      sourceId: id,
      namespace: ns,
      label: label && label.length ? label : id,
      fileType: file_type,
      sourceFile: source_file ?? undefined,
      sourceLocation: source_location ?? null,
      community: community ?? null,
      communityName: community_name,
      origin: _origin,
      extra: Object.keys(extra).length ? extra : undefined,
    });
  }

  const edges: GraphEdge[] = [];
  const multiplicity = new Map<string, number>();
  let dangling = 0;
  rawEdges.forEach((e, index) => {
    if (!seen.has(e.source) || !seen.has(e.target)) {
      dangling++;
      return;
    }
    const relation = e.relation ?? 'related';
    // Keep every further field Graphify supplied (e.g. context, _origin) instead of silently dropping it.
    const { source: _s, target: _t, relation: _r, confidence: _c, confidence_score: _cs, weight: _w, source_file: _sf, source_location: _sl, ...extra } = e;
    const key = `${e.source}\u0000${e.target}\u0000${relation}`;
    const ordinal = multiplicity.get(key) ?? 0;
    multiplicity.set(key, ordinal + 1);
    edges.push({
      id: `${ns}:e${index}`,
      namespace: ns,
      source: `${ns}:${e.source}`,
      target: `${ns}:${e.target}`,
      relation,
      confidence: e.confidence,
      confidenceScore: e.confidence_score,
      weight: e.weight,
      sourceFile: e.source_file ?? undefined,
      sourceLocation: e.source_location ?? null,
      directed,
      ordinal,
      extra: Object.keys(extra).length ? extra : undefined,
    });
  });
  if (dangling) warnings.push(`${dangling} edge(s) reference unknown nodes and were dropped (listed as a warning, not silently).`);
  const parallel = Array.from(multiplicity.values()).filter((c) => c > 1).length;
  if (parallel) warnings.push(`${parallel} endpoint pair(s) carry multiple distinct edges; all were preserved.`);

  const hyperedges = (g.hyperedges ?? []).map((h, i) => ({
    id: `${ns}:h${i}:${h.id ?? i}`,
    label: h.label ?? h.id ?? `hyperedge ${i}`,
    nodes: h.nodes.filter((n) => seen.has(n)).map((n) => `${ns}:${n}`),
    relation: h.relation,
    confidence: h.confidence,
  }));

  const communities = summarizeCommunities(nodes, edges);
  const manifest: GraphManifestEntry = {
    namespace: ns,
    label: opts.label,
    projectId: opts.projectId,
    sourceRoot: opts.sourceRoot,
    communityCount: communities.length,
    kind: opts.kind,
    sourcePath: opts.sourcePath,
    importedAt: nowIso(),
    sourceMtime: opts.sourceMtime,
    nodeCount: nodes.length,
    edgeCount: edges.length,
    directed,
    builtAtCommit: g.built_at_commit,
    status: nodes.length === 0 ? 'partial' : 'ready',
    statusDetail: nodes.length === 0 ? 'Graph contains no nodes' : warnings.length ? warnings.join(' ') : undefined,
    sample: opts.sample ?? false,
  };
  return { bundle: { manifest, nodes, edges, hyperedges, communities }, warnings };
}

export interface GraphifyOutputInspection {
  dir: string;
  exists: boolean;
  status: 'missing' | 'partial' | 'invalid' | 'ready';
  detail: string;
  graphJsonPath?: string;
  graphJsonMtime?: string;
  files: string[];
  pendingSemanticFiles?: number;
}

/** Inspect a graphify-out directory without running anything. A folder with intermediate artifacts is NOT a completed index. */
export function inspectGraphifyOutput(dir: string): GraphifyOutputInspection {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    return { dir, exists: false, status: 'missing', detail: 'No graphify-out directory found.', files: [] };
  }
  const files = fs.readdirSync(dir).sort();
  const graphJson = path.join(dir, 'graph.json');
  let pendingSemanticFiles: number | undefined;
  const uncached = path.join(dir, '.graphify_uncached.txt');
  if (fs.existsSync(uncached)) {
    try {
      pendingSemanticFiles = fs.readFileSync(uncached, 'utf8').split('\n').filter(Boolean).length;
    } catch {
      pendingSemanticFiles = undefined;
    }
  }
  if (!fs.existsSync(graphJson)) {
    const intermediates = files.filter((f) => f.startsWith('.graphify_') || f === 'cache');
    return {
      dir,
      exists: true,
      status: 'partial',
      detail: intermediates.length
        ? `Extraction artifacts present (${intermediates.join(', ')}) but no graph.json: the index was not completed.`
        : 'Directory exists but contains no graph.json.',
      files,
      pendingSemanticFiles,
    };
  }
  const st = fs.statSync(graphJson);
  try {
    const text = fs.readFileSync(graphJson, 'utf8');
    parseGraphifyGraph(text, { namespace: 'probe', label: 'probe', kind: 'graphify' });
    return {
      dir,
      exists: true,
      status: 'ready',
      detail: pendingSemanticFiles ? `graph.json present; ${pendingSemanticFiles} file(s) still listed as pending semantic extraction.` : 'graph.json present and parseable.',
      graphJsonPath: graphJson,
      graphJsonMtime: st.mtime.toISOString(),
      files,
      pendingSemanticFiles,
    };
  } catch (err) {
    return {
      dir,
      exists: true,
      status: 'invalid',
      detail: `graph.json exists but failed validation: ${(err as Error).message}`,
      graphJsonPath: graphJson,
      graphJsonMtime: st.mtime.toISOString(),
      files,
      pendingSemanticFiles,
    };
  }
}
