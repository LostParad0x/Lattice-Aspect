import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { LOCAL_ENDPOINT_ID } from '../../shared/local-runtimes.js';
import { isMachineEndpoint } from '../../shared/machines.js';
import { isSharedEndpoint } from '../../shared/compute.js';
import { coded } from '../lib/http.js';

/**
 * Named Local endpoints (WP11c, 2026-11-04, docs/LOCAL-MODELS.md §8): the OpenAI-compatible model servers on this PC that
 * Local · Strata agents talk to, each with the command that starts it and, when it has one, its clean stop. Read from
 * "local": { "endpoints": [...] } in data/config.json. Absent, there is none (upgrade plan 1.10, 2026-11-10): the two
 * servers this list used to default to were the first owner's, and are now only how a config.json from before versions
 * is read (config/legacy-v0.ts). The launcher is only ever the configured command with its configured arguments,
 * spawned without a shell; nothing the page sends becomes a command.
 */

export interface LocalCommand { command: string; args: string[]; cwd?: string }
export interface LocalEndpointConfig {
  /** Stable id an agent records (ManagedConfig.localEndpoint): lower-case letters, digits and dashes. */
  id: string;
  label: string;
  /** The OpenAI-compatible base, loopback only (local-client.ts localEndpoint refuses anything else). */
  baseUrl: string;
  /** Answers 2xx when the server is up (Strata and vLLM: /health). */
  healthPath: string;
  launcher?: LocalCommand;
  /** Offered as "Stop …" only when set: a clean stop the server's own install provides. */
  stop?: LocalCommand;
  startTimeoutSec: number;
  /** Environment variable holding the server's API key, when it asks for one. */
  keyEnv?: string;
  /** Servers on the same GPU are never started while another of them answers or is starting. */
  gpu?: string;
  /** The context window (tokens) the launcher is set up to serve (the owner, 2026-11-04: each model at its native full window).
   * Shown in New agent and the usage row; when the running server reports a smaller window, the app says so. */
  contextTokens?: number;
  /** The owner's own figure for the model's window (review of upgrade plan 4.5, 2026-11-11): Local · Strata conversations
   * are fitted to it in place of the window the server reports, for a server that under-reports its own. Absent, the
   * server's figure is used, as before. Not contextTokens, which is what the launcher is set up for: a server may serve
   * less than that (the 27B served 201,520 of its 262,144), and then its own figure is the true one. */
  windowTokens?: number;
  /** Files (absolute paths) the launcher refuses to run over when an earlier server left them, such as Strata's
   * --ready-file after a server that was killed rather than stopped (the owner’s first real click, 2026-11-04, waited its whole
   * timeout on one from 2026-10-29). Before a launch, while the server does not answer, each that exists is set aside as
   * <file>.stale-<stamp>, never deleted. */
  staleFiles?: string[];
  /** What must be running on this PC before the launcher can work, each known by a named pipe (`\\.\pipe\<pipe>`): the
   * 27B's launcher runs docker inside WSL, which is Docker Desktop's own integration, so without Docker Desktop its
   * script dies with "not set up yet" (the owner’s first click, 2026-11-04). Checked before a launch; said plainly. */
  requires?: LocalRequirement[];
}
/** Something the launcher needs running, known by its named pipe. With `start` (the owner, 2026-11-04) the app starts it itself, detached, and waits up to `startTimeoutSec` (180) for
 * the pipe before running the launcher; without `start` the app refuses and says to start it first. */
export interface LocalRequirement { label: string; pipe: string; start?: LocalCommand; startTimeoutSec?: number }

export const DEFAULT_START_TIMEOUT_SEC = 300;
/**
 * What an install has when it names no model server: none (upgrade plan 1.10, 2026-11-10). Until then this list held
 * the first owner's two servers, so every unconfigured install was offered them, with Start buttons for scripts on his
 * drive. They are now only what a config.json written before versions existed is read with (config/legacy-v0.ts).
 */
