import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { HostTools } from './contract.js';
import type { ManagedSession } from '../../../shared/unified.js';
import { appToolsChannel } from '../../../shared/runtime-contract.js';
import { ASK_QUESTION_TOOL } from '../../../shared/components.js';

/**
 * The tool bridge (2026-11-10; the owner asked why Gemini, Grok and Hermes agents do not get the vault tools; Cursor and Gemini in
 * Project Restricted since 2026-11-20): Agentic OS's own
 * tools for a turn (contract.ts hostTools) reach a runtime that has no channel for them through a small stdio MCP server
 * the runtime starts itself (tools-bridge.ts), which asks the running service over the local listener
 * (turn-tool-routes.ts). This is the service's side: the secrets, the turn that is running, and the functions that say
 * which runtimes are handed the bridge and for how long its secret lasts.
 *
 * A secret is 32 random bytes, kept in the service's memory and never logged or returned by a route; a restart makes new
 * ones. It names one session, and it reaches that session's tools only while one of its turns runs. Since the review of
 * 2026-11-10 a secret is made for each turn where the bridge lives only as long as the turn (bridgePerTurn), and
 * forgotten when that turn ends: from then on it is refused like any wrong one. Every call is still decided by the tools
 * themselves against the session's own scope (host-tools.ts), so a secret gives nothing the agent's own scope does not.
 */
export const TOOL_BRIDGE_NAME = 'agentic_os_tools';
export const TURN_TOOLS_HEADER = 'x-agentic-os-turn-tools';
const TOKEN_RE = /^[a-f0-9]{64}$/;

/**
 * Whether a session's runtime is handed the tool bridge for its turns: Grok and Local · Hermes (their ACP sessions take
 * MCP servers), Gemini in either mode (a folder of the conversation's with agy's MCP file; in Project Restricted that
 * turn's rules allow exactly the bridge, antigravity.ts) and Cursor (a plugin folder of the conversation's, cursor.ts;
 * 2026-11-20). The one answer is shared/runtime-contract.ts appToolsChannel (upgrade plan 3.3), which who may lead a team
 * reads too.
 */
export function takesToolBridge(session: Pick<ManagedSession, 'provider' | 'config'>): boolean {
  return appToolsChannel(session.provider, session.config) === 'bridge';
}

/**
 * Whether the bridge's secret is made for each turn: yes where the runtime starts the bridge as a child of the turn's own
 * process, so the bridge ends with the turn (Grok: one `grok agent stdio` per turn, grok.ts; Gemini: one agy per turn,
 * with the bridge's file in a folder of that turn, antigravity.ts; Codex: one app-server per turn, codex.ts; Cursor: one
 * cursor-agent per turn, the secret in that process's own environment only, cursor.ts). No for Local · Hermes: its turn
 * runs in the user's Hermes gateway (hermes.ts), which may keep the bridge it started for an earlier turn of the session
 * (not measured), and a secret of that earlier turn would leave the kept bridge refused. Its secret is the session's, which
 * reaches nothing between turns either.
 */
export function bridgePerTurn(session: Pick<ManagedSession, 'provider'>): boolean {
  return session.provider === 'grok' || session.provider === 'antigravity' || session.provider === 'codex' || session.provider === 'opencode';
}

/**
 * Codex (2026-11-10): which of this turn's tools need the bridge. Codex keeps the dynamic tools a thread was started with
 * and thread/resume takes none, so a resumed thread lacks every tool it was not started with: those reach it through the
 * bridge, an MCP server in the thread's config (codex.ts), which Codex starts for each turn (one app-server per turn, so the
 * secret is the turn's: bridgePerTurn). A new thread gets them as dynamic tools, as before. A thread started before its
 * tools were recorded (binding.hostTools absent) gets them all through the bridge: one that was started with some has those
 * twice, both answered by the same service for the same agent.
 */
export function codexBridgeTools(session: Pick<ManagedSession, 'provider' | 'binding'>, names: readonly string[]): string[] {
  if (session.provider !== 'codex' || !session.binding.nativeId) return [];
  const had = session.binding.hostTools, missing = names.filter(n => !had?.includes(n));
  // a tool that only rides along (review M3, 2026-11-25: show_question) never starts the bridge by itself, whatever the
  // switch below says: Codex fixes a thread's dynamic tools at its start, so a thread started before it lacks it, and that
  // alone would start a bridge process on every turn of every such thread. A new thread gets it as a dynamic tool (no
  // process); an older thread gets it only when the bridge starts for another tool it lacks
  return missing.some(n => !RIDES_ALONG.has(n)) ? missing : [];
}
/**
 * The way back (2026-11-25, docs/COMPONENTS.md, "Who gets show_question"): every ordinary turn is handed show_question,
 * also one with none of the app's other tools; AGENTIC_OS_ASK_QUESTION=beside hands it only beside another of the app's
 * tools, as before the owner lifted that rule, so its cost can be measured as an A/B on one build. Any other value, or
 * none, is the default. Read at each turn.
 */
