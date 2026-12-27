import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, type AppConfig } from '../config.js';
import { createApp as serviceApp, createContext, GATEWAY_ROUTES, type AppContext } from '../app.js';
import { pageCookieName } from '../lib/page-key.js';
import { DELIVERY_PROOF_ROUTE, deliveryProof } from '../lib/delivery-proof.js';
import childProcess from 'node:child_process';
import { afterEach, beforeEach, vi } from 'vitest';
import { atFileEnd } from './file-end.js';
import type { VoiceOptions } from '../voice/service.js';
import { allModulesOn, type ModuleId } from '../../shared/modules.js';
import { hermeticMachine, type HealthMachine } from '../health/checks.js';
import { agentPlaces } from '../platform/routes.js';
import type { RuntimeSink } from '../agents/managed/contract.js';

export function tmpDir(prefix = 'aos-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/**
 * A stand-in runtime's submission as every real adapter makes it (send speed, 2026-11-12, and the service's own guard of
 * 2026-11-13): beforeSubmit first, where the checks that guard input are joined, then `submission-begun`, then `submit`
 * (its identity, its acknowledgement). The service accepts no submission or acknowledgement sooner. Resolves true once
 * submitted; when a check or the service refused it, calls `fail` with the reason (as an adapter fails its turn) and
 * resolves false.
 */
export async function submitLikeARuntime(sink: Pick<RuntimeSink, 'beforeSubmit' | 'stage'>, fail: (error: string) => void, submit: () => void = () => undefined): Promise<boolean> {
  try { await sink.beforeSubmit?.(); sink.stage?.('submission-begun'); submit(); return true; }
  catch (error) { fail((error as Error).message); return false; }
}

/** Installs a stand-in CLI as an npm-style .cmd shim over a node script, as npm does on Windows. */
export function fakeShim(binDir: string, name: string, source: string): string {
  const entryDir = path.join(binDir, 'node_modules', 'fake');
  fs.mkdirSync(entryDir, { recursive: true });
  fs.writeFileSync(path.join(entryDir, `${name}.js`), source);
  const shim = path.join(binDir, `${name}.cmd`);
  fs.writeFileSync(shim, `@ECHO off\r\nendLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\fake\\${name}.js" %*\r\n`);
  return shim;
}

/**
 * Answers the Windows disk check in requireLocalStorage as a local NTFS volume, for a test file that is about what comes
 * after it. The real check starts PowerShell (300 ms alone) and, past 5 s on a busy PC, refuses. mcp-gateway.test.ts keeps
 * one test of the real check. Every other command still runs.
 */
export function answerVolumeCheck(): void {
  beforeEach(() => {
    const real = childProcess.execFileSync;
    vi.spyOn(childProcess, 'execFileSync').mockImplementation(((file: string, ...rest: unknown[]) => (rest[0] as string[] | undefined)?.some(arg => arg.includes('System.IO.DriveInfo')) ? JSON.stringify({ type: 3, format: 'NTFS' }) : (real as (...args: unknown[]) => unknown)(file, ...rest)) as typeof childProcess.execFileSync);
  });
  afterEach(() => { vi.restoreAllMocks(); });
}

