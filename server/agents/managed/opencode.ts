import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileDurable } from '../../lib/durable-write.js';
import { coded } from '../../lib/http.js';
import { isInside, looksLikeSecretPath } from '../../lib/paths.js';
import type { ResolvedBinary } from '../../providers/common.js';
import { ACP_PROTOCOL, acpAnswer, acpHandedMcpServers, acpPrompt, acpRequestPaths, acpScope, acpSecretValues, acpTakesImages, hiddenSignal, REVIEW_KINDS, withoutSecrets, WRITE_KINDS, AcpClient, type AcpPermissionOption, type AcpStop, type AcpToolCall } from './acp-turn.js';
import { pinRuntimeBinary } from './binary-identity.js';
import { beforeRuntime, RuntimeNotStarted, type RuntimeAdapter, type RuntimeHandle, type RuntimeSink, type RuntimeSpec } from './contract.js';
import { JsonRpcProcess } from './json-rpc.js';
import type { OpenCodeProbeCustody } from './opencode-probe-runtime.js';
import { verifyOpenCodeProjectIsolation } from './opencode-isolation.js';
import { runtimeEnvironment } from './runtime-environment.js';
import { runtimeJobs } from './runtime-job.js';
import type { EffectivePolicy } from '../../../shared/unified.js';
import { editingTools, effectiveApprovals } from '../../../shared/access.js';
import { signalOf } from './limit-signals.js';

/** Private Standard Local execution via ACP. The service owns participant identity, room admission and turn-scoped tool grants. */
export const OPENCODE_ACP_CAPABILITY_VERSION = 'opencode-acp/private-1';
const SETUP_TIMEOUT_MS = 30_000;
const CANCEL_GRACE_MS = 8_000;
const MAX_TEXT = 200_000;
const SESSION_RE = /^[A-Za-z0-9_.:-]{6,200}$/;
const CHILD_SESSION_RE = /^ses[A-Za-z0-9_.-]{3,197}$/;
// OpenCode generates ses_ + a 12-digit hex time/counter and 14 alphanumerics, followed by ":" for a child projection.
export const NATIVE_CHILD_TOOL_NAMESPACE = /^ses_[a-f0-9]{12}[A-Za-z0-9]{14}:/;
export const CHILD_UPDATES = 'opencode/child-session-updates';
export const CHILD_UPDATE_METHOD = 'opencode/session/child_update';
export const MAX_CHILDREN = 1000;

export interface OpenCodeAcpOptions {
  /** A directly resolved executable, never a bare command or cmd.exe shim. */
  bin: ResolvedBinary;
  /** Required until production registration and containment are separately approved. */
  isolatedFixture: true;
  /** A disposable profile location supplied by the isolated harness; no ambient home is inherited. */
  privateProfile: string;
  /** The isolated harness root. Each turn cwd must be this directory or one of its descendants. */
  privateRoot: string;
  /** Explicit test environment only. The normal branch is the managed runtime allow-list. */
  env?: NodeJS.ProcessEnv;
}

export type ChildSession = { id: string; parentID: string; depth: number };
export const childSession = (value: unknown): ChildSession | undefined => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const { id, parentID, depth } = value as Partial<ChildSession>;
  if (typeof id !== 'string' || !CHILD_SESSION_RE.test(id) || typeof parentID !== 'string' || !SESSION_RE.test(parentID) || id === parentID || typeof depth !== 'number' || !Number.isSafeInteger(depth) || depth < 1 || depth > MAX_CHILDREN) return undefined;
  return { id, parentID, depth };
};
export const sameChild = (a: ChildSession, b: ChildSession) => a.id === b.id && a.parentID === b.parentID && a.depth === b.depth;
/** Upstream puts the child marker on the call or update. An outer marker can flag a conflict, never prove lineage. */
export const childMarker = (inner?: Record<string, unknown>, outer?: Record<string, unknown>): ChildSession | false | undefined => {
  const key = 'opencode/child-session';
  const onInner = !!inner && Object.hasOwn(inner, key), onOuter = !!outer && Object.hasOwn(outer, key);
  if (!onInner && !onOuter) return undefined;
  const child = onInner ? childSession(inner![key]) : undefined;
  const claimed = onOuter ? childSession(outer![key]) : undefined;
  return child && (!onOuter || (claimed && sameChild(child, claimed))) ? child : false;
};
const textOf = (spec: RuntimeSpec) => [spec.context?.text, spec.text].filter(Boolean).join('\n\n');
const safeUsage = (value: unknown): Record<string, number> | undefined => {
  if (!value || typeof value !== 'object') return undefined;
  const result: Record<string, number> = {};
  for (const key of ['inputTokens', 'outputTokens', 'totalTokens']) {
    const n = (value as Record<string, unknown>)[key];
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0) result[key] = n;
  }
  return Object.keys(result).length ? result : undefined;
};
const phase = (status: unknown) => status === 'completed' ? 'completed' : status === 'failed' ? 'failed' : 'started';
const real = (value: string): string | undefined => {
  try { return path.resolve(fs.realpathSync.native(value)); } catch { return undefined; }
};
const inside = (candidate: string, root: string) => {
  const c = real(candidate), r = real(root);
  if (!c || !r) return false;
  const relative = path.relative(r, c);
  return !relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
};
const declaredInside = (candidate: string, root: string) => {
  const base = real(root); if (!base || !path.isAbsolute(candidate)) return false;
  const relative = path.relative(base, path.resolve(candidate));
  return !relative || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
};
const sameCanonicalPath = (a: string, b: string) => {
  const left = real(a), right = real(b);
  if (!left || !right) return false;
  const normalize = (value: string) => process.platform === 'win32' ? value.toLocaleLowerCase() : value;
  return normalize(left) === normalize(right);
};
/** A private-profile component is never adopted through a link, junction, or alternate spelling. */
const directDirectory = (dir: string, create = false): boolean => {
  try {
    if (create) fs.mkdirSync(dir, { recursive: true });
    const stat = fs.lstatSync(dir);
    return stat.isDirectory() && !stat.isSymbolicLink() && sameCanonicalPath(dir, path.resolve(dir));
  } catch { return false; }
};
const AGENT_ID = /^[a-z0-9][a-z0-9_-]{15,127}$/i;
/** A per-Lattice-agent profile, rooted under app data rather than its project checkout. The id is an existing managed
 * session identity, validated before it is ever used as a path component. */
export const openCodeManagedProfile = (dataDir: string, agentId: string): { path: string; root: string; owned: true } => {
  if (!AGENT_ID.test(agentId)) throw coded('The Lattice Aspect agent identity cannot name an OpenCode private profile. Nothing was sent.', 'CONFLICT');
  const data = real(dataDir);
  if (!data) throw coded('The Lattice Aspect app-data folder is not available for an OpenCode private profile. Nothing was sent.', 'UNAVAILABLE');
  const root = path.join(data, 'managed-opencode');
  if (!directDirectory(root, true)) throw coded('The OpenCode private-profile root is not a direct directory in Lattice Aspect app data. Nothing was sent.', 'FORBIDDEN');
  const canonicalRoot = real(root);
  if (!canonicalRoot || !inside(canonicalRoot, data)) throw coded('The OpenCode private-profile root is not inside Lattice Aspect app data. Nothing was sent.', 'FORBIDDEN');
  const profiles = path.join(canonicalRoot, 'profiles');
  if (!directDirectory(profiles, true)) throw coded('The OpenCode private-profile container is not a direct directory. Nothing was sent.', 'FORBIDDEN');
  const profile = path.join(profiles, agentId);
  if (!directDirectory(profile, true) || !sameCanonicalPath(profile, path.resolve(profiles, agentId))) throw coded('The OpenCode private profile is not the direct directory for this Lattice Aspect agent. Nothing was sent.', 'FORBIDDEN');
  return { path: profile, root: canonicalRoot, owned: true };
};
/**
 * Archive the whole app-owned profile after the service proved that its native identity was abandoned before input.
 * Even a pre-input controlled setup can have an OpenCode data/opencode store. It must neither be adopted under another
 * permission profile nor deleted; the next start receives a fresh direct profile beside this uniquely named archive.
 */
