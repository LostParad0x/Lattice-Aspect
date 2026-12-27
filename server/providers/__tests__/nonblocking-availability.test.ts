import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createContext } from '../../app.js';
import type * as ClaudeSdk from '@anthropic-ai/claude-agent-sdk';
import { loadConfig } from '../../config.js';
import { clearResolvedBinaryCache, readWindowsPathNowAsync, resolveBinaryAsync, selectedBinary, type ResolvedBinary } from '../common.js';

// Loading a workspace or checking availability must not evaluate the SDK for
// a future managed turn or voice call. Leave the real export surface intact.
const sdkLoaded = vi.hoisted(() => vi.fn());
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  sdkLoaded();
  return importOriginal<typeof ClaudeSdk>();
});

function stats(times: number[]) {
  const sorted = [...times].sort((a, b) => a - b);
  return {
    p50: sorted[Math.floor((sorted.length - 1) * 0.5)]!,
    p95: sorted[Math.floor((sorted.length - 1) * 0.95)]!,
    max: sorted[sorted.length - 1]!,
  };
}

function createInertExe(dir: string, name: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, 'inert-fixture-binary', 'utf8');
  return file;
}

describe('LA-13 — nonblocking provider availability on read projections', () => {
  const tempDirs: string[] = [];
  const cleanups: Array<() => Promise<void> | void> = [];
  const origEnv = {
    PATH: process.env.PATH,
    USERPROFILE: process.env.USERPROFILE,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
  };

  afterEach(async () => {
    while (cleanups.length) {
      await cleanups.pop()!();
    }
    process.env.PATH = origEnv.PATH;
    process.env.USERPROFILE = origEnv.USERPROFILE;
    process.env.LOCALAPPDATA = origEnv.LOCALAPPDATA;
    clearResolvedBinaryCache();
    while (tempDirs.length) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  function isolateCleanToolProfile() {
    const cleanHome = fs.mkdtempSync(path.join(os.tmpdir(), 'la13-home-'));
    tempDirs.push(cleanHome);
    process.env.PATH = process.platform === 'win32' ? 'C:\\Windows\\System32;C:\\Windows' : '/usr/bin:/bin';
    process.env.USERPROFILE = cleanHome;
    process.env.LOCALAPPDATA = cleanHome;
    clearResolvedBinaryCache();
    return cleanHome;
  }

  it.runIf(process.platform === 'win32')('keeps a restricted process PATH on refresh even if the signed-in Windows user has other tools', async () => {
    const home = isolateCleanToolProfile();
    vi.stubEnv('AGENTIC_OS_WINDOWS_PATH', 'process-only');
    try {
      expect(await readWindowsPathNowAsync()).toEqual([]);
      const name = 'la-isolated-' + randomUUID();
      expect(await resolveBinaryAsync(name, { fresh: true })).toBeUndefined();
      const selected = createInertExe(home, name + '.exe');
      process.env.PATH = home + ';' + process.env.PATH;
      expect((await resolveBinaryAsync(name, { fresh: true }))?.path.toLowerCase()).toBe(selected.toLowerCase());
    } finally { vi.unstubAllEnvs(); }
  });

  function makeFixture(options: { claudeBinary?: string; claudeApproved?: boolean; explicitProfile?: boolean } = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'la13-fixture-'));
    tempDirs.push(root);
    const dataDir = path.join(root, 'data');
    const proj = path.join(root, 'project');
    const profileDir = path.join(root, 'claude-profile');
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(proj, { recursive: true });
    if (options.explicitProfile) fs.mkdirSync(profileDir, { recursive: true });
    const cfg = loadConfig({
      dataDir,
      port: 49461,
      roots: [proj],
      providers: {
        allowManagedSessions: true,
        ...(options.claudeBinary ? { claudeBinary: options.claudeBinary } : {}),
        ...(options.claudeApproved ? { claudeManagedAuth: 'api-key-approved' } : {}),
        ...(options.explicitProfile ? { claudeProfile: { home: profileDir, userHome: profileDir, tempDir: profileDir } } : {}),
      },
    });
    const ctx = createContext(cfg, {
      seedReal: false,
      discoverVault: false,
      activityBackground: false,
      nativeHostFlags: { providerV3: true, shadowDb: true, roomsSqlite: false, agentsSqlite: false },
    });
    ctx.store.state.projects.push({ id: 'synthetic', name: 'Fixture', rootPath: proj, archived: false } as never);
    const managed = ctx.agents.managed!;
    cleanups.push(async () => {
      await ctx.rooms.stop();
      ctx.orchestration.stop();
      await ctx.tokenSessions?.stop();
      await ctx.nativeHosts?.stop();
    });
    const create = (provider: 'claude' | 'codex') =>
      managed.create({
        provider,
        projectId: 'synthetic',
        idempotencyKey: randomUUID(),
        config: { model: 'fixture', policy: 'review', trustRuntime: true } as never,
      });
    return { root, dataDir, proj, cfg, ctx, managed, create };
  }

  it('shares asynchronous first-page status checks and never repeats a missing lookup synchronously', async () => {
    isolateCleanToolProfile();
    const { ctx } = makeFixture({ claudeBinary: 'absent-' + randomUUID() });
    const asyncLookup = vi.spyOn(ctx.providers, 'resolveAsync').mockResolvedValue(undefined);
    const syncLookup = vi.spyOn(ctx.providers, 'resolve');
    const [first, second] = await Promise.all([ctx.providers.all(), ctx.providers.all()]);
    expect(first).toEqual(second);
    expect(first.map(row => row.available)).toEqual([false, false]);
    expect(asyncLookup).toHaveBeenCalledTimes(2);
    expect(syncLookup).not.toHaveBeenCalled();
    expect(sdkLoaded).not.toHaveBeenCalled();
  });

  it('40 room snapshots on missing bare claude command perform zero synchronous provider lookups', async () => {
    isolateCleanToolProfile();
    const { ctx, managed, create } = makeFixture();
    await Promise.all([ctx.providers.refreshBinaryAsync('claude'), ctx.providers.refreshBinaryAsync('codex')]);
    expect(selectedBinary('claude').known).toBe(false);

    const a = create('claude');
    const b = create('codex');
    const { room } = ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'LA-13 Read Projection',
      claudeSessionId: a.id,
      codexSessionId: b.id,
    });
    ctx.rooms.send(room.id, { idempotencyKey: randomUUID(), text: 'x'.repeat(2048), quiet: true });

    // Warm 2 reads.
    ctx.rooms.snapshot(room.id);
    ctx.rooms.snapshot(room.id);

    const syncResolveSpy = vi.spyOn(ctx.providers, 'resolve');
    const times: number[] = [];
    let syncResolveCalls = 0;
    try {
      for (let i = 0; i < 40; i++) {
        const t0 = performance.now();
        const snap = ctx.rooms.snapshot(room.id);
        times.push(+(performance.now() - t0).toFixed(3));
        expect(snap.messages).toHaveLength(1);
        const claudePart = snap.participants.find((p) => p.sessionId === a.id);
        expect(claudePart?.available).toBe(false);
        await new Promise((r) => setImmediate(r));
      }
      syncResolveCalls = syncResolveSpy.mock.calls.length;
      const s = stats(times);
      console.log('LA13_BENCHMARK', JSON.stringify({ syncResolveCalls, snapshot: s }));
    } finally {
      syncResolveSpy.mockRestore();
    }

    expect(syncResolveCalls).toBe(0);
    expect(managed.activation('claude')).toMatch(/Claude Code \(claude\) was not found/);
  }, 60_000);

  it('coalesces cold lookups across multiple same-provider room participants with zero sync calls', async () => {
    isolateCleanToolProfile();
    const { ctx, create } = makeFixture();

    const c1 = create('claude');
    const c2 = create('claude');
    const c3 = create('claude');
    const x1 = create('codex');
    const { room } = ctx.rooms.create({
      idempotencyKey: randomUUID(),
      title: 'Multi-participant',
      participants: [
        { sessionId: c1.id, handle: 'claude-1' },
        { sessionId: c2.id, handle: 'claude-2' },
        { sessionId: c3.id, handle: 'claude-3' },
        { sessionId: x1.id, handle: 'codex-1' },
      ],
    });

    const syncSpy = vi.spyOn(ctx.providers, 'resolve');
    const origRefresh = ctx.providers.refreshBinaryAsync.bind(ctx.providers);
    const refreshSpy = vi.spyOn(ctx.providers, 'refreshBinaryAsync').mockImplementation((p) => origRefresh(p));

    try {
      // Cold snapshot with 3 Claude + 1 Codex participants does zero synchronous lookups.
      const snap1 = ctx.rooms.snapshot(room.id);
      expect(snap1.participants).toHaveLength(4);
      expect(syncSpy).not.toHaveBeenCalled();

      // Wait for single-flight async refreshes to settle and cache the misses.
      await ctx.providers.refreshBinaryAsync('claude');
      await ctx.providers.refreshBinaryAsync('codex');
      const callsAfterWarm = refreshSpy.mock.calls.length;

      // 20 more snapshots with 3 Claude + 1 Codex participants hit warm cache with zero additional refreshes or sync lookups.
      for (let i = 0; i < 20; i++) {
        const snap = ctx.rooms.snapshot(room.id);
        expect(snap.participants).toHaveLength(4);
      }
      expect(syncSpy).not.toHaveBeenCalled();
      expect(refreshSpy.mock.calls.length).toBe(callsAfterWarm);
    } finally {
      syncSpy.mockRestore();
      refreshSpy.mockRestore();
    }
  });

  it('respects configured binary paths and profile/binary path changes immediately', () => {
    isolateCleanToolProfile();
    const { root, cfg, ctx, managed } = makeFixture({ claudeApproved: true });
    const fakeExe = createInertExe(path.join(root, 'custom-bin'), 'claude.exe');
    const missingExe = path.join(root, 'custom-bin', 'missing-claude.exe');

    const syncSpy = vi.spyOn(ctx.providers, 'resolve');
    try {
      // Explicit valid binary path resolves immediately via stat without blocking PATH search.
      cfg.providers.claudeBinary = fakeExe;
      expect(managed.activation('claude')).toBeUndefined();
      expect(managed.claudeSetup({ nonBlocking: true }).bin?.path).toBe(fakeExe);

      // Switching to a missing explicit binary path immediately reports the configured binary problem.
      cfg.providers.claudeBinary = missingExe;
      expect(managed.activation('claude')).toContain(missingExe);
      expect(managed.claudeSetup({ nonBlocking: true }).problem).toContain(missingExe);

      // Switching profile updates claudeSetup immediately.
      const profileDir = path.join(root, 'claude-profile-2');
      fs.mkdirSync(profileDir, { recursive: true });
      cfg.providers.claudeBinary = fakeExe;
      cfg.providers.claudeProfile = { home: profileDir, userHome: profileDir, tempDir: profileDir };
      expect(managed.claudeSetup({ nonBlocking: true }).profile?.home).toBe(profileDir);
      expect(managed.activation('claude')).toBeUndefined();
      expect(syncSpy).not.toHaveBeenCalled();
    } finally {
      syncSpy.mockRestore();
    }
  });

  it('preserves detector hit and detector miss precedence over cached results', async () => {
    isolateCleanToolProfile();
    const { root, ctx, managed } = makeFixture({ claudeApproved: true, explicitProfile: true });
    const binDir = path.join(root, 'detected-bin');
    const fakeExe = createInertExe(binDir, 'claude.exe');

    // Prime a cached miss first.
    await ctx.providers.refreshBinaryAsync('claude');
    expect(managed.activation('claude')).toMatch(/Claude Code \(claude\) was not found/);

    // Authoritative detector HIT immediately overrides the cached miss.
    const detected = await resolveBinaryAsync('claude', {
      windowsPath: [binDir],
      fresh: true,
      skipPathSearch: true,
    });
    expect(detected?.path.toLowerCase()).toBe(fakeExe.toLowerCase());
    expect(selectedBinary('claude').known).toBe(true);
    expect(managed.activation('claude')).toBeUndefined();

    // Authoritative detector MISS immediately overrides the prior hit.
    const missed = await resolveBinaryAsync('claude', {
      windowsPath: [],
      fresh: true,
      skipPathSearch: true,
    });
    expect(missed).toBeUndefined();
    expect(selectedBinary('claude').known).toBe(true);
    expect(managed.activation('claude')).toMatch(/Claude Code \(claude\) was not found/);
  });

  it('picks up newly installed provider on explicit refresh and on cache TTL expiry', async () => {
    isolateCleanToolProfile();
    const { root, ctx, managed } = makeFixture({ claudeApproved: true, explicitProfile: true });
    const installDir = path.join(root, 'installed-bin');
    fs.mkdirSync(installDir, { recursive: true });

    // 1. Prime missing binary.
    await ctx.providers.refreshBinaryAsync('claude');
    expect(managed.activation('claude')).toMatch(/Claude Code \(claude\) was not found/);

    // 2. Simulate installing claude into PATH; explicit refreshBinaryAsync picks it up immediately.
    const installedExe = createInertExe(installDir, 'claude.exe');
    process.env.PATH = `${installDir};${process.env.PATH}`;
    const refreshed = await ctx.providers.refreshBinaryAsync('claude');
    expect(refreshed?.path.toLowerCase()).toBe(installedExe.toLowerCase());
    expect(managed.activation('claude')).toBeUndefined();

    // 3. Simulate cache expiry (> 60s) after a cached miss: resolveNonBlocking triggers background refresh and picks up binary.
    const internals = ctx.providers as unknown as {
      binaries: Map<string, { at: number; bin?: ResolvedBinary }>;
    };
    internals.binaries.set('claude\u0000claude', { at: Date.now() - 61_000 });
    // First read after expiry triggers async refresh without blocking.
    expect(managed.activation('claude', 'view')).toMatch(/Checking/);
    await vi.waitFor(() => {
      expect(managed.activation('claude', 'view')).toBeUndefined();
    }, { timeout: 5000 });
  });

  it.each(['cold', 'expired negative', 'expired positive'])('settles a %s lookup on first admission', async (state) => {
    isolateCleanToolProfile();
    const { root, ctx, managed } = makeFixture({ claudeApproved: true, explicitProfile: true });
    // Let the empty-profile lookup finish before installing a stand-in.
    await ctx.providers.refreshBinaryAsync('claude');
    clearResolvedBinaryCache();
    const dir = path.join(root, 'tools');
    fs.mkdirSync(dir);
    process.env.PATH = dir + path.delimiter + process.env.PATH;
    const file = createInertExe(dir, 'claude.exe');
    const bins = (ctx.providers as unknown as { binaries: Map<string, { at: number; bin?: ResolvedBinary }> }).binaries;
    const key = 'claude\u0000claude';
    const installed = await ctx.providers.refreshBinaryAsync('claude');
    expect(installed?.path.toLowerCase()).toBe(file.toLowerCase());
    if (state === 'expired positive') fs.renameSync(file, file + '.removed');
    clearResolvedBinaryCache();
    bins.clear();
    if (state !== 'cold') bins.set(key, { at: Date.now() - 61_000, ...(state === 'expired positive' ? { bin: installed } : {}) });
    if (state === 'expired positive') expect(managed.activation('claude', 'admission')).toMatch(/not found/);
    else expect(managed.activation('claude', 'admission')).toBeUndefined();
  });

  it('keeps launch-time fail-closed verification intact when binary is missing', async () => {
    isolateCleanToolProfile();
    const { ctx, managed, create } = makeFixture({ claudeApproved: true, explicitProfile: true });
    const s = create('claude');

    // Even after read-projection priming caches a miss, send() performs fresh blocking verification and fails closed.
    await ctx.providers.refreshBinaryAsync('claude');
    expect(managed.activation('claude')).toMatch(/Claude Code \(claude\) was not found/);

    const syncSpy = vi.spyOn(ctx.providers, 'resolve');
    try {
      await expect(
        managed.send(s.id, { idempotencyKey: randomUUID(), text: 'hello' }),
      ).rejects.toThrow(/Claude Code \(claude\) was not found/);
      expect(syncSpy).toHaveBeenCalledWith('claude');
    } finally {
      syncSpy.mockRestore();
    }
  });
});