/** Polls until `fn` returns something, or fails after `ms`. */
export async function waitFor<T>(fn: () => T | undefined, ms = 15000): Promise<T> {
  const t0 = Date.now();
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Build a config isolated in a temp data dir with an optional fake vault. */
export function testConfig(opts: { vault?: boolean; vaultFiles?: Record<string, string>; /** A data folder and vault made beforehand (the sample setup, server/sample/seed.ts) instead of empty ones. */ dataDir?: string; vaultPath?: string } = {}): { config: AppConfig; root: string; vaultPath: string | null } {
  const root = tmpDir();
  const dataDir = opts.dataDir ?? path.join(root, 'data');
  let vaultPath: string | null = opts.vaultPath ?? null;
  if (opts.vault) {
    vaultPath = path.join(root, 'vault');
    fs.mkdirSync(vaultPath, { recursive: true });
    for (const [rel, content] of Object.entries(opts.vaultFiles ?? {})) {
      const abs = path.join(vaultPath, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    }
  }
  const config = loadConfig({ repoRoot: root, dataDir, vaultPath, roots: [root], providers: { claudeBinary: 'definitely-not-a-real-binary-aos', codexBinary: 'definitely-not-a-real-binary-aos2', antigravityBinary: 'definitely-not-a-real-binary-aos3', grokBinary: 'definitely-not-a-real-binary-aos4', opencodeBinary: 'definitely-not-a-real-binary-aos6', hermesBinary: 'definitely-not-a-real-binary-aos7', allowManagedSessions: true },
    // WP11c: one closed loopback port with no launcher, so no test probes or starts the owner’s real model servers (8080, 8081)
    local: { strataUrl: 'http://127.0.0.1:9', keyEnv: 'AOS_TEST_NO_KEY', configured: false },
    // attachments (2026-11-07) stay in the test's own folder, never %LOCALAPPDATA%\Agentic OS\attachments
    attachments: { root: path.join(root, 'attachments') },
    // and so do agent worktrees (2026-12-10): never %LOCALAPPDATA%\Agentic OS\worktrees, where every run left its folders
    // and where, under a packaged (MSIX) parent such as the Claude desktop app, a new folder is redirected into the
    // package's LocalCache, so its real path is no longer inside the service's root and discard leaves it in place
    teams: { worktreeRoot: path.join(root, 'worktrees') } });
  // loadConfig falls back to the default vault when vaultPath is null on win32; force the test value.
  (config as any).vaultPath = vaultPath;
  // the home the per-user defaults hang from (the one-click setup's default folders, 2026-11-22): the test's own folder,
  // never the real user's
  if (config.paths) config.paths = { ...config.paths, home: path.join(root, 'home') };
  config.roots = Array.from(new Set([root, dataDir, ...(vaultPath ? [vaultPath] : [])]));
  return { config, root, vaultPath };
}

/**
 * A stand-in service's answer to the MCP gateway's proof (lib/delivery-proof.ts), in front of a test's own fetcher: the
 * HMAC under the key in keyFile, bound to the port in the URL, as the real service answers it. Every other request goes
 * to the fetcher, which never sees the proof, so what a test records is what it recorded before the proof existed.
 */
export function answeringGatewayProof(fetcher: typeof fetch, keyFile: string): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname !== DELIVERY_PROOF_ROUTE) return fetcher(input, init);
    const key = fs.readFileSync(keyFile, 'utf8').trim();
    return Response.json({ proof: deliveryProof(key, Number(url.port), url.searchParams.get('nonce') ?? '') });
  }) as typeof fetch;
}

/** The page key's cookie for an app's page, as `Cookie` carries it (docs/INTEGRATIONS.md, "The page key"). */
export function pageCookieOf(ctx: AppContext): string {
  return `${pageCookieName(ctx.config.port)}=${ctx.page.key}`;
}

/** What the owner's own act carries from the app's page (routes.ts requireApproval): the app's exact Origin and this
 * start's approval token. call() adds the page key's cookie itself. */
export function ownerAct(ctx: AppContext): Record<string, string> {
  return { origin: `http://127.0.0.1:${ctx.config.port}`, 'x-agentic-os-approval': ctx.orchestration.approvalToken };
}

const pageCookies = new WeakMap<object, string>();

/** The service's createApp, remembering what that app's page holds, so call() can send it as the page does. */
export function createApp(ctx: AppContext): ReturnType<typeof serviceApp> {
  const app = serviceApp(ctx);
  pageCookies.set(app, pageCookieOf(ctx));
  return app;
}

