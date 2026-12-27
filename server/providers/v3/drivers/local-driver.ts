import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { editingTools, runsTrusted } from '../../../../shared/access.js';
import { ATTACHMENT_LIMITS } from '../../../../shared/attachments.js';
import {
  STRATA_MCP_CALL,
  STRATA_MCP_DESCRIBE,
  STRATA_MCP_LIST,
  STRATA_MCP_RESTRICTED,
  strataMcpBudget,
  strataMcpFull,
  strataMcpTool,
} from '../../../../shared/strata-mcp.js';
import type { ManagedConfig } from '../../../../shared/unified.js';
import {
  LOCAL_PREFIX,
  listModels,
  localEndpoint,
  readPictureInput,
  refusedBeforeStream,
  streamChat,
  type ChatImageRef,
  type ChatMessage,
  type ChatRequest,
  type ChatResult,
  type LocalEndpoint,
  type LocalModelInfo,
  type PictureInput,
} from '../../../agents/managed/local-client.js';
import {
  boundStored,
  charsPerToken,
  contextRefusal,
  DEFAULT_CHARS_PER_TOKEN,
  fitConversation,
  inputBudget,
  PICTURE_PART,
  RECALL_TOOL,
  recallCap,
  recallResult,
  recallSpec,
  repairTail,
  replyRoom,
  reserveText,
  sizeOf,
  STORE_BOUND,
  UNPARSED,
  windowText,
  type ContextRecord,
  type ContextWindow,
} from '../../../agents/managed/local-context.js';
import {
  cannotSeeWords,
  learnPictureScale,
  pictureAllowance,
  pictureCost,
  pictureName,
  readPicture,
  storedPictures,
  tooLarge,
} from '../../../agents/managed/local-pictures.js';
import {
  boundedResult,
  isLocalTool,
  isWriteTool,
  LOCAL_EDIT_GUIDANCE,
  LOCAL_READ_TOOLS,
  LOCAL_WRITE_TOOLS,
  localToolSpecs,
  MAX_RESULT,
  runLocalToolAsync,
  toolArgs,
} from '../../../agents/managed/local-tools.js';
import type { RuntimeSink, RuntimeSpec } from '../../../agents/managed/contract.js';
import { strataExtras, type ExtraOptions } from '../../../agents/managed/local-extras.js';
import { planStrataMcp, withStrataMcp } from '../../../agents/managed/local-mcp.js';
import { signalOf } from '../../../agents/managed/limit-signals.js';
import { managedRoot } from '../../../agents/managed/path-policy.js';
import { turnWindow } from '../../../agents/managed/local.js';
import {
  DEFAULT_START_TIMEOUT_SEC,
  resolveLocalEndpointSelection,
  validateLocalEndpointId,
  type LocalEndpointConfig,
} from '../../../local/endpoints.js';
import { STRATA_COMMAND_TOOL } from '../../../../shared/strata-tools.js';
import {
  narrowCapabilities,
  type CancelTurnResult,
  type ProviderCapabilities,
  type ProviderControlRequest,
  type ProviderControlResponse,
  type ProviderDriver,
  type ProviderSession,
  type ProviderTurnInput,
  type ProviderTurnResult,
  type ProviderTurnSink,
  type SessionOpenSpec,
} from '../contract.js';
import { assertControlScope } from '../contract.js';

/**
 * Local · Strata Persistent Loopback HTTP SSE Driver (`server/providers/v3/drivers/local-driver.ts`).
 *
 * - Pure loopback HTTP SSE driver over an injectable `StrataHttpClient` seam (defaulting to
 *   `server/agents/managed/local-client.ts`, zero child-process custody for the model runtime).
 * - Preserves all `local.ts` real-turn fixes (S1–S5):
 *   - Private `data/local-conversations/<id>.json` + `.tail.jsonl` persistence with `STORE_BOUND` & `repairTail`.
 *   - Deferred 3-tool MCP catalog (`mcp_list_tools`, `mcp_describe_tool`, `mcp_call_tool`) for large MCP server sets.
 *   - `recall_result` handle compaction when earlier results are shortened/dropped/cut.
 *   - 20% reply reserve (`replyRoom`) & 3 chars/token estimation (`DEFAULT_CHARS_PER_TOKEN = 3`) until usage arrives.
 *   - >= 8K (`ORCHESTRATOR_MIN_CONTEXT_TOKENS = 8192`) context floor for Orchestrator sessions.
 *   - Vision-gated `attachmentImages` while refusing direct `spec.images` / `metadata.directImages`.
 *   - `Project Restricted` disables shell and MCP servers fail-closed.
 *   - Zero app-imposed timeout on pending approval cards (`respondControl`).
 *
 * Zero `electron` imports. `accountIdentity?: string` is plain metadata ONLY (Requirement #6).
 */

export type LocalStrataExtraInputs = {
  readonly context?: RuntimeSpec['context'];
  readonly images?: readonly string[];
  readonly defaultEffort?: RuntimeSpec['defaultEffort'];
  readonly userSkills?: RuntimeSpec['userSkills'];
  readonly stagedSkills?: readonly string[];
  readonly attachmentImagesLeft?: ReadonlyArray<{ readonly name: string; readonly bytes: number; readonly reason: 'size' | 'count' }>;
  readonly vaultWrite?: { readonly path: string; readonly writer?: unknown };
};
type ExtendedLocalOpenSpec = SessionOpenSpec & LocalStrataExtraInputs;
type ExtendedLocalTurnInput = ProviderTurnInput & LocalStrataExtraInputs;

export const ORCHESTRATOR_MIN_CONTEXT_TOKENS = 8_192;
const MAX_STEPS = 200;
const MAX_TEXT = 400_000;
const UUID_RE = /^[a-f0-9-]{36}$/;

export interface StrataConversationFile {
  version: 1;
  id: string;
  cwd: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  messages: ChatMessage[];
  turns: Array<{
    actionId: string;
    state: 'running' | 'finished' | 'interrupted' | 'failed';
    at: string;
    endpointId?: string;
    host?: string;
    label?: string;
    contextTokens?: number;
    windowTokens?: number;
  }>;
  context?: ContextRecord;
}

interface BoundLocalTurnRoute {
  readonly endpointId: string;
  readonly endpoint: LocalEndpoint;
  readonly host: string;
  readonly label: string;
  readonly contextTokens?: number;
  readonly windowTokens?: number;
  readonly keyNames: readonly string[];
}

export interface StrataMcpToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly readOnly?: boolean;
}

export interface StrataMcpServerDescriptor {
  readonly name: string;
  readonly notes?: string;
  readonly tools: readonly StrataMcpToolSpec[];
  invoke?(toolName: string, args: Record<string, unknown>): Promise<{ readonly ok: boolean; readonly text: string }>;
}

export interface StrataHttpClient {
  listModels(endpoint: LocalEndpoint, signal?: AbortSignal): Promise<LocalModelInfo[]>;
  readPictureInput(endpoint: LocalEndpoint, info: Pick<LocalModelInfo, 'images'>, signal?: AbortSignal): Promise<PictureInput>;
  streamChat(
    endpoint: LocalEndpoint,
    req: ChatRequest,
    on: { text: (delta: string) => void; reasoning?: (delta: string) => void; tool?: () => void; accepted?: () => void },
    signal: AbortSignal,
    opts?: { idleMs?: number },
  ): Promise<ChatResult>;
}

export const defaultStrataHttpClient: StrataHttpClient = {
  listModels: (endpoint, signal) => listModels(endpoint, signal),
  readPictureInput: (endpoint, info, signal) => readPictureInput(endpoint, info, signal),
  streamChat: (endpoint, req, on, signal, opts) => streamChat(endpoint, req, on, signal, opts),
};

export interface LocalStrataDriverOptions {
  /** Loopback Strata server URL (validated via `localEndpoint` — refuses non-loopback hosts!). */
  readonly url: string;
  readonly keyEnv?: string;
  /** Optional static named Local endpoints (`local.endpoints` + live profiles, matching `LocalManagedAdapter`). */
  readonly endpoints?: readonly LocalEndpointConfig[];
  /** Optional dynamic canonical Local endpoints resolver evaluated fresh on every turn admission. */
  readonly resolveEndpoints?: () => {
    readonly endpoints?: readonly LocalEndpointConfig[];
    readonly fallbackUrl?: string;
    readonly defaultKeyEnv?: string;
  };
  /** Optional dynamic endpoint resolver evaluated on each turn so runtime Settings updates reach Strata immediately. */
  readonly resolveEndpoint?: () => {
    readonly url: string;
    readonly keyEnv?: string;
    readonly label?: string;
    readonly contextTokens?: number;
    readonly windowTokens?: number;
  };
  readonly dataDir: string;
  readonly label?: string;
  readonly contextTokens?: number;
  readonly windowTokens?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly streamIdleMs?: number;
  /** Injectable HTTP SSE client seam (defaults to `local-client.ts`). */
  readonly httpClient?: StrataHttpClient;
  /** Optional lightweight stand-in MCP descriptors for Standard Local / Trusted turns (never offered in Project Restricted!). */
  readonly resolveMcpServers?: (spec: SessionOpenSpec) => readonly StrataMcpServerDescriptor[];
  /** Optional v1 runtime MCP definitions wired directly through `local-mcp.ts` (`withStrataMcp`). */
  readonly resolveRuntimeMcp?: (spec: SessionOpenSpec) => Pick<RuntimeSpec, 'mcpServers' | 'mcpReadTools' | 'mcpMissing' | 'mcpRefused'> | undefined;
  /** Optional direct vault note writer (wired through `local-tools.ts` `vault`). */
  readonly resolveVaultWrite?: (spec: SessionOpenSpec) => RuntimeSpec['vaultWrite'];
  /** Optional v1 `strataExtras` / `withStrataMcp` options (job broker, test loopback fetch seam, MCP timeouts). */
  readonly extras?: Pick<ExtraOptions, 'jobs' | 'fetchLoopbackForTests'> & { readonly mcpStartMs?: number; readonly mcpCallMs?: number };
  /** Optional shell command executor override for tests (when omitted, v1 `strataExtras` `run_command` with Windows job custody is used!). */
  readonly runShellCommand?: (command: string, cwd: string, signal?: AbortSignal) => Promise<{ readonly ok: boolean; readonly text: string; readonly full?: string }>;
}

