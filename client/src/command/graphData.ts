import type { GraphManifestEntry, Project } from '@shared/types';
import { api } from '../api';
import type { CloudData } from './cloud';

/** Which map a project shows, and its sampled graph (cached per namespace and build), shared by every view of it. */

/** The project's own code graph when it has one; otherwise the vault's link map, with the project's notes lit. */
export function graphFor(project: Project | undefined, graphs: GraphManifestEntry[]): GraphManifestEntry | undefined {
  if (!project) return undefined;
  const usable = (g: GraphManifestEntry) => g.status !== 'missing' && g.status !== 'invalid';
  return graphs.find((g) => g.projectId === project.id && usable(g)) ?? graphs.find((g) => !g.projectId && g.kind === 'markdown-links' && usable(g));
}

export function stampOf(m: GraphManifestEntry | undefined): string {
  return m ? `${m.importedAt}|${m.status}|${m.nodeCount}|${m.edgeCount}` : '';
}

const cloudCache = new Map<string, Promise<CloudData>>();
export function loadCloud(ns: string, stamp: string): Promise<CloudData> {
  const key = `${ns}#${stamp}`;
  let p = cloudCache.get(key);
  if (!p) {
    p = api.graphCloud(ns, 5000);
    cloudCache.set(key, p);
    p.catch(() => cloudCache.delete(key));
  }
  return p;
}