export const ASK_QUESTION_ENV = 'AGENTIC_OS_ASK_QUESTION';
export const askQuestionBesideOnly = (env: NodeJS.ProcessEnv = process.env): boolean => env[ASK_QUESTION_ENV] === 'beside';
/** The app's tools a resumed Codex thread's lack of never starts the bridge by itself (codexBridgeTools). */
export const RIDES_ALONG: ReadonlySet<string> = new Set([ASK_QUESTION_TOOL]);

export interface BridgeTurn { actionId: string; tools: HostTools }

export class TurnToolRegistry {
  /** forTurn: the action a secret was made for (bridgePerTurn); absent, it is the session's for as long as the service runs. */
  private readonly sessions = new Map<string, { token: Buffer; forTurn?: string; turn?: BridgeTurn }>();

  /**
   * The session's lasting secret, made on first use and the same while the service runs. With forTurn, a new secret for
   * that turn only, which replaces any other secret of the session and is forgotten when that turn ends (endTurn).
   */
  open(sessionId: string, forTurn?: string): string {
    let entry = this.sessions.get(sessionId);
    if (forTurn !== undefined || !entry || entry.forTurn !== undefined) {
      entry = { token: randomBytes(32), ...(forTurn !== undefined ? { forTurn } : {}) };
      this.sessions.set(sessionId, entry);
    }
    return entry.token.toString('hex');
  }

  /** Sets the tools of the turn that is running for the session, or clears them (undefined). A secret made for another
   * turn never reaches this one: it is forgotten, and the turn is held under a new lasting secret. */
  setTurn(sessionId: string, turn: BridgeTurn | undefined): void {
    const entry = this.sessions.get(sessionId);
    if (!turn) { if (entry) delete entry.turn; return; }
    if (entry?.forTurn !== undefined && entry.forTurn !== turn.actionId) this.sessions.delete(sessionId);
    if (!this.sessions.has(sessionId)) this.open(sessionId);
    this.sessions.get(sessionId)!.turn = turn;
  }

  /** Ends that action's turn: a secret made for it is forgotten, and the session's turn is cleared while it is still that
   * action's. A late end of an earlier turn never clears a newer one or its secret. */
  endTurn(sessionId: string, actionId: string): void {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    if (entry.forTurn === actionId) { this.sessions.delete(sessionId); return; }
    if (entry.turn?.actionId === actionId) delete entry.turn;
  }

  /** The session a secret names, and its running turn if any; undefined for anything else. Constant time per session. */
  resolve(token: unknown): { sessionId: string; turn?: BridgeTurn } | undefined {
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) return undefined;
    const given = Buffer.from(token, 'hex');
    let found: { sessionId: string; turn?: BridgeTurn } | undefined;
    // every entry is compared, so the time taken says nothing about which one matched
    for (const [sessionId, entry] of this.sessions) if (timingSafeEqual(given, entry.token) && !found) found = { sessionId, ...(entry.turn ? { turn: entry.turn } : {}) };
    return found;
  }

  /** Exports a session's current token for planned `restartDetach()` handoff only; never serialized in `toJSON()`. */
  exportToken(sessionId: string): { readonly token: string; readonly forTurn?: string } | undefined {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;
    return {
      token: entry.token.toString('hex'),
      ...(entry.forTurn !== undefined ? { forTurn: entry.forTurn } : {}),
    };
  }

  /** Restores a previously exported 64-hex token for a live re-attached hosted turn (Item #5). */
  restore(sessionId: string, tokenHex: string, forTurn?: string): boolean {
    if (!TOKEN_RE.test(tokenHex)) return false;
    this.sessions.set(sessionId, {
      token: Buffer.from(tokenHex, 'hex'),
      ...(forTurn !== undefined ? { forTurn } : {}),
    });
    return true;
  }

  /** Forgets the session's secret and turn. */
  close(sessionId: string): void { this.sessions.delete(sessionId); }

  /** Never the secrets. */
  toJSON() { return { sessions: this.sessions.size }; }
}
