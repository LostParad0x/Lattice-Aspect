import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { ownerRef } from '../lib/owner.js';
import { sameKey } from '../lib/page-key.js';

/**
 * Pause everything (upgrade plan 1.2, 2026-11-10; server/pause/control.ts):
 *   GET  /api/pause        the one answer to "is this running": the level, every piece of work Agentic OS runs with its
 *                          state and who started it, the sessions it only observes, and the record of changes of level
 *   POST /api/pause/level  { level: off | hold | drain | cancel, via? }: set the level; off releases the pause
 *   POST /api/pause/force  { confirm: [ids], via? }: end by force exactly the pieces named, each checked again for
 *                          ownership; anything else, and anything Agentic OS only observes, is refused by name
 * Changing the level is a real action, not a layout action: both changes need the page key (the app's originGuard) and,
 * as every confirmation, the app's own Origin and this start's approval token. Who made the change is recorded from the
 * listener the request came in on (a paired device by its name), never from what the request says about itself; `via`
 * only tells the tray menu from the window on the PC.
 */
const via = z.enum(['window', 'tray']).optional();
const levelSchema = z.object({ level: z.enum(['off', 'hold', 'drain', 'cancel']), via }).strict();
const forceSchema = z.object({ confirm: z.array(z.string().min(1).max(200)).min(1).max(200), via }).strict();

export function registerPauseRoutes(api: Hono, ctx: AppContext): void {
  const wrap = (fn: (c: Context) => unknown, mutate = false) => async (c: Context) => {
    try {
      if (mutate && (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken))) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
      return c.json(await fn(c));
    } catch (error) { return fail(c, error); }
  };
  const by = (c: Context, from?: 'window' | 'tray') => {
    const device = c.get('listener')?.device;
    return `${ownerRef()} (${device ? `through remote access, on ${device.name}` : from === 'tray' ? 'from the tray menu' : 'in Lattice Aspect on this PC'})`;
  };
  api.get('/pause', wrap(() => ctx.pause.status()));
  api.post('/pause/level', wrap(async (c) => { const input = await body(c, levelSchema); return ctx.pause.setLevel(input.level, by(c, input.via)); }, true));
  api.post('/pause/force', wrap(async (c) => { const input = await body(c, forceSchema); return ctx.pause.force(input.confirm, by(c, input.via)); }, true));
}
