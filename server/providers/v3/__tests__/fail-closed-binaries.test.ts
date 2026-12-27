import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bundledClaudeBinary, selectClaudeBinary, type ClaudeAuthRoute } from '../../../agents/managed/claude-preflight.js';
import { spawnArgs } from '../../common.js';
import { resolveHostProviderDriverOptions } from '../../../runtime-host/host-process.js';
import { missingBinary } from '../drivers/missing-binary.js';
import {
  ClaudeV3Driver,
  createAcpDriver,
  type ClaudeQueryFactory,
  type ClaudeQueryLaunchOptions,
} from '../index.js';

// Fail closed, never a real Claude (the owner, 2026-12-10). The v2 path runs the one binary the app is configured with (or,
// with nothing configured, the one it discovers) and refuses plainly when that cannot be used: no bare name looked up on
// PATH and no Agent SDK bundled build, which signs in with whatever account the machine holds.

const API_KEY_ROUTE: ClaudeAuthRoute = { apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' };

const dirs: string[] = [];
function mkTemp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true });
});

function recordingFactory() {
  const started: string[] = [];
  const factory: ClaudeQueryFactory = async (_input, options: ClaudeQueryLaunchOptions) => {
    started.push(options.binary.path);
    throw new Error('stand-in: stopped before input');
  };
  return { started, factory };
}

async function runOneTurn(driver: ClaudeV3Driver, cwd: string) {
  const session = await driver.openSession({
    sessionId: `sess-${Math.random().toString(36).slice(2, 8)}`,
    provider: 'claude',
    cwd,
    visibility: 'durable',
    confinementMode: 'project-restricted',
    metadata: { policyContext: { cwd, config: { model: 'claude-opus-5-5', policy: 'review', trustRuntime: true }, route: API_KEY_ROUTE } },
  } as never);
  return session.dispatchTurn({ operationId: 'op-1', text: 'hello' } as never, { emit: () => undefined });
}

