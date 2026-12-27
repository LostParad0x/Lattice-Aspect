import path from 'node:path';
import { createServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import { randomBytes } from 'node:crypto';
import type { Hono } from 'hono';
import { getRequestListener } from '@hono/node-server';
import { WebSocketServer, type WebSocket } from 'ws';
import { loadConfig, type AppConfig } from './config.js';
import { upgradeConfigFile } from './config/file.js';
import { savePickedGit } from './setup/picked-git.js';
import type { AppContext, createContext } from './app.js';
import { lockDataFolder } from './lib/data-lock.js';
import { holdsPageKey, readPageKey } from './lib/page-key.js';
import { probeService, proveService } from './lib/service-status.js';
import { bounded, ProcessScope } from './lib/process-scope.js';
import { runtimeJobs } from './agents/managed/runtime-job.js';
import { warmUp } from './agents/managed/warm-up.js';
import { sweepOpenCodeProbeStages } from './agents/managed/opencode-probe-stage.js';
import { observeUsage } from './platform/usage-history.js';
import type { RemoteAccess } from './remote/devices.js';
import { talkSockets } from './voice/talk/socket.js';
import { docSockets } from './collab/doc-routes/socket.js';
import { liveEngine } from './collab/doc-routes/hub.js';
import { captureLoadedIdentity, ensureInstance } from './system/build-records.js';
import { closeAllLiveStreams, closeDeviceStreams } from './live/routes.js';
import { anyNativeHostEnabled, readNativeHostFlags, type NativeHostFlags } from './native-hosts/flags.js';
import { prepareWindowsProcessHost, type ProcessHost } from './process/host.js';
import { beginReleaseStorage } from './native-hosts/follow-sqlite-authority.js';
import { removeTurnBridgeTokens } from './runtime-host/tool-receipts.js';
import type { NativeHostsManager, NativeHostsManagerOptions } from './native-hosts/manager.js';
import { assertV2RuntimeIsolation, resolveInstallChannel } from '../shared/install-channel.js';

export interface StartOptions {
  config?: AppConfig;
  seedReal?: boolean;
  discoverVault?: boolean;
  onError?: (error: Error) => void;
  /** Dependency injection for isolated runtime/desktop acceptance fixtures; never a HTTP option. */
  contextFactory?: typeof createContext;
  /** Optional feature-flag overrides for WP-2 native hosts (test/fixture injection; never a HTTP option). */
  nativeHostFlags?: Partial<NativeHostFlags>;
  nativeHostsOptions?: Omit<NativeHostsManagerOptions, 'dataDir' | 'flags' | 'live'>;
  /** Optional explicit test/fixture override for `LATTICE_NATIVE_AGENT_REGISTRY_READ` (default OFF in v1 and v2). */
  agentRegistryRead?: boolean;
  /** Optional opt-in override for `LATTICE_NATIVE_WORKTREE_POOL_USE` (default OFF in v1 & v2). */
  worktreePoolUse?: boolean;
  /** Optional stand-in reserved port range for v2 isolation tests (defaults to V1_RESERVED_PORTS). */
  reservedPorts?: readonly number[];
  /** Optional local-only desktop hook invoked by `POST /api/app/prepare-restart-detach` before an installer restart. */
  onPrepareRestartDetach?: () => void;
  /** Optional periodic rooms JSON-vs-SQLite drift comparison interval (ms; default 60_000) for tests/fixtures. */
  roomsCompareIntervalMs?: number;
}

/** No import side effects or process signal handlers. The caller owns this service's lifetime. */
export async function startServer(options: StartOptions = {}) {
  // a real start makes a new data folder its owner's alone (config.ts loadConfig ownerOnlyData; security review 6.3, M3)
  const config = options.config ?? loadConfig({}, { ownerOnlyData: options.seedReal !== false });
  if (config.host !== '127.0.0.1') throw new Error('The service must bind to 127.0.0.1.');
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('Invalid service port.');
  const installChannel = resolveInstallChannel({ env: process.env });
  // WP-2.5 I8: verify effective v2 config before probing any port or acquiring the data lock (covers direct startServer(config) calls too).
  if (installChannel === 'v2') {
    assertV2RuntimeIsolation({
      channel: 'v2',
      repoDir: config.repoRoot,
      dataDir: config.dataDir,
      indexesDir: config.indexesDir,
      localDir: config.paths?.localDir,
      worktreesDir: config.paths?.worktrees,
      attachmentsDir: config.paths?.attachments,
      backupsDir: config.paths?.backups,
      gatewayDir: config.paths?.gateway,
      updateMarker: config.paths?.updateMarker,
      issuesInbox: config.paths?.issuesInbox,
      port: config.port,
      remotePort: config.remotePort,
      clientDevPort: config.clientDevPort,
      reservedPorts: options.reservedPorts,
      env: process.env,
    });
  }
  // Also recognize pre-desktop services, which have no data lock, at the original port (v1 only; v2 never probes 4871).
  // The same data folder is proved, never read from the answer (security review H1): only a service that read this
  // folder's page key answers its proof.
  const key = readPageKey(config.dataDir);
  const probePorts = installChannel === 'v2' ? [config.port] : [...new Set([config.port, 4871])];
  for (const port of probePorts) {
    const status = await probeService(port);
    if (status.kind === 'agentic-os' && key && (await proveService(port, key))) throw new Error(`Lattice Aspect is already running at ${status.url} for this data folder.`);
    if (port === config.port && status.kind !== 'free') throw new Error(`Port ${port} is occupied. No service or data was started.`);
  }
  const scope = new ProcessScope();
  let stopping = false;
  let stopPromise: Promise<void> | undefined;
  let stopOwned: (() => Promise<void>) | undefined;
  let ownershipError: Error | undefined;
  const release = await lockDataFolder(config.dataDir, (error) => {
    if (ownershipError) return;
    ownershipError = error;
    stopping = true;
    scope.seal();
    void stopOwned?.().catch((err) => console.error('[agentic-os] shutdown incomplete:', (err as Error).message));
    // During startup, the awaited caller owns error reporting; after startup, cleanup precedes notification.
    if (stopOwned) options.onError?.(error);
  });
  const pending = new Set<Promise<unknown>>();
  let startedNativeHosts: NativeHostsManager | undefined;
  let startedPool: AppContext['worktreePoolCoordinator'];
  let preparedHost: ProcessHost | undefined;
  let warmingJobs = false;
  // Reserve the port before createContext can initialize or migrate any operational data.
  const server = createServer();
  // A browser can preconnect or send only part of a request before the window
  // closes. Node does not classify a partial header as idle. These sockets have
  // never reached a handler, so there is no response or write to drain.
  const opening = new Set<IncomingMessage['socket']>();
  server.on('connection', socket => {
    opening.add(socket);
    socket.once('close', () => opening.delete(socket));
  });
  const admitted = (req: IncomingMessage) => { opening.delete(req.socket); };
  server.on('request', admitted);
  // The port is reserved before the service modules finish loading. A request
  // received in that interval cannot be delivered later to the real handler.
  const starting: RequestListener = (_req, res) => {
    res.writeHead(503, { Connection: 'close', 'Retry-After': '1', 'Cache-Control': 'no-store' });
    res.end();
  };
  server.on('request', starting);
  try {
    if (ownershipError) throw ownershipError;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.port, config.host, () => { server.removeListener('error', reject); resolve(); });
    });
    if (ownershipError) throw ownershipError;
    // data/config.json, once this service owns the data folder (upgrade plan 1.10): an older file is rewritten only when
    // a migration step changes something in it, and the file it replaces is kept beside it. A file whose steps only add
    // the version (every file from before versions) is left as it is. This run already read it at this version in
    // memory, so a failure here costs nothing but the rewrite.
    try {
      const upgrade = upgradeConfigFile(config.dataDir);
      if (upgrade.upgraded) console.log(`[config] data/config.json was upgraded from version ${upgrade.from} to ${upgrade.to} (${upgrade.steps?.map((s) => s.name).join(', ')}); the file it replaced is kept as ${upgrade.backup}`);
    } catch (error) { console.warn(`[config] data/config.json was not upgraded on disk and is left as it is: ${(error as Error).message}`); }
    // the build this process runs (Issues and Releases A2): read once, now, from the manifest beside the running code, and
    // kept for the life of the process; a real start also makes this data folder's instance identity when it has none
    const initialStorage = installChannel === 'v2' && options.seedReal !== false
      ? beginReleaseStorage(config.dataDir, process.env, options.nativeHostFlags ?? {}) : undefined;
    const contextOptions = initialStorage ? { ...options, nativeHostFlags: initialStorage.flags, newReleaseFolder: true } : options;
    if (options.seedReal !== false) ensureInstance(config.dataDir);
    captureLoadedIdentity({ dataDir: config.dataDir });
    // The port, data lock and storage mode are settled. Start both brokers in
    // parallel with loading the service. Finish process identification before opening SQLite.
    let preparing: Promise<ProcessHost> | undefined;
    if (options.seedReal !== false) {
      warmingJobs = true;
      void runtimeJobs.warm();
      // The first SQLite open needs this process's exact start time before the
      // manager exists. Reuse its verified broker and leave disabled hosts off.
      if (process.platform === 'win32' && !options.contextFactory
        && (contextOptions.nativeHostFlags?.processHost ?? readNativeHostFlags().processHost)) {
        preparing = prepareWindowsProcessHost(options.nativeHostsOptions?.processHostOptions);
      }
    }
    // Even if loading fails or the lock is lost, take ownership of a completed host
    // so the startup catch can close it. A failed host keeps the normal fallback.
    const [services, host] = await Promise.allSettled([import('./app.js'), preparing]);
    if (host.status === 'fulfilled') preparedHost = host.value;
    if (ownershipError) throw ownershipError;
    if (services.status === 'rejected') throw services.reason;
    const { allowedHosts, createApp, createContext, createRemoteApp, loopbackOrigins, serveClient } = services.value;
    const ctx = scope.run(() => (options.contextFactory ?? createContext)(config, contextOptions));
    if (preparedHost && !ctx.nativeHosts?.flags.processHost) {
      await preparedHost.shutdown().catch(() => undefined);
      preparedHost = undefined;
    }
    if (initialStorage && !ctx.rooms.readOnlyReason && !ctx.orchestration.store.readOnlyReason) {
      try { initialStorage.complete(); } catch { console.warn('Storage setup completed, but its pending record could not be removed. It will be checked again at startup.'); }
    }
    // Prime Claude/Codex binary resolution asynchronously right after context creation (before accepting requests or
    // starting native hosts/turns) so cold caches warm off the service thread without synchronous `where.exe`.
    if (options.seedReal !== false || ctx.nativeHosts?.flags.providerV3) {
      scope.run(() => {
        void ctx.providers.refreshBinaryAsync('claude');
        void ctx.providers.refreshBinaryAsync('codex');
      });
    }
    const app = createApp(ctx);
    const servingClient = serveClient(app, path.join(config.appRoot, 'dist', 'client'));
    // Both listeners' requests run in the service's process scope and are awaited on shutdown; while it is sealed only
    // the local listener's custody status and recovery stay reachable.
    const requests = (handler: Hono, door: boolean) => getRequestListener((request, env) => {
      const requestPath = new URL(request.url).pathname;
      // a model catalog may start a CLI to list its models (the managed one, and the one Voice talk's model picker asks for)
      const recovery = !door && (request.method === 'GET' && requestPath !== '/api/live' && !requestPath.startsWith('/api/managed/catalog/') && requestPath !== '/api/voice/talk/models' ||request.method === 'POST' && (/^\/api\/managed\/sessions\/[a-f0-9]{32}\/custody\/(inspect|end|attest)$/.test(requestPath) || /^\/api\/managed\/custody\/(legacy\/(inspect|attest)|retry-persistence)$/.test(requestPath)));
      if (stopping && !recovery) return new Response('Lattice Aspect is closing. You can still check Unfinished programs.', { status: 503 });
      const work = scope.run(async () => handler.fetch(request, env));
      pending.add(work);
      void work.finally(() => pending.delete(work)).catch(() => undefined);
      return work;
    });
    server.off('request', starting);
    server.on('request', requests(app, false));
    const hosts = new Set(allowedHosts(config).map((h) => h.toLowerCase()));
    const origins = new Set(loopbackOrigins(config));
    server.on('upgrade', admitted);
    const sockets = upgradeRouter(server, ctx, () => stopping, (req): SocketAdmission => (hosts.has((req.headers.host ?? '').toLowerCase()) && origins.has(req.headers.origin ?? '') && holdsPageKey(req.headers.cookie, config.port, ctx.page.key, ctx.page.session) ? {} : { refuse: 403 }));
    // the remote door exists only while its module is on (upgrade plan 5.2); off, there is no second listener whatever its
    // own switch in remote.json says
    const door = ctx.remote ? remoteDoor(ctx, ctx.remote, config, requests(createRemoteApp(ctx), true), () => stopping) : { start: async () => undefined, stop: async () => undefined };
    let usageTimer: NodeJS.Timeout | undefined;
    const service = {
      url: `http://127.0.0.1:${config.port}`,
      usePickedGit(file: string) { config.providers.gitBinary = savePickedGit(config.dataDir, file); },
      config,
      servingClient,
      /** The link a browser tab starts from on the PC (GET /api/page/enter); the desktop shell sets the page key itself. */
      entryPath: `/api/page/enter?code=${ctx.page.entry}`,
      stop(stopOptions: { recordUnresolved?: boolean; preserveHosts?: boolean } = {}): Promise<void> {
        if (stopPromise) return stopPromise;
        stopping = true;
        ctx.worktreePoolCoordinator?.beginStop();
        scope.seal();
        // Wake the page's idle layout poll before draining requests. A reconnect must not
        // replace the live stream we close below and keep the HTTP listener open.
        ctx.agentNavigation.stop();
        stopPromise = (async () => {
          // a voice call is billed while it is open: it is closed first, while the key and the network are still there
          await bestEffortStop('voice', ctx.voice?.stop(), 10_000);
          // the pause's look stops and its hold on the PC's heavy jobs goes with this process; the level itself stays on
          // disk, so a service that closes paused opens paused
          await bestEffortStop('pause', ctx.pause?.stop(), 5_000);
          // the health list's timer stops before the services its checks read (a check still at work is dropped)
          ctx.health?.stop();
          // the live usage asks stop with it (an ask in flight is waited for; each has its own time limit)
          await bestEffortStop('signInUsage', ctx.signInUsage?.stop(), 5_000);
          // the reading of the session files' tokens stops at its next file or chunk (what it read is kept)
          await ctx.tokenSessions?.stop();
          // notification checks stop before the services they read (one still reading is dropped, not waited for)
          await bestEffortStop('notifications', ctx.notifications?.stop(), 5_000);
          if (usageTimer) clearInterval(usageTimer);
          // terminal sessions this service started end first (only those), and their views are told; the remote door
          // closes with them
          sockets.close();
          closeAllLiveStreams(ctx);
          await bestEffortStop('remote door', door.stop(), 5_000);
          await bestEffortStop('terminals', ctx.terminals.stop(stopOptions.preserveHosts ? { preserveHosted: true } : undefined), 10_000);
          // the one-click setup stops at its step first, recorded as stopped (2026-11-22); what that step was running is
          // stopped just below by its own service
          await bestEffortStop('local one-click setup', ctx.localOneClick?.shutdown(), 10_000);
          // what runs here for someone a computer is shared with ends first (2026-12-22): it uses the servers below
          ctx.sharedCompute?.shutdown();
          // model servers a launch profile started end too (only those), unless their profile says to leave them running
          // (upgrade plan 4.4); a server found running is never ours to stop
          await Promise.all([bestEffortStop('local launch profiles', ctx.localProfiles?.shutdown(), 10_000), bestEffortStop('connections to other computers', ctx.machines?.close(), 5_000)]);
          // a ComfyUI the Image and video module started ends the same way (cockpit plan M1); none is left running
          await bestEffortStop('local ComfyUI', ctx.localMedia?.shutdown(), 10_000);
          // an engine install stops, installing nothing half way and keeping what it downloaded (cockpit plan C4), before
          // the model download it may be using
          await bestEffortStop('local engine install', ctx.localEngines?.shutdown(), 10_000);
          // a model download stops, keeping its part for a resume (upgrade plan 4.3)
          await bestEffortStop('local model download', ctx.localModels?.shutdown(), 10_000);
          // Live Activity stops reading and saves where each transcript was read up to (a closed app shows as a gap)
          await bestEffortStop('activity', ctx.activity?.stop(), 5_000);
          // the startup comparison of turns an earlier run left open stops without writing (turns still end as they end)
          ctx.directWrites?.close();
          ctx.news?.stop();
          // the issues wiring's own observation timer (A3); a pass in flight finishes its current record and is not resumed
          ctx.issuesWiring?.stop();
          // the issues drop folder's timer (2026-11-20); a pass in flight finishes the file it is on
          ctx.issuesDropFolder?.stop();
          // the Shared projects engine (2026-11-22): asked to stop and given a few seconds to close what it holds, then
          // ended by its job; before the rooms, which later take its deliveries, and before the scope's own kill
          await bestEffortStop('collab', ctx.collab?.stop(), 10_000);
          // the Watcher stops listening, its timers end and its folder watches close, before the rooms it writes to
          ctx.watchers?.stop();
          // stop periodic rooms JSON-vs-SQLite drift comparison, resumable startup import, and agent registry drift schedule
          ctx.agentRegistryShadow?.stopStartupShadowImport();
          ctx.agentRegistryShadow?.stopDriftSchedule();
          ctx.nativeHosts?.persistence?.stopRoomsComparisonSchedule();
          // shared rooms stop admitting too: their queued deliveries become held on the next start, never replayed
          await bestEffortStop('rooms', ctx.rooms?.stop(), 5_000);
          ctx.rooms?.attachSharedSqlite(undefined);
          // the outbox stops admitting first: queued sends are held, never dropped and never burst out on the next start
          const dispatchesStopped = ctx.orchestration.stop();
          void dispatchesStopped.catch(() => undefined);
          try { await ctx.agents.managed?.shutdown({ preserveHosted: Boolean(stopOptions.preserveHosts), deferRuntimeJobsStop: true }); }
          catch (error) { if (!stopOptions.recordUnresolved) throw error; }
          let skipProviderV3SessionIds: ReadonlySet<string> | undefined;
          if (stopOptions.recordUnresolved) {
            // Persist ownership before detaching any still-live managed handle or releasing the data lock.
            const recorded = ctx.agents.managed?.recordUnresolvedQuit();
            if (!recorded) throw new Error('Managed custody authority is unavailable; unresolved Quit refused.');
            skipProviderV3SessionIds = ctx.agents.managed?.unresolvedSessionIds();
            scope.detachRecordedManaged(recorded);
          }
          await dispatchesStopped;
          ctx.orchestration.store.attachSharedSqlite(undefined);
          await ctx.providers.runner.shutdown(!!stopOptions.recordUnresolved);
          await scope.stop();
          await bounded(Promise.allSettled([...pending]), 15_000, 'Requests did not finish; data ownership is retained.');
          // Any final persistence refusal happens while HTTP recovery is still reachable. Detach callbacks
          // before closing the listener so no late native exit can write after this lock is released.
          ctx.agents.managed?.detachForQuit(!!stopOptions.recordUnresolved);
          // Read-only discovery has no managed action. Keep its Windows job usable through scope.stop()
          // and any retry after failed cleanup, including a refused record-and-quit request.
          if (ctx.agents.managed) runtimeJobs.stop();
          // The pool owns the cleanup budget. Never race an active SQLite writer against closing its database.
          await ctx.worktreePoolCoordinator?.stop();
          // Native hosts (Provider V3, SQLite owner, Rust process broker, terminal host, FsWatch) stop ONLY AFTER
          // managed.shutdown(), recordUnresolvedQuit(), and detachForQuit(), so unresolved custody is always recorded
          // before any Provider V3 session is closed.
          await bestEffortStop('native-hosts', ctx.nativeHosts?.stop({
            ...(skipProviderV3SessionIds?.size ? { skipProviderV3SessionIds } : {}),
            ...(stopOptions.preserveHosts ? { preserveHosts: true } : {}),
          }), 15_000);
          await closeHttpServer(server, 1500, opening);
          await release();
        })().catch((err) => { stopPromise = undefined; throw err; });
        return stopPromise;
      },
      quitAndRecordUnresolved(): Promise<void> { return service.stop({ recordUnresolved: true }); },
      restartDetach(): Promise<void> { return service.stop({ preserveHosts: true }); },
    };
    stopOwned = () => service.stop();
    server.on('error', (error) => {
      void service.stop().catch((err) => console.error('[agentic-os] shutdown incomplete:', (err as Error).message));
      options.onError?.(error);
    });
    // the remote door listens from the start only when the owner left it on; a port it cannot take shows in its status
    await door.start();
    // Opt-in WP-2 native hosts (behind LATTICE_NATIVE_HOSTS, OFF by default): start before watchers so enabled
    // hosts are ready on first use. Never throws: any failure degrades cleanly to today's runtime.
    if (ctx.nativeHosts && anyNativeHostEnabled(ctx.nativeHosts.flags)) {
      startedNativeHosts = ctx.nativeHosts;
      await ctx.nativeHosts.start(preparedHost).catch((error) => console.warn(`[native-hosts] startup degraded to fallback: ${(error as Error).message}`));
      preparedHost = undefined;
      if (ctx.rooms.storageBackend === 'sqlite' && ctx.nativeHosts.persistence?.isOpen) {
        ctx.rooms.attachSharedSqlite(() => (ctx.nativeHosts?.persistence?.isOpen ? ctx.nativeHosts.persistence.db : undefined));
      }
      if (ctx.nativeHosts.flags.agentsSqlite && ctx.nativeHosts.persistence?.isOpen) {
        ctx.orchestration.store.attachSharedSqlite(() => (ctx.nativeHosts?.persistence?.isOpen ? ctx.nativeHosts.persistence.db : undefined));
      }
      if (ctx.nativeHosts.flags.shadowDb) {
        scope.run(() => {
          ctx.agentRegistryShadow?.startStartupShadowImport();
          ctx.agentRegistryShadow?.startDriftSchedule();
        });
      }
      if (ctx.nativeHosts.flags.shadowDb && ctx.nativeHosts.persistence?.isOpen) {
        const persistence = ctx.nativeHosts.persistence;
        scope.run(() => {
          void persistence.scheduleRoomsShadowBackup({ skipRoomsJson: ctx.rooms.storageBackend === 'sqlite' });
          persistence.startRoomsComparisonSchedule({
            getSnapshot: () => ctx.rooms.shadowSnapshot(),
            ...(options.roomsCompareIntervalMs !== undefined ? { intervalMs: options.roomsCompareIntervalMs } : {}),
          });
        });
      }
      startedPool = ctx.worktreePoolCoordinator;
      await startedPool?.onStartup().catch((error) => console.warn(`[worktree-pool] startup reconcile failed: ${(error as Error).message}`));
      await ctx.terminals.reattachHostedSessions().catch((error) => console.warn(`[terminal] hosted reattach failed: ${(error as Error).message}`));
      if (ctx.nativeHosts.supervisedRuntimeHost?.reattached) {
        // Checkpoint C1: restore verified session policies first, bind ManagedSessions callbacks & turns
        // before subscribing so buffered callbacks flush cleanly, then reattach any remaining non-managed ops.
        await ctx.nativeHosts.providerV3?.reattachHostedOperations({ sessionsOnly: true }).catch((error) => console.warn(`[provider-v3] hosted session reattach failed: ${(error as Error).message}`));
        const managedReattached = await ctx.agents.managed?.reattachHostedTurns().catch((error) => {
          console.warn(`[managed] hosted turn reattach failed: ${(error as Error).message}`);
          return undefined;
        });
        await ctx.nativeHosts.providerV3?.reattachHostedOperations({
          ...(managedReattached?.handledOperationIds.size ? { skipOperationIds: managedReattached.handledOperationIds } : {}),
        }).catch((error) => console.warn(`[provider-v3] hosted reattach failed: ${(error as Error).message}`));
      } else {
        removeTurnBridgeTokens(config.dataDir);
      }
    } else {
      removeTurnBridgeTokens(config.dataDir);
    }
    // Windows notifications: reminders that came while the app was closed show now; Needs you first learns its list. Its
    // checks run in the service's process scope, so whatever they start ends with the service.
    scope.run(() => ctx.notifications?.start());
    // the Watcher (2026-11-23): it listens to the rooms and issues from now on; its look and folder watches run in a real boot only
    scope.run(() => ctx.watchers?.start());
    // the usage history's background recording rides on the notification center's check; while the Notifications module is
    // off (upgrade plan 5.2) the core keeps it every five minutes on its own timer, a real boot only, so pace and alerts
    // still have their readings when no page is open
    if (!ctx.notifications && options.seedReal !== false && ctx.usageHistory) {
      const history = ctx.usageHistory;
      scope.run(() => { usageTimer = setInterval(() => { try { observeUsage(history, ctx.orchestration.providerUsage().providers); } catch { /* the next tick tries again */ } }, 5 * 60_000); usageTimer.unref(); });
    }
    // a pause that was on when the service last closed is still on: its look carries on (what ends, the heavy-job hold)
    scope.run(() => ctx.pause?.start());
    // Health in one place (upgrade plan 1.7): the checks' slow timer, started in the service's process scope like the
    // timers above. A real boot only: a fixture's service runs a check when it is asked to. The only processes a check
    // starts are version probes, each with a limit of its own that ends it.
    if (options.seedReal !== false) scope.run(() => ctx.health?.start());
    // live usage through each tool's own sign-in (upgrade plan, 2026-11-10): its timer asks only providers the owner turned
    // on, at most every five minutes each, never while paused. A real boot only, like the health timer above.
    if (options.seedReal !== false) scope.run(() => ctx.signInUsage?.start());
    // the computers the owner connected (2026-12-22): each signs in again in the background
    if (options.seedReal !== false) scope.run(() => ctx.machines?.start());
    // what the first send after a start would wait for (the evidence worker, each runtime executable's content hash), made
    // ready in the background a few seconds after start (package G, agents/managed/warm-up.ts): a real boot only, one step
    // at a time, stopped by Pause everything or the service closing; it starts no runtime and talks to no provider
    if (options.seedReal !== false && ctx.agents.managed) scope.run(() => { void warmUp({ config, paused: () => ctx.pause?.holding(), closing: () => stopping }).catch(() => undefined); });
    if (options.seedReal !== false && ctx.agents.managed) {
      const priorProbe = ctx.agents.managed.custody.unresolved().some(record => !!record.openCodeProbe);
      scope.run(() => { void sweepOpenCodeProbeStages(config.dataDir, priorProbe); });
    }
    // direct writes (vault/direct-writes.ts): a Trusted agent's turn an earlier run left open (a crash, a reboot) is compared
    // now and closed, in slices that give the event loop back and within a time limit; with none open, a shadow left behind
    // is deleted. It starts no process, and stops writing when the service stops.
    // When it gives up, System › Health's Vault row says so (DirectVaultWrites.unlisted): that check runs at once.
    void ctx.directWrites?.settleUnfinished().then(() => { if (ctx.directWrites?.unlisted()) void ctx.health?.run('vault').catch(() => undefined); }).catch((error) => console.warn(`[vault] unfinished turns: ${(error as Error).message}`));
    return service;
  } catch (err) {
    await preparedHost?.shutdown().catch(() => undefined);
    // Startup can still fail after warm-up was scheduled. Keep the same ownership order as Quit.
    await startedPool?.stop().catch(() => undefined);
    await startedNativeHosts?.stop().catch(() => undefined);
    await closeHttpServer(server, 1500, opening).catch(() => undefined);
    await scope.stop();
    if (warmingJobs) runtimeJobs.stop();
    await release();
    throw err;
  }
}

