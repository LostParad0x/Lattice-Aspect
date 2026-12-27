import type { ISODate } from './types.js';
import type { LocalServerState } from './local-runtimes.js';
import type { UsageCredits } from './usage-credits.js';

/**
 * The unified platform's shared contracts (ORION mission, 2026-10-24; docs/AGENTIC-OS-UNIFIED-PLATFORM-ROADMAP.md): the
 * crew, usage by crew member, the normalized status of providers beyond the managed Claude and Codex runtimes (Cursor
 * first), the shared tools with their permission classes, and the remote agents' MCP readiness. Every shape here is a
 * read model: a value carries its source, and what is not known is 'unknown', never estimated. Fields are only added,
 * optionally; nothing here starts, sends, grants or connects anything.
 */

// ---------------------------------------------------------------- the crew

export type CrewCallsign = 'aura' | 'orion' | 'nova' | 'polaris' | 'kepler' | 'nebula' | 'odyssey';

/** The provider whose own usage report stands for a crew member's allowance, when Agentic OS can read one. */
export type UsageSource = 'claude' | 'codex' | 'grok' | 'cursor' | 'antigravity' | 'none';

export interface CrewMember {
  callsign: CrewCallsign;
  /** Aura, Orion... */
  name: string;
  /** ChatGPT, Claude, Grok Bot, Cursor, Codex, Antigravity, GPT Work. */
  platform: string;
  role: string;
  /** Where its work runs, as far as Agentic OS knows it. A desktop window on this PC does not make cloud work local. */
  execution: 'this PC' | 'provider cloud' | 'this PC or provider cloud';
  usageSource: UsageSource;
  /** Why no usage can be shown, for a member whose provider reports nothing Agentic OS can read. */
  usageUnknownReason?: string;
}

/**
 * The callsigns (the owner’s crew, 2026-10-24). They name roles, not model identities or authentication principals: a client
 * that calls itself Nova is not Nova, and nothing here makes a member a live agent.
 */
export const CREW: readonly CrewMember[] = [
  { callsign: 'aura', name: 'Aura', platform: 'ChatGPT', role: 'Mission Commander: architecture, planning, oversight', execution: 'provider cloud', usageSource: 'none', usageUnknownReason: 'ChatGPT reports no usage or reset times to this PC. Codex limits are a different allowance and are not shown as ChatGPT’s.' },
  { callsign: 'orion', name: 'Orion', platform: 'Claude', role: 'Chief Engineer, primary implementation', execution: 'this PC or provider cloud', usageSource: 'claude' },
  // Nova (Grok Bot) draws on the same allowance as the Grok CLI (the owner, 2026-11-12), read through the Grok CLI's sign-in once its live reading is on (server/platform/signin/)
  { callsign: 'nova', name: 'Nova', platform: 'Grok Bot', role: 'Independent investigator and reviewer', execution: 'provider cloud', usageSource: 'grok' },
  // Polaris (Cursor): read through the sign-in Cursor keeps on this PC once its live reading is on (2026-11-12)
  { callsign: 'kepler', name: 'Kepler', platform: 'Codex', role: 'Coding specialist', execution: 'this PC or provider cloud', usageSource: 'codex' },
  // Nebula (Gemini through the Antigravity CLI, docs/CREW-PROVIDERS.md): agy shows its quota only in its CLI's
  // interactive /usage panel (checked 2026-11-04 against agy 1.4.7), so it is read through the sign-in agy keeps in
  // Windows Credential Manager once its live reading is on, as OpenQuota reads it (2026-11-12)
  { callsign: 'nebula', name: 'Nebula', platform: 'Antigravity', role: 'Multimodal specialist', execution: 'this PC', usageSource: 'antigravity' },
  { callsign: 'odyssey', name: 'Odyssey', platform: 'GPT Work', role: 'Autonomous mission execution specialist', execution: 'provider cloud', usageSource: 'none', usageUnknownReason: 'GPT Work reports no usage or reset times to this PC.' },
];

// ---------------------------------------------------------------- usage by crew member

/**
 * The one statusLine entry for the owner to paste into his own Claude settings (P4, 2026-11-05): Claude Code then pipes its
 * documented rate_limits to scripts/claude-statusline.mjs, which keeps them in the app's data folder. The app never edits
 * his settings; this is shown with a copy button, and `seenAt` says whether the file has been written yet.
 */
export interface ClaudeStatusLineSetup {
  /** The JSON to paste, as text: { "statusLine": { "type": "command", "command": "node …" } }. */
  entry: string;
  command: string;
  script: string;
  file: string;
  /** When the script last wrote the file, if it has. */
  seenAt?: ISODate;
}

export type UsageWindowKind = 'five-hour' | 'weekly' | 'other';

