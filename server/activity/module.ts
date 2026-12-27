import type { Context } from 'hono';
import { ACTIVITY_KINDS, ACTIVITY_SESSION_RE } from '../../shared/activity.js';
import { SAFE_NAMESPACE_RE } from '../lib/paths.js';
import { fail, type ErrWithCode } from '../lib/http.js';
import type { ServerModule } from '../modules/registry.js';
import type { ActivityService } from './service.js';

/**
 * The Live Activity module (upgrade plan 5.2, 2026-11-11; docs/MODULES.md): what sessions observably read, changed and
 * ran, from their transcripts. Its service is made through the registry (createContext, modules.make), so with
 * "modules": { "activity": false } no transcript is watched for it and Projects and the Canvas, which take it as an
 * optional reader, draw no activity. Its two routes then say the module is off. They are as they were in server/routes.ts;
 * read-only, nothing here sends or starts anything.
 */
const notFound = (what: string): ErrWithCode => Object.assign(new Error(`${what} not found`), { code: 'NOT_FOUND' });

export const activityModule: ServerModule = {
  id: 'activity',

  routes(api, ctx) {
    const { store } = ctx;
    const activity = (): ActivityService => { if (!ctx.activity) throw Object.assign(new Error('Live Activity is not running in this service.'), { code: 'UNAVAILABLE' }); return ctx.activity; };
    const wrap = (fn: (c: Context) => unknown) => async (c: Context) => {
      try {
        return c.json(await fn(c));
      } catch (err) {
        return fail(c, err);
      }
    };
    api.get('/activity/feed', wrap(async (c) => {
      const q = c.req.query();
      if (q.projectId !== undefined && !/^[A-Za-z0-9_-]{1,160}$/.test(q.projectId)) throw Object.assign(new Error('Not a project id'), { code: 'BAD_REQUEST' });
      if (q.projectId && !store.state.projects.some((p) => p.id === q.projectId)) throw notFound('Project');
      // any runtime's session (upgrade plan 3.3): Claude and Codex from their records, the others from their own events
      if (q.session !== undefined && !ACTIVITY_SESSION_RE.test(q.session)) throw Object.assign(new Error('Not a session key'), { code: 'BAD_REQUEST' });
      if (q.ns !== undefined && !SAFE_NAMESPACE_RE.test(q.ns)) throw Object.assign(new Error('Not a map'), { code: 'BAD_REQUEST' });
      const num = (v: string | undefined) => (v !== undefined && /^\d{1,6}$/.test(v) ? Number(v) : undefined);
      const kinds = (q.kinds ?? '').split(',').filter((k): k is (typeof ACTIVITY_KINDS)[number] => (ACTIVITY_KINDS as readonly string[]).includes(k));
      return activity().feed({ ...(q.projectId ? { projectId: q.projectId } : {}), ...(q.session ? { session: q.session.toLowerCase() } : {}), ...(q.ns ? { ns: q.ns } : {}), ...(num(q.window) ? { windowMin: num(q.window) } : {}), ...(kinds.length ? { kinds } : {}), ...(num(q.limit) ? { limit: num(q.limit) } : {}) });
    }));
    api.get('/activity/events/:id', wrap((c) => activity().evidence(c.req.param('id') ?? '')));
  },
};