/** Bounds a non-custody shutdown hook so a stalled background poller or host stop cannot freeze Quit indefinitely. */
export async function bestEffortStop(label: string, work: Promise<unknown> | undefined, ms = 5_000): Promise<void> {
  if (!work) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work.catch((error) => console.warn(`[shutdown] ${label}: ${(error as Error).message}`)),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          console.warn(`[shutdown] ${label} timed out after ${ms}ms; continuing teardown.`);
          resolve();
        }, ms);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Closes an HTTP listener promptly: drops idle keep-alive sockets immediately, then closes remaining sockets after a bounded grace window. */
function closeHttpServer(server: Server, graceMs: number, opening: ReadonlySet<IncomingMessage['socket']>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const done = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(grace);
      if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(err);
      else resolve();
    };
    const grace = setTimeout(() => {
      server.closeAllConnections?.();
    }, graceMs);
    grace.unref?.();
    server.close(done);
    for (const socket of opening) socket.destroy();
    server.closeIdleConnections?.();
  });
}

/** Whether a socket may open: refused with a status, or admitted (through the door, for one paired device). */
type SocketAdmission = { refuse: 401 | 403 | 503 } | { deviceId?: string };
const REFUSALS: Record<number, string> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 410: 'Gone', 503: 'Service Unavailable' };

