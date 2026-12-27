import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from '../app.js';
import { trustedOrigin } from '../app.js';
import { body, coded, fail } from '../lib/http.js';
import { sameKey } from '../lib/page-key.js';
import { PERSON_ID_RE, SHARED_PROJECT_ID_RE, TOKEN_RE } from '../../shared/collab/ids.js';
import {
  COLLAB_BODY_MAX, collabAttachSchema, collabReconnectSchema, collabConnectionSchema, collabEmptySchema, collabForgetSchema, collabGrantSchema, collabInviteSchema, collabJoinPreviewSchema, collabJoinSchema,
  collabSharePreviewSchema, collabShareSchema,
} from '../../shared/collab/api.js';
import { registerIdentityRoutes } from './identity/routes.js';
import { IdentityError } from './identity/service.js';
import { collabPorts } from './projects/ports.js';
import { CollabRouteError } from './projects/errors.js';
import { osRefusal } from './projects/store.js';
import type { CollabService } from './service.js';

/**
 * The collaboration module's routes, registered only while the module is on (off, each answers 404 MODULE_OFF,
 * server/modules/registry.ts):
 *
 *   GET    /api/collab/status                         the engine supervisor's state (package 1B)
 *   /api/collab/identity/...                          the identity routes (package 1D, identity/routes.ts)
 *   GET    /api/collab/projects                       every shared project with its state, role, members, route and pending counts
 *   GET    /api/collab/projects/:id                   one, with its devices, invitations, a floor waiting for the person, durability hints
 *   GET    /api/collab/projects/:id/commands          this device's commands in it and their durability, a page at a time (?after=&limit=)
 *   GET    /api/collab/projects/:id/invitations       invitations made here: ids, roles, times, states (never their text or code)
 *   POST   /api/collab/projects/preview               what sharing a local project would do; changes nothing
 *   POST   /api/collab/projects                       share a local project as a new shared project hosted here
 *   POST   /api/collab/projects/:id/invitations       a new invitation: its text and comparison code, this once
 *   DELETE /api/collab/projects/:id/invitations/:inv  cancels one
 *   POST   /api/collab/projects/:id/leave             stop syncing (membership and the local copy stay)
 *   POST   /api/collab/projects/:id/open              sync again after leaving
 *   POST   /api/collab/projects/:id/retry             a joined project tries its host again now
 *   POST   /api/collab/projects/:id/attach            attaches a held shared project no local project carries yet
 *   POST   /api/collab/projects/:id/forget            removes this PC's copy (confirm repeats the id)
 *   POST   /api/collab/join/preview                   reads a pasted invitation; connects to nothing, keeps nothing
 *   POST   /api/collab/join                           joins from the text into a new or an existing local project
 *   POST   /api/collab/unlock                         lets the identity be used again after a lock
 *   GET    /api/collab/connection                     the connection settings, this PC's addresses, whether the grant is set
 *   POST   /api/collab/connection                     saves them (opens nothing by itself)
 *   POST   /api/collab/connection/grant               sets or clears the relay service's grant (never returned)
 *   GET    /api/collab/diagnostics                    the engine's network state and per-peer routes, with the service's view
 *   GET    /api/collab/diagnostics/export             the sanitized diagnostics file (codes, counts, versions, times; PC only)
 *
 * Reads need the page key, as every read. Every change needs the page key (checked before any route runs), and this
 * start's approval token and the app's own Origin, checked here before the body is read; no body above COLLAB_BODY_MAX
 * is read at all (413). Bodies are the bounded strict schemas in shared/collab/api.ts. Refusals answer with their own
 * code and status (projects/errors.ts), never a 500 for a state the page can show.
 *
 * The remote door, following the identity routes and the remote and gateway switches (what widens access happens only on
 * the PC): a paired device may read everything here, stop syncing a project and cancel an invitation (both take access
 * away). Anything that can make the PC listen, connect out, join, make an invitation, change the connection settings, set
 * the grant, let the identity be used again or remove a project's copy answers 403 through the door.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Sharing, joining, invitations, connection settings and removing a project\'s copy happen only in Lattice Aspect on the PC.';
const EXPORT_DOOR_TEXT = 'Saving the diagnostics file happens only in Lattice Aspect on the PC.';

/** The changes a paired device may make through the remote door, as `METHOD path`; every other change here is the PC's only. */
export const COLLAB_DOOR_ALLOWED: ReadonlySet<string> = new Set(['POST /collab/projects/:id/leave', 'DELETE /collab/projects/:id/invitations/:invitationId']);

function answer(c: Context, error: unknown) {
  // an operating-system error that reached a route (a file Windows holds, a folder that could not be made) is answered
  // as busy with no path, never the 500 whose message would carry one
  const e = osRefusal(error);
  if (e instanceof CollabRouteError) return c.json(e.body(), e.status);
  if (e instanceof IdentityError) return c.json({ error: e.message, code: e.code }, e.status);
  return fail(c, e);
}

const projectParam = (c: Context): string => {
  const id = c.req.param('id') ?? '';
  if (!SHARED_PROJECT_ID_RE.test(id)) throw new CollabRouteError('That is not a shared project\'s id.', 'BAD_REQUEST', 400);
  return id;
};

const pageQuery = (c: Context, name: string, max: number): number | undefined => {
  const raw = c.req.query(name);
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d{1,15}$/.test(raw) || Number(raw) > max) throw new CollabRouteError(`${name} is a whole number up to ${max}.`, 'BAD_REQUEST', 400);
  return Number(raw);
};

/** The members' page to start after (a project detail's `peopleNext`): a person id, or nothing for the first page. */
const personQuery = (c: Context): string | undefined => {
  const raw = c.req.query('peopleAfter');
  if (raw === undefined || raw === '') return undefined;
  if (!PERSON_ID_RE.test(raw)) throw new CollabRouteError('peopleAfter is a person\'s id.', 'BAD_REQUEST', 400);
  return raw;
};