describe('v2 binary choice fails closed', () => {
  it('never advertises an SDK program to the release channel, even with development dependencies present', () => {
    vi.stubEnv('LATTICE_INSTALL_CHANNEL', 'v2');
    try { expect(bundledClaudeBinary()).toBeUndefined(); } finally { vi.unstubAllEnvs(); }
  });
  it('selectClaudeBinary without substitution never chooses the bundled build', () => {
    const root = mkTemp('lattice-fc-select-');
    const bundled = { path: path.join(root, 'bundled', 'claude.exe'), needsShell: false };
    const shim = { path: path.join(root, 'claude.cmd'), needsShell: true };

    const fromShim = selectClaudeBinary({ dataDir: root, substitute: false, resolveInstalled: () => shim, resolveBundled: () => bundled });
    expect(fromShim.chosen?.path).toBe(shim.path);
    expect(fromShim.chosen?.unavailableReason).toMatch(/does not substitute another build/);
    expect(fromShim.bundled).toBeUndefined();
    expect(fromShim.fallback).toBeUndefined();

    const none = selectClaudeBinary({ dataDir: root, substitute: false, resolveInstalled: () => undefined, resolveBundled: () => bundled });
    expect(none.chosen?.path).not.toBe(bundled.path);
    // the owner, 2026-12-10. The refusal tells a newcomer exactly how to install Claude Code.
    expect(none.chosen?.unavailableReason).toMatch(/^Claude Code is not installed on this PC, and Lattice Aspect runs only Claude Code itself, never a stand-in build\./);
    expect(none.chosen?.unavailableReason).toContain('1. Open https://docs.claude.com/en/docs/claude-code and run Anthropic’s installer for Windows from that page.');
    expect(none.chosen?.unavailableReason).toContain('2. In a terminal, run claude auth login and sign in with your Claude subscription.');
    expect(none.chosen?.unavailableReason).toContain('3. Close and reopen Lattice Aspect, then send the message again.');
    expect(none.chosen?.unavailableReason).not.toMatch(/bundled|API key/i);
    expect(none.bundled).toBeUndefined();

    const usable = { path: path.join(root, 'claude.exe'), needsShell: false };
    const ok = selectClaudeBinary({ dataDir: root, substitute: false, resolveInstalled: () => usable, resolveBundled: () => bundled });
    expect(ok.chosen).toEqual(usable);
    expect(ok.fallback).toBeUndefined();

    // v1's documented order is unchanged when substitution is allowed.
    const v1 = selectClaudeBinary({ dataDir: root, resolveInstalled: () => shim, resolveBundled: () => bundled });
    expect(v1.chosen?.path).toBe(bundled.path);
  });

  it('the runtime host launches exactly the configured stand-in Claude, and refuses a missing one with nothing spawned', async () => {
    const dataDir = mkTemp('lattice-fc-host-');
    const standIn = path.join(dataDir, 'stand-in', 'claude.exe');
    fs.mkdirSync(path.dirname(standIn), { recursive: true });
    fs.writeFileSync(standIn, 'stand-in', 'utf8');
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ providers: { claudeBinary: standIn, claudeManagedAuth: 'api-key-approved' } }), 'utf8');

    const configured = await resolveHostProviderDriverOptions(dataDir);
    expect(configured.claude?.installedBinary?.path).toBe(standIn);
    expect(configured.claude?.installedBinary?.configured).toBe(true);
    expect((configured.claude as { bundledBinary?: unknown }).bundledBinary).toBeUndefined();

    const one = recordingFactory();
    const driver = new ClaudeV3Driver({ ...configured.claude, route: API_KEY_ROUTE, env: { ANTHROPIC_API_KEY: 'stand-in' }, queryFactory: one.factory } as never);
    const res = await runOneTurn(driver, dataDir);
    expect(res.state).toBe('failed');
    expect(one.started).toEqual([standIn]);

    const missing = path.join(dataDir, 'nowhere', 'claude.exe');
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ providers: { claudeBinary: missing, claudeManagedAuth: 'api-key-approved' } }), 'utf8');
    const refused = await resolveHostProviderDriverOptions(dataDir);
    expect(refused.claude?.installedBinary?.unavailableReason).toMatch(/was not found or could not be resolved/);
    const two = recordingFactory();
    const driver2 = new ClaudeV3Driver({ ...refused.claude, route: API_KEY_ROUTE, env: { ANTHROPIC_API_KEY: 'stand-in' }, queryFactory: two.factory } as never);
    const res2 = await runOneTurn(driver2, dataDir);
    expect(res2.state).toBe('failed');
    expect(res2.error).toContain(missing);
    expect(two.started).toEqual([]);
  });

  it('the Claude driver never launches the bundled build: not with no binary, not for an unusable one, not after a failure before input', async () => {
    const root = mkTemp('lattice-fc-driver-');
    const bundled = { kind: 'bundled' as const, path: path.join(root, 'bundled-claude.exe') };

    // What the app's resolvers hand over when no Claude Code is found: a refusal, with the bundled build beside it ignored.
    const notFound = selectClaudeBinary({ dataDir: root, substitute: false, resolveInstalled: () => undefined, resolveBundled: () => ({ path: bundled.path, needsShell: false }) });
    const none = recordingFactory();
    const noBinary = new ClaudeV3Driver({
      route: API_KEY_ROUTE,
      env: { ANTHROPIC_API_KEY: 'stand-in' },
      installedBinary: { kind: 'installed', path: notFound.chosen!.path, needsShell: false, unavailableReason: notFound.chosen!.unavailableReason },
      bundledBinary: bundled,
      queryFactory: none.factory,
    });
    const r1 = await runOneTurn(noBinary, root);
    expect(r1.state).toBe('failed');
    expect(r1.error).toMatch(/Claude Code is not installed on this PC/);
    expect(none.started).toEqual([]);

    // A driver built with no binary at all, on the real launcher: the bare placeholder is refused, not looked up on PATH.
    const bare = new ClaudeV3Driver({ route: API_KEY_ROUTE, env: { ANTHROPIC_API_KEY: 'stand-in' }, bundledBinary: bundled });
    const r0 = await runOneTurn(bare, root);
    expect(r0.state).toBe('failed');
    expect(r0.error).toMatch(/Claude Code is not installed on this PC/);

    const shim = recordingFactory();
    const unusable = new ClaudeV3Driver({
      route: API_KEY_ROUTE,
      env: { ANTHROPIC_API_KEY: 'stand-in' },
      installedBinary: { kind: 'installed', path: path.join(root, 'claude.cmd'), needsShell: true },
      bundledBinary: bundled,
      queryFactory: shim.factory,
    });
    const r2 = await runOneTurn(unusable, root);
    expect(r2.state).toBe('failed');
    expect(shim.started).toEqual([]);

    const once = recordingFactory();
    const discovered = path.join(root, 'claude.exe');
    const failing = new ClaudeV3Driver({
      route: API_KEY_ROUTE,
      env: { ANTHROPIC_API_KEY: 'stand-in' },
      installedBinary: { kind: 'installed', path: discovered },
      bundledBinary: bundled,
      queryFactory: once.factory,
    });
    const r3 = await runOneTurn(failing, root);
    expect(r3.state).toBe('failed');
    expect(once.started).toEqual([discovered]);
  });

  it('a missing binary is refused before any process starts, for every other runtime', () => {
    for (const [name, label, setting] of [['codex', 'Codex', 'codexBinary'], ['agy', 'Antigravity', 'antigravityBinary'], ['grok', 'Grok', 'grokBinary'], ['opencode', 'OpenCode', 'opencodeBinary'], ['hermes', 'Hermes', 'hermesBinary']] as const) {
      const bin = missingBinary(name, label, setting);
      expect(bin.unavailableReason).toContain(`providers.${setting}`);
      expect(() => spawnArgs(bin, ['--version'])).toThrow(/was not found/);
    }
  });

  it('an ACP driver with no binary, or whose live resolver finds none, refuses before any command runs', async () => {
    const root = mkTemp('lattice-fc-acp-');
    for (const dialect of ['grok', 'antigravity'] as const) {
      let ran = 0;
      const commandRunner = (async () => { ran += 1; return { status: 0, stdout: '', stderr: '' }; }) as never;
      const bare = createAcpDriver({ dialect, commandRunner });
      await expect(bare.listModels(root)).rejects.toThrow(/was not found/);

      // A binary seen at start is not used once the live resolver no longer finds one.
      const stale = createAcpDriver({ dialect, commandRunner, bin: { path: path.join(root, `${dialect}.exe`), needsShell: false }, resolveBin: () => undefined });
      await expect(stale.listModels(root)).rejects.toThrow(/was not found/);
      expect(ran).toBe(0);
    }
  });

  it("the runtime host follows the app's AGENTIC_OS_CLAUDE_BIN override over data/config.json, as server/config.ts does", async () => {
    const dataDir = mkTemp('lattice-fc-override-');
    const fromFile = path.join(dataDir, 'file', 'claude.exe');
    const fromEnv = path.join(dataDir, 'env', 'claude.exe');
    for (const f of [fromFile, fromEnv]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'stand-in', 'utf8'); }
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ providers: { claudeBinary: fromFile } }), 'utf8');
    const before = process.env.AGENTIC_OS_CLAUDE_BIN;
    process.env.AGENTIC_OS_CLAUDE_BIN = fromEnv;
    try {
      const opts = await resolveHostProviderDriverOptions(dataDir);
      expect(opts.claude?.installedBinary?.path).toBe(fromEnv);
      expect(opts.claude?.installedBinary?.configured).toBe(true);
    } finally {
      if (before === undefined) delete process.env.AGENTIC_OS_CLAUDE_BIN; else process.env.AGENTIC_OS_CLAUDE_BIN = before;
    }
  });

  it('the AGENTIC_OS_*_BIN overrides still win when data/config.json is missing or malformed (Nebula, 2026-12-10, P1)', async () => {
    const dataDir = mkTemp('lattice-fc-noconfig-');
    const claude = path.join(dataDir, 'env', 'claude.exe');
    const codex = path.join(dataDir, 'env', 'codex.exe');
    fs.mkdirSync(path.dirname(claude), { recursive: true });
    for (const f of [claude, codex]) fs.writeFileSync(f, 'stand-in', 'utf8');
    const before = { claude: process.env.AGENTIC_OS_CLAUDE_BIN, codex: process.env.AGENTIC_OS_CODEX_BIN };
    process.env.AGENTIC_OS_CLAUDE_BIN = claude;
    process.env.AGENTIC_OS_CODEX_BIN = codex;
    try {
      for (const config of [undefined, '{ "providers": { "claudeBinary": ']) {
        if (config === undefined) fs.rmSync(path.join(dataDir, 'config.json'), { force: true });
        else fs.writeFileSync(path.join(dataDir, 'config.json'), config, 'utf8');
        const opts = await resolveHostProviderDriverOptions(dataDir);
        expect(opts.claude?.installedBinary?.path).toBe(claude);
        expect(opts.claude?.installedBinary?.configured).toBe(true);
        expect(opts.codex?.binary?.path).toBe(codex);
        // what the live resolvers read before each turn, too
        expect(opts.claude?.resolveConfig?.().installedBinary?.path).toBe(claude);
        expect(opts.codex?.resolveConfig?.().binary?.path).toBe(codex);
      }
    } finally {
      for (const [k, v] of [['AGENTIC_OS_CLAUDE_BIN', before.claude], ['AGENTIC_OS_CODEX_BIN', before.codex]] as const) {
        if (v === undefined) delete process.env[k]; else process.env[k] = v;
      }
    }
  });

  it('the runtime host refuses a configured crew binary it cannot resolve instead of looking one up on PATH', async () => {
    const dataDir = mkTemp('lattice-fc-crew-');
    const missing = path.join(dataDir, 'nowhere', 'grok.exe');
    fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ providers: { grokBinary: missing, opencodeBinary: path.join(dataDir, 'nowhere', 'opencode.exe') } }), 'utf8');
    const opts = await resolveHostProviderDriverOptions(dataDir);
    const grok = (opts.grok as { resolveBin: () => { path: string; unavailableReason?: string } }).resolveBin();
    expect(grok.path).toBe(missing);
    expect(grok.unavailableReason).toMatch(/providers\.grokBinary/);
    const openCode = (opts.opencode as { resolveBin: () => { unavailableReason?: string } }).resolveBin();
    expect(openCode.unavailableReason).toMatch(/providers\.opencodeBinary/);
  });
});
