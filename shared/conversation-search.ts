import type { AgentEvent, AgentProvider } from './types.js';

/**
 * Search inside conversations (upgrade plan 2.5, 2026-11-10): GET /api/search/conversations looks for plain text,
 * ignoring case, in what the owner and the agents said, through the transcripts the agents list already knows. A bounded
 * scan, no index: newest conversations first, a cap on how many, on how much of each (its newest part) and on the time,
 * one search at a time (a newer one cancels the older). The results say plainly where the scan stopped (scanWords).
 * GET /api/search (titles, projects, notes) is unchanged and its results come first.
 */

/** One place a conversation said the words searched for. */
export interface ConversationHit {
  key: string;
  provider: AgentProvider;
  title: string;
  projectId?: string;
  /** Who said it: the owner (user), the agent (assistant) or a system line; `from` names another sender (a handoff
   * Agentic OS assembled, another session). */
  role: AgentEvent['role'];
  from?: string;
  at?: string;
  /** A short piece of the text around the match. */
  snippet: string;
  /** Opens the conversation at that record: its byte offset in the transcript and the event's id. */
  locator: { offset: number; eventId: string };
}

export interface ConversationScan {
  /** Conversations read, of those the agents list knows with a transcript. */
  searched: number;
  total: number;
  /** Why the scan ended before the last conversation: the conversation cap, the time cap, enough matches, a newer search. */
  stopped?: 'sessions' | 'time' | 'hits' | 'cancelled';
  /** Conversations read only in part: longer than the per-conversation cap, so only their newest part was read. */
  partial: number;
  caps: { sessions: number; bytesPerSession: number; totalMs: number; hits: number };
  ms: number;
}

export interface ConversationResults {
  q: string;
  hits: ConversationHit[];
  scan: ConversationScan;
}

/** The scan's caps: newest conversations first, at most `sessions` of them, the newest `bytesPerSession` of each, for at
 * most `totalMs`, until `hits` matches (`perSession` from one conversation). */
export const SEARCH_CAPS = { sessions: 40, bytesPerSession: 1_048_576, totalMs: 2_500, hits: 30, perSession: 3 } as const;

/** One plain sentence about how far the scan went, or undefined when it read every conversation, each in full. */
export function scanWords(scan: ConversationScan): string | undefined {
  const mb = Math.round((scan.caps.bytesPerSession / 1_048_576) * 10) / 10;
  const n = (k: number) => `${k} conversation${k === 1 ? '' : 's'}`;
  const recent = scan.searched === 1 ? `the most recent conversation of ${scan.total}` : `the ${scan.searched} most recent conversations of ${scan.total}`;
  const part = scan.partial ? `; of ${scan.partial === 1 ? 'one long one' : `${scan.partial} long ones`}, only the newest ${mb} MB` : '';
  switch (scan.stopped) {
    case 'cancelled': return 'A newer search replaced this one.';
    case 'sessions': return `Searched ${recent}${part}.`;
    case 'time': return `Stopped at the ${Math.round(scan.caps.totalMs / 100) / 10} s limit, after ${recent}${part}.`;
    case 'hits': return `Stopped at ${scan.caps.hits} matches, after ${recent}${part}.`;
    default: return part ? `Searched ${n(scan.searched)}${part}.` : undefined;
  }
}
