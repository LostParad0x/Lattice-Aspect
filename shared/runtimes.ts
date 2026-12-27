import type { Backend } from './unified.js';
import type { LocalRuntime } from './local-runtimes.js';

/**
 * The managed runtimes as System › Runtimes lists them (wave 5 P3, 2026-11-05): what was found on this PC, what its adapter
 * checks (since 2026-11-11 in place of a pinned release), the releases seen running here, and the latest real turn its
 * own records hold. Local counts twice, as Strata and Hermes. Read only; nothing here starts a turn.
 */
export type RuntimeKey = Exclude<Backend, 'local'> | `local-${LocalRuntime}`;
export const RUNTIME_KEYS: readonly RuntimeKey[] = ['claude', 'codex', 'grok', 'antigravity', 'opencode', 'local-strata', 'local-hermes'];

/**
 * The latest turn the runtime itself confirmed (its init or policy report) for an agent in this data folder. Agentic OS
 * keeps that confirmation on the agent, archived agents included, so turns from before this list existed count too; an
 * agent that was deleted takes its record with it. None recorded is not a claim that none ever ran.
 */
export interface RealTurn { at: string; agents: number; version?: string }

/** A binary's check for one release, three ways (review of 2026-11-11: never "passed" for what was not read): passed (its
 * help, or for Codex its own schema, lists everything its adapter declares), missing (it lacks what `missing` names),
 * unchecked (part of it could not be read: `unread` says which and why). */
export type RuntimeCheckResult = 'passed' | 'missing' | 'unchecked';
export interface RuntimeVersionChecks { result: RuntimeCheckResult; at: string; missing?: string[]; unread?: string[] }
/** Turns on this release refused before anything was sent: the last one's time and reason, and how many. */
export interface RuntimeVersionRefusal { at: string; turns: number; reason: string; missing?: string[] }
/** Turns that could not drive this release before input and ran on another (Claude Code: the installed build, then the
 * Agent SDK's bundled one): the last one's time and reason, the release they ran on, and how many. */
export interface RuntimeVersionFallback { at: string; turns: number; reason: string; ranOn: string }
/** One release of a runtime that Agentic OS has seen run here (data/runtime-versions.json, 2026-11-11). */
export interface RuntimeVersionSeen {
  runtime: RuntimeKey;
  /** The program as run: the executable, or the install's launcher for a runtime started through one (Cursor). */
  binary: string;
  /** What the runtime reported (its --version line, or its ACP agentInfo.version). */
  version: string;
  firstSeen: string;
  lastSeen: string;
  turns: number;
  firstTurnAt?: string;
  lastTurnAt?: string;
  checks?: RuntimeVersionChecks;
  refused?: RuntimeVersionRefusal;
  fallback?: RuntimeVersionFallback;
}

export interface RuntimeRow {
  key: RuntimeKey; provider: Backend; localRuntime?: LocalRuntime;
  /** What its adapter checks in place of a pin (no runtime has one since 2026-11-11): any release runs when these hold. */
  checks?: string;
  /** An update the runtime staged that does not run until it is promoted (Cursor's versions\<build>.new, which cursor-agent
   * promotes the next time the owner runs it himself). */
  staged?: string;
  /** Other complete builds of the same day as the one Agentic OS runs (Cursor): its own launcher may run one of those instead. */
  sameDay?: string[];
  /** Claude: why the installed Claude Code is not used for managed turns (the bundled build runs instead), when it is not. */
  skipped?: string;
  /** Claude: why an explicitly configured providers.claudeBinary cannot be used (managed turns fail closed; no bundled fallback). */
  problem?: string;
  /** The releases seen running here, newest first (at most five). */
  seen?: RuntimeVersionSeen[];
  found: boolean;
  /** What the installed program reported (`--version`), when it was asked. */
  version?: string;
  /** Why there is no version, or what "found" means for this runtime. */
  note?: string;
  realTurn?: RealTurn;
}

export interface NebulaRulesView { ok: boolean; missing: string[]; problems: string[]; file?: string }
export interface RuntimesReport { checkedAt: string; runtimes: RuntimeRow[]; nebulaRules: NebulaRulesView }

export const runtimeKey = (provider: Backend, localRuntime?: LocalRuntime): RuntimeKey => (provider === 'local' ? `local-${localRuntime ?? 'strata'}` : provider);