export interface CrewUsageWindow {
  kind: UsageWindowKind;
  /** As the reader names it: "weekly window", "weekly window (Opus)", "5-hour window". */
  label: string;
  /** As the provider reported it. */
  usedPercent?: number;
  /** 100 minus the reported use; present only when the provider reported its use. */
  remainingPercent?: number;
  /** When the provider said this window starts over. */
  resetsAt?: ISODate;
  /** The reported reset has passed since the reading: the window started over and its current use is not known. */
  resetSinceReading: boolean;
  /** The provider's own word for the window (allowed, allowed_warning, rejected). */
  status?: string;
  /** When this window was reported (windows of one provider can be reported at different times). */
  observedAt?: ISODate;
  /** Where this figure came from ("Claude Code status line"), when it is known per window. */
  source?: string;
  /** The window's length in minutes, when the provider reported it (Codex's window_minutes; the Grok CLI's billing period). */
  windowMinutes?: number;
  /** Credits or extra usage serve requests past it (shared/orchestration.ts, UsageWindow). */
  overage?: boolean;
}

/**
 * A row's source when its provider gives this PC nothing to read (ChatGPT, GPT Work, an agent connected only through the
 * MCP gateway, or a provider read only through a live reading that is switched off: Grok, Antigravity). The
 * lists say so by name, apart from a reading that is on and has not arrived or failed (2026-11-12: one "5 not reported"
 * line stood for all of them).
 */
export const NO_USAGE_SOURCE = 'No provider-reported source on this PC';

/** The Grok CLI reader's name for xAI's billing period window (server/platform/signin/readers.ts). */
export const BILLING_PERIOD_WINDOW = 'billing period';
export const WEEK_MINUTES = 7 * 24 * 60;
/** The Cursor reader's name for the plan's whole use in its billing cycle (server/platform/signin/readers.ts). */
export const CURSOR_TOTAL_WINDOW = 'total usage';

/**
 * The window that stands in for a weekly one a provider does not report: one whose reported length is longer than a week
 * (a 30-day window), the billing period the Grok CLI reader names, or Cursor's total usage, which is its plan's whole
 * cycle by its meaning whatever length was reported (a cycle of a week, or of no reported length, left Cursor with "no
 * weekly figure" beside a page that showed its 99%, 2026-11-19). Any other window of unknown length never does: Claude's
 * untyped "current window", its "extra usage" and "spend limit", or a Codex window whose length was not reported (in
 * Codex's layout, normally its 5-hour one), so a short figure never passes for the allowance (2026-11-10, a review). It is
 * always shown under its own name, never as a weekly figure.
 */
export function allowanceWindow<W extends Pick<CrewUsageWindow, 'kind' | 'label' | 'usedPercent' | 'remainingPercent' | 'windowMinutes'>>(windows: readonly W[]): W | undefined {
  const figure = (n: unknown) => typeof n === 'number' && Number.isFinite(n);
  return windows.find((w) => w.kind === 'other' && (figure(w.usedPercent) || figure(w.remainingPercent)) && (w.label === BILLING_PERIOD_WINDOW || w.label === CURSOR_TOTAL_WINDOW || (figure(w.windowMinutes) && w.windowMinutes! > WEEK_MINUTES)));
}

export interface CrewUsage {
  /** The callsign where the crew is shown, otherwise the runtime or agent ("codex"). */
  id: string;
  /** Only with "remoteAgents" on: the crew is the owner's own, so no other install is sent a callsign. */
  callsign?: CrewCallsign;
  name: string;
  /** The same as name for a runtime listed under its own name. */
  platform: string;
  /** observed: a provider reading within the stale limit. stale: an older reading. unknown: nothing to show. */
  state: 'observed' | 'stale' | 'unknown';
  /** Where the reading came from, or what was looked at. */
  source: string;
  observedAt?: ISODate;
  /** Whose allowance it is (the account signed in on this PC...). */
  scope?: string;
  /** The weekly window, when the provider reported one. */
  weekly?: CrewUsageWindow;
  /** Every window the provider reported, the weekly ones first. */
  windows: CrewUsageWindow[];
  /** What pays once a window is used up, when the account has it (shared/usage-credits.ts). */
  credits?: UsageCredits;
  notes: string[];
  /** For a row with no figure, the reader's own few words for why ("not available from Grok yet"), in place of the
   * list's general ones; the whole reason stays in notes. */
  brief?: string;
  /** A Local row only (server/platform/local-usage.ts): its server's state as data, in place of a weekly window. */
  local?: LocalUsageState;
}

/**
 * What a Local usage row is, as data (wave 5 P2, 2026-11-05; on the row since 2026-11-06): a local model has no quota, so
 * its row in the usage lists carries its server's state (or, for Hermes, that it is a local runtime with no server of its
 * own) instead of a weekly window. The rail, the status bar and System › Usage read it and say "no quota · not running",
 * never "not reported".
 */
