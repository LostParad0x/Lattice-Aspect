import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from '../../app.js';
import { trustedOrigin } from '../../app.js';
import { body, coded, fail } from '../../lib/http.js';
import { sameKey } from '../../lib/page-key.js';
import { SHARED_PROJECT_ID_RE } from '../../../shared/collab/ids.js';
import { CollabIpcError, type CollabBody, type CollabResult } from '../../../shared/collab/ipc.js';
import { CALL_BODY_MAX, callRouteBodies, pageIdSchema, type CallCode, type CallOp } from '../../../shared/collab/call.js';
import { COLLAB_REFUSAL, type CollabService } from '../service.js';
import { callSideOf, type CallSide } from './side.js';

/**
 * The shared call's routes (package 6A), registered by the collaboration module beside 2E's and 3B's, only while the module
 * is on (off, each answers 404 MODULE_OFF from the module registry).
 *
 *   GET  /collab/projects/:id/call            who is in the call, what each captures, the room's choices, this device's link
 *   GET  /collab/projects/:id/call/events     the page's events after ?after= (long poll); signals only for ?page=, the page that joined
 *   POST /collab/projects/:id/call/join       joins with a capture state; answers the page id that holds the call's signals
 *   POST /collab/projects/:id/call/leave      leaves
 *   POST /collab/projects/:id/call/capture    the microphone, camera, screen and recording state this device shows everyone
 *   POST /collab/projects/:id/call/signal     an offer, answer, candidate or bye for one participant
 *   POST /collab/projects/:id/call/ice        the ICE servers for this device now, with TURN credentials that expire
 *   POST /collab/projects/:id/call/choices    the room's choices (a signed command; owners and maintainers)
 *   GET  /collab/call/settings                this device's STUN and TURN settings (the secret only as set or not set)
 *   POST /collab/call/settings                saves them
 *   POST /collab/call/settings/secret         keeps the TURN shared secret with the secret store, or removes it
 *
 * Reads need the page key, as every read. Every change needs the page key, this start's approval token and the app's own
 * Origin, checked before the body is read; no body above CALL_BODY_MAX is read (413). A call runs in Lattice Aspect on the
 * PC: through the remote door every change answers 403 (the door's companion has no call), and reads are allowed. Media
 * never comes here: the page's WebRTC connections carry it peer to peer.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'A shared call runs in Lattice Aspect on the PC.';
const NOT_OWNER_TEXT = 'Another Lattice Aspect window holds this call now. Join again here to take it over.';
const BASE = '/collab/projects/:id/call';

export class CallRouteError extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 404 | 409 | 413 | 429 | 502 | 503 | 504;
  constructor(message: string, code: string, status: CallRouteError['status']) {
    super(message);
    this.name = 'CallRouteError';
    this.code = code;
    this.status = status;
  }
}

/** A call refusal as the route answers it. */
export const CALL_REFUSAL: Record<CallCode, [string, CallRouteError['status']]> = {
  'no-identity': ['IDENTITY_NEEDED', 409], 'not-open': ['NOT_OPEN', 409], 'not-joined': ['NOT_JOINED', 409], 'not-connected': ['NOT_CONNECTED', 409],
  'not-allowed': ['NOT_ALLOWED', 403], 'not-in-call': ['NOT_IN_CALL', 409], full: ['CALL_FULL', 409], 'screen-busy': ['SCREEN_BUSY', 409],
  'recording-off': ['RECORDING_OFF', 409], 'turn-not-offered': ['TURN_NOT_OFFERED', 409], invalid: ['BAD_REQUEST', 400], limit: ['LIMIT', 429], failed: ['ENGINE_FAILED', 502],
};
const REJECTED: Record<string, [string, CallRouteError['status'], string]> = {
  'not-allowed': ['NOT_ALLOWED', 403, 'The host did not allow this.'],
  'no-change': ['NO_CHANGE', 409, 'The call is already set that way.'],
  'invalid-payload': ['BAD_REQUEST', 400, 'The host found the choice not valid.'],
};

function answer(c: Context, error: unknown) {
  if (error instanceof CallRouteError) return c.json({ error: error.message, code: error.code }, error.status);
  if (error instanceof CollabIpcError) {
    if (error.code === 'DEADLINE') return c.json({ error: 'The Shared projects engine did not answer in time. Try again.', code: 'ENGINE_TIMEOUT' }, 504);
    if (error.code === 'BAD_REQUEST') return c.json({ error: 'The engine found the request not valid.', code: 'BAD_REQUEST' }, 400);
    return c.json({ error: 'The Shared projects engine is not running. Lattice Aspect starts it with the module; if it stopped, its status says why. Text and project work need it too.', code: 'ENGINE_NOT_RUNNING' }, 503);
  }
  return fail(c, error);
}

const projectOf = (c: Context) => {
  const v = c.req.param('id') ?? '';
  if (!SHARED_PROJECT_ID_RE.test(v)) throw new CallRouteError('That is not a shared project\'s id.', 'BAD_REQUEST', 400);
  return v;
};

