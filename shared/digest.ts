import type { AgentProvider } from './types.js';

/**
 * "Since you were last here" (upgrade plan 2.5, 2026-11-10): what each agent or thread did while the owner was away, so a
 * morning needs no opening of every thread. Built on the service from what the app already records (server/home/digest.ts):
 * the agents list and its transcript facts, the app's own turn log, the managed sessions' records and the teams' recorded
 * changes and reported tests. Read only: nothing is sent, started or marked.
 *
 * Honesty rules the builder keeps: a session the app only watches says what its transcript shows and no more (`source`
 * says where each state came from); a figure the app cannot know (a turn count when the transcript read does not reach
 * back to `since`) is left out, never guessed; tests are the agent's own report, never a check the app ran.
 */

/** finished: its last turn ended with an answer. failed: it ended on an error. working: a turn is running now. waiting:
 * it asked the owner something (an approval or a question). quiet: it stopped mid-step and nothing has been written since.
 * stopped: it was interrupted. */
export type DigestState = 'finished' | 'failed' | 'working' | 'waiting' | 'quiet' | 'stopped';

/** Where the state came from: a turn the app ran, a managed session's own record, or the transcript of a session the app
 * only watches. */
export type DigestSource = 'app-turn' | 'managed' | 'transcript';

export interface DigestEntry {
  /** The session key the Conversation panel opens. */
  key: string;
  provider: AgentProvider;
  title: string;
  projectId?: string;
  state: DigestState;
  source: DigestSource;
  /** The newest activity the app knows of. */
  at: string;
  /** Turns since `since`: prompts in the transcript, the app's own turns, or a managed session's sends. Absent when unknown. */
  turns?: number;
  /** The last thing it said since `since`, bounded. */
  said?: { text: string; at?: string };
  /** Why the state is what it is, when there is a reason to give: the error, the question, the step it stopped on. */
  why?: string;
  /** Team work since `since`: the files its turns changed, as the app recorded them from the repository, and the tests the
   * agent reported (its own report: the app did not run them). */
  team?: { name: string; changes: string[]; moreChanges: number; tests: Array<{ command: string; result: string }>; moreTests: number };
}

export interface Digest {
  since: string;
  /** last-active: the record of when the owner last used the app; asked: the caller named it; first: no record yet. */
  sinceFrom: 'last-active' | 'asked' | 'first';
  checkedAt: string;
  entries: DigestEntry[];
  /** Entries left out by the count bound. */
  more: number;
  /** Per state, over every entry before the bound. */
  counts: Partial<Record<DigestState, number>>;
}

/** The digest's bounds: how many entries, and how long each piece of text may be. */
export const DIGEST_LIMITS = { entries: 12, title: 120, said: 200, why: 160, changes: 8, path: 160, tests: 5, test: 160 } as const;

/** The word each state is said with on Home. */
export const DIGEST_STATE_WORD: Record<DigestState, string> = { finished: 'finished', failed: 'failed', working: 'still working', waiting: 'waiting on you', quiet: 'went quiet', stopped: 'stopped' };

/** The order Home lists them in: what needs the owner first. */
export const DIGEST_ORDER: Record<DigestState, number> = { waiting: 0, failed: 1, quiet: 2, stopped: 3, finished: 4, working: 5 };
