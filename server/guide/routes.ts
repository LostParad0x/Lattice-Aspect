import { GUIDE_SETUP_TARGETS } from '../../shared/guide-setup.js';
import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import type { AppContext } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { requireOwnerPage } from '../setup/routes.js';
import { connectionBy } from '../connections/routes.js';
import { guideReadFailureSchema, guideStartSchema } from '../../shared/guide.js';
import { readGuideOpenCodeModels } from './opencode-models.js';
import { guideService } from './service.js';

/**
 * The setup guide's routes (upgrade plan, addition B; server/guide/service.ts):
 *   GET  /api/guide                        the guide, its steps and whether it is offered on this setup (a read)
 *   GET  /api/guide/steps/:id/share        a waiting import step's file, read again, for the team's form (a read)
 *   POST /api/guide/start                  the newcomer's own click: one managed agent, made, not started
 *   POST /api/guide/end                    archives the guide's agent (its conversation is kept)
 *   POST /api/guide/set-aside              releases only a guide stuck after End; its conversation and custody record stay in Agents
 *   POST /api/guide/steps/:id/confirm      the newcomer confirms a step: written through the page's own writes
 *   POST /api/guide/steps/:id/undo         takes back what a confirmed step made, as far as it is unchanged and unused
 *   POST /api/guide/steps/:id/dismiss      sets a waiting step aside; nothing is written
 * Every route holds the page key (the app's guard before any route); each change also needs the app's own Origin and this
 * start's approval token (requireOwnerPage), as every confirmation. The MCP gateway has no way here (its key opens only its
 * own routes), and the guide's own turn has only its two tools, neither of which confirms.
 */
const STEP_ID = /^[a-f0-9]{16}$/;
const empty = z.object({}).strict();

export function registerGuideRoutes(api: Hono, ctx: AppContext): void {
  const wrap = (fn: (c: Context) => unknown) => async (c: Context) => {
    try { return c.json(await fn(c)); } catch (error) { return fail(c, error); }
  };
  const owner = (c: Context) => JSON.stringify([connectionBy(c), c.get('listener')?.device?.id ?? 'pc']);
  const step = (c: Context) => { const id = c.req.param('id') ?? ''; if (!STEP_ID.test(id)) throw coded('No such step.', 'NOT_FOUND'); return id; };
  const raw = async (c: Context): Promise<unknown> => { try { return await c.req.json(); } catch { throw coded('Request body must be JSON', 'BAD_REQUEST'); } };
  api.get('/guide', wrap(c => guideService(ctx).viewNow(owner(c))));
  api.post('/guide/composer/yes', wrap(async c => {
    requireOwnerPage(c, ctx);
    const input = await body(c, z.object({ sessionId: z.string().min(1).max(200), key: z.string().uuid(), text: z.string().max(20000), draftVersion: z.string().regex(/^[a-f0-9]{64}$/), shown: z.string().regex(/^[a-f0-9]{64}$/).nullable() }).strict());
    const guide = guideService(ctx), by = owner(c);
    const result = await guide.composerYes(input, by);
    return { ...result, view: await guide.viewNow(by) };
  }));
  api.get('/guide/steps/:id/share', wrap((c) => guideService(ctx).shareOf(step(c))));
  api.post('/guide/review-setup', wrap(async c => {
    requireOwnerPage(c, ctx);
    const { sessionId, target } = await body(c, z.object({ sessionId: z.string().min(1).max(200), target: z.enum(GUIDE_SETUP_TARGETS) }).strict());
    const guide = guideService(ctx);
    await guide.propose(sessionId, { kind: 'review-setup', target, why: 'You chose this setup.' });
    return guide.viewNow(owner(c));
  }));
  api.post('/guide/start', wrap(async (c) => { requireOwnerPage(c, ctx); return await guideService(ctx).start(await body(c, guideStartSchema)); }));
  api.post('/guide/read-failure', wrap(async c => { requireOwnerPage(c, ctx); guideService(ctx).recordReadFailure(await body(c, guideReadFailureSchema)); return { received: true }; }));
  api.post('/guide/opencode-models', wrap(async c => { requireOwnerPage(c, ctx); await body(c, z.object({ nativeTrusted: z.literal(true) }).strict()); return readGuideOpenCodeModels(ctx); }));
  api.post('/guide/end', wrap(async (c) => { requireOwnerPage(c, ctx); await body(c, empty); return guideService(ctx).end(); }));
  api.post('/guide/set-aside', wrap(async (c) => { requireOwnerPage(c, ctx); const input = await body(c, z.object({ sessionId: z.string().min(1).max(200) }).strict()); return guideService(ctx).setAside(input.sessionId); }));
  api.post('/guide/steps/:id/confirm', wrap(async (c) => { requireOwnerPage(c, ctx); const id = step(c); await guideService(ctx).confirm(id, await raw(c), connectionBy(c)); return guideService(ctx).viewNow(owner(c)); }));
  api.post('/guide/steps/:id/undo', wrap(async (c) => { requireOwnerPage(c, ctx); const id = step(c); await body(c, empty); await guideService(ctx).undo(id, connectionBy(c)); return guideService(ctx).viewNow(owner(c)); }));
  api.post('/guide/steps/:id/dismiss', wrap(async (c) => { requireOwnerPage(c, ctx); const id = step(c); await body(c, empty); guideService(ctx).dismiss(id); return guideService(ctx).viewNow(owner(c)); }));
}
