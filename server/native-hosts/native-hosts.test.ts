import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeArchitectureTrackIdSchema, type NativeWorkspaceOverviewSnapshot } from '../../shared/native-architecture-contracts.js';
import { createContext, type AppContext } from '../app.js';
import { LatticeDb } from '../db/lattice-db.js';
import { loadConfig } from '../config.js';
import { GcpComputeProvider, type GcpHttpRequest, type GcpHttpResponse } from '../compute/index.js';
import { HEADLESS_HOST_RECOVERY_VAULT_FILE, HeadlessHostLoopbackServer } from '../headless-host/index.js';
import { MemoryProtector } from '../lib/dpapi.js';
import { gitExecutable } from '../lib/git-safety.js';
import { pageCookieName, readPageKey } from '../lib/page-key.js';
import { startServer } from '../start.js';
import type { TerminalJobs } from '../terminal/manager.js';
import { offeredAction, offeredActions, voiceOfferedFor } from '../voice/actions.js';
import { RustWin32BrokerClient } from '../process/host.js';
import { WorktreeService } from '../orchestration/worktrees.js';
import {
  anyNativeHostEnabled,
  DEFAULT_NATIVE_HOST_FLAGS,
  defaultProviderV3ForEnv,
  isAgentRegistryReadEnabled,
  isAgentsSqliteEnabled,
  isProviderBrokerEnabled,
  isRoomsCompareEnabled,
  isRoomsSqliteEnabled,
  isRuntimeHostRoutingEnabled,
  isWorktreePoolUseEnabled,
  NATIVE_PROCESS_HOST_SWITCH,
  readNativeHostFlags,
} from './flags.js';
import { NativeHostsManager, type NativeHostsStatus } from './manager.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function findFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort cleanup */
    }
  }
});