export const LOCAL_STRATA_CAPABILITIES: ProviderCapabilities = {
  streaming: true,
  cooperativeStop: true,
  interactiveApprovals: true,
  interactiveQuestions: false,
  hostTools: true,
  mcpGating: true,
  mcpReadOnly: true,
  attachments: true,
  directImages: false,
  toolPictures: true,
  nativeTitleSync: false,
  ephemeralHelperMode: false,
  backgroundTasks: false,
  subagents: false,
  fork: false,
  rewind: false,
  compact: false,
  confinementModes: ['read-only', 'project-restricted', 'standard-local', 'trusted'],
};

/** Builds the 3-tool MCP catalog specifications (`mcp_list_tools`, `mcp_describe_tool`, `mcp_call_tool`). */
export function buildStrataMcpCatalogSpecs(catalogServers: readonly StrataMcpServerDescriptor[]): unknown[] {
  const names = catalogServers.map((s) => s.name);
  return [
    {
      type: 'function',
      function: {
        name: STRATA_MCP_LIST,
        description: `List tools offered by deferred MCP servers (${names.join(', ')}).`,
        parameters: {
          type: 'object',
          properties: {
            server: { type: 'string', description: 'MCP server name', enum: names },
          },
          required: ['server'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: STRATA_MCP_DESCRIBE,
        description: 'Return the full description and JSON input schema for one tool on a deferred MCP server.',
        parameters: {
          type: 'object',
          properties: {
            server: { type: 'string', enum: names },
            tool: { type: 'string' },
          },
          required: ['server', 'tool'],
        },
      },
    },
    {
      type: 'function',
      function: {
        name: STRATA_MCP_CALL,
        description: 'Invoke a tool on a deferred MCP server by server name, tool name, and arguments.',
        parameters: {
          type: 'object',
          properties: {
            server: { type: 'string', enum: names },
            tool: { type: 'string' },
            arguments: { type: 'object' },
          },
          required: ['server', 'tool', 'arguments'],
        },
      },
    },
  ];
}

export interface PlannedMcpLayout {
  readonly inlineServers: readonly StrataMcpServerDescriptor[];
  readonly catalogServers: readonly StrataMcpServerDescriptor[];
  readonly toolSpecs: unknown[];
  readonly budgetTokens: number;
}

/**
 * Plans MCP server tool placement using `shared/strata-mcp.ts` (`strataMcpBudget`, `strataMcpFull`):
 * fits smallest servers inline within the MCP token budget, and defers the remaining servers
 * into the compact 3-tool catalog (`mcp_list_tools` / `mcp_describe_tool` / `mcp_call_tool`).
 */
export function planLocalDriverMcp(
  servers: readonly StrataMcpServerDescriptor[],
  opts: {
    readonly windowTokens?: number;
    readonly ownChars: number;
    readonly perToken: number;
    readonly reviewOnly: boolean;
  },
): PlannedMcpLayout {
  if (!servers.length) {
    return { inlineServers: [], catalogServers: [], toolSpecs: [], budgetTokens: 0 };
  }
  const perToken = opts.perToken > 0 ? opts.perToken : DEFAULT_CHARS_PER_TOKEN;
  const ownTokens = Math.ceil(opts.ownChars / perToken);
  const left = opts.windowTokens !== undefined
    ? Math.max(0, inputBudget(opts.windowTokens) - ownTokens)
    : undefined;
  const budgetTokens = left !== undefined ? strataMcpBudget(left) : 32_768;

  const filtered = servers.map((srv) => ({
    ...srv,
    tools: opts.reviewOnly ? srv.tools.filter((t) => t.readOnly === true) : srv.tools,
  }));

  const specsFor = (srv: StrataMcpServerDescriptor) =>
    srv.tools.map((tool) => ({
      type: 'function',
      function: {
        name: strataMcpTool(srv.name, tool.name),
        description: tool.description,
        parameters: tool.inputSchema,
      },
    }));

  const measured = filtered.map((srv) => {
    const specs = specsFor(srv);
    const tokens = Math.ceil(sizeOf(specs) / perToken);
    return { srv, specs, tokens };
  });

  const inlineSet = new Set(
    strataMcpFull(
      measured.map((m) => ({ server: m.srv.name, tokens: m.tokens })),
      budgetTokens,
    ),
  );

  const inlineServers: StrataMcpServerDescriptor[] = [];
  const catalogServers: StrataMcpServerDescriptor[] = [];
  const toolSpecs: unknown[] = [];

  for (const m of measured) {
    if (inlineSet.has(m.srv.name)) {
      inlineServers.push(m.srv);
      toolSpecs.push(...m.specs);
    } else {
      catalogServers.push(m.srv);
    }
  }

  if (catalogServers.length > 0) {
    toolSpecs.push(...buildStrataMcpCatalogSpecs(catalogServers));
  }

  return { inlineServers, catalogServers, toolSpecs, budgetTokens };
}

function defaultStrataConfig(confinement: SessionOpenSpec['confinement'], config?: ManagedConfig): ManagedConfig {
  const access = confinement === 'project-restricted' || confinement === 'read-only' ? 'restricted' : 'standard';
  const approvals = confinement === 'trusted' ? 'trusted' : config?.approvals ?? 'ask';
  const role = confinement === 'read-only' ? 'review' : config?.role ?? (config?.policy === 'workspace' ? 'edit' : 'review');
  const policy = role === 'edit' || role === 'test' ? 'workspace' : 'review';
  const network = config?.network ?? (confinement === 'project-restricted' || confinement === 'read-only' ? 'off' : 'on');
  const trustRuntime = config?.trustRuntime ?? (confinement === 'trusted');
  if (config) {
    return { ...config, model: config.model || `${LOCAL_PREFIX}default`, policy, role, access, approvals, network, trustRuntime };
  }
  return { model: `${LOCAL_PREFIX}default`, policy, role, access, approvals, network, trustRuntime };
}

function buildSystemPrompt(
  cwd: string,
  write: boolean,
  ask: boolean,
  hasShell: boolean,
  folders: ReadonlyArray<{ readonly path: string; readonly write: boolean }> = [],
): string {
  const folderNote = folders.length
    ? ` Paths are relative to that folder, or absolute inside these approved folders: ${folders.map((f) => `${f.path} (${f.write && write ? 'read and write' : 'read only'})`).join('; ')}.`
    : ' Paths are relative to that folder; nothing outside it can be reached.';
  return [
    `You are a coding agent working in the folder ${cwd} on the user's own PC, through Lattice Aspect.`,
    `Your tools: ${[...LOCAL_READ_TOOLS, ...(write ? LOCAL_WRITE_TOOLS : []), ...(hasShell ? ['run_command'] : [])].join(', ')}.${folderNote} There is no shell and no network.`,
    write
      ? ask
        ? 'Each write or edit waits for the user approval; a denied one is not applied.'
        : 'Writes and edits inside the folder are applied at once.'
      : 'You review only: you cannot change files. Say what should change instead.',
    ...(write ? [LOCAL_EDIT_GUIDANCE] : []),
  ].join('\n');
}

interface PendingStrataApproval {
  readonly requestId: string;
  readonly resolve: (response: ProviderControlResponse) => Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }>;
  readonly abort: () => void;
}

export class LocalStrataDriver implements ProviderDriver {
  readonly id = 'local' as const;
  readonly localBackend = 'strata' as const;
  readonly lifecycle = 'persistent' as const;
  readonly capabilities: ProviderCapabilities = LOCAL_STRATA_CAPABILITIES;

  private readonly endpoint: LocalEndpoint;
  private readonly fallbackUrl: string;
  private readonly staticEndpoints?: readonly LocalEndpointConfig[];
  private readonly resolveEndpoints?: LocalStrataDriverOptions['resolveEndpoints'];
  private readonly resolveEndpoint?: LocalStrataDriverOptions['resolveEndpoint'];
  private readonly dataDir: string;
  private readonly keyEnv: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly streamIdleMs?: number;
  private readonly httpClient: StrataHttpClient;
  private readonly resolveMcpServers?: LocalStrataDriverOptions['resolveMcpServers'];
  private readonly resolveRuntimeMcp?: LocalStrataDriverOptions['resolveRuntimeMcp'];
  private readonly resolveVaultWrite?: LocalStrataDriverOptions['resolveVaultWrite'];
  private readonly extrasOpts?: LocalStrataDriverOptions['extras'];
  private readonly runShellCommand?: LocalStrataDriverOptions['runShellCommand'];
  private readonly sessions = new Map<string, {
    readonly session: ProviderSession;
    readonly respondControl: (response: ProviderControlResponse) => Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }>;
  }>();

  constructor(options: LocalStrataDriverOptions) {
    this.keyEnv = options.keyEnv ?? 'STRATA_API_KEY';
    this.env = options.env ?? process.env;
    this.fallbackUrl = options.url;
    this.staticEndpoints = options.endpoints;
    this.resolveEndpoints = options.resolveEndpoints;
    const base = localEndpoint(options.url, this.keyEnv, this.env, options.label ?? 'Strata');
    this.endpoint = {
      ...base,
      ...(options.contextTokens !== undefined ? { contextTokens: options.contextTokens } : {}),
      ...(options.windowTokens !== undefined ? { windowTokens: options.windowTokens } : {}),
    };
    this.resolveEndpoint = options.resolveEndpoint;
    this.dataDir = options.dataDir;
    this.streamIdleMs = options.streamIdleMs;
    this.httpClient = options.httpClient ?? defaultStrataHttpClient;
    this.resolveMcpServers = options.resolveMcpServers;
    this.resolveRuntimeMcp = options.resolveRuntimeMcp;
    this.resolveVaultWrite = options.resolveVaultWrite;
    this.extrasOpts = options.extras;
    this.runShellCommand = options.runShellCommand;
  }

  private currentEndpoint(): LocalEndpoint {
    if (!this.resolveEndpoint) return this.endpoint;
    const resolved = this.resolveEndpoint();
    const base = localEndpoint(resolved.url, resolved.keyEnv ?? this.keyEnv, this.env, resolved.label ?? this.endpoint.label ?? 'Strata');
    return {
      ...base,
      ...(resolved.contextTokens !== undefined ? { contextTokens: resolved.contextTokens } : this.endpoint.contextTokens !== undefined ? { contextTokens: this.endpoint.contextTokens } : {}),
      ...(resolved.windowTokens !== undefined ? { windowTokens: resolved.windowTokens } : this.endpoint.windowTokens !== undefined ? { windowTokens: this.endpoint.windowTokens } : {}),
    };
  }

  /**
   * Resolves a session's explicit `localEndpoint` (or default first endpoint when omitted) into an immutable
   * turn-scoped route binding BEFORE any HTTP call. Fails closed with exact legacy `LocalManagedAdapter`
   * messages (`noRuntimeEffects: true`) and never silently substitutes another server or paid provider.
   */
  private resolveTurnRoute(endpointId: string | undefined): BoundLocalTurnRoute {
    validateLocalEndpointId(endpointId);
    const buildBound = (
      matched: LocalEndpointConfig,
      defaultKeyEnv: string,
      keyNames: readonly string[],
    ): BoundLocalTurnRoute => {
      const base = localEndpoint(matched.baseUrl, matched.keyEnv ?? defaultKeyEnv, this.env, matched.label);
      const endpoint: LocalEndpoint = Object.freeze({
        ...base,
        ...(matched.contextTokens !== undefined ? { contextTokens: matched.contextTokens } : {}),
        ...(matched.windowTokens !== undefined ? { windowTokens: matched.windowTokens } : {}),
      });
      return Object.freeze({
        endpointId: matched.id,
        endpoint,
        host: endpoint.host,
        label: endpoint.label ?? matched.label,
        ...(endpoint.contextTokens !== undefined ? { contextTokens: endpoint.contextTokens } : {}),
        ...(endpoint.windowTokens !== undefined ? { windowTokens: endpoint.windowTokens } : {}),
        keyNames: Object.freeze([...keyNames]),
      });
    };

    if (this.resolveEndpoints) {
      const snap = this.resolveEndpoints();
      const defaultKeyEnv = snap.defaultKeyEnv ?? this.keyEnv;
      const fallbackUrl = snap.fallbackUrl !== undefined ? snap.fallbackUrl : this.fallbackUrl;
      const { matched, keyNames } = resolveLocalEndpointSelection({
        configured: snap.endpoints,
        fallbackUrl,
        endpointId,
        defaultKeyEnv,
      });
      return buildBound(matched, defaultKeyEnv, keyNames);
    }

    if (this.staticEndpoints !== undefined) {
      const { matched, keyNames } = resolveLocalEndpointSelection({
        configured: this.staticEndpoints,
        fallbackUrl: this.fallbackUrl,
        endpointId,
        defaultKeyEnv: this.keyEnv,
      });
      return buildBound(matched, this.keyEnv, keyNames);
    }

    const legacy = this.currentEndpoint();
    const single: LocalEndpointConfig = {
      id: 'strata',
      label: legacy.label ?? 'Strata',
      baseUrl: legacy.origin,
      healthPath: '/v1/models',
      startTimeoutSec: DEFAULT_START_TIMEOUT_SEC,
      keyEnv: legacy.keyEnv,
      ...(legacy.contextTokens !== undefined ? { contextTokens: legacy.contextTokens } : {}),
      ...(legacy.windowTokens !== undefined ? { windowTokens: legacy.windowTokens } : {}),
    };
    const { matched, keyNames } = resolveLocalEndpointSelection({
      configured: [single],
      fallbackUrl: legacy.origin,
      endpointId,
      defaultKeyEnv: legacy.keyEnv,
    });
    return buildBound(matched, legacy.keyEnv, keyNames);
  }

  private convDir(): string {
    return path.join(this.dataDir, 'local-conversations');
  }

  conversationFile(id: string): string {
    if (!UUID_RE.test(id)) {
      throw Object.assign(new Error(`Invalid Local · Strata conversation id '${id}'.`), { code: 'CONFLICT' });
    }
    return path.join(this.convDir(), `${id}.json`);
  }

  private tailFile(id: string): string {
    this.conversationFile(id);
    return path.join(this.convDir(), `${id}.tail.jsonl`);
  }

  loadConversation(id: string): StrataConversationFile | undefined {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.conversationFile(id), 'utf8')) as StrataConversationFile;
      if (!(parsed?.version === 1 && parsed.id === id && Array.isArray(parsed.messages))) return undefined;
      let tailLines: string[] = [];
      try { tailLines = fs.readFileSync(this.tailFile(id), 'utf8').split('\n'); } catch { /* none */ }
      for (const line of tailLines) {
        if (!line.trim()) continue;
        let row: { i?: unknown; m?: ChatMessage };
        try { row = JSON.parse(line); } catch { break; }
        if (row.i === parsed.messages.length && row.m && typeof row.m === 'object' && typeof row.m.role === 'string') {
          parsed.messages.push(row.m);
        }
      }
      return parsed;
    } catch {
      return undefined;
    }
  }

  private saveConversation(conv: StrataConversationFile): void {
    fs.mkdirSync(this.convDir(), { recursive: true });
    conv.updatedAt = new Date().toISOString();
    const file = this.conversationFile(conv.id);
    const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
    let json = JSON.stringify(conv);
    if (
      json.length > STORE_BOUND
      && boundStored(conv.messages, { shortened: conv.context?.shortened ?? 0, dropped: conv.context?.dropped ?? 0 }, STORE_BOUND, json.length)
    ) {
      json = JSON.stringify(conv);
    }
    fs.writeFileSync(tmp, json, 'utf8');
    fs.renameSync(tmp, file);
    try { fs.rmSync(this.tailFile(conv.id), { force: true }); } catch { /* folded at next save */ }
  }

  private appendMessage(conv: StrataConversationFile, message: ChatMessage): void {
    conv.messages.push(message);
    fs.mkdirSync(this.convDir(), { recursive: true });
    fs.appendFileSync(this.tailFile(conv.id), `${JSON.stringify({ i: conv.messages.length - 1, m: message })}\n`, 'utf8');
  }

  async respondControl(
    sessionId: string,
    response: ProviderControlResponse,
  ): Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }> {
    const entry = this.sessions.get(sessionId);
    if (!entry) {
      throw Object.assign(new Error(`No active Local · Strata session '${sessionId}'.`), { code: 'SESSION_NOT_FOUND' });
    }
    return entry.respondControl(response);
  }

  async openSession(spec: SessionOpenSpec): Promise<ProviderSession> {
    if (spec.provider !== 'local') {
      throw Object.assign(new Error(`LocalStrataDriver cannot open provider '${spec.provider}'.`), { code: 'UNSUPPORTED_BACKEND' });
    }
    const config = defaultStrataConfig(spec.confinement, spec.config);
    validateLocalEndpointId(config.localEndpoint);
    const isRestricted = spec.confinement === 'project-restricted' || spec.confinement === 'read-only';

    // Project Restricted disables MCP servers fail-closed (S1 / shared/strata-mcp.ts).
    if (isRestricted && (config.mcp?.length || config.mcpRead?.length)) {
      throw Object.assign(new Error(`${STRATA_MCP_RESTRICTED} Nothing was sent.`), { code: 'PROJECT_RESTRICTED_MCP_FORBIDDEN' });
    }

    const root = managedRoot(spec.cwd, spec.protectedRoots ? [...spec.protectedRoots] : []);
    if (!root) {
      throw Object.assign(new Error('Local · Strata cannot work in this protected folder. Nothing was sent.'), { code: 'FORBIDDEN' });
    }

    const rawModel = config.model.startsWith(LOCAL_PREFIX) ? config.model.slice(LOCAL_PREFIX.length) : config.model;
    if (!rawModel) {
      throw Object.assign(new Error('Choose a Local · Strata model. Nothing was sent.'), { code: 'UNSUPPORTED' });
    }

    // Load or initialize persistent private conversation record (`data/local-conversations/<id>.json`).
    let conversation: StrataConversationFile;
    if (spec.nativeId) {
      const loaded = this.loadConversation(spec.nativeId);
      if (!loaded) {
        throw Object.assign(new Error(`Local · Strata saved conversation '${spec.nativeId}' was not found. Nothing was sent.`), { code: 'CONFLICT' });
      }
      if (loaded.cwd.toLowerCase() !== root.toLowerCase()) {
        throw Object.assign(new Error('Local · Strata saved conversation belongs to another folder. Nothing was sent.'), { code: 'CONFLICT' });
      }
      conversation = loaded;
    } else {
      const now = new Date().toISOString();
      conversation = {
        version: 1,
        id: randomUUID(),
        cwd: root,
        model: rawModel,
        createdAt: now,
        updatedAt: now,
        messages: [],
        turns: [],
      };
      this.saveConversation(conversation);
    }

    const write = spec.confinement === 'read-only'
      ? false
      : spec.confinement === 'trusted'
        ? true
        : editingTools('local', config);
    const ask = spec.confinement !== 'trusted' && (config.approvals ?? 'ask') === 'ask';
    const openFiles = spec.confinement === 'trusted' || runsTrusted('local', config);
    const allowCustomShell = !isRestricted && Boolean(this.runShellCommand);

    // Reuse v1 approved locations & direct vault writer wiring (`local.ts:220-228`).
    const writableLocations = write
      ? (config.locations ?? []).filter((l) => l.write).map((l) => l.path)
      : [];
    const readableLocations = [
      ...(config.locations ?? []).filter((l) => !l.write || !write).map((l) => l.path),
      ...(spec.allowedRoots ?? []),
      ...(spec.attachmentRoots ?? []),
    ];
    const approvedFolders = [
      ...writableLocations.map((p) => ({ path: p, write: true })),
      ...readableLocations.map((p) => ({ path: p, write: false })),
    ];
    const vaultWrite = write ? (this.resolveVaultWrite?.(spec) ?? (spec.vaultWrite as RuntimeSpec['vaultWrite'] | undefined)) : undefined;
    const vaultWriter = write ? vaultWrite?.writer : undefined;

    const sessionCaps = isRestricted
      ? narrowCapabilities(this.capabilities, { mcpGating: false, mcpReadOnly: false, confinementModes: [spec.confinement] })
      : narrowCapabilities(this.capabilities, { confinementModes: [spec.confinement] });

    const pendingApprovals = new Map<string, PendingStrataApproval>();
    let activeAbort: AbortController | undefined;
    let activeOpId: string | undefined;
    let activeCommandCount = 0;
    let closed = false;

    const respondControlForSession = async (
      response: ProviderControlResponse,
    ): Promise<{ readonly accepted: boolean; readonly state: 'sent' | 'resolved' }> => {
      assertControlScope(response, spec.sessionId, activeOpId);
      const pending = pendingApprovals.get(response.requestId);
      if (!pending) {
        throw Object.assign(new Error(`Control request '${response.requestId}' is not pending.`), { code: 'STALE' });
      }
      pendingApprovals.delete(response.requestId);
      return pending.resolve(response);
    };

    const requestApproval = (
      operationId: string,
      sink: ProviderTurnSink,
      signal: AbortSignal,
      info: { readonly title: string; readonly detail: string; readonly args: Record<string, unknown> },
    ): Promise<ProviderControlResponse['decision']> =>
      new Promise((resolve, reject) => {
        const requestId = `local-${randomUUID()}`;
        if (pendingApprovals.has(requestId)) {
          const text = 'The second request was refused because its ID is already pending.';
          sink.emit({ kind: 'diagnostic', level: 'error', text });
          reject(Object.assign(new Error(text), { code: 'CONTROL_ALREADY_PENDING' }));
          return;
        }
        const onAbort = () => {
          pendingApprovals.delete(requestId);
          reject(Object.assign(new Error('Stopped while waiting for approval.'), { code: 'CANCELLED' }));
        };
        signal.addEventListener('abort', onAbort, { once: true });

        const resolver = async (resp: ProviderControlResponse) => {
          signal.removeEventListener('abort', onAbort);
          sink.emit({ kind: 'control_resolved', requestId, decision: resp.decision, receipt: `resolved:${resp.decision}` });
          resolve(resp.decision);
          return { accepted: true, state: 'resolved' as const };
        };
        pendingApprovals.set(requestId, { requestId, resolve: resolver, abort: onAbort });

        // Zero app-imposed timeout on pending human approval cards (S3 / DECISIONS.md:241).
        const req: ProviderControlRequest = {
          requestId,
          sessionId: spec.sessionId,
          operationId,
          kind: 'approval',
          title: info.title,
          detail: info.detail,
          scope: spec.cwd,
          decisions: ['allow-once', 'deny', 'cancel'],
          args: info.args,
          createdAt: new Date().toISOString(),
        };
        sink.emit({ kind: 'control_request', request: req });
        sink.requestControl?.(req, (response) => {
          assertControlScope(response, spec.sessionId, operationId, requestId);
          return respondControlForSession(response);
        });
      });

    const session: ProviderSession = {
      sessionId: spec.sessionId,
      provider: 'local',
      localBackend: 'strata',
      lifecycle: 'persistent',
      visibility: spec.visibility,
      ...(spec.accountIdentity ? { accountIdentity: spec.accountIdentity } : {}),
      nativeId: conversation.id,
      capabilities: sessionCaps,

      dispatchTurn: async (input: ProviderTurnInput, sink: ProviderTurnSink): Promise<ProviderTurnResult> => {
        if (closed) {
          throw Object.assign(new Error(`Session '${spec.sessionId}' is closed.`), { code: 'SESSION_CLOSED' });
        }
        const extSpec = spec as ExtendedLocalOpenSpec;
        const extInput = input as ExtendedLocalTurnInput;
        // D1: Turn-scoped `images` and `context` come strictly from turn input — never fall back to `spec` (Turn 1).
        const directImages = extInput.images;
        // Refuse direct `input.images` / `metadata.directImages` while supporting vision-gated `attachmentImages` (v1 `local.ts:210`).
        if (directImages?.length || (input.metadata?.directImages as unknown[] | undefined)?.length) {
          throw Object.assign(
            new Error('Local · Strata does not accept direct inline images; pass files via attachmentImages. Nothing was sent.'),
            { code: 'UNSUPPORTED' },
          );
        }

        const effectiveContext = extInput.context;
        const text = [effectiveContext?.text, input.text].filter(Boolean).join('\n\n');
        if (text.length > MAX_TEXT) {
          throw Object.assign(
            new Error(`The message exceeds Local · Strata's ${MAX_TEXT.toLocaleString('en-US')} character turn limit. Nothing was sent.`),
            { code: 'TOO_LARGE' },
          );
        }

        // Resolve and bind the session's trusted Local endpoint BEFORE any HTTP call or conversation mutation.
        // Held immutably for the entire admitted turn (`listModels`, `turnWindow`, `readPictureInput`, every `streamChat` round, turn record).
        const boundRoute = this.resolveTurnRoute(config.localEndpoint);
        const endpoint = boundRoute.endpoint;

        sink.identified?.(conversation.id, { hostTools: spec.hostTools });
        const controller = new AbortController();
        activeAbort = controller;
        activeOpId = input.operationId;
        const turnId = `${conversation.id}:${input.operationId}`;

        const turnVaultWrite = write
          ? ((extInput.vaultWrite as RuntimeSpec['vaultWrite'] | undefined)
            ?? (input.metadata?.vaultWrite as RuntimeSpec['vaultWrite'] | undefined)
            ?? this.resolveVaultWrite?.(spec)
            ?? vaultWrite)
          : undefined;
        const turnVaultWriter = write ? (turnVaultWrite?.writer ?? vaultWriter) : undefined;

        // 1. List models from loopback HTTP server (pre-submission: zero chat bytes sent if unreachable).
        let models: LocalModelInfo[];
        try {
          models = await this.httpClient.listModels(endpoint, controller.signal);
        } catch (err) {
          activeAbort = undefined;
          activeOpId = undefined;
          throw Object.assign(
            err instanceof Error ? err : new Error(String(err)),
            { noRuntimeEffects: true },
          );
        }
        const modelInfo = models.find((m) => m.id === rawModel);
        if (!modelInfo) {
          activeAbort = undefined;
          activeOpId = undefined;
          throw Object.assign(
            new Error(`${endpoint.label ?? 'Strata'} at ${endpoint.host} does not list model '${rawModel}'. Nothing was sent.`),
            { code: 'UNAVAILABLE', noRuntimeEffects: true },
          );
        }

        const who = `${endpoint.label ?? 'Strata'} at ${endpoint.host}`;
        let window: ContextWindow | undefined = turnWindow(
          modelInfo.context,
          endpoint.contextTokens,
          conversation.context?.window,
          endpoint.windowTokens,
        );

        // 2. Orchestrator >= 8K context floor check BEFORE submission!
        const isOrchestrator = config.role === 'coordinate' || input.metadata?.orchestrator === true;
        if (isOrchestrator && window && window.tokens < ORCHESTRATOR_MIN_CONTEXT_TOKENS) {
          activeAbort = undefined;
          activeOpId = undefined;
          throw Object.assign(
            new Error(
              `Orchestrator requires a context window of at least ${ORCHESTRATOR_MIN_CONTEXT_TOKENS.toLocaleString('en-US')} tokens (8K floor); ${who} provides ${window.tokens.toLocaleString('en-US')} tokens. Nothing was sent.`,
            ),
            { code: 'ORCHESTRATOR_CONTEXT_TOO_SMALL', windowTokens: window.tokens, minimumTokens: ORCHESTRATOR_MIN_CONTEXT_TOKENS, noRuntimeEffects: true },
          );
        }

        // 3. Vision-gated `attachmentImages` + skipped `attachmentImagesLeft` notices (S4 / v1 `local.ts:299-303, 373-384`).
        // D1: Turn-scoped `attachmentImagesLeft` comes strictly from turn input — never fall back to `spec`.
        const attached = input.attachmentImages ?? [];
        const left = extInput.attachmentImagesLeft ?? [];
        const sight: PictureInput | undefined = attached.length > 0 || left.length > 0 || storedPictures(conversation.messages)
          ? await this.httpClient.readPictureInput(endpoint, modelInfo, controller.signal)
          : undefined;

        const refs: ChatImageRef[] = [];
        const pictureData = new Map<string, string>();
        const pictureNames = [...attached.map((f) => pictureName(f.path)), ...left.map((l) => l.name)];
        const leftWords = left.map((l) => (
          l.reason === 'size'
            ? tooLarge(l.name, l.bytes)
            : `${l.name} reached the model as its path only: Lattice Aspect sends at most ${ATTACHMENT_LIMITS.nativeImages} pictures with one message, as it does to every runtime.`
        ));
        if (sight?.takes) {
          const roots = [...(spec.attachmentRoots ?? []), root];
          for (const img of attached) {
            const read = readPicture({ path: img.path, type: img.mimeType }, roots);
            if ('problem' in read) {
              sink.emit({ kind: 'diagnostic', level: 'warn', text: read.problem });
            } else {
              refs.push(read.ref);
              pictureData.set(read.ref.path, read.data);
            }
          }
          if (leftWords.length > 0) {
            sink.emit({ kind: 'diagnostic', level: 'info', text: leftWords.join(' ') });
          }
        } else if (sight && !sight.takes && pictureNames.length > 0) {
          sink.emit({
            kind: 'diagnostic',
            level: 'info',
            text: cannotSeeWords(rawModel, who, sight, pictureNames),
          });
        }

        const scale = () => conversation.context?.pictureScale?.scale;
        const pictures = sight?.takes ? { cost: (r: ChatImageRef) => pictureCost(r, scale()) } : undefined;
        const userMessage: ChatMessage = { role: 'user', content: text, ...(refs.length ? { images: refs } : {}) };

        // 4. Plan tools: file tools (with approved locations & vault writer) + v1 `strataExtras` (`run_command` with Windows job custody, `fetch_page`) + v1 `withStrataMcp` / stand-in MCP servers.
        const turnGen = randomUUID();
        const specMcp: Pick<RuntimeSpec, 'mcpServers' | 'mcpReadTools' | 'mcpMissing' | 'mcpRefused'> | undefined =
          spec.mcpServers || spec.mcpReadTools || spec.mcpMissing || spec.mcpRefused
            ? {
                ...(spec.mcpServers ? { mcpServers: spec.mcpServers as RuntimeSpec['mcpServers'] } : {}),
                ...(spec.mcpReadTools
                  ? { mcpReadTools: Object.fromEntries(Object.entries(spec.mcpReadTools).map(([k, v]) => [k, [...v]])) }
                  : {}),
                ...(spec.mcpMissing ? { mcpMissing: { ...spec.mcpMissing } } : {}),
                ...(spec.mcpRefused ? { mcpRefused: spec.mcpRefused } : {}),
              }
            : undefined;
        const runtimeMcp = isRestricted ? undefined : (this.resolveRuntimeMcp?.(spec) ?? specMcp);
        const effectiveDefaultEffort = extInput.defaultEffort ?? extSpec.defaultEffort;
        const effectiveUserSkills = extInput.userSkills ?? extSpec.userSkills;
        const runtimeSpec: RuntimeSpec = {
          osId: spec.sessionId,
          actionId: input.operationId,
          generation: turnGen,
          cwd: spec.cwd,
          text,
          config,
          ...(effectiveContext ? { context: effectiveContext } : {}),
          ...(effectiveDefaultEffort ? { defaultEffort: effectiveDefaultEffort } : {}),
          ...(effectiveUserSkills ? { userSkills: effectiveUserSkills } : {}),
          ...(left.length ? { attachmentImagesLeft: left.map((l) => ({ ...l })) } : {}),
          ...(spec.protectedRoots ? { protectedRoots: [...spec.protectedRoots] } : {}),
          ...(spec.searchProtected ? { searchProtected: [...spec.searchProtected] } : {}),
          ...(spec.attachmentRoots ? { attachmentRoots: [...spec.attachmentRoots] } : {}),
          ...(spec.vaultRead ? { vaultRead: { path: spec.vaultRead.path } } : {}),
          ...(turnVaultWrite ? { vaultWrite: turnVaultWrite } : {}),
          ...(spec.networkGrant ? { network: spec.networkGrant as unknown as RuntimeSpec['network'] } : {}),
          ...(runtimeMcp?.mcpServers ? { mcpServers: runtimeMcp.mcpServers } : {}),
          ...(runtimeMcp?.mcpReadTools ? { mcpReadTools: runtimeMcp.mcpReadTools } : {}),
          ...(runtimeMcp?.mcpMissing ? { mcpMissing: runtimeMcp.mcpMissing } : {}),
          ...(runtimeMcp?.mcpRefused ? { mcpRefused: runtimeMcp.mcpRefused } : {}),
        };
        const runtimeSink: RuntimeSink = {
          acknowledged: (tid) => sink.acknowledged?.(tid),
          binding: () => undefined,
          event: (e) => {
            if (e.kind === 'diagnostic') sink.emit({ kind: 'diagnostic', level: 'info', text: e.text });
          },
          request: (req) => {
            void requestApproval(input.operationId, sink, req.signal ?? controller.signal, {
              title: req.title,
              detail: req.detail,
              args: (req.args && typeof req.args === 'object' ? req.args : {}) as Record<string, unknown>,
            }).then(
              (decision) => req.respond({ decision }).catch(() => undefined),
              () => undefined,
            );
          },
          resolved: () => undefined,
          process: () => undefined,
        };
        const extraOpts = {
          ...this.extrasOpts,
          env: this.env,
          keyNames: [...boundRoute.keyNames],
        };
        const v1Extras = withStrataMcp(
          strataExtras(runtimeSpec, runtimeSink, controller.signal, extraOpts),
          runtimeSpec,
          runtimeSink,
          controller.signal,
          extraOpts,
        );
        await v1Extras.ready();

        const baseFileSpecs = localToolSpecs(write, approvedFolders.length > 0);
        const shellSpecs = allowCustomShell
          ? [{
            type: 'function',
            function: {
              name: STRATA_COMMAND_TOOL,
              description: 'Run a shell command in the workspace folder.',
              parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
            },
          }]
          : [];
        const v1ExtraSpecs = () => (allowCustomShell
          ? v1Extras.specs.filter((s) => (s as { function?: { name?: string } }).function?.name !== STRATA_COMMAND_TOOL)
          : v1Extras.specs);
        const hostToolNames = new Set(input.hostToolNames ?? spec.hostTools ?? []);
        const providedHostSpecs = input.metadata?.hostToolSpecs as
          | ReadonlyArray<{ readonly name: string; readonly description: string; readonly parameters: Record<string, unknown> }>
          | undefined;
        const providedHostSpecByName = new Map((providedHostSpecs ?? []).map((t) => [t.name, t]));
        const hostSpecs = [...hostToolNames].map((name) => {
          const supplied = providedHostSpecByName.get(name);
          if (supplied) {
            return {
              type: 'function',
              function: {
                name: supplied.name,
                description: supplied.description,
                parameters: supplied.parameters,
              },
            };
          }
          return {
            type: 'function',
            function: { name, description: `Lattice Aspect host tool: ${name}`, parameters: { type: 'object', properties: {} } },
          };
        });

        const buildSystem = (): ChatMessage => ({
          role: 'system',
          content: v1Extras.prompt(buildSystemPrompt(root, write, ask, allowCustomShell, approvedFolders)),
        });
        const perTokenInitial = charsPerToken(conversation.context?.measure);

        // Plan v1 runtime MCP servers via `planStrataMcp` when `resolveRuntimeMcp` supplied servers.
        const hasSystem = conversation.messages[0]?.role === 'system';
        const currentMarks = () => ({ shortened: conversation.context?.shortened ?? 0, dropped: conversation.context?.dropped ?? 0 });
        if (runtimeMcp?.mcpServers && Object.keys(runtimeMcp.mcpServers).length > 0) {
          const plannedWindow = window;
          planStrataMcp(v1Extras, {
            window: plannedWindow?.tokens,
            perToken: perTokenInitial,
            own: () => sizeOf(buildSystem()) + sizeOf([...baseFileSpecs, ...shellSpecs, ...v1ExtraSpecs(), ...hostSpecs, recallSpec()]),
            fits: () => {
              if (!plannedWindow) return true;
              const sys = buildSystem();
              return fitConversation({
                messages: [sys, ...conversation.messages.slice(hasSystem ? 1 : 0), userMessage],
                marks: hasSystem ? currentMarks() : { shortened: 0, dropped: 0 },
                window: plannedWindow,
                perToken: perTokenInitial,
                toolsChars: sizeOf([...baseFileSpecs, ...shellSpecs, ...v1ExtraSpecs(), ...hostSpecs, recallSpec()]),
                who,
                ...(pictures ? { pictures } : {}),
              }).fits;
            },
          });
        }

        const systemMessage = buildSystem();
        const ownChars = sizeOf(systemMessage) + sizeOf([...baseFileSpecs, ...shellSpecs, ...v1ExtraSpecs(), ...hostSpecs, recallSpec()]);

        // Project Restricted NEVER offers MCP servers!
        const availableMcp = isRestricted ? [] : (this.resolveMcpServers?.(spec) ?? []);
        const mcpPlan = planLocalDriverMcp(availableMcp, {
          windowTokens: window?.tokens,
          ownChars,
          perToken: perTokenInitial,
          reviewOnly: !write,
        });

        const mcpLookup = new Map<string, { readonly server: StrataMcpServerDescriptor; readonly tool: StrataMcpToolSpec }>();
        for (const srv of mcpPlan.inlineServers) {
          for (const t of srv.tools) {
            mcpLookup.set(strataMcpTool(srv.name, t.name), { server: srv, tool: t });
          }
        }
        const catalogLookup = new Map<string, StrataMcpServerDescriptor>();
        for (const srv of mcpPlan.catalogServers) {
          catalogLookup.set(srv.name, srv);
        }

        const baseTools = [...baseFileSpecs, ...shellSpecs, ...v1ExtraSpecs(), ...hostSpecs, ...mcpPlan.toolSpecs];
        const offeredTools = () => (conversation.context?.recall ? [...baseTools, recallSpec()] : baseTools);

        const catalogNames = [...new Set([...mcpPlan.catalogServers.map((s) => s.name), ...v1Extras.mcpCatalog()])];
        if (catalogNames.join('\n') !== (conversation.context?.mcpCatalog ?? []).join('\n')) {
          if (catalogNames.length > 0) {
            sink.emit({
              kind: 'diagnostic',
              level: 'info',
              text: `Deferred ${catalogNames.length} MCP server(s) to the 3-tool catalog (${catalogNames.join(', ')}) within ${mcpPlan.budgetTokens.toLocaleString('en-US')} token MCP budget.`,
            });
          }
          conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, mcpCatalog: catalogNames.length ? catalogNames : undefined };
        }

        // Pre-submission context fit check (20% reply reserve & 3 chars/token until usage arrives!).
        if (window) {
          const preview = fitConversation({
            messages: [systemMessage, ...conversation.messages.slice(hasSystem ? 1 : 0), userMessage],
            marks: hasSystem ? currentMarks() : { shortened: 0, dropped: 0 },
            window,
            perToken: perTokenInitial,
            toolsChars: sizeOf(offeredTools()),
            who,
            ...(pictures ? { pictures } : {}),
          });
          if (!preview.fits) {
            await v1Extras.closeAll().catch(() => undefined);
            activeAbort = undefined;
            activeOpId = undefined;
            throw Object.assign(
              new Error(
                `This message does not fit ${rawModel}'s window (${windowText(window, who)}, keeping ${reserveText(window.tokens)}; needs ~${preview.tokens.toLocaleString('en-US')} tokens at ${perTokenInitial} chars/token). Nothing was sent.`,
              ),
              { code: 'TOO_LARGE', estimatedTokens: preview.tokens, replyReserve: replyRoom(window.tokens) },
            );
          }
        }

        // Persist user message before HTTP SSE submission.
        if (!hasSystem) {
          conversation.messages.unshift(systemMessage);
          if (conversation.context) {
            conversation.context.shortened = conversation.context.shortened ? conversation.context.shortened + 1 : 0;
            conversation.context.dropped = conversation.context.dropped ? conversation.context.dropped + 1 : 0;
          }
        } else {
          conversation.messages[0] = systemMessage;
        }
        conversation.messages.push(userMessage);
        conversation.turns.push({
          actionId: input.operationId,
          state: 'running',
          at: new Date().toISOString(),
          endpointId: boundRoute.endpointId,
          host: boundRoute.host,
          label: boundRoute.label,
          ...(boundRoute.contextTokens !== undefined ? { contextTokens: boundRoute.contextTokens } : {}),
          ...(boundRoute.windowTokens !== undefined ? { windowTokens: boundRoute.windowTokens } : {}),
        });
        conversation.turns = conversation.turns.slice(-200);
        this.saveConversation(conversation);

        let submitted = false;
        let acknowledged = false;
        let refits = 0;
        let finalText = '';
        let stoppedReason: string | undefined;
        let turnFinishedNormally = false;
        const notesSent = new Set<string>(conversation.context?.mcpNotes ?? []);

        const markTurn = (state: 'finished' | 'interrupted' | 'failed') => {
          if (state !== 'finished') repairTail(conversation.messages);
          const rec = conversation.turns.find((t) => t.actionId === input.operationId);
          if (rec) { rec.state = state; rec.at = new Date().toISOString(); }
          this.saveConversation(conversation);
        };

        try {
          for (let step = 0; ; step++) {
            if (step >= MAX_STEPS) {
              sink.emit({ kind: 'diagnostic', level: 'warn', text: `Stopped after ${MAX_STEPS} tool rounds.` });
              break;
            }

            const perToken = charsPerToken(conversation.context?.measure);
            let fitted = fitConversation({
              messages: conversation.messages,
              marks: currentMarks(),
              window,
              perToken,
              toolsChars: sizeOf(offeredTools()),
              who,
              ...(pictures ? { pictures } : {}),
            });

            // Enable `recall_result` once anything is compacted/shortened/dropped/cut.
            if (!conversation.context?.recall && (fitted.moved || fitted.cut.length > 0 || fitted.leftOut.results > 0 || fitted.leftOut.turns > 0)) {
              conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, recall: true };
              fitted = fitConversation({
                messages: conversation.messages,
                marks: fitted.marks,
                window,
                perToken,
                toolsChars: sizeOf(offeredTools()),
                who,
                ...(pictures ? { pictures } : {}),
              });
            }

            if (fitted.moved) {
              const before = currentMarks();
              conversation.context = { version: 1, ...conversation.context, ...fitted.marks };
              if (fitted.marks.shortened > before.shortened || fitted.marks.dropped > before.dropped) {
                notesSent.clear();
                conversation.context.mcpNotes = undefined;
                sink.emit({ kind: 'compacted', at: new Date().toISOString(), summary: `Compacted local conversation to fit ${window ? windowText(window, who) : 'window'}; recall_result enabled.` });
              }
              this.saveConversation(conversation);
            }

            if (!fitted.fits) {
              throw Object.assign(new Error('Conversation no longer fits the model window after tool results.'), { code: 'TOO_LARGE' });
            }

            const offeredNow = offeredTools();
            const recallOffered = offeredNow.some((t) => (t as { function?: { name?: string } }).function?.name === RECALL_TOOL);

            // Hydrate picture placeholders for vision requests.
            const carried: ChatImageRef[] = [];
            const requestMessages = fitted.pictures.sent
              ? fitted.messages.map((m) => (m.role === 'user' && Array.isArray(m.content)
                ? {
                  ...m,
                  content: m.content.map((part) => {
                    if (part.type !== 'image_url' || !part.image_url.url.startsWith(PICTURE_PART)) return part;
                    const [mi, pj] = part.image_url.url.slice(PICTURE_PART.length).split(':').map(Number);
                    const stored = conversation.messages[mi!];
                    const ref = stored?.role === 'user' ? stored.images?.[pj!] : undefined;
                    let data = ref ? pictureData.get(ref.path) : undefined;
                    if (ref && !data) {
                      const r = readPicture(ref, [...(spec.attachmentRoots ?? []), root, ...(ref.root ? [ref.root] : [])]);
                      if (!('problem' in r)) { data = r.data; pictureData.set(ref.path, data); }
                    }
                    if (!ref || !data) return { type: 'text' as const, text: `[Picture ${ref?.name ?? ''} unavailable]` };
                    carried.push(ref);
                    return { type: 'image_url' as const, image_url: { url: data } };
                  }),
                }
                : m))
              : fitted.messages;

            let chatResult: ChatResult;
            try {
              submitted = true;
              chatResult = await this.httpClient.streamChat(
                endpoint,
                { model: rawModel, messages: requestMessages, tools: offeredNow, ...(config.effort ? { effort: config.effort } : {}) },
                {
                  accepted: () => {
                    if (!acknowledged) {
                      acknowledged = true;
                      sink.acknowledged?.(turnId);
                    }
                  },
                  text: (delta) => {
                    finalText += delta;
                    sink.emit({ kind: 'text', text: delta, delta: true, itemId: `${input.operationId}:m${step}` });
                  },
                },
                controller.signal,
                { ...(this.streamIdleMs ? { idleMs: this.streamIdleMs } : {}) },
              );
            } catch (err) {
              const partial = (err as { partial?: { content: string } }).partial;
              // S2: Single refit on server context-window refusal without looping.
              const over = !controller.signal.aborted && refits === 0 && !partial?.content ? contextRefusal(err) : undefined;
              if (over) {
                refits += 1;
                const at = new Date().toISOString();
                const basis = endpoint.windowTokens ?? modelInfo.context ?? endpoint.contextTokens ?? null;
                const smaller = over.window !== undefined && (!window || over.window < window.tokens);
                if (smaller) {
                  window = { tokens: over.window!, source: 'refused' };
                  conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, window: { tokens: over.window!, source: 'refused', at, basis } };
                } else {
                  const measured = over.promptTokens && over.promptTokens > fitted.tokens ? over.promptTokens : undefined;
                  const nextMeasure = {
                    chars: fitted.chars,
                    tokens: measured ?? Math.ceil(fitted.chars / (perToken * 0.75)),
                    at,
                    source: measured ? ('refusal' as const) : ('lowered' as const),
                  };
                  conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, measure: nextMeasure };
                }
                this.saveConversation(conversation);
                step -= 1;
                continue;
              }
              if (!acknowledged && !finalText && !partial?.content && !controller.signal.aborted && refusedBeforeStream(err)) {
                // The model rejected the first request. Retain its failed action and receipt, but do not
                // replay the rejected instruction as prior context when the person chooses to retry.
                submitted = false;
                if (conversation.messages.at(-1) === userMessage) conversation.messages.pop();
              }
              if (partial?.content) {
                conversation.messages.push({ role: 'assistant', content: partial.content });
                this.saveConversation(conversation);
              }
              throw err;
            }

            refits = 0;

            // Update chars/token ratio from real server `usage.prompt_tokens`.
            if (chatResult.usage) {
              const promptTok = Number((chatResult.usage as { prompt_tokens?: unknown }).prompt_tokens);
              const compTok = Number((chatResult.usage as { completion_tokens?: unknown }).completion_tokens);
              sink.emit({
                kind: 'usage',
                ...(Number.isFinite(promptTok) ? { inputTokens: promptTok } : {}),
                ...(Number.isFinite(compTok) ? { outputTokens: compTok } : {}),
              });
              if (carried.length > 0 && Number.isFinite(promptTok) && promptTok > 0) {
                const learned = learnPictureScale(promptTok, fitted.chars - fitted.pictures.chars, perToken, carried.map((r) => r.allowance));
                if (learned) {
                  conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, pictureScale: { scale: learned, at: new Date().toISOString(), source: 'usage' } };
                }
              } else if (Number.isFinite(promptTok) && promptTok > 0) {
                conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, measure: { chars: fitted.chars, tokens: promptTok, at: new Date().toISOString(), source: 'usage' } };
              }
            }

            this.appendMessage(conversation, {
              role: 'assistant',
              content: chatResult.content || null,
              ...(chatResult.toolCalls.length ? { tool_calls: chatResult.toolCalls } : {}),
            });

            if (!chatResult.toolCalls.length) break;

            // Execute tool calls proposed by the local model.
            const returnedPictures: Array<{ readonly tool: string; readonly refs: ChatImageRef[] }> = [];
            for (const call of chatResult.toolCalls) {
              const name = call.function.name;
              const parsed = toolArgs(call.function.arguments);
              const args = typeof parsed === 'string' ? {} : parsed;
              const writes = isWriteTool(name);

              sink.emit({ kind: 'tool', phase: 'call', callId: call.id, tool: name, args });

              let out: { ok: boolean; text: string; full?: string; error?: string };
              const missingMcpHandler = (srvName: string, tName: string): { ok: false; error: string; text: string } => {
                const msg = `MCP server '${srvName}' has no invoke handler for tool '${tName}'.`;
                return { ok: false, error: msg, text: msg };
              };
              if (typeof parsed === 'string') {
                out = { ok: false, text: `Not run: ${parsed} Call it again with JSON object arguments (recorded under "${UNPARSED}").` };
              } else if (name === RECALL_TOOL) {
                out = recallOffered
                  ? recallResult(conversation.messages, args, recallCap(window, charsPerToken(conversation.context?.measure), MAX_RESULT))
                  : { ok: false, text: `Tool "${RECALL_TOOL}" is not active until earlier context has been shortened or dropped.` };
              } else if (name === STRATA_MCP_LIST && catalogLookup.size > 0) {
                const srvName = String(args.server ?? '');
                const srv = catalogLookup.get(srvName);
                if (!srv) {
                  out = { ok: false, text: `Unknown catalog MCP server '${srvName}'.` };
                } else {
                  const lines = srv.tools.map((t) => `- ${t.name}: ${t.description}`);
                  const includeNotes = srv.notes && !notesSent.has(srv.name);
                  if (includeNotes) {
                    notesSent.add(srv.name);
                    conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, mcpNotes: [...notesSent] };
                  }
                  out = {
                    ok: true,
                    text: [
                      `Tools on MCP server '${srv.name}':`,
                      ...lines,
                      ...(includeNotes ? [`Server notes: ${srv.notes}`] : []),
                    ].join('\n'),
                  };
                }
              } else if (name === STRATA_MCP_DESCRIBE && catalogLookup.size > 0) {
                const srvName = String(args.server ?? '');
                const toolName = String(args.tool ?? '');
                const srv = catalogLookup.get(srvName);
                const tool = srv?.tools.find((t) => t.name === toolName);
                out = tool
                  ? { ok: true, text: JSON.stringify({ server: srvName, tool: tool.name, description: tool.description, inputSchema: tool.inputSchema }) }
                  : { ok: false, text: `Tool '${toolName}' not found on catalog MCP server '${srvName}'.` };
              } else if (name === STRATA_MCP_CALL && catalogLookup.size > 0) {
                const srvName = String(args.server ?? '');
                const toolName = String(args.tool ?? '');
                const toolArgsObj = (args.arguments && typeof args.arguments === 'object' ? args.arguments : {}) as Record<string, unknown>;
                const srv = catalogLookup.get(srvName);
                const tool = srv?.tools.find((t) => t.name === toolName);
                if (!srv || !tool) {
                  out = { ok: false, text: `Tool '${toolName}' not found on catalog MCP server '${srvName}'.` };
                } else if (!tool.readOnly && spec.confinement !== 'trusted') {
                  const decision = await requestApproval(input.operationId, sink, controller.signal, {
                    title: `MCP ${srv.name}: ${tool.name}`,
                    detail: `Run MCP tool ${tool.name} on server ${srv.name}.`,
                    args: toolArgsObj,
                  });
                  if (decision === 'cancel') { stoppedReason = 'Cancelled at MCP approval.'; out = { ok: false, text: 'Cancelled by user.' }; }
                  else if (decision === 'allow-once') out = srv.invoke ? await srv.invoke(tool.name, toolArgsObj) : missingMcpHandler(srv.name, tool.name);
                  else out = { ok: false, text: 'Declined by user.' };
                } else {
                  out = srv.invoke ? await srv.invoke(tool.name, toolArgsObj) : missingMcpHandler(srv.name, tool.name);
                }
              } else if (mcpLookup.has(name)) {
                const entry = mcpLookup.get(name)!;
                if (!entry.tool.readOnly && spec.confinement !== 'trusted') {
                  const decision = await requestApproval(input.operationId, sink, controller.signal, {
                    title: `MCP ${entry.server.name}: ${entry.tool.name}`,
                    detail: `Run MCP tool ${entry.tool.name} on server ${entry.server.name}.`,
                    args,
                  });
                  if (decision === 'cancel') { stoppedReason = 'Cancelled at MCP approval.'; out = { ok: false, text: 'Cancelled by user.' }; }
                  else if (decision === 'allow-once') out = entry.server.invoke ? await entry.server.invoke(entry.tool.name, args) : missingMcpHandler(entry.server.name, entry.tool.name);
                  else out = { ok: false, text: 'Declined by user.' };
                } else {
                  out = entry.server.invoke ? await entry.server.invoke(entry.tool.name, args) : missingMcpHandler(entry.server.name, entry.tool.name);
                }
              } else if (name === STRATA_COMMAND_TOOL && allowCustomShell && this.runShellCommand) {
                const cmd = String(args.command ?? '');
                const runCustomCmd = async () => {
                  activeCommandCount += 1;
                  try {
                    return await this.runShellCommand!(cmd, root, controller.signal);
                  } finally {
                    activeCommandCount = Math.max(0, activeCommandCount - 1);
                  }
                };
                if (spec.confinement !== 'trusted') {
                  const decision = await requestApproval(input.operationId, sink, controller.signal, {
                    title: 'Run shell command',
                    detail: `Run command in ${root}: ${cmd.slice(0, 200)}`,
                    args,
                  });
                  if (decision === 'cancel') { stoppedReason = 'Cancelled at command approval.'; out = { ok: false, text: 'Cancelled by user.' }; }
                  else if (decision === 'allow-once') out = await runCustomCmd();
                  else out = { ok: false, text: 'Declined by user.' };
                } else {
                  out = await runCustomCmd();
                }
              } else if (v1Extras.handles(name)) {
                const isCmd = name === STRATA_COMMAND_TOOL;
                if (isCmd) activeCommandCount += 1;
                try {
                  const r = await v1Extras.call(name, args, {
                    callId: call.id,
                    nativeTurnId: turnId,
                    root,
                    resultId: `r${conversation.messages.filter((m) => m.role === 'tool').length + 1}`,
                  });
                  if (r.cancel) stoppedReason = 'Cancelled at tool approval.';
                  out = r;
                } finally {
                  if (isCmd) activeCommandCount = Math.max(0, activeCommandCount - 1);
                }
              } else if (hostToolNames.has(name)) {
                if (!sink.invokeHostTool) {
                  const msg = `No handler registered for host tool '${name}'.`;
                  out = { ok: false, error: msg, text: msg };
                } else {
                  const hostRes = await sink.invokeHostTool({ callId: call.id, toolName: name, input: args, nativeTurnId: turnId });
                  out = { ok: hostRes.success, text: hostRes.text };
                  if (hostRes.pictures?.length && sight?.takes) {
                    const picRefs = hostRes.pictures.map((p) => {
                      const key = `tool-picture:${call.id}:${p.name}`;
                      pictureData.set(key, `data:${p.mimeType};base64,${p.data}`);
                      return { path: key, type: p.mimeType, name: p.name, bytes: p.bytes, allowance: pictureAllowance(p.width, p.height) };
                    });
                    returnedPictures.push({ tool: name, refs: picRefs });
                  }
                }
              } else if (isLocalTool(name)) {
                const toolCtx = {
                  root,
                  write,
                  ...(openFiles ? { open: true } : {}),
                  protectedRoots: spec.protectedRoots ? [...spec.protectedRoots] : undefined,
                  ...(readableLocations.length ? { reads: readableLocations } : {}),
                  ...(writableLocations.length ? { writes: writableLocations } : {}),
                  ...(turnVaultWriter ? { vault: turnVaultWriter } : {}),
                };
                if (writes && write && ask) {
                  const decision = await requestApproval(input.operationId, sink, controller.signal, {
                    title: `${name === 'write_file' ? 'Write' : 'Edit'} ${String(args.path ?? '')}?`,
                    detail: `${name} in ${root}`,
                    args,
                  });
                  if (decision === 'cancel') { stoppedReason = 'Cancelled at file approval.'; out = { ok: false, text: 'Cancelled by user.' }; }
                  else if (decision === 'allow-once') out = await runLocalToolAsync(toolCtx, name, args);
                  else out = { ok: false, text: 'User declined this file change.' };
                } else {
                  out = await runLocalToolAsync(toolCtx, name, args);
                }
              } else {
                const msg = `Tool '${name}' is not available in this session.`;
                out = { ok: false, error: msg, text: msg };
              }

              sink.emit({ kind: 'tool', phase: 'result', callId: call.id, tool: name, success: out.ok, text: out.text.slice(0, 2000) });
              this.appendMessage(conversation, {
                role: 'tool',
                tool_call_id: call.id,
                content: boundedResult(out.text),
                ...(out.full ? { full: out.full } : {}),
              });
              if (out.full) {
                conversation.context = { version: 1, shortened: 0, dropped: 0, ...conversation.context, recall: true };
              }
              if (stoppedReason) break;
            }

            for (const p of returnedPictures) {
              this.appendMessage(conversation, {
                role: 'user',
                content: `Pictures returned by ${p.tool}: ${p.refs.map((r) => r.name).join(', ')}`,
                images: p.refs,
                tool: p.tool,
              });
            }

            if (stoppedReason || controller.signal.aborted) break;
          }

          if (stoppedReason || controller.signal.aborted) {
            markTurn('interrupted');
            await v1Extras.closeAll().catch(() => undefined);
            const stillRunning = activeCommandCount > 0;
            return {
              operationId: input.operationId,
              state: 'interrupted',
              nativeTurnId: turnId,
              ...(finalText ? { text: finalText } : {}),
              error: stoppedReason ?? 'Stopped.',
              executionEnded: !stillRunning,
              resourceState: stillRunning ? 'release_unconfirmed' : 'resources_released',
            };
          }

          turnFinishedNormally = true;
          markTurn('finished');
          await v1Extras.closeAll({ generation: turnGen }).catch(() => undefined);
          return {
            operationId: input.operationId,
            state: 'finished',
            nativeTurnId: turnId,
            text: finalText,
            executionEnded: true,
            resourceState: 'resources_released',
          };
        } catch (err) {
          const aborted = controller.signal.aborted;
          await v1Extras.closeAll().catch(() => undefined);
          markTurn(aborted ? 'interrupted' : 'failed');
          const signal = aborted ? undefined : signalOf(err);
          if (signal) sink.emit({ kind: 'limit_signal', signal });
          // Post-write failure settles honestly as `unknown` (`executionEnded: false`, `release_unconfirmed`)!
          if (!aborted && submitted) {
            return {
              operationId: input.operationId,
              state: 'unknown',
              nativeTurnId: turnId,
              ...(finalText ? { text: finalText } : {}),
              error: (err as Error).message,
              ...(signal ? { signal } : {}),
              executionEnded: false,
              resourceState: 'release_unconfirmed',
            };
          }
          const stillRunning = activeCommandCount > 0;
          return {
            operationId: input.operationId,
            state: aborted ? 'interrupted' : 'failed',
            nativeTurnId: turnId,
            ...(finalText ? { text: finalText } : {}),
            error: (err as Error).message,
            ...(signal ? { signal } : {}),
            executionEnded: !stillRunning,
            resourceState: stillRunning ? 'release_unconfirmed' : 'resources_released',
          };
        } finally {
          if (!turnFinishedNormally) {
            await v1Extras.closeAll().catch(() => undefined);
          }
          activeAbort = undefined;
          activeOpId = undefined;
        }
      },

      async cancelTurn(operationId: string): Promise<CancelTurnResult> {
        if (!activeAbort || activeOpId !== operationId) {
          return {
            cancelled: false,
            cooperative: true,
            executionEnded: false,
            resourcesReleased: false,
            detail: `Unknown or inactive Local · Strata operation '${operationId}'; resource release unconfirmed (release_unconfirmed).`,
          };
        }
        activeAbort.abort();
        for (const pending of [...pendingApprovals.values()]) {
          pending.abort();
        }
        pendingApprovals.clear();
        if (activeCommandCount > 0) {
          return {
            cancelled: true,
            cooperative: true,
            executionEnded: false,
            resourcesReleased: false,
            detail: 'Local · Strata abort signalled while a command subprocess may still be running (release_unconfirmed).',
          };
        }
        return {
          cancelled: true,
          cooperative: true,
          executionEnded: true,
          resourcesReleased: true,
          detail: 'Local · Strata HTTP SSE stream aborted cooperatively.',
        };
      },

      respondControl: respondControlForSession,

      close: async (): Promise<void> => {
        closed = true;
        activeAbort?.abort();
        for (const pending of [...pendingApprovals.values()]) {
          pending.abort();
        }
        pendingApprovals.clear();
        this.sessions.delete(spec.sessionId);
      },
    };

    this.sessions.set(spec.sessionId, { session, respondControl: respondControlForSession });
    return session;
  }

  async dispose(): Promise<void> {
    const all = [...this.sessions.values()];
    this.sessions.clear();
    for (const entry of all) {
      await entry.session.close('Driver disposed').catch(() => undefined);
    }
  }
}

export function createLocalStrataDriver(options: LocalStrataDriverOptions): LocalStrataDriver {
  return new LocalStrataDriver(options);
}