export const archiveOpenCodePrivateProfile = (dataDir: string, agentId: string): void => {
  const profile = openCodeManagedProfile(dataDir, agentId), marker = path.join(profile.path, '.lattice-opencode-profile.json');
  let stat: fs.Stats, record: unknown;
  try {
    stat = fs.lstatSync(marker);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !sameCanonicalPath(marker, path.resolve(profile.path, path.basename(marker)))) throw coded('The OpenCode private-profile marker is not an owned direct file. Nothing was changed.', 'FORBIDDEN');
    record = JSON.parse(fs.readFileSync(marker, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  const value = record && typeof record === 'object' && !Array.isArray(record) ? record as Record<string, unknown> : undefined;
  const version = value?.version, mode = value?.mode;
  const known = value?.owner === 'lattice-aspect'
    && (value.agentId === undefined || value.agentId === agentId)
    && (version === 2 && (mode === 'controlled' || mode === 'trusted-native-config') || version === 3 && mode === 'trusted-owner-home'
      || (version === 4 || version === 5) && value.agentId === agentId && (mode === 'controlled' || mode === 'trusted-owner-home'));
  if (!known) throw coded('The OpenCode private-profile marker is not a recognized owned profile revision. Nothing was changed.', 'FORBIDDEN');
  const container = path.dirname(profile.path), archive = path.join(container, `${agentId}.profile-rotation-${randomUUID()}`);
  try { fs.renameSync(profile.path, archive); }
  catch { throw coded('The OpenCode private profile could not be archived before changing its permission profile. Nothing was changed.', 'UNAVAILABLE'); }
  if (!directDirectory(archive) || !sameCanonicalPath(archive, path.resolve(container, path.basename(archive)))) throw coded('The archived OpenCode private profile is not a direct owned directory. Nothing was started.', 'FORBIDDEN');
};
/** Fixture-only process environment. It has no route to a user's OpenCode profile, catalog, updater, or outbound proxy. */
export const openCodeFixtureEnvironment = (source: NodeJS.ProcessEnv | undefined, profile: string, root: string): NodeJS.ProcessEnv => {
  const env = runtimeEnvironment(source ?? {});
  // The explicit fixture tree wins over every ambient home, app-data, cache, state, and temp location. The caller owns
  // this tree and discards it after the run; no provider profile or service temp folder is inherited.
  const home = real(profile)!, base = real(root)!;
  env.HOME = home; env.USERPROFILE = home; env.HOMEDRIVE = path.parse(home).root; env.HOMEPATH = home.slice(path.parse(home).root.length) || path.sep;
  env.APPDATA = path.join(base, 'appdata'); env.LOCALAPPDATA = path.join(base, 'localappdata'); env.PROGRAMDATA = path.join(base, 'programdata');
  env.XDG_CONFIG_HOME = path.join(base, 'config'); env.XDG_DATA_HOME = path.join(base, 'data'); env.XDG_CACHE_HOME = path.join(base, 'cache'); env.XDG_STATE_HOME = path.join(base, 'state');
  env.TEMP = path.join(base, 'temp'); env.TMP = env.TEMP;
  // The v2.3 trial uses this fixed empty catalogue to prevent model-catalog discovery or refresh. It is never accepted
  // from a caller and must be a regular file directly under the canonical disposable root. Existing files are never
  // overwritten: a resumed fixture accepts only this exact previously-created two-byte catalogue.
  const models = path.join(base, 'opencode-empty-models.json');
  try {
    fs.writeFileSync(models, '{}', { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    const existing = fs.lstatSync(models);
    if (!existing.isFile() || existing.isSymbolicLink() || existing.nlink !== 1 || existing.size !== 2 || fs.readFileSync(models, 'utf8') !== '{}') throw coded('The isolated OpenCode models catalog is not the expected empty fixture file.', 'UNSUPPORTED');
  }
  if (!inside(models, base)) throw coded('The isolated OpenCode models catalog escaped its disposable root.', 'UNSUPPORTED');
  env.OPENCODE_MODELS_PATH = models; env.OPENCODE_DISABLE_AUTOUPDATE = 'true'; env.OPENCODE_DISABLE_MODELS_FETCH = 'true';
  // This config points OpenCode's proxy-aware HTTP(S) clients at a local closed endpoint; it is not an operating-system
  // egress guarantee. An explicitly started loopback model fixture is listed in NO_PROXY.
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) env[key] = 'http://127.0.0.1:9';
  env.NO_PROXY = '127.0.0.1,localhost,::1'; env.no_proxy = env.NO_PROXY;
  return env;
};
export const configValue = (reply: unknown, id: string): string | undefined => {
  const values = (reply as { configOptions?: unknown } | undefined)?.configOptions;
  if (!Array.isArray(values)) return undefined;
  const found = values.find(value => value && typeof value === 'object' && (value as { id?: unknown }).id === id) as { currentValue?: unknown } | undefined;
  return typeof found?.currentValue === 'string' ? found.currentValue : undefined;
};
const reportedVersion = (value: unknown): string | undefined => typeof value === 'string' && /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:[-+][0-9A-Za-z.-]{1,32})?$/.test(value) ? value : undefined;
/** OpenCode v2 treats these ids as semantic, not merely presentation labels. Never select a provider-supplied "always". */
export const openCodeOnce = (options: AcpPermissionOption[]) => options.some(option => option.optionId === 'once' && option.kind === 'allow_once') ? 'once' : undefined;
export const openCodeReject = (options: AcpPermissionOption[]) => options.some(option => option.optionId === 'reject' && option.kind === 'reject_once') ? 'reject' : undefined;
const isToolCallId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 512;
/** OpenCode's Code-Mode-off MCP tool identity is authoritative. A title or a JavaScript `execute` wrapper is never enough. */
export const openCodeBridgeToolOf = (tool: AcpToolCall, spec: Pick<RuntimeSpec, 'toolBridge' | 'hostTools'>): string | undefined => {
  const server = spec.toolBridge?.name, actual = typeof tool.name === 'string' ? tool.name : undefined;
  if (!server || !actual || tool.kind !== 'other') return undefined;
  return spec.hostTools?.specs.find(candidate => actual === `${server}_${candidate.name}`)?.name;
};
export const openCodeBridgeNamespaceCollision = (bridge: NonNullable<RuntimeSpec['toolBridge']>, hostTools: RuntimeSpec['hostTools'], servers: RuntimeSpec['mcpServers']): string | undefined => {
  const reserved = [bridge.name, ...(hostTools?.specs.map(tool => `${bridge.name}_${tool.name}`) ?? [])];
  for (const name of Object.keys(servers ?? {})) {
    const namespace = name.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (reserved.some(value => value === namespace || value.startsWith(`${namespace}_`))) return name;
  }
  return undefined;
};

/**
 * Options supplied by the managed runtime factory after private admission. The factory resolves an owned profile for
 * the existing Lattice Aspect agent identity. ACP callbacks are not themselves
 * sufficient: V2 can evaluate saved, project, plugin, and agent rules after its configured rules. This adapter creates
 * and verifies the private profile's conservative rule file and requires evidence that project discovery is disabled.
 */
export interface OpenCodeManagedOptions {
  bin: ResolvedBinary;
  /** The profile is selected from the existing Lattice Aspect agent identity for each turn, never from its workspace path. */
  privateProfile: { path: string; root: string; owned: true } | ((osId: string) => { path: string; root: string; owned: true });
  /** The caller has already established this is a private Standard Local room, not a shared-project dispatch. */
  privateRoom: true;
  /** The app's verified source checkout, where its own private profile may sit beneath the work folder. */
  sourceCheckout?: () => string | undefined;
  env?: NodeJS.ProcessEnv;
  /** Test-only stand-ins use Node plus an ACP script. Production accepts only a direct native executable. */
  testOnlyLauncher?: true;
  /** Owner-configured scratch directory for an executable capability check. */
  /** The pre-production fixture exercises the same lifecycle while refusing every provider request. */
  permissionMode?: 'deny';
  /** Disposable real-CLI or stand-in conformance trial only: private empty catalog, updater off, proxy-aware egress closed. */
  conformanceFixture?: true;
  /** Optional app-owned Cockpit route. No provider discovery, credential store, or inference lifecycle is performed here. */
  localRoute?: OpenCodeLocalRoute | ((spec: Pick<RuntimeSpec, 'config'>) => OpenCodeLocalRoute | undefined);
}

export interface OpenCodeLocalRoute {
  providerId: string;
  modelId: string;
  baseUrl: string;
  /** A conformance responder may require a throwaway value; it is never read from a credential store. */
  authentication?: 'none' | 'synthetic';
  /** Effective Cockpit context limit. Omitted when neither a served nor a configured figure is available. */
  contextTokens?: number;
  /** The basis of the effective limit. This stays out of the OpenCode config and the durable route identity. */
  contextSource?: 'owner' | 'served' | 'launcher';
}

type ManagedPermissionParams = { sessionId?: unknown; toolCall?: AcpToolCall & { _meta?: Record<string, unknown> }; options?: AcpPermissionOption[]; _meta?: Record<string, unknown> };

/** Redirect only profile locations. This is a private profile boundary, not a network or filesystem sandbox. */
export const openCodeManagedEnvironment = (source: NodeJS.ProcessEnv | undefined, profile: string, root: string): NodeJS.ProcessEnv => {
  const home = real(profile), base = real(root);
  if (!home || !base || !inside(home, base)) throw coded('OpenCode requires an owned private profile inside its private root. Nothing was sent.', 'UNSUPPORTED');
  // Production deliberately takes only the platform pieces needed to locate and start a direct executable. It never
  // inherits the caller's profile, temporary folders, provider credentials, proxy, or route overrides. Windows treats
  // environment keys case-insensitively, so write each permitted key once in canonical casing rather than preserving
  // aliases such as UserProfile or Path.
  const env: NodeJS.ProcessEnv = {};
  const allowed = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'LANG', 'LC_ALL']);
  for (const [key, value] of Object.entries(source ?? process.env)) {
    const normalized = key.toUpperCase();
    if (value !== undefined && allowed.has(normalized) && env[normalized] === undefined) env[normalized] = value;
  }
  env.HOME = home; env.USERPROFILE = home; env.HOMEDRIVE = path.parse(home).root; env.HOMEPATH = home.slice(path.parse(home).root.length) || path.sep;
  env.APPDATA = path.join(home, 'appdata'); env.LOCALAPPDATA = path.join(home, 'localappdata'); env.PROGRAMDATA = path.join(home, 'programdata');
  env.XDG_CONFIG_HOME = path.join(home, 'config'); env.XDG_DATA_HOME = path.join(home, 'data'); env.XDG_CACHE_HOME = path.join(home, 'cache'); env.XDG_STATE_HOME = path.join(home, 'state');
  env.TEMP = path.join(home, 'temp'); env.TMP = env.TEMP;
  // Managed turns never update OpenCode or refresh its model list. This changes only this process environment; it never
  // edits an owner's profile or configuration.
  env.OPENCODE_DISABLE_AUTOUPDATE = 'true'; env.OPENCODE_DISABLE_MODELS_FETCH = 'true';
  return env;
};

