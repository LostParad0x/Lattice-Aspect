import fs from 'node:fs';
import path from 'node:path';
import { isLegacyInstall } from './config/origin.js';
import type { Context, Hono } from 'hono';
import type { AppContext } from './app.js';
import type { AgentSummary } from '../shared/types.js';
import { claudeAppIndexProblem, type AgentDirs } from './agents/transcripts.js';
import { ConversationSearch, scanConversations, searchSources } from './agents/search.js';
import {
  agentMessageSchema,
  agentNewSchema,
  attentionMarkSchema,
  dispatchApproveSchema,
  dispatchPrepareSchema,
  dispatchResolveSchema,
  dispatchVerdictSchema,
  handoffDraftSchema,
  roleSchema,
  exportBundleSchema,
  memoryProposalApplySchema,
  memoryProposalCreateSchema,
  memoryProposalReviewSchema,
  preferencesUpdateSchema,
  projectCreateSchema,
  projectUpdateSchema,
} from '../shared/schemas.js';
import { nowIso } from './lib/ids.js';
import { identifyRepo } from './lib/git.js';
import { agentDefaultsOf } from '../shared/access.js';
import type { AgentPlan } from '../shared/plan.js';
import { TEAM_LIMITS } from '../shared/teams.js';
import { agentsAsk, shortAgents } from '../shared/agents-list.js';
import { isAppPage, mayRead, PAGE_ONLY, trustedOrigin } from './app.js';
import { nebulaRules, rulesReason } from './agents/managed/antigravity-settings.js';
import { registerSwarmRoutes } from './orchestration/v2/routes.js';
import { registerSwarmRecipeRoutes, SwarmRecipeStore } from './swarm/recipes.js';
import { registerHeadlessHostRoutes } from './headless-host/routes.js';
import { registerComputeRoutes } from './compute/routes.js';
import { pageCookie, pageProof, PROOF_NONCE, sameKey } from './lib/page-key.js';
import { body, coded, fail, type ErrWithCode } from './lib/http.js';
import { isInside, looksLikeSecretPath, realpathLenient } from './lib/paths.js';
import { registerSpatialRoutes } from './spatial/routes.js';
import { registerThemeRoutes } from './themes/routes.js';
import { registerProposalRoutes } from './workspaces/proposal-routes.js';
import { registerManagedRoutes } from './agents/managed/routes.js';
import { starterOn } from './agents/managed/runtime-starter.js';
import { registerLiveRoutes } from './live/routes.js';
import { registerTurnToolRoutes } from './agents/managed/turn-tool-routes.js';
import { registerRuntimeRoutes } from './agents/managed/runtimes.js';
import { registerRuntimeDetectionRoutes } from './agents/managed/runtime-detection.js';
import { registerRuntimeUpdateRoutes } from './agents/managed/runtime-updates.js';
import { registerRoomRoutes } from './orchestration/room-routes.js';
import { registerAttachmentRoutes } from './attachments/routes.js';
import { registerPlatformRoutes } from './platform/routes.js';
import { UpdateChecker } from './lib/update-feed.js';
import { writeConfigChange } from './config/file.js';
import { z } from 'zod/v3';
import { appVersion, isSharedBuild, readChangelog } from './lib/changelog.js';
import { loadedIdentity } from './system/build-records.js';
import { registerHomeRoutes } from './home/routes.js';
import { registerPauseRoutes } from './pause/routes.js';
import { registerCheckoutRoutes } from './system/checkout-routes.js';
import { registerHealthRoutes } from './health/routes.js';
import { VAULT_WHO } from './vault/types.js';
import { registerConnectionRoutes } from './connections/routes.js';
import { registerTrustRoutes } from './trust/routes.js';
import { registerSetupRoutes } from './setup/routes.js';
import { registerVaultSetupRoutes } from './vault/setup-routes.js';
import { registerStarterRoutes } from './starters/routes.js';
import { registerShareRoutes } from './share/routes.js';
import { registerGuideRoutes } from './guide/routes.js';
import { createProject } from './projects/create.js';
import { checkImport } from './projects/import-check.js';
import { projectRootProblem, rootPlaces } from './projects/roots.js';
import { registerVaultChangeRoutes } from './vault/changes-routes.js';
import { registerModuleRoutes } from './modules/routes.js';

/**
 * What the health check warns about (2026-11-03): the Claude desktop app's index is missing while desktop conversations
 * are listed, so they read as plain Claude Code sessions. Shown in Tools & Integrations.
 */
export function healthWarnings(dirs: AgentDirs, listed: Pick<AgentSummary, 'origin'>[], platform: string = process.platform): string[] {
  const out: string[] = [];
  const index = claudeAppIndexProblem(dirs, platform);
  if (index && listed.some((a) => a.origin === 'claude-desktop')) out.push(index);
  return out;
}

function notFound(what: string): ErrWithCode {
  return Object.assign(new Error(`${what} not found`), { code: 'NOT_FOUND' });
}

/**
 * Whether the owner's note route keeps a vault path closed (S15, 2026-11-20): one inside .git, or one that looks like it
 * holds credentials, judged on the path as asked and on where it really leads inside the vault, as FileService.resolve
 * refuses them for agents and assistants. A path that does not lie in the vault as written is left to readNote, which
 * refuses it without looking it up. Windows drops trailing dots and spaces from a name, so ".git." is .git.
 */
export function closedNotePath(root: string, rel: string): boolean {
  const git = (segs: string[]) => segs.some((s) => s.replace(/[. ]+$/, '').toLowerCase() === '.git');
  if (git(rel.split(/[\\/]/)) || looksLikeSecretPath(rel)) return true;
  if (path.isAbsolute(rel) || rel.includes('\0')) return false;
  const abs = path.resolve(root, rel);
  if (!isInside(root, abs)) return false;
  const real = path.relative(realpathLenient(root), realpathLenient(abs));
  return git(real.split(/[\\/]/)) || looksLikeSecretPath(real);
}

