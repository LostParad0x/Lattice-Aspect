import type { AgentState } from '@shared/types';

/**
 * A session's state in one word, the same on cards, rows, chips and panels (2026-11-03, one vocabulary; the glossary is in
 * docs/SPATIAL-WORKSPACE.md, "Words"): working, waiting for you, idle, finished, failed. An observed session is never
 * "waiting for you" or "failed" (the provider does not say), so it reads Working, Idle or Finished; what lies behind
 * the word (open in its app, or only written to lately) is the hint, for tooltips.
 */
export const SESSION_STATE: Record<AgentState, string> = { working: 'Working', idle: 'Idle', active: 'Idle', ended: 'Finished' };
/** The same words in a running line ("working · 3 min"). */
export const sessionStateWord = (s: AgentState): string => SESSION_STATE[s].toLowerCase();
/** What each word rests on, for a tooltip. */
export const SESSION_STATE_HINT: Record<AgentState, string> = {
  working: 'It’s replying now.',
  idle: 'Open in its app, between replies.',
  active: 'Changed recently. It isn’t known whether it’s still open.',
  ended: 'No sign it’s running. Its last reply ended.',
};