/** Trusted keeps the owner's native OpenCode setup, but only from the ordinary process allow-list. No sign-in or service
 * key is inspected or forwarded. XDG locations are included because OpenCode reads them in addition to HOME on Unix-like
 * installations. */
export const openCodeTrustedEnvironment = (source: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv => {
  const env = runtimeEnvironment(source ?? process.env);
  for (const key of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME']) if ((source ?? process.env)[key] !== undefined) env[key] = (source ?? process.env)[key];
  env.OPENCODE_DISABLE_AUTOUPDATE = 'true'; env.OPENCODE_DISABLE_MODELS_FETCH = 'true';
  return env;
};

export type VerifiedOpenCodeRoute = { providerId: string; modelId: string; baseUrl: string; authentication: 'none' | 'synthetic'; contextTokens?: number };
export const routeValue = (route: OpenCodeLocalRoute | undefined): VerifiedOpenCodeRoute | undefined => {
  if (!route) return undefined;
  if (typeof route.providerId !== 'string' || typeof route.modelId !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(route.providerId) || !/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,159}$/.test(route.modelId) || ['__proto__', 'prototype', 'constructor'].includes(route.modelId)) throw coded('The OpenCode local route identifier is not valid. Nothing was sent.', 'UNSUPPORTED');
  let url: URL; try { url = new URL(typeof route.baseUrl === 'string' ? route.baseUrl : ''); } catch { throw coded('The OpenCode local route URL is not valid. Nothing was sent.', 'UNSUPPORTED'); }
  if (!['http:', 'https:'].includes(url.protocol) || !url.port || url.port === '0' || url.username || url.password || url.search || url.hash || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || url.pathname.replace(/\/+$/, '') !== '/v1') throw coded('The OpenCode local route must be an explicit loopback HTTP(S) API base ending in /v1. Nothing was sent.', 'UNSUPPORTED');
  if (route.contextTokens !== undefined && (!Number.isSafeInteger(route.contextTokens) || route.contextTokens < (route.contextSource === 'served' ? 1 : 1024) || route.contextTokens > 4_194_304)) throw coded('The OpenCode local route context window is not valid. Nothing was sent.', 'UNSUPPORTED');
  return { providerId: route.providerId, modelId: route.modelId, baseUrl: url.toString().replace(/\/$/, ''), authentication: route.authentication === 'synthetic' ? 'synthetic' : 'none', ...(route.contextTokens !== undefined ? { contextTokens: route.contextTokens } : {}) };
};
/** The already verified Cockpit selection for this turn. Provider credentials stay out of this fragment. */
export const providerConfiguration = (verified: VerifiedOpenCodeRoute) => {
  return {
    model: `${verified.providerId}/${verified.modelId}`,
    providers: {
      [verified.providerId]: {
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: verified.baseUrl },
        models: { [verified.modelId]: verified.contextTokens === undefined ? {} : { limit: { context: verified.contextTokens } } },
      },
    },
  };
};
/**
 * OpenCode 2.3 defaults each MCP server to Code Mode, which turns every one of its tools into JavaScript reached through
 * one generic ACP `execute` permission. The app bridge must remain individually attributable, so only its ephemeral,
 * turn-owned server is configured as a direct MCP tool. The document is kept in an exclusive file in the bridge's
 * protected turn folder. OpenCode's shells inherit the OPENCODE_CONFIG path and can read the file as the same local
 * account. The bearer token is scoped to this agent's turn tools and revoked when the turn ends. The file is removed
 * with the owned process and is never added to an owner or private profile.
 */
const openCodeBridgeConfiguration = (bridge: RuntimeSpec['toolBridge']) => {
  if (!bridge) return {};
  if (!/^[a-z][a-z0-9_-]{0,63}$/i.test(bridge.name) || !bridge.command || !path.isAbsolute(bridge.command) || bridge.args.some(arg => typeof arg !== 'string')) throw coded('The turn-scoped OpenCode tool bridge is not a direct local MCP command. Nothing was sent.', 'UNSUPPORTED');
  return { mcp: { [bridge.name]: { type: 'local', command: [bridge.command, ...bridge.args], environment: bridge.env, codemode: false } } };
};
export const writeOpenCodeTurnConfiguration = (profile: string, bridge: RuntimeSpec['toolBridge'], local: VerifiedOpenCodeRoute | undefined): { path?: string; remove(): void } => {
  if (!bridge && !local) return { remove: () => undefined };
  const content = JSON.stringify({ ...openCodeBridgeConfiguration(bridge), ...(local ? providerConfiguration(local) : {}) });
  const folder = bridge?.folder ?? path.join(profile, 'turn-config');
  if (!path.isAbsolute(folder) || !directDirectory(folder, true)) throw coded('The OpenCode turn configuration does not have an owned private folder. Nothing was sent.', 'FORBIDDEN');
  const file = path.join(folder, `opencode-turn-${randomUUID()}.json`);
  const removeFile = () => { try { fs.rmSync(file, { force: true }); } catch { /* the owned process may still hold it on Windows */ } };
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, 'wx', 0o600);
    try { fs.writeFileSync(fd, content, 'utf8'); } finally { fs.closeSync(fd); }
  } catch {
    if (fd !== undefined) removeFile();
    throw coded('The exclusive OpenCode turn configuration could not be written. Nothing was sent.', 'UNAVAILABLE');
  }
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !sameCanonicalPath(file, path.resolve(folder, path.basename(file)))) throw new Error();
  } catch {
    removeFile();
    throw coded('The OpenCode turn configuration is not an exclusive private file. Nothing was sent.', 'FORBIDDEN');
  }
  let removed = false;
  return { path: file, remove: () => { if (!removed) { removeFile(); removed = true; } } };
};
export const titleOverride = { agents: { title: { disabled: true } } };
const PROFILE_VERSION = 5;
// The compatible provider uses this literal base URL if both overrides are ignored. TCP port zero is reserved,
// and the private profile's provider policy denies every provider except the one selected here.
const CLOSED_ROUTE = 'http://127.0.0.1:0/v1';
const profileConfiguration = (route: VerifiedOpenCodeRoute | undefined, conformance: boolean, version = PROFILE_VERSION) => {
  const settings = route && {
    model: `${route.providerId}/${route.modelId}`,
    policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: route.providerId, effect: 'allow' }],
    providers: {
      [route.providerId]: {
        package: '@opencode/ai/providers/openai-compatible',
        settings: { ...(version === 2 ? { baseURL: route.baseUrl } : version === 4 ? {} : { baseURL: CLOSED_ROUTE }), ...(route.authentication === 'synthetic' ? { apiKey: 'lattice-aspect-conformance' } : {}) },
        models: { [route.modelId]: { ...(conformance ? { capabilities: { tools: true, input: ['text'], output: ['text'] } } : {}), ...(version === 2 && route.contextTokens !== undefined ? { limit: { context: route.contextTokens } } : {}) } },
      },
    },
  };
  return JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    permissions: [{ action: '*', resource: '*', effect: 'ask' }], plugins: [],
    ...(conformance ? { update: 'disable' } : {}),
    ...(version !== 2 ? titleOverride : {}),
    ...settings,
  }, null, 2) + '\n';
};
const profileRecord = (version: number, route: Pick<VerifiedOpenCodeRoute, 'providerId' | 'modelId' | 'baseUrl' | 'authentication'> | undefined, conformance: boolean, trusted: boolean, agentId?: string) => JSON.stringify(trusted
  ? { version, owner: 'lattice-aspect', mode: 'trusted-owner-home', conformance, ...(agentId ? { agentId } : {}), route }
  : { version, owner: 'lattice-aspect', mode: 'controlled', permissions: 'ask', plugins: 'none', savedApprovals: 'never-always', ...(agentId ? { agentId } : {}), ...(conformance ? { update: 'disable' } : {}), ...(route ? { route } : {}) }, null, 2) + '\n';
const routeIdentity = (route: VerifiedOpenCodeRoute | undefined) => {
  if (!route) return undefined;
  const url = new URL(route.baseUrl);
  return { providerId: route.providerId, modelId: route.modelId, baseUrl: `${url.protocol}//${url.hostname}/v1`, authentication: route.authentication };
};
const unverifiedProfileFile = (label: string) => coded(`The OpenCode ${label} is not the owned verified version. Nothing was sent.`, 'FORBIDDEN');
const readOwnedProfileFile = (file: string, label: string): string | undefined => {
  try {
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return undefined;
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 16_384) throw new Error();
    return fs.readFileSync(file, 'utf8');
  } catch { throw unverifiedProfileFile(label); }
};
/** Verify the exact serialization of the original controlled V2, owner-home Trusted V3, or port-free V4/V5 marker. */
const savedProfileBinding = (saved: string, conformance: boolean, trusted: boolean, agentId?: string) => {
  let version: number;
  let route: VerifiedOpenCodeRoute | undefined;
  try {
    const record = JSON.parse(saved);
    version = record.version;
    if (version !== (trusted ? 3 : 2) && version !== 4 && version !== PROFILE_VERSION) throw new Error();
    if (version >= 4 && record.route !== undefined) {
      const url = new URL(record.route.baseUrl);
      url.port = '9'; // Restore a placeholder port solely to validate the durable route fields.
      route = routeValue({ ...record.route, baseUrl: url.toString() });
    } else route = routeValue(record.route);
    if (saved !== profileRecord(version, version >= 4 ? routeIdentity(route) : route, conformance, trusted, agentId)) throw new Error();
  } catch { throw unverifiedProfileFile('private-profile record'); }
  return { version, route };
};

