import type { RuntimeKey } from './runtimes.js';

/**
 * Updates of the agent programs (the owner, 2026-12-23). Lattice Aspect runs the programs the person installed. It asks each one's own release source for
 * the newest version, says when there is one, and on a press runs that program's own update command. It downloads and
 * installs nothing itself, and nothing is updated without a press.
 */
export interface AgentUpdate {
  key: RuntimeKey;
  /** The program's name as its maker writes it. */
  program: string;
  installed?: string;
  latest?: string;
  /** A newer version than the installed one is out. */
  available: boolean;
  /** What a person would type to update it. */
  command: string;
  /** Why pressing Update is not offered; the command is shown instead. */
  byHand?: string;
  /** Why the newest version could not be read. */
  problem?: string;
  /** The program is updating now. */
  updating?: true;
}
export interface AgentUpdateReport { checkedAt: string; programs: AgentUpdate[] }
/** How a pressed Update ended, in words. */
export interface AgentUpdateResult { ok: boolean; message: string; report: AgentUpdateReport }
