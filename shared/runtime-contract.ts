import type { RuntimeKey } from './runtimes.js';
import type { Backend, ManagedConfig } from './unified.js';
import { localRuntimeOf } from './local-runtimes.js';

/**
 * The runtime-adapter contract (upgrade plan 3.1, 2026-11-10): what every runtime Agentic OS drives declares about itself,
 * so a caller can read a capability instead of naming "Claude or Codex". The product rule is "link, never take": the app
 * finds each tool already installed on this PC, reads its version and asks the tool itself whether it is signed in. Where
 * a tool offers no safe way to ask, the state is unknown, never inferred (a credential file existing proves nothing and is
 * never read). Sign-in always happens in the tool's own flow, which a person runs.
 *
 * The declarations are filled by runtimeDeclarations() (server/agents/managed/runtime-contract.ts) from
 * docs/research/runtime-sign-in-probes.md and what each adapter in server/agents/managed implements; where the two
 * disagree the code wins and the declaration's notes say so. Detection (upgrade plan 3.2) fills RuntimeStatus.
 */

export type CapabilityKey = 'start' | 'resume' | 'cancel' | 'attach' | 'stream' | 'tools' | 'team' | 'activity' | 'usage';
export const CAPABILITY_KEYS: readonly CapabilityKey[] = ['start', 'resume', 'cancel', 'attach', 'stream', 'tools', 'team', 'activity', 'usage'];
export const CAPABILITY_LABEL: Record<CapabilityKey, string> = {
  start: 'Start a turn', resume: 'Resume', cancel: 'Cancel', attach: 'Attach files', stream: 'Stream',
  tools: 'Use tools or MCP servers', team: 'Join a team', activity: 'Report activity', usage: 'Report usage',
};

/** yes; no; partly (the detail says what is missing); unknown (nothing in the code or the research proves it either way). */
export type CapabilityState = 'yes' | 'no' | 'partly' | 'unknown';
export interface Capability { state: CapabilityState; detail?: string }

/** Whether the tool holds a sign-in, as the tool itself answered. not-needed: nothing to sign in to (a local model server). */
export type SignedIn = 'yes' | 'no' | 'unknown' | 'not-needed';

/** The Claude subscription names this build recognizes from Claude Code's own status command. */
export const CLAUDE_SUBSCRIPTION_TYPES = ['Claude Max', 'Claude Pro', 'Claude Ultra'] as const;
export type ClaudeSubscriptionType = (typeof CLAUDE_SUBSCRIPTION_TYPES)[number];

/** Which parser a declared probe's answer goes through (server/agents/managed/runtime-contract.ts). */
export type SignInProbeKind = 'claude-auth-status' | 'codex-login-status' | 'opencode-auth-list';

export interface RuntimeSignIn {
  /** The vendor's own sign-in command, which a person runs in a terminal. Agentic OS never runs it. Absent: nothing to sign in to. */
  command?: string;
  /** How that sign-in works, in words (a browser, a device code, the first interactive start). */
  how: string;
  /** The read-only command that asks the tool whether it is signed in. Absent: no safe way to ask, so the state is unknown. */
  probe?: { args: string[]; kind: SignInProbeKind };
  /** Why there is no probe (absent when there is one). */
  noProbe?: string;
}

export interface RuntimeDeclaration {
  key: RuntimeKey;
  label: string;
  /** The program looked for on this PC. Absent: nothing to find (a model server over HTTP). */
  program?: string;
  /** The arguments that print its version. Absent: it is not asked. */
  versionArgs?: string[];
  /** The releases the adapter accepts, in words. */
  accepts: string;
  signIn: RuntimeSignIn;
  capabilities: Record<CapabilityKey, Capability>;
  /** What must hold before a turn can run, besides being installed and signed in. */
  prerequisites: string[];
  /** Where the research and the code disagree (the code wins), and anything else a reader of the declaration must know. */
  notes: string[];
}

