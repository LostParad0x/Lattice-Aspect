import path from 'node:path';
import type { GraphManifestEntry } from '../../shared/types.js';
import type { ActivityEvent, ActivityGroupMark, ActivityMapProjection, ActivityMark } from '../../shared/activity.js';
import { nodeTone } from '../../shared/activity.js';
import type { GraphStore } from '../graph/graph-store.js';
import { canonicalPath, isInsideKey, pathKey, worktreeOf } from './paths.js';

/**
 * Where file activity lands on Command's map, by exact path only. A Graphify map's nodes name their file relative to the
 * folder Graphify scanned (`manifest.sourceRoot`); the vault map's nodes are notes relative to the vault. A node is lit
 * only when its own file is the file an event names: the file's own node, or (when the map has none) the entities
 * defined in that file. Anything else is listed as not on the map, with the reason: never moved to a nearby node. The
 * one aggregate is the vault map's areas, which that map itself defines as its groups (its communities are the vault's
 * top folders). Activity is a transient overlay: nothing here adds edges or changes the graph.
 */

interface NsIndex {
  ns: string;
  kind: GraphManifestEntry['kind'];
  stamp: string;
  root: string;
  rootKey: string;
  /** The working tree the map's folder is in (to tell another worktree of the same repository apart). */
  repo?: string;
  worktreeRootKey?: string;
  /** rel (case-folded on Windows) → the file's own node and the entities defined in it. */
  files: Map<string, { file?: string; entities: string[] }>;
  /** Vault map: top folder (case-folded) → its community. */
  groups: Map<string, { community: number; label: string }>;
  builtAt?: string;
}

const MAX_MARKS = 400;
const MAX_ENTITIES = 12;
const MAX_UNINDEXED = 120;

