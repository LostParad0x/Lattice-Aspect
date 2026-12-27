import fs from 'node:fs';
import path from 'node:path';
import type { GraphBundle, GraphManifestEntry } from '../../shared/types.js';
import { writeJsonAtomic } from '../store.js';
import { assertSafeNamespace, SAFE_NAMESPACE_RE } from '../lib/paths.js';
import { buildIndex, type GraphIndex } from './graph-index.js';

/**
 * Rebuildable graph index storage. Imported graphs live here, separate from the operational
 * workspace state; re-importing a namespace replaces the index but never touches task context
 * items, pins, exclusions or user annotations (those live in workspace.json).
 */
export class GraphStore {
  readonly dir: string;
  readonly manifestFile: string;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'graphs');
    fs.mkdirSync(this.dir, { recursive: true });
    this.manifestFile = path.join(this.dir, 'manifest.json');
  }

  listManifests(): GraphManifestEntry[] {
    if (!fs.existsSync(this.manifestFile)) return [];
    try {
      const m = JSON.parse(fs.readFileSync(this.manifestFile, 'utf8')) as { graphs: GraphManifestEntry[] };
      return (m.graphs ?? []).map((g) => this.refreshStatus(g));
    } catch {
      return [];
    }
  }

  private refreshStatus(g: GraphManifestEntry): GraphManifestEntry {
    if (!SAFE_NAMESPACE_RE.test(g.namespace) || g.namespace.includes('..')) return { ...g, status: 'invalid', statusDetail: 'Manifest entry has an unsafe namespace and is ignored.' };
    const file = this.fileFor(g.namespace);
    if (!fs.existsSync(file)) return { ...g, status: 'missing', statusDetail: 'Imported index file is missing; re-import to rebuild.' };
    if (g.kind === 'graphify' && g.sourcePath && g.sourceMtime) {
      try {
        const st = fs.statSync(g.sourcePath);
        if (st.mtime.toISOString() !== g.sourceMtime) {
          return { ...g, status: 'stale', statusDetail: `Source graph.json changed on ${st.mtime.toISOString()} (imported ${g.importedAt}). Re-import to refresh; pins and exclusions are kept.` };
        }
      } catch {
        return { ...g, status: g.status, statusDetail: `${g.statusDetail ?? ''} Source file no longer accessible at ${g.sourcePath}.`.trim() };
      }
    }
    return g;
  }

  fileFor(namespace: string): string {
    return path.join(this.dir, `${assertSafeNamespace(namespace)}.json`);
  }

  save(bundle: GraphBundle): void {
    this.cache.delete(bundle.manifest.namespace);
    writeJsonAtomic(this.fileFor(bundle.manifest.namespace), bundle);
    const manifests = this.listManifests().filter((m) => m.namespace !== bundle.manifest.namespace);
    manifests.push(bundle.manifest);
    writeJsonAtomic(this.manifestFile, { graphs: manifests });
  }

  /** Parsed bundles are cached by file mtime; callers must treat them as read-only. */
  private cache = new Map<string, { mtimeMs: number; bundle: GraphBundle; raw: string; index?: GraphIndex }>();

  private read(namespace: string): { mtimeMs: number; bundle: GraphBundle; raw: string; index?: GraphIndex } | undefined {
    if (!SAFE_NAMESPACE_RE.test(namespace) || namespace.includes('..')) return undefined;
    const file = this.fileFor(namespace);
    if (!fs.existsSync(file)) return undefined;
    try {
      const st = fs.statSync(file);
      const hit = this.cache.get(namespace);
      if (hit && hit.mtimeMs === st.mtimeMs) return hit;
      const raw = fs.readFileSync(file, 'utf8');
      const entry = { mtimeMs: st.mtimeMs, bundle: JSON.parse(raw) as GraphBundle, raw };
      this.cache.set(namespace, entry);
      return entry;
    } catch {
      return undefined;
    }
  }

  load(namespace: string): GraphBundle | undefined {
    return this.read(namespace)?.bundle;
  }

  /** Query index for a namespace, built lazily once per stored version. */
  index(namespace: string): GraphIndex | undefined {
    const entry = this.read(namespace);
    if (!entry) return undefined;
    if (!entry.index) entry.index = buildIndex(entry.bundle);
    return entry.index;
  }

  /** The stored JSON text, served as-is so large graphs are not re-serialized per request. */
  loadRaw(namespace: string): string | undefined {
    return this.read(namespace)?.raw;
  }

  remove(namespace: string): boolean {
    if (!SAFE_NAMESPACE_RE.test(namespace) || namespace.includes('..')) return false;
    this.cache.delete(namespace);
    const file = this.fileFor(namespace);
    const existed = fs.existsSync(file);
    if (existed) fs.rmSync(file);
    const manifests = this.listManifests().filter((m) => m.namespace !== namespace);
    writeJsonAtomic(this.manifestFile, { graphs: manifests });
    return existed;
  }
}
