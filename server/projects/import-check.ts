import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import type { Preferences, WorkspaceState } from '../../shared/types.js';
import { agentDefaultsOf } from '../../shared/access.js';
import { identifyRepo } from '../lib/git.js';
import { migrateWorkspace } from '../store.js';
import { supportedManagedPath } from '../agents/managed/path-policy.js';
import { projectRootProblem, rootPlaces } from './roots.js';

/**
 * What an import may bring in (security review 6.3, finding M4, closed 2026-11-11). An import replaces the workspace (its
 * projects, the sessions it records, the queue of proposed note changes, summaries and preferences), so it is the owner's
 * own act, with the approval token as every confirmation (routes.ts), and what it brings is held to the rules the app's
 * own routes keep:
 *  - each project's folder by projects/roots.ts, before anything about it is looked up. A file with one it refuses is
 *    refused whole, with the reasons, and nothing changes. A project's repository is read again from its folder, never
 *    taken from the file.
 *  - a recorded session keeps its folder only when that is a plain path on this PC; a network or device path is dropped.
 *  - preferences: the motion setting and the selected project (one of the file's own) are taken, each as the route would
 *    set it. What stays as it is here: the vault folders that may be edited from the Editor (only setVaultWritable's
 *    checks set those), what a new agent's form starts with (a file must not make the next agent start Trusted with the
 *    network on), and how the first-run setup ended.
 *  - a proposed change to a note that still waits for review is marked as imported, without the agent the file says filed
 *    it (that is the service's own record, never a file's), so Memory review says where it came from.
 */
export function checkImport(raw: unknown, ctx: { config: Pick<AppConfig, 'dataDir' | 'indexesDir' | 'paths'>; current: WorkspaceState }): { workspace: WorkspaceState; missing: string[] } | { problems: string[] } {
  const ws = migrateWorkspace(structuredClone(raw));
  const places = rootPlaces(ctx.config);
  const problems: string[] = [];
  for (const p of ws.projects) {
    if (!p.rootPath) { delete p.rootPath; continue; }
    // an older export or another PC: a folder that is not here (yet) is kept as it was; only the hazards refuse the file
    const problem = projectRootProblem(p.rootPath, places, { allowMissing: true });
    if (problem) problems.push(`"${String(p.name).slice(0, 100)}": ${problem}`);
  }
  if (problems.length) return { problems };
  const missing: string[] = [];
  for (const p of ws.projects) {
    delete p.repo;
    if (p.rootPath) {
      p.rootPath = path.resolve(p.rootPath);
      // every link on the way was checked above, so asking whether the folder is there contacts no other machine
      if (!fs.existsSync(p.rootPath)) { missing.push(String(p.name).slice(0, 100)); continue; }
      const repo = identifyRepo(p.rootPath, true);
      if (repo) p.repo = repo;
    }
  }
  for (const s of ws.sessions) if (s.cwd !== undefined && (typeof s.cwd !== 'string' || !path.isAbsolute(s.cwd) || !supportedManagedPath(s.cwd))) delete s.cwd;
  for (const m of ws.memoryProposals) if (m.status === 'proposed') { m.source = { origin: 'imported', name: typeof m.source?.name === 'string' ? m.source.name.slice(0, 100) : 'import' }; delete m.by; }
  const given = (ws.preferences ?? {}) as Partial<Preferences>, here = ctx.current.preferences;
  const ids = new Set(ws.projects.map((p) => p.id));
  const preferences: Preferences = { reducedMotion: given.reducedMotion === 'on' || given.reducedMotion === 'off' || given.reducedMotion === 'system' ? given.reducedMotion : here.reducedMotion };
  if (typeof given.selectedProjectId === 'string' && ids.has(given.selectedProjectId)) preferences.selectedProjectId = given.selectedProjectId;
  const defaults = here.agentDefaults ? agentDefaultsOf(here.agentDefaults) : undefined;
  if (defaults) preferences.agentDefaults = defaults;
  if (here.vaultWritable?.length) preferences.vaultWritable = [...here.vaultWritable];
  if (here.setup) preferences.setup = here.setup;
  ws.preferences = preferences;
  return { workspace: ws, missing };
}