const relKey = (rel: string) => pathKey(rel.replace(/\\/g, '/').replace(/^\.\//, ''));

export class MapProjector {
  private readonly cache = new Map<string, NsIndex>();

  constructor(
    private readonly graphs: GraphStore,
    private readonly vaultRoot: () => string | null,
  ) {}

  /** The lookup tables for one map, rebuilt only when the map was rebuilt. */
  index(ns: string): NsIndex | undefined {
    const m = this.graphs.listManifests().find((x) => x.namespace === ns);
    if (!m || m.status === 'missing' || m.status === 'invalid' || m.sample) return undefined;
    const stamp = `${m.importedAt}|${m.nodeCount}|${m.edgeCount}`;
    const hit = this.cache.get(ns);
    if (hit && hit.stamp === stamp) return hit;
    const rawRoot = m.kind === 'markdown-links' ? this.vaultRoot() : m.sourceRoot;
    if (!rawRoot) return undefined;
    const bundle = this.graphs.load(ns);
    if (!bundle) return undefined;
    const root = canonicalPath(rawRoot);
    const wt = worktreeOf(root, true);
    const files = new Map<string, { file?: string; entities: string[] }>();
    const groups = new Map<string, { community: number; label: string }>();
    for (const n of bundle.nodes) {
      if (!n.sourceFile) continue;
      const key = relKey(n.sourceFile);
      const entry = files.get(key) ?? files.set(key, { entities: [] }).get(key)!;
      const base = path.posix.basename(n.sourceFile.replace(/\\/g, '/'));
      const isFileNode = m.kind === 'markdown-links' ? n.fileType === 'document' : n.label.toLowerCase() === base.toLowerCase();
      if (isFileNode && !entry.file) entry.file = n.id;
      else if (entry.entities.length < MAX_ENTITIES) entry.entities.push(n.id);
      if (m.kind === 'markdown-links' && typeof n.community === 'number' && n.communityName) {
        const top = n.sourceFile.includes('/') ? n.sourceFile.split('/')[0]! : '';
        const k = pathKey(top);
        if (!groups.has(k)) groups.set(k, { community: n.community, label: n.communityName });
      }
    }
    const idx: NsIndex = { ns, kind: m.kind, stamp, root, rootKey: pathKey(root), files, groups, builtAt: m.importedAt, ...(wt?.repo ? { repo: pathKey(wt.repo) } : {}), ...(wt ? { worktreeRootKey: pathKey(wt.root) } : {}) };
    this.cache.set(ns, idx);
    if (this.cache.size > 12) this.cache.delete(this.cache.keys().next().value!);
    return idx;
  }

  /** Marks for the events (newest first) that name files on this map; the rest of their file activity is listed with why. */
  project(ns: string, events: ActivityEvent[]): ActivityMapProjection | undefined {
    const idx = this.index(ns);
    if (!idx) return undefined;
    const marks = new Map<string, { match: 'file' | 'entity'; events: ActivityEvent[]; sessions: Set<string> }>();
    const groups = new Map<number, { label: string; events: ActivityEvent[]; sessions: Set<string>; why: string }>();
    const unindexed: ActivityMapProjection['unindexed'] = [];
    const note = (e: ActivityEvent, reason: ActivityMapProjection['unindexed'][number]['reason'], detail: string) => {
      if (unindexed.length < MAX_UNINDEXED) unindexed.push({ eventId: e.id, reason, detail });
    };
    const mark = (nodeId: string, match: 'file' | 'entity', e: ActivityEvent) => {
      const m = marks.get(nodeId) ?? marks.set(nodeId, { match, events: [], sessions: new Set() }).get(nodeId)!;
      if (m.events.length < 8) m.events.push(e);
      m.sessions.add(e.sessionKey);
    };
    const group = (top: string, e: ActivityEvent, why: string) => {
      const g = idx.groups.get(pathKey(top));
      if (!g) return false;
      const entry = groups.get(g.community) ?? groups.set(g.community, { label: g.label, events: [], sessions: new Set(), why }).get(g.community)!;
      if (entry.events.length < 8) entry.events.push(e);
      entry.sessions.add(e.sessionKey);
      return true;
    };
    for (const e of events) {
      if (e.category !== 'read' && e.category !== 'search' && e.category !== 'edit') continue;
      const t = e.target;
      if (!t.path) {
        if (t.unresolved && e.category !== 'search') note(e, 'unresolved', `The path could not be checked: ${t.unresolved}`);
        continue;
      }
      const key = pathKey(t.path);
      if (!isInsideKey(idx.rootKey, key)) {
        if (idx.kind === 'markdown-links') continue; // the vault map only concerns notes
        if (idx.repo && t.worktree?.repo && pathKey(t.worktree.repo) === idx.repo) note(e, 'other-worktree', `In another worktree of this repository (${t.worktree.root}); the map shows ${idx.root}.`);
        else note(e, 'outside-map', `Outside the folder this map was built from (${idx.root}).`);
        continue;
      }
      // a nested repository or worktree inside the map's folder is a different working tree
      if (idx.worktreeRootKey && t.worktree && pathKey(t.worktree.root) !== idx.worktreeRootKey && isInsideKey(idx.rootKey, pathKey(t.worktree.root))) {
        note(e, 'other-worktree', `In a separate working tree inside this folder (${t.worktree.root}).`);
        continue;
      }
      const rel = path.relative(idx.root, t.path).split(path.sep).join('/');
      if (t.kind === 'directory') {
        if (idx.kind === 'markdown-links' && rel && rel !== '.') group(rel.split('/')[0]!, e, `Searched in ${rel.split('/')[0]} (a folder, not one note)`);
        continue;
      }
      const hit = idx.files.get(relKey(rel));
      if (hit?.file) mark(hit.file, 'file', e);
      else if (hit?.entities.length) for (const id of hit.entities) mark(id, 'entity', e);
      else if (idx.kind === 'markdown-links') {
        const top = rel.includes('/') ? rel.split('/')[0]! : '';
        if (!group(top, e, 'This note is not on the map yet (the vault map is rebuilt at start), so its area is marked')) note(e, 'not-in-map', 'This note is not on the vault map.');
      } else note(e, 'not-in-map', `Not in this map's index (built ${idx.builtAt ? new Date(idx.builtAt).toLocaleDateString('en-CA') : 'earlier'}); files added or renamed since are not on it.`);
    }
    const outMarks: ActivityMark[] = [...marks.entries()]
      .map(([nodeId, m]) => ({ nodeId, match: m.match, tone: nodeTone(m.events) ?? 'read', eventIds: m.events.map((e) => e.id), sessions: [...m.sessions], at: m.events[0]!.at }))
      .sort((a, b) => b.at.localeCompare(a.at))
      .slice(0, MAX_MARKS);
    const outGroups: ActivityGroupMark[] = [...groups.entries()].map(([community, g]) => ({ community, label: g.label, tone: nodeTone(g.events) ?? 'read', eventIds: g.events.map((e) => e.id), sessions: [...g.sessions], at: g.events[0]!.at, why: g.why }));
    return { ns, kind: idx.kind, root: idx.root, ...(idx.builtAt ? { builtAt: idx.builtAt } : {}), marks: outMarks, groups: outGroups, unindexed };
  }

  /** Whether a path is inside the vault (the vault map's events). */
  inVault(p: string | undefined): boolean {
    const v = this.vaultRoot();
    return !!p && !!v && isInsideKey(pathKey(canonicalPath(v)), pathKey(p));
  }
}