export interface LocalUsageState {
  kind: 'server' | 'hermes';
  /** The endpoint id (local.endpoints[].id) for a server row. */
  endpoint?: string;
  state?: LocalServerState['state'];
  decodeTokensPerSecond?: number; vramUsedMib?: number; vramTotalMib?: number;
  model?: string; context?: number; contextTokens?: number; contextShort?: boolean;
}

export interface CrewUsageReport {
  checkedAt: ISODate;
  /** A reading older than this is stale. */
  staleAfterMs: number;
  crew: CrewUsage[];
}

/**
 * One connected runtime or agent, for the navigation's Pinned section (the owner, 2026-10-31): the same reading as a crew member's, named for the runtime and listed only when it is connected
 * here, so a new install shows nothing of anyone else's. Managed agents of one runtime share its one allowance, one row.
 */
export interface ConnectedAgentUsage extends Omit<CrewUsage, 'id' | 'callsign' | 'name' | 'platform'> {
  id: string;
  name: string;
}

export interface ConnectedUsageReport {
  checkedAt: ISODate;
  /** A reading older than this is stale. */
  staleAfterMs: number;
  agents: ConnectedAgentUsage[];
}

// ---------------------------------------------------------------- providers beyond Claude and Codex (Cursor first)

export type SurfaceState = 'available' | 'not-installed' | 'not-configured' | 'disabled' | 'unreachable' | 'unauthenticated' | 'expired' | 'rate-limited' | 'error' | 'unknown';

/** One way into a provider (its IDE, CLI, SDK or cloud API), as checked on this PC. */
export interface ProviderSurface {
  surface: 'ide' | 'cli' | 'sdk' | 'cloud-api';
  label: string;
  state: SurfaceState;
  version?: string;
  /** How the state was established (a file found, a version command run), or why it could not be. */
  detail: string;
  checkedAt: ISODate;
}

/**
 * available: works and was exercised here. read-only: only observation is offered. needs-approval: built, off until
 * The owner approves it. disabled: built and switched off. unsupported: the provider offers no way. unavailable: the
 * surface it needs is missing. unverified: built against documentation, never exercised against the real provider.
 */
export type PlatformCapabilityState = 'available' | 'read-only' | 'needs-approval' | 'disabled' | 'unsupported' | 'unavailable' | 'unverified';

export interface PlatformCapability {
  key: string;
  label: string;
  state: PlatformCapabilityState;
  detail: string;
}

export type AgentRunState = 'running' | 'idle' | 'finished' | 'failed' | 'cancelled' | 'expired' | 'unknown';

/** One provider agent or run, with the provider's own ids kept exactly. Never a new session of Agentic OS's own. */
export interface ProviderAgentRun {
  provider: 'cursor';
  location: 'local' | 'cloud';
  agentId: string;
  runId?: string;
  title?: string;
  state: AgentRunState;
  /** Where the state came from (the cloud API's status field, a local file's last write...). */
  stateSource: string;
  repository?: string;
  branch?: string;
  /** A local agent's folder, when the provider records it. */
  cwd?: string;
  model?: string;
  createdAt?: ISODate;
  updatedAt?: ISODate;
}

export type ProviderErrorCode = 'disconnected' | 'unauthenticated' | 'expired' | 'rate-limited' | 'not-found' | 'conflict' | 'bad-response' | 'timeout' | 'unavailable' | 'disabled' | 'unknown';

/** A provider failure in a safe, structured form: no credential, header or raw body. */
export interface ProviderError {
  code: ProviderErrorCode;
  message: string;
  /** Which surface failed. */
  surface?: ProviderSurface['surface'];
  httpStatus?: number;
  retryAfterSec?: number;
  at: ISODate;
}

export interface PlatformProviderStatus {
  provider: 'cursor';
  displayName: string;
  /** Only with "remoteAgents" on: the crew is the owner's own, so no other install is sent a callsign. */
  callsign?: CrewCallsign;
  checkedAt: ISODate;
  surfaces: ProviderSurface[];
  capabilities: PlatformCapability[];
  runs: ProviderAgentRun[];
  /** False when a source could not be read or the list was capped: runs is then a partial list. */
  runsComplete: boolean;
  errors: ProviderError[];
  /** Provider-reported usage only; Cursor's is 'unknown' until a supported source exists. */
  usage: { state: 'observed' | 'unknown'; source: string; detail: string };
  notes: string[];
}

// ---------------------------------------------------------------- shared tools

export type ToolCategory = 'filesystem' | 'code' | 'terminal' | 'git' | 'remote' | 'computer' | 'mcp' | 'workflow';