export const DEFAULT_LOCAL_ENDPOINTS: readonly LocalEndpointConfig[] = Object.freeze([]);

const ID = LOCAL_ENDPOINT_ID;
const TEXT = (v: unknown, max: number) => typeof v === 'string' && v.trim().length > 0 && v.length <= max && !/[\0\r\n]/.test(v);

function command(value: unknown, where: string, problems: string[]): LocalCommand | undefined {
  if (value === undefined || value === null) return undefined;
  const v = value as Partial<LocalCommand>;
  if (!v || typeof v !== 'object' || !TEXT(v.command, 400)) { problems.push(`${where}: "command" must be a program name or path.`); return undefined; }
  const args = v.args ?? [];
  if (!Array.isArray(args) || args.length > 40 || args.some(a => typeof a !== 'string' || a.length > 400 || /[\0\r\n]/.test(a))) { problems.push(`${where}: "args" must be a list of at most 40 strings.`); return undefined; }
  if (v.cwd !== undefined && (!TEXT(v.cwd, 400) || !path.win32.isAbsolute(v.cwd) && !path.posix.isAbsolute(v.cwd))) { problems.push(`${where}: "cwd" must be an absolute folder.`); return undefined; }
  return { command: v.command!.trim(), args: [...args], ...(v.cwd ? { cwd: v.cwd } : {}) };
}

