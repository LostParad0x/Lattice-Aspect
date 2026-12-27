import { APP_ACTION_TYPE } from '../../../shared/components-app-action.js';
import fs from 'node:fs';
import os from 'node:os';
import { diagnosticPrivacy } from '../../../shared/diagnostic-privacy.js';
import { NO_REPLY_RUNNING } from '../../../shared/no-reply.js';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { sha256Buffer } from '../../lib/hash.js';
import { sniffImage } from '../../lib/image-sniff.js';
import type { AgentSummary, AgentTranscriptPage, AgentTurn } from '../../../shared/types.js';
import { V3_USAGE_TEXT } from '../../../shared/usage-tokens.js';
import type { Backend, ContextManifest, ContextRef, CustodyRecord, EffectivePolicy, ExecutionState, HeldBy, KeptProcess, ManagedAction, ManagedConfig, ManagedEvent, ManagedSession, ManagedSnapshot, PendingRequest, RequestParts, RuntimeAnswer, RuntimeCatalog, RuntimeSetupStep, RuntimeModel, RuntimeStage, RepositoryEvidence } from '../../../shared/unified.js';
import { DEFAULTS_CLI, type CliDefaults } from '../../../shared/cli-defaults.js';
import { retryableHold } from '../../../shared/unified.js';
import { limitRuntime, recognizeLimit, type CarryOnRecord, type ExhaustedReading, type LimitFinding, type TurnSignal } from '../../../shared/limits.js';
import { claudeAppLink, codexAppLink } from '../../../shared/app-links.js';
import type { AppConfig } from '../../config.js';
import type { Store } from '../../store.js';
import type { ProviderRegistry } from '../../providers/index.js';
import type { OrchestrationStore } from '../../orchestration/store.js';
import type { FileService } from '../../files/service.js';
import type { NotesStore } from '../../notes/store.js';
import type { HostTools, McpWait, RuntimeAdapter, RuntimeControl, RuntimeHandle, RuntimeNetwork, RuntimeSink, RuntimeSpec, ToolBridge } from './contract.js';
import type { VersionReport } from './runtime-versions.js';
import { TOOL_BRIDGE_NAME, bridgePerTurn, codexBridgeTools, takesToolBridge, type TurnToolRegistry } from './turn-tools.js';
import { isPack, packReference, type PackReader } from './context-pack.js';
import { appToolsAsk, appToolsChannel } from '../../../shared/runtime-contract.js';
import { FULL_EVERY, historySeen, leanHash } from '../../orchestration/lean.js';
import { TURN_TOOLS_TOKEN_ENV, TURN_TOOLS_URL_ENV } from './tools-bridge.js';
import type { NetworkGrants, TurnScope } from './network-grants.js';
import type { SessionNetwork } from '../../../shared/network.js';
import { runtimeLabel } from '../../../shared/identity.js';
import { RuntimeNotStarted, starterLine } from './contract.js';
import type { Release } from '../../orchestration/fair-slots.js';
import type { TurnHooks } from '../runner.js';
import { sha256, canonical, transition } from '../../orchestration/dispatch.js';
import { writeDurable } from '../../orchestration/store.js';
import { coded } from '../../lib/http.js';
import { isInside, realpathLenient } from '../../lib/paths.js';
import { sourceCheckoutRoot } from '../../lib/source-checkout.js';
import { redactSecrets } from '../redact.js';
import { RECORD_TEXT_MAX, recordText } from './record-text.js';
import { CodexManagedAdapter } from './codex.js';
import { AGENT_TOOL_GRANTS, CLAUDE_PROVEN_LIVE, TOOL_GRANTS, type ToolBackendStatus } from '../../../shared/tools.js';
import { ClaudeManagedAdapter } from './claude.js';
import { claudeUserSkillNames } from './claude-customizations.js';
import { findTranscript, SESSION_ID_RE } from '../transcripts.js';
import { bundledClaudeBinary, CLAUDE_INSTALL_STEPS, claudeRoute, claudeSdkBuild, claudeSubscriptionProfile, selectClaudeBinary, selectedClaudeChooserRoute, toClaudeBinarySpec } from './claude-preflight.js';
import { directNativeBinaryProblem, resolveBinary, type ResolvedBinary } from '../../providers/common.js';
import { codexRoute } from './codex-policy.js';
import { subscriptionProfile } from './codex-profile.js';
import { contextBridgeEnvironment, runtimeEnvironment } from './runtime-environment.js';
import { prepareContext } from './context.js';
import { treeEvidence, recordedEvidence, writerRootEvidence, type EvidenceOptions } from '../../lib/evidence.js';
import { gitMissingReason } from '../../lib/git-safety.js';
import { DEV_TOOLS, ROLE_POLICY, accessCompatibility, accessContractFor, codexRunsTrusted, editingTools, effectiveAccess, effectiveApprovals, effectiveNetwork, mcpEvery, runsTrusted, mcpLabels, mcpLevels, mcpProblem, normalDomain, permissionProblem, widens, type AccessAvailability, type McpServerInfo } from '../../../shared/access.js';
import { claudeMcpDefinitions, discoverMcp, grokMcpServers, mcpSources, ownerMcpDefinitions, type McpSources, type UserMcpDefinition } from './mcp-servers.js';
import { reachLine, unreachable, type McpReachTarget, type McpUnreachable, type TurnReach } from './mcp-reach.js';
import { SourceKeyIndex, sourceKey } from './source-keys.js';
import type { DesktopBridge } from './desktop-bridge.js';
import type { AttachmentStore } from '../../attachments/store.js';
import { claudeAttachmentReader } from '../../attachments/claude-reader.js';
import type { HostTool } from './host-tools.js';
import { ATTACHMENT_LIMITS, attachmentsUnsupported, withAttachmentBlock, type AttachmentKind, type AttachmentRecord } from '../../../shared/attachments.js';
import type { PauseGate } from '../../../shared/pause.js';
import { mcpConnectionId, type OwnerPrincipal } from '../../../shared/trust.js';
import type { TrustService } from '../../trust/service.js';
import type { DirectVaultWrites } from '../../vault/direct-writes.js';
import type { TokenUsage } from '../../platform/usage-tokens.js';
import {
  ProviderV3Facade,
  type ProviderV3RoutingMode,
} from '../../providers/v3/facade.js';
import {
  AcpDriver,
  AntigravityPerTurnDriver,
  ClaudeV3Driver,
  CodexV3Driver,
  SendLedger,
  acknowledgeCorruptLedgerAlert,
  readCorruptLedgerAlert,
  registerDefaultV3Drivers,
  type AcknowledgeCorruptLedgerResult,
  type ConfinementMode,
  type LedgerEntry,
  type LocalSubBackend,
  type OpenCodeKeptSiblingsHandoff,
  type ProviderControlRequest,
  type ProviderId,
  type ProviderTurnEvent,
  type SendLedgerCorruptAlert,
  type SessionBackgroundShellHandoff,
  type SessionOpenSpec,
  type SessionTranscriptRestoreSpec,
  type TurnSourceOrigin,
} from '../../providers/v3/index.js';
import { isTestProviderV3Enabled } from '../../native-hosts/flags.js';
import { DEFAULT_HOST_ORPHAN_GRACE_MS } from '../../runtime-host/host-descriptor.js';
import {
  consumeTurnBridgeTokens,
  removeTurnBridgeTokens,
  writeTurnBridgeTokens,
  type PersistedTurnBridgeTokenEntry,
} from '../../runtime-host/tool-receipts.js';

/** ManagedAction stamped with `handledBy: 'provider-v3'` ONLY when ProviderV3Facade + a V3 driver genuinely executed the turn. */
export type ProviderV3StampedAction = ManagedAction & { handledBy?: 'provider-v3' };

/** Filesystem access modes, development tools and the unified permissions (2026-10-11) a runtime can be configured with
 * here (shared/access.ts): development tools exist only for Codex Project Restricted (contract 2); every other choice is
 * checked against what the runtime can enforce on this PC (permissionProblem), never accepted as merely requested. */
function accessAllowed(provider: Backend, config: ManagedConfig, availability?: AccessAvailability) {
  if (config.access !== undefined && config.access !== 'standard' && config.access !== 'restricted') throw coded('Choose an access setting from the list.', 'BAD_REQUEST');
  if (config.tools !== undefined && (!Array.isArray(config.tools) || config.tools.length > DEV_TOOLS.length || new Set(config.tools).size !== config.tools.length || config.tools.some(t => !DEV_TOOLS.includes(t)))) throw coded('Choose each development tool once from the list.', 'BAD_REQUEST');
  if (config.tools?.length && (provider !== 'codex' || config.access !== 'restricted')) throw coded('You can add development tools only for Codex in Project Restricted.', 'BAD_REQUEST');
  const problem = permissionProblem(provider, config, availability) ?? (provider === 'antigravity' ? nebulaConfigProblem(config) : provider === 'local' ? localConfigProblem(config) : undefined);
  if (problem) throw coded(problem, 'UNSUPPORTED');
}
/** A configuration chosen in this build records the lowest access contract that can honour it (shared/access.ts): 3 only
 * when it uses the unified permissions, 4 only when it names MCP servers, so everything else stays runnable by the
 * earlier builds a rollback restores.
 * Destinations are stored normalized and sorted; a role sets the matching write policy. */
function stamped(config: ManagedConfig, provider?: Backend): ManagedConfig {
  const rest: ManagedConfig = { ...config }; delete rest.accessContract; delete rest.tools;
  if (rest.domains) { const d = rest.domains.map(normalDomain); if (d.some(x => !x)) throw coded('Enter a site name like docs.example.com or *.example.com. Leave out https:// and anything after the site name.', 'BAD_REQUEST'); rest.domains = [...new Set(d as string[])].sort(); if (!rest.domains.length) delete rest.domains; }
  if (rest.locations && !rest.locations.length) delete rest.locations;
  if (rest.role) rest.policy = ROLE_POLICY[rest.role];
  // MCP servers (contract 4, 2026-10-13): each name once, in a stable order; none is stored as absent. The same for the
  // servers held to reading (contract 7, upgrade plan 4b.5).
  if (rest.mcp) { rest.mcp = [...new Set(rest.mcp)].sort(); if (!rest.mcp.length) delete rest.mcp; }
  if (rest.mcpRead) { if (!Array.isArray(rest.mcpRead)) throw coded('Name the MCP server the agent can use for reading.', 'BAD_REQUEST'); rest.mcpRead = [...new Set(rest.mcpRead)].sort(); if (!rest.mcpRead.length) delete rest.mcpRead; }
  // Tool grants (contract 5, 2026-10-30): the same, so an agent with none stays at the contract it had.
  if (rest.grants) { if (!Array.isArray(rest.grants)) throw coded('Choose a tool group from the list.', 'BAD_REQUEST'); rest.grants = [...new Set(rest.grants)].sort(); if (!rest.grants.length) delete rest.grants; }
  const contract = accessContractFor(provider, rest);
  return { ...rest, ...(config.tools?.length ? { tools: [...config.tools].sort() } : {}), ...(contract !== undefined ? { accessContract: contract } : {}) };
}
import { readContextSnapshot } from './context-bridge.js';
import { AntigravityManagedAdapter, nebulaConfigProblem } from './antigravity.js';
import { LocalManagedAdapter, LOCAL_VERSION, localConfigProblem } from './local.js';
import { LOCAL_PREFIX } from './local-client.js';
import { LOCAL_READ_TOOLS, LOCAL_WRITE_TOOLS } from './local-tools.js';
import { strataCommandProblem } from '../../../shared/strata-tools.js';
import { DEFAULT_STRATA_URL } from '../../config.js';
import { modelLabel } from '../../../shared/models.js';
import { endpointFor, resolveEndpoints, withLiveEndpoints, type LocalEndpointConfig } from '../../local/endpoints.js';
import { GrokManagedAdapter } from './grok.js';
import { OpenCodeManagedAdapter, openCodeManagedProfile, archiveOpenCodePrivateProfile, type OpenCodeLocalRoute } from './opencode.js';
import { fileVersionReport, programOf, runtimeVersions } from './runtime-versions.js';
import { runtimeKey, type RuntimeVersionSeen } from '../../../shared/runtimes.js';
import { crewCatalog } from './crew-catalog.js';
import { namesRow, ownerDefaults, ownerEffortFor, resolveCliDefaults, type CliDefaultSources, type OwnerDefaults } from './cli-defaults.js';
import { managedOnly } from '../../../shared/crew-runtimes.js';
import { HERMES_MCP_KEPT, localRuntimeOf, type LocalRuntime, type LocalServerState } from '../../../shared/local-runtimes.js';
import { acpHandedMcpServers, acpSecretValues, withoutSecrets } from './acp-turn.js';
import { hostGitRead } from './git-broker.js';
import { TurnEvidence } from './project-evidence.js';
import { hermesMcpLimitProblem } from './hermes.js';
import { strataMcpDefinitions, strataMcpServers } from './local-mcp-servers.js';
import { STRATA_MCP_MAX_SERVERS, STRATA_MCP_OVER_LIMIT, type StrataMcpServerInfo } from '../../../shared/strata-mcp.js';
import { supportedManagedPath, managedRoot, protectedManagedSpelling, localManagedPath } from './path-policy.js';
import { managedScratch } from './scratch.js';
import { identityOf } from '../../orchestration/identity.js';
import { custodyPairing, RuntimeCustody, type ProcessInspector } from './custody.js';
import { canRetryOpenCodeProbe, hasOpenCodeProbe, releaseRetainedOpenCodeProbe, retryOpenCodeProbe } from './opencode-probe-runtime.js';
import { probeOwnerRefusal } from './opencode-probe-owner.js';
import { runtimeJobs, type RuntimeJobs } from './runtime-job.js';
import { KEPT_LOOK_MS, KeptProcesses, keptName, type KeptJobs } from './kept-processes.js';
import { ManagedComponents, type StoredComponent } from './components.js';
import { COMPONENT_ACTION_RE, COMPONENT_OPTION_MAX, COMPONENT_EVIDENCE_PER_RECORD, COMPONENT_ID_RE, COMPONENT_KEY, COMPONENT_LIMITS, COMPONENT_TYPE_RE, INTERACTION_ID_RE, componentActionOutcomeSchema, componentDelivery, componentType, componentWaits, type ComponentTypeDef, type ComponentActionInteraction, type ComponentEvidence, type ComponentRecord, type ComponentReplyInteraction, type ComponentReplyRef, type ComponentSource, type ComponentView } from '../../../shared/components.js';
import type { ComponentActionPlace, ComponentActionPort, ComponentActionResult, ComponentKept, ComponentSnapshot } from './component-actions.js';
import { PLAN_REVIEW_TYPE } from '../../../shared/components-plan.js';
import { inspectWindowsProcess } from './windows-process.js';
import type { DurableWriter } from '../../orchestration/store.js';
import { TurnTiming } from './timing.js';
import type { MediaNote } from '../../../shared/local-media-note.js';
import type { PictureNote } from '../../../shared/picture-note.js';
import { MCP_WAIT_KEYS, MCP_WAIT_NAMED, MCP_WAIT_SHOWN_MS, timingLine } from '../../../shared/timing.js';

const now = () => new Date().toISOString();
/** How long a change that guards nothing (a stage's label, a stage's time) waits in memory for the next durable write before
 * it is written by itself (note(); send speed, 2026-11-12). */
const NOTE_SAVE_MS = 1000;
/** An acknowledgement from a runtime for a turn whose submission never began (the service's guard on input, 2026-11-13). */
const NOT_SUBMITTED_ACK = 'The runtime acknowledged a turn whose submission had not begun. Nothing was recorded as delivered, and the runtime was ended.';
/** A check before input that refused a turn after its runtime had started (beforeInput, send speed 2026-11-12), and how
 * the send is recorded for it: as that refusal was recorded before the start (launchIntent's catch). held: STALE or
 * CONFLICT (and a repository that could not be looked at, retryable); failed: any other refusal; cancelled: a Stop or
 * Quit; again: the copy of the notes could not be taken, so the send starts again without direct writes. */
/** What an agent's chat can pick: the model, its reasoning level and, for a local model, the server it runs on. */
type ModelChoice = NonNullable<ManagedSession['nextModel']>;
type InputRefusal = { kind: 'held' | 'failed' | 'cancelled' | 'again' | 'paused'; code: string; message: string; evidence?: true };
// one rule for every text the service keeps, an approval card's included (record-text.ts, 2026-11-11)
const safe = recordText;
/** A request's detail in its parts (shared/unified.ts RequestParts), each kept as the detail is (recordText), at most 12 notes
 * and 12 changes; cut kept, or set when this cut a text or dropped a change. Display only: nothing decides on them. */
export function requestParts(p: RequestParts): RequestParts {
  let cut = p.cut === true;
  const kept = (v: unknown): string => { const s = typeof v === 'string' ? v : ''; if (s.length > RECORD_TEXT_MAX) cut = true; return safe(s); };
  const changes = Array.isArray(p.changes) ? p.changes : undefined;
  if (changes && changes.length > 12) cut = true;
  const out: RequestParts = { ...(typeof p.about === 'string' ? { about: safe(p.about) } : {}), ...(typeof p.command === 'string' ? { command: safe(p.command) } : {}), ...(Array.isArray(p.notes) ? { notes: p.notes.slice(0, 12).map(safe) } : {}),
    ...(typeof p.file === 'string' ? { file: kept(p.file) } : {}), ...(changes ? { changes: changes.slice(0, 12).map((c) => ({ old: kept(c?.old), new: kept(c?.new), ...(c?.all === true ? { all: true as const } : {}) })) } : {}),
    ...(typeof p.content === 'string' ? { content: kept(p.content) } : {}) };
  return cut ? { ...out, cut: true } : out;
}
/** Every string in a JSON value through that rule (a component's body or evidence the service places, Phase 2); the rest as
 * it is. Its type's strict schema reads the result. */
/** Whether a stored component is of a kind that waits for the person (a type this build does not know is taken to). */
const waitsKind = (record: { type: string }): boolean => componentType(record.type)?.waits ?? true;
/** Whether a stored component counts with a type for the 500 a conversation holds: its own type (a type this build does not
 * know counts with the questions, as every component did before). */
const sameKind = (record: { type: string }, type: string): boolean => (componentType(record.type) ? record.type : 'question') === type;
/** Whether a stored component counts with a new one of type def toward the 3 a turn: everything that waits counts together; a
 * type that does not wait counts only with its own kind (the model comparison card's corrections, 2026-11-26), so a Studio
 * result and a model comparison never use up each other's three. */
const perTurnKind = (record: { type: string }, def: { type: string; waits: boolean }): boolean => (def.waits ? waitsKind(record) : sameKind(record, def.type));
const cleanStrings = (value: unknown, depth = 0): unknown => {
  if (typeof value === 'string') return safe(value);
  if (depth > 8) return null;
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => cleanStrings(v, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanStrings(v, depth + 1)]));
};
const ACTIVE = new Set(['starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested']);
const RESTART_UNACKNOWLEDGED = 'Service restarted without an acknowledgement. Never resent automatically.';
/** The one narrow crash shape that proves no input reached a runtime. Do not infer it from a released record alone: the
 * same session, action and generation must still be paired, it must be at preflight, and no submission/end evidence can
 * exist. This makes a restart safe to reconcile without changing any uncertain receipt into a failure. */
const releasedBeforeSubmission = (session: ManagedSession, action: ManagedAction, custody: CustodyRecord | undefined): boolean =>
  action.kind === 'send' && action.sessionId === session.id && session.activeAction === action.id
  && !!action.generation && session.binding.generation === action.generation && custody?.sessionId === session.id && custody.actionId === action.id && custody.generation === action.generation
  && custody.state === 'released' && custody.submitted === false
  && (action.delivery === 'transmitting' || action.delivery === 'unknown' && action.error === RESTART_UNACKNOWLEDGED) && action.stage === 'preflight' && !action.terminalResult && !action.nativeTurnId
  && action.timing?.initialized === undefined && action.timing?.submitted === undefined && action.timing?.ended === undefined;
// The runtime host accepts a request before Claude's SDK is ready. A matching driver receipt can
// prove that Quit stopped the first send before any input. Process exit or a lost ack alone cannot.
const stoppedBeforeClaudeInput = (s: ManagedSession, a: ManagedAction, c: CustodyRecord | undefined, actions: readonly ManagedAction[]) =>
  s.provider === 'claude' && a.kind === 'send' && a.sessionId === s.id && (!s.activeAction || s.activeAction === a.id)
  && !!a.generation && s.binding.generation === a.generation && c?.generation === a.generation
  && c.provider === 'claude' && c.sessionId === s.id && c.actionId === a.id && c.submitted
  && !c.nativeId && !s.binding.nativeId && !s.nativeTurnId && !a.nativeTurnId && !s.binding.nativeIdentityReserved
  && (a.delivery === 'transmitting' || a.delivery === 'cancelled' || a.delivery === 'unknown' && a.error === RESTART_UNACKNOWLEDGED)
  && (!a.terminalResult || a.terminalResult.state === 'interrupted')
  && !actions.some(other => other.id !== a.id && other.sessionId === s.id && other.kind === 'send'
    && ['acknowledged', 'unknown', 'transmitting'].includes(other.delivery));
const releasedBeforeSubmissionError = (action: ManagedAction): string => safe((action.error !== RESTART_UNACKNOWLEDGED && action.error?.trim()) || 'The runtime exited before it accepted the message. Nothing was sent.');
const releasedBeforeSubmissionResultError = (action: ManagedAction, result: { error?: string }): string => safe(result.error?.trim() || releasedBeforeSubmissionError(action));
/** The graceful-exit period before a verified forced end (Herdr H1): the owned transport's own cleanup bound (the SDK's
 * 2 s + 5 s grace and 3 s pipe drain, owned-process.ts). */
export const FORCED_END_GRACE_MS = 10_000;
/** A required look at the repository that got no answer (review of 2026-11-11; the owner, 2026-11-01: nothing that starts
 * processes runs without a cap): tried again after 1 s, 2, 4 and so on up to 30 s between tries, 8 times (about two minutes),
 * then the send is held with the reason until the owner presses Retry. Each try runs a handful of Git calls. */
export const OBSERVATION_RETRY = { firstMs: 1000, maxMs: 30_000, tries: 8 };
/** How long a writer's send waits, at most, for another writer in its folder whose turn has ended to let the folder go
 * (endingRelease, 2026-11-11). Custody still held after that is refused by the fence as before. */
export const RELEASE_WAIT_MS = 5_000;
/** A period as custody states it (fixtures shorten the grace below a second). */
const spoken = (ms: number) => ms >= 1000 ? `${Math.round(ms / 1000)} s` : `${ms} ms`;
const LIMITS = { sessions: 500, actions: 2000, events: 3000, requests: 400, queue: 8 };
const eventIdentity = (value: unknown) => typeof value !== 'string' ? undefined : value.length <= 512 ? value : `sha256:${sha256(value)}`;
const missingIdentity = 'The provider may have created a native session whose identity could not be saved. Keep this conversation and its data for recovery. If the message says “Not delivered”, fix the issue shown with it, then copy the message into New agent to start a separate conversation. If delivery is uncertain, check the provider’s history before sending again. Continuation is blocked to prevent a replacement thread.';
async function repositoryEvidence(root: string, options?: EvidenceOptions, required = false): Promise<RepositoryEvidence> {
  const at = now();
  let tree;
  try { tree = await treeEvidence(root, options); }
  catch (error) {
    if (required) throw error;
    return { observedAt: at, root, files: [], unavailable: `Repository observation unavailable: ${safe((error as Error).message)}` };
  }
  return tree ? { observedAt: at, root, tree: tree.tree, head: tree.headFull, branch: tree.branch, dirty: tree.dirty, files: (tree.files ?? []).slice(0, 200), strength: tree.strength, omittedFiles: tree.omittedFiles, truncated: (tree.files?.length ?? 0) > 200 } : { observedAt: at, root, files: [], unavailable: gitMissingReason() ?? 'No bounded repository evidence is available at this exact work location. It may be a non-Git folder, unavailable, or exceed inspection limits.' };
}
function parseHostSeq(sourceId: string | undefined): number | undefined {
  if (typeof sourceId !== 'string') return undefined;
  const m = /^host-seq:(\d+)(?::part:\d+)?$/.exec(sourceId);
  if (!m) return undefined;
  const seq = Number(m[1]);
  return Number.isFinite(seq) && seq > 0 ? seq : undefined;
}
function maxPersistedHostSeq(events: readonly ManagedEvent[], actionId: string): number {
  let max = 0;
  for (const e of events) {
    if (e.actionId !== actionId) continue;
    const seq = parseHostSeq(e.sourceId);
    if (seq !== undefined && seq > max) max = seq;
  }
  return max;
}

function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 5) return '[depth limit]';
  if (typeof value === 'string') return safe(value);
  if (Array.isArray(value)) return value.slice(0, 100).map((item) => sanitize(item, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).slice(0, 100).map(([key, item]) => [key, typeof item === 'string' && /token|password|secret|authorization|cookie|apiKey/i.test(key) ? '[redacted]' : sanitize(item, depth + 1)]));
  return value;
}

export interface ManagedAgentRegistryHook {
  onSessionMutation?(event: { readonly kind: 'create' | 'configure' | 'rename' | 'archive' | 'unarchive'; readonly session: ManagedSession }): void;
  projectReadSession?(session: ManagedSession): ManagedSession;
  projectReadSessions?(sessions: readonly ManagedSession[]): ManagedSession[];
}

export interface ManagedDependencies {
  config: AppConfig; store: Store; providers: ProviderRegistry; operations: OrchestrationStore; files: FileService; notes: NotesStore;
  checkWriter(cwd: string, nativeId: string | undefined, provider: Backend, writes: boolean, signal?: AbortSignal, own?: () => readonly number[]): Promise<void>;
  historyVersion?(provider: Backend, nativeId: string): string | undefined;
  adapters?: Record<string, RuntimeAdapter>;
  /** Carry on (upgrade plan addition A): the provider's usage reading at a turn's end, when it shows a window used up
   * (shared/limits.ts exhaustedReading over the orchestration usage rows). Read only; absent: no reading is consulted. */
  usageReading?: (provider: Backend) => ExhaustedReading | undefined;
  /** Launch profiles (upgrade plan 4.4): the endpoints of the model servers a profile started that answer now, used beside
   * the configured ones. Absent or empty: the configured endpoints exactly as before. */
  liveLocalEndpoints?: () => readonly LocalEndpointConfig[];
  /** A served window already observed for this exact Cockpit endpoint and model. This read never probes a server. */
  openCodeServers?: (fresh: boolean) => Promise<LocalServerState[]>;
  observedLocalContext?: (endpoint: LocalEndpointConfig, model: string) => number | undefined;
  /** Why a runtime is switched off on this install (upgrade plan 5.2: Local while the Local models module is off), or
   * undefined. Creating an agent of it is refused, and an agent of it is not activated, until it is back. */
  runtimeOff?: (provider: Backend) => string | undefined;
  /** Why this agent may not take this configuration, beyond the access rules (the setup guide keeps its own narrow one,
   * server/guide/service.ts configureProblem), or undefined. Asked by configure before anything is stored. */
  configureProblem?: (session: ManagedSession, next: ManagedConfig) => string | undefined;
  custodyWriter?: DurableWriter;
  inspectProcess?: ProcessInspector;
  /** Mechanism-aware inspector used strictly by RuntimeCustody (keeps service.ts:1629 background-shell survivor branch gated on inspectProcess). */
  custodyInspectProcess?: ProcessInspector;
  /** The job broker kept processes are held and ended through (kept-processes.ts; tests give a stand-in): runtimeJobs. */
  keptJobs?: KeptJobs & Pick<typeof runtimeJobs, 'heldFor' | 'claimHeld' | 'releaseHeld' | 'isForced'>;
  /** How long Stop, the watchdog and the idle limit wait for a runtime to exit after asking it to stop, before a verified
   * forced end (FORCED_END_GRACE_MS; fixtures shorten it). */
  forcedEndGraceMs?: number;
  /** How a required look at the repository that got no answer is tried again before a turn (OBSERVATION_RETRY; fixtures
   * shorten it): the first wait, the longest wait, and how many tries again before the send is held for the owner's Retry. */
  observationRetry?: { firstMs?: number; maxMs?: number; tries?: number };
  /** How long a writer's send waits for an ended turn in its folder to let the folder go (RELEASE_WAIT_MS; fixtures set it). */
  releaseWaitMs?: number;
  /** Agent worktrees a managed conversation may work in instead of its project folder. */
  worktrees?: { isAgentWorktree(cwd: string, projectRoot: string): boolean };
  /** Network grants for agents whose network is "Ask when needed" (2026-10-11). */
  grants?: NetworkGrants;
  /** Agentic OS's own tools for a turn (the Orchestrator's actions, the network request), decided by the service. */
  hostTools?: (session: ManagedSession, action: ManagedAction, attachmentReader?: HostTool) => HostTools | undefined;
  /** The tool bridge (turn-tools.ts, 2026-11-10): the sessions' secrets and running turns, shared with its routes, and
   * where the bridge asks (the local listener; default http://127.0.0.1:<config.port>). Absent: no runtime is handed it. */
  turnTools?: { registry: TurnToolRegistry; url?: () => string };
  /** Connections (upgrade plan 4b.2): narrows the user's own Claude skills a turn is handed to those on for this agent,
   * its project and its team. Absent: every one, as before. */
  userSkills?: (session: ManagedSession, action: ManagedAction) => (names: string[]) => string[];
  /** Where the user's own Claude and Codex configurations define their MCP servers (2026-10-13). Default: mcpSources().
   * The real service is handed its own (app.ts), every other context stand-ins under its data folder; a service made
   * without any (a test's bare one) does not look at local MCP servers before a turn (turnReach). */
  mcpSources?: McpSources;
  /** The look at local MCP servers before a turn (mcp-reach.ts unreachable): replaced by tests. */
  mcpReach?: (targets: readonly McpReachTarget[]) => Promise<McpUnreachable[]>;
  /** One session, two front ends (wave 5 P1, 2026-11-05): who else holds a native session (the Claude app, another
   * Claude Code process, a Codex front end), the hand-over to the Claude app and take-back. Absent: no such custody. */
  bridge?: DesktopBridge;
  /** Attachments (2026-11-07, server/attachments): the files a send names. Absent: a send with attachments is refused. */
  attachments?: AttachmentStore;
  /** Pause everything (upgrade plan 1.2): while it holds, no turn is launched; a send stays queued with the reason and
   * is launched on release (resumeHeld). Absent: nothing is ever held. */
  pause?: PauseGate;
  /** The trust model (upgrade plan 1.0, server/trust): decides and records every vault note a context packet carries.
   * Absent (a service built without one): the packet's own rule from before 1.0, and nothing is recorded. */
  trust?: TrustService;
  /** The context pack (upgrade plan 2.2, context-pack.ts): which vault notes to offer a new agent. Absent: no pack. */
  pack?: (session: ManagedSession) => ContextRef[];
  /** Direct writes to the vault by Trusted agents, reviewed after the fact (the owner, 2026-11-10; vault/direct-writes.ts): the
   * shadow taken before such a turn and the look after it. Absent, or not ready (no vault history store): no agent is
   * handed direct writes, and every agent proposes changes as before. observe: each event a covered turn's runtime reports,
   * from which the notes its own tool calls named are known (the only ground for saying who changed a note). */
  directWrites?: Pick<DirectVaultWrites, 'ready' | 'begin' | 'end' | 'noteWriter'> & Partial<Pick<DirectVaultWrites, 'observe'>>;
  /** Token activity (2026-11-19, platform/usage-tokens.ts): each turn's usage reports and its end, counted once into the
   * daily roll-up. Absent (a service built without one): nothing is counted. */
  tokens?: Pick<TokenUsage, 'observe' | 'finish'>;
  /** Package C (2026-11-13): whether the owner lets a conversation's runtime start ahead of a send ("Start agents before
   * you send", Settings › Agents and access; on unless he turned it off). Absent: off, nothing is ever started early. */
  warmStart?: () => boolean;
  /** The owner's own CLI defaults (2026-11-13, cli-defaults.ts): the files each CLI keeps its default model and effort in.
   * The real service is handed the real ones (app.ts); absent, none is read (every test that builds a service directly). */
  cliDefaults?: CliDefaultSources;
  /** How long a runtime started ahead of a send waits for one (WARM_IDLE_MS; fixtures shorten it). */
  warmIdleMs?: number;
  /** How a component record is written (components.ts; tests fail it on purpose). Absent: lib/durable-write.ts. */
  componentWriter?: (file: string, text: string) => void;
  /** Tests only (2026-11-25): told at each named point of a component reply (validated, reserved, admitted) or press
   * (checked: precheck passed; pressed: the press recorded; ran: the port's run returned), so a test can end the "process"
   * there by throwing; what it throws goes out as it is, and nothing is marked unsent or refused for it. Absent elsewhere. */
  componentSeam?: (point: 'validated' | 'reserved' | 'admitted' | 'checked' | 'pressed' | 'ran') => void;
  /** Component actions (Phase 2, component-actions.ts): the port for a record's type, late-bound by the app (app.ts) so this
   * service imports no module that owns what an action acts on. Absent, or undefined for a type: its actions are refused. */
  componentActions?: (type: string) => ComponentActionPort | undefined;
  /** Opt-in Option 3 Provider V3 facade (behind LATTICE_NATIVE_PROVIDER_V3, OFF by default). When omitted or returning undefined,
   * existing ManagedSessions behavior is 100% unchanged. */
  providerV3?: ProviderV3Facade | (() => ProviderV3Facade | undefined);
  /** True when LATTICE_NATIVE_PROVIDER_V3 is ON (forbids silent fallback to v1 if facade build/init fails). */
  providerV3Enabled?: boolean;
  /** Optional build/init error from NativeHostsManager when Provider V3 failed to initialize. */
  providerV3Error?: string | (() => string | undefined);
  /** Optional explicit Claude projects folder for C12 missing-transcript restore on resume. */
  claudeProjectsDir?: string;
  /** Optional hook allowing ManagedSessions.acknowledgeCorruptLedger() to notify NativeHostsManager. */
  onAcknowledgeCorruptLedger?: (note?: string) => AcknowledgeCorruptLedgerResult;
  /** Optional shadow hook for WP-1 persistent agent registry observation and opt-in read projection. */
  agentRegistryShadow?: ManagedAgentRegistryHook;
  /** Optional predicate identifying verified process identities currently owned by the Rust Win32 provider broker (`LATTICE_NATIVE_PROVIDER_BROKER=on`). */
  isRustBrokerPid?: (id: { readonly pid: number; readonly createdAt: string }) => boolean;
  /** Optional shared `ProviderBrokerJobs` handle when `LATTICE_NATIVE_PROVIDER_BROKER=on`. */
  providerBrokerJobs?: () => RuntimeJobs | undefined;
}

/** A send this service runs or keeps waiting, as the pause control lists it (work()). Metadata only. */
export interface ManagedWork {
  sessionId: string; actionId: string; title: string; provider: Backend; since: string;
  /** running: its runtime is attached. starting: being admitted. queued: waiting for its agent's turn, or for the pause. */
  phase: 'running' | 'starting' | 'queued';
  origin: NonNullable<ManagedAction['messageOrigin']>; key: string; dispatchId?: string; scope?: ManagedAction['scope'];
  /** A stop was asked of its turn (Stop, or the pause's cancel). */
  stopRequested: boolean;
  /** Its runtime has an interrupt of its own. False for one whose only stop ends its process (Nebula, Cursor), and for
   * a send with no runtime attached. */
  cooperative: boolean;
  /** Its turn has ended and is being closed: its runtime has reported its result (recorded or still being recorded) and
   * has not exited yet, or its runtime has gone and its result is still being recorded. */
  ended: boolean;
  /** Kept waiting by the pause. */
  paused: boolean;
}

/** The runtimes that read files with tools of their own and may read the vault folder directly (Grok, Local ·
 * Hermes): the ones told where the notes are (contract.ts vaultRead). Not Gemini: since the review of 2026-11-10 it is
 * not handed the folder (antigravity.ts) and reaches the notes through the tool bridge's vault tools only. */
export function readsFilesItself(s: Pick<ManagedSession, 'provider' | 'config'>): boolean {
  return s.provider === 'grok' || (s.provider === 'local' && localRuntimeOf(s.config) === 'hermes');
}
/** The one line such a runtime receives in front of the turn's text while it may read the vault folder directly. It names
 * the notes and nothing else of that folder. */
export function vaultReadLine(folder: string): string {
  return `[Lattice Aspect] The owner's notes are in ${folder}. You may read the notes there. Do not change them: propose a change with vault_propose if you have that tool, otherwise say in your reply what you would change.`;
}
/** The line every runtime receives in front of the turn's text while it may change the vault's notes directly (the owner,
 * 2026-11-10; contract.ts vaultWrite). appTools: its file tools are the app's (Local Strata), which read notes with
 * vault_read and change them with write_file and edit_file by their full path. */
export function vaultWriteLine(folder: string, appTools = false): string {
  return `[Lattice Aspect] The owner's notes are in ${folder}. ${appTools ? 'Read them with vault_read, and change them directly with write_file and edit_file, giving the note\'s full path there' : 'You may read the notes there and change them directly with your own file tools'} (.md, .markdown and .txt files): your approvals are Trusted and the owner lets his agents change his notes. Never touch its .obsidian, .git or .trash folders, any other dot-folder, a file that is not a note, or a file that looks like it holds credentials. Keep what you write accurate and in the note's own form. Each change is listed for the owner after this turn, and he can undo it. vault_propose is there too, for a change you would rather he reviewed first.`;
}
/**
 * Whether a runtime's event says it shortened its own history (lean deliveries, 2026-11-13; ManagedSession.compactedAt):
 * Claude's compaction (claude.ts reports its compact_boundary), Codex's (a contextCompaction item, or a thread/compacted
 * notification), and the turns Local · Strata's window fitting leaves out (local.ts says so). Gemini, Grok, Cursor and
 * Local · Hermes keep their own histories and report no such thing; lean.ts's refresh covers them.
 */
export function shortensHistory(s: Pick<ManagedSession, 'provider' | 'config'>, event: { kind: string; text?: string; detail?: unknown }): boolean {
  const d = event.detail && typeof event.detail === 'object' ? event.detail as { compacted?: unknown; type?: unknown; phase?: unknown } : undefined;
  if (s.provider === 'claude') return event.kind === 'diagnostic' && (d?.compacted === true || /^Unmapped Claude event: system\/compact_boundary/.test(event.text ?? ''));
  if (s.provider === 'codex') return (event.kind === 'tool' && d?.type === 'contextCompaction' && d.phase === 'completed') || (event.kind === 'diagnostic' && event.text === 'Unmapped Codex notification: thread/compacted');
  if (s.provider === 'local' && localRuntimeOf(s.config) !== 'hermes') return event.kind === 'diagnostic' && /\bturns? (?:is|are) left out\b/.test(event.text ?? '');
  return false;
}
/** The vault line a turn would carry now, and which kind it is (none: no line). */
const vaultLineNow = (s: Pick<ManagedSession, 'provider' | 'config'>, vaultRead: { path: string } | undefined, vaultWrite: { path: string } | undefined): { kind: 'read' | 'write' | 'none'; line?: string } =>
  (vaultWrite ? { kind: 'write', line: vaultWriteLine(vaultWrite.path, s.provider === 'local' && localRuntimeOf(s.config) !== 'hermes') } : vaultRead && readsFilesItself(s) ? { kind: 'read', line: vaultReadLine(vaultRead.path) } : { kind: 'none' });
/** What a turn says when a line the conversation holds is withdrawn (lean deliveries, 2026-11-13): said once, since the
 * earlier line stays in its history and would otherwise still read as true. */
export function vaultLineWithdrawn(was: 'read' | 'write'): string {
  return was === 'write'
    ? '[Lattice Aspect] You may no longer change the owner\'s notes directly with your own tools: propose a change with vault_propose if you have that tool, otherwise say in your reply what you would change.'
    : '[Lattice Aspect] You may no longer read the owner\'s notes folder directly with your own tools: reach his notes through Lattice Aspect\'s vault tools if you have them.';
}

/** A turn's tools narrowed to the named ones (Codex's bridge carries only those its thread lacks); any other name is
 * refused as not available here. */
function onlyTools(tools: HostTools, names: readonly string[]): HostTools {
  return { specs: tools.specs.filter((t) => names.includes(t.name)), call: (name, input, ctx) => names.includes(name) ? tools.call(name, input, ctx) : Promise.resolve({ text: 'This Lattice Aspect tool is not available through this bridge.', success: false }) };
}
/** The bridge's tools for a turn that has none of the app's (a Hermes conversation kept on the bridge: hermesHeldMcp). */
const NO_HOST_TOOLS: HostTools = { specs: [], call: () => Promise.resolve({ text: 'This Lattice Aspect tool is not available in this turn.', success: false }) };
/** Whether a Local · Hermes conversation may still hold one of the owner's MCP servers (review of 2026-11-11): one was
 * handed to it at some turn (binding.ownerMcp), or its last binding names a server beside the tool bridge. */
const hermesHeldMcp = (s: Pick<ManagedSession, 'binding' | 'effective'>): boolean =>
  s.binding.ownerMcp === true || (Array.isArray(s.effective?.runtime?.mcpServers) && (s.effective.runtime.mcpServers as unknown[]).some((n) => n !== TOOL_BRIDGE_NAME));

/** A folder added to an agent's attachment roots, once (case-insensitive), newest kept within the bound. */
const withRoot = (roots: string[] | undefined, folder: string) => [...(roots ?? []).filter(r => r.toLowerCase() !== folder.toLowerCase()), folder].slice(-32);

/** Runtimes started ahead of a send (package C, 2026-11-13; the owner's PC rule: a hard cap, few at once, a time limit
 * that ends them): at most this many at once across the app, those still ending included, and one per conversation. */
export const WARM_MAX = 2;
/** One with no send for this long ends (each request from the page while the owner types starts the time again). */
export const WARM_IDLE_MS = 3 * 60_000;
/** The longest one lives, however often the page asks for it. */
export const WARM_MAX_LIFE_MS = 20 * 60_000;
/** How often each is looked at (sweepWarm), and how long ending one waits for its process to close. */
const WARM_SWEEP_MS = 2_000, WARM_CLOSE_MS = 15_000;
/** A runtime started ahead of a send, from its reservation until a send adopts it (it is a turn then) or it has ended. */
interface WarmEntry {
  sessionId: string;
  /** The id the send that uses it will be recorded with (its custody is reserved under it), and its generation. */
  actionId: string; generation: string;
  /** warmEarly of its conversation at its start; key: warmSpecKey of what it was started with. */
  early: string; key?: string; spec?: RuntimeSpec; handle?: RuntimeHandle;
  /** Its start's waits on its MCP servers before a send took it (mcp-reach), given to that send's stage times then. */
  mcpWaits?: McpWait[];
  state: 'starting' | 'ready' | 'adopted' | 'ending';
  /** The send recorded under its id, from the moment that send was recorded until its launch adopts it or ends it. */
  claimed?: string; dead?: boolean; startAttempted?: boolean;
  startedAt: number; touchedAt: number; stamps: Partial<Record<'custody' | 'start' | 'spawned' | 'initialized' | 'ready' | 'starter' | 'spawn', number>>;
  writerRoot?: string; unlock?: () => void; controller: AbortController;
  /** Its wait before input (warmSink): opened by the send that adopts it, refused when it ends. */
  gate: { promise: Promise<void>; settled: boolean; open(): void; refuse(error: Error): void };
  bound?: RuntimeSink;
  buffered: { binding?: [string, EffectivePolicy]; stage?: RuntimeStage; events: Array<Parameters<RuntimeSink['event']>[0]>; versions: VersionReport[] };
  launched: Promise<void>; retiring?: Promise<void>;
  /** Whether its turn's activity has said how its process started (a fallback's line) and what became of it when the starter
   * stopped: each once a turn, shared with the sink of the send that adopts it (runtime-starter.ts startedVia). */
  told?: StartTold;
}
/** What a turn's activity has said about its runtime's process: each line once a turn, however many processes or stops. */
interface StartTold { note: boolean; back: boolean; lost: boolean; ended: boolean }
/**
 * Why a runtime is not started ahead of a send (package C), from what each runtime's own code, docs or logs show about its
 * start: Claude (its SDK and Claude Code make no model call before the first message in print/stream mode; quota probes
 * and model checks are interactive-only), Codex (parked before its thread starts, where its startup prewarm of the model
 * connection begins, codex 0.167.0), Antigravity (agy's own logs: before input only its account and model-list calls),
 * Local · Hermes (hermes-agent's ACP code: its one inference call is in session/prompt) and Local · Strata (no process;
 * its MCP servers and the model list) are. Grok (its sampler prewarm's trigger and payload could not be established) and
 * Cursor (its message is on its command line) are not. A Claude agent held to its own slash commands is not either: its
 * message is checked against them as its start.
 */
function warmRuntimeProblem(s: Pick<ManagedSession, 'provider' | 'config'>): string | undefined {
  if (s.provider === 'grok') return 'Grok is started when you send: that starting it makes no model call could not be established from its own code.';
  if (s.provider === 'cursor') return 'Cursor (removed)';
  const grants = s.config.grants ?? [];
  if (s.provider === 'claude' && grants.includes('commands') && !grants.includes('skills') && !grants.includes('plugins')) return 'A Claude agent held to your slash commands is started when you send: its message is checked against them as it starts.';
  return s.provider === 'claude' || s.provider === 'codex' || s.provider === 'antigravity' || s.provider === 'local' ? undefined : `${runtimeLabel(s.provider)} is started when you send.`;
}
/** Everything a runtime is started with but the message (package C): a runtime started ahead of a send is used only when
 * the send would start one with exactly this. Hashed in memory only (definitions and the bridge's secret are in it). */
export function warmSpecKey(spec: RuntimeSpec): string {
  const hostTools = spec.hostTools?.specs.map((t) => ({ name: t.name, description: t.description, input: Object.keys(t.input?.shape ?? {}).sort() }));
  return sha256(canonical({
    osId: spec.osId, nativeId: spec.nativeId ?? null, reserved: spec.nativeIdentityReserved ?? null, actionId: spec.actionId, generation: spec.generation ?? null, cwd: spec.cwd, config: spec.config, defaultEffort: spec.defaultEffort ?? null,
    protectedRoots: spec.protectedRoots ?? null, searchProtected: spec.searchProtected ?? null, title: spec.title ?? null,
    context: spec.context ? { id: spec.context.id, hash: spec.context.submittedHash, text: spec.context.text ? sha256(spec.context.text) : null } : null, contextServer: spec.contextServer ?? null,
    images: spec.images ?? null, attachmentRoots: spec.attachmentRoots ?? null, attachmentImages: spec.attachmentImages ?? null, attachmentImagesLeft: spec.attachmentImagesLeft ?? null,
    network: spec.network ? { granted: spec.network.granted, grantId: spec.network.grantId ?? null, scopes: spec.network.scopes } : null,
    hostTools: hostTools ?? null, toolBridge: spec.toolBridge ?? null, vaultRead: spec.vaultRead ?? null, vaultWrite: spec.vaultWrite ? { path: spec.vaultWrite.path, writer: !!spec.vaultWrite.writer } : null,
    mcpServers: spec.mcpServers ?? null, mcpReadTools: spec.mcpReadTools ?? null, mcpMissing: spec.mcpMissing ?? null, mcpRefused: !!spec.mcpRefused, userSkills: !!spec.userSkills, mcpLeftOut: spec.mcpLeftOut ?? null,
  }));
}
/** A wait with an end: the promise, or a refusal after ms. */
function bounded<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms); timer.unref?.(); })]).finally(() => clearTimeout(timer));
}

/** How a send is admitted: its slot, hooks, scope, origin and condition; a room delivery's attachments (2026-11-07).
 * answer (send speed, 2026-11-12): 'recorded' answers as soon as the message is validated, recorded and its user event
 * journaled, and its launch goes on after the answer (the page's Send only); a refusal found there is recorded on the
 * action. Absent (voice, rooms, teams, the Orchestrator, the gateway, handoffs): the answer waits for the launch's first
 * half (its runtime asked to start, with custody reserved), or a refusal of it, as before; the checks that guard input then
 * run beside that start and are recorded on the action. */
export interface SendOptions { admitted?: Release; hooks?: TurnHooks; scope?: TurnScope; messageOrigin?: 'aura' | 'room' | 'agent-review' | 'swarm'; onlyIf?: () => string | undefined; roomAttachments?: { roomId: string; ids: string[] }; answer?: 'recorded';
  /** The person's reply to a component this message carries (2026-11-25; replyComponent alone passes it): kept on the action
   * and its `user` event. A retry under the same key that names another component is a different intent. */
  reply?: ComponentReplyRef }

/** Herdr H3 (2026-11-07): one transition of a managed send that its worker cannot report itself. Metadata only. */
export interface ManagedAttentionNote { sessionId: string; actionId: string; actionKey: string; kind: 'failed' | 'held' | 'cancelled' | 'unknown' | 'awaiting_approval' | 'awaiting_input'; state: string }

/** Managed execution is a facet of AgentService. One ledger, shared admission, one dispatcher per command. */
export class ManagedSessions {
  readonly boot = randomUUID();
  private closing = false;
  private quitting = false;
  private faulted = false;
  private handles = new Map<string, { handle: RuntimeHandle; release: Release; turn: AgentTurn; hooks?: TurnHooks; hosted?: boolean }>();
  private controls = new Map<string, RuntimeControl>();
  private pendingEvents: Array<Omit<ManagedEvent, 'seq' | 'id'>> = [];
  /** The retained events' source keys, for flush() to drop a repeated report (source-keys.ts). */
  private readonly sourceKeys = new SourceKeyIndex();
  private pendingEventBytes = 0;
  private readonly pendingSizes = new WeakMap<object, number>();
  private flushing?: Promise<void>;
  private finalizations = new Set<Promise<void>>();
  private requestArchiveRetryAt = 0;
  private requestArchiveWarning?: string;
  private flushTimer?: NodeJS.Timeout;
  /** The 2-hour watchdog of each turn: when it is due and what it does, and, while the turn waits on the person, the time it
   * had left (held: a request waits until it is answered, cancelled or its turn ends; the owner, 2026-11-25). */
  private watchdogPlans = new Map<string, { due: number; fire: () => void; left?: number }>();
  private starting = new Set<string>();
  private ackWaiters = new Map<string, { resolve: (turn: AgentTurn) => void; reject: (error: Error) => void }>();
  private catalogs = new Map<string, { at: number; refreshing: boolean; result: Promise<RuntimeCatalog>; models?: string[]; rows?: RuntimeModel[] }>();
  private watchdogs = new Map<string, NodeJS.Timeout>();
  private idleTimers = new Map<string, NodeJS.Timeout>();
  /** Turns taken into the direct-writes shadow (vault/direct-writes.ts), each compared once when it ends. */
  private directTurns = new Set<string>();
  private queuedHooks = new Map<string, TurnHooks>();
  private admission = new Map<string, AbortController>();
  private admissionWork = new Set<Promise<unknown>>();
  private observationRetries = new Map<string, NodeJS.Timeout>();
  /** Sends whose required repository look got no answer: how many times, and since when (launchIntent, OBSERVATION_RETRY). */
  private observationTries = new Map<string, { failures: number; since: number }>();
  private cleanupRetries = new Map<string, NodeJS.Timeout>();
  /** Actions whose runtime this service force-ended, and on whose account (custody detail). how: 'grace', it had neither
   * reported its result nor exited the grace period after it was asked to stop (Stop, the watchdog, the idle limit);
   * 'closed', it reported its result after such a request and then did not exit within its transport's own bounded wait
   * after it was closed (forceAfterClose); 'quit', it had not exited within that wait when Quit closed it; 'confirmed', the
   * owner confirmed the forced end by name (the pause's force level). Recorded as a forced end only if it took effect. */
  private forcedAfterGrace = new Map<string, { by: string; how: 'grace' | 'closed' | 'quit' | 'confirmed'; state?: string }>();
  /** Turns a Stop, the watchdog or the idle limit asked to stop (not the pause's cancel), and by whom: Stop's forced end
   * still applies to such a turn's runtime once it has reported its result, if it then does not exit (forceAfterClose). */
  private stopAsked = new Map<string, string>();
  /** Turns whose result finished() is recording (custody, history, the "after" evidence, the state, the close). A runtime
   * that exits meanwhile (Claude, Grok, Hermes, Cursor and agy close themselves on their result) keeps its slot and writer
   * lock until that is done, so no other writer is admitted before this turn's "after" evidence is taken. Each entry
   * keeps the turn's folder, whether it writes, and a promise settled when finished() has let go what it could
   * (endingRelease waits for it). And its conversation (finishingTurn): while an entry is here, a send to that conversation
   * is queued, never launched, and finished() launches the first one queued once it has let go (2026-11-20, C1). */
  private finishing = new Map<string, { sessionId: string; cwd: string; write: boolean; done: Promise<void>; settle: () => void }>();
  /** The sends whose launch (launchIntent) is in flight, by action id: a second launch of one of them gives back what it
   * brought and does nothing (2026-11-20, C1). hooks: the turn's hooks, which a second launch may bring when the first had
   * none. */
  private launching = new Map<string, { hooks?: TurnHooks }>();
  /** Runtimes started ahead of a send (package C), by conversation; WARM_MAX at most. */
  private warm = new Map<string, WarmEntry>();
  private warmSweep?: NodeJS.Timeout;
  private heldReleases = new Map<string, Release>();
  /** What each attached runtime reported as its turn's result, from the moment that result arrives (finished()'s first,
   * synchronous step), before any of this service's own recording of it: custody, history, the repository's evidence in
   * the evidence worker and the state, which can take seconds on a busy PC (action.terminalResult is written last). Whether
   * a runtime has stopped, and whether its turn finished, is the runtime's to say: every forced end reads this. */
  private reported = new Map<string, Awaited<RuntimeHandle['done']>['state']>();
  /** Turns asked to stop by the pause's cancel, which never ends a process: a later Stop still starts its own grace period. */
  private cooperativeOnly = new Set<string>();
  /** Stage times of the sends this service runs (timing.ts, send speed 2026-11-12), copied onto each action in writes made
   * anyway (stampOn), never in a write of their own. */
  readonly timing = new TurnTiming();
  /** A write of changes that guard nothing, scheduled when no durable write has come yet (note). */
  private noteTimer?: NodeJS.Timeout;
  /** True once shutdown({ preserveHosted: true }) begins detaching hosted turns so late IPC events cannot flush ahead of hostLastSeq. */
  private detachedHosted = false;
  private readonly detachedHostedActions = new Set<string>();
  private isHostedActionDetached(actionId: string): boolean {
    return this.detachedHosted && (this.detachedHostedActions.has(actionId) || Boolean(this.providerV3?.isHostedOperationActive(actionId)));
  }
  /** A check before input that refused a turn after its runtime had started, until finished() records it (beforeInput). */
  private refusals = new Map<string, InputRefusal>();
  /** What the conversation showed before a turn began, for a refusal before input that leaves it as it was (held, cancelled). */
  private beforeTurn = new Map<string, Pick<ManagedSession, 'execution' | 'connection' | 'error' | 'outcome'>>();
  /** Each running turn's project evidence (project-evidence.ts), until its end is recorded. */
  private turnEvidence = new Map<string, TurnEvidence>();
  /** A send whose copy of the notes could not be taken beside its runtime's start: it starts again without direct writes,
   * with this notice (beforeInput, kind 'again'). */
  private withdrawnDirect = new Map<string, string>();
  /** Copies of the notes being taken beside a runtime's start (beginShadow), and the turns whose end came first. */
  private directBegins = new Map<string, Promise<unknown>>();
  private directEndAsked = new Set<string>();
  readonly custody: RuntimeCustody;
  /** What turns left running at their normal end and this service keeps (the owner, 2026-11-20). */
  readonly kept: KeptProcesses;
  /** Interactive components (2026-11-25, components.ts, docs/COMPONENTS.md): one file each, outside managed-history and state.json. */
  readonly componentStore: ManagedComponents;
  private keptLook?: NodeJS.Timeout;
  private get keptJobs() { return this.deps.keptJobs ?? runtimeJobs; }
  private ownedProviderV3?: ProviderV3Facade;
  private boundProviderV3?: ProviderV3Facade;
  private providerV3InitError?: string;
  private readonly providerV3Required: boolean;
  private readonly v3SessionInputFingerprints = new Map<string, string>();
  private readonly pendingV3SessionCloses = new Map<string, Promise<unknown>>();
  private readonly activeV3HandoffOps = new Set<string>();
  private readonly claudeMissingTranscriptNotified = new Set<string>();

  private bindProviderV3Facade(facade: ProviderV3Facade): void {
    if (this.boundProviderV3 === facade) return;
    this.boundProviderV3 = facade;
    if (!facade.isBoundToManagedSessions) {
      facade.markBoundToManagedSessions(true);
    } else if (!facade.externalPauseAuthority) {
      facade.setExternalPauseAuthority(true);
    }
    // Fault 10 & Fault A: ManagedSessions is the single pause and held-message authority —
    // clear any stale V3 hold/held queue without replaying duplicates.
    facade.syncPauseWithAuthority(this.deps.pause?.holding(), { dispatchHeld: false });
    // Fault 2: Reconcile any non-terminal/in-flight operations from disk on startup/bind.
    if (!facade.startupReconciled) {
      void facade.reconcileStartup().catch(() => undefined);
    }
  }

  /** Returns the durable corrupt `send-ledger.json` alert if present on disk. */
  corruptLedgerAlert(): SendLedgerCorruptAlert | undefined {
    return readCorruptLedgerAlert(this.deps.config.dataDir);
  }

  /**
   * Explicitly acknowledges a quarantined corrupt `send-ledger.json` alert (keeps the quarantined `.corrupt-*.json` file intact).
   * Never reports success if the quarantine move failed or the original corrupt ledger remains on disk; explicitly names
   * every affected conversation and seeds unresolved `unknown` entries so each still requires a human verdict.
   */
  acknowledgeCorruptLedger(note?: string): {
    readonly ok: true;
    readonly acknowledged: true;
    readonly quarantinedFile: string;
    readonly affectedConversations: readonly string[];
    readonly unparseable: boolean;
    readonly alert: SendLedgerCorruptAlert;
  } {
    const existing = readCorruptLedgerAlert(this.deps.config.dataDir);
    if (!existing || existing.acknowledged) {
      throw coded('No unacknowledged corrupt Provider V3 ledger alert is present.', 'CONFLICT');
    }
    const cleanNote = note !== undefined ? safe(note).trim() : undefined;
    let alert: SendLedgerCorruptAlert | undefined;
    if (this.deps.onAcknowledgeCorruptLedger) {
      const hookRes = this.deps.onAcknowledgeCorruptLedger(cleanNote);
      if (!hookRes.ok || !hookRes.acknowledged || !hookRes.alert) {
        throw coded(hookRes.error ?? 'Failed to acknowledge corrupt Provider V3 ledger alert.', 'CONFLICT');
      }
      alert = hookRes.alert;
    } else {
      try {
        alert = acknowledgeCorruptLedgerAlert(this.deps.config.dataDir, cleanNote);
      } catch (err) {
        throw coded(err instanceof Error ? err.message : String(err), 'CONFLICT');
      }
      if (!alert) {
        throw coded('No unacknowledged corrupt Provider V3 ledger alert is present.', 'CONFLICT');
      }
      if (alert.affectedConversations.length > 0 && !alert.unknownsSeeded) {
        if (this.ownedProviderV3) {
          alert = this.ownedProviderV3.core.ledger.seedAcknowledgedCorruptUnknowns(alert);
        } else {
          const seededLedger = new SendLedger({ dataDir: this.deps.config.dataDir });
          alert = readCorruptLedgerAlert(this.deps.config.dataDir) ?? seededLedger.readCorruptAlert() ?? alert;
        }
      }
    }
    this.providerV3InitError = undefined;
    this.changed();
    return {
      ok: true,
      acknowledged: true,
      quarantinedFile: alert.quarantinedFile,
      affectedConversations: alert.affectedConversations,
      unparseable: alert.unparseable,
      alert,
    };
  }

  /** Returns the active Provider V3 initialization/ledger failure when V3 is enabled, or undefined if healthy/off. */
  getProviderV3Failure(): string | undefined {
    if (!this.providerV3Required) return undefined;
    const injectedErr = typeof this.deps.providerV3Error === 'function' ? this.deps.providerV3Error() : this.deps.providerV3Error;
    if (injectedErr) return safe(injectedErr);
    if (this.providerV3InitError) return safe(this.providerV3InitError);
    if (!this.providerV3) return 'Provider V3 is enabled but unavailable; refusing silent fallback to v1.';
    return undefined;
  }

  /** Opt-in Option 3 Provider V3 facade when enabled behind LATTICE_NATIVE_PROVIDER_V3; undefined when OFF (default). */
  get providerV3(): ProviderV3Facade | undefined {
    const injected = typeof this.deps.providerV3 === 'function' ? this.deps.providerV3() : this.deps.providerV3;
    const facade = injected ?? this.ownedProviderV3;
    if (facade) {
      this.bindProviderV3Facade(facade);
    }
    return facade;
  }
  /** Truthful routing status for `GET /api/native-hosts/status`: `'ready-v3-facade'` before first turn, `'live-v3-facade'` only after a turn routes, `'error'` on init failure. */
  providerV3RoutingSummary(): { readonly bound: boolean; readonly active: boolean; readonly routing: ProviderV3RoutingMode; readonly error?: string } {
    const failure = this.getProviderV3Failure();
    if (failure) return { bound: false, active: false, routing: 'error', error: failure };
    const facade = this.providerV3;
    if (!facade) return { bound: false, active: false, routing: 'off' };
    const status = facade.getSanitizedStatus();
    return { bound: facade.isBoundToManagedSessions, active: status.active, routing: status.routing };
  }
  /** Told when a turn's result is recorded (2026-10-27): Windows notifications for replies. It can never affect the turn. */
  turnEnded?: (session: ManagedSession, action: ManagedAction, turn: AgentTurn) => void;
  /** Herdr H3 (2026-11-07): told once per transition a worker cannot report itself (the room feed's attention records).
   * Observation only: it never sends, and notes from before a listener exists (a restart) wait in a bounded backlog. */
  attention?: (note: ManagedAttentionNote) => void;
  private readonly attentionBacklog: ManagedAttentionNote[] = [];
  /** Told after an agent's configuration changed through configure (2026-11-07: a teammate's permissions edited on an
   * existing team): the team records the change in its activity. Observation only, after the change is stored. */
  configured?: (session: ManagedSession, before: ManagedConfig) => void;
  /** The owner's Swarm approval that goes with a model kept for the next reply (chooseModel); a restart forgets it, and the run asks again. */
  private nextApprovals = new Map<string, (session: ManagedSession, next: ManagedConfig) => ManagedSession['swarmApproval']>();

  constructor(private readonly deps: ManagedDependencies) {
    this.custody = new RuntimeCustody(deps.operations.dir, deps.operations.state.managed, deps.custodyWriter, deps.custodyInspectProcess ?? deps.inspectProcess);
    this.kept = new KeptProcesses(deps.operations.dir, this.boot, this.keptJobs, deps.inspectProcess ?? inspectWindowsProcess, deps.custodyWriter);
    this.kept.changed = () => this.changed();
    this.componentStore = new ManagedComponents(deps.config.dataDir, deps.componentWriter);
    this.custody.keptHolds = () => this.kept.holds();
    const testV3OptIn = deps.providerV3Enabled !== false && isTestProviderV3Enabled();
    this.providerV3Required = Boolean(deps.providerV3Enabled || deps.providerV3 || testV3OptIn);
    // When constructed directly in Vitest with explicit switch-ON opt-in (`LATTICE_NATIVE_PROVIDER_V3=on` + `LATTICE_TEST_ALLOW_PROVIDER_V3=on`)
    // and no injected `deps.providerV3` (and not explicitly disabled via `providerV3Enabled: false`), bind an owned ProviderV3Facade with default drivers on the real `dataDir`.
    // Fault 4: If facade/ledger initialization fails, record the error explicitly and NEVER silently fall back to v1!
    if (!deps.providerV3 && testV3OptIn) {
      try {
        const owned = new ProviderV3Facade({ dataDir: deps.config.dataDir, preferRuntimeHost: false, externalPauseAuthority: true });
        const claudeSetup = this.claudeSetup();
        const codexBin = deps.providers.resolve('codex');
        const codexRouteOpt = deps.config.providers.codexManagedRoute;
        const agyBin = deps.providers.resolve('antigravity');
        const grokBin = deps.providers.resolve('grok');
        const openCodeBin = deps.providers.resolve('opencode');
        const hermesBin = deps.config.providers.hermesBinary;
        registerDefaultV3Drivers(owned, {
          dataDir: deps.config.dataDir,
          claude: {
            ...(claudeSetup.bin ? { installedBinary: toClaudeBinarySpec(claudeSetup.bin, claudeSetup.configured) } : {}),
            ...(claudeSetup.fallback ? { bundledBinary: toClaudeBinarySpec(claudeSetup.fallback, false, 'bundled') } : {}),
            ...(claudeSetup.route ? { route: claudeSetup.route } : {}),
            ...(claudeSetup.profile ? { profile: claudeSetup.profile } : {}),
            transcriptRestoreProvider: (spec) => this.resolveClaudeTranscriptRestore(spec),
            onBackgroundShellHandoff: (handoff) => this.handleV3BackgroundShellHandoff(handoff).then(() => undefined),
          },
          ...(codexBin || codexRouteOpt ? { codex: { ...(codexBin ? { binary: codexBin } : {}), ...(codexRouteOpt ? { route: codexRouteOpt } : {}) } } : {}),
          ...(agyBin ? { antigravity: { bin: agyBin, resolveBin: () => deps.providers.resolve('antigravity') ?? undefined }, antigravityPerTurn: { bin: agyBin } } : { antigravity: { resolveBin: () => deps.providers.resolve('antigravity') ?? undefined } }),
          ...(grokBin ? { grok: { bin: grokBin, resolveBin: () => deps.providers.resolve('grok') ?? undefined } } : { grok: { resolveBin: () => deps.providers.resolve('grok') ?? undefined } }),
          ...(openCodeBin
            ? {
                opencode: {
                  bin: openCodeBin,
                  resolveBin: () => deps.providers.resolve('opencode') ?? undefined,
                  openCode: {
                    localRoute: (spec) => (spec.config ? this.openCodeLocalRoute(spec.config) : undefined),
                    onKeptSiblings: (handoff) => this.handleV3OpenCodeKeptSiblings(handoff).then(() => undefined),
                  },
                },
              }
            : {
                opencode: {
                  resolveBin: () => deps.providers.resolve('opencode') ?? undefined,
                  openCode: {
                    localRoute: (spec) => (spec.config ? this.openCodeLocalRoute(spec.config) : undefined),
                    onKeptSiblings: (handoff) => this.handleV3OpenCodeKeptSiblings(handoff).then(() => undefined),
                  },
                },
              }),
          localStrata: {
            url: deps.config.local?.strataUrl ?? DEFAULT_STRATA_URL,
            keyEnv: deps.config.local?.keyEnv ?? 'STRATA_API_KEY',
            resolveEndpoints: () => {
              const fallbackUrl = this.deps.config.local?.strataUrl ?? DEFAULT_STRATA_URL;
              return {
                endpoints: withLiveEndpoints(
                  this.deps.config.local?.endpoints,
                  fallbackUrl,
                  this.deps.liveLocalEndpoints?.() ?? [],
                ),
                fallbackUrl,
                defaultKeyEnv: this.deps.config.local?.keyEnv ?? 'STRATA_API_KEY',
              };
            },
            resolveEndpoint: () => ({
              url: deps.config.local?.strataUrl ?? DEFAULT_STRATA_URL,
              keyEnv: deps.config.local?.keyEnv ?? 'STRATA_API_KEY',
            }),
            dataDir: deps.config.dataDir,
          },
          localHermes: {
            ...(hermesBin ? (() => { const resolved = resolveBinary(hermesBin); return resolved ? { bin: resolved } : {}; })() : {}),
            resolveBin: () => {
              const b = deps.config.providers.hermesBinary;
              return b ? resolveBinary(b) : undefined;
            },
          },
        });
        this.ownedProviderV3 = owned;
        this.bindProviderV3Facade(owned);
      } catch (err) {
        this.providerV3InitError = safe(err instanceof Error ? err.message : String(err));
      }
    } else if (deps.providerV3) {
      try {
        const initial = typeof deps.providerV3 === 'function' ? deps.providerV3() : deps.providerV3;
        if (initial) this.bindProviderV3Facade(initial);
      } catch (err) {
        this.providerV3InitError = safe(err instanceof Error ? err.message : String(err));
      }
    }
    deps.operations.protectedManagedActions = () => this.custody.all().map(record => record.actionId);
    if (deps.providers?.runner) {
      deps.providers.runner.executionGuard = (cwd, actionId, access) => { deps.operations.assertExecutionAvailable(); this.custody.assertWriter(cwd, actionId, deps.providers.runner.cooperatingLegacyIds(), access); };
      deps.providers.runner.legacyCustody = { reserve: turn => this.custody.reserveLegacy(turn, deps.providers.runner.cooperatingLegacyIds()), notStarted: id => this.custody.legacyNotStarted(id), exited: (turn, cooperative) => this.custody.legacyExited(turn, cooperative), unresolved: () => this.custody.unresolved().some(record => record.origin === 'legacy') };
    }
    if (deps.operations.readOnly || !this.custody.recoveryAvailable()) return;
    const state = deps.operations.state.managed;
    if (state.version !== 1) throw coded('A newer version of the app saved these agents. Nothing was activated.', 'UNAVAILABLE');
    if (state.sessions.some(s => { const r = this.custody.get(s.id); return r?.nativeId && s.binding.nativeId && r.nativeId !== s.binding.nativeId; })) { deps.operations.readOnly = true; deps.operations.readOnlyReason = 'Native identity conflicts with durable custody. Preserve the full data folder; all execution is fenced.'; return; }
    // Only the current journal paired to this turn can release its projected SQL hold.
    deps.operations.attachManagedCustody((session, actions) => {
      if (!this.custody.recoveryAvailable()) return;
      const record = this.custody.get(session.id);
      return record && custodyPairing(session, actions, record) === 'matched' ? record : undefined;
    });
    const restarted: Array<[ManagedAction, 'unknown' | 'cancelled']> = [];
    deps.operations.mutate((s) => {
      for (const action of s.managed.actions) {
        const custody = this.custody.get(action.sessionId);
        const session = s.managed.sessions.find(x => x.id === action.sessionId);
        // A released record that says input was never submitted is stronger evidence than a lost service acknowledgement.
        // Preserve the exact safe fact across restart: this send did not reach a runtime and may be ended or restored.
        if (session && releasedBeforeSubmission(session, action, custody)) { action.delivery = 'failed'; action.stage = 'terminal'; action.error = releasedBeforeSubmissionError(action); action.terminalResult = { state: 'failed', error: action.error }; restarted.push([action, 'cancelled']); }
        else if (action.delivery === 'transmitting') { action.delivery = 'unknown'; action.error = RESTART_UNACKNOWLEDGED; restarted.push([action, 'unknown']); }
        else if (action.delivery === 'pending') { action.delivery = 'cancelled'; action.failureCode = 'CANCELLED'; action.stage = 'terminal'; action.error = 'Unsent request retained after restart. Send deliberately again if needed.'; restarted.push([action, 'cancelled']); }
      }
      for (const request of s.managed.requests) if (['pending', 'responding', 'sent'].includes(request.state)) request.state = request.state === 'pending' ? 'expired' : 'unknown';
      for (const session of s.managed.sessions) {
        const custody = this.custody.get(session.id);
        if (custody?.nativeId && !session.binding.nativeId) session.binding.nativeId = custody.nativeId;
        if (custody?.nativeId === session.binding.nativeId && custody?.nativeId) session.binding.nativeIdentityReserved = !custody.submitted ? custody.nativeIdentityReserved : undefined;
        if (session.binding.nativeId) session.binding.nativeIdentityRequired = false;
        else if (custody?.submitted) session.binding.nativeIdentityRequired = true;
        const action = s.managed.actions.find(a => a.id === custody?.actionId && a.generation === custody?.generation);
        if (action && custody?.turn && (!action.terminalResult || action.terminalResult.state === 'unknown') && custody.turn.state !== 'unknown') {
          action.terminalResult = structuredClone(custody.turn);
          if (session.binding.generation === custody.generation) { session.execution = custody.turn.state; session.activeAction = undefined; session.error = custody.turn.error; }
        }
        if (action && custody?.state === 'released' && custody.turn?.state === 'interrupted' && custody.turn.inputNotSubmitted === true
          && stoppedBeforeClaudeInput(session, action, custody, s.managed.actions)) {
          session.binding.nativeIdentityRequired = false;
          action.delivery = 'cancelled'; action.stage = 'terminal'; action.error = custody.turn.error;
        }
        if (custody && ['released', 'attested'].includes(custody.state)) session.exitConfirmedFor = custody.actionId;
        if (custody?.state === 'released' && custody.submitted === false && session.activeAction === custody.actionId) {
          const action = s.managed.actions.find(a => a.id === custody.actionId && a.sessionId === session.id && a.generation === custody.generation);
          if (action && action.delivery === 'failed' && action.stage === 'terminal' && action.terminalResult?.state === 'failed') { session.execution = 'failed'; session.activeAction = undefined; session.error = action.error; }
        }
        // An attestation is the user's verdict on that action (2026-11-04, the owner: "That needs to be fixed", after a failed
        // Polaris start held up an install twice): applied here the way `verdict` applies one, so an unresolved outcome
        // whose custody he has already attested never asks him again. Provider delivery stays what it was.
        if (session.execution === 'unknown' && custody?.state === 'attested' && custody.attestation && session.activeAction === custody.actionId) {
          const attested = s.managed.actions.find(a => a.id === custody.actionId && a.sessionId === session.id);
          session.recovery = { actionId: custody.actionId, source: 'user', verdict: `attested: ${custody.attestation.note}`, at: custody.attestation.at };
          session.execution = 'interrupted'; session.activeAction = undefined; session.updatedAt = now();
          if (attested) attested.error = `You confirmed its programs had stopped. Delivery is still ${attested.delivery}. ${custody.attestation.note}`;
          const v3OnBoot = this.providerV3;
          if (v3OnBoot && v3OnBoot.listUnresolvedUnknown(session.id).some((u) => u.operationId === custody.actionId)) {
            try { v3OnBoot.resolveUnknownTurn(custody.actionId, { source: 'user', verdict: `attested: ${custody.attestation.note}`, finalStatus: 'cancelled' }); } catch { /* already settled */ }
          }
        }
        session.connection = 'disconnected'; session.binding.writer = 'unknown';
        if (ACTIVE.has(session.execution)) { session.execution = 'unknown'; const running = s.managed.actions.find(a => a.id === session.activeAction); if (running) restarted.push([running, 'unknown']); }
      }
    });
    for (const id of deps.operations.identityHolds) this.tryIdentityRecovery(id);
    for (const [action, kind] of restarted) this.noteAttention(action, kind, 'restart');
    // Recovery never re-sends a command. It only reconciles a previously committed input with its journal record.
    for (const action of this.state.actions.filter(a => a.messageEventPending)) this.recordInputMessage(action);
    // A runtime started ahead of a send that was still unresolved when the service stopped (package C): it never had input;
    // each recorded process is looked at by its exact identity, ended if still there, and its earlier record put back, or
    // left for the owner's inspection when that cannot be confirmed (custody.ts reconcileWarm)
    for (const id of this.custody.warmAtBoot.splice(0)) void this.trackAdmission(this.custody.reconcileWarm(id).then(() => this.changed(), () => undefined));
    // Kept processes recorded by an earlier start (kept-processes.ts): each settled by the exact identity of its processes,
    // then looked at once a minute while any is kept (never in a loop; Runtime custody also looks when it is opened)
    if (this.kept.list().length) void this.trackAdmission(this.kept.reconcileAtBoot().then(() => this.changed(), () => undefined));
    this.keptLook = setInterval(() => { if (this.kept.list().length && !this.closing) void this.kept.look(true).catch(() => undefined); }, KEPT_LOOK_MS);
    this.keptLook.unref?.();
  }

  private get state() { return this.deps.operations.state.managed; }
  /** Herdr H3: a send's transition, once; an action that already completed a reply item is news through message.created. */
  private noteAttention(action: ManagedAction, kind: ManagedAttentionNote['kind'], state: string) {
    if (action.kind !== 'send' || (kind !== 'awaiting_approval' && kind !== 'awaiting_input' && [...this.state.events, ...this.pendingEvents].some(e => e.actionId === action.id && e.detail?.aosMessageComplete === true))) return;
    const note: ManagedAttentionNote = { sessionId: action.sessionId, actionId: action.id, actionKey: action.key, kind, state };
    if (!this.attention) { if (this.attentionBacklog.length < 200) this.attentionBacklog.push(note); return; }
    try { this.attention(note); } catch { /* an observer never changes the action */ }
  }
  drainAttention(): ManagedAttentionNote[] { return this.attentionBacklog.splice(0); }
  /** Notifies live subscribers after `OrchestrationStore.reloadAfterSqliteExport()` restores writable JSON state. */
  notifyStateReloaded(): void { this.changed(); }
  private mutate<T>(fn: () => T): T {
    try { const out = this.deps.operations.mutate(fn); clearTimeout(this.noteTimer); this.noteTimer = undefined; this.changed(); return out; }
    catch (error) {
      // A failed durable command write fences further grants/submissions, even though rollback retains identities.
      this.closing = true; this.faulted = true;
      this.deps.operations.readOnly = true; this.deps.operations.readOnlyReason = `Operational persistence failed: ${safe((error as Error).message)}. Nothing new can run, but you can still check Unfinished programs.`;
      for (const waiter of this.ackWaiters.values()) waiter.reject(coded(this.deps.operations.readOnlyReason, 'UNKNOWN')); this.ackWaiters.clear();
      for (const live of this.handles.values()) void live.handle.close().catch(() => undefined);
      throw error;
    }
  }
  /**
   * A change that guards nothing (a stage's label, a stage's time, a retry's note), made in memory now and written with the
   * next durable write of the operational store, or by itself within NOTE_SAVE_MS when none comes (send speed, 2026-11-12:
   * state.json is rewritten whole on every write, 10 to 15 times before a turn's first output). Never used for what must be
   * on disk before what follows it: the durable intent before transmission, the operational generation before a process is
   * owned, an acknowledgement, a native identity or the "before" evidence at submission. A failed write of it seals
   * execution exactly as the write it replaces would have.
   */
  private note(fn: () => void) {
    fn();
    // the page's stream reads what is in memory: it is told now, not when the write comes (packages A and B together)
    this.changed();
    if (this.noteTimer || this.faulted || this.deps.operations.readOnly) return;
    this.noteTimer = setTimeout(() => { this.noteTimer = undefined; if (this.faulted || this.deps.operations.readOnly) return; try { this.mutate(() => undefined); } catch { /* mutate has sealed execution */ } }, NOTE_SAVE_MS);
    this.noteTimer.unref?.();
  }
  /** The send's stage times onto its action, inside a write (or note) made anyway. */
  private stampOn(action: ManagedAction) { const timing = this.timing.get(action.id); if (timing) action.timing = timing; }
  /** A wait of a runtime's start on its MCP servers (contract.ts McpWait, mcp-reach), on the send's stage times
   * (shared/timing.ts mcpWaitWords): its span under the first free of MCP_WAIT_KEYS, and each server that held it under
   * mcp:<name>, or mcp!:<name> for one that failed, the longest time kept. A wait under MCP_WAIT_SHOWN_MS is not kept. */
  private mcpWaited(actionId: string, wait: McpWait) {
    const at = this.timing.at(actionId);
    if (at === undefined || !Number.isFinite(wait.from) || !Number.isFinite(wait.to)) return;
    // servers a turn's message did not wait for (2026-11-16): when it went in, and each one's outcome after it (mcpLate:,
    // mcpLate!: failed, mcpLate?: still connecting; 0 until it is known), never as a wait that held the start
    const named = wait.servers.filter((x) => /^[A-Za-z0-9_.-]{1,64}$/.test(x.name) && Number.isFinite(x.ms) && x.ms >= 0).slice(0, MCP_WAIT_NAMED);
    if (wait.beside === 'left') { this.timing.put(actionId, 'mcpLeft', wait.from - (Date.now() - at)); for (const server of named) this.timing.put(actionId, `mcpLate?:${server.name}`, 0); return; }
    if (wait.beside === 'late') { for (const server of named) this.timing.put(actionId, `${server.pending ? 'mcpLate?:' : server.failed ? 'mcpLate!:' : 'mcpLate:'}${server.name}`, server.ms); return; }
    // a listing beside the turn (2026-11-14): when it was asked and how long it took, never as a wait that held the start
    if (wait.beside) { const origin = Date.now() - at; if (wait.beside === 'asked') this.timing.put(actionId, 'mcpBesideAsked', wait.from - origin); else this.timing.put(actionId, 'mcpBeside', [wait.from - origin, wait.to - origin]); return; }
    if (wait.to - wait.from < MCP_WAIT_SHOWN_MS) return;
    const origin = Date.now() - at, held = this.timing.get(actionId) ?? {}, key = MCP_WAIT_KEYS.find((k) => held[k] === undefined);
    if (!key) return;
    this.timing.put(actionId, key, [wait.from - origin, wait.to - origin]);
    for (const server of named) {
      const name = `${server.failed ? 'mcp!:' : 'mcp:'}${server.name}`, had = held[name];
      this.timing.put(actionId, name, Math.max(typeof had === 'number' ? had : 0, server.ms));
    }
  }
  availability() { return this.deps.operations.readOnlyReason ?? this.custody.unavailable ?? (this.faulted ? 'Execution is sealed after a persistence or stream-coverage failure. Keep the whole data folder as it is. You can still check Unfinished programs.' : this.closing ? 'Lattice Aspect is closing. You can still check Unfinished programs.' : undefined); }
  assertExecution(cwd?: string) { this.deps.operations.assertExecutionAvailable(); this.custody.assertAvailable(); if (this.closing) throw coded(this.availability()!, 'UNAVAILABLE'); if (cwd) this.custody.assertWriter(cwd, undefined, this.deps.providers.runner.cooperatingLegacyIds()); }
  private assertOpen(id?: string) {
    this.assertExecution();
    if (id) this.assertIdentity(this.get(id).id);
  }

  private assertIdentity(id: string) {
    const reason = this.deps.operations.identityHoldReason(id);
    if (reason) throw coded(reason, 'CONFLICT');
  }

  private tryIdentityRecovery(id: string) {
    if (!this.deps.operations.identityHoldReason(id) || !this.custody.recoveryAvailable()) return;
    const s = this.get(id), record = this.custody.get(id);
    if (record?.state !== 'released' || !record.submitted || this.attached(id) || this.starting.has(id)
      || custodyPairing(s, this.state.actions, record) !== 'matched') return;
    const action = this.state.actions.find(a => a.sessionId === id && a.kind === 'send' && a.id === record.actionId);
    if (!action || !action.generation || action.generation !== record.generation
      || !action.terminalResult || action.terminalResult.state !== record.turn?.state) return;
    this.deps.operations.reconcileIdentityRelease(record);
  }
  private attached(id: string) { return [...this.handles.values()].some((live) => live.turn.sessionId === id); }
  /**
   * Whether a turn of this conversation is still being finished: finished() has its result and has not yet let go (its
   * close, and a forced end after it, included). Its runtime may have exited already, its custody released and its handle
   * let go (attached is false), while the conversation no longer reads as active: a send launched in that gap was launched
   * a second time by finished() (2026-11-20 cross-check, C1). Every decision to launch a send reads this beside attached;
   * attached itself keeps its meaning for custody, archive, recovery and status.
   */
  private finishingTurn(id: string) { for (const entry of this.finishing.values()) if (entry.sessionId === id) return true; return false; }
  private unsettled(s: ManagedSession) { return !!this.deps.operations.identityHoldReason(s.id) || ACTIVE.has(s.execution) || s.execution === 'unknown' || !!this.unresolvedV3Unknown(s) || this.starting.has(s.id) || this.attached(s.id) || this.state.actions.some((a) => a.sessionId === s.id && a.delivery === 'pending'); }
  get(id: string): ManagedSession { const s = this.state.sessions.find((item) => item.id === id || item.key === id); if (!s) throw coded('Managed session not found.', 'NOT_FOUND'); return s; }
  /** Metadata bridge reads only the already committed bounded journal. */
  messageJournal() { const history = this.deps.operations.managedHistory; return { head: history.nextSeq - 1, oldest: history.events[0]?.seq ?? history.nextSeq, events: history.events }; }
  onMessageJournal(listener: (events: readonly ManagedEvent[]) => void) { return this.deps.operations.managedHistory.onAppend(listener); }
  messageTextForObservation(event: ManagedEvent): string {
    if (event.kind === 'user') return (event.actionId && (this.state.actions.find(a => a.id === event.actionId) ?? this.deps.operations.managedHistory.actionById(event.actionId))?.text) || event.text;
    return this.deps.operations.managedHistory.events.filter(e => e.actionId === event.actionId && e.kind === 'text' && e.itemId === event.itemId && e.seq < event.seq).map(e => e.text).join('');
  }
  messageHistoryAvailable() { return !this.deps.operations.readOnly; }
  retainedMessage(sessionId: string, messageSeq: number): { session: ManagedSession; at: string; from: 'user' | 'agent' | 'external'; text: string; complete: boolean } {
    if (!this.messageHistoryAvailable()) throw coded('The app couldn’t load the message history for this conversation.', 'UNAVAILABLE');
    const session = this.get(sessionId);
    if (session.archivedAt) throw coded('This conversation is archived.', 'NOT_FOUND');
    const history = this.deps.operations.managedHistory, event = history.events.find(e => e.sessionId === sessionId && e.seq === messageSeq);
    if (!event || !event.actionId) throw coded('Message is not retained.', 'NOT_FOUND');
    if (event.kind === 'user' && ['user', 'handoff', 'room', 'aura', 'agent-review', 'swarm'].includes(String(event.detail?.provenance))) {
      const action = this.state.actions.find(a => a.id === event.actionId) ?? history.actionById(event.actionId);
      return { session, at: event.observedAt, from: event.detail?.provenance === 'aura' ? 'external' : event.detail?.provenance === 'agent-review' || event.detail?.provenance === 'swarm' ? 'agent' : 'user', text: action?.text ?? event.text, complete: typeof action?.text === 'string' };
    }
    if (event.kind !== 'state' || event.detail?.aosMessageComplete !== true || event.detail.provenance !== 'agent') throw coded('Message is not retained.', 'NOT_FOUND');
    const parts = history.events.filter(e => e.actionId === event.actionId && e.kind === 'text' && e.itemId === event.itemId && e.seq < event.seq);
    const inputRetained = history.events.some(e => e.actionId === event.actionId && e.kind === 'user' && e.seq < event.seq);
    let text = '', item: string | undefined;
    for (const part of parts) { if (text && part.itemId && item && part.itemId !== item) text += '\n\n'; text += part.text; item = part.itemId ?? item; }
    return { session, at: event.observedAt, from: 'agent', text, complete: inputRetained && event.detail?.aosRecoveredPartial !== true };
  }
  /** After restart, retain an explicitly partial observation of output that never reached a completion marker. */
  recoverUnmarkedMessages() {
    const records = this.deps.operations.managedHistory.events, grouped = new Map<string, Set<string | undefined>>();
    for (const event of records) if (event.kind === 'text' && event.text.trim() && event.actionId) { const items = grouped.get(event.actionId) ?? new Set(); items.add(event.itemId); grouped.set(event.actionId, items); }
    for (const [id, items] of grouped) {
      const action = this.state.actions.find(a => a.id === id) ?? this.deps.operations.managedHistory.actionById(id);
      if (!action) continue;
      const session = this.state.sessions.find(s => s.id === action.sessionId);
      if (!session || this.attached(session.id) || this.starting.has(session.id) || session.activeAction === action.id && session.execution !== 'unknown') continue;
      for (const item of items) this.completeMessage(session, action, item, true);
    }
  }
  /** durable false (a send being admitted, send speed 2026-11-12): the flag that the journal record is still to be made is
   * cleared in memory and written with the next write. It guards nothing once the record is in the journal: at a restart
   * a flag still on disk only finds that record and clears itself. */
  private recordInputMessage(action: ManagedAction, durable = true) {
    const pending = action.messageEventPending;
    if (!pending) return;
    if (!['user', 'handoff', 'room', 'aura', 'agent-review', 'swarm'].includes(pending.provenance) || typeof action.text !== 'string') throw coded('Saved message origin or content is unavailable; preserve the pending evidence.', 'UNAVAILABLE');
    const history = this.deps.operations.managedHistory;
    if (!history.events.some(e => e.actionId === action.id && e.kind === 'user' && e.sourceId === action.id)) {
      const seq = history.nextSeq, generation = action.generation ?? this.boot;
      this.deps.operations.appendManagedEvents([{ seq, id: `${generation}:${seq}`, sessionId: action.sessionId, actionId: action.id, generation, sourceId: action.id,
        kind: 'user', observedAt: action.createdAt, text: safe(action.text), detail: { provenance: pending.provenance, ...(action.attachments ? { attachments: action.attachments } : {}), ...(action.reply ? { reply: sanitize(action.reply) } : {}) } }]);
    }
    if (durable) this.mutate(() => { delete action.messageEventPending; });
    else this.note(() => { delete action.messageEventPending; });
  }
  find(provider: Backend, id: string) { return this.state.sessions.find((s) => s.provider === provider && (s.id === id || s.binding.nativeId === id)); }
  private projectReadSession(s: ManagedSession): ManagedSession {
    const fn = this.deps.agentRegistryShadow?.projectReadSession;
    if (!fn) return s;
    try { return fn(s); } catch { return s; }
  }
  private notifyAgentRegistryShadow(kind: 'create' | 'configure' | 'rename' | 'archive' | 'unarchive', session: ManagedSession): void {
    // Multi-session persistent agents (R5(b)) share one persistent agentId and manage their own execution_sessions rows;
    // never let single-session shadow upsert overwrite their agent_id or spawn a duplicate agents row.
    if (session.agentId) return;
    try { this.deps.agentRegistryShadow?.onSessionMutation?.({ kind, session }); } catch { /* shadow observe-only */ }
  }
  list() {
    const visible = this.state.sessions.filter((s) => !s.archivedAt || this.needsRecovery(s));
    const batchFn = this.deps.agentRegistryShadow?.projectReadSessions;
    if (batchFn) {
      try { return batchFn(visible); } catch { /* fall back to per-session projection */ }
    }
    return visible.map((s) => this.projectReadSession(s));
  }
  private needsRecovery(s: ManagedSession) { const r = this.custody.get(s.id); return s.execution === 'unknown' || !!this.unresolvedV3Unknown(s) || ACTIVE.has(s.execution) || !!r && !['released', 'attested'].includes(r.state) && !this.warmRecord(s.id, r); }
  all() { return this.state.sessions; }
  custodyFor(id: string) { const held = this.custody.get(id); return { record: held && this.warmRecord(id, held) ? held.warm?.prior : held, unavailable: this.custody.unavailable, recoveryAvailable: this.custody.recoveryAvailable(), availability: this.availability(), shuttingDown: this.quitting }; }
  retryCustodyPersistence() { this.custody.retryPersistence(); return { availability: this.availability() }; }
  /** Kept processes (kept-processes.ts): every one, looked at first (at most every few seconds, bounded). */
  async keptView() { await Promise.race([this.kept.look().catch(() => undefined), new Promise(resolve => setTimeout(resolve, 5_000).unref?.())]); return this.kept.view(); }
  /** The owner's Stop on one kept process: its whole job ended; says what it did, or plainly that it could not. */
  stopKept(id: string) { return this.kept.stop(id); }
  /** The owner's word that an unproven kept process has ended (his note): its folder is free. */
  attestKept(id: string, note: string) { return this.kept.attest(id, safe(note)); }
  /** A kept ledger that cannot be read, set aside by the owner (renamed, never deleted). */
  setAsideKept(note: string) { return this.kept.setAside(safe(note)); }
  async inspectCustody(id: string, actionId: string, revision: number) { const value = await this.custody.inspect(id, actionId, revision); this.releaseRecovered(id); return value; }
  async endCustody(id: string, actionId: string, revision: number, key: string) {
    const live = this.handles.get(actionId), record = this.custody.exact(id, actionId), probe = record.openCodeProbe;
    if (probe && !canRetryOpenCodeProbe(probe)) throw probeOwnerRefusal({ id, name: this.get(id).title }, hasOpenCodeProbe(probe) ? 'active' : 'prior');
    const end = probe ? async () => (await retryOpenCodeProbe(probe)).tree
      : live?.handle.endOwned && live.handle.generation === record.generation ? () => live.handle.endOwned!().then(() => live.handle.tree?.()) : undefined;
    const value = await this.custody.end(id, actionId, revision, key, end);
    const stage = probe && value.state === 'released' ? releaseRetainedOpenCodeProbe(probe)?.catch(() => undefined) : undefined;
    if (this.get(id).exitConfirmedFor !== actionId) this.releaseRecovered(id);
    if (stage) await stage;
    return value;
  }
  attestCustody(id: string, actionId: string, revision: number, note: string, acceptUncertainty: boolean) {
    const record = this.custody.get(id), probe = record?.actionId === actionId && record.openCodeProbe;
    if (probe && hasOpenCodeProbe(probe)) throw coded(probeOwnerRefusal({ id, name: this.get(id).title }, canRetryOpenCodeProbe(probe) ? 'held' : 'active').message, 'CONFLICT');
    const value = this.custody.attest(id, actionId, revision, safe(note), acceptUncertainty); this.releaseRecovered(id); return value;
  }
  private releaseRecovered(id: string) {
    const record = this.custody.get(id); if (!record || !['released', 'attested'].includes(record.state)) return;
    this.deps.turnTools?.registry.endTurn(id, record.actionId);
    // the slot and writer lock wait while finished() is still recording this turn's result (finishing)
    const live = this.handles.get(record.actionId); if (live && this.finishing.has(record.actionId)) this.heldReleases.set(record.actionId, live.release); else live?.release();
    this.handles.delete(record.actionId); this.forcedAfterGrace.delete(record.actionId); this.cooperativeOnly.delete(record.actionId); this.reported.delete(record.actionId); this.stopAsked.delete(record.actionId); this.deps.operations.managedHistory.capacity.release(record.actionId);
    // its runtime has gone: what it changed in the vault is compared now, whether or not its result was recorded first
    this.endDirect(record.actionId);
    // the settled record goes to its action's history in this write (send speed, 2026-11-12), so the next launch, which
    // must copy it before its reservation replaces it, finds it there and needs no write of its own for it
    if (!this.faulted && !this.deps.operations.readOnly) this.mutate(() => {
      const session = this.get(id);
      session.exitConfirmedFor = record.actionId;
      session.binding.writer = 'unknown';
      const ended = this.state.actions.find(a => a.id === record.actionId);
      if (ended) ended.custody = structuredClone(record);
      // A crash can leave this launch's execution unknown. Attesting its exact probe custody permits a
      // deliberate new send in this app run. The separate stage ledger still requires Windows job evidence.
      if (record.openCodeProbe && record.state === 'attested' && record.attestation && session.execution === 'unknown' && session.activeAction === record.actionId) {
        session.recovery = { actionId: record.actionId, source: 'user', verdict: `attested: ${record.attestation.note}`, at: record.attestation.at };
        session.execution = 'interrupted'; session.activeAction = undefined; session.updatedAt = now();
      }
    });
    this.tryIdentityRecovery(id);
  }
  private runtimeExited(id: string, actionId: string) {
    const record = this.custody.exact(id, actionId);
    // a job held at a normal end (runtime-job.ts holdAfterExit) of a turn already settled is let go as before
    if (['released', 'attested'].includes(record.state)) { this.keptJobs.releaseHeld(record.generation); return; }
    const known = this.state.actions.find(a => a.id === actionId)?.terminalResult;
    if (known && !record.turn) this.custody.outcome(id, actionId, known);
    const handle = this.handles.get(actionId)?.handle;
    const cause = handle?.cleanupCause?.() ?? 'unknown';
    const resultKnown = !!record.turn && record.turn.state !== 'unknown';
    // helper-cleanup: the runtime exited by itself once its abandoned helpers (named in the tree) were gone. Any other
    // exit after a known result releases only on job evidence (custody.ts jobEmpty: readable, no live member).
    // A forced end is recorded only when the exit says it took effect: a runtime whose own exit came first (its exit then
    // still being observed, the forced end finding it gone) exited by itself, and custody says only that.
    const forced = cause === 'forced' ? this.forcedAfterGrace.get(actionId) : undefined;
    // what was done, and only that (second review of the spawn package, B2): the whole job when its end ended it, the runtime
    // alone when that job could not be ended (no longer reachable, its broker gone and not taken back, or its end refused)
    const done = handle?.tree?.()?.endedJob ? 'so the app force-stopped it and everything it started.' : 'so the app force-stopped it. The programs it started couldn’t be stopped with it.';
    const note = !forced ? undefined
      : forced.how === 'grace' ? `Force-stopped (${forced.by}): the AI tool hadn’t finished or closed ${spoken(this.forcedEndGraceMs())} after it was asked to stop, ${done}`
      : forced.how === 'closed' ? `Force-stopped (${forced.by}): its reply ended (${forced.state ?? 'unknown'}), but the AI tool didn’t close in time, ${done}`
      : forced.how === 'quit' ? `Force-stopped (${forced.by}): the AI tool didn’t close in time after it was asked to, ${done}`
      : `Force-stopped (${forced.by}): you confirmed it by name, ${done}`;
    const kept = this.keepLeftRunning(id, actionId, record, handle, !!forced);
    this.custody.exited(id, actionId, resultKnown && !record.ending && (cause === 'cooperative' || cause === 'helper-cleanup'), cause, handle?.tree?.(), resultKnown, note, kept ? { name: keptName(kept), live: kept.live } : undefined);
    clearTimeout(this.cleanupRetries.get(actionId)); this.cleanupRetries.delete(actionId);
    this.releaseRecovered(id);
  }
  /**
   * Kept processes (the owner, 2026-11-20): what a turn left running at its normal end, held in its
   * own job at the runtime's exit (runtime-job.ts holdAfterExit), is kept as a named process of the conversation when every
   * condition holds: the turn's result is known and finished; nothing forced its end (Stop, the watchdog, the idle limit,
   * Quit, a custody End); Agentic OS holds every job it left; every process still running is named by exact identity; and
   * the conversation and the app have room (kept-processes.ts). Otherwise the jobs are let go as before and custody settles
   * the exit by its own rules, an unclean one with leftovers staying unresolved. Never throws.
   */
  private keepLeftRunning(id: string, actionId: string, record: ReturnType<RuntimeCustody['exact']>, handle: RuntimeHandle | undefined, forced: boolean) {
    const jobs = this.keptJobs, held = jobs.heldFor(record.generation);
    if (!held.length) return undefined;
    const s = this.state.sessions.find(x => x.id === id);
    const named = held.every(h => h.atExit.live > 0 && h.atExit.live <= 16 && (h.atExit.survivors ?? []).length === h.atExit.live && (h.atExit.survivors ?? []).every(p => !!p.executable && /still running/.test(p.reason ?? '')));
    const normal = record.turn?.state === 'finished' && !record.ending && !forced && !this.stopAsked.has(actionId) && !this.forcedAfterGrace.has(actionId) && !jobs.isForced(record.generation);
    if (!s || !normal || !named || this.closing || this.faulted) { jobs.releaseHeld(record.generation); return undefined; }
    const room = this.kept.room(id);
    if (!room.conversation || !room.all) { jobs.releaseHeld(record.generation); return undefined; }
    const keys = jobs.claimHeld(record.generation);
    let commands: string[] = [];
    try { commands = [...held.flatMap(h => (h.command ? [h.command] : [])), ...(handle?.leftRunning?.() ?? [])]; } catch { commands = held.flatMap(h => (h.command ? [h.command] : [])); }
    try { return this.kept.keep({ sessionId: id, actionId, generation: record.generation, provider: s.provider, agent: s.title, cwd: s.cwd, keys, atExit: held.map(h => h.atExit), commands }); }
    catch {
      // not kept after all (the ledger could not be saved): each job goes the way it went before, as releaseHeld would
      for (const key of keys) { const command = held.find(h => h.key === key)?.command; if (command) void jobs.endJob(key).finally(() => jobs.detach(key)); else jobs.detach(key); }
      return undefined;
    }
  }
  /** After a completed turn whose runtime did not exit: look again (bounded) for abandoned helpers of its job. A failed
   * retry only refreshes the evidence; custody stays held until the runtime's exit is observed. */
  private scheduleCleanupRetry(id: string, actionId: string, attempt = 1) {
    if (attempt > 2 || this.closing) return;
    clearTimeout(this.cleanupRetries.get(actionId));
    this.cleanupRetries.set(actionId, setTimeout(() => {
      this.cleanupRetries.delete(actionId);
      const live = this.handles.get(actionId); if (!live) return;
      void live.handle.close().then(() => this.runtimeExited(id, actionId), () => {
        const tree = live.handle.tree?.(); if (tree) { try { this.custody.tree(id, actionId, tree); } catch { /* evidence refresh only */ } }
        this.scheduleCleanupRetry(id, actionId, attempt + 1);
      });
    }, attempt === 1 ? 15_000 : 45_000));
  }
  /** A scoped, user-chosen end of one exact process that still holds this runtime open (a recorded blocker). While the
   * runtime's job is attached the process must be a member of it; otherwise only an exact Codex file helper with the
   * recorded identity can be ended. The runtime's own exit is then observed before custody is released. */
  async endCustodyProcess(id: string, actionId: string, revision: number, pid: number, createdAt: string) {
    const record = this.custody.exact(id, actionId, revision);
    const blocker = record.tree?.blockers?.find(b => b.pid === pid && b.createdAt === createdAt);
    if (!blocker?.executable) throw coded('That program isn’t on the list of programs blocking this AI tool. Refresh the tool’s status.', 'STALE');
    const live = this.handles.get(actionId);
    const result = live?.handle.endMember && live.handle.generation === record.generation
      ? await live.handle.endMember({ pid, createdAt, executable: blocker.executable }, false)
      : blocker.role === 'fs-helper' ? await runtimeJobs.end(undefined, { pid, createdAt, executable: blocker.executable }, true) : 'refused';
    if (result === 'refused' && !live) throw coded('After a restart only an exact Codex file helper can be ended here; check this AI tool in Unfinished programs.', 'CONFLICT');
    const at = new Date().toISOString();
    const tree = live?.handle.tree?.() ?? { ...record.tree!, blockers: record.tree!.blockers!.filter(b => b !== blocker), helpers: [...(record.tree!.helpers ?? []), ...(result === 'gone' ? [{ ...blocker, reason: undefined, ended: { at, by: 'user' as const, result } }] : [])] };
    if (result !== 'gone') { this.custody.tree(id, actionId, { ...tree, blockers: (tree.blockers ?? []).map(b => b.pid === pid && b.createdAt === createdAt ? { ...b, reason: `ending it was not confirmed (${result})` } : b) }); return { result, record: this.custody.get(id) }; }
    this.custody.tree(id, actionId, tree);
    if (live) await live.handle.close().then(() => this.runtimeExited(id, actionId), () => { const t = live.handle.tree?.(); if (t) this.custody.tree(id, actionId, t); });
    return { result, record: this.custody.get(id) };
  }
  /** What a read-only toolchain grant must never sit inside or contain (codex-toolchain.ts): operational data, indexes,
   * the canonical vault and the provider homes. Packaged app and runtime folders do not carry private data, so a Node
   * installation that also runs this service stays eligible as a toolchain. */
  private privateRoots() { return this.searchProtected().map(p => p.path); }
  /** The vault folder for direct reading in this turn (contract.ts vaultRead): only while there is a vault, the vault
   * tools are on and the trust model lets this agent read every part of it now (TrustService.readsWholeVault). */
  private vaultRead(s: ManagedSession): { path: string } | undefined {
    const root = this.deps.config.vaultPath;
    if (!root || this.deps.config.vault?.tools === false || !this.deps.trust || !fs.existsSync(root)) return undefined;
    try { return this.deps.trust.readsWholeVault(s) ? { path: root } : undefined; } catch { return undefined; }
  }
  /** The vault folder for direct writing of its notes in this turn (contract.ts vaultWrite; the owner, 2026-11-10): only with
   * direct reading, the history store that keeps what is changed, and the trust model saying now that this agent's
   * approvals are Trusted and the grants let it change every part of the vault (TrustService.writesVaultDirectly). */
  private vaultWrite(s: ManagedSession, read: { path: string } | undefined): { path: string } | undefined {
    if (!read || !this.deps.trust || !this.deps.directWrites?.ready()) return undefined;
    try { return this.deps.trust.writesVaultDirectly(s) ? { path: read.path } : undefined; } catch { return undefined; }
  }
  /** A turn whose notes were taken into the shadow (directWrites.begin), compared once when it ends, however it ends. */
  private endDirect(actionId: string) {
    // its copy is still being taken beside the runtime's start: the turn is compared once that copy has opened it
    if (this.directBegins.has(actionId)) { this.directEndAsked.add(actionId); return; }
    if (!this.directTurns.delete(actionId)) return;
    // the comparison runs in slices after any shadow work before it (vault/direct-writes.ts end); nothing waits for it here
    try { void Promise.resolve(this.deps.directWrites?.end(actionId)).catch(() => undefined); } catch { /* the next look lists what changed, for the turns open then */ }
  }
  /**
   * The copy of the notes a turn with direct writes needs (vault/direct-writes.ts begin), taken beside its runtime's start
   * (send speed, 2026-11-12) instead of before it: the runtime gets no input until the copy is complete (beforeInput joins
   * it), and a copy that cannot be taken starts the send again without direct writes, as a copy that failed before the
   * start withdrew them. An end that comes while it is being taken compares the turn once the copy has opened it.
   */
  private beginShadow(direct: Parameters<NonNullable<ManagedDependencies['directWrites']>['begin']>[0], actionId: string): Promise<{ notice?: string }> {
    const work = this.deps.directWrites!.begin(direct);
    this.directBegins.set(actionId, work);
    void work.then(() => {
      this.directBegins.delete(actionId); this.directTurns.add(actionId);
      if (this.directEndAsked.delete(actionId)) this.endDirect(actionId);
    }, () => { this.directBegins.delete(actionId); this.directEndAsked.delete(actionId); });
    return work;
  }
  /** The tool bridge for one session's turn (turn-tools.ts): this build's own entry run as Node, exactly as the context
   * bridge is launched, with only the platform variables, the service's local address and a secret, made for this turn
   * where the bridge lives only as long as the turn (bridgePerTurn), otherwise the session's. Its folder is the session's
   * own under the data folder (managed-bridge/<id>), never the system temp folder. */
  private toolBridge(s: ManagedSession, actionId: string): ToolBridge {
    const tools = this.deps.turnTools!;
    let entry = fileURLToPath(new URL('./tools-bridge.js', import.meta.url));
    const args = fs.existsSync(entry) ? [] : ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href];
    if (!fs.existsSync(entry)) entry = fileURLToPath(new URL('./tools-bridge.ts', import.meta.url));
    const env = contextBridgeEnvironment(process.env);
    env.TSX_TSCONFIG_PATH = path.join(this.deps.config.appRoot, 'tsconfig.server.json');
    env[TURN_TOOLS_URL_ENV] = tools.url?.() ?? `http://127.0.0.1:${this.deps.config.port}`;
    env[TURN_TOOLS_TOKEN_ENV] = tools.registry.open(s.id, bridgePerTurn(s) ? actionId : undefined);
    return { name: TOOL_BRIDGE_NAME, command: process.execPath, args: [...args, entry, '--turn-tools'], env, folder: path.join(this.deps.config.dataDir, 'managed-bridge', s.id) };
  }
  private turnHostTools(s: ManagedSession, action: ManagedAction) {
    const store = this.deps.attachments, generation = action.generation;
    if (s.provider !== 'claude' || action.kind !== 'send' || !action.attachments?.files.length || !store || !generation) return this.deps.hostTools?.(s, action);
    const reader = claudeAttachmentReader(store, action, () => {
      const live = this.get(s.id);
      return !this.faulted && live.activeAction === action.id && live.binding.generation === generation
        && ACTIVE.has(live.execution) && live.execution !== 'interrupt-requested' ? live : undefined;
    }, this.protectedRoots());
    return this.deps.hostTools?.(s, action, reader);
  }
  private protectedRoots(source = sourceCheckoutRoot(this.deps.config.appRoot)) {
    return [...this.privateRoots(), realpathLenient(path.dirname(process.execPath)), ...(source ? [] : [realpathLenient(this.deps.config.appRoot)])];
  }
  /**
   * The app's own stores of private data beside the data folder (third review of 2026-11-10): its backups, which hold copies
   * of the data folder (vault versions, transcripts, trust records), wherever the backups folder is configured to be; the
   * vault's history when it is kept outside the data folder; and the per-user folder the MCP gateway keeps its clients'
   * keys in (~/.agentic-os/mcp/clients.json). Protected as the data folder is.
   */
  private privateStores(): Array<{ path: string; what: string }> {
    const c = this.deps.config, p = c.paths;
    return [
      ...(p?.backups ? [{ path: p.backups, what: 'Lattice Aspect\'s backups' }] : []),
      ...(p?.vaultHistory && !isInside(c.dataDir, p.vaultHistory) ? [{ path: p.vaultHistory, what: 'the history of your notes' }] : []),
      { path: p?.userDir ?? path.join(os.homedir(), '.agentic-os'), what: 'Lattice Aspect\'s own folder (the MCP gateway\'s keys)' },
    ];
  }
  /**
   * What a search or a listing never walks into (contract.ts searchProtected; third review of 2026-11-10): the protected
   * folders that hold the owner's secrets or private data, each with what it is for the refusal to name. Kept: the data
   * folder (the page key, transcripts, the trust record), the indexes (the vault's and projects' maps), the stores beside
   * them (privateStores), the provider sign-ins (Claude's and Codex's homes, a trial or profile home) and the vault (its
   * .obsidian and .trash hold plugin keys and deleted notes, which no grant opens). Left out: the app's own code and the
   * runtime's folder (Node or the installed app), in which nothing is secret. The packaged app and runtime stay
   * protected against work and writes.
   */
  private searchProtected(): Array<{ path: string; what: string }> {
    const c = this.deps.config, claudeHome = path.resolve(process.env.CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), '.claude'));
    return [
      { path: c.dataDir, what: 'Lattice Aspect\'s data' },
      { path: c.indexesDir, what: 'Lattice Aspect\'s maps of your projects and notes' },
      ...this.privateStores(),
      ...(c.providers.codexTrial ? [{ path: c.providers.codexTrial.home, what: 'a Codex sign-in' }] : []),
      ...(c.providers.claudeProfile ? [{ path: c.providers.claudeProfile.home, what: 'a Claude sign-in' }] : []),
      { path: subscriptionProfile().home, what: 'Codex\'s settings and sign-in' },
      { path: claudeHome, what: 'Claude\'s settings and sign-in' },
      { path: path.resolve(process.env.GROK_HOME?.trim() || path.join(os.homedir(), '.grok')), what: 'Grok\'s settings and sign-in' },
      ...(c.vaultPath ? [{ path: c.vaultPath, what: 'your notes vault' }] : []),
    ].map(p => ({ ...p, path: realpathLenient(p.path) }));
  }
  /**
   * What a turn delivers of its attachments (2026-11-07): one line per file for the framed block (a file no longer kept is
   * left out), the agent's attachment folders that exist (read only), and up to the four-image cap of sniffed images
   * under 5 MB as native images too. The runtimes that read anywhere ignore the folders; the paths are in the text.
   */
  private attachmentDelivery(s: ManagedSession, action: ManagedAction) {
    const store = this.deps.attachments, a = action.attachments;
    const roots = (s.attachmentRoots ?? []).filter(r => { try { return fs.statSync(r).isDirectory(); } catch { return false; } });
    if (!store || !a?.files.length) return { files: [], roots, images: [], left: [] };
    let kept: AttachmentRecord[] = [];
    try { kept = store.list(a.kind, a.conversationId).filter(r => a.files.some(f => f.id === r.id)); } catch { kept = []; }
    const files = a.files.flatMap(f => { const r = kept.find(x => x.id === f.id); return r ? [{ path: store.pathOf(a.kind, a.conversationId, r), size: r.size, type: r.type, image: !!r.image, name: r.name }] : []; }).filter(f => fs.existsSync(f.path));
    // Gemini receives copied attachments through their paths. Forwarding the same pictures as native
    // inputs makes headless agy refuse the whole turn. Direct images still follow their own checks.
    if (s.provider === 'antigravity') return { files, roots, images: [], left: [] };
    const room = Math.max(0, ATTACHMENT_LIMITS.nativeImages - (action.images?.length ?? 0));
    const pictures = files.filter(f => f.image && /^image\/(png|jpeg|webp)$/.test(f.type)), fitting = pictures.filter(f => f.size <= ATTACHMENT_LIMITS.nativeImageBytes);
    const images = fitting.slice(0, room).map(f => ({ path: f.path, type: f.type as 'image/png' | 'image/jpeg' | 'image/webp' }));
    // the pictures left out of images (2026-11-23): Local · Strata says so in its conversation
    const left = [...pictures.filter(f => f.size > ATTACHMENT_LIMITS.nativeImageBytes).map(f => ({ name: f.name, bytes: f.size, reason: 'size' as const })), ...fitting.slice(room).map(f => ({ name: f.name, bytes: f.size, reason: 'count' as const }))];
    return { files, roots, images, left };
  }
  /**
   * The work-location rules, in order: the spelling (an ordinary local path, no protected or secret-looking name), the
   * protected roots by spelling, then the real path. allowMissing (starter projects, upgrade plan C): a folder that is not
   * made yet is judged by its spelling and by the real path of what exists of it (localManagedPath follows each existing
   * link only after its target passed the spelling rules, so a network path is never opened).
   */
  private scope(cwd: string, allowMissing = false): string {
    if (!supportedManagedPath(cwd)) throw coded('Choose a regular work folder on this PC.', 'FORBIDDEN');
    const config = this.deps.config, source = sourceCheckoutRoot(config.appRoot);
    const stores = [config.dataDir, config.indexesDir].map(p => realpathLenient(p));
    const roots = this.protectedRoots(source);
    const overlaps = (folder: string, isSource: boolean) => roots.some(root =>
      isInside(root, folder) || (isInside(folder, root) && !(isSource && stores.some(store => isInside(store, root)))));
    if (protectedManagedSpelling(cwd) || overlaps(cwd, !!source && (path.relative(source, cwd) === '' || path.relative(config.appRoot, cwd) === ''))) throw coded('This work location overlaps protected configuration, application code/data, runtime or the canonical vault. Select a separate work folder.', 'FORBIDDEN');
    const real = allowMissing ? localManagedPath(cwd, true) : managedRoot(cwd);
    if (!real || (allowMissing && protectedManagedSpelling(real))) throw coded('The work folder is missing, inaccessible or has an unsupported path identity. Check this exact folder before retrying; an existing native session is never silently retargeted or recreated.', 'UNAVAILABLE');
    if (overlaps(real, !!source && path.relative(source, real) === '')) throw coded('This work location overlaps application code, runtime, operational state or the canonical vault. Select a separate work folder.', 'FORBIDDEN');
    return real;
  }
  private validateScope(cwd: string) { return this.scope(cwd); }
  /** Why a folder cannot hold managed work (the same checks as creating a conversation there), or undefined (2026-10-25). */
  workLocationProblem(cwd: string): string | undefined { try { this.validateScope(cwd); return undefined; } catch (error) { return (error as Error).message; } }
  /** The same rules for a folder that may not be made yet (starter projects): what exists of it is judged by its real path. */
  workLocationProblemAhead(cwd: string): string | undefined { try { this.scope(cwd, true); return undefined; } catch (error) { return (error as Error).message; } }
  evidence(id: string) { return repositoryEvidence(this.get(id).cwd); }
  contextForAction(actionId: string) {
    const a = this.state.actions.find((item) => item.id === actionId) ?? this.deps.operations.managedHistory.actionById(actionId);
    if (!a?.contextManifest || !a.contextId) throw coded('There’s no record of the context selected for this reply.', 'NOT_FOUND');
    const file = path.join(this.deps.config.dataDir, 'managed-context', a.sessionId, `${a.contextId}.json`);
    const manifest = readContextSnapshot(file, a.sessionId, a.contextId, a.contextManifest.submittedHash);
    return { manifest, submittedOnThisTurn: a.contextSubmitted === true };
  }
  /**
   * An approved subscription route runs the restricted everyday profile on the user's own sign-in unless a host selected an
   * explicit profile (the isolated trial). The build (2026-11-11, the owner: "the app supports the updated CLI's
   * automatically. Pinning to one version is not a solution"): the installed Claude Code (`claude` on PATH, or
   * providers.claudeBinary), so his updates reach his managed agents; the Agent SDK's bundled build when none is installed,
   * and as the one fallback before input when the installed one cannot be driven by this SDK (claude.ts). An explicit
   * profile keeps the exact executable it names, with no fallback.
   */
  claudeSetup(options?: { nonBlocking?: boolean; resolve?: () => ResolvedBinary | undefined }) {
    const p = this.deps.config.providers, route = selectedClaudeChooserRoute(claudeRoute(p.claudeManagedAuth, p.claudeManagedRoute), p.claudeManagedRouteChoice);
    const profile = p.claudeProfile ?? (route?.credential === 'subscription-oauth' ? claudeSubscriptionProfile() : undefined);
    const resolveClaude = options?.resolve ?? (options?.nonBlocking && typeof this.deps.providers.resolveNonBlocking === 'function'
      ? () => this.deps.providers.resolveNonBlocking('claude')
      : () => this.deps.providers.resolve('claude'));
    const selected = selectClaudeBinary({
      configuredBinary: p.claudeBinary,
      hasExplicitProfile: Boolean(p.claudeProfile),
      dataDir: this.deps.config.dataDir,
      resolveExplicit: resolveClaude,
      resolveInstalled: resolveClaude,
    });
    // an installed build that is not used is said on the card, in System and in Health (second review of 2026-11-11);
    // an explicitly configured providers.claudeBinary that is unusable fails closed with no bundled fallback (the owner, 2026-12-06, J10-20)
    return {
      route,
      profile,
      bin: selected.chosen,
      installed: selected.installed,
      configured: selected.configured,
      ...(selected.fallback ? { fallback: selected.fallback } : {}),
      ...(selected.skipped ? { skipped: selected.skipped } : {}),
      ...(selected.problem ? { problem: selected.problem } : {}),
    };
  }
  private adapter(provider: Backend): RuntimeAdapter {
    if (provider === 'cursor') throw coded('Cursor (removed)', 'UNAVAILABLE');
    const injected = this.deps.adapters?.[provider]; if (injected) return injected;
    if (provider === 'claude') {
      const setup = this.claudeSetup(), { route, profile, bin, fallback, problem } = setup;
      if (problem) throw coded(problem, 'UNAVAILABLE');
      if (!bin) throw coded('The app couldn’t find the program for this AI tool.', 'UNAVAILABLE');
      return new ClaudeManagedAdapter(bin, undefined, route, profile, fallback, 'skipped' in setup ? setup.skipped : undefined);
    }
    if (provider === 'local') { const url = this.deps.config.local?.strataUrl ?? DEFAULT_STRATA_URL, endpoints = withLiveEndpoints(this.deps.config.local?.endpoints, url, this.deps.liveLocalEndpoints?.() ?? []); return new LocalManagedAdapter({ url, keyEnv: this.deps.config.local?.keyEnv ?? 'STRATA_API_KEY', dataDir: this.deps.config.dataDir, ...(endpoints ? { endpoints } : {}), hermes: { ...(this.deps.config.providers.hermesBinary ? { bin: this.deps.config.providers.hermesBinary } : {}), ...(this.deps.config.local?.hermesModelUrl ? { modelUrl: this.deps.config.local.hermesModelUrl } : {}) } }); }
    const bin = this.deps.providers.resolve(provider); if (!bin) throw coded('The app couldn’t find the program for this AI tool.', 'UNAVAILABLE');
    if (provider === 'opencode') {
      const problem = directNativeBinaryProblem(bin, 'OpenCode');
      if (problem) throw coded(problem, 'UNAVAILABLE');
    }
    if (provider === 'antigravity') return new AntigravityManagedAdapter(bin);
    if (provider === 'grok') return new GrokManagedAdapter(bin);
    if (provider === 'opencode') return new OpenCodeManagedAdapter({
      bin,
      privateRoom: true,
      sourceCheckout: () => sourceCheckoutRoot(this.deps.config.appRoot),
      privateProfile: (agentId) => openCodeManagedProfile(this.deps.config.dataDir, agentId),
      localRoute: (spec) => this.openCodeLocalRoute(spec.config),
    });
    const p = this.deps.config.providers;
    return new CodexManagedAdapter(bin, undefined, p.codexManagedRoute, p.codexTrial, !p.codexTrial && p.codexManagedRoute?.account === 'chatgpt' ? subscriptionProfile() : undefined, () => this.privateRoots(), () => this.deps.pause?.holding());
  }

  /**
   * Returns the bound `ProviderV3Facade` when `LATTICE_NATIVE_PROVIDER_V3` is active and no test-injected
   * fake `RuntimeAdapter` overrides this provider. Never silently falls back to v1 when active.
   */
  private activeProviderV3(provider: Backend): ProviderV3Facade | undefined {
    if (this.deps.adapters?.[provider]) return undefined;
    return this.providerV3;
  }

  private nextV3Epoch(facade: ProviderV3Facade, sessionId: string): number {
    return facade.nextEpoch(sessionId);
  }

  private unresolvedV3Unknowns(s: ManagedSession): readonly LedgerEntry[] {
    if (s.provider === 'cursor') return [];
    const v3 = this.activeProviderV3(s.provider);
    return v3 ? v3.listUnresolvedUnknown(s.id) : [];
  }

  private unresolvedV3Unknown(s: ManagedSession): LedgerEntry | undefined {
    return this.unresolvedV3Unknowns(s)[0];
  }

  /**
   * Projects an unresolved Provider V3 `SendLedger` unknown turn onto a read-only copy of the session
   * when the stored `ManagedSession` record itself does not currently carry `execution === 'unknown'`
   * with an `activeAction`, so the conversation page shows the exact verdict controls without mutating stored state.
   */
  private projectV3UnknownSession(s: ManagedSession): ManagedSession {
    if (ACTIVE.has(s.execution) || this.starting.has(s.id) || this.attached(s.id)) return s;
    const unknown = this.unresolvedV3Unknown(s);
    if (!unknown) return s;
    if (s.execution === 'unknown' && s.activeAction) return s;
    const held = this.custody.get(s.id);
    const custody = held && this.warmRecord(s.id, held) ? held.warm?.prior : held;
    const custodyHeld = !!custody && !['released', 'attested'].includes(custody.state);
    const msg = s.error ?? unknown.error ?? 'Provider V3 send ledger recorded an unresolved unknown turn. Record your verdict before sending another turn.';
    return {
      ...s,
      execution: 'unknown',
      activeAction: unknown.operationId,
      error: msg,
      ...(!custodyHeld ? { exitConfirmedFor: unknown.operationId } : {}),
    };
  }

  /** Projects ledger-only unresolved unknown turns into the snapshot's `actions` list using the exact `ManagedAction` shape the page reads. */
  private projectV3UnknownActions(s: ManagedSession, actions: ManagedAction[]): ManagedAction[] {
    const unknowns = this.unresolvedV3Unknowns(s);
    if (!unknowns.length) return actions;
    const out = [...actions];
    for (const u of unknowns) {
      const msg = u.error ?? 'Provider V3 send ledger recorded an unresolved unknown turn. Record your verdict before sending another turn.';
      const idx = out.findIndex((a) => a.id === u.operationId);
      if (idx >= 0) {
        const cur = out[idx]!;
        if (cur.delivery !== 'unknown') {
          out[idx] = { ...cur, delivery: 'unknown', error: cur.error ?? msg, terminalResult: { state: 'unknown', error: msg } };
        }
      } else {
        out.push({
          id: u.operationId,
          key: `v3-ledger:${u.operationId}`,
          digest: u.intentDigest,
          sessionId: s.id,
          kind: 'send',
          delivery: 'unknown',
          stage: 'terminal',
          ...(u.generation ? { generation: u.generation } : {}),
          ...(u.nativeTurnId ? { nativeTurnId: u.nativeTurnId } : {}),
          createdAt: u.createdAt,
          updatedAt: u.updatedAt,
          policyVersion: s.configVersion,
          error: msg,
          terminalResult: { state: 'unknown', error: msg },
        });
      }
    }
    return out;
  }

  /**
   * C12 / J1 (exact-copy transcript restore ONLY): when resuming a Claude session whose native transcript
   * `.jsonl` is missing, returns ONLY an exact verbatim DesktopBridge backup copy if one exists.
   * NEVER synthesizes or writes made-up history into `~/.claude/projects` (or stages synthetic JSONL).
   * When the transcript is missing and no exact backup copy exists, records an explicit notice so the
   * owner can decide whether to rebuild or start fresh, and returns `undefined`.
   */
  resolveClaudeTranscriptRestore(spec: SessionOpenSpec): SessionTranscriptRestoreSpec | undefined {
    if (spec.provider !== 'claude' || !spec.nativeId) return undefined;
    const nativeId = spec.nativeId.trim();
    if (!SESSION_ID_RE.test(nativeId) || /[\\/]|\.\./.test(nativeId)) return undefined;

    let missingBridgeTarget: string | undefined;

    // 1. Exact verbatim DesktopBridge backup copy only.
    if (/^[a-f0-9]{32}$/.test(spec.sessionId)) {
      const bridgeDir = path.join(this.deps.config.dataDir, 'managed-desktop');
      const recordPath = path.join(bridgeDir, `${spec.sessionId}.json`);
      try {
        if (fs.existsSync(recordPath)) {
          const parsed = JSON.parse(fs.readFileSync(recordPath, 'utf8')) as {
            v?: number;
            sessionId?: string;
            nativeId?: string;
            transcript?: string;
            copy?: { file?: string };
          };
          if (
            parsed?.v === 1
            && parsed.sessionId === spec.sessionId
            && typeof parsed.nativeId === 'string'
            && parsed.nativeId.toLowerCase() === nativeId.toLowerCase()
            && typeof parsed.transcript === 'string'
            && path.isAbsolute(parsed.transcript)
            && parsed.transcript.endsWith('.jsonl')
          ) {
            if (fs.existsSync(parsed.transcript)) return undefined;
            if (
              typeof parsed.copy?.file === 'string'
              && isInside(realpathLenient(bridgeDir), realpathLenient(parsed.copy.file))
              && fs.existsSync(parsed.copy.file)
            ) {
              return { copyPath: parsed.copy.file, targetPath: parsed.transcript, onlyIfMissing: true };
            }
            missingBridgeTarget = parsed.transcript;
          }
        }
      } catch {
        // Fall through to missing-transcript check below without synthesizing history.
      }
    }

    // 2. No exact backup copy available: check whether the native transcript is missing and notify the owner (never synthesize!).
    const profileHome = this.deps.config.providers.claudeProfile?.home;
    const claudeProjects = profileHome ? path.join(profileHome, 'projects') : this.deps.claudeProjectsDir;
    let missingTarget: string | undefined = missingBridgeTarget;
    if (claudeProjects) {
      if (findTranscript({ claudeProjects, codexSessions: '' }, 'claude', nativeId)) return undefined;
      const encodedCwd = spec.cwd.replace(/[^a-zA-Z0-9-]/g, '-');
      const targetPath = path.join(claudeProjects, encodedCwd, `${nativeId}.jsonl`);
      if (fs.existsSync(targetPath)) return undefined;
      missingTarget = targetPath;
    }
    if (!missingTarget) return undefined;

    const session = this.state.sessions.find((item) => item.id === spec.sessionId);
    const activeAction = session?.activeAction
      ? this.state.actions.find((a) => a.id === session.activeAction && a.sessionId === session.id)
      : undefined;
    const dedupeKey = `${spec.sessionId}:${nativeId}:${activeAction?.id ?? 'none'}`;
    if (!this.claudeMissingTranscriptNotified.has(dedupeKey)) {
      this.claudeMissingTranscriptNotified.add(dedupeKey);
      const notice = `Claude transcript for session ${nativeId} is missing and no exact backup copy exists to restore. Nothing was written to Claude's store; rebuilding requires the owner's decision.`;
      if (session && activeAction && !this.deps.operations.readOnly && !this.faulted) {
        try {
          this.event(session, activeAction, { kind: 'diagnostic', sourceId: 'claude-transcript-missing', text: notice });
        } catch {
          /* observation only */
        }
      }
      try {
        this.deps.store.appendEvent({
          type: 'agent.claude-transcript-missing',
          entityType: 'session',
          entityId: session ? session.key : spec.sessionId,
          ...(session?.projectId ? { projectId: session.projectId } : {}),
          actor: { kind: 'system', name: 'Lattice Aspect' },
          summary: notice.slice(0, 500),
          payload: { sessionId: spec.sessionId, nativeId, targetPath: missingTarget },
        });
      } catch {
        /* store unavailable during close/fault */
      }
    }
    return undefined;
  }

  /**
   * C9 (background shells): registers adopted background shells as real `KeptProcesses` entries (with
   * v1 Stop controls) when permitted; otherwise — or if registration fails — immediately ends the adopted
   * shell via `endOwned()` / job termination and records a clear notice so NO untracked shell is ever left running.
   */
  async handleV3BackgroundShellHandoff(
    handoff: SessionBackgroundShellHandoff,
  ): Promise<{ readonly kept?: KeptProcess; readonly ended: boolean; readonly notice?: string }> {
    this.activeV3HandoffOps.add(handoff.operationId);
    try {
      return await this.runV3BackgroundShellHandoff(handoff);
    } finally {
      this.activeV3HandoffOps.delete(handoff.operationId);
    }
  }

  private async runV3BackgroundShellHandoff(
    handoff: SessionBackgroundShellHandoff,
  ): Promise<{ readonly kept?: KeptProcess; readonly ended: boolean; readonly notice?: string }> {
    let jobs: typeof this.keptJobs | undefined;
    let s: ManagedSession | undefined;
    let action: ManagedAction | undefined;
    let held: ReturnType<typeof runtimeJobs.heldFor> = [];
    let claimedKeys: string[] = [];

    const endUntracked = async (why: string): Promise<{ readonly ended: true; readonly notice: string }> => {
      try { await handoff.endOwned?.(); } catch { /* best-effort owned termination */ }
      try { await this.handles.get(handoff.operationId)?.handle.endOwned?.(); } catch { /* best-effort owned termination */ }
      let activeJobs = jobs;
      if (!activeJobs) {
        try { activeJobs = this.keptJobs; } catch { /* jobs getter unavailable */ }
      }
      const keys = new Set<string>(claimedKeys);
      for (const h of held) keys.add(h.key);
      try { if (handoff.tree?.job) keys.add(handoff.tree.job); } catch { /* ignore getter throw */ }
      if (activeJobs) {
        try { if (activeJobs.isAttached(handoff.generation)) keys.add(handoff.generation); } catch { /* ignore probe throw */ }
        for (const key of keys) {
          try { await activeJobs.endJob(key, { adopt: true }); } catch { /* continue ending remaining jobs */ }
          try { activeJobs.detach(key); } catch { /* already detached */ }
        }
        if (held.length > 0 && claimedKeys.length === 0) {
          try { activeJobs.releaseHeld(handoff.generation); } catch { /* already released */ }
        }
      }
      if (keys.size === 0 && !handoff.endOwned && !this.handles.get(handoff.operationId)?.handle.endOwned && this.deps.inspectProcess) {
        let survivors: NonNullable<NonNullable<SessionBackgroundShellHandoff['tree']>['atExit']>['survivors'] = [];
        try { survivors = handoff.tree?.atExit?.survivors ?? []; } catch { survivors = []; }
        for (const p of survivors) {
          if (p.executable && p.pid > 0 && /^\d{1,20}$/.test(p.createdAt)) {
            try { await this.deps.inspectProcess(p.pid, { pid: p.pid, createdAt: p.createdAt, executable: p.executable }, true); } catch { /* ignore */ }
          }
        }
      }
      let safeCommands: readonly string[] = [];
      try { safeCommands = [...handoff.commands]; } catch { safeCommands = []; }
      const label = safeCommands.length
        ? safeCommands.slice(0, 3).map((c) => `\`${c.length > 120 ? `${c.slice(0, 117)}...` : c}\``).join(', ')
        : 'background shell';
      const notice = `Background shell ended (${why}): ${label}. No untracked shell was kept running.`;
      if (s && action && !this.deps.operations.readOnly && !this.faulted) {
        try { this.event(s, action, { kind: 'diagnostic', text: notice }); } catch { /* observation only */ }
      }
      try {
        this.deps.store.appendEvent({
          type: 'agent.background-shell-ended',
          entityType: 'session',
          entityId: s ? s.key : handoff.sessionId,
          ...(s?.projectId ? { projectId: s.projectId } : {}),
          actor: { kind: 'system', name: 'Lattice Aspect' },
          summary: notice.slice(0, 500),
          payload: { sessionId: handoff.sessionId, operationId: handoff.operationId, generation: handoff.generation, reason: why, commands: [...safeCommands] },
        });
      } catch { /* store unavailable during close/fault */ }
      return { ended: true, notice };
    };

    try {
      jobs = this.keptJobs;
      s = this.state.sessions.find((item) => item.id === handoff.sessionId);
      action = this.state.actions.find((a) => a.id === handoff.operationId && a.sessionId === handoff.sessionId);
      held = jobs.heldFor(handoff.generation);

      if (!s) return endUntracked('session record not found');
      if (this.closing) return endUntracked('service is closing');
      if (this.faulted) return endUntracked('service is faulted');
      if (this.deps.operations.readOnly) return endUntracked('store is read-only');
      const roRefusal = this.readOnlyRefusal(s, 'Background shells cannot be kept.');
      if (roRefusal) return endUntracked(roRefusal.message);
      if (s.config.policy === 'review' && !runsTrusted(s.provider, s.config)) {
        return endUntracked('session is read-only (review policy)');
      }
      if (this.stopAsked.has(handoff.operationId) || this.forcedAfterGrace.has(handoff.operationId) || jobs.isForced(handoff.generation)) {
        return endUntracked('turn was stopped or ended forcibly');
      }
      const room = this.kept.room(s.id);
      if (!room.conversation || !room.all) {
        return endUntracked(!room.conversation ? 'conversation kept-process limit reached' : 'app kept-process limit reached');
      }

      const namedExit = (atExit: NonNullable<NonNullable<SessionBackgroundShellHandoff['tree']>['atExit']>) =>
        atExit.live > 0
        && atExit.live <= 16
        && (atExit.survivors ?? []).length === atExit.live
        && (atExit.survivors ?? []).every((p) => !!p.executable && (p.reason === undefined || /still running/.test(p.reason)));

      if (held.length > 0) {
        if (!held.every((h) => namedExit(h.atExit))) {
          return endUntracked('adopted background shell processes could not all be named by exact identity');
        }
        claimedKeys = jobs.claimHeld(handoff.generation);
        const commands = [...held.flatMap((h) => (h.command ? [h.command] : [])), ...handoff.commands];
        const record = this.kept.keep({
          sessionId: s.id,
          actionId: handoff.operationId,
          generation: handoff.generation,
          provider: s.provider,
          agent: s.title,
          cwd: s.cwd,
          keys: claimedKeys,
          atExit: held.map((h) => h.atExit),
          commands,
        });
        return { kept: record, ended: false };
      }

      const treeExit = handoff.tree?.atExit;
      const treeJobKey = handoff.tree?.job ?? handoff.generation;
      if (treeExit && namedExit(treeExit) && jobs.isAttached(treeJobKey)) {
        const record = this.kept.keep({
          sessionId: s.id,
          actionId: handoff.operationId,
          generation: handoff.generation,
          provider: s.provider,
          agent: s.title,
          cwd: s.cwd,
          keys: [treeJobKey],
          atExit: [treeExit],
          commands: [...handoff.commands],
        });
        return { kept: record, ended: false };
      }
      return endUntracked('no tracked job custody with exact process identities');
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return endUntracked(`kept-process registration failed: ${safe(reason)}`);
    }
  }

  /**
   * O3 (OpenCode kept siblings): registers held non-OpenCode job siblings left running after an orderly
   * OpenCode session exit as real `KeptProcesses` entries (with v1 Stop controls) when permitted;
   * otherwise — or if registration fails — ends them immediately via `handoff.forceEnd()` so no untracked
   * sibling is ever left running.
   */
  async handleV3OpenCodeKeptSiblings(
    handoff: OpenCodeKeptSiblingsHandoff,
  ): Promise<{ readonly kept?: KeptProcess; readonly ended: boolean; readonly notice?: string }> {
    let s: ManagedSession | undefined;
    let action: ManagedAction | undefined;
    let commands: string[] = [];

    const endUntracked = async (why: string): Promise<{ readonly ended: true; readonly notice: string }> => {
      try { await handoff.forceEnd(); } catch { /* best-effort sibling termination */ }
      const label = commands.length
        ? commands.slice(0, 3).map((c) => `\`${c.length > 120 ? `${c.slice(0, 117)}...` : c}\``).join(', ')
        : 'OpenCode sibling process';
      const notice = `OpenCode kept sibling ended (${why}): ${label}. No untracked process was kept running.`;
      if (s && action && !this.deps.operations.readOnly && !this.faulted) {
        try { this.event(s, action, { kind: 'diagnostic', text: notice }); } catch { /* observation only */ }
      }
      try {
        this.deps.store.appendEvent({
          type: 'agent.background-shell-ended',
          entityType: 'session',
          entityId: s ? s.key : handoff.sessionId,
          ...(s?.projectId ? { projectId: s.projectId } : {}),
          actor: { kind: 'system', name: 'Lattice Aspect' },
          summary: notice.slice(0, 500),
          payload: { sessionId: handoff.sessionId, generation: handoff.generation, reason: why, commands },
        });
      } catch { /* store unavailable during close/fault */ }
      return { ended: true, notice };
    };

    try {
      s = this.state.sessions.find((item) => item.id === handoff.sessionId);
      action = [...this.state.actions].reverse().find((a) => a.sessionId === handoff.sessionId);
      const heldEntries = handoff.held;
      commands = heldEntries.flatMap((h) => (h.command ? [h.command] : []));

      if (!s) return endUntracked('session record not found');
      if (this.closing) return endUntracked('service is closing');
      if (this.faulted) return endUntracked('service is faulted');
      if (this.deps.operations.readOnly) return endUntracked('store is read-only');
      const roRefusal = this.readOnlyRefusal(s, 'Background processes cannot be kept.');
      if (roRefusal) return endUntracked(roRefusal.message);
      if (s.config.policy === 'review' && !runsTrusted(s.provider, s.config)) {
        return endUntracked('session is read-only (review policy)');
      }
      if (action && (this.stopAsked.has(action.id) || this.forcedAfterGrace.has(action.id))) {
        return endUntracked('turn was stopped or ended forcibly');
      }
      const room = this.kept.room(s.id);
      if (!room.conversation || !room.all) {
        return endUntracked(!room.conversation ? 'conversation kept-process limit reached' : 'app kept-process limit reached');
      }
      const namedExit = (atExit: OpenCodeKeptSiblingsHandoff['held'][number]['atExit']) =>
        atExit.live > 0
        && atExit.live <= 16
        && (atExit.survivors ?? []).length === atExit.live
        && (atExit.survivors ?? []).every((p) => !!p.executable && (p.reason === undefined || /still running/.test(p.reason)));
      if (heldEntries.length === 0 || !heldEntries.every((h) => namedExit(h.atExit))) {
        return endUntracked('held OpenCode sibling processes could not all be named by exact identity');
      }

      const keys = handoff.claim();
      if (!keys.length) return endUntracked('held OpenCode sibling custody was already released');
      const record = this.kept.keep({
        sessionId: s.id,
        actionId: action?.id ?? handoff.generation,
        generation: handoff.generation,
        provider: s.provider,
        agent: s.title,
        cwd: s.cwd,
        keys,
        atExit: heldEntries.map((h) => h.atExit),
        commands,
      });
      return { kept: record, ended: false };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return endUntracked(`kept-process registration failed: ${safe(reason)}`);
    }
  }

  /** Public V3 bridge for OpenCode local loopback model route resolution (`server/app.ts`). */
  openCodeLocalRouteForV3(config: Pick<ManagedConfig, 'model' | 'localEndpoint'>): OpenCodeLocalRoute | undefined {
    return this.openCodeLocalRoute(config);
  }

  private v3SessionInputFingerprint(session: ManagedSession, spec: RuntimeSpec, stagedSkills?: readonly string[]): string {
    return sha256(canonical({
      configVersion: session.configVersion,
      model: spec.config.model,
      localEndpoint: spec.config.localEndpoint ?? null,
      // Drivers bind readable folders when they open. Refresh a reused session on grant or loss,
      // without restarting it for another file in the same folder or a different ordering.
      attachmentRoots: [...(spec.attachmentRoots ?? [])].sort(),
      defaultEffort: spec.defaultEffort ?? null,
      stagedSkills: stagedSkills ? [...stagedSkills].sort() : null,
      hasUserSkills: !!spec.userSkills,
      contextServer: spec.contextServer ? [spec.contextServer.command, spec.contextServer.args] : null,
      mcpServers: spec.mcpServers ? Object.keys(spec.mcpServers).sort() : null,
      mcpReadTools: spec.mcpReadTools ? Object.entries(spec.mcpReadTools).sort(([a], [b]) => a.localeCompare(b)) : null,
      mcpLeftOut: spec.mcpLeftOut ? spec.mcpLeftOut.map((x) => x.name).sort() : null,
      toolBridge: spec.toolBridge ? [spec.toolBridge.name, spec.toolBridge.command, spec.toolBridge.args, spec.toolBridge.folder] : null,
      vaultRead: spec.vaultRead?.path ?? null,
      vaultWrite: spec.vaultWrite?.path ?? null,
      searchProtected: spec.searchProtected ? spec.searchProtected.map((p) => p.path).sort() : null,
      networkGranted: spec.network?.granted ?? null,
      networkGrantId: spec.network?.grantId ?? null,
      // Each authorized operation needs its own grant at the host, even under a standing permission.
      networkOperation: spec.network?.granted ? spec.actionId : null,
      // A new turn invalidates the previous bridge even when the command, arguments
      // and folder match. Use the action id here, never the bridge secret.
      bridgeOperation: spec.toolBridge && bridgePerTurn(session) ? spec.actionId : null,
    }));
  }

  private v3ConfinementFor(facade: ProviderV3Facade, provider: ProviderId, config: ManagedConfig, localBackend?: LocalSubBackend): ConfinementMode {
    if (runsTrusted(provider, config)) return 'trusted';
    const access = effectiveAccess(provider, { access: config.access, localRuntime: config.localRuntime });
    if (access === 'standard') return 'standard-local';
    const approvals = effectiveApprovals(provider, config);
    if (config.policy === 'review' && approvals !== 'trusted') {
      if (facade.core.registry.supportsConfinement(provider, 'read-only', localBackend)) return 'read-only';
    }
    return 'project-restricted';
  }

  private v3SourceFor(action: ManagedAction): TurnSourceOrigin {
    if (action.messageOrigin === 'room') return 'room';
    if (action.messageOrigin === 'aura') return 'aura';
    if (action.messageOrigin === 'swarm') return 'swarm';
    if (action.messageOrigin === 'handoff') return 'handoff';
    return 'user';
  }

  private forwardV3TurnEvent(
    evt: ProviderTurnEvent,
    opts: {
      readonly v3Provider: ProviderId;
      readonly localBackend?: LocalSubBackend;
      readonly onText?: () => void;
      readonly onLimitSignal?: (signal: TurnSignal) => void;
      readonly emitEvent: (event: Omit<ManagedEvent, 'seq' | 'id' | 'sessionId' | 'actionId' | 'generation' | 'observedAt'>) => void;
      readonly onResolved: (requestId: string, receipt: string) => void;
    },
  ): void {
    if (evt.kind === 'text') {
      opts.onText?.();
      opts.emitEvent({ kind: 'text', text: evt.text, ...(evt.itemId ? { itemId: evt.itemId } : {}) });
    } else if (evt.kind === 'tool') {
      const phase = evt.phase === 'call' ? 'started' : evt.phase === 'result' ? 'completed' : evt.phase;
      const isStrataWrite = opts.v3Provider === 'local' && opts.localBackend === 'strata' && (evt.tool === 'write_file' || evt.tool === 'edit_file');
      opts.emitEvent({
        kind: isStrataWrite ? 'change' : 'tool',
        text: evt.tool,
        detail: {
          phase,
          callId: evt.callId,
          tool: evt.tool,
          ...(evt.args !== undefined ? { args: evt.args } : {}),
          ...(evt.success !== undefined ? { ok: evt.success, success: evt.success } : {}),
          ...(evt.text !== undefined ? { output: evt.text } : {}),
        },
      });
    } else if (evt.kind === 'change') {
      opts.emitEvent({ kind: 'change', text: evt.summary, ...(evt.paths ? { detail: { paths: [...evt.paths] } } : {}) });
    } else if (evt.kind === 'usage') {
      // labelled so the token readers (shared/usage-tokens.ts) read it in the driver's one shape, for every runtime
      opts.emitEvent({
        kind: 'usage',
        text: V3_USAGE_TEXT,
        detail: {
          ...(evt.inputTokens !== undefined ? { inputTokens: evt.inputTokens } : {}),
          ...(evt.outputTokens !== undefined ? { outputTokens: evt.outputTokens } : {}),
          ...(evt.totalTokens !== undefined ? { totalTokens: evt.totalTokens } : {}),
          ...(evt.cachedTokens !== undefined ? { cachedTokens: evt.cachedTokens } : {}),
          ...(evt.cacheWriteTokens !== undefined ? { cacheWriteTokens: evt.cacheWriteTokens } : {}),
          ...(evt.costUsd !== undefined ? { costUsd: evt.costUsd } : {}),
        },
      });
    } else if (evt.kind === 'diagnostic') {
      opts.emitEvent({ kind: 'diagnostic', text: evt.text });
    } else if (evt.kind === 'state') {
      opts.emitEvent({ kind: 'state', text: evt.detail ?? evt.state, detail: { state: evt.state } });
    } else if (evt.kind === 'limit_signal') {
      opts.onLimitSignal?.(evt.signal);
    } else if (evt.kind === 'control_resolved') {
      opts.onResolved(evt.requestId, evt.receipt ?? evt.decision);
    }
  }

  /**
   * Checkpoint C1: binds surviving `lattice-runtime-host` turns into `ManagedSessions` on boot so
   * missed + live output reaches the conversation without duplicates (`hostLastSeq`), approvals and
   * host tools rebind, Stop (`interrupt`) works, verdicts are refused while live, and records reconcile
   * cleanly on completion (including turns that finished while the service was restarting).
   */
  async reattachHostedTurns(): Promise<{
    readonly reattached: number;
    readonly live: number;
    readonly reconciled: number;
    readonly handledOperationIds: ReadonlySet<string>;
  }> {
    const handledOperationIds = new Set<string>();
    const facade = this.providerV3;
    if (!facade || this.closing || this.faulted || this.deps.operations.readOnly) {
      return { reattached: 0, live: 0, reconciled: 0, handledOperationIds };
    }
    await facade.reattachHostedOperations({ sessionsOnly: true }).catch(() => undefined);
    const listed = await facade.listHostedOperations().catch(() => undefined);
    if (!listed) {
      return { reattached: 0, live: 0, reconciled: 0, handledOperationIds };
    }

    const hostedSessionIds = new Set(listed.sessions.map((snap) => snap.sessionId));
    const candidates = new Map<string, { readonly session: ManagedSession; readonly action: ManagedAction }>();
    for (const op of listed.activeOperations) {
      const s = this.state.sessions.find((x) => x.id === op.sessionId);
      const a = s ? this.state.actions.find((x) => x.id === op.operationId && x.sessionId === s.id && x.kind === 'send') : undefined;
      if (s && a) candidates.set(a.id, { session: s, action: a });
    }
    for (const s of this.state.sessions) {
      if (!s.activeAction) continue;
      if (s.execution !== 'unknown' && !ACTIVE.has(s.execution)) continue;
      if (candidates.has(s.activeAction)) continue;
      const a = this.state.actions.find((x) => x.id === s.activeAction && x.sessionId === s.id && x.kind === 'send');
      if (!a || (a.terminalResult && a.terminalResult.state !== 'unknown')) continue;
      const maybeHosted =
        hostedSessionIds.has(s.id)
        || facade.getSessionRoute(s.id) === 'runtime-host'
        || Boolean(facade.core.ledger.get(a.id));
      if (maybeHosted) {
        candidates.set(a.id, { session: s, action: a });
      }
    }

    // Re-register live service callbacks BEFORE subscribing so any buffered host callbacks flush cleanly.
    const sessionsToBindCallbacks = new Set<string>(hostedSessionIds);
    for (const { session } of candidates.values()) sessionsToBindCallbacks.add(session.id);
    for (const sessionId of sessionsToBindCallbacks) {
      const s = this.state.sessions.find((x) => x.id === sessionId);
      if (!s) continue;
      const candidateAction = [...candidates.values()].find((c) => c.session.id === sessionId)?.action
        ?? (s.activeAction ? this.state.actions.find((x) => x.id === s.activeAction && x.sessionId === s.id) : undefined);
      const strata = s.provider === 'local' && localRuntimeOf(s.config) !== 'hermes';
      const vaultRead = this.vaultRead(s);
      const vaultWrite = this.vaultWrite(s, vaultRead);
      const noteWriter = strata && vaultWrite && candidateAction && this.deps.directWrites && this.deps.trust
        ? this.deps.directWrites.noteWriter({
            sessionId: s.id,
            actionId: candidateAction.id,
            runtime: s.provider,
            title: s.title,
            ...(s.projectId ? { projectId: s.projectId } : {}),
            principal: this.deps.trust.agent(s),
          })
        : undefined;
      const userSkillsFilter = candidateAction ? this.deps.userSkills?.(s, candidateAction) : undefined;
      facade.registerHostedSessionCallbacks(s.id, {
        keptRoom: () => this.kept.room(s.id),
        ...(s.provider === 'claude'
          ? {
              onBackgroundShellHandoff: (handoff) => this.handleV3BackgroundShellHandoff(handoff).then(() => undefined),
            }
          : {}),
        ...(noteWriter ? { vaultNoteWriter: noteWriter } : {}),
        ...(candidateAction && this.deps.trust
          ? {
              mcpRefused: (r) => this.deps.trust?.agentCallRefused(
                { id: s.id, runtime: s.provider },
                candidateAction.id,
                { id: mcpConnectionId(s.provider, r.server), level: r.level },
                r.tool,
                r.reason,
              ),
            }
          : {}),
        ...(userSkillsFilter ? { userSkills: userSkillsFilter } : {}),
      });
    }

    let reattached = 0;
    let liveCount = 0;
    let reconciled = 0;
    // Item #5: consume (and immediately unlink) any ephemeral tool-bridge tokens saved during restartDetach().
    const savedBridgeTokens = this.deps.turnTools ? consumeTurnBridgeTokens(this.deps.config.dataDir) : [];

    for (const { session: s, action } of candidates.values()) {
      if (this.handles.has(action.id)) continue;
      if (action.terminalResult && action.terminalResult.state !== 'unknown') continue;
      if (s.provider === 'cursor') continue;

      const v3Provider = s.provider as ProviderId;
      const localBackend: LocalSubBackend | undefined = v3Provider === 'local' ? localRuntimeOf(s.config) : undefined;
      const generation = action.generation ?? s.binding.generation ?? randomUUID();
      const hostTools = this.turnHostTools(s, action);
      const afterSeq = Math.max(action.hostLastSeq ?? 0, maxPersistedHostSeq(this.state.events, action.id));
      let currentJournalSeq: number | undefined;
      let textEmitted =
        this.state.events.some((e) => e.actionId === action.id && e.kind === 'text')
        || this.pendingEvents.some((e) => e.actionId === action.id && e.kind === 'text');
      let latestSignal: TurnSignal | undefined;
      let boundLive = false;
      const bufferedControls: ProviderControlRequest[] = [];
      const resolvedControlIds = new Set<string>();

      const makeControlObject = (req: ProviderControlRequest): RuntimeControl => ({
        id: req.requestId,
        nativeTurnId: action.nativeTurnId ?? `v3:${action.id}`,
        itemId: req.requestId,
        kind: req.kind === 'approval' ? 'approval' : 'input',
        title: req.title,
        args: req.args ?? {},
        detail: req.detail,
        scope: req.scope,
        questions: req.questions ? [...req.questions] : [],
        ...(req.parts ? { parts: req.parts } : {}),
        decisions: [...req.decisions],
        respond: async (ans) => {
          const res = await facade.answerControl({
            sessionId: s.id, operationId: action.id,
            requestId: req.requestId,
            decision: ans.decision,
            ...(ans.answers ? { answers: ans.answers } : {}),
          });
          if (!res.accepted) throw coded('The AI tool didn’t accept this answer.', 'STALE');
          return res.state;
        },
      });

      const registerReattachedControl = (req: ProviderControlRequest) => {
        try {
          this.registerRequest(s, action, makeControlObject(req), { reopenOnReattach: true });
        } catch (err) {
          // Fault #1: Never swallow a control re-open failure and leave the host hanging forever;
          // never auto-allow it either — record diagnostic and end the turn honestly.
          const msg = err instanceof Error ? err.message : String(err);
          try {
            this.event(s, action, {
              kind: 'diagnostic',
              text: `Pending approval/input could not be re-opened after restart (${safe(msg)}); stopping turn without granting permission.`,
            });
          } catch { /* ignore */ }
          void facade
            .cancelTurn(action.id, { cooperative: true, reason: 'Pending approval could not be re-opened after restart.' })
            .catch(() => facade.forceStop(action.id, 'Pending approval could not be re-opened after restart.').catch(() => undefined));
        }
      };

      const hostHandle = await facade.reattachHostedTurn(action.id, {
        afterSeq,
        onJournalSeq: (seq) => {
          if (this.detachedHosted || this.detachedHostedActions.has(action.id)) return;
          if (typeof seq === 'number') {
            currentJournalSeq = seq;
          }
        },
        onEvent: (evt) => {
          if (this.detachedHosted || this.detachedHostedActions.has(action.id)) return;
          const seqTag = currentJournalSeq !== undefined ? `host-seq:${currentJournalSeq}` : undefined;
          try {
            if (evt.kind === 'control_resolved') resolvedControlIds.add(evt.requestId);
            this.forwardV3TurnEvent(evt, {
              v3Provider,
              localBackend,
              onText: () => { textEmitted = true; },
              onLimitSignal: (sig) => { latestSignal = sig; },
              emitEvent: (e) => {
                try { this.event(s, action, seqTag && !e.sourceId ? { ...e, sourceId: seqTag } : e); } catch { /* reattach event observation never stops turn */ }
              },
              onResolved: (reqId, receipt) => {
                this.resolveRequest(reqId, s.id, action.id, receipt);
              },
            });
          } finally {
            currentJournalSeq = undefined;
          }
        },
        onControl: (req) => {
          if (this.detachedHosted || this.detachedHostedActions.has(action.id)) return;
          if (!boundLive) {
            bufferedControls.push(req);
            return;
          }
          registerReattachedControl(req);
        },
        ...(hostTools
          ? {
              hostToolHandler: async (call) => {
                const res = await hostTools.call(call.toolName, call.input, {
                  callId: call.callId,
                  nativeTurnId: call.nativeTurnId,
                });
                return {
                  callId: call.callId,
                  success: res.success,
                  text: res.text,
                  ...(res.pictures
                    ? {
                        pictures: res.pictures.map((p) => ({
                          name: p.name,
                          mimeType: p.mimeType,
                          data: p.data,
                          bytes: p.bytes,
                          ...(p.width !== undefined ? { width: p.width } : {}),
                          ...(p.height !== undefined ? { height: p.height } : {}),
                        })),
                      }
                    : {}),
                };
              },
            }
          : {}),
      }).catch(() => undefined);

      if (!hostHandle) continue;

      handledOperationIds.add(action.id);
      reattached += 1;

      const isAlreadyTerminal =
        hostHandle.state === 'completed'
        || hostHandle.state === 'failed'
        || hostHandle.state === 'stopped'
        || hostHandle.state === 'uncertain';

      let resolveDone!: (res: Awaited<RuntimeHandle['done']>) => void;
      let resolveExited!: () => void;
      let doneSettled = false;
      let exitedSettled = false;
      let lastResultState: 'succeeded' | 'failed' | 'cancelled' | 'uncertain' | undefined;
      const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { resolveDone = r; });
      const exited = new Promise<void>((r) => { resolveExited = r; });
      const finishDone = (res: Awaited<RuntimeHandle['done']>) => {
        if (doneSettled) return;
        doneSettled = true;
        resolveDone(res);
      };
      const finishExited = () => {
        if (exitedSettled) return;
        exitedSettled = true;
        resolveExited();
      };

      const registeredCaps = facade.core.registry.capabilitiesOf(v3Provider, localBackend);
      let unresolvedStopDetail: string | undefined;
      const handle: RuntimeHandle = {
        generation,
        done,
        exited,
        cooperativeStop: facade.supportsCooperativeStop(s.id, action.id) ?? registeredCaps?.cooperativeStop ?? true,
        cleanupCause: () => (unresolvedStopDetail ? 'unknown' : lastResultState === 'cancelled' && this.stopAsked.has(action.id) ? 'forced' : 'cooperative'),
        isHosted: () => true,
        interrupt: async (opts) => {
          if (doneSettled) return 'already-ended';
          const coop = opts?.cooperative ?? true;
          let res: { readonly cancelled: boolean; readonly cooperative?: boolean; readonly resourcesReleased: boolean; readonly detail?: string };
          try {
            res = coop
              ? await facade.cancelTurn(action.id, { cooperative: true, reason: 'ManagedSessions interrupt' })
              : await facade.forceStop(action.id, 'ManagedSessions forced stop');
          } catch (err) {
            if (!coop) {
              this.recordV3OwnedProcesses(s.id, action.id, { allowWhileClosing: true });
              unresolvedStopDetail = err instanceof Error ? err.message : String(err);
              try { this.custody.cleanupPending(s.id, action.id, unresolvedStopDetail); } catch { /* best effort */ }
            }
            throw err;
          }
          if (!coop && (!res.cancelled || (!res.cooperative && !res.resourcesReleased))) {
            this.recordV3OwnedProcesses(s.id, action.id, { allowWhileClosing: true });
            unresolvedStopDetail = res.detail ?? 'Forced stop left unresolved descendants.';
            try { this.custody.cleanupPending(s.id, action.id, unresolvedStopDetail); } catch { /* best effort */ }
          }
          return res.detail ?? (res.cancelled ? 'cancelled' : 'cancel-unconfirmed');
        },
        close: async () => {
          if (!doneSettled) {
            let stopRes: { readonly cancelled: boolean; readonly cooperative?: boolean; readonly resourcesReleased: boolean; readonly detail?: string } | undefined;
            let stopErr: unknown;
            try {
              stopRes = await facade.forceStop(action.id, 'ManagedSessions reattached handle close');
            } catch (err) {
              stopErr = err;
            }
            if (
              stopErr
              || (stopRes && (!stopRes.cancelled || (!stopRes.cooperative && !stopRes.resourcesReleased)))
            ) {
              this.recordV3OwnedProcesses(s.id, action.id, { allowWhileClosing: true });
              unresolvedStopDetail = stopErr instanceof Error
                ? stopErr.message
                : (stopRes?.detail ?? 'Provider V3 hosted turn stop left unresolved descendants on close.');
              try { this.custody.cleanupPending(s.id, action.id, unresolvedStopDetail); } catch { /* best effort */ }
              throw new Error(unresolvedStopDetail);
            }
          }
          finishExited();
        },
        endOwned: async () => {
          if (!doneSettled) {
            let stopRes: { readonly cancelled: boolean; readonly cooperative?: boolean; readonly resourcesReleased: boolean; readonly detail?: string } | undefined;
            let stopErr: unknown;
            try {
              stopRes = await facade.forceStop(action.id, 'ManagedSessions reattached endOwned');
            } catch (err) {
              stopErr = err;
            }
            if (
              stopErr
              || (stopRes && (!stopRes.cancelled || (!stopRes.cooperative && !stopRes.resourcesReleased)))
            ) {
              this.recordV3OwnedProcesses(s.id, action.id, { allowWhileClosing: true });
              unresolvedStopDetail = stopErr instanceof Error
                ? stopErr.message
                : (stopRes?.detail ?? 'Provider V3 hosted turn stop left unresolved descendants.');
              try { this.custody.cleanupPending(s.id, action.id, unresolvedStopDetail); } catch { /* best effort */ }
              throw new Error(unresolvedStopDetail);
            }
          }
        },
      };

      const turn = this.turn(action, s);
      let release: Release = () => undefined;
      try {
        this.deps.operations.managedHistory.capacity.reserve(action.id);
        const writerRoot = s.config.policy === 'workspace' ? s.cwd : undefined;
        release = this.deps.providers.runner.reserveManaged(turn, undefined, writerRoot);
      } catch {
        release = () => undefined;
      }

      this.handles.set(action.id, { handle, release, turn, hosted: true });
      this.mutate(() => {
        action.generation = generation;
        s.activeAction = action.id;
        s.binding.generation = generation;
        s.binding.writer = 'os';
        if (!isAlreadyTerminal) {
          s.execution = 'running';
          s.connection = 'connected';
          s.error = undefined;
          if (action.delivery === 'unknown' && action.error === RESTART_UNACKNOWLEDGED) {
            action.delivery = 'acknowledged';
            action.stage = 'acknowledged';
            action.error = undefined;
          }
        }
      });

      boundLive = true;
      if (!isAlreadyTerminal) {
        // Item #5: Re-open the tool-bridge token registry for live re-attached turns so app tools keep working.
        if (this.deps.turnTools) {
          const savedToken = savedBridgeTokens.find((t) => t.sessionId === s.id && t.actionId === action.id);
          if (savedToken && this.deps.turnTools.registry.restore(s.id, savedToken.token, savedToken.forTurn)) {
            const codexMissing = codexBridgeTools(s, hostTools?.specs.map((t) => t.name) ?? []);
            this.deps.turnTools.registry.setTurn(s.id, {
              actionId: action.id,
              tools: !hostTools ? NO_HOST_TOOLS : codexMissing.length ? onlyTools(hostTools, codexMissing) : hostTools,
            });
          }
        }
        for (const req of bufferedControls) {
          if (resolvedControlIds.has(req.requestId)) continue;
          registerReattachedControl(req);
        }
      }

      void handle.exited?.then(() => { this.runtimeExited(s.id, action.id); }).catch(() => undefined);
      const finalizationWork = handle.done.then((result) => {
        const work = this.finished(s.id, action.id, result);
        this.finalizations.add(work);
        void work.finally(() => { this.finalizations.delete(work); this.endDirect(action.id); }).catch(() => undefined);
        return work;
      }).catch(() => { this.endDirect(action.id); });

      void hostHandle.result.then((res) => {
        if (this.isHostedActionDetached(action.id)) return;
        lastResultState = res.resultState;
        const mappedState: Awaited<RuntimeHandle['done']>['state'] =
          res.resultState === 'succeeded'
            ? 'finished'
            : res.resultState === 'cancelled'
              ? 'interrupted'
              : res.resultState === 'uncertain'
                ? 'unknown'
                : 'failed';
        if (res.resultState === 'succeeded' && action.delivery === 'unknown' && !this.faulted && !this.deps.operations.readOnly) {
          this.mutate(() => {
            action.delivery = 'acknowledged';
            action.stage = 'acknowledged';
            if (action.error === RESTART_UNACKNOWLEDGED) action.error = undefined;
          });
        }
        if (res.resultState === 'succeeded' && res.stdout && !textEmitted) {
          textEmitted = true;
          try { this.event(s, action, { kind: 'text', text: res.stdout }); } catch { /* ignore */ }
        }
        if (res.resultState === 'succeeded') {
          try { this.completeMessage(s, action); } catch { /* ignore */ }
        }
        finishDone({
          state: mappedState,
          ...(res.error ? { error: res.error } : {}),
          ...(latestSignal ? { signal: latestSignal } : {}),
        });
        finishExited();
      }, (err) => {
        if (this.isHostedActionDetached(action.id)) return;
        lastResultState = 'uncertain';
        finishDone({ state: 'unknown', error: err instanceof Error ? err.message : String(err) });
        finishExited();
      });

      if (isAlreadyTerminal) {
        await finalizationWork;
        reconciled += 1;
      } else {
        liveCount += 1;
        this.touch(action.id);
      }
    }

    return { reattached, live: liveCount, reconciled, handledOperationIds };
  }

  /**
   * Live Option 3 join: bridges `ManagedSessions` turns, approval/question controls, cancellation,
   * and host tools directly through `ProviderV3Facade` -> V3 drivers with ZERO silent fallback to v1.
   * Stamps `handledBy: 'provider-v3'` on `action` ONLY once `ProviderV3Facade` executes the turn.
   */
  private createV3FacadeAdapter(facade: ProviderV3Facade, session: ManagedSession, action: ManagedAction): RuntimeAdapter {
    const provider = session.provider;
    if (provider === 'cursor') throw coded('Cursor (removed)', 'UNAVAILABLE');
    const v3Provider = provider as ProviderId;
    const localBackend: LocalSubBackend | undefined = v3Provider === 'local' ? localRuntimeOf(session.config) : undefined;
    const registeredCaps = facade.core.registry.capabilitiesOf(v3Provider, localBackend);
    const driver = v3Provider === 'opencode' ? facade.core.registry.get('opencode') : undefined;
    let openCodeCheck: SessionOpenSpec['openCodeCheck'];
    return {
      ...(driver instanceof AcpDriver ? {
        preflight: async (spec: RuntimeSpec, progress?: (text: string, topic?: 'opencode-storage') => void) => {
          if (effectiveApprovals('opencode', spec.config) === 'trusted') return;
          const route = this.openCodeLocalRoute(spec.config);
          if (!route) throw coded('The selected OpenCode local model is no longer available. Nothing was sent.', 'UNAVAILABLE');
          openCodeCheck = await driver.checkManagedOpenCode(session.id, spec.cwd, route, spec.openCodeProbeCustody, progress);
        },
      } : {}),
      id: `provider-v3:${v3Provider}${localBackend ? `:${localBackend}` : ''}`,
      start: (spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle => {
        const generation = spec.generation ?? randomUUID();
        let resolveDone!: (res: Awaited<RuntimeHandle['done']>) => void;
        let resolveExited!: () => void;
        let doneSettled = false;
        let exitedSettled = false;
        let opening = true;
        let cancelledWhileOpening = false;
        let cancelReason = '';
        const openAbort = new AbortController();
        let openedSessionId: string | undefined;
        let hosted = false;
        let turnActiveInFacade = false;
        let inBackgroundShellHandoff = false;
        let unresolvedStopDetail: string | undefined;
        let lastLeftRunning: string[] = [];
        let cooperativeStop = registeredCaps?.cooperativeStop ?? true;
        let waitForQuitResult = false;

        const finishDone = (res: Awaited<RuntimeHandle['done']>) => {
          if (doneSettled) return;
          doneSettled = true;
          resolveDone(res);
        };
        const finishExited = () => {
          if (exitedSettled) return;
          exitedSettled = true;
          resolveExited();
        };

        const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { resolveDone = r; });
        const exited = new Promise<void>((r) => { resolveExited = r; });

        // Shutdown and a simultaneous panel close can both reach this handle. There is
        // only one terminal result and one grace period, including after it expires.
        let terminalJoin: Promise<void> | undefined;
        const joinTerminal = () => terminalJoin ??= (async () => {
          if (doneSettled) return;
          let timer: NodeJS.Timeout | undefined;
          try {
            await Promise.race([done, new Promise<void>(resolve => {
              timer = setTimeout(resolve, 5_500);
              timer.unref?.();
            })]);
          } finally { if (timer) clearTimeout(timer); }
        })();

        const makePolicy = (): EffectivePolicy => {
          const isLocalStrata = v3Provider === 'local' && localBackend === 'strata';
          const approvals = effectiveApprovals(v3Provider, spec.config);
          if (isLocalStrata) {
            const rawModel = spec.config.model.startsWith(LOCAL_PREFIX) ? spec.config.model.slice(LOCAL_PREFIX.length) : spec.config.model;
            const write = runsTrusted('local', spec.config) || editingTools('local', spec.config);
            const writable = write ? (spec.config.locations ?? []).filter((l) => l.write).map((l) => l.path) : [];
            const readable = [...(spec.config.locations ?? []).filter((l) => !l.write || !write).map((l) => l.path), ...(spec.attachmentRoots ?? [])];
            const tools = [
              ...LOCAL_READ_TOOLS,
              ...(write ? LOCAL_WRITE_TOOLS : []),
              ...(spec.hostTools?.specs ?? []).map((t) => t.name),
            ];
            return {
              requested: spec.config.policy,
              version: 'local-strata/1',
              runtime: {
                provider: v3Provider,
                localBackend,
                model: rawModel,
                network: spec.config.network ?? 'off',
                tools,
                approvals,
                ...(spec.vaultWrite ? { vaultWrites: 'note-writer' } : {}),
                ...(writable.length ? { writableLocations: writable } : {}),
                ...(readable.length ? { readOnlyLocations: readable } : {}),
                handledBy: 'provider-v3',
              },
              enforcement: [`provider-v3:${v3Provider}`],
              limitations: [],
              observedAt: now(),
              verified: 'fixture-tested',
            };
          }
          return {
            requested: spec.config.policy,
            version: 'provider-v3',
            runtime: {
              provider: v3Provider,
              ...(localBackend ? { localBackend } : {}),
              approvals,
              ...(v3Provider === 'codex' ? {
                network: effectiveNetwork(spec.config) === 'on' || (effectiveNetwork(spec.config) === 'ask' && spec.network?.granted) ? 'on' : 'off',
                ...(spec.network?.grantId ? { networkGrant: spec.network.grantId } : {}),
              } : {}),
              handledBy: 'provider-v3',
            },
            enforcement: [`provider-v3:${v3Provider}`],
            limitations: [],
            observedAt: now(),
            verified: 'fixture-tested',
          };
        };

        void (async () => {
          let identifiedSent = false;
          let acknowledgedSent = false;
          let textEmitted = false;
          try {
            if (cancelledWhileOpening || openAbort.signal.aborted) {
              opening = false;
              finishDone({ state: 'interrupted', error: cancelReason || 'Cancelled while session was opening.' });
              return;
            }
            await sink.beforeSubmit?.();
            if (cancelledWhileOpening || openAbort.signal.aborted) {
              opening = false;
              finishDone({ state: 'interrupted', error: cancelReason || 'Cancelled while session was opening.' });
              return;
            }
            const heldBeforeOpen = this.deps.pause?.holding();
            if (heldBeforeOpen) {
              opening = false;
              facade.syncPauseWithAuthority(heldBeforeOpen, { dispatchHeld: false });
              const note = this.pausedNote(heldBeforeOpen);
              this.refuseBeforeInput(action.id, coded(note, 'PAUSED'), generation);
              finishDone({ state: 'interrupted', error: note });
              return;
            }

            // Resolve Claude staged skills once (memoizing userSkills so trust.recordHandOver is never called twice).
            let stagedSkills: string[] | undefined;
            let forwardedUserSkills = spec.userSkills;
            if (v3Provider === 'claude' && (spec.config.grants ?? []).includes('skills')) {
              const profileHome = this.claudeSetup().profile?.home;
              if (profileHome) {
                const discovered = claudeUserSkillNames(profileHome);
                if (discovered.length > 0) {
                  const narrowed = spec.userSkills ? spec.userSkills(discovered) : discovered;
                  stagedSkills = [...narrowed];
                  if (spec.userSkills) {
                    const original = spec.userSkills;
                    const discoveredKey = canonical([...discovered].sort());
                    forwardedUserSkills = (names: string[]) => (canonical([...names].sort()) === discoveredKey ? [...narrowed] : original(names));
                  }
                }
              }
            }

            const pendingClose = this.pendingV3SessionCloses.get(session.id);
            if (pendingClose) {
              await pendingClose;
            }
            const inputFingerprint = this.v3SessionInputFingerprint(session, spec, stagedSkills) + (openCodeCheck?.fingerprint ?? '');
            const prevFingerprint = this.v3SessionInputFingerprints.get(session.id);
            // After restart a reattached driver can still hold the previous turn's bridge.
            const reattachedBridge = prevFingerprint === undefined && spec.toolBridge && bridgePerTurn(session) && facade.getSessionRoute(session.id);
            if (reattachedBridge || (prevFingerprint !== undefined && prevFingerprint !== inputFingerprint)) {
              await facade.closeSession(session.id, 'Session configuration or turn inputs changed');
            }

            const confinement = this.v3ConfinementFor(facade, v3Provider, spec.config, localBackend);
            const baseOpenSpec: SessionOpenSpec = {
              sessionId: session.id,
              ...(openCodeCheck ? { openCodeCheck } : {}),
              provider: v3Provider,
              ...(localBackend ? { localBackend } : {}),
              cwd: spec.cwd,
              visibility: 'durable',
              confinement,
              ...(spec.nativeId ? { nativeId: spec.nativeId } : {}),
              ...(spec.hostTools?.specs.length ? { hostTools: spec.hostTools.specs.map((t) => t.name) } : {}),
              config: spec.config,
              title: spec.title ?? session.title,
              // D1: Turn-scoped `context`, `images`, and `attachmentImagesLeft` are passed strictly per turn on `sendTurn`
              // (never pinned onto `openOrResume` so Turn 2+ never inherits Turn 1's context pack or pictures).
              ...(spec.defaultEffort !== undefined ? { defaultEffort: spec.defaultEffort } : {}),
              ...(forwardedUserSkills ? { userSkills: forwardedUserSkills } : {}),
              ...(stagedSkills !== undefined ? { stagedSkills } : {}),
              ...(spec.config.locations?.length ? { allowedRoots: spec.config.locations.map((l) => l.path) } : {}),
              ...(spec.protectedRoots ? { protectedRoots: spec.protectedRoots } : {}),
              ...(spec.searchProtected ? { searchProtected: spec.searchProtected } : {}),
              ...(spec.attachmentRoots ? { attachmentRoots: spec.attachmentRoots } : {}),
              ...(spec.toolBridge ? { toolBridge: spec.toolBridge } : {}),
              ...(spec.vaultRead ? { vaultRead: spec.vaultRead } : {}),
              ...(spec.vaultWrite ? { vaultWrite: spec.vaultWrite } : {}),
              ...(spec.mcpServers ? { mcpServers: spec.mcpServers } : {}),
              ...(spec.mcpReadTools ? { mcpReadTools: spec.mcpReadTools } : {}),
              ...(spec.mcpMissing ? { mcpMissing: spec.mcpMissing } : {}),
              ...(spec.mcpLeftOut?.length ? { mcpLeftOut: spec.mcpLeftOut.map((x) => x.name) } : {}),
              ...(spec.mcpRefused ? { mcpRefused: spec.mcpRefused } : {}),
              ...(spec.contextServer ? { contextServer: spec.contextServer } : {}),
              ...(spec.network ? { networkGrant: spec.network.granted ? { ...spec.network, operationId: action.id } : spec.network } : {}),
              ...(spec.keptRoom ? { keptRoom: spec.keptRoom } : {}),
              ...(v3Provider === 'claude'
                ? {
                    onBackgroundShellHandoff: async (handoff) => {
                      inBackgroundShellHandoff = true;
                      try {
                        await this.handleV3BackgroundShellHandoff(handoff);
                      } finally {
                        inBackgroundShellHandoff = false;
                      }
                    },
                  }
                : {}),
            };
            const transcriptRestore = v3Provider === 'claude' && spec.nativeId
              ? this.resolveClaudeTranscriptRestore(baseOpenSpec)
              : undefined;
            const opened = await facade.openOrResume({
              ...baseOpenSpec,
              ...(transcriptRestore ? { transcriptRestore } : {}),
              purpose: 'user-conversation',
            });
            opening = false;
            openedSessionId = opened.sessionId;
            hosted = opened.route === 'runtime-host';
            this.v3SessionInputFingerprints.set(session.id, inputFingerprint);
            cooperativeStop = opened.capabilities.cooperativeStop;

            // Fault 3: If stop() or close() arrived while openOrResume was awaiting, close the opened
            // session and NEVER proceed to submission-begun or sendTurn!
            if (cancelledWhileOpening || openAbort.signal.aborted) {
              await facade.closeSession(session.id, cancelReason || 'Cancelled while session was opening.').catch(() => undefined);
              finishDone({ state: 'interrupted', error: cancelReason || 'Cancelled while session was opening.' });
              return;
            }

            // J4: If a pause landed while openOrResume was awaiting (before submission-begun), put the message
            // back in ManagedSessions's held queue (matching v1) instead of failing it!
            const heldWhileOpening = this.deps.pause?.holding();
            if (heldWhileOpening) {
              facade.syncPauseWithAuthority(heldWhileOpening, { dispatchHeld: false });
              if (!spec.nativeId && opened.nativeId) {
                facade.releaseEmptyIdentity(session.id, opened.nativeId);
              }
              await facade.closeSession(session.id, 'Paused while session was opening.').catch(() => undefined);
              const note = this.pausedNote(heldWhileOpening);
              this.refuseBeforeInput(action.id, coded(note, 'PAUSED'), generation);
              finishDone({ state: 'interrupted', error: note });
              return;
            }

            // J5: If a ledger-only unknown turn appeared before submission-begun, hold up front instead of admitting & failing.
            const unknownWhileOpening = this.unresolvedV3Unknown(session);
            if (unknownWhileOpening) {
              if (!spec.nativeId && opened.nativeId) {
                facade.releaseEmptyIdentity(session.id, opened.nativeId);
              }
              await facade.closeSession(session.id, 'Unresolved unknown turn blocked dispatch before submission.').catch(() => undefined);
              const msg = `This record has an unresolved unknown turn (${unknownWhileOpening.operationId}) in Provider V3 ledger. Resolve it before sending another turn.`;
              this.refuseBeforeInput(action.id, coded(msg, 'CONFLICT'), generation);
              finishDone({ state: 'failed', error: msg });
              return;
            }

            if (opened.nativeId) {
              identifiedSent = true;
              sink.binding(opened.nativeId, makePolicy());
            }
            let v3ProcessRecorded = this.recordV3OwnedProcesses(session.id, action.id);

            // Fault 10: ManagedSessions is the single pause authority — sync V3 pause state immediately before send.
            facade.syncPauseWithAuthority(this.deps.pause?.holding(), { dispatchHeld: false });

            // Synchronous authority gate immediately before ProviderV3Facade submission.
            sink.stage?.('submission-begun');

            // Stamp routing proof marker ONLY as ProviderV3Facade genuinely enters turn dispatch.
            this.note(() => { (action as ProviderV3StampedAction).handledBy = 'provider-v3'; });

            turnActiveInFacade = true;
            let currentJournalSeq: number | undefined;
            const turnRes = await facade.sendTurn({
              operationId: action.id,
              orderingScope: session.id,
              sessionId: session.id,
              fencingEpoch: this.nextV3Epoch(facade, session.id),
              text: spec.text,
              source: this.v3SourceFor(action),
              ...(spec.context ? { context: spec.context } : {}),
              ...(spec.images?.length ? { images: spec.images } : {}),
              ...(spec.defaultEffort !== undefined ? { defaultEffort: spec.defaultEffort } : {}),
              ...(forwardedUserSkills ? { userSkills: forwardedUserSkills } : {}),
              ...(stagedSkills !== undefined ? { stagedSkills } : {}),
              ...(spec.attachmentImages?.length
                ? { attachmentImages: spec.attachmentImages.map((img) => ({ path: img.path, mimeType: img.type })) }
                : {}),
              ...(spec.attachmentImagesLeft?.length ? { attachmentImagesLeft: spec.attachmentImagesLeft } : {}),
              ...(spec.vaultWrite ? { vaultWrite: spec.vaultWrite } : {}),
              ...(spec.hostTools?.specs.length ? { hostToolNames: spec.hostTools.specs.map((t) => t.name) } : {}),
              ...(spec.hostTools
                ? {
                    hostToolHandler: async (call) => {
                      const res = await spec.hostTools!.call(call.toolName, call.input, {
                        callId: call.callId,
                        nativeTurnId: call.nativeTurnId,
                      });
                      return {
                        callId: call.callId,
                        success: res.success,
                        text: res.text,
                        ...(res.pictures
                          ? {
                              pictures: res.pictures.map((p) => ({
                                name: p.name,
                                mimeType: p.mimeType,
                                data: p.data,
                                bytes: p.bytes,
                                ...(p.width !== undefined ? { width: p.width } : {}),
                                ...(p.height !== undefined ? { height: p.height } : {}),
                              })),
                            }
                          : {}),
                      };
                    },
                  }
                : {}),
              metadata: {
                actionId: action.id,
                generation,
                policyVersion: session.configVersion,
                ...(spec.vaultWrite ? { vaultWrite: { path: spec.vaultWrite.path } } : {}),
                ...(spec.hostTools?.specs.length
                  ? {
                      hostToolSpecs: spec.hostTools.specs.map((t) => {
                        const { $schema: _draft, ...parameters } = z.toJSONSchema(t.input) as Record<string, unknown>;
                        return { name: t.name, description: t.description, parameters };
                      }),
                    }
                  : {}),
              },
              onJournalSeq: (seq) => {
                if (this.isHostedActionDetached(action.id)) return;
                if (typeof seq === 'number') {
                  currentJournalSeq = seq;
                }
              },
              onIdentified: (nativeId, provenance) => {
                if (this.isHostedActionDetached(action.id)) return;
                identifiedSent = true;
                if (!v3ProcessRecorded) v3ProcessRecorded = this.recordV3OwnedProcesses(session.id, action.id);
                sink.identified?.(nativeId, provenance ? {
                  ...(provenance.hostTools ? { hostTools: [...provenance.hostTools] } : {}),
                  ...(provenance.parentThreadId ? { parentThreadId: provenance.parentThreadId } : {}),
                  ...(provenance.forkedFromId ? { forkedFromId: provenance.forkedFromId } : {}),
                } : undefined);
                sink.binding(nativeId, makePolicy());
              },
              onAcknowledged: (nativeTurnId) => {
                if (this.isHostedActionDetached(action.id)) return;
                if (!v3ProcessRecorded) v3ProcessRecorded = this.recordV3OwnedProcesses(session.id, action.id);
                if (!acknowledgedSent) {
                  acknowledgedSent = true;
                  sink.acknowledged(nativeTurnId);
                }
              },
              onEvent: (evt) => {
                if (this.isHostedActionDetached(action.id)) return;
                if (!v3ProcessRecorded && this.deps.isRustBrokerPid) {
                  v3ProcessRecorded = this.recordV3OwnedProcesses(session.id, action.id);
                }
                const seqTag = currentJournalSeq !== undefined ? `host-seq:${currentJournalSeq}` : undefined;
                try {
                  this.forwardV3TurnEvent(evt, {
                    v3Provider,
                    localBackend,
                    onText: () => { textEmitted = true; },
                    emitEvent: (e) => sink.event(seqTag && !e.sourceId ? { ...e, sourceId: seqTag } : e),
                    onResolved: (requestId, receipt) => sink.resolved(requestId, receipt),
                  });
                } finally {
                  currentJournalSeq = undefined;
                }
              },
              onControlRequest: (req) => {
                if (this.isHostedActionDetached(action.id)) return;
                sink.request({
                  id: req.requestId,
                  nativeTurnId: action.nativeTurnId ?? `v3:${action.id}`,
                  itemId: req.requestId,
                  kind: req.kind === 'approval' ? 'approval' : 'input',
                  title: req.title,
                  args: req.args ?? {},
                  detail: req.detail,
                  scope: req.scope,
                  questions: req.questions ? [...req.questions] : [],
                  ...(req.parts ? { parts: req.parts } : {}),
                  decisions: [...req.decisions],
                  respond: async (ans) => {
                    const res = await facade.answerControl({
                      sessionId: session.id, operationId: action.id,
                      requestId: req.requestId,
                      decision: ans.decision,
                      ...(ans.answers ? { answers: ans.answers } : {}),
                    });
                    if (!res.accepted) throw coded('The AI tool didn’t accept this answer.', 'STALE');
                    return res.state;
                  },
                });
              },
            });
            turnActiveInFacade = false;
            if (this.quitting && (turnRes.result.operationId !== action.id || !turnRes.result.executionEnded || turnRes.result.resourceState === 'release_unconfirmed')) {
              unresolvedStopDetail ??= 'The provider did not confirm the end of this turn during Quit.';
            }
            lastLeftRunning = turnRes.result.leftRunning ? [...turnRes.result.leftRunning] : [];
            // If shutdown({ preserveHosted: true }) detached this hosted turn while it was finishing, do NOT emit
            // untagged fallback text or settle state here; the restarted service replays strictly from hostLastSeq.
            if (this.isHostedActionDetached(action.id)) {
              return;
            }

            if (!identifiedSent && opened.nativeId) {
              sink.binding(opened.nativeId, makePolicy());
            }
            if (!acknowledgedSent && turnRes.result.state === 'finished') {
              acknowledgedSent = true;
              sink.acknowledged(turnRes.result.nativeTurnId ?? `v3:${action.id}`);
            }
            if (turnRes.result.text && !textEmitted) {
              sink.event({ kind: 'text', text: turnRes.result.text });
            }
            if (turnRes.result.state === 'finished') {
              sink.messageCompleted?.();
            }
            finishDone({
              state: turnRes.result.state,
              ...(turnRes.result.inputNotSubmitted === true && turnRes.result.operationId === action.id
                && turnRes.result.state === 'interrupted' && turnRes.result.executionEnded && turnRes.result.resourceState === 'resources_released'
                && !acknowledgedSent ? { inputNotSubmitted: true as const } : {}),
              ...(turnRes.result.error ? { error: turnRes.result.error } : {}),
              ...(turnRes.result.signal ? { signal: turnRes.result.signal } : {}),
            });
          } catch (err) {
            opening = false;
            turnActiveInFacade = false;
            if (this.isHostedActionDetached(action.id)) {
              return;
            }
            if (cancelledWhileOpening || openAbort.signal.aborted) {
              finishDone({ state: 'interrupted', error: cancelReason || 'Cancelled while session was opening.' });
              return;
            }
            const errObj = err as Error & { code?: string; noRuntimeEffects?: boolean };
            const ledgerEntry = facade.core.ledger.get(action.id);
            if (
              !acknowledgedSent
              && ledgerEntry?.phase !== 'phase1_submitted'
              && (errObj.code === 'PAUSED' || (Boolean(this.deps.pause?.holding()) && errObj.noRuntimeEffects === true))
            ) {
              const note = this.pausedNote(this.deps.pause?.holding() ?? (err instanceof Error ? err.message : String(err)));
              this.refuseBeforeInput(action.id, coded(note, 'PAUSED'), generation);
              finishDone({ state: 'interrupted', error: note });
              return;
            }
            const state: 'failed' | 'unknown' =
              ledgerEntry?.status === 'unknown'
                ? 'unknown'
                : errObj.noRuntimeEffects === true || !acknowledgedSent && ledgerEntry?.phase !== 'phase1_submitted'
                  ? 'failed'
                  : 'unknown';
            finishDone({ state, error: err instanceof Error ? err.message : String(err) });
          } finally {
            opening = false;
            if (!this.isHostedActionDetached(action.id)) {
              finishExited();
            }
          }
        })();

        return {
          generation,
          done,
          exited,
          get cooperativeStop() {
            return cooperativeStop;
          },
          cleanupCause: () => (unresolvedStopDetail ? 'unknown' : 'cooperative'),
          leftRunning: () => [...lastLeftRunning],
          isHosted: () => hosted,
          endOwned: async () => {
            // Never await facade.forceStop re-entrantly while ClaudeV3Driver's terminal result handler is awaiting onBackgroundShellHandoff.
            if (turnActiveInFacade && !inBackgroundShellHandoff && !this.activeV3HandoffOps.has(action.id)) {
              if (this.deps.isRustBrokerPid || hosted) {
                let stopRes: { readonly cancelled: boolean; readonly cooperative?: boolean; readonly resourcesReleased: boolean; readonly detail?: string } | undefined;
                let stopErr: unknown;
                try {
                  stopRes = await facade.forceStop(action.id, 'ManagedSessions endOwned');
                } catch (err) {
                  stopErr = err;
                }
                if (
                  stopErr
                  || (stopRes && (!stopRes.cancelled || (!stopRes.cooperative && !stopRes.resourcesReleased)))
                ) {
                  this.recordV3OwnedProcesses(session.id, action.id, { allowWhileClosing: true });
                  unresolvedStopDetail = stopErr instanceof Error
                    ? stopErr.message
                    : (stopRes?.detail ?? 'Provider turn stop left unresolved descendants.');
                  try { this.custody.cleanupPending(session.id, action.id, unresolvedStopDetail); } catch { /* best effort */ }
                  throw new Error(unresolvedStopDetail);
                }
              } else {
                await facade.forceStop(action.id, 'ManagedSessions endOwned').catch(() => undefined);
              }
            }
            const jobBackends = [this.keptJobs, this.deps.providerBrokerJobs?.()].filter((j): j is RuntimeJobs => Boolean(j));
            for (const jobs of new Set(jobBackends)) {
              const heldJobs = jobs.heldFor(generation);
              const keys = new Set<string>([...heldJobs.map((h) => h.key), ...(jobs.isAttached(generation) ? [generation] : [])]);
              for (const key of keys) {
                await jobs.endJob(key, { adopt: true }).catch(() => undefined);
                try { jobs.detach(key); } catch { /* ignore */ }
              }
              if (heldJobs.length > 0) {
                try { jobs.releaseHeld(generation); } catch { /* ignore */ }
              }
            }
          },
          interrupt: async (opts) => {
            const coop = opts?.cooperative ?? true;
            // Fault 3: While openSession is still awaiting, NEVER return 'already-ended' prematurely;
            // mark the pending open cancelled so openOrResume's completion closes the session and skips sendTurn.
            if (opening && !turnActiveInFacade) {
              cancelledWhileOpening = true;
              cancelReason = coop ? 'Cancelled while session was opening.' : 'Stopped while session was opening.';
              openAbort.abort();
              return 'cancelled-while-opening';
            }
            if (!turnActiveInFacade) return 'already-ended';
            let res: { readonly cancelled: boolean; readonly cooperative?: boolean; readonly executionEnded: boolean; readonly resourcesReleased: boolean; readonly detail?: string };
            try {
              res = coop
                ? await facade.cancelTurn(action.id, { cooperative: true, reason: 'ManagedSessions interrupt' })
                : await facade.forceStop(action.id, 'ManagedSessions forced stop');
            } catch (err) {
              if ((this.deps.isRustBrokerPid || hosted) && !coop) {
                this.recordV3OwnedProcesses(session.id, action.id, { allowWhileClosing: true });
                unresolvedStopDetail = err instanceof Error ? err.message : String(err);
                try { this.custody.cleanupPending(session.id, action.id, unresolvedStopDetail); } catch { /* best effort */ }
              }
              throw err;
            }
            if ((this.deps.isRustBrokerPid || hosted) && !coop && (!res.cancelled || (!res.cooperative && !res.resourcesReleased))) {
              this.recordV3OwnedProcesses(session.id, action.id, { allowWhileClosing: true });
              unresolvedStopDetail = res.detail ?? 'Forced stop left unresolved descendants.';
              try { this.custody.cleanupPending(session.id, action.id, unresolvedStopDetail); } catch { /* best effort */ }
            }
            if (this.quitting && coop && (res.executionEnded || res.cancelled && res.cooperative)) waitForQuitResult = true;
            return res.detail ?? (res.cancelled ? 'cancelled' : 'cancel-unconfirmed');
          },
          close: async () => {
            if (opening && !turnActiveInFacade) {
              cancelledWhileOpening = true;
              cancelReason = 'Closed while session was opening.';
              openAbort.abort();
              finishDone({ state: 'interrupted', error: cancelReason });
              finishExited();
              return;
            }
            // The host may already have the answer when Quit asks to interrupt. Wait for
            // this handle's result after a reported end or an accepted interrupt. An active
            // turn that refused the interrupt still takes the ordinary forced-stop path.
            if (waitForQuitResult && turnActiveInFacade) await joinTerminal();
            if (turnActiveInFacade) {
              let stopRes: { readonly cancelled: boolean; readonly cooperative?: boolean; readonly resourcesReleased: boolean; readonly detail?: string } | undefined;
              let stopErr: unknown;
              try {
                stopRes = await facade.forceStop(action.id, 'ManagedSessions handle close');
              } catch (err) {
                stopErr = err;
              }
              if (stopErr) {
                if (this.deps.isRustBrokerPid || hosted) {
                  this.recordV3OwnedProcesses(session.id, action.id, { allowWhileClosing: true });
                  unresolvedStopDetail = stopErr instanceof Error ? stopErr.message : String(stopErr);
                  try { this.custody.cleanupPending(session.id, action.id, unresolvedStopDetail); } catch { /* best effort */ }
                }
                throw stopErr;
              }
              if ((this.deps.isRustBrokerPid || hosted) && stopRes && (!stopRes.cancelled || (!stopRes.cooperative && !stopRes.resourcesReleased))) {
                this.recordV3OwnedProcesses(session.id, action.id, { allowWhileClosing: true });
                unresolvedStopDetail = stopRes.detail ?? 'Provider V3 turn stop left unresolved descendants on close.';
                try { this.custody.cleanupPending(session.id, action.id, unresolvedStopDetail); } catch { /* best effort */ }
                throw new Error(unresolvedStopDetail);
              }
              // A shared server can only stop this one turn cooperatively. Its acknowledgement
              // is not an exit. Join this handle's terminal result before Quit records unresolved
              // custody. A silent provider keeps its handle for the ordinary unresolved-quit path.
              if (stopRes?.cancelled && stopRes.cooperative && !stopRes.resourcesReleased && !doneSettled) {
                await joinTerminal();
                if (!doneSettled) return;
              }
              if (stopRes && !stopRes.cancelled && turnActiveInFacade && !doneSettled) {
                throw new Error(stopRes.detail ?? 'Provider V3 turn did not confirm stop on close.');
              }
            } else if (openedSessionId && !doneSettled) {
              await facade.closeSession(openedSessionId, 'ManagedSessions handle close').catch(() => undefined);
            }
            finishExited();
          },
        };
      },
    };
  }

  /** Resolve a Cockpit selection against the configured and live local endpoints. Native provider selections are
   * handled by OpenCode in its own private profile. */
  private openCodeLocalRoute(config: Pick<ManagedConfig, 'model' | 'localEndpoint'>): OpenCodeLocalRoute | undefined {
    const url = this.deps.config.local?.strataUrl ?? DEFAULT_STRATA_URL;
    const endpoints = withLiveEndpoints(this.deps.config.local?.endpoints, url, this.deps.liveLocalEndpoints?.() ?? []);
    const match = /^lattice-local-([a-z0-9][a-z0-9-]{0,39})\/([A-Za-z0-9][A-Za-z0-9._:/@+-]{0,159})$/.exec(config.model);
    if (!match || ['__proto__', 'prototype', 'constructor'].includes(match[2]!)) return undefined;
    const endpoint = endpointFor(endpoints ?? [], match[1]);
    if (!endpoint || endpoint.keyEnv || config.localEndpoint !== undefined && config.localEndpoint !== endpoint.id) return undefined;
    let base: URL;
    try { base = new URL(endpoint.baseUrl); } catch { return undefined; }
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password || base.search || base.hash || !['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname)) return undefined;
    const supplied = base.pathname.replace(/\/+$/, '');
    if (supplied && supplied !== '/v1') return undefined;
    base.pathname = '/v1';
    const providerId = `lattice-local-${endpoint.id}`, modelId = match[2]!;
    const route: OpenCodeLocalRoute = { providerId, modelId, baseUrl: base.toString().replace(/\/$/, ''), authentication: 'none' };
    const observed = this.deps.observedLocalContext?.(endpoint, modelId), owner = endpoint.windowTokens;
    const served = observed !== undefined && Number.isSafeInteger(observed) && observed > 0 && observed <= 4_194_304 ? observed : undefined;
    if (owner !== undefined && (served === undefined || owner <= served)) return { ...route, contextTokens: owner, contextSource: 'owner' };
    if (served !== undefined) return { ...route, contextTokens: served, contextSource: 'served' };
    if (endpoint.contextTokens !== undefined) return { ...route, contextTokens: endpoint.contextTokens, contextSource: 'launcher' };
    return route;
  }
  private openCodeRouteProblem(config: Pick<ManagedConfig, 'model' | 'localEndpoint' | 'approvals'>): string | undefined {
    const local = config.model.startsWith('lattice-local-') || config.localEndpoint !== undefined;
    if (effectiveApprovals('opencode', config) !== 'trusted' && !local) return 'OpenCode Ask and Within scope require a current credential-free Lattice Aspect loopback model route. Choose one of the configured local models; native provider models are available only to Trusted.';
    if (!local) return undefined;
    if (this.openCodeLocalRoute(config)) return undefined;
    return 'The OpenCode Cockpit route is stale, malformed, not loopback, requires credential forwarding, or names a different Local endpoint. No cloud fallback is used; choose a current lattice-local-<endpoint>/<model> route or remove the Cockpit endpoint selection.';
  }
  /** A native session may retain provider configuration and permissions. Do not promise a configuration edit that would
   * later be refused by the private-profile marker; Ask and Within scope deliberately share the controlled marker. */
  private needsFreshOpenCodeProfile(session: ManagedSession, next: ManagedConfig): boolean {
    const prior = session.config;
    const changesTrust = (effectiveApprovals('opencode', prior) === 'trusted') !== (effectiveApprovals('opencode', next) === 'trusted');
    const usesCockpit = [prior, next].some(config => config.localEndpoint !== undefined || config.model.startsWith('lattice-local-'));
    const changesRoute = usesCockpit && (prior.model !== next.model || prior.localEndpoint !== next.localEndpoint);
    if (!changesTrust && !changesRoute) return false;

    // Before the first submitted prompt a setup failure may leave a profile and an empty native store. A previously
    // acknowledged or uncertain delivery, or outstanding native identity, must keep its original profile.
    if (session.binding.nativeId || session.binding.nativeIdentityRequired || session.nativeTurnId || this.state.actions.some(action =>
      action.sessionId === session.id && action.kind === 'send' && (action.delivery === 'acknowledged' || action.delivery === 'unknown'))) {
      throw coded(changesTrust
        ? 'This OpenCode agent already has a native session under a different private permission profile. Start a new private agent to change between Trusted and Ask or Within scope; its prior native history is preserved.'
        : 'This OpenCode agent already has a native session bound to a different Cockpit endpoint or model. Start a new private agent for that route; its prior native history is preserved.', 'CONFLICT');
    }
    const marker = path.join(this.deps.config.dataDir, 'managed-opencode', 'profiles', session.id, '.lattice-opencode-profile.json');
    return fs.existsSync(marker);
  }

  private recordNative(sessionId: string, actionId: string, nativeId: string, apply?: (s: ManagedSession) => void, reserved?: true) {
    if (!nativeId || nativeId.length > 512) throw coded('The AI tool returned an invalid conversation ID or one longer than 512 characters. You can’t continue this conversation yet.', 'UNAVAILABLE');
    const s = this.get(sessionId), custody = this.custody.exact(sessionId, actionId);
    if (s.binding.nativeId && s.binding.nativeId !== nativeId || custody.nativeId && custody.nativeId !== nativeId) throw coded('Native identity changed.', 'CONFLICT');
    let custodyError: unknown, operationalError: unknown;
    try { this.custody.native(sessionId, actionId, nativeId, reserved); } catch (error) { custodyError = error; }
    // Independent authorities: never skip the operational write because custody persistence failed.
    try { this.mutate(() => { const current = this.get(sessionId); current.binding.nativeId = nativeId; current.binding.nativeIdentityRequired = false; current.binding.nativeIdentityReserved = reserved; apply?.(current); }); } catch (error) { operationalError = error; }
    if (operationalError) throw operationalError;
    if (custodyError) throw custodyError;
  }
  /** Which filesystem access modes each runtime can enforce on this PC (shared/access.ts); force reruns Codex's self-test.
   * Claude Standard Local (2026-10-11): its own tools without an operating-system sandbox, disclosed as such; offered
   * because the owner asked for a practical trusted-development mode that does not force Project Restricted. */
  /** For each tool grant: can this PC provide it (Codex's read-only inventories; Claude Code's own route)? Never starts a turn. */
  async toolBackends(provider: Backend, force = false): Promise<ToolBackendStatus[]> {
    const proven = false, all = AGENT_TOOL_GRANTS;
    if (provider === 'claude') return all.map((grant): ToolBackendStatus => TOOL_GRANTS[grant].claude.chrome ? { grant, backend: 'unknown', detail: 'Uses Claude in Chrome: it needs the extension in Chrome, and is checked when a turn starts.', proven: CLAUDE_PROVEN_LIVE.includes(grant) } : { grant, backend: 'not-needed', detail: 'Built into Claude Code.', proven: CLAUDE_PROVEN_LIVE.includes(grant) });
    // Nebula Standard Local (2026-11-08): each group is a per-session agy rule or flag; nothing on this PC to find
    if (provider === 'antigravity') return all.map((grant): ToolBackendStatus => ({ grant, backend: 'not-needed', detail: 'agy\'s own tool, switched by a rule for its turns.', proven }));
    if (provider !== 'codex' || this.activationState('codex').message) return all.map((grant): ToolBackendStatus => ({ grant, backend: 'unknown', detail: 'Codex is not available to check right now.', proven }));
    const adapter = this.adapter('codex') as RuntimeAdapter & Partial<Pick<CodexManagedAdapter, 'toolBackends'>>, cwd = this.deps.config.repoRoot;
    return adapter.toolBackends ? adapter.toolBackends(cwd, force) : all.map((grant): ToolBackendStatus => ({ grant, backend: 'unknown', detail: 'This Codex runtime cannot report it.', proven }));
  }
  async accessModes(provider: Backend, force = false): Promise<AccessAvailability[]> {
    const modes = await this.measureAccess(provider, force);
    this.measured.set(provider, modes);
    return modes;
  }
  private async measureAccess(provider: Backend, force: boolean): Promise<AccessAvailability[]> {
    if (provider === 'claude') return [{ provider, mode: 'restricted', available: true }, { provider, mode: 'standard', available: true }];
    const unavailable = this.activationState(provider).message;
    if (unavailable) return [{ provider, mode: 'standard', available: false, reason: unavailable }, { provider, mode: 'restricted', available: false, reason: unavailable }];
    const adapter = this.adapter(provider) as RuntimeAdapter & { access?(force?: boolean): Promise<AccessAvailability[]> };
    return adapter.access ? adapter.access(force) : [{ provider, mode: 'standard', available: true }, { provider, mode: 'restricted', available: false, reason: 'This AI tool can’t confirm it can restrict access to the project only.' }];
  }
  /** The network grants (2026-10-11) that apply to a turn of this agent: covering now, checked live per request, and the
   * scopes the user may grant from it (a task only inside a task, a Team Run only inside one). */
  private turnNetwork(s: ManagedSession, action: ManagedAction): RuntimeNetwork | undefined {
    const grants = this.deps.grants; if (!grants || grants.unavailable) return undefined;
    const scope: TurnScope = action.scope ?? {}, asks = effectiveNetwork(s.config) === 'ask';
    const once = asks ? grants.takeOnce(s.id, s.provider, scope) : undefined;
    const covering = asks ? grants.covering(s.id, scope) : undefined;
    const grantId = covering?.id ?? once;
    if (covering) grants.used(covering, `A turn started with network on (${covering.scope} grant).`);
    return {
      granted: !!grantId, ...(grantId ? { grantId } : {}),
      covered: ({ host, tool }) => { if (!asks) return false; if (once) return true; const g = grants.covering(s.id, scope); if (g) grants.used(g, `${tool}${host ? ` ${host}` : ''}`); return !!g; },
      scopes: ['action', ...(scope.taskId ? ['task' as const] : []), ...(scope.runId ? ['run' as const] : []), 'agent'],
      grant: (gs, detail) => { grants.grant({ sessionId: s.id, provider: s.provider, scope: gs, ...scope, ...detail }); },
    };
  }
  /** One agent's network grants, requests and recent audit (2026-10-11). */
  network(id: string): SessionNetwork { this.get(id); return this.deps.grants ? this.deps.grants.forSession(id) : { grants: [], requests: [], audit: [] }; }
  /** The user grants network for a scope from the agent's permissions (no request needed). */
  grantNetwork(id: string, input: { scope: 'task' | 'run' | 'agent'; teamId?: string; taskId?: string; runId?: string; reason?: string }) {
    const s = this.get(id), grants = this.deps.grants;
    this.assertIdentity(s.id);
    if (!grants) throw coded('You can’t grant network access here.', 'UNAVAILABLE');
    if (effectiveNetwork(s.config) !== 'ask') throw coded(effectiveNetwork(s.config) === 'on' ? 'This agent\'s network is already on.' : 'This agent\'s network is off. Set it to "Ask when needed" or "On" in its permissions first.', 'CONFLICT');
    grants.grant({ sessionId: s.id, provider: s.provider, scope: input.scope, ...(input.teamId ? { teamId: input.teamId } : {}), ...(input.taskId ? { taskId: input.taskId } : {}), ...(input.runId ? { runId: input.runId } : {}), ...(input.reason ? { reason: input.reason } : {}), tool: 'granted by you' });
    return this.network(id);
  }

  /** The last measured availability per runtime (accessModes): choices are checked against it without rerunning a
   * self-test; the adapter checks again before each turn (an unmeasured mode is confirmed then, never assumed). */
  private measured = new Map<Backend, AccessAvailability[]>();
  private availabilityFor(provider: Backend, config: ManagedConfig): AccessAvailability | undefined {
    const mode = effectiveAccess(provider, config);
    return this.measured.get(provider)?.find(a => a.mode === mode);
  }
  /** The MCP servers the user's own Claude or Codex configuration defines (2026-10-13), by name and non-secret facts only;
   * for Local, the owner's servers as Local · Hermes is handed them (2026-11-11, mcp-servers.ts ownerMcpServers), and with
   * localRuntime 'strata' as Local · Strata takes them (2026-11-11, local-mcp-servers.ts strataMcpServers). */
  mcpServers(provider: Backend, localRuntime?: LocalRuntime): McpServerInfo[] { return provider === 'local' && localRuntime === 'strata' ? strataMcpServers(this.deps.mcpSources ?? mcpSources()) : discoverMcp(provider, this.deps.mcpSources ?? mcpSources()); }
  /**
   * The MCP servers a turn is handed (upgrade plan 4b.5), each decided by the trust model for this agent now from what its
   * own permissions name: the servers it reads and acts through, and those it holds to reading with the tools the owner
   * marked as reading (none marked: none of its tools). "Every server" is read out of its runtime's configuration as it is
   * at this turn, each usable server once, a remote one only while its network is On (the others are skipped and said).
   * config: the stored configuration with these names in place of what it named, for the runtime's adapter.
   * leftOut: the servers nothing is listening at for this turn (turnReach), handed to no runtime and counted in no limit.
   */
  turnMcp(s: ManagedSession, leftOut?: ReadonlySet<string>): { config: ManagedConfig; act: string[]; read: Array<{ name: string; tools: string[] }>; skipped: string[]; marks?: Record<string, string[]>; over?: string[] } {
    const named = mcpLevels(s.config);
    if (!named.length) return { config: s.config, act: [], read: [], skipped: [] };
    const every = mcpEvery(s.config), skipped: string[] = [];
    // Local · Strata (2026-11-11): the servers of the Claude, Codex and Gemini configurations, each name the first's
    // (local-mcp-servers.ts); its level is its own (mcp:local:<name>), the tools marked as reading are that server's
    const strata = s.provider === 'local' && localRuntimeOf(s.config) === 'strata', listed = strata ? strataMcpServers(this.deps.mcpSources ?? mcpSources()) : undefined;
    const readId = (name: string) => (listed?.find((x) => x.name === name) as StrataMcpServerInfo | undefined)?.connection ?? mcpConnectionId(s.provider, name);
    const candidates = every ? (listed ?? this.mcpServers(s.provider)).filter((x) => { if (!x.available) return false; if (!x.local && effectiveNetwork(s.config) !== 'on') { skipped.push(x.name); return false; } return true; }).map((x) => x.name) : named.map((x) => x.name);
    let act: string[] = [], read: Array<{ name: string; tools: string[] }> = [];
    for (const name of [...new Set(candidates)].filter((n) => !leftOut?.has(n))) {
      const id = mcpConnectionId(s.provider, name);
      // without a trust model (some tests make the service bare) its own permissions decide, exactly as the model would
      const level = this.deps.trust ? this.deps.trust.connectionFor(s, { id, of: 'mcp' }).level : s.config.mcpRead?.includes(name) ? 'read' : every || s.config.mcp?.includes(name) ? 'act' : 'off';
      if (level === 'act') act.push(name);
      else if (level === 'read') read.push({ name, tools: this.deps.trust?.connections.readTools(readId(name)) ?? [] });
    }
    // at most 12 servers a Strata turn, "every server" included, the first by name (review M5): Agentic OS starts them itself,
    // so it bounds how many; the rest are told to the turn and the hand-over record as not started, with that limit as why
    let over: string[] | undefined;
    if (strata && act.length + read.length > STRATA_MCP_MAX_SERVERS) {
      const order = [...act, ...read.map((r) => r.name)].sort((a, b) => a.localeCompare(b)), keep = new Set(order.slice(0, STRATA_MCP_MAX_SERVERS));
      over = order.slice(STRATA_MCP_MAX_SERVERS);
      act = act.filter((name) => keep.has(name)); read = read.filter((r) => keep.has(r.name));
    }
    const config: ManagedConfig = { ...s.config };
    delete config.mcp; delete config.mcpRead;
    if (act.length) config.mcp = act;
    if (read.length) config.mcpRead = read.map((r) => r.name);
    // Strata is told the reading tools of every server it is handed: at Read and act a tool that acts asks first unless it
    // is Trusted, and in the Review role below Trusted only the reading tools are offered, at either level
    const marks = strata && act.length ? Object.fromEntries([...act.map((name) => [name, this.deps.trust?.connections.readTools(readId(name)) ?? []] as const), ...read.map((r) => [r.name, r.tools] as const)]) : undefined;
    return { config, act, read, skipped, ...(marks ? { marks } : {}), ...(over ? { over } : {}) };
  }
  /** MCP servers named for an agent: each one this change adds must be in the user's configuration and usable now; a
   * remote one needs the network on. prior: the names it already had (a server since removed does not block other edits). */
  private mcpAllowed(provider: Backend, config: ManagedConfig, prior: string[] = []) {
    // read only or read and act (4b.5): a server named at either level that it did not have is checked as added
    const named = [...(config.mcp ?? []), ...(config.mcpRead ?? [])], added = named.filter(n => !prior.includes(n));
    if (!named.length) return;
    if (added.length && provider === 'codex' && this.deps.config.providers.codexTrial) throw coded('The isolated Codex trial does not enable your MCP servers.', 'UNSUPPORTED');
    if (added.length && this.deps.grants?.unavailable) throw coded(`The app can’t check the permissions record, so you can’t enable MCP servers yet. ${this.deps.grants.unavailable}`, 'UNAVAILABLE');
    const problem = mcpProblem(config, this.mcpServers(provider, provider === 'local' ? localRuntimeOf(config) : undefined), added);
    if (problem) throw coded(problem, 'UNSUPPORTED');
  }
  /** Records which MCP servers were enabled for or removed from an agent, beside its network grants (2026-10-13), each by
   * its label (4b.5): a name, "name (read only)" or every server, so a change of level shows as the one off and the other on. */
  private auditMcp(s: ManagedSession, before: string[], after: string[]) {
    const enabled = after.filter(n => !before.includes(n)), removed = before.filter(n => !after.includes(n));
    if (!enabled.length && !removed.length) return;
    try { this.deps.grants?.mcp({ sessionId: s.id, enabled, removed }); } catch { /* the stored configuration is the record of what applies; the audit line could not be saved */ }
  }
  /** Records which tool groups were switched on for or off an agent (2026-10-30). A grant cannot be added while the audit
   * is unavailable (grantsAllowed), so every enabled grant has its line. */
  private auditGrants(s: ManagedSession, before: string[], after: string[]) {
    const enabled = after.filter(n => !before.includes(n)), removed = before.filter(n => !after.includes(n));
    if (!enabled.length && !removed.length) return;
    try { this.deps.grants?.tools({ sessionId: s.id, enabled, removed }); } catch { /* the stored configuration is the record of what applies */ }
  }
  private grantsAllowed(provider: Backend, config: ManagedConfig, prior: string[] = []) {
    const added = (config.grants ?? []).filter(n => !prior.includes(n));
    if (!added.length) return;
    if (provider === 'codex' && this.deps.config.providers.codexTrial) throw coded('The isolated Codex trial does not enable extra tools.', 'UNSUPPORTED');
    if (this.deps.grants?.unavailable) throw coded(`The app can’t check the permissions record, so you can’t enable more tools yet. ${this.deps.grants.unavailable}`, 'UNAVAILABLE');
  }
  /** Approved additional locations (2026-10-11): exact existing folders outside every protected location (app data and
   * code, provider settings, the vault), never a drive root; stored by their canonical path. */
  private withLocations(config: ManagedConfig): ManagedConfig {
    if (!config.locations?.length) return config;
    const seen = new Set<string>(), out: Array<{ path: string; write: boolean }> = [];
    for (const l of config.locations) {
      if (!path.isAbsolute(l.path) || !supportedManagedPath(l.path)) throw coded(`Enter the full path to a folder on this PC instead of "${l.path}".`, 'BAD_REQUEST');
      const real = this.validateScope(l.path);
      if (path.dirname(real) === real) throw coded('Choose a folder within the drive. You can’t add the whole drive.', 'BAD_REQUEST');
      if (!fs.statSync(real).isDirectory()) throw coded(`"${l.path}" is not a folder.`, 'BAD_REQUEST');
      const key = real.toLowerCase(); if (seen.has(key)) continue; seen.add(key);
      out.push({ path: real, write: l.write });
    }
    return { ...config, locations: out };
  }
  /** After the account a runtime runs on changes: what the catalog said before no longer holds. */
  forgetCatalog(provider: Backend): void { this.catalogs.delete(provider); }
  /**
   * The model ids a runtime listed the last time its catalog was read (New agent, New team or a starter's dialog asked),
   * or undefined when it has not been read or listed none. Nothing is run to find out (starter projects check a chosen
   * model against it at Create, upgrade plan C).
   */
  knownModels(provider: Backend): readonly string[] | undefined { return this.catalogs.get(provider)?.models; }
  invalidateCatalogs(): void { this.catalogs.clear(); }
  catalog(provider: Backend, refresh = false): Promise<RuntimeCatalog> {
    if (provider === 'cursor') return Promise.resolve({ version: 'Cursor (removed)', observedAt: now(), capabilities: {}, models: [], unavailable: 'Cursor (removed)' });
    const cached = this.catalogs.get(provider);
    if (cached && (cached.refreshing || (!refresh && Date.now() - cached.at < 60_000))) return cached.result;
    const result = (async (): Promise<RuntimeCatalog> => {
      // the release last seen on a turn here (runtime-versions.ts): any release runs; what a turn checks is what it uses, in
      // the CLI's own help or (Codex) its own schema, and what the runtime reports back (2026-11-10 and 2026-11-11)
      const record = runtimeVersions(this.deps.config.dataDir);
      const said = (v: RuntimeVersionSeen | undefined) => (v ? `${v.version}${v.checks?.result === 'missing' && v.checks.missing?.length ? ` (its help lacks ${v.checks.missing.join(', ')})` : ''}` : undefined);
      const seen = (key: 'antigravity' | 'grok' | 'cursor' | 'codex' | 'opencode') => said(record.list(key)[0]);
      const sdk = claudeSdkBuild(), unseen = '(release read at each turn)';
      // Claude: the build its default route runs (the installed one, or the SDK's bundled one when none is installed), as last
      // seen running here, never a build another route ran (review of 2026-11-11)
      const claudeSetup = provider === 'claude' ? this.claudeSetup() : undefined, claudeBin = claudeSetup?.bin, bundledPath = provider === 'claude' ? bundledClaudeBinary()?.path : undefined;
      const claudeLabel = () => { if (!claudeBin) return 'none found'; const program = programOf(claudeBin).toLowerCase(); return said(record.list('claude').find(v => v.binary.toLowerCase() === program)) ?? (bundledPath && claudeBin.path === bundledPath ? `${sdk.claudeCode ?? 'the Agent SDK’s build'} (bundled)` : `installed ${unseen}`); };
      const observedAt = now(), version = provider === 'codex' ? (seen('codex') ? `codex ${seen('codex')} app-server` : 'app-server (any release whose schema offers what the adapter uses)') : provider === 'antigravity' ? `agy ${seen('antigravity') ?? unseen} headless` : provider === 'grok' ? `grok ${seen('grok') ?? unseen} agent stdio (ACP)` : provider === 'opencode' ? `OpenCode ${seen('opencode') ?? unseen} ACP` : provider === 'local' ? LOCAL_VERSION : `Claude Code ${claudeLabel()} / SDK ${sdk.sdk ?? 'unknown'}`;
      const capabilities: RuntimeCatalog['capabilities'] = {};
      for (const name of ['create', 'continue', 'stream', 'tool-events', 'approvals', 'questions', 'interrupt', 'context', 'usage']) capabilities[name] = { state: 'fixture-tested', version, observedAt, scope: 'Owned managed process; live account acceptance pending', detail: 'Protocol fixtures exercise the adapter; no live-provider acceptance is implied.' };
      if (provider === 'antigravity') {
        // Nebula (2026-10-25): stand-in stream fixtures only; the first real turn waits for the owner’s OK
        for (const name of ['create', 'continue', 'stream', 'tool-events', 'context']) capabilities[name] = { state: 'fixture-tested', version, observedAt, scope: 'Owned agy process per turn; live account acceptance pending', detail: 'A stand-in agy exercises the adapter; the init event shape was measured on this PC without sending a message.' };
        for (const name of ['approvals', 'questions']) capabilities[name] = { state: 'unsupported', version, observedAt, scope: 'Headless agy', detail: 'Headless agy has no approval channel: anything needing approval is refused.' };
        capabilities.interrupt = { state: 'unsupported', version, observedAt, scope: 'Headless agy', detail: `${runtimeLabel('antigravity')} cannot be interrupted mid-step; Stop ends its process.` };
        capabilities.usage = { state: 'unsupported', version, observedAt, scope: 'Headless agy', detail: 'agy reports token counts per turn but no usage limits.' };
      }
      if (provider === 'local') {
        // Local (WP11, 2026-11-04): a stand-in OpenAI-compatible server exercises the adapter; the first real turn waits for the owner’s OK
        for (const name of ['create', 'continue', 'stream', 'tool-events', 'approvals', 'interrupt', 'context']) capabilities[name] = { state: 'fixture-tested', version, observedAt, scope: 'HTTP to the Strata server; Lattice Aspect runs the tools', detail: 'A stand-in model server exercises the adapter; no real Strata turn has been accepted yet.' };
        capabilities.questions = { state: 'unsupported', version, observedAt, scope: 'Local adapter', detail: 'It asks for approval of edits only; it has no question tool.' };
        capabilities.usage = { state: 'unsupported', version, observedAt, scope: 'Local server', detail: 'A local server has no quota; its usage row shows what the server itself reports.' };
        // Local · Hermes (WP11b, 2026-11-04): a stand-in `hermes acp` exercises it; the first real turn waits for the owner’s OK
        capabilities.hermes = { state: 'fixture-tested', version: 'hermes-acp/1', observedAt, scope: 'Owned hermes acp process per turn (ACP); runs as you, not confined', detail: 'Start, stream, session/cancel, session/load and edit approvals in Requests are exercised against a stand-in; no real Hermes turn has been accepted yet.' };
      }
      if (provider === 'opencode') capabilities.questions = { state: 'unsupported', version, observedAt, scope: 'OpenCode ACP', detail: 'This adapter declines provider questions other than one-time tool permission requests.' };
      capabilities.steer = { state: 'unsupported', version, observedAt, scope: 'Current adapter', detail: 'Messages sent while busy are queued for the next turn.' };
      // the shell as each runtime has it (2026-11-12: Trusted in Standard Local gives every tool in any role, the shell included)
      capabilities.shell = provider === 'local' ? { state: 'documented', version, observedAt, scope: 'Local adapter', detail: 'Local · Strata runs commands only in Standard Local, through Lattice Aspect’s own run_command (a role that writes, or Trusted in any role); in Project Restricted it has none. Local · Hermes runs its own terminal as you.' } : provider === 'antigravity' ? { state: 'documented', version, observedAt, scope: 'agy itself', detail: 'Project Restricted denies its shell (command(*) in your agy settings); Standard Local runs it as you under your own agy rules (Trusted answers for it). Not measured in a real turn yet.' } : provider === 'opencode' ? { state: 'documented', version, observedAt, scope: 'OpenCode native tools', detail: 'OpenCode runs native tools as the local account. The private profile and ACP callbacks are not a shell or network sandbox.' } : { state: 'documented', version, observedAt, scope: provider === 'claude' ? 'Claude Code’s own PowerShell and Bash' : 'Provider sandbox', detail: provider === 'claude' ? 'Standard Local has PowerShell and Bash, unconfined, in a role that writes and, set to Trusted, in any role; Project Restricted has no shell, because this integration cannot confine one on Windows.' : 'Sandbox enforcement and shell execution still need live-provider acceptance. Escalation is refused. Trusted (Standard Local, any role) runs Codex with its own full access instead: no sandbox, approval policy never, confirmed by Codex before input; not yet run in a real turn.' };
      if (provider === 'grok') crewCatalog(provider, capabilities, version, observedAt);
      const activation = this.activationState(provider, claudeSetup);
      if (activation.message) return { version, observedAt, capabilities, models: [], unavailable: activation.message, ...(activation.unavailableKind ? { unavailableKind: activation.unavailableKind } : {}) };
      // Local (WP11b): both sub-runtimes' models and each one's state, so New agent can offer Strata and Hermes
      if (provider === 'local') { const adapter = this.adapter('local'); if (adapter instanceof LocalManagedAdapter) { try { return { version, observedAt, capabilities, ...await adapter.catalogModels() }; } catch (error) { return { version, observedAt, capabilities, models: [], unavailable: safe((error as Error).message) }; } } }
      // OpenCode never asks its installed CLI for a catalog: that could discover account/provider state. The New agent
      // model control accepts the explicit lattice-local-<endpoint>/<model> route name and admission verifies its exact
      // app-owned loopback endpoint before a process starts.
      if (provider === 'opencode') {
        try {
          const servers = await this.deps.openCodeServers?.(refresh) ?? [];
          const models: RuntimeModel[] = [];
          for (const server of servers) {
            if (server.state !== 'running') continue;
            for (const m of server.models ?? []) {
              const id = `lattice-local-${server.id}/${m.id}`;
              if (id.length > 200 || !this.openCodeLocalRoute({ model: id, localEndpoint: server.id })) continue;
              models.push({ id, label: `${server.label} · ${m.id}${m.loaded ? ' · loaded' : ''}`, efforts: [], images: false });
            }
          }
          return { version, observedAt, capabilities, models };
        } catch (error) { return { version, observedAt, capabilities, models: [], unavailable: safe((error as Error).message) }; }
      }
      try { return { version, observedAt, capabilities, models: await this.adapter(provider).models?.(provider === 'codex' ? this.deps.config.providers.codexTrial?.workDir ?? this.deps.config.dataDir : this.deps.config.dataDir) ?? [] }; }
      catch (error) { return { version, observedAt, capabilities, models: [], unavailable: safe((error as Error).message) }; }
    })().then((c) => {
      // the owner's own CLI defaults (2026-11-13): what a new agent's form starts on, matched to the rows just listed
      const defaults = c.unavailable ? undefined : resolveCliDefaults(provider, this.ownerDefaultsRaw(provider), c.models);
      return defaults ? { ...c, defaults } : c;
    });
    const entry: { at: number; refreshing: boolean; result: Promise<RuntimeCatalog>; models?: string[]; rows?: RuntimeModel[] } = { at: Date.now(), refreshing: refresh, result };
    void result.then((c) => {
      entry.refreshing = false;
      if (!c.unavailable && c.models.length) { entry.models = c.models.map((m) => m.id); entry.rows = c.models; }
    }, () => { if (this.catalogs.get(provider) === entry) this.catalogs.delete(provider); });
    this.catalogs.set(provider, entry); return result;
  }
  /** What the owner's CLI for this runtime names as its defaults, as written (cli-defaults.ts); none without sources. */
  private ownerDefaultsRaw(provider: Backend): OwnerDefaults {
    return this.deps.cliDefaults ? ownerDefaults(provider, this.deps.cliDefaults) : {};
  }
  /**
   * The owner's own CLI defaults for a runtime now, matched to the rows it listed the last time its catalog was read (none
   * read: the model as his settings write it, unmatched). Nothing is run to find out. The gateway's members, the
   * Orchestrator's spending cap and the turn's default effort read it.
   */
  cliDefaults(provider: Backend): CliDefaults | undefined {
    const rows = this.catalogs.get(provider)?.rows, raw = this.ownerDefaultsRaw(provider);
    if (rows) return resolveCliDefaults(provider, raw, rows);
    const cli = DEFAULTS_CLI[provider];
    return cli ? { cli, ...(raw.model ? { model: raw.model } : {}), ...(raw.effort ? { effort: raw.effort } : {}), ...(raw.efforts ? { efforts: raw.efforts } : {}) } : undefined;
  }
  /** The names the owner's own default model goes by on a runtime: the row it was matched to and the name his settings
   * write, where they differ (an alias). For the Orchestrator's spending cap (orchestration/spend-cap.ts). */
  ownerModelNames(provider: Backend): string[] {
    return [...new Set([this.cliDefaults(provider)?.model, this.ownerDefaultsRaw(provider).model].filter((x): x is string => !!x))];
  }
  /** The effort a turn with none chosen runs at on this runtime and model, where the owner's CLI names one: Claude's is the
   * one its turn passes (turnDefaultEffort); Codex and Grok read theirs from his config themselves. */
  defaultEffortOf(provider: Backend, model: string): string | undefined {
    return provider === 'claude' ? this.turnDefaultEffort(provider, { model }) : provider === 'codex' || provider === 'grok' ? this.ownerDefaultsRaw(provider).effort : undefined;
  }
  /**
   * The effort a turn with none chosen gives its runtime (2026-11-13): Claude only, the owner's own Claude Code effort level
   * for this model (a per-model one first), unless the model's last listed row is known not to take it; the turn passes it
   * as Claude Code's own setting (claude.ts). Codex, Grok and agy read their own CLI's default when no effort is passed;
   * Cursor and Local have none to read. An effort the agent chose is never replaced (the caller passes none then).
   */
  turnDefaultEffort(provider: Backend, config: Pick<ManagedConfig, 'model' | 'effort'>): string | undefined {
    if (provider !== 'claude' || config.effort) return undefined;
    const rows = this.catalogs.get(provider)?.rows ?? [], effort = ownerEffortFor(this.ownerDefaultsRaw(provider), config.model, rows);
    if (!effort || !['low', 'medium', 'high', 'xhigh'].includes(effort)) return undefined;
    const row = rows.find((r) => r.id === config.model) ?? rows.find((r) => namesRow(config.model, r));
    return row && !row.efforts.includes(effort) ? undefined : effort;
  }
  async reconcile(id: string) {
    this.assertOpen(); const s = this.get(id);
    const custody = this.custody.get(id); if (custody && !['released', 'attested'].includes(custody.state)) throw coded('Check Unfinished programs before you mark this message delivered. Stopping the program and confirming it stopped are separate steps.', 'CONFLICT');
    if (this.starting.has(id) || this.attached(id)) throw coded('The agent is still connected to its program.', 'CONFLICT');
    if (!s.binding.nativeId) return { detail: 'No native identity was acknowledged. Delivery remains unknown; nothing was resent.', session: s };
    const unavailable = this.activationState(s.provider).message; if (unavailable) throw coded(unavailable, 'UNAVAILABLE');
    const action = this.state.actions.find(a => a.id === s.activeAction) ?? [...this.state.actions].reverse().find((a) => a.sessionId === id && a.kind === 'send' && ['transmitting', 'acknowledged', 'unknown'].includes(a.delivery));
    const beforeHistory = this.deps.historyVersion?.(s.provider, s.binding.nativeId!);
    const evidence = await this.adapter(s.provider).observe?.({ cwd: s.cwd, nativeId: s.binding.nativeId, actionId: action?.id, nativeTurnId: action?.nativeTurnId });
    if (!evidence) return { detail: 'This runtime cannot establish the saved turn outcome through read-only evidence. Nothing was resumed.', session: s };
    const afterHistory = this.deps.historyVersion?.(s.provider, s.binding.nativeId!);
    if (evidence.acknowledged && action) {
      this.mutate(() => { action.delivery = 'acknowledged'; s.execution = evidence.execution; s.activeAction = evidence.execution === 'unknown' ? action.id : undefined; s.binding.writer = 'unknown'; s.updatedAt = now(); if (evidence.execution !== 'unknown') s.recovery = { actionId: action.id, source: 'provider', verdict: evidence.execution, at: now(), historyVersion: beforeHistory === afterHistory ? afterHistory : undefined }; });
      if (evidence.execution !== 'unknown') {
        const v3 = this.activeProviderV3(s.provider);
        if (v3 && v3.listUnresolvedUnknown(s.id).some((u) => u.operationId === action.id)) {
          v3.resolveUnknownTurn(action.id, {
            source: 'provider',
            verdict: evidence.execution,
            finalStatus: evidence.execution === 'finished' ? 'completed' : evidence.execution === 'interrupted' ? 'cancelled' : 'failed',
          });
        }
      }
    }
    if (s.execution === 'unknown') this.cancelPending(s.id, 'Outcome is unresolved; queued messages were never transmitted and remain recoverable.');
    return { detail: evidence.detail, session: s };
  }
  verdict(id: string, actionId: string, verdict: 'delivered' | 'not-delivered', note: string) {
    this.assertOpen(); const s = this.get(id), action = this.state.actions.find(a => a.id === actionId && a.sessionId === id && a.kind === 'send');
    const v3 = this.activeProviderV3(s.provider);
    const v3Unknown = v3?.listUnresolvedUnknown(id).some((u) => u.operationId === actionId) ?? false;
    const hostedActive = Boolean(v3?.isHostedOperationActive(actionId)) || Boolean(s.activeAction && v3?.isHostedOperationActive(s.activeAction));
    if (this.starting.has(id) || this.attached(id) || hostedActive || (s.execution !== 'unknown' && !v3Unknown) || (!action && !v3Unknown) || (s.activeAction && s.activeAction !== actionId)) throw coded('Only the exact unresolved action without an attached or active hosted runtime can receive a verdict.', 'CONFLICT');
    const custody = this.custody.get(id);
    const activeCustody = custody && this.warmRecord(id, custody) ? custody.warm?.prior : custody;
    if (activeCustody && !['released', 'attested'].includes(activeCustody.state) && (!action || s.exitConfirmedFor !== action.id && !(activeCustody.actionId === action.id && ['released', 'attested'].includes(activeCustody.state)))) throw coded('A program from this reply may still be running. Marking the message delivered doesn\'t unlock the folder, so check Unfinished programs first.', 'CONFLICT');
    if (action && s.execution === 'unknown' && s.exitConfirmedFor !== action.id && !(activeCustody?.actionId === action.id && ['released', 'attested'].includes(activeCustody.state))) throw coded('A program from this reply may still be running. Marking the message delivered doesn\'t unlock the folder, so check Unfinished programs first.', 'CONFLICT');
    const historyVersion = s.binding.nativeId ? this.deps.historyVersion?.(s.provider, s.binding.nativeId) : undefined;
    if (v3 && v3Unknown) {
      v3.resolveUnknownTurn(actionId, {
        source: 'user',
        verdict: `${verdict}: ${safe(note)}`,
        finalStatus: verdict === 'delivered' ? 'completed' : 'failed',
      });
    }
    if (action) {
      this.mutate(() => { s.recovery = { actionId, source: 'user', verdict: `${verdict}: ${safe(note)}`, at: now(), historyVersion }; s.execution = 'interrupted'; s.activeAction = undefined; s.updatedAt = now(); action.error = `User recorded ${verdict}; provider delivery remains ${action.delivery}. ${safe(note)}`; });
    } else if (v3Unknown) {
      // Settling a ledger-only unknown turn records the owner's verdict without ever resending the message.
      this.mutate(() => { s.recovery = { actionId, source: 'user', verdict: `${verdict}: ${safe(note)}`, at: now(), historyVersion }; if (s.execution === 'unknown') s.execution = 'interrupted'; if (s.activeAction === actionId) s.activeAction = undefined; s.updatedAt = now(); });
    }
    this.cancelPending(id, 'User resolved an uncertain outcome; unsent text retained for deliberate new work.');
    return s;
  }
  review(id: string, outcome: ManagedSession['outcome']) { const s = this.get(id); this.mutate(() => { s.outcome = outcome; s.updatedAt = now(); }); return s; }
  /** Snapshots never wait for PATH. Admission must settle a cold or expired lookup before deciding. */
  activation(provider: Backend, purpose: 'view' | 'admission' = 'admission'): string | undefined {
    return this.activationState(provider, undefined, purpose).message;
  }
  /** One nonblocking observation for status. Keep the refusal and its remedy together even on a cold lookup. */
  activationView(provider: Backend): { message?: string; setup?: RuntimeSetupStep } {
    const { message, setup, unavailableKind } = this.activationState(provider, undefined, 'view');
    return { message, setup: setup ?? unavailableKind };
  }
  /** The public activation string comes from this structured result so only the exact missing-program branch tags a catalog. */
  private activationState(provider: Backend, knownClaude?: { route: ReturnType<typeof claudeRoute>; bin?: ResolvedBinary; installed?: ResolvedBinary; problem?: string }, purpose: 'view' | 'admission' | 'launch' = 'launch'): { message?: string; unavailableKind?: RuntimeCatalog['unavailableKind']; setup?: RuntimeSetupStep } {
    if (provider === 'cursor') return { message: 'Cursor (removed)' };
    const all = this.availability();
    if (all) return { message: all };
    const off = this.deps.runtimeOff?.(provider);
    if (off) return { message: off };
    if (!this.deps.config.providers.allowManagedSessions) return { message: 'Managed agents are turned off on this PC. Ask the person who set up Lattice Aspect to enable them in its settings file, then restart the app.' };
    if (this.deps.adapters?.[provider] || provider === 'local') return {};
    const v3 = this.activeProviderV3(provider);
    if (v3) {
      const drv = v3.core.registry.get(provider as ProviderId);
      if (drv && !(drv instanceof ClaudeV3Driver || drv instanceof CodexV3Driver || drv instanceof AcpDriver || drv instanceof AntigravityPerTurnDriver)) {
        return {};
      }
    }
    // Claude can run an already-approved managed route through the SDK's bundled Claude Code when no native Claude Code is
    // installed. That fallback cannot make the native terminal route available, so an unconfigured Claude must still hear
    // about the missing program before it hears advice to use it. Resolve each executable once: resolve() shells out on Windows.
    const { providers } = this.deps;
    const resolve = () => {
      if (purpose === 'view' && providers.resolveNonBlocking) return providers.resolveNonBlocking(provider);
      if (purpose === 'admission' && providers.resolveAvailability) return providers.resolveAvailability(provider, purpose);
      return providers.resolve(provider);
    };
    const claude = provider === 'claude' ? knownClaude ?? this.claudeSetup({ resolve }) : undefined;
    const bin = claude ? claude.bin : resolve();
    if (purpose === 'view' && providers.binaryLookupPending?.(provider)) {
      return { message: 'Checking whether the runtime is available on this PC.', setup: 'checking' };
    }
    if (!bin || (claude && !claude.installed && !claude.route)) {
      if (provider === 'opencode') return { message: 'OpenCode’s supported native executable was not found. Install OpenCode’s native executable, then restart Lattice Aspect and click Check again in Set up.', unavailableKind: 'program-missing' };
      if (provider === 'claude') return { message: `Claude Code (claude) was not found on this PC. ${CLAUDE_INSTALL_STEPS}`, unavailableKind: 'program-missing' };
      const program = { codex: 'Codex CLI (codex)', antigravity: 'Antigravity CLI (agy)', grok: 'Grok CLI (grok)' }[provider];
      return { message: `${program} isn’t installed on this PC. Install it, then click Check again in Set up.`, unavailableKind: 'program-missing' };
    }
    if (claude?.problem) return { message: claude.problem };
    if (claude && !['api-key-approved', 'provider-approved'].includes(this.deps.config.providers.claudeManagedAuth ?? 'blocked')) return { setup: 'account-choice', message: 'In New agent, choose Use my Claude subscription after Claude Code confirms your subscription sign-in, or choose An Anthropic API key for separately billed use.' };
    if (claude && !claude.route) return { setup: 'account-choice', message: 'The saved Claude account choice is incomplete. In New agent, choose Use my Claude subscription after Claude Code confirms your subscription sign-in, or choose An Anthropic API key for separately billed use.' };
    if (provider === 'codex' && !codexRoute(this.deps.config.providers.codexManagedRoute)) return { setup: 'account-choice', message: 'In New agent, press Use my ChatGPT sign-in to run Codex on your plan, or choose An OpenAI API key.' };
    if (provider === 'opencode') return { message: directNativeBinaryProblem(bin, 'OpenCode') };
    return {};
  }

  /** What creating a conversation refuses about its runtime and configuration, before anything is stored: room in the
   * ledger for `adding` more, the trust acknowledgement, the access mode as measured, MCP servers and tool grants. */
  private admit(provider: Backend, config: ManagedConfig, adding = 1) {
    if (provider === 'cursor') throw coded('Cursor (removed)', 'UNAVAILABLE');
    const off = this.deps.runtimeOff?.(provider);
    if (off) throw coded(off, 'MODULE_OFF');
    if (this.state.sessions.length + adding > LIMITS.sessions) throw coded('You’ve reached the limit of 500 saved agent conversations. Archiving keeps the history and doesn’t make room for another conversation.', 'UNAVAILABLE');
    if (!config.trustRuntime) throw coded('Review the tools and what the agent can access before you start it.', 'NOT_APPROVED');
    accessAllowed(provider, config, this.availabilityFor(provider, config));
    if (provider === 'opencode') {
      const route = this.openCodeRouteProblem(config);
      if (route) throw coded(route, 'UNAVAILABLE');
    }
    this.mcpAllowed(provider, config);
    this.grantsAllowed(provider, config);
  }
  /**
   * Everything create() would refuse for these conversations in this folder, checked now and stored nowhere (starter
   * projects, upgrade plan C, check all of it before their first write): the folder by the work-location rules (it may not
   * be made yet), then each runtime and configuration as create() admits it, the ledger's room for all of them counted.
   * Throws create()'s own refusal. cwd undefined (the gateway's create_team without a project, review of package 3.3): each
   * conversation gets its own scratch folder, which create() picks, so only the runtimes and configurations are checked.
   */
  checkCreate(cwd: string | undefined, agents: ReadonlyArray<{ provider: Backend; config: ManagedConfig }>): void {
    this.assertOpen();
    if (cwd !== undefined) {
      const real = this.scope(cwd, true), vault = this.deps.config.vaultPath;
      if (vault && (isInside(real, realpathLenient(vault)) || isInside(realpathLenient(vault), real))) throw coded('Choose a working folder separate from your notes folder. Neither folder can contain the other.', 'FORBIDDEN');
    }
    for (const a of agents) this.admit(a.provider, this.withLocations(stamped(a.config, a.provider)), agents.length);
  }
  /**
   * Takes back a conversation that was made and never used (starter projects, when a later step of the same request
   * fails): no turn, no queued send, no native session, and in no team (`teamMembers`: every session a team lists, which
   * the caller reads from the team service; a team's teammate is never pulled out from under it). Its record and its
   * context pack go; anything else refuses.
   */
  withdraw(id: string, teamMembers: ReadonlySet<string>): boolean {
    const s = this.state.sessions.find((x) => x.id === id);
    if (!s) return false;
    this.assertIdentity(id);
    if (teamMembers.has(id)) throw coded('You can’t undo creating this conversation while it belongs to a team.', 'CONFLICT');
    // Even a reservation before the first send must keep its session. An unmatched custody
    // record fences all managed recovery on the next boot, including a retired warm runtime.
    if (!this.custody.recoveryAvailable() || this.custody.get(id)) throw coded('A program from this conversation may still be running. Check Unfinished programs before you try to undo it again.', 'CONFLICT');
    if (s.binding.nativeId || s.execution !== 'idle' || this.starting.has(id) || this.attached(id) || this.state.actions.some((a) => a.sessionId === id)) throw coded('You can’t undo creating this conversation because it’s already been used.', 'CONFLICT');
    this.mutate(() => { this.state.sessions = this.state.sessions.filter((x) => x.id !== id); });
    try { fs.rmSync(path.join(this.deps.config.dataDir, 'managed-context', id), { recursive: true, force: true }); } catch { /* the record is gone; a left context file is never read */ }
    // its components go with it the same way (2026-11-25; one never used has none, but nothing of it is left behind)
    try { this.componentStore.removeSession(id); } catch { /* the record is gone; a left component file is never read */ }
    return true;
  }

  /** workRoot: an agent worktree of the project (WorktreeService), used instead of the project folder itself. */
  create(input: { idempotencyKey: string; provider: Backend; title?: string; projectId?: string; workRoot?: string; agentId?: string; parentSessionId?: string; config: ManagedConfig }): ManagedSession {
    this.assertOpen();
    if (input.parentSessionId) this.assertIdentity(input.parentSessionId);
    input = { ...input, config: this.withLocations(stamped(input.config, input.provider)) };
    const id = sha256(`managed-create:${input.idempotencyKey}`).slice(0, 32);
    const existing = this.state.sessions.find((s) => s.id === id);
    if (existing) {
      if (existing.provider !== input.provider || existing.projectId !== input.projectId || existing.agentId !== input.agentId || existing.parentSessionId !== input.parentSessionId || canonical(existing.config) !== canonical(input.config)) throw coded('This request already belongs to a different conversation.', 'CONFLICT');
      return existing;
    }
    this.admit(input.provider, input.config);
    let cwd: string;
    if (input.projectId) {
      const project = this.deps.store.state.projects.find((p) => p.id === input.projectId && !p.archived);
      if (!project?.rootPath || !supportedManagedPath(project.rootPath)) throw coded('Choose a regular folder you can open on this PC.', 'BAD_REQUEST');
      if (input.workRoot && !this.deps.worktrees?.isAgentWorktree(input.workRoot, project.rootPath)) throw coded('That folder is not an agent worktree of this project.', 'FORBIDDEN');
      cwd = this.validateScope(input.workRoot ?? project.rootPath);
    } else {
      cwd = managedScratch(this.deps.config.dataDir, id, sha256(canonical({ provider: input.provider, config: input.config })), this.protectedRoots(), this.deps.config.paths?.work);
    }
    const vault = this.deps.config.vaultPath;
    if (vault && (isInside(cwd, realpathLenient(vault)) || isInside(realpathLenient(vault), cwd))) throw coded('Choose a working folder separate from your notes folder. Neither folder can contain the other.', 'FORBIDDEN');
    cwd = this.validateScope(cwd);
    const at = now();
    const session: ManagedSession = { id, key: `${input.provider}:${id}`, version: 1, provider: input.provider, kind: 'managed', title: input.title?.trim() || 'New managed conversation', projectId: input.projectId, cwd, ...(input.agentId ? { agentId: input.agentId } : {}), ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}), createdBy: 'user', binding: { executor: 'owned-process', writer: 'unknown' }, config: input.config, configVersion: 1, connection: 'disconnected', execution: 'idle', outcome: 'unreviewed', createdAt: at, updatedAt: at };
    this.mutate(() => this.state.sessions.push(session));
    this.auditMcp(session, [], mcpLabels(session.config));
    this.auditGrants(session, [], session.config.grants ?? []);
    // a new agent is given its context pack before its first turn; a pack that cannot be made is no reason to refuse the agent
    try { this.contextPack(session.id); } catch { /* it starts without one, as before 2.2 */ }
    this.notifyAgentRegistryShadow('create', session);
    return session;
  }

  configure(id: string, revision: number, config: ManagedConfig, confirmWiden = false,
    ownerApproval?: (session: ManagedSession, next: ManagedConfig) => ManagedSession['swarmApproval']): ManagedSession {
    this.assertOpen(id);
    const s = this.get(id);
    config = this.withLocations(stamped(config, s.provider));
    if (canonical(s.config) === canonical(config) && s.configVersion === revision + 1) return s; // Exact retry after a lost successful response.
    if (this.unsettled(s) || s.configVersion !== revision) throw coded('The settings changed, or a reply is running, waiting or still needs review. Changes apply before the next reply.', 'CONFLICT');
    const archiveOpenCodeProfile = this.checkConfig(s, config, confirmWiden);
    const approval = ownerApproval?.(s, config);
    return this.storeConfig(s, config, { archiveOpenCodeProfile, approval });
  }
  /** What a settings change must pass before it is stored, or kept for the next reply. Says whether OpenCode needs a fresh private profile. */
  private checkConfig(s: ManagedSession, config: ManagedConfig, confirmWiden: boolean): boolean {
    const held = this.deps.configureProblem?.(s, config);
    if (held) throw coded(held, 'FORBIDDEN');
    accessAllowed(s.provider, config, this.availabilityFor(s.provider, config));
    let archiveOpenCodeProfile = false;
    if (s.provider === 'opencode') {
      const route = this.openCodeRouteProblem(config);
      if (route) throw coded(route, 'UNAVAILABLE');
      archiveOpenCodeProfile = this.needsFreshOpenCodeProfile(s, config);
    }
    // Local's sub-runtime (WP11b, 2026-11-04) is the agent's harness and conversation: it never changes on an existing agent
    if (s.provider === 'local' && (s.config.localRuntime ?? 'strata') !== (config.localRuntime ?? 'strata')) throw coded('A Local agent stays on Strata or Hermes. Start a new agent to switch between them.', 'CONFLICT');
    this.mcpAllowed(s.provider, config, [...(s.config.mcp ?? []), ...(s.config.mcpRead ?? [])]);
    this.grantsAllowed(s.provider, config, s.config.grants);
    // Reaching more (reads beyond the folder, or writes) is never a side effect of an edit: it needs its own confirmation.
    const wider = widens(s.provider, s.config, config);
    if (wider.length && !confirmWiden) throw coded(`This change lets the agent ${wider.join(' and ')}. Confirm it to apply before its next turn.`, 'CONFIRM_REQUIRED');
    return archiveOpenCodeProfile;
  }
  /** Stores a checked settings change. waiting: the queued messages that go out with it (takeNextModel); any other keeps what it was queued with.
   * taken: it is the choice kept for the next reply, which is spent whatever it changed. */
  private storeConfig(s: ManagedSession, config: ManagedConfig, { archiveOpenCodeProfile, approval, waiting = [], taken = false }: { archiveOpenCodeProfile: boolean; approval?: ManagedSession['swarmApproval']; waiting?: ManagedAction[]; taken?: boolean }): ManagedSession {
    if (archiveOpenCodeProfile) archiveOpenCodePrivateProfile(this.deps.config.dataDir, s.id);
    const previous = s.config, before = mcpLabels(s.config), grantsBefore = s.config.grants ?? [];
    this.mutate(() => {
      // a choice kept for the next reply is spent by the change that takes it on, or by a later edit of the model itself
      if (taken || config.model !== previous.model || config.effort !== previous.effort || config.localEndpoint !== previous.localEndpoint) delete s.nextModel;
      s.config = config;
      s.configVersion++;
      for (const a of waiting) { a.config = { ...config }; a.policyVersion = s.configVersion; }
      if (approval) s.swarmApproval = approval;
      s.updatedAt = now();
    });
    if (
      s.provider === 'local'
      && (s.config.localRuntime ?? 'strata') === 'strata'
      && (previous.localEndpoint !== config.localEndpoint || previous.model !== config.model)
    ) {
      this.v3SessionInputFingerprints.delete(s.id);
      const v3 = this.activeProviderV3(s.provider);
      if (v3) {
        const closing = v3.closeSession(s.id, 'Local · Strata route or model changed')
          .catch(() => undefined)
          .finally(() => {
            if (this.pendingV3SessionCloses.get(s.id) === closing) this.pendingV3SessionCloses.delete(s.id);
          });
        this.pendingV3SessionCloses.set(s.id, closing);
      }
    }
    this.auditMcp(s, before, mcpLabels(config));
    this.auditGrants(s, grantsBefore, config.grants ?? []);
    try { this.configured?.(s, previous); } catch { /* an observer never undoes the stored change */ }
    this.notifyAgentRegistryShadow('configure', s);
    return s;
  }
  /**
   * The model and reasoning level picked in an agent's own chat (the owner, 2026-12-23). Idle: stored at once, as any settings change is.
   * While it replies, or with messages waiting, the choice is kept (nextModel) and taken on before its next reply; the reply
   * under way keeps what it was sent with. Only the model and the reasoning level change: every permission stays as it is.
   */
  chooseModel(id: string, choice: ModelChoice, ownerApproval?: (session: ManagedSession, next: ManagedConfig) => ManagedSession['swarmApproval']): ManagedSession {
    this.assertOpen(id);
    const s = this.get(id);
    if (s.archivedAt) throw coded('This conversation is archived. Restore it to change its model.', 'CONFLICT');
    if (choice.localEndpoint !== undefined) {
      if (s.provider !== 'local' || localRuntimeOf(s.config) !== 'strata') throw coded('Only an agent on a local model server can change its server.', 'BAD_REQUEST');
      const servers = this.localServers();
      if (!servers.some((e) => e.id === choice.localEndpoint)) throw coded('That model server is not in the list any more. Open the menu again to see the models that are running.', 'UNAVAILABLE');
      // an agent with no server recorded runs on the first one (endpointFor), so naming it changes nothing
      if (s.config.localEndpoint === undefined && servers[0]!.id === choice.localEndpoint) choice = { model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}) };
    }
    if (choice.model === s.config.model && choice.effort === s.config.effort && (choice.localEndpoint ?? s.config.localEndpoint) === s.config.localEndpoint) {
      if (s.nextModel) this.mutate(() => { delete s.nextModel; s.updatedAt = now(); });
      this.nextApprovals.delete(s.id);
      return s;
    }
    const config = this.withChoice(s, choice);
    if (s.modelNote) this.mutate(() => { delete s.modelNote; });
    if (!this.unsettled(s)) return this.configure(s.id, s.configVersion, config, false, ownerApproval);
    this.checkConfig(s, config, false);
    this.mutate(() => { s.nextModel = { model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}), ...(choice.localEndpoint ? { localEndpoint: choice.localEndpoint } : {}) }; s.updatedAt = now(); });
    if (ownerApproval) this.nextApprovals.set(s.id, ownerApproval);
    return s;
  }
  /** The local model servers an agent can run on now: the configured ones, then those a launch profile started. */
  private localServers(): readonly LocalEndpointConfig[] {
    const url = this.deps.config.local?.strataUrl ?? DEFAULT_STRATA_URL;
    return withLiveEndpoints(this.deps.config.local?.endpoints, url, this.deps.liveLocalEndpoints?.() ?? []) ?? resolveEndpoints(undefined, url).endpoints;
  }
  private withChoice(s: ManagedSession, choice: ModelChoice): ManagedConfig {
    const { effort: _effort, localEndpoint: was, ...rest } = s.config;
    // a local model runs on the server that has it: Strata's is named with the pick, OpenCode's by the route its id starts with
    const at = s.provider === 'opencode' ? was && /^lattice-local-([a-z0-9][a-z0-9-]{0,39})\//.exec(choice.model)?.[1] : choice.localEndpoint ?? was;
    return this.withLocations(stamped({ ...rest, model: choice.model, ...(choice.effort ? { effort: choice.effort } : {}), ...(at ? { localEndpoint: at } : {}) }, s.provider));
  }
  /**
   * Takes on the model or reasoning level kept while a reply was going, once nothing of this conversation runs: the messages
   * waiting in its queue go out with it. An approved handoff is bound to the settings it was approved with, so while one
   * waits the choice waits behind it. A choice that can no longer be used is dropped and the conversation says why.
   */
  private takeNextModel(id: string): void {
    const s = this.state.sessions.find((x) => x.id === id), choice = s?.nextModel;
    if (!s || !choice || this.closing || this.faulted || this.deps.operations.readOnly) return;
    if (ACTIVE.has(s.execution) || s.execution === 'unknown' || !!this.unresolvedV3Unknown(s) || this.starting.has(id) || this.attached(id) || this.finishingTurn(id)) return;
    const waiting = this.state.actions.filter((a) => a.sessionId === id && a.kind === 'send' && a.delivery === 'pending');
    if (waiting.some((a) => a.dispatchId)) return;
    const approve = this.nextApprovals.get(id);
    this.nextApprovals.delete(id);
    try {
      const config = this.withChoice(s, choice), archiveOpenCodeProfile = this.checkConfig(s, config, false);
      this.storeConfig(s, config, { archiveOpenCodeProfile, approval: approve?.(s, config), waiting: waiting.filter((a) => a.policyVersion === s.configVersion), taken: true });
    } catch (error) {
      if (!this.faulted) this.mutate(() => { delete s.nextModel; s.modelNote = `The model you picked couldn’t be used, so this agent stays on ${modelLabel(s.config.model.replace(/^(?:strata:|hermes:|lattice-local-[^/]+\/)/, ''))}. ${safe((error as Error).message)}`; s.updatedAt = now(); });
    }
  }
  private assertNoActiveTurnForOp(s: ManagedSession, operation: 'rename' | 'rewind' | 'compact'): void {
    const v3Active = s.provider !== 'cursor' && Boolean(this.activeProviderV3(s.provider)?.hasActiveTurn(s.id));
    if (ACTIVE.has(s.execution) || this.starting.has(s.id) || this.attached(s.id) || this.finishingTurn(s.id) || v3Active) {
      throw coded(`You can’t ${operation} this conversation while the agent is replying. Wait for it to finish or stop it first.`, 'TURN_ACTIVE');
    }
  }
  /** Renames a managed conversation and syncs the title through `ProviderV3Facade` when V3 is active. */
  async rename(id: string, title: string): Promise<ManagedSession> {
    this.assertOpen(id);
    const trimmed = title.trim();
    if (!trimmed) throw coded('Enter a conversation title.', 'BAD_REQUEST');
    const s = this.get(id);
    this.assertNoActiveTurnForOp(s, 'rename');
    const v3 = this.activeProviderV3(s.provider);
    if (v3 && s.provider !== 'cursor') {
      const localBackend: LocalSubBackend | undefined = s.provider === 'local' ? localRuntimeOf(s.config) : undefined;
      await v3.renameConversation(s.id, trimmed, {
        provider: s.provider as ProviderId,
        ...(localBackend ? { localBackend } : {}),
      });
    }
    this.mutate(() => { s.title = trimmed; s.updatedAt = now(); });
    this.notifyAgentRegistryShadow('rename', s);
    return s;
  }
  /** Forwards native conversation fork through `ProviderV3Facade` with full v1 admission checks, audit logs, and context pack creation. */
  async fork(id: string, opts: { readonly title?: string; readonly idempotencyKey?: string } = {}): Promise<ManagedSession> {
    this.assertOpen(id);
    const s = this.get(id);
    if (s.provider === 'cursor') throw coded('Cursor (removed)', 'UNAVAILABLE');
    const v3 = this.activeProviderV3(s.provider);
    if (!v3) throw coded('Conversation fork requires Provider V3 with a driver supporting native fork.', 'UNSUPPORTED_CAPABILITY');
    const config = this.withLocations(stamped(structuredClone(s.config), s.provider));
    const newKey = opts.idempotencyKey ?? randomUUID();
    const newId = sha256(`managed-create:${newKey}`).slice(0, 32);
    const existing = this.state.sessions.find((item) => item.id === newId);
    if (existing) {
      if (existing.provider !== s.provider || existing.projectId !== s.projectId || canonical(existing.config) !== canonical(config)) {
        throw coded('This request already belongs to a different conversation.', 'CONFLICT');
      }
      return existing;
    }
    // Fault E: Enforce ALL v1 creation admission checks and folder/vault scope rules BEFORE calling native fork.
    this.admit(s.provider, config);
    const cwd = this.validateScope(s.cwd);
    const vault = this.deps.config.vaultPath;
    if (vault && (isInside(cwd, realpathLenient(vault)) || isInside(realpathLenient(vault), cwd))) {
      throw coded('Choose a working folder separate from your notes folder. Neither folder can contain the other.', 'FORBIDDEN');
    }
    const localBackend: LocalSubBackend | undefined = s.provider === 'local' ? localRuntimeOf(config) : undefined;
    const forkTitle = opts.title?.trim() || `${s.title} (fork)`;
    const handle = await v3.forkConversation(s.id, {
      newSessionId: newId,
      title: forkTitle,
      provider: s.provider as ProviderId,
      ...(localBackend ? { localBackend } : {}),
    });
    const at = now();
    const copiedContext = s.context ? structuredClone(s.context) : undefined;
    const forked: ManagedSession = {
      id: newId,
      key: `${s.provider}:${newId}`,
      version: 1,
      provider: s.provider,
      kind: 'managed',
      title: forkTitle,
      projectId: s.projectId,
      cwd,
      createdBy: 'user',
      binding: {
        executor: 'owned-process',
        writer: 'unknown',
        ...(handle.nativeId ? { nativeId: handle.nativeId } : {}),
        ...(s.binding.nativeId ? { forkedFromId: s.binding.nativeId } : {}),
        ...(s.binding.hostTools ? { hostTools: [...s.binding.hostTools] } : {}),
      },
      config,
      configVersion: 1,
      ...(copiedContext ? { context: copiedContext } : {}),
      connection: 'disconnected',
      execution: 'idle',
      outcome: 'unreviewed',
      createdAt: at,
      updatedAt: at,
    };
    if (copiedContext) {
      try {
        writeDurable(path.join(this.deps.config.dataDir, 'managed-context', forked.id, `${copiedContext.id}.json`), JSON.stringify(copiedContext));
      } catch {
        delete forked.context;
      }
    }
    this.mutate(() => this.state.sessions.push(forked));
    this.auditMcp(forked, [], mcpLabels(forked.config));
    this.auditGrants(forked, [], forked.config.grants ?? []);
    this.deps.store.appendEvent({
      type: 'agent.fork',
      entityType: 'session',
      entityId: forked.key,
      projectId: forked.projectId,
      actor: { kind: 'user', name: 'user' },
      summary: `Forked managed agent “${s.title}” into “${forked.title}”`,
      payload: {
        sourceSessionId: s.id,
        forkedSessionId: forked.id,
        provider: forked.provider,
        ...(handle.nativeId ? { nativeId: handle.nativeId } : {}),
        ...(s.binding.nativeId ? { forkedFromId: s.binding.nativeId } : {}),
      },
    });
    if (!forked.context) {
      try { this.contextPack(forked.id); } catch { /* starts without one, matching create() */ }
    }
    return forked;
  }
  /** Forwards native conversation rewind through `ProviderV3Facade` (returns structured `UNSUPPORTED_CAPABILITY` if unavailable). */
  async rewind(id: string, opts: { readonly toTurnId?: string; readonly steps?: number } = {}): Promise<{ readonly rewound: boolean; readonly nativeId?: string }> {
    this.assertOpen(id);
    const s = this.get(id);
    if (s.provider === 'cursor') throw coded('Cursor (removed)', 'UNAVAILABLE');
    this.assertNoActiveTurnForOp(s, 'rewind');
    const v3 = this.activeProviderV3(s.provider);
    if (!v3) throw coded('Conversation rewind requires Provider V3 with a driver supporting native rewind.', 'UNSUPPORTED_CAPABILITY');
    const localBackend: LocalSubBackend | undefined = s.provider === 'local' ? localRuntimeOf(s.config) : undefined;
    return v3.rewindConversation(s.id, {
      ...opts,
      provider: s.provider as ProviderId,
      ...(localBackend ? { localBackend } : {}),
    });
  }
  /** Forwards native conversation compaction through `ProviderV3Facade` (returns structured `UNSUPPORTED_CAPABILITY` if unavailable). */
  async compact(id: string, opts: { readonly instructions?: string } = {}): Promise<{ readonly compacted: boolean; readonly summary?: string }> {
    this.assertOpen(id);
    const s = this.get(id);
    if (s.provider === 'cursor') throw coded('Cursor (removed)', 'UNAVAILABLE');
    this.assertNoActiveTurnForOp(s, 'compact');
    const v3 = this.activeProviderV3(s.provider);
    if (!v3) throw coded('Conversation compaction requires Provider V3 with a driver supporting native compact.', 'UNSUPPORTED_CAPABILITY');
    const localBackend: LocalSubBackend | undefined = s.provider === 'local' ? localRuntimeOf(s.config) : undefined;
    const res = await v3.compactConversation(s.id, {
      ...opts,
      provider: s.provider as ProviderId,
      ...(localBackend ? { localBackend } : {}),
    });
    if (res.compacted) {
      this.mutate(() => { s.compactedAt = now(); s.updatedAt = now(); });
    }
    return res;
  }
  /**
   * The owner's own selection of context for this agent. selectedBy is the owner as the route established it from its
   * listener (a paired device through the remote door, otherwise the page on the PC): this method has one caller, the
   * page's own route behind the page key, the app's origin and this start's approval token, and its type admits no
   * other principal. A selection by anyone else goes through prepareContext with that principal, and is held to the
   * agent's own scope (docs/TRUST-MODEL.md).
   */
  context(id: string, refs: ContextRef[], instructions: string, selectedBy: OwnerPrincipal = { kind: 'user' }) {
    this.assertOpen(id);
    const s = this.get(id);
    if (this.unsettled(s)) throw coded('Context changes take effect once replies are settled and no messages are waiting to be sent.', 'CONFLICT');
    const manifest = prepareContext(s, refs, instructions, this.deps.files, this.deps.notes, this.deps.trust ? { service: this.deps.trust, selectedBy } : undefined);
    writeDurable(path.join(this.deps.config.dataDir, 'managed-context', s.id, `${manifest.id}.json`), JSON.stringify(manifest));
    this.mutate(() => { s.context = manifest; s.updatedAt = now(); }); return manifest;
  }
  /**
   * The context pack (upgrade plan 2.2, 2026-11-10): what a new agent is given before its first turn without anyone
   * picking it. The notes offered (context-pack.ts) are decided one by one as the agent's own pick, so it gets its
   * default scope and the grants the owner gave it and nothing else; one outside its scope is left out, not refused
   * aloud. What is left goes through prepareContext with the agent as the selector, which bounds it, marks it as
   * untrusted evidence and records every note. It carries no instructions: only the owner writes those. It is made
   * once, for an agent that has no context yet; the owner's own selection (context, above) replaces it. Since 2026-11-10
   * also at the next send of an agent that has none (one made before the pack existed), before its turn is recorded.
   */
  contextPack(id: string): ContextManifest | undefined {
    this.assertOpen();
    const s = this.get(id), trust = this.deps.trust;
    if (s.context || !trust || !this.deps.pack || this.unsettled(s)) return undefined;
    const reader = trust.agent(s);
    const refs = this.deps.pack(s).filter((ref) => ref.kind === 'file' && ref.root === 'vault' && trust.vault({ principal: reader, path: ref.path, action: 'read', selectedBy: reader }).decision.allow);
    if (!refs.length) return undefined;
    const manifest = prepareContext(s, refs, '', this.deps.files, this.deps.notes, { service: trust, selectedBy: reader }, { pack: true });
    writeDurable(path.join(this.deps.config.dataDir, 'managed-context', s.id, `${manifest.id}.json`), JSON.stringify(manifest));
    this.mutate(() => { s.context = manifest; s.updatedAt = now(); });
    return manifest;
  }
  /**
   * What of the conversation's context a turn hands its runtime (lean deliveries, 2026-11-13). Nothing once a turn that
   * carried this packet was acknowledged, as before. The packet whole, as before, when someone chose it (the owner's own
   * selection, whatever instructions came with it) or when this turn has no way to read the notes. The context pack nobody
   * chose, as a list of its notes (context-pack.ts packReference) when the turn can read them: with the context bridge
   * (Claude, Codex: read_context reads the packet), with vault_read among the app's tools it is offered and can reach,
   * or with its own file tools on the vault folder it may read directly (Grok, Local · Hermes while the owner lets
   * them read the whole vault). Gemini in Project Restricted and a Trusted Cursor call vault_read through the tool bridge
   * since 2026-11-20; Cursor below Trusted otherwise has no sure way (its own Cursor permission decides that call): it
   * keeps the packet whole, the lightest thing that still gives it its notes.
   */
  private deliveredContext(s: ManagedSession, action: ManagedAction, previous: string | undefined): ContextManifest | undefined {
    if (!s.context || previous === s.context.id) return undefined;
    if (!isPack(s.context)) return s.context;
    const reader = this.packReader(s, action);
    return reader ? { ...s.context, text: packReference(s.context, reader) } : s.context;
  }
  /**
   * The vault line in front of a turn's text (lean deliveries, 2026-11-13): said once per conversation, and again only
   * when what it says changes (the folder, the grant coming or going: a withdrawn line is said to be withdrawn) or when
   * the conversation cannot be assumed to hold it (lean.ts: a new native session, a shortening of its history its
   * runtime reported or a hand-over since, and the refresh every FULL_EVERY turns). What it holds is read from its last
   * acknowledged send's mark; with none to read (a send from before this, or one no longer kept), the line is said.
   * The mark goes on this turn's action, and counts only once that send is acknowledged.
   */
  private vaultLines(s: ManagedSession, action: ManagedAction, vaultRead: { path: string } | undefined, vaultWrite: { path: string } | undefined, text: string): string {
    const now_ = vaultLineNow(s, vaultRead, vaultWrite), hash = now_.line ? leanHash(now_.line) : 'none', native = s.binding.nativeId;
    const prior = [...this.state.actions].reverse().find((a) => a.sessionId === s.id && a.id !== action.id && a.kind === 'send' && a.delivery === 'acknowledged')?.vaultLine;
    const mark = this.historyMark(s.id), every = historySeen(s.provider, s.config) ? FULL_EVERY.seen : FULL_EVERY.unseen;
    const held = !!prior && prior.hash === hash && !(prior.native && native && prior.native !== native) && !(mark && mark > prior.at) && prior.since + 1 < every;
    let said = '', next: NonNullable<ManagedAction['vaultLine']>;
    if (now_.line && !held) { said = now_.line; next = { kind: now_.kind, hash, since: 0, at: now(), ...(native ? { native } : {}) }; }
    else if (!now_.line && prior && prior.kind !== 'none') { said = vaultLineWithdrawn(prior.kind); next = { kind: 'none', hash, since: 0, at: now(), ...(native ? { native } : {}) }; }
    else next = prior && held ? { ...prior, since: prior.since + 1, ...(native ? { native } : {}) } : { kind: 'none', hash, since: 0, at: now(), ...(native ? { native } : {}) };
    // guards nothing by itself (unmarked, the next turn says the line again): it rides the turn's next write (note), not one of its own
    this.note(() => { action.vaultLine = next; });
    return said ? `${said}\n\n${text}` : text;
  }
  private packReader(s: ManagedSession, action: ManagedAction): PackReader | undefined {
    if (s.provider === 'claude' || s.provider === 'codex') return { kind: 'context' };
    const channel = appToolsChannel(s.provider, s.config);
    // the list by reference wherever the agent can call vault_read (Gemini in either mode and a Trusted Cursor too, since
    // 2026-11-20); not where the runtime's own approval stands in the way of that call (Cursor below Trusted, appToolsAsk):
    // there its own file tools read the folder when it may, otherwise the packet goes whole, as before
    if ((channel === 'native' || (channel === 'bridge' && this.deps.turnTools && takesToolBridge(s))) && !appToolsAsk(s.provider, s.config)) {
      let names: string[] = []; try { names = this.deps.hostTools?.(s, action)?.specs.map((t) => t.name) ?? []; } catch { names = []; }
      if (names.includes('vault_read')) return { kind: 'vault_read' };
    }
    const folder = readsFilesItself(s) ? this.vaultRead(s)?.path : undefined;
    return folder ? { kind: 'folder', folder } : undefined;
  }
  archive(id: string) {
    const s = this.get(id);
    this.assertIdentity(s.id);
    if (this.custody.unavailable || this.needsRecovery(s)) throw coded('Check this conversation’s reply and Unfinished programs before archiving, so you can still see them.', 'CONFLICT');
    if (ACTIVE.has(s.execution) || this.starting.has(s.id) || this.attached(s.id) || this.state.actions.some((a) => a.sessionId === s.id && a.delivery === 'pending')) throw coded('Stop the current reply or let it finish, then cancel any waiting messages before you archive this conversation here.', 'CONFLICT');
    // a runtime started ahead of a send for it ends with it (package C)
    const warm = this.warm.get(s.id); if (warm && warm.state !== 'adopted') void this.retireWarm(warm, 'its conversation was archived');
    this.mutate(() => { s.archivedAt = now(); });
    // what its turns left running ends with it (kept-processes.ts); one that cannot be ended stays listed in Runtime custody
    // with what went wrong, and Quit ends it
    if (this.kept.has(s.id)) void this.kept.stopForSession(s.id, 'its conversation was archived').catch(() => undefined);
    this.notifyAgentRegistryShadow('archive', s);
    return s;
  }
  /** Archived records, newest archive first (2026-11-03): the restore list. Nothing is deleted when archiving. */
  archived() { return this.state.sessions.filter((s) => s.archivedAt && !this.needsRecovery(s)).sort((a, b) => b.archivedAt!.localeCompare(a.archivedAt!)); }
  /** Back into the agent lists, exactly as it was. updatedAt moves so a sweep of finished agents leaves it alone a while. */
  unarchive(id: string) {
    const s = this.get(id);
    this.assertIdentity(s.id);
    if (!s.archivedAt) throw coded('This conversation is not archived.', 'CONFLICT');
    this.mutate(() => { delete s.archivedAt; s.updatedAt = now(); });
    this.notifyAgentRegistryShadow('unarchive', s);
    return s;
  }
  /**
   * Finished agents (2026-11-03, daily-use audit): live records untouched for more than `days` days that are settled (no
   * turn, no queued send, no waiting request, no held custody) and not in `keep` (a teammate of a team that is not
   * archived). Only these may be swept into the archive in one action.
   */
  finishedAgents(days: number, keep: ReadonlySet<string>) {
    const cutoff = Date.now() - days * 86_400_000;
    // one that left a process running (kept-processes.ts) is not finished: archiving it would end that process, so it is
    // archived only on its own, never swept
    return this.state.sessions.filter((s) => !s.archivedAt && !keep.has(s.id) && Date.parse(s.updatedAt) < cutoff && !this.unsettledReason(s.id) && !this.kept.has(s.id));
  }
  /** Archives the given ids that are still finished now; any that changed since the list was shown are reported, not archived. */
  archiveFinished(ids: string[], days: number, keep: ReadonlySet<string>) {
    const ok = new Set(this.finishedAgents(days, keep).map((s) => s.id)), archived: string[] = [], skipped: Array<{ id: string; title: string; reason: string }> = [];
    for (const id of ids) {
      const s = this.state.sessions.find((x) => x.id === id);
      if (!s) { skipped.push({ id, title: id.slice(0, 8), reason: 'not found' }); continue; }
      if (!ok.has(id)) { skipped.push({ id, title: s.title, reason: s.archivedAt ? 'already archived' : keep.has(id) ? 'is a teammate in an active team' : this.unsettledReason(id) ?? (this.kept.has(id) ? 'left a program running (stop it in Unfinished programs, or archive it on its own)' : 'was used recently') }); continue; }
      try { this.archive(id); archived.push(id); } catch (e) { skipped.push({ id, title: s.title, reason: (e as Error).message }); }
    }
    return { archived, skipped };
  }

  /** Admission for a send (OrchestrationStore.admit): capacity established and checked, optional maintenance beside it,
   * which this service joins when it stops (shutdown waits for admission work). */
  private async admitSend() {
    const ops = this.deps.operations;
    await (typeof ops.admit === 'function' ? ops.admit() : ops.prepareAdmission());
    const maintenance = ops.pendingMaintenance?.(); if (maintenance) void this.trackAdmission(maintenance.catch(() => undefined));
  }
  private trackAdmission<T>(work: Promise<T>): Promise<T> {
    this.admissionWork.add(work);
    void work.then(() => this.admissionWork.delete(work), () => this.admissionWork.delete(work));
    return work;
  }
  /** scope (2026-10-11): what the turn is part of (team, task, Team Run): network grants for a task or run cover it. */
  /** attachments (2026-11-07): unsent attachment ids of this conversation (server/attachments), claimed by this send.
   * roomAttachments: a room delivery's files, already claimed by the room's message; only its rooms service passes it. */
  send(id: string, input: { idempotencyKey: string; text: string; dispatchId?: string; images?: Array<{ root: string; path: string }>; attachments?: string[] }, opts: SendOptions = {}): Promise<ManagedAction> {
    return this.trackAdmission(this.sendIntent(id, input, opts));
  }
  private async sendIntent(id: string, input: { idempotencyKey: string; text: string; dispatchId?: string; images?: Array<{ root: string; path: string }>; attachments?: string[] }, opts: SendOptions): Promise<ManagedAction> {
    const acceptedAt = Date.now();
    this.assertOpen();
    if (opts.messageOrigin !== undefined && opts.messageOrigin !== 'aura' && opts.messageOrigin !== 'room' && opts.messageOrigin !== 'agent-review' && opts.messageOrigin !== 'swarm') throw coded('The app doesn’t recognise the sender of this message.', 'BAD_REQUEST');
    let s = this.get(id);
    if (s.provider === 'cursor') throw coded('Cursor (removed)', 'UNAVAILABLE');
    // A stored access configuration this build cannot honour is never run, and never mapped to a broader mode.
    const incompatible = accessCompatibility(s.config);
    if (incompatible) throw coded(`This build cannot run this agent as configured: ${incompatible} Nothing was sent; its stored access is kept for a build that implements it.`, 'INCOMPATIBLE');
    if (!input.text.trim() || input.text.length > 20000) throw coded('Enter a message with 1–20,000 characters.', 'BAD_REQUEST');
    if (input.images?.length && managedOnly(s.provider)) throw coded(`Image attachments are unavailable for ${runtimeLabel(s.provider)}.`, 'UNSUPPORTED');
    if ((input.images?.length ?? 0) > 4) throw coded('Attach at most four images.', 'TOO_LARGE');
    // Attachments (2026-11-07): ids of this conversation's unsent attachments, or a room delivery's files.
    if (input.attachments?.length && opts.roomAttachments) throw coded('Choose attachments from this message or the shared conversation. You can’t combine both sets.', 'BAD_REQUEST');
    const attachIds = input.attachments ?? opts.roomAttachments?.ids ?? [];
    if (attachIds.length) {
      const unsupported = attachmentsUnsupported(s.provider, s.config);
      if (unsupported) throw coded(unsupported, 'UNSUPPORTED');
      if (!this.deps.attachments) throw coded('Attachments are unavailable here. Nothing was sent.', 'UNAVAILABLE');
      if (attachIds.length > ATTACHMENT_LIMITS.perMessage) throw coded(`You can attach up to ${ATTACHMENT_LIMITS.perMessage} files per message.`, 'TOO_LARGE');
    }
    const prior = this.state.actions.find(a => a.key === input.idempotencyKey) ?? this.deps.operations.managedHistory.action(input.idempotencyKey);
    if (prior) {
      opts.admitted?.();
      const priorOrigin = prior.messageOrigin ?? (prior.key.startsWith('room:') ? 'room' : prior.dispatchId && this.deps.operations.get(prior.dispatchId)?.origin === 'agent-assisted' ? 'handoff' : 'user');
      const origin = opts.messageOrigin ?? (input.dispatchId && this.deps.operations.get(input.dispatchId)?.origin === 'agent-assisted' ? 'handoff' : 'user');
      // a retry names the same attachments as the original, as it names the same images
      const sameAttachments = canonical([...(prior.attachments?.files.map(f => f.id) ?? [])].sort()) === canonical([...attachIds].sort());
      // a component's reply (2026-11-25) names its component and its press: the same key with another of either, or with none,
      // is another intent
      const sameReply = (prior.reply?.componentId ?? null) === (opts.reply?.componentId ?? null) && (prior.reply?.interactionId ?? null) === (opts.reply?.interactionId ?? null);
      if (priorOrigin !== origin || prior.sessionId !== id || prior.text !== input.text || prior.dispatchId !== input.dispatchId || canonical((prior.images ?? []).map(({ root, path }) => ({ root, path }))) !== canonical(input.images ?? []) || !sameAttachments || !sameReply) throw coded('Idempotency key reused for a different input intent.', 'CONFLICT');
      return prior; // A transport retry refers to the original immutable attachment/configuration snapshot.
    }
    const refused = this.sendRefusal(s); if (refused) { opts.admitted?.(); throw refused; }
    if (s.modelNote) this.mutate(() => { delete s.modelNote; }); // said until the person writes again
    // a model kept for the next reply that nothing took on yet (a restart in between): this message goes out with it
    this.takeNextModel(s.id);
    if (this.state.actions.filter(a => a.sessionId === s.id && a.delivery === 'pending').length >= LIMITS.queue) { opts.admitted?.(); throw coded('Too many messages are waiting in this conversation. Let one go through or cancel one first.', 'UNAVAILABLE'); }
    // capacity established and checked; optional maintenance runs beside the send (OrchestrationStore.admit, 2026-11-12)
    const admitStart = Date.now();
    await this.admitSend();
    const admitEnd = Date.now();
    this.assertOpen(); this.assertCapacity();
    s = this.get(id);
    // Maintenance yields. A concurrent retry may have committed the exact intent while it was running.
    if (this.state.actions.some(a => a.key === input.idempotencyKey) || this.deps.operations.managedHistory.action(input.idempotencyKey)) return this.send(id, input, opts);
    if (s.archivedAt || this.get(id).execution === 'unknown' || !!this.unresolvedV3Unknown(s) || this.state.actions.filter(a => a.sessionId === s.id && a.delivery === 'pending').length >= LIMITS.queue) { opts.admitted?.(); throw coded('What this conversation can accept changed during maintenance. Nothing was sent.', 'CONFLICT'); }
    // onlyIf (Herdr H2): the caller's own condition, checked after admission and the session's re-read, before anything is
    // recorded; a reason refuses the send with nothing pushed.
    const refusal = opts.onlyIf?.(); if (refusal) { opts.admitted?.(); throw coded(refusal, 'CONFLICT'); }
    const buffers: Buffer[] = [];
    const images = (input.images ?? []).map(ref => {
      if (ref.root !== `project:${s.projectId}`) throw coded('Choose images from this conversation’s project.', 'FORBIDDEN');
      const file = this.deps.files.media(ref.root, ref.path), fd = fs.openSync(file.abs, 'r');
      let bytes: Buffer;
      try {
        if (!fs.fstatSync(fd).isFile() || fs.fstatSync(fd).size > 5_000_000) throw coded('Attach an ordinary image under 5 MB.', 'TOO_LARGE');
        const buf = Buffer.alloc(5_000_001), size = fs.readSync(fd, buf, 0, buf.length, 0);
        if (size > 5_000_000) throw coded('Attachment grew beyond 5 MB while reading.', 'TOO_LARGE');
        bytes = Buffer.from(buf.subarray(0, size));
      } finally { fs.closeSync(fd); }
      // the same PNG, JPEG and WebP checks attachments run (lib/image-sniff.ts), and the file's own type must agree
      const sniffed = sniffImage(bytes);
      if (!sniffed || sniffed !== file.type) throw coded('Attachment contents do not match a supported PNG, JPEG or WebP image.', 'UNSUPPORTED');
      const hash = sha256Buffer(bytes), copy = path.join(this.deps.config.dataDir, 'managed-images', s.id, `${hash}${sniffed === 'image/png' ? '.png' : sniffed === 'image/jpeg' ? '.jpg' : '.webp'}`);
      buffers.push(bytes); return { ...ref, hash, copy };
    });
    // Attachments (2026-11-07): checked here, after every refusal and with no await before they are recorded and claimed,
    // so two sends can never claim the same attachment. A room delivery's files were claimed by the room's message.
    const attachKind: AttachmentKind = opts.roomAttachments ? 'room' : 'managed', attachConversation = opts.roomAttachments?.roomId ?? s.id;
    let attached: AttachmentRecord[] = [];
    try { if (attachIds.length) attached = opts.roomAttachments ? this.deps.attachments!.records('room', attachConversation, attachIds) : this.deps.attachments!.resolve('managed', s.id, attachIds); }
    catch (error) { opts.admitted?.(); throw error; }
    // An agent made before the context pack existed (upgrade plan 2.2), or whose pack could not be made then, is given it
    // at its next turn while it has no context at all: never over the owner's own selection, and with nothing queued
    // (contextPack decides both). A pack that cannot be made is no reason to refuse the turn. The owner asked for exactly
    // this (2026-11-10: his existing agents could not reach the vault), decided at the review of the same day: it adds only
    // what the app hands an agent under the trust model (notes its scope already lets it read, each decided and recorded);
    // nothing else about the stored agent changes (its config, so its files, network, approvals and locations, and its
    // configVersion stay as they are; context-pack.test.ts proves it).
    if (!s.context) { try { this.contextPack(s.id); } catch { /* the turn goes without one, as before */ } s = this.get(id); }
    const digest = sha256(canonical({ session: s.id, text: input.text, context: s.context?.submittedHash, config: s.configVersion, dispatch: input.dispatchId, images: images.map(image => image.hash), ...(attached.length ? { attachments: attached.map(r => r.hash) } : {}) }));
    const at = now();
    const { text: _contextText, ...contextManifest } = s.context ?? {};
    const messageOrigin = opts.messageOrigin ?? (input.dispatchId && this.deps.operations.get(input.dispatchId)?.origin === 'agent-assisted' ? 'handoff' : 'user');
    // package C: the owner's own Send from the page, with nothing a runtime is started with beside its text (no images or
    // attachments, no handoff, scope or origin of another kind), is recorded under the id of the runtime started ahead of it
    // while that runtime is there for it; its launch adopts it (launchIntent) after every check a send runs
    const warmFor = this.warm.get(s.id), warmId = warmFor && !warmFor.claimed && warmFor.state !== 'ending' && warmFor.state !== 'adopted' && !warmFor.dead && opts.answer === 'recorded' && !opts.messageOrigin && !opts.scope && !opts.roomAttachments && !opts.onlyIf && !opts.admitted && !input.dispatchId && !images.length && !attachIds.length && warmFor.early === this.warmEarly(s) ? warmFor.actionId : undefined;
    if (warmFor && warmId) warmFor.claimed = warmId;
    const action: ManagedAction = { id: warmId ?? randomUUID(), key: input.idempotencyKey, digest, sessionId: s.id, kind: 'send', delivery: 'pending', stage: 'preparing', createdAt: at, updatedAt: at, text: input.text, contextId: s.context?.id, config: { ...s.config }, policyVersion: s.configVersion, ...(s.context ? { contextManifest: contextManifest as ManagedAction['contextManifest'] } : {}), dispatchId: input.dispatchId, ...(images.length ? { images } : {}), ...(attached.length ? { attachments: { kind: attachKind, conversationId: attachConversation, files: attached.map(({ id: fileId, name, size, type }) => ({ id: fileId, name, size, type })) } } : {}), ...(opts.scope && (opts.scope.teamId || opts.scope.taskId || opts.scope.runId) ? { scope: { ...opts.scope } } : {}), ...(opts.reply ? { reply: structuredClone(opts.reply) } : {}), messageOrigin, messageEventPending: { provenance: messageOrigin } };
    // stage times from the moment it is recorded (createdAt); when the request came in and the admission before it, too
    const origin = Date.parse(at);
    this.timing.begin(action.id, at);
    this.timing.put(action.id, 'accepted', acceptedAt - origin); this.timing.put(action.id, 'maintenance', [admitStart - origin, admitEnd - origin]);
    // The user's act of attaching is the read grant (2026-11-07): the conversation's folder joins this agent's attachment
    // roots, read only, apart from its approved locations.
    this.mutate(() => { this.trim(); this.stampOn(action); this.state.actions.push(action); if (attached.length) s.attachmentRoots = withRoot(s.attachmentRoots, this.deps.attachments!.folder(attachKind, attachConversation)); });
    // a component reply's message (2026-11-25): what its key now holds, in place of a miss the snapshot may have kept
    if (this.replyActions.has(action.key)) this.replyActions.set(action.key, action);
    if (attached.length && attachKind === 'managed') {
      try { this.deps.attachments!.claim('managed', s.id, attachIds, action.id); }
      catch { this.mutate(() => { action.delivery = 'failed'; action.failureCode = 'ATTACHMENTS'; action.stage = 'terminal'; action.error = 'The attachments could not be recorded as sent before runtime submission. Nothing was sent.'; }); }
    }
    try { this.recordInputMessage(action, false); } catch (error) { opts.admitted?.(); if (warmFor && warmId) void this.retireWarm(warmFor, 'its send could not be recorded'); throw error; }
    // on the action at once (the answer carries it), written with the note recordInputMessage scheduled
    this.timing.mark(action.id, 'journaled'); this.stampOn(action);
    if (action.delivery === 'failed') { opts.admitted?.(); if (warmFor && warmId) void this.retireWarm(warmFor, 'its send failed before its launch'); return action; }
    const created: string[] = [];
    try { images.forEach((image, i) => {
      fs.mkdirSync(path.dirname(image.copy), { recursive: true });
      if (fs.existsSync(image.copy)) { if (fs.statSync(image.copy).size > 5_000_000 || sha256Buffer(fs.readFileSync(image.copy)) !== image.hash) throw new Error('Captured image integrity failed'); }
      else { const fd = fs.openSync(image.copy, 'wx'); created.push(image.copy); try { fs.writeFileSync(fd, buffers[i]!); fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
    }); }
    catch { for (const file of created) fs.rmSync(file, { force: true }); this.mutate(() => { action.delivery = 'failed'; action.error = 'Attachment capture failed before runtime submission.'; }); opts.admitted?.(); return action; }

    // (a turn still being finished: queued, and finished() launches it once it has let go, C1)
    if (ACTIVE.has(s.execution) || this.starting.has(s.id) || this.attached(s.id) || this.finishingTurn(s.id) || this.state.actions.some(a => a.sessionId === id && a.delivery === 'pending' && a.id !== action.id)) { if (opts.hooks) this.queuedHooks.set(action.id, opts.hooks); opts.admitted?.(); if (warmFor && warmId) void this.retireWarm(warmFor, 'its send was queued behind another turn'); return action; }
    // The launch's synchronous start (its own refusals before anything is reserved, the pause) runs before either answer.
    const launching = this.launch(s.id, action.id, opts);
    // answer 'recorded' (send speed, 2026-11-12): the message is recorded and journaled, so the answer goes now and the
    // launch goes on; a refusal or failure it meets is recorded on the action, as a later failure always was
    if (opts.answer === 'recorded') { void launching.catch(() => undefined); return action; }
    await launching;
    return this.state.actions.find((a) => a.id === action.id)!;
  }

  /**
   * Why this conversation takes no new turn now, or undefined: the refusals send() makes, in one place so the owner's Retry
   * and every launch of a queued send keep them too (review of 2026-11-11: Retry started a turn where send() refuses one).
   * Managed execution off or this runtime not set up (activation), a conversation the Claude app holds (wave 5 P1), a native
   * identity that could not be saved (a new turn would make a replacement thread), an archived record or an unresolved
   * outcome, and runtime custody not yet resolved.
   */
  private sendRefusal(s: ManagedSession): Error | undefined {
    const identity = this.deps.operations.identityHoldReason(s.id);
    if (identity) return coded(identity, 'CONFLICT');
    // Fault 4: When LATTICE_NATIVE_PROVIDER_V3 is ON and facade/ledger failed to build, fail loudly with ZERO v1 fallback.
    if (!this.deps.adapters?.[s.provider]) {
      const v3Failure = this.getProviderV3Failure();
      if (v3Failure) return coded(`Provider V3 initialization failed: ${v3Failure}`, 'UNAVAILABLE');
    }
    const unavailable = this.activationState(s.provider).message; if (unavailable) return coded(unavailable, 'UNAVAILABLE');
    if (s.provider === 'opencode') {
      const record = this.custody.get(s.id);
      if (record?.openCodeProbe && record.state === 'cleanup-pending') return probeOwnerRefusal({ id: s.id, name: s.title }, hasOpenCodeProbe(record.openCodeProbe) ? 'held' : 'prior');
      const route = this.openCodeRouteProblem(s.config);
      if (route) return coded(route, 'UNAVAILABLE');
      // A legacy native binding has no dependable permission-profile provenance. Never let a controlled current record
      // resume it: make a fresh private agent, preserving the existing native history rather than guessing its mode.
      if (effectiveApprovals('opencode', s.config) !== 'trusted' && s.binding.nativeId && !s.config.model.startsWith('lattice-local-')) return coded('This legacy OpenCode native session has no verified controlled loopback binding. Start a new private agent; its prior native history is preserved.', 'CONFLICT');
    }
    // a session the Claude app holds, or an archived record (readOnlyRefusal, shared with a card's press)
    const readOnly = this.readOnlyRefusal(s, 'No new turn was sent.'); if (readOnly) return readOnly;
    if (s.binding.nativeIdentityRequired && !s.binding.nativeId) return coded(missingIdentity, 'UNAVAILABLE');
    if (s.execution === 'unknown') return coded('This record has an unresolved execution outcome. No new turn was sent.', 'CONFLICT');
    // Fault 2: Refuse sending when the durable V3 SendLedger has an unresolved unknown turn for this conversation.
    const v3ForUnknown = this.activeProviderV3(s.provider);
    if (v3ForUnknown) {
      const unknownOps = v3ForUnknown.listUnresolvedUnknown(s.id);
      if (unknownOps.length > 0) {
        return coded(
          `This record has an unresolved unknown turn (${unknownOps[0]!.operationId}) in Provider V3 ledger. Resolve it before sending another turn.`,
          'CONFLICT',
        );
      }
    }
    const custody = this.custody.get(s.id); if (custody && !['released', 'attested'].includes(custody.state) && !this.warmRecord(s.id, custody) && (custody.state === 'cleanup-pending' || !this.attached(s.id) && !this.starting.has(s.id))) return coded('Check Unfinished programs for this conversation before sending another message.', 'CONFLICT');
    return undefined;
  }
  /**
   * Why the person can neither send into this conversation nor press a card's action in it, or undefined: one check, so a
   * reply (through sendRefusal) and a press (actComponent) refuse the same conversations with the same codes (review F1,
   * 2026-11-26; the page draws these read-only, and the server agrees). Custody (wave 5 P1): a session the Claude app holds,
   * or that was handed to it and not taken back, CONFLICT with the bridge's words; an archived record CONFLICT. `nothing`
   * says what was not done ("No new turn was sent.", "Nothing was done.").
   */
  private readOnlyRefusal(s: ManagedSession, nothing: string): Error | undefined {
    const identity = this.deps.operations.identityHoldReason(s.id);
    if (identity) return coded(identity, 'CONFLICT');
    try { this.deps.bridge?.assertWritable(s, this.ownProcesses(s)); } catch (error) { return error as Error; }
    if (s.archivedAt) return coded(`This record is archived. ${nothing}`, 'CONFLICT');
    return undefined;
  }
  /**
   * The processes of this service's own live runtime of a session (its custody record's identities still observed as the
   * same), while that runtime is one it holds now: started ahead of a send, or attached to a turn. Claude Code registers
   * every live session in its registry, its runtimes started here included (desktop-bridge.ts heldBy already reads an own
   * turn's entries as its own), so the bridge's check that no other front end holds the session leaves these out.
   */
  private ownProcesses(s: ManagedSession): number[] {
    const sessionId = s.id, r = this.custody.get(sessionId);
    const held = !!r && !['released', 'attested'].includes(r.state)
      && (this.warm.get(sessionId)?.generation === r.generation || [...this.handles.values()].some((l) => l.turn.sessionId === sessionId && l.handle.generation === r.generation));
    const v1Pids = held ? r!.processes.filter((p) => p.observed === 'same').map((p) => p.pid) : [];
    const v3Pids = (this.providerV3?.getOwnedProcesses(sessionId, s.binding.nativeId) ?? []).map((p) => p.pid);
    if (!v3Pids.length) return v1Pids;
    return [...new Set([...v1Pids, ...v3Pids])];
  }
  /** Whether a session's unsettled custody record is a runtime this service started ahead of a send and still holds
   * (package C): a launch adopts it or ends it first, so it refuses nothing by itself. One left from before a restart, or
   * one that could not be confirmed ended, is not: it is resolved as any other. */
  private warmRecord(sessionId: string, record: { actionId: string; generation: string; warm?: unknown; state: string }): boolean {
    const entry = this.warm.get(sessionId);
    return !!record.warm && record.state !== 'cleanup-pending' && entry?.actionId === record.actionId && entry.generation === record.generation;
  }
  /** A launch the conversation refuses (sendRefusal): this send and every one queued behind it are held with the reason;
   * nothing is started and the conversation itself is left as it is. Its text stays to be restored. */
  private holdQueued(sessionId: string, refused: Error) {
    const code = (refused as { code?: string }).code ?? 'CONFLICT', why = safe(refused.message);
    const pending = this.state.actions.filter(a => a.sessionId === sessionId && a.kind === 'send' && a.delivery === 'pending');
    if (!pending.length || this.faulted) return;
    this.mutate(() => { for (const a of pending) { a.delivery = 'held'; a.stage = 'terminal'; a.failureCode = code; a.error = why; a.updatedAt = now(); } });
    for (const a of pending) {
      clearTimeout(this.observationRetries.get(a.id)); this.observationRetries.delete(a.id); this.observationTries.delete(a.id);
      this.noteAttention(a, 'held', 'launch');
      this.ackWaiters.get(a.id)?.reject(coded(why, code)); this.ackWaiters.delete(a.id); this.queuedHooks.delete(a.id);
    }
  }
  private launch(sessionId: string, actionId: string, opts: { admitted?: Release; hooks?: TurnHooks; queued?: boolean } = {}): Promise<void> {
    this.takeNextModel(sessionId);
    return this.trackAdmission(this.launchIntent(sessionId, actionId, opts));
  }
  /** What a send kept waiting by the pause says in its own conversation. */
  private pausedNote(held: string) { return `${held} This message is kept and is sent when the pause is released.`; }
  /**
   * Pause everything (upgrade plan 1.2): a send that has not started is not launched while the pause holds. It stays
   * queued with the reason (its slot, if it brought one, is given back) and resumeHeld launches it on release.
   */
  private park(action: ManagedAction, opts: { admitted?: Release; hooks?: TurnHooks }): boolean {
    const paused = this.deps.pause?.holding(), updating = paused ? undefined : this.updatingPrograms.get(this.get(action.sessionId).provider);
    const held = paused ?? updating;
    if (!held) return false;
    const v3 = this.providerV3;
    if (paused && v3 && v3.pauseMode === 'running') v3.pause(paused);
    opts.admitted?.();
    if (opts.hooks) this.queuedHooks.set(action.id, opts.hooks);
    const note = updating ? `${updating} This message is sent when it finishes.` : this.pausedNote(held);
    const code = updating ? 'UPDATING' : 'PAUSED';
    if (action.failureCode !== code || action.error !== note) this.mutate(() => { action.failureCode = code; action.error = note; action.updatedAt = now(); });
    return true;
  }
  /**
   * The pause was released: each agent's oldest message that waited starts now, as a queued launch (it waits its turn
   * for a slot). The rest of its queue follows turn by turn, as always. Nothing that was cancelled starts.
   */
  resumeHeld(): number {
    // Fault 10: ManagedSessions is the SINGLE pause authority — if the app itself is not paused,
    // clear any persisted V3 hold BEFORE returning early on closing/faulted/readOnly so a V3 hold
    // can NEVER outlive the app's own pause or survive into the next start.
    const appHeld = this.deps.pause?.holding();
    if (!appHeld) {
      this.providerV3?.syncPauseWithAuthority(undefined, { dispatchHeld: false });
    }
    if (this.closing || this.faulted || this.deps.operations.readOnly || appHeld) return 0;
    // Fault A: ManagedSessions is the SOLE held-message record; never trigger V3's own replay queue.
    this.providerV3?.syncPauseWithAuthority(undefined, { dispatchHeld: false });
    const blockedByUnknown = new Set(this.state.sessions.filter((s) => s.execution === 'unknown' || !!this.unresolvedV3Unknown(s)).map((s) => s.id));
    const noted = this.state.actions.filter(a => a.delivery === 'pending' && (a.failureCode === 'PAUSED' || a.failureCode === 'UPDATING') && !blockedByUnknown.has(a.sessionId));
    if (noted.length) this.mutate(() => { for (const a of noted) { a.failureCode = undefined; a.error = undefined; a.updatedAt = now(); } });
    let started = 0;
    for (const s of this.state.sessions) {
      // a conversation whose turn is still being finished is left to finished(), which launches its first queued send (C1)
      if (s.archivedAt || blockedByUnknown.has(s.id) || ACTIVE.has(s.execution) || this.starting.has(s.id) || this.attached(s.id) || this.finishingTurn(s.id)) continue;
      const next = this.state.actions.find(a => a.sessionId === s.id && a.kind === 'send' && a.delivery === 'pending');
      if (!next) continue;
      const hooks = this.queuedHooks.get(next.id); this.queuedHooks.delete(next.id);
      started++;
      void this.launch(s.id, next.id, { hooks, queued: true }).catch(() => undefined);
    }
    return started;
  }
  /** Agent programs updating now, and what a message kept meanwhile says (runtime-updates.ts, 2026-12-23). */
  private readonly updatingPrograms = new Map<Backend, string>();
  /**
   * Before a program's own update command runs: refused while one of its agents is replying; from then on a message to
   * them is kept, and its open sessions end so its file is free and each next reply starts on the updated program. The
   * answer lets the kept messages go.
   */
  async holdForUpdate(provider: Backend, program: string): Promise<() => void> {
    const mine = this.state.sessions.filter((s) => s.provider === provider);
    const busy = mine.filter((s) => ACTIVE.has(s.execution) || this.starting.has(s.id) || this.attached(s.id)).length;
    if (busy) throw coded(`${program} is replying in ${busy === 1 ? 'one chat' : `${busy} chats`}. Update it when ${busy === 1 ? 'that reply is' : 'those replies are'} finished.`, 'CONFLICT');
    this.updatingPrograms.set(provider, `${program} is updating.`);
    const v3 = this.activeProviderV3(provider), why = `${program} is updating`;
    // the ones started ahead of a message too: they hold the program's file, and would answer on the version before
    await Promise.all([
      ...(v3 ? [v3.core.warmPool.disposeAll().catch(() => undefined), ...mine.filter((s) => v3.getSessionRoute(s.id)).map((s) => { this.v3SessionInputFingerprints.delete(s.id); return v3.closeSession(s.id, why).catch(() => undefined); })] : []),
      ...mine.flatMap((s) => { const e = this.warm.get(s.id); return e && !e.claimed && e.state !== 'adopted' ? [this.retireWarm(e, why).catch(() => undefined)] : []; }),
    ]);
    return () => { this.updatingPrograms.delete(provider); this.resumeHeld(); };
  }
  /** What a new use of a program is told while it updates ("Codex is updating."); without one named, any program. */
  programUpdating(provider?: string): string | undefined { return provider ? this.updatingPrograms.get(provider as Backend) : this.updatingPrograms.values().next().value; }
  /** Called after admission awaits and synchronously at the adapter's input boundary. */
  private submissionIntent(sessionId: string, actionId: string, generation?: string) {
    const s = this.get(sessionId), action = this.state.actions.find(a => a.id === actionId && a.sessionId === sessionId);
    if (this.closing || !action || action.delivery !== (generation ? 'transmitting' : 'pending')) throw coded('Cancelled or no longer eligible before transmission.', 'CANCELLED');
    // The pause holds a send up to the reservation of its runtime (no generation yet). From then on the turn is in
    // flight and carries on: the pause never withholds input from a runtime that was already started.
    const held = generation ? undefined : this.deps.pause?.holding() ?? this.updatingPrograms.get(s.provider);
    if (held) throw coded(held, 'PAUSED');
    this.assertOpen(s.id);
    const v3Unknown = this.unresolvedV3Unknown(s);
    if (v3Unknown) throw coded(`This record has an unresolved unknown turn (${v3Unknown.operationId}) in Provider V3 ledger. Resolve it before sending another turn.`, 'CONFLICT');
    if (s.archivedAt || generation && (s.activeAction !== action.id || s.binding.generation !== generation || action.generation !== generation || this.custody.exact(s.id, action.id).generation !== generation)) throw coded('Runtime ownership changed before submission.', 'STALE');
    if (generation && s.provider === 'opencode' && this.custody.exact(s.id, action.id).openCodeProbe) throw coded('The OpenCode safety check still owns this launch. Nothing was sent.', 'UNAVAILABLE');
    this.custody.assertWriter(s.cwd, action.id, this.deps.providers.runner.cooperatingLegacyIds(), s.config.policy === 'workspace' ? 'write' : 'read');
    if (action.policyVersion !== s.configVersion || action.contextId !== s.context?.id) throw coded('Queued intent no longer matches its configuration or selected context.', 'STALE');
    if (action.dispatchId) {
      const dispatch = this.deps.operations.get(action.dispatchId);
      if (!dispatch || dispatch.target.sessionId !== s.id || dispatch.target.provider !== s.provider || dispatch.state !== 'dispatching' || dispatch.targetFingerprint !== identityOf(this.summary(s), undefined).fingerprint || dispatch.refs?.staleAt) throw coded('Approved handoff evidence or exact target changed while queued. Open a fresh handoff draft and approve its current evidence before a new attempt.', 'STALE');
    }
    return { s, action };
  }
  private async submissionEvidence(sessionId: string, actionId: string, generation?: string) {
    const { action } = this.submissionIntent(sessionId, actionId, generation);
    const dispatch = action.dispatchId ? this.deps.operations.get(action.dispatchId) : undefined;
    if (dispatch?.refs?.tree) {
      const binding = dispatch.approval.bindingHash, expected = dispatch.refs.tree;
      const project = this.deps.store.state.projects.find(p => p.id === dispatch.projectId && !p.archived);
      const evidence = await recordedEvidence(dispatch.refs, project?.rootPath, { signal: this.admission.get(actionId)?.signal });
      this.submissionIntent(sessionId, actionId, generation);
      const current = this.deps.operations.get(dispatch.id);
      if (!evidence) throw coded('The approved repository cannot currently be observed. Nothing was submitted; retry observation when it is available.', 'EVIDENCE_UNAVAILABLE');
      if (evidence.tree !== expected || current?.refs?.tree !== expected || current.approval.bindingHash !== binding) throw coded('The repository details you approved changed before the message went through. Open a new handoff draft and review it again.', 'STALE');
    }
    return this.submissionIntent(sessionId, actionId, generation);
  }
  /**
   * A writer's send into a folder where another writer's turn has ended but is still being closed (2026-11-11). finished()
   * records the turn's result first (custody, then the conversation's state, so a crash keeps it), then closes its runtime,
   * and lets its custody, slot and writer lock go only once that runtime's exit is observed. A send that came in between
   * (the owner's, Aura's, an Orchestrator's to an attached agent, right after the turn showed as ended) met the fence and
   * was held with "Runtime custody ... still owns" for good. It waits here for that turn's finished() to let go, at most
   * releaseWaitMs, and then the fence decides exactly as before: custody still held, a turn still running, cleanup that needs
   * the owner's inspection and a record from before a restart are refused with the same words. True when it waited.
   */
  private async endingRelease(s: ManagedSession, signal: AbortSignal): Promise<boolean> {
    // a review-only turn neither waits for nor holds the folder against writers (custody.ts assertWriter)
    if (s.config.policy !== 'workspace') return false;
    const deadline = Date.now() + (this.deps.releaseWaitMs ?? RELEASE_WAIT_MS), cwd = path.resolve(s.cwd);
    let waited = false;
    for (;;) {
      const ending = [...this.finishing.values()].filter(f => f.write && (isInside(cwd, path.resolve(f.cwd)) || isInside(path.resolve(f.cwd), cwd))).map(f => f.done);
      const left = deadline - Date.now();
      if (!ending.length || left <= 0 || signal.aborted || this.closing) return waited;
      waited = true;
      let timer: NodeJS.Timeout | undefined, stop!: () => void;
      const cut = new Promise<void>(resolve => { stop = resolve; timer = setTimeout(resolve, left); timer.unref?.(); });
      signal.addEventListener('abort', stop, { once: true });
      try { await Promise.race([Promise.all(ending), cut]); } finally { clearTimeout(timer); signal.removeEventListener('abort', stop); }
    }
  }
  /**
   * A required look that got no answer (EVIDENCE_UNAVAILABLE), tried again with a growing wait a bounded number of times
   * (OBSERVATION_RETRY, as before the start), while the runtime waits for its input; then refused with the reason. The
   * wait ends at once on a Stop, the turn's end or Quit (the admission signal).
   */
  private async observed<T>(actionId: string, signal: AbortSignal, look: () => Promise<T>): Promise<T> {
    const retry = { ...OBSERVATION_RETRY, ...this.deps.observationRetry }, since = Date.now();
    for (let failures = 1; ; failures++) {
      try {
        const value = await look();
        const action = this.state.actions.find(a => a.id === actionId);
        if (action?.failureCode === 'EVIDENCE_UNAVAILABLE' && action.delivery === 'transmitting') this.note(() => { action.failureCode = undefined; action.error = undefined; });
        return value;
      } catch (error) {
        if ((error as { code?: string }).code !== 'EVIDENCE_UNAVAILABLE' || signal.aborted || this.closing) throw error;
        const why = safe((error as Error).message), action = this.state.actions.find(a => a.id === actionId);
        if (failures > retry.tries) {
          const took = Math.max(1, Math.round((Date.now() - since) / 1000));
          const retryable = !!action && retryableHold({ ...action, delivery: 'held', failureCode: 'EVIDENCE_UNAVAILABLE', refusedBeforeInput: true });
          throw coded(`Lattice Aspect could not look at this repository before the turn: ${failures} tries over ${took} s got no answer (${why}). Nothing was sent. ${retryable ? 'Press Retry when the repository can be read.' : 'Restore its text to send it again when the repository can be read.'}`, 'EVIDENCE_UNAVAILABLE');
        }
        if (action && action.delivery === 'transmitting') this.note(() => { action.error = why; action.failureCode = 'EVIDENCE_UNAVAILABLE'; });
        await new Promise<void>((resolve, reject) => {
          const abort = () => { clearTimeout(timer); reject(coded('Repository observation cancelled before input.', 'CANCELLED')); };
          const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve(); }, Math.min(retry.maxMs, retry.firstMs * 2 ** (failures - 1)));
          signal.addEventListener('abort', abort, { once: true });
          if (signal.aborted) abort();
        });
      }
    }
  }
  /**
   * The checks that guard a turn's input, begun beside its runtime's start (send speed, package B, 2026-11-12). Before,
   * each ran before the start, one after another: the writer check (another front end holding the native session, an open
   * native turn, other writers in the folder), the "before" repository evidence and the copy of the notes for direct
   * writes. Now all three run at once while the runtime starts, and beforeSubmit awaits them all before anything is
   * submitted (the adapters call it before their input, and submit nothing when it throws). Custody was reserved and the
   * slot and writer lock taken before the start, as before. Resolves with the "before" evidence.
   */
  private beforeInput(s: ManagedSession, action: ManagedAction, controller: AbortController, shadow?: Promise<{ notice?: string }>): Promise<RepositoryEvidence> {
    const id = action.id, signal = controller.signal, cwd = s.cwd, nativeId = s.binding.nativeId, provider = s.provider, writes = s.config.policy === 'workspace';
    const writer = this.timing.span(id, 'writer', this.observed(id, signal, async () => {
      if (this.providerV3 && (this.providerV3.getOwnedProcesses(s.id).length || provider === 'claude' && nativeId)) await this.providerV3.verifyOwnedProcesses(s.id);
      await this.deps.checkWriter(cwd, nativeId, provider, writes, signal, () => this.ownProcesses(s));
    }));
    // kept on the action as soon as it is taken (in memory, written with the next write), and written in the submission's
    // own write at the latest, so it is on disk before any input
    const repository = this.timing.span(id, 'repository', this.observed(id, signal, () => repositoryEvidence(cwd, { signal }, true))).then((evidence) => {
      const current = this.state.actions.find(a => a.id === id);
      if (current?.delivery === 'transmitting' && !current.evidence) this.note(() => { current.evidence = { before: evidence }; });
      return evidence;
    });
    const copy = shadow ? this.timing.span(id, 'shadow', shadow).then(({ notice }) => {
      // said in the conversation, as when the copy was taken before the start
      if (notice && this.state.actions.find(a => a.id === id)?.delivery === 'transmitting') { try { this.event(this.get(s.id), this.state.actions.find(a => a.id === id)!, { kind: 'diagnostic', text: notice }); } catch { /* the turn runs either way */ } }
    }, (error: Error) => {
      // the copy could not be taken: this start ends with nothing sent, and the send starts again without direct writes
      if (this.state.actions.find(a => a.id === id)?.delivery === 'transmitting') this.withdrawnDirect.set(id, `Lattice Aspect could not take a copy of your notes before this turn (${safe(error.message).slice(0, 200)}), so this agent proposes its changes this turn instead of making them directly.`);
      throw coded('The copy of the notes could not be taken; this turn starts again without direct writes. Nothing was sent.', 'DIRECT_COPY');
    }) : Promise.resolve();
    // and, once they have passed, the custody check of the bridge again (wave 5 P1: a Claude Code process or the Claude app
    // that took the session while these checks ran stops the turn here, before input, as one taking it while the turn was
    // admitted stops it before the start)
    const joined = Promise.all([writer, repository, copy]).then(([, evidence]) => {
      try { const current = this.get(s.id); this.deps.bridge?.assertWritable(current, this.ownProcesses(current)); }
      catch (error) { throw coded(`${(error as Error).message} Nothing was sent.`, (error as { code?: string }).code ?? 'CONFLICT'); }
      return evidence;
    });
    // a turn that ends before its input never joins them; their refusal is then nobody's to read
    joined.catch(() => undefined);
    return joined;
  }
  /** A check before input refused the turn (beforeInput): recorded now, before its runtime is ended with nothing sent, and
   * finished() records the rest as the refusal was recorded before the start. Returns the error for beforeSubmit to throw.
   * generation: the start the refusal belongs to; a late call from an earlier start of the same send (started again since,
   * by Retry or without direct writes) changes nothing of the later one. */
  private refuseBeforeInput(actionId: string, error: unknown, generation: string): Error {
    const action = this.state.actions.find(a => a.id === actionId);
    // a turn that has ended meanwhile keeps what finished() records for it; a refusal already recorded is recorded once
    if (!action || action.generation !== generation || this.reported.has(actionId) || action.terminalResult || this.refusals.has(actionId)) return error as Error;
    const code = (error as { code?: string }).code ?? 'PROVIDER_REFUSED', message = safe((error as Error).message);
    const kind: InputRefusal['kind'] = code === 'DIRECT_COPY' || code === 'WARM_CHANGED' ? 'again' : code === 'PAUSED' ? 'paused' : code === 'CANCELLED' || action.delivery === 'cancelled' || this.closing ? 'cancelled' : code === 'STALE' || code === 'CONFLICT' || code === 'EVIDENCE_UNAVAILABLE' ? 'held' : 'failed';
    this.refusals.set(actionId, { kind, code, message, ...(code === 'EVIDENCE_UNAVAILABLE' ? { evidence: true as const } : {}) });
    if ((kind === 'held' || kind === 'failed') && !this.faulted && !this.deps.operations.readOnly) this.mutate(() => { action.delivery = kind; action.stage = 'terminal'; action.failureCode = code; action.error = message; if (code === 'EVIDENCE_UNAVAILABLE') action.refusedBeforeInput = true; action.updatedAt = now(); this.stampOn(action); });
    return error as Error;
  }
  /**
   * The local MCP servers of this turn that nothing is listening at (mcp-reach package, 2026-11-13; mcp-reach.ts): the http
   * and sse servers on a loopback address that its runtime would start, each asked once with a TCP connect, and a refusal
   * only. Where Agentic OS decides the servers a turn starts (Claude and Local are handed them; Codex switches off what its
   * own configuration has, a Trusted Codex's whole setup included) they are left out of the turn ('left-out'); Gemini, Grok
   * and Cursor start the servers of their own files themselves, so there they are only said ('said'). The owner's
   * configuration is never written, and nothing else about a server changes. Never throws: a look that cannot be made
   * leaves every server as it is. actionId: the send's stage times (the warm start has none).
   */
  private async turnReach(s: ManagedSession, actionId?: string): Promise<TurnReach | undefined> {
    // only with the MCP files of its own: the real service's, or a test's stand-ins (a bare service looks at nothing)
    const sources = this.deps.mcpSources;
    if (!sources) return undefined;
    try {
      const local = (x: McpServerInfo) => x.available && x.local && (x.transport === 'http' || x.transport === 'sse') && !!x.endpoint;
      let how: TurnReach['how'] = 'left-out', listed: McpServerInfo[];
      // a Trusted Codex runs its own setup as it is: every server of its configuration, whatever the agent names
      if (s.provider === 'codex' && codexRunsTrusted(s.config)) listed = this.mcpServers('codex');
      else if (s.provider === 'claude' || s.provider === 'codex' || s.provider === 'opencode' || s.provider === 'local') {
        // the servers it would be handed (turnMcp); Local · Hermes is never handed one to read only
        const m = this.turnMcp(s), hermes = s.provider === 'local' && localRuntimeOf(s.config) === 'hermes';
        const names = new Set([...m.act, ...(hermes ? [] : m.read.map((r) => r.name))]);
        listed = names.size ? this.mcpServers(s.provider, s.provider === 'local' ? localRuntimeOf(s.config) : undefined).filter((x) => names.has(x.name)) : [];
      } else {
        how = 'said';
        listed = s.provider === 'antigravity' ? (effectiveAccess('antigravity', s.config) === 'standard' ? this.mcpServers('antigravity') : []) : s.provider === 'grok' ? grokMcpServers(sources) : [];
      }
      const targets = listed.filter(local).map((x) => ({ name: x.name, endpoint: x.endpoint! }));
      if (!targets.length) return undefined;
      const look = (this.deps.mcpReach ?? unreachable)(targets);
      const servers = await (actionId ? this.timing.span(actionId, 'mcpReach', look) : look);
      return servers.length ? { how, servers } : undefined;
    } catch { return undefined; }
  }
  /**
   * The MCP servers a turn is handed and their definitions (moved out of launchIntent unchanged for package C, so a runtime
   * started ahead of a send is handed exactly what one started at the send would be): decided by the trust model for this
   * agent now, read from the owner's configurations for this turn only, and the hand-over recorded before anything starts
   * (a hand-over that cannot be recorded does not happen, so the turn does not start). reach: the local servers nothing is
   * listening at (turnReach), left out of what is handed and named in the record's reason.
   */
  private turnConnections(s: ManagedSession, actionId: string, reach?: TurnReach) {
    // The MCP servers this turn is handed (upgrade plan 4b.5): each decided by the trust model for this agent now, "every
    // server" read out of its runtime's configuration as it is now (turnMcp), and recorded before anything starts: a
    // hand-over that cannot be recorded does not happen, so the turn does not start.
    const leftOut = reach?.how === 'left-out' ? reach.servers : [];
    const mcp = this.turnMcp(s, leftOut.length ? new Set(leftOut.map((x) => x.name)) : undefined);
    // MCP servers named for a Claude agent (2026-10-13): their definitions are read from the user's own Claude
    // configuration for this turn only and never kept (Codex reads its own); one that is gone stops the turn first.
    let mcpDefinitions: Record<string, UserMcpDefinition> | undefined;
    // Local · Hermes (the owner, 2026-11-11): the definitions of the servers it reads and acts through, from
    // the owner's Claude, Codex or Gemini configuration, for this turn only; the record names the server of the
    // configuration each came from (mcpFrom), as Connections lists it. It is never handed a server to read only.
    const mcpFrom: Record<string, string> = {};
    if (s.provider === 'claude' && (mcp.act.length || mcp.read.length)) {
      try { mcpDefinitions = claudeMcpDefinitions((this.deps.mcpSources ?? mcpSources()).claude, [...mcp.act, ...mcp.read.map((r) => r.name)]); }
      catch (error) { throw new RuntimeNotStarted((error as Error).message, (error as { code?: string }).code ?? 'UNAVAILABLE'); }
    } else if (((s.provider === 'local' && localRuntimeOf(s.config) === 'hermes') || s.provider === 'grok' || s.provider === 'opencode') && mcp.act.length) {
      // Grok and Cursor too since 2026-11-20 (the owner's rule: an app-chosen limit on his agents is lifted): the same
      // definitions, Grok's handed through its ACP session, Cursor's written into the plugin folder of the conversation's
      // with every value that may be secret named as ${env:...} and given to that turn's process only (cursor.ts)
      try { const owner = ownerMcpDefinitions(this.deps.mcpSources ?? mcpSources(), mcp.act, s.provider === 'local' ? 'Hermes' : runtimeLabel(s.provider)); mcpDefinitions = Object.fromEntries(Object.entries(owner).map(([name, o]) => { mcpFrom[name] = o.from; return [name, o.definition]; })); }
      catch (error) { throw new RuntimeNotStarted((error as Error).message, (error as { code?: string }).code ?? 'UNAVAILABLE'); }
    }
    // Local · Hermes keeps the MCP servers a conversation was handed when a later turn resumes it with an empty list, and
    // takes exactly the list it is sent otherwise (its own code; review of 2026-11-11). So a resumed conversation that was
    // ever handed one of the owner's servers is handed the tool bridge at every turn, with none of the app's tools when the
    // turn has none (below): its list is never empty, and a server taken away is dropped rather than kept while the record
    // and Connections say nothing was handed. Where this service cannot make the bridge and nothing else is sure to reach
    // Hermes (a stdio server), the turn is not started.
    const hermes = s.provider === 'local' && localRuntimeOf(s.config) === 'hermes';
    const keepBridge = hermes && !!s.binding.nativeId && hermesHeldMcp(s);
    if (hermes && keepBridge && !this.deps.turnTools && !Object.values(mcpDefinitions ?? {}).some((d) => d.type === 'stdio')) throw new RuntimeNotStarted(HERMES_MCP_KEPT, 'UNSUPPORTED');
    // Hermes's own limits for one conversation (16 servers, 64 KB), on what is sure to reach it: its stdio servers, and the
    // bridge where it is kept; the adapter checks the exact list again once Hermes has said which transports it takes
    if (hermes && mcpDefinitions && Object.keys(mcpDefinitions).length) {
      const sure = acpHandedMcpServers({ mcpServers: mcpDefinitions }, undefined).servers;
      const over = hermesMcpLimitProblem(keepBridge && this.deps.turnTools ? [...sure, { name: TOOL_BRIDGE_NAME }] : sure, Object.keys(mcpDefinitions).length, mcpEvery(s.config));
      if (over) throw new RuntimeNotStarted(`${over} Nothing was started.`, 'UNSUPPORTED');
    }
    // Local · Strata (2026-11-11): Agentic OS is its MCP client, so the named servers' definitions are read from the
    // configurations they are listed in, for this turn only and never kept; one that cannot be read is told to the turn,
    // which goes on without it (local-mcp.ts)
    const strataMcp = s.provider === 'local' && localRuntimeOf(s.config) === 'strata' && (mcp.act.length || mcp.read.length) ? strataMcpDefinitions(this.deps.mcpSources ?? mcpSources(), [...mcp.act, ...mcp.read.map((r) => r.name)]) : undefined;
    // and the servers past its limit of servers a turn, told to it as not started (review M5)
    const strataMissing: Record<string, string> = { ...strataMcp?.missing, ...Object.fromEntries((mcp.over ?? []).map((name) => [name, STRATA_MCP_OVER_LIMIT])) };
    if (this.deps.trust) {
      const idOf = (name: string) => mcpConnectionId(mcpFrom[name] ?? s.provider, name);
      const connections = [...mcp.act.map((name) => ({ id: idOf(name), level: 'act' as const, basis: 'own-permissions' as const })), ...mcp.read.map((r) => ({ id: idOf(r.name), level: 'read' as const, basis: 'own-permissions' as const, tools: r.tools }))];
      // a remote server reaches Hermes only in a transport its answer declares, which it gives once the turn has begun: said
      // here, and the conversation says which were left out
      const remote = Object.entries(mcpDefinitions ?? {}).filter(([name, d]) => mcpFrom[name] && d.type !== 'stdio').map(([name, d]) => `${name} (${d.type})`);
      const reason = [mcp.skipped.length ? `Every server: ${mcp.skipped.join(', ')} not handed, a remote server while its network is not On.` : '', remote.length ? `${s.provider === 'local' ? 'Local · Hermes' : runtimeLabel(s.provider)} is handed ${remote.join(', ')} only if its ACP answer declares that transport; the conversation says if one was left out.` : '',
        // Local · Strata: a server whose definition could not be read, and those past its limit of servers a turn (review M5)
        strataMcp && Object.keys(strataMcp.missing).length ? `Not started, its definition not readable: ${Object.keys(strataMcp.missing).join(', ')}.` : '', mcp.over?.length ? `Every server: ${mcp.over.join(', ')} not handed, past Lattice Aspect's own limit of ${STRATA_MCP_MAX_SERVERS} MCP servers a turn (the first by name are).` : '',
        // the local servers nothing was listening at when the turn started (turnReach): not handed this turn only
        leftOut.length ? `Left out of this turn, nothing listening at ${leftOut.length > 1 ? 'their local addresses' : 'its local address'}: ${leftOut.map((x) => x.name).join(', ')}.` : ''].filter(Boolean).join(' ');
      // written when it differs from the last hand-over recorded for this agent (recordHandOver)
      try { this.deps.trust.recordHandOver({ id: s.id, runtime: s.provider }, actionId, 'mcp', connections, reason || undefined); }
      catch (error) { throw new RuntimeNotStarted(`${(error as Error).message} Nothing was started.`, 'UNAVAILABLE'); }
    }
    return { mcp, mcpDefinitions, hermes, keepBridge, strataMcp, strataMissing, reach };
  }
  /** The selected context's read-only MCP helper for a turn (moved out of launchIntent unchanged for package C): its
   * snapshot read and checked first; undefined when the conversation has no selected context. */
  private contextServerFor(s: ManagedSession): { command: string; args: string[]; env?: Record<string, string> } | undefined {
    if (!s.context) return undefined;
    const file = path.join(this.deps.config.dataDir, 'managed-context', s.id, `${s.context.id}.json`);
    readContextSnapshot(file, s.id, s.context.id, s.context.submittedHash);
    let bridge = fileURLToPath(new URL('./context-bridge.js', import.meta.url));
    const args = fs.existsSync(bridge) ? [] : ['--import', pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href];
    if (!fs.existsSync(bridge)) bridge = fileURLToPath(new URL('./context-bridge.ts', import.meta.url));
    // MCP runtimes may filter their inherited environment. Electron must explicitly run this helper as Node.
    return { command: process.execPath, args: [...args, bridge, '--context-snapshot', file, s.id, s.context.id, s.context.submittedHash], env: { ...runtimeEnvironment(process.env) as Record<string, string>, TSX_TSCONFIG_PATH: path.join(this.deps.config.appRoot, 'tsconfig.server.json') } };
  }
  /** What a turn's runtime is started with (moved out of launchIntent unchanged for package C: one shape for a runtime
   * started at its send, one started ahead of it and the send that adopts it, so the two can be compared exactly). */
  private specFor(s: ManagedSession, p: { actionId: string; generation: string; text: string; context?: ContextManifest; contextServer?: RuntimeSpec['contextServer']; images?: string[]; attachment: ReturnType<ManagedSessions['attachmentDelivery']>; network?: RuntimeNetwork; hostTools?: HostTools; toolBridge?: ToolBridge; vaultRead?: { path: string }; vaultWrite?: { path: string }; noteWriter?: ReturnType<NonNullable<ManagedDependencies['directWrites']>['noteWriter']>; userSkills?: (names: string[]) => string[] } & Pick<ReturnType<ManagedSessions['turnConnections']>, 'mcp' | 'mcpDefinitions' | 'strataMcp' | 'strataMissing'> & { reach?: TurnReach }): RuntimeSpec {
    const { mcp, text, context, contextServer, attachment, network, hostTools, toolBridge, vaultRead, vaultWrite, noteWriter, mcpDefinitions, userSkills, strataMcp, strataMissing, generation, reach } = p;
    // no effort chosen: the owner's own CLI effort for this model, where the runtime takes it from the app (2026-11-13)
    const defaultEffort = this.turnDefaultEffort(s.provider, mcp.config);
    return { osId: s.id, nativeId: s.binding.nativeId, nativeIdentityReserved: s.binding.nativeIdentityReserved, actionId: p.actionId, generation, cwd: s.cwd, keptRoom: () => this.kept.room(s.id), protectedRoots: this.protectedRoots(), searchProtected: this.searchProtected(), config: mcp.config, ...(defaultEffort ? { defaultEffort } : {}),...(mcp.read.length ? { mcpReadTools: Object.fromEntries(mcp.read.map((r) => [r.name, r.tools])) } : {}), text, context, contextServer, images: p.images, ...(attachment.roots.length ? { attachmentRoots: attachment.roots } : {}), ...(attachment.images.length ? { attachmentImages: attachment.images } : {}), ...(attachment.left.length ? { attachmentImagesLeft: attachment.left } : {}), ...(network ? { network } : {}), ...(hostTools?.specs.length ? { hostTools } : {}), ...(toolBridge ? { toolBridge } : {}), ...(vaultRead ? { vaultRead } : {}), ...(vaultWrite ? { vaultWrite: { ...vaultWrite, ...(noteWriter ? { writer: noteWriter } : {}) } } : {}), ...(mcpDefinitions ? { mcpServers: mcpDefinitions } : {}), ...(userSkills ? { userSkills } : {}), ...(strataMcp ? { mcpServers: strataMcp.defs, ...(mcp.marks ? { mcpReadTools: mcp.marks } : {}), ...(Object.keys(strataMissing).length ? { mcpMissing: strataMissing } : {}), mcpRefused: (r) => this.deps.trust?.agentCallRefused({ id: s.id, runtime: s.provider }, p.actionId, { id: mcpConnectionId(s.provider, r.server), level: r.level }, r.tool, r.reason) } : {}), ...(reach?.how === 'left-out' ? { mcpLeftOut: reach.servers.map((x) => ({ ...x })) } : {}) };
  }
  // ---------------------------------------------------------------- runtimes started ahead of a send (package C)

  /** Whether the owner's setting lets runtimes start ahead of a send (Settings › Agents and access). Absent: off. */
  private warmOn(): boolean { try { return this.deps.warmStart?.() === true; } catch { return false; } }
  /**
   * Why this conversation's runtime is not started ahead of a send now, or undefined. Off, closing or paused; a runtime
   * whose start is not established to make no model call (Grok), or whose message is on its command line (Cursor), or a
   * Claude agent held to its slash commands (its message is checked against them at the start); a conversation without an
   * established native session (its first send creates one, which a runtime that may be thrown away must not); a turn
   * running or queued; and every refusal a send itself makes (sendRefusal).
   */
  private warmProblem(s: ManagedSession, claimedBy?: string): string | undefined {
    if (!this.warmOn()) return 'Starting agents before you send is off in Settings.';
    if (this.closing || this.faulted || this.deps.operations.readOnly) return 'Lattice Aspect is not starting anything now.';
    const paused = this.deps.pause?.holding(); if (paused) return paused;
    const runtime = warmRuntimeProblem(s); if (runtime) return runtime;
    if (!s.binding.nativeId || s.binding.nativeIdentityReserved || s.binding.nativeIdentityRequired) return 'A new conversation starts its runtime with its first message.';
    // (claimedBy: the send recorded under its id while it was starting, whose launch is about to adopt it)
    if (s.archivedAt || ACTIVE.has(s.execution) || s.execution === 'unknown' || !!this.unresolvedV3Unknown(s) || (!claimedBy && this.starting.has(s.id)) || this.attached(s.id) || this.finishingTurn(s.id) || this.state.actions.some((a) => a.sessionId === s.id && a.delivery === 'pending' && a.id !== claimedBy)) return 'A turn of this conversation is running or queued.';
    const refused = this.sendRefusal(s); if (refused) return refused.message;
    if (accessCompatibility(s.config)) return 'This build cannot run this agent as configured.';
    return undefined;
  }
  /** What of a conversation a runtime started ahead of its send was started for; any change and it is not used. */
  private warmEarly(s: ManagedSession): string {
    return sha256(canonical({ provider: s.provider, cwd: s.cwd, nativeId: s.binding.nativeId ?? null, reserved: s.binding.nativeIdentityReserved ?? null, configVersion: s.configVersion, config: s.config, context: s.context ? [s.context.id, s.context.submittedHash] : null, attachmentRoots: s.attachmentRoots ?? [], hostTools: s.binding.hostTools ?? null, title: s.title }));
  }
  /** Whether a launch may adopt this runtime started ahead of it: the send recorded under its id, the owner's own, with
   * nothing a runtime is started with beside its text, and the conversation as it was when the runtime was started. */
  private warmUsable(entry: WarmEntry, s: ManagedSession, action: ManagedAction): boolean {
    return entry.claimed === action.id && entry.actionId === action.id && entry.state !== 'ending' && entry.state !== 'adopted' && !entry.dead && entry.early === this.warmEarly(s)
      && action.kind === 'send' && !action.dispatchId && !action.images?.length && !action.attachments && !action.scope && (action.messageOrigin ?? 'user') === 'user';
  }
  /** The network a runtime started ahead of a send starts with: whether a standing grant covers it now, read without
   * recording a use (no turn exists yet). The send that adopts it is given the turn's own (turnNetwork, which records). */
  private warmNetwork(s: ManagedSession): RuntimeNetwork | undefined {
    const grants = this.deps.grants; if (!grants || grants.unavailable) return undefined;
    const covering = effectiveNetwork(s.config) === 'ask' ? grants.covering(s.id, {}) : undefined;
    return { granted: !!covering, ...(covering ? { grantId: covering.id } : {}), covered: () => false, scopes: ['action', 'agent'], grant: () => { throw coded('No turn is running yet; nothing can be granted.', 'CONFLICT'); } };
  }
  /** What the page shows near the composer: the runtime started ahead of a send, while it is there for one. */
  warmState(id: string): ManagedSnapshot['warm'] {
    const entry = this.warm.get(id);
    return entry && !entry.claimed && (entry.state === 'starting' || entry.state === 'ready') ? entry.state : undefined;
  }
  /**
   * The page asks for this conversation's runtime to be started ahead of a send (package C, 2026-11-13: while the owner is
   * typing in its composer). Nothing is started when the setting is off or warmProblem says why not; at most WARM_MAX at
   * once across the app (the one touched longest ago and not taken by a send gives way, and is ended before the next
   * starts) and one per conversation; asked again, the same one is kept and its idle time starts again.
   */
  async warmUp(id: string): Promise<{ state: 'starting' | 'ready' | 'off' | 'cold'; reason?: string }> {
    const s = this.get(id);
    const reason = this.deps.operations.identityHoldReason(s.id);
    if (reason) return { state: 'cold', reason };
    this.takeNextModel(s.id);
    if (!this.warmOn()) return { state: 'off' };
    // Fault 5: When Provider V3 is active (or required) for this provider, NEVER build a v1 WarmEntry
    // via `this.adapter(...)`, which would cause the first turn to run on v1. Route through V3 prewarm
    // when available or keep cold so every turn routes through ProviderV3Facade!
    if (!this.deps.adapters?.[s.provider] && (this.activeProviderV3(s.provider) || this.providerV3Required)) {
      const v3 = this.activeProviderV3(s.provider);
      if (v3 && s.provider !== 'cursor' && !this.deps.pause?.holding() && !this.updatingPrograms.has(s.provider) && !this.closing && !this.faulted && !this.unresolvedV3Unknown(s)) {
        const localBackend: LocalSubBackend | undefined = s.provider === 'local' ? localRuntimeOf(s.config) : undefined;
        const confinement = this.v3ConfinementFor(v3, s.provider as ProviderId, s.config, localBackend);
        const driver = v3.core.registry.get(s.provider as ProviderId, localBackend);
        const slot = await v3.prewarmSlot({
          provider: s.provider as ProviderId,
          ...(localBackend ? { localBackend } : {}),
          cwd: s.cwd,
          confinement,
        }).catch(() => undefined);
        if (slot) {
          const isColdStub =
            slot.state === 'cold'
            || slot.ready === false
            || slot.processStarted === false
            || (driver instanceof ClaudeV3Driver && slot.processStarted !== true && slot.ready !== true);
          if (isColdStub) {
            await v3.core.warmPool.release(slot.slotId).catch(() => undefined);
            return {
              state: 'cold',
              reason: slot.reason ?? slot.note ?? 'Claude Provider V3 prewarm does not start a live process prior to a turn.',
            };
          }
          return { state: 'ready' };
        }
      }
      return { state: 'cold', reason: 'Managed by Provider V3.' };
    }
    const existing = this.warm.get(s.id);
    if (existing && existing.state !== 'ending') {
      if (!existing.claimed && existing.state !== 'adopted') existing.touchedAt = Date.now();
      return { state: existing.state === 'ready' ? 'ready' : 'starting' };
    }
    let problem = this.updatingPrograms.get(s.provider) ?? this.warmProblem(s); if (problem) return { state: 'cold', reason: problem };
    if (this.warm.size >= WARM_MAX) {
      const oldest = [...this.warm.values()].filter((e) => !e.claimed && (e.state === 'starting' || e.state === 'ready')).sort((a, b) => a.touchedAt - b.touchedAt)[0];
      if (!oldest) return { state: 'cold', reason: 'Runtimes are already being started ahead of other sends.' };
      await this.retireWarm(oldest, 'another conversation is being typed in');
      problem = this.warmProblem(this.get(id)); if (problem) return { state: 'cold', reason: problem };
      if (this.warm.size >= WARM_MAX || this.warm.has(s.id)) return { state: 'cold', reason: 'Runtimes are already being started ahead of other sends.' };
    }
    let open!: () => void, refuse!: (error: Error) => void;
    const promise = new Promise<void>((resolve, reject) => { open = resolve; refuse = reject; }); promise.catch(() => undefined);
    const gate = { promise, settled: false, open: () => { if (!gate.settled) { gate.settled = true; open(); } }, refuse: (error: Error) => { if (!gate.settled) { gate.settled = true; refuse(error); } } };
    const at = Date.now();
    const entry: WarmEntry = { sessionId: s.id, actionId: randomUUID(), generation: randomUUID(), early: this.warmEarly(s), state: 'starting', startedAt: at, touchedAt: at, stamps: {}, controller: new AbortController(), gate, buffered: { events: [], versions: [] }, launched: Promise.resolve() };
    this.warm.set(s.id, entry);
    entry.launched = this.trackAdmission(this.warmIntent(entry));
    this.armWarmSweep(); this.changed();
    return { state: 'starting' };
  }
  /** The page's composer was emptied and left, or its conversation closed: its runtime started ahead of a send ends. */
  async coolDown(id: string, why = 'its composer was left empty'): Promise<{ state: 'off' | 'cold' }> {
    const entry = this.warm.get(this.get(id).id);
    if (entry && !entry.claimed && entry.state !== 'adopted') await this.retireWarm(entry, why);
    return { state: this.warmOn() ? 'cold' : 'off' };
  }
  /** Every runtime started ahead of a send ends (the setting turned off, Pause everything). */
  coolAll(why: string): Promise<void> {
    const v3Cool = this.providerV3 ? this.providerV3.core.warmPool.disposeAll().catch(() => undefined) : Promise.resolve();
    return Promise.all([v3Cool, ...[...this.warm.values()].filter((e) => !e.claimed && e.state !== 'adopted').map((e) => this.retireWarm(e, why))]).then(() => undefined);
  }
  private armWarmSweep() {
    if (this.warmSweep || !this.warm.size) return;
    this.warmSweep = setInterval(() => this.sweepWarm(), WARM_SWEEP_MS); this.warmSweep.unref?.();
  }
  /** Each runtime started ahead of a send is looked at every couple of seconds: it ends after a few idle minutes with no
   * send, at its longest life, when the setting goes off, on Pause everything, and when its conversation changes or can no
   * longer take a turn. One a send took is left to that send's launch, unless the send is no longer waiting for it. */
  private sweepWarm() {
    if (!this.warm.size) { clearInterval(this.warmSweep); this.warmSweep = undefined; return; }
    const idle = this.deps.warmIdleMs ?? WARM_IDLE_MS, at = Date.now();
    for (const entry of [...this.warm.values()]) {
      if (entry.state === 'ending' || entry.state === 'adopted') continue;
      if (entry.claimed) {
        const action = this.state.actions.find((a) => a.id === entry.claimed);
        if (!this.starting.has(entry.sessionId) && (!action || action.delivery !== 'pending')) void this.retireWarm(entry, 'its send is no longer waiting for it');
        continue;
      }
      const s = this.state.sessions.find((x) => x.id === entry.sessionId);
      const why = !s ? 'its conversation is gone' : at - entry.touchedAt > idle ? 'no message was sent for a few minutes' : at - entry.startedAt > WARM_MAX_LIFE_MS ? 'it reached its longest life' : this.warmProblem(s) ?? (this.warmEarly(s) !== entry.early ? 'its conversation changed' : undefined);
      if (why) void this.retireWarm(entry, why);
    }
  }
  /**
   * The start of a runtime ahead of a send: what a launch does before its runtime's input, minus what belongs to the send
   * (its slot and writer lock, its writer check, its "before" look, its copy of the notes, its text, its network use): the
   * folder's scope and root, the context and its helper, the MCP servers handed (recorded), the desktop bridge's custody, the
   * custody reservation on disk before any process (reserveWarm, read-only), the app's tools and bridge, the vault's reach,
   * the adapter's preflight, then the start, which waits before input in the warm sink. Anything that fails ends it, and a
   * send then starts its own runtime as before.
   */
  private async warmIntent(entry: WarmEntry): Promise<void> {
    const { sessionId, actionId, generation } = entry;
    let s = this.get(sessionId);
    const still = () => {
      if (this.warm.get(sessionId) !== entry || entry.state === 'ending') throw coded('The request ended before the AI tool started.', 'CANCELLED');
      s = this.get(sessionId);
      const problem = this.warmProblem(s, entry.claimed); if (problem) throw coded(problem, 'CONFLICT');
      if (this.warmEarly(s) !== entry.early) throw coded('The conversation changed while the AI tool was starting.', 'STALE');
    };
    try {
      this.validateScope(s.cwd);
      entry.writerRoot = s.config.policy === 'workspace' ? await writerRootEvidence(s.cwd, { signal: entry.controller.signal }) ?? s.cwd : undefined;
      still();
      // what a send's own record would carry for the parts of a start that read it (no text yet; never recorded)
      const placeholder: ManagedAction = { id: actionId, key: `warm:${actionId}`, digest: '', sessionId: s.id, kind: 'send', delivery: 'pending', stage: 'preparing', createdAt: now(), updatedAt: now(), text: '', contextId: s.context?.id, config: { ...s.config }, policyVersion: s.configVersion, messageOrigin: 'user' };
      // Fault 5 defense-in-depth: never instantiate a v1 adapter for warm start when Provider V3 owns this provider.
      if (!this.deps.adapters?.[s.provider] && (this.activeProviderV3(s.provider) || this.providerV3Required)) {
        throw coded('Warm start is managed by Provider V3; skipping v1 adapter.', 'CANCELLED');
      }
      const adapter = this.adapter(s.provider);
      const previousContext = [...this.state.actions].reverse().find((a) => a.sessionId === s.id && a.kind === 'send' && a.delivery === 'acknowledged')?.contextId;
      const context = this.deliveredContext(s, placeholder, previousContext);
      const contextServer = this.contextServerFor(s);
      // the settled record goes to its action's history before this reservation replaces it, as a launch does
      const priorCustody = this.custody.get(s.id);
      if (priorCustody && ['released', 'attested'].includes(priorCustody.state)) { const prior = this.state.actions.find(a => a.id === priorCustody.actionId); if (prior && (prior.custody?.revision !== priorCustody.revision || prior.custody.generation !== priorCustody.generation)) this.mutate(() => { prior.custody = structuredClone(priorCustody); }); }
      const incompatible = accessCompatibility(s.config); if (incompatible) throw coded(`This build cannot run this agent as configured: ${incompatible}`, 'INCOMPATIBLE');
      // the local MCP servers nothing is listening at (turnReach), left out exactly as a send's own start would
      const reach = await this.turnReach(s);
      still();
      const { mcp, mcpDefinitions, keepBridge, strataMcp, strataMissing } = this.turnConnections(s, actionId, reach);
      still();
      // custody of the native session at spawn (wave 5 P1), held until this runtime has exited, or handed to its send's turn
      if (this.deps.bridge) entry.unlock = this.deps.bridge.beginTurn(s);
      this.custody.reserveWarm(s, actionId, generation);
      entry.stamps.custody = Date.now();
      const network = this.warmNetwork(s);
      const hostTools = this.deps.hostTools?.(s, placeholder), userSkills = this.deps.userSkills?.(s, placeholder);
      const attachment = this.attachmentDelivery(s, placeholder);
      const codexMissing = hostTools?.specs.length ? codexBridgeTools(s, hostTools.specs.map((t) => t.name)) : [];
      const toolBridge = (hostTools?.specs.length || keepBridge) && this.deps.turnTools && (takesToolBridge(s) || codexMissing.length) ? this.toolBridge(s, actionId) : undefined;
      let vaultRead = this.vaultRead(s), vaultWrite = this.vaultWrite(s, vaultRead);
      const strata = s.provider === 'local' && localRuntimeOf(s.config) !== 'hermes';
      const direct = vaultWrite ? { sessionId: s.id, actionId, runtime: s.provider, title: s.title, ...(s.projectId ? { projectId: s.projectId } : {}), principal: this.deps.trust!.agent(s) } : undefined;
      let noteWriter: ReturnType<NonNullable<ManagedDependencies['directWrites']>['noteWriter']>;
      if (direct && strata) { noteWriter = this.deps.directWrites!.noteWriter(direct); if (!noteWriter) vaultWrite = undefined; }
      if (vaultWrite && !vaultRead) vaultRead = { path: vaultWrite.path };
      const spec = this.specFor(s, { actionId, generation, mcp, text: '', context, contextServer, images: undefined, attachment, network, hostTools, toolBridge, vaultRead, vaultWrite, noteWriter, mcpDefinitions, userSkills, strataMcp, strataMissing, reach });
      entry.spec = spec; entry.key = warmSpecKey(spec);
      if (adapter.preflight) { await adapter.preflight(spec); still(); }
      if (toolBridge) this.deps.turnTools!.registry.setTurn(s.id, { actionId, tools: !hostTools ? NO_HOST_TOOLS : codexMissing.length ? onlyTools(hostTools, codexMissing) : hostTools });
      entry.stamps.start = Date.now();
      let handle: RuntimeHandle;
      try { handle = adapter.start(spec, this.warmSink(entry)); }
      catch (error) { if (!(error instanceof RuntimeNotStarted)) entry.startAttempted = true; throw error; }
      entry.startAttempted = true; entry.handle = handle;
      if (handle.generation !== generation) throw coded('The returned runtime generation differs from its durable reservation.', 'CONFLICT');
      // ended by itself before a send took it: settled and put back (a send that took it settles it as its own turn)
      void handle.done.then((result) => { if (entry.state === 'adopted') return; entry.dead = true; this.changed(); void this.retireWarm(entry, `it ended by itself (${safe(result.error ?? result.state).slice(0, 160)})`); }).catch(() => undefined);
      void handle.exited?.then(() => { if (entry.state === 'adopted') return; entry.dead = true; void this.retireWarm(entry, 'its runtime exited'); }).catch(() => undefined);
      this.changed();
    } catch (error) {
      void this.retireWarm(entry, safe((error as Error).message).slice(0, 200));
    }
  }
  /**
   * The sink of a runtime started ahead of a send. Before a send adopts it, it keeps what a start reports before input
   * (its process identity, recorded in custody at once; its policy, stage and diagnostics, passed on at the adoption) and
   * waits at beforeSession or beforeSubmit for the gate; anything that would be work (a submission, an acknowledgement, a
   * reply, a request) is refused and ends it. Once adopted, every call goes to the send's own sink, and beforeSubmit still
   * passes through the gate first.
   */
  private warmSink(entry: WarmEntry): RuntimeSink {
    const { sessionId, actionId, generation } = entry;
    const ready = () => { if (!entry.bound && entry.state === 'starting') { entry.state = 'ready'; entry.stamps.ready = Date.now(); this.changed(); } };
    const work = (what: string) => { const error = coded(`The runtime started ahead of a send ${what} before it had any message. Nothing was recorded, and it was ended.`, 'FORBIDDEN'); void this.retireWarm(entry, `it ${what} before any message`); return error; };
    return {
      process: (identity, start) => {
        if (entry.bound) return entry.bound.process?.(identity, start);
        entry.stamps.spawned ??= Date.now();
        // how it was started (runtime-starter.ts): its word goes on the send's record at the adoption (attachWarm), its line
        // (the starter could not make it, or kill-on-close stayed on its job) waits with its other diagnostics, and what became
        // of it when the starter stopped
        // (taken back, or not) is said to the send that took it
        if (start) {
          entry.stamps[start.via] ??= Date.now();
          const told = entry.told ??= { note: false, back: false, lost: false, ended: false };
          if (start.note && !told.note && entry.buffered.events.length < 40) { told.note = true; entry.buffered.events.push({ kind: 'diagnostic', text: start.note }); }
          start.onStarter?.((what) => { if (told[what] || !entry.bound) return; told[what] = true; try { entry.bound.event({ kind: 'diagnostic', text: starterLine(what) }); } catch { /* a line, never a reason to stop */ } });
        }
        const record = this.custody.get(sessionId);
        // recorded whenever its reservation is still open, also while it is being ended: a process always has its identity
        if (!this.deps.operations.readOnly && record?.actionId === actionId && record.generation === generation && ['reserved', 'owned'].includes(record.state)) this.custody.identified(sessionId, actionId, identity);
      },
      stamp: (stage) => { if (entry.bound) return entry.bound.stamp?.(stage); entry.stamps[stage] ??= Date.now(); },
      identityPending: () => { if (entry.bound) return entry.bound.identityPending?.(); throw coded('A runtime started ahead of a send never creates a native session.', 'CANCELLED'); },
      identityNotCreated: () => entry.bound?.identityNotCreated?.(),
      identityAbandoned: (nativeId) => (entry.bound ? entry.bound.identityAbandoned?.(nativeId) ?? false : false),
      identified: (nativeId, provenance) => { if (entry.bound) return entry.bound.identified?.(nativeId, provenance); if (nativeId !== this.get(sessionId).binding.nativeId) throw coded('The runtime started ahead of a send reported another native session.', 'CONFLICT'); },
      binding: (nativeId, policy) => { if (entry.bound) return entry.bound.binding(nativeId, policy); entry.buffered.binding = [nativeId, policy]; },
      mcpWait: (wait) => { if (entry.bound) return entry.bound.mcpWait?.(wait); if ((entry.mcpWaits ??= []).length < 3) entry.mcpWaits.push(wait); },
      stage: (stage) => {
        if (entry.bound) return entry.bound.stage?.(stage);
        if (stage === 'submission-begun' || stage === 'acknowledged') throw work('began a submission');
        if (entry.state === 'ending' || this.closing) throw coded('Cancelled before transmission.', 'CANCELLED');
        entry.buffered.stage = stage;
      },
      beforeSession: async () => { ready(); await entry.gate.promise; },
      beforeSubmit: async () => { ready(); await entry.gate.promise; await entry.bound!.beforeSubmit?.(); },
      acknowledged: (nativeTurnId) => { if (entry.bound) return entry.bound.acknowledged(nativeTurnId); throw work('acknowledged a turn'); },
      event: (event) => {
        if (entry.bound) return entry.bound.event(event);
        if (event.kind !== 'diagnostic') throw work('reported output');
        if (entry.buffered.events.length < 40) entry.buffered.events.push(event);
      },
      messageCompleted: (itemId) => { if (entry.bound) return entry.bound.messageCompleted?.(itemId); throw work('completed a message'); },
      request: (request) => { if (entry.bound) return entry.bound.request(request); void request.respond({ decision: 'cancel' }).catch(() => undefined); throw work('asked for an approval'); },
      resolved: (requestId, receipt) => entry.bound?.resolved(requestId, receipt),
      raw: (record, method) => entry.bound?.raw?.(record, method),
      runtimeVersion: (report) => { if (entry.bound) return entry.bound.runtimeVersion?.(report); if (entry.buffered.versions.length < 4) entry.buffered.versions.push(report); },
      // after the input went, which only a bound runtime sends
      pictures: (note) => entry.bound?.pictures?.(note),
    };
  }
  /** What a send hands the runtime started ahead of it, once warmSpecKey has matched: its text and context packet's words,
   * which are read at the input, and what a call reads live (the app's tools and their answers, the turn's network checks
   * and grants, the record of refused calls). Nothing fixed at the start changes. */
  private warmGive(entry: WarmEntry, spec: RuntimeSpec) {
    const w = entry.spec!;
    w.text = spec.text; w.context = spec.context;
    if (spec.hostTools) w.hostTools = spec.hostTools;
    if (spec.network) w.network = spec.network;
    if (spec.mcpRefused) w.mcpRefused = spec.mcpRefused;
    if (spec.userSkills) w.userSkills = spec.userSkills;
    if (spec.vaultWrite && w.vaultWrite) w.vaultWrite = spec.vaultWrite;
  }
  /**
   * The send's launch takes the runtime started ahead of it in place of a start (launchIntent): it is a turn from here, out
   * of the warm set. Its own start's stage times go on the send's record (before the send: negative). What it reported
   * before the send is passed to the send's sink, then its wait opens onto the send's beforeSubmit. refuse: it is not the
   * runtime the send would start; its wait is refused instead, so it ends with nothing sent. Its exit is reported after its
   * end has been taken up, so the turn's recording always starts first (finished before runtimeExited).
   */
  private attachWarm(entry: WarmEntry, sink: RuntimeSink, refuse: boolean): RuntimeHandle {
    const handle = entry.handle!;
    if (this.warm.get(entry.sessionId) === entry) this.warm.delete(entry.sessionId);
    entry.state = 'adopted'; entry.bound = sink;
    const action = this.state.actions.find((a) => a.id === entry.actionId), origin = action ? Date.parse(action.createdAt) : NaN;
    if (Number.isFinite(origin)) {
      this.timing.put(entry.actionId, 'warm', [entry.startedAt - origin, (entry.stamps.ready ?? Date.now()) - origin]);
      if (entry.stamps.ready !== undefined) this.timing.put(entry.actionId, 'warmReady', entry.stamps.ready - origin);
      if (entry.stamps.spawned !== undefined) this.timing.put(entry.actionId, 'warmSpawned', entry.stamps.spawned - origin);
      if (entry.stamps.initialized !== undefined) this.timing.put(entry.actionId, 'warmInitialized', entry.stamps.initialized - origin);
      for (const via of ['starter', 'spawn'] as const) if (entry.stamps[via] !== undefined) this.timing.put(entry.actionId, via, entry.stamps[via]! - origin);
    }
    this.changed();
    const ordered: RuntimeHandle = { ...handle, ...(handle.exited ? { exited: handle.done.then(() => new Promise<void>((resolve) => setImmediate(resolve))).then(() => handle.exited) } : {}) };
    if (refuse) { entry.gate.refuse(coded('The runtime started ahead of this send was not the one it needs. Nothing was sent.', 'WARM_CHANGED')); return ordered; }
    try {
      const b = entry.buffered;
      if (b.binding) sink.binding(...b.binding);
      for (const event of b.events) sink.event(event);
      for (const report of b.versions) sink.runtimeVersion?.(report);
      for (const wait of entry.mcpWaits?.splice(0) ?? []) sink.mcpWait?.(wait);
      // its 'preflight' and 'ready' stages are not passed on: they were reached before the send (the 'warm' and 'warmReady'
      // times above say when), and a 'ready' marked now would read as the send's own runtime start
    } catch (error) { entry.gate.refuse(error as Error); return ordered; }
    entry.gate.open();
    return ordered;
  }
  /**
   * A runtime started ahead of a send ends: its wait is refused (it takes no input), its process is closed and its exit
   * awaited (bounded), the tool bridge's turn and the desktop bridge's lock it held let go, and its custody settled: never
   * spawned, released as such; exited, released as never submitted, then the session's earlier record put back (or, when a
   * send had already recorded its generation, kept as that send's and released as a turn's runtime is); not confirmed
   * ended, left for the owner's inspection. Once, however often it is asked.
   */
  private retireWarm(entry: WarmEntry, why: string): Promise<void> {
    if (entry.retiring) return entry.retiring;
    if (entry.state === 'adopted' && this.handles.has(entry.actionId)) return Promise.resolve();
    entry.state = 'ending';
    entry.gate.refuse(coded(`The runtime started ahead of a send was ended (${why}). Nothing was sent.`, 'CANCELLED'));
    entry.controller.abort();
    this.changed();
    const work = (async () => {
      try { await entry.launched; } catch { /* its start ended it */ }
      const handle = entry.handle;
      let exited = !handle && !entry.startAttempted;
      if (handle) {
        let closed = false;
        try { await bounded(handle.close(), WARM_CLOSE_MS); closed = true; } catch { closed = false; }
        exited = closed && (!handle.exited || await bounded(handle.exited.then(() => true), 5_000).catch(() => false));
        // and its own end (Local Strata closes the MCP servers it started when its turn ends)
        await bounded(handle.done, 5_000).catch(() => undefined);
      }
      this.deps.turnTools?.registry.endTurn(entry.sessionId, entry.actionId);
      if (entry.unlock) { const unlock = entry.unlock; entry.unlock = undefined; try { unlock(); } catch { /* released with the process */ } }
      // a runtime that had no input kept nothing (kept-processes.ts): a job held at its exit is let go as before
      if (entry.generation) this.keptJobs.releaseHeld(entry.generation);
      if (!this.faulted && !this.deps.operations.readOnly) {
        try {
          const record = this.custody.get(entry.sessionId);
          if (record && record.actionId === entry.actionId && record.generation === entry.generation && !record.submitted) {
            const adopted = this.state.actions.some((a) => a.id === entry.actionId && a.generation === entry.generation);
            if (!['released', 'attested'].includes(record.state)) {
              if (!handle && !entry.startAttempted && !record.processes.length) this.custody.notSpawned(entry.sessionId, entry.actionId);
              else if (exited) this.custody.exited(entry.sessionId, entry.actionId, false, handle?.cleanupCause?.() ?? 'unknown', handle?.tree?.(), false, adopted ? undefined : 'A runtime started ahead of a send, ended unused.');
              else this.custody.cleanupPending(entry.sessionId, entry.actionId, 'An AI tool started ahead of your message couldn’t be confirmed stopped. It hadn’t been sent anything. Check it and end it, then confirm it has stopped.', handle?.tree?.());
            }
            const after = this.custody.get(entry.sessionId);
            if (after && ['released', 'attested'].includes(after.state)) { if (!adopted && after.warm) this.custody.restoreWarm(entry.sessionId, entry.actionId); else if (adopted) this.releaseRecovered(entry.sessionId); }
          }
        } catch { /* custody that cannot be written fences new work by itself (custody.ts save) */ }
      }
      if (this.warm.get(entry.sessionId) === entry) this.warm.delete(entry.sessionId);
      this.changed();
    })();
    entry.retiring = work;
    void this.trackAdmission(work);
    return work;
  }
  private async launchIntent(sessionId: string, actionId: string, opts: { admitted?: Release; hooks?: TurnHooks; queued?: boolean }): Promise<void> {
    let s = this.get(sessionId), action = this.state.actions.find((a) => a.id === actionId)!;
    if (this.closing || action.delivery !== 'pending') { opts.admitted?.(); return; }
    // A launch of this same send already in flight (2026-11-20, C1): its action stays pending through that launch's early
    // awaits, so a second launch passed the check above, and the loser marked a send that went "cancelled" and reset what
    // the winner held. The second gives back the slot it brought, hands on its hooks if the first has none, and touches
    // nothing of the action. (Every check between here and the entry below is synchronous.)
    const inFlight = this.launching.get(actionId);
    if (inFlight) { opts.admitted?.(); if (opts.hooks && !inFlight.hooks) inFlight.hooks = opts.hooks; return; }
    clearTimeout(this.observationRetries.get(actionId)); this.observationRetries.delete(actionId);
    if (this.park(action, opts)) return;
    // the conversation's own refusals, as send() makes them, before anything is reserved (a queued send, a resumed one, Retry)
    const refused = this.sendRefusal(s); if (refused) { opts.admitted?.(); this.holdQueued(s.id, refused); return; }
    if (action.failureCode === 'PAUSED' || action.failureCode === 'UPDATING') this.mutate(() => { action.failureCode = undefined; action.error = undefined; });
    this.timing.begin(actionId, action.createdAt, action.timing); this.timing.mark(actionId, 'launch');
    this.starting.add(s.id);
    // in flight from here to the finally below, which leaves before the paths after it that launch again (C1)
    const flight: { hooks?: TurnHooks } = { hooks: opts.hooks }; this.launching.set(actionId, flight);
    let release: Release | undefined;
    let slot = opts.admitted;
    let startAttempted = false;
    let actionLocal = false;
    let observationWait = false;
    let parked = false;
    // A runtime started ahead of a send (package C): the send recorded under its id adopts it below; any other launch of this
    // conversation ends it first (and its custody is put back), then starts exactly as before. warmFallback: it ended before
    // anything was recorded for this send, which then starts as before.
    let warm: WarmEntry | undefined, warmFallback = false;
    const controller = new AbortController(); this.admission.set(actionId, controller);
    try {
      const pendingWarm = this.warm.get(s.id);
      if (pendingWarm) {
        const v3OwnsProvider = !this.deps.adapters?.[s.provider] && (Boolean(this.activeProviderV3(s.provider)) || this.providerV3Required);
        if (!v3OwnsProvider && this.warmUsable(pendingWarm, s, action)) { await pendingWarm.launched; ({ s, action } = this.submissionIntent(sessionId, actionId)); if (this.warmUsable(pendingWarm, s, action) && pendingWarm.handle) warm = pendingWarm; }
        if (!warm) {
          await this.retireWarm(pendingWarm, 'a turn of its conversation started without it');
          ({ s, action } = this.submissionIntent(sessionId, actionId));
          const again = this.sendRefusal(s); if (again) throw again;
        }
      }
      this.validateScope(s.cwd);
      // the local MCP servers nothing is listening at (mcp-reach package, 2026-11-13): asked now, beside the admission below,
      // and awaited before the turn's connections are decided; it never throws and never takes longer than its own bound
      const reaching = this.turnReach(s, actionId);
      // another writer's turn in this folder that has ended and is being closed: its release first (bounded)
      const releaseFrom = this.timing.at(actionId);
      if (await this.endingRelease(s, controller.signal)) { ({ s, action } = this.submissionIntent(sessionId, actionId)); if (releaseFrom !== undefined) this.timing.put(actionId, 'release', [releaseFrom, this.timing.at(actionId)!]); }
      if (opts.queued && !slot) {
        slot = await this.timing.span(actionId, 'slot', this.deps.providers.runner.owned.acquire(s.projectId ?? 'none', { signal: controller.signal }));
        ({ s, action } = this.submissionIntent(sessionId, actionId));
      }
      // The writer check and the history's maintenance were awaited here before 2026-11-12: the writer check now runs
      // beside the runtime's start and is joined before input (beforeInput); the maintenance runs beside the send
      // (OrchestrationStore.admit), which still holds admission while the hot set is at its bound.
      await this.admitSend();
      ({ s, action } = this.submissionIntent(sessionId, actionId));
      // the writer lock's key: the folder's repository, never a home folder or drive root kept in git (git.ts writerRoot).
      // It stays before the start: the runtime slot and the writer lock are held before any process is owned.
      // (a runtime started ahead of this send looked at the same folder's root when it started)
      const writerRoot = s.config.policy === 'workspace' ? warm?.writerRoot ?? await this.timing.span(actionId, 'writerRoot', writerRootEvidence(s.cwd, { signal: controller.signal })) ?? s.cwd : undefined;
      ({ s, action } = this.submissionIntent(sessionId, actionId));
      this.deps.operations.managedHistory.capacity.reserve(action.id);
      const turn = this.turn(action, s); release = this.deps.providers.runner.reserveManaged(turn, slot, writerRoot); slot = undefined;
      this.timing.mark(actionId, 'admitted');
      // Fault 4: When LATTICE_NATIVE_PROVIDER_V3 is ON and no test adapter override exists,
      // NEVER silently fall back to v1 — fail loudly with the explicit Provider V3 error!
      if (!this.deps.adapters?.[s.provider]) {
        const v3Failure = this.getProviderV3Failure();
        if (v3Failure) throw new RuntimeNotStarted(`Provider V3 initialization failed: ${v3Failure}`, 'UNAVAILABLE');
      }
      const v3Facade = this.activeProviderV3(s.provider);
      if (!this.deps.adapters?.[s.provider] && this.providerV3Required && !v3Facade) {
        throw new RuntimeNotStarted('Provider V3 is enabled but unavailable; refusing silent fallback to v1.', 'UNAVAILABLE');
      }
      const adapter = v3Facade ? this.createV3FacadeAdapter(v3Facade, s, action) : this.adapter(s.provider);
      const previousSend = [...this.state.actions].reverse().find((a) => a.sessionId === s.id && a.id !== action.id && a.kind === 'send' && a.delivery === 'acknowledged');
      const context = this.deliveredContext(s, action, previousSend?.contextId);
      // The "before" evidence was taken here before 2026-11-12: it is now taken beside the runtime's start and joined before
      // input (beforeInput). The approved repository's look of a handoff stays here, as before (a handoff whose approved
      // evidence changed is held before any runtime starts; it is taken again right before input too): a send with no
      // approved evidence passes through it at once.
      // (the look at the local MCP servers begun above is done by now, or within its own bound; its answer is read once here)
      const reach = await reaching;
      ({ s, action } = await this.submissionEvidence(sessionId, actionId));
      if (this.deps.bridge && !warm && s.provider === 'claude' && s.binding.nativeId && this.providerV3) {
        await this.providerV3.verifyOwnedProcesses(s.id);
      }
      const contextServer = this.contextServerFor(s);
      // the settled record goes to its action's history before this reservation replaces it; it is there already when its
      // release wrote it (releaseRecovered), and then no write is made for it here
      const priorCustody = this.custody.get(s.id);
      if (priorCustody && ['released', 'attested'].includes(priorCustody.state)) { const prior = this.state.actions.find(a => a.id === priorCustody.actionId); if (prior && (prior.custody?.revision !== priorCustody.revision || prior.custody.generation !== priorCustody.generation)) this.mutate(() => { prior.custody = structuredClone(priorCustody); }); }
      ({ s, action } = this.submissionIntent(sessionId, actionId));
      // Checked again immediately before custody is reserved: a queued intent never outlives a configuration change.
      const incompatible = accessCompatibility(s.config);
      if (incompatible) throw new RuntimeNotStarted(`This build cannot run this agent as configured: ${incompatible} Nothing was started.`, 'INCOMPATIBLE');
      const { mcp, mcpDefinitions, hermes, keepBridge, strataMcp, strataMissing } = this.turnConnections(s, action.id, reach);
      // Custody re-checked at spawn (wave 5 P1): no live registry entry may name the session and it must not be the Claude
      // app's; the lock is held until this turn's runtime has exited (released with the turn's slot).
      // (a runtime started ahead of this send took it at its own start; it becomes this turn's below)
      if (this.deps.bridge && !warm) {
        let unlock: () => void;
        try { unlock = this.deps.bridge.beginTurn(s, this.ownProcesses(s)); } catch (error) { throw new RuntimeNotStarted(`${(error as Error).message} Nothing was started.`, (error as { code?: string }).code ?? 'CONFLICT'); }
        const slotRelease = release; release = () => { try { slotRelease?.(); } finally { unlock(); } };
      }
      // a runtime started ahead of this send was reserved on disk under this send's id and its own generation before its
      // process existed (reserveWarm); it is adopted below, once this send's state carries that generation
      const generation = warm?.generation ?? randomUUID(); if (!warm) this.custody.reserve(s, action.id, generation, this.deps.providers.runner.cooperatingLegacyIds());
      if (!warm) this.timing.mark(actionId, 'custody');
      this.observationTries.delete(action.id);
      // Network for this turn (2026-10-11): a standing grant for its task, its Team Run or the agent covers an "ask" agent
      // (recorded on the action, in the write below); later requests are checked live, and the user's grants from a request
      // are recorded.
      const network = this.turnNetwork(s, action);
      if (warm) {
        // the runtime started ahead of this send must still be there, and the folder's fence must take this send as it would
        // take a reservation made now; nothing is recorded for this send before both hold (from here to its adoption below
        // nothing awaits, so it cannot end in between)
        if (warm.dead || warm.state === 'ending' || !warm.handle) throw coded('The runtime started ahead of this send has ended; the send starts its own.', 'WARM_GONE');
        this.custody.assertWriter(s.cwd, action.id, this.deps.providers.runner.cooperatingLegacyIds(), s.config.policy === 'workspace' ? 'write' : 'read');
        // the desktop bridge's lock it took at its start is this turn's now, released with the turn's slot
        if (warm.unlock) { const unlock = warm.unlock, slotRelease = release; warm.unlock = undefined; release = () => { try { slotRelease?.(); } finally { unlock(); } }; }
      }
      // what the conversation showed before this turn, for a refusal before input that leaves it as it was (beforeInput)
      this.beforeTurn.set(action.id, { execution: s.execution, connection: s.connection, error: s.error, outcome: s.outcome });
      this.mutate(() => { action.delivery = 'transmitting'; action.generation = generation; action.updatedAt = now(); action.contextSubmitted = !!context; if (network?.grantId) action.networkGrant = network.grantId; this.stampOn(action); s.execution = 'starting'; s.connection = 'connecting'; s.binding.writer = 'os'; s.binding.generation = generation; s.activeAction = action.id; s.outcome = 'unreviewed'; s.error = undefined; if (hermes && Object.keys(mcpDefinitions ?? {}).length) s.binding.ownerMcp = true; });
      // the send's state carries the warm runtime's generation, written first; then its custody is this send's (custody.ts
      // custodyPairing reads a warm record whose action has its generation as that action's, so a crash between the two
      // writes leaves both ledgers paired)
      if (warm) { this.custody.adoptWarm(s.id, action.id, s.config.policy === 'workspace' ? 'write' : 'read', this.deps.providers.runner.cooperatingLegacyIds()); warm.state = 'adopted'; this.timing.mark(actionId, 'custody'); }
      const current = () => !this.faulted && this.get(sessionId).activeAction === actionId && this.get(sessionId).binding.generation === generation;
      startAttempted = true;
      const hostTools = this.turnHostTools(s, action), userSkills = this.deps.userSkills?.(s, action);
      // Attachments (2026-11-07): the framed block after the text, the read-only folders, and images as native images too.
      const attachment = this.attachmentDelivery(s, action);
      // The tool bridge (turn-tools.ts): a runtime with no channel of its own reaches this turn's tools through it
      // Codex (2026-11-10): a resumed thread lacks the tools it was not started with; those reach it through the bridge.
      // The owner asked for exactly this (his existing conversations could not reach the vault), decided at the review of
      // the same day: it adds the app's own tools for this turn, each call decided by the service for this agent as the
      // dynamic tools' are; it does not widen its files, network or approvals, and nothing about the stored agent changes
      // (its config, locations and configVersion stay; the bridge lives only in this turn's spec; turn-tools.test.ts).
      const codexMissing = hostTools?.specs.length ? codexBridgeTools(s, hostTools.specs.map((t) => t.name)) : [];
      // (a runtime started ahead of this send started its bridge with the secret made then, for this same action id)
      const toolBridge = (hostTools?.specs.length || keepBridge) && this.deps.turnTools && (takesToolBridge(s) || codexMissing.length) ? warm?.spec?.toolBridge ?? this.toolBridge(s, action.id) : undefined;
      // Direct reading of the vault folder for an agent the owner let read the whole vault (2026-11-10): a line in front
      // of what the runtime receives, never in the user's stored message (action.text), as the attachment block is
      let vaultRead = this.vaultRead(s), vaultWrite = this.vaultWrite(s, vaultRead), directNotice: string | undefined;
      // an earlier start of this send whose copy of the notes could not be taken (beforeInput, 'again'): this start runs
      // without direct writes, and says why, exactly as a copy that failed before the start withdrew them
      const withdrawn = this.withdrawnDirect.get(actionId);
      if (withdrawn !== undefined) { this.withdrawnDirect.delete(actionId); vaultWrite = undefined; directNotice = withdrawn; }
      // Direct writes of the vault's notes (the owner, 2026-11-10; contract.ts vaultWrite): the notes are taken into the shadow
      // before the turn's input (Local Strata, whose file tools the app runs, writes through the vault's one write instead),
      // and compared once it ends, however it ends (endDirect). A shadow that cannot be taken withdraws them for this turn.
      const strata = s.provider === 'local' && localRuntimeOf(s.config) !== 'hermes';
      const direct = vaultWrite ? { sessionId: s.id, actionId: action.id, runtime: s.provider, title: s.title, ...(s.projectId ? { projectId: s.projectId } : {}), principal: this.deps.trust!.agent(s) } : undefined;
      let noteWriter: ReturnType<NonNullable<ManagedDependencies['directWrites']>['noteWriter']>;
      if (direct && strata) { noteWriter = this.deps.directWrites!.noteWriter(direct); if (!noteWriter) vaultWrite = undefined; }
      // a Strata agent with its command tool (2026-11-11): a command may change notes too, beside its own writes, so the
      // shadow is taken as for every other runtime and what changed is listed after the turn, claiming no author.
      // Since 2026-11-12 the copy (in slices) runs beside the runtime's start, and the runtime gets no input until it is
      // complete (beforeInput joins it); one that cannot be taken starts the send again without direct writes.
      const shadow = direct && vaultWrite && (!strata || !strataCommandProblem(s.config)) ? this.beginShadow(direct, action.id) : undefined;
      if (vaultWrite && !vaultRead) vaultRead = { path: vaultWrite.path };
      const reader = s.provider === 'claude' && hostTools?.specs.some(t => t.name === 'read_attachment');
      const body = this.vaultLines(s, action, vaultRead, vaultWrite, withAttachmentBlock(action.text!, attachment.files, reader));
      // Hermes accepts the right ACP cwd, but its model can guess an unrelated path under HOME.
      // Never prefix dispatches or other agents' messages. A scratch directory has no project to identify it, so
      // name it on each direct turn. A project needs the reminder only on entry or if the earlier context is gone.
      const directHermes = s.provider === 'local' && !strata && !action.dispatchId && (action.messageOrigin ?? 'user') === 'user';
      const remind = directHermes && (!s.projectId || !s.binding.nativeId || !previousSend || previousSend.dispatchId
        || (previousSend.messageOrigin ?? 'user') !== 'user' || (this.historyMark(s.id) ?? '') >= previousSend.createdAt);
      const text = remind
        ? `File tools start in ${JSON.stringify(s.cwd.split(path.sep).join('/'))}. Use project-relative paths for files here. If a tool requires an absolute path, resolve it from that directory. Quote the directory exactly when asked. A file read can wrap numbered lines in JSON. For example, {"content":"12|blue"} shows only blue on line 12. Use the literal file text without the display prefix or JSON wrapper. Preserve untouched text. A failed or denied edit does not confirm a change. Check the tool result and saved file before reporting success. Existing permissions still apply.\n\n${body}`
        : body;
      const spec = this.specFor(s, { actionId: action.id, generation, mcp, text, context, contextServer, images: action.images?.map((image) => image.copy), attachment, network, hostTools, toolBridge, vaultRead, vaultWrite, noteWriter, mcpDefinitions, userSkills, strataMcp, strataMissing, reach });
      // A runtime can quote a server definition in either its stderr or its final refusal. Hide even opaque
      // values that the app handed this turn before either record is shortened, journaled or shown live.
      const diagnosticSecrets = acpSecretValues(spec);
      const safeDiagnostic = (text: string) => diagnosticPrivacy(withoutSecrets(text, diagnosticSecrets), os.homedir());
      // an edit whose record carries no lines has them read from the project (project-evidence.ts, 2026-12-01): one more event
      // for the same call, for every runtime alike; nothing outside the agent's folder or under the app's own data is read
      const turnEvidence = new TurnEvidence({ cwd: s.cwd, closed: [this.deps.config.dataDir], before: () => this.state.actions.find((a) => a.id === action.id)?.evidence?.before, git: hostGitRead(process.env),
        emit: (ev) => { try { this.event(s, action, ev); } catch { /* evidence is never a reason to stop a turn */ } } });
      this.turnEvidence.set(action.id, turnEvidence);
      if (s.provider === 'opencode') spec.openCodeProbeCustody = {
        agent: { id: s.id, name: s.title },
        blocked: () => {
          const record = this.custody.get(s.id);
          return !!record?.openCodeProbe && record.state === 'cleanup-pending';
        },
        reserve: key => { if (!current() || this.closing) throw coded('The turn changed before the OpenCode safety check could start.', 'STALE'); this.custody.reserveOpenCodeProbe(s.id, actionId, key); },
        clear: key => this.custody.clearOpenCodeProbe(s.id, actionId, key),
        retain: key => this.custody.retainOpenCodeProbe(s.id, actionId, key),
      };
      // said once in the turn's activity: which local server nothing is listening at, and what this turn does about it
      if (reach) { try { this.event(s, action, { kind: 'diagnostic', text: reachLine(reach, runtimeLabel(s.provider)), detail: { mcpUnreachable: reach.servers, how: reach.how } }); } catch { /* a line, never a reason to stop */ } }
      // a new native session is given the conversation's own title (lean deliveries, 2026-11-13): Claude Code would ask a
      // model to make one up from the first message
      if (!s.binding.nativeId) spec.title = s.title;
      // A runtime started ahead of this send (package C) is used only when it is the one this send would start: everything
      // fixed at a start is compared (warmSpecKey); what is given only at the input (the text, the context packet's words) and
      // what a call reads live (the app's tools' answers, the network grant's checks) is handed to it now. Anything else that
      // differs ends it with nothing sent, and the send starts again, its own way (WARM_CHANGED, below).
      const adopting = warm, warmChanged = !!adopting && warmSpecKey(spec) !== adopting.key;
      if (adopting && !warmChanged) this.warmGive(adopting, spec);
      // An adapter's own check before anything starts (Herdr H5 hook, 2026-11-07): a refusal here is a not-started refusal,
      // exactly as a synchronous RuntimeNotStarted from start. Nothing changes for an adapter without the method.
      // It stays before the start (send speed, 2026-11-12): the probes it runs are kept per binary, so after a binary's first
      // turn it decides at once, and its refusal stays a not-started refusal. (A runtime started ahead of the send ran it.)
      if (adapter.preflight && !adopting) {
        const progress = (text: string, topic?: 'opencode-storage') => {
          const sourceId = s.provider === 'opencode' && topic === 'opencode-storage' ? topic : 'runtime-preflight';
          if (!current() || this.closing || action.delivery !== 'transmitting') return;
          if (this.pendingEvents.some(e => e.actionId === actionId && e.sourceId === sourceId) || this.state.events.some(e => e.actionId === actionId && e.sourceId === sourceId)) return;
          try { this.event(s, action, { kind: 'diagnostic', sourceId, text }); } catch { /* Progress is observational. */ }
        };
        try {
          await this.timing.span(actionId, 'preflight', adapter.preflight(spec, progress));
          if (s.provider === 'opencode' && this.custody.exact(sessionId, actionId).openCodeProbe) {
            throw coded('The OpenCode safety check still owns this launch. Nothing was sent.', 'UNAVAILABLE');
          }
        }
        catch (error) { throw error instanceof RuntimeNotStarted ? error : new RuntimeNotStarted((error as Error).message, (error as { code?: string }).code ?? 'PROVIDER_REFUSED'); }
        if (!current() || this.closing) throw new RuntimeNotStarted('The turn changed while the runtime was being checked. Nothing was started.', 'STALE');
      }
      // The checks that guard input (send speed, 2026-11-12): begun now, beside the runtime's start, and joined in
      // beforeSubmit before any input; a refusal ends the runtime with nothing sent (refuseBeforeInput, finished)
      const checks = this.beforeInput(s, action, controller, shadow);
      // the "before" evidence, taken beside the start and written in the submission's own write; and a refusal of one of the
      // checks, which the synchronous submission gate reads too (below)
      let before: RepositoryEvidence | undefined, inputSent = false, checksRefused: unknown;
      checks.catch((error: unknown) => { checksRefused = error ?? new Error('A check before input refused this turn.'); });
      // The service's own guard on input (review of 2026-11-13): nothing from this start is accepted as sent before its
      // beforeSubmit has completed (every check joined and passed, the bridge's custody checked again, the approved look
      // taken). A submission reported sooner, or an acknowledgement or a completed message for a submission that never
      // began, is a refusal before input: recorded with nothing sent, never as delivered, and the runtime is ended at once.
      let cleared = false, endAfterStart = false;
      const started: { handle?: RuntimeHandle } = {};
      const unguarded = (message: string) => {
        const error = coded(message, 'FORBIDDEN');
        this.refuseBeforeInput(actionId, error, generation);
        if (started.handle) void started.handle.close().catch(() => undefined); else endAfterStart = true;
        return error;
      };
      // the bridge's secret reaches this turn's tools from here until the turn's end (finished, or the catch below)
      if (toolBridge) this.deps.turnTools!.registry.setTurn(s.id, { actionId: action.id, tools: !hostTools ? NO_HOST_TOOLS : codexMissing.length ? onlyTools(hostTools, codexMissing) : hostTools });
      this.timing.mark(actionId, 'start');
      // the runtime started ahead of this send is given this sink in place of a start (attachWarm): what it reported before
      // the send is passed on now, and its wait before input opens onto this turn's beforeSubmit; one that changed is refused
      const start = adopting ? (_given: RuntimeSpec, sink: RuntimeSink) => this.attachWarm(adopting, sink, warmChanged) : (given: RuntimeSpec, sink: RuntimeSink) => adapter.start(given, sink);
      // each line about how its process started is said once a turn, also across the runtime started ahead of it
      const told: StartTold = adopting ? (adopting.told ??= { note: false, back: false, lost: false, ended: false }) : { note: false, back: false, lost: false, ended: false };
      const handle = start(spec, {
        process: (identity, start) => {
          this.timing.mark(actionId, 'spawned'); const record = this.custody.get(sessionId); if (current() && !this.closing && !this.deps.operations.readOnly && record?.actionId === actionId && record.generation === generation && ['reserved', 'owned'].includes(record.state)) this.custody.identified(sessionId, actionId, identity);
          // how it was started (runtime-starter.ts): one word on the stage record ("Start timing"), a line when the starter
          // could not make it or Windows kept kill-on-close on its job, and a line if the starter stops while the runtime runs
          // (it runs on: taken back, or not)
          if (start) {
            this.timing.mark(actionId, start.via);
            const say = (text: string) => { if (!current()) return; try { this.event(s, action, { kind: 'diagnostic', text }); } catch { /* a line, never a reason to stop */ } };
            if (start.note && !told.note) { told.note = true; say(start.note); }
            start.onStarter?.((what) => { if (told[what]) return; told[what] = true; say(starterLine(what)); });
          }
        },
        stamp: stage => this.timing.mark(actionId, stage),
        identityPending: () => { if (!current() || this.closing || action.delivery === 'cancelled') throw coded('Native session creation was cancelled.', 'CANCELLED'); if (!s.binding.nativeId) this.mutate(() => { s.binding.nativeIdentityRequired = true; }); },
        identityNotCreated: () => { if (!current() || this.closing || this.deps.operations.readOnly || action.delivery === 'cancelled' || s.binding.nativeId || this.custody.exact(sessionId, actionId).submitted) return; this.mutate(() => { s.binding.nativeIdentityRequired = false; }); },
        identityAbandoned: (nativeId) => {
          // A native thread that never received input has no provider history to continue. Release it only
          // when no send of this conversation was ever acknowledged or left uncertain.
          if (!current() || this.closing || this.deps.operations.readOnly || action.delivery === 'cancelled' || s.binding.nativeId !== nativeId || this.custody.exact(sessionId, actionId).submitted) return false;
          // s.nativeTurnId is durable and never cleared once any turn of this conversation was acknowledged, even
          // after its actions are archived; the hot action scan also covers uncertain sends that were never acknowledged.
          if (s.nativeTurnId || this.state.actions.some(a => a.sessionId === sessionId && a.kind === 'send' && a.id !== actionId && ['acknowledged', 'unknown'].includes(a.delivery))) return false;
          this.custody.abandonNative(sessionId, actionId, nativeId);
          this.mutate(() => {
            s.binding.abandonedNativeIds = [...(s.binding.abandonedNativeIds ?? []), nativeId].slice(-10);
            s.binding.nativeId = undefined; s.binding.nativeIdentityRequired = false; s.binding.nativeIdentityReserved = undefined;
            s.binding.parentThreadId = undefined; s.binding.forkedFromId = undefined;
          });
          return true;
        },
        beforeSubmit: async () => {
          // every check that guards input, begun beside the runtime's start (beforeInput), joined here before anything is
          // submitted: one that refuses refuses the turn with nothing sent, recorded as it was before the start
          try { before = await checks; }
          catch (error) { throw this.refuseBeforeInput(actionId, error, generation); }
          this.timing.mark(actionId, 'joined');
          try {
            // the approved repository's look before input: tried again with a growing wait, a bounded number of times
            // (OBSERVATION_RETRY), then the send is held with the reason and nothing is submitted
            const retry = { ...OBSERVATION_RETRY, ...this.deps.observationRetry };
            for (let failures = 1; ; failures++) {
              try { ({ s, action } = await this.submissionEvidence(sessionId, actionId, generation)); break; }
              catch (error) {
                if ((error as { code?: string }).code !== 'EVIDENCE_UNAVAILABLE' || controller.signal.aborted || this.closing) throw error;
                if (failures > retry.tries) throw coded(`Lattice Aspect could not look at the approved repository before input: ${failures} tries got no answer (${safe((error as Error).message)}). Nothing was submitted.`, 'EVIDENCE_UNAVAILABLE');
                this.mutate(() => { action.error = safe((error as Error).message); action.failureCode = 'EVIDENCE_UNAVAILABLE'; });
                await new Promise<void>((resolve, reject) => {
                  const abort = () => { clearTimeout(timer); reject(coded('Repository observation cancelled before input.', 'CANCELLED')); };
                  const timer = setTimeout(() => { controller.signal.removeEventListener('abort', abort); resolve(); }, Math.min(retry.maxMs, retry.firstMs * 2 ** (failures - 1)));
                  controller.signal.addEventListener('abort', abort, { once: true });
                  if (controller.signal.aborted) abort();
                });
              }
            }
            // a Stop or the turn's end that came while the look was running: still nothing is submitted
            if (controller.signal.aborted) throw coded('Repository observation cancelled before input.', 'CANCELLED');
            if (action.failureCode === 'EVIDENCE_UNAVAILABLE') this.mutate(() => { action.failureCode = undefined; action.error = undefined; });
          }
          catch (error) {
            // a turn that has ended meanwhile (its result reported or recorded) keeps what finished() records for it: this wait,
            // which its end or a Stop aborts, never rewrites it afterwards (review of 2026-11-11)
            const ended = this.reported.has(actionId) || !!action.terminalResult;
            if (!ended && !this.faulted && !this.deps.operations.readOnly && action.delivery !== 'cancelled') this.mutate(() => { action.delivery = 'held'; action.failureCode = (error as { code?: string }).code; action.error = safe((error as Error).message); action.stage = 'terminal'; });
            throw error;
          }
          // every check passed for this start: its submission may begin
          cleared = true;
        },
        stage: (stage) => {
          if (stage === 'submission-begun') {
            // a check before input that has refused forbids input here as well as in beforeSubmit
            if (checksRefused !== undefined) throw this.refuseBeforeInput(actionId, checksRefused, generation);
            // and so does a beforeSubmit that has not completed for this start: the service accepts no submission sooner,
            // whether or not the adapter awaited it
            if (!cleared) throw unguarded('The runtime began its submission before Lattice Aspect had finished the checks that guard its input. Nothing was accepted as sent, and the runtime was ended.');
            try { ({ s, action } = this.submissionIntent(sessionId, actionId, generation)); }
            catch (error) {
              if (!this.faulted && !this.deps.operations.readOnly && action.delivery !== 'cancelled') this.mutate(() => { action.delivery = 'held'; action.failureCode = (error as { code?: string }).code; action.error = safe((error as Error).message); action.stage = 'terminal'; });
              throw error;
            }
            // No await is allowed between this durable marker and the adapter's input write/yield. One write (send speed,
            // 2026-11-12): the stage, the "before" evidence taken beside the start (on disk before any input, as when it was
            // written before the start) and, for a session without a native identity, that identity's uncertainty.
            this.timing.mark(actionId, 'submitted'); inputSent = true;
            const evidence = before;
            this.mutate(() => { if (!s.binding.nativeId) s.binding.nativeIdentityRequired = true; if (evidence) action.evidence = { before: evidence }; action.stage = stage; action.updatedAt = now(); this.stampOn(action); });
            this.custody.submitted(s.id, action.id);
            if (s.binding.nativeIdentityReserved) this.mutate(() => { s.binding.nativeIdentityReserved = undefined; });
            return;
          } else if (['preflight', 'ready'].includes(stage) && (this.closing || action.delivery === 'cancelled' || !current())) throw coded('Cancelled before transmission.', 'CANCELLED');
          // an acknowledgement for a submission that never began is refused, never recorded (the service's guard, above)
          if (stage === 'acknowledged' && !inputSent && current()) throw unguarded(NOT_SUBMITTED_ACK);
          if (stage === 'ready' || stage === 'acknowledged') this.timing.mark(actionId, stage);
          // a stage's label guards nothing: written with the next write (note); the acknowledgement's own write follows
          if (current() && action.delivery !== 'cancelled') this.note(() => { action.stage = stage; action.updatedAt = now(); this.stampOn(action); });
        },
        identified: (nativeId, provenance) => { if (this.custody.get(sessionId)?.generation !== generation) return; this.recordNative(sessionId, actionId, nativeId, session => { if (provenance) Object.assign(session.binding, provenance); }, provenance?.nativeIdentityReserved); },
        mcpWait: (wait) => { if (current()) this.mcpWaited(actionId, wait); },
        // what became of the message's pictures (2026-11-23): written under it once its input went
        pictures: (note) => { if (current() && inputSent) this.notePictures(s, action, note); },
        binding: (nativeId, policy) => {
          if (this.custody.get(sessionId)?.generation !== generation) return;
          this.recordNative(sessionId, actionId, nativeId, session => { session.binding.writer = 'os'; session.effective = policy; session.connection = 'connected'; });
        },
        acknowledged: (nativeTurnId) => {
          if (!current()) return;
          // a runtime acknowledging a turn whose submission never began: refused as a refusal before input, not delivered
          if (!inputSent) throw unguarded(NOT_SUBMITTED_ACK);
          if (!nativeTurnId || nativeTurnId.length > 512) throw coded('Native turn identity exceeds the supported bound; acknowledgement could not be saved.', 'UNKNOWN');
          this.timing.mark(actionId, 'acknowledged');
          this.mutate(() => { action.delivery = 'acknowledged'; action.stage = 'acknowledged'; action.nativeTurnId = nativeTurnId; action.updatedAt = now(); this.stampOn(action); s.nativeTurnId = nativeTurnId; if (s.execution === 'starting') s.execution = 'running'; });
          turn.transport = { outcome: 'acknowledged', detail: 'Provider acknowledged the native turn.' };
          this.ackWaiters.get(action.id)?.resolve(turn); this.ackWaiters.delete(action.id);
        },
        event: (event) => {
          if (!current()) return;
          // the first sign of the model's work after the message went, and its first text (the turn's stage times)
          if (inputSent) { this.timing.mark(actionId, 'output'); if (event.kind === 'text') this.timing.mark(actionId, 'text'); }
          // a covered turn's own reported tool calls: the notes they name are that agent's changes (vault/direct-writes.ts)
          if (this.directTurns.has(action.id)) { try { this.deps.directWrites?.observe?.(action.id, s.provider, s.cwd, event); } catch { /* no evidence, no claim */ } }
          // token activity (2026-11-19, platform/usage-tokens.ts): the turn's usage reports, counted once when it ends
          if (event.kind === 'usage') { try { this.deps.tokens?.observe(action.id, event); } catch { /* counting never affects a turn */ } }
          this.event(s, action, event.kind === 'diagnostic' ? { ...event, text: safeDiagnostic(event.text) } : event);
          if (event.kind === 'tool' || event.kind === 'change') { try { turnEvidence.observe(event); } catch { /* no evidence, no claim */ } }
          // Live Activity for a runtime that writes no transcript Agentic OS reads (upgrade plan 3.3): its tool calls as its
          // adapter reports them, the conversation's own events; Claude's and Codex's own records go through raw, below
          if (managedOnly(s.provider) && (event.kind === 'tool' || event.kind === 'change')) { try { this.deps.providers.onActivity?.({ provider: s.provider, sessionId: s.id, sessionKey: s.key, kind: 'managed', cwd: s.cwd, turnId: action.id, runtime: runtimeKey(s.provider, localRuntimeOf(s.config)), record: event }); } catch { /* observation never affects a turn */ } }
          if (event.itemId && event.detail?.phase === 'completed') for (const request of this.state.requests) if (request.actionId === action.id && request.itemId === event.itemId && ['sent', 'responding'].includes(request.state)) this.resolveRequest(request.nativeId, s.id, action.id, 'Provider tool result observed.');
        },
        messageCompleted: itemId => {
          if (!current()) return;
          // a completed message for a turn whose submission never began: refused the same way, never recorded as a reply
          if (!inputSent) throw unguarded('The runtime completed a message for a turn whose submission had not begun. Nothing was recorded as delivered, and the runtime was ended.');
          this.completeMessage(s, action, itemId);
        },
        // the version the runtime reported (runtime-versions.ts, 2026-11-11): kept in the shared record, and on the first
        // turn on a version one line of information in this conversation's activity. Advice only: never stops the turn
        runtimeVersion: (report) => {
          const filed = fileVersionReport(runtimeVersions(this.deps.config.dataDir), report);
          if (filed.notice && current()) { try { this.event(s, action, filed.notice); } catch { /* the turn runs either way */ } }
        },
        request: (request) => { if (!current()) throw coded('The turn no longer owns this request.', 'STALE'); this.registerRequest(s, action, request); },
        resolved: (requestId, receipt) => { if (current()) this.resolveRequest(requestId, s.id, action.id, receipt); },
        raw: (record, method) => {
          if (!current()) return;
          this.touch(action.id);
          const r = record as { type?: string; rate_limit_info?: unknown };
          if (method === 'account/rateLimits/updated') this.deps.providers.onUsage?.('codex', record, now());
          else if (r.type === 'rate_limit_event') this.deps.providers.onUsage?.('claude', r.rate_limit_info, now());
          // Live Activity reads Claude and Codex records; Nebula's events stay in its own conversation
          if (!managedOnly(s.provider)) this.deps.providers.onActivity?.({ provider: s.provider, sessionId: s.binding.nativeId, cwd: s.cwd, kind: s.provider === 'codex' ? 'daemon' : 'stream', ...(method ? { method, params: record } : { record }) });
        },
      });
      this.handles.set(action.id, { handle, release, turn, hooks: flight.hooks }); release = undefined;
      // the service's guard on input (above): a runtime refused while its start was still returning is ended now
      started.handle = handle;
      if (endAfterStart) void handle.close().catch(() => undefined);
      // package C: a runtime started ahead of this send that is not the one it would start gets no input; it is ended, and
      // the send starts again on its own (refusal 'again', as a copy of the notes that could not be taken does)
      if (warmChanged) {
        const why = 'The runtime started ahead of this send no longer matched what the send needs (its configuration, connections or tools changed while you typed). It was ended with nothing sent, and the send starts its own.';
        this.refuseBeforeInput(actionId, coded(why, 'WARM_CHANGED'), generation); void handle.close().catch(() => undefined);
        try { this.event(s, action, { kind: 'diagnostic', text: why }); } catch { /* the send starts again either way */ }
      }
      // a check that refuses ends the runtime at once, nothing sent, rather than when the runtime comes to its beforeSubmit
      // (a runtime still starting, or one that has no input yet, is not kept running for nothing)
      checks.catch((error: unknown) => {
        if (inputSent || this.reported.has(actionId) || !current() || this.closing) return;
        this.refuseBeforeInput(actionId, error, generation);
        void handle.close().catch(() => undefined);
      });
      if (directNotice) { try { this.event(s, action, { kind: 'diagnostic', text: directNotice }); } catch { /* the turn runs either way */ } }
      if (handle.generation !== generation) { void handle.close().catch(() => undefined); throw coded('The returned runtime generation differs from its durable reservation. Custody remains held.', 'CONFLICT'); }
      void handle.exited?.then(() => { this.runtimeExited(s.id, action.id); }).catch(() => undefined);
      // the turn's comparison runs once it has ended, whatever finished() or done itself throws (endDirect runs once)
      void handle.done.then((result) => {
        // Live Activity (review of package 3.3): the end of the turn, so the calls of it that its runtime never reported done
        // are closed there (interrupted or not known), as Claude's and Codex's own records close theirs
        if (managedOnly(s.provider)) { try { this.deps.providers.onActivity?.({ provider: s.provider, sessionId: s.id, sessionKey: s.key, kind: 'managed', cwd: s.cwd, turnId: action.id, runtime: runtimeKey(s.provider, localRuntimeOf(s.config)), record: { kind: 'turn-end', state: result.state } }); } catch { /* observation never affects a turn */ } }
        // token activity: a turn whose input went is counted once, whatever its end; one refused before input is not a turn
        try {
          // Resolve a model alias only against this runtime's already observed catalog. Never probe here.
          const model = (action.config ?? s.config).model;
          const matches = model ? this.catalogs.get(s.provider)?.rows?.filter(r => namesRow(model, r)) : undefined;
          this.deps.tokens?.finish({
            actionId: action.id, sessionId: s.id, runtime: s.provider, discard: !inputSent,
            localRuntime: s.provider === 'local' ? localRuntimeOf(action.config ?? s.config) : undefined,
            model: matches?.length === 1 ? matches[0]!.id : model, agentId: s.agentId, projectId: s.projectId,
            nativeId: s.binding.nativeId, nativeTurnId: action.nativeTurnId, startedAt: Date.parse(action.createdAt),
            swarm: action.messageOrigin === 'swarm', ...action.scope,
          });
        } catch { /* counting never affects a turn */ }
        const work = this.finished(s.id, action.id, result.error ? { ...result, error: safeDiagnostic(result.error) } : result); this.finalizations.add(work);
        void work.finally(() => { this.finalizations.delete(work); this.endDirect(action.id); }).catch(() => undefined);
        return work;
      }).catch(() => { this.endDirect(action.id); /* Persistence failure fences this boot; cleanup retains unconfirmed ownership. */ });
      this.touch(action.id);
      // A forced end: what is left of this generation's job ends with the runtime (runtime-job.ts).
      // The watchdog is the established cleanup policy for a turn past its deadline (no per-session flag exists): ask it to
      // stop, then a verified forced end after the grace period (forceAfterGrace).
      this.armWatchdog(action.id, 2 * 60 * 60_000, () => { runtimeJobs.force(handle.generation); void this.interrupt(s.id, 'the 2-hour watchdog').catch(() => undefined).finally(() => handle.close().catch(() => undefined)); });
    } catch (error) {
      if (warm && !this.handles.has(action.id) && (error as { code?: string }).code === 'WARM_GONE') {
        // package C: the runtime started ahead of this send ended before anything was recorded for the send; what this launch
        // took is given back and the send starts as before (below), once that runtime's custody is settled
        controller.abort(); release?.(); slot?.(); this.deps.operations.managedHistory.capacity.release(action.id); warmFallback = true;
      } else {
      if (error instanceof RuntimeNotStarted) startAttempted = false;
      // no runtime is attached: the checks begun beside its start (beforeInput) stop here
      if (!this.handles.has(action.id)) { controller.abort(); this.beforeTurn.delete(action.id); this.refusals.delete(action.id); }
      if (!this.handles.has(action.id)) { this.deps.turnTools?.registry.endTurn(s.id, action.id); this.endDirect(action.id); this.turnEvidence.delete(action.id); }
      release?.(); slot?.();
      if (!this.handles.has(action.id)) this.deps.operations.managedHistory.capacity.release(action.id);
      // package C: a runtime started ahead of this send that this launch did not attach is ended (its custody put back, or,
      // once this send carries its generation, released as this send's never-submitted runtime)
      if (warm && !this.handles.has(action.id)) void this.retireWarm(warm, 'its send was refused before its input');
      const custody = this.custody.get(s.id);
      if (custody?.actionId === action.id && !startAttempted && !custody.processes.length && !custody.submitted && !this.handles.has(action.id) && !this.faulted && !custody.warm && !custody.openCodeProbe && !warm) this.custody.notSpawned(s.id, action.id);
      const code = (error as { code?: string }).code;
      const cancelled = !startAttempted && (this.closing || ['cancelled'].includes(action.delivery) || code === 'CANCELLED');
      observationWait = !startAttempted && !cancelled && code === 'EVIDENCE_UNAVAILABLE';
      // The pause began while this send was being admitted (before its runtime was reserved): it goes back to waiting,
      // with the reason, exactly as one that had not begun. Nothing was started and nothing is lost.
      parked = !startAttempted && !cancelled && code === 'PAUSED';
      actionLocal = !startAttempted && (cancelled || observationWait || parked || code === 'STALE' || code === 'CONFLICT');
      if (!this.faulted) this.mutate(() => {
        this.stampOn(action);
        if (cancelled) this.markCancelled(action, 'Cancelled before transmission; text retained.');
        else { action.delivery = observationWait || parked ? 'pending' : actionLocal ? 'held' : startAttempted ? 'unknown' : 'failed'; action.stage = observationWait || parked ? 'preparing' : 'terminal'; action.failureCode = code; action.error = parked ? this.pausedNote(this.deps.pause?.holding() ?? 'Lattice Aspect was paused as this was being sent.') : safe((error as Error).message); }
        if (!actionLocal) { s.execution = startAttempted ? 'unknown' : 'failed'; s.activeAction = startAttempted ? action.id : undefined; s.error = action.error; s.connection = 'failed'; if (!this.handles.has(action.id)) s.binding.writer = 'unknown'; }
      });
      else throw error;
      if (['failed', 'unknown', 'held', 'cancelled'].includes(action.delivery)) this.noteAttention(action, action.delivery as 'failed' | 'unknown' | 'held' | 'cancelled', 'launch');
      if (!observationWait && !parked) { this.ackWaiters.get(action.id)?.reject(coded(action.error ?? 'Launch refused', action.failureCode ?? 'PROVIDER_REFUSED')); this.ackWaiters.delete(action.id); }
      if (!actionLocal) this.cancelPending(s.id, 'An earlier launch failed before transmission. Text retained; review and retry deliberately.');
      }
    } finally { this.starting.delete(s.id); this.launching.delete(actionId); if (!this.handles.has(actionId)) this.admission.delete(actionId); }
    if (warmFallback && warm) {
      await this.retireWarm(warm, 'it ended before its send could use it');
      return this.launchIntent(sessionId, actionId, { ...opts, hooks: flight.hooks, admitted: undefined });
    }
    if (parked) {
      // released meanwhile: it starts now; otherwise resumeHeld starts it when the pause is released
      if (flight.hooks) this.queuedHooks.set(actionId, flight.hooks);
      if (!this.closing && !this.deps.pause?.holding()) this.resumeHeld();
      return;
    }
    if (observationWait && !this.closing) {
      // tried again with a growing wait, a bounded number of times (OBSERVATION_RETRY); then held for the owner's Retry
      const retry = { ...OBSERVATION_RETRY, ...this.deps.observationRetry }, seen = this.observationTries.get(actionId), failures = (seen?.failures ?? 0) + 1;
      if (failures <= retry.tries) {
        this.observationTries.set(actionId, { failures, since: seen?.since ?? Date.now() });
        this.observationRetries.set(actionId, setTimeout(() => { this.observationRetries.delete(actionId); void this.launch(sessionId, actionId, { hooks: flight.hooks, queued: true }).catch(() => undefined); }, Math.min(retry.maxMs, retry.firstMs * 2 ** (failures - 1))));
        return;
      }
      this.observationTries.delete(actionId);
      const since = seen?.since ?? Date.now(), took = Math.max(1, Math.round((Date.now() - since) / 1000));
      if (!this.faulted) this.mutate(() => {
        const why = action.error ?? 'no answer';
        action.delivery = 'held'; action.stage = 'terminal'; action.failureCode = 'EVIDENCE_UNAVAILABLE'; action.updatedAt = now();
        action.error = `Lattice Aspect could not look at this repository before the turn: ${failures} tries over ${took} s got no answer (${why}). Nothing was sent. ${retryableHold(action) ? 'Press Retry when the repository can be read.' : 'Restore its text to send it again when the repository can be read.'}`;
      });
      this.noteAttention(action, 'held', 'launch');
      this.ackWaiters.get(action.id)?.reject(coded(action.error ?? 'Repository observation unavailable.', 'EVIDENCE_UNAVAILABLE')); this.ackWaiters.delete(action.id);
      this.queuedHooks.delete(actionId);
      const next = this.state.actions.find(a => a.sessionId === s.id && a.kind === 'send' && a.delivery === 'pending');
      if (next) { const hooks = this.queuedHooks.get(next.id); this.queuedHooks.delete(next.id); await this.launch(s.id, next.id, { hooks, queued: true }); }
      return;
    }
    if (actionLocal && !this.closing) {
      const next = this.state.actions.find(a => a.sessionId === s.id && a.kind === 'send' && a.delivery === 'pending');
      if (next) { const hooks = this.queuedHooks.get(next.id); this.queuedHooks.delete(next.id); await this.launch(s.id, next.id, { hooks, queued: true }); }
    }
  }

  private async finished(id: string, actionId: string, result: Awaited<RuntimeHandle['done']>) {
    // the turn has ended however it ended: the tool bridge reaches nothing of it from here
    this.deps.turnTools?.registry.endTurn(id, actionId);
    const live = this.handles.get(actionId); if (!live) {
      this.turnEvidence.delete(actionId);
      if (this.closing || this.faulted) { this.endDirect(actionId); return; }
      // runtimeExited can release an exactly identified, never-submitted preflight turn before its adapter's done promise
      // resolves. That later failed result is stronger than the stranded "transmitting" label, but only this exact
      // session/action/generation/custody shape proves it is safe to adopt; a replacement or uncertain receipt stays put.
      const session = this.state.sessions.find((s) => s.id === id), action = this.state.actions.find((a) => a.id === actionId), custody = session && this.custody.get(id);
      if (session && action && result.state === 'failed' && releasedBeforeSubmission(session, action, custody)) {
        const error = releasedBeforeSubmissionResultError(action, result);
        this.mutate(() => {
          action.delivery = 'failed'; action.stage = 'terminal'; action.error = error; action.terminalResult = { state: 'failed', error }; action.updatedAt = now();
          session.execution = 'failed'; delete session.activeAction; session.error = error; session.updatedAt = now();
        });
        return;
      }
      this.endDirect(actionId); return;
    }
    clearTimeout(this.watchdogs.get(actionId)); this.watchdogs.delete(actionId); this.watchdogPlans.delete(actionId);
    clearTimeout(this.idleTimers.get(actionId)); this.idleTimers.delete(actionId);
    const s = this.get(id), action = this.state.actions.find((a) => a.id === actionId)!;
    // Opening a Hermes session can replace its model list, including when it refuses a withdrawn choice.
    if (s.provider === 'local' && localRuntimeOf(action.config ?? s.config) === 'hermes') this.forgetCatalog('local');
    // a check before input that refused this turn (beforeInput): recorded below as it was recorded before the start
    const refusal = this.refusals.get(actionId); this.refusals.delete(actionId);
    if (refusal?.kind !== 'again') this.withdrawnDirect.delete(actionId);
    const beforeTurn = this.beforeTurn.get(actionId); this.beforeTurn.delete(actionId);
    if (refusal) result = { state: 'failed', error: refusal.message };
    if (action.delivery === 'cancelled' && !this.custody.get(id)?.submitted) result = { state: 'failed', error: action.error };
    this.timing.mark(actionId, 'ended');
    // the project evidence still being worked out, and the edits that only ever started, recorded before the turn's end
    const turnEvidence = this.turnEvidence.get(actionId); this.turnEvidence.delete(actionId);
    // awaited only when something is still being worked out, so a turn with nothing pending ends exactly as before
    if (turnEvidence && !refusal && turnEvidence.busy) { try { await turnEvidence.settle(); } catch { /* evidence never holds a turn's end */ } }
    else void turnEvidence?.settle(0).catch(() => undefined);
    // the runtime's own word on how its turn ended, known from here on: everything below is this service's recording of it
    this.reported.set(actionId, result.state);
    // a look before input still waiting (beforeSubmit) ends now, and leaves what is recorded here alone
    this.admission.get(actionId)?.abort();
    // From here until the end of the finally below, a runtime that exits keeps its slot and writer lock (releaseRecovered);
    // the finally lets them go however it ends, a failed write included (M8/M5: an exit always lets them go).
    let settle!: () => void;
    const done = new Promise<void>(resolve => { settle = resolve; });
    this.finishing.set(actionId, { sessionId: s.id, cwd: s.cwd, write: (action.config ?? s.config).policy === 'workspace', done, settle });
    try {
    // Independent ledgers can fail separately. A custody write error never erases a known turn result.
    const noInput = result.inputNotSubmitted === true && result.state === 'interrupted'
      && stoppedBeforeClaudeInput(s, action, this.custody.get(id), this.state.actions);
    const terminal = { state: result.state, ...(result.error ? { error: safe(result.error) } : {}), ...(noInput ? { inputNotSubmitted: true as const } : {}) };
    try { this.custody.outcome(s.id, actionId, terminal); } catch { /* keep custody held; record the result through the operational authority below */ }
    if (this.faulted) throw coded('Persistence failed; runtime outcome remains unknown until restart/reconciliation.', 'UNKNOWN');
    // the turn's stage times, one line a person can read, in its own activity (the record keeps them on the action)
    const line = timingLine(this.timing.get(actionId));
    if (line) { try { this.event(s, action, { kind: 'diagnostic', text: line, detail: { timing: this.timing.get(actionId) } }); } catch { /* the turn's recording goes on either way */ } }
    await this.flush();
    // The runtime is closed after its result is recorded, as Herdr H1 decided (2026-11-11): send speed (2026-11-12) left
    // that order as it is (a close beside the "after" look would save a queued message at most the close's own time).
    if (refusal) {
      // nothing was submitted, so nothing changed for an "after" look to find, and no limit or reply to record
      this.recordRefusal(s, action, refusal, beforeTurn);
      if (refusal.kind !== 'paused') { this.ackWaiters.get(actionId)?.reject(coded(refusal.message, refusal.code)); this.ackWaiters.delete(actionId); }
    } else {
    const after = await repositoryEvidence(s.cwd);
    if (this.faulted || this.get(id).binding.generation !== action.generation || this.get(id).activeAction !== actionId) throw coded('The completed runtime no longer owns operational authority; custody retains its known result.', 'STALE');
    // Some adapters do not report item completion. Finish each still-unmarked retained item once at turn end.
    const items = new Set(this.state.events.filter(e => e.actionId === actionId && e.kind === 'text' && e.text.trim()).map(e => e.itemId));
    for (const item of items) this.completeMessage(s, action, item);
    await this.flush();
    // a limit, recognised only from what the runtime reported and the account's usage reading (shared/limits.ts); a
    // failure that is not recognised stays the failure it is, and recognising never changes the turn's own outcome
    // a send cancelled before it was submitted is the owner's stop, never a limit; so is a turn a Stop asked to end (his
    // own, or one he let an Orchestrator or a room make) or the pause he pressed, before input was sent or after. The
    // watchdog's and the idle limit's stops are still read: a turn stuck at a limit may be what they ended
    const ownerStopped = this.stopAsked.get(actionId) === 'Stop' || this.cooperativeOnly.has(actionId);
    const limit = action.delivery === 'cancelled' || ownerStopped ? undefined : this.recognise(s, result);
    this.mutate(() => {
      s.execution = result.state; s.connection = 'disconnected'; s.activeAction = result.state === 'unknown' ? action.id : undefined; s.updatedAt = now(); s.error = result.error ? safe(result.error) : undefined;
      if (noInput && stoppedBeforeClaudeInput(s, action, this.custody.get(id), this.state.actions)) {
        action.delivery = 'cancelled';
        s.binding.nativeIdentityRequired = false;
      } else if (action.delivery === 'transmitting') action.delivery = result.state === 'failed' ? 'failed' : 'unknown';
      if (action.evidence) action.evidence.after = after;
      if (action.delivery !== 'held') action.error = s.error;
      action.stage = 'terminal'; action.updatedAt = now(); this.stampOn(action);
      action.terminalResult = terminal;
      if (limit) action.limit = limit;
      for (const request of this.state.requests.filter((r) => r.actionId === actionId && ['pending', 'responding', 'sent'].includes(r.state))) request.state = request.state === 'pending' ? 'cancelled' : 'unknown';
    });
    if (result.state !== 'finished') this.noteAttention(action, result.state === 'interrupted' ? 'cancelled' : result.state, 'turn');
    Object.assign(live.turn, { state: result.state === 'finished' ? 'done' : result.state === 'interrupted' ? 'stopped' : 'failed', error: s.error, endedAt: now(), resultText: this.state.events.filter((e) => e.actionId === actionId && e.kind === 'text').map((e) => e.text).join('').slice(-8000), transport: { outcome: action.delivery === 'acknowledged' ? 'acknowledged' : action.delivery === 'failed' ? 'refused' : 'unknown' } });
    this.ackWaiters.get(actionId)?.reject(coded(s.error ?? 'Native acknowledgement was not observed.', action.failureCode ?? (action.delivery === 'failed' ? 'PROVIDER_REFUSED' : 'UNKNOWN'))); this.ackWaiters.delete(actionId);
    live.hooks?.onExit?.(live.turn);
    try { this.turnEnded?.(s, action, live.turn); } catch { /* a notification never changes a turn's outcome */ }
    }
    } catch (error) {
      this.ackWaiters.get(actionId)?.reject(coded(safe((error as Error).message), 'UNKNOWN')); this.ackWaiters.delete(actionId);
    }
    finally {
      try {
      this.admission.delete(actionId);
      try { await live.handle.close(); this.runtimeExited(s.id, actionId); }
      catch (error) {
        // Stop's promise still holds once the runtime has reported its result (H1): if a Stop asked, a runtime that did not
        // exit within its transport's bounded wait is ended now, as Quit ends one, after the recording above (forceAfterClose)
        const forced = await this.forceAfterClose(s.id, actionId, live, safe((error as Error).message));
        if (!forced.ended) {
          // A failed close never releases custody. A later actual exit can release it, without resolving delivery.
          void live.handle.exited?.then(() => { this.runtimeExited(s.id, actionId); }).catch(() => undefined);
          try { this.custody.cleanupPending(s.id, actionId, forced.detail ?? `The app couldn’t confirm that the AI tool closed: ${safe((error as Error).message)}`, live.handle.tree?.()); } catch { /* durable reservation remains; late actual exit retries custody persistence */ }
          if (live.handle.tree?.()?.job === 'attached') this.scheduleCleanupRetry(s.id, actionId);
          if (!this.faulted) this.mutate(() => { s.error = `Reply: ${s.execution}. The app couldn’t confirm that the AI tool closed: ${safe((error as Error).message)}`; });
        }
      }
      for (const request of this.state.requests.filter((r) => r.actionId === actionId)) this.controls.delete(request.id);
      // the turn has ended and its runtime was asked to close: what it changed in the vault is compared and listed now
      this.endDirect(actionId);
      } finally {
        // the recording is done or has failed, the "after" evidence included: a runtime that exited meanwhile lets its slot
        // and lock go now, whatever threw above (second check of 2026-11-11: a failed write of the cleanup failure left them
        // held for good once the runtime exited, M8/M5)
        const ending = this.finishing.get(actionId); this.finishing.delete(actionId);
        const held = this.heldReleases.get(actionId); if (held) { this.heldReleases.delete(actionId); held(); }
        // a send waiting for this folder (endingRelease) looks again now: released, or still held and refused as before
        ending?.settle();
      }
    }
    if (refusal?.kind !== 'again' && refusal?.kind !== 'paused') this.timing.drop(actionId);
    const unresolved = s.execution === 'unknown' || !!this.unresolvedV3Unknown(s) || this.custody.get(id) && !['released', 'attested'].includes(this.custody.get(id)!.state);
    if (unresolved) { this.cancelPending(s.id, 'The preceding execution or process custody remains unresolved. This message was not transmitted; text retained for review.'); return; }
    if (this.closing) return;
    // a model or reasoning level picked during the reply is taken on now, before anything that waited behind it
    this.takeNextModel(s.id);
    // a refusal before input continues as the same refusal before the start did (launchIntent's catch): a failure cancels the
    // messages queued behind it; a hold or a cancel lets the next one start; a copy of the notes that could not be taken
    // starts this send again, now without direct writes; a pause returns the send to the held queue until release (J4)
    if (refusal?.kind === 'paused') {
      if (live.hooks) this.queuedHooks.set(actionId, live.hooks);
      if (!this.closing && !this.deps.pause?.holding()) this.resumeHeld();
      return;
    }
    if (refusal?.kind === 'again') { void this.launch(s.id, actionId, { hooks: live.hooks, queued: true }).catch(() => undefined); return; }
    if (refusal?.kind === 'failed') { this.cancelPending(s.id, 'An earlier launch failed before transmission. Text retained; review and retry deliberately.'); return; }
    const next = this.state.actions.find((a) => a.sessionId === s.id && a.kind === 'send' && a.delivery === 'pending');
    if (!next) return;
    const hooks = this.queuedHooks.get(next.id);
    // A launch of this conversation already in flight (C1): that launch takes the queue from here, as its own turn's end or
    // its own refusal does. When it is a launch of this very send, the hooks queued for it go to it, if it has none.
    if (this.starting.has(s.id)) { const flight = this.launching.get(next.id); if (flight) { this.queuedHooks.delete(next.id); flight.hooks ??= hooks; } return; }
    this.queuedHooks.delete(next.id); await this.launch(s.id, next.id, { hooks, queued: true });
  }
  /**
   * A turn refused by a check before its input (beforeInput), recorded as that refusal was recorded when the check ran
   * before the start (launchIntent's catch): a failure marks the conversation failed with the reason; a hold or a cancel
   * leaves the conversation as it was before the turn; again puts the send back in its queue to start once more. Its
   * runtime was ended with nothing sent, and its custody is released as never submitted when its exit is observed.
   * A hold the owner already answered with Retry while that runtime was being closed (retryHeld) stays answered: the send
   * stays in its queue and starts once the runtime has closed (finished).
   */
  private recordRefusal(s: ManagedSession, action: ManagedAction, refusal: InputRefusal, before?: Pick<ManagedSession, 'execution' | 'connection' | 'error' | 'outcome'>) {
    if (this.faulted || this.deps.operations.readOnly) return;
    if (s.binding.generation !== action.generation || s.activeAction !== action.id) throw coded('The refused runtime no longer owns operational authority; custody retains its known result.', 'STALE');
    const retried = refusal.kind === 'held' && action.delivery === 'pending';
    this.mutate(() => {
      if (!retried) this.stampOn(action);
      if (refusal.kind === 'cancelled') { if (action.delivery !== 'cancelled') this.markCancelled(action, 'Cancelled before transmission; text retained.'); }
      else if (refusal.kind === 'again') { action.delivery = 'pending'; action.stage = 'preparing'; action.failureCode = undefined; action.error = undefined; action.updatedAt = now(); }
      else if (refusal.kind === 'paused') { action.delivery = 'pending'; action.stage = 'preparing'; action.failureCode = 'PAUSED'; action.error = refusal.message; action.updatedAt = now(); }
      else if (!retried) { action.delivery = refusal.kind; action.stage = 'terminal'; action.failureCode = refusal.code; action.error = refusal.message; if (refusal.evidence) action.refusedBeforeInput = true; action.updatedAt = now(); }
      for (const request of this.state.requests.filter((r) => r.actionId === action.id && ['pending', 'responding', 'sent'].includes(r.state))) request.state = request.state === 'pending' ? 'cancelled' : 'unknown';
      s.activeAction = undefined; s.updatedAt = now();
      if (refusal.kind === 'failed') { s.execution = 'failed'; s.error = refusal.message; s.connection = 'failed'; }
      else { s.execution = before?.execution ?? 'idle'; s.connection = before?.connection ?? 'disconnected'; s.error = before?.error; if (before) s.outcome = before.outcome; }
    });
    if (refusal.kind !== 'again' && refusal.kind !== 'paused' && !retried) this.noteAttention(action, refusal.kind, 'launch');
  }

  private registerRequest(s: ManagedSession, action: ManagedAction, control: RuntimeControl, opts?: { readonly reopenOnReattach?: boolean }) {
    if ([control.id, control.nativeTurnId, control.itemId, ...control.questions.map(q => q.id)].some(id => typeof id !== 'string' || !id || id.length > 512) || control.questions.length > 32 || control.questions.some(q => q.options.length > 32)) { void control.respond({ decision: 'cancel' }).catch(() => undefined); throw coded('Provider control identity or question count exceeds the supported bound; no permission granted.', 'UNAVAILABLE'); }
    if (this.state.requests.filter(r => this.requestActive(r)).length >= LIMITS.requests) { void control.respond({ decision: 'cancel' }).catch(() => undefined); throw coded('Active request capacity reached; runtime request refused without granting access.', 'UNAVAILABLE'); }
    const generation = action.generation ?? s.binding.generation ?? this.boot;
    if (this.state.requests.length >= 800) { void control.respond({ decision: 'cancel' }).catch(() => undefined); throw coded('Request retention is full while archival is unavailable. This new request was refused; existing safety controls remain available.', 'UNAVAILABLE'); }
    const digest = sha256(canonical(control.args));
    const prior = this.state.requests.find((r) => r.actionId === action.id && r.nativeId === control.id);
    if (prior) {
      if (prior.argsDigest !== digest) throw coded('The AI tool sent different details for a request it already made.', 'CONFLICT');
      // Fault #1: Re-open pre-restart pending/unknown approvals still live in the runtime host with a fresh boot
      // binding, never auto-answering them.
      if (opts?.reopenOnReattach && (prior.state === 'expired' || prior.state === 'unknown' || (prior.state === 'pending' && !this.controls.has(prior.id)))) {
        this.mutate(() => {
          prior.state = 'pending';
          prior.generation = generation;
          prior.policyVersion = s.configVersion;
          delete prior.response;
          delete prior.receipt;
          prior.binding = '';
          prior.binding = sha256(canonical({ ...prior, boot: this.boot }));
          s.execution = control.kind === 'input' ? 'awaiting-input' : 'awaiting-approval';
        });
        this.noteAttention(action, control.kind === 'input' ? 'awaiting_input' : 'awaiting_approval', prior.id);
        this.controls.set(prior.id, control);
        this.holdClocks(action.id);
      }
      return;
    }
    const request: PendingRequest = { id: randomUUID(), sessionId: s.id, actionId: action.id, nativeId: control.id, nativeTurnId: control.nativeTurnId, itemId: control.itemId, generation, argsDigest: digest, policyVersion: s.configVersion, binding: '', kind: control.kind, title: safe(control.title), detail: safe(control.detail), ...(control.parts ? { parts: requestParts(control.parts) } : {}), scope: safe(control.scope), questions: control.questions.map((q) => ({ ...q, question: safe(q.question), options: q.options.map(safe) })), decisions: control.decisions, state: 'pending', createdAt: now() };
    request.binding = sha256(canonical({ ...request, boot: this.boot }));
    this.mutate(() => { this.trim(); this.state.requests.push(request); s.execution = control.kind === 'input' ? 'awaiting-input' : 'awaiting-approval'; });
    this.noteAttention(action, control.kind === 'input' ? 'awaiting_input' : 'awaiting_approval', request.id);
    this.controls.set(request.id, control);
    // no time limit of the app's own (the owner, 2026-11-25): a request waits until it is answered, cancelled, or its turn ends; while it waits, the turn's idle limit
    // and watchdog are held, so neither ends a turn that is only waiting on the person
    this.holdClocks(action.id);
  }

  /** Whether a turn waits on the person: a request of it still pending with its runtime's control. */
  private waitingOnPerson(actionId: string) { return this.state.requests.some((r) => r.actionId === actionId && r.state === 'pending' && this.controls.has(r.id)); }
  /**
   * Starts (or starts again) a turn's watchdog for `ms`; held at once when the turn already waits on the person (review F3,
   * 2026-11-26): a request recorded before the watchdog was first armed (a runtime that raises one while its start is still
   * returning) found no watchdog to hold, so the check is made here too, at every arming, not only when a request arrives.
   */
  private armWatchdog(actionId: string, ms: number, fire: () => void) {
    clearTimeout(this.watchdogs.get(actionId));
    this.watchdogPlans.set(actionId, { due: Date.now() + ms, fire });
    this.watchdogs.set(actionId, setTimeout(fire, ms));
    if (this.waitingOnPerson(actionId)) this.holdClocks(actionId);
  }
  /** While a turn waits on the person: no idle limit, and its watchdog stopped with the time it had left kept. */
  private holdClocks(actionId: string) {
    clearTimeout(this.idleTimers.get(actionId)); this.idleTimers.delete(actionId);
    const plan = this.watchdogPlans.get(actionId);
    if (plan && plan.left === undefined) { clearTimeout(this.watchdogs.get(actionId)); this.watchdogs.delete(actionId); plan.left = Math.max(0, plan.due - Date.now()); }
  }
  /** Once a turn no longer waits on the person: its watchdog goes on with the time it had left, and its idle limit starts again. */
  private resumeClocks(actionId: string) {
    if (this.waitingOnPerson(actionId)) return;
    const plan = this.watchdogPlans.get(actionId);
    if (plan?.left !== undefined && this.handles.has(actionId)) this.armWatchdog(actionId, plan.left, plan.fire);
    this.touch(actionId);
  }
  private resolveRequest(nativeId: string, sessionId: string, actionId: string, receipt: string) {
    const r = [...this.state.requests].reverse().find((item) => item.nativeId === nativeId && item.sessionId === sessionId && item.actionId === actionId && ['pending', 'responding', 'sent'].includes(item.state));
    if (!r) return;
    this.mutate(() => { r.state = 'resolved'; r.receipt = safe(receipt); const answer = [...this.state.actions].reverse().find((a) => a.key === `answer:${r.id}`); if (answer) { answer.delivery = 'acknowledged'; answer.updatedAt = now(); } const s = this.get(sessionId); if (!this.state.requests.some((item) => item.sessionId === sessionId && ['pending', 'responding', 'sent'].includes(item.state))) s.execution = 'running'; });
    this.controls.delete(r.id);
    this.resumeClocks(actionId);
  }
  async answer(id: string, binding: string, answer: RuntimeAnswer) {
    const restrictive = ['deny', 'cancel'].includes(answer.decision);
    if (!restrictive) this.assertOpen();
    const r = this.state.requests.find((item) => item.id === id); if (!r) throw coded('Request not found.', 'NOT_FOUND');
    if (!restrictive) this.assertIdentity(r.sessionId);
    const s = this.get(r.sessionId), live = this.handles.get(r.actionId), control = this.controls.get(id);
    // no deadline of the app's own (2026-11-25): an answer hours later is taken while the request is pending and still bound
    if (r.state !== 'pending' || r.binding !== binding || r.policyVersion !== s.configVersion || r.generation !== live?.handle.generation || !control || control.signal?.aborted) throw coded('This request is out of date, already answered or no longer connected.', 'STALE');
    if (!r.decisions.includes(answer.decision)) throw coded('The AI tool doesn’t offer that choice for this request.', 'BAD_REQUEST');
    if (answer.decision === 'answer') for (const question of r.questions) if (!question.optional && !answer.answers?.[question.id]?.length) throw coded('Answer every requested question.', 'BAD_REQUEST');
    const action: ManagedAction = { id: randomUUID(), key: `answer:${id}`, digest: sha256(canonical(answer)), sessionId: s.id, kind: 'answer', delivery: 'transmitting', generation: r.generation, createdAt: now(), updatedAt: now() };
    // Requests reserve bounded response capacity independently of the new-send limit.
    try { this.mutate(() => { r.state = 'responding'; r.response = { decision: answer.decision, ...(answer.answers ? { answers: Object.fromEntries(r.questions.map((q) => [q.id, (answer.answers?.[q.id] ?? []).map(safe)])) } : {}) }; this.trim(); this.state.actions.push(action); }); }
    catch (error) { if (!restrictive) throw error; try { await control.respond(answer); } catch { /* shutdown/close also attempts restrictive cleanup */ } throw coded('Storage failed. Restrictive response/owned cleanup was attempted, but no durable acknowledgement can be claimed.', 'UNKNOWN'); }
    try {
      const receipt = await control.respond(answer);
      this.mutate(() => { if (r.state === 'responding') r.state = receipt; action.delivery = r.state === 'resolved' ? 'acknowledged' : 'unknown'; action.updatedAt = now(); });
    } catch (error) { this.mutate(() => { r.state = 'unknown'; r.receipt = safe((error as Error).message); action.delivery = 'unknown'; }); }
    this.resumeClocks(r.actionId);
    return r;
  }

  private cancelPending(sessionId: string, reason: string) {
    const pending = this.state.actions.filter(a => a.sessionId === sessionId && a.delivery === 'pending');
    if (!pending.length) return;
    this.mutate(() => { for (const a of pending) this.markCancelled(a, reason); });
    for (const a of pending) { this.admission.get(a.id)?.abort(); this.ackWaiters.get(a.id)?.reject(coded(reason, 'CANCELLED')); this.ackWaiters.delete(a.id); this.queuedHooks.delete(a.id); }
  }
  private markCancelled(a: ManagedAction, reason: string) {
    a.delivery = 'cancelled'; a.stage = 'terminal'; a.failureCode = 'CANCELLED'; a.error = reason; a.updatedAt = now();
    const dispatch = a.dispatchId ? this.deps.operations.get(a.dispatchId) : undefined;
    if (dispatch && ['pending-approval', 'approved', 'dispatching', 'held', 'delivery-unknown'].includes(dispatch.state)) transition(dispatch, 'cancelled', { stateReason: reason, queue: undefined });
  }
  cancelDispatch(dispatchId: string) { const a = this.state.actions.find(a => a.dispatchId === dispatchId && a.kind === 'send'); if (!a) throw coded('No exact queued managed action exists; submission cannot be recalled.', 'CONFLICT'); return this.cancel(a.id); }
  private canCancel(a: ManagedAction) {
    const custody = this.custody.get(a.sessionId);
    return a.kind === 'send' && (a.delivery === 'pending' || a.delivery === 'transmitting' && custody?.actionId === a.id && custody.generation === a.generation && !custody.submitted);
  }
  canCancelDispatch(dispatchId: string) { return this.state.actions.some(a => a.dispatchId === dispatchId && this.canCancel(a)); }
  cancel(actionId: string) {
    const a = this.state.actions.find((item) => item.id === actionId);
    if (a?.delivery === 'cancelled') return a;
    if (!a || !this.canCancel(a)) throw coded('Input may already have been submitted; use Interrupt or delivery recovery.', 'CONFLICT');
    this.mutate(() => this.markCancelled(a, 'Cancelled before transmission; text retained.'));
    this.admission.get(a.id)?.abort(); this.ackWaiters.get(a.id)?.reject(coded('Queued delivery cancelled before transmission.', 'CANCELLED')); this.ackWaiters.delete(a.id); this.queuedHooks.delete(a.id);
    clearTimeout(this.observationRetries.get(a.id)); this.observationRetries.delete(a.id); this.observationTries.delete(a.id);
    const live = this.handles.get(a.id); if (live) void live.handle.close().catch(() => undefined);
    else if (!this.starting.has(a.sessionId) && !this.closing && !this.attached(a.sessionId) && !this.finishingTurn(a.sessionId)) { const next = this.state.actions.find(x => x.sessionId === a.sessionId && x.kind === 'send' && x.delivery === 'pending'); if (next) { const hooks = this.queuedHooks.get(next.id); this.queuedHooks.delete(next.id); void this.launch(a.sessionId, next.id, { hooks, queued: true }).catch(() => undefined); } }
    return a;
  }
  /**
   * The owner's Retry for one of his own sends held because its repository could not be looked at before the turn
   * (OBSERVATION_RETRY ran out): back in its agent's queue, with its tries counted afresh. Nothing was transmitted while it
   * was held. The outbox's, a room's, Aura's or an Orchestrator's send is not retried here (retryableHold), since what
   * waited for its reply no longer does: its text is restored and sent again instead; nor one whose text was restored or
   * that a newer send of the same text replaced, so it cannot go out twice. The conversation must take a send as send()
   * requires (sendRefusal) and have room in its queue.
   */
  retryHeld(actionId: string) {
    this.assertOpen();
    const a = this.state.actions.find((x) => x.id === actionId);
    if (!a || !retryableHold(a, this.state.actions)) throw coded('Only your own message held because its repository could not be looked at, and not restored or sent again since, can be retried here. Restore its text to send it again.', 'CONFLICT');
    const s = this.get(a.sessionId);
    const refused = this.sendRefusal(s); if (refused) throw refused;
    if (this.state.actions.filter(x => x.sessionId === s.id && x.delivery === 'pending').length >= LIMITS.queue) throw coded('Too many messages are waiting in this conversation. Let one go through or cancel one first.', 'UNAVAILABLE');
    this.observationTries.delete(a.id);
    // its stage times begin again with this attempt (the earlier attempt's line stays in its activity)
    this.timing.drop(a.id);
    this.mutate(() => { a.delivery = 'pending'; a.stage = 'preparing'; a.failureCode = undefined; a.error = undefined; a.refusedBeforeInput = undefined; a.timing = undefined; a.updatedAt = now(); });
    if (!this.starting.has(s.id) && !this.closing && !this.attached(s.id) && !this.finishingTurn(s.id) && !ACTIVE.has(s.execution)) void this.launch(s.id, a.id, { queued: true }).catch(() => undefined);
    return a;
  }
  /** Restoring a held send's text into the draft retires its Retry (review of 2026-11-11): the text now lives in the draft,
   * and Retry and Send would both send it. Only a send Retry could still take is marked; nothing else changes. */
  retireHold(actionId: string) {
    const a = this.state.actions.find((x) => x.id === actionId);
    if (!a || !retryableHold(a) || this.faulted || this.deps.operations.readOnly) return;
    this.mutate(() => { a.restoredAt = now(); a.updatedAt = now(); });
  }
  /**
   * by: who asked (Stop, or the watchdog or idle limit after its deadline); it names a forced end in custody.
   * cooperative (the pause's cancel level, upgrade plan 1.2): only the request to stop. Nothing is ended by it: the
   * runtime's job is not marked for a forced exit and no grace period starts. A later Stop of the same turn does both.
   */
  async interrupt(id: string, by = 'Stop', opts: { cooperative?: boolean } = {}) {
    const s = this.get(id), live = s.activeAction ? this.handles.get(s.activeAction) : undefined;
    if (!live || !ACTIVE.has(s.execution)) throw coded(`${NO_REPLY_RUNNING} For one left over from earlier, check Unfinished programs.`, 'CONFLICT');
    // A runtime with no interrupt of its own is stopped only by ending its process, which a cooperative request never does.
    if (opts.cooperative && live.handle.cooperativeStop === false) throw coded('This runtime cannot be interrupted mid-step: stopping it ends its process, which only a Stop or a confirmed forced end does. Nothing was stopped.', 'UNSUPPORTED');
    // Its runtime already reported that the turn finished, and the turn is being closed: a Stop now would end what that
    // turn left running (a dev server it started), which a normal finish never does (review of 2026-11-11).
    if (this.finishedTurn(s.activeAction!)) throw coded('Its reply has already finished, and the AI tool is closing. Nothing was stopped, and anything it left running keeps running.', 'CONFLICT');
    const escalate = !opts.cooperative;
    // The V3 default is cooperative. An explicit Stop on a turn with no such capability must
    // ask for its owned process to end. Pause never escalates, even after a reattachment.
    const how = opts.cooperative ? { cooperative: true } : live.handle.cooperativeStop === false ? { cooperative: false } : undefined;
    // Stop is a forced end (Herdr H1, 2026-11-06): once the runtime exits, everything left in this generation's job ends
    // too (tool shells, MCP servers, dev servers this turn started). A runtime that cannot be interrupted ends its whole
    // job at once (owned-process.ts end()). A normal finish never ends anything it left running.
    if (escalate) {
      runtimeJobs.force(live.handle.generation);
      this.deps.providerBrokerJobs?.()?.force(live.handle.generation);
      this.stopAsked.set(s.activeAction!, by);
    }
    // a look before input still waiting for its next try ends now: nothing is submitted after a request to stop
    this.admission.get(s.activeAction!)?.abort();
    const action: ManagedAction = { id: randomUUID(), key: `interrupt:${s.activeAction}`, digest: s.activeAction!, sessionId: id, kind: 'interrupt', delivery: 'transmitting', generation: live.handle.generation, createdAt: now(), updatedAt: now() };
    const prior = this.state.actions.find((a) => a.key === action.key);
    if (prior) {
      // asked before the cooperative way only: this Stop starts the grace period that request did not
      if (escalate && this.cooperativeOnly.delete(action.digest)) void this.forceAfterGrace(id, action.digest, by);
      return prior;
    }
    if (!escalate) this.cooperativeOnly.add(action.digest);
    try { this.mutate(() => { this.state.actions.push(action); s.execution = 'interrupt-requested'; for (const a of this.state.actions) if (a.sessionId === id && a.delivery === 'pending') { a.delivery = 'cancelled'; a.error = 'Cancelled by interruption before transmission; text retained.'; } }); }
    catch { try { await live.handle.interrupt(how); } catch { /* close is also requested by the durability fence */ } throw coded('Storage failed. Interrupt/owned cleanup was attempted; durable acknowledgement and final exit remain unconfirmed.', 'UNKNOWN'); }
    for (const a of this.state.actions) if (a.sessionId === id && a.delivery === 'cancelled') { this.ackWaiters.get(a.id)?.reject(coded('Queued delivery cancelled by interruption.', 'PROVIDER_REFUSED')); this.ackWaiters.delete(a.id); this.queuedHooks.delete(a.id); }
    try { const receipt = await live.handle.interrupt(how); this.mutate(() => { action.delivery = 'acknowledged'; action.error = receipt; }); }
    catch (error) { this.mutate(() => { action.delivery = 'unknown'; action.error = safe((error as Error).message); }); }
    // the owner, 2026-11-06: after a bounded graceful-exit period, an explicit Stop may end the runtime by force, provided its
    // exact identity and job ownership are verified. Not awaited: Stop answers at once.
    if (escalate) void this.forceAfterGrace(id, action.digest, by);
    return action;
  }
  private forcedEndGraceMs() { return this.deps.forcedEndGraceMs ?? FORCED_END_GRACE_MS; }
  /** Its runtime reported that its turn finished, or this service has recorded so: a finished turn is never ended by force.
   * The runtime's word counts from the moment it arrives, never only once the recording of it is done. */
  private finishedTurn(actionId: string) { return this.reported.get(actionId) === 'finished' || this.state.actions.find(a => a.id === actionId)?.terminalResult?.state === 'finished'; }
  /**
   * Why a runtime cannot be ended by force, or undefined when it can: the one rule behind every forced end here (after
   * the grace period, and the pause's force level). Its job must be attached (the broker verified the exact executable
   * and that this service is the parent), its exact identity recorded for this generation before input, and its handle
   * must offer an owned end. Nothing here reopens a numeric PID.
   */
  private ownershipProblem(id: string, actionId: string, handle: RuntimeHandle): string | undefined {
    // read at this one instant, on purpose (third review of the spawn package): while a new starter is taking a runtime back
    // (a second or two) its job reads unavailable, so a forced end asked then is refused and left for explicit resolution, and
    // one whose job no starter holds is never ended by identity here (custody End still ends it by its exact identity)
    const record = this.custody.get(id), tree = handle.tree?.();
    return tree?.job !== 'attached' ? (tree?.job === 'unavailable' ? 'Windows couldn’t group its programs together' : 'it doesn’t report which programs are its own')
      : !(record?.actionId === actionId && record.generation === handle.generation && record.processes.length) ? 'the app didn’t note which program it was'
      : !handle.endOwned ? 'the app has no safe way to stop it' : undefined;
  }
  /**
   * the owner, 2026-11-06 (Herdr H1): "On explicit Stop or Quit, allow forced termination after a bounded graceful-exit
   * period, provided the exact runtime and job ownership are verified. For the watchdog, allow forced termination only
   * when a runtime is conclusively owned, its termination deadline has expired, and the established policy authorizes
   * cleanup. Never terminate unrelated processes, shared services, or unidentified descendants. If ownership is uncertain,
   * retain the unresolved state and report it. Normal successful completion must never trigger forced termination."
   * So: wait the grace period for the runtime to exit; if it has not, end this generation's whole job only when the job
   * is attached (the broker verified the exact executable and that this service is the parent) and the exact identity
   * was recorded before input. Otherwise end nothing and keep custody unresolved, saying why. A turn that finished
   * successfully is never forced.
   *
   * Whether the runtime stopped within the grace period is the runtime's to say: its result arriving (done) or its exit.
   * Never how long this service's own recording of that result takes: finished() records it (custody, history, the
   * repository's evidence in the evidence worker, the state) and only then closes the runtime, and Codex's app server stays
   * up between turns and exits only when closed (Claude, Grok, Hermes, Cursor and agy close themselves on their result). On
   * a busy PC that recording alone outlasted the grace, and a runtime that had stopped at once was ended by force, its
   * custody saying it "had not exited" (2026-11-11). Once its result is in, what is left is closing it, and Stop's promise
   * still holds there: finished() closes it with the transport's own bounded wait, and a runtime that then does not exit is
   * ended as Quit ends one (forceAfterClose), never while its result is being recorded. A rejection of either promise is
   * evidence of nothing and ends no wait early.
   */
  private async forceAfterGrace(id: string, actionId: string, why: string): Promise<void> {
    const live = this.handles.get(actionId), exited = live?.handle.exited; if (!live || !exited) return;
    const handle = live.handle, grace = this.forcedEndGraceMs(), never = new Promise<never>(() => undefined);
    let timer: NodeJS.Timeout | undefined;
    const answer = await Promise.race([exited.then(() => 'exited' as const, () => never), handle.done.then(() => 'result' as const, () => never), new Promise<'grace'>(resolve => { timer = setTimeout(() => resolve('grace'), grace); timer.unref?.(); })]);
    clearTimeout(timer);
    if (answer !== 'grace' || this.handles.get(actionId) !== live || this.faulted || this.closing) return; // Quit decides for itself (forceOnQuit)
    if (this.finishedTurn(actionId)) return;
    const record = this.custody.get(id), tree = handle.tree?.();
    const why2 = this.ownershipProblem(id, actionId, handle);
    if (why2) {
      try { if (record?.actionId === actionId && !['released', 'attested'].includes(record.state)) this.custody.cleanupPending(id, actionId, `${why} asked this AI tool to stop, and it was still running ${spoken(grace)} later. The app couldn’t confirm it’s the program it started (${why2}), so it didn’t force it to stop. Check it, then confirm it has stopped.`, tree); } catch { /* persistence failure fences this boot */ }
      return;
    }
    this.forcedAfterGrace.set(actionId, { by: why, how: 'grace' });
    runtimeJobs.force(handle.generation);
    await handle.endOwned!().catch(() => undefined);
  }
  /**
   * Stop's forced end for a runtime whose turn ended within the grace period (its own result, or one its adapter made up:
   * a broken stream, a cancel before input) and that then did not exit within its
   * transport's own bounded wait after finished() closed it (review of 2026-11-11: the race fix had dropped it). Called
   * by finished() only after that close failed, so never while the result is being recorded; only for a turn a Stop, the
   * watchdog or the idle limit asked to stop (stopAsked), never for a finished turn, never while the service is sealed or
   * closing (Quit decides for itself), and only when its ownership is verified (ownershipProblem), as Quit's forced end.
   * ended: it exited after the forced end (its exit already recorded by the hook launch() set on `exited`). detail: for the
   * custody record when a Stop asked and the runtime was not seen to end: why nothing was ended (its ownership not
   * verified), that a forced end was attempted and not confirmed (with its error), or that its exit was not seen in time.
   */
  private async forceAfterClose(id: string, actionId: string, live: { handle: RuntimeHandle }, closeError: string): Promise<{ ended: boolean; detail?: string }> {
    const by = this.stopAsked.get(actionId), handle = live.handle;
    if (!by || !handle.exited || this.faulted || this.closing || this.handles.get(actionId) !== live || this.finishedTurn(actionId)) return { ended: false };
    // what is true of it: its turn ended (its own result or one its adapter made up), and then it did not exit
    const state = this.reported.get(actionId) ?? 'unknown', sentence = (text: string) => text.replace(/[.\s]+$/, '');
    const what = `${by} asked this AI tool to stop. Its reply ended (${state}), but the AI tool didn’t close in time (${sentence(closeError)})`;
    const why = this.ownershipProblem(id, actionId, handle);
    if (why) return { ended: false, detail: `${what}. The app couldn’t confirm it’s the program it started (${why}), so it didn’t stop anything. Check it, then confirm it has stopped.` };
    this.forcedAfterGrace.set(actionId, { by, how: 'closed', state });
    runtimeJobs.force(handle.generation);
    try { await handle.endOwned!(); }
    catch (error) { return { ended: false, detail: `${what}. The app tried to force-stop it but couldn’t confirm that worked: ${sentence(safe((error as Error).message))}. Check it, then confirm it has stopped.` }; }
    // its exit, waited for as long as the grace at most: finished() holds the turn's slot and lock until this returns, and
    // an exit that comes later is still recorded (the hook on `exited`), as a forced end only if the exit says so
    let timer: NodeJS.Timeout | undefined;
    const ended = await Promise.race([handle.exited.then(() => true, () => false), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), this.forcedEndGraceMs()); timer.unref?.(); })]);
    clearTimeout(timer);
    return ended ? { ended } : { ended, detail: `${what}. The app force-stopped it, but didn’t see it close within ${spoken(this.forcedEndGraceMs())}. Check it, then confirm it has stopped.` };
  }
  /** The send whose runtime this session still has attached: its running turn, or one whose result is recorded while its
   * runtime has not exited. */
  private attachedAction(id: string): { actionId: string; live: { handle: RuntimeHandle; turn: AgentTurn } } | undefined {
    for (const [actionId, live] of this.handles) if (live.turn.sessionId === id) return { actionId, live };
    return undefined;
  }
  /**
   * Pause everything, force (upgrade plan 1.2): what a forced end of this agent's attached runtime would end, or why it
   * would end nothing. Read-only; the same ownership rule as every other forced end here.
   */
  forcePlan(id: string): { ok: boolean; ends?: string; why?: string } | undefined {
    const found = this.attachedAction(id); if (!found) return undefined;
    if (this.finishedTurn(found.actionId)) return { ok: false, why: 'its reply finished, and a finished reply is never force-stopped' };
    const why = this.ownershipProblem(id, found.actionId, found.live.handle);
    if (why) return { ok: false, why: `the app can’t confirm it’s the program it started (${why})` };
    const named = (this.custody.get(id)?.processes ?? []).map(p => `PID ${p.pid} ${path.basename(p.executable)}`).join(', ');
    return { ok: true, ends: `its runtime (${named}) and everything that runtime started, as one Windows job of its own` };
  }
  /**
   * The forced end itself, only after the owner confirmed it by name (the pause control asks, and calls this only for a
   * turn that was asked to stop and did not). It waits for no grace period of its own. Ownership is verified again here;
   * a runtime that fails the check is not ended and its custody says why. Never a numeric PID, never a name.
   */
  async forceEnd(id: string, by: string): Promise<{ ended: boolean; why?: string }> {
    const found = this.attachedAction(id);
    if (!found) return { ended: false, why: 'this agent’s AI tool isn’t running any more' };
    const { actionId, live } = found;
    if (this.faulted || this.closing) return { ended: false, why: 'Lattice Aspect isn\'t taking new work; use Unfinished programs' };
    if (this.finishedTurn(actionId)) return { ended: false, why: 'its reply finished, and a finished reply is never force-stopped' };
    const why = this.ownershipProblem(id, actionId, live.handle);
    if (why) {
      const record = this.custody.get(id);
      try { if (record?.actionId === actionId && !['released', 'attested'].includes(record.state)) this.custody.cleanupPending(id, actionId, `${by} asked to force-stop this AI tool. The app couldn’t confirm it’s the program it started (${why}), so it didn’t stop anything. Check it, then confirm it has stopped.`, live.handle.tree?.()); } catch { /* persistence failure fences this boot */ }
      return { ended: false, why: `the app couldn’t confirm it’s the program it started (${why})` };
    }
    this.forcedAfterGrace.set(actionId, { by, how: 'confirmed' });
    this.cooperativeOnly.delete(actionId);
    runtimeJobs.force(live.handle.generation);
    try { await live.handle.endOwned!(); } catch (error) { return { ended: false, why: `the app couldn’t confirm the force-stop worked: ${safe((error as Error).message)}` }; }
    return { ended: true };
  }
  /**
   * What this service runs and what it keeps waiting, for the pause control's one list (upgrade plan 1.2). Read-only:
   * every send with a runtime attached, every send being admitted, and every send queued for its agent's next turn.
   */
  work(): ManagedWork[] {
    const out: ManagedWork[] = [], paused = !!this.deps.pause?.holding();
    const add = (a: ManagedAction, phase: ManagedWork['phase'], extra: Partial<ManagedWork> = {}) => {
      const s = this.state.sessions.find(x => x.id === a.sessionId); if (!s) return;
      out.push({ sessionId: s.id, actionId: a.id, title: s.title, provider: s.provider, since: a.createdAt, phase, origin: a.messageOrigin ?? 'user', key: a.key, ...(a.dispatchId ? { dispatchId: a.dispatchId } : {}), ...(a.scope ? { scope: a.scope } : {}),
        stopRequested: s.execution === 'interrupt-requested' || this.state.actions.some(x => x.key === `interrupt:${a.id}`), cooperative: false, ended: !!a.terminalResult || this.reported.has(a.id), paused: false, ...extra });
    };
    const seen = new Set<string>();
    for (const actionId of this.handles.keys()) {
      const a = this.state.actions.find(x => x.id === actionId) ?? this.deps.operations.managedHistory.actionById(actionId);
      if (a) { seen.add(a.id); add(a, 'running', { cooperative: this.handles.get(actionId)!.handle.cooperativeStop !== false }); }
    }
    // A turn whose runtime has gone while its result is still being recorded (finished() is between its awaits): its
    // session is still in the turn, so it is still in flight here, and it leaves this list with its result known.
    for (const s of this.state.sessions) {
      if (!s.activeAction || seen.has(s.activeAction) || !ACTIVE.has(s.execution)) continue;
      const a = this.state.actions.find(x => x.id === s.activeAction);
      if (a?.kind === 'send' && a.delivery !== 'pending' && a.delivery !== 'transmitting') { seen.add(a.id); add(a, 'running', { ended: true }); }
    }
    for (const a of this.state.actions) {
      if (a.kind !== 'send' || seen.has(a.id)) continue;
      // transmitting without a handle yet: its runtime is being started (custody reserved)
      if (a.delivery === 'transmitting') add(a, 'starting');
      else if (a.delivery === 'pending') add(a, this.admission.has(a.id) ? 'starting' : 'queued', { paused: paused || a.failureCode === 'PAUSED' });
    }
    return out;
  }

  /**
   * Since when this conversation's runtime cannot be assumed to hold what it was told before (lean deliveries,
   * 2026-11-13; server/orchestration/lean.ts): the last shortening of its history it reported (compactedAt), or the last
   * hand-over of its native session to the Claude app, whichever is later. Undefined: neither, as far as the app can tell.
   */
  historyMark(id: string): string | undefined {
    let s: ManagedSession; try { s = this.get(id); } catch { return undefined; }
    let handed: string | undefined; try { handed = this.deps.bridge?.handedAt(id); } catch { handed = undefined; }
    return [s.compactedAt, handed].filter((x): x is string => !!x).sort().at(-1);
  }

  private event(s: ManagedSession, action: ManagedAction, event: Omit<ManagedEvent, 'seq' | 'id' | 'sessionId' | 'actionId' | 'generation' | 'observedAt'>) {
    // a runtime that shortened its own history (lean deliveries, 2026-11-13): what it was told before may be gone from what
    // its model reads, so the next team delivery and the next vault line give it again in full (historyMark)
    if (shortensHistory(s, event)) { try { this.mutate(() => { this.get(s.id).compactedAt = now(); }); } catch { /* the next refresh covers it */ } }
    const serialized = event.detail ? JSON.stringify(sanitize(event.detail)) : undefined;
    const detail = serialized ? serialized.length > 16_000 || JSON.stringify(event.detail).length > 16_000 ? { truncated: true, excerpt: serialized.slice(0, 15_000) } : JSON.parse(serialized) : undefined;
    // Only this service can write its completion marker, a media result's card (noteMedia), a component's pointer
    // (componentPointer, 2026-11-25) and a person's reply to one (a user event's detail.reply, which the page trusts;
    // recordInputMessage); provider events cannot spoof them.
    if (detail && typeof detail === 'object') { delete detail.aosMessageComplete; delete detail.aosMedia; delete detail.aosPictures; delete detail[COMPONENT_KEY]; delete detail.reply; }
    if (event.kind === 'text' && String(event.text ?? '').length > 8_000_000) { this.eventFault(); throw coded('A single output exceeded the bounded durability queue. Coverage is incomplete; custody remains held.', 'UNKNOWN'); }
    const full = event.kind === 'text' ? [...redactSecrets(String(event.text ?? ''))].filter(ch => ch.charCodeAt(0) >= 32 || ['\n', '\r', '\t'].includes(ch)).join('') : safe(event.text);
    const pieces: string[] = [];
    for (let at = 0; at < full.length;) { let end = Math.min(at + 8000, full.length); if (end < full.length && /[\uD800-\uDBFF]/.test(full[end - 1]!) && /[\uDC00-\uDFFF]/.test(full[end]!)) end--; pieces.push(full.slice(at, end)); at = end; }
    if (!pieces.length) pieces.push('');
    const pending = pieces.map((text, index) => ({ ...event, sourceId: eventIdentity(event.sourceId && pieces.length > 1 ? `${event.sourceId}:part:${index}` : event.sourceId), itemId: eventIdentity(event.itemId), nativeTurnId: eventIdentity(event.nativeTurnId), parentId: eventIdentity(event.parentId), at: event.at?.slice(0, 64), text, detail, sessionId: s.id, actionId: action.id, generation: action.generation ?? this.boot, observedAt: now() }));
    const sizes = pending.map(value => Buffer.byteLength(JSON.stringify(value))), bytes = sizes.reduce((sum, value) => sum + value, 0);
    if (this.pendingEvents.length + pending.length > 1000 || this.pendingEventBytes + bytes > 24_000_000) { this.eventFault(); throw coded('Output exceeded the bounded durability queue while history maintenance was running. Coverage is incomplete; custody remains held.', 'UNKNOWN'); }
    pending.forEach((value, index) => { this.pendingSizes.set(value, sizes[index]!); this.pendingEvents.push(value); }); this.pendingEventBytes += bytes;
    this.publishLive(pending);
    if (this.pendingEvents.length >= 100) this.flushInBackground();
    else if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flushInBackground(), 100);
  }
  private completeMessage(s: ManagedSession, action: ManagedAction, rawItem?: string, recoveredPartial = false) {
    const itemId = eventIdentity(rawItem), sourceId = `aos-message-complete:${action.id}:${sha256(JSON.stringify(itemId ?? null)).slice(0, 32)}`;
    const records = [...this.state.events, ...this.pendingEvents];
    if (records.some(e => e.actionId === action.id && e.sourceId === sourceId && e.detail?.aosMessageComplete === true) || !records.some(e => e.actionId === action.id && e.kind === 'text' && e.itemId === itemId && e.text.trim())) return;
    const pending = { sessionId: s.id, actionId: action.id, generation: action.generation ?? this.boot, sourceId, ...(itemId ? { itemId } : {}), kind: 'state' as const,
      observedAt: now(), text: '', detail: { aosMessageComplete: true, provenance: action.messageOrigin === 'room' || !action.messageOrigin && action.key.startsWith('room:') ? 'room' : 'agent', ...(recoveredPartial ? { aosRecoveredPartial: true } : {}) } };
    const bytes = Buffer.byteLength(JSON.stringify(pending));
    if (this.pendingEvents.length >= 1000 || this.pendingEventBytes + bytes > 24_000_000) { this.eventFault(); throw coded('Message completion exceeded the bounded durability queue.', 'UNKNOWN'); }
    this.pendingSizes.set(pending, bytes); this.pendingEvents.push(pending); this.pendingEventBytes += bytes;
    if (this.pendingEvents.length >= 100) this.flushInBackground();
    else if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flushInBackground(), 100);
  }
  /**
   * A picture or a video one of Lattice Aspect's own tools made for this agent (media_result, 2026-11-23;
   * shared/local-media-note.ts): one `state` event in the turn that asked, which the conversation draws as the
   * result's card. Only this service writes it (event() takes `aosMedia` out of every runtime's events). False when that turn
   * is not one of this session's retained actions, or the journal cannot take it now; the tool's answer says so.
   */
  /** What became of a message's pictures (2026-11-23, shared/picture-note.ts): one `state` event under the message, which
   * the conversation draws as a line; written by the service alone, as noteMedia is. Never a reason to stop a turn. */
  private notePictures(s: ManagedSession, action: ManagedAction, note: PictureNote) {
    if (this.faulted || this.deps.operations.readOnly) return;
    const clip = (names: string[]) => names.slice(0, 20).map(n => String(n).slice(0, 200));
    const pending = { sessionId: s.id, actionId: action.id, generation: action.generation ?? this.boot, sourceId: `aos-pictures:${action.id}`, kind: 'state' as const, observedAt: now(), text: '', detail: { aosPictures: { seen: clip(note.seen), notSeen: clip(note.notSeen), words: safe(note.words).slice(0, 2000) } } };
    if ([...this.state.events, ...this.pendingEvents].some(e => e.actionId === action.id && e.sourceId === pending.sourceId)) return;
    const bytes = Buffer.byteLength(JSON.stringify(pending));
    if (bytes > 16_000 || this.pendingEvents.length >= 1000 || this.pendingEventBytes + bytes > 24_000_000) return;
    this.pendingSizes.set(pending, bytes); this.pendingEvents.push(pending); this.pendingEventBytes += bytes;
    this.publishLive([pending]);
    if (this.pendingEvents.length >= 100) this.flushInBackground();
    else if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flushInBackground(), 100);
  }
  noteMedia(sessionId: string, actionId: string, media: MediaNote): boolean {
    if (this.faulted || this.deps.operations.readOnly) return false;
    const action = this.state.actions.find(a => a.id === actionId && a.sessionId === sessionId);
    if (!action) return false;
    const pending = { sessionId, actionId, generation: action.generation ?? this.boot, sourceId: `aos-media:${media.runId}`, kind: 'state' as const, observedAt: now(), text: '', detail: { aosMedia: media } };
    const bytes = Buffer.byteLength(JSON.stringify(pending));
    if (bytes > 64_000 || this.pendingEvents.length >= 1000 || this.pendingEventBytes + bytes > 24_000_000) return false;
    this.pendingSizes.set(pending, bytes); this.pendingEvents.push(pending); this.pendingEventBytes += bytes;
    this.publishLive([pending]);
    if (this.pendingEvents.length >= 100) this.flushInBackground();
    else if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flushInBackground(), 100);
    return true;
  }
  /*
   * Interactive components (2026-11-25, Phase 1; shared/components.ts, components.ts, docs/COMPONENTS.md). A record is made
   * only by an agent's tool call (createComponent, through show_question, for the calling conversation and turn alone),
   * saved durably first, then placed in the conversation by a pointer event and announced to the page's stream. Its reply
   * goes as the person's own message through send() (replyComponent). Records live outside state.json, so each save tells
   * the stream itself (changed) and liveRevision counts them.
   */
  /**
   * A record's pointer: one `state` event (`aosComponent`: id, rev, type, state), which event() takes out of every runtime's
   * events. The rev is in its sourceId because the journal keeps the first event of a sourceId. It joins the turn that made
   * the record while that action is retained, else none (the generation is this start's). False when the journal cannot
   * take it now; the record is saved and announced all the same.
   */
  private componentPointer(record: ComponentRecord): boolean {
    if (this.faulted || this.deps.operations.readOnly) return false;
    const origin = record.origin, action = origin.kind === 'agent' ? this.state.actions.find(a => a.id === origin.actionId && a.sessionId === record.sessionId) : undefined;
    const pending = { sessionId: record.sessionId, ...(action ? { actionId: action.id } : {}), generation: action?.generation ?? this.boot, sourceId: `aos-component:${record.id}:${record.rev}`, kind: 'state' as const, observedAt: now(), text: '', detail: { [COMPONENT_KEY]: { id: record.id, rev: record.rev, type: record.type, state: record.state } } };
    const bytes = Buffer.byteLength(JSON.stringify(pending));
    if (bytes > 4_000 || this.pendingEvents.length >= 1000 || this.pendingEventBytes + bytes > 24_000_000) return false;
    this.pendingSizes.set(pending, bytes); this.pendingEvents.push(pending); this.pendingEventBytes += bytes;
    this.publishLive([pending]);
    if (this.pendingEvents.length >= 100) this.flushInBackground();
    else if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flushInBackground(), 100);
    return true;
  }
  /** One stored revision: durably written (a failed write throws and nothing is held), then its pointer, then the stream told. */
  private saveComponent(record: ComponentRecord) {
    try { this.componentStore.save(record); }
    catch (error) { if ((error as { code?: string }).code) throw error; throw coded(`The component could not be saved: ${safe((error as Error).message).slice(0, 300)}`, 'UNAVAILABLE'); }
    this.componentPointer(record);
    this.changed();
  }
  /** The action under a reply's key (its message), or undefined, from the cache below. */
  private actionUnderKey(key: string): ManagedAction | undefined {
    let found = this.replyActions.get(key);
    if (found === undefined) {
      found = this.state.actions.find(a => a.key === key) ?? null;
      if (!found) { try { found = this.deps.operations.managedHistory.action(key) ?? null; } catch { found = null; } }
      if (this.replyActions.size >= 5000) this.replyActions.clear();
      this.replyActions.set(key, found);
    }
    return found ?? undefined;
  }
  /**
   * The message a reply went as (2026-11-25): the action under its key (component:<id>:<interaction>), and only when that
   * action carries this very reply, the same component, the same press and the same words. An action of another intent under
   * the key (a component file put back to an earlier revision, say) is never taken for this answer's message.
   */
  private componentAction(componentId: string, it: Pick<ComponentReplyInteraction, 'id' | 'actionKey' | 'text'>): ManagedAction | undefined {
    const found = this.actionUnderKey(it.actionKey);
    return found && found.reply?.componentId === componentId && found.reply.interactionId === it.id && found.text === it.text ? found : undefined;
  }
  /**
   * Each reply's key and the action under it, found or not (null), so a snapshot does not scan the actions or read the
   * history again for every answer at every poll. A found action is the very object the store keeps (its delivery read live;
   * an archived one is settled and never changes); a miss is replaced when a send under that key is recorded (sendIntent).
   */
  private readonly replyActions = new Map<string, ManagedAction | null>();
  /**
   * What routes and snapshots return: the record, its newest reply's delivery derived now, the press running now in this
   * process (acting), and whether this build draws it. Evidence entries go without their hashes (never on the page). A
   * question's view is exactly what Phase 1 returned: it has no evidence and no press.
   */
  private componentView(stored: StoredComponent): ComponentView {
    if (!stored.drawable) return { ...stored.record, drawable: false };
    const r = stored.record, last = r.interactions.filter((i): i is ComponentReplyInteraction => i.kind === 'reply').at(-1), action = last ? this.componentAction(r.id, last) : undefined;
    const delivery = componentDelivery(last, action), acting = this.presses.get(r.id)?.interactionId;
    const { evidence, ...rest } = r;
    return { ...rest, ...(evidence ? { evidence: evidence.map(({ sha256: _hash, ...e }) => e) } : {}), ...(delivery ? { delivery } : {}), ...(acting ? { acting } : {}), drawable: true };
  }
  /**
   * A component an agent's tool call asks for (show_question): for the calling session and the turn the call came in, both
   * of which must be here and match. Refused, with nothing stored and a sentence the agent reads: execution sealed, a type
   * this build does not make, a request over its byte cap or not of its strict schema, a turn's, an open or a conversation's
   * limit reached, or a record too large once made. Each string the agent wrote passes through the service's own cleaning
   * (record-text.ts: redaction, control characters) and is held to its field's length.
   */
  createComponent(input: { sessionId: string; actionId: string; callId: string; nativeTurnId?: string; tool: string; type: string; request: unknown }): ComponentView {
    const sealed = this.availability();
    if (sealed) throw coded(`Nothing was shown: ${sealed}`, 'UNAVAILABLE');
    const s = this.state.sessions.find(x => x.id === input.sessionId), action = this.state.actions.find(a => a.id === input.actionId && a.sessionId === input.sessionId);
    if (!s || !action) throw coded('Nothing was shown: the turn that asked is not one of this conversation\'s here.', 'NOT_FOUND');
    const def = componentType(input.type);
    // a type with no agent request (a Studio result) is placed by the service alone (placeComponent)
    if (!def || !def.request || !def.clean || !def.build) throw coded('Nothing was shown: Lattice Aspect does not make that kind of component.', 'UNSUPPORTED');
    let size = Infinity; try { size = Buffer.byteLength(JSON.stringify(input.request ?? null)); } catch { /* not serializable: over any cap */ }
    if (size > def.limits.requestBytes) throw coded(`Nothing was shown: the ${def.type} is ${Number.isFinite(size) ? `${size} bytes` : 'not readable'}, more than the ${def.limits.requestBytes} bytes one may be.`, 'TOO_LARGE');
    const parsed = def.request.safeParse(input.request);
    if (!parsed.success) throw coded(`Nothing was shown: ${parsed.error.issues.slice(0, 4).map(i => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}.`, 'BAD_REQUEST');
    const held = this.componentStore.list(s.id);
    // 3 a turn and 50 open count what waits for the person together (questions, plan reviews, model proposals); a type that
    // does not wait (a Studio result, a model comparison) counts in neither, only toward its own 3 a turn (2026-11-26)
    if (held.filter(c => c.record.origin?.kind === 'agent' && c.record.origin.actionId === action.id && perTurnKind(c.record, def)).length >= COMPONENT_LIMITS.perTurn) throw coded(`Nothing was shown: one turn may show at most ${COMPONENT_LIMITS.perTurn}. Wait for the answers to come as messages.`, 'CONFLICT');
    if (held.filter(c => componentWaits(c.record)).length >= COMPONENT_LIMITS.openPerConversation) throw coded(`Nothing was shown: this conversation already has ${COMPONENT_LIMITS.openPerConversation} unanswered.`, 'CONFLICT');
    // the 500 are counted by type (review M3; plan review): no type uses up another's
    if (held.filter(c => sameKind(c.record, def.type)).length >= COMPONENT_LIMITS.perConversation) throw coded(`Nothing was shown: this conversation already holds ${COMPONENT_LIMITS.perConversation}, as many as one may.`, 'CONFLICT');
    const cleaned = def.request.safeParse(def.clean(parsed.data, (text, max) => safe(text).slice(0, max)));
    if (!cleaned.success) throw coded(`Nothing was shown: ${cleaned.error.issues.slice(0, 4).map(i => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')} once cleaned.`, 'BAD_REQUEST');
    const at = now(), scope = { ...(s.projectId ? { projectId: s.projectId } : {}), ...(action.scope?.teamId ? { teamId: action.scope.teamId } : {}), ...(action.scope?.taskId ? { taskId: action.scope.taskId } : {}), ...(action.scope?.runId ? { runId: action.scope.runId } : {}) };
    const record: ComponentRecord = { schema: 1, id: randomUUID(), type: def.type, v: def.v, rev: 1, sessionId: s.id, ...(Object.keys(scope).length ? { scope } : {}),
      origin: { kind: 'agent', sessionId: s.id, actionId: action.id, callId: safe(input.callId).slice(0, 300), tool: input.tool.slice(0, 64), provider: s.provider, ...(input.nativeTurnId ? { nativeTurnId: safe(input.nativeTurnId).slice(0, 512) } : {}) },
      state: 'open', createdAt: at, updatedAt: at, body: def.build(cleaned.data), sources: { ...def.sources }, refs: [], interactions: [], text: '', speech: '' };
    // Lattice's own facts from the conversation as it is (a plan review: steps approved in the newest answered review)
    if (def.atCreate) record.body = def.atCreate(record.body, held.flatMap(c => (c.drawable ? [c.record] : [])));
    record.text = def.text(record); record.speech = def.speech(record);
    const bytes = Buffer.byteLength(JSON.stringify(record));
    if (bytes > def.limits.recordBytes) throw coded(`Nothing was shown: once recorded the ${def.type} would be ${bytes} bytes, more than the ${def.limits.recordBytes} one may be. Shorten it.`, 'TOO_LARGE');
    this.saveComponent(record);
    // a new plan review supersedes this conversation's still-open earlier ones (the owner's decision, 2026-11-25); an
    // answered one is never touched. After the new one is saved, so a crash in between leaves two open, never none.
    if (def.type === PLAN_REVIEW_TYPE) for (const c of held) {
      if (!c.drawable || c.record.type !== PLAN_REVIEW_TYPE || c.record.state !== 'open') continue;
      this.supersedePlan(c.record, record.id);
    }
    return this.componentView({ drawable: true, record });
  }
  /** One plan review marked replaced by another; a write that fails is said in the log (review L8) and healed later (healPlans). */
  private supersedePlan(old: ComponentRecord, by: string): boolean {
    try { this.saveComponent({ ...this.revised(old, { state: 'superseded' }), supersededBy: by }); return true; }
    catch (error) { console.warn(`[components] plan review ${old.id} could not be marked replaced by ${by}; it stays open until the conversation is read again: ${safe((error as Error)?.message ?? '').slice(0, 200)}`); return false; }
  }
  /**
   * A conversation holds one open plan review at most (review L8): if more are open (a crash between saving a new one and
   * marking the old one replaced, or a write that failed), the newest stays open and the others are marked replaced by it.
   * Run when the conversation's snapshot is read and before a review is taken. Writes only when something is to heal.
   */
  private healPlans(sessionId: string, held?: StoredComponent[]): boolean {
    let list = held;
    if (!list) { try { list = this.componentStore.list(sessionId); } catch { return false; } }
    const open = list.flatMap((c) => (c.drawable && c.record.type === PLAN_REVIEW_TYPE && c.record.state === 'open' ? [c.record] : []));
    if (open.length < 2 || this.availability()) return false;
    const newest = [...open].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)).at(-1)!;
    let healed = false;
    for (const r of open) if (r.id !== newest.id && this.supersedePlan(r, newest.id)) healed = true;
    return healed;
  }
  /**
   * A component the service places itself (Phase 2, 2026-11-25): a type no agent requests (a Studio result), its body built by
   * the module that owns what it shows (Lattice's own values), never by an agent. turn: the agent's turn whose tool call led to
   * it (media_create), which must be this conversation's; its origin is then that turn's, as show_question's is. Without one
   * its origin is the service's, with `source` (lattice by default; person for a card the person's own press made). Sources,
   * state, refs, origin and text are the service's and the type's; the body is strict, every string in it passes the service's
   * cleaning (record-text.ts), and an unknown field is refused. The caps of createComponent apply, the open cap only to a type
   * that waits. evidence: a first snapshot, written before the record that names it. Refused with nothing stored.
   */
  placeComponent(input: { sessionId: string; type: string; body: unknown; turn?: { actionId: string; callId: string; tool: string; nativeTurnId?: string }; source?: ComponentSource; evidence?: ComponentSnapshot }): ComponentView {
    const sealed = this.availability();
    if (sealed) throw coded(`Nothing was shown: ${sealed}`, 'UNAVAILABLE');
    const s = this.state.sessions.find(x => x.id === input.sessionId), turn = input.turn, action = turn ? this.state.actions.find(a => a.id === turn.actionId && a.sessionId === input.sessionId) : undefined;
    if (!s || (turn && !action)) throw coded('Nothing was shown: the conversation, or the turn, is not one of this service\'s here.', 'NOT_FOUND');
    const def = componentType(input.type);
    if (!def || def.request) throw coded('Nothing was shown: Lattice Aspect does not place that kind of component.', 'UNSUPPORTED');
    const parsed = this.componentBody(def, input.body);
    if (!parsed.success) throw coded(`Nothing was shown: ${parsed.error.issues.slice(0, 4).map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')}.`, 'BAD_REQUEST');
    const held = this.componentStore.list(s.id);
    if (action && turn && input.type === APP_ACTION_TYPE) {
      const prior = held.find(c => c.record.type === APP_ACTION_TYPE && c.record.origin?.kind === 'agent' && c.record.origin.actionId === action.id && c.record.origin.callId === turn.callId);
      if (prior) {
        if (JSON.stringify(prior.record.body) !== JSON.stringify(parsed.data)) throw coded('A different action already used that tool call ID.', 'CONFLICT');
        return this.componentView(prior);
      }
    }
    if (action && held.filter(c => c.record.origin?.kind === 'agent' && c.record.origin.actionId === action.id && perTurnKind(c.record, def)).length >= COMPONENT_LIMITS.perTurn) throw coded(`Nothing was shown: one turn may show at most ${COMPONENT_LIMITS.perTurn}.`, 'CONFLICT');
    if (def.waits && held.filter(c => componentWaits(c.record)).length >= COMPONENT_LIMITS.openPerConversation) throw coded(`Nothing was shown: this conversation already has ${COMPONENT_LIMITS.openPerConversation} unanswered.`, 'CONFLICT');
    if (held.filter(c => sameKind(c.record, def.type)).length >= COMPONENT_LIMITS.perConversation) throw coded(`Nothing was shown: this conversation already holds ${COMPONENT_LIMITS.perConversation} of this kind, as many as one may.`, 'CONFLICT');
    const at = now(), scope = { ...(s.projectId ? { projectId: s.projectId } : {}), ...(action?.scope?.teamId ? { teamId: action.scope.teamId } : {}), ...(action?.scope?.taskId ? { taskId: action.scope.taskId } : {}), ...(action?.scope?.runId ? { runId: action.scope.runId } : {}) };
    const origin: ComponentRecord['origin'] = turn && action ? { kind: 'agent', sessionId: s.id, actionId: action.id, callId: safe(turn.callId).slice(0, 300), tool: turn.tool.slice(0, 64), provider: s.provider, ...(turn.nativeTurnId ? { nativeTurnId: safe(turn.nativeTurnId).slice(0, 512) } : {}) } : { kind: 'service', source: input.source ?? 'lattice' };
    const record: ComponentRecord = { schema: 1, id: randomUUID(), type: def.type, v: def.v, rev: 1, sessionId: s.id, ...(Object.keys(scope).length ? { scope } : {}), origin,
      state: 'open', createdAt: at, updatedAt: at, body: parsed.data, sources: { ...def.sources }, refs: def.refs?.(parsed.data) ?? [], interactions: [], text: '', speech: '' };
    record.text = def.text(record); record.speech = def.speech(record);
    const bytes = Buffer.byteLength(JSON.stringify(record));
    if (bytes > def.limits.recordBytes) throw coded(`Nothing was shown: once recorded the ${def.type} would be ${bytes} bytes, more than the ${def.limits.recordBytes} one may be.`, 'TOO_LARGE');
    if (input.evidence) record.evidence = [this.writeEvidence(record, input.evidence)];
    this.saveComponent(record);
    return this.componentView({ drawable: true, record });
  }
  /**
   * A new revision of a component the service placed (Phase 2): a new body (a run that ended, a notice of what changed) and,
   * optionally, an evidence snapshot, written before the revision that names it (two at most, each within its type's cap).
   * Its state and interactions are untouched; refs, text and speech follow the body. rev: refused STALE unless it is the
   * record's. An agent's component (a question) changes only through its replies. Server code alone calls this.
   */
  reviseComponent(input: { sessionId: string; componentId: string; rev?: number; body?: unknown; evidence?: ComponentSnapshot }): ComponentView {
    const sealed = this.availability();
    if (sealed) throw coded(`Nothing was changed: ${sealed}`, 'UNAVAILABLE');
    const s = this.get(input.sessionId), stored = COMPONENT_ID_RE.test(input.componentId) ? this.componentStore.get(s.id, input.componentId) : undefined;
    if (!stored || stored.record.sessionId !== s.id) throw coded('Component not found.', 'NOT_FOUND');
    if (!stored.drawable) throw coded('This build does not change a component it can show only as text.', 'UNSUPPORTED');
    const record = stored.record, def = componentType(record.type)!;
    if (def.request) throw coded(`A ${record.type} changes only through its replies.`, 'UNSUPPORTED');
    if (input.rev !== undefined && input.rev !== record.rev) throw coded(`This ${record.type} changed since. Read it again.`, 'STALE', { current: this.componentView(stored) });
    let body = record.body;
    if (input.body !== undefined) {
      const parsed = this.componentBody(def, input.body);
      if (!parsed.success) throw coded(`Nothing was changed: ${parsed.error.issues.slice(0, 4).map(i => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ')}.`, 'BAD_REQUEST');
      body = parsed.data;
    }
    const evidence = input.evidence ? [...(record.evidence ?? []), this.writeEvidence(record, input.evidence)] : record.evidence;
    this.saveComponent(this.revised(record, { body, refs: def.refs?.(body) ?? [], ...(evidence ? { evidence } : {}) }));
    return this.component(s.id, record.id);
  }
  /** A body the service places, read strictly as given, then every string through the service's cleaning, cut back to its
   * field's length by the type, and read again: an unknown field, a wrong shape or a value out of bounds is refused. */
  private componentBody(def: ComponentTypeDef, body: unknown): ReturnType<ComponentTypeDef['body']['safeParse']> {
    const given = def.body.safeParse(body);
    if (!given.success) return given;
    const cleaned = cleanStrings(given.data);
    return def.body.safeParse(def.fit ? def.fit(cleaned) : cleaned);
  }
  /** Writes a record's next evidence snapshot (its file before any revision names it) and answers its entry. */
  private writeEvidence(record: ComponentRecord, snapshot: ComponentSnapshot): ComponentEvidence {
    const def = componentType(record.type)!, held = record.evidence ?? [];
    if (!def.evidenceBytes) throw coded(`A ${record.type} keeps no evidence.`, 'UNSUPPORTED');
    if (held.length >= COMPONENT_EVIDENCE_PER_RECORD) throw coded(`This ${record.type} already keeps its ${COMPONENT_EVIDENCE_PER_RECORD} snapshots.`, 'CONFLICT');
    if (typeof snapshot.kind !== 'string' || !COMPONENT_TYPE_RE.test(snapshot.kind)) throw coded('A snapshot names its kind.', 'BAD_REQUEST');
    const n = held.length + 1;
    let kept: { bytes: number; sha256: string };
    try { kept = this.componentStore.saveEvidence(record.sessionId, record.id, n, cleanStrings(snapshot.value), def.evidenceBytes); }
    catch (error) { if ((error as { code?: string }).code) throw error; throw coded(`The snapshot could not be kept: ${safe((error as Error).message).slice(0, 300)}`, 'UNAVAILABLE'); }
    return { id: `e${n}`, kind: snapshot.kind, at: now(), ...kept };
  }
  /**
   * One evidence snapshot of a component of this conversation (the page's evidence route): read only when its size and
   * SHA-256 are the ones the record names. Another conversation's, or one the record does not name, is not found; one that
   * does not read whole is EVIDENCE_UNAVAILABLE ("The kept record of this result could not be read.").
   */
  componentEvidence(sessionId: string, componentId: string, n: number): { id: string; kind: string; at: string; value: unknown } {
    const s = this.get(sessionId), stored = COMPONENT_ID_RE.test(componentId) ? this.componentStore.get(s.id, componentId) : undefined;
    if (!stored || stored.record.sessionId !== s.id) throw coded('Component not found.', 'NOT_FOUND');
    const entry = stored.drawable ? stored.record.evidence?.find(e => e.id === `e${n}`) : undefined;
    if (!entry) throw coded('This component keeps no such snapshot.', 'NOT_FOUND');
    const read = this.componentStore.readEvidence(s.id, componentId, entry);
    if (!read) throw coded('The kept record of this result could not be read.', 'EVIDENCE_UNAVAILABLE');
    return { id: entry.id, kind: entry.kind, at: entry.at, value: read.value };
  }
  /** The newest snapshot of a component that still reads whole, for an action's port (ComponentKept). */
  private keptEvidence(sessionId: string, componentId: string): ReturnType<ComponentKept> {
    const stored = this.componentStore.get(sessionId, componentId);
    for (const entry of [...(stored?.drawable ? stored.record.evidence ?? [] : [])].reverse()) {
      const read = this.componentStore.readEvidence(sessionId, componentId, entry);
      if (read) return { id: entry.id, kind: entry.kind, at: entry.at, value: read.value };
    }
    return undefined;
  }
  /**
   * What the snapshot shows (polled every few seconds, so kept small; review L5): every component of a kind that waits for
   * the person that is open or whose answer is saved and not sent (the page offers those again, review M3; however many
   * Studio results follow), and the newest 20 others, oldest first, and how many there are. The rest are read through the
   * list route.
   */
  private componentsShown(sessionId: string): { components: ComponentView[]; componentsTotal: number } {
    let held: StoredComponent[] = [];
    try { held = this.componentStore.list(sessionId); } catch { held = []; }
    if (this.healPlans(sessionId, held)) { try { held = this.componentStore.list(sessionId); } catch { held = []; } }
    const views = new Map<StoredComponent, ComponentView>(), view = (c: StoredComponent) => { let v = views.get(c); if (!v) { v = this.componentView(c); views.set(c, v); } return v; };
    const must = held.filter(c => waitsKind(c.record) && (c.record.state === 'open' || view(c).delivery?.state === 'recorded' || view(c).delivery?.state === 'unsent'));
    const mustSet = new Set(must), kept = new Set([...must, ...held.filter(c => !mustSet.has(c)).slice(-20)]);
    return { components: held.filter(c => kept.has(c)).map(view), componentsTotal: held.length };
  }
  /** Every component of a conversation, newest first, 50 at a time; before: the id of the last one of the previous page. */
  components(sessionId: string, before?: string): { components: ComponentView[]; total: number; next?: string } {
    const s = this.get(sessionId), held = this.componentStore.list(s.id).reverse();
    const from = before === undefined ? 0 : held.findIndex(c => c.record.id === before) + 1;
    if (before !== undefined && from === 0) throw coded('Unknown component cursor.', 'BAD_REQUEST');
    const page = held.slice(from, from + 50);
    return { components: page.map(c => this.componentView(c)), total: held.length, ...(from + 50 < held.length ? { next: page.at(-1)!.record.id } : {}) };
  }
  /** One component of this conversation; another conversation's, or none, is not found the same way. */
  component(sessionId: string, componentId: string): ComponentView {
    const s = this.get(sessionId), stored = this.componentStore.get(s.id, componentId);
    if (!stored || stored.record.sessionId !== s.id) throw coded('Component not found.', 'NOT_FOUND');
    return this.componentView(stored);
  }
  /** The shown and spoken forms again after a change, rev up by one. */
  private revised(record: ComponentRecord, change: Partial<Pick<ComponentRecord, 'state' | 'interactions' | 'body' | 'refs' | 'evidence'>>): ComponentRecord {
    const def = componentType(record.type)!, next: ComponentRecord = { ...record, ...change, rev: record.rev + 1, updatedAt: now() };
    return { ...next, text: def.text(next), speech: def.speech(next) };
  }
  /**
   * The person's reply to a component (the page's guarded route alone calls this): recorded once, then handed to send() as
   * the person's own message, exactly as the composer's would be, under the key component:<id>:<interaction> (one per
   * press, so no two answers share a message, whatever revision the record's file was left at), in the asking turn's team,
   * task and Team Run, so their grants and the team brief apply to the turn the answer starts.
   *  - The same interaction id again with the same value is a retry: sent again only while it was never handed to the send
   *    path (recorded or unsent, and no action under its key); otherwise answered with the view as it is. With another
   *    value it is a CONFLICT. A delivery left unknown is never repeated: its action exists.
   *  - Another interaction on a component that is no longer open is ANSWERED (two windows: exactly one wins), on a revision
   *    the page did not see STALE, and an unknown reply or a value its rules refuse BAD_REQUEST.
   *  - What send() would refuse before recording anything (the conversation archived, held by another front end, its
   *    runtime unavailable, custody unresolved, a full queue) is refused here first, with send()'s own error, so the
   *    component stays open and nothing is saved.
   *  - The reservation (the interaction recorded, the state answered for a reply that closes) is written with no await
   *    between the open check and the durable write, so nothing can answer in between. send() failing after it marks the
   *    reply unsent with its reason and answers with the view (the answer is saved; the page offers Send again).
   * Nothing is decided at a restart: a reply left recorded is read with the action found under its key, or as recorded
   * (saved, not sent), and goes out only on an explicit retry.
   */
  async replyComponent(sessionId: string, componentId: string, input: { rev: number; interactionId: string; reply: string; value?: unknown }): Promise<ComponentView> {
    const s = this.get(sessionId);
    // two open plan reviews (an interrupted supersede) are healed first, so only the newest takes a review
    if (COMPONENT_ID_RE.test(componentId) && this.componentStore.get(s.id, componentId)?.record.type === PLAN_REVIEW_TYPE) this.healPlans(s.id);
    const stored = COMPONENT_ID_RE.test(componentId) ? this.componentStore.get(s.id, componentId) : undefined;
    if (!stored || stored.record.sessionId !== s.id) throw coded('Component not found.', 'NOT_FOUND');
    if (!INTERACTION_ID_RE.test(input.interactionId) || typeof input.reply !== 'string' || !input.reply || input.reply.length > 40 || !Number.isSafeInteger(input.rev)) throw coded('A reply names its press (8 to 64 letters, digits, - or _), its reply and the revision it answers.', 'BAD_REQUEST');
    if (!stored.drawable) throw coded('This build cannot answer this kind of component; it is shown as its text.', 'UNSUPPORTED');
    const record = stored.record, def = componentType(record.type)!, current = () => this.component(s.id, componentId);
    const replyDef = Object.hasOwn(def.replies, input.reply) ? def.replies[input.reply] : undefined, parsed = replyDef?.value.safeParse(input.value);
    const value: unknown = replyDef && parsed?.success ? replyDef.normal(parsed.data) : undefined;
    const prior = record.interactions.find(i => i.id === input.interactionId);
    if (prior) {
      if (prior.kind !== 'reply' || prior.reply !== input.reply || value === undefined || canonical(value) !== canonical(prior.value)) throw coded('This answer was already given with a different value.', 'CONFLICT', { current: current() });
      if ((prior.status === 'recorded' || prior.status === 'unsent') && !this.componentAction(record.id, prior)) return this.sendComponentReply(s.id, componentId, prior.id);
      return current();
    }
    if (record.state === 'superseded') throw coded(`This plan was replaced by a newer plan${record.supersededBy ? `, review ${record.supersededBy.replace(/-/g, '').slice(0, 8)}` : ''}. Review that one.`, 'ANSWERED', { current: current() });
    if (record.state !== 'open') throw coded(record.type === PLAN_REVIEW_TYPE ? 'This plan was already reviewed.' : `This ${record.type} was already answered.`, 'ANSWERED', { current: current() });
    if (input.rev !== record.rev) throw coded(`This ${record.type} changed since it was shown. Reload it.`, 'STALE', { current: current() });
    if (!replyDef) throw coded(`A ${record.type} takes no reply called ${JSON.stringify(input.reply.slice(0, 40))}.`, 'BAD_REQUEST');
    if (!parsed?.success) throw coded(`That answer cannot be taken: ${parsed?.error.issues.slice(0, 3).map(i => `${i.path.join('.') || 'value'}: ${i.message}`).join('; ')}.`, 'BAD_REQUEST');
    const problem = replyDef.problem(record.body, value);
    if (problem) throw coded(problem, 'BAD_REQUEST');
    if (record.interactions.length >= def.interactions) throw coded(`This ${record.type} takes no more replies.`, 'CONFLICT');
    // send()'s own refusals before anything is recorded, in its order and with its errors
    this.assertOpen();
    const incompatible = accessCompatibility(s.config);
    if (incompatible) throw coded(`This build cannot run this agent as configured: ${incompatible} Nothing was sent; its stored access is kept for a build that implements it.`, 'INCOMPATIBLE');
    const refused = this.sendRefusal(s); if (refused) throw refused;
    if (this.state.actions.filter(a => a.sessionId === s.id && a.delivery === 'pending').length >= LIMITS.queue) throw coded('Too many messages are waiting in this conversation. Let one go through or cancel one first.', 'UNAVAILABLE');
    this.deps.componentSeam?.('validated');
    // the reservation: from the open check above to the write below, nothing awaits
    const interaction: ComponentReplyInteraction = { id: input.interactionId, kind: 'reply', reply: input.reply, by: 'person', at: now(), value, text: replyDef.message(record, value), status: 'recorded', actionKey: `component:${record.id}:${input.interactionId}` };
    this.saveComponent(this.revised(record, { interactions: [...record.interactions, interaction], ...(replyDef.closes ? { state: 'answered' as const } : {}) }));
    this.deps.componentSeam?.('reserved');
    return this.sendComponentReply(s.id, componentId, interaction.id);
  }
  /** Hands a recorded reply to send() and links the action to it; a refusal there marks it unsent with its reason. */
  private async sendComponentReply(sessionId: string, componentId: string, interactionId: string): Promise<ComponentView> {
    const read = () => { const c = this.componentStore.get(sessionId, componentId), it = c?.drawable ? c.record.interactions.find((i): i is ComponentReplyInteraction => i.id === interactionId && i.kind === 'reply') : undefined; return c?.drawable && it ? { record: c.record, it } : undefined; };
    const at = read();
    if (!at) throw coded('Component not found.', 'NOT_FOUND');
    const replyDef = componentType(at.record.type)!.replies[at.it.reply]!;
    // a message of another intent already under this answer's key is never this answer's: said plainly, and it stays unsent
    const foreign = 'A different message is already recorded under this answer\'s key, so this answer was not sent. Its text is kept here.';
    const unsent = (reason: string) => {
      const now_ = read();
      if (now_ && now_.it.status !== 'sent' && !this.componentAction(componentId, now_.it)) this.saveComponent(this.revised(now_.record, { interactions: now_.record.interactions.map(i => (i.id === interactionId && i.kind === 'reply' ? { ...i, status: 'unsent' as const, reason } : i)) }));
      return this.component(sessionId, componentId);
    };
    // the asking turn's team, task and Team Run (2026-11-25, review L1): the answer's turn is part of the same work
    const scope = at.record.scope, turnScope = { ...(scope?.teamId ? { teamId: scope.teamId } : {}), ...(scope?.taskId ? { taskId: scope.taskId } : {}), ...(scope?.runId ? { runId: scope.runId } : {}) };
    let action: ManagedAction;
    try {
      action = await this.send(sessionId, { idempotencyKey: at.it.actionKey, text: at.it.text }, { answer: 'recorded', ...(Object.keys(turnScope).length ? { scope: turnScope } : {}), reply: { componentId, interactionId, reply: at.it.reply, value: at.it.value, labels: replyDef.labels(at.record.body, at.it.value) } });
    } catch (error) {
      // a concurrent retry may have linked it, or its action may exist after all: nothing to mark then
      const under = this.actionUnderKey(at.it.actionKey), mine = this.componentAction(componentId, at.it);
      return unsent(under && !mine ? foreign : safe((error as Error).message).slice(0, 300));
    }
    if (this.componentAction(componentId, at.it)?.id !== action.id) return unsent(foreign);
    this.deps.componentSeam?.('admitted');
    const linked = read();
    if (linked && (linked.it.status !== 'sent' || linked.it.actionId !== action.id)) {
      this.saveComponent(this.revised(linked.record, { interactions: linked.record.interactions.map((i) => { if (i.id !== interactionId || i.kind !== 'reply') return i; const { reason: _reason, ...rest } = i; return { ...rest, status: 'sent' as const, actionId: action.id }; }) }));
    }
    return this.component(sessionId, componentId);
  }
  /** The press of an action running now in this process, per component (actComponent): one at a time on a card. */
  private readonly presses = new Map<string, { interactionId: string; action: string; option?: number; done: Promise<ComponentView> }>();
  /**
   * The person's press of a component's action (Phase 2, 2026-11-25; the page's guarded act route alone calls this). The
   * request names only the revision the page saw, the press and the action: every argument the action uses comes from the
   * record, through the type's action port (component-actions.ts). In order:
   *  - Not found (another conversation's included) NOT_FOUND; a record this build shows only as text UNSUPPORTED.
   *  - A press already recorded under this interaction id: its outcome as it stands (one still running in this process is
   *    awaited); under another action, CONFLICT. A press found recorded after a restart is never run again.
   *  - A revision the page did not see STALE; an action the type does not have, or the record does not offer now,
   *    BAD_REQUEST; another press running on this card CONFLICT; the type's interaction cap CONFLICT.
   *  - The service sealed UNAVAILABLE; a conversation the Claude app holds, or an archived one, CONFLICT, as a reply is
   *    refused there (readOnlyRefusal, review F1).
   *  - The port's precheck, refusing with nothing recorded (it may write a revision saying what changed).
   *  - The press recorded durably (status recorded), with no await between the checks above and the write; with it, the
   *    second evidence snapshot when the live source differs from the newest kept (two at most).
   *  - The port's run, then the outcome revision: done with what it made, or refused with the reason.
   */
  async actComponent(sessionId: string, componentId: string, input: { rev: number; interactionId: string; action: string; option?: number }, place: ComponentActionPlace = { door: false }): Promise<ComponentView> {
    const s = this.get(sessionId), stored = COMPONENT_ID_RE.test(componentId) ? this.componentStore.get(s.id, componentId) : undefined;
    if (!stored || stored.record.sessionId !== s.id) throw coded('Component not found.', 'NOT_FOUND');
    if (!INTERACTION_ID_RE.test(input.interactionId) || typeof input.action !== 'string' || !COMPONENT_ACTION_RE.test(input.action) || !Number.isSafeInteger(input.rev)) throw coded('A press names its press (8 to 64 letters, digits, - or _), its action and the revision it acts on.', 'BAD_REQUEST');
    if (input.option !== undefined && (!Number.isSafeInteger(input.option) || input.option < 1 || input.option > COMPONENT_OPTION_MAX)) throw coded('A press\'s choice is a whole number.', 'BAD_REQUEST');
    if (!stored.drawable) throw coded('This build cannot act on this kind of component; it is shown as its text.', 'UNSUPPORTED');
    const record = stored.record, def = componentType(record.type)!, current = () => this.component(s.id, componentId);
    const running = this.presses.get(record.id);
    if (running?.interactionId === input.interactionId) {
      if (running.action !== input.action || running.option !== input.option) throw coded('This press was already recorded as another action.', 'CONFLICT', { current: current() });
      return running.done;
    }
    const prior = record.interactions.find(i => i.id === input.interactionId);
    if (prior) {
      if (prior.kind !== 'action' || prior.action !== input.action || prior.option !== input.option) throw coded('This press was already recorded as another action.', 'CONFLICT', { current: current() });
      return current();
    }
    const actionDef = def.actions && Object.hasOwn(def.actions, input.action) ? def.actions[input.action] : undefined;
    if (input.rev !== record.rev) {
      // a press that is not repeatable (Make again; review M1): a page that missed its own answer and retries on an older
      // revision under a new press id is answered with the press of that action already made on that revision or later,
      // never run again; anything else on an older revision is STALE
      const made = actionDef && !actionDef.repeatable && input.rev < record.rev ? record.interactions.find((i) => i.kind === 'action' && i.action === input.action && (i.rev ?? 0) >= input.rev) : undefined;
      if (made) return current();
      throw coded(`This ${record.type} changed since it was shown. Reload it.`, 'STALE', { current: current() });
    }
    if (!actionDef) throw coded(`A ${record.type} has no action called ${JSON.stringify(input.action)}.`, 'BAD_REQUEST');
    if (!actionDef.offered(record.body)) throw coded(`${actionDef.label} is not offered on this ${record.type} now.`, 'BAD_REQUEST', { current: current() });
    // the one choice a press may carry (2026-11-26): only an action that takes one, and only a value its record offers
    if (input.option !== undefined) {
      const problem = actionDef.option ? actionDef.option(record.body, input.option) : `${actionDef.label} takes no choice.`;
      if (problem) throw coded(problem, 'BAD_REQUEST', { current: current() });
    }
    if (running) throw coded(`Another press on this ${record.type} is being done. Wait for it to finish.`, 'CONFLICT', { current: current() });
    if (record.interactions.length >= def.interactions) throw coded(`This ${record.type} takes no more presses.`, 'CONFLICT');
    const sealed = this.availability();
    if (sealed) throw coded(sealed, 'UNAVAILABLE');
    // a conversation the Claude app holds, or an archived one: read-only to a press as to a reply (readOnlyRefusal)
    const readOnly = this.readOnlyRefusal(s, 'Nothing was done.'); if (readOnly) throw readOnly;
    const port = this.deps.componentActions?.(record.type);
    if (!port) throw coded(`Lattice Aspect cannot do this here now: what a ${record.type} acts on is not available.`, 'UNAVAILABLE');
    // the card's lock, taken before anything awaits: a second window's press meets it, the same press waits for this one
    let settle!: (view: ComponentView) => void, refuse!: (error: unknown) => void;
    const done = new Promise<ComponentView>((res, rej) => { settle = res; refuse = rej; });
    done.catch(() => undefined);
    const entry = { interactionId: input.interactionId, action: input.action, option: input.option, done };
    this.presses.set(record.id, entry);
    try {
      await this.pressComponent(s.id, record.id, input, actionDef.label, port, place);
      // the view once the lock is let go, so it no longer reads as acting
      if (this.presses.get(record.id) === entry) this.presses.delete(record.id);
      const view = this.component(s.id, record.id);
      settle(view); return view;
    } catch (error) { refuse(error); throw error; }
    finally { if (this.presses.get(record.id) === entry) this.presses.delete(record.id); }
  }
  private async pressComponent(sessionId: string, componentId: string, input: { rev: number; interactionId: string; action: string; option?: number }, label: string, port: ComponentActionPort, place: ComponentActionPlace): Promise<ComponentView> {
    const read = () => { const c = this.componentStore.get(sessionId, componentId); if (!c?.drawable) throw coded('Component not found.', 'NOT_FOUND'); return c.record; };
    const kept: ComponentKept = () => this.keptEvidence(sessionId, componentId), def = componentType(read().type)!;
    const option = input.option !== undefined ? { option: input.option } : {};
    const checked = await port.precheck({ record: read(), action: input.action, place, kept, ...option });
    if (!checked.ok) {
      // what changed is said on the card; the refusal stands whether or not that revision could be written
      let revised: ComponentView | undefined;
      if (checked.body !== undefined) { try { revised = this.reviseComponent({ sessionId, componentId, body: checked.body }); } catch { /* the refusal is what the page reads */ } }
      if (revised && typeof checked.error === 'object' && checked.error && !('current' in checked.error)) {
        const { acting: _acting, ...clean } = revised;
        Object.assign(checked.error, { current: clean });
      }
      throw checked.error;
    }
    this.deps.componentSeam?.('checked');
    // from here to the durable write of the press, nothing awaits
    const record = read();
    if (record.rev !== input.rev) throw coded(`This ${record.type} changed since it was shown. Reload it.`, 'STALE', { current: this.component(sessionId, componentId) });
    if (!def.actions![input.action]!.offered(record.body)) throw coded(`${label} is not offered on this ${record.type} now.`, 'BAD_REQUEST', { current: this.component(sessionId, componentId) });
    // the second snapshot: what the press was made on, when the live source differs from the newest kept
    let evidence = record.evidence;
    const live = def.evidenceBytes && (evidence?.length ?? 0) < COMPONENT_EVIDENCE_PER_RECORD ? port.live?.(record) : undefined;
    if (live) {
      let text: string | undefined;
      try { text = JSON.stringify(cleanStrings(live.value)); } catch { text = undefined; }
      const newest = evidence?.at(-1);
      if (text !== undefined && (!newest || createHash('sha256').update(text).digest('hex') !== newest.sha256)) {
        try { evidence = [...(evidence ?? []), this.writeEvidence(record, live)]; } catch { /* a press is not refused for a snapshot it could not keep */ }
      }
    }
    const pressed: ComponentActionInteraction = { id: input.interactionId, kind: 'action', action: input.action, by: 'person', at: now(), text: `${label} pressed.`, status: 'recorded', rev: input.rev, ...option };
    this.saveComponent(this.revised(record, { interactions: [...record.interactions, pressed], ...(evidence !== record.evidence && evidence ? { evidence } : {}) }));
    this.deps.componentSeam?.('pressed');
    let result: ComponentActionResult;
    try { result = await port.run({ record: read(), action: input.action, place, kept, ...option }); }
    catch (error) { result = { status: 'refused', reason: safe((error as Error)?.message ?? '').slice(0, 300) || `${label} could not be done.` }; }
    this.deps.componentSeam?.('ran');
    const outcome = result.status === 'done' && result.outcome !== undefined ? componentActionOutcomeSchema.safeParse(result.outcome) : undefined;
    const reason = result.status === 'refused' ? (safe(result.reason).slice(0, 300) || `${label} could not be done.`) : '';
    const now_ = read();
    const interactions = now_.interactions.map((i): typeof i => {
      if (i.id !== input.interactionId || i.kind !== 'action') return i;
      const { outcome: _o, reason: _r, ...base } = i;
      return result.status === 'done' ? { ...base, status: 'done', ...(outcome?.success ? { outcome: outcome.data } : {}) } : { ...base, status: 'refused', reason };
    });
    // an action that closes its record (the model card's download or set-up, 2026-11-26): done, the record is acted
    const closes = result.status === 'done' && def.actions![input.action]!.closes === true && now_.state === 'open';
    this.saveComponent(this.revised(now_, { interactions, ...(closes ? { state: 'acted' as const } : {}) }));
    return this.component(sessionId, componentId);
  }
  private eventFault() {
    this.faulted = true; this.closing = true;
    for (const waiter of this.ackWaiters.values()) waiter.reject(coded('Event durability failed; delivery remains uncertain and nothing will be replayed.', 'UNKNOWN'));
    this.ackWaiters.clear(); for (const live of this.handles.values()) void live.handle.close().catch(() => undefined);
    // what was published provisionally will never reach the journal now: the pages drop it rather than keep showing it
    this.coverLive(this.liveCount);
  }
  private flushInBackground() { try { void this.flush()?.catch(() => undefined); } catch { /* eventFault has sealed execution */ } }
  private flush(): Promise<void> | undefined {
    clearTimeout(this.flushTimer); this.flushTimer = undefined;
    // A failed or detached authority may still be polled; it cannot publish queued output.
    if (this.faulted) return;
    if (this.flushing) return this.flushing;
    if (!this.pendingEvents.length) return;
    this.flushing = (async () => {
      while (this.pendingEvents.length && !this.faulted) {
        let bytes = 0, count = 0;
        for (const event of this.pendingEvents) { const size = this.pendingSizes.get(event)!; if (count && (count >= 16 || bytes + size > 512_000)) break; bytes += size; count++; }
        const events = this.pendingEvents.slice(0, count), batch: ManagedEvent[] = []; let seq = this.state.nextSeq;
        // the retained reports' keys, kept in step with the journal rather than rebuilt over it each time (source-keys.ts)
        const retained = this.sourceKeys.sync(this.state.events), added = new Set<string>();
        for (const event of events) {
          if (event.sourceId) { const key = sourceKey(event); if (retained.has(key) || added.has(key)) continue; added.add(key); }
          batch.push({ ...event, seq, id: `${event.generation}:${seq}` }); seq++;
        }
        const preparation = batch.length ? this.deps.operations.managedHistory.prepareAppend(batch, seq) : undefined;
        if (preparation) { await preparation; continue; }
        if (batch.length) this.deps.operations.appendManagedEvents(batch);
        this.pendingEvents.splice(0, events.length); this.pendingEventBytes = Math.max(0, this.pendingEventBytes - bytes);
        this.advancePersistedHostSeq(events);
        this.coverLive(Math.max(0, ...events.map(e => this.liveNumbers.get(e) ?? 0)));
        // Keep the same joined drain promise across slices, including Quit and terminal settlement.
        if (this.pendingEvents.length) await new Promise<void>(resolve => setImmediate(resolve));
      }
    })().catch(error => { this.eventFault(); throw error; }).finally(() => { this.flushing = undefined; });
    return this.flushing;
  }
  /**
   * Advances `action.hostLastSeq` strictly after `appendManagedEvents()` has persisted the corresponding
   * `host-seq:<N>` events, guarding multi-part events split across flush slices so a crash after an
   * unrelated `mutate()` can never skip unflushed hosted output.
   */
  private advancePersistedHostSeq(flushed: ReadonlyArray<Omit<ManagedEvent, 'seq' | 'id'>>): void {
    const maxByAction = new Map<string, number>();
    for (const e of flushed) {
      if (!e.actionId) continue;
      const seq = parseHostSeq(e.sourceId);
      if (seq === undefined) continue;
      const prev = maxByAction.get(e.actionId) ?? 0;
      if (seq > prev) maxByAction.set(e.actionId, seq);
    }
    if (!maxByAction.size) return;
    for (const actionId of [...maxByAction.keys()]) {
      let minPending: number | undefined;
      for (const p of this.pendingEvents) {
        if (p.actionId !== actionId) continue;
        const pSeq = parseHostSeq(p.sourceId);
        if (pSeq !== undefined && (minPending === undefined || pSeq < minPending)) minPending = pSeq;
      }
      if (minPending !== undefined) {
        const cap = minPending - 1;
        let cappedMax = 0;
        for (const e of flushed) {
          if (e.actionId !== actionId) continue;
          const seq = parseHostSeq(e.sourceId);
          if (seq !== undefined && seq <= cap && seq > cappedMax) cappedMax = seq;
        }
        if (cappedMax > 0) maxByAction.set(actionId, cappedMax);
        else maxByAction.delete(actionId);
      }
    }
    if (!maxByAction.size) return;
    for (const [actionId, seq] of maxByAction) {
      const action = this.state.actions.find((a) => a.id === actionId);
      if (action && seq > (action.hostLastSeq ?? 0)) {
        this.note(() => {
          if (seq > (action.hostLastSeq ?? 0)) action.hostLastSeq = seq;
        });
      }
    }
  }
  /*
   * Live delivery (package A, 2026-11-12; shared/live.ts, server/live/routes.ts). The page's stream reads each event as the
   * adapter reports it instead of waiting up to 100 ms for flush() and the fsync, then for the next poll: event() publishes
   * every piece it queues, numbered by this start's live counter, and flush() says after each journal append up to which
   * number the published pieces are in the journal now (FIFO: pendingEvents is drained from the front), dropped as duplicates
   * included. Nothing here touches the journal, its seq numbers, a cursor or recovery: a provisional piece is display only,
   * and a page drops it at `covered`. Listeners are the open streams; with none, nothing is numbered or kept.
   */
  private liveCount = 0;
  private readonly liveNumbers = new WeakMap<object, number>();
  private readonly liveListeners = new Set<(message: { kind: 'event'; live: number; event: Omit<ManagedEvent, 'seq' | 'id'> } | { kind: 'covered'; through: number }) => void>();
  private readonly changeListeners = new Set<() => void>();
  private liveCovered = 0;
  /** Provisional events as they are queued, and the coverage marks after each journal append (server/live/routes.ts). */
  onLive(listener: (message: { kind: 'event'; live: number; event: Omit<ManagedEvent, 'seq' | 'id'> } | { kind: 'covered'; through: number }) => void): () => void { this.liveListeners.add(listener); return () => { this.liveListeners.delete(listener); }; }
  /** Called after every durable change of the managed state (a session, an action, a request): the stream works out whose. */
  onChange(listener: () => void): () => void { this.changeListeners.add(listener); return () => { this.changeListeners.delete(listener); }; }
  private publishLive(values: ReadonlyArray<Omit<ManagedEvent, 'seq' | 'id'>>) {
    if (!this.liveListeners.size) return;
    for (const event of values) {
      const live = ++this.liveCount; this.liveNumbers.set(event, live);
      for (const listener of this.liveListeners) { try { listener({ kind: 'event', live, event }); } catch { /* a stream never affects the turn */ } }
    }
  }
  private coverLive(through: number) {
    if (through <= this.liveCovered) return;
    this.liveCovered = through;
    for (const listener of this.liveListeners) { try { listener({ kind: 'covered', through }); } catch { /* a stream never affects the turn */ } }
  }
  private changed() { for (const listener of this.changeListeners) { try { listener(); } catch { /* an observer never affects the change */ } } }
  /**
   * What the page's snapshot of one conversation shows besides its events, as a short string that changes whenever that
   * does: the session's turn and state, each retained action's delivery, stage and error, its requests, its custody. The
   * stream compares it after a change to tell the page to read the snapshot again. undefined: no such conversation.
   */
  liveRevision(id: string): string | undefined {
    const s = this.state.sessions.find(item => item.id === id);
    if (!s) return undefined;
    let out = `${s.version}|${s.execution}|${s.connection}|${s.updatedAt}|${s.activeAction ?? ''}|${s.archivedAt ?? ''}|${s.error?.length ?? 0}`;
    for (const a of this.state.actions) if (a.sessionId === id) out += `|${a.id}:${a.delivery}:${a.stage ?? ''}:${a.failureCode ?? ''}:${a.error?.length ?? 0}:${a.terminalResult?.state ?? ''}:${a.updatedAt}`;
    for (const r of this.state.requests) if (r.sessionId === id) out += `|${r.id}:${r.state}`;
    // a runtime started ahead of a send (package C): starting, then ready, for the word near the composer
    const warm = this.warmState(id); if (warm) out += `|warm:${warm}`;
    // its components (2026-11-25): kept outside state.json, so each save moves this by itself (a reply's delivery moves
    // with its action above)
    try { out += `|c:${this.componentStore.revision(id)}`; } catch { /* none readable: nothing to compare */ }
    const custody = this.custody.get(id);
    return custody ? `${out}|${custody.actionId}:${custody.state}:${custody.revision}` : out;
  }
  private assertCapacity() { this.deps.operations.managedHistory.assertCapacity(); this.deps.operations.archiveManaged(); if (this.state.actions.length >= LIMITS.actions) throw coded('Unresolved command capacity reached; safety controls remain available.', 'UNAVAILABLE'); }
  private touch(actionId: string) {
    clearTimeout(this.idleTimers.get(actionId));
    // the idle limit is for a turn that has gone quiet: once its runtime has reported its result (finished() cleared the
    // timer), a late record never sets it again, so it never marks a finished turn's job to be ended (review of 2026-11-11)
    const live = this.handles.get(actionId); if (!live || this.reported.has(actionId)) return;
    // a turn waiting on the person has gone quiet on purpose: its idle limit starts again once it no longer waits
    if (this.waitingOnPerson(actionId)) { this.idleTimers.delete(actionId); return; }
    this.idleTimers.set(actionId, setTimeout(() => { runtimeJobs.force(live.handle.generation); void this.interrupt(live.turn.sessionId!, 'the 30-minute idle limit').catch(() => undefined).finally(() => live.handle.close().catch(() => undefined)); }, 30 * 60_000));
  }
  private requestActive(r: PendingRequest) { return ['pending', 'responding', 'sent'].includes(r.state) && this.controls.has(r.id) && this.handles.has(r.actionId); }
  private trim() {
    // Unknown receipts stay in immutable request history; they confer no live response authority.
    if (this.state.requests.length >= LIMITS.requests) {
      const inactive = this.state.requests.filter(r => !this.requestActive(r));
      if (Date.now() < this.requestArchiveRetryAt) return;
      try { this.deps.operations.managedHistory.archiveRequests(inactive.slice(0, -200)); this.requestArchiveWarning = undefined; }
      catch (error) {
        if ((error as { essentialHistory?: boolean }).essentialHistory) throw error;
        this.requestArchiveRetryAt = Date.now() + 60_000; this.requestArchiveWarning = 'Request archival is delayed. Existing records remain in the bounded active store; retry is backed off for one minute. Existing safety responses remain available.'; return;
      }
      const kept = new Set(inactive.slice(-200));
      this.state.requests = this.state.requests.filter(r => this.requestActive(r) || kept.has(r));
    }
  }
  snapshot(id: string, cursor = 0): ManagedSnapshot {
    this.flushInBackground(); const session = this.get(id), all = this.state.events.filter((e) => e.sessionId === id && e.detail?.aosMessageComplete !== true);
    const position = this.deps.operations.managedHistory.cursors[id] ?? { last: all.at(-1)?.seq ?? 0, trimmedThrough: 0 };
    const reset = cursor > 0 && (cursor < position.trimmedThrough || cursor > position.last);
    const available = reset || !cursor ? all : all.filter((e) => e.seq > cursor);
    const page = available.slice(0, 500), hasMore = available.length > page.length;
    const ranges = this.state.retainedRanges;
    const events = ranges?.length ? page.map(e => ranges.some(([start, end]) => e.seq >= start && e.seq < end)
      ? { ...e, outsideRestore: true as const } : e) : page;
    const requests = this.state.requests.filter(r => r.sessionId === id), unresolved = new Set(['pending', 'responding', 'sent', 'unknown']);
    const retained = new Set(requests.filter(r => !unresolved.has(r.state)).slice(-60));
    // a runtime this service started ahead of a send and still holds is shown as `warm`, with the session's own settled
    // record as its custody: it is no turn's runtime and asks nothing of the owner (one that could not be ended is shown as it is)
    const held = this.custody.get(id), custody = held && this.warmRecord(id, held) ? held.warm?.prior : held, runtime = this.handles.get(custody?.actionId ?? '')?.handle;
    const warm = this.warmState(session.id);
    const projectedSession = this.projectReadSession(this.withHeld(session));
    const projectedActions = this.projectV3UnknownActions(session, this.state.actions.filter((a) => a.sessionId === id).slice(-100));
    return { session: projectedSession, actions: projectedActions, requests: requests.filter(r => unresolved.has(r.state) || retained.has(r)), events, cursor: hasMore ? events.at(-1)!.seq : position.last, reset, hasMore, custody, custodyUnavailable: this.custody.unavailable, custodyRecoveryAvailable: this.custody.recoveryAvailable(), availability: (session.provider === 'cursor' ? 'Cursor (removed)' : this.availability()) ?? (session.binding.nativeIdentityRequired && !session.binding.nativeId ? missingIdentity : undefined), maintenanceWarning: this.requestArchiveWarning ?? this.deps.operations.maintenanceWarning, ownedRuntimeAvailable: custody?.openCodeProbe ? canRetryOpenCodeProbe(custody.openCodeProbe) : !!runtime?.endOwned && runtime.generation === custody?.generation && custody?.ending?.state !== 'completed', shuttingDown: this.quitting, ...(warm ? { warm } : {}), ...(position.trimmedThrough ? { earlier: true as const } : {}), ...(this.kept.has(id) ? { kept: this.kept.forSession(id) } : {}), ...this.componentsShown(session.id) };
  }
  /** Read-only, for teams: what one session is doing now, without copying its events (state chips poll this). */
  /** The shared owned-runtime slots (legacy and managed turns): rooms admit only while one is free. */
  slotSnapshot(): { limit: number; held: number } { const s = this.deps.providers.runner.owned.snapshot(); return { limit: s.limit, held: s.held }; }
  /** A message of this session waits for its next turn (sent from its own conversation, outside any room). */
  hasPending(id: string): boolean { return this.state.actions.some(a => a.sessionId === id && a.delivery === 'pending'); }
  /** Read-only, for Home's digest (upgrade plan 2.5): what this app's own records say of one session after `since`: its
   * execution now, the messages the runtime took (acknowledged, or going in now), and the newest thing it said that the
   * retained events still hold. Nothing is flushed, marked or sent. */
  digestFacts(id: string, since: string): { execution: ExecutionState; sends: number; said?: { text: string; at: string }; error?: string } | undefined {
    const s = this.state.sessions.find((item) => item.id === id || item.key === id);
    if (!s) return undefined;
    const sends = this.state.actions.filter((a) => a.sessionId === s.id && a.kind === 'send' && a.createdAt > since && (a.delivery === 'acknowledged' || a.delivery === 'transmitting')).length;
    let said: { text: string; at: string } | undefined;
    for (let i = this.state.events.length - 1; i >= 0 && !said; i--) {
      const e = this.state.events[i]!, at = e.at ?? e.observedAt;
      // the events are kept in the order they were observed
      if (e.observedAt <= since) break;
      if (e.sessionId === s.id && e.kind === 'text' && !e.parentId && e.detail?.aosMessageComplete !== true && e.text.trim()) said = { text: e.text, at };
    }
    return { execution: s.execution, sends, ...(said ? { said } : {}), ...(s.error ? { error: s.error } : {}) };
  }
  /**
   * Carry on (upgrade plan addition A): the limit a turn ended at, from its runtime's own report and, for a failed or
   * unknown turn, the provider's usage reading at this moment. The provider's words are redacted as any error is. Never
   * throws: a finding that cannot be made is none.
   */
  private recognise(s: ManagedSession, result: Awaited<RuntimeHandle['done']>): LimitFinding | undefined {
    if (result.state !== 'failed' && result.state !== 'unknown') return undefined;
    try {
      const signal = result.signal ? { ...result.signal, ...(result.signal.words ? { words: safe(result.signal.words) } : {}) } : undefined;
      // only the providers the app holds readings for (Claude, Codex, Grok); the others have none to read
      let reading: ExhaustedReading | undefined;
      try { reading = ['claude', 'codex', 'grok'].includes(s.provider) ? this.deps.usageReading?.(s.provider) : undefined; } catch { reading = undefined; }
      return recognizeLimit({ runtime: limitRuntime(s.provider, s.config.localRuntime), state: result.state, ...(result.error ? { error: safe(result.error) } : {}), ...(signal ? { signal } : {}), ...(reading ? { reading } : {}) });
    } catch { return undefined; }
  }
  /** The limit this conversation's newest send stopped at, with that send; undefined when it recognised none, or a newer
   * send has been made since (the owner carried on here). Read only. */
  limitOf(id: string): { action: ManagedAction; limit: LimitFinding } | undefined {
    const s = this.get(id);
    for (let i = this.state.actions.length - 1; i >= 0; i--) {
      const a = this.state.actions[i]!;
      if (a.sessionId !== s.id || a.kind !== 'send') continue;
      return a.limit ? { action: a, limit: a.limit } : undefined;
    }
    return undefined;
  }
  /** Where the task went from the send that stopped at a limit (one record per outbox entry, newest ten kept). */
  recordCarryOn(actionId: string, record: CarryOnRecord): void {
    this.assertOpen();
    const a = this.state.actions.find(x => x.id === actionId);
    if (!a?.limit) throw coded('There’s no saved limit for that reply.', 'CONFLICT');
    this.mutate(() => { a.limit = { ...a.limit!, handedTo: [...(a.limit!.handedTo ?? []).filter(r => r.dispatchId !== record.dispatchId), record].slice(-10) }; a.updatedAt = now(); });
  }
  /** Display only, for rooms: the model, reasoning and policy one retained send was made with (hot actions only), and
   * whether it ran Trusted in Standard Local, with every tool whatever its role (2026-11-12). */
  actionRuntime(actionId: string): { model: string; effort?: string; policy: ManagedConfig['policy']; allTools?: true } | undefined {
    const a = this.state.actions.find(x => x.id === actionId);
    if (!a?.config) return undefined;
    const provider = this.state.sessions.find(s => s.id === a.sessionId)?.provider;
    return { model: a.config.model, ...(a.config.effort ? { effort: a.config.effort } : {}), policy: a.config.policy, ...(provider && runsTrusted(provider, a.config) ? { allTools: true as const } : {}) };
  }
  /** The conversation a create request with this exact idempotency key made, if any (withdrawing a failed team move). */
  sessionForKey(key: string): ManagedSession | undefined { const id = sha256(`managed-create:${key}`).slice(0, 32); return this.state.sessions.find(s => s.id === id); }
  /** For a team's project change: why this conversation is not between turns with nothing queued and its runtime
   * custody resolved (undefined when it is). Read-only. */
  unsettledReason(id: string): string | undefined {
    const s = this.get(id), custody = this.custody.get(id);
    if (this.deps.operations.identityHoldReason(s.id)) return 'has unresolved ownership';
    if (ACTIVE.has(s.execution) || this.starting.has(s.id) || this.attached(s.id)) return 'is in a turn';
    if (s.execution === 'unknown' || this.unresolvedV3Unknown(s)) return 'has a turn with an unknown outcome';
    if (this.state.actions.some(a => a.sessionId === id && a.delivery === 'pending')) return 'has a message queued for its next turn';
    if (custody && !['released', 'attested'].includes(custody.state) && !this.warmRecord(id, custody)) return 'may still have a program running in its folder';
    if (this.state.requests.some(r => r.sessionId === id && ['pending', 'responding', 'sent'].includes(r.state))) return 'has a request waiting for you';
    return undefined;
  }
  /** Reconcile the narrow durable contradiction a crashed or disconnected adapter can leave: custody observed the owned
   * runtime exit before input submission, while the operational action still reads as transmitting. This never guesses
   * about a submitted turn and is safe to call before archiving a guide. */
  reconcileReleasedBeforeSubmission(id: string): boolean {
    const s = this.get(id), custody = this.custody.get(id), action = s.activeAction ? this.state.actions.find(a => a.id === s.activeAction) : undefined;
    if (!action || !releasedBeforeSubmission(s, action, custody)) return false;
    const error = releasedBeforeSubmissionError(action);
    this.mutate(() => {
      action.delivery = 'failed'; action.stage = 'terminal'; action.error = error; action.terminalResult = { state: 'failed', error }; action.updatedAt = now();
      s.execution = 'failed'; delete s.activeAction; s.error = error; s.updatedAt = now();
    });
    return true;
  }
  /** For a team's project change: the exact folder a new managed conversation of that project would work in, checked
   * against the same boundaries as creation (ordinary local path, protected roots, the canonical vault). Changes nothing. */
  checkLocation(cwd: string): string {
    if (!supportedManagedPath(cwd)) throw coded('Choose a regular work folder on this PC.', 'FORBIDDEN');
    const real = this.validateScope(cwd), vault = this.deps.config.vaultPath;
    if (vault && (isInside(real, realpathLenient(vault)) || isInside(realpathLenient(vault), real))) throw coded('Choose a working folder separate from your notes folder. Neither folder can contain the other.', 'FORBIDDEN');
    return real;
  }
  liveView(id: string): { execution: ManagedSession['execution']; pending: number; tools: boolean; custodyHeld: boolean; cleanupPending?: boolean; blockers?: number; helperBlocked?: boolean; activeAction?: string } {
    // a runtime started ahead of a send (package C) holds nothing a view should show: the session's own record stands for it
    const s = this.get(id), held = this.custody.get(id), custody = held && this.warmRecord(id, held) ? held.warm?.prior : held;
    const pending = this.state.requests.filter(r => r.sessionId === id && r.state === 'pending').length;
    let tools = false;
    // The newest record of the active turn decides: an open tool call means "running tools", text means "working".
    if (s.activeAction) for (const e of [...this.pendingEvents].reverse().concat([...this.state.events].reverse())) {
      if (e.sessionId !== id || e.actionId !== s.activeAction) continue;
      if (e.kind === 'text') break;
      if (e.kind === 'tool' || e.kind === 'change') { tools = e.detail?.phase !== 'completed'; break; }
    }
    // cleanupPending: the runtime did not exit within its grace after the turn. Its recorded blockers (if any) are exact
    // processes of its job that Agentic OS did not end by itself; the user can end one from the runtime card.
    const blockers = custody?.state === 'cleanup-pending' ? custody.tree?.blockers ?? [] : [];
    const projected = this.projectV3UnknownSession(s);
    return { execution: projected.execution, pending, tools, custodyHeld: !!custody && !['released', 'attested'].includes(custody.state), ...(custody?.state === 'cleanup-pending' ? { cleanupPending: true, blockers: blockers.length, ...(blockers.some(b => b.role === 'fs-helper') ? { helperBlocked: true } : {}) } : {}), activeAction: projected.activeAction };
  }
  /** Read-only, for shared rooms: the send action created under an exact idempotency key, if any. */
  sendActionId(key: string): string | undefined {
    const action = this.state.actions.find(a => a.key === key) ?? this.deps.operations.managedHistory.action(key);
    return action?.kind === 'send' ? action.id : undefined;
  }
  /** Read-only, for shared rooms: one exact send action and whether it has settled. An uncertain outcome counts as
   * settled for the room; the conversation itself keeps its fence until the user resolves it there. */
  actionOutcome(actionId: string): { action: ManagedAction; session: ManagedSession; settled: boolean; uncertain: boolean } | undefined {
    const action = this.state.actions.find(a => a.id === actionId) ?? this.deps.operations.managedHistory.actionById(actionId);
    if (!action || action.kind !== 'send') return undefined;
    const session = this.get(action.sessionId);
    const uncertain = action.delivery === 'unknown' || action.terminalResult?.state === 'unknown';
    const settled = uncertain || session.activeAction !== action.id && (action.stage === 'terminal' || ['failed', 'cancelled', 'held'].includes(action.delivery) || !!action.terminalResult);
    return { action, session, settled, uncertain };
  }
  /** Read-only, for shared rooms: reply text an action streamed after a retained event, read incrementally while it
   * runs. complete is false when earlier events of this action may already have left the bounded hot window. */
  actionText(actionId: string, afterSeq = 0, prevItem?: string): { text: string; lastSeq: number; lastItem?: string; complete: boolean; started: boolean } {
    const events = this.state.events, oldest = events[0]?.seq ?? Number.MAX_SAFE_INTEGER;
    // The start event is recorded when the turn launches (later for a queued turn). Its absence means the start was
    // trimmed only when text of the same action is already retained without it.
    const userRetained = events.some(e => e.actionId === actionId && e.kind === 'user'), hasText = events.some(e => e.actionId === actionId && e.kind === 'text');
    const complete = afterSeq > 0 ? oldest <= afterSeq + 1 : userRetained || !hasText;
    const started = userRetained || hasText;
    let text = '', lastSeq = afterSeq, lastItem = prevItem;
    for (const e of events) {
      if (e.seq <= afterSeq || e.actionId !== actionId || e.kind !== 'text') continue;
      // Separate assistant items (Codex commentary, then its answer) instead of running them together.
      if ((text || prevItem) && e.itemId && lastItem && e.itemId !== lastItem) text += '\n\n';
      text += e.text; lastSeq = e.seq; lastItem = e.itemId ?? lastItem;
    }
    return { text, lastSeq, lastItem, complete, started };
  }
  /** Who else holds this agent's native session now (desktop-bridge.ts); undefined without a bridge or when no one does. */
  heldBy(s: ManagedSession): HeldBy | undefined {
    if (!this.deps.bridge || !s.binding.nativeId) return undefined;
    // its own runtime started ahead of a send is no other front end (the write gates already leave its processes out):
    // once custody has its process identity, by that identity; while it is still starting and before that identity is
    // recorded (Claude Code may have registered it already), as an own turn's start is read, for this display only
    const own = this.ownProcesses(s), warm = this.warm.get(s.id);
    const ownTurn = ACTIVE.has(s.execution) || this.starting.has(s.id) || this.attached(s.id) || (warm?.state === 'starting' && !own.length);
    const ends = this.state.actions.filter(a => a.sessionId === s.id && a.kind === 'send').map(a => a.updatedAt);
    const lastOwnEnd = [...ends, s.updatedAt].sort().at(-1);
    let held: HeldBy | undefined;
    try { held = this.deps.bridge.heldBy(s, { ownTurn, lastOwnEnd, own }); } catch { return undefined; }
    if (held?.holder === 'claude-code' && !own.length) this.providerV3?.retryClaudeWriter(s.id, s.binding.nativeId);
    return held;
  }
  /** A copy of the session for a response, with `heldBy` and any unprojected V3 unknown turn filled in; the stored record never carries them. */
  withHeld(s: ManagedSession): ManagedSession {
    const projected = this.projectV3UnknownSession(s);
    const heldBy = this.heldBy(s);
    // Some adapters stream text before they can prove acknowledgement. This
    // hint belongs only to the response. Never advance execution or delivery here.
    if (projected.execution === 'starting' && s.activeAction && s.binding.generation) {
      const ownText = (e: Omit<ManagedEvent, 'seq' | 'id'>) => e.sessionId === s.id && e.actionId === s.activeAction
        && e.generation === s.binding.generation && e.kind === 'text' && !e.parentId && !e.detail?.fromStore && !!e.text.trim();
      if (this.pendingEvents.some(ownText) || this.state.events.some(ownText)) return { ...projected, ...(heldBy ? { heldBy } : {}), streamingReply: true };
    }
    return heldBy ? { ...projected, heldBy } : projected;
  }
  /** Open in Claude app (wave 5 P1): every open is the user's click, one POST. Copies the transcript into Agentic OS's
   * data, records the hand-over, then starts `claude --desktop --resume <id>` in a terminal. */
  openInClaudeApp(id: string) {
    this.assertOpen(id);
    const s = this.get(id);
    if (!this.deps.bridge) throw coded('You can’t open this conversation in the Claude app from here.', 'UNSUPPORTED');
    if (ACTIVE.has(s.execution) || this.starting.has(s.id) || this.attached(s.id) || this.state.actions.some(a => a.sessionId === s.id && a.delivery === 'pending')) throw coded('This agent is replying here or waiting to start. Open the conversation in the Claude app when the reply is finished.', 'CONFLICT');
    const record = this.custody.get(s.id);
    if (record && !['released', 'attested'].includes(record.state)) throw coded('This agent’s AI tool hasn’t been confirmed stopped. Check it in Unfinished programs first.', 'CONFLICT');
    const out = this.deps.bridge.open(s, this.deps.providers.resolve('claude'));
    this.deps.store.appendEvent({ type: 'agent.desktop-open', entityType: 'session', entityId: s.key, projectId: s.projectId, actor: { kind: 'user', name: 'user' }, summary: `Opened managed agent “${s.title}” in the Claude app (${out.command})` });
    return { ...out, session: this.withHeld(s) };
  }
  /** Take-back after the Claude app released it (wave 5 P1): turns resume it through the SDK adapter again. */
  takeBack(id: string) {
    this.assertOpen(id);
    const s = this.get(id);
    if (!this.deps.bridge) throw coded('Take-back is not available in this service.', 'UNSUPPORTED');
    const out = this.deps.bridge.takeBack(s);
    this.deps.store.appendEvent({ type: 'agent.desktop-take-back', entityType: 'session', entityId: s.key, projectId: s.projectId, actor: { kind: 'user', name: 'user' }, summary: `Took managed agent “${s.title}” back from the Claude app${out.restored ? ', restoring Lattice Aspect’s copy of its transcript' : ''}` });
    return { ...out, session: this.withHeld(s) };
  }
  summary(s: ManagedSession): AgentSummary {
    // The Agents row (wave 5 P1): a session living in the Claude or Codex app reads as that app's ("Lives in the … app");
    // one the Claude app holds or has not given back offers nothing to send, with the "Lives in" words as the reason.
    const held = this.heldBy(s), native = s.binding.nativeId;
    const app = native && held?.holder === 'claude-app' && held.state !== 'released' ? { sessionId: `local_${native}`, archived: false, link: claudeAppLink(`local_${native}`) ?? '', current: true }
      : native && held?.holder === 'codex-app' ? { sessionId: native, archived: false, link: codexAppLink(native) ?? '', current: true } : undefined;
    const plain = this.plainSummary(s);
    const identity = this.deps.operations.identityHoldReason(s.id);
    if (identity) return { ...plain, send: [], sendBlockedReason: identity };
    if (held?.blocksSend) return { ...plain, send: [], sendBlockedReason: `${held.label}. ${held.detail}`, ...(app ? { app } : {}) };
    return app ? { ...plain, app } : plain;
  }
  private plainSummary(s: ManagedSession): AgentSummary {
    const unknownV3 = this.unresolvedV3Unknown(s);
    const activation = this.activation(s.provider, 'view');
    const blocked = activation || s.archivedAt || s.execution === 'unknown' || !!unknownV3;
    const blockedReason = activation ?? s.error ?? (unknownV3 ? (unknownV3.error ?? `Unresolved unknown turn (${unknownV3.operationId}) in Provider V3 ledger.`) : undefined);
    return { key: s.key, provider: s.provider, sessionId: s.id, title: s.title, cwd: s.cwd, projectId: s.projectId, managedId: s.id, managedPolicy: { version: s.configVersion, policy: s.config.policy, generation: s.binding.generation, contextHash: s.context?.submittedHash, ...(runsTrusted(s.provider, s.config) ? { allTools: true as const } : {}) }, origin: 'agentic-os', state: ACTIVE.has(s.execution) ? 'working' : 'ended', stateSource: 'agentic-os', model: s.config.model, effort: s.config.effort, lastActivityAt: s.updatedAt, canOpenTerminal: false, turn: s.activeAction ? this.handles.get(s.activeAction)?.turn : undefined, send: blocked ? [] : [{ mode: 'continue', label: 'Send', detail: 'Managed native continuation; queued for the next turn when busy.', status: 'implemented-unverified', permissions: [editingTools(s.provider, s.config) ? 'edits' : 'read-only'] }], sendBlockedReason: blockedReason };
  }
  /** The session's retained tool events, oldest first: where its own plan is read from (shared/plan.ts). */
  toolEvents(s: ManagedSession): ManagedEvent[] {
    this.flushInBackground();
    return this.state.events.filter((e) => e.sessionId === s.id && e.kind === 'tool');
  }
  /** The session's retained tool and change events, oldest first: what a carry-on reads the files it touched from. */
  workEvents(s: ManagedSession): ManagedEvent[] {
    this.flushInBackground();
    return this.state.events.filter((e) => e.sessionId === s.id && (e.kind === 'tool' || e.kind === 'change'));
  }
  transcript(s: ManagedSession): AgentTranscriptPage {
    this.flushInBackground(); const records = this.state.events.filter((e) => e.sessionId === s.id && e.detail?.aosMessageComplete !== true).slice(-400), cursor = this.state.nextSeq - 1;
    return { key: s.key, start: records[0]?.seq ?? 0, end: cursor, size: cursor, hasEarlier: false, meta: { title: s.title, model: s.config.model, cwd: s.cwd, turnOpen: ACTIVE.has(s.execution) }, events: records.map((e) => {
      const tool = e.kind === 'tool' || e.kind === 'change';
      return { id: `${e.seq}:0`, at: e.at ?? e.observedAt, role: e.kind === 'user' ? 'user' as const : e.kind === 'text' ? 'assistant' as const : tool ? 'tool' as const : 'system' as const, kind: tool ? e.detail?.phase === 'completed' ? 'tool_result' as const : 'tool_call' as const : e.kind === 'diagnostic' ? 'status' as const : 'text' as const, text: e.text, ...(tool ? { tool: { name: String(e.detail?.name ?? e.detail?.type ?? e.text), callId: e.itemId, summary: String(e.detail?.command ?? e.text) }, isError: e.detail?.error === true } : {}), sidechain: !!e.parentId, handoff: e.detail?.provenance === 'handoff' };
    }) };
  }
  private turn(a: ManagedAction, s: ManagedSession): AgentTurn { return { id: a.id, key: s.key, provider: s.provider, sessionId: s.id, kind: 'continue', permission: s.config.policy === 'workspace' ? 'edits' : 'read-only', cwd: s.cwd, message: a.text ?? '', model: s.config.model, effort: s.config.effort, projectId: s.projectId, startedAt: a.createdAt, state: 'running', dispatchId: a.dispatchId }; }
  async delivery(id: string, text: string, dispatchId: string, opts: { admitted?: Release; hooks?: TurnHooks }): Promise<AgentTurn> {
    let a: ManagedAction;
    try { a = await this.send(id, { idempotencyKey: `dispatch:${dispatchId}`, text, dispatchId }, opts); }
    catch (error) { opts.admitted?.(); throw error; }
    const live = this.handles.get(a.id);
    if (a.delivery === 'acknowledged') return live?.turn ?? { ...this.turn(a, this.get(id)), state: 'done' };
    if (['unknown', 'failed', 'cancelled', 'held'].includes(a.delivery)) throw coded(a.error ?? 'Delivery not acknowledged.', a.delivery === 'unknown' ? 'UNKNOWN' : a.failureCode ?? 'PROVIDER_REFUSED');
    return new Promise((resolve, reject) => { this.ackWaiters.set(a.id, { resolve, reject }); });
  }
  async shutdown(options?: { readonly preserveHosted?: boolean; readonly deferRuntimeJobsStop?: boolean }) {
    const preserveHosted = Boolean(options?.preserveHosted);
    this.closing = true; this.quitting = true;
    const isHostedHandle = (actionId: string, live: { handle: RuntimeHandle; hosted?: boolean }) =>
      preserveHosted && Boolean(live.hosted || live.handle.isHosted?.() || this.providerV3?.isHostedOperationActive(actionId));
    if (preserveHosted) {
      this.detachedHosted = true;
      for (const [actionId, live] of this.handles) {
        if (isHostedHandle(actionId, live)) this.detachedHostedActions.add(actionId);
      }
    }
    // Item #5: Export active hosted turns' tool-bridge tokens BEFORE endTurn() clears in-memory registry.
    if (preserveHosted && this.deps.turnTools) {
      const tokensToSave: PersistedTurnBridgeTokenEntry[] = [];
      for (const [actionId, live] of this.handles) {
        if (!live.turn.sessionId || !isHostedHandle(actionId, live)) continue;
        const exported = this.deps.turnTools.registry.exportToken(live.turn.sessionId);
        if (exported) {
          tokensToSave.push({
            sessionId: live.turn.sessionId,
            actionId,
            token: exported.token,
            ...(exported.forTurn !== undefined ? { forTurn: exported.forTurn } : {}),
          });
        }
      }
      try { writeTurnBridgeTokens(this.deps.config.dataDir, tokensToSave, DEFAULT_HOST_ORPHAN_GRACE_MS); } catch { /* best effort */ }
    } else if (!preserveHosted) {
      removeTurnBridgeTokens(this.deps.config.dataDir);
    }
    // runtimes started ahead of a send end first (package C): each is closed and its custody put back, joined below with the
    // admission work it is tracked in
    for (const entry of [...this.warm.values()]) if (entry.state !== 'adopted') void this.retireWarm(entry, 'Lattice Aspect is closing');
    clearInterval(this.warmSweep); this.warmSweep = undefined;
    for (const [actionId, live] of this.handles) if (live.turn.sessionId) this.deps.turnTools?.registry.endTurn(live.turn.sessionId, actionId);
    for (const timer of this.observationRetries.values()) clearTimeout(timer); this.observationRetries.clear(); this.observationTries.clear();
    for (const timer of this.cleanupRetries.values()) clearTimeout(timer); this.cleanupRetries.clear();
    for (const ctl of this.admission.values()) ctl.abort();
    // mutate() checkpoints the entire operational store, including a synchronous
    // SQLite commit. An idle Quit has no cancellation or pending note to save.
    if (!this.faulted && !this.deps.operations.readOnly && (this.noteTimer || this.state.actions.some(a => this.canCancel(a)))) {
      this.mutate(() => { for (const a of this.state.actions) if (this.canCancel(a)) this.markCancelled(a, 'Service stopped before transmission.'); });
    }
    for (const [id, waiter] of this.ackWaiters) { const a = this.state.actions.find((item) => item.id === id); waiter.reject(coded('Service is closing; nothing will be replayed.', a?.delivery === 'cancelled' ? 'CANCELLED' : 'UNKNOWN')); } this.ackWaiters.clear();
    // Admission may be inside maintenance or a writer check. Joining it prevents a late launch
    // or a late maintenance write after the service has relinquished its data-folder authority.
    while (this.admissionWork.size) await Promise.allSettled([...this.admissionWork]);
    const hostedEntries: Array<[string, { handle: RuntimeHandle; release: Release; turn: AgentTurn; hooks?: TurnHooks; hosted?: boolean }]> = [];
    for (const entry of this.handles.entries()) {
      if (isHostedHandle(entry[0], entry[1])) hostedEntries.push(entry);
    }
    if (hostedEntries.length > 0) {
      for (const [actionId, live] of hostedEntries) {
        clearTimeout(this.watchdogs.get(actionId)); this.watchdogs.delete(actionId); this.watchdogPlans.delete(actionId);
        clearTimeout(this.idleTimers.get(actionId)); this.idleTimers.delete(actionId);
        this.handles.delete(actionId);
        try { live.release(); } catch { /* slot release only; custody remains held for reattach */ }
      }
      if (!this.faulted && !this.deps.operations.readOnly) {
        try { await this.flush(); } catch { /* ignore */ }
      }
      if (this.noteTimer && !this.faulted && !this.deps.operations.readOnly) {
        clearTimeout(this.noteTimer); this.noteTimer = undefined;
        try { this.mutate(() => undefined); } catch { /* mutate seals execution */ }
      }
    }
    // Quit is a forced end: each runtime that exits takes what is left of its job with it. One that cannot exit is still
    // recorded unresolved (the explicit Quit choice), never ended here.
    for (const [actionId, live] of this.handles.entries()) if (!isHostedHandle(actionId, live)) runtimeJobs.force(live.handle.generation);
    await Promise.all([...this.handles.entries()].filter(([actionId, live]) => !isHostedHandle(actionId, live)).map(async ([, live]) => { try { await live.handle.interrupt(); } catch { /* close still cleans only the owned process */ } }));
    // A runtime that still cannot exit keeps its exact blockers (job evidence) on the custody record for the next start.
    // Quit (the owner, 2026-11-06): close's own bounded waits are the graceful period; a runtime still running after them is
    // ended by force only when its job and exact identity are verified (forceOnQuit), otherwise it stays unresolved.
    try { await Promise.all([...this.handles.entries()].filter(([actionId, live]) => !isHostedHandle(actionId, live)).map(([actionId, live]) => live.handle.close().catch(async (error) => { if (await this.forceOnQuit(actionId, live.handle)) return; const tree = live.handle.tree?.(); if (tree && live.turn.sessionId) { try { this.custody.tree(live.turn.sessionId, actionId, tree); } catch { /* evidence only */ } } throw error; }))); while (this.finalizations.size) await Promise.allSettled([...this.finalizations]); if (!this.faulted && !this.deps.operations.readOnly) await this.flush(); }
    finally {
      while (this.finalizations.size) await Promise.allSettled([...this.finalizations]);
      if (!this.faulted && !this.deps.operations.readOnly) {
        try { await this.flush(); } catch { /* ignore */ }
      }
      await this.deps.operations.managedHistory.stopMaintenance(); for (const timers of [this.idleTimers, this.watchdogs]) { for (const timer of timers.values()) clearTimeout(timer); timers.clear(); } this.watchdogPlans.clear();
      if (this.noteTimer && !this.faulted && !this.deps.operations.readOnly) {
        clearTimeout(this.noteTimer); this.noteTimer = undefined;
        try { this.mutate(() => undefined); } catch { /* ignore */ }
      } else {
        clearTimeout(this.noteTimer); this.noteTimer = undefined;
      }
      clearTimeout(this.flushTimer); this.flushTimer = undefined;
      // Quit ends what turns left running and this service kept (kept-processes.ts), each by its whole job, before the broker
      // is let go; one not confirmed ended keeps its record for the next start, and its job's lifetime ends it with the service
      clearInterval(this.keptLook); this.keptLook = undefined;
      if (!preserveHosted) await this.kept.endAll('Lattice Aspect quit').catch(() => undefined);
      // Do NOT close Provider V3 sessions while any managed handle remains unresolved; custody must be recorded
      // by recordUnresolvedQuit() first. Owned standalone facades dispose here only when all handles have settled;
      // host-bound facades are disposed by NativeHostsManager.stop() after recordUnresolvedQuit() + detachForQuit().
      if (this.handles.size === 0) {
        const ownedFacade = this.ownedProviderV3;
        this.ownedProviderV3 = undefined;
        this.boundProviderV3 = undefined;
        this.v3SessionInputFingerprints.clear();
        if (ownedFacade) {
          await ownedFacade.dispose(preserveHosted ? { skipRuntimeHostSessions: true } : undefined).catch(() => undefined);
        }
      }
      // The service shares this broker with readers outside the managed action list. Standalone owners
      // still stop it here. During service Quit it must stay attached through the last process-scope close.
      if (!options?.deferRuntimeJobsStop) runtimeJobs.stop();
    }
  }
  /** Managed session IDs that still have an active/unresolved handle after shutdown(). */
  unresolvedSessionIds(): ReadonlySet<string> {
    const ids = new Set<string>();
    for (const live of this.handles.values()) {
      if (live.turn.sessionId) ids.add(live.turn.sessionId);
    }
    return ids;
  }
  private async forceOnQuit(actionId: string, handle: RuntimeHandle): Promise<boolean> {
    const live = this.handles.get(actionId), id = live?.turn.sessionId, record = id ? this.custody.get(id) : undefined;
    if (!id || this.faulted || this.finishedTurn(actionId)) return false;
    if (handle.tree?.()?.job !== 'attached' || !handle.endOwned || !handle.exited || !(record?.actionId === actionId && record.generation === handle.generation && record.processes.length)) return false;
    this.forcedAfterGrace.set(actionId, { by: 'Quit', how: 'quit' });
    try { await handle.endOwned(); } catch { return false; }
    return handle.exited.then(() => true, () => false);
  }
  private recordV3OwnedProcesses(
    sessionId: string,
    actionId: string,
    opts?: { readonly allowWhileClosing?: boolean; readonly includeSharedPool?: boolean },
  ): boolean {
    // Strictly no-op when LATTICE_NATIVE_PROVIDER_BROKER is OFF so default-OFF v1/v2 turns never alter custody.json.
    if (!this.deps.isRustBrokerPid) return false;
    if ((!opts?.allowWhileClosing && this.closing) || this.deps.operations.readOnly) return false;
    const owned = this.providerV3?.getOwnedProcesses(sessionId) ?? [];
    if (owned.length === 0) return false;
    const record = this.custody.get(sessionId);
    if (!record || record.actionId !== actionId || !['reserved', 'owned'].includes(record.state)) return false;
    // Never write Codex's shared pooled app-server PID into a single conversation's live custody record
    // (Scenario 7: ending one conversation's custody must never kill sibling conversations sharing that pool).
    // At Full Quit (`includeSharedPool: true`), recording the previous-boot server PID enables cross-restart reconciliation.
    if (!opts?.includeSharedPool && record.provider === 'codex') return false;
    let recorded = 0;
    for (const id of owned) {
      if (!this.deps.isRustBrokerPid(id)) continue;
      try {
        this.custody.identified(sessionId, actionId, id, 'rust-broker');
        recorded += 1;
      } catch { /* best effort */ }
    }
    return recorded > 0;
  }
  recordUnresolvedQuit(): Set<string> {
    for (const [id, live] of this.handles) {
      if (live.turn.sessionId) {
        this.recordV3OwnedProcesses(live.turn.sessionId, id, { allowWhileClosing: true, includeSharedPool: true });
      }
      const record = this.custody.exact(live.turn.sessionId!, id);
      if (!record.cwd || !record.generation) throw coded('Some unfinished programs can\'t be listed, so quitting can\'t be recorded safely.', 'UNAVAILABLE');
    }
    return new Set(this.custody.persistUnresolvedForQuit(this.boot).map(r => r.actionId));
  }
  detachForQuit(recordUnresolved: boolean) { if (recordUnresolved) this.recordUnresolvedQuit(); this.closing = true; this.faulted = true; this.custody.detachAuthority(); }
}