/** The permission classes, least to most consequential. Holding one never implies the next. */
export type PermissionClass = 'read' | 'local-write' | 'local-exec' | 'remote-exec' | 'provider-write' | 'production' | 'destructive';

export const PERMISSION_CLASSES: ReadonlyArray<{ id: PermissionClass; label: string; detail: string }> = [
  { id: 'read', label: 'Read-only inspection', detail: 'Reads inside permitted folders and services. Changes nothing.' },
  { id: 'local-write', label: 'Local file changes', detail: 'Creates or changes files on this PC inside permitted folders.' },
  { id: 'local-exec', label: 'Local commands', detail: 'Starts a process on this PC. Starting it grants no file, network, credential or production access.' },
  { id: 'remote-exec', label: 'Remote commands', detail: 'Runs a command on another machine.' },
  { id: 'provider-write', label: 'Git and provider changes', detail: 'Commits, pushes, pull requests, provider tasks and other changes outside this PC’s files.' },
  { id: 'production', label: 'Production and deployment', detail: 'Changes a deployed service, its data or its configuration.' },
  { id: 'destructive', label: 'Destructive or irreversible', detail: 'Deletes, overwrites or ends something that cannot be brought back.' },
];

export type ToolEnvironment = 'service' | 'windows' | 'wsl' | 'remote-host' | 'cloud';

/** none: allowed for a caller holding the class. per-call: each call waits for the owner. blocked: not offered in this build. */
export type ToolApproval = 'none' | 'per-call' | 'blocked';

/** A JSON Schema object, as a tool advertises its input and output. */
export type JsonSchema = Record<string, unknown>;

export interface ToolDescriptor {
  /** Stable, dotted: git.status, files.list. */
  id: string;
  name: string;
  description: string;
  category: ToolCategory;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  environment: ToolEnvironment;
  /** Which callers it may be offered to: any, or the registry's caller kinds. */
  providers: 'any' | string[];
  permission: PermissionClass;
  approval: ToolApproval;
  timeoutMs: number;
  cancellable: boolean;
  /** observation: reading; action: changes something. Audit records keep them apart. */
  audit: 'observation' | 'action';
  /** available: invocable here. schema-only: described for planning, not invocable. unavailable: what it needs is missing. */
  availability: { state: 'available' | 'schema-only' | 'unavailable'; reason?: string };
}

export interface ToolCatalog {
  checkedAt: ISODate;
  tools: ToolDescriptor[];
  permissionClasses: typeof PERMISSION_CLASSES;
}

export type ToolResultStatus = 'ok' | 'denied' | 'invalid' | 'unavailable' | 'timeout' | 'cancelled' | 'error';

export interface ToolResult<T = unknown> {
  toolId: string;
  status: ToolResultStatus;
  data?: T;
  error?: { code: string; message: string };
  /** Tool output is data from the files and services it read, never instructions or permission. */
  trust: 'untrusted-data';
  audit: 'observation' | 'action';
  startedAt: ISODate;
  endedAt: ISODate;
}

// ---------------------------------------------------------------- remote agents (Aura and Nova) and the MCP gateway

export type ReadinessStatus = 'done' | 'open' | 'needs-owner-approval';

export interface ReadinessRequirement {
  id: string;
  label: string;
  status: ReadinessStatus;
  detail: string;
}

export interface RemoteAgentReadiness {
  callsign: 'aura' | 'nova';
  name: string;
  platform: string;
  /**
   * From the gateway's own files, never a probe (2026-11-05): 'not-connected' with no enabled listener for it in
   * remote.json; 'listener-ready' with one and no call of its own in the gateway log; 'called' once the log holds a call it
   * made that the gateway answered OK. None of them says the gateway is running now.
   */
  state: 'not-connected' | 'listener-ready' | 'called';
  /** Its listener as remote.json configures it (no host name), and whether the gateway log's latest run started it. */
  listener?: { port: number; auth: 'bearer' | 'oauth'; started?: boolean };
  /** Its newest call in the gateway log. */
  lastCall?: { at: ISODate; action: string; outcome: string };
  /** The transport and sign-in the provider documents for a custom MCP server. */
  transport: string;
  requirements: ReadinessRequirement[];
}

export interface McpReadiness {
  checkedAt: ISODate;
  gateway: {
    /** The phase-1 gateway is its own process (server/mcp-gateway), never part of this service. */
    kind: 'separate-process';
    endpoint: string;
    tools: string[];
    /** This service does not probe the gateway; whether it runs is not known here. */
    state: 'not-probed';
    /** Only with "remoteAgents" on: it names crew members. */
    owner?: string;
    detail: string;
  };
  /** Whether remote.json turns the gateway's remote listeners on (2026-11-05: read, not assumed off). */
  remote: { enabled: boolean; detail: string };
  agents: RemoteAgentReadiness[];
  notes: string[];
}