/** The base must be http(s) on a loopback host: a model server elsewhere would receive the files its tools read. */
export function loopbackBase(url: unknown): string | undefined {
  if (!TEXT(url, 200)) return undefined;
  let u: URL; try { u = new URL(String(url).trim()); } catch { return undefined; }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)) return undefined;
  return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, '')}`;
}

/** Strictly: each entry is kept only when every field is usable; problems say which were dropped and why. */
export function parseEndpoints(value: unknown): { endpoints: LocalEndpointConfig[]; problems: string[] } {
  const endpoints: LocalEndpointConfig[] = [], problems: string[] = [];
  if (!Array.isArray(value)) return { endpoints, problems: ['"local.endpoints" must be a list.'] };
  for (const [i, raw] of value.slice(0, 12).entries()) {
    const v = (raw ?? {}) as Record<string, unknown>, where = `local.endpoints[${i}]`, before = problems.length;
    if (typeof v.id !== 'string' || !ID.test(v.id)) problems.push(`${where}: "id" must be lower-case letters, digits and dashes.`);
    else if (endpoints.some(e => e.id === v.id)) problems.push(`${where}: the id "${v.id}" is used twice.`);
    if (!TEXT(v.label, 60)) problems.push(`${where}: "label" is missing.`);
    const baseUrl = loopbackBase(v.baseUrl); if (!baseUrl) problems.push(`${where}: "baseUrl" must be an http address on this PC (127.0.0.1).`);
    const healthPath = v.healthPath === undefined ? '/v1/models' : v.healthPath;
    if (typeof healthPath !== 'string' || !/^\/[\w./-]{0,100}$/.test(healthPath)) problems.push(`${where}: "healthPath" must be a path such as /health.`);
    const launcher = command(v.launcher, `${where}.launcher`, problems), stop = command(v.stop, `${where}.stop`, problems);
    const timeout = v.startTimeoutSec === undefined ? DEFAULT_START_TIMEOUT_SEC : Number(v.startTimeoutSec);
    if (!Number.isInteger(timeout) || timeout < 5 || timeout > 3600) problems.push(`${where}: "startTimeoutSec" must be 5 to 3600.`);
    if (v.keyEnv !== undefined && (typeof v.keyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(v.keyEnv))) problems.push(`${where}: "keyEnv" must be an environment variable name.`);
    if (v.gpu !== undefined && !TEXT(v.gpu, 40)) problems.push(`${where}: "gpu" must be a short name.`);
    if (v.contextTokens !== undefined && (!Number.isInteger(v.contextTokens) || (v.contextTokens as number) < 1024 || (v.contextTokens as number) > 4_194_304)) problems.push(`${where}: "contextTokens" must be a whole number of tokens (1,024 to 4,194,304).`);
    if (v.windowTokens !== undefined && (!Number.isInteger(v.windowTokens) || (v.windowTokens as number) < 1024 || (v.windowTokens as number) > 4_194_304)) problems.push(`${where}: "windowTokens" must be a whole number of tokens (1,024 to 4,194,304).`);
    const absolute = (f: unknown) => TEXT(f, 400) && (path.win32.isAbsolute(f as string) || path.posix.isAbsolute(f as string));
    if (v.staleFiles !== undefined && (!Array.isArray(v.staleFiles) || v.staleFiles.length > 8 || !v.staleFiles.every(absolute))) problems.push(`${where}: "staleFiles" must be a list of at most 8 absolute file paths.`);
    const requirement = (r: unknown) => !!r && typeof r === 'object' && TEXT((r as { label?: unknown }).label, 60) && typeof (r as { pipe?: unknown }).pipe === 'string' && /^[\w.-]{1,80}$/.test((r as { pipe: string }).pipe)
      && ((r as { startTimeoutSec?: unknown }).startTimeoutSec === undefined || Number.isInteger((r as { startTimeoutSec?: unknown }).startTimeoutSec) && ((r as { startTimeoutSec: number }).startTimeoutSec >= 5 && (r as { startTimeoutSec: number }).startTimeoutSec <= 600));
    const requires: LocalRequirement[] = [];
    if (v.requires !== undefined && (!Array.isArray(v.requires) || v.requires.length > 4 || !v.requires.every(requirement))) problems.push(`${where}: "requires" must be a list of at most 4 { label, pipe, start?, startTimeoutSec? (5 to 600) } entries (pipe: the name after \\\\.\\pipe\\).`);
    else if (Array.isArray(v.requires)) for (const [j, r] of (v.requires as LocalRequirement[]).entries()) {
      const start = command(r.start, `${where}.requires[${j}].start`, problems);
      if (r.start !== undefined && !start) continue;
      requires.push({ label: r.label.trim(), pipe: r.pipe, ...(start ? { start } : {}), ...(r.startTimeoutSec !== undefined ? { startTimeoutSec: r.startTimeoutSec } : {}) });
    }
    if (problems.length > before) continue;
    endpoints.push({ id: v.id as string, label: (v.label as string).trim(), baseUrl: baseUrl!, healthPath: healthPath as string, ...(launcher ? { launcher } : {}), ...(stop ? { stop } : {}), startTimeoutSec: timeout,
      ...(v.keyEnv ? { keyEnv: v.keyEnv as string } : {}), ...(v.gpu ? { gpu: (v.gpu as string).trim() } : {}), ...(v.contextTokens !== undefined ? { contextTokens: v.contextTokens as number } : {}),
      ...(v.windowTokens !== undefined ? { windowTokens: v.windowTokens as number } : {}),
      ...(Array.isArray(v.staleFiles) && v.staleFiles.length ? { staleFiles: [...(v.staleFiles as string[])] } : {}),
      ...(requires.length ? { requires } : {}) });
  }
  return { endpoints, problems };
}

/**
 * The endpoints the app uses. `endpoints` in data/config.json wins; otherwise an address set the WP11 way
 * (`local.strataUrl` or AGENTIC_OS_STRATA_URL) is one endpoint with no launcher, so a stand-in setup can never start the
 * real Strata; otherwise `fallback`, which is nothing (DEFAULT_LOCAL_ENDPOINTS) except for a config.json from before
 * versions existed, which the loader hands the two servers it was written against (config/legacy-v0.ts).
 */
export function resolveEndpoints(fileEndpoints: unknown, strataUrl: string | undefined, fallback: readonly LocalEndpointConfig[] = DEFAULT_LOCAL_ENDPOINTS): { endpoints: LocalEndpointConfig[]; problems: string[] } {
  if (fileEndpoints !== undefined) {
    const parsed = parseEndpoints(fileEndpoints);
    if (parsed.endpoints.length) return parsed;
    return { endpoints: fallback.map(e => ({ ...e })), problems: [...parsed.problems, fallback.length ? 'No usable entry in "local.endpoints"; the defaults are used.' : 'No usable entry in "local.endpoints", so no local model server is set up.'] };
  }
  if (strataUrl) return { endpoints: [{ id: 'strata', label: 'Strata', baseUrl: loopbackBase(strataUrl) ?? strataUrl, healthPath: '/v1/models', startTimeoutSec: DEFAULT_START_TIMEOUT_SEC }], problems: [] };
  return { endpoints: fallback.map(e => ({ ...e })), problems: [] };
}

/**
 * The configured endpoints with the live ones of launch profiles (upgrade plan 4.4) after them. With no live one, the
 * configured value exactly as it was (undefined stays undefined, so every caller's own fallback is unchanged); a live id
 * that a configured endpoint already uses is left out, so a configured endpoint always means what it meant.
 */
export function withLiveEndpoints(configured: readonly LocalEndpointConfig[] | undefined, strataUrl: string, live: readonly LocalEndpointConfig[]): readonly LocalEndpointConfig[] | undefined {
  if (!live.length) return configured;
  const base = configured ?? resolveEndpoints(undefined, strataUrl).endpoints;
  return [...base, ...live.filter(l => !base.some(e => e.id === l.id))];
}

/** An agent's model server on another computer that can't be used now, or that is no longer in the list. */
export const MACHINE_AWAY = 'The computer this agent’s model runs on is not connected, or the model server there is not running. See Local models, Other computers, then send again. If the server is not listed there any more, choose the agent’s model again.';

/** The same for a model someone in a shared project let this person use (server/compute/shared.ts). */
export const SHARED_AWAY = 'The model this agent uses is on someone else’s computer. That computer can’t be reached now, the model isn’t running there, or it isn’t shared with you any more. Try again later, or choose the agent’s model again.';
/** What is said of an endpoint that is elsewhere and can't be used now; undefined for one on this PC. */
export const awayText = (id: string | undefined): string | undefined => (!id ? undefined : isMachineEndpoint(id) ? MACHINE_AWAY : isSharedEndpoint(id) ? SHARED_AWAY : undefined);

/** An agent's endpoint: the one it recorded, or the first (every Local agent made before WP11c). */
export function endpointFor(endpoints: readonly LocalEndpointConfig[], id: string | undefined): LocalEndpointConfig | undefined {
  return id === undefined ? endpoints[0] : endpoints.find(e => e.id === id);
}

/**
 * Live launch-profile endpoints snapshot written by `LaunchProfiles` (`server/local/profiles.ts`) so out-of-process
 * runtime hosts (`server/runtime-host/host-process.ts`) resolve live `profile-*` endpoints cleanly across process
 * boundaries and restarts without ever carrying launchers, stop commands, or secrets.
 */
export const LIVE_LOCAL_ENDPOINTS_FILE = 'local-live-endpoints.json';

export interface LiveLocalEndpointsSnapshot {
  readonly version: 1;
  readonly ownerPid: number;
  readonly updatedAt: string;
  readonly endpoints: readonly LocalEndpointConfig[];
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Strips launchers, stop commands, staleFiles, requires, and keyEnv; keeps only validated loopback endpoint metadata. */
export function sanitizeLiveLocalEndpoint(raw: unknown): LocalEndpointConfig | undefined {
  const parsed = parseEndpoints([raw]).endpoints[0];
  if (!parsed) return undefined;
  const baseUrl = loopbackBase(parsed.baseUrl);
  if (!baseUrl) return undefined;
  return {
    id: parsed.id,
    label: parsed.label,
    baseUrl,
    healthPath: parsed.healthPath,
    startTimeoutSec: parsed.startTimeoutSec,
    ...(parsed.gpu ? { gpu: parsed.gpu } : {}),
    ...(parsed.contextTokens !== undefined ? { contextTokens: parsed.contextTokens } : {}),
    ...(parsed.windowTokens !== undefined ? { windowTokens: parsed.windowTokens } : {}),
  };
}

/** Atomically writes `<dataDir>/local-live-endpoints.json` when non-empty, or removes it cleanly when empty. */
export function writeLiveLocalEndpointsFile(
  dataDir: string,
  endpoints: readonly LocalEndpointConfig[],
  opts?: { readonly ownerPid?: number; readonly updatedAt?: string },
): void {
  const seen = new Set<string>();
  const sanitized: LocalEndpointConfig[] = [];
  for (const ep of endpoints) {
    const clean = sanitizeLiveLocalEndpoint(ep);
    if (!clean || seen.has(clean.id)) continue;
    seen.add(clean.id);
    sanitized.push(clean);
  }
  if (!sanitized.length) {
    removeLiveLocalEndpointsFile(dataDir);
    return;
  }
  const file = path.join(dataDir, LIVE_LOCAL_ENDPOINTS_FILE);
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const snapshot: LiveLocalEndpointsSnapshot = {
    version: 1,
    ownerPid: opts?.ownerPid ?? process.pid,
    updatedAt: opts?.updatedAt ?? new Date().toISOString(),
    endpoints: sanitized,
  };
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

/** Removes `<dataDir>/local-live-endpoints.json` cleanly when no live profile endpoints remain or on shutdown. */
export function removeLiveLocalEndpointsFile(dataDir: string): void {
  try {
    fs.rmSync(path.join(dataDir, LIVE_LOCAL_ENDPOINTS_FILE), { force: true });
  } catch { /* ignore */ }
}

/**
 * Reads and strictly validates `<dataDir>/local-live-endpoints.json`.
 * Ignores stale snapshots whose `ownerPid` is no longer alive, validates every entry through `parseEndpoints` and
 * `loopbackBase`, and strips all launcher/stop/keyEnv/secret fields.
 */
export function readLiveLocalEndpointsFile(
  dataDir: string,
  isPidAlive: (pid: number) => boolean = defaultIsPidAlive,
): LocalEndpointConfig[] {
  const file = path.join(dataDir, LIVE_LOCAL_ENDPOINTS_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const obj = raw as { version?: unknown; ownerPid?: unknown; endpoints?: unknown };
  if (obj.version !== 1 || typeof obj.ownerPid !== 'number' || !Number.isInteger(obj.ownerPid) || obj.ownerPid <= 0) return [];
  if (!isPidAlive(obj.ownerPid)) return [];
  if (!Array.isArray(obj.endpoints)) return [];
  const parsed = parseEndpoints(obj.endpoints).endpoints;
  const out: LocalEndpointConfig[] = [];
  for (const ep of parsed) {
    const clean = sanitizeLiveLocalEndpoint(ep);
    if (clean) out.push(clean);
  }
  return out;
}

/** Validates an explicit Local endpoint id format upfront (matches `local.ts` `localConfigProblem`). */
export function validateLocalEndpointId(endpointId: unknown): asserts endpointId is string | undefined {
  if (endpointId === undefined) return;
  if (typeof endpointId !== 'string' || !LOCAL_ENDPOINT_ID.test(endpointId)) {
    throw Object.assign(coded('That Local endpoint id is not valid.', 'UNSUPPORTED'), { noRuntimeEffects: true });
  }
}

const KEY_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/**
 * Returns the deduplicated environment variable *names* (never values) declared for Local · Strata endpoints in
 * `<dataDir>/config.json` (`local.keyEnv` and `local.endpoints[].keyEnv`, plus `STRATA_API_KEY`). Used by
 * `SupervisedRuntimeHostClient` to allowlist only explicitly configured Strata key env vars when spawning
 * `lattice-runtime-host` without widening ambient credentials.
 */
export function configuredLocalKeyEnvNames(dataDir: string): string[] {
  const names = new Set<string>(['STRATA_API_KEY']);
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8')) as {
      local?: { keyEnv?: unknown; endpoints?: unknown };
    };
    if (typeof parsed.local?.keyEnv === 'string' && KEY_ENV_RE.test(parsed.local.keyEnv)) {
      names.add(parsed.local.keyEnv);
    }
    if (Array.isArray(parsed.local?.endpoints)) {
      for (const ep of parseEndpoints(parsed.local.endpoints).endpoints) {
        if (ep.keyEnv && KEY_ENV_RE.test(ep.keyEnv)) names.add(ep.keyEnv);
      }
    }
  } catch { /* no config.json or unreadable */ }
  return [...names];
}

export interface ResolveLocalEndpointSelectionInput {
  readonly configured?: readonly LocalEndpointConfig[];
  readonly fallbackUrl?: string;
  readonly live?: readonly LocalEndpointConfig[];
  readonly endpointId?: string;
  readonly defaultKeyEnv?: string;
}

export interface ResolvedLocalEndpointSelection {
  readonly matched: LocalEndpointConfig;
  readonly all: readonly LocalEndpointConfig[];
  readonly keyNames: readonly string[];
}

/**
 * Canonical session-bound Local endpoint resolution matching `LocalManagedAdapter.endpoint(id)` (`local.ts:115-125`).
 * - Validates explicit `endpointId` against `LOCAL_ENDPOINT_ID`.
 * - Resolves from canonical configured + live launch-profile endpoints (`withLiveEndpoints(...) ?? resolveEndpoints(...)`).
 * - Preserves legacy first-endpoint behavior when `endpointId === undefined` (failing closed if `!all.length`).
 * - When `endpointId !== undefined`, matches exact `e.id === endpointId` and fails closed BEFORE any HTTP call with the
 *   exact legacy messages (`UNAVAILABLE`, `noRuntimeEffects: true`) — never silently substituting another server.
 * - Collects ALL configured + live `keyEnv` names so command tools never leak any endpoint API key env var.
 */
export function resolveLocalEndpointSelection(input: ResolveLocalEndpointSelectionInput): ResolvedLocalEndpointSelection {
  validateLocalEndpointId(input.endpointId);
  const fallback = input.fallbackUrl ?? '';
  const merged = withLiveEndpoints(input.configured, fallback, input.live ?? []);
  const all = merged ?? resolveEndpoints(undefined, input.fallbackUrl).endpoints;
  const matched = endpointFor(all, input.endpointId);
  if (!matched) {
    const away = awayText(input.endpointId);
    if (away) {
      throw Object.assign(
        coded(away, 'UNAVAILABLE'),
        { noRuntimeEffects: true },
      );
    }
    if (input.endpointId?.startsWith('profile-')) {
      throw Object.assign(
        coded('The model this agent uses is not running. Start it from the agent\'s conversation or from Local models, then send again.', 'UNAVAILABLE'),
        { noRuntimeEffects: true },
      );
    }
    if (!all.length) {
      throw Object.assign(
        coded('No local model server is set up on this install. Name one under "local": { "endpoints": [...] } in data/config.json and restart.', 'UNAVAILABLE'),
        { noRuntimeEffects: true },
      );
    }
    throw Object.assign(
      coded(`The Local endpoint "${input.endpointId}" is not in data/config.json ("local.endpoints"). Choose another in the agent's configuration.`, 'UNAVAILABLE'),
      { noRuntimeEffects: true },
    );
  }
  const keyNames = [...new Set([input.defaultKeyEnv ?? '', ...all.map((e) => e.keyEnv ?? '')].filter(Boolean))];
  return { matched, all, keyNames };
}
