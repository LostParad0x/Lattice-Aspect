import path from 'node:path';
import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { ownerRef } from '../lib/owner.js';
import { snapshotReporter } from './snapshots.js';
import { sameKey } from '../lib/page-key.js';

/**
 * Housekeeping (upgrade plan 1.6, 2026-11-10; system/checkouts.ts, system/snapshots.ts):
 *   GET  /api/checkouts          every registered project's checkouts with who is in each, the folders git no longer
 *                                lists, and the checkouts two or more live sessions can write in (?fresh=1 asks git again)
 *   POST /api/checkouts/remove   { projectId, path, head }: remove one worktree, if every check passes at that moment
 *   POST /api/checkouts/leftovers/remove   { projectId, path }: remove one leftover folder that is empty or holds only links
 *   GET  /api/system/snapshots   the install snapshots: count, size, and what a prune would free (?fresh=1 measures again)
 * The two reads change nothing. Each removal is a real action: it needs the page key (the app's originGuard) and, as
 * every confirmation, the app's own Origin and this start's approval token. There is no route that prunes snapshots, and
 * none that removes anything by itself.
 */
const removeSchema = z.object({ projectId: z.string().min(1).max(160), path: z.string().min(1).max(1024), head: z.string().regex(/^[0-9a-f]{40,64}$/) }).strict();
const leftoverSchema = z.object({ projectId: z.string().min(1).max(160), path: z.string().min(1).max(1024) }).strict();

export function registerCheckoutRoutes(api: Hono, ctx: AppContext): void {
  const wrap = (fn: (c: Context) => unknown, mutate = false) => async (c: Context) => {
    try {
      if (mutate && (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken))) throw coded('This action requires the current Lattice Aspect page. Reload after a service restart.', 'FORBIDDEN');
      return c.json(await fn(c));
    } catch (error) { return fail(c, error); }
  };
  const by = (c: Context) => {
    const device = c.get('listener')?.device;
    return `${ownerRef()} (${device ? `through remote access, on ${device.name}` : 'in Lattice Aspect on this PC'})`;
  };
  api.get('/checkouts', wrap((c) => ctx.checkouts.inventory({ fresh: c.req.query('fresh') === '1' })));
  api.post('/checkouts/remove', wrap(async (c) => ctx.checkouts.remove(await body(c, removeSchema), by(c)), true));
  api.post('/checkouts/leftovers/remove', wrap(async (c) => ctx.checkouts.removeLeftover(await body(c, leftoverSchema), by(c)), true));
  const snapshots = snapshotReporter({ module: path.join(ctx.config.appRoot, 'scripts', 'release-prune.mjs'), repo: ctx.config.appRoot });
  api.get('/system/snapshots', wrap((c) => snapshots(c.req.query('fresh') === '1')));
}
