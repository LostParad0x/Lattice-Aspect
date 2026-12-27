import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { z } from 'zod/v3';
import { toJSONSchema } from 'zod';
import { body, fail } from '../../lib/http.js';
import { TURN_TOOLS_HEADER, type TurnToolRegistry } from './turn-tools.js';
import { pictureContent } from './tool-pictures.js';

/**
 * The tool bridge's two routes (turn-tools.ts, tools-bridge.ts): what the running turn of one session offers, and one call
 * of it. They answer only to that session's own secret in the x-agentic-os-turn-tools header, on the local listener only
 * (never the remote door) and never to a browser page (no Origin). Anything else gets the same bare 404, so nothing tells
 * a caller whether a session or a turn exists. They need no page key (app.ts originGuard), because they check their own.
 */
export const NO_TURN = 'No turn of this conversation is running; the tool was not run.';
const callInput = z.object({
  name: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/),
  input: z.record(z.unknown()).optional(),
  callId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/),
}).strict();

export function registerTurnToolRoutes(api: Hono, registry: TurnToolRegistry): void {
  api.use('/turn-tools/*', bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: 'Request exceeds 64 KiB.', code: 'TOO_LARGE' }, 413) }));
  const tokenOf = (c: Context): string | undefined => {
    const listener = c.get('listener');
    if (!listener || listener.door || c.req.header('origin') !== undefined) return undefined;
    const token = c.req.header(TURN_TOOLS_HEADER);
    return registry.resolve(token) ? token : undefined;
  };
  const hidden = (c: Context) => c.json({ error: 'Not found' }, 404);

  api.get('/turn-tools', (c) => {
    const token = tokenOf(c), found = token ? registry.resolve(token) : undefined;
    if (!found) return hidden(c);
    const tools = (found.turn?.tools.specs ?? []).map((t) => {
      const { $schema: _draft, ...inputSchema } = toJSONSchema(t.input) as Record<string, unknown>;
      return { name: t.name, description: t.description, inputSchema };
    });
    return c.json({ tools });
  });

  api.post('/turn-tools/call', async (c) => {
    const token = tokenOf(c);
    if (!token) return hidden(c);
    let input: z.infer<typeof callInput>;
    try { input = await body(c, callInput); } catch (error) { return fail(c, error); }
    // asked again after the body was read: a turn that ended meanwhile runs nothing
    const turn = registry.resolve(token)?.turn;
    if (!turn) return c.json({ text: NO_TURN, success: false });
    const result = await turn.tools.call(input.name, input.input ?? {}, { callId: `${turn.actionId}:${input.callId}` });
    // a picture the tool returned (2026-11-23, tool-pictures.ts): its bytes and type only, never where it is on this PC
    return c.json({ text: result.text, success: result.success, ...(result.pictures?.length ? { images: pictureContent(result.pictures).map(({ data, mimeType }) => ({ data, mimeType })) } : {}) });
  });
}
