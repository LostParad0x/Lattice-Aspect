import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from '../../app.js';
import { trustedOrigin } from '../../app.js';
import { body, coded, fail } from '../../lib/http.js';
import { sameKey } from '../../lib/page-key.js';
import { HOSTING_BODY_MAX, RECONCILE_ID_RE, hostingRouteBodies, type HostingOp } from '../../../shared/collab/hosting.js';
import { SHARED_PROJECT_ID_RE } from '../../../shared/collab/ids.js';
import { CollabIpcError, type CollabBody, type CollabOp, type CollabResult } from '../../../shared/collab/ipc.js';
import type { CollabService } from '../service.js';

/**
 * Hosting and recovery of a shared project (package 7A), registered by the collaboration module beside the room's, only
 * while the module is on (off, each answers 404 MODULE_OFF from the module registry):
 *
 *   GET  /api/collab/projects/:id/hosting                    who hosts, durability, the standby's health, a move in progress
 *   POST /api/collab/projects/:id/hosting/ready              this device says it can keep the whole project
 *   POST /api/collab/projects/:id/hosting/standby            the owner picks the standby replica ({ deviceId } or null)
 *   POST /api/collab/projects/:id/hosting/move               the owner moves hosting to a device ({ to })
 *   POST /api/collab/projects/:id/hosting/move/cancel        the owner cancels a move before its fence
 *   GET  /api/collab/projects/:id/recovery                   what recovering from this device's replica would do, and whether it can
 *   POST /api/collab/projects/:id/recovery/recover           recover the project from this replica ({ confirm: true }): a new incarnation
 *   POST /api/collab/projects/:id/recovery/recognise         take a recovered continuation this device was offered ({ incarnationId })
 *   POST /api/collab/projects/:id/recovery/repoint           follow another member's device as the host ({ peerId, addrs })
 *   GET  /api/collab/projects/:id/recovery/reconcile         what a returning old host kept accepting, item by item
 *   POST /api/collab/projects/:id/recovery/reconcile/:item   accept or dismiss one item ({ accept })
 *   POST /api/collab/projects/:id/recovery/join              a superseded old host's device joins the recovered continuation
 *
 * Reads need the page key, as every read. Every POST needs the page key (checked before any route runs), this start's
 * approval token and the app's own Origin, checked before the body is read; no body above HOSTING_BODY_MAX is read
 * (413). All of them are PC-only: through the remote door every POST answers 403 (moving or recovering a project changes
 * who holds it for everyone).
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Moving hosting and recovering a project happen only in Lattice Aspect on the PC.';
const HOSTING = '/collab/projects/:id/hosting';
const RECOVERY = '/collab/projects/:id/recovery';

class HostingRouteError extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 404 | 409 | 413 | 502 | 503 | 504;
  readonly reason?: string;
  constructor(message: string, code: string, status: HostingRouteError['status'], reason?: string) {
    super(message);
    this.name = 'HostingRouteError';
    this.code = code;
    this.status = status;
    if (reason) this.reason = reason;
  }
}

/** The engine's refusals of the op itself (no project open here, no identity yet). */
const REFUSAL: Record<string, [string, HostingRouteError['status']]> = {
  'no-identity': ['IDENTITY_NEEDED', 409], 'not-open': ['NOT_OPEN', 409], 'not-found': ['NOT_FOUND', 404], 'wrong-role': ['WRONG_ROLE', 409],
  'access-removed': ['ACCESS_REMOVED', 409], 'read-only': ['READ_ONLY', 403], failed: ['ENGINE_FAILED', 502],
};

function answer(c: Context, error: unknown) {
  if (error instanceof HostingRouteError) return c.json({ error: error.message, code: error.code, ...(error.reason ? { reason: error.reason } : {}) }, error.status);
  if (error instanceof CollabIpcError) {
    if (error.code === 'DEADLINE') return c.json({ error: 'The Shared projects engine did not answer in time. Read the hosting status before trying again.', code: 'ENGINE_TIMEOUT' }, 504);
    if (error.code === 'BAD_REQUEST') return c.json({ error: 'The engine found the request not valid.', code: 'BAD_REQUEST' }, 400);
    return c.json({ error: 'The Shared projects engine is not running. Lattice Aspect starts it with the module; if it stopped, its status says why.', code: 'ENGINE_NOT_RUNNING' }, 503);
  }
  return fail(c, error);
}

const projectOf = (c: Context) => {
  const v = c.req.param('id') ?? '';
  if (!SHARED_PROJECT_ID_RE.test(v)) throw new HostingRouteError('That is not a shared project\'s id.', 'BAD_REQUEST', 400);
  return v as CollabBody<'hosting.status'>['projectId'];
};

