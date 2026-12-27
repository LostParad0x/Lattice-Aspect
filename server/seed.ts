import fs from 'node:fs';
import type { Project } from '../shared/types.js';
import type { Store } from './store.js';
import type { AppConfig } from './config.js';
import type { VaultService } from './vault.js';
import type { GraphStore } from './graph/graph-store.js';
import { parseGraphifyGraph, readGraphifyRoot } from './graph/graphify-adapter.js';
import { VAULT_WHO } from './vault/types.js';
import { identifyRepo } from './lib/git.js';
import { nowIso } from './lib/ids.js';

/**
 * Known real projects. Each entry is applied once (tracked in workspace.seeded) and only when its folder exists on
 * this machine. Only identity is recorded: the name, the folder (observed live), and the vault note the summary reads.
 */
export const AOS_PROJECT_ID = 'proj_agentic_os';

export interface ProjectSeed {
  key: string;
  projectId: string;
  rootPath: string;
  build: (config: AppConfig, now: string) => Project;
}

export function agenticOsSeed(config: AppConfig, now: string): Project {
  return {
    id: AOS_PROJECT_ID,
    name: 'Agentic OS',
    kind: 'code',
    description: 'This application: projects, the agents working on them, and where each project stands.',
    rootPath: config.repoRoot,
    repo: identifyRepo(config.repoRoot, true),
    vaultNotePath: '03 - Projects/Agentic OS.md',
    tags: [],
    archived: false,
    createdAt: now,
    updatedAt: now,
  };
}

/** None: a new PC starts with no projects (the original PC already has these two, recorded in workspace.seeded). */
export function defaultProjectSeeds(_config: AppConfig): ProjectSeed[] {
  return [];
}

/**
 * Apply each known project once. Returns the keys applied in this call.
 * Projects whose folder is missing on this machine are skipped (and retried on a later start).
 */
export function ensureKnownProjects(store: Store, config: AppConfig, seeds = defaultProjectSeeds(config)): string[] {
  const applied: string[] = [];
  for (const seed of seeds) {
    if (store.state.seeded.includes(seed.key)) continue;
    if (store.state.projects.some((p) => p.id === seed.projectId)) {
      store.mutate((s) => s.seeded.push(seed.key));
      continue;
    }
    if (!fs.existsSync(seed.rootPath)) continue;
    const project = seed.build(config, nowIso());
    store.mutate((s) => {
      s.projects.push(project);
      s.seeded.push(seed.key);
      if (!s.preferences.selectedProjectId) s.preferences.selectedProjectId = project.id;
    });
    store.appendEvent({ type: 'project.created', entityType: 'project', entityId: project.id, projectId: project.id, actor: { kind: 'system', name: 'project registry' }, summary: `${project.name} registered` });
    applied.push(seed.key);
  }
  return applied;
}

// ---------------------------------------------------------------- graphs for the Command view's 3D map

/** The vault's link map: the map shown for projects without a code graph of their own. */
export const VAULT_GRAPH_NS = 'vault-links';

/** Import a Graphify graph.json as a project's code graph. Returns false when the file does not exist. */
export function importProjectGraph(graphs: GraphStore, projectId: string, namespace: string, label: string, file: string): boolean {
  if (!fs.existsSync(file)) return false;
  const st = fs.statSync(file);
  const { bundle } = parseGraphifyGraph(fs.readFileSync(file, 'utf8'), {
    namespace,
    label,
    kind: 'graphify',
    sourcePath: file,
    sourceMtime: st.mtime.toISOString(),
    projectId,
    sourceRoot: readGraphifyRoot(file),
  });
  graphs.save(bundle);
  return true;
}

/**
 * Rebuild the vault's link map from explicit Markdown links (local, no model calls, the vault is only read).
 * Cheap for a vault of a few hundred notes, so it runs at every start and whenever new project notes appear.
 */
export function refreshVaultMap(graphs: GraphStore, vault: VaultService): boolean {
  if (!vault.available || !vault.root) return false;
  try {
    const { bundle } = vault.markdownLinks(VAULT_WHO.app('vault-map'), { namespace: VAULT_GRAPH_NS, label: 'Vault Markdown links (explicit, local)' });
    graphs.save(bundle);
    return true;
  } catch (err) {
    console.warn(`[graphs] vault map not rebuilt: ${(err as Error).message}`);
    return false;
  }
}
