import { LIVE_SILENCE_MS, liveQuery, type LiveEvent, type LiveMessage } from '@shared/live';
import type { ManagedEvent } from '@shared/unified';
import type { SharedQuery } from './shared';

/**
 * The page's one push stream (package A of the speed work, 2026-11-12; shared/live.ts, server/live/routes.ts). Readers
 * subscribe while they are on screen (a panel that is hidden, or in a window that is hidden, unsubscribes, as it stops
 * polling); the stream is opened for exactly what is subscribed, asked again when that changes, and closed when nothing
 * is. One stream for the page and its windows (they share this module), so it never takes more than one of the browser's
 * six connections to the service. Polling stays, slower while the stream is up (connected), as it was when it is not.
 */

export interface SessionFeed {
  /** Where this conversation's cache stands: the stream replays from here. */
  cursor(): number;
  events(events: ManagedEvent[], cursor: number): void;
  live(number: number, event: LiveEvent): void;
  covered(through: number): void;
  /** Provisional events are no longer to be believed (a new stream, a new service start): drop them. */
  dropLive(): void;
  /** Read the snapshot again: something besides the events changed, or the cursor was outside the journal (reset). */
  refresh(why: 'changed' | 'reset' | 'gone'): void;
}

const sessions = new Map<string, Set<SessionFeed>>();
const rooms = new Map<string, Set<() => void>>();
const teams = new Map<string, Set<() => void>>();
/** Issues and Releases (2026-11-19): readers of a project's issue records (or '*' for every project), told what changed. */
export type IssueChange = Extract<LiveMessage, { type: 'issues' }>;
const issues = new Map<string, Set<(change: IssueChange) => void>>();
/** Theme Studio (2026-11-20): readers of the themes library, told its new revision after each save (they read it again). */
const themes = new Map<string, Set<(rev: number) => void>>();
/** Shared projects (package 3A, 2026-11-22): readers of the collaboration service's view, told which kind changed and for which project (ids only; they read the route again). */
export type CollabChange = Extract<LiveMessage, { type: 'collab' }>;
const collab = new Map<string, Set<(change: CollabChange) => void>>();
const connectedListeners = new Set<() => void>();
let abort: AbortController | undefined, opened = '', connected = false, retry = 0, timer = 0, reconnectTimer = 0;
/** The service start the stream last said hello from (shared/live.ts). */
export let liveBoot = '';

/** Whether the stream is up now: polls slow down while it is. */
export const liveConnected = () => connected;
export function onLiveConnected(listener: () => void): () => void { connectedListeners.add(listener); return () => { connectedListeners.delete(listener); }; }
const setConnected = (value: boolean) => { if (connected === value) return; connected = value; for (const l of connectedListeners) { try { l(); } catch { /* a reader's problem */ } } };

/**
 * A polled snapshot the stream tells when to read again (a room's, a team's): while it has readers it listens for its
 * hint, reads at once when told, and polls at `slow` while the stream is up, at its own interval otherwise.
 */
export function pushedQuery<T>(query: SharedQuery<T>, subscribe: (changed: () => void) => () => void): SharedQuery<T> {
  let readers = 0, off: (() => void) | undefined, timer = 0;
  const soon = () => { if (!timer) timer = window.setTimeout(() => { timer = 0; query.refresh(); }, 40); };
  onLiveConnected(() => { if (readers > 0 && !connected) query.refresh(); });
  return { ...query, subscribe(listener) { const stop = query.subscribe(listener); if (++readers === 1) off = subscribe(soon); return () => { stop(); if (--readers === 0) { off?.(); off = undefined; } }; } };
}
/** An interval for pushedQuery's poll: `slow` while the stream is up, `fast` otherwise. */
export const pushedInterval = (fast: number, slow: number) => (connected ? slow : fast);

export function subscribeSession(id: string, feed: SessionFeed): () => void { return add(sessions, id, feed); }
export function subscribeRoom(id: string, changed: () => void): () => void { return add(rooms, id, changed); }
export function subscribeTeam(id: string, changed: () => void): () => void { return add(teams, id, changed); }
/** A project's issue changes (ids only; the reader fetches what it shows again), or every project's with '*'. */
export function subscribeIssues(projectId: string, changed: (change: IssueChange) => void): () => void { return add(issues, projectId, changed); }
/** The themes file's saves, from any window or device (its new revision only; the reader fetches the library again). */
export function subscribeThemes(changed: (rev: number) => void): () => void { return add(themes, '*', changed); }
/** Shared projects' changes (kind and project id only; the reader asks the matching /api/collab route again). */
export function subscribeCollab(changed: (change: CollabChange) => void): () => void { return add(collab, '*', changed); }
function add<T>(map: Map<string, Set<T>>, id: string, value: T): () => void {
  const set = map.get(id) ?? new Set<T>(); const fresh = !set.size; set.add(value); map.set(id, set);
  if (fresh) schedule();
  return () => { const s = map.get(id); if (!s) return; s.delete(value); if (!s.size) { map.delete(id); schedule(); } };
}

/** The set changed: open the stream for it a moment later (a panel mounting several readers asks once). */
function schedule(delay = 25) {
  if (typeof window === 'undefined' || typeof fetch === 'undefined') return;
  window.clearTimeout(timer);
  timer = window.setTimeout(reconnect, delay);
}
/** A conversation's cursor moved past a reset: ask for it again from the new place (the stream stopped sending for it). */
export function liveResubscribe() { opened = ''; schedule(50); }