export function registerHostingRoutes(api: Hono, ctx: AppContext): void {
  const service = (): CollabService => {
    if (!ctx.collab) throw ctx.modules.offError('collaboration');
    return ctx.collab;
  };
  const ask = async <O extends HostingOp>(s: CollabService, op: O, b: CollabBody<O>): Promise<Extract<CollabResult<O>, { ok: true }>> => {
    const r = await s.supervisor.request(op as CollabOp & O, b) as { ok?: boolean; code?: string; message?: string };
    if (r.ok === false) {
      const [code, status] = REFUSAL[r.code ?? 'failed'] ?? ['REFUSED', 409];
      throw new HostingRouteError(r.message || 'The engine could not do that.', code, status);
    }
    return r as Extract<CollabResult<O>, { ok: true }>;
  };
  /** An action that was not done says why, in the hosting layer's words and code. */
  const done = <T extends { done: boolean; code?: string | null; detail?: string | null }>(r: T): T => {
    if (r.done) return r;
    throw new HostingRouteError(r.detail || 'That was not done.', r.code === 'not-allowed' ? 'NOT_ALLOWED' : 'NOT_DONE', r.code === 'not-allowed' ? 403 : 409, r.code ?? undefined);
  };

  const limit = bodyLimit({ maxSize: HOSTING_BODY_MAX, onError: (c) => c.json({ error: `A hosting request is at most ${HOSTING_BODY_MAX / 1024} KiB. Nothing was read.`, code: 'TOO_LARGE' }, 413) });
  const read = (path: string, fn: (s: CollabService, c: Context) => unknown) => api.get(path, async (c) => {
    try { return c.json(await fn(service(), c)); } catch (error) { return answer(c, error); }
  });
  const post = (path: string, fn: (s: CollabService, c: Context) => unknown) => {
    api.post(path, limit, async (c) => {
      try {
        const s = service();
        if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded(APPROVAL_TEXT, 'FORBIDDEN');
        if (c.get('listener')?.door) throw coded(DOOR_TEXT, 'FORBIDDEN');
        return c.json(await fn(s, c));
      } catch (error) {
        return answer(c, error);
      }
    });
  };

  read(HOSTING, async (s, c) => ({ status: (await ask(s, 'hosting.status', { projectId: projectOf(c) })).status }));
  post(`${HOSTING}/ready`, async (s, c) => { const projectId = projectOf(c); await body(c, hostingRouteBodies.empty); return done(await ask(s, 'hosting.ready', { projectId })); });
  post(`${HOSTING}/standby`, async (s, c) => { const projectId = projectOf(c); const b = await body(c, hostingRouteBodies.standby); return done(await ask(s, 'hosting.standby', { projectId, deviceId: b.deviceId })); });
  post(`${HOSTING}/move`, async (s, c) => { const projectId = projectOf(c); const b = await body(c, hostingRouteBodies.move); return done(await ask(s, 'hosting.move', { projectId, to: b.to })); });
  post(`${HOSTING}/move/cancel`, async (s, c) => { const projectId = projectOf(c); await body(c, hostingRouteBodies.empty); return done(await ask(s, 'hosting.move.cancel', { projectId })); });
  read(RECOVERY, async (s, c) => ({ report: (await ask(s, 'recovery.inspect', { projectId: projectOf(c) })).report }));
  post(`${RECOVERY}/recover`, async (s, c) => {
    const projectId = projectOf(c);
    await body(c, hostingRouteBodies.recover);
    const r = await ask(s, 'recovery.recover', { projectId, confirm: true });
    if (!r.done) throw new HostingRouteError(r.reasons.join(' ') || 'The project cannot be recovered from this device.', 'NOT_DONE', 409);
    return r;
  });
  post(`${RECOVERY}/recognise`, async (s, c) => { const projectId = projectOf(c); const b = await body(c, hostingRouteBodies.recognise); return done(await ask(s, 'recovery.recognise', { projectId, incarnationId: b.incarnationId })); });
  post(`${RECOVERY}/repoint`, async (s, c) => { const projectId = projectOf(c); const b = await body(c, hostingRouteBodies.repoint); return done(await ask(s, 'recovery.repoint', { projectId, peerId: b.peerId, addrs: b.addrs })); });
  read(`${RECOVERY}/reconcile`, async (s, c) => ({ items: (await ask(s, 'recovery.reconcile', { projectId: projectOf(c) })).items }));
  post(`${RECOVERY}/reconcile/:item`, async (s, c) => {
    const projectId = projectOf(c), id = c.req.param('item') ?? '';
    if (!RECONCILE_ID_RE.test(id)) throw new HostingRouteError('That is not a reconciliation item\'s id.', 'BAD_REQUEST', 400);
    const b = await body(c, hostingRouteBodies.decide);
    return done(await ask(s, 'recovery.reconcile.decide', { projectId, id, accept: b.accept }));
  });
  post(`${RECOVERY}/join`, async (s, c) => { const projectId = projectOf(c); await body(c, hostingRouteBodies.empty); return done(await ask(s, 'recovery.join', { projectId })); });
}
