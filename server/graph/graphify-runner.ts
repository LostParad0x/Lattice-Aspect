import fs from 'node:fs';
import path from 'node:path';
import type { GraphManifestEntry, Project } from '../../shared/types.js';
import type { AppConfig } from '../config.js';
import type { GraphStore } from './graph-store.js';
import { resolveBinary, runCli } from '../providers/common.js';
import { importProjectGraph } from '../seed.js';

/**
 * Build a project's code graph with the installed Graphify CLI, using only its local, no-model path:
 *   graphify extract <root> --code-only --no-cluster --out <indexesDir>/<slug>
 *   graphify cluster-only <indexesDir>/<slug> --no-label --no-viz
 * Output goes to Agentic OS's indexes folder, never into the project folder. Nothing is installed, upgraded,
 * merged into Graphify's global graph, or labelled by an LLM.
 */
const running = new Set<string>();

export function indexSlug(project: Pick<Project, 'id' | 'name'>): string {
  const s = project.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);
  return s || project.id.toLowerCase().replace(/[^a-z0-9]+/g, '-');
}

export function graphNamespaceFor(project: Pick<Project, 'id' | 'name'>): string {
  return `${indexSlug(project)}-code`;
}

export interface GraphBuildResult {
  manifest: GraphManifestEntry;
  outDir: string;
  log: string[];
}

export async function buildProjectGraph(config: AppConfig, graphs: GraphStore, project: Project): Promise<GraphBuildResult> {
  if (!project.rootPath || !fs.existsSync(project.rootPath)) throw Object.assign(new Error('This project has no folder on this machine to scan.'), { code: 'BAD_REQUEST' });
  if (running.has(project.id)) throw Object.assign(new Error('A graph build is already running for this project.'), { code: 'CONFLICT' });
  const bin = resolveBinary(config.graphify.binary);
  if (!bin) throw Object.assign(new Error(`Graphify CLI "${config.graphify.binary}" was not found on PATH.`), { code: 'UNAVAILABLE' });
  const outDir = path.join(config.indexesDir, indexSlug(project));
  fs.mkdirSync(outDir, { recursive: true });
  running.add(project.id);
  const log: string[] = [];
  try {
    const extract = await runCli(bin, ['extract', project.rootPath, '--code-only', '--no-cluster', '--out', outDir], { timeoutMs: 30 * 60 * 1000 });
    log.push(`$ ${extract.command}`, ...tail(extract.stdout + extract.stderr));
    if (!extract.ok) throw Object.assign(new Error(`graphify extract failed${extract.timedOut ? ' (timed out)' : ''}: ${tail(extract.stderr || extract.stdout, 3).join(' ')}`), { code: 'UNAVAILABLE' });
    const cluster = await runCli(bin, ['cluster-only', outDir, '--no-label', '--no-viz'], { timeoutMs: 15 * 60 * 1000 });
    log.push(`$ ${cluster.command}`, ...tail(cluster.stdout + cluster.stderr));
    if (!cluster.ok) log.push('Clustering failed; importing the unclustered graph.');
    const file = path.join(outDir, 'graphify-out', 'graph.json');
    const ns = graphNamespaceFor(project);
    if (!importProjectGraph(graphs, project.id, ns, `Graphify: ${project.name} code (AST only)`, file)) throw Object.assign(new Error(`graphify did not produce ${file}`), { code: 'UNAVAILABLE' });
    const manifest = graphs.listManifests().find((m) => m.namespace === ns)!;
    return { manifest, outDir, log };
  } finally {
    running.delete(project.id);
  }
}

function tail(text: string, n = 6): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(-n);
}
