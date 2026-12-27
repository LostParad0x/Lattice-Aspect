import type { AgentSummary, AgentProvider } from '../../shared/types.js';
import { SEARCH_CAPS, type ConversationHit, type ConversationResults, type ConversationScan } from '../../shared/conversation-search.js';
import { LoopSlice } from '../lib/loop-yield.js';
import { parseLines, readWindowBeforeAsync, type Line, type TranscriptFile } from './transcripts.js';

/**
 * Search inside conversations (upgrade plan 2.5, 2026-11-10; shared/conversation-search.ts). A bounded scan of the
 * transcripts the agents list already knows, with no index: newest first, at most `sessions` conversations, the newest
 * `bytesPerSession` of each (read through fs.promises with the transcript reader's own readWindowBeforeAsync), for at
 * most `totalMs`, until `hits` matches. A line is decoded only when its raw text holds the words (ignoring case); then
 * the transcript parser (parseLines, which also redacts what looks like a secret) says who said it and when, and only
 * what the owner and the agents said counts: text and errors, not tool output, thinking or sub-agent traffic.
 *
 * The scan gives the loop back once about 8 ms of work has run, as the list's reader does, so a large store never holds
 * requests and timers. One search runs at a time: a newer one cancels the older, which ends at its next check and
 * answers `stopped: 'cancelled'`, and the newer starts once the older has ended. Read only.
 */

export interface SearchSource { key: string; provider: AgentProvider; title: string; projectId?: string; file: TranscriptFile }
export type SearchCaps = { sessions: number; bytesPerSession: number; totalMs: number; hits: number; perSession: number };

const SLICE_MS = 8;
const BEFORE = 60, AFTER = 120, TITLE = 120;

/** The list's sessions that have a transcript, newest written first. */
export function searchSources(agents: AgentSummary[], index: Map<string, TranscriptFile>): SearchSource[] {
  const out: SearchSource[] = [];
  for (const a of agents) {
    const file = index.get(a.key);
    if (file) out.push({ key: a.key, provider: a.provider, title: a.title, ...(a.projectId ? { projectId: a.projectId } : {}), file });
  }
  return out.sort((x, y) => y.file.mtimeMs - x.file.mtimeMs);
}

/** A piece of `flat` around the match at `at`, cut at the edges with an ellipsis. */
function snippetAt(flat: string, at: number, len: number): string {
  const from = Math.max(0, at - BEFORE), to = Math.min(flat.length, at + len + AFTER);
  return `${from > 0 ? '…' : ''}${flat.slice(from, to).trim()}${to < flat.length ? '…' : ''}`;
}

/**
 * Scans `sources` in order for `q`. `clock` is the time cap's clock (a test passes its own); the loop is given back by
 * real time. Stops at the first cap reached and says which.
 */
export async function scanConversations(q: string, sources: SearchSource[], caps: SearchCaps = SEARCH_CAPS, signal?: AbortSignal, clock: () => number = () => performance.now()): Promise<ConversationResults> {
  const needle = q.trim().replace(/\s+/g, ' ').toLowerCase();
  // the words as they stand inside a JSON string (a quote or a backslash is escaped there)
  const raw = JSON.stringify(needle).slice(1, -1);
  const started = clock(), wall = performance.now();
  // the pause lets timers in from whichever phase the scan is in, and a read's splitting counts in the slice (lib/loop-yield.ts)
  const slice = new LoopSlice(SLICE_MS);
  const hits: ConversationHit[] = [];
  let searched = 0, partial = 0;
  let stopped: ConversationScan['stopped'];
  const over = () => (signal?.aborted ? 'cancelled' : clock() - started >= caps.totalMs ? 'time' : undefined);
  scan: for (const s of sources) {
    stopped = over() ?? (searched >= caps.sessions ? 'sessions' : undefined);
    if (stopped) break;
    searched++;
    if (s.file.size > caps.bytesPerSession) partial++;
    let lines: Line[];
    // awaiting the read gives the loop its turn; an empty file reads nothing
    if (s.file.size > 0) slice.restart();
    try {
      lines = (await readWindowBeforeAsync(s.file.file, s.file.size, caps.bytesPerSession)).lines;
    } catch {
      // gone or unreadable right now: the next conversation
      continue;
    }
    let found = 0;
    for (let i = lines.length - 1; i >= 0 && found < caps.perSession; i--) {
      await slice.pauseIfDue();
      stopped = over();
      if (stopped) break scan;
      const line = lines[i]!;
      if (!line.text.toLowerCase().includes(raw)) continue;
      const events = parseLines(s.provider, [line], {});
      for (let j = events.length - 1; j >= 0 && found < caps.perSession; j--) {
        const e = events[j]!;
        if (e.sidechain || !e.text || e.role === 'tool' || (e.kind !== 'text' && e.kind !== 'error')) continue;
        const flat = e.text.replace(/\s+/g, ' ');
        const at = flat.toLowerCase().indexOf(needle);
        if (at < 0) continue;
        found++;
        hits.push({ key: s.key, provider: s.provider, title: s.title.length > TITLE ? `${s.title.slice(0, TITLE - 1)}…` : s.title, ...(s.projectId ? { projectId: s.projectId } : {}), role: e.role, ...(e.from ? { from: e.from } : {}), ...(e.at ? { at: e.at } : {}), snippet: snippetAt(flat, at, needle.length), locator: { offset: line.offset, eventId: e.id } });
        if (hits.length >= caps.hits) {
          stopped = 'hits';
          break scan;
        }
      }
    }
  }
  return { q: q.trim(), hits, scan: { searched, total: sources.length, ...(stopped ? { stopped } : {}), partial, caps: { sessions: caps.sessions, bytesPerSession: caps.bytesPerSession, totalMs: caps.totalMs, hits: caps.hits }, ms: Math.round(performance.now() - wall) } };
}

/** One search at a time: a newer one cancels the older and starts once it has ended. */
export class ConversationSearch {
  private current?: { ctl: AbortController; done: Promise<unknown> };

  constructor(private readonly caps: SearchCaps = SEARCH_CAPS) {}

  async search(q: string, sources: () => Promise<SearchSource[]>, clock?: () => number): Promise<ConversationResults> {
    const prev = this.current, ctl = new AbortController();
    prev?.ctl.abort();
    const run = (async () => {
      if (prev) await prev.done.catch(() => undefined);
      const list = await sources();
      return scanConversations(q, list, this.caps, ctl.signal, clock);
    })();
    this.current = { ctl, done: run };
    try {
      return await run;
    } finally {
      if (this.current?.ctl === ctl) this.current = undefined;
    }
  }
}