export function testApp(opts: Parameters<typeof testConfig>[0] & { seedReal?: boolean; discoverVault?: boolean; voice?: VoiceOptions; remoteAgents?: boolean; ownerName?: string; modulesOff?: ModuleId[]; /** Modules a test needs on whatever AGENTIC_OS_MODULES_OFF says (upgrade plan 5.2: a test of a module's own behaviour). */ modulesOn?: ModuleId[]; /** What the health checks look at outside the app's folders (health/checks.ts); a test names its own stand-ins. */ health?: Partial<HealthMachine> } = {}): { ctx: AppContext; app: ReturnType<typeof createApp>; root: string; config: AppConfig } {
  const { config, root } = testConfig(opts);
  if (opts.remoteAgents) config.remoteAgents = true;
  if (opts.ownerName) config.ownerName = opts.ownerName;
  // optional modules switched off for this app (upgrade plan 1.10), as "modules": { "<id>": false } would
  if (opts.modulesOff?.length) config.modules = { ...allModulesOn(), ...Object.fromEntries(opts.modulesOff.map((id) => [id, false])) };
  if (opts.modulesOn?.length) config.modules = { ...(config.modules ?? allModulesOn()), ...Object.fromEntries(opts.modulesOn.map((id) => [id, true])) };
  const ctx = createContext(config, { seedReal: opts.seedReal ?? false, discoverVault: opts.discoverVault, ...(opts.voice ? { voice: opts.voice } : {}), ...(opts.health ? { health: opts.health } : {}) });
  atFileEnd(() => closeContext(ctx));
  standInAgentPlaces(ctx);
  const app = createApp(ctx);
  return { ctx, app, root, config };
}

/**
 * testApp for a configuration the test built itself, such as loadConfig's own defaults on an empty data folder (upgrade
 * plan 5.1), closed when the test file ends like every testApp.
 */
export function appFor(config: AppConfig): { ctx: AppContext; app: ReturnType<typeof createApp> } {
  const ctx = createContext(config, { seedReal: false });
  atFileEnd(() => closeContext(ctx));
  standInAgentPlaces(ctx);
  return { ctx, app: createApp(ctx) };
}

/**
 * The places agent detection looks in, for a test's service (home-folder sweep, 2026-12-02): a home of its own under the
 * data folder, no PATH, and a gateway port nothing listens at. The platform routes otherwise look in this PC's real home
 * (platform/routes.ts, defaultPlaces()): /api/platform/usage and /usage/connected listed the CLIs installed here and read
 * their MCP configuration files (~/.gemini/settings.json among them). A test that needs its own places still sets them
 * after this (agentPlaces.set), as agent-detect.test.ts and platform-usage.test.ts do.
 */
export function standInAgentPlaces(ctx: AppContext): void {
  agentPlaces.set(ctx, { ...hermeticMachine(ctx.config.dataDir).places(), gatewayPort: 1 });
}

/**
 * The service's own Quit order (server/start.ts) without the HTTP listener, run when the test file ends so runtimes,
 * terminals and timers release the temp folder before it is removed. Every step runs even if one before it fails, and
 * stopping a context the test already stopped is harmless.
 */
async function closeContext(ctx: AppContext): Promise<void> {
  const errors: unknown[] = [];
  const step = async (fn: () => unknown) => { try { await fn(); } catch (error) { errors.push(error); } };
  await step(() => ctx.voice?.stop());
  await step(() => ctx.health?.stop());
  await step(() => ctx.tokenSessions?.stop());
  await step(() => ctx.terminals.stop());
  await step(() => ctx.localModels?.shutdown());
  await step(() => ctx.localMedia?.shutdown());
  await step(() => ctx.activity?.stop());
  await step(() => ctx.news?.stop());
  await step(() => ctx.watchers?.stop());
  await step(() => ctx.rooms?.stop());
  // a Shared projects engine a test started through the context (none unless it asked)
  await step(() => ctx.collab?.stop());
  // the outbox's in-flight sends wait on managed acknowledgements, which the managed shutdown settles
  const dispatches = step(() => ctx.orchestration.stop());
  await step(() => ctx.agents.managed?.shutdown());
  await dispatches;
  await step(() => ctx.nativeHosts?.stop());
  await step(() => ctx.providers.runner.shutdown());
  if (errors.length) throw new AggregateError(errors, errors.map((e) => (e as Error)?.message ?? String(e)).join('; '));
}

/**
 * A request on the local listener. It goes out holding the page key, as the page's do, reads included since 2026-11-10
 * (security review H2), except to the gateway's routes, which never hold it. A test about having no key passes NO_PAGE_KEY
 * in headers.
 */
export const NO_PAGE_KEY = { cookie: '' };
export async function call(app: ReturnType<typeof createApp>, method: string, url: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  const held = !url.startsWith(GATEWAY_ROUTES) ? pageCookies.get(app) : undefined;
  const res = await app.request(`http://127.0.0.1:4871${url}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...(held ? { cookie: held } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  return { status: res.status, json };
}
