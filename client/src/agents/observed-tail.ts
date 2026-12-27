import type { AgentEvent } from '@shared/types';
import { CAP } from './session-cache';

/**
 * An observed conversation's live tail on the page (2026-11-20 cross-check, F4), pure so the rules are tested without a
 * page. The tail grew without limit while a managed conversation keeps at most CAP events (session-cache.ts): the same cap
 * here, applied only while the reader is at the end, so history they loaded with "Load earlier" and are reading is never
 * taken from under them. What is trimmed comes back through "Load earlier", which starts again at the first record still
 * held: its byte offset, the part of the event's id before the colon, as the service's own 400-event trim names it
 * (server/agents/service.ts transcript).
 */
export const OBSERVED_CAP = CAP;

export interface TailPage {
  start: number;
  hasEarlier: boolean;
}

/** New records added after the ones held, each once; the oldest beyond the cap go when `trim` (the reader is at the end). */
export function appendTail(prev: AgentEvent[], fresh: AgentEvent[], trim: boolean, cap = OBSERVED_CAP): AgentEvent[] {
  const seen = new Set(prev.map((e) => e.id));
  const added = fresh.filter((e) => !seen.has(e.id));
  if (!added.length && (!trim || prev.length <= cap)) return prev;
  const next = added.length ? [...prev, ...added] : prev;
  return trim && next.length > cap ? next.slice(-cap) : next;
}

/**
 * The page once events were trimmed from its front: Load earlier asks before the first record still held. A first id that
 * names no byte offset at or after the page's start (a managed session's retained records, numbered by generation and seq)
 * leaves the page as it was.
 */
export function pageAfterTrim<P extends TailPage>(page: P, events: AgentEvent[], trimmed: boolean): P {
  const first = events[0];
  if (!trimmed || !first) return page;
  const offset = Number(first.id.split(':')[0]);
  if (!Number.isFinite(offset) || offset <= page.start) return page;
  return { ...page, start: offset, hasEarlier: true };
}

/**
 * Runs `fn` every `ms()` milliseconds, one call at a time: the next is timed from the end of the one before, so a slow
 * answer never stacks requests behind it (setInterval did). `first`: the wait before the first call. Returns the stop.
 */
export function pollChain(fn: () => Promise<unknown>, ms: () => number, first = ms()): () => void {
  let alive = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    try {
      await fn();
    } catch {
      // transient: the next call retries
    } finally {
      if (alive) timer = setTimeout(() => void tick(), ms());
    }
  };
  timer = setTimeout(() => void tick(), first);
  return () => {
    alive = false;
    clearTimeout(timer);
  };
}
