import type { AgentSummary } from './types.js';

/**
 * The short agents list (upgrade plan 0.4b, 2026-11-10). The page asks for the agents list every 3 to 7 seconds, and on
 * The owner’s PC 185 of its 194 sessions had ended (277 kB each time). `GET /api/agents?ended=recent` leaves out the observed
 * sessions that ended more than a day ago and says how many it left out and since when. Everything else stays: every
 * session that has not ended, every session Agentic OS runs itself (its conversation is found through this list, whatever
 * its age), and every session the asker names in `keep` (a conversation that is open in a panel).
 *
 * `GET /api/agents` with no parameter answers in full, as it always has: the MCP gateway and the Agent Panel bridge are
 * separate programs that read it (docs/INTEGRATIONS.md), and it only ever gains fields.
 */

/** How long an observed session stays in the short list after it ended: the crew's own window for a session that is not working. */
export const ENDED_RECENT_MS = 24 * 60 * 60 * 1000;
/** The most sessions an asker can name to keep. An asker with more asks for the full list. */
export const KEEP_MAX = 64;
const KEEP_KEY = /^[a-z]{1,16}:[A-Za-z0-9_-]{1,64}$/i;
/** Whether a session key can be named in `keep`. One that cannot is simply not named: its conversation is looked up by itself. */
export const isKeepKey = (key: string): boolean => KEEP_KEY.test(key);

export interface ShortAgents<T> {
  agents: T[];
  /** How many sessions the full list holds that this one leaves out. */
  endedOmitted: number;
  /** The cut-off: an observed session that ended and was last active before this is left out. */
  endedSince: string;
}

/** The sessions the short list keeps, in the order given. A session whose last activity cannot be read is kept. */
export function shortAgents<T extends Pick<AgentSummary, 'key' | 'state' | 'managedId' | 'lastActivityAt'>>(agents: readonly T[], now: number, keep: readonly string[] = []): ShortAgents<T> {
  const cutoff = now - ENDED_RECENT_MS;
  const kept = new Set(keep.map((k) => k.toLowerCase()));
  const out = agents.filter((a) => {
    if (a.state !== 'ended' || a.managedId || kept.has(a.key.toLowerCase())) return true;
    const at = a.lastActivityAt ? Date.parse(a.lastActivityAt) : NaN;
    return Number.isNaN(at) || at >= cutoff;
  });
  return { agents: out, endedOmitted: agents.length - out.length, endedSince: new Date(cutoff).toISOString() };
}

/** What `ended` and `keep` ask for: undefined is the full list, a list of keys is the short one. A value it does not know is refused. */
export function agentsAsk(ended: string | undefined, keep: string | undefined): { keep: string[] } | undefined {
  if (ended === undefined || ended === 'all') return undefined;
  if (ended !== 'recent') throw Object.assign(new Error('ended is "recent" or "all".'), { code: 'BAD_REQUEST' });
  const keys = keep ? keep.split(',') : [];
  if (keys.length > KEEP_MAX || keys.some((k) => !isKeepKey(k))) throw Object.assign(new Error(`keep is at most ${KEEP_MAX} session keys, separated by commas.`), { code: 'BAD_REQUEST' });
  return { keep: keys };
}
