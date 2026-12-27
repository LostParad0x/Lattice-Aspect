import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../../agents/managed/contract.js';
import { createApp as createRealServerApp, createContext, type AppContext } from '../../app.js';
import { gitExecutable } from '../../lib/git-safety.js';
import { Backend } from '../../mcp-gateway/backend.js';
import type { ToolName } from '../../mcp-gateway/contracts.js';
import { Credentials, hashToken, TurnCap, type AuditRecord, type Registry } from '../../mcp-gateway/security.js';
import { startGateway } from '../../mcp-gateway/server.js';
import { DEFAULT_NATIVE_HOST_FLAGS, readNativeHostFlags } from '../../native-hosts/flags.js';
import { deliveryKey, deliveryKeyFile } from '../../platform/mcp-inbox.js';
import { standInAgentPlaces, submitLikeARuntime, testConfig, waitFor } from '../../__tests__/helpers.js';
import {
  ensureExternalMcpPrincipalAgent,
  toPersistentAgentId,
  type ExternalWakeNotification,
} from './live-bridges.js';
import type { OrchestrationV2Facade } from './service-facade.js';

/**
 * BB-2 / R11c Production Scoped Loopback v2 MCP Gateway C2 Acceptance Proof.
 *
 * Mounts the REAL server app (`createContext` + `createApp` + real `/api/platform/mcp/*` routes +
 * real `NativeHostsManager` + real `ManagedSessions` + real `WorktreeService` + real `RoomService` +
 * real `TrustService` + real `PauseControl`) AND the REAL loopback-only MCP gateway (`startGateway`
 * on `127.0.0.1:0` with `Credentials` + `Backend` + `TurnCap` + `@modelcontextprotocol/sdk` `Client`),
 * with ZERO bespoke hand-built orchestration backend, ZERO fixture `provisionScopedWorker` stubs,
 * ZERO LAN/WAN exposure, and `orchestrationV2` kept OFF by default.
 */

class StandInProviderAdapter implements RuntimeAdapter {
  readonly id = 'bb2-stand-in-provider';
  readonly calls: Array<{
    readonly spec: RuntimeSpec;
    readonly sink: RuntimeSink;
    readonly finish: (result: Awaited<RuntimeHandle['done']>) => void;
    reply: (text: string) => void;
  }> = [];

  models = async () => [{ id: 'standin-mcp-model', label: 'Stand-in MCP Model', efforts: ['high'], images: false }];

  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    let finish!: (result: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((resolve) => {
      finish = resolve;
    });
    let ackResolve!: () => void;
    const acknowledged = new Promise<void>((resolve) => {
      ackResolve = resolve;
    });
    this.calls.push({
      spec,
      sink,
      finish,
      reply: (text: string) => {
        void acknowledged.then(() => {
          sink.event({ kind: 'text', text });
          finish({ state: 'finished' });
        });
      },
    });
    queueMicrotask(() => {
      sink.binding(spec.nativeId ?? `native-${spec.osId}`, {
        requested: spec.config.policy,
        version: 'bb2-stand-in/1',
        runtime: {},
        enforcement: ['stand-in fixture only'],
        limitations: ['not a real provider'],
        observedAt: new Date().toISOString(),
        verified: 'fixture-tested',
      });
      void submitLikeARuntime(
        sink,
        (error) => finish({ state: 'failed', error }),
        () => {
          sink.acknowledged(`work-${spec.actionId}`);
          ackResolve();
        },
      );
    });
    return {
      generation: spec.generation ?? randomUUID(),
      done,
      cleanupCause: () => 'cooperative' as const,
      interrupt: async () => {
        finish({ state: 'interrupted' });
        return 'stand-in interrupt receipt';
      },
      close: async () => {
        finish({ state: 'unknown' });
      },
    };
  }
}

const cleanups: Array<() => Promise<unknown>> = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    try {
      await cleanups.pop()!();
    } catch {
      // Best-effort teardown of ephemeral loopback listeners, contexts, and SQLite handles.
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
  vi.restoreAllMocks();
});

async function allocateLoopbackPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

function initDisposableGitRepo(repoDir: string): void {
  const git = gitExecutable();
  if (!git) {
    throw new Error('git executable not found on PATH for disposable test repository.');
  }
  fs.mkdirSync(repoDir, { recursive: true });
  const runGit = (args: string[]) =>
    execFileSync(git, ['-c', 'core.autocrlf=false', '-c', 'core.safecrlf=false', ...args], {
      cwd: repoDir,
      stdio: 'pipe',
      windowsHide: true,
    });
  runGit(['init']);
  runGit(['config', 'user.name', 'Lattice MCP Test']);
  runGit(['config', 'user.email', 'test@localhost']);
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Disposable MCP Project\n', 'utf8');
  runGit(['add', '.']);
  runGit(['commit', '-m', 'initial commit']);
}

interface RealAppGatewayHarness {
  readonly ctx: AppContext;
  readonly repoDir: string;
  readonly facade: OrchestrationV2Facade;
  readonly gatewayUrl: string;
  readonly backendPort: number;
  readonly teamId: string;
  readonly legacyTeamId: string;
  readonly extAgentId: string;
  readonly existingSessionId: string;
  readonly client: Client;
  readonly novaClient: Client;
  readonly limitedClient: Client;
  readonly registryFile: string;
  readonly registry: Registry;
  readonly clientToken: string;
  readonly audits: AuditRecord[];
  readonly notifications: ExternalWakeNotification[];
  readonly standIn: StandInProviderAdapter;
  setNotifyOnline: (online: boolean) => void;
}

