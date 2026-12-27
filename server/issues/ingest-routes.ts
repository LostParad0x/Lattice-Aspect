import type { Context } from 'hono';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { coded, fail } from '../lib/http.js';
import { sameKey } from '../lib/page-key.js';
import type { ModuleApi } from '../modules/registry.js';

/**
 * The two routes of the release-record wiring (Issues and Releases A3, 2026-11-19; server/issues/wiring.ts), registered by
 * the `issues` module, so with it off both answer 404 MODULE_OFF and nothing is read.
 *
 *   GET  /api/issues/release-records   the last pass (counts per kind, what was skipped or unassigned, when) and the
 *                                      service's own newest observation; behind the page key, as every read.
 *   POST /api/issues/release-records   asks for one pass now. It carries no facts: a body other than nothing or {} is
 *                                      refused, and the pass reads only the release controller's own folder, with a
 *                                      collector minted in the service. Behind the page key, the app's own Origin and
 *                                      this start's approval token.
 * The path names no ingestion on purpose: no route of the module reaches the restricted ingestion with a fact
 * (issues-capture.test.ts holds every path to that).
 */
export function registerIngestRoutes(api: ModuleApi, ctx: AppContext): void {
  const wiring = () => { if (!ctx.issuesWiring) throw coded('Issues and Releases is not running in this service.', 'UNAVAILABLE'); return ctx.issuesWiring; };
  api.get('/issues/release-records', (c: Context) => {
    try { return c.json(wiring().status()); } catch (error) { return fail(c, error); }
  });
  api.post('/issues/release-records', async (c: Context) => {
    try {
      if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
      const text = (await c.req.text()).trim();
      if (text && text.replace(/\s+/g, '') !== '{}') throw coded('This request takes no facts: it only asks Lattice Aspect to read the release controller\'s own records. Send it with no body.', 'BAD_REQUEST');
      const pass = await wiring().run('request');
      return c.json({ pass, status: wiring().status() });
    } catch (error) { return fail(c, error); }
  });
}