export function registerCollabRoutes(api: Hono, ctx: AppContext): void {
  registerIdentityRoutes(api, ctx);
  const service = (): CollabService => {
    if (!ctx.collab) throw ctx.modules.offError('collaboration');
    // a service made by a test after the context started still reads the app through the same ports
    ctx.collab.attach(collabPorts(ctx));
    return ctx.collab;
  };
  const limit = bodyLimit({ maxSize: COLLAB_BODY_MAX, onError: (c) => c.json({ error: `A Shared projects request is at most ${COLLAB_BODY_MAX / 1024} KiB. Nothing was read.`, code: 'TOO_LARGE' }, 413) });
  const read = (fn: (s: CollabService, c: Context) => unknown) => async (c: Context) => {
    try {
      return c.json(await fn(service(), c));
    } catch (error) {
      return answer(c, error);
    }
  };
  const change = (method: 'POST' | 'DELETE', route: string, fn: (s: CollabService, c: Context) => unknown) => async (c: Context) => {
    try {
      const s = service();
      if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded(APPROVAL_TEXT, 'FORBIDDEN');
      if (c.get('listener')?.door && !COLLAB_DOOR_ALLOWED.has(`${method} ${route}`)) throw coded(DOOR_TEXT, 'FORBIDDEN');
      return c.json(await fn(s, c));
    } catch (error) {
      return answer(c, error);
    }
  };
  const post = (route: string, fn: (s: CollabService, c: Context) => unknown) => api.post(route, limit, change('POST', route, fn));

  api.get('/collab/status', (c) => {
    try {
      if (!ctx.collab) throw ctx.modules.offError('collaboration');
      return c.json(ctx.collab.status());
    } catch (error) {
      return fail(c, error);
    }
  });

  api.get('/collab/projects', read((s) => s.projects()));
  api.get('/collab/projects/:id', read((s, c) => s.project(projectParam(c), personQuery(c))));
  api.get('/collab/projects/:id/commands', read((s, c) => s.commands(projectParam(c), pageQuery(c, 'after', Number.MAX_SAFE_INTEGER), pageQuery(c, 'limit', 200) || undefined)));
  api.get('/collab/projects/:id/invitations', read((s, c) => s.invitations(projectParam(c))));
  // package Z2: where this PC hosts the project now, for a member whose address changed while this PC's did too (no secret)
  api.get('/collab/projects/:id/reconnect-link', read((s, c) => s.reconnectLink(projectParam(c))));
  api.get('/collab/connection', read((s) => s.connectionView()));
  api.get('/collab/diagnostics', read((s) => s.diagnostics()));
  // the sanitized export (package 8A) is saved as a file on the PC: refused through the remote door, the page key as every read
  api.get('/collab/diagnostics/export', async (c) => {
    try {
      const s = service();
      if (c.get('listener')?.door) throw coded(EXPORT_DOOR_TEXT, 'FORBIDDEN');
      const doc = await s.diagnosticsExport();
      const stamp = doc.exportedAt.slice(0, 19).replace(/[:T]/g, '-');
      c.header('content-disposition', `attachment; filename="lattice-aspect-shared-projects-diagnostics-${stamp}.json"`);
      c.header('cache-control', 'no-store');
      return c.json(doc);
    } catch (error) {
      return answer(c, error);
    }
  });

  post('/collab/projects/preview', async (s, c) => s.previewShare(await body(c, collabSharePreviewSchema)));
  post('/collab/projects', async (s, c) => s.share(await body(c, collabShareSchema)));
  post('/collab/projects/:id/invitations', async (s, c) => { const id = projectParam(c); return s.invite(id, await body(c, collabInviteSchema)); });
  api.delete('/collab/projects/:id/invitations/:invitationId', change('DELETE', '/collab/projects/:id/invitations/:invitationId', (s, c) => {
    const id = projectParam(c), inv = c.req.param('invitationId') ?? '';
    if (!TOKEN_RE.test(inv)) throw new CollabRouteError('That is not an invitation\'s id.', 'BAD_REQUEST', 400);
    return s.cancelInvitation(id, inv);
  }));
  post('/collab/projects/:id/leave', async (s, c) => { const id = projectParam(c); await body(c, collabEmptySchema); return s.leave(id); });
  post('/collab/projects/:id/open', async (s, c) => { const id = projectParam(c); await body(c, collabEmptySchema); return s.open(id); });
  post('/collab/projects/:id/retry', async (s, c) => { const id = projectParam(c); await body(c, collabEmptySchema); return s.retry(id); });
  post('/collab/projects/:id/attach', async (s, c) => { const id = projectParam(c); return s.attachProject(id, (await body(c, collabAttachSchema)).destination); });
  post('/collab/projects/:id/forget', async (s, c) => { const id = projectParam(c); const b = await body(c, collabForgetSchema); return s.forget(id, b.confirm, b.strand); });
  post('/collab/join/preview', async (s, c) => s.previewJoin(await body(c, collabJoinPreviewSchema)));
  post('/collab/join', async (s, c) => s.join(await body(c, collabJoinSchema)));
  // package Z2: a host's reconnect link, for a project this PC holds
  post('/collab/join/reconnect', async (s, c) => s.reconnect(await body(c, collabReconnectSchema)));
  post('/collab/unlock', async (s, c) => { await body(c, collabEmptySchema); return s.unlock(); });
  post('/collab/connection', async (s, c) => s.saveConnection(await body(c, collabConnectionSchema)));
  post('/collab/connection/grant', async (s, c) => s.setGrant((await body(c, collabGrantSchema)).grant));
}