async function createRealAppGatewayHarness(
  options: {
    readonly turnCapLimit?: number;
    readonly orchestrationV2?: boolean;
    readonly requestTimeoutMs?: number;
  } = {},
): Promise<RealAppGatewayHarness> {
  const backendPort = await allocateLoopbackPort();
  const { config, root } = testConfig();
  tempDirs.push(root);
  config.port = backendPort;
  const repoDir = path.join(root, 'repo-alpha');
  initDisposableGitRepo(repoDir);
  config.roots = Array.from(new Set([...config.roots, repoDir]));

  const orchestrationV2 = options.orchestrationV2 ?? true;
  const ctx = createContext(config, {
    seedReal: false,
    nativeHostFlags: {
      orchestrationV2,
      shadowDb: orchestrationV2,
    },
  });
  standInAgentPlaces(ctx);

  const standIn = new StandInProviderAdapter();
  const managedInternal = ctx.agents.managed as unknown as {
    deps: { adapters?: Record<string, RuntimeAdapter>; checkWriter?: () => Promise<undefined> };
  };
  managedInternal.deps.adapters = {
    ...(managedInternal.deps.adapters ?? {}),
    codex: standIn,
    claude: standIn,
  };
  managedInternal.deps.checkWriter = async () => undefined;

  ctx.store.state.projects.push({
    id: 'alpha',
    name: 'Alpha Repo',
    rootPath: repoDir,
    archived: false,
  } as never);

  await ctx.nativeHosts!.start();

  cleanups.push(async () => {
    await ctx.rooms?.stop();
    await ctx.orchestration.stop();
    await ctx.agents.managed?.shutdown();
    await ctx.nativeHosts?.stop();
    await ctx.providers.runner.shutdown();
  });

  // Seed one pre-existing managed session (for R11a anti-implicit-reuse proof) and a team member for real teams.
  const existingSession = ctx.agents.managed!.create({
    idempotencyKey: 'bb2-preexisting-agent-1',
    provider: 'codex',
    title: 'Pre-Existing Agent',
    projectId: 'alpha',
    config: {
      model: 'standin-mcp-model',
      role: 'review',
      policy: 'review',
      access: 'restricted',
      network: 'off',
      trustRuntime: true,
    },
  });

  // Create REAL Aura-led team for v2 orchestration binding.
  const v2TeamSnap = ctx.rooms.teams.create({
    idempotencyKey: 'bb2-aura-v2-team',
    name: 'Aura V2 Swarm Team',
    objective: 'Real-app v2 MCP orchestration proof',
    projectId: 'alpha',
    participants: [{ sessionId: existingSession.id, handle: 'observer', role: 'Observer' }],
    isolation: 'shared',
    createdBy: 'owner',
    createdVia: 'aura',
  });
  ctx.rooms.teams.setExternalOrchestrator(v2TeamSnap.team.id, { key: 'bb2-aura-lead', agent: 'aura' });

  // Create REAL legacy Aura-led team NOT bound to any v2 run (to prove legacy/v1 path stays 100% untouched).
  const legacyTeamSnap = ctx.rooms.teams.create({
    idempotencyKey: 'bb2-aura-legacy-team',
    name: 'Aura Legacy Team',
    objective: 'Legacy TeamService preservation proof',
    projectId: 'alpha',
    participants: [{ sessionId: existingSession.id, handle: 'legacy-obs', role: 'Observer' }],
    isolation: 'shared',
    createdBy: 'owner',
    createdVia: 'aura',
  });
  ctx.rooms.teams.setExternalOrchestrator(legacyTeamSnap.team.id, { key: 'bb2-aura-legacy-lead', agent: 'aura' });

  // Register Aura as a production `notification_only` external MCP principal when orchestrationV2 is enabled.
  const facade = ctx.nativeHosts!.orchestrationV2!;
  const notifications: ExternalWakeNotification[] = [];
  let notifyOnline = true;
  let extAgentId = 'agent_ext_aura';
  if (facade) {
    extAgentId = ensureExternalMcpPrincipalAgent({
      db: facade.db,
      wakeNegotiator: facade.wakeNegotiator,
      principalId: 'aura',
      displayName: 'Aura (External MCP)',
      mode: 'notification_only',
      maxBatchBytes: 2048,
    });
    const unsub = ctx.nativeHosts!.registerExternalWakeHandler(extAgentId, (notice) => {
      if (!notifyOnline) {
        return { delivered: false, detail: 'External client callback offline' };
      }
      notifications.push(notice);
      return { delivered: true, detail: 'Loopback notification delivered' };
    });
    cleanups.push(async () => unsub());
  }

  // Mount the REAL server Hono app on `127.0.0.1:<backendPort>`.
  const serverApp = createRealServerApp(ctx);
  deliveryKey(config.dataDir);
  const backendServer = serve({ fetch: serverApp.fetch, hostname: '127.0.0.1', port: backendPort });
  if (!backendServer.listening) {
    await new Promise<void>((resolve) => backendServer.once('listening', resolve));
  }
  cleanups.push(
    () =>
      new Promise<void>((resolve, reject) => {
        backendServer.close((err) => (err ? reject(err) : resolve()));
        backendServer.closeAllConnections();
      }),
  );

  // Start the REAL loopback-only MCP gateway (`startGateway` on 127.0.0.1:0, zero changes to v1 gateway!).
  const clientToken = `aos_mcp_${randomBytes(32).toString('base64url')}`;
  const novaToken = `aos_mcp_${randomBytes(32).toString('base64url')}`;
  const limitedToken = `aos_mcp_${randomBytes(32).toString('base64url')}`;
  const registryFile = path.join(root, 'clients.json');
  const registry: Registry = {
    version: 1,
    clients: [
      {
        id: 'aura',
        tokenHash: hashToken(clientToken),
        scopes: ['orchestrate', 'send_message', 'list_teams'] as ToolName[],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      {
        id: 'nova',
        tokenHash: hashToken(novaToken),
        scopes: ['orchestrate', 'send_message', 'list_teams'] as ToolName[],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      {
        id: 'limited',
        tokenHash: hashToken(limitedToken),
        scopes: ['get_system_status'] as ToolName[],
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    ],
  };
  fs.writeFileSync(registryFile, JSON.stringify(registry));

  const audits: AuditRecord[] = [];
  const credentials = new Credentials(registryFile);
  const backend = new Backend(`http://127.0.0.1:${backendPort}`, undefined, 25_000, deliveryKeyFile(config.dataDir));
  const turnCap = new TurnCap(options.turnCapLimit ?? 2);
  const gateway = await startGateway({
    port: 0,
    credentials,
    backend,
    turnCap,
    requestTimeoutMs: options.requestTimeoutMs ?? 25_000,
    audit: (record) => audits.push(record),
  });
  cleanups.push(gateway.close);

  const connectClient = async (name: string, token: string): Promise<Client> => {
    const cli = new Client({ name, version: '1.0.0' });
    await cli.connect(
      new StreamableHTTPClientTransport(new URL(gateway.url), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      }),
    );
    cleanups.push(() => cli.close());
    return cli;
  };

  const client = await connectClient('bb2-aura-client', clientToken);
  const novaClient = await connectClient('bb2-nova-client', novaToken);
  const limitedClient = await connectClient('bb2-limited-client', limitedToken);

  return {
    ctx,
    repoDir,
    facade,
    gatewayUrl: gateway.url,
    backendPort,
    teamId: v2TeamSnap.team.id,
    legacyTeamId: legacyTeamSnap.team.id,
    extAgentId,
    existingSessionId: existingSession.id,
    client,
    novaClient,
    limitedClient,
    registryFile,
    registry,
    clientToken,
    audits,
    notifications,
    standIn,
    setNotifyOnline: (online: boolean) => {
      notifyOnline = online;
    },
  };
}

function structuredData(toolResult: unknown): Record<string, unknown> {
  return (toolResult as { structuredContent: { data: Record<string, unknown> } }).structuredContent.data;
}

describe('BB-2 / R11c — Real-App Scoped Loopback v2 MCP Gateway C2 Proof', () => {
  it('routes v2 dispatch_task / check_updates / ack_updates through the real mounted app + production provisioner + notification_only wake route while keeping loopback guards and orchestrationV2 default OFF in v1', async () => {
    // orchestration v2 stays OFF by default in v1; since 2026-12-10 (the owner) it is ON by default in v2, Voice-to-Swarm still off.
    expect(DEFAULT_NATIVE_HOST_FLAGS.orchestrationV2).toBe(false);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v1' }).orchestrationV2).toBe(false);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' }).orchestrationV2).toBe(true);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' }).voiceSwarm).toBe(false);

    const h = await createRealAppGatewayHarness();

    // Independent transport assertions: strictly loopback-only (`127.0.0.1`) and rejects Origin / forwarding / Tailscale headers!
    const parsedUrl = new URL(h.gatewayUrl);
    expect(parsedUrl.hostname).toBe('127.0.0.1');

    const badOrigin = await fetch(h.gatewayUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.clientToken}`,
        origin: 'https://evil.example',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    expect(badOrigin.status).toBe(403);

    const badForward = await fetch(h.gatewayUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.clientToken}`,
        'x-forwarded-for': '203.0.113.42',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    expect(badForward.status).toBe(403);

    const badTailscale = await fetch(h.gatewayUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.clientToken}`,
        'tailscale-user-login': 'someone@example.com',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'ping' }),
    });
    expect(badTailscale.status).toBe(403);

    // Create a v2 run bound to the real Aura-led team with mandatory scoped RunGrant.
    const run = h.facade.runs.createRun({
      title: 'BB-2 Real-App External Client Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: h.extAgentId,
      initialStatus: 'pending',
    });
    h.facade.bindRunToTeam(run.id, h.teamId);
    h.facade.authorizeRunGrant(run.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates', 'ack_updates'],
      allowedRepos: ['repo:alpha'],
      maxAgents: 3,
      maxDispatches: 3,
      maxWakes: 3,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    h.facade.startRun(run.id);

    const task1 = h.facade.runs.createTask({
      runId: run.id,
      projectId: 'proj_alpha',
      title: 'Implement volumetric fog pass',
      description: 'Scoped worker task triggered through real mounted app + loopback MCP gateway',
    });

    // External MCP client dispatches task1 through real gateway -> real `/api/platform/mcp/orchestrate` -> real production provisioner!
    const dispatchCall = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'dispatch_task',
        args: { run_id: run.id, task_id: task1.id, repo_key: 'repo:alpha' },
        request_id: 'r11c-disp-0001',
      },
    });
    expect(dispatchCall.isError, JSON.stringify(dispatchCall)).toBeFalsy();
    const dispatchEnvelope = structuredData(dispatchCall);
    expect(dispatchEnvelope.refused).toBe(false);
    const dispatchPayload = JSON.parse(String(dispatchEnvelope.result)) as {
      dispatchId: string;
      managedSessionId: string;
      lifecycleKind: string;
      worktreePath: string;
      actionId: string;
    };
    expect(dispatchPayload.lifecycleKind).toBe('scoped_worker');
    expect(fs.existsSync(path.join(dispatchPayload.worktreePath, '.git'))).toBe(true);
    expect(h.notifications).toHaveLength(0);

    // Retry with exact same request_id replays idempotently without provisioning or dispatching a second turn!
    const dispatchReplay = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'dispatch_task',
        args: { run_id: run.id, task_id: task1.id, repo_key: 'repo:alpha' },
        request_id: 'r11c-disp-0001',
      },
    });
    expect(dispatchReplay.isError).toBeFalsy();
    expect(structuredData(dispatchReplay).replayed).toBe(true);
    expect(JSON.parse(String(structuredData(dispatchReplay).result)).dispatchId).toBe(dispatchPayload.dispatchId);

    // Stand-in provider completes worker turn -> production notification-only wake route emits metadata-only notice!
    const workerTurn = await waitFor(() => h.standIn.calls.find((c) => c.spec.osId === dispatchPayload.managedSessionId));
    workerTurn.reply('Fog pass compiled cleanly; Bearer tok-should-not-leak-999999999 verified');
    await waitFor(() => (h.notifications.length === 1 ? true : undefined));

    const notice = h.notifications[0]!;
    expect(notice).toMatchObject({
      agentId: h.extAgentId,
      kind: 'worker_done',
      runId: run.id,
      taskId: task1.id,
      dispatchId: dispatchPayload.dispatchId,
      mode: 'notification_only',
    });
    expect(JSON.stringify(notice)).not.toContain('Fog pass compiled cleanly');
    expect(JSON.stringify(notice)).not.toContain('tok-should-not-leak');
    expect(h.facade.mailbox.getMessage(notice.mailboxMessageId)?.status).toBe('pending');

    // External client pulls redacted summary via `check_updates` through real gateway + real app!
    const checkCall = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'check_updates',
        args: { run_id: run.id },
        request_id: 'r11c-check-0001',
      },
    });
    expect(checkCall.isError).toBeFalsy();
    const checkData = structuredData(checkCall);
    expect(checkData.refused).toBe(false);
    expect(typeof checkData.cursor).toBe('number');
    const parsedCheck = JSON.parse(String(checkData.result)) as {
      messages: Array<{ id: string; kind: string; taskId: string; dispatchId: string; payload: { summary: string } }>;
      wakeStatus: { mode: string; strategy: string; autoWakeSupported: boolean; requiresPullCatchUp: boolean; pendingCount: number };
    };
    expect(parsedCheck.messages).toHaveLength(1);
    expect(parsedCheck.messages[0]).toMatchObject({
      id: notice.mailboxMessageId,
      kind: 'worker_done',
      taskId: task1.id,
      dispatchId: dispatchPayload.dispatchId,
    });
    expect(parsedCheck.messages[0]!.payload.summary).toContain('Fog pass compiled cleanly');
    expect(parsedCheck.messages[0]!.payload.summary).not.toContain('tok-should-not-leak');
    expect(parsedCheck.wakeStatus).toMatchObject({
      mode: 'notification_only',
      strategy: 'notify_only',
      autoWakeSupported: false,
      requiresPullCatchUp: true,
      pendingCount: 1,
    });

    // External client acknowledges updates via `ack_updates` -> queue drains cleanly!
    const ackCall = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'ack_updates',
        args: { run_id: run.id, message_ids: [notice.mailboxMessageId] },
        request_id: 'r11c-ack-0001',
      },
    });
    expect(structuredData(ackCall).refused).toBe(false);
    expect(JSON.parse(String(structuredData(ackCall).result))).toEqual({
      acknowledgedIds: [notice.mailboxMessageId],
      alreadyAcknowledgedIds: [],
    });

    const checkAfterAck = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'check_updates',
        args: { run_id: run.id },
        request_id: 'r11c-check-0002',
      },
    });
    const parsedAfterAck = JSON.parse(String(structuredData(checkAfterAck).result)) as {
      messages: unknown[];
      wakeStatus: { pendingCount: number };
    };
    expect(parsedAfterAck.messages).toEqual([]);
    expect(parsedAfterAck.wakeStatus.pendingCount).toBe(0);
  }, 60_000);

  it('preserves legacy v1 externalAnswer untouched on non-v2 teams and when orchestrationV2 is OFF, and enforces principal/team ownership, TurnCap, Pause Everything, TrustService off, and credential revocation', async () => {
    // 0. When orchestrationV2 is OFF, legacy `externalAnswer` runs 100% untouched.
    const legacyOnly = await createRealAppGatewayHarness({ orchestrationV2: false });
    const legacyOffRes = await legacyOnly.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: legacyOnly.legacyTeamId, action: 'team_status', request_id: 'legacy-off-0001' },
    });
    expect(legacyOffRes.isError).toBeFalsy();
    expect(structuredData(legacyOffRes).refused).toBe(false);
    expect(String(structuredData(legacyOffRes).result)).toContain('@legacy-obs');

    const h = await createRealAppGatewayHarness({ turnCapLimit: 2 });

    // 1. Even with orchestrationV2 ON, a team NOT bound to a v2 run stays 100% on legacy `externalAnswer`.
    const legacyOnRes = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.legacyTeamId, action: 'team_status', request_id: 'legacy-on-0001' },
    });
    expect(legacyOnRes.isError).toBeFalsy();
    expect(structuredData(legacyOnRes).refused).toBe(false);
    expect(String(structuredData(legacyOnRes).result)).toContain('@legacy-obs');

    // 2. Unauthorized client (`limited`) is refused fail-closed at gateway; spoofed `from` rejected by schema.
    const limitedTools = (await h.limitedClient.listTools()).tools.map((t) => t.name);
    expect(limitedTools).not.toContain('orchestrate');
    expect(limitedTools).not.toContain('send_message');
    expect((await h.limitedClient.callTool({ name: 'orchestrate', arguments: { team_id: h.teamId, action: 'check_updates' } })).isError).toBe(true);
    expect((await h.limitedClient.callTool({ name: 'send_message', arguments: { team_id: h.teamId, text: 'Unauthorized' } })).isError).toBe(true);
    expect(
      (await h.client.callTool({ name: 'orchestrate', arguments: { team_id: h.teamId, action: 'check_updates', from: 'owner' } })).isError,
    ).toBe(true);

    // 3. Real `send_message` TurnCap (limit=2) enforced fail-closed; retry replays idempotently without burning a turn!
    const s1 = await h.client.callTool({ name: 'send_message', arguments: { team_id: h.legacyTeamId, text: 'Turn 1', request_id: 'r11c-send-0001' } });
    expect(s1.isError, JSON.stringify(s1)).toBeFalsy();
    const s1Replay = await h.client.callTool({ name: 'send_message', arguments: { team_id: h.legacyTeamId, text: 'Turn 1', request_id: 'r11c-send-0001' } });
    expect(s1Replay.isError).toBeFalsy();
    expect(structuredData(s1Replay).replayed).toBe(true);
    const s2 = await h.client.callTool({ name: 'send_message', arguments: { team_id: h.legacyTeamId, text: 'Turn 2', request_id: 'r11c-send-0002' } });
    expect(s2.isError).toBeFalsy();
    const s3 = await h.client.callTool({ name: 'send_message', arguments: { team_id: h.legacyTeamId, text: 'Turn 3 over cap', request_id: 'r11c-send-0003' } });
    expect(s3.isError).toBe(true);
    expect(JSON.stringify(s3.content)).toContain('TURN_CAP_REACHED');

    // Settle any turns started by `send_message` on the legacy team so standIn count stays clean.
    for (const c of h.standIn.calls) c.reply('Ack');
    const callsBeforeV2 = h.standIn.calls.length;

    // 4. Principal & team ownership enforcement: `nova` cannot act on `aura`'s v2-bound run/team, and `aura` cannot target unbound team!
    const run = h.facade.runs.createRun({
      title: 'BB-2 Ownership & Pause Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: h.extAgentId,
      initialStatus: 'running',
    });
    h.facade.bindRunToTeam(run.id, h.teamId);
    const t1 = h.facade.runs.createTask({ runId: run.id, projectId: 'proj_alpha', title: 'Task 1', description: 'Scoped work' });
    h.facade.authorizeRunGrant(run.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates'],
      allowedRepos: ['repo:alpha'],
      maxDispatches: 2,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const wrongPrincipal = await h.novaClient.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.teamId, action: 'check_updates', args: { run_id: run.id }, request_id: 'nova-wrong-0001' },
    });
    expect(structuredData(wrongPrincipal).refused).toBe(true);
    expect(String(structuredData(wrongPrincipal).result)).toContain('FORBIDDEN');

    const wrongTeam = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.legacyTeamId, action: 'check_updates', args: { run_id: run.id }, request_id: 'aura-wrong-team1' },
    });
    expect(structuredData(wrongTeam).refused).toBe(true);
    expect(String(structuredData(wrongTeam).result)).toContain('not bound to team');

    // 5. Real PauseControl (`ctx.pause.setLevel('hold', 'owner')`) refuses `dispatch_task` with PAUSED and 0 worker turns!
    await h.ctx.pause.setLevel('hold', 'owner');
    const pausedRes = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.teamId, action: 'dispatch_task', args: { run_id: run.id, task_id: t1.id, repo_key: 'repo:alpha' }, request_id: 'pause-disp-0001' },
    });
    expect(pausedRes.isError).toBe(true);
    expect(JSON.stringify(pausedRes.content)).toContain('PAUSED');
    expect(h.standIn.calls.length).toBe(callsBeforeV2);
    await h.ctx.pause.setLevel('off', 'owner');

    // 6. Real TrustService (`setAssistantLevel({ kind: 'user' }, 'aura', 'off')`) refuses `orchestrate` with TURNED_OFF!
    h.ctx.trust.setAssistantLevel({ kind: 'user' }, 'aura', 'off');
    const offRes = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.teamId, action: 'check_updates', args: { run_id: run.id }, request_id: 'off-check-0001' },
    });
    expect(offRes.isError).toBe(true);
    expect(JSON.stringify(offRes.content)).toContain('TURNED_OFF');
    h.ctx.trust.setAssistantLevel({ kind: 'user' }, 'aura', 'act');

    // 7. Revoking MCP bearer credential in `clients.json` immediately returns 401 at gateway!
    h.registry.clients[0]!.revokedAt = new Date().toISOString();
    fs.writeFileSync(h.registryFile, JSON.stringify(h.registry));
    const afterRevoke = await fetch(h.gatewayUrl, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.clientToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'ping' }),
    });
    expect(afterRevoke.status).toBe(401);
  });

  it('enforces explicit scoped RunGrant (grantless, allowedTools, allowedRepos, R11a anti-implicit-reuse, maxDispatches cap, expiry, and revocation) fail-closed through real app & loopback MCP', async () => {
    const h = await createRealAppGatewayHarness();

    const run = h.facade.runs.createRun({
      title: 'BB-2 Scoped Grant Enforcement Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: h.extAgentId,
      initialStatus: 'running',
    });
    h.facade.bindRunToTeam(run.id, h.teamId);
    const t1 = h.facade.runs.createTask({ runId: run.id, projectId: 'proj_alpha', title: 'Task 1', description: 'Scoped work' });
    const t2 = h.facade.runs.createTask({ runId: run.id, projectId: 'proj_alpha', title: 'Task 2', description: 'Over dispatch cap' });

    // Grantless run refused fail-closed.
    const noGrantRes = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.teamId, action: 'dispatch_task', args: { run_id: run.id, task_id: t1.id, repo_key: 'repo:alpha' }, request_id: 'grant-none-0001' },
    });
    expect(structuredData(noGrantRes).refused).toBe(true);
    expect(String(structuredData(noGrantRes).result)).toContain('AUTHORITY_DENIED');
    expect(h.standIn.calls).toHaveLength(0);

    // Authorize scoped RunGrant with allowedTools, allowedRepos, maxDispatches=1, expiry.
    h.facade.authorizeRunGrant(run.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates'],
      allowedRepos: ['repo:alpha'],
      maxDispatches: 1,
      maxAgents: 2,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });

    // Out-of-scope repo refused fail-closed!
    const badRepo = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.teamId, action: 'dispatch_task', args: { run_id: run.id, task_id: t1.id, repo_key: 'repo:forbidden' }, request_id: 'grant-badrepo-1' },
    });
    expect(structuredData(badRepo).refused).toBe(true);
    expect(String(structuredData(badRepo).result)).toContain('AUTHORITY_DENIED');

    // Out-of-scope tool (`ack_updates` not in allowedTools) refused fail-closed!
    const badTool = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.teamId, action: 'ack_updates', args: { run_id: run.id, message_ids: [] }, request_id: 'grant-badtool-1' },
    });
    expect(structuredData(badTool).refused).toBe(true);
    expect(String(structuredData(badTool).result)).toContain('outside the authorized grant scope');

    // Implicit existing-agent reuse refused fail-closed even over MCP!
    const existingId = toPersistentAgentId(h.existingSessionId);
    const implicitReuse = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.teamId, action: 'dispatch_task', args: { run_id: run.id, task_id: t1.id, agent_id: existingId, repo_key: 'repo:alpha' }, request_id: 'grant-reuse-001' },
    });
    expect(structuredData(implicitReuse).refused).toBe(true);
    expect(String(structuredData(implicitReuse).result)).toContain('AUTHORITY_DENIED');
    expect(h.standIn.calls).toHaveLength(0);

    // Valid scoped dispatch succeeds (1 of maxDispatches=1), then 2nd dispatch fails closed on cap!
    const okDispatch = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.teamId, action: 'dispatch_task', args: { run_id: run.id, task_id: t1.id, repo_key: 'repo:alpha' }, request_id: 'grant-okdisp-01' },
    });
    expect(structuredData(okDispatch).refused).toBe(false);
    const turn1 = await waitFor(() => h.standIn.calls[0]);
    turn1.reply('Done 1');

    const overCap = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.teamId, action: 'dispatch_task', args: { run_id: run.id, task_id: t2.id, repo_key: 'repo:alpha' }, request_id: 'grant-overcap-1' },
    });
    expect(structuredData(overCap).refused).toBe(true);
    expect(String(structuredData(overCap).result)).toContain('AUTHORITY_DENIED');
    expect(h.standIn.calls).toHaveLength(1);

    // Expired grant refuses check_updates fail-closed!
    h.facade.authorizeRunGrant(
      run.id,
      {
        authorizedBy: 'owner',
        allowedTools: ['dispatch_task', 'check_updates'],
        allowedRepos: ['repo:alpha'],
        maxDispatches: 1,
        expiresAt: new Date(Date.now() - 5_000).toISOString(),
      },
      { nowMs: Date.now() - 120_000 },
    );
    const expiredCheck = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.teamId, action: 'check_updates', args: { run_id: run.id }, request_id: 'grant-expired-1' },
    });
    expect(structuredData(expiredCheck).refused).toBe(true);
    expect(String(structuredData(expiredCheck).result)).toContain('expired');

    // Revoked grant refuses check_updates fail-closed even before expiry!
    h.facade.authorizeRunGrant(run.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates'],
      allowedRepos: ['repo:alpha'],
      maxDispatches: 1,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    h.facade.revokeRunGrant(run.id);
    const revokedCheck = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.teamId, action: 'check_updates', args: { run_id: run.id }, request_id: 'grant-revoked-1' },
    });
    expect(structuredData(revokedCheck).refused).toBe(true);
    expect(String(structuredData(revokedCheck).result)).toContain('revoked');
  }, 60_000);

  it('P1-1 RED/GREEN: refuses caller-spoofed args.repo_key when run project is outside allowedRepos and supports path-scoped allowedRepos across check_updates, ack_updates, and dispatch_task', async () => {
    const h = await createRealAppGatewayHarness();
    const run = h.facade.runs.createRun({
      title: 'BB-2 P1-1 Trusted Repo Scope Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: h.extAgentId,
      initialStatus: 'running',
    });
    h.facade.bindRunToTeam(run.id, h.teamId);
    const task = h.facade.runs.createTask({
      runId: run.id,
      projectId: 'proj_alpha',
      title: 'Scoped Repo Verification Task',
      description: 'Must not bypass project scope via spoofed repo_key',
    });

    // 1. Spoofed caller `args.repo_key` matching grant.allowedRepos MUST NEVER bypass disallowed run.projectId!
    h.facade.authorizeRunGrant(run.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates', 'ack_updates'],
      allowedRepos: ['repo:other-allowed'],
      maxDispatches: 5,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const spoofedDispatch = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'dispatch_task',
        args: { run_id: run.id, task_id: task.id, repo_key: 'repo:other-allowed' },
        request_id: 'grant-spoof-repo-01',
      },
    });
    expect(spoofedDispatch.isError, JSON.stringify(spoofedDispatch)).toBeFalsy();
    expect(structuredData(spoofedDispatch).refused).toBe(true);
    expect(String(structuredData(spoofedDispatch).result)).toContain('AUTHORITY_DENIED');
    expect(h.standIn.calls).toHaveLength(0);

    // 2. Path-scoped `allowedRepos: [h.repoDir]` succeeds cleanly across check_updates, ack_updates, and dispatch_task!
    h.facade.authorizeRunGrant(run.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates', 'ack_updates'],
      allowedRepos: [h.repoDir],
      maxDispatches: 5,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const pathCheck = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.teamId, action: 'check_updates', args: { run_id: run.id }, request_id: 'grant-path-chk-01' },
    });
    expect(pathCheck.isError, JSON.stringify(pathCheck)).toBeFalsy();
    expect(structuredData(pathCheck).refused, JSON.stringify(pathCheck)).toBe(false);

    const pathAck = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.teamId, action: 'ack_updates', args: { run_id: run.id, message_ids: [] }, request_id: 'grant-path-ack-01' },
    });
    expect(pathAck.isError, JSON.stringify(pathAck)).toBeFalsy();
    expect(structuredData(pathAck).refused, JSON.stringify(pathAck)).toBe(false);

    const pathDispatch = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.teamId, action: 'dispatch_task', args: { run_id: run.id, task_id: task.id }, request_id: 'grant-path-dsp-01' },
    });
    expect(pathDispatch.isError, JSON.stringify(pathDispatch)).toBeFalsy();
    expect(structuredData(pathDispatch).refused, JSON.stringify(pathDispatch)).toBe(false);
    const turn = await waitFor(() => h.standIn.calls[0]);
    turn.reply('Done path-scoped');
  }, 60_000);

  it('preserves truthful queued wake/update state across disconnect and reconnect without false delivery claims or blind duplicate delivery', async () => {
    const h = await createRealAppGatewayHarness();

    const run = h.facade.runs.createRun({
      title: 'BB-2 Disconnect & Reconnect Recovery Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: h.extAgentId,
      initialStatus: 'pending',
    });
    h.facade.bindRunToTeam(run.id, h.teamId);
    h.facade.authorizeRunGrant(run.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates', 'ack_updates'],
      allowedRepos: ['repo:alpha'],
      maxAgents: 4,
      maxDispatches: 4,
      maxWakes: 4,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    h.facade.startRun(run.id);

    const t1 = h.facade.runs.createTask({ runId: run.id, projectId: 'proj_alpha', title: 'Offline Task 1', description: 'Completes while callback offline' });
    const t2 = h.facade.runs.createTask({ runId: run.id, projectId: 'proj_alpha', title: 'Offline Task 2', description: 'Completes while explicitly disconnected' });
    const t3 = h.facade.runs.createTask({ runId: run.id, projectId: 'proj_alpha', title: 'Online Task 3', description: 'Completes after reconnect' });

    const d1 = await h.facade.dispatchTask({ runId: run.id, taskId: t1.id, toolName: 'dispatch_task', repoKey: 'repo:alpha' });
    const d2 = await h.facade.dispatchTask({ runId: run.id, taskId: t2.id, toolName: 'dispatch_task', repoKey: 'repo:alpha' });
    const d3 = await h.facade.dispatchTask({ runId: run.id, taskId: t3.id, toolName: 'dispatch_task', repoKey: 'repo:alpha' });

    const turn1 = await waitFor(() => h.standIn.calls.find((c) => c.spec.osId === d1.managedSessionId));
    const turn2 = await waitFor(() => h.standIn.calls.find((c) => c.spec.osId === d2.managedSessionId));
    const turn3 = await waitFor(() => h.standIn.calls.find((c) => c.spec.osId === d3.managedSessionId));

    // Phase 1: External client's notification handler drops offline while still registered as `notification_only`.
    h.setNotifyOnline(false);
    turn1.reply(`Result 1 ${'A'.repeat(160)}`);
    await waitFor(() => (h.facade.mailbox.listMessages({ recipientAgentId: h.extAgentId, runId: run.id }).length === 1 ? true : undefined));
    await h.facade.flushSettlements();

    expect(h.notifications).toHaveLength(0);
    const mailAfterDrop = h.facade.mailbox.listMessages({ recipientAgentId: h.extAgentId, runId: run.id });
    expect(mailAfterDrop).toHaveLength(1);
    expect(mailAfterDrop[0]!.status).toBe('pending');
    expect(mailAfterDrop[0]!.deliveredAt).toBeUndefined();

    // Phase 2: Client transitions explicitly to `disconnected` mode while T2 completes -> retained pending!
    h.facade.wakeNegotiator.setMode(h.extAgentId, 'disconnected');
    turn2.reply(`Result 2 ${'B'.repeat(160)}`);
    await waitFor(() => (h.facade.mailbox.listMessages({ recipientAgentId: h.extAgentId, runId: run.id }).length === 2 ? true : undefined));
    await h.facade.flushSettlements();

    expect(h.notifications).toHaveLength(0);
    expect(h.facade.mailbox.getWakeStatus(h.extAgentId)).toMatchObject({
      mode: 'disconnected',
      strategy: 'retain_for_pull',
      autoWakeSupported: false,
      requiresPullCatchUp: true,
      pendingCount: 2,
    });

    // Phase 3: Client reconnects and drains bounded batches via `check_updates` + `ack_updates` over real MCP gateway!
    h.setNotifyOnline(true);
    h.facade.wakeNegotiator.setMode(h.extAgentId, 'notification_only');

    const drainedIds: string[] = [];
    let batches = 0;
    for (let guard = 0; guard < 5; guard += 1) {
      const pull = await h.client.callTool({
        name: 'orchestrate',
        arguments: {
          team_id: h.teamId,
          action: 'check_updates',
          args: { run_id: run.id, max_batch_bytes: 280 },
          request_id: `r11c-drain-000${guard + 1}`,
        },
      });
      expect(pull.isError).toBeFalsy();
      const parsed = JSON.parse(String(structuredData(pull).result)) as {
        messages: Array<{ id: string; taskId: string }>;
        hasMore: boolean;
        wakeStatus: { mode: string; pendingCount: number };
      };
      if (parsed.messages.length === 0) break;
      batches += 1;
      expect(parsed.wakeStatus.mode).toBe('notification_only');
      const ids = parsed.messages.map((m) => m.id);
      drainedIds.push(...ids);

      const ack = await h.client.callTool({
        name: 'orchestrate',
        arguments: {
          team_id: h.teamId,
          action: 'ack_updates',
          args: { run_id: run.id, message_ids: ids },
          request_id: `r11c-ack-drain-000${guard + 1}`,
        },
      });
      expect(JSON.parse(String(structuredData(ack).result)).acknowledgedIds).toEqual(ids);
    }

    expect(batches).toBeGreaterThan(1);
    const allTwo = h.facade.mailbox.listMessages({ recipientAgentId: h.extAgentId, runId: run.id });
    expect(drainedIds).toEqual(allTwo.map((m) => m.id));
    expect(new Set(drainedIds).size).toBe(2);

    // Re-acknowledging already-acknowledged IDs is idempotent (no duplicates, no errors).
    const reAck = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'ack_updates',
        args: { run_id: run.id, message_ids: drainedIds },
        request_id: 'r11c-reack-0001',
      },
    });
    expect(JSON.parse(String(structuredData(reAck).result))).toEqual({
      acknowledgedIds: [],
      alreadyAcknowledgedIds: drainedIds,
    });

    // Phase 4: Post-reconnect T3 finishes -> delivers ONE fresh notification-only wake without replaying T1/T2!
    turn3.reply('Result 3 online');
    await waitFor(() => (h.notifications.length === 1 ? true : undefined));
    await h.facade.flushSettlements();

    expect(h.notifications).toHaveLength(1);
    expect(h.notifications[0]!.taskId).toBe(t3.id);

    const finalPull = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'check_updates',
        args: { run_id: run.id },
        request_id: 'r11c-final-0001',
      },
    });
    const finalParsed = JSON.parse(String(structuredData(finalPull).result)) as {
      messages: Array<{ id: string; taskId: string }>;
      wakeStatus: { pendingCount: number };
    };
    expect(finalParsed.messages.map((m) => m.taskId)).toEqual([t3.id]);
    expect(finalParsed.wakeStatus.pendingCount).toBe(1);
  }, 120_000);

  it('BB-2 RED/GREEN: isolates cross-run check_updates and atomic all-or-nothing ack_updates across two real v2 runs sharing the same external coordinator', async () => {
    const h = await createRealAppGatewayHarness();

    // Create a second real Aura-led team (`teamB`) so Run A and Run B share the exact same external coordinator (`aura`).
    const teamBSnap = h.ctx.rooms.teams.create({
      idempotencyKey: 'bb2-aura-v2-team-b',
      name: 'Aura V2 Swarm Team B',
      objective: 'Second v2 run sharing external coordinator Aura',
      projectId: 'alpha',
      participants: [{ sessionId: h.existingSessionId, handle: 'observer-b', role: 'Observer' }],
      isolation: 'shared',
      createdBy: 'owner',
      createdVia: 'aura',
    });
    h.ctx.rooms.teams.setExternalOrchestrator(teamBSnap.team.id, { key: 'bb2-aura-lead-b', agent: 'aura' });
    const teamBId = teamBSnap.team.id;

    // Two real v2 runs (Run A & Run B) sharing the SAME external coordinator identity (`aura`).
    const runA = h.facade.runs.createRun({
      title: 'BB-2 Cross-Run Isolation Run A',
      projectId: 'proj_alpha',
      coordinatorAgentId: h.extAgentId,
      initialStatus: 'pending',
    });
    h.facade.bindRunToTeam(runA.id, h.teamId);
    h.facade.authorizeRunGrant(runA.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates', 'ack_updates'],
      allowedRepos: ['repo:alpha'],
      maxAgents: 3,
      maxDispatches: 3,
      maxWakes: 5,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    h.facade.startRun(runA.id);

    const runB = h.facade.runs.createRun({
      title: 'BB-2 Cross-Run Isolation Run B',
      projectId: 'proj_alpha',
      coordinatorAgentId: h.extAgentId,
      initialStatus: 'pending',
    });
    h.facade.bindRunToTeam(runB.id, teamBId);
    h.facade.authorizeRunGrant(runB.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates', 'ack_updates'],
      allowedRepos: ['repo:alpha'],
      maxAgents: 3,
      maxDispatches: 3,
      maxWakes: 5,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    h.facade.startRun(runB.id);

    const taskA = h.facade.runs.createTask({ runId: runA.id, projectId: 'proj_alpha', title: 'Task A', description: 'Run A payload' });
    const taskB = h.facade.runs.createTask({ runId: runB.id, projectId: 'proj_alpha', title: 'Task B', description: 'Run B secret payload' });

    const sentA = h.facade.mailbox.send({
      recipientAgentId: h.extAgentId,
      senderKind: 'agent',
      senderId: 'agent_worker_a',
      runId: runA.id,
      taskId: taskA.id,
      kind: 'worker_done',
      payload: { summary: 'ONLY-RUN-A-PAYLOAD-ALPHA' },
    });
    const sentB = h.facade.mailbox.send({
      recipientAgentId: h.extAgentId,
      senderKind: 'agent',
      senderId: 'agent_worker_b',
      runId: runB.id,
      taskId: taskB.id,
      kind: 'worker_done',
      payload: { summary: 'ONLY-RUN-B-PAYLOAD-SECRET' },
    });
    expect(h.facade.outbox.getByOperationId(sentA.outboxItem.operationId)?.state).toBe('reserved');
    expect(h.facade.outbox.getByOperationId(sentB.outboxItem.operationId)?.state).toBe('reserved');

    // Revoke Run B's grant while Run A's grant stays valid!
    h.facade.revokeRunGrant(runB.id);

    // Run B check_updates is refused AUTHORITY_DENIED (revoked).
    const checkBRevoked = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: teamBId, action: 'check_updates', args: { run_id: runB.id }, request_id: 'bb2-xrun-chkb-01' },
    });
    expect(structuredData(checkBRevoked).refused).toBe(true);
    expect(String(structuredData(checkBRevoked).result)).toContain('AUTHORITY_DENIED');

    // Run B with expired grant is ALSO refused AUTHORITY_DENIED.
    h.facade.authorizeRunGrant(
      runB.id,
      {
        authorizedBy: 'owner',
        allowedTools: ['check_updates', 'ack_updates'],
        allowedRepos: ['repo:alpha'],
        expiresAt: new Date(Date.now() - 5_000).toISOString(),
      },
      { nowMs: Date.now() - 120_000 },
    );
    const checkBExpired = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: teamBId, action: 'check_updates', args: { run_id: runB.id }, request_id: 'bb2-xrun-chkb-02' },
    });
    expect(structuredData(checkBExpired).refused).toBe(true);
    expect(String(structuredData(checkBExpired).result)).toContain('AUTHORITY_DENIED');

    // Run A check_updates MUST return ONLY Run A's payload and Run A's pendingCount (1, never 2 and never Run B's payload)!
    const checkA = await h.client.callTool({
      name: 'orchestrate',
      arguments: { team_id: h.teamId, action: 'check_updates', args: { run_id: runA.id }, request_id: 'bb2-xrun-chka-01' },
    });
    expect(checkA.isError).toBeFalsy();
    expect(structuredData(checkA).refused).toBe(false);
    const parsedCheckA = JSON.parse(String(structuredData(checkA).result)) as {
      messages: Array<{ id: string; runId: string; payload: { summary: string } }>;
      totalMatching: number;
      wakeStatus: { pendingCount: number };
    };
    expect(parsedCheckA.messages).toHaveLength(1);
    expect(parsedCheckA.messages[0]!.id).toBe(sentA.message.id);
    expect(parsedCheckA.messages[0]!.runId).toBe(runA.id);
    expect(parsedCheckA.messages[0]!.payload.summary).toBe('ONLY-RUN-A-PAYLOAD-ALPHA');
    expect(String(structuredData(checkA).result)).not.toContain('ONLY-RUN-B-PAYLOAD-SECRET');
    expect(parsedCheckA.totalMatching).toBe(1);
    expect(parsedCheckA.wakeStatus.pendingCount).toBe(1);

    // Cross-run ack on Run A passing Run B's message ID alone MUST be refused FORBIDDEN with ZERO mutations!
    const ackCrossOnly = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'ack_updates',
        args: { run_id: runA.id, message_ids: [sentB.message.id] },
        request_id: 'bb2-xrun-ackb-01',
      },
    });
    expect(structuredData(ackCrossOnly).refused).toBe(true);
    expect(String(structuredData(ackCrossOnly).result)).toContain('FORBIDDEN');
    expect(h.facade.mailbox.getMessage(sentB.message.id)?.status).toBe('pending');
    expect(h.facade.outbox.getByOperationId(sentB.outboxItem.operationId)?.state).toBe('reserved');

    // Mixed batch `[msgA, msgB]` on Run A MUST be refused FORBIDDEN with ZERO mutations on EITHER Run A or Run B (all-or-nothing)!
    const ackMixed = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'ack_updates',
        args: { run_id: runA.id, message_ids: [sentA.message.id, sentB.message.id] },
        request_id: 'bb2-xrun-mix-001',
      },
    });
    expect(structuredData(ackMixed).refused).toBe(true);
    expect(String(structuredData(ackMixed).result)).toContain('FORBIDDEN');
    expect(h.facade.mailbox.getMessage(sentA.message.id)?.status).toBe('pending');
    expect(h.facade.mailbox.getMessage(sentB.message.id)?.status).toBe('pending');
    expect(h.facade.outbox.getByOperationId(sentA.outboxItem.operationId)?.state).toBe('reserved');
    expect(h.facade.outbox.getByOperationId(sentB.outboxItem.operationId)?.state).toBe('reserved');

    // Valid ack on Run A acknowledges ONLY Run A's message and leaves Run B's mailbox & outbox completely untouched!
    const ackValidA = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'ack_updates',
        args: { run_id: runA.id, message_ids: [sentA.message.id] },
        request_id: 'bb2-xrun-acka-01',
      },
    });
    expect(structuredData(ackValidA).refused).toBe(false);
    expect(h.facade.mailbox.getMessage(sentA.message.id)?.status).toBe('acknowledged');
    expect(h.facade.outbox.getByOperationId(sentA.outboxItem.operationId)?.state).toBe('cancelled');
    expect(h.facade.mailbox.getMessage(sentB.message.id)?.status).toBe('pending');
    expect(h.facade.outbox.getByOperationId(sentB.outboxItem.operationId)?.state).toBe('reserved');
  }, 60_000);

  it('BB-2 RED/GREEN: enforces current RunGrant before cached replay (revoked & expired), replays valid retries with zero duplicate dispatch, refuses CONFLICT on mismatched args, and never caches denied calls', async () => {
    const h = await createRealAppGatewayHarness();

    const runA = h.facade.runs.createRun({
      title: 'BB-2 Replay Auth Enforcement Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: h.extAgentId,
      initialStatus: 'pending',
    });
    h.facade.bindRunToTeam(runA.id, h.teamId);
    h.facade.authorizeRunGrant(runA.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates', 'ack_updates'],
      allowedRepos: ['repo:alpha'],
      maxAgents: 3,
      maxDispatches: 3,
      maxWakes: 5,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    h.facade.startRun(runA.id);
    const taskA = h.facade.runs.createTask({ runId: runA.id, projectId: 'proj_alpha', title: 'Task Replay', description: 'Idempotent dispatch' });

    const callsBeforeDispatch = h.standIn.calls.length;
    const disp1 = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'dispatch_task',
        args: { run_id: runA.id, task_id: taskA.id, repo_key: 'repo:alpha' },
        request_id: 'bb2-replay-dsp01',
      },
    });
    expect(structuredData(disp1).refused).toBe(false);
    const disp1Payload = JSON.parse(String(structuredData(disp1).result)) as { dispatchId: string; managedSessionId: string };
    const turnA = await waitFor(() => h.standIn.calls.find((c) => c.spec.osId === disp1Payload.managedSessionId));
    expect(h.standIn.calls.length).toBe(callsBeforeDispatch + 1);

    // Valid retry replays truthfully (`replayed: true`) with ZERO duplicate dispatch!
    const disp1Replay = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'dispatch_task',
        args: { run_id: runA.id, task_id: taskA.id, repo_key: 'repo:alpha' },
        request_id: 'bb2-replay-dsp01',
      },
    });
    expect(structuredData(disp1Replay).refused).toBe(false);
    expect(structuredData(disp1Replay).replayed).toBe(true);
    expect(JSON.parse(String(structuredData(disp1Replay).result)).dispatchId).toBe(disp1Payload.dispatchId);
    expect(h.standIn.calls.length).toBe(callsBeforeDispatch + 1);

    // Same request_id with mismatched arguments returns CONFLICT!
    const disp1Conflict = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'dispatch_task',
        args: { run_id: runA.id, task_id: taskA.id, repo_key: 'repo:alpha', prompt: 'different args' },
        request_id: 'bb2-replay-dsp01',
      },
    });
    expect(structuredData(disp1Conflict).refused).toBe(true);
    expect(String(structuredData(disp1Conflict).result)).toContain('CONFLICT');

    // Revoking Run A's grant MUST refuse cached replay of `bb2-replay-dsp01` (current auth checked BEFORE replay)!
    h.facade.revokeRunGrant(runA.id);
    const replayAfterRevoke = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'dispatch_task',
        args: { run_id: runA.id, task_id: taskA.id, repo_key: 'repo:alpha' },
        request_id: 'bb2-replay-dsp01',
      },
    });
    expect(structuredData(replayAfterRevoke).refused).toBe(true);
    expect(structuredData(replayAfterRevoke).replayed).toBeUndefined();
    expect(String(structuredData(replayAfterRevoke).result)).toContain('AUTHORITY_DENIED');

    // A denied call under a fresh request_id MUST NOT be cached as a replayable outcome!
    const deniedFresh = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'check_updates',
        args: { run_id: runA.id },
        request_id: 'bb2-denied-00001',
      },
    });
    expect(structuredData(deniedFresh).refused).toBe(true);
    expect(String(structuredData(deniedFresh).result)).toContain('AUTHORITY_DENIED');

    // Re-authorize Run A with an expired grant -> cached replay of `bb2-replay-dsp01` MUST STILL be refused AUTHORITY_DENIED!
    h.facade.authorizeRunGrant(
      runA.id,
      {
        authorizedBy: 'owner',
        allowedTools: ['dispatch_task', 'check_updates', 'ack_updates'],
        allowedRepos: ['repo:alpha'],
        maxAgents: 3,
        maxDispatches: 3,
        maxWakes: 5,
        expiresAt: new Date(Date.now() - 5_000).toISOString(),
      },
      { nowMs: Date.now() - 120_000 },
    );
    const replayAfterExpiry = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'dispatch_task',
        args: { run_id: runA.id, task_id: taskA.id, repo_key: 'repo:alpha' },
        request_id: 'bb2-replay-dsp01',
      },
    });
    expect(structuredData(replayAfterExpiry).refused).toBe(true);
    expect(structuredData(replayAfterExpiry).replayed).toBeUndefined();
    expect(String(structuredData(replayAfterExpiry).result)).toContain('AUTHORITY_DENIED');

    // Re-authorize Run A with valid future grant -> previously denied `bb2-denied-00001` executes fresh (not replayed)!
    h.facade.authorizeRunGrant(runA.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates', 'ack_updates'],
      allowedRepos: ['repo:alpha'],
      maxAgents: 3,
      maxDispatches: 3,
      maxWakes: 5,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const afterReauthFresh = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'check_updates',
        args: { run_id: runA.id },
        request_id: 'bb2-denied-00001',
      },
    });
    expect(structuredData(afterReauthFresh).refused).toBe(false);
    expect(structuredData(afterReauthFresh).replayed).toBeUndefined();
    expect(h.standIn.calls.length).toBe(callsBeforeDispatch + 1);

    turnA.reply('Replay worker finished');
    await waitFor(() => (h.facade.runs.getDispatch(disp1Payload.dispatchId)?.executionState === 'execution_ended' ? true : undefined));
    await h.facade.flushSettlements();
  }, 60_000);

  it('BB-2 RED/GREEN: isolates cached replay by runId across changed implicit target run AND keeps active legacy team routing untouched when an unstarted v2 pending Draft is bound to the same team', async () => {
    const h = await createRealAppGatewayHarness();

    // 1. Implicit target run switch on `h.teamId` (NO explicit `args.run_id`): cache MUST be isolated by `runId`!
    const run1 = h.facade.runs.createRun({
      title: 'BB-2 Implicit Target Run 1',
      projectId: 'proj_alpha',
      coordinatorAgentId: h.extAgentId,
      initialStatus: 'pending',
    });
    h.facade.bindRunToTeam(run1.id, h.teamId);
    h.facade.authorizeRunGrant(run1.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates', 'ack_updates'],
      allowedRepos: ['repo:alpha'],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    h.facade.startRun(run1.id);
    const task1 = h.facade.runs.createTask({ runId: run1.id, projectId: 'proj_alpha', title: 'Task 1', description: 'Run 1 work' });
    h.facade.mailbox.send({
      recipientAgentId: h.extAgentId,
      senderKind: 'agent',
      senderId: 'agent_worker_1',
      runId: run1.id,
      taskId: task1.id,
      kind: 'worker_done',
      payload: { summary: 'RUN-1-PAYLOAD-ALPHA' },
    });

    const implicitCheck1 = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'check_updates',
        args: {},
        request_id: 'bb2-implicit-001',
      },
    });
    expect(structuredData(implicitCheck1).refused).toBe(false);
    expect(String(structuredData(implicitCheck1).result)).toContain('RUN-1-PAYLOAD-ALPHA');

    // Stop Run 1 and start Run 2 on the SAME `h.teamId` with a different mailbox payload.
    const stop1 = await h.facade.stopRun(run1.id, { reason: 'switch implicit target run' });
    expect(stop1.stopState).toBe('stopped');

    const run2 = h.facade.runs.createRun({
      title: 'BB-2 Implicit Target Run 2',
      projectId: 'proj_alpha',
      coordinatorAgentId: h.extAgentId,
      initialStatus: 'pending',
    });
    h.facade.bindRunToTeam(run2.id, h.teamId);
    h.facade.authorizeRunGrant(run2.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates', 'ack_updates'],
      allowedRepos: ['repo:alpha'],
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    h.facade.startRun(run2.id);
    const task2 = h.facade.runs.createTask({ runId: run2.id, projectId: 'proj_alpha', title: 'Task 2', description: 'Run 2 work' });
    h.facade.mailbox.send({
      recipientAgentId: h.extAgentId,
      senderKind: 'agent',
      senderId: 'agent_worker_2',
      runId: run2.id,
      taskId: task2.id,
      kind: 'worker_done',
      payload: { summary: 'RUN-2-FRESH-PAYLOAD-ONLY' },
    });

    // Reusing the EXACT SAME `request_id: 'bb2-implicit-001'` without `run_id` MUST execute freshly against Run 2 (never cross-replay Run 1)!
    const implicitCheck2 = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'check_updates',
        args: {},
        request_id: 'bb2-implicit-001',
      },
    });
    expect(structuredData(implicitCheck2).refused).toBe(false);
    expect(structuredData(implicitCheck2).replayed).toBeUndefined();
    expect(String(structuredData(implicitCheck2).result)).toContain('RUN-2-FRESH-PAYLOAD-ONLY');
    expect(String(structuredData(implicitCheck2).result)).not.toContain('RUN-1-PAYLOAD-ALPHA');

    // 2. Active legacy team + unstarted v2 `pending` Draft on the SAME team (no explicit `run_id`):
    //    MUST route untouched to legacy `rooms().teams.externalAnswer(...)`!
    const legacyStarted = h.ctx.rooms.teams.startRun(h.legacyTeamId, {
      key: 'bb2-legacy-with-v2-draft',
      mode: 'orchestrated',
    });
    expect(legacyStarted.team.run?.state).toBe('running');

    const pendingDraft = h.facade.runs.createRun({
      title: 'Unstarted V2 Draft Bound To Active Legacy Team',
      projectId: 'proj_alpha',
      coordinatorAgentId: h.extAgentId,
      initialStatus: 'pending',
    });
    h.facade.bindRunToTeam(pendingDraft.id, h.legacyTeamId);
    expect(h.facade.findActiveRunForTeam(h.legacyTeamId)).toBeUndefined();
    expect(h.facade.findActiveRunForTeam(h.legacyTeamId, { includePending: true })?.id).toBe(pendingDraft.id);

    const legacyStatus = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.legacyTeamId,
        action: 'team_status',
        request_id: 'bb2-legacy-stat-1',
      },
    });
    expect(legacyStatus.isError).toBeFalsy();
    expect(structuredData(legacyStatus).refused).toBe(false);
    expect(String(structuredData(legacyStatus).result)).toContain('@legacy-obs');

    const legacyUpdates = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.legacyTeamId,
        action: 'check_updates',
        request_id: 'bb2-legacy-chk-01',
      },
    });
    expect(legacyUpdates.isError).toBeFalsy();
    expect(structuredData(legacyUpdates).refused).toBe(false);
    expect(String(structuredData(legacyUpdates).result)).toContain('started an orchestration run');

    // Explicit `args.run_id` targeting the bound Draft STILL resolves the v2 Draft (and enforces v2 RunGrant)!
    const explicitDraftCheck = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.legacyTeamId,
        action: 'check_updates',
        args: { run_id: pendingDraft.id },
        request_id: 'bb2-draft-exp-001',
      },
    });
    expect(structuredData(explicitDraftCheck).refused).toBe(true);
    expect(String(structuredData(explicitDraftCheck).result)).toContain('AUTHORITY_DENIED');

    h.ctx.rooms.teams.stopRun(h.legacyTeamId);
  }, 60_000);

  it('Section 66 RED->GREEN: returns real HTTP 408 REQUEST_TIMEOUT when dispatch exceeds requestTimeoutMs, preserves truthful custody, deduplicates in-flight & post-settlement retries idempotently, and fails closed after grant revocation/expiry', async () => {
    const h = await createRealAppGatewayHarness();

    // Start a second real loopback gateway against the exact same mounted backend with a short test-only
    // requestTimeoutMs (300ms) so the gated slow dispatch deterministically triggers HTTP 408 REQUEST_TIMEOUT
    // without making post-release retries flaky under parallel suite load.
    const timeoutAudits: AuditRecord[] = [];
    const timeoutGateway = await startGateway({
      port: 0,
      credentials: new Credentials(h.registryFile),
      backend: new Backend(`http://127.0.0.1:${h.backendPort}`, undefined, 25_000, deliveryKeyFile(h.ctx.config.dataDir)),
      turnCap: new TurnCap(2),
      requestTimeoutMs: 300,
      audit: (record) => timeoutAudits.push(record),
    });
    cleanups.push(timeoutGateway.close);

    const run = h.facade.runs.createRun({
      title: 'Section 66 Gateway 408 & Idempotent Retry Proof',
      projectId: 'proj_alpha',
      coordinatorAgentId: h.extAgentId,
      initialStatus: 'pending',
    });
    h.facade.bindRunToTeam(run.id, h.teamId);

    const wt = await h.ctx.worktrees!.ensure({
      projectRoot: h.repoDir,
      teamKey: `s66-${run.id}`,
      handle: 'worker-408',
    });
    const workerSession = h.ctx.agents.managed!.create({
      idempotencyKey: `s66-worker-${run.id}`,
      provider: 'codex',
      title: 'S66 Scoped Worker',
      projectId: 'alpha',
      workRoot: wt.cwd,
      config: {
        model: 'standin-mcp-model',
        role: 'edit',
        policy: 'workspace',
        access: 'restricted',
        network: 'off',
        trustRuntime: true,
      },
    });
    const workerAgentId = toPersistentAgentId(workerSession.id);

    h.facade.authorizeRunGrant(run.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates'],
      allowedRepos: ['repo:alpha'],
      attachAgentIds: [workerAgentId],
      attachWorktreePaths: { [workerAgentId]: wt.cwd },
      allowedAgentIds: [workerAgentId],
      maxAgents: 1,
      maxDispatches: 1,
      maxWakes: 2,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    h.facade.attachExistingAgent(run.id, {
      agentId: workerAgentId,
      attachedBy: 'owner',
      worktreePath: wt.cwd,
      branch: wt.branch,
    });
    h.facade.startRun(run.id);

    const task1 = h.facade.runs.createTask({
      runId: run.id,
      projectId: 'proj_alpha',
      title: 'Slow dispatch exceeding gateway requestTimeoutMs',
      description: 'Deterministic 408 REQUEST_TIMEOUT + idempotent retry proof',
    });

    // Controlled gate on the first real managed.send() call so backend dispatch stays in flight past 300ms.
    let sendCount = 0;
    let enteredResolve!: () => void;
    const sendEntered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const managed = h.ctx.agents.managed!;
    const origSend = managed.send.bind(managed);
    vi.spyOn(managed, 'send').mockImplementation(async (sessionId, input, opts) => {
      sendCount += 1;
      if (sendCount === 1) {
        enteredResolve();
        await sendGate;
      }
      return origSend(sessionId, input, opts);
    });

    const reqId = 's66-408-retry-001';
    const rawRpcBody = JSON.stringify({
      jsonrpc: '2.0',
      id: 6601,
      method: 'tools/call',
      params: {
        name: 'orchestrate',
        arguments: {
          team_id: h.teamId,
          action: 'dispatch_task',
          args: { run_id: run.id, task_id: task1.id, agent_id: workerAgentId, repo_key: 'repo:alpha' },
          request_id: reqId,
        },
      },
    });

    // (a) Real HTTP POST through the gateway exceeds requestTimeoutMs (300ms) -> clean HTTP 408 REQUEST_TIMEOUT!
    const timedOutFetch = fetch(timeoutGateway.url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.clientToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: rawRpcBody,
    });

    await sendEntered;
    const timedOutRes = await timedOutFetch;
    const timedOutText = await timedOutRes.text();
    expect(timedOutRes.status).toBe(408);
    expect(JSON.parse(timedOutText)).toEqual({ error: 'REQUEST_TIMEOUT' });
    expect(timeoutAudits.some((a) => a.outcome === 'REQUEST_TIMEOUT')).toBe(true);

    // (b) Backend custody state remains truthful while still in flight: 1 real dispatch row, 0 duplicates.
    const dispatchesWhileInFlight = h.facade.runs.listDispatches({ runId: run.id });
    expect(dispatchesWhileInFlight).toHaveLength(1);
    const firstDispatchId = dispatchesWhileInFlight[0]!.id;
    expect(dispatchesWhileInFlight[0]!.executionState).toBe('running');
    expect(sendCount).toBe(1);

    // (c0) While in flight, reusing the same request_id with mismatched arguments is refused CONFLICT!
    const inFlightMismatch = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'dispatch_task',
        args: { run_id: run.id, task_id: task1.id, agent_id: workerAgentId, repo_key: 'repo:alpha', prompt: 'tampered' },
        request_id: reqId,
      },
    });
    expect(structuredData(inFlightMismatch).refused).toBe(true);
    expect(String(structuredData(inFlightMismatch).result)).toContain('CONFLICT');

    // (c1) Immediate in-flight retry with the SAME request_id joins the single-flight dispatch cleanly once released,
    //      producing ZERO duplicate dispatches, ZERO duplicate sends/turns, and ZERO widened scopes!
    const inFlightRetryPromise = h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'dispatch_task',
        args: { run_id: run.id, task_id: task1.id, agent_id: workerAgentId, repo_key: 'repo:alpha' },
        request_id: reqId,
      },
    });
    // Give the retry a brief beat to enter the backend handler while the first request is still gated, then release.
    await new Promise((resolve) => setTimeout(resolve, 60));
    releaseSend();

    const inFlightRetry = await inFlightRetryPromise;
    expect(inFlightRetry.isError, JSON.stringify(inFlightRetry)).toBeFalsy();
    const inFlightData = structuredData(inFlightRetry);
    expect(inFlightData.refused, JSON.stringify(inFlightData)).toBe(false);
    expect(inFlightData.replayed).toBe(true);
    expect(JSON.parse(String(inFlightData.result)).dispatchId).toBe(firstDispatchId);

    const workerTurn = await waitFor(() => h.standIn.calls.find((c) => c.spec.osId === workerSession.id));
    expect(sendCount).toBe(1);
    expect(h.standIn.calls).toHaveLength(1);
    expect(h.facade.runs.listDispatches({ runId: run.id })).toHaveLength(1);

    // Complete worker turn and verify post-settlement retry also replays idempotently with zero duplicates.
    workerTurn.reply('Completed cleanly after gateway 408 recovery');
    await waitFor(() => (h.facade.runs.getDispatch(firstDispatchId)?.executionState === 'execution_ended' ? true : undefined));
    await h.facade.flushSettlements();

    const postSettleRetry = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'dispatch_task',
        args: { run_id: run.id, task_id: task1.id, agent_id: workerAgentId, repo_key: 'repo:alpha' },
        request_id: reqId,
      },
    });
    expect(postSettleRetry.isError).toBeFalsy();
    expect(structuredData(postSettleRetry).refused).toBe(false);
    expect(structuredData(postSettleRetry).replayed).toBe(true);
    expect(JSON.parse(String(structuredData(postSettleRetry).result)).dispatchId).toBe(firstDispatchId);
    expect(sendCount).toBe(1);
    expect(h.standIn.calls).toHaveLength(1);
    expect(h.facade.runs.listDispatches({ runId: run.id })).toHaveLength(1);

    // Grant scope remained strictly unchanged (never widened).
    const grantNow = h.facade.getRunGrant(run.id)!;
    expect(grantNow.maxDispatches).toBe(1);
    expect(grantNow.maxAgents).toBe(1);
    expect(grantNow.allowedTools).toEqual(['dispatch_task', 'check_updates']);
    expect(grantNow.allowedRepos).toEqual(['repo:alpha']);

    // (d1) If the grant is revoked before a retry with the SAME request_id, the retry fails closed cleanly!
    h.facade.revokeRunGrant(run.id);
    const retryAfterRevoke = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'dispatch_task',
        args: { run_id: run.id, task_id: task1.id, agent_id: workerAgentId, repo_key: 'repo:alpha' },
        request_id: reqId,
      },
    });
    expect(structuredData(retryAfterRevoke).refused).toBe(true);
    expect(structuredData(retryAfterRevoke).replayed).toBeUndefined();
    expect(String(structuredData(retryAfterRevoke).result)).toContain('AUTHORITY_DENIED');

    // (d2) If the grant expires before a retry with the SAME request_id, the retry also fails closed cleanly!
    h.facade.authorizeRunGrant(
      run.id,
      {
        authorizedBy: 'owner',
        allowedTools: ['dispatch_task', 'check_updates'],
        allowedRepos: ['repo:alpha'],
        attachAgentIds: [workerAgentId],
        attachWorktreePaths: { [workerAgentId]: wt.cwd },
        allowedAgentIds: [workerAgentId],
        maxAgents: 1,
        maxDispatches: 1,
        expiresAt: new Date(Date.now() - 5_000).toISOString(),
      },
      { nowMs: Date.now() - 120_000 },
    );
    const retryAfterExpiry = await h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'dispatch_task',
        args: { run_id: run.id, task_id: task1.id, agent_id: workerAgentId, repo_key: 'repo:alpha' },
        request_id: reqId,
      },
    });
    expect(structuredData(retryAfterExpiry).refused).toBe(true);
    expect(structuredData(retryAfterExpiry).replayed).toBeUndefined();
    expect(String(structuredData(retryAfterExpiry).result)).toContain('AUTHORITY_DENIED');
    expect(sendCount).toBe(1);
    expect(h.standIn.calls).toHaveLength(1);
    expect(h.facade.runs.listDispatches({ runId: run.id })).toHaveLength(1);
  }, 60_000);

  it('Section 70 RED->GREEN: enforces live pre-admission authority during async provisioning (grant revoke, assistant turn-off, Lead change -> 0 sends & 0 dispatches) and preserves truthful custody & recovery for already-admitted sends', async () => {
    const h = await createRealAppGatewayHarness();

    const run = h.facade.runs.createRun({
      title: 'Section 70 Pre-Admission Authority Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: h.extAgentId,
      initialStatus: 'pending',
    });
    h.facade.bindRunToTeam(run.id, h.teamId);

    const authorizeFullGrant = () =>
      h.facade.authorizeRunGrant(run.id, {
        authorizedBy: 'owner',
        allowedTools: ['dispatch_task', 'check_updates', 'ack_updates'],
        allowedRepos: ['repo:alpha'],
        maxAgents: 6,
        maxDispatches: 6,
        maxWakes: 6,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });

    authorizeFullGrant();
    h.facade.startRun(run.id);

    const tRevoke = h.facade.runs.createTask({ runId: run.id, projectId: 'proj_alpha', title: 'Task A (grant revoked mid-provision)', description: 'Revoke test' });
    const tOff = h.facade.runs.createTask({ runId: run.id, projectId: 'proj_alpha', title: 'Task B (assistant turned off mid-provision)', description: 'Turn-off test' });
    const tLead = h.facade.runs.createTask({ runId: run.id, projectId: 'proj_alpha', title: 'Task C (Lead changed mid-provision)', description: 'Lead change test' });
    const tAdmitted = h.facade.runs.createTask({ runId: run.id, projectId: 'proj_alpha', title: 'Task D (already admitted before turn-off/revoke)', description: 'Admitted custody test' });

    const worktrees = h.ctx.worktrees!;
    const origEnsure = worktrees.ensure.bind(worktrees);
    let gateEnabled = false;
    let ensureEnteredResolve: (() => void) | undefined;
    let releaseEnsureGate: (() => void) | undefined;
    const armProvisionGate = () => {
      gateEnabled = true;
      const entered = new Promise<void>((resolve) => {
        ensureEnteredResolve = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        releaseEnsureGate = resolve;
      });
      return { entered, release: () => releaseEnsureGate?.(), gate };
    };
    let activeGate: Promise<void> | undefined;
    vi.spyOn(worktrees, 'ensure').mockImplementation(async (spec) => {
      if (gateEnabled && activeGate) {
        gateEnabled = false;
        ensureEnteredResolve?.();
        await activeGate;
      }
      return origEnsure(spec);
    });

    const managed = h.ctx.agents.managed!;
    const origSend = managed.send.bind(managed);
    let postAdmissionHook: (() => void) | undefined;
    const sendSpy = vi.spyOn(managed, 'send').mockImplementation(async (sessionId, input, opts) => {
      const result = await origSend(sessionId, input, opts);
      if (postAdmissionHook) {
        const hook = postAdmissionHook;
        postAdmissionHook = undefined;
        hook();
      }
      return result;
    });

    // (a) Revoked grant during async worker provisioning -> blocked before dispatch commit & send (0 sends, 0 dispatches).
    {
      const g = armProvisionGate();
      activeGate = g.gate;
      const callPromise = h.client.callTool({
        name: 'orchestrate',
        arguments: {
          team_id: h.teamId,
          action: 'dispatch_task',
          args: { run_id: run.id, task_id: tRevoke.id, repo_key: 'repo:alpha' },
          request_id: 's70-revoke-0001',
        },
      });
      await g.entered;
      h.facade.revokeRunGrant(run.id);
      g.release();
      const res = await callPromise;
      expect(structuredData(res).refused).toBe(true);
      expect(String(structuredData(res).result)).toContain('AUTHORITY_DENIED');
      expect(sendSpy).toHaveBeenCalledTimes(0);
      expect(h.standIn.calls).toHaveLength(0);
      expect(h.facade.runs.listDispatches({ runId: run.id })).toHaveLength(0);
    }

    // (b) Assistant turned off during async worker provisioning -> blocked before dispatch commit & send (0 sends, 0 dispatches, TURNED_OFF).
    {
      authorizeFullGrant();
      const g = armProvisionGate();
      activeGate = g.gate;
      const callPromise = h.client.callTool({
        name: 'orchestrate',
        arguments: {
          team_id: h.teamId,
          action: 'dispatch_task',
          args: { run_id: run.id, task_id: tOff.id, repo_key: 'repo:alpha' },
          request_id: 's70-turnoff-001',
        },
      });
      await g.entered;
      h.ctx.trust.setAssistantLevel({ kind: 'user' }, 'aura', 'off');
      g.release();
      const res = await callPromise;
      expect(res.isError).toBe(true);
      expect(JSON.stringify(res.content)).toContain('TURNED_OFF');
      expect(sendSpy).toHaveBeenCalledTimes(0);
      expect(h.standIn.calls).toHaveLength(0);
      expect(h.facade.runs.listDispatches({ runId: run.id })).toHaveLength(0);
    }

    // (c) External Lead changed during async worker provisioning -> blocked before dispatch commit & send (0 sends, 0 dispatches, FORBIDDEN).
    {
      h.ctx.trust.setAssistantLevel({ kind: 'user' }, 'aura', 'act');
      const g = armProvisionGate();
      activeGate = g.gate;
      const callPromise = h.client.callTool({
        name: 'orchestrate',
        arguments: {
          team_id: h.teamId,
          action: 'dispatch_task',
          args: { run_id: run.id, task_id: tLead.id, repo_key: 'repo:alpha' },
          request_id: 's70-leadchg-001',
        },
      });
      await g.entered;
      h.ctx.rooms.teams.removeOrchestrator(h.teamId);
      h.ctx.rooms.teams.setExternalOrchestrator(h.teamId, { key: 's70-swap-to-nova', agent: 'nova' });
      g.release();
      const res = await callPromise;
      expect(structuredData(res).refused).toBe(true);
      expect(String(structuredData(res).result)).toContain('FORBIDDEN');
      expect(sendSpy).toHaveBeenCalledTimes(0);
      expect(h.standIn.calls).toHaveLength(0);
      expect(h.facade.runs.listDispatches({ runId: run.id })).toHaveLength(0);
    }

    // (d) Already-admitted send followed immediately by assistant turn-off & grant revocation ->
    //     response & subsequent retries while off/revoked are denied, yet truthful custody is preserved,
    //     worker settles cleanly, and re-authorized retry replays the exact dispatchId with 0 duplicate sends!
    {
      h.ctx.rooms.teams.removeOrchestrator(h.teamId);
      h.ctx.rooms.teams.setExternalOrchestrator(h.teamId, { key: 's70-restore-aura', agent: 'aura' });
      authorizeFullGrant();
      postAdmissionHook = () => {
        h.ctx.trust.setAssistantLevel({ kind: 'user' }, 'aura', 'off');
        h.facade.revokeRunGrant(run.id);
      };

      const admittedRes = await h.client.callTool({
        name: 'orchestrate',
        arguments: {
          team_id: h.teamId,
          action: 'dispatch_task',
          args: { run_id: run.id, task_id: tAdmitted.id, repo_key: 'repo:alpha' },
          request_id: 's70-admitted-01',
        },
      });
      expect(admittedRes.isError).toBe(true);
      expect(JSON.stringify(admittedRes.content)).toContain('TURNED_OFF');

      // Truthful custody preserved on backend: 1 real send, 1 real dispatch row, 1 live worker turn!
      expect(sendSpy).toHaveBeenCalledTimes(1);
      const dispatches = h.facade.runs.listDispatches({ runId: run.id });
      expect(dispatches).toHaveLength(1);
      const admittedDispatch = dispatches[0]!;
      expect(admittedDispatch.taskId).toBe(tAdmitted.id);
      expect(admittedDispatch.executionState).toBe('running');
      const workerTurn = await waitFor(() => h.standIn.calls[0]);

      // Retry while still turned off -> denied TURNED_OFF with 0 extra sends.
      const deniedOffRetry = await h.client.callTool({
        name: 'orchestrate',
        arguments: {
          team_id: h.teamId,
          action: 'dispatch_task',
          args: { run_id: run.id, task_id: tAdmitted.id, repo_key: 'repo:alpha' },
          request_id: 's70-admitted-01',
        },
      });
      expect(deniedOffRetry.isError).toBe(true);
      expect(JSON.stringify(deniedOffRetry.content)).toContain('TURNED_OFF');
      expect(sendSpy).toHaveBeenCalledTimes(1);

      // Re-enable Aura while grant is still revoked -> denied AUTHORITY_DENIED with 0 extra sends.
      h.ctx.trust.setAssistantLevel({ kind: 'user' }, 'aura', 'act');
      const deniedRevokedRetry = await h.client.callTool({
        name: 'orchestrate',
        arguments: {
          team_id: h.teamId,
          action: 'dispatch_task',
          args: { run_id: run.id, task_id: tAdmitted.id, repo_key: 'repo:alpha' },
          request_id: 's70-admitted-01',
        },
      });
      expect(structuredData(deniedRevokedRetry).refused).toBe(true);
      expect(String(structuredData(deniedRevokedRetry).result)).toContain('AUTHORITY_DENIED');
      expect(sendSpy).toHaveBeenCalledTimes(1);

      // Complete the already-admitted worker turn -> truthful settlement completes on backend!
      workerTurn.reply('Admitted turn completed truthfully');
      await waitFor(() => (h.facade.runs.getDispatch(admittedDispatch.id)?.executionState === 'execution_ended' ? true : undefined));
      await h.facade.flushSettlements();
      expect(h.facade.runs.getDispatch(admittedDispatch.id)?.resultState).toBe('succeeded');

      // Once owner re-authorizes RunGrant, retrying with the SAME request_id recovers the truthful recorded outcome
      // (`replayed: true`, exact `dispatchId`) with ZERO duplicate sends or dispatches!
      authorizeFullGrant();
      const recoveredRetry = await h.client.callTool({
        name: 'orchestrate',
        arguments: {
          team_id: h.teamId,
          action: 'dispatch_task',
          args: { run_id: run.id, task_id: tAdmitted.id, repo_key: 'repo:alpha' },
          request_id: 's70-admitted-01',
        },
      });
      expect(recoveredRetry.isError).toBeFalsy();
      expect(structuredData(recoveredRetry).refused).toBe(false);
      expect(structuredData(recoveredRetry).replayed).toBe(true);
      expect(JSON.parse(String(structuredData(recoveredRetry).result)).dispatchId).toBe(admittedDispatch.id);
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(h.standIn.calls).toHaveLength(1);
      expect(h.facade.runs.listDispatches({ runId: run.id })).toHaveLength(1);
    }
  }, 60_000);

  it('Section 70 (e): proves actual production default requestTimeoutMs deadline (8000ms, unmodified) fires HTTP 408 REQUEST_TIMEOUT and preserves truthful custody on retry', async () => {
    const h = await createRealAppGatewayHarness();

    // Start a real loopback gateway OMITTING `requestTimeoutMs` so it uses the exact production default (8000ms)
    // in `server/mcp-gateway/server.ts` without weakening any production deadline!
    const prodAudits: AuditRecord[] = [];
    const prodDefaultGateway = await startGateway({
      port: 0,
      credentials: new Credentials(h.registryFile),
      backend: new Backend(`http://127.0.0.1:${h.backendPort}`, undefined, 25_000, deliveryKeyFile(h.ctx.config.dataDir)),
      turnCap: new TurnCap(2),
      audit: (record) => prodAudits.push(record),
    });
    cleanups.push(prodDefaultGateway.close);

    const run = h.facade.runs.createRun({
      title: 'Section 70 Production Default Timeout Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: h.extAgentId,
      initialStatus: 'pending',
    });
    h.facade.bindRunToTeam(run.id, h.teamId);
    h.facade.authorizeRunGrant(run.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'check_updates'],
      allowedRepos: ['repo:alpha'],
      maxAgents: 1,
      maxDispatches: 1,
      maxWakes: 2,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    h.facade.startRun(run.id);
    const task1 = h.facade.runs.createTask({
      runId: run.id,
      projectId: 'proj_alpha',
      title: 'Task exceeding production 8s default gateway timeout',
      description: 'Production default requestTimeoutMs proof',
    });

    let sendCount = 0;
    let enteredResolve!: () => void;
    const sendEntered = new Promise<void>((resolve) => {
      enteredResolve = resolve;
    });
    let releaseSend!: () => void;
    const sendGate = new Promise<void>((resolve) => {
      releaseSend = resolve;
    });
    const managed = h.ctx.agents.managed!;
    const origSend = managed.send.bind(managed);
    vi.spyOn(managed, 'send').mockImplementation(async (sessionId, input, opts) => {
      sendCount += 1;
      if (sendCount === 1) {
        enteredResolve();
        await sendGate;
      }
      return origSend(sessionId, input, opts);
    });

    const reqId = 's70-prod-8s-001';
    const startedAt = Date.now();
    const timedOutFetch = fetch(prodDefaultGateway.url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${h.clientToken}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 7001,
        method: 'tools/call',
        params: {
          name: 'orchestrate',
          arguments: {
            team_id: h.teamId,
            action: 'dispatch_task',
            args: { run_id: run.id, task_id: task1.id, repo_key: 'repo:alpha' },
            request_id: reqId,
          },
        },
      }),
    });

    await sendEntered;
    const timedOutRes = await timedOutFetch;
    const elapsedMs = Date.now() - startedAt;
    expect(timedOutRes.status).toBe(408);
    expect(JSON.parse(await timedOutRes.text())).toEqual({ error: 'REQUEST_TIMEOUT' });
    expect(elapsedMs).toBeGreaterThanOrEqual(7_500);
    expect(elapsedMs).toBeLessThan(15_000);
    expect(prodAudits.some((a) => a.outcome === 'REQUEST_TIMEOUT')).toBe(true);

    // Release gated send and verify idempotent retry recovers the single real dispatch with 0 duplicates!
    const retryPromise = h.client.callTool({
      name: 'orchestrate',
      arguments: {
        team_id: h.teamId,
        action: 'dispatch_task',
        args: { run_id: run.id, task_id: task1.id, repo_key: 'repo:alpha' },
        request_id: reqId,
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    releaseSend();

    const retryRes = await retryPromise;
    expect(retryRes.isError).toBeFalsy();
    expect(structuredData(retryRes).refused).toBe(false);
    expect(structuredData(retryRes).replayed).toBe(true);
    const dispatches = h.facade.runs.listDispatches({ runId: run.id });
    expect(dispatches).toHaveLength(1);
    expect(JSON.parse(String(structuredData(retryRes).result)).dispatchId).toBe(dispatches[0]!.id);
    expect(sendCount).toBe(1);

    const workerTurn = await waitFor(() => h.standIn.calls[0]);
    workerTurn.reply('Done after real 8s production default timeout');
    await waitFor(() => (h.facade.runs.getDispatch(dispatches[0]!.id)?.executionState === 'execution_ended' ? true : undefined));
    await h.facade.flushSettlements();
  }, 60_000);
});
