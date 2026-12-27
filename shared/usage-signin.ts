/**
 * Live usage through the sign-in each tool already holds (upgrade plan, 2026-11-10; server/platform/signin/). What the
 * page is told about each provider's reading: whether it is on, how its last ask went, and the one paragraph that says
 * what turning it on does. Never a token, never a path to a sign-in.
 */

export type StoredSignInProvider = 'claude' | 'codex' | 'grok' | 'cursor' | 'antigravity';
export const STORED_SIGNIN_PROVIDERS: readonly StoredSignInProvider[] = ['claude', 'codex', 'grok', 'antigravity'];

/**
 * off: the switch is off and nothing is opened. waiting: on, not asked yet. ok: the last ask gave a reading. failed: the
 * last ask (or the sign-in itself) gave no reading, with the reason. paused: on, but Agentic OS is paused, so nothing is
 * asked until the pause is released. skipped: on, with nothing to read for now and no fault in that (the tool is not
 * signed in on this PC, a company sign-in, a store this service does not read, an account with no subscription), and the
 * reason says why (asked again every five minutes). A skip is a plain note, never a warning.
 */
export type StoredSignInState = 'off' | 'waiting' | 'ok' | 'failed' | 'paused' | 'skipped';

export interface StoredSignInStatus {
  provider: StoredSignInProvider;
  /** The tool as the user knows it: "Claude Code", "Codex", "Grok CLI", "Cursor", "Antigravity". */
  tool: string;
  /** Whose usage it is: "Anthropic", "OpenAI", "xAI", "Cursor", "Google". */
  company: string;
  /** How it is read: the sign-in the tool holds; 'cli' (Claude, since 2026-11-19): the tool's own CLI is asked first, which
   * uses and renews its own sign-in, and the sign-in is read only when the CLI gives no reading. 'command' was the Grok
   * CLI's own usage command, from 2026-11-12 until the same evening, and is no longer given. Absent from an older service:
   * read as 'sign-in'. */
  via?: 'sign-in' | 'cli' | 'command';
  on: boolean;
  state: StoredSignInState;
  /** One plain sentence when state is failed, paused or skipped. Never a secret. */
  reason?: string;
  /** When the last ask was made, and when the last reading came. */
  lastAttemptAt?: string;
  lastReadingAt?: string;
  /** With via 'cli': how the newest reading came, from the CLI itself or through the sign-in after the CLI gave none. */
  lastReadVia?: 'cli' | 'sign-in';
  /** When the next ask is due, while on. */
  nextAt?: string;
  /** What turning it on does, in one paragraph. */
  explain: string;
  /** What the provider's last answer held, as structure only, for a reading that keeps one (Antigravity). */
  answer?: UsageAnswerShape;
}

/**
 * What a provider's usage answer held, as structure only (2026-11-24; Antigravity's). It exists so the page can show,
 * and anyone can check, what the provider really sent when a row is not what its tool shows: twice a cause was named for
 * Antigravity's row from other tools' descriptions, with no real answer to check it against.
 *
 * Everything in it is a name or a yes-or-no, never a value of the account's: which of the provider's own hosts was
 * asked, how this app named itself and the HTTP status; the names of the answer's fields; each group's name as the
 * provider gives it; each pool's id, the length it says, whether it is switched off, and whether it carried a share, an
 * amount or neither, and a reset time or none. Never a token, a header, an account, an e-mail, a project, a figure or a
 * time out of the answer. A name is kept only when it is a short plain word with no long run of digits (an id or a
 * number would be one), and the lists are capped (`more` says a cap was reached).
 */
export interface UsageAnswerShape {
  /** When the provider was asked. */
  at: string;
  /** Each request of that reading, in order. `as`: 'identified' when this app named the tool's own client mark beside
   * its own name, 'plain' when it did not. `status`: the HTTP status, 0 when nothing answered. */
  asks: Array<{ host: string; as: 'identified' | 'plain'; status: number; ok: boolean }>;
  /** The names of the answer's fields at its top ("response", "response.groups"). */
  fields: string[];
  groups: UsageAnswerGroup[];
  /** Field names seen on a group or a pool that the reader does not use ("bucket.description"). */
  unread: string[];
  /** More was in the answer than these lists hold. */
  more?: true;
}

export interface UsageAnswerGroup {
  /** The group's own name ("Gemini Models"); none when it has none or it is not a short plain word. */
  name?: string;
  /** Pools listed beside the groups, not in one (the answer's older shape). */
  loose?: true;
  buckets: UsageAnswerBucket[];
}

export interface UsageAnswerBucket {
  /** The pool's id ("gemini-weekly"); none when it is not a short plain word. */
  id?: string;
  /** The length it says for itself ("weekly", "5h"); none when it says none. */
  window?: string;
  /** Switched off for this plan. */
  disabled?: true;
  /** What it carried for what is left: a share (a fraction), an amount in its place, or neither. */
  share: 'fraction' | 'amount' | 'none';
  /** Whether it carried a reset time. */
  reset: boolean;
}

export const USAGE_ANSWER_CAPS = { fields: 24, groups: 12, buckets: 16, unread: 24, asks: 6 } as const;

export interface StoredSignInReport {
  removedCursorSetting?: boolean;
  checkedAt: string;
  providers: StoredSignInStatus[];
}

/** The paragraph beside each switch in Settings (wording set by the upgrade plan, 2026-11-10). `kept` says where the tool
 * keeps its sign-in, in words (never a path); "on this PC" by default. `cli`: the tool's own CLI asked first ("the Claude
 * CLI"; the owner, 2026-11-19), with the sign-in read only when it gives no reading. */
export function storedSignInExplain(tool: string, company: string, kept = 'on this PC', cli?: string): string {
  if (cli) return `Lattice Aspect asks ${cli} on this PC for your usage figure first, with no message and no model turn: ${tool} uses its own sign-in for that and renews it itself when it has lapsed, and Lattice Aspect reads no credential for it. If ${cli} gives no reading, Lattice Aspect reads the sign-in ${tool} keeps ${kept} and asks ${company}, which never renews the sign-in. If ${tool} is signed out, sign in with ${tool} itself. Lattice Aspect never signs in for you and never sends the sign-in anywhere else.`;
  return `Lattice Aspect reads the sign-in ${tool} keeps ${kept} and asks ${company} for your usage figure. It never signs in for you, never renews the sign-in, and never sends it anywhere else.`;
}

/** "its own sign-in", "its own CLI and its sign-in" or "its own usage command", for the lines that say a reading is off. */
export const readingVia = (s: Pick<StoredSignInStatus, 'via'>): string => (s.via === 'command' ? 'its own usage command' : s.via === 'cli' ? 'its own CLI and its sign-in' : 'its own sign-in');

/** What to do when a reading through the tool's own CLI failed (via 'cli'): the CLI renews a lapsed sign-in itself, so
 * what is left to the owner is a sign-in when the tool is signed out. */
export const cliFailedTodo = (tool: string): string => `${tool} renews a lapsed sign-in itself when its CLI is asked. If ${tool} is signed out, sign in with ${tool} itself; the next ask, within five minutes, reads it.`;
