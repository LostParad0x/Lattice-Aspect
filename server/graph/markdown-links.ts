import fs from 'node:fs';
import path from 'node:path';
import { parseFrontMatter } from '../lib/front-matter.js';
import type { GraphBundle, GraphEdge, GraphManifestEntry, GraphNode } from '../../shared/types.js';
import { walkFiles, toRelative } from '../lib/paths.js';
import { nowIso } from '../lib/ids.js';

/**
 * Local, deterministic extraction of EXPLICIT Markdown links from a folder of notes.
 * This is NOT Graphify semantic analysis: every edge here is a literal [[wikilink]], ![[embed]] or [text](file.md)
 * found in the source text, with the line number as its source location.
 */

export interface MarkdownLinksOptions {
  root: string;
  /** Sub-folder (relative to root) to scan; default: whole root. Links may still resolve to notes outside the sub-folder. */
  folder?: string;
  namespace: string;
  label: string;
  maxFiles?: number;
}

const WIKILINK_RE = /(!?)\[\[([^\]|#]+)(?:#([^\]|]*))?(?:\|([^\]]*))?\]\]/g;
const MDLINK_RE = /(!?)\[([^\]]*)\]\(([^)\s]+?\.md)(?:#[^)]*)?\)/g;

function stemKey(s: string): string {
  return s.replace(/\\/g, '/').replace(/\.md$/i, '').toLowerCase();
}

export function buildMarkdownLinksGraph(opts: MarkdownLinksOptions): { bundle: GraphBundle; warnings: string[] } {
  const scanRoot = opts.folder ? path.join(opts.root, opts.folder) : opts.root;
  const warnings: string[] = [];
  const allFiles = walkFiles(opts.root, { extensions: ['.md'], maxFiles: opts.maxFiles ?? 20000 });
  const scanned = allFiles.filter((f) => f.toLowerCase().startsWith(scanRoot.toLowerCase()));
  const ns = opts.namespace;

  // Index notes by full relative path (without .md) and by basename for Obsidian-style shortest-path resolution.
  const byPath = new Map<string, string>(); // stemKey(rel) -> rel
  const byBase = new Map<string, string[]>(); // basename lower -> rel[]
  for (const f of allFiles) {
    const rel = toRelative(opts.root, f);
    byPath.set(stemKey(rel), rel);
    const base = stemKey(path.basename(rel));
    const arr = byBase.get(base) ?? [];
    arr.push(rel);
    byBase.set(base, arr);
  }

  const resolve = (target: string): { rel: string; ambiguous?: boolean } | undefined => {
    const t = target.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    const exact = byPath.get(stemKey(t));
    if (exact) return { rel: exact };
    const cands = byBase.get(stemKey(path.basename(t)));
    if (cands && cands.length === 1) return { rel: cands[0]! };
    if (cands && cands.length > 1) return { rel: cands[0]!, ambiguous: true };
    return undefined;
  };

  const nodes = new Map<string, GraphNode>();
  const ensureNode = (rel: string, fileType: string, extra?: Record<string, unknown>) => {
    const id = `${ns}:${stemKey(rel)}`;
    if (!nodes.has(id)) {
      nodes.set(id, {
        id,
        sourceId: stemKey(rel),
        namespace: ns,
        label: path.basename(rel).replace(/\.md$/i, ''),
        fileType,
        sourceFile: rel,
        sourceLocation: null,
        community: null,
        origin: 'markdown-links',
        extra,
      });
    }
    return nodes.get(id)!;
  };

  const edges: GraphEdge[] = [];
  const multiplicity = new Map<string, number>();
  let edgeIndex = 0;
  for (const f of scanned) {
    const rel = toRelative(opts.root, f);
    let text = '';
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      warnings.push(`Unreadable: ${rel}`);
      continue;
    }
    // YAML only: front matter in another language is never run (lib/front-matter.ts, security review C1)
    const parsed = parseFrontMatter(text);
    if (!parsed) warnings.push(`Frontmatter parse failed: ${rel}`);
    const fm: Record<string, unknown> = parsed?.data ?? {};
    const node = ensureNode(rel, 'document', {
      type: typeof fm.type === 'string' ? fm.type : undefined,
      status: typeof fm.status === 'string' ? fm.status : undefined,
      updated: fm.updated !== undefined ? String(fm.updated) : undefined,
    });
    node.communityName = rel.includes('/') ? rel.split('/')[0] : undefined;
    const lines = text.split('\n');
    lines.forEach((line, i) => {
      for (const m of line.matchAll(WIKILINK_RE)) {
        const isEmbed = m[1] === '!';
        const target = m[2] ?? '';
        const heading = m[3];
        const resolved = resolve(target);
        let targetId: string;
        if (resolved) {
          targetId = ensureNode(resolved.rel, 'document').id;
          if (resolved.ambiguous) warnings.push(`Ambiguous link "${target}" in ${rel}:${i + 1}; first match used.`);
        } else {
          const missingRel = `${target.trim()}`;
          const id = `${ns}:missing:${stemKey(missingRel)}`;
          if (!nodes.has(id)) {
            nodes.set(id, { id, sourceId: `missing:${stemKey(missingRel)}`, namespace: ns, label: missingRel, fileType: 'missing', sourceFile: undefined, sourceLocation: null, community: null, origin: 'markdown-links' });
          }
          targetId = id;
        }
        const relation = isEmbed ? 'embeds' : 'wikilink';
        const key = `${node.id}\u0000${targetId}\u0000${relation}`;
        const ordinal = multiplicity.get(key) ?? 0;
        multiplicity.set(key, ordinal + 1);
        edges.push({
          id: `${ns}:e${edgeIndex++}`,
          namespace: ns,
          source: node.id,
          target: targetId,
          relation,
          confidence: 'EXTRACTED',
          confidenceScore: 1,
          weight: 1,
          sourceFile: rel,
          sourceLocation: `L${i + 1}${heading ? `#${heading}` : ''}`,
          directed: true,
          ordinal,
        });
      }
      for (const m of line.matchAll(MDLINK_RE)) {
        const target = decodeURIComponent(m[3] ?? '');
        const resolved = resolve(path.posix.join(path.posix.dirname(rel.replace(/\\/g, '/')), target)) ?? resolve(target);
        if (!resolved) continue;
        const targetId = ensureNode(resolved.rel, 'document').id;
        const relation = m[1] === '!' ? 'embeds' : 'md-link';
        const key = `${node.id}\u0000${targetId}\u0000${relation}`;
        const ordinal = multiplicity.get(key) ?? 0;
        multiplicity.set(key, ordinal + 1);
        edges.push({
          id: `${ns}:e${edgeIndex++}`,
          namespace: ns,
          source: node.id,
          target: targetId,
          relation,
          confidence: 'EXTRACTED',
          confidenceScore: 1,
          weight: 1,
          sourceFile: rel,
          sourceLocation: `L${i + 1}`,
          directed: true,
          ordinal,
        });
      }
    });
  }

  const nodeList = Array.from(nodes.values());
  // Communities are the vault's top folders (00 - Start Here, 03 - Projects, ...), so the map colours by area.
  // Notes at the root and links to missing notes share a "Vault root" community.
  for (const n of nodeList) if (!n.communityName && n.sourceFile?.includes('/')) n.communityName = n.sourceFile.split('/')[0];
  const folders = [...new Set(nodeList.map((n) => n.communityName ?? 'Vault root'))].sort();
  for (const n of nodeList) {
    n.communityName ??= 'Vault root';
    n.community = folders.indexOf(n.communityName);
  }
  const manifest: GraphManifestEntry = {
    namespace: ns,
    label: opts.label,
    kind: 'markdown-links',
    communityCount: folders.length,
    sourcePath: scanRoot,
    importedAt: nowIso(),
    nodeCount: nodeList.length,
    edgeCount: edges.length,
    directed: true,
    status: nodeList.length ? 'ready' : 'partial',
    statusDetail: `Explicit Markdown links from ${scanned.length} note(s). Not semantic analysis.`,
    sample: false,
  };
  return { bundle: { manifest, nodes: nodeList, edges, hyperedges: [] }, warnings };
}
