import type { Context } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { sameKey } from '../lib/page-key.js';
import { writeConfigSwitch } from '../config/file.js';
import type { ModuleApi } from '../modules/registry.js';
import { requestActor } from './routes.js';

/**
 * The issues drop folder's routes (2026-11-20; issues/drop-folder.ts), registered by the `issues` module, so with it off
 * each answers 404 MODULE_OFF and nothing is read.
 *
 *   GET  /api/issues/drop-folder          where the folder is, the switch, today's count against the limit, and the last
 *                                         pass (and the last that took a file); behind the page key, as every read.
 *   POST /api/issues/drop-folder          asks for one pass now. It carries no facts: a body other than nothing or {} is
 *                                         refused, and the pass reads only the drop folder itself. Switched off, it says so
 *                                         and reads nothing (409).
 *   POST /api/issues/drop-folder/switch   { on }: the switch, written to data/config.json ("issues": { "dropFolder" }) and
 *                                         applied at once. Turning it on is the owner's on the PC: through the remote door
 *                                         it can only be turned off (the drop folder is a way in, as the door and the
 *                                         gateway are, which are turned on only on the PC).
 * Each POST needs the page key, the app's own Origin and this start's approval token, as every change of the module.
 */
const switchSchema = z.object({ on: z.boolean() }).strict();

export function registerDropFolderRoutes(api: ModuleApi, ctx: AppContext): void {
  const drop = () => { if (!ctx.issuesDropFolder) throw coded('Issues and Releases is not running in this service.', 'UNAVAILABLE'); return ctx.issuesDropFolder; };
  const approved = (c: Context) => {
    if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
  };
  api.get('/issues/drop-folder', (c: Context) => {
    try { return c.json(drop().status()); } catch (error) { return fail(c, error); }
  });
  api.post('/issues/drop-folder', async (c: Context) => {
    try {
      approved(c);
      const text = (await c.req.text()).trim();
      if (text && text.replace(/\s+/g, '') !== '{}') throw coded('This request takes no facts: it only asks Lattice Aspect to read the issues drop folder now. Send it with no body.', 'BAD_REQUEST');
      const pass = await drop().run('request');
      return c.json({ pass, status: drop().status() });
    } catch (error) { return fail(c, error); }
  });
  api.post('/issues/drop-folder/switch', async (c: Context) => {
    try {
      approved(c);
      const d = drop();
      const { on } = await body(c, switchSchema);
      if (on && requestActor(c).via === 'remote') throw coded('The issues drop folder is turned on only in Lattice Aspect on the PC.', 'FORBIDDEN');
      // a config.json that cannot be read as settings is never overwritten: the refusal says why, as a conflict
      try { writeConfigSwitch(ctx.config.dataDir, ['issues', 'dropFolder'], on); } catch (error) { throw coded((error as Error).message, 'CONFLICT'); }
      ctx.config.issues = { ...(ctx.config.issues ?? { dropFolder: true }), dropFolder: on };
      return c.json(d.status());
    } catch (error) { return fail(c, error); }
  });
}
