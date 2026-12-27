import type { Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { body, fail } from '../lib/http.js';

/**
 * Health in one place (upgrade plan 1.7, 2026-11-10; server/health/service.ts):
 *   GET  /api/system/health      every check's rows (state, sentence, fix line, when it last ran), failing first, and
 *                                each check with when it last ran. Read only, and reading it runs nothing: the rows are
 *                                what the checks last found on their own slow timer. No page key is needed.
 *   POST /api/system/health/run  { check?: id }: run that check again now, or all of them, and answer with the list.
 *                                It changes nothing on the PC either, but it makes the service work (a version probe,
 *                                a look at the gateway's port), so like every other POST it needs the page key.
 * Both are served through the remote door too, to a paired device.
 */
const runSchema = z.object({ check: z.string().regex(/^[a-z][a-z0-9-]{0,40}$/).optional() }).strict();

export function registerHealthRoutes(api: Hono, ctx: AppContext): void {
  api.get('/system/health', (c) => c.json(ctx.health.report()));
  api.post('/system/health/run', async (c) => {
    try {
      const input = await body(c, runSchema);
      return c.json(await ctx.health.run(input.check));
    } catch (error) { return fail(c, error); }
  });
}