function want() {
  const list = [...sessions.entries()].map(([id, feeds]) => ({ id, cursor: Math.max(0, ...[...feeds].map((f) => f.cursor())) }));
  return { sessions: list, rooms: [...rooms.keys()], teams: [...teams.keys()], issues: [...issues.keys()], themes: themes.size > 0, collab: collab.size > 0 };
}
const keyOf = (w: ReturnType<typeof want>) => [w.sessions.map((s) => s.id).sort().join(','), [...w.rooms].sort().join(','), [...w.teams].sort().join(','), [...w.issues].sort().join(','), w.themes ? 'th' : '', w.collab ? 'sp' : ''].join('|');

function reconnect() {
  const w = want(), key = keyOf(w);
  if (!w.sessions.length && !w.rooms.length && !w.teams.length && !w.issues.length && !w.themes && !w.collab) { close(); return; }
  // already open for exactly this set: the stream keeps each conversation where it is
  if (abort && key === opened) return;
  close();
  opened = key;
  const controller = new AbortController(); abort = controller;
  void run(liveQuery(w), controller).catch(() => undefined).finally(() => {
    if (abort !== controller) return;
    abort = undefined; opened = ''; setConnected(false);
    // dropped: back off and ask again (polling carries the page meanwhile)
    const delay = Math.min(10_000, 250 * 2 ** Math.min(retry++, 6));
    window.clearTimeout(reconnectTimer); reconnectTimer = window.setTimeout(reconnect, delay);
  });
}
function close() {
  window.clearTimeout(reconnectTimer);
  if (abort) { const a = abort; abort = undefined; a.abort(); }
  opened = ''; setConnected(false);
}

async function run(url: string, controller: AbortController) {
  const res = await fetch(url, { credentials: 'same-origin', headers: { accept: 'text/event-stream' }, signal: controller.signal });
  if (!res.ok || !res.body) {
    // through the remote door, a device that is no longer paired goes back to the pairing page, as request() does
    if (res.status === 401) { const body = await res.json().catch(() => null) as { code?: string } | null; if (body?.code === 'REMOTE_UNPAIRED') window.location.assign('/'); }
    if (res.status === 403 || res.status === 400 || res.status === 413) retry = Math.max(retry, 5);
    throw new Error(`The live stream answered ${res.status}.`);
  }
  const reader = res.body.getReader(), decoder = new TextDecoder();
  let buffer = '', silence = 0;
  const quiet = () => { window.clearTimeout(silence); silence = window.setTimeout(() => controller.abort(), LIVE_SILENCE_MS); };
  quiet();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      quiet();
      buffer += decoder.decode(value, { stream: true });
      const parsed = parseSse(buffer);
      buffer = parsed.rest;
      if (parsed.messages.length) { if (!connected) { retry = 0; setConnected(true); } dispatch(parsed.messages); }
    }
  } finally { window.clearTimeout(silence); }
}

/** Complete SSE events in a buffer, and what is left of it. Comments (the heartbeat) are skipped. */
export function parseSse(buffer: string): { messages: LiveMessage[]; rest: string } {
  const messages: LiveMessage[] = [];
  let rest = buffer.replace(/\r\n/g, '\n');
  for (let at = rest.indexOf('\n\n'); at >= 0; at = rest.indexOf('\n\n')) {
    const block = rest.slice(0, at); rest = rest.slice(at + 2);
    let type = '', data = '';
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) type = line.slice(6).trim();
      else if (line.startsWith('data:')) data += (data ? '\n' : '') + line.slice(5).replace(/^ /, '');
    }
    if (!type || !data) continue;
    try { messages.push({ type, ...JSON.parse(data) } as LiveMessage); } catch { /* a malformed event is skipped */ }
  }
  return { messages, rest };
}

function dispatch(messages: LiveMessage[]) {
  for (const m of messages) {
    const each = (id: string | undefined, fn: (feed: SessionFeed) => void) => { if (!id) return; for (const feed of sessions.get(id) ?? []) { try { fn(feed); } catch { /* one reader's problem */ } } };
    const all = (fn: (feed: SessionFeed) => void) => { for (const set of sessions.values()) for (const feed of set) { try { fn(feed); } catch { /* one reader's problem */ } } };
    switch (m.type) {
      // a new stream: what was provisional on the last one may have been covered while no stream was open, and its
      // journal copy comes in this one's replay, so it is dropped rather than shown twice (a new start numbers from 1 too)
      case 'hello': all((f) => f.dropLive()); liveBoot = m.boot; break;
      case 'events': each(m.s, (f) => f.events(m.events, m.cursor)); break;
      case 'live': each(m.s, (f) => f.live(m.l, m.e)); break;
      case 'covered': all((f) => f.covered(m.through)); break;
      case 'reset': each(m.s, (f) => f.refresh('reset')); break;
      case 'changed': each(m.s, (f) => f.refresh('changed')); break;
      case 'gone': each(m.s, (f) => f.refresh('gone')); for (const fn of rooms.get(m.r ?? '') ?? []) fn(); for (const fn of teams.get(m.t ?? '') ?? []) fn(); break;
      case 'room': for (const fn of rooms.get(m.r) ?? []) { try { fn(); } catch { /* one reader's problem */ } } break;
      case 'team': for (const fn of teams.get(m.t) ?? []) { try { fn(); } catch { /* one reader's problem */ } } break;
      case 'issues': for (const fn of [...(issues.get(m.projectId) ?? []), ...(issues.get('*') ?? [])]) { try { fn(m); } catch { /* one reader's problem */ } } break;
      case 'themes': for (const fn of themes.get('*') ?? []) { try { fn(m.rev); } catch { /* one reader's problem */ } } break;
      case 'collab': for (const fn of collab.get('*') ?? []) { try { fn(m); } catch { /* one reader's problem */ } } break;
    }
  }
}