export function registerRoutes(app: Hono, ctx: AppContext): void {
  const { store, config, vault, memory, providers, agents, projects, graphs, orchestration } = ctx;
  /** Graphs the page can show (the old sample's fixture graph is left out); none while the Graph module is off. */
  const liveGraphs = () => (ctx.modules.on('graph') ? graphs.listManifests().filter((m) => !m.sample) : []);
  const api = app.basePath('/api');

  // The installed service uses only the public verifier. The old share packet remains a separate format.
  const updates = new UpdateChecker(config.appRoot, fetch, Date.now, config.releaseInstall ? {
    version: appVersion(config.appRoot), dataDir: config.dataDir, enabled: config.releaseUpdateChecks === true,
  } : undefined);
  api.get('/update', async (c) => c.json(await updates.status(c.req.query('check') === '1')));
  api.post('/update/settings', async (c) => {
    try {
      if (!config.releaseInstall || c.get('listener')?.door) throw coded('Change update checks in the installed app on this PC.', 'FORBIDDEN');
      const { enabled } = await body(c, z.object({ enabled: z.boolean() }).strict());
      writeConfigChange(config.dataDir, 'release-updates', (raw) => { raw.releaseUpdateChecks = enabled; });
      updates.setReleaseEnabled(enabled);
      config.releaseUpdateChecks = enabled;
      return c.json(await updates.status());
    } catch (error) { return fail(c, error); }
  });
  // the changelog, newest first, and whether this is an installed build for someone else (it shows What's new)
  api.get('/changelog', (c) => c.json({ shared: isSharedBuild(config.appRoot), entries: readChangelog(config.appRoot) }));

  // Health. Without the page key or the gateway's key (security review H2, 2026-11-10; app.ts OPEN_READS) only that the
  // service is up and its build: nothing about folders, the vault, projects, sessions or the owner. Which data folder a
  // service serves is proved, never read from here (lib/page-key.ts pageProof).
  api.get('/health', async (c) => {
    if (!mayRead(c, ctx)) return c.json({ ok: true, name: 'agentic-os', version: appVersion(config.appRoot) });
    return c.json({
      // the agents list is read only when the index is missing (a folder check), so a healthy start reads nothing more
      // and what loading workspace.json found and did (a damaged file set aside, its backup loaded; 2026-11-20)
      warnings: [...store.recovery, ...(claudeAppIndexProblem(agents.agentDirs) ? healthWarnings(agents.agentDirs, await agents.list().then((l) => l.agents, () => [])) : [])],
      ok: true,
      name: 'agentic-os',
      version: appVersion(config.appRoot),
      // the exact build this process loaded at its start, its boot id and this data folder's instance (Issues and Releases
      // A2, system/build-records.ts): what the installer confirms and the page compares its own stamp with. Only here,
      // behind the key: a caller without it is told the version label alone, as before. No path is in it.
      build: loadedIdentity(),
      time: nowIso(),
      dataDir: config.dataDir,
      // the last look at the layout's projects folder, so a folder the vault lacks is said here too (upgrade plan 2.1)
      // named: a vault was chosen at all (vaultPath or AGENTIC_OS_VAULT); with none, its absence needs nobody (2026-11-26)
      vault: { available: vault.available, path: config.vaultPath, named: !!config.paths?.vault, ...((d) => (d ? { projects: d } : {}))(projects.vaultDiscovery()) },
      owner: config.ownerName,
      // a new install (config/origin.ts), not an earlier one: the page's build row is quiet about a build with no stamp then
      newInstall: !isLegacyInstall(config.dataDir, fs.existsSync(path.join(config.dataDir, 'config.json'))),
      releaseInstall: !!config.releaseInstall,
      remoteAgents: config.remoteAgents,
      roots: config.roots,
      memory: { canonicalWritesEnabled: config.memory.canonicalWritesEnabled, scratchVaultDir: config.memory.scratchVaultDir },
      platform: process.platform,
      // the optional modules, on or off (upgrade plan 1.10): the page hides what belongs to one that is off
      modules: ctx.modules.states(),
      // data/config.json as it was read: its version and what was wrong with it, by key, never a value
      ...(config.configFile ? { config: { version: config.configFile.version, problems: config.configFile.problems } } : {}),
      // Health in one place (upgrade plan 1.7): the list rides along only when asked for (the MCP gateway's
      // get_system_status asks, so its one read stays one), never on the page's own polls. It is what the checks
      // last found; asking runs none.
      ...(c.req.query('checks') === '1' && ctx.health ? { health: (({ state, counts, rows }) => ({ state, counts, rows }))(ctx.health.report()) } : {}),
    });
  });

  // Opt-in WP-2..WP-8 native hosts status & read-only overview (page-key protected; zero raw PIDs/pipes/tokens/secrets).
  api.get('/native-hosts/status', (c) => c.json(ctx.nativeHosts?.status() ?? { enabled: false, started: false, channel: 'v1' as const, authoritativeStore: 'legacy-json' }));
  api.get('/native-hosts/worktree-pool/status', (c) => c.json(ctx.worktreePoolCoordinator?.getRuntimeStatus() ?? {
    useEnabled: false,
    boundToWorktreeService: false,
    registeredRepoCount: 0,
    preparedCount: 0,
    activeCount: 0,
    poolClaims: 0,
    directFallbacks: 0,
    failClosedRefusals: 0,
    startupRemovedCount: 0,
    startupReconciled: false,
  }));
  api.get('/native-hosts/overview', (c) => {
    const projectsById = new Map(store.state.projects.map((p) => [p.id, p.name] as const));
    const v3On = Boolean(ctx.nativeHosts?.flags.providerV3);
    const rawManaged = agents.managed?.list() ?? [];
    const managedForOverview = ctx.agentRegistryShadow ? ctx.agentRegistryShadow.projectSessions(rawManaged) : rawManaged;
    const teammates = managedForOverview
      .filter((s) => s.provider !== 'cursor')
      .map((s) => {
        const confinement = s.config.trustRuntime
          ? 'trusted'
          : s.config.policy === 'review'
            ? 'read-only'
            : s.config.access === 'restricted'
              ? 'project-restricted'
              : 'standard-local';
        const projectName = s.projectId ? projectsById.get(s.projectId) : undefined;
        const hue = ctx.agentRegistryShadow?.resolveHue(s);
        return {
          id: s.id,
          title: s.title,
          provider: s.provider,
          ...(s.projectId ? { projectId: s.projectId } : {}),
          ...(projectName ? { projectName } : {}),
          execution: s.execution,
          confinement,
          ...(hue !== undefined ? { hue } : {}),
          viaProviderV3: v3On,
        };
      });
    const terminalHostActive = Boolean(ctx.nativeHosts?.flags.terminalHost && ctx.nativeHosts.status().terminalHost.active);
    const terminals = ctx.terminals.list().map((t) => ({
      id: t.id,
      cwdRel: t.cwdRel,
      live: t.live,
      ...(t.endedReason ? { endedReason: t.endedReason } : {}),
      hosted: terminalHostActive && t.live,
    }));
    if (ctx.nativeHosts) {
      return c.json(ctx.nativeHosts.buildOverviewSnapshot({ teammates, terminals }));
    }
    return c.json({
      capturedAt: nowIso(),
      channel: 'v1' as const,
      authoritativeStore: 'legacy-json' as const,
      tracks: [],
      teammates,
      terminals,
      orchestration: { enabled: false, runs: 0, activeTasks: 0, blockedTasks: 0, pendingMail: 0, uncertainDispatches: 0, decisions: 0, openBlockingFindings: 0, items: [], recentDecisions: [] },
      worktrees: { enabled: false, prepared: 0, claimed: 0, dirty: 0, archived: 0, broken: 0, openAnnotations: 0, outdatedAnnotations: 0, entries: [], annotations: [] },
      hosts: { enabled: false, items: [], remoteInfraDeployed: false as const },
      compute: { enabled: false, providers: [], allocations: [], cleanupUncertainCount: 0, remoteInfraDeployed: false as const },
    });
  });

  api.get('/workspace', (c) => {
    projects.discover();
    const channel = ctx.nativeHosts?.channel;
    // the starter switched off on this PC by its environment value: the Settings row says so (second review, B12)
    return c.json({
      ...store.state,
      graphs: liveGraphs(),
      ...(starterOn() ? {} : { spawnStarterForcedOff: true }),
      ...(channel === 'v2' ? { installChannel: 'v2' as const } : {}),
    });
  });

  // ---------- projects ----------
  api.post('/projects', async (c) => {
    try {
      return c.json(createProject(ctx, await body(c, projectCreateSchema)), 201);
    } catch (err) {
      return fail(c, err);
    }
  });

  api.patch('/projects/:id', async (c) => {
    try {
      const input = await body(c, projectUpdateSchema);
      let rootChanged = false;
      const project = store.mutate((s) => {
        const p = s.projects.find((x) => x.id === c.req.param('id'));
        if (!p) throw notFound('Project');
        if (input.rootPath !== undefined && input.rootPath !== p.rootPath) {
          // the folders a project may have (projects/roots.ts; security review 6.3, M4), checked before anything is looked up
          const problem = input.rootPath ? projectRootProblem(input.rootPath, rootPlaces(config)) : undefined;
          if (problem) throw Object.assign(new Error(problem), { code: 'BAD_REQUEST' });
          p.rootPath = input.rootPath ? path.resolve(input.rootPath) : undefined;
          p.repo = p.rootPath ? identifyRepo(p.rootPath, true) : undefined;
          rootChanged = true;
        }
        if (input.name !== undefined) p.name = input.name;
        if (input.kind !== undefined) p.kind = input.kind;
        if (input.description !== undefined) p.description = input.description;
        if (input.vaultNotePath !== undefined) p.vaultNotePath = input.vaultNotePath || undefined;
        if (input.tags !== undefined) p.tags = input.tags;
        if (input.archived !== undefined) p.archived = input.archived;
        p.updatedAt = nowIso();
        return p;
      });
      if (rootChanged && project.rootPath && !config.roots.includes(project.rootPath)) {
        config.roots.push(project.rootPath);
      }
      try {
        store.appendEvent({ type: 'project.updated', entityType: 'project', entityId: project.id, projectId: project.id, actor: { kind: 'user', name: 'user' }, summary: `Project ${project.name} updated: ${Object.keys(input).join(', ')}` });
      } catch (eventErr) {
        console.warn('[api] project.updated event append failed after durable workspace save:', eventErr);
      }
      if (input.rootPath !== undefined && project.rootPath) {
        ctx.worktreePoolCoordinator?.onProjectBound(project.id, project.rootPath);
      }
      return c.json(project);
    } catch (err) {
      return fail(c, err);
    }
  });

  api.get('/projects/:id/page', async (c) => {
    try {
      return c.json(await projects.page(c.req.param('id')));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** Writes a new "where it stands" summary with a small Claude model (on request only). */
  api.post('/projects/:id/summary', async (c) => {
    try {
      return c.json(await projects.summarize(c.req.param('id')));
    } catch (err) {
      return fail(c, err);
    }
  });

  /** "Refresh all stale" (2026-11-03): every out-of-date summary, one at a time. Answers at once with the run to poll. */
  api.post('/projects/summaries/refresh-stale', async (c) => {
    try {
      return c.json(await projects.refreshStale());
    } catch (err) {
      return fail(c, err);
    }
  });
  api.get('/projects/summaries/refresh', (c) => c.json({ run: projects.refreshRun() ?? null }));

  api.get('/overview', async (c) => {
    try {
      return c.json(await projects.overview());
    } catch (err) {
      return fail(c, err);
    }
  });

  // ---------- preferences ----------
  api.patch('/preferences', async (c) => {
    try {
      const input = await body(c, preferencesUpdateSchema);
      const prefs = store.mutate((s) => {
        const p = s.preferences;
        if (input.selectedProjectId !== undefined) p.selectedProjectId = input.selectedProjectId ?? undefined;
        if (input.reducedMotion) p.reducedMotion = input.reducedMotion;
        if (input.agentDefaults) {
          // only what a new agent's form proposes: it starts, changes and grants nothing (shared/access.ts AgentDefaults)
          const next = agentDefaultsOf({ ...p.agentDefaults, ...input.agentDefaults });
          if (next) p.agentDefaults = next; else delete p.agentDefaults;
        }
        // Start agents before you send (package C): on is the default (the owner, 2026-11-13) and is stored as nothing; off ends every runtime started ahead of a send at once
        // (below), and the service starts none while it is off. A `true` an earlier build stored is cleared the same way.
        if (input.warmStart === true) delete p.warmStart;
        else if (input.warmStart === false) p.warmStart = false;
        // Check for updates of the AI tools (2026-12-23): on is stored as nothing; the updates route reads it at every ask
        if (input.toolUpdates === true) delete p.toolUpdates;
        else if (input.toolUpdates === false) p.toolUpdates = false;
        // Start agents in the background (spawn package): the owner's choice is stored as given, on or off, so a change of the
        // default for first installs (SPAWN_STARTER_DEFAULT) never changes it; the starter asks at every runtime start
        // (server/app.ts), so nothing else is done here: a runtime already running keeps how it started
        if (typeof input.spawnStarter === 'boolean') p.spawnStarter = input.spawnStarter;
        if (typeof input.terminalColdPark === 'boolean') p.terminalColdPark = input.terminalColdPark;
        return p;
      });
      if (input.warmStart === false) void agents.managed?.coolAll('starting agents before you send was turned off').catch(() => undefined);
      return c.json(prefs);
    } catch (err) {
      return fail(c, err);
    }
  });

  // ---------- events / search ----------
  api.get('/events', (c) => {
    const q = c.req.query();
    return c.json(store.readEvents({ projectId: q.projectId, entityType: q.entityType, limit: q.limit ? Number(q.limit) : 300 }));
  });

  api.get('/search', async (c) => {
    const q = (c.req.query('q') ?? '').trim().toLowerCase();
    if (!q) return c.json({ projects: [], notes: [], agents: [] });
    const found = store.state.projects.filter((p) => !p.archived && [p.name, p.description, p.rootPath ?? ''].some((s) => s.toLowerCase().includes(q))).slice(0, 10);
    let notes: Array<{ path: string; title: string; snippet: string; line: number }> = [];
    try {
      notes = vault.available ? vault.search(VAULT_WHO.request('/api/search', !!c.get('listener')?.door), q, { limit: 15 }).results : [];
    } catch {
      notes = [];
    }
    let hits: Array<{ key: string; provider: string; title: string; state: string; projectId?: string }> = [];
    try {
      hits = (await agents.list()).agents
        .filter((a) => a.title.toLowerCase().includes(q))
        .slice(0, 15)
        .map((a) => ({ key: a.key, provider: a.provider, title: a.title, state: a.state, projectId: a.projectId }));
    } catch {
      hits = [];
    }
    return c.json({ projects: found, notes, agents: hits });
  });

  // Search inside conversations (upgrade plan 2.5): what was said, through the transcripts the agents list knows, newest
  // first and bounded (server/agents/search.ts); one search at a time, a newer one cancels the older. /search above is as
  // it was, and the page shows its results first.
  const conversationSearch = new ConversationSearch();
  api.get('/search/conversations', async (c) => {
    const q = (c.req.query('q') ?? '').trim();
    if (q.length > 200) return fail(c, Object.assign(new Error('Search for 200 characters or fewer.'), { code: 'BAD_REQUEST' }));
    try {
      if (q.length < 2) return c.json(await scanConversations(q, []));
      return c.json(await conversationSearch.search(q, async () => searchSources((await agents.list()).agents, await agents.transcriptIndex())));
    } catch (err) {
      return fail(c, err);
    }
  });

  // ---------- export / import ----------
  api.get('/export', (c) => {
    // the outbox's history travels with the export for your records (an import leaves the current outbox as it is)
    // the Canvas travels with it only while its module is on (upgrade plan 5.2); its layout file stays on disk either way
    const bundle = { ...store.exportBundle(), orchestration: { schemaVersion: orchestration.store.state.schemaVersion, dispatches: orchestration.list({ includeArchive: true }), roles: orchestration.roles(), ...orchestration.relationships() }, ...(ctx.canvas ? { canvas: ctx.canvas.exportData() } : {}) };
    c.header('Content-Disposition', `attachment; filename="agentic-os-export-${bundle.exportedAt.slice(0, 19).replace(/[:T]/g, '-')}.json"`);
    return c.json(bundle);
  });
  // An import replaces the workspace: the owner's own act (the approval token, as every confirmation), and what the file
  // brings is held to the routes' own rules (projects/import-check.ts; security review 6.3, M4)
  api.post('/import', async (c) => {
    try {
      requireApproval(c);
      const bundle = await body(c, exportBundleSchema);
      const checked = checkImport(bundle.workspace, { config, current: store.state });
      if ('problems' in checked) throw Object.assign(new Error(`Nothing was imported. ${checked.problems.join(' ')}`), { code: 'BAD_REQUEST' });
      const res = store.importBundle({ workspace: checked.workspace, events: bundle.events });
      const missing = checked.missing.length ? ` ${checked.missing.length} project folder${checked.missing.length === 1 ? ' is' : 's are'} not on this PC (${checked.missing.join(', ')}); ${checked.missing.length === 1 ? 'that project is' : 'those projects are'} kept with the folder as it was.` : '';
      store.appendEvent({ type: 'workspace.imported', entityType: 'preference', entityId: 'workspace', actor: { kind: 'import', name: 'user import' }, summary: `Workspace imported from a bundle exported ${bundle.exportedAt}; the previous data is backed up in ${res.backupDir}.${missing}`.slice(0, 1500) });
      return c.json({ ok: true, backupDir: res.backupDir, ...(checked.missing.length ? { missingFolders: checked.missing, notice: missing.trim() } : {}) });
    } catch (err) {
      return fail(c, err);
    }
  });

  // ---------- agents (every Claude Code and Codex session: live output and direct messages) ----------
  const agentParams = (c: Context) => {
    const provider = c.req.param('provider');
    const sessionId = c.req.param('sessionId') ?? '';
    if ((provider !== 'claude' && provider !== 'codex' && provider !== 'antigravity' && provider !== 'grok' && provider !== 'cursor') || !/^[A-Za-z0-9_-]{1,64}$/.test(sessionId)) throw notFound('Agent session');
    return { provider, sessionId } as { provider: 'claude' | 'codex' | 'antigravity' | 'grok' | 'cursor'; sessionId: string };
  };
  const offset = (v: string | undefined) => (v !== undefined && /^\d{1,15}$/.test(v) ? Number(v) : undefined);
  // With no parameter, the whole list, as always: the MCP gateway and the Agent Panel bridge read it. ended=recent is the
  // page's own poll (upgrade plan 0.4b): without the observed sessions that ended over a day ago, except those in keep.
  api.get('/agents', async (c) => {
    try {
      const ask = agentsAsk(c.req.query('ended'), c.req.query('keep'));
      const list = await agents.list();
      return c.json(ask ? { ...list, ...shortAgents(list.agents, Date.parse(list.checkedAt), ask.keep) } : list);
    } catch (err) {
      return fail(c, err);
    }
  });
  api.get('/agents/options', (c) => {
    try {
      return c.json(agents.options());
    } catch (err) {
      return fail(c, err);
    }
  });
  // each session's own plan, at most a full team's at once (the conversation's Tasks tab); one that cannot be read is null
  api.get('/agents/plans', (c) => {
    const keys = (c.req.query('keys') ?? '').split(',').filter(Boolean);
    if (keys.length > TEAM_LIMITS.participants || keys.some((k) => !/^(claude|codex):[A-Za-z0-9_-]{1,64}$/.test(k))) return c.json({ error: 'Invalid session keys.' }, 400);
    const plans: Record<string, AgentPlan | null> = {};
    for (const key of keys) {
      const [provider, sessionId] = key.split(':') as ['claude' | 'codex', string];
      try {
        plans[key] = agents.plan(provider, sessionId) ?? null;
      } catch {
        plans[key] = null;
      }
    }
    return c.json({ plans });
  });
  api.get('/agents/turns/:turnId', (c) => {
    const t = agents.getTurn(c.req.param('turnId'));
    return t ? c.json(t) : c.json({ error: 'Turn not found' }, 404);
  });
  api.post('/agents/turns/:turnId/stop', (c) => {
    try {
      return c.json(agents.stop(c.req.param('turnId')));
    } catch (err) {
      return fail(c, err);
    }
  });
  // Starting an agent, and sending into an observed session below, are the owner's own acts (his decision, 2026-11-20): the
  // app's exact Origin and this start's approval token, as a managed send has asked for since 2026-11-01. The page key
  // alone (originGuard) no longer starts or sends anything.
  api.post('/agents/new', async (c) => {
    try {
      requireApproval(c);
      const input = await body(c, agentNewSchema);
      return c.json(await agents.startNew(input));
    } catch (err) {
      return fail(c, err);
    }
  });
  api.get('/agents/:provider/:sessionId', async (c) => {
    try {
      const { provider, sessionId } = agentParams(c);
      return c.json({ agent: await agents.get(provider, sessionId), turns: agents.turnsFor(provider, sessionId) });
    } catch (err) {
      return fail(c, err);
    }
  });
  api.get('/agents/:provider/:sessionId/transcript', (c) => {
    try {
      const { provider, sessionId } = agentParams(c);
      return c.json(agents.transcript(provider, sessionId, { before: offset(c.req.query('before')), after: offset(c.req.query('after')), around: offset(c.req.query('around')) }));
    } catch (err) {
      return fail(c, err);
    }
  });
  api.post('/agents/:provider/:sessionId/messages', async (c) => {
    try {
      requireApproval(c);
      const { provider, sessionId } = agentParams(c);
      const input = await body(c, agentMessageSchema);
      return c.json(await agents.send(provider, sessionId, input));
    } catch (err) {
      return fail(c, err);
    }
  });
  api.post('/agents/:provider/:sessionId/terminal', async (c) => {
    try {
      // it opens a Windows Terminal window on the PC, so like opening files and apps it is refused through the remote door
      // (spatial/routes.ts desktopOnly; S13, 2026-11-20)
      if (c.get('listener')?.door) throw coded('Opening a terminal window happens only on the PC.', 'FORBIDDEN');
      const { provider, sessionId } = agentParams(c);
      return c.json(await agents.openTerminal(provider, sessionId));
    } catch (err) {
      return fail(c, err);
    }
  });

  // ---------- vault (read-only here; read through the vault service, upgrade plan 2.1) ----------
  const vaultWho = (c: Context, route: string) => VAULT_WHO.request(route, !!c.get('listener')?.door);
  api.get('/vault/notes', (c) => {
    try {
      if (!vault.available) return c.json({ available: false, notes: [] });
      const who = vaultWho(c, '/api/vault/notes');
      // ?layout=projects: the folder this vault's layout names for projects, never a folder name written in the page
      // (upgrade plan 5.1); a layout with none, or a vault without it, lists nothing and says why
      if (c.req.query('layout') === 'projects') {
        const f = vault.layoutFolder(who, 'projects');
        if (f.status !== 'ok') return c.json({ available: true, notes: [], message: f.message });
        return c.json({ available: true, notes: vault.listNotes(who, f.folder) });
      }
      return c.json({ available: true, notes: vault.listNotes(who, c.req.query('folder') || undefined) });
    } catch (err) {
      return fail(c, err);
    }
  });
  api.get('/vault/note', (c) => {
    try {
      const p = c.req.query('path');
      if (!p) throw Object.assign(new Error('path is required'), { code: 'BAD_REQUEST' });
      if (!vault.available) throw Object.assign(new Error('Vault not available'), { code: 'UNAVAILABLE' });
      if (vault.root && closedNotePath(vault.root, p)) throw Object.assign(new Error(`Note not found: ${p}`), { code: 'NOT_FOUND' });
      return c.json(vault.readNote(vaultWho(c, '/api/vault/note'), p));
    } catch (err) {
      return fail(c, err);
    }
  });
  api.get('/vault/search', (c) => {
    try {
      if (!vault.available) return c.json([]);
      return c.json(vault.search(vaultWho(c, '/api/vault/search'), c.req.query('q') ?? '', { folder: c.req.query('folder') || undefined }).results);
    } catch (err) {
      return fail(c, err);
    }
  });

  // ---------- memory proposals ----------
  api.get('/memory', (c) => c.json(memory.list()));
  api.post('/memory', async (c) => {
    try {
      const input = await body(c, memoryProposalCreateSchema);
      const p = memory.create(input);
      store.appendEvent({ type: 'memory.proposed', entityType: 'memory', entityId: p.id, actor: { kind: input.source.origin === 'agent' ? 'agent' : 'user', name: input.source.name }, summary: `Memory update proposed for ${p.targetNotePath}${p.section ? ` › ${p.section}` : ''}` });
      return c.json(p, 201);
    } catch (err) {
      return fail(c, err);
    }
  });
  api.get('/memory/:id/preview', (c) => {
    try {
      return c.json(memory.preview(c.req.param('id')));
    } catch (err) {
      return fail(c, err);
    }
  });
  api.post('/memory/:id/review', async (c) => {
    try {
      const input = await body(c, memoryProposalReviewSchema);
      const p = memory.review(c.req.param('id'), input.status, input.note);
      store.appendEvent({ type: `memory.${input.status}`, entityType: 'memory', entityId: p.id, actor: { kind: 'user', name: 'user' }, summary: `Memory proposal ${input.status}: ${p.targetNotePath}` });
      return c.json(p);
    } catch (err) {
      return fail(c, err);
    }
  });
  api.post('/memory/:id/apply', async (c) => {
    try {
      const input = await body(c, memoryProposalApplySchema);
      // writing the vault itself is the owner's own act (the owner, 2026-10-22 needs the app's Origin
      // and this start's approval token); the scratch copy stays as it was
      if (input.target === 'canonical') requireApproval(c);
      const res = memory.apply(c.req.param('id'), input.target);
      store.appendEvent({ type: 'memory.applied', entityType: 'memory', entityId: res.proposal.id, actor: { kind: 'user', name: 'user' }, summary: `Memory proposal applied to ${input.target} vault: ${res.proposal.targetNotePath}`, payload: { writtenPath: res.writtenPath, historyPath: res.historyPath } });
      return c.json(res);
    } catch (err) {
      return fail(c, err);
    }
  });
  // Undo a change applied to the vault itself (2026-11-10): the owner's own act, with the same proof as applying one.
  // It restores the version the change replaced only while the note is still what the change wrote; otherwise it says
  // the note changed since and writes nothing (MemoryService.undo).
  api.post('/memory/:id/undo', (c) => {
    try {
      requireApproval(c);
      const res = memory.undo(c.req.param('id'));
      store.appendEvent({ type: 'memory.undone', entityType: 'memory', entityId: res.proposal.id, actor: { kind: 'user', name: 'user' }, summary: `Memory change undone: ${res.proposal.targetNotePath}${res.action === 'remove' ? ' (the note it created was removed)' : ''}`, payload: { versionId: res.proposal.versionId ?? null, undoVersionId: res.proposal.undoVersionId ?? null } });
      return c.json(res);
    } catch (err) {
      return fail(c, err);
    }
  });
  api.post('/memory/:id/rebase', (c) => {
    try {
      return c.json(memory.rebase(c.req.param('id')));
    } catch (err) {
      return fail(c, err);
    }
  });
  api.get('/memory/:id/export', (c) => {
    try {
      const p = memory.get(c.req.param('id'));
      const md = `---\ntype: memory-proposal\nstatus: ${p.status}\ntarget: ${p.targetNotePath}\nbase_hash: ${p.baseHash}\ncreated: ${p.createdAt}\n---\n# Proposed update to ${p.targetNotePath}\n\n**Section:** ${p.section ?? '(append at end)'}\n**Reason:** ${p.reason}\n**Source:** ${p.source.origin} / ${p.source.name}\n\n## Original excerpt\n\n\`\`\`markdown\n${p.originalExcerpt}\n\`\`\`\n\n## Proposed text\n\n\`\`\`markdown\n${p.proposedText}\n\`\`\`\n`;
      c.header('Content-Type', 'text/markdown; charset=utf-8');
      c.header('Content-Disposition', `attachment; filename="memory-proposal-${p.id}.md"`);
      return c.body(md);
    } catch (err) {
      return fail(c, err);
    }
  });

  // ---------- graphs: the Graph module's routes, registered with the other modules at the end (graph/module.ts) ----------

  // ---------- providers ----------
  api.get('/providers', async (c) => c.json(await providers.all(c.req.query('force') === '1')));

  // ---------- orchestration: handoffs, the outbox, attention and usage ----------
  /**
   * An approval must come from the app's own page: an Origin header that names it (a missing Origin is not proof),
   * plus the token this service start handed that page. A transcript, an imported file or another web page cannot
   * produce both, nor can a program that only speaks HTTP to the service, which is never handed the token (isAppPage).
   * (Any program running as the owner can still read the page key's file or drive the provider CLIs directly; see
   * docs/INTEGRATIONS.md, "The page key".) Through the remote door the page's origin is the pinned Tailscale address
   * (trustedOrigin).
   */
  const requireApproval = (c: Context) => {
    if (!trustedOrigin(c, c.req.header('origin'))) throw Object.assign(new Error('Confirmations are accepted only from the Lattice Aspect page itself.'), { code: 'FORBIDDEN' });
    if (!sameKey(c.req.header('x-agentic-os-approval'), orchestration.approvalToken)) throw Object.assign(new Error('This confirmation is from an earlier start of Lattice Aspect. Reload the page and confirm again.'), { code: 'FORBIDDEN' });
  };
  registerSwarmRoutes(api, {
    getGeminiRestrictedProblem: () => {
      const rules = nebulaRules();
      return rules.ok ? undefined : rulesReason(rules);
    },
    getNativeHosts: () => ctx.nativeHosts,
    getManaged: () => agents.managed,
    getProjects: () => store.state.projects,
    getIssues: () => ctx.issues,
    getPause: () => ctx.pause,
    getWorktrees: () => ctx.worktrees,
    requireApproval,
  });
  // Swarm recipes (2026-12-09, the Swarm redesign): a saved team and its ground rules; data only, guarded by the page key
  registerSwarmRecipeRoutes(api, new SwarmRecipeStore(config.dataDir));
  registerHeadlessHostRoutes(api, {
    getNativeHosts: () => ctx.nativeHosts,
    requireApproval,
  });
  const dispatchId = (c: Context) => {
    const id = c.req.param('id') ?? '';
    if (!/^dsp_[a-z0-9]{6,60}$/.test(id)) throw notFound('Outbox entry');
    return id;
  };
  const wrap = (fn: (c: Context) => unknown) => async (c: Context) => {
    try {
      return c.json(await fn(c));
    } catch (err) {
      return fail(c, err);
    }
  };
  // This start's approval token, only for a request holding what the app's pages hold (isAppPage). No other route returns it.
  api.get('/page/approval', (c) => (isAppPage(c, ctx) ? c.json({ token: orchestration.approvalToken }) : c.json({ error: PAGE_ONLY, code: 'FORBIDDEN' }, 403)));
  // Where a browser tab on the PC starts: the link the service prints (server/index.ts). The code is new on every start
  // and is not the key, so a printed link stops working at the next restart. Not a route through the door, where the device is the proof.
  api.get('/page/enter', (c) => {
    if (c.get('listener')?.door || !sameKey(c.req.query('code'), ctx.page.entry)) return c.json({ error: 'This link is from an earlier start of Lattice Aspect. Use the one the service printed when it last started.', code: 'FORBIDDEN' }, 403);
    // this start's page credential, never the key itself: a tab's cookie stops working when the service starts again
    // (review of claude/upgrade-sec-reads, finding 3)
    c.header('Set-Cookie', pageCookie(config.port, ctx.page.session));
    return c.redirect('/');
  });
  // That link, for a program that already holds the key (security review H2): the bare address shows nothing without the
  // key, so the share packet's setup asks for it, after the service's proof, and opens it. Never through the door.
  api.get('/page/entry', (c) => (c.get('listener')?.door ? c.json({ error: 'Not available.' }, 404) : c.json({ path: `/api/page/enter?code=${ctx.page.entry}` })));
  // The service's proof (security review H1, lib/page-key.ts pageProof): the desktop shell and the scripts ask it before
  // they send the page key to whatever listens on this port. It needs no key and answers only the HMAC of the caller's own
  // fresh nonce under the key, bound to this service's port. Not a route through the door, where the key means nothing.
  api.get('/page/proof', (c) => {
    if (c.get('listener')?.door) return c.json({ error: 'Not available.' }, 404);
    const nonce = c.req.query('nonce') ?? '';
    if (!PROOF_NONCE.test(nonce)) return c.json({ error: 'nonce must be 43 base64url characters.', code: 'BAD_REQUEST' }, 400);
    // and this start's id, from which a holder of the key works out the page's credential (lib/page-key.ts pageSession)
    return c.json({ proof: pageProof(ctx.page.key, config.port, nonce), start: ctx.page.start });
  });
  // Local-listener-only restart-detach arming route for `scripts/quit-app.ps1 -PreserveHosts` (Checkpoint C1).
  // Explicitly rejected over the remote door; requires the local page key (`originGuard` + `isAppPage`).
  api.post('/app/prepare-restart-detach', (c) => {
    if (c.get('listener')?.door) return c.json({ error: 'Not available through remote access.', code: 'FORBIDDEN' }, 403);
    if (!isAppPage(c, ctx)) return c.json({ error: PAGE_ONLY, code: 'FORBIDDEN' }, 403);
    ctx.onPrepareRestartDetach?.();
    return c.json({ ok: true, armed: Boolean(ctx.onPrepareRestartDetach), ttlMs: 60_000 });
  });
  api.get('/orchestration/status', wrap(() => orchestration.status()));
  api.get('/orchestration/targets', wrap((c) => orchestration.targets(c.req.query('projectId') || undefined, c.req.query('exclude') || undefined)));
  api.post('/orchestration/handoffs/draft', wrap(async (c) => orchestration.draft(await body(c, handoffDraftSchema))));
  api.get('/orchestration/dispatches', wrap(async (c) => {
    await orchestration.observe().catch(() => undefined);
    return orchestration.list({ projectId: c.req.query('projectId') || undefined, sessionKey: c.req.query('session') || undefined, includeArchive: c.req.query('archive') === '1' });
  }));
  api.post('/orchestration/dispatches', wrap(async (c) => orchestration.prepare(await body(c, dispatchPrepareSchema))));
  api.get('/orchestration/dispatches/:id', wrap((c) => orchestration.view(dispatchId(c))));
  api.post('/orchestration/dispatches/:id/approve', wrap(async (c) => {
    requireApproval(c);
    const input = await body(c, dispatchApproveSchema);
    return orchestration.approve(dispatchId(c), input.binding);
  }));
  api.post('/orchestration/dispatches/:id/cancel', wrap((c) => orchestration.cancel(dispatchId(c))));
  api.post('/orchestration/dispatches/:id/refresh', wrap((c) => orchestration.refresh(dispatchId(c))));
  api.post('/orchestration/dispatches/:id/resolve', wrap(async (c) => {
    const input = await body(c, dispatchResolveSchema);
    return orchestration.resolve(dispatchId(c), input.state, input.note);
  }));
  api.post('/orchestration/dispatches/:id/verdict', wrap(async (c) => orchestration.verdict(dispatchId(c), (await body(c, dispatchVerdictSchema)).arrived)));
  api.post('/orchestration/dispatches/:id/reconcile', wrap((c) => orchestration.reconcile(dispatchId(c))));
  api.get('/orchestration/attention', wrap((c) => orchestration.attention(c.req.query('projectId') || undefined)));
  api.get('/orchestration/attention/marks', wrap(() => ({ marks: orchestration.marks() })));
  api.post('/orchestration/attention/mark', wrap(async (c) => {
    const input = await body(c, attentionMarkSchema);
    orchestration.mark(input.key, input.state, input.until);
    return { ok: true };
  }));
  api.get('/orchestration/usage', wrap(() => orchestration.usage()));
  api.get('/orchestration/roles', wrap((c) => orchestration.roles(c.req.query('projectId') || undefined)));
  api.post('/orchestration/roles', wrap(async (c) => {
    const input = await body(c, roleSchema);
    if (!store.state.projects.some((p) => p.id === input.projectId)) throw notFound('Project');
    return orchestration.setRole(input.projectId, input.role, input.sessionKey);
  }));

  // ---------- Live Activity and the Canvas: their modules' routes since upgrade plan 5.2 (activity/module.ts, canvas/module.ts),
  // registered with the other modules below ----------

  // ---------- the spatial workspace (2026-10-08): arrangements, drafts, notes, files, terminals, readings ----------
  registerSpatialRoutes(api, ctx);
  // Theme Studio (2026-11-20): themes, their revisions and which theme each scope shows
  registerThemeRoutes(api, ctx);
  registerProposalRoutes(api, ctx);
  registerManagedRoutes(api, ctx);
  // the page's push channel (package A, 2026-11-12): conversations', rooms' and teams' changes as they happen, read-only
  registerLiveRoutes(api, ctx);
  // the tool bridge (turn-tools.ts): a session's own secret lists and runs its running turn's tools, nothing else
  if (ctx.turnTools) registerTurnToolRoutes(api, ctx.turnTools);
  // System › Runtimes (wave 5 P3, 2026-11-05): found version, pin, Nebula's rules and the latest real turn, read only
  registerRuntimeRoutes(api, ctx);
  // the runtime contract and detection (upgrade plan 3.1 and 3.2, 2026-11-10): installed, version, signed in or unknown
  registerRuntimeDetectionRoutes(api, ctx);
  registerRuntimeUpdateRoutes(api, ctx);
  registerRoomRoutes(api, ctx);
  // ---------- attachments (2026-11-07): files attached to a managed or room conversation ----------
  registerAttachmentRoutes(api, ctx);
  // ---------- the remote door (2026-10-22): its switch, pairing and devices: the Remote door module's (remote/module.ts) ----------
  // ---------- the unified platform (2026-10-24): usage by crew member, Cursor, shared tools, MCP readiness ----------
  registerPlatformRoutes(api, ctx);
  // ---------- Local model servers, Windows notifications and Voice: their modules' routes since upgrade plan 5.2
  // (local/module.ts, notifications/module.ts, voice/module.ts), registered with the other modules below ----------
  registerHomeRoutes(api, ctx);
  // ---------- Pause everything (upgrade plan 1.2, 2026-11-10): the level, and the one answer to "is this running" ----------
  registerPauseRoutes(api, ctx);
  // ---------- the optional modules (upgrade plan 1.10 and 5.2): every module's routes while it is on; while it is off,
  // the same paths say so (modules/registry.ts, modules/index.ts) ----------
  ctx.modules.mount(api, ctx);
  // ---------- which modules are on, and switching one for the next start (upgrade plan 5.2, Settings › Modules) ----------
  registerModuleRoutes(api, ctx);
  // ---------- Housekeeping (upgrade plan 1.6, 2026-11-10): each project's checkouts, removing a worktree that holds nothing, the install snapshots ----------
  registerCheckoutRoutes(api, ctx);
  // ---------- Health in one place (upgrade plan 1.7, 2026-11-10): the list of checks, and "run again" ----------
  registerHealthRoutes(api, ctx);
  // ---------- Connections (upgrade plan 4b, 2026-11-10): what is attached, what each may do, on and off, skills ----------
  registerConnectionRoutes(api, ctx);
  // ---------- The trust model (upgrade plan 1.0, 2026-11-10): vault grants, and the record of vault reads and writes ----------
  registerTrustRoutes(api, ctx);
  // the first-run setup (upgrade plan 5.3): whether it is due, the notes folder, and how it ended
  registerSetupRoutes(api, ctx);
  // Vault settings (upgrade plan 2.6): which vault, and where things are in it; read from the next start
  registerVaultSetupRoutes(api, ctx);
  // starter projects (upgrade plan C, with 5.4): a project and a team made from a shape; nothing sent, nothing started
  registerStarterRoutes(api, ctx);
  // share a setup (upgrade plan D): a team, a workspace or skills as one file, and its import through the same creation code
  registerShareRoutes(api, ctx);
  // the setup guide (upgrade plan B): a managed agent on Start here that proposes setup steps the newcomer confirms
  registerGuideRoutes(api, ctx);
  // ---------- Vault changes (2026-11-10): every change to the notes, approved like a commit (and committed when the vault is a git repository) ----------
  registerVaultChangeRoutes(api, ctx);
  // ---------- WP-7 Ephemeral Compute (strictly gated behind default-OFF LATTICE_NATIVE_COMPUTE; loopback + page-key guarded) ----------
  registerComputeRoutes(api, ctx);
}
