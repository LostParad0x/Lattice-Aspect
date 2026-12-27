import { randomBytes } from 'node:crypto';
import type { Hono } from 'hono';
import type { AppContext } from '../app.js';
import type { ManagedEvent } from '../../shared/unified.js';
import { LIVE_HEARTBEAT_MS, LIVE_LIMITS, LIVE_REPLAY_MAX, type LiveMessage } from '../../shared/live.js';

const HEX32 = /^[a-f0-9]{32}$/;
/** How often a stream works out, after a change, whose snapshot it touched: at most this often, and this long after it. */
const CHANGE_THROTTLE_MS = 60;
/** What a stream may hold for a page that does not read it before it is closed (the page reconnects from its cursors). */
const MAX_QUEUED_BYTES = 4_000_000;
const encoder = new TextEncoder();
const marker = (e: ManagedEvent | Omit<ManagedEvent, 'seq' | 'id'>) => e.detail?.aosMessageComplete === true;

/**
 * GET /api/live (package A of the speed work, 2026-11-12; shared/live.ts): the page's push channel, one Server-Sent Events
 * stream for every managed conversation, room and team it has on screen.
 *
 * Read-only, and guarded exactly as the polled GETs it stands beside (app.ts, applied before routing to every /api path):
 * the host guard; on the local listener the page key (originGuard, mayRead: this path is no gateway read, so only the app's
 * own pages); through the remote door a paired device, admitted by the door's checks before any route. It sends what the
 * snapshots already send and nothing else. text/event-stream is never compressed (remote/compress.ts compresses only what it
 * lists, and no stream), so nothing holds a chunk back.
 *
 * Query: s=<sessionId>:<cursor> per managed conversation (its cursor as the page's snapshot left it), r=<roomId>, t=<teamId>.
 * For each conversation the stream first replays the journal's events after that cursor (or says reset when the cursor is
 * outside the hot window, or the replay would be longer than a snapshot's page), then sends every appended event, every
 * provisional event as its adapter reports it, `covered` after each append, and `changed` when anything else the snapshot
 * shows has changed. Rooms and teams get `room` and `team` after a saved change that touched them; th=1 gets `themes` after
 * each save of the themes file, and such a stream opens without managed conversations when it asks for none. A comment line every
 * LIVE_HEARTBEAT_MS keeps it open. It is closed by the page (hidden, or a new set), by the service's Quit, here when a
 * page stops reading, and for a paired device when the device is revoked (closeDeviceStreams).
 */