/** Verify the private profile or upgrade only its generated files, without moving its native data. */
const preparePrivateProfile = (profile: string, root: string, cwd: string, route: OpenCodeLocalRoute | undefined, conformance: boolean, trusted: boolean, resuming: boolean, guardWorkspace: boolean, sourceCheckout?: string) => {
  const base = real(root), intendedHome = path.resolve(profile), work = real(cwd);
  if (!base || !work || !path.isAbsolute(profile) || !declaredInside(intendedHome, base)) throw coded('OpenCode requires canonical private profile and workspace paths. Nothing was sent.', 'UNSUPPORTED');
  const disjoint = !trusted && (!sourceCheckout || !sameCanonicalPath(work, sourceCheckout));
  let ancestor = intendedHome;
  while (!fs.lstatSync(ancestor, { throwIfNoEntry: false }) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
  const realAncestor = real(ancestor);
  if (!realAncestor || path.relative(ancestor, realAncestor) || !inside(ancestor, base) || isInside(intendedHome, cwd) || isInside(intendedHome, work) || (disjoint && isInside(work, intendedHome))) throw coded('OpenCode requires a direct private profile and a workspace outside the profile. Ask and Within scope require disjoint folders. Nothing was sent.', 'FORBIDDEN');
  fs.mkdirSync(intendedHome, { recursive: true });
  const home = real(intendedHome);
  if (!home || path.relative(intendedHome, home) || !inside(home, base) || isInside(home, work) || (disjoint && isInside(work, home))) throw coded('OpenCode requires a canonical private profile and a workspace outside the profile. Ask and Within scope require disjoint folders. Nothing was sent.', 'UNSUPPORTED');
  const productionProfile = path.basename(path.dirname(home)) === 'profiles' && sameCanonicalPath(path.dirname(path.dirname(home)), base);
  const agentId = productionProfile ? path.basename(home) : undefined;
  if (productionProfile && (!agentId || !AGENT_ID.test(agentId) || !directDirectory(home) || !sameCanonicalPath(home, intendedHome))) throw coded('The OpenCode private profile is not the direct canonical directory for this Lattice Aspect agent. Nothing was sent.', 'FORBIDDEN');
  // Every directory OpenCode can use for config or persistent state must stay in the private profile.
  // Follow an existing ancestor before mkdir, then check the final directory as well.
  for (const rel of ['config', 'config/opencode', 'programdata', 'programdata/opencode', 'data', 'data/opencode', 'state', 'cache', 'appdata', 'localappdata', 'temp']) {
    const candidate = path.join(home, rel);
    const stat = fs.lstatSync(candidate, { throwIfNoEntry: false });
    if (stat && (stat.isSymbolicLink() || !stat.isDirectory() || !inside(candidate, home))) throw coded('An OpenCode profile directory is not owned by this private profile. Nothing was sent.', 'FORBIDDEN');
  }
  const route0 = routeValue(route), record = path.join(home, '.lattice-opencode-profile.json');
  const currentIdentity = routeIdentity(route0), currentRecord = profileRecord(PROFILE_VERSION, currentIdentity, conformance, trusted, agentId);
  const savedRecord = readOwnedProfileFile(record, 'private-profile record');
  const prior = savedRecord === undefined ? undefined : savedProfileBinding(savedRecord, conformance, trusted, agentId);
  if (savedRecord === undefined && (resuming || fs.existsSync(path.join(home, 'data', 'opencode')))) throw coded('The OpenCode private profile has no verified ownership record for its saved state. Nothing was sent.', 'FORBIDDEN');
  const writeProfileFile = (file: string, contents: string) => writeFileDurable(file, contents, { tempName: () => path.join(home, `.opencode-profile-write-${randomUUID()}.tmp`) });
  const globalConfig = path.join(home, 'config', 'opencode'), systemConfig = path.join(home, 'programdata', 'opencode');
  const configFile = path.join(globalConfig, 'opencode.json');
  const savedConfig = readOwnedProfileFile(configFile, 'permission configuration');
  const currentConfig = trusted ? undefined : profileConfiguration(route0, conformance);
  if (trusted) {
    // Trusted uses the owner's native OpenCode home. Its app-owned profile contains only the ownership record.
    if (savedConfig !== undefined) throw unverifiedProfileFile('permission configuration');
  } else {
    if (guardWorkspace) {
      // Keep the direct workspace guard for callers without positive evidence from the resolved executable.
      const workspaceConfig = path.join(work, '.opencode');
      const entry = fs.lstatSync(workspaceConfig, { throwIfNoEntry: false });
      const configDirectory = entry && (!entry.isDirectory() || entry.isSymbolicLink() || fs.readdirSync(workspaceConfig, { withFileTypes: true }).some(file => file.name !== 'bin' || !file.isDirectory() || file.isSymbolicLink()));
      if (configDirectory || ['opencode.json', 'opencode.jsonc'].some(name => fs.lstatSync(path.join(work, name), { throwIfNoEntry: false }))) throw coded('The private OpenCode workspace contains competing OpenCode configuration or plugins. Nothing was sent.', 'FORBIDDEN');
    }
    if ((fs.existsSync(globalConfig) && fs.readdirSync(globalConfig).some(entry => entry !== 'opencode.json')) ||
        (fs.existsSync(systemConfig) && fs.readdirSync(systemConfig).length) ||
        ['.agents', '.claude'].some(name => fs.lstatSync(path.join(home, name), { throwIfNoEntry: false }))) throw coded('The OpenCode private profile contains competing configuration, agents or plugins. Nothing was sent.', 'FORBIDDEN');
    // A marker identifies a binding only when its controlled config also matches that binding. Config is committed
    // first, so a retry can see a legacy marker with the exact config from a later version.
    const accepted = prior ? [prior.version, ...(prior.version === 2 ? [4] : []), PROFILE_VERSION].map(version => profileConfiguration(prior.route, conformance, version)) : [undefined, currentConfig];
    if (!accepted.includes(savedConfig)) throw unverifiedProfileFile('permission configuration');
  }
  if (prior && JSON.stringify(routeIdentity(prior.route)) !== JSON.stringify(currentIdentity)) throw coded('This agent is bound to a different OpenCode route. Start a fresh agent to use the current selection. Nothing was sent.', 'CONFLICT');
  if (currentConfig !== undefined && savedConfig !== currentConfig) writeProfileFile(configFile, currentConfig);
  // Commit ownership last. Atomic replacement leaves temporary files outside config discovery.
  if (savedRecord !== currentRecord) writeProfileFile(record, currentRecord);
};
export const prepareOpenCodePrivateProfile = (profile: string, root: string, cwd: string, route?: OpenCodeLocalRoute, conformance = false, trusted = false, resuming = false) =>
  preparePrivateProfile(profile, root, cwd, route, conformance, trusted, resuming, true);

/** Applies only the sterile catalog/update/proxy keys from the disposable fixture environment over a managed profile. */
export const openCodeManagedConformanceEnvironment = (source: NodeJS.ProcessEnv | undefined, profile: string, root: string): NodeJS.ProcessEnv => {
  const managed = openCodeManagedEnvironment(source, profile, root), fixture = openCodeFixtureEnvironment({}, profile, root);
  for (const key of ['OPENCODE_MODELS_PATH', 'OPENCODE_DISABLE_AUTOUPDATE', 'OPENCODE_DISABLE_MODELS_FETCH', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NO_PROXY', 'no_proxy']) managed[key] = fixture[key];
  return managed;
};

/** Managed OpenCode backend. Service admission supplies an owned private Standard Local room, profile, and optional
 * app-owned loopback route; remote-shared dispatch is rejected before this adapter can start. */
export class OpenCodeManagedAdapter implements RuntimeAdapter {
  readonly id = 'opencode';
  constructor(private readonly opts: OpenCodeManagedOptions) {}

  private profileFor(spec: RuntimeSpec) {
    const profile = typeof this.opts.privateProfile === 'function' ? this.opts.privateProfile(spec.osId) : this.opts.privateProfile;
    if (this.opts.privateRoom !== true || profile.owned !== true) throw coded('OpenCode is available only through an owned private-room permission profile. Nothing was sent.', 'FORBIDDEN');
    if (!path.isAbsolute(this.opts.bin.path) || !declaredInside(profile.path, profile.root)) throw coded('OpenCode requires an explicit direct executable and owned private profile. Nothing was sent.', 'UNSUPPORTED');
    return profile;
  }

  private assertLauncher() {
    if (this.opts.testOnlyLauncher && (!this.opts.conformanceFixture || this.opts.bin.path !== process.execPath)) throw coded('The OpenCode stand-in launcher is available only to the explicit disposable conformance fixture. Nothing was sent.', 'FORBIDDEN');
    if (this.opts.bin.needsShell || this.opts.bin.unavailableReason || (!this.opts.testOnlyLauncher && (!!this.opts.bin.prefixArgs?.length || (process.platform === 'win32' && !/\.exe$/i.test(this.opts.bin.path))))) throw coded('OpenCode requires the supported direct native executable. Command wrappers and JavaScript launchers are not started. Nothing was sent.', 'UNSUPPORTED');
  }

  private verifyIsolation(pin: Awaited<ReturnType<typeof pinRuntimeBinary>>, cwd: string, custody?: OpenCodeProbeCustody, cachedOnly = false, onWait?: () => void, onLocation?: (message: string) => void) {
    return verifyOpenCodeProjectIsolation(this.opts.bin, pin, cwd, (home, probeRoot) => openCodeManagedConformanceEnvironment(this.opts.env, home, probeRoot), { standIn: this.opts.testOnlyLauncher, custody, cachedOnly, onWait, onLocation });
  }

  async preflight(spec: RuntimeSpec, progress?: (text: string, topic?: 'opencode-storage') => void) {
    if (effectiveApprovals('opencode', spec.config) === 'trusted') return;
    this.assertLauncher();
    this.profileFor(spec);
    const pin = await pinRuntimeBinary(this.opts.bin, undefined, 'opencode');
    await this.verifyIsolation(pin, spec.cwd, spec.openCodeProbeCustody, false, progress && (() => {
      progress('Verifying OpenCode project isolation before sending. A first check can take tens of seconds, or about five minutes if Windows is slow.');
    }), progress && (message => progress(message, 'opencode-storage')));
  }

  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    const generation = spec.generation ?? randomUUID();
    let profile!: { path: string; root: string; owned: true };
    let route: OpenCodeLocalRoute | undefined;
    let launchCwd = spec.cwd;
    let env!: NodeJS.ProcessEnv;
    let removeBridgeConfiguration: () => void = () => undefined;
    const approvals = effectiveApprovals('opencode', spec.config);
    beforeRuntime(() => {
      profile = this.profileFor(spec);
      route = typeof this.opts.localRoute === 'function' ? this.opts.localRoute(spec) : this.opts.localRoute;
      if (spec.config.access !== undefined && spec.config.access !== 'standard') throw coded('OpenCode currently supports Private Standard Local only; Project Restricted and shared execution are unavailable. Nothing was sent.', 'UNSUPPORTED');
      if (spec.config.network !== 'on' || spec.config.domains?.length) throw coded('OpenCode Private Standard Local requires Network On and cannot enforce Network Off, Ask, or destination limits. Nothing was sent.', 'UNSUPPORTED');
      const local = routeValue(route);
      const requestedCockpitRoute = spec.config.model.startsWith('lattice-local-') || spec.config.localEndpoint !== undefined;
      if (this.opts.conformanceFixture && !local) throw coded('An OpenCode conformance fixture requires an explicit owned loopback model route. Nothing was sent.', 'UNSUPPORTED');
      // Admission is not a capability grant for a later start: an endpoint can disappear while a send waits. A
      // controlled turn always needs its current credential-free route, and a Trusted Cockpit selection must not be
      // reinterpreted as an owner-native model when that route is gone.
      if (!local && (approvals !== 'trusted' || requestedCockpitRoute)) throw coded('The selected OpenCode Cockpit route is no longer current. Nothing was started; choose a current credential-free Lattice Aspect loopback model route.', 'UNAVAILABLE');
      if (local && spec.config.model !== `${local.providerId}/${local.modelId}`) throw coded('The requested OpenCode model differs from this profile’s owned local route. Nothing was sent.', 'CONFLICT');
      if (!local && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}\/[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,159}$/.test(spec.config.model)) throw coded('OpenCode requires an explicit provider/model selection. Nothing was sent.', 'BAD_REQUEST');
      this.assertLauncher();
      if (spec.text.length + (spec.context?.text?.length ?? 0) > MAX_TEXT) throw coded('The message is too long for OpenCode. Nothing was sent.', 'TOO_LARGE');
      if (spec.nativeId && !SESSION_RE.test(spec.nativeId)) throw coded('The saved OpenCode session id is not valid. Nothing was sent.', 'CONFLICT');
      const collision = spec.toolBridge && openCodeBridgeNamespaceCollision(spec.toolBridge, spec.hostTools, spec.mcpServers);
      // OpenCode flattens a direct MCP tool as normalizedServer_tool. Owner MCPs normally stay in Code Mode today, but a
      // future direct owner tool has no separate server identity in ACP, so every reserved-prefix ambiguity is refused.
      if (collision) throw coded(`The owner MCP server name "${collision}" collides with Lattice Aspect's reserved turn-scoped OpenCode tool namespace. Nothing was sent.`, 'CONFLICT');
      // Private files are checked here. The launch gate below verifies the exact executable before it sees spec.cwd.
      preparePrivateProfile(profile.path, profile.root, spec.cwd, route, this.opts.conformanceFixture === true, approvals === 'trusted', !!spec.nativeId, false, this.opts.sourceCheckout?.());
      if (approvals !== 'trusted') {
        // Keep process startup (including any launcher-local environment files) outside the target project's tree.
        // The real work location is supplied only through ACP session/new or resume.
        launchCwd = path.join(profile.path, 'launch');
        if (!directDirectory(launchCwd, true)) throw coded(`OpenCode needs a private launch folder at "${launchCwd}". If that path is a file or link, move the entry itself aside without following it. Otherwise, check that Lattice Aspect can create and access the folder. Then retry. Nothing was sent.`, 'FORBIDDEN');
        let entries: string[];
        try { entries = fs.readdirSync(launchCwd); }
        catch { throw coded(`OpenCode could not read its private launch folder "${launchCwd}". Restore access to that folder and retry. Nothing was sent.`, 'FORBIDDEN'); }
        if (entries.length) throw coded(`OpenCode's private launch folder "${launchCwd}" must be empty. Move only its contents to a safe location outside the private profile, then retry. Nothing was sent.`, 'FORBIDDEN');
      }
      const controlled = this.opts.conformanceFixture || approvals !== 'trusted';
      const baseEnvironment = this.opts.conformanceFixture ? openCodeManagedConformanceEnvironment(this.opts.env, profile.path, profile.root)
        : approvals === 'trusted' ? openCodeTrustedEnvironment(this.opts.env) : openCodeManagedEnvironment(this.opts.env, profile.path, profile.root);
      // The same flag checked in the synthetic ACP run disables project and ancestor discovery for this turn.
      if (controlled) { baseEnvironment.OPENCODE_CONFIG_PROJECT_DISABLE = 'true'; baseEnvironment.OPENCODE_DISABLE_CLAUDE_CODE_SKILLS = 'true'; }
      const overlay = writeOpenCodeTurnConfiguration(profile.path, spec.toolBridge, approvals === 'trusted' ? undefined : local);
      // Keep CONTENT credential-free. Only the protected file carries the optional MCP bearer.
      env = { ...baseEnvironment, ...(overlay.path ? { OPENCODE_CONFIG: overlay.path } : {}), OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...titleOverride, ...(local ? providerConfiguration(local) : {}) }) };
      removeBridgeConfiguration = overlay.remove;
    });
    const secrets = acpSecretValues(spec), hide = (text: string) => withoutSecrets(text, secrets);

    let finish!: (value: Awaited<RuntimeHandle['done']>) => void, settled = false;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(resolve => { finish = value => { if (!settled) { settled = true; resolve(value); } }; });
    let markExited!: () => void;
    const exited = new Promise<void>(resolve => { markExited = resolve; });
    let rpc: JsonRpcProcess | undefined, acp: AcpClient | undefined, session: string | undefined;
    let submitted = false, promptActive = false, cancelled = false, protocolStop = false, orderlyCompletion = false, acknowledged = false, nextItem = 0, openText: string | undefined;
    let initialMode: string | undefined, reportedModes: string[] = [];
    const expectedOptions = new Map<string, string>(), toolIds = new Map<string, string>(), refusedToolCalls = new Set<string>();
    let childUpdates = false;
    const children = new Map<string, ChildSession & { open: boolean }>();
    // ACP completion updates can omit the operation and locations. Retain only the bounded path evidence the initial call
    // names; titles, commands, searches and all other input remain out of Live Activity.
    const toolDetails = new Map<string, { kind: string; paths: string[] }>();
    const waiting = new Map<string, { answer: (option: string | undefined) => void; abort: AbortController; toolCallId: unknown; childId?: string }>();
    const turnId = () => `${session}:${spec.actionId}`;
    const closeText = () => { if (openText) { sink.messageCompleted?.(openText); openText = undefined; } };
    const ack = () => { if (!acknowledged && session && submitted) { acknowledged = true; sink.acknowledged(turnId()); sink.stage?.('acknowledged'); } };
    const settleWaiting = (why = 'The turn ended before an answer.', onlyClosedChildren = false) => {
      for (const [id, request] of waiting) {
        if (onlyClosedChildren && (!request.childId || activeChild(request.childId))) continue;
        waiting.delete(id); refused(request.toolCallId, !!request.childId); request.abort.abort(); request.answer(undefined); sink.resolved(id, why);
      }
    };
    const activeChild = (id: string) => {
      const child = children.get(id);
      if (!child?.open) return undefined;
      let link = child;
      while (link.depth > 1) {
        const parent = children.get(link.parentID);
        if (!parent?.open || parent.depth !== link.depth - 1) return undefined;
        link = parent;
      }
      return link.parentID === session ? child : undefined;
    };
    const hasChildNamespace = (id: string) => {
      if (NATIVE_CHILD_TOOL_NAMESPACE.test(id)) return true;
      const separator = id.indexOf(':');
      if (separator < 0) return false;
      const namespace = id.slice(0, separator);
      return namespace === session || children.has(namespace);
    };
    const ownsChild = (child: ChildSession, callId: unknown) => {
      const prefix = `${child.id}:`;
      if (child.id === session || !isToolCallId(callId) || !callId.startsWith(prefix)) return false;
      const suffix = callId.slice(prefix.length);
      // The provider's call id is opaque. Reject empty or already projected ids before checking lineage.
      if (!suffix || suffix.startsWith(prefix) || hasChildNamespace(suffix)) return false;
      // Older runtimes project a direct child on the root envelope, with its immediate parent in call metadata.
      // Only the negotiated lifecycle stream can prove the intermediate links of a deeper chain.
      if (!childUpdates) return child.depth === 1 && child.parentID === session;
      const known = activeChild(child.id);
      return !!known && sameChild(known, child);
    };
    const toolKey = (toolCallId: unknown, child = false) => typeof toolCallId === 'string' ? `${child ? 'child' : 'parent'}:${toolCallId}` : undefined;
    const refused = (toolCallId: unknown, child = false) => { const key = toolKey(toolCallId, child); if (key && refusedToolCalls.size < 1000) refusedToolCalls.add(key); };
    const safeTool = (update: any, child = false) => {
      const key = `${child ? 'child' : 'parent'}:${update.toolCallId}`;
      let itemId = toolIds.get(key); if (!itemId) { itemId = `${child ? 'child-tool' : 'tool'}-${toolIds.size + 1}`; toolIds.set(key, itemId); }
      const stated = typeof update?.kind === 'string' && ['read', 'search', 'edit', 'delete', 'move', 'execute'].includes(update.kind) ? update.kind : undefined;
      const before = toolDetails.get(key);
      const toolKind = stated ?? before?.kind ?? 'tool';
      const named = this.opts.permissionMode !== 'deny' && stated && ['read', 'search', 'edit', 'delete', 'move'].includes(stated)
        ? acpRequestPaths(stated, update?.locations, update?.rawInput, spec.cwd).paths.filter(p => p.length <= 1024 && hide(p) === p && !looksLikeSecretPath(p) && declaredInside(path.resolve(spec.cwd, p), spec.cwd)).slice(0, 32)
        : [];
      const paths = ['read', 'search', 'edit', 'delete', 'move'].includes(toolKind) ? [...new Set([...(before?.paths ?? []), ...named])].slice(0, 32) : [];
      if (before || toolDetails.size < 1000) toolDetails.set(key, { kind: toolKind, paths });
      closeText();
      sink.event({ kind: ['edit', 'delete', 'move'].includes(toolKind) ? 'change' : 'tool', text: child ? `OpenCode child ${toolKind} activity` : `OpenCode ${toolKind} activity`, sourceId: `${itemId}:${phase(update?.status)}`, itemId, nativeTurnId: turnId(), detail: { phase: phase(update?.status), toolKind, ...(paths.length ? { paths } : {}), ...(refusedToolCalls.has(key) ? { refused: true } : {}) } });
      ack();
    };
    const onPermission = (rid: unknown, params: ManagedPermissionParams | undefined) => {
      const options = Array.isArray(params?.options) ? params.options : [];
      const answer = (option: string | undefined) => void acp!.respond(rid, { outcome: option ? { outcome: 'selected', optionId: option } : { outcome: 'cancelled' } }).catch(() => undefined);
      const tool = params?.toolCall ?? {}, kind = typeof tool.kind === 'string' ? tool.kind : 'other';
      // Config or a child must never turn a request into a decision for the parent participant.
      const child = childMarker(tool._meta, params?._meta);
      if (!submitted || !promptActive || cancelled || params?.sessionId !== session || this.opts.permissionMode === 'deny' || child === false) { answer(undefined); return; }
      if (!isToolCallId(tool.toolCallId) || (child ? !ownsChild(child, tool.toolCallId) : hasChildNamespace(tool.toolCallId))) { answer(undefined); return; }
      const attributedChild = !!child;
      const title = typeof tool.title === 'string' ? hide(tool.title).slice(0, 160) : 'A tool call';
      const refuse = (why: string) => { refused(tool.toolCallId, attributedChild); sink.event({ kind: 'diagnostic', text: `Refused without asking: ${title}. ${why}` }); answer(openCodeReject(options)); };
      const own = openCodeBridgeToolOf(tool, spec);
      // The turn-scoped bridge owns its access policy and validates each call for this agent itself. It is not a native
      // OpenCode privilege, so it is answered once in every approval level and role; ordinary OpenCode tools still follow
      // the independent Ask/Within-scope policy below.
      if (own) {
        const once = openCodeOnce(options);
        if (!once) return refuse('OpenCode offered no one-time approval for this Lattice Aspect tool.');
        sink.event({ kind: 'diagnostic', text: `Approved by Lattice Aspect without asking: ${title}. It is the turn-scoped ${spec.toolBridge!.name} tool ${own}.` }); answer(once); return;
      }
      const review = !editingTools('opencode', spec.config);
      if (review && !REVIEW_KINDS.has(kind)) return refuse('This agent reviews only: it may read and search, nothing else.');
      const decided = acpAnswer({ approvals, kind, locations: tool.locations, rawInput: tool.rawInput, ...acpScope(spec, editingTools('opencode', spec.config)), protectedRoots: spec.protectedRoots, closed: [profile.path], searchProtected: spec.searchProtected, vaultRead: spec.vaultRead, vaultWrite: spec.vaultWrite, writes: !review, modes: { allowed: initialMode ? [initialMode] : [], known: reportedModes }, options });
      if (decided.answer === 'refuse') return refuse(decided.why);
      const once = openCodeOnce(options);
      if (!once) return refuse('OpenCode offered no one-time approval for this request.');
      if (decided.answer === 'allow') { sink.event({ kind: 'diagnostic', text: `Approved by Lattice Aspect without asking: ${title}. ${decided.why}` }); answer(once); return; }
      const id = randomUUID(), abort = new AbortController(); waiting.set(id, { answer, abort, toolCallId: tool.toolCallId, childId: child?.id });
      const note = decided.answer === 'ask' ? decided.note : undefined;
      const codeMode = tool.name === 'execute';
      const operation = codeMode ? 'Run an OpenCode Code Mode program' : kind === 'switch_mode' ? 'Switch OpenCode mode' : kind === 'execute' ? 'Run a command' : WRITE_KINDS.has(kind) ? 'Change files' : 'Use a tool';
      const detail = `${operation} in ${spec.cwd}. OpenCode runs approved operations with your account’s access.${note ? ` ${note}` : ''}${codeMode ? ' One execute approval can run several tools from your MCP servers.' : ''}`;
      sink.request({ id, nativeTurnId: turnId(), itemId: tool.toolCallId, kind: 'approval', title: `OpenCode: ${title}`, args: tool.rawInput && typeof tool.rawInput === 'object' ? tool.rawInput : {}, detail, scope: spec.cwd, questions: [], decisions: ['allow-once', 'deny', 'cancel'], signal: abort.signal, respond: async result => {
        const current = waiting.get(id); if (!current || !promptActive || cancelled || settled) throw coded('The runtime request is no longer waiting.', 'STALE');
        waiting.delete(id); if (result.decision !== 'allow-once') refused(tool.toolCallId, attributedChild); current.answer(result.decision === 'allow-once' ? once : result.decision === 'deny' ? openCodeReject(options) : undefined); return 'sent';
      } });
    };

    // OpenCode's ACP child.ts, translate.ts and turn.ts send these notifications for the current root's live turn.
    // Only a creation with a reachable immediate parent can open a link. Bad order never supplies missing ancestry.
    const onChildUpdate = (params: any) => {
      if (!childUpdates || !promptActive || cancelled || params?.rootSessionId !== session) return;
      const child = childSession({ id: params.childSessionId, parentID: params.parentSessionId, depth: params.depth });
      if (!child || child.id === session) return;
      if (params.type === 'update') {
        const update = params.update, marker = childMarker(update?._meta, params._meta);
        if (marker && sameChild(child, marker) && ownsChild(child, update.toolCallId) && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')) safeTool(update, true);
        return;
      }
      if (params.type !== 'status' || childMarker(undefined, params._meta) === false) return;
      const prior = children.get(child.id);
      if (params.status === 'created') {
        const parentDepth = child.parentID === session ? 0 : activeChild(child.parentID)?.depth;
        if (parentDepth === undefined || child.depth !== parentDepth + 1) return;
        if (!prior) {
          if (children.size < MAX_CHILDREN) children.set(child.id, { ...child, open: true });
          return;
        }
        if (sameChild(prior, child)) return; // Duplicate creation cannot reopen a closed identity.
      } else {
        if (!['completed', 'failed', 'interrupted'].includes(params.status)) return;
        if (prior && !sameChild(prior, child)) return;
        // Remember a terminal report even if it outran creation; it grants no authority.
        if (!prior) {
          if (children.size < MAX_CHILDREN) children.set(child.id, { ...child, open: false });
          return;
        }
      }
      prior.open = false;
      settleWaiting('The OpenCode child session no longer owns this request.', true);
    };

    const run = async () => {
      sink.stage?.('preflight');
      const pin = await pinRuntimeBinary(this.opts.bin, undefined, 'opencode');
      if (!cancelled && approvals !== 'trusted') await this.verifyIsolation(pin, spec.cwd, spec.openCodeProbeCustody, !this.opts.testOnlyLauncher || !!spec.generation);
      if (cancelled) throw new RuntimeNotStarted('Cancelled before OpenCode was started.', 'CANCELLED');
      pin();
      // `opencode` is a starter runtime: on Windows the wrapper and its private server child enter the job before either
      // can execute. The later own() records the exact identity. A platform without this starter refuses the turn.
      rpc = new JsonRpcProcess(this.opts.bin, launchCwd, ['acp'], env, generation, spec.actionId, { jobs: runtimeJobs, runtime: 'opencode', endProgramAfterRootExit: true, normalProgramCleanup: () => orderlyCompletion });
      void rpc.exited.then(() => { removeBridgeConfiguration(); markExited(); }, () => { removeBridgeConfiguration(); markExited(); });
      rpc.onClose = () => { promptActive = false; settleWaiting(); if (!settled) finish(cancelled && !submitted ? { state: 'interrupted', error: 'OpenCode was stopped before it took the message.' } : submitted ? { state: 'unknown', error: 'OpenCode disconnected before the turn outcome was confirmed. Do not resend automatically.' } : { state: 'failed', error: 'OpenCode closed before it took the message. Nothing was sent.' }); };
      acp = new AcpClient(rpc, hide);
      acp.onRequest = (rid, method, params: ManagedPermissionParams) => { if (method === 'session/request_permission') { onPermission(rid, params); return; } void acp!.refuse(rid, -32601, 'This operation is not offered by Lattice Aspect.').catch(() => undefined); };
      acp.onNotification = (method, params) => {
        if (cancelled || (submitted && !promptActive)) return;
        if (method === CHILD_UPDATE_METHOD) { onChildUpdate(params); return; }
        if (method !== 'session/update' || !session || params?.sessionId !== session) return;
        const update = params?.update;
        // A child mode/config update never alters its parent. An unowned child is invisible.
        const child = childMarker(update?._meta, params._meta);
        if (child !== undefined) {
          if (!childUpdates && promptActive && child && ownsChild(child, update.toolCallId) && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')) safeTool(update, true);
          return;
        }
        if (update?.sessionUpdate === 'config_option_update') {
          const options = update?.configOptions;
          const changed = (id: string, expected: string | undefined) => Array.isArray(options) && options.some(option => option && typeof option === 'object' && (option as { id?: unknown }).id === id && (option as { currentValue?: unknown }).currentValue !== expected);
          const stale = !Array.isArray(options) || [...expectedOptions].some(([id, value]) => changed(id, value)) || changed('mode', initialMode);
          if (stale) { protocolStop = true; if (promptActive) { promptActive = false; settleWaiting(); sink.event({ kind: 'diagnostic', text: 'OpenCode changed a configured option during the active turn; cancellation was requested.' }); void acp?.notify('session/cancel', { sessionId: session }).catch(() => undefined); } else sink.event({ kind: 'diagnostic', text: 'OpenCode changed a configured option before the message was submitted; the message was withheld.' }); }
          return;
        }
        if (update?.sessionUpdate === 'current_mode_update' && typeof update.currentModeId === 'string' && update.currentModeId !== initialMode) {
          protocolStop = true;
          if (promptActive) { promptActive = false; settleWaiting(); sink.event({ kind: 'diagnostic', text: `OpenCode changed from its confirmed mode${initialMode ? ` "${initialMode.slice(0, 40)}"` : ''} during the active turn; cancellation was requested.` }); void acp?.notify('session/cancel', { sessionId: session }).catch(() => undefined); }
          else sink.event({ kind: 'diagnostic', text: 'OpenCode changed its confirmed mode before the message was submitted; the message was withheld.' });
          return;
        }
        if (!promptActive) return;
        if (update?.sessionUpdate === 'agent_message_chunk' && update?.content?.type === 'text' && typeof update.content.text === 'string' && update.content.text) { if (!openText) openText = `msg-${++nextItem}`; sink.event({ kind: 'text', text: update.content.text, nativeTurnId: turnId(), itemId: openText }); ack(); return; }
        if ((update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') && isToolCallId(update.toolCallId) && !hasChildNamespace(update.toolCallId)) safeTool(update);
      };
      await rpc.own();
      const identifying = rpc.identify(sink.process); identifying.catch(() => undefined);
      const initializing = acp.request('initialize', { protocolVersion: ACP_PROTOCOL, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: false }, _meta: { [CHILD_UPDATES]: true } }, clientInfo: { name: 'lattice-aspect', version: OPENCODE_ACP_CAPABILITY_VERSION } }, SETUP_TIMEOUT_MS); initializing.catch(() => undefined);
      await identifying;
      const init = await initializing;
      sink.stamp?.('initialized');
      if (init?.protocolVersion !== ACP_PROTOCOL) throw coded('OpenCode did not confirm ACP protocol 1. Nothing was sent.', 'UNSUPPORTED');
      if (typeof init?.agentInfo?.name !== 'string' || init.agentInfo.name.toLowerCase() !== 'opencode') throw coded('The ACP program did not identify itself as OpenCode. Nothing was sent.', 'UNSUPPORTED');
      const version = reportedVersion(init.agentInfo.version), capabilities = init?.agentCapabilities;
      childUpdates = capabilities?._meta?.[CHILD_UPDATES] === true;
      const method = spec.nativeId ? capabilities?.sessionCapabilities?.resume ? 'session/resume' : capabilities?.loadSession ? 'session/load' : undefined : 'session/new';
      if (!method) throw coded('OpenCode did not advertise a safe way to resume this session. Nothing was sent; a fresh session was not created.', 'UNSUPPORTED');
      await sink.beforeSession?.();
      if (cancelled || settled) throw coded('Cancelled before OpenCode opened a session.', 'CANCELLED');
      // The bridge is deliberately configured through a private OPENCODE_CONFIG file with Code Mode off, not through ACP. ACP
      // then carries only owner-named servers, whose native permissions remain independent and owner-gated.
      const handed = acpHandedMcpServers({ ...spec, toolBridge: undefined }, init);
      if (handed.leftOut.length) sink.event({ kind: 'diagnostic', text: `Not handed to OpenCode this turn: ${handed.leftOut.map(value => `${value.name} (${value.transport})`).join(', ')}, a transport its ACP answer does not declare.` });
      if (method === 'session/new') sink.identityPending?.();
      const sessionParams = { cwd: spec.cwd, mcpServers: handed.servers, additionalDirectories: [] };
      const opened = await acp.request(method, spec.nativeId ? { ...sessionParams, sessionId: spec.nativeId } : sessionParams, SETUP_TIMEOUT_MS);
      const id = spec.nativeId ?? opened?.sessionId;
      if (typeof id !== 'string' || !SESSION_RE.test(id)) throw coded('OpenCode did not report a usable session identity. Nothing was sent.', 'UNAVAILABLE');
      if (spec.nativeId && typeof opened?.sessionId === 'string' && opened.sessionId !== spec.nativeId) throw coded('OpenCode opened a different session than requested. Nothing was sent.', 'CONFLICT');
      session = id; if (!spec.nativeId) sink.identified?.(id);
      initialMode = configValue(opened, 'mode');
      const modes = (opened as { configOptions?: unknown } | undefined)?.configOptions;
      reportedModes = Array.isArray(modes) ? modes.flatMap(option => option && typeof option === 'object' && (option as { id?: unknown }).id === 'mode' && Array.isArray((option as { options?: unknown }).options) ? (option as { options: unknown[] }).options.map(value => value && typeof value === 'object' ? (value as { value?: unknown }).value : undefined).filter((value): value is string => typeof value === 'string' && value.length > 0).slice(0, 20).map(value => value.slice(0, 40)) : []) : [];
      for (const [configId, value] of [['model', spec.config.model], ['effort', spec.config.effort]] as const) { if (!value) continue; const changed = await acp.request('session/set_config_option', { sessionId: id, configId, value }, SETUP_TIMEOUT_MS); if (configValue(changed, configId) !== value) throw coded(`OpenCode did not read back the requested ${configId} option. Nothing was sent.`, 'CONFLICT'); expectedOptions.set(configId, value); }
      const profileDetail = approvals === 'trusted' ? 'private trusted-native configuration' : 'verified private Ask configuration with project discovery disabled';
      const profileLimit = approvals === 'trusted' ? 'Trusted preserves the owner’s native project tools, agents, plugins and MCP configuration in this private profile. Those native rules can allow actions without ACP callbacks, so Lattice Aspect makes no Ask/Within-scope enforcement claim for them.' : 'The controlled profile rejects competing app-profile configuration. In a disposable check, this executable skipped project and ancestor settings, agent definitions and local plugins.';
      const context = route && (route.contextTokens === undefined ? { contextSource: 'unknown' } : { contextTokens: route.contextTokens, contextSource: route.contextSource ?? 'configured' });
      const effective: EffectivePolicy = { requested: spec.config.policy, version: OPENCODE_ACP_CAPABILITY_VERSION, runtime: { access: 'standard', network: 'required On; unconfined', privateRoom: true, permissionProfile: profileDetail, resumed: !!spec.nativeId, sessionOpen: method, mcpServers: [...(spec.toolBridge ? [spec.toolBridge.name] : []), ...handed.servers.map(value => value.name)], additionalDirectories: 'none supplied by Lattice Aspect', approvals, ...(expectedOptions.has('model') ? { model: expectedOptions.get('model') } : {}), ...context, ...(expectedOptions.has('effort') ? { effort: expectedOptions.get('effort') } : {}), ...(version ? { reportedVersion: version } : {}), imageInput: acpTakesImages(init) ? 'declared in its ACP answer' : 'not declared' }, enforcement: [approvals === 'trusted' ? 'Trusted: every root-session permission request that OpenCode sends is answered with a one-time yes, except protected paths and incomplete file paths; never always-approve.' : approvals === 'scoped' ? 'Within scope: root-session file requests whose complete paths are inside the approved roots are answered with a one-time yes; other requests ask.' : 'Ask: each root-session operation OpenCode asks about waits for an owner decision; one-time answers only.', 'Verified descendant requests use the same policy. Foreign, stale and unrecognised requests are cancelled before they reach the owner.', spec.toolBridge ? `The turn-scoped Lattice Aspect tool bridge (${spec.toolBridge.name}) is supplied only through an exclusive private OpenCode configuration file with Code Mode off, so its named direct calls are decided by Lattice Aspect for this agent.` : 'No Lattice Aspect tool bridge was supplied.'], limitations: ['OpenCode runs as the local account. Its private profile, ACP permission callbacks, and Windows job custody are not a filesystem or network sandbox.', profileLimit, 'ACP does not report all effective V2 permission rules. This turn can report only the permission requests OpenCode sends.', 'An empty additionalDirectories list does not revoke directories OpenCode discovers from the working tree.'], observedAt: new Date().toISOString(), verified: 'fixture-tested' };
      sink.binding(id, effective);
      sink.stage?.('ready');
      await pin.verify();
      await sink.beforeSubmit?.();
      if (protocolStop) throw coded('OpenCode changed a configured option before the message was submitted. Nothing was sent.', 'STALE');
      if (cancelled || settled) throw coded('Cancelled before transmission.', 'CANCELLED');
      pin();
      const shaped = acpPrompt(textOf(spec), spec.attachmentImages, init, 'OpenCode');
      // Managed turns use the lifecycle/watchdog rather than a foundation-trial wall clock: owner approvals and legitimate
      // long tasks must stay active until the runtime confirms, cancels, or the managed runner ends their owned job.
      const result = await acp.request('session/prompt', { sessionId: id, prompt: shaped.prompt }, undefined, () => {
        sink.stage?.('submission-begun');
        submitted = true;
        promptActive = true;
      }, () => { promptActive = false; });
      closeText();
      if (shaped.note) sink.event({ kind: 'diagnostic', text: shaped.note });
      const stop = String(result?.stopReason ?? '') as AcpStop;
      const usage = safeUsage(result?.usage);
      if (usage) sink.event({ kind: 'usage', text: 'OpenCode usage report', detail: usage });
      if (stop === 'end_turn' || stop === 'max_tokens' || stop === 'max_turn_requests' || stop === 'refusal') ack();
      if (stop === 'max_tokens' || stop === 'max_turn_requests' || stop === 'refusal') sink.event({ kind: 'diagnostic', text: `OpenCode ended the turn: ${stop}.` });
      settleWaiting();
      // Only an orderly completed turn may keep non-OpenCode job members. A cancellation is an explicit stop outcome,
      // so its transport close ends the generation's entire broker job just as Stop, failure and Quit do.
      orderlyCompletion = !cancelled && !protocolStop && ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal'].includes(stop);
      if (!orderlyCompletion) runtimeJobs.force(generation);
      finish(stop === 'cancelled' ? { state: 'interrupted' } : protocolStop ? { state: 'unknown', error: 'OpenCode changed a configured option; cancellation was requested but no interrupted receipt was observed. Do not resend automatically.' } : ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal'].includes(stop) ? { state: 'finished' } : { state: 'unknown', error: 'OpenCode ACP ended without a confirmed stop reason. Do not resend automatically.' });
      void rpc.close().catch(() => undefined);
    };
    void run().catch(error => {
      promptActive = false;
      closeText();
      settleWaiting();
      const signal = submitted ? hiddenSignal(signalOf(error), hide) : undefined;
      const message = hide((error as Error).message || '');
      const outcome = cancelled && !submitted
        ? { state: 'interrupted' as const, error: 'OpenCode was stopped before it took the message.' }
        : { state: submitted ? 'unknown' as const : 'failed' as const, error: message || (submitted ? 'OpenCode ACP did not confirm the turn result. Do not resend automatically.' : 'OpenCode ACP setup was not confirmed. Nothing was sent.'), ...(signal ? { signal } : {}) };
      finish(outcome);
      if (!submitted && session && !spec.nativeId) sink.identityAbandoned?.(session);
      if (!rpc) { removeBridgeConfiguration(); markExited(); }
      void rpc?.endOwned().catch(() => undefined);
    });
    return { generation, done, cooperativeStop: true,
      interrupt: async options => { if (settled) { const outcome = await done; return outcome.state === 'finished' ? 'OpenCode had already finished.' : outcome.state === 'interrupted' ? 'OpenCode had already confirmed that it stopped.' : 'OpenCode had already ended, but its outcome remains unresolved.'; } cancelled = true; if (!submitted) { if (options?.cooperative) return 'OpenCode was asked to stop before it took the message.'; await rpc?.close(); return 'OpenCode was stopped before it took the message.'; } promptActive = false; settleWaiting(); if (!acp || !session) throw coded('OpenCode could not be asked to stop because its active session is unavailable.', 'UNKNOWN'); await acp.notify('session/cancel', { sessionId: session }); if (options?.cooperative) return 'OpenCode was asked to stop the turn.'; let timer: NodeJS.Timeout | undefined; const outcome = await Promise.race([done, new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), CANCEL_GRACE_MS); })]).finally(() => { if (timer) clearTimeout(timer); }); if (!outcome) { if (!rpc) throw coded('OpenCode did not confirm the stop and its owned process is unavailable.', 'UNKNOWN'); await rpc.endOwned(); return 'OpenCode did not confirm the stop in time; its owned ACP process was ended and the turn outcome remains unresolved.'; } return outcome.state === 'interrupted' ? 'OpenCode confirmed that it stopped the turn.' : outcome.state === 'finished' ? 'OpenCode finished before the stop was confirmed.' : 'OpenCode ended, but the turn outcome remains unresolved.'; },
      close: async () => { cancelled = true; promptActive = false; closeText(); settleWaiting(); try { if (orderlyCompletion) await rpc?.close(); else await rpc?.endOwned(); } finally { removeBridgeConfiguration(); } }, exited, cleanupCause: () => rpc?.cleanupCause() ?? 'cooperative', endOwned: async () => { cancelled = true; promptActive = false; closeText(); settleWaiting(); try { await rpc?.endOwned(); } finally { removeBridgeConfiguration(); } }, tree: () => rpc?.tree(), endMember: async (member, helperOnly) => rpc ? rpc.endMember(member, helperOnly) : 'detached' };
  }
}