/** What detection found for one runtime (upgrade plan 3.2). */
export interface RuntimeStatus {
  key: RuntimeKey;
  label: string;
  installed: boolean;
  /** Where it was found, or what "installed" means for this runtime, or why it was not found. */
  where?: string;
  /** Only the local server manager can confirm a process is running. A saved URL alone cannot. */
  localServerState?: 'running' | 'not-running' | 'configured';
  /** The first line its version command printed. */
  version?: string;
  /** Whether the adapter accepts that release; absent when no version was read. */
  versionAccepted?: boolean;
  /** The release is newer than any this app accepts. */
  versionNewer?: boolean;
  accepts: string;
  signedIn: SignedIn;
  /** Why the state is what it is: what answered, or why nothing could be asked. */
  reason: string;
  /** How it is signed in, as the tool named it (claude.ai, ChatGPT, API key); never an account name or an email. */
  method?: string;
  /** Claude Code's API-provider classification when its safe status command exposed one. Unknown provider names are
   * deliberately reduced to "other"; this is account-routing evidence, never a credential or account identifier. */
  apiProvider?: 'firstParty' | 'other';
  /** Claude's own normalized subscription name, when its safe status command reported one. Absent is never inferred. */
  subscriptionType?: ClaudeSubscriptionType;
  /** A short, allowlisted plan label that Claude Code reported. It is display-only and never authorizes a route. */
  reportedPlan?: string;
  /** A short, allowlisted Claude plan label that this build does not support; never arbitrary CLI output or an authorization input. */
  unrecognizedSubscriptionLabel?: string;
  /** The read-only command that was asked, when one was. */
  probe?: string;
  /** The vendor's own sign-in command, for a person to run. */
  signInCommand?: string;
  checkedAt: string;
}

export interface RuntimeDetectionReport {
  checkedAt: string;
  /** Until when this answer is kept: a read before then runs nothing; Check again asks afresh. */
  freshUntil: string;
  runtimes: RuntimeStatus[];
}

/**
 * How a runtime, in the mode its configuration chooses, reaches Agentic OS's own tools during a turn (the vault tools, the
 * Orchestrator's tools; upgrade plan 3.3, 2026-11-11): the one answer the turn's tools, who may lead a team and the
 * declarations read. native: Claude (an in-process MCP server), Codex (dynamic tools on a new thread) and Local · Strata
 * (Agentic OS runs its every tool call). bridge: the tool bridge, a stdio MCP server the runtime starts for the turn
 * (server/agents/managed/turn-tools.ts): Grok and Local · Hermes (their ACP sessions take MCP servers), Gemini in either
 * mode (its workspace's MCP file, in a folder of the conversation's added with --add-dir; in Project Restricted the rules of
 * that turn allow exactly the bridge, antigravity.ts) and Cursor (a plugin folder of the conversation's passed with
 * --plugin-dir, whose servers need no approval of Cursor's, cursor.ts). Every runtime reaches them since 2026-11-20 (the owner:
 * "I want Cursor and Gemini to have ALL of there tools that we can give them inside of the Agentic OS"); undefined is kept
 * for a runtime added later until its adapter hands the bridge, so a test names it.
 */
export function appToolsChannel(provider: Backend, config?: Partial<Pick<ManagedConfig, 'localRuntime' | 'access'>>): 'native' | 'bridge' | undefined {
  if (provider === 'claude' || provider === 'codex') return 'native';
  if (provider === 'local') return localRuntimeOf(config) === 'hermes' ? 'bridge' : 'native';
  if (provider === 'grok' || provider === 'antigravity' || provider === 'opencode') return 'bridge';
  return undefined;
}

/** Availability for a previously saved runtime. */
export function appToolsAsk(provider: Backend, _config?: Partial<Pick<ManagedConfig, 'approvals' | 'access'>>): string | undefined {
  return provider === 'cursor' ? 'Cursor (removed)' : undefined;
}
/** Compares the leading dotted numbers of two releases (0.160.0, 2026.10.22-27dcf5f); undefined when either has none. */
export function compareReleases(a: string, b: string, parts = 3): number | undefined {
  const nums = (v: string) => /^\d+(?:\.\d+)*/.exec(v.trim())?.[0].split('.').slice(0, parts).map(Number);
  const x = nums(a), y = nums(b);
  if (!x || !y) return undefined;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}