/**
 * The sockets one listener (this PC's or the remote door's) takes, each admitted by the same checks (admit): on the local
 * listener the Host must be one of the service's loopback names, the Origin the app's own and the page key held (a page
 * in the Browser panel, any other site or a script is refused); through the remote door, the door's own checks, a paired
 * device and its HTTPS origin. Any other address is refused.
 * - The Terminal panel's live connection (/api/terminals/<id>/socket). It only carries the user's keys, sizes and the
 *   session's output; it creates nothing.
 * - Voice talk's audio socket (/api/voice/calls/<callId>/talk; server/voice/talk/socket.ts), while the Voice talk module
 *   is on, for the page that started the call only.
 */
function upgradeRouter(server: Server, ctx: AppContext, stopping: () => boolean, admit: (req: IncomingMessage) => SocketAdmission): { close: (reason?: string) => void; closeDevice: (deviceId: string) => void } {
  const wss = new WebSocketServer({ noServer: true, maxPayload: 128 * 1024 });
  const alive = new WeakMap<WebSocket, boolean>();
  const devices = new Map<WebSocket, string>();
  const talk = talkSockets({ voice: () => (ctx.modules.on('voice-talk') ? ctx.voice : undefined), stopping });
  // a shared document's live editing socket (package 4E, server/collab/doc-routes/socket.ts), while collaboration is on
  const docs = docSockets({ engine: () => liveEngine(ctx), approvalToken: () => ctx.orchestration.approvalToken, stopping });
  server.on('upgrade', (req, socket, head) => {
    const refuse = (code: number) => {
      socket.write(`HTTP/1.1 ${code} ${REFUSALS[code] ?? 'Refused'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
      socket.destroy();
    };
    const call = talk.callOf(req.url);
    const doc = call ? undefined : docs.targetOf(req.url);
    const m = call || doc ? null : /^\/api\/terminals\/([A-Za-z0-9_-]{1,80})\/socket$/.exec((req.url ?? '').split('?')[0] ?? '');
    if (!call && !doc && !m) return refuse(404);
    const admitted = admit(req);
    if ('refuse' in admitted) return refuse(admitted.refuse);
    if (stopping()) return refuse(503);
    if (call) return talk.upgrade(req, socket, head, call, admitted, refuse);
    if (doc) return docs.upgrade(req, socket, head, doc, admitted, refuse);
    const id = m![1]!;
    wss.handleUpgrade(req, socket, head, (ws) => {
      const clientId = randomBytes(6).toString('hex');
      if (admitted.deviceId) devices.set(ws, admitted.deviceId);
      alive.set(ws, true);
      ws.on('pong', () => alive.set(ws, true));
      ctx.terminals.attach(id, {
        id: clientId,
        send: (msg) => {
          if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
        },
        // what the socket still holds unsent: past the manager's bound the view is repainted instead (Herdr H5)
        buffered: () => ws.bufferedAmount,
      });
      ws.on('message', (raw) => {
        let msg: { t?: unknown; d?: unknown; cols?: unknown; rows?: unknown };
        try {
          msg = JSON.parse(String(raw));
        } catch {
          return;
        }
        if (msg.t === 'in' && typeof msg.d === 'string') ctx.terminals.input(id, clientId, msg.d);
        else if (msg.t === 'resize' && typeof msg.cols === 'number' && typeof msg.rows === 'number') ctx.terminals.resize(id, clientId, msg.cols, msg.rows);
        else if (msg.t === 'focus') ctx.terminals.focus(id, clientId);
      });
      ws.on('close', () => {
        devices.delete(ws);
        ctx.terminals.detach(id, clientId);
      });
      ws.on('error', () => ctx.terminals.detach(id, clientId));
    });
  });
  const beat = setInterval(() => {
    for (const ws of wss.clients) {
      if (alive.get(ws) === false) {
        ws.terminate();
        continue;
      }
      alive.set(ws, false);
      ws.ping();
    }
  }, 30_000);
  beat.unref();
  return {
    close: (reason = 'Lattice Aspect is shutting down.') => {
      clearInterval(beat);
      for (const ws of wss.clients) ws.close(1001, reason);
      wss.close();
      talk.close(reason);
      docs.close(reason);
    },
    closeDevice: (deviceId) => {
      for (const [ws, owner] of devices) if (owner === deviceId) ws.close(1008, 'This device was revoked.');
      talk.closeDevice(deviceId);
      docs.closeDevice(deviceId);
    },
  };
}

/**
 * The remote door's listener (the owner, 2026-10-22; docs/REMOTE-COMPANION.md): a second HTTP server, also on 127.0.0.1, that
 * only Tailscale Serve forwards to. It listens only while the switch in remote.json is on, and opens and closes as the
 * switch changes. A port it cannot take is shown in the door's status; the service carries on without it. Terminal and
 * talk sockets through it pass the door's checks, a paired device and the door's own origin, then attach as usual; a
 * revoked device's sockets and live streams close, and its call ends.
 */
function remoteDoor(ctx: AppContext, remote: RemoteAccess, config: AppConfig, requests: ReturnType<typeof getRequestListener>, stopping: () => boolean) {
  const port = config.remotePort;
  let server: Server | undefined;
  let sockets: ReturnType<typeof upgradeRouter> | undefined;
  let queue = Promise.resolve();
  const header = (req: IncomingMessage, name: string) => {
    const value = req.headers[name];
    return typeof value === 'string' ? value : undefined;
  };
  const admit = (req: IncomingMessage): SocketAdmission => {
    const a = remote.admit({ host: req.headers.host, proto: header(req, 'x-forwarded-proto'), login: header(req, 'tailscale-user-login'), cookie: req.headers.cookie, from: header(req, 'x-forwarded-for') });
    if (!a.ok) return { refuse: a.status };
    if (!a.device) return { refuse: 401 };
    if (req.headers.origin !== a.origin) return { refuse: 403 };
    remote.seen(a.device);
    return { deviceId: a.device.id };
  };
  const open = async () => {
    if (server || stopping() || !remote.enabled) return;
    if (!Number.isInteger(port) || port < 1 || port > 65535 || port === config.port || port === config.clientDevPort) {
      remote.listener = { port, listening: false, error: `Port ${port} cannot be used for the remote door. Set AGENTIC_OS_REMOTE_PORT to a free port.` };
      return;
    }
    const s = createServer();
    s.on('request', requests);
    const ws = upgradeRouter(s, ctx, stopping, admit);
    try {
      await new Promise<void>((resolve, reject) => {
        s.once('error', reject);
        s.listen(port, config.host, () => {
          s.removeListener('error', reject);
          resolve();
        });
      });
    } catch (err) {
      ws.close();
      const error = (err as NodeJS.ErrnoException).code === 'EADDRINUSE' ? `Port ${port} is in use by another program.` : (err as Error).message;
      remote.listener = { port, listening: false, error };
      remote.noteListener(error);
      return;
    }
    s.on('error', (err) => {
      remote.listener = { port, listening: false, error: err.message };
      void run(() => close());
    });
    server = s;
    sockets = ws;
    remote.listener = { port, listening: true };
  };
  const close = async (reason = 'Remote access was turned off.') => {
    const s = server;
    sockets?.close(reason);
    server = undefined;
    sockets = undefined;
    if (!s) return;
    if (remote.listener.listening) remote.listener = { port, listening: false };
    // an answer already on its way (turning the door off from a paired device) gets a moment to finish
    await new Promise<void>((resolve) => {
      const late = setTimeout(() => s.closeAllConnections(), 1000);
      s.close(() => {
        clearTimeout(late);
        resolve();
      });
      s.closeIdleConnections();
    });
  };
  const run = (step: () => Promise<void>) => (queue = queue.then(step).catch((err) => console.error('[agentic-os] remote door:', (err as Error).message)));
  remote.hooks = {
    switched: (on) => {
      // a call a paired device started ends with the door
      if (!on) ctx.voice?.deviceRevoked();
      void run(on ? open : () => close());
    },
    revoked: (deviceId) => {
      sockets?.closeDevice(deviceId);
      closeDeviceStreams(ctx, deviceId);
      ctx.voice?.deviceRevoked(deviceId);
    },
  };
  return {
    start: () => run(open),
    stop: () => {
      remote.hooks = {};
      return run(() => close('Lattice Aspect is shutting down.'));
    },
  };
}