/**
 * Phase-2 compatibility entry. It deliberately retains the deny-only fixture contract, but delegates protocol and
 * lifecycle behavior to the private managed transport so fixture and managed results cannot drift.
 */
export class OpenCodeAcpAdapter implements RuntimeAdapter {
  readonly id = 'opencode-acp-fixture';
  constructor(private readonly opts: OpenCodeAcpOptions) {}

  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    beforeRuntime(() => {
      if (this.opts.isolatedFixture !== true) throw coded('OpenCode ACP is available only to the explicit isolated fixture harness. Nothing was sent.', 'FORBIDDEN');
      if (!path.isAbsolute(this.opts.bin.path) || !declaredInside(this.opts.privateProfile, this.opts.privateRoot) || !inside(spec.cwd, this.opts.privateRoot)) throw coded('OpenCode ACP requires an explicit direct executable, disposable private profile, and isolated working directory. Nothing was sent.', 'UNSUPPORTED');
      if (spec.images?.length || spec.attachmentImages?.length || spec.hostTools || spec.toolBridge || spec.mcpServers || spec.vaultRead || spec.vaultWrite) throw coded('The isolated OpenCode ACP fixture does not pass images, persistent directory features, MCP servers, host tools, or vault access. Nothing was sent.', 'UNSUPPORTED');
      if (spec.config.network && spec.config.network !== 'on') throw coded('The isolated OpenCode ACP fixture supports only its deterministic loopback route; it does not claim Network Off, Ask, or destination confinement. Nothing was sent.', 'UNSUPPORTED');
      if (spec.config.domains?.length) throw coded('The isolated OpenCode ACP fixture does not claim destination confinement. Nothing was sent.', 'UNSUPPORTED');
      if (spec.config.approvals && spec.config.approvals !== 'ask') throw coded('The isolated OpenCode ACP fixture denies every permission request; Within scope and Trusted are unavailable. Nothing was sent.', 'UNSUPPORTED');
      if (spec.nativeId && !SESSION_RE.test(spec.nativeId)) throw coded('The saved OpenCode session id is not valid. Nothing was sent.', 'CONFLICT');
    });
    const [providerId, ...modelParts] = spec.config.model.split('/'), modelId = modelParts.join('/');
    if (!providerId || !modelId) throw new RuntimeNotStarted('The isolated OpenCode ACP fixture model must be provider/model. Nothing was sent.', 'UNSUPPORTED');
    return new OpenCodeManagedAdapter({ bin: this.opts.bin, privateRoom: true, privateProfile: { path: this.opts.privateProfile, root: this.opts.privateRoot, owned: true }, localRoute: { providerId, modelId, baseUrl: 'http://127.0.0.1:8999/v1' }, env: this.opts.env, testOnlyLauncher: true, conformanceFixture: true, permissionMode: 'deny' }).start({ ...spec, config: { ...spec.config, access: 'standard', network: 'on' } }, sink);
  }
}