export function registerLiveRoutes(api: Hono, ctx: AppContext, opts: { heartbeatMs?: number } = {}): void {
  const heartbeatMs = opts.heartbeatMs ?? LIVE_HEARTBEAT_MS;
  api.get('/live', (c) => {
    const managed = ctx.agents.managed;
    const asked = c.req.queries('s') ?? [], rooms = [...new Set(c.req.queries('r') ?? [])], teams = [...new Set(c.req.queries('t') ?? [])];
    // Theme Studio (2026-11-20): th=1 asks for the themes file's saves. A stream for nothing that needs managed conversations
    // (themes, with or without issues) opens without them; anything else still needs them
    const themes = c.req.query('th') === '1';
    // Shared projects (package 2E): sp=1 asks for the collaboration service's changes (ids and kinds only); like themes,
    // such a stream opens without managed conversations when it asks for none
    const collab = c.req.query('sp') === '1';
    if (!managed && (asked.length || rooms.length || teams.length || (!themes && !collab))) return c.json({ error: 'Managed conversations are not available.', code: 'UNAVAILABLE' }, 503);
    const want = new Map<string, number>();
    for (const item of asked) {
      const m = /^([a-f0-9]{32}):(\d{1,15})$/.exec(item);
      if (!m) return c.json({ error: 'Invalid conversation or cursor.', code: 'BAD_REQUEST' }, 400);
      want.set(m[1]!, Math.max(want.get(m[1]!) ?? 0, Number(m[2])));
    }
    // issue projects (2026-11-19): a project id, or * for every project; only while the issues module runs
    const issueProjects = [...new Set(c.req.queries('i') ?? [])];
    if (rooms.some((r) => !HEX32.test(r)) || teams.some((t) => !HEX32.test(t))) return c.json({ error: 'Invalid room or team.', code: 'BAD_REQUEST' }, 400);
    if (issueProjects.some((p) => p !== '*' && !/^[A-Za-z0-9_-]{1,160}$/.test(p))) return c.json({ error: 'Invalid project.', code: 'BAD_REQUEST' }, 400);
    if (want.size > LIVE_LIMITS.sessions || rooms.length > LIVE_LIMITS.rooms || teams.length > LIVE_LIMITS.teams || issueProjects.length > LIVE_LIMITS.issues) return c.json({ error: 'Too many conversations for one stream.', code: 'TOO_LARGE' }, 413);

    let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
    let closed = false, out = '', scheduled = false, beat: NodeJS.Timeout | undefined, throttle: NodeJS.Timeout | undefined;
    const removers: Array<() => void> = [];
    /** Everything said in one turn of the event loop goes out as one chunk: an append and its coverage arrive together. */
    const send = (message: LiveMessage) => {
      if (closed) return;
      const { type, ...data } = message;
      out += `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
      if (!scheduled) { scheduled = true; queueMicrotask(write); }
    };
    const enqueue = (text: string) => {
      if (closed || !controller) return;
      // a page that does not read is let go; it opens another stream from its cursors
      if ((controller.desiredSize ?? 0) < -MAX_QUEUED_BYTES) { close(); return; }
      controller.enqueue(encoder.encode(text));
    };
    const write = () => {
      scheduled = false;
      if (closed || !controller || !out) return;
      const text = out; out = '';
      enqueue(text);
    };
    const close = () => {
      if (closed) return;
      closed = true; clearInterval(beat); clearTimeout(throttle);
      for (const remove of removers.splice(0)) { try { remove(); } catch { /* already gone */ } }
      try { controller?.close(); } catch { /* already closed */ }
    };
    removers.push(holdStream(ctx, close));
    // a paired device's stream through the remote door is listed under the device, so revoking it ends the stream at once
    const listener = c.get('listener');
    if (listener?.door && listener.device) removers.push(holdForDevice(ctx, listener.device.id, close));

    // Listen first, then replay: an append that lands between the two is sent once, by whichever sees it first (floor).
    const floor = new Map<string, number>(), sessions = new Set(want.keys());
    const pending: ManagedEvent[][] = [];
    let ready = false;
    const deliver = (events: readonly ManagedEvent[]) => {
      const by = new Map<string, ManagedEvent[]>();
      for (const e of events) {
        if (!sessions.has(e.sessionId) || e.seq <= (floor.get(e.sessionId) ?? 0)) continue;
        floor.set(e.sessionId, e.seq);
        if (marker(e)) { if (!by.has(e.sessionId)) by.set(e.sessionId, []); continue; }
        const list = by.get(e.sessionId) ?? []; list.push(e); by.set(e.sessionId, list);
      }
      for (const [s, list] of by) send({ type: 'events', s, events: list, cursor: floor.get(s)! });
    };
    let liveSent = 0, coveredSent = 0;
    if (managed) {
      removers.push(managed.onMessageJournal((events) => { if (!ready) pending.push([...events]); else deliver(events); }));
      removers.push(managed.onLive((m) => {
        if (m.kind === 'event') {
          if (!ready || !sessions.has(m.event.sessionId) || marker(m.event)) return;
          liveSent = Math.max(liveSent, m.live);
          send({ type: 'live', s: m.event.sessionId, l: m.live, e: m.event });
        } else if (liveSent > coveredSent) { coveredSent = m.through; send({ type: 'covered', through: m.through }); }
      }));
    }

    // What else each snapshot shows, compared after a change (throttled), so the page reads it again only when it moved.
    const revisions = new Map<string, string | undefined>();
    const revision = (key: string): string | undefined => {
      const [kind, id] = [key[0], key.slice(2)];
      try { return kind === 's' ? managed?.liveRevision(id) : kind === 'r' ? ctx.rooms?.liveRevision(id) : ctx.rooms?.teamRevision(id); }
      catch { return undefined; }
    };
    const keys = [...[...sessions].map((s) => `s:${s}`), ...rooms.map((r) => `r:${r}`), ...teams.map((t) => `t:${t}`)];
    const compare = () => {
      throttle = undefined;
      if (closed) return;
      for (const key of keys) {
        const now = revision(key), before = revisions.get(key);
        if (now === before) continue;
        revisions.set(key, now);
        const id = key.slice(2);
        if (now === undefined) { send({ type: 'gone', ...(key[0] === 's' ? { s: id } : key[0] === 'r' ? { r: id } : { t: id }) }); if (key[0] === 's') sessions.delete(id); continue; }
        send(key[0] === 's' ? { type: 'changed', s: id } : key[0] === 'r' ? { type: 'room', r: id } : { type: 'team', t: id });
      }
    };
    const changed = () => { if (!closed && !throttle) { throttle = setTimeout(compare, CHANGE_THROTTLE_MS); throttle.unref?.(); } };
    if (managed) removers.push(managed.onChange(changed));
    if (ctx.rooms && (rooms.length || teams.length)) removers.push(ctx.rooms.onSaved(changed));
    // issue change events carry ids and the kind of change only (shared/issues.ts IssueChangeEvent): the page reads again
    if (ctx.issues && issueProjects.length) {
      const all = issueProjects.includes('*'), wanted = new Set(issueProjects);
      removers.push(ctx.issues.onChange((e) => { if (all || wanted.has(e.projectId)) send({ type: 'issues', projectId: e.projectId, kind: e.kind, op: e.op, ...e.refs }); }));
    }
    // the themes file's saves: its revision only, never a theme (the page reads GET /api/themes again)
    if (themes) removers.push(ctx.themes.onChange((rev) => send({ type: 'themes', rev })));
    // Shared projects' changes: a project's id or none, the kind, the service's revision; never content or an invitation
    if (collab && ctx.collab) {
      try { removers.push(ctx.collab.onChange((e) => send({ type: 'collab', k: e.kind, p: e.projectId, rev: e.rev }))); }
      catch (error) { close(); return c.json({ error: (error as Error).message, code: 'TOO_LARGE' }, 413); }
    }

    send({ type: 'hello', boot: bootOf(managed ?? ctx), heartbeatMs });
    // The replay, per conversation, with the snapshot's own rules (ManagedSessions.snapshot): its retained events after the
    // cursor, never the completion markers; a cursor below what is kept, or above the newest, is a reset. (No conversation
    // is asked for when there is no managed service: refused above.)
    const history = managed?.messageJournal() ?? { events: [] }, cursors = ctx.orchestration.store.managedHistory.cursors;
    for (const [s, cursor] of want) {
      const rev = revision(`s:${s}`);
      revisions.set(`s:${s}`, rev);
      if (rev === undefined) { send({ type: 'gone', s }); sessions.delete(s); continue; }
      const all = history.events.filter((e) => e.sessionId === s);
      const position = cursors[s] ?? { last: all.at(-1)?.seq ?? 0, trimmedThrough: 0 };
      if (cursor > 0 && (cursor < position.trimmedThrough || cursor > position.last)) { send({ type: 'reset', s }); sessions.delete(s); continue; }
      const after = all.filter((e) => e.seq > cursor), shown = after.filter((e) => !marker(e));
      if (shown.length > LIVE_REPLAY_MAX) { send({ type: 'reset', s }); sessions.delete(s); continue; }
      floor.set(s, Math.max(cursor, after.at(-1)?.seq ?? cursor));
      if (shown.length) send({ type: 'events', s, events: shown, cursor: floor.get(s)! });
    }
    for (const key of keys) if (key[0] !== 's') { const rev = revision(key); revisions.set(key, rev); if (rev === undefined) send({ type: 'gone', ...(key[0] === 'r' ? { r: key.slice(2) } : { t: key.slice(2) }) }); }
    ready = true;
    for (const batch of pending.splice(0)) deliver(batch);

    const stream = new ReadableStream<Uint8Array>({
      start(ctrl) {
        controller = ctrl;
        c.req.raw.signal.addEventListener('abort', close, { once: true });
        if (c.req.raw.signal.aborted) { close(); return; }
        write();
        beat = setInterval(() => enqueue(': hb\n\n'), heartbeatMs);
        beat.unref?.();
      },
      cancel() { close(); },
    }, new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }));
    return new Response(stream, { headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store, no-transform', 'X-Content-Type-Options': 'nosniff', 'X-Accel-Buffering': 'no' } });
  });
}

/**
 * The streams paired devices hold through the remote door, by device, for each service (S4, 2026-11-20). Revoking a device
 * closes its sockets and its call (start.ts, the door's revoked hook), and with closeDeviceStreams its live streams too:
 * before, a revoked device kept receiving conversation events until its page reloaded or the door closed. Streams from the
 * PC's own page are never listed here.
 */
const doorStreams = new WeakMap<AppContext, Map<string, Set<() => void>>>();
/** Every live SSE stream open on this service (local page and remote door), closed immediately on Quit. */
const allStreams = new WeakMap<AppContext, Set<() => void>>();

/** Lists one stream's close for this service; returns what takes it off the list again. */
function holdStream(ctx: AppContext, close: () => void): () => void {
  let held = allStreams.get(ctx);
  if (!held) allStreams.set(ctx, (held = new Set()));
  held.add(close);
  return () => { held.delete(close); if (!held.size && allStreams.get(ctx) === held) allStreams.delete(ctx); };
}

/** Ends every live SSE stream open on this service (local page and remote door), used at shutdown. */
export function closeAllLiveStreams(ctx: AppContext): void {
  for (const close of [...(allStreams.get(ctx) ?? [])]) close();
}

/** Lists one stream's close under its device; returns what takes it off the list again. */
function holdForDevice(ctx: AppContext, deviceId: string, close: () => void): () => void {
  let devices = doorStreams.get(ctx);
  if (!devices) doorStreams.set(ctx, (devices = new Map()));
  const held = devices.get(deviceId) ?? new Set<() => void>();
  devices.set(deviceId, held);
  held.add(close);
  return () => { held.delete(close); if (!held.size && devices.get(deviceId) === held) devices.delete(deviceId); };
}

/** Ends every live stream this device holds through the remote door (it was revoked). */
export function closeDeviceStreams(ctx: AppContext, deviceId: string): void {
  for (const close of [...(doorStreams.get(ctx)?.get(deviceId) ?? [])]) close();
}

/** This start's managed service (its live numbers count from 1 again with a new one), so a page that reconnects to a new
 * start drops what it held provisionally. Random, and tied to nothing secret. */
const boots = new WeakMap<object, string>();
function bootOf(managed: object): string {
  let boot = boots.get(managed);
  if (!boot) { boot = randomBytes(8).toString('hex'); boots.set(managed, boot); }
  return boot;
}