describe('WP-2 A1 feature-flagged native host integration', () => {
  it('keeps all native hosts OFF by default and parses master, subset, and per-host overrides', () => {
    const defaults = readNativeHostFlags({});
    expect(defaults).toEqual({
      processHost: false,
      fsWatch: false,
      terminalHost: false,
      runtimeHost: false,
      shadowDb: false,
      providerV3: false,
      orchestrationV2: false,
      voiceSwarm: false,
      worktreePool: false,
      headlessHost: false,
      compute: false,
      providerBroker: false,
      agentRegistryRead: false,
      agentsSqlite: false,
      roomsSqlite: false,
      roomsCompare: false,
      worktreePoolUse: false,
    });
    expect(anyNativeHostEnabled(defaults)).toBe(false);
    expect(isProviderBrokerEnabled({})).toBe(false);
    expect(isAgentRegistryReadEnabled({})).toBe(false);
    expect(isAgentsSqliteEnabled({})).toBe(false);
    expect(isRoomsSqliteEnabled({})).toBe(false);
    expect(isRoomsCompareEnabled({})).toBe(false);
    expect(isWorktreePoolUseEnabled({})).toBe(false);

    const masterOn = readNativeHostFlags({ LATTICE_NATIVE_HOSTS: 'on' });
    expect(masterOn).toEqual({
      processHost: true,
      fsWatch: true,
      terminalHost: true,
      runtimeHost: true,
      shadowDb: false,
      providerV3: false,
      orchestrationV2: false,
      voiceSwarm: false,
      worktreePool: false,
      headlessHost: false,
      compute: false,
      providerBroker: false,
      agentRegistryRead: false,
      agentsSqlite: false,
      roomsSqlite: false,
      roomsCompare: false,
      worktreePoolUse: false,
    });
    expect(anyNativeHostEnabled(masterOn)).toBe(true);

    const subset = readNativeHostFlags({ LATTICE_NATIVE_HOSTS: 'process,watcher' });
    expect(subset).toEqual({
      processHost: true,
      fsWatch: true,
      terminalHost: false,
      runtimeHost: false,
      shadowDb: false,
      providerV3: false,
      orchestrationV2: false,
      voiceSwarm: false,
      worktreePool: false,
      headlessHost: false,
      compute: false,
      providerBroker: false,
      agentRegistryRead: false,
      agentsSqlite: false,
      roomsSqlite: false,
      roomsCompare: false,
      worktreePoolUse: false,
    });

    const overrides = readNativeHostFlags({
      LATTICE_NATIVE_HOSTS: '1',
      LATTICE_NATIVE_TERMINAL_HOST: 'off',
      LATTICE_NATIVE_SHADOW_DB: 'true',
      LATTICE_NATIVE_PROVIDER_V3: 'on',
      LATTICE_NATIVE_ORCHESTRATION: 'on',
      LATTICE_NATIVE_WORKTREE_POOL: '1',
      LATTICE_NATIVE_HEADLESS_HOST: 'true',
      LATTICE_NATIVE_COMPUTE: 'yes',
      LATTICE_NATIVE_PROVIDER_BROKER: 'on',
      LATTICE_NATIVE_AGENT_REGISTRY_READ: '1',
      LATTICE_NATIVE_AGENTS_SQLITE: 'on',
      LATTICE_NATIVE_ROOMS_SQLITE: 'true',
      LATTICE_NATIVE_ROOMS_COMPARE: 'yes',
      LATTICE_NATIVE_WORKTREE_POOL_USE: 'on',
    });
    expect(overrides).toEqual({
      processHost: true,
      fsWatch: true,
      terminalHost: false,
      runtimeHost: true,
      shadowDb: true,
      providerV3: true,
      orchestrationV2: true,
      voiceSwarm: false,
      worktreePool: true,
      headlessHost: true,
      compute: true,
      providerBroker: true,
      agentRegistryRead: true,
      agentsSqlite: true,
      roomsSqlite: true,
      roomsCompare: true,
      worktreePoolUse: true,
    });
    expect(isProviderBrokerEnabled({ LATTICE_NATIVE_PROVIDER_BROKER: 'on' })).toBe(true);
    expect(isAgentRegistryReadEnabled({ LATTICE_NATIVE_AGENT_REGISTRY_READ: '1' })).toBe(true);
    expect(isAgentsSqliteEnabled({ LATTICE_NATIVE_AGENTS_SQLITE: 'on' })).toBe(true);
    expect(isRoomsSqliteEnabled({ LATTICE_NATIVE_ROOMS_SQLITE: 'true' })).toBe(true);
    expect(isRoomsCompareEnabled({ LATTICE_NATIVE_ROOMS_COMPARE: 'yes' })).toBe(true);
    expect(isWorktreePoolUseEnabled({ LATTICE_NATIVE_WORKTREE_POOL_USE: 'on' })).toBe(true);

    const providerV3Only = readNativeHostFlags({ LATTICE_NATIVE_PROVIDER_V3: 'on' });
    expect(providerV3Only).toEqual({
      processHost: false,
      fsWatch: false,
      terminalHost: false,
      runtimeHost: false,
      shadowDb: false,
      providerV3: true,
      orchestrationV2: false,
      voiceSwarm: false,
      worktreePool: false,
      headlessHost: false,
      compute: false,
      providerBroker: false,
      agentRegistryRead: false,
      agentsSqlite: false,
      roomsSqlite: false,
      roomsCompare: false,
      worktreePoolUse: false,
    });
    expect(anyNativeHostEnabled(providerV3Only)).toBe(true);

    const trackTokens = readNativeHostFlags({ LATTICE_NATIVE_HOSTS: 'orchestration,worktree-pool,headless-host,compute,provider-broker' });
    expect(trackTokens).toEqual({
      processHost: false,
      fsWatch: false,
      terminalHost: false,
      runtimeHost: false,
      shadowDb: false,
      providerV3: false,
      orchestrationV2: true,
      voiceSwarm: false,
      worktreePool: true,
      headlessHost: true,
      compute: true,
      providerBroker: true,
      agentRegistryRead: false,
      agentsSqlite: false,
      roomsSqlite: false,
      roomsCompare: false,
      worktreePoolUse: false,
    });

    // Explicitly opting into LATTICE_NATIVE_WORKTREE_POOL_USE enables worktreePool unless LATTICE_NATIVE_WORKTREE_POOL=off.
    const poolUseOn = readNativeHostFlags({ LATTICE_NATIVE_WORKTREE_POOL_USE: 'on' });
    expect(poolUseOn.worktreePoolUse).toBe(true);
    expect(poolUseOn.worktreePool).toBe(true);
    expect(anyNativeHostEnabled(poolUseOn)).toBe(true);
    const poolUseWithExplicitOff = readNativeHostFlags({
      LATTICE_NATIVE_WORKTREE_POOL_USE: 'on',
      LATTICE_NATIVE_WORKTREE_POOL: 'off',
    });
    expect(poolUseWithExplicitOff.worktreePoolUse).toBe(true);
    expect(poolUseWithExplicitOff.worktreePool).toBe(false);
    expect(anyNativeHostEnabled(poolUseWithExplicitOff)).toBe(false);
  });

  it('defaults Provider V3 ON in the v2 channel only, honors explicit off overrides, and keeps non-live S7.2 isolation', async () => {
    expect(defaultProviderV3ForEnv({})).toBe(false);
    expect(defaultProviderV3ForEnv({ LATTICE_INSTALL_CHANNEL: 'v1' })).toBe(false);
    expect(defaultProviderV3ForEnv({ LATTICE_INSTALL_CHANNEL: 'v2' })).toBe(true);
    expect(defaultProviderV3ForEnv({ LATTICE_INSTALL_CHANNEL: ' V2 ' })).toBe(true);
    expect(defaultProviderV3ForEnv({ LATTICE_INSTALL_CHANNEL: 'other' })).toBe(false);

    const v2Default = readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' });
    expect(v2Default).toEqual({
      processHost: true,
      fsWatch: true,
      terminalHost: true,
      runtimeHost: true,
      shadowDb: true,
      providerV3: true,
      orchestrationV2: true,
      voiceSwarm: false,
      worktreePool: true,
      headlessHost: false,
      compute: false,
      providerBroker: true,
      agentRegistryRead: true,
      agentsSqlite: false,
      roomsSqlite: false,
      roomsCompare: true,
      worktreePoolUse: false,
    });
    expect(isRuntimeHostRoutingEnabled({ LATTICE_INSTALL_CHANNEL: 'v2' })).toBe(true);
    expect(isAgentRegistryReadEnabled({ LATTICE_INSTALL_CHANNEL: 'v2' })).toBe(true);
    expect(isWorktreePoolUseEnabled({ LATTICE_INSTALL_CHANNEL: 'v2' })).toBe(false);
    expect(isRoomsCompareEnabled({ LATTICE_INSTALL_CHANNEL: 'v2' })).toBe(true);
    expect(anyNativeHostEnabled(v2Default)).toBe(true);

    // Stage 3A: v2 opt-outs disable agentRegistryRead cleanly while keeping shadowDb intact when opted out individually.
    const v2ArrOff = readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_AGENT_REGISTRY_READ: 'off' });
    expect(v2ArrOff.agentRegistryRead).toBe(false);
    expect(v2ArrOff.shadowDb).toBe(true);
    expect(isAgentRegistryReadEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_AGENT_REGISTRY_READ: 'off' })).toBe(false);

    const v2ShadowOff = readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_SHADOW_DB: 'off' });
    expect(v2ShadowOff.shadowDb).toBe(false);
    expect(v2ShadowOff.agentRegistryRead).toBe(false);
    expect(isAgentRegistryReadEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_SHADOW_DB: 'off' })).toBe(false);

    const v2ShadowOffArrOn = readNativeHostFlags({
      LATTICE_INSTALL_CHANNEL: 'v2',
      LATTICE_NATIVE_SHADOW_DB: 'off',
      LATTICE_NATIVE_AGENT_REGISTRY_READ: 'on',
    });
    expect(v2ShadowOffArrOn.shadowDb).toBe(false);
    expect(v2ShadowOffArrOn.agentRegistryRead).toBe(true);

    // The Swarm engine is on by default in v2 (the owner, 2026-12-10); its opt-out turns it off, and explicit opt-in keeps it on.
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_ORCHESTRATION: 'on' }).orchestrationV2).toBe(true);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_HOSTS: 'orchestration' }).orchestrationV2).toBe(true);
    for (const offVal of ['off', '0', 'false', 'no']) expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_ORCHESTRATION: offVal }).orchestrationV2).toBe(false);

    for (const offVal of ['off', '0', 'false', 'no']) {
      const v2AllOff = readNativeHostFlags({
        LATTICE_INSTALL_CHANNEL: 'v2',
        LATTICE_NATIVE_PROCESS_HOST: offVal,
        LATTICE_NATIVE_WATCHER: offVal,
        LATTICE_NATIVE_TERMINAL_HOST: offVal,
        LATTICE_NATIVE_SHADOW_DB: offVal,
        LATTICE_NATIVE_PROVIDER_V3: offVal,
        LATTICE_NATIVE_PROVIDER_BROKER: offVal,
        LATTICE_NATIVE_ORCHESTRATION: offVal,
        LATTICE_NATIVE_WORKTREE_POOL: offVal,
        LATTICE_NATIVE_ROOMS_COMPARE: offVal,
      });
      expect(v2AllOff).toEqual({
        processHost: false,
        fsWatch: false,
        terminalHost: false,
        runtimeHost: false,
        shadowDb: false,
        providerV3: false,
        orchestrationV2: false,
        voiceSwarm: false,
        worktreePool: false,
        headlessHost: false,
        compute: false,
        providerBroker: false,
        agentRegistryRead: false,
        agentsSqlite: false,
        roomsSqlite: false,
        roomsCompare: false,
        worktreePoolUse: false,
      });
      expect(anyNativeHostEnabled(v2AllOff)).toBe(false);
    }

    const v2MasterOff = readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_HOSTS: 'off' });
    expect(v2MasterOff.providerV3).toBe(true);
    expect(v2MasterOff.shadowDb).toBe(true);
    expect(v2MasterOff.agentRegistryRead).toBe(true);
    // the master switch never toggles the Swarm engine, which stays at its v2 default (on)
    expect(v2MasterOff.orchestrationV2).toBe(true);
    expect(v2MasterOff.worktreePool).toBe(true);
    expect(v2MasterOff.worktreePoolUse).toBe(false);
    expect(v2MasterOff.roomsCompare).toBe(true);
    expect(v2MasterOff.processHost).toBe(false);
    expect(v2MasterOff.providerBroker).toBe(false);
    expect(v2MasterOff.fsWatch).toBe(false);
    expect(v2MasterOff.terminalHost).toBe(false);
    expect(v2MasterOff.runtimeHost).toBe(false);
    expect(isProviderBrokerEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_HOSTS: 'off' })).toBe(false);

    const v2ProcessHostOff = readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_PROCESS_HOST: 'off' });
    expect(v2ProcessHostOff.processHost).toBe(false);
    expect(v2ProcessHostOff.providerBroker).toBe(false);
    expect(isProviderBrokerEnabled({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_PROCESS_HOST: 'off' })).toBe(false);

    const v2MasterOffBrokerOn = readNativeHostFlags({
      LATTICE_INSTALL_CHANNEL: 'v2',
      LATTICE_NATIVE_HOSTS: 'off',
      LATTICE_NATIVE_PROVIDER_BROKER: 'on',
    });
    expect(v2MasterOffBrokerOn.processHost).toBe(false);
    expect(v2MasterOffBrokerOn.providerBroker).toBe(true);
    expect(isProviderBrokerEnabled({
      LATTICE_INSTALL_CHANNEL: 'v2',
      LATTICE_NATIVE_HOSTS: 'off',
      LATTICE_NATIVE_PROVIDER_BROKER: 'on',
    })).toBe(true);

    const v2ProcessHostOffBrokerOn = readNativeHostFlags({
      LATTICE_INSTALL_CHANNEL: 'v2',
      LATTICE_NATIVE_PROCESS_HOST: 'off',
      LATTICE_NATIVE_PROVIDER_BROKER: 'on',
    });
    expect(v2ProcessHostOffBrokerOn.processHost).toBe(false);
    expect(v2ProcessHostOffBrokerOn.providerBroker).toBe(true);
    expect(isProviderBrokerEnabled({
      LATTICE_INSTALL_CHANNEL: 'v2',
      LATTICE_NATIVE_PROCESS_HOST: 'off',
      LATTICE_NATIVE_PROVIDER_BROKER: 'on',
    })).toBe(true);

    const v1MasterOn = readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v1', LATTICE_NATIVE_HOSTS: 'on' });
    expect(v1MasterOn.providerV3).toBe(false);
    expect(v1MasterOn.processHost).toBe(true);
    expect(v1MasterOn.providerBroker).toBe(false);
    expect(isProviderBrokerEnabled({ LATTICE_INSTALL_CHANNEL: 'v1', LATTICE_NATIVE_HOSTS: 'on' })).toBe(false);

    // S7.2 isolation: non-live createContext ignores ambient LATTICE_INSTALL_CHANNEL=v2.
    const nonLiveDir = makeTempDir('lattice-v2-nonlive-');
    const cfg = loadConfig({ dataDir: nonLiveDir, vaultPath: path.join(nonLiveDir, 'missing-vault'), port: await findFreePort() });
    const prevChannel = process.env.LATTICE_INSTALL_CHANNEL;
    process.env.LATTICE_INSTALL_CHANNEL = 'v2';
    let nonLiveCtx: AppContext | undefined;
    try {
      nonLiveCtx = createContext(cfg, { seedReal: false, discoverVault: false });
      expect(nonLiveCtx.nativeHosts?.status().providerV3.enabled).toBe(false);
      expect(nonLiveCtx.nativeHosts?.status().providerV3.routing).toBe('off');
    } finally {
      if (nonLiveCtx) await nonLiveCtx.nativeHosts?.stop();
      if (prevChannel === undefined) delete process.env.LATTICE_INSTALL_CHANNEL;
      else process.env.LATTICE_INSTALL_CHANNEL = prevChannel;
    }

    // /api/native-hosts/status reflects v2 default ON vs explicit v2 opt-out.
    const onDir = makeTempDir('lattice-v2-v3-on-');
    const onPort = await findFreePort();
    const onService = await startServer({
      config: loadConfig({ dataDir: onDir, vaultPath: path.join(onDir, 'missing-vault'), port: onPort }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' }),
    });
    try {
      const key = readPageKey(onDir);
      const res = await fetch(`${onService.url}/api/native-hosts/status`, { headers: { cookie: `${pageCookieName(onPort)}=${key}` } });
      expect(res.status).toBe(200);
      const status = (await res.json()) as NativeHostsStatus;
      expect(status.channel).toBe('v1');
      expect(status.providerV3.enabled).toBe(true);
      expect(status.providerV3.routing).toBe('ready-v3-facade');
      // A4: non-v2 /api/workspace omits installChannel so v1 cold-parking stays OFF and Swarm rail stays hidden.
      const wsResV1 = await fetch(`${onService.url}/api/workspace`, { headers: { cookie: `${pageCookieName(onPort)}=${key}` } });
      expect(wsResV1.status).toBe(200);
      const wsV1 = (await wsResV1.json()) as { installChannel?: string };
      expect(wsV1.installChannel).toBeUndefined();
    } finally {
      await onService.stop();
    }

    const offDir = makeTempDir('lattice-v2-v3-off-');
    const offPort = await findFreePort();
    const offService = await startServer({
      config: loadConfig({ dataDir: offDir, vaultPath: path.join(offDir, 'missing-vault'), port: offPort }),
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_PROVIDER_V3: 'off' }),
    });
    try {
      const key = readPageKey(offDir);
      const res = await fetch(`${offService.url}/api/native-hosts/status`, { headers: { cookie: `${pageCookieName(offPort)}=${key}` } });
      expect(res.status).toBe(200);
      const status = (await res.json()) as NativeHostsStatus;
      expect(status.providerV3.enabled).toBe(false);
      expect(status.providerV3.routing).toBe('off');
    } finally {
      await offService.stop();
    }
  }, 30_000);

  it('enforces Stage 1 Candidate 2 runtimeHost and routing precedence matrix across v1/v2, masterOff, processHost, and S7.2 defaults', () => {
    const cases: ReadonlyArray<{
      label: string;
      env: NodeJS.ProcessEnv;
      runtimeHost: boolean;
      routing: boolean;
    }> = [
      { label: 'v1 default', env: { LATTICE_INSTALL_CHANNEL: 'v1' }, runtimeHost: false, routing: false },
      { label: 'v1 + LATTICE_NATIVE_HOSTS=on', env: { LATTICE_INSTALL_CHANNEL: 'v1', LATTICE_NATIVE_HOSTS: 'on' }, runtimeHost: true, routing: false },
      { label: 'v1 + LATTICE_NATIVE_RUNTIME_HOST=on', env: { LATTICE_INSTALL_CHANNEL: 'v1', LATTICE_NATIVE_RUNTIME_HOST: 'on' }, runtimeHost: true, routing: false },
      { label: 'v1 + LATTICE_NATIVE_RUNTIME_HOST_ROUTE=on', env: { LATTICE_INSTALL_CHANNEL: 'v1', LATTICE_NATIVE_RUNTIME_HOST_ROUTE: 'on' }, runtimeHost: false, routing: true },
      { label: 'v2 default', env: { LATTICE_INSTALL_CHANNEL: 'v2' }, runtimeHost: true, routing: true },
      { label: 'v2 + LATTICE_NATIVE_HOSTS=off', env: { LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_HOSTS: 'off' }, runtimeHost: false, routing: false },
      { label: 'v2 + LATTICE_NATIVE_PROCESS_HOST=off', env: { LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_PROCESS_HOST: 'off' }, runtimeHost: false, routing: false },
      {
        label: 'v2 + LATTICE_NATIVE_HOSTS=off + LATTICE_NATIVE_PROCESS_HOST=on (masterOff respected)',
        env: { LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_HOSTS: 'off', LATTICE_NATIVE_PROCESS_HOST: 'on' },
        runtimeHost: false,
        routing: false,
      },
      { label: 'v2 + LATTICE_NATIVE_RUNTIME_HOST=off', env: { LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_RUNTIME_HOST: 'off' }, runtimeHost: false, routing: false },
      {
        label: 'v2 + LATTICE_NATIVE_RUNTIME_HOST_ROUTE=off (standby host without routing preserved)',
        env: { LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_RUNTIME_HOST_ROUTE: 'off' },
        runtimeHost: true,
        routing: false,
      },
      {
        label: 'v2 + LATTICE_NATIVE_RUNTIME_HOST=off + LATTICE_NATIVE_RUNTIME_HOST_ROUTE=on',
        env: { LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_RUNTIME_HOST: 'off', LATTICE_NATIVE_RUNTIME_HOST_ROUTE: 'on' },
        runtimeHost: false,
        routing: true,
      },
      {
        label: 'v2 + LATTICE_NATIVE_HOSTS=off + LATTICE_NATIVE_RUNTIME_HOST=on',
        env: { LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_HOSTS: 'off', LATTICE_NATIVE_RUNTIME_HOST: 'on' },
        runtimeHost: true,
        routing: true,
      },
      {
        label: 'v2 + LATTICE_NATIVE_PROCESS_HOST=off + LATTICE_NATIVE_RUNTIME_HOST=on',
        env: { LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_PROCESS_HOST: 'off', LATTICE_NATIVE_RUNTIME_HOST: 'on' },
        runtimeHost: true,
        routing: true,
      },
    ];

    for (const c of cases) {
      expect(readNativeHostFlags(c.env).runtimeHost, `${c.label}: runtimeHost`).toBe(c.runtimeHost);
      expect(isRuntimeHostRoutingEnabled(c.env), `${c.label}: isRuntimeHostRoutingEnabled`).toBe(c.routing);
    }

    // S7.2 non-live test isolation invariant: static defaults keep runtimeHost OFF.
    expect(DEFAULT_NATIVE_HOST_FLAGS.runtimeHost).toBe(false);
  });

  it('starts zero native hosts and creates zero SQLite files when switch is OFF (default)', async () => {
    const dataDir = makeTempDir('lattice-a1-off-');
    const port = await findFreePort();
    const config = loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault'), port });

    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
    });

    try {
      // Unauthenticated /api/health response keys remain untouched.
      const healthRes = await fetch(`${service.url}/api/health`);
      expect(healthRes.status).toBe(200);
      const healthBody = (await healthRes.json()) as Record<string, unknown>;
      expect(Object.keys(healthBody).sort()).toEqual(['name', 'ok', 'version']);

      // /api/native-hosts/status is page-key protected.
      const unauthStatus = await fetch(`${service.url}/api/native-hosts/status`);
      expect(unauthStatus.status).toBe(403);

      const key = readPageKey(dataDir);
      expect(key).toBeTruthy();
      const statusRes = await fetch(`${service.url}/api/native-hosts/status`, {
        headers: { cookie: `${pageCookieName(port)}=${key}` },
      });
      expect(statusRes.status).toBe(200);
      const status = (await statusRes.json()) as NativeHostsStatus;
      expect(status.enabled).toBe(false);
      expect(status.started).toBe(false);
      expect(status.authoritativeStore).toBe('legacy-json');
      expect(status.processHost.active).toBe(false);
      expect(status.fsWatch.active).toBe(false);
      expect(status.terminalHost.active).toBe(false);
      expect(status.runtimeHost.active).toBe(false);
      expect(status.shadowDb.active).toBe(false);
      expect(status.providerV3).toEqual({
        enabled: false,
        active: false,
        routing: 'off',
        registeredDrivers: [],
        activeSessionCount: 0,
        unknownTurnCount: 0,
      });

      expect(fs.existsSync(path.join(dataDir, 'lattice', 'lattice.sqlite'))).toBe(false);
      expect(fs.existsSync(path.join(dataDir, 'lattice'))).toBe(false);
      expect(fs.existsSync(path.join(dataDir, 'native-hosts'))).toBe(false);
    } finally {
      await service.stop();
    }
  }, 30_000);

  it('wires ProcessHost, FsWatchService, TerminalHost, and RuntimeHost behind the switch with clean shutdown', async () => {
    const dataDir = makeTempDir('lattice-a1-on-');
    const watchDir = makeTempDir('lattice-a1-watch-');
    const port = await findFreePort();
    const config = loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault'), port });

    let capturedCtx: AppContext | undefined;
    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: {
        processHost: true,
        fsWatch: true,
        terminalHost: true,
        runtimeHost: true,
        shadowDb: false,
      },
      nativeHostsOptions: {
        allowNonLiveWatch: true,
        fsWatchOptions: { debounceMs: 25, overflowThreshold: 5 },
      },
      contextFactory: (cfg, opts) => {
        capturedCtx = createContext(cfg, opts);
        return capturedCtx;
      },
    });

    try {
      const key = readPageKey(dataDir);
      expect(key).toBeTruthy();

      const statusRes = await fetch(`${service.url}/api/native-hosts/status`, {
        headers: { cookie: `${pageCookieName(port)}=${key}` },
      });
      expect(statusRes.status).toBe(200);
      const rawStatusJson = await statusRes.text();
      const status = JSON.parse(rawStatusJson) as NativeHostsStatus;

      // S3 + S7.3: Status honestly distinguishes live routing from standby hosts and strips PIDs, pipes, and stderr tails.
      expect(status.enabled).toBe(true);
      expect(status.started).toBe(true);
      expect(status.authoritativeStore).toBe('legacy-json');
      expect(status.processHost.active).toBe(true);
      expect(status.fsWatch.active).toBe(true);
      expect(status.fsWatch.routing).toBe('watcher-folder-watch');
      expect(status.terminalHost.active).toBe(true);
      expect(status.terminalHost.standbyReady).toBe(true);
      expect(status.terminalHost.routing).toBe('live-pty-host');
      expect(status.terminalHost.liveSessionCount).toBe(0);
      expect(status.runtimeHost.active).toBe(false);
      expect(status.runtimeHost.standbyReady).toBe(true);
      expect(status.runtimeHost.inProcess).toBe(false);
      expect(status.runtimeHost.survivesServiceRestart).toBe(false);
      expect(status.runtimeHost.routing).toBe('standby-out-of-process-not-wired');
      expect(status.runtimeHost.activeTurnCount).toBe(0);
      expect(status.runtimeHost.uncertainCount).toBe(0);
      expect(status.runtimeHost.quarantinedScopeCount).toBe(0);
      expect(status.shadowDb.enabled).toBe(false);
      expect(status.shadowDb.active).toBe(false);
      expect(rawStatusJson).not.toContain('brokerPid');
      expect(rawStatusJson).not.toContain('hostPid');
      expect(rawStatusJson).not.toContain('nativeStderrTail');
      expect(rawStatusJson).not.toContain('authToken');
      expect(rawStatusJson).not.toContain('\\\\.\\pipe\\');
      expect(fs.existsSync(path.join(dataDir, 'lattice', 'lattice.sqlite'))).toBe(false);
      expect(fs.existsSync(path.join(dataDir, 'lattice'))).toBe(false);

      if (process.platform === 'win32') {
        expect(status.processHost.backend).toBe('rust-broker-5b');
        expect(status.processHost.serviceVerified).toBe(true);
        expect(status.processHost.routing).toBe('terminal-job-custody');
        expect(status.terminalHost.custodyMode).toBe('win32-job');
      }

      // Live out-of-process SupervisedRuntimeHostClient ping & initialized 6-provider ManagedRuntimeHostAdapter.
      const ping = await capturedCtx?.nativeHosts?.runtimeHostClient?.ping();
      expect(ping?.pong).toBe(true);
      expect(capturedCtx?.nativeHosts?.managedRuntimeAdapter).toBeTruthy();

      // S3: Confirm real TerminalManager received the bridged jobs handle (not default runtimeJobs directly).
      const tmJobs = (capturedCtx!.terminals as unknown as { jobs: TerminalJobs }).jobs;
      expect(tmJobs).toBeTruthy();
      if (process.platform === 'win32') {
        const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
          stdio: 'ignore',
          windowsHide: true,
        });
        try {
          expect(sleeper.pid).toBeTruthy();
          const owned = await tmJobs.ownTerminal('terminal:a1-real-tm', sleeper.pid!, process.execPath);
          expect(owned?.pid).toBe(sleeper.pid);

          const exited = new Promise<void>((resolve) => sleeper.once('exit', () => resolve()));
          const ended = await tmJobs.endJob('terminal:a1-real-tm');
          expect(ended.result).toBe('ended');
          expect(ended.remaining).toBe(0);
          await exited;
        } finally {
          if (sleeper.exitCode === null && sleeper.signalCode === null) {
            try { sleeper.kill(); } catch { /* ignore */ }
          }
        }
      }

      // S3: Confirm real WatcherService received the FsWatchService watchFolder adapter and filters secrets + collapses bursts.
      const watcherDeps = (capturedCtx!.watchers as unknown as { deps: { watchFolder?: (folder: string, changed: (rel: string) => void, failed: (err: Error) => void) => { close(): void } } }).deps;
      expect(typeof watcherDeps.watchFolder).toBe('function');
      const seen: string[] = [];
      const errors: Error[] = [];
      const handle = watcherDeps.watchFolder!(watchDir, (rel) => seen.push(rel), (err) => errors.push(err));
      try {
        fs.writeFileSync(path.join(watchDir, 'hermes-key.json'), '{"secret":"no"}');
        fs.writeFileSync(path.join(watchDir, '.env'), 'SECRET=1');
        fs.writeFileSync(path.join(watchDir, 'notes.md'), 'hello');
        await new Promise((r) => setTimeout(r, 200));
        expect(seen).toContain('notes.md');
        expect(seen.some((p) => p.includes('hermes-key.json') || p.includes('.env'))).toBe(false);

        // Trigger overflow burst (> overflowThreshold: 5) and confirm single summary collapse.
        const beforeBurst = seen.length;
        for (let i = 0; i < 12; i++) {
          fs.writeFileSync(path.join(watchDir, `burst-${i}.txt`), `v-${i}`);
        }
        await new Promise((r) => setTimeout(r, 200));
        const burstEvents = seen.slice(beforeBurst);
        expect(burstEvents.some((msg) => msg.includes('multiple files changed'))).toBe(true);
        expect(errors).toEqual([]);
      } finally {
        handle.close();
      }
    } finally {
      await service.stop();
    }

    const postStop = capturedCtx?.nativeHosts?.status();
    expect(postStop?.started).toBe(false);
    expect(postStop?.processHost.active).toBe(false);
    expect(postStop?.fsWatch.active).toBe(false);
    expect(postStop?.terminalHost.standbyReady).toBe(false);
    expect(postStop?.runtimeHost.standbyReady).toBe(false);
  }, 45_000);

  it('closes S7.2: non-live test context ignores stray LATTICE_NATIVE_HOSTS in shell env', () => {
    const prev = process.env.LATTICE_NATIVE_HOSTS;
    process.env.LATTICE_NATIVE_HOSTS = 'on';
    try {
      const dataDir = makeTempDir('lattice-a1-env-iso-');
      const config = loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault') });
      const ctx = createContext(config, { seedReal: false, discoverVault: false });
      expect(ctx.nativeHosts?.status().enabled).toBe(false);
      expect(ctx.nativeHosts?.status().fsWatch.active).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.LATTICE_NATIVE_HOSTS;
      else process.env.LATTICE_NATIVE_HOSTS = prev;
    }
  });

  it('closes S2: terminal bridge preserves ownership on failed cleanup or broker loss and never misroutes to fallback', async () => {
    const dataDir = makeTempDir('lattice-a1-s2-');
    const manager = new NativeHostsManager({
      dataDir,
      flags: { processHost: true, fsWatch: false, terminalHost: false, runtimeHost: false, shadowDb: false },
    });

    let brokerReady = true;
    let failTerminate = true;
    let failRelease = true;
    const fakeRustBroker = {
      health: () => ({ backend: 'rust-broker-5b' as const, ready: brokerReady, serviceVerified: true }),
      ownTerminal: vi.fn(async () => ({
        result: 'attached' as const,
        identity: { pid: 5150, createdAtNs: '999', executablePath: 'pwsh.exe' },
      })),
      terminateTree: vi.fn(async () => {
        if (failTerminate) throw new Error('broker pipe error');
        return { result: 'ended' as const, remaining: 0 };
      }),
      detach: vi.fn(async () => false),
      release: vi.fn(async () => {
        if (failRelease) throw new Error('broker release failed');
        return 'released' as const;
      }),
      shutdown: vi.fn(async () => undefined),
    };
    (manager as unknown as { _processHost: unknown })._processHost = fakeRustBroker;

    const fallbackJobs: TerminalJobs = {
      ownTerminal: vi.fn(async () => undefined),
      endJob: vi.fn(async () => ({ result: 'ended' as const, remaining: 0 })),
      detach: vi.fn(),
      release: vi.fn(async () => 'released' as const),
    };

    const bridge = manager.createTerminalJobsBridge(fallbackJobs);
    const id = await bridge.ownTerminal('terminal:s2-key', 5150, 'pwsh.exe');
    expect(id?.pid).toBe(5150);

    // 1. Failed endJob and failed release keep ownership tracked, never throw unhandled, never touch fallback.
    expect((await bridge.endJob('terminal:s2-key')).result).toBe('refused');
    expect(await bridge.release('terminal:s2-key')).toBe('kept');
    expect(fallbackJobs.endJob).not.toHaveBeenCalled();
    expect(fallbackJobs.release).not.toHaveBeenCalled();

    // 2. Broker goes away while owning the key -> still never misroutes to fallback.
    brokerReady = false;
    expect((await bridge.endJob('terminal:s2-key')).result).toBe('refused');
    expect(await bridge.release('terminal:s2-key')).toBe('kept');
    bridge.detach('terminal:s2-key');
    expect(fallbackJobs.endJob).not.toHaveBeenCalled();
    expect(fallbackJobs.release).not.toHaveBeenCalled();
    expect(fallbackJobs.detach).not.toHaveBeenCalled();

    // 3. Broker comes back and succeeds -> ownership is cleaned up cleanly.
    brokerReady = true;
    failTerminate = false;
    failRelease = false;
    expect((await bridge.endJob('terminal:s2-key')).result).toBe('ended');
    // Now released from keyOwners -> subsequent endJob returns 'detached' without calling broker or fallback.
    expect((await bridge.endJob('terminal:s2-key')).result).toBe('detached');
    expect(fallbackJobs.endJob).not.toHaveBeenCalled();

    await manager.stop();
  });

  it('degrades cleanly to fallback when native hosts fail startup', async () => {
    const dataDir = makeTempDir('lattice-a1-fallback-');
    const manager = new NativeHostsManager({
      dataDir,
      flags: {
        processHost: true,
        fsWatch: true,
        terminalHost: true,
        runtimeHost: false,
        shadowDb: false,
      },
      processHostOptions: {
        rustBroker: { simulateUnverifiedService: true },
      },
      terminalHostOptions: {
        simulateHostStartFailure: true,
      },
    });

    try {
      await manager.start();
      const status = manager.status();
      expect(status.started).toBe(true);
      expect(status.authoritativeStore).toBe('legacy-json');

      if (process.platform === 'win32') {
        expect(status.processHost.backend).toBe('powershell-fallback');
        expect(status.processHost.routing).toBe('fallback');
      }
      expect(status.terminalHost.active).toBe(false);
      expect(status.terminalHost.standbyReady).toBe(false);
      expect(status.terminalHost.fallbackReason).toBeTruthy();

      // Bridge must transparently route to fallback when Rust broker is not active.
      const fallbackJobs: TerminalJobs = {
        ownTerminal: vi.fn(async () => ({ pid: 4242, createdAt: 1, executable: 'pwsh.exe' })),
        endJob: vi.fn(async () => ({ result: 'ended' as const, remaining: 0 })),
        detach: vi.fn(),
        release: vi.fn(async () => 'released' as const),
      };
      const bridge = manager.createTerminalJobsBridge(fallbackJobs);
      const id = await bridge.ownTerminal('terminal:fallback-test', 4242, 'pwsh.exe');
      expect(id?.pid).toBe(4242);
      expect(fallbackJobs.ownTerminal).toHaveBeenCalledTimes(1);
      expect((await bridge.endJob('terminal:fallback-test')).result).toBe('ended');
      expect(fallbackJobs.endJob).toHaveBeenCalledTimes(1);
    } finally {
      await manager.stop();
    }
  }, 30_000);

  it('opens opt-in additive shadowDb cleanly without claiming write authority', async () => {
    const dataDir = makeTempDir('lattice-a1-shadow-');
    const manager = new NativeHostsManager({
      dataDir,
      flags: {
        processHost: false,
        fsWatch: false,
        terminalHost: false,
        runtimeHost: false,
        shadowDb: true,
      },
    });

    try {
      await manager.start();
      const status = manager.status();
      expect(status.authoritativeStore).toBe('legacy-json');
      expect(status.shadowDb.enabled).toBe(true);
      expect(status.shadowDb.active).toBe(true);
      expect(fs.existsSync(path.join(dataDir, 'lattice', 'lattice.sqlite'))).toBe(true);
      const dbHealth = await manager.shadowDb!.health();
      expect(dbHealth.ok).toBe(true);
      expect(dbHealth.isOpen).toBe(true);
      expect(dbHealth.schemaVersion).toBeGreaterThanOrEqual(3);

      // CP-3.3 additive room shadow hook imports a non-empty room snapshot safely through the single-writer worker
      // without flipping authority (checked via RoomService-shaped snapshot with room, participant, and message).
      const roomHook = manager.createRoomShadowHook();
      const mirrored = await roomHook.mirrorState({
        sourceSha256: 'a'.repeat(64),
        rooms: [
          {
            id: 'room_shadow_1',
            version: 2,
            title: 'Shadow Room',
            cwd: dataDir,
            projectId: 'proj_shadow',
            floor: 'open',
            ordering: 'parallel',
            defaultRecipients: ['part_1'],
            revision: 1,
            participants: [
              { id: 'part_1', handle: 'codex', provider: 'codex', sessionId: 'sess_shadow_1', cursor: 1 },
            ],
            createdAt: '2026-12-03T00:00:00.000Z',
            updatedAt: '2026-12-03T00:00:00.000Z',
          },
        ],
        messages: [
          {
            seq: 1,
            roomId: 'room_shadow_1',
            author: 'user',
            text: 'Hello shadow room',
            at: '2026-12-03T00:00:01.000Z',
            recipients: ['part_1'],
            kind: 'message',
          },
        ],
        deliveries: [],
        nextSeq: { room_shadow_1: 2 },
      });
      expect(mirrored).toEqual({ mirrored: true });
      const schemaMarker = JSON.parse(fs.readFileSync(path.join(dataDir, 'lattice', 'schema.json'), 'utf8')) as { ignoredByOlder?: boolean };
      expect(schemaMarker.ignoredByOlder).toBe(true);
    } finally {
      await manager.stop();
    }
  }, 30_000);

  it('keeps LATTICE_NATIVE_PROVIDER_V3 OFF by default, honors explicit test opt-in, and truthfully distinguishes standby vs live routing', async () => {
    // 1. Non-live context ignores stray LATTICE_NATIVE_PROVIDER_V3 alone in process.env (S7.2).
    const prevV3 = process.env.LATTICE_NATIVE_PROVIDER_V3;
    const prevAllow = process.env.LATTICE_TEST_ALLOW_PROVIDER_V3;
    process.env.LATTICE_NATIVE_PROVIDER_V3 = 'on';
    delete process.env.LATTICE_TEST_ALLOW_PROVIDER_V3;
    try {
      const isoDir = makeTempDir('lattice-v3-env-iso-');
      const isoCfg = loadConfig({ dataDir: isoDir, vaultPath: path.join(isoDir, 'missing-vault') });
      const isoCtx = createContext(isoCfg, { seedReal: false, discoverVault: false });
      expect(isoCtx.nativeHosts?.flags.providerV3).toBe(false);
      expect(isoCtx.agents.managed?.providerV3).toBeUndefined();

      // Explicit Vitest switch-ON opt-in (BOTH LATTICE_NATIVE_PROVIDER_V3=on AND LATTICE_TEST_ALLOW_PROVIDER_V3=on) activates V3!
      process.env.LATTICE_TEST_ALLOW_PROVIDER_V3 = 'on';
      const optInDir = makeTempDir('lattice-v3-test-optin-');
      const optInCfg = loadConfig({ dataDir: optInDir, vaultPath: path.join(optInDir, 'missing-vault') });
      const optInCtx = createContext(optInCfg, { seedReal: false, discoverVault: false });
      expect(optInCtx.nativeHosts?.flags.providerV3).toBe(true);
      expect(optInCtx.agents.managed?.providerV3).toBe(optInCtx.nativeHosts?.providerV3);
      // Fault 11: Before any turn routes through V3, status MUST report `ready-v3-facade` (`active: false`).
      expect(optInCtx.nativeHosts?.status().providerV3.routing).toBe('ready-v3-facade');
      expect(optInCtx.nativeHosts?.status().providerV3.active).toBe(false);
      await optInCtx.nativeHosts?.stop();
    } finally {
      if (prevV3 === undefined) delete process.env.LATTICE_NATIVE_PROVIDER_V3;
      else process.env.LATTICE_NATIVE_PROVIDER_V3 = prevV3;
      if (prevAllow === undefined) delete process.env.LATTICE_TEST_ALLOW_PROVIDER_V3;
      else process.env.LATTICE_TEST_ALLOW_PROVIDER_V3 = prevAllow;
    }

    const expectedDefaultDrivers = ['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local-strata', 'local-hermes'];

    // 2. Unbound NativeHostsManager (NOT wired to ManagedSessions) MUST report `standby-v3-facade` (`active: false`)
    //    even after registering all 7 default V3 drivers!
    const unboundDir = makeTempDir('lattice-v3-unbound-');
    const unboundMgr = new NativeHostsManager({
      dataDir: unboundDir,
      live: false,
      flags: { providerV3: true },
    });
    try {
      await unboundMgr.start();
      expect(unboundMgr.providerV3).toBeTruthy();
      expect(unboundMgr.status().providerV3).toEqual({
        enabled: true,
        active: false,
        routing: 'standby-v3-facade',
        registeredDrivers: expectedDefaultDrivers,
        activeSessionCount: 0,
        unknownTurnCount: 0,
      });
    } finally {
      await unboundMgr.stop();
    }

    // 3. Bound server (`startServer` + `createContext` wiring ManagedSessions to ProviderV3Facade)
    //    registers all 7 default drivers on real dataDir and reports `live-v3-facade` (`active: true`) over HTTP!
    const dataDir = makeTempDir('lattice-v3-optin-');
    const port = await findFreePort();
    const config = loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault'), port });
    let capturedCtx: AppContext | undefined;

    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { providerV3: true },
      contextFactory: (cfg, opts) => {
        capturedCtx = createContext(cfg, opts);
        return capturedCtx;
      },
    });

    try {
      const key = readPageKey(dataDir);
      expect(key).toBeTruthy();

      const facade = capturedCtx?.nativeHosts?.providerV3;
      expect(facade).toBeTruthy();
      expect(capturedCtx?.agents.managed?.providerV3).toBe(facade);
      expect(facade!.isBoundToManagedSessions).toBe(true);

      const resReady = await fetch(`${service.url}/api/native-hosts/status`, {
        headers: { cookie: `${pageCookieName(port)}=${key}` },
      });
      expect(resReady.status).toBe(200);
      const rawReady = await resReady.text();
      const statusReady = JSON.parse(rawReady) as NativeHostsStatus;
      // Fault 11: Bound with drivers registered BEFORE any turn routes -> `ready-v3-facade` (`active: false`).
      expect(statusReady.providerV3).toEqual({
        enabled: true,
        active: false,
        routing: 'ready-v3-facade',
        registeredDrivers: expectedDefaultDrivers,
        activeSessionCount: 0,
        unknownTurnCount: 0,
      });
      expect(rawReady).not.toContain('brokerPid');
      expect(rawReady).not.toContain('hostPid');
      expect(rawReady).not.toContain('authToken');
      expect(rawReady).not.toContain('\\\\.\\pipe\\');

      // Once a turn actually routes through V3 (`turnsStarted > 0`), status transitions to `live-v3-facade` (`active: true`)!
      const localCaps = {
        streaming: true,
        cooperativeStop: true,
        interactiveApprovals: false,
        interactiveQuestions: false,
        hostTools: false,
        mcpGating: false,
        mcpReadOnly: false,
        attachments: false,
        directImages: false,
        toolPictures: false,
        nativeTitleSync: false,
        ephemeralHelperMode: true,
        backgroundTasks: false,
        subagents: false,
        fork: false,
        rewind: false,
        compact: false,
        confinementModes: ['read-only', 'project-restricted', 'standard-local', 'trusted'] as const,
      };
      facade!.registerDriver(
        {
          id: 'claude',
          lifecycle: 'persistent',
          capabilities: localCaps,
          async openSession(spec) {
            return {
              sessionId: spec.sessionId,
              provider: 'claude',
              lifecycle: 'persistent',
              visibility: spec.visibility,
              capabilities: localCaps,
              async dispatchTurn(input, sink) {
                sink.acknowledged?.(`t-${input.operationId}`);
                return {
                  operationId: input.operationId,
                  state: 'finished',
                  text: 'ok',
                  executionEnded: true,
                  resourceState: 'resources_released',
                };
              },
              async cancelTurn() {
                return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true };
              },
              async close() { /* noop */ },
            };
          },
        },
        { replace: true },
      );
      await facade!.openOrResume({
        sessionId: 'sess-status-live',
        provider: 'claude',
        cwd: dataDir,
        visibility: 'durable',
        confinement: 'project-restricted',
      });
      await facade!.sendTurn({
        operationId: 'op-status-live-1',
        orderingScope: 'sess-status-live',
        sessionId: 'sess-status-live',
        fencingEpoch: 1,
        text: 'trigger live status',
      });
      const resLive = await fetch(`${service.url}/api/native-hosts/status`, {
        headers: { cookie: `${pageCookieName(port)}=${key}` },
      });
      expect(resLive.status).toBe(200);
      const rawLive = await resLive.text();
      const statusLive = JSON.parse(rawLive) as NativeHostsStatus;
      expect(statusLive.providerV3.routing).toBe('live-v3-facade');
      expect(statusLive.providerV3.active).toBe(true);
      expect(rawLive).not.toContain('nativeStderrTail');
    } finally {
      await service.stop();
    }

    expect(capturedCtx?.nativeHosts?.providerV3).toBeUndefined();
    expect(capturedCtx?.nativeHosts?.status().providerV3.routing).toBe('off');
  }, 30_000);

  it('keeps Provider V3 corrupt send-ledger error latched across NativeHostsManager restarts until acknowledged', async () => {
    const dataDir = makeTempDir('lattice-nh-corrupt-');
    const ledgerPath = path.join(dataDir, 'provider-v3', 'send-ledger.json');
    fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
    fs.writeFileSync(ledgerPath, '{corrupt::json', 'utf8');

    const mgr1 = new NativeHostsManager({ dataDir, live: false, flags: { providerV3: true } });
    expect(mgr1.status().providerV3.routing).toBe('error');
    const alert = mgr1.corruptLedgerAlert();
    expect(alert?.acknowledged).toBe(false);
    const quarantinedFile = path.join(path.dirname(ledgerPath), alert!.quarantinedFile);
    expect(fs.existsSync(quarantinedFile)).toBe(true);
    await mgr1.stop();

    // Fresh manager restart on same dataDir MUST still report routing='error'!
    const mgr2 = new NativeHostsManager({ dataDir, live: false, flags: { providerV3: true } });
    expect(mgr2.status().providerV3.routing).toBe('error');
    expect(mgr2.status().providerV3.error).toContain(alert!.quarantinedFile);
    const ack = mgr2.acknowledgeCorruptLedger('Reviewed quarantine file');
    expect(ack.ok).toBe(true);
    expect(ack.acknowledged).toBe(true);
    expect(ack.quarantinedFile).toBe(alert!.quarantinedFile);
    expect(ack.affectedConversations).toEqual([]);
    expect(ack.unparseable).toBe(true);
    expect(fs.existsSync(quarantinedFile)).toBe(true);
    await mgr2.stop();

    // Third restart after explicit acknowledgement boots cleanly.
    const mgr3 = new NativeHostsManager({ dataDir, live: false, flags: { providerV3: true } });
    expect(mgr3.status().providerV3.routing).toBe('standby-v3-facade');
    expect(fs.existsSync(quarantinedFile)).toBe(true);
    await mgr3.stop();
  });

  it('J3: NativeHostsManager.acknowledgeCorruptLedger returns ok:false if quarantine move failed and names + seeds affected conversations when move succeeded', async () => {
    // 1. Failed move -> ok: false, stays in routing='error'.
    const failDir = makeTempDir('lattice-nh-j3-fail-');
    const failLedger = path.join(failDir, 'provider-v3', 'send-ledger.json');
    fs.mkdirSync(path.dirname(failLedger), { recursive: true });
    fs.writeFileSync(failLedger, '{"entries":[{"sessionId":"conv-locked","status":"submission_begun"', 'utf8');
    const origRename = fs.renameSync.bind(fs);
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((src, dest) => {
      if (String(src) === failLedger) throw Object.assign(new Error('EPERM: locked'), { code: 'EPERM' });
      return origRename(src, dest);
    });
    let mgrFail!: NativeHostsManager;
    try {
      mgrFail = new NativeHostsManager({ dataDir: failDir, live: false, flags: { providerV3: true } });
    } finally {
      spy.mockRestore();
    }
    try {
      expect(mgrFail.status().providerV3.routing).toBe('error');
      const badAck = mgrFail.acknowledgeCorruptLedger('Attempt ack despite failed move');
      expect(badAck.ok).toBe(false);
      expect(badAck.acknowledged).toBe(false);
      expect(badAck.error).toMatch(/quarantine move failed/i);
      expect(badAck.affectedConversations).toEqual(['conv-locked']);
      expect(mgrFail.status().providerV3.routing).toBe('error');
      expect(mgrFail.providerV3).toBeUndefined();
    } finally {
      await mgrFail.stop();
    }

    // 2. Successful move -> ack names affected conversations & seeds unresolved unknown in freshly initialized facade.
    const okDir = makeTempDir('lattice-nh-j3-ok-');
    const okLedger = path.join(okDir, 'provider-v3', 'send-ledger.json');
    fs.mkdirSync(path.dirname(okLedger), { recursive: true });
    fs.writeFileSync(okLedger, '{"entries":[{"sessionId":"conv-alpha","status":"submission_begun"', 'utf8');
    const mgrOk = new NativeHostsManager({ dataDir: okDir, live: false, flags: { providerV3: true } });
    try {
      expect(mgrOk.status().providerV3.routing).toBe('error');
      const goodAck = mgrOk.acknowledgeCorruptLedger('Reviewed quarantine');
      expect(goodAck.ok).toBe(true);
      expect(goodAck.acknowledged).toBe(true);
      expect(goodAck.affectedConversations).toEqual(['conv-alpha']);
      expect(goodAck.unparseable).toBe(true);
      expect(mgrOk.providerV3).toBeTruthy();
      expect(mgrOk.providerV3!.listUnresolvedUnknown('conv-alpha')).toHaveLength(1);
    } finally {
      await mgrOk.stop();
    }
  });

  it('exposes all 11 track rows, unified single-owner SQLite in v2 defaults, guarded swarm routes with the Swarm engine opted out, and sanitized GET /api/native-hosts/overview', async () => {
    const dataDir = makeTempDir('lattice-overview-default-');
    const port = await findFreePort();
    const config = loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault'), port });
    let capturedCtx: AppContext | undefined;

    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      // the v2 defaults with the Swarm engine opted out (it is on by default in v2 since 2026-12-10): what follows proves the
      // opt-out parks it end to end, and that its routes fail closed while parked
      nativeHostFlags: readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_ORCHESTRATION: 'off' }),
      nativeHostsOptions: { installChannel: 'v2', allowNonLiveWatch: true },
      contextFactory: (cfg, opts) => {
        capturedCtx = createContext(cfg, opts);
        return capturedCtx;
      },
    });

    try {
      // Unauthenticated overview and swarm state are rejected (403).
      const unauth = await fetch(`${service.url}/api/native-hosts/overview`);
      expect(unauth.status).toBe(403);
      const unauthSwarm = await fetch(`${service.url}/api/native-hosts/swarm/state`);
      expect(unauthSwarm.status).toBe(403);

      const key = readPageKey(dataDir);
      expect(key).toBeTruthy();

      const statusRes = await fetch(`${service.url}/api/native-hosts/status`, {
        headers: { cookie: `${pageCookieName(port)}=${key}` },
      });
      expect(statusRes.status).toBe(200);
      const status = (await statusRes.json()) as NativeHostsStatus;
      expect(status.channel).toBe('v2');
      expect(status.authoritativeStore).toBe('legacy-json');
      // A4: v2 /api/workspace exposes installChannel: 'v2' for v2-only cold-parking default & Swarm rail gating.
      const wsResV2 = await fetch(`${service.url}/api/workspace`, {
        headers: { cookie: `${pageCookieName(port)}=${key}` },
      });
      expect(wsResV2.status).toBe(200);
      const wsV2 = (await wsResV2.json()) as { installChannel?: string };
      expect(wsV2.installChannel).toBe('v2');
      expect(status.shadowDb.active).toBe(true);
      expect(status.shadowDb.ownerMode).toBe('unified-single-owner');
      // opted out for this boot (LATTICE_NATIVE_ORCHESTRATION=off): the engine reports off
      expect(status.orchestrationV2.enabled).toBe(false);
      expect(status.orchestrationV2.active).toBe(false);
      expect(status.worktreePool.enabled).toBe(true);
      expect(status.worktreePool.active).toBe(false);
      expect(status.worktreePool.routing).toBe('standby-not-wired');
      expect(status.headlessHost.enabled).toBe(false);
      expect(status.headlessHost.remoteInfraDeployed).toBe(false);
      expect(status.compute.enabled).toBe(false);
      expect(status.compute.remoteInfraDeployed).toBe(false);
      expect(status.tracks.map((t) => t.id)).toEqual(NativeArchitectureTrackIdSchema.options);
      expect(status.tracks.find((t) => t.id === 'A1-fswatch')?.state).toBe('live-in-v2');
      expect(status.tracks.find((t) => t.id === 'A2-provider-v3')?.state).toBe('live-in-v2');
      expect(status.tracks.find((t) => t.id === 'B-rooms-shadow')?.state).toBe('live-in-v2');
      const orchTrack = status.tracks.find((t) => t.id === 'C-orchestration');
      expect(orchTrack?.state).toBe('built-not-live');
      expect(orchTrack?.switchName).toBe('LATTICE_NATIVE_ORCHESTRATION');
      expect(orchTrack?.summary).toMatch(/built, not live/i);
      expect(status.tracks.find((t) => t.id === 'D-worktree-pool')?.state).toBe('built-not-live');
      expect(status.tracks.find((t) => t.id === 'G-workspace-ux')?.state).toBe('live-in-v2');
      expect(status.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('built-not-live');
      expect(status.tracks.find((t) => t.id === 'E-headless-host')?.state).toBe('off');
      expect(status.tracks.find((t) => t.id === 'F-compute')?.state).toBe('off');
      expect(status.tracks.find((t) => t.id === 'provider-broker')?.state).toBe(process.platform === 'win32' ? 'ready' : 'fallback');
      const arrTrack = status.tracks.find((t) => t.id === 'agent-registry-read');
      expect(arrTrack?.state).toBe('live-in-v2');
      expect(arrTrack?.summary).toBe(
        'Live here: persistent agent identity reads project from SQLite registry with stale-row fallback to legacy JSON (legacy-json remains authoritative).',
      );
      expect(status.tracks.find((t) => t.id === 'rooms-sqlite')?.state).toBe('off');
      expect(status.tracks.find((t) => t.id === 'rooms-compare')?.state).toBe('live-in-v2');
      expect(status.tracks.find((t) => t.id === 'A1-terminal')?.survivalNote).toContain('existing terminals');
      expect(status.tracks.find((t) => t.id === 'A1-terminal')?.survivalNote).toContain('new terminals');

      // Unified single-owner SQLite exists on v2 defaults with ignoredByOlder: true (non-authoritative).
      expect(fs.existsSync(path.join(dataDir, 'lattice', 'lattice.sqlite'))).toBe(true);
      const schemaMeta = JSON.parse(fs.readFileSync(path.join(dataDir, 'lattice', 'schema.json'), 'utf8')) as { ignoredByOlder?: boolean };
      expect(schemaMeta.ignoredByOlder).toBe(true);

      // Mounted swarm state route responds cleanly with orchestration parked off and worktreePool live by default in v2.
      const swarmStateRes = await fetch(`${service.url}/api/native-hosts/swarm/state`, {
        headers: { cookie: `${pageCookieName(port)}=${key}` },
      });
      expect(swarmStateRes.status).toBe(200);
      const swarmState = (await swarmStateRes.json()) as { authoritativeStore: string; orchestrationEnabled: boolean; worktreePoolEnabled: boolean };
      expect(swarmState.authoritativeStore).toBe('legacy-json');
      expect(swarmState.orchestrationEnabled).toBe(false);
      expect(swarmState.worktreePoolEnabled).toBe(true);

      // Unapproved mutation still fails closed (403); approved Swarm wake/write paths fail closed (409) while parked.
      const unapprovedMut = await fetch(`${service.url}/api/native-hosts/swarm/runs`, {
        method: 'POST',
        headers: { cookie: `${pageCookieName(port)}=${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Should fail without approval' }),
      });
      expect(unapprovedMut.status).toBe(403);

      const approvedHeaders = {
        cookie: `${pageCookieName(port)}=${key}`,
        origin: service.url,
        'x-agentic-os-approval': capturedCtx!.orchestration.approvalToken,
        'content-type': 'application/json',
      };
      const parkedRunRes = await fetch(`${service.url}/api/native-hosts/swarm/runs`, {
        method: 'POST',
        headers: approvedHeaders,
        body: JSON.stringify({ title: 'Parked run' }),
      });
      expect(parkedRunRes.status).toBe(409);

      const parkedMailRes = await fetch(`${service.url}/api/native-hosts/swarm/mailbox/send`, {
        method: 'POST',
        headers: approvedHeaders,
        body: JSON.stringify({ recipientAgentId: 'agent_alpha', kind: 'assignment', body: 'Wake test', wake: true }),
      });
      expect(parkedMailRes.status).toBe(409);

      const parkedRouteRes = await fetch(`${service.url}/api/native-hosts/swarm/findings/find_missing/route-agent`, {
        method: 'POST',
        headers: approvedHeaders,
        body: JSON.stringify({ recipientAgentId: 'agent_alpha', wake: true }),
      });
      expect(parkedRouteRes.status).toBe(409);

      // Voice-to-Swarm: all four swarm_* actions and open_panel('native-workspace') stay withheld on default v2.
      const voiceOn = voiceOfferedFor(capturedCtx!);
      expect(voiceOn.swarm).toBe(false);
      const offeredNames = offeredActions(voiceOn).map((a) => a.name);
      for (const name of ['swarm_status', 'swarm_create_run', 'swarm_dispatch_task', 'swarm_decide']) {
        expect(offeredNames).not.toContain(name);
        expect(offeredAction(name, voiceOn)).toBeUndefined();
      }
      const openPanelParams = offeredAction('open_panel', voiceOn)?.parameters as { properties?: { panel?: { enum?: string[] } } } | undefined;
      expect(openPanelParams?.properties?.panel?.enum).not.toContain('native-workspace');

      const overviewRes = await fetch(`${service.url}/api/native-hosts/overview`, {
        headers: { cookie: `${pageCookieName(port)}=${key}` },
      });
      expect(overviewRes.status).toBe(200);
      const rawOverview = await overviewRes.text();
      const overview = JSON.parse(rawOverview) as NativeWorkspaceOverviewSnapshot;
      expect(overview.channel).toBe('v2');
      expect(overview.authoritativeStore).toBe('legacy-json');
      expect(overview.tracks.map((t) => t.id)).toEqual(NativeArchitectureTrackIdSchema.options);
      expect(overview.hosts.remoteInfraDeployed).toBe(false);
      expect(overview.compute.remoteInfraDeployed).toBe(false);
      expect(overview.teammates.some((t) => t.provider.toLowerCase() === 'cursor')).toBe(false);
      expect(rawOverview).not.toContain(key!);
      expect(rawOverview).not.toContain(capturedCtx!.orchestration.approvalToken);
      expect(rawOverview).not.toContain('\\\\.\\pipe\\');
      expect(rawOverview).not.toContain('"pid":');
      expect(rawOverview).not.toContain('"cwd":');

      // buildOverviewSnapshot filters out any retired cursor entry if passed directly.
      const filtered = capturedCtx!.nativeHosts!.buildOverviewSnapshot({
        teammates: [
          { id: 's-cursor', title: 'Cursor Legacy', provider: 'cursor', execution: 'idle', viaProviderV3: false },
          { id: 's-codex', title: 'Codex Team', provider: 'codex', execution: 'idle', viaProviderV3: true },
        ],
        terminals: [],
      });
      expect(filtered.teammates.map((t) => t.id)).toEqual(['s-codex']);
    } finally {
      await service.stop();
    }
  }, 30_000);

  it('wires opt-in Tracks C/D/E/F on one shared LatticeDb with owner approval verification, Track C->D routing, and Track A1 telemetry pass-through', async () => {
    const dataDir = makeTempDir('lattice-cdef-on-');
    const port = await findFreePort();
    const config = loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault'), port });
    let capturedCtx: AppContext | undefined;

    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: {
        fsWatch: true,
        orchestrationV2: true,
        voiceSwarm: false,
        worktreePool: true,
        headlessHost: true,
        compute: true,
        shadowDb: false,
      },
      nativeHostsOptions: { allowNonLiveWatch: true },
      contextFactory: (cfg, opts) => {
        capturedCtx = createContext(cfg, opts);
        return capturedCtx;
      },
    });

    try {
      const nh = capturedCtx!.nativeHosts!;
      // Pass through Track A1 crash separation fields via terminalRoutingReader.
      nh.bindTerminalRoutingSummary(() => ({
        active: false,
        routing: 'fallback',
        liveSessionCount: 0,
        hostCrashCount: 1,
        existingSessionsFailedOnCrash: 2,
        newSessionsFallbackActive: true,
        lastNativeExitObserved: true,
      }));

      const st = nh.status();
      expect(st.authoritativeStore).toBe('legacy-json');
      expect(st.fsWatch.active).toBe(true);
      expect(st.fsWatch.activeWatchCount).toBe(0);
      expect(st.fsWatch.suppressedSecretCount).toBe(0);
      expect(st.orchestrationV2.active).toBe(true);
      expect(st.orchestrationV2.routing).toBe('sqlite-shadow-orchestration');
      // the engine on, Voice-to-Swarm off (its own switch, 2026-12-10): no swarm_* voice action is offered
      const voiceOn = voiceOfferedFor(capturedCtx!);
      expect(voiceOn.swarm).toBe(false);
      for (const name of ['swarm_status', 'swarm_create_run', 'swarm_dispatch_task', 'swarm_decide']) expect(offeredAction(name, voiceOn)).toBeUndefined();
      expect(st.tracks.find((t) => t.id === 'C-orchestration')?.state).toBe('live-behind-switch');
      // Without a bound WorktreeService caller opted into LATTICE_NATIVE_WORKTREE_POOL_USE, D-worktree-pool stays standby/built-not-live.
      expect(st.worktreePool.enabled).toBe(true);
      expect(st.worktreePool.active).toBe(false);
      expect(st.worktreePool.routing).toBe('standby-not-wired');
      expect(st.tracks.find((t) => t.id === 'D-worktree-pool')?.state).toBe('built-not-live');
      // Binding a live WorktreeService status reader flips D-worktree-pool honestly to live-behind-switch.
      nh.bindWorktreePoolStatusReader(() => ({
        useEnabled: true,
        boundToWorktreeService: true,
        registeredRepoCount: 1,
        preparedCount: 1,
        activeCount: 1,
        poolClaims: 2,
        directFallbacks: 0,
        failClosedRefusals: 0,
        startupRemovedCount: 0,
        startupReconciled: true,
      }));
      const stPoolLive = nh.status();
      expect(stPoolLive.worktreePool.active).toBe(true);
      expect(stPoolLive.worktreePool.routing).toBe('sqlite-shadow-worktrees');
      expect(stPoolLive.worktreePool.prepared).toBe(1);
      expect(stPoolLive.worktreePool.runtime?.poolClaims).toBe(2);
      expect(stPoolLive.tracks.find((t) => t.id === 'D-worktree-pool')?.state).toBe('live-behind-switch');
      expect(st.headlessHost.enabled).toBe(true);
      expect(st.headlessHost.routing).toBe('local-loopback-foundation');
      expect(st.headlessHost.remoteInfraDeployed).toBe(false);
      expect(st.compute.enabled).toBe(true);
      expect(st.compute.active).toBe(true);
      expect(st.compute.routing).toBe('fixture-foundation');
      expect(st.compute.registeredDrivers).toContain('fixture-local');
      expect(st.compute.remoteInfraDeployed).toBe(false);

      // Verify ownerApprovalToken fails closed on wrong credential and succeeds on service approvalToken.
      const orch = nh.orchestrationV2!;
      const reviews = nh.revisionReviews!;
      const nowIso = new Date().toISOString();
      orch.db.transaction((raw) => {
        for (const [agentId, handle, prov] of [
          ['agent_codex', 'codex', 'codex'],
          ['agent_claude', 'claude', 'claude'],
        ] as const) {
          raw.prepare(
            `INSERT INTO agents (
              id, handle, display_name, hue, persona, role_defaults_json, trust_tier,
              preferred_provider, status, config_version, created_at, updated_at
            ) VALUES (?, ?, ?, 210, 'Test agent', '{}', 'standard', ?, 'active', 1, ?, ?)`,
          ).run(agentId, handle, `Agent ${handle}`, prov, nowIso, nowIso);
        }
      });
      const run = orch.runs.createRun({ projectId: 'proj_int', title: 'Integration C->D run', goal: 'Verify wiring' });
      const task = orch.runs.createTask({ runId: run.id, title: 'Review task', description: 'Verify review routing', assignedAgentId: 'agent_codex' });
      const review = reviews.createReview({
        projectId: 'proj_int',
        taskId: task.id,
        reviewerAgentId: 'agent_claude',
        targetRef: 'abc1234',
        verdict: 'changes_requested',
      });
      const finding = reviews.createFinding({
        reviewId: review.id,
        severity: 'blocking_defect',
        criterionRef: 'AC-INT-1',
        summary: 'Missing null guard',
        evidence: 'server/example.ts:10 unguarded null dereference',
        filePath: 'server/example.ts',
        lineStart: 10,
      });

      // Track D -> Track C finding routing adapter delivers into Track C's durable mailbox.
      const routed = await reviews.routeFindingToAgent({
        findingId: finding.id,
        recipientAgentId: 'agent_codex',
      });
      expect(routed.routeResult.routed).toBe(true);
      expect(routed.routeResult.targetKind).toBe('agent_mailbox');
      expect(orch.status().pendingMailCount).toBeGreaterThanOrEqual(1);

      // DecisionLedger waiver rejects bad token (fail-closed) and accepts real per-boot approvalToken.
      expect(() =>
        orch.decisions.recordDecision({
          projectId: 'proj_int',
          scope: 'task',
          targetIds: [task.id],
          revisionRef: 'abc1234',
          decisionText: 'Waive with wrong token',
          waivedFindingIds: [finding.id],
          caller: { kind: 'human_owner', actorId: 'owner_test', ownerCredential: 'wrong-token' },
          authority: 'human_owner',
        }),
      ).toThrow();
      const accepted = orch.decisions.recordDecision({
        projectId: 'proj_int',
        scope: 'task',
        targetIds: [task.id],
        revisionRef: 'abc1234',
        decisionText: 'Owner approved waiver',
        waivedFindingIds: [finding.id],
        caller: { kind: 'human_owner', actorId: 'owner_test', ownerCredential: capturedCtx!.orchestration.approvalToken },
        authority: 'human_owner',
      });
      expect(accepted.decision.authority).toBe('human_owner');

      // Overview reflects live Track C/D/F data cleanly.
      const key = readPageKey(dataDir);
      const overviewRes = await fetch(`${service.url}/api/native-hosts/overview`, {
        headers: { cookie: `${pageCookieName(port)}=${key}` },
      });
      expect(overviewRes.status).toBe(200);
      const overview = (await overviewRes.json()) as NativeWorkspaceOverviewSnapshot;
      expect(overview.orchestration.enabled).toBe(true);
      expect(overview.orchestration.runs).toBe(1);
      expect(overview.orchestration.decisions).toBe(1);
      expect(overview.worktrees.enabled).toBe(true);
      expect(overview.hosts.enabled).toBe(true);
      expect(overview.compute.enabled).toBe(true);
      expect(overview.compute.providers.some((p) => p.driverId === 'fixture-local' && p.isStandIn)).toBe(true);
    } finally {
      await service.stop();
    }

    // Lock released cleanly after stop: reopening LatticeDb succeeds.
    expect(capturedCtx?.nativeHosts?.orchestrationV2).toBeUndefined();
    expect(capturedCtx?.nativeHosts?.computeManager).toBeUndefined();
  }, 30_000);

  it('unifies shadowDb and Tracks C-F under one LatticePersistenceOwner while blocking external WRITER_LOCKED openers', async () => {
    const dataDir = makeTempDir('lattice-unified-owner-');
    const mgr = new NativeHostsManager({
      dataDir,
      flags: { shadowDb: true, orchestrationV2: true, headlessHost: true, compute: true },
    });

    try {
      await expect(mgr.start()).resolves.toBeUndefined();
      const st = mgr.status();
      expect(st.started).toBe(true);
      expect(st.authoritativeStore).toBe('legacy-json');
      expect(st.shadowDb.active).toBe(true);
      expect(st.shadowDb.ownerMode).toBe('unified-single-owner');
      expect(st.shadowDb.activeConsumers).toEqual(expect.arrayContaining(['shadowDb', 'orchestrationV2', 'headlessHost', 'compute']));
      expect(st.orchestrationV2.enabled).toBe(true);
      expect(st.orchestrationV2.active).toBe(true);
      expect(st.orchestrationV2.routing).toBe('sqlite-shadow-orchestration');
      expect(st.headlessHost.enabled).toBe(true);
      expect(st.headlessHost.routing).toBe('local-loopback-foundation');
      expect(st.headlessHost.remoteInfraDeployed).toBe(false);
      expect(st.compute.enabled).toBe(true);
      expect(st.compute.active).toBe(true);
      expect(st.compute.routing).toBe('fixture-foundation');
      expect(st.compute.remoteInfraDeployed).toBe(false);
      expect(st.tracks.find((t) => t.id === 'B-rooms-shadow')?.state).toBe('live-behind-switch');
      expect(st.tracks.find((t) => t.id === 'C-orchestration')?.state).toBe('live-behind-switch');
      expect(st.tracks.find((t) => t.id === 'F-compute')?.state).toBe('built-not-live');

      // Writer protection stays enforced: an external LatticeDb.open() or second NativeHostsManager fails with WRITER_LOCKED.
      expect(() => LatticeDb.open(dataDir)).toThrow(/locked|writer/i);
      const second = new NativeHostsManager({
        dataDir,
        flags: { shadowDb: true, orchestrationV2: true },
      });
      try {
        await expect(second.start()).resolves.toBeUndefined();
        const st2 = second.status();
        expect(st2.shadowDb.active).toBe(false);
        expect(st2.orchestrationV2.active).toBe(false);
        expect(st2.orchestrationV2.routing).toBe('error');
        expect(st2.orchestrationV2.fallbackReason).toBeTruthy();
        expect(st2.orchestrationV2.fallbackReason).not.toMatch(/\bpid\s*[=:#]?\s*\d+\b/i);
        expect(st2.orchestrationV2.fallbackReason).not.toContain('\\\\.\\pipe\\');
      } finally {
        await second.stop();
      }
    } finally {
      await mgr.stop();
    }

    // Lock released cleanly after stop: reopening succeeds.
    const reopened = LatticeDb.open(dataDir);
    try {
      expect(reopened.readOnly).toBe(false);
    } finally {
      reopened.close();
    }
  }, 30_000);

  it('Fix 2: service Quit records unresolved managed custody BEFORE stopping nativeHosts or closing Provider V3 sessions', async () => {
    const dataDir = makeTempDir('lattice-quit-order-v3-');
    const port = await findFreePort();
    const config = loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault'), port });
    let capturedCtx: AppContext | undefined;

    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { providerV3: true },
      nativeHostsOptions: { installChannel: 'v2' },
      contextFactory: (cfg, opts) => {
        capturedCtx = createContext(cfg, opts);
        return capturedCtx;
      },
    });

    const events: string[] = [];
    const managed = capturedCtx!.agents.managed!;
    const nativeHosts = capturedCtx!.nativeHosts!;
    const facade = nativeHosts.providerV3!;
    expect(facade).toBeTruthy();

    // Seed a fake open session entry in ProviderV3Facade and spy on dispose/closeSession + managed shutdown/recordUnresolvedQuit.
    const origShutdown = managed.shutdown.bind(managed);
    const origRecordUnresolved = managed.recordUnresolvedQuit.bind(managed);
    const origDetach = managed.detachForQuit.bind(managed);
    const origNativeStop = nativeHosts.stop.bind(nativeHosts);
    const origFacadeDispose = facade.dispose.bind(facade);

    vi.spyOn(managed, 'shutdown').mockImplementation(async () => {
      events.push('managed.shutdown');
      await origShutdown();
    });
    vi.spyOn(managed, 'recordUnresolvedQuit').mockImplementation(() => {
      events.push('managed.recordUnresolvedQuit');
      return origRecordUnresolved();
    });
    vi.spyOn(managed, 'unresolvedSessionIds').mockReturnValue(new Set(['sess-in-flight-v3']));
    vi.spyOn(managed, 'detachForQuit').mockImplementation((recordUnresolved: boolean) => {
      events.push('managed.detachForQuit');
      return origDetach(recordUnresolved);
    });
    vi.spyOn(nativeHosts, 'stop').mockImplementation(async (opts) => {
      events.push(`nativeHosts.stop(skip=${[...(opts?.skipProviderV3SessionIds ?? [])].join(',')})`);
      return origNativeStop(opts);
    });
    vi.spyOn(facade, 'dispose').mockImplementation(async (opts) => {
      events.push(`providerV3.dispose(skip=${[...(opts?.skipSessionIds ?? [])].join(',')})`);
      return origFacadeDispose(opts);
    });

    await service.stop({ recordUnresolved: true });

    const idxShutdown = events.indexOf('managed.shutdown');
    const idxRecord = events.indexOf('managed.recordUnresolvedQuit');
    const idxDetach = events.indexOf('managed.detachForQuit');
    const idxNativeStop = events.findIndex((e) => e.startsWith('nativeHosts.stop'));
    const idxFacadeDispose = events.findIndex((e) => e.startsWith('providerV3.dispose'));

    expect(idxShutdown).toBeGreaterThanOrEqual(0);
    expect(idxRecord).toBeGreaterThan(idxShutdown);
    expect(idxDetach).toBeGreaterThan(idxRecord);
    expect(idxNativeStop).toBeGreaterThan(idxDetach);
    expect(idxFacadeDispose).toBeGreaterThan(idxNativeStop);
    expect(events[idxFacadeDispose]).toBe('providerV3.dispose(skip=sess-in-flight-v3)');
  }, 30_000);

  it('Section 9/10 & Checkpoint C1 open: --no-process-host without explicit provider opt-in never starts a broker (terminal falls back), explicit providerBroker=on uses dedicated broker alone, --no-shadow-db never claims off while SQLite runs, and C1 stays open', async () => {
    // 1a. --no-process-host with terminalHost: true and no explicit provider opt-in -> processHost and providerBroker genuinely off, terminalHost falls back on Windows.
    const dirNoProc = makeTempDir('lattice-no-proc-');
    const mgrNoProc = new NativeHostsManager({
      dataDir: dirNoProc,
      installChannel: 'v2',
      flags: { processHost: false, terminalHost: true },
    });
    try {
      await mgrNoProc.start();
      const st = mgrNoProc.status();
      expect(st.processHost.enabled).toBe(false);
      expect(st.processHost.active).toBe(false);
      expect(st.processHost.routing).toBe('off');
      expect(st.providerBroker.routing).toBe('off');
      expect(mgrNoProc.getProviderBrokerClient()).toBeUndefined();
      expect(st.tracks.find((t) => t.id === 'A1-process')?.state).toBe('off');
      if (process.platform === 'win32') {
        expect(st.terminalHost.active).toBe(false);
        expect(st.terminalHost.routing).toBe('fallback');
        expect(st.terminalHost.fallbackReason).toContain('--no-process-host');
        expect(st.tracks.find((t) => t.id === 'A1-terminal')?.state).toBe('fallback');
      }
      // Checkpoint C1 must explicitly remain open in track status.
      const rtTrack = st.tracks.find((t) => t.id === 'A2-runtime-host');
      expect(rtTrack?.state).toBe('built-not-live');
      expect(rtTrack?.summary).toContain('Checkpoint C1 remains open');
      expect(rtTrack?.summary).not.toMatch(/Checkpoint C1 (verified|complete)/i);
    } finally {
      await mgrNoProc.stop();
    }

    // 1b. --no-process-host (LATTICE_NATIVE_PROCESS_HOST=off) + explicit providerBroker: true ->
    //     processHost stays off and terminalHost stays --no-process-host fallback while providerBroker reports ready
    //     and selects the dedicated RustWin32BrokerClient on win32.
    const savedProcHostEnv = process.env[NATIVE_PROCESS_HOST_SWITCH];
    process.env[NATIVE_PROCESS_HOST_SWITCH] = 'off';
    const dirExplicitPb = makeTempDir('lattice-no-proc-explicit-pb-');
    const mgrExplicitPb = new NativeHostsManager({
      dataDir: dirExplicitPb,
      installChannel: 'v2',
      flags: { processHost: false, terminalHost: true, providerV3: true, providerBroker: true },
    });
    mgrExplicitPb.bindProviderV3RoutingSummary(() => ({ bound: true, active: false, routing: 'ready-v3-facade' }));
    try {
      await mgrExplicitPb.start();
      const st = mgrExplicitPb.status();
      expect(st.processHost).toEqual({ enabled: false, active: false, routing: 'off' });
      expect(mgrExplicitPb.processHost).toBeUndefined();
      if (process.platform === 'win32') {
        expect(st.terminalHost.active).toBe(false);
        expect(st.terminalHost.routing).toBe('fallback');
        expect(st.terminalHost.fallbackReason).toContain('--no-process-host');
        expect(st.providerBroker.enabled).toBe(true);
        expect(st.providerBroker.active).toBe(false);
        expect(st.providerBroker.routing).toBe('ready');
        const dedicated = mgrExplicitPb.getProviderBrokerClient();
        expect(dedicated).toBeInstanceOf(RustWin32BrokerClient);
      }
    } finally {
      await mgrExplicitPb.stop();
      if (savedProcHostEnv === undefined) delete process.env[NATIVE_PROCESS_HOST_SWITCH];
      else process.env[NATIVE_PROCESS_HOST_SWITCH] = savedProcHostEnv;
    }

    // 2. --no-shadow-db while orchestrationV2 is still on -> never reports 'off' while SQLite runs; names dependents.
    const dirNoShadow = makeTempDir('lattice-no-shadow-');
    const mgrNoShadow = new NativeHostsManager({
      dataDir: dirNoShadow,
      installChannel: 'v2',
      flags: { shadowDb: false, orchestrationV2: true },
    });
    try {
      await mgrNoShadow.start();
      const st = mgrNoShadow.status();
      expect(st.shadowDb.enabled).toBe(false);
      expect(st.shadowDb.active).toBe(true);
      expect(st.shadowDb.mirroring).toBe(false);
      expect(st.shadowDb.routing).toBe('shared-owner-for-dependents');
      expect(st.shadowDb.requiredBy).toContain('orchestrationV2');
      const shadowTrack = st.tracks.find((t) => t.id === 'B-rooms-shadow');
      expect(shadowTrack?.state).not.toBe('off');
      expect(shadowTrack?.summary).toContain('orchestrationV2');
      expect(shadowTrack?.detail).toContain('orchestrationV2');
    } finally {
      await mgrNoShadow.stop();
    }
  }, 30_000);

  it('Checkpoint C1: reports truthful survivesServiceRestart when persistAcrossRestart is enabled, leaks zero .key secrets in status/overview, and removes .key descriptors on full Quit', async () => {
    const dataDir = makeTempDir('lattice-c1-status-');
    const port = await findFreePort();
    const config = loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault'), port });
    const runtimeDesc = path.join(dataDir, 'native-hosts', 'runtime-host.key');
    const termDesc = path.join(dataDir, 'native-hosts', 'terminal-host.key');

    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: {
        processHost: true,
        terminalHost: true,
        runtimeHost: true,
      },
      nativeHostsOptions: {
        terminalHostOptions: { persistAcrossRestart: true, orphanGraceMs: 5_000 },
        runtimeHostOptions: { persistAcrossRestart: true, orphanGraceMs: 5_000 },
      },
    });

    try {
      const key = readPageKey(dataDir);
      expect(key).toBeTruthy();
      expect(fs.existsSync(runtimeDesc)).toBe(true);
      expect(fs.existsSync(termDesc)).toBe(true);
      const rtRawDesc = JSON.parse(fs.readFileSync(runtimeDesc, 'utf8')) as { authToken: string; endpoint: string; hostPid: number };
      const termRawDesc = JSON.parse(fs.readFileSync(termDesc, 'utf8')) as { authToken: string; endpoint: string; hostPid: number };

      const statusRes = await fetch(`${service.url}/api/native-hosts/status`, {
        headers: { cookie: `${pageCookieName(port)}=${key}` },
      });
      expect(statusRes.status).toBe(200);
      const statusText = await statusRes.text();
      const status = JSON.parse(statusText) as NativeHostsStatus;
      expect(status.runtimeHost.standbyReady).toBe(true);
      expect(status.runtimeHost.survivesServiceRestart).toBe(true);
      expect(status.terminalHost.active).toBe(true);
      expect(status.terminalHost.survivesServiceRestart).toBe(true);
      expect(statusText).not.toContain(rtRawDesc.authToken);
      expect(statusText).not.toContain(rtRawDesc.endpoint);
      expect(statusText).not.toContain(termRawDesc.authToken);
      expect(statusText).not.toContain(termRawDesc.endpoint);
      expect(statusText).not.toContain('runtime-host.key');
      expect(statusText).not.toContain('terminal-host.key');

      const overviewRes = await fetch(`${service.url}/api/native-hosts/overview`, {
        headers: { cookie: `${pageCookieName(port)}=${key}` },
      });
      expect(overviewRes.status).toBe(200);
      const overviewText = await overviewRes.text();
      expect(overviewText).not.toContain(rtRawDesc.authToken);
      expect(overviewText).not.toContain(rtRawDesc.endpoint);
      expect(overviewText).not.toContain(termRawDesc.authToken);
      expect(overviewText).not.toContain(termRawDesc.endpoint);
    } finally {
      await service.stop();
    }

    // Explicit full Quit cleans up both .key descriptors cleanly.
    expect(fs.existsSync(runtimeDesc)).toBe(false);
    expect(fs.existsSync(termDesc)).toBe(false);
  }, 40_000);

  it('reports truthful runtimeHost.routing = live-out-of-process-host, active = true, and live activeTurnCount when runtime host routing is enabled', async () => {
    const dataDir = makeTempDir('lattice-c1-truthful-status-');
    const port = await findFreePort();
    const config = loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault'), port });

    let capturedCtx: AppContext | undefined;
    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: {
        processHost: true,
        runtimeHost: true,
        providerV3: true,
      },
      nativeHostsOptions: {
        providerV3Options: { preferRuntimeHost: true },
        runtimeHostOptions: { persistAcrossRestart: false },
      },
      contextFactory: (cfg, opts) => {
        capturedCtx = createContext(cfg, opts);
        return capturedCtx;
      },
    });

    try {
      const key = readPageKey(dataDir);
      expect(key).toBeTruthy();

      const readStatus = async (): Promise<NativeHostsStatus> => {
        const r = await fetch(`${service.url}/api/native-hosts/status`, {
          headers: { cookie: `${pageCookieName(port)}=${key}` },
        });
        expect(r.status).toBe(200);
        return (await r.json()) as NativeHostsStatus;
      };

      const idle = await readStatus();
      expect(idle.runtimeHost.enabled).toBe(true);
      expect(idle.runtimeHost.standbyReady).toBe(true);
      expect(idle.runtimeHost.active).toBe(false);
      expect(idle.runtimeHost.routing).toBe('ready-out-of-process-host');
      expect(idle.runtimeHost.activeTurnCount).toBe(0);
      const trackIdle = idle.tracks.find((t) => t.id === 'A2-runtime-host');
      expect(trackIdle?.state).toBe('ready');
      expect(trackIdle?.detail).toContain('0 active turns');

      // Exercise an active turn inside the runtime host and verify activeTurnCount reflects it while running and returns to 0 after completion.
      const client = capturedCtx?.nativeHosts?.runtimeHostClient;
      expect(client).toBeTruthy();
      const opId = `op-truthful-${Date.now()}`;
      const started = await client!.submitTurn({
        operationId: opId,
        orderingScope: 'scope-truthful-status',
        sessionId: 'sess-truthful-status',
        backend: 'codex',
        fencingEpoch: 1,
        executablePath: process.execPath,
        args: ['-e', 'setTimeout(() => process.exit(0), 15_000)'],
        cwd: dataDir,
      });
      expect(['starting', 'running']).toContain(started.status);

      try {
        const busy = await readStatus();
        expect(busy.runtimeHost.routing).toBe('live-out-of-process-host');
        expect(busy.runtimeHost.active).toBe(true);
        expect(busy.runtimeHost.activeTurnCount).toBeGreaterThanOrEqual(1);
        expect(busy.tracks.find((t) => t.id === 'A2-runtime-host')?.detail).toContain('1 active turn');
      } finally {
        await client!.stopTurn(opId, 'test cleanup').catch(() => undefined);
      }
      const after = await readStatus();
      expect(after.runtimeHost.routing).toBe('ready-out-of-process-host');
      expect(after.runtimeHost.active).toBe(false);
      expect(after.runtimeHost.activeTurnCount).toBe(0);
    } finally {
      await service.stop();
    }
  }, 40_000);

  it('A1 + Track 1 routing truth & cross-track callbacks: runtimeHost never claims live when providerV3 is off/unbound/error or host has fallbackReason, and shadowDb surfaces agentDrift + roomsDrift', async () => {
    const prevRoute = process.env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE;
    process.env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE = 'on';

    // (a) runtimeHost: true, providerV3: false with LATTICE_NATIVE_RUNTIME_HOST_ROUTE=on -> standby-out-of-process-not-wired (active: false).
    const dirA = makeTempDir('lattice-a1-rt-nov3-');
    const mgrA = new NativeHostsManager({
      dataDir: dirA,
      live: true,
      flags: { processHost: true, runtimeHost: true, providerV3: false },
      runtimeHostOptions: { persistAcrossRestart: false },
    });
    // (b) providerV3 unbound (standby-v3-facade) -> runtimeHost must NOT claim live-out-of-process-host.
    const dirB = makeTempDir('lattice-a1-rt-unbound-');
    const mgrB = new NativeHostsManager({
      dataDir: dirB,
      live: true,
      flags: { processHost: true, runtimeHost: true, providerV3: true, shadowDb: true },
      runtimeHostOptions: { persistAcrossRestart: false },
      providerV3Options: { preferRuntimeHost: true },
    });
    try {
      await mgrA.start();
      const stA = mgrA.status();
      expect(stA.runtimeHost.standbyReady).toBe(true);
      expect(stA.runtimeHost.active).toBe(false);
      expect(stA.runtimeHost.routing).toBe('standby-out-of-process-not-wired');
      expect(stA.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('built-not-live');

      await mgrB.start();
      // Unbound providerV3 -> standby-v3-facade -> runtimeHost stays standby-out-of-process-not-wired.
      const stBUnbound = mgrB.status();
      expect(stBUnbound.providerV3.routing).toBe('standby-v3-facade');
      expect(stBUnbound.runtimeHost.active).toBe(false);
      expect(stBUnbound.runtimeHost.routing).toBe('standby-out-of-process-not-wired');

      // Bound providerV3 in error state -> runtimeHost stays standby-out-of-process-not-wired.
      mgrB.bindProviderV3RoutingSummary(() => ({ bound: true, active: false, routing: 'error', error: 'init fault' }));
      const stBError = mgrB.status();
      expect(stBError.providerV3.routing).toBe('error');
      expect(stBError.runtimeHost.active).toBe(false);
      expect(stBError.runtimeHost.routing).toBe('standby-out-of-process-not-wired');

      // Bound providerV3 ready with 0 sessions/turns routed -> runtimeHost reports ready-out-of-process-host (active: false, track 'ready').
      mgrB.bindProviderV3RoutingSummary(() => ({ bound: true, active: false, routing: 'ready-v3-facade' }));
      const stBReady = mgrB.status();
      expect(stBReady.runtimeHost.active).toBe(false);
      expect(stBReady.runtimeHost.routing).toBe('ready-out-of-process-host');
      expect(stBReady.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('ready');

      // (c) Host degraded (fallbackReason set on sanitized summary) -> reports fallback (active: false).
      const origSummary = mgrB.supervisedRuntimeHost!.getSanitizedSummary.bind(mgrB.supervisedRuntimeHost!);
      mgrB.supervisedRuntimeHost!.getSanitizedSummary = () => ({ ...origSummary(), fallbackReason: 'simulated degrade' });
      const stBDegraded = mgrB.status();
      expect(stBDegraded.runtimeHost.standbyReady).toBe(false);
      expect(stBDegraded.runtimeHost.active).toBe(false);
      expect(stBDegraded.runtimeHost.routing).toBe('fallback');
      expect(stBDegraded.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('fallback');

      // Cross-track drift callbacks (Tracks 4 & 5) surface sanitized summaries on status().shadowDb & B-rooms-shadow detail.
      mgrB.bindAgentRegistryDriftSummary(() => ({
        checked: true,
        equivalent: false,
        checkedAt: '2026-12-06T00:00:00.000Z',
        shadowImported: true,
        lastImportStatus: 'completed',
        lastImportAt: '2026-12-06T00:00:00.000Z',
        importedAgents: 3,
        importedSessions: 4,
        candidateDuplicateCount: 1,
        jsonCount: 3,
        sqliteCount: 3,
        missingInSqlite: 0,
        extraInSqlite: 0,
        driftedCount: 1,
        driftedByField: { name: 1, hue: 0, role: 0, defaults: 0 },
        registryReadEnabled: false,
        authoritativeStore: 'legacy-json',
      }));
      mgrB.bindRoomsDriftSummary(() => ({
        checked: true,
        equivalent: false,
        checkedAt: '2026-12-06T00:00:00.000Z',
        checkCount: 2,
        driftCount: 1,
        missingRooms: 0,
        extraRooms: 0,
        missingMessages: 1,
        extraMessages: 0,
        mismatchedMessages: 0,
      }));
      const stDrift = mgrB.status();
      expect(stDrift.shadowDb.agentDrift?.driftedCount).toBe(1);
      expect(stDrift.shadowDb.agentDrift?.candidateDuplicateCount).toBe(1);
      expect(stDrift.shadowDb.roomsDrift?.missingMessages).toBe(1);
      const shadowDetail = stDrift.tracks.find((t) => t.id === 'B-rooms-shadow')?.detail ?? '';
      expect(shadowDetail).toContain('Rooms shadow drift: 1');
      expect(shadowDetail).toContain('1 candidate duplicate');
    } finally {
      if (prevRoute === undefined) delete process.env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE;
      else process.env.LATTICE_NATIVE_RUNTIME_HOST_ROUTE = prevRoute;
      await mgrA.stop();
      await mgrB.stop();
    }
  }, 40_000);

  it('A1: exposes dedicated status rows for provider-broker, agent-registry-read, rooms-sqlite (dynamic authoritativeStore), and rooms-compare across status() and overview()', async () => {
    const dataDir = makeTempDir('lattice-a1-four-rows-');
    const port = await findFreePort();
    const config = loadConfig({ dataDir, vaultPath: path.join(dataDir, 'missing-vault'), port });

    // First verify OFF by default in v2: all 4 new rows exist and report 'off', authoritativeStore === 'legacy-json'.
    const offDir = makeTempDir('lattice-a1-four-rows-off-');
    const offMgr = new NativeHostsManager({
      dataDir: offDir,
      installChannel: 'v2',
      flags: { shadowDb: true, providerV3: true },
    });
    try {
      await offMgr.start();
      const offSt = offMgr.status();
      expect(offSt.authoritativeStore).toBe('legacy-json');
      for (const id of ['provider-broker', 'agent-registry-read', 'rooms-sqlite', 'rooms-compare'] as const) {
        const row = offSt.tracks.find((t) => t.id === id);
        expect(row, `expected row ${id}`).toBeDefined();
        expect(row?.state).toBe('off');
      }
    } finally {
      await offMgr.stop();
    }

    // Now drive production HTTP routes (/api/native-hosts/status + /api/native-hosts/overview) with all 4 switches ON + shadowDb: true.
    let capturedCtx: AppContext | undefined;
    const service = await startServer({
      config,
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: {
        shadowDb: true,
        providerV3: true,
        providerBroker: true,
        agentRegistryRead: true,
        roomsSqlite: true,
        roomsCompare: true,
      },
      contextFactory: (cfg, opts) => {
        capturedCtx = createContext(cfg, opts);
        return capturedCtx;
      },
    });

    try {
      const key = readPageKey(dataDir);
      expect(key).toBeTruthy();
      const headers = { cookie: `${pageCookieName(port)}=${key}` };
      const nh = capturedCtx!.nativeHosts!;

      nh.bindAgentRegistryDriftSummary(() => ({
        checked: true,
        equivalent: true,
        checkedAt: '2026-12-06T01:00:00.000Z',
        shadowImported: true,
        lastImportStatus: 'completed',
        lastImportAt: '2026-12-06T01:00:00.000Z',
        importedAgents: 2,
        importedSessions: 2,
        candidateDuplicateCount: 0,
        jsonCount: 2,
        sqliteCount: 2,
        missingInSqlite: 0,
        extraInSqlite: 0,
        driftedCount: 0,
        driftedByField: { name: 0, hue: 0, role: 0, defaults: 0 },
        registryReadEnabled: true,
        authoritativeStore: 'legacy-json',
      }));
      nh.bindRoomsAuthorityReader(() => ({
        backend: 'sqlite',
        authoritativeStore: 'sqlite',
        cutoverSnapshotPath: path.join(dataDir, 'rooms', 'rooms.pre-sqlite-cutover.json'),
      }));
      nh.bindRoomsCompareSummary(() => ({
        enabled: true,
        comparisonsRun: 14,
        diffsFound: 2,
        dropped: 1,
        lastDiffAt: '2026-12-06T01:23:45.000Z',
        recentDiffs: [
          {
            at: '2026-12-06T01:23:45.000Z',
            kind: 'send',
            roomId: 'room_1',
            diffs: ['recipient_count'],
            legacyOk: true,
            engineOk: true,
            legacyRecipientCount: 2,
            engineRecipientCount: 1,
          },
        ],
      }));

      const stRes = await fetch(`${service.url}/api/native-hosts/status`, { headers });
      expect(stRes.status).toBe(200);
      const stRaw = await stRes.text();
      const st = JSON.parse(stRaw) as NativeHostsStatus;

      // Dynamic authoritativeStore: SQLite rooms is authoritative (NEVER hardcoded 'legacy-json'), and raw snapshot path is sanitized.
      expect(st.authoritativeStore).toBe('sqlite');
      expect(stRaw).not.toContain(dataDir);

      const brokerRow = st.tracks.find((t) => t.id === 'provider-broker');
      expect(brokerRow?.switchName).toBe('LATTICE_NATIVE_PROVIDER_BROKER');
      expect(brokerRow?.state).toBe(process.platform === 'win32' ? 'ready' : 'fallback');

      const regRow = st.tracks.find((t) => t.id === 'agent-registry-read');
      expect(regRow?.switchName).toBe('LATTICE_NATIVE_AGENT_REGISTRY_READ');
      expect(regRow?.state).toBe('live-behind-switch');

      const roomsSqliteRow = st.tracks.find((t) => t.id === 'rooms-sqlite');
      expect(roomsSqliteRow?.switchName).toBe('LATTICE_NATIVE_ROOMS_SQLITE');
      expect(roomsSqliteRow?.state).toBe('live-behind-switch');

      const roomsCompareRow = st.tracks.find((t) => t.id === 'rooms-compare');
      expect(roomsCompareRow?.switchName).toBe('LATTICE_NATIVE_ROOMS_COMPARE');
      expect(roomsCompareRow?.state).toBe('live-behind-switch');
      expect(roomsCompareRow?.detail).toContain('14');
      expect(roomsCompareRow?.detail).toContain('2');
      expect(roomsCompareRow?.detail).toContain('1');
      expect(roomsCompareRow?.detail).toContain('2026-12-06T01:23:45.000Z');
      expect(st.roomsCompare).toMatchObject({
        enabled: true,
        active: true,
        comparisonsRun: 14,
        diffsFound: 2,
        dropped: 1,
        lastDiffAt: '2026-12-06T01:23:45.000Z',
      });

      const ovRes = await fetch(`${service.url}/api/native-hosts/overview`, { headers });
      expect(ovRes.status).toBe(200);
      const ov = (await ovRes.json()) as NativeWorkspaceOverviewSnapshot;
      expect(ov.authoritativeStore).toBe('sqlite');
      expect(ov.tracks.map((t) => t.id)).toEqual(expect.arrayContaining([
        'provider-broker',
        'agent-registry-read',
        'rooms-sqlite',
        'rooms-compare',
      ]));

      // Now simulate refused-rollback from RoomsAuthoritySummary: BOTH status() & overview() must report 'refused-rollback'.
      nh.bindRoomsAuthorityReader(() => ({
        backend: 'json',
        authoritativeStore: 'refused-rollback',
        rollbackRefusedReason: 'SQLite room commits exist without verified export to rooms.json',
      }));
      const stRefused = (await (await fetch(`${service.url}/api/native-hosts/status`, { headers })).json()) as NativeHostsStatus;
      const ovRefused = (await (await fetch(`${service.url}/api/native-hosts/overview`, { headers })).json()) as NativeWorkspaceOverviewSnapshot;
      expect(stRefused.authoritativeStore).toBe('refused-rollback');
      expect(ovRefused.authoritativeStore).toBe('refused-rollback');
      expect(stRefused.tracks.find((t) => t.id === 'rooms-sqlite')?.state).toBe('error');
      expect(stRefused.tracks.find((t) => t.id === 'rooms-sqlite')?.detail).toContain('verified export');
    } finally {
      await service.stop();
    }
  }, 40_000);

  it('A1: runtimeHost reports partial-in-process-fallback (NOT live-out-of-process-host) while an outage-opened session remains pinned in-process under preferRuntimeHost', async () => {
    const dataDir = makeTempDir('lattice-a1-partial-fallback-');
    const mgr = new NativeHostsManager({
      dataDir,
      live: true,
      flags: { processHost: true, runtimeHost: true, providerV3: true, shadowDb: true },
      runtimeHostOptions: { persistAcrossRestart: false },
      providerV3Options: { preferRuntimeHost: true, allowPhase0LocalFallback: true },
      skipDefaultV3Drivers: true,
    });

    try {
      await mgr.start();
      const facade = mgr.providerV3!;
      facade.registerDriver({
        id: 'codex',
        lifecycle: 'persistent',
        capabilities: {
          streaming: true,
          cooperativeStop: true,
          interactiveApprovals: false,
          interactiveQuestions: false,
          hostTools: false,
          mcpGating: false,
          mcpReadOnly: false,
          attachments: false,
          directImages: false,
          toolPictures: false,
          nativeTitleSync: false,
          ephemeralHelperMode: false,
          backgroundTasks: false,
          subagents: false,
          fork: false,
          rewind: false,
          compact: false,
          confinementModes: ['project-restricted'],
        },
        async openSession(spec) {
          return {
            sessionId: spec.sessionId,
            provider: 'codex',
            lifecycle: 'persistent',
            visibility: spec.visibility,
            capabilities: this.capabilities,
            async dispatchTurn(input) {
              return {
                operationId: input.operationId,
                resultState: 'succeeded',
                executionState: 'execution_ended',
                resourceState: 'resources_released',
                text: 'ok',
              };
            },
            async cancelTurn() {
              return { cancelled: true, cooperative: true, executionEnded: true, resourcesReleased: true };
            },
            async close() {},
          };
        },
      });
      mgr.bindProviderV3RoutingSummary(() => ({ bound: true, active: false, routing: 'ready-v3-facade' }));

      // Before outage: ready-out-of-process-host with 0 hosted sessions and 0 in-process fallback sessions.
      const before = mgr.status();
      expect(before.runtimeHost.routing).toBe('ready-out-of-process-host');
      expect(before.runtimeHost.active).toBe(false);
      expect(before.runtimeHost.inProcessFallbackSessions).toBe(0);

      // Simulate runtime-host outage while opening a session -> falls back in-process and stays pinned there.
      const adapter = mgr.managedRuntimeAdapter!;
      const origAvail = adapter.availability.bind(adapter);
      adapter.availability = () => ({ available: false, mode: 'fallback', reason: 'simulated runtime-host outage' });

      const opened = await facade.openOrResume({
        sessionId: 'sess-pinned-outage-1',
        provider: 'codex',
        cwd: dataDir,
        visibility: 'durable',
        confinement: 'project-restricted',
      });
      expect(opened.route).toBe('local-driver');

      // Runtime host reconnects, but the ONLY active session is pinned in-process (0 hosted) -> fallback (active: false).
      adapter.availability = origAvail;
      expect(facade.getInProcessFallbackSessionCount()).toBe(1);

      const duringPinnedOnly = mgr.status();
      expect(duringPinnedOnly.runtimeHost.routing).toBe('fallback');
      expect(duringPinnedOnly.runtimeHost.active).toBe(false);
      expect(duringPinnedOnly.runtimeHost.inProcessFallbackSessions).toBe(1);
      expect(duringPinnedOnly.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('fallback');
      expect(duringPinnedOnly.tracks.find((t) => t.id === 'A2-runtime-host')?.detail).toContain('1 pinned in-process');

      // Open a second session on the healthy host -> mixed state reports partial-in-process-fallback (active: true, never bare fallback).
      const coHosted = await facade.openOrResume({
        sessionId: 'sess-cohosted-1',
        provider: 'codex',
        cwd: dataDir,
        visibility: 'durable',
        confinement: 'project-restricted',
      });
      expect(coHosted.route).toBe('runtime-host');
      const duringMixed = mgr.status();
      expect(duringMixed.runtimeHost.routing).toBe('partial-in-process-fallback');
      expect(duringMixed.runtimeHost.active).toBe(true);
      expect(duringMixed.runtimeHost.hostedSessionCount).toBe(1);
      expect(duringMixed.runtimeHost.inProcessFallbackSessions).toBe(1);
      expect(duringMixed.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('live-behind-switch');

      // Once the pinned in-process session closes while co-hosted remains open, routing returns cleanly to pure live-out-of-process-host.
      await facade.closeSession('sess-pinned-outage-1', 'test done');
      expect(facade.getInProcessFallbackSessionCount()).toBe(0);

      const afterClose = mgr.status();
      expect(afterClose.runtimeHost.routing).toBe('live-out-of-process-host');
      expect(afterClose.runtimeHost.active).toBe(true);
      expect(afterClose.runtimeHost.inProcessFallbackSessions).toBe(0);
      expect(afterClose.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('live-behind-switch');
      await facade.closeSession('sess-cohosted-1', 'test done');

      // Phase-0 sendTurn outage fallback: session opens on runtime-host, host drops before sendTurn,
      // sendTurn falls back to local-driver and pins the session in-process even after host reconnects.
      const hostedSession = await facade.openOrResume({
        sessionId: 'sess-hosted-then-outage-1',
        provider: 'codex',
        cwd: dataDir,
        visibility: 'durable',
        confinement: 'project-restricted',
      });
      expect(hostedSession.route).toBe('runtime-host');
      expect(facade.getInProcessFallbackSessionCount()).toBe(0);
      expect(mgr.status().runtimeHost.routing).toBe('live-out-of-process-host');

      adapter.availability = () => ({ available: false, mode: 'fallback', reason: 'simulated runtime-host outage before turn' });
      const turnRes = await facade.sendTurn({
        operationId: 'op-phase0-fallback-1',
        orderingScope: 'scope-phase0-fallback-1',
        sessionId: 'sess-hosted-then-outage-1',
        fencingEpoch: 1,
        text: 'hello during outage',
      });
      expect(turnRes.route).toBe('local-driver');

      // Runtime host reconnects, but the only active session remains pinned in-process (0 hosted) -> fallback!
      adapter.availability = origAvail;
      expect(facade.getInProcessFallbackSessionCount()).toBe(1);
      const afterTurnFallback = mgr.status();
      expect(afterTurnFallback.runtimeHost.routing).toBe('fallback');
      expect(afterTurnFallback.runtimeHost.active).toBe(false);
      expect(afterTurnFallback.runtimeHost.inProcessFallbackSessions).toBe(1);
      expect(afterTurnFallback.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('fallback');

      await facade.closeSession('sess-hosted-then-outage-1', 'test cleanup');
      expect(facade.getInProcessFallbackSessionCount()).toBe(0);
      const afterSecondClose = mgr.status();
      expect(afterSecondClose.runtimeHost.routing).toBe('ready-out-of-process-host');
      expect(afterSecondClose.runtimeHost.active).toBe(false);
      expect(afterSecondClose.runtimeHost.inProcessFallbackSessions).toBe(0);
      expect(afterSecondClose.tracks.find((t) => t.id === 'A2-runtime-host')?.state).toBe('ready');
    } finally {
      await mgr.stop();
    }
  }, 40_000);

  it('A1: headlessHost and compute NEVER report live (off when flag OFF, built-not-live when flag ON even with paired hosts and active fixture allocations)', async () => {
    const dirOff = makeTempDir('lattice-a1-deferred-off-');
    const mgrOff = new NativeHostsManager({
      dataDir: dirOff,
      installChannel: 'v2',
      flags: { shadowDb: true, headlessHost: false, compute: false },
    });
    try {
      await mgrOff.start();
      const stOff = mgrOff.status();
      expect(stOff.headlessHost.routing).toBe('off');
      expect(stOff.compute.routing).toBe('off');
      expect(stOff.tracks.find((t) => t.id === 'E-headless-host')?.state).toBe('off');
      expect(stOff.tracks.find((t) => t.id === 'F-compute')?.state).toBe('off');
    } finally {
      await mgrOff.stop();
    }

    const dirOn = makeTempDir('lattice-a1-deferred-on-');
    const approvalToken = 'test-owner-approval-token-a1';
    const mgrOn = new NativeHostsManager({
      dataDir: dirOn,
      installChannel: 'v2',
      flags: { shadowDb: true, headlessHost: true, compute: true },
      ownerApprovalToken: () => approvalToken,
    });
    try {
      await mgrOn.start();
      // Complete a real Ed25519 pairing + provision a real fixture compute allocation.
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
      const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      const chal = mgrOn.headlessHostRegistry!.initiatePairing({
        label: 'Loopback test host',
        transport: 'stdio_loopback',
        allowedRoots: [dirOn],
      });
      const sig = crypto.sign(null, Buffer.from(chal.challengePayload, 'utf8'), privateKey).toString('base64');
      mgrOn.headlessHostRegistry!.completePairing({
        challengeId: chal.challengeId,
        publicKeyPem: pubPem,
        signatureBase64: sig,
      });

      const computePreview = await mgrOn.computeManager!.previewLease({
        driverId: 'fixture-local',
        ttlSeconds: 300,
        budgetCapUsd: 1,
      });
      await mgrOn.computeManager!.provisionAllocation({
        driverId: 'fixture-local',
        ownerApprovalId: approvalToken,
        ttlSeconds: 300,
        budgetCapUsd: 1,
        approvalProposalToken: computePreview.approvalProposalToken,
      });

      const stOn = mgrOn.status();
      expect(stOn.headlessHost.pairedCount).toBe(1);
      expect(stOn.headlessHost.remoteInfraDeployed).toBe(false);
      expect(stOn.headlessHost.routing).not.toMatch(/live/i);
      expect(stOn.tracks.find((t) => t.id === 'E-headless-host')?.state).toBe('built-not-live');

      expect(stOn.compute.activeCount).toBe(1);
      expect(stOn.compute.remoteInfraDeployed).toBe(false);
      expect(stOn.compute.routing).not.toMatch(/live/i);
      expect(stOn.tracks.find((t) => t.id === 'F-compute')?.state).toBe('built-not-live');
    } finally {
      await mgrOn.stop();
    }
  }, 40_000);

  it('Stage 2: enforces WorktreePrepPool limits.maxPreparedPerRepo=1 by default (while allowing explicit worktreePoolOptions.limits override), accepts all 6 roomsCompare kinds sanitized with zero bodies, and keeps OFF status shapes verbatim', async () => {
    // 1. OFF status shapes stay verbatim unchanged when worktreePool & roomsCompare are OFF.
    const offDir = makeTempDir('lattice-s2-off-shape-');
    const offMgr = new NativeHostsManager({
      dataDir: offDir,
      installChannel: 'v2',
      flags: { shadowDb: false, worktreePool: false, roomsCompare: false },
    });
    try {
      await offMgr.start();
      const offStatus = offMgr.status();
      expect(offStatus.worktreePool).toEqual({ enabled: false, active: false, routing: 'off' });
      expect(offStatus.roomsCompare).toEqual({
        enabled: false,
        active: false,
        routing: 'off',
        comparisonsRun: 0,
        diffsFound: 0,
        dropped: 0,
        recentDiffs: [],
      });
      expect(offStatus.tracks.find((t) => t.id === 'D-worktree-pool')?.state).toBe('built-not-live');
      expect(offStatus.tracks.find((t) => t.id === 'rooms-compare')?.state).toBe('off');
    } finally {
      await offMgr.stop();
    }

    // Create a minimal isolated git repository to test WorktreePrepPool default cap and override.
    const repoRoot = makeTempDir('lattice-s2-repo-');
    const gitEnv = {
      ...process.env,
      GIT_CEILING_DIRECTORIES: path.dirname(repoRoot),
      GIT_OPTIONAL_LOCKS: '0',
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.test',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.test',
    };
    const gitBin = gitExecutable();
    if (!gitBin) throw new Error('git executable not found');
    const git = (args: string[]) => execFileSync(gitBin, ['-C', repoRoot, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
      windowsHide: true,
      env: gitEnv,
    });
    git(['init', '-b', 'main']);
    fs.writeFileSync(path.join(repoRoot, 'README.md'), 'hello\n', 'utf8');
    git(['add', 'README.md']);
    git(['commit', '-m', 'initial']);

    // 2. Default NativeHostsManager enforces limits.maxPreparedPerRepo === 1 even if warmPool requests > 1.
    const defDir = makeTempDir('lattice-s2-pool-default-');
    const defWorktrees = new WorktreeService({ root: path.join(defDir, 'worktrees') });
    const defMgr = new NativeHostsManager({
      dataDir: defDir,
      installChannel: 'v2',
      flags: { worktreePool: true, roomsCompare: true },
      worktrees: defWorktrees,
    });
    try {
      await defMgr.start();
      const pool = defMgr.worktreePool!;
      expect(pool).toBeDefined();
      expect(pool.limits.maxPreparedPerRepo).toBe(1);
      const warmed = await pool.warmPool({ repositoryKey: 'repo-s2', projectRoot: repoRoot, count: 3 });
      expect(warmed.prepared).toHaveLength(1);
      expect(warmed.skippedDueToBounds).toBe(2);
      expect(pool.status().counts.prepared).toBe(1);

      // 3. roomsCompare accepts all 6 kinds sanitized with zero message bodies.
      const secretBody = 'TOP_SECRET_BODY_DO_NOT_LEAK';
      const allSixKinds = ['send', 'fanOut', 'admission', 'reservation', 'stop', 'cancel'] as const;
      defMgr.bindRoomsCompareSummary(() => ({
        enabled: true,
        comparisonsRun: 18,
        diffsFound: 6,
        dropped: 2,
        lastDiffAt: '2026-12-06T12:00:00.000Z',
        recentDiffs: allSixKinds.map((kind, i) => ({
          at: `2026-12-06T12:00:0${i}.000Z`,
          kind,
          roomId: `room_${kind}`,
          diffs: [`${kind}_mismatch at C:\\Users\\you\\secret.txt token=sk-ant-api03-secretvalue1234567890`],
          legacyOk: true,
          engineOk: false,
          legacyRecipientCount: 1,
          engineRecipientCount: 0,
          legacyErrorCode: `ERR_${kind.toUpperCase()}`,
          engineErrorCode: `ENG_ERR at C:\\Users\\you\\private\\rooms.json`,
        })),
      }));

      const st = defMgr.status();
      expect(st.roomsCompare.enabled).toBe(true);
      expect(st.roomsCompare.active).toBe(true);
      expect(st.roomsCompare.comparisonsRun).toBe(18);
      expect(st.roomsCompare.diffsFound).toBe(6);
      expect(st.roomsCompare.dropped).toBe(2);
      expect(st.roomsCompare.recentDiffs.map((d) => d.kind)).toEqual([...allSixKinds]);
      const serialized = JSON.stringify(st.roomsCompare);
      expect(serialized).not.toContain('C:\\Users\\you');
      expect(serialized).not.toContain('sk-ant-api03-secretvalue1234567890');
      expect(serialized).not.toContain(secretBody);
      for (const diff of st.roomsCompare.recentDiffs) {
        expect(Object.keys(diff).sort()).not.toContain('body');
        expect(Object.keys(diff).sort()).not.toContain('messageBody');
      }
      const compareTrack = st.tracks.find((t) => t.id === 'rooms-compare');
      expect(compareTrack?.state).toBe('live-in-v2');
      expect(compareTrack?.summary).toMatch(/^Live here:/);
      expect(compareTrack?.detail).toContain('comparisonsRun=18');
      expect(compareTrack?.detail).toContain('diffsFound=6');
      expect(compareTrack?.detail).toContain('dropped=2');
    } finally {
      await defMgr.worktreePool?.drainUnclaimedPrepared().catch(() => undefined);
      await defMgr.stop();
    }

    // 4. Explicit worktreePoolOptions.limits override still works.
    const ovrDir = makeTempDir('lattice-s2-pool-override-');
    const ovrWorktrees = new WorktreeService({ root: path.join(ovrDir, 'worktrees') });
    const ovrMgr = new NativeHostsManager({
      dataDir: ovrDir,
      installChannel: 'v2',
      flags: { worktreePool: true },
      worktrees: ovrWorktrees,
      worktreePoolOptions: { limits: { maxPreparedPerRepo: 2 } },
    });
    try {
      await ovrMgr.start();
      const pool = ovrMgr.worktreePool!;
      expect(pool.limits.maxPreparedPerRepo).toBe(2);
      const warmed = await pool.warmPool({ repositoryKey: 'repo-s2-override', projectRoot: repoRoot, count: 2 });
      expect(warmed.prepared).toHaveLength(2);
      expect(warmed.skippedDueToBounds).toBe(0);
    } finally {
      await ovrMgr.worktreePool?.drainUnclaimedPrepared().catch(() => undefined);
      await ovrMgr.stop();
    }
  }, 40_000);

  it('Stage 2 Candidate 2: enforces worktreePool, worktreePoolUse, and roomsCompare precedence matrix, live-in-v2 vs v1 status honesty, cap=1 on v2 default-ON, and keeps all 5 unapproved switches OFF', async () => {
    const cases: ReadonlyArray<{
      label: string;
      env: NodeJS.ProcessEnv;
      worktreePool: boolean;
      worktreePoolUse: boolean;
      roomsCompare: boolean;
      agentRegistryRead: boolean;
    }> = [
      { label: 'empty env (v1)', env: {}, worktreePool: false, worktreePoolUse: false, roomsCompare: false, agentRegistryRead: false },
      { label: 'v1 default', env: { LATTICE_INSTALL_CHANNEL: 'v1' }, worktreePool: false, worktreePoolUse: false, roomsCompare: false, agentRegistryRead: false },
      { label: 'v1 + LATTICE_NATIVE_HOSTS=on', env: { LATTICE_INSTALL_CHANNEL: 'v1', LATTICE_NATIVE_HOSTS: 'on' }, worktreePool: false, worktreePoolUse: false, roomsCompare: false, agentRegistryRead: false },
      { label: 'v1 + POOL=on', env: { LATTICE_INSTALL_CHANNEL: 'v1', LATTICE_NATIVE_WORKTREE_POOL: 'on' }, worktreePool: true, worktreePoolUse: false, roomsCompare: false, agentRegistryRead: false },
      { label: 'v1 + POOL_USE=on', env: { LATTICE_INSTALL_CHANNEL: 'v1', LATTICE_NATIVE_WORKTREE_POOL_USE: 'on' }, worktreePool: true, worktreePoolUse: true, roomsCompare: false, agentRegistryRead: false },
      { label: 'v1 + ROOMS_COMPARE=on', env: { LATTICE_INSTALL_CHANNEL: 'v1', LATTICE_NATIVE_ROOMS_COMPARE: 'on' }, worktreePool: false, worktreePoolUse: false, roomsCompare: true, agentRegistryRead: false },
      { label: 'v1 + SHADOW_DB=on keeps agentRegistryRead false', env: { LATTICE_INSTALL_CHANNEL: 'v1', LATTICE_NATIVE_SHADOW_DB: 'on' }, worktreePool: false, worktreePoolUse: false, roomsCompare: false, agentRegistryRead: false },
      { label: 'v2 default', env: { LATTICE_INSTALL_CHANNEL: 'v2' }, worktreePool: true, worktreePoolUse: false, roomsCompare: true, agentRegistryRead: true },
      { label: 'v2 + POOL=off -> worktreePoolUse false', env: { LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_WORKTREE_POOL: 'off' }, worktreePool: false, worktreePoolUse: false, roomsCompare: true, agentRegistryRead: true },
      { label: 'v2 + POOL_USE=on', env: { LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_WORKTREE_POOL_USE: 'on' }, worktreePool: true, worktreePoolUse: true, roomsCompare: true, agentRegistryRead: true },
      { label: 'v2 + ROOMS_COMPARE=off', env: { LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_ROOMS_COMPARE: 'off' }, worktreePool: true, worktreePoolUse: false, roomsCompare: false, agentRegistryRead: true },
      { label: 'v2 + AGENT_REGISTRY_READ=off keeps shadowDb on', env: { LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_AGENT_REGISTRY_READ: 'off' }, worktreePool: true, worktreePoolUse: false, roomsCompare: true, agentRegistryRead: false },
      { label: 'v2 + SHADOW_DB=off -> agentRegistryRead false', env: { LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_SHADOW_DB: 'off' }, worktreePool: true, worktreePoolUse: false, roomsCompare: true, agentRegistryRead: false },
      { label: 'v2 + SHADOW_DB=off + AGENT_REGISTRY_READ=on explicit', env: { LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_SHADOW_DB: 'off', LATTICE_NATIVE_AGENT_REGISTRY_READ: 'on' }, worktreePool: true, worktreePoolUse: false, roomsCompare: true, agentRegistryRead: true },
      { label: 'v2 + POOL=off + POOL_USE=on explicit', env: { LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_WORKTREE_POOL: 'off', LATTICE_NATIVE_WORKTREE_POOL_USE: 'on' }, worktreePool: false, worktreePoolUse: true, roomsCompare: true, agentRegistryRead: true },
      { label: 'v2 + HOSTS=off keeps Stage 2/3A defaults ON', env: { LATTICE_INSTALL_CHANNEL: 'v2', LATTICE_NATIVE_HOSTS: 'off' }, worktreePool: true, worktreePoolUse: false, roomsCompare: true, agentRegistryRead: true },
    ];
    for (const c of cases) {
      const f = readNativeHostFlags(c.env);
      expect(f.worktreePool, c.label).toBe(c.worktreePool);
      expect(f.worktreePoolUse, c.label).toBe(c.worktreePoolUse);
      expect(f.roomsCompare, c.label).toBe(c.roomsCompare);
      expect(f.agentRegistryRead, c.label).toBe(c.agentRegistryRead);
      expect(isWorktreePoolUseEnabled(c.env), `${c.label} helper worktreePoolUse`).toBe(c.worktreePoolUse);
      expect(isRoomsCompareEnabled(c.env), `${c.label} helper roomsCompare`).toBe(c.roomsCompare);
      expect(isAgentRegistryReadEnabled(c.env), `${c.label} helper agentRegistryRead`).toBe(c.agentRegistryRead);
      // the Swarm engine follows the channel (on by default in v2 only, 2026-12-10); Voice-to-Swarm and the other unapproved
      // switches stay strictly false in all default cases
      expect(f.orchestrationV2, `${c.label} orchestrationV2`).toBe((c.env as { LATTICE_INSTALL_CHANNEL?: string }).LATTICE_INSTALL_CHANNEL === 'v2');
      expect(f.voiceSwarm, `${c.label} voiceSwarm`).toBe(false);
      expect(f.headlessHost, `${c.label} headlessHost`).toBe(false);
      expect(f.compute, `${c.label} compute`).toBe(false);
      expect(f.roomsSqlite, `${c.label} roomsSqlite`).toBe(false);
    }

    // S7.2 non-live DEFAULT_NATIVE_HOST_FLAGS stays all false.
    expect(DEFAULT_NATIVE_HOST_FLAGS.worktreePool).toBe(false);
    expect(DEFAULT_NATIVE_HOST_FLAGS.worktreePoolUse).toBe(false);
    expect(DEFAULT_NATIVE_HOST_FLAGS.roomsCompare).toBe(false);
    expect(DEFAULT_NATIVE_HOST_FLAGS.agentRegistryRead).toBe(false);

    // Status honesty: v2 reports live-in-v2 + "Live here:" summaries, while v1 reports live-behind-switch + "Live behind ..." summaries.
    const v2Flags = readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' });
    for (const channel of ['v2', 'v1'] as const) {
      const dir = makeTempDir(`lattice-s2c2-status-${channel}-`);
      const wt = new WorktreeService({ root: path.join(dir, 'worktrees') });
      const mgr = new NativeHostsManager({
        dataDir: dir,
        installChannel: channel,
        flags: {
          shadowDb: v2Flags.shadowDb,
          agentRegistryRead: v2Flags.agentRegistryRead,
          worktreePool: v2Flags.worktreePool,
          worktreePoolUse: true,
          roomsCompare: v2Flags.roomsCompare,
        },
        worktrees: wt,
      });
      try {
        await mgr.start();
        expect(mgr.worktreePool?.limits.maxPreparedPerRepo).toBe(1);
        let refusalCount = 0;
        mgr.bindWorktreePoolStatusReader(() => ({
          useEnabled: true,
          boundToWorktreeService: true,
          registeredRepoCount: 1,
          preparedCount: 1,
          activeCount: 0,
          poolClaims: 0,
          directFallbacks: 0,
          failClosedRefusals: refusalCount,
          startupReconciled: true,
          startupRemovedCount: 0,
        }));
        mgr.bindAgentRegistryDriftSummary(() => ({
          checked: true,
          equivalent: true,
          shadowImported: true,
          importCompleted: true,
          importInProgress: false,
          lastImportStatus: 'completed',
          importedAgents: 1,
          importedSessions: 1,
          candidateDuplicateCount: 0,
          jsonCount: 1,
          sqliteCount: 1,
          missingInSqlite: 0,
          extraInSqlite: 0,
          driftedCount: 0,
          driftedByField: { name: 0, hue: 0, role: 0, defaults: 0 },
          registryReadEnabled: true,
          authoritativeStore: 'legacy-json',
        }));
        mgr.bindRoomsCompareSummary(() => ({
          enabled: true,
          comparisonsRun: 3,
          diffsFound: 0,
          dropped: 0,
          recentDiffs: [],
        }));
        const st = mgr.status();
        const wtTrack = st.tracks.find((t) => t.id === 'D-worktree-pool');
        const rcTrack = st.tracks.find((t) => t.id === 'rooms-compare');
        const arrTrack = st.tracks.find((t) => t.id === 'agent-registry-read');
        expect(wtTrack?.detail).toBe('1 repos, 1 prepared, 0 claims, 0 direct fallbacks');
        refusalCount = 2;
        const stWithRefusal = mgr.status();
        expect(stWithRefusal.tracks.find((t) => t.id === 'D-worktree-pool')?.detail).toBe(
          '1 repos, 1 prepared, 0 claims, 0 direct fallbacks, 2 fail-closed refusals',
        );
        if (channel === 'v2') {
          expect(wtTrack?.state).toBe('live-in-v2');
          expect(wtTrack?.summary).toMatch(/^Live here:/);
          expect(rcTrack?.state).toBe('live-in-v2');
          expect(rcTrack?.summary).toMatch(/^Live here:/);
          expect(arrTrack?.state).toBe('live-in-v2');
          expect(arrTrack?.summary).toBe(
            'Live here: persistent agent identity reads project from SQLite registry with stale-row fallback to legacy JSON (legacy-json remains authoritative).',
          );
        } else {
          expect(wtTrack?.state).toBe('live-behind-switch');
          expect(wtTrack?.summary).toMatch(/^Live behind LATTICE_NATIVE_WORKTREE_POOL_USE:/);
          expect(rcTrack?.state).toBe('live-behind-switch');
          expect(rcTrack?.summary).toMatch(/^Live behind switch:/);
          expect(arrTrack?.state).toBe('live-behind-switch');
          expect(arrTrack?.summary).toBe(
            'Live behind switch: persistent agent identity reads project from SQLite registry with stale-row fallback to legacy JSON (legacy-json remains authoritative).',
          );
        }
      } finally {
        await mgr.worktreePool?.drainUnclaimedPrepared().catch(() => undefined);
        await mgr.stop();
      }
    }
  }, 40_000);

  it('registers inert R14 Docker & GCP drivers alongside fixture when compute is ON and runs bounded shutdown on stop()', async () => {
    // Default-OFF: zero compute/headless objects created and zero provider launches/calls.
    const offDir = makeTempDir('lattice-r2-off-');
    const offMgr = new NativeHostsManager({ dataDir: offDir });
    await offMgr.start();
    expect(offMgr.computeManager).toBeUndefined();
    expect(offMgr.headlessHostCoordinator).toBeUndefined();
    expect(offMgr.status().compute.enabled).toBe(false);
    expect(offMgr.status().compute.registeredDrivers).toEqual([]);
    expect(offMgr.status().headlessHost.enabled).toBe(false);
    await offMgr.stop();

    // Explicit opt-in: registers fixture-local + inert docker-local + inert gcp-compute with zero real launches/calls.
    const onDir = makeTempDir('lattice-r2-on-');
    const mgr = new NativeHostsManager({
      dataDir: onDir,
      flags: { headlessHost: true, compute: true },
      ownerApprovalToken: () => 'r2-test-owner-token',
    });
    await mgr.start();
    expect(mgr.computeManager).toBeDefined();
    expect(mgr.headlessHostCoordinator).toBeDefined();

    const status = mgr.status();
    expect(status.compute.enabled).toBe(true);
    expect(status.compute.registeredDrivers).toEqual(['docker-local', 'fixture-local', 'gcp-compute']);
    expect(status.compute.remoteInfraDeployed).toBe(false);

    const options = await mgr.computeConsumers!.listComputeOptions('creative-studio');
    const fixtureOpt = options.find((o) => o.driverId === 'fixture-local');
    const dockerOpt = options.find((o) => o.driverId === 'docker-local');
    const gcpOpt = options.find((o) => o.driverId === 'gcp-compute');
    expect(fixtureOpt?.available).toBe(true);
    expect(fixtureOpt?.isStandIn).toBe(true);
    expect(dockerOpt?.available).toBe(false);
    expect(dockerOpt?.providerKind).toBe('docker_local');
    expect(dockerOpt?.reason).toMatch(/config\.compute\.docker/i);
    expect(gcpOpt?.available).toBe(false);
    expect(gcpOpt?.providerKind).toBe('gcp_cloud');
    expect(gcpOpt?.reason).toMatch(/config\.compute\.gcp/i);

    const computeShutdownSpy = vi.spyOn(mgr.computeManager!, 'shutdown');
    const headlessShutdownSpy = vi.spyOn(mgr.headlessHostCoordinator!, 'shutdown');

    await mgr.stop();

    expect(computeShutdownSpy).toHaveBeenCalledTimes(1);
    expect(computeShutdownSpy).toHaveBeenCalledWith({
      timeoutMs: 5000,
      reason: 'Lattice Aspect shutting down',
    });
    expect(headlessShutdownSpy).toHaveBeenCalledTimes(1);
    expect(headlessShutdownSpy).toHaveBeenCalledWith({ timeoutMs: 5000 });
    expect(mgr.computeManager).toBeUndefined();
    expect(mgr.headlessHostCoordinator).toBeUndefined();
  }, 30_000);

  it('Batch C1 r3: wires explicit owner config.compute into real Docker/GCP constructors with zero ambient calls, and wires SecretStore headless recovery across restart', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const cfgDir = makeTempDir('lattice-r3-compute-cfg-');
    const missingDockerBin = path.join(cfgDir, process.platform === 'win32' ? 'missing-docker.exe' : 'missing-docker');
    const pinnedDigest = 'ghcr.io/lattice-aspect/minimal-runner@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const secondPinnedDigest = 'ghcr.io/lattice-aspect/alt-runner@sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

    // 1. Explicit owner config.compute flows through loadConfig -> createContext -> NativeHostsManager
    const config = loadConfig({
      dataDir: cfgDir,
      vaultPath: path.join(cfgDir, 'missing-vault'),
      port: await findFreePort(),
      compute: {
        docker: {
          enabled: true,
          binaryPath: missingDockerBin,
          localDaemonEndpoint: process.platform === 'win32' ? 'npipe:////./pipe/docker_engine' : 'unix:///var/run/docker.sock',
          defaultImageDigest: pinnedDigest,
          allowedImages: [pinnedDigest, secondPinnedDigest],
          maxTtlSeconds: 240,
        },
        gcp: {
          enabled: true,
          projectId: 'lattice-val-01',
          zone: 'us-central1-a',
          defaultMachineType: 'e2-small',
          allowedMachineTypes: ['e2-micro', 'e2-small'],
          accessTokenEnv: 'LATTICE_R3_TEST_GCP_TOKEN',
          acknowledgeNoGcpHardDollarCap: true,
          maxValidationBudgetUsd: 0.25,
          workloadChannel: {
            loopbackPort: 18443,
            bearerTokenEnv: 'LATTICE_R3_TEST_GCP_CHANNEL_TOKEN',
          },
          maxTtlSeconds: 300,
        },
      },
    });
    const ctx = createContext(config, {
      seedReal: false,
      discoverVault: false,
      nativeHostFlags: { compute: true },
    });
    try {
      await ctx.nativeHosts!.start();
      const caps = await ctx.nativeHosts!.computeManager!.listProviderCapabilities();
      const dockerCap = caps.find((c) => c.driverId === 'docker-local');
      const gcpCap = caps.find((c) => c.driverId === 'gcp-compute');
      expect(dockerCap?.maxTtlSeconds).toBe(240);
      expect(dockerCap?.defaultImage).toBe(pinnedDigest);
      expect(dockerCap?.allowedImages).toEqual([pinnedDigest, secondPinnedDigest]);
      expect(gcpCap?.maxTtlSeconds).toBe(300);
      expect(gcpCap?.defaultMachineType).toBe('e2-small');
      expect(gcpCap?.allowedMachineTypes).toEqual(['e2-micro', 'e2-small']);
      expect(gcpCap?.budgetCapAcknowledged).toBe(true);
      expect(gcpCap?.maxValidationBudgetUsd).toBe(0.25);

      // Configured GCP driver reports available with explicit e2-small tier, budget cap opt-in, and ZERO outbound HTTP calls.
      const gcpPreview = await ctx.nativeHosts!.computeManager!.previewLease({
        driverId: 'gcp-compute',
        ttlSeconds: 180,
        budgetCapUsd: 0.5,
      });
      expect(gcpPreview.available).toBe(true);
      expect(gcpPreview.resolvedTier).toBe('e2-small');
      expect(gcpPreview.supportsHardBillingCap).toBe(false);
      expect(gcpPreview.supportsProviderSideHardTtl).toBe(true);
      expect(gcpPreview.budgetCapAcknowledged).toBe(true);
      expect(gcpPreview.maxValidationBudgetUsd).toBe(0.25);

      // Configured Docker driver uses the real constructor (fails cleanly on missing binaryPath rather than static unconfigured stub).
      const dockerPreview = await ctx.nativeHosts!.computeManager!.previewLease({
        driverId: 'docker-local',
        ttlSeconds: 120,
        budgetCapUsd: 0.01,
      });
      expect(dockerPreview.available).toBe(false);
      expect(dockerPreview.reason).not.toMatch(/config\.compute\.docker/i);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await ctx.nativeHosts!.stop();
      fetchSpy.mockRestore();
    }

    // 2. Invalid owner compute config degrades cleanly (truthfully unavailable, no crash, zero calls).
    const badCfgDir = makeTempDir('lattice-r3-compute-bad-');
    const badMgr = new NativeHostsManager({
      dataDir: badCfgDir,
      flags: { compute: true },
      ownerApprovalToken: () => 'r3-bad-cfg-token',
      computeConfig: {
        docker: { enabled: true, defaultImageDigest: 'ubuntu:latest' },
        gcp: { enabled: true, projectId: 'lattice-val-01', zone: 'us-central1-a', accessTokenEnv: 'GOOGLE_APPLICATION_CREDENTIALS' },
      },
    });
    try {
      await badMgr.start();
      const opts = await badMgr.computeConsumers!.listComputeOptions('creative-studio');
      const dOpt = opts.find((o) => o.driverId === 'docker-local');
      const gOpt = opts.find((o) => o.driverId === 'gcp-compute');
      expect(dOpt?.available).toBe(false);
      expect(dOpt?.reason).toMatch(/configuration invalid/i);
      expect(gOpt?.available).toBe(false);
      expect(gOpt?.reason).toMatch(/configuration invalid/i);
    } finally {
      await badMgr.stop();
    }

    // 3. HeadlessHostCoordinator wires SecretStore recovery cleanly inside NativeHostsManager across restart (zero plaintext in SQLite).
    const hhDir = makeTempDir('lattice-r3-hh-recovery-');
    const allowedRoot = makeTempDir('lattice-r3-hh-root-');
    const hostStateDir = makeTempDir('lattice-r3-hh-host-state-');
    const protector = new MemoryProtector();
    const pairingKey = `lhpk_${crypto.randomBytes(24).toString('hex')}`;
    const hostServer = new HeadlessHostLoopbackServer({
      allowedRoots: [allowedRoot],
      pairingKey,
      stateDir: hostStateDir,
    });
    const readyInfo = await hostServer.start();
    try {
      const endpoint = readyInfo.endpoint;

      const mgr1 = new NativeHostsManager({
        dataDir: hhDir,
        flags: { headlessHost: true },
        headlessHostOptions: { recoverySecretProtector: protector },
      });
      let hostId = '';
      try {
        await mgr1.start();
        const paired = await mgr1.headlessHostCoordinator!.pairLoopbackHost({
          label: 'R3 Recovery Host',
          endpoint,
          pairingKey,
          allowedRoots: [allowedRoot],
        });
        hostId = paired.host.hostId;
        const vaultFile = path.join(hhDir, HEADLESS_HOST_RECOVERY_VAULT_FILE);
        expect(fs.existsSync(vaultFile)).toBe(true);
        const vaultRaw = fs.readFileSync(vaultFile, 'utf8');
        expect(vaultRaw).not.toContain('lhrec_');
        expect(vaultRaw).not.toContain('lhst_');

        // Confirm zero plaintext session or recovery tokens anywhere in SQLite database or WAL bytes.
        const dbPath = mgr1.persistence!.db.dbPath;
        const dbBytes = Buffer.concat([
          fs.readFileSync(dbPath),
          ...(fs.existsSync(`${dbPath}-wal`) ? [fs.readFileSync(`${dbPath}-wal`)] : []),
        ]).toString('latin1');
        expect(dbBytes).not.toMatch(/lhst_|lhrec_/);
      } finally {
        await mgr1.stop();
      }

      // Restart NativeHostsManager on the same dataDir + protector: mounted recovery reconnects from SecretStore without re-pairing.
      const mgr2 = new NativeHostsManager({
        dataDir: hhDir,
        flags: { headlessHost: true },
        headlessHostOptions: { recoverySecretProtector: protector },
      });
      try {
        await mgr2.start();
        const recon = await mgr2.headlessHostCoordinator!.reconnectHost(hostId);
        expect(recon.mode).toBe('recovery_only');
        expect(recon.executionRestored).toBe(false);
        expect(recon.hostId).toBe(hostId);
      } finally {
        await mgr2.stop();
      }
    } finally {
      await hostServer.close();
    }
  }, 40_000);

  it('Batch C1 r4: NativeHostsManager forwards acknowledgeNoGcpHardDollarCap=false (blocking new GCP provision) while never blocking inspect/stop/delete/cleanup', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const dir = makeTempDir('lattice-r4-gcp-cap-');
    const cfg = loadConfig({
      dataDir: dir,
      vaultPath: path.join(dir, 'missing-vault'),
      port: await findFreePort(),
      compute: {
        gcp: {
          enabled: true,
          projectId: 'lattice-val-01',
          zone: 'us-central1-a',
          defaultMachineType: 'e2-micro',
          allowedMachineTypes: ['e2-micro'],
          accessTokenEnv: 'LATTICE_R4_TEST_GCP_TOKEN',
          // Omitting acknowledgeNoGcpHardDollarCap defaults to false (v1-compatible fail-closed)
          maxValidationBudgetUsd: 0.1,
          maxTtlSeconds: 300,
        },
      },
    });
    expect(cfg.compute?.gcp?.acknowledgeNoGcpHardDollarCap).toBe(false);

    const mgr = new NativeHostsManager({
      dataDir: dir,
      flags: { compute: true },
      ownerApprovalToken: () => 'r4-owner-token',
      computeConfig: cfg.compute,
    });
    try {
      await mgr.start();
      const caps = await mgr.computeManager!.listProviderCapabilities();
      const gcpCap = caps.find((c) => c.driverId === 'gcp-compute');
      expect(gcpCap?.budgetCapAcknowledged).toBe(false);
      expect(gcpCap?.maxValidationBudgetUsd).toBe(0.1);
      expect(gcpCap?.allowedMachineTypes).toEqual(['e2-micro']);

      // Preview refuses with clear opt-in guidance and ZERO outbound calls.
      const preview = await mgr.computeManager!.previewLease({
        driverId: 'gcp-compute',
        ttlSeconds: 180,
        budgetCapUsd: 0.1,
      });
      expect(preview.available).toBe(false);
      expect(preview.budgetCapAcknowledged).toBe(false);
      expect(preview.reason).toMatch(/acknowledgeNoGcpHardDollarCap/i);

      // Direct provision attempt also fails closed with OWNER_APPROVAL_REQUIRED.
      await expect(
        mgr.computeManager!.provisionAllocation(
          {
            driverId: 'gcp-compute',
            ownerApprovalId: 'r4-owner-token',
            ttlSeconds: 180,
            budgetCapUsd: 0.1,
          },
          { requireOwnerApprovalProposal: false },
        ),
      ).rejects.toThrow(/acknowledgeNoGcpHardDollarCap/i);

      // Verify inspect/stop/delete/cleanup stay unblocked even when acknowledgeNoGcpHardDollarCap is false.
      const vms = new Map<string, {
        id: string;
        name: string;
        status: string;
        labels: Record<string, string>;
        zone: string;
        selfLink: string;
        machineType: string;
        creationTimestamp: string;
      }>();
      let vmSeq = 777000;
      let failDeleteOnce = false;
      const transport = async (req: GcpHttpRequest): Promise<GcpHttpResponse> => {
        const parsed = new URL(req.url);
        if (req.method === 'POST' && parsed.pathname.endsWith('/instances')) {
          const body = JSON.parse(req.body ?? '{}') as {
            name: string;
            machineType: string;
            labels: Record<string, string>;
          };
          vmSeq += 1;
          vms.set(body.name, {
            id: String(vmSeq),
            name: body.name,
            status: 'RUNNING',
            labels: body.labels,
            zone: 'projects/lattice-val-01/zones/us-central1-a',
            selfLink: `https://compute.googleapis.com/compute/v1/projects/lattice-val-01/zones/us-central1-a/instances/${body.name}`,
            machineType: body.machineType,
            creationTimestamp: '2026-12-09T00:00:00.000Z',
          });
          return { status: 200, bodyText: JSON.stringify({
            name: `op-ins-${vmSeq}`, status: 'DONE', operationType: 'insert',
            clientOperationId: parsed.searchParams.get('requestId'), targetId: String(vmSeq), targetLink: vms.get(body.name)!.selfLink,
          }) };
        }
        if (req.method === 'GET' && parsed.pathname.endsWith('/instances')) {
          return { status: 200, bodyText: JSON.stringify({ items: [...vms.values()] }) };
        }
        if (req.method === 'GET' && parsed.pathname.includes('/instances/')) {
          const name = parsed.pathname.split('/instances/')[1]!;
          const vm = vms.get(name);
          if (!vm) return { status: 404, bodyText: JSON.stringify({ error: { code: 404 } }) };
          return { status: 200, bodyText: JSON.stringify(vm) };
        }
        if (req.method === 'POST' && parsed.pathname.endsWith('/stop')) {
          const name = parsed.pathname.split('/instances/')[1]!.replace(/\/stop$/, '');
          const vm = vms.get(name);
          if (vm) vm.status = 'TERMINATED';
          return { status: 200, bodyText: JSON.stringify({ name: 'op-stop-1', status: 'DONE' }) };
        }
        if (req.method === 'DELETE' && parsed.pathname.includes('/instances/')) {
          if (failDeleteOnce) {
            failDeleteOnce = false;
            return { status: 503, bodyText: JSON.stringify({ error: { code: 503, message: 'transient GCE delete error' } }) };
          }
          const name = parsed.pathname.split('/instances/')[1]!;
          vms.delete(name);
          return { status: 200, bodyText: JSON.stringify({ name: 'op-del-1', status: 'DONE' }) };
        }
        return { status: 200, bodyText: JSON.stringify({ status: 'DONE' }) };
      };

      // Seed one pre-existing owned VM on the mock GCE backend using an acknowledged instance,
      // then exercise an unacknowledged provider (`acknowledgeNoGcpHardDollarCap: false`) against it.
      const seedProvider = new GcpComputeProvider({
        driverId: 'gcp-unacked-cleanup',
        projectId: 'lattice-val-01',
        zone: 'us-central1-a',
        defaultMachineType: 'e2-micro',
        acknowledgeNoGcpHardDollarCap: true,
        tokenProvider: { getAccessToken: () => ({ accessToken: 'ephemeral-r4-token' }) },
        transport,
      });
      const seeded = await seedProvider.provision('alloc-existing-1', {
        driverId: 'gcp-unacked-cleanup',
        ownerApprovalId: 'owner-1',
        ttlSeconds: 180,
        budgetCapUsd: 0.5,
      });

      const unackedProvider = new GcpComputeProvider({
        driverId: 'gcp-unacked-cleanup',
        projectId: 'lattice-val-01',
        zone: 'us-central1-a',
        defaultMachineType: 'e2-micro',
        acknowledgeNoGcpHardDollarCap: false,
        maxValidationBudgetUsd: 0.0001,
        tokenProvider: { getAccessToken: () => ({ accessToken: 'ephemeral-r4-token' }) },
        transport,
      });

      // Provision blocked; inspect (findAllocationById) works read-only without granting custody;
      // un-rehydrated stop/delete MUST fail closed, and once rehydrated with seeded.resourceIdentity!, stop and delete succeed.
      await expect(
        unackedProvider.provision('alloc-new-blocked', {
          driverId: 'gcp-unacked-cleanup',
          ownerApprovalId: 'owner-1',
          ttlSeconds: 180,
          budgetCapUsd: 0.5,
        }),
      ).rejects.toThrow(/acknowledgeNoGcpHardDollarCap/i);

      const inspected = await unackedProvider.findAllocationById('alloc-existing-1');
      expect(inspected.found).toBe(true);
      expect(inspected.externalInstanceRef).toBe(seeded.externalInstanceRef);

      const unhydratedStop = await unackedProvider.cancelJob(seeded.externalInstanceRef, 'op-cleanup-unhydrated');
      expect(unhydratedStop.cancelled).toBe(false);
      const unhydratedDestroy = await unackedProvider.destroy(seeded.externalInstanceRef);
      expect(unhydratedDestroy.outcome).toBe('cleanup_uncertain');
      expect(vms.size).toBe(1);

      expect(seeded.resourceIdentity).toBeDefined();
      unackedProvider.rehydrateResourceIdentity(seeded.resourceIdentity!);

      const stopped = await unackedProvider.cancelJob(seeded.externalInstanceRef, 'op-cleanup-1');
      expect(stopped.cancelled).toBe(true);
      const destroyed = await unackedProvider.destroy(seeded.externalInstanceRef);
      expect(destroyed.outcome).toBe('destroyed');
      expect(vms.size).toBe(0);

      // Provision one managed allocation via seedProvider, force cleanup_uncertain via transient DELETE 503,
      // then swap in unackedProvider (`acknowledgeNoGcpHardDollarCap: false`) and confirm retryUncertainCleanup succeeds.
      await mgr.computeManager!.registerProvider(seedProvider);
      const seedPreview = await mgr.computeManager!.previewLease(
        {
          driverId: 'gcp-unacked-cleanup',
          ttlSeconds: 180,
          budgetCapUsd: 0.5,
        },
        { issueApprovalProposal: true },
      );
      expect(seedPreview.available).toBe(true);
      const managedAlloc = await mgr.computeManager!.provisionAllocation(
        {
          driverId: 'gcp-unacked-cleanup',
          ownerApprovalId: 'r4-owner-token',
          approvalProposalToken: seedPreview.approvalProposalToken,
          ttlSeconds: 180,
          budgetCapUsd: 0.5,
        },
        { requireOwnerApprovalProposal: true },
      );
      failDeleteOnce = true;
      const uncertain = await mgr.computeManager!.stopAllocation(managedAlloc.id, 'Transient delete failure');
      expect(uncertain.state).toBe('cleanup_uncertain');

      await mgr.computeManager!.registerProvider(unackedProvider);
      const cleaned = await mgr.computeManager!.retryUncertainCleanup(managedAlloc.id);
      expect(cleaned.state).toBe('cleaned');
      expect(vms.size).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      await mgr.stop();
      fetchSpy.mockRestore();
    }
  }, 30_000);
});