export function registerCallRoutes(api: Hono, ctx: AppContext): void {
  const service = (): { s: CollabService; side: CallSide } => {
    if (!ctx.collab) throw ctx.modules.offError('collaboration');
    return { s: ctx.collab, side: callSideOf(ctx.collab, ctx.config.dataDir) };
  };
  const ask = async <O extends CallOp>(s: CollabService, op: O, b: CollabBody<O>): Promise<Extract<CollabResult<O>, { ok: true }>> => {
    const r = await s.supervisor.request(op, b) as { ok?: boolean; code?: CallCode; message?: string };
    if (r.ok === false) {
      const [code, status] = CALL_REFUSAL[r.code ?? 'failed'] ?? CALL_REFUSAL.failed;
      throw new CallRouteError(r.message || 'The engine could not do that.', code, status);
    }
    return r as Extract<CollabResult<O>, { ok: true }>;
  };
  const owned = (side: CallSide, projectId: string, page: string) => {
    if (!side.owns(projectId, page)) throw new CallRouteError(NOT_OWNER_TEXT, 'NOT_OWNER', 409);
  };

  const limit = bodyLimit({ maxSize: CALL_BODY_MAX, onError: (c) => c.json({ error: `A call request is at most ${CALL_BODY_MAX / 1024} KiB. Nothing was read.`, code: 'TOO_LARGE' }, 413) });
  const read = (route: string, fn: (x: { s: CollabService; side: CallSide }, c: Context) => unknown) => api.get(route, async (c) => {
    try { return c.json(await fn(service(), c)); } catch (error) { return answer(c, error); }
  });
  const post = (route: string, fn: (x: { s: CollabService; side: CallSide }, c: Context) => unknown) => {
    api.post(route, limit, async (c) => {
      try {
        const x = service();
        if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded(APPROVAL_TEXT, 'FORBIDDEN');
        if (c.get('listener')?.door) throw coded(DOOR_TEXT, 'FORBIDDEN');
        return c.json(await fn(x, c));
      } catch (error) {
        return answer(c, error);
      }
    });
  };

  read(BASE, async ({ s, side }, c) => { const projectId = projectOf(c); void side.ensureConfigured(); return { view: (await ask(s, 'call.view', { projectId })).view }; });
  read(`${BASE}/events`, async ({ side }, c) => {
    const projectId = projectOf(c);
    const rawPage = c.req.query('page'), rawAfter = c.req.query('after') ?? '0';
    if (rawPage !== undefined && rawPage !== '' && !pageIdSchema.safeParse(rawPage).success) throw new CallRouteError('page is the id the join answered.', 'BAD_REQUEST', 400);
    if (!/^\d{1,15}$/.test(rawAfter)) throw new CallRouteError('after is the last event number read.', 'BAD_REQUEST', 400);
    return side.events(projectId, rawPage ? rawPage : null, Number(rawAfter), c.req.raw.signal);
  });
  post(`${BASE}/join`, async ({ s, side }, c) => {
    const projectId = projectOf(c);
    const b = await body(c, callRouteBodies.join);
    await side.ensureConfigured();
    const r = await ask(s, 'call.join', { projectId, capture: b.capture });
    return { page: side.claim(projectId), view: r.view };
  });
  post(`${BASE}/leave`, async ({ s, side }, c) => {
    const projectId = projectOf(c);
    const b = await body(c, callRouteBodies.leave);
    owned(side, projectId, b.page);
    const r = await ask(s, 'call.leave', { projectId });
    side.release(projectId, b.page);
    return { view: r.view };
  });
  post(`${BASE}/capture`, async ({ s, side }, c) => {
    const projectId = projectOf(c);
    const b = await body(c, callRouteBodies.capture);
    owned(side, projectId, b.page);
    return { view: (await ask(s, 'call.capture', { projectId, capture: b.capture })).view };
  });
  post(`${BASE}/signal`, async ({ s, side }, c) => {
    const projectId = projectOf(c);
    const { page, ...signal } = await body(c, callRouteBodies.signal);
    owned(side, projectId, page);
    await ask(s, 'call.signal', { projectId, ...signal });
    return { sent: true };
  });
  post(`${BASE}/ice`, async ({ s, side }, c) => {
    const projectId = projectOf(c);
    await body(c, callRouteBodies.ice);
    await side.ensureConfigured();
    const r = await ask(s, 'call.ice', { projectId });
    c.header('cache-control', 'no-store');
    return { iceServers: r.iceServers, expiresAt: r.expiresAt, turn: r.turn };
  });
  post(`${BASE}/choices`, async ({ s }, c) => {
    const projectId = projectOf(c);
    const { requestKey, ...choices } = await body(c, callRouteBodies.choices);
    const payload = Object.fromEntries(Object.entries(choices).filter(([, v]) => v !== undefined));
    if (!Object.keys(payload).length) throw new CallRouteError('Name at least one choice.', 'BAD_REQUEST', 400);
    const r = await s.supervisor.request('project.submit', { projectId, type: 'call.choices.set', payload, ...(requestKey ? { requestKey } : {}) }) as CollabResult<'project.submit'>;
    if (!r.ok) {
      const [code, status] = COLLAB_REFUSAL[r.code as keyof typeof COLLAB_REFUSAL] ?? ['ENGINE_FAILED', 502];
      throw new CallRouteError(r.message || 'The engine could not do that.', code, status === 410 ? 409 : status);
    }
    if (r.durability === 'rejected') {
      const [code, status, text] = REJECTED[r.code ?? ''] ?? ['REJECTED', 409, 'The host did not accept this.'];
      throw new CallRouteError(text, code, status);
    }
    return { commandKey: r.commandKey, durability: r.durability, code: r.code };
  });

  read('/collab/call/settings', async ({ side }) => side.view());
  post('/collab/call/settings', async ({ side }, c) => side.save(await body(c, callRouteBodies.settings)));
  post('/collab/call/settings/secret', async ({ side }, c) => side.setSecret((await body(c, callRouteBodies.secret)).secret));
}
