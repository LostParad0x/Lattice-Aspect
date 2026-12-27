import type { Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import type { RoomMessageEvent, RoomSourceEvent } from '../orchestration/rooms.js';
import { gatewayOnly } from './mcp-inbox.js';

const id = z.string().regex(/^[a-f0-9]{32}$/);
const resource = z.object({ team_id: id.optional(), conversation_id: id.optional(), conversation_kind: z.literal('managed').optional(), all_conversations: z.literal('1').optional() }).strict().refine(x => x.all_conversations ? !x.team_id && !x.conversation_id && !x.conversation_kind : x.conversation_kind ? !!x.conversation_id && !x.team_id : !!x.team_id || !!x.conversation_id);
const cursor = z.object({ epoch: z.string().uuid(), after: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }).strict();
/** Herdr H3 (2026-11-07): what a gateway may ask for. A gateway that asks for nothing receives exactly what it did before. */
const historyQuery = cursor.extend({ attention: z.literal('1').optional() }).strict();
const streamQuery = historyQuery.extend({ heartbeat: z.literal('1').optional() }).strict();
/** Advertised only to a gateway that asks (head?features=1): an older gateway's strict head schema sees the old shape. */
export const EVENT_FEATURES = ['attention', 'heartbeat'] as const;
/** Pattern after herdr-core ad23942 (Apache-2.0), server.rs: a heartbeat into an empty queue every 15 s. */
export const HEARTBEAT_MS = 15_000;
const encoder = new TextEncoder();
const plain = (event: RoomSourceEvent): RoomMessageEvent => { const { attention: _attention, ...rest } = event; return rest; };

/** Internal, gateway-authenticated metadata bridge. This is not the ChatGPT webhook transport. */
export function registerMcpEvents(api: Hono, ctx: AppContext, opts: { heartbeatMs?: number } = {}): void {
  const authorized = gatewayOnly(ctx.config.dataDir), heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  api.get('/platform/mcp/events/head', c => {
    if (!authorized(c)) return c.json({ error: 'Not available.' }, 404);
    try { const head = ctx.rooms.messageEventHead(); return c.json(c.req.query('features') === '1' ? { ...head, features: [...EVENT_FEATURES] } : head); }
    catch { return c.json({ error: 'Event history unavailable.' }, 503); }
  });
  api.get('/platform/mcp/events/meta', c => {
    if (!authorized(c)) return c.json({ error: 'Not available.' }, 404);
    const parsed = resource.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: 'Invalid arguments.' }, 400);
    try {
      if ((parsed.data.all_conversations || parsed.data.conversation_kind) && !ctx.agents.managed?.messageHistoryAvailable()) throw new Error('Managed history unavailable.');
      const head = ctx.rooms.messageEventHead();
      let allowed = parsed.data.all_conversations === '1';
      if (parsed.data.conversation_kind === 'managed') { try { allowed = !ctx.agents.managed!.get(parsed.data.conversation_id!).archivedAt; } catch { allowed = false; } }
      else if (!allowed) allowed = ctx.rooms.messageEventResource(parsed.data.team_id, parsed.data.conversation_id);
      return c.json({ ...head, allowed });
    } catch { return c.json({ error: 'Event history unavailable.' }, 503); }
  });
  api.get('/platform/mcp/events/history', c => {
    if (!authorized(c)) return c.json({ error: 'Not available.' }, 404);
    const parsed = historyQuery.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: 'Invalid cursor.' }, 400);
    try { return c.json(ctx.rooms.messageEventHistory(parsed.data.after, parsed.data.epoch, { attention: parsed.data.attention === '1' })); }
    catch { return c.json({ error: 'Event history unavailable.' }, 503); }
  });
  api.get('/platform/mcp/events/stream', c => {
    if (!authorized(c)) return c.json({ error: 'Not available.' }, 404);
    const parsed = streamQuery.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: 'Invalid cursor.' }, 400);
    const attention = parsed.data.attention === '1', project = (event: RoomSourceEvent) => attention ? ctx.rooms.withAttention(event) : plain(event);
    let history: ReturnType<typeof ctx.rooms.messageEventHistory>, remove = () => {}, streamController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let closed = false, ready = false, index = 0, floor = 0, beat: NodeJS.Timeout | undefined;
    const pending: RoomMessageEvent[] = [];
    const close = () => { if (closed) return; closed = true; clearInterval(beat); remove(); try { streamController?.close(); } catch { /* Already closed. */ } };
    const pump = () => {
      const controller = streamController;
      if (!controller || closed || !ready) return;
      while ((controller.desiredSize ?? 0) > 0) {
        const event = history.events[index++] ?? pending.shift();
        if (!event) break;
        controller.enqueue(encoder.encode(JSON.stringify(project(event)) + '\n'));
      }
    };
    // Only for a gateway that asked: a line when nothing is queued, outside the 512-pending count, so silence means stuck.
    const heartbeat = () => {
      const controller = streamController, position = ctx.rooms.messageEventPosition();
      if (!controller || closed || !ready || pending.length || index < history.events.length || (controller.desiredSize ?? 0) <= 0 || !position) return;
      controller.enqueue(encoder.encode(JSON.stringify({ heartbeat: true, epoch: position.epoch, head: position.head }) + '\n'));
    };
    try {
      // Listen before taking the replay snapshot. Queued notifications at or below its head are duplicates.
      remove = ctx.rooms.onMessageEvent(event => {
        if (!event) { close(); return; }
        if (closed || !ready || event.sourceSeq <= floor) return;
        floor = event.sourceSeq;
        if (pending.length >= 512) { close(); return; }
        pending.push(event); pump();
      });
      history = ctx.rooms.messageEventHistory(parsed.data.after, parsed.data.epoch, { attention });
      if (history.gap) { remove(); return c.json({ error: 'Event history gap.' }, 409); }
      floor = history.head; ready = true;
    } catch { remove(); return c.json({ error: 'Event history unavailable.' }, 503); }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller; c.req.raw.signal.addEventListener('abort', close, { once: true }); pump();
        if (parsed.data.heartbeat === '1' && !closed) { beat = setInterval(heartbeat, heartbeatMs); beat.unref?.(); }
      },
      pull() { pump(); },
      cancel() { close(); },
    });
    return new Response(stream, { headers: { 'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' } });
  });
}
